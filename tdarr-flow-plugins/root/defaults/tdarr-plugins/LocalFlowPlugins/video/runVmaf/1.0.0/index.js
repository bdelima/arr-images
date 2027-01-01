/* eslint-disable no-await-in-loop */
// Run VMAF Quality Check: scores the working file (the encode) against a reference file with the CUDA VMAF
// build on naples (ffmpeg-vmaf-cuda), one run at a time under a lock file, and checks the mean, the lowest frame (min) and
// the 1st percentile (p1) of the per-frame scores against their minimums.
//
// Reference file: by default the original library file. The "Reference file" input can name another file, and the Validator
// names the video-only file Split Streams (ffmpeg) wrote (Flow Variable user.videoOnlySource), which is the exact file the
// encode was made from: it is a fraction of the size of a remux, so the read is much shorter, and it holds the same video
// stream as the original, so the score is the same. The reference is only read for its video stream. A reference that is
// empty, or that does not exist on this node, falls back to the original library file, and the job log says so.
//
// Outputs: 1 when every check passes, 2 when at least one check fails (the job log says which, with the score and the
// minimum). A failed quality check no longer throws, so the flow can decide what to do with the file; wire output 2 to Fail Flow
// to get the old behaviour (the job ends in error). Anything that stops a score from being produced still throws: ffmpeg
// failing, no log, a different number of video frames in the two files, missing files or tools, bad input values.
// Minimums: mean (default 93, as before), min (default 50) and p1 (default 70); min and p1 are off when set to 0.
// The scores are rounded to whole numbers (0.5 rounds up) before they are compared with the minimums, so a p1 of 87.87 passes
// a minimum of 88 and 87.4 does not; without that a re-encode was started for a score that missed by a fraction of a point.
// The job log still shows the exact scores, and the Flow Variables and the TDARR_VMAF_SCORE tag keep their two decimals: only the
// comparison is rounded. A check that passes only because of the rounding is named in the job log.
// Borrowing: a mean, min or p1 below its minimum still passes when the points the mean and the p1 are above their own minimums
// (rounded scores) add up to at least the total of all the shortfalls. The min never lends, and a check that is off lends nothing.
// With minimums of mean 95, min 75 and p1 88, scores of 97, 76 and 86 pass: the p1 is 2 short and the mean is 2 over. There is no limit on
// how far one score can fall short. The job log names each check that passed only by borrowing.
//
// Minimums per quality tier: the input "Minimums per quality tier" lists lines such as better=90,75,85, meaning tier
// better gets a minimum mean of 90, a minimum frame score (min) of 75 and a minimum p1 of 85 (always in that order: mean,
// min, p1). The tier is the library variable qualityTier (args.userVariables.library.qualityTier), matched without regard
// to case, the same variable Set Quality With Tier Offset reads. When a tier is set and listed, its three numbers are used
// for the checks instead of the three minimum inputs; otherwise (no qualityTier, a tier that is not listed, or an empty
// list) the three minimum inputs are used as before. A tier's min or p1 of 0 turns that check off, like the inputs. Lines
// are separated by new lines or semicolons. A line that is not a name, "=" and three numbers from 0 to 100 fails the job,
// like a bad minimum input does. The job log says which minimums were used and why.
//
// It replaces the four Run CLI nodes the Validator flow used (a /bin/sh -c script each). Tdarr's CLI helper only reads
// progress from ffmpeg, HandBrake and a few other encoders (it goes by the program name), so a /bin/sh step showed no
// progress and looked hung for the 10 to 15 minutes a 2 hour file takes. This plugin starts `flock <lock> ffmpeg-vmaf-cuda`
// itself, reads the `time=` of ffmpeg's statistics lines and sends it to the worker as a percentage.
//
// The score is worked out here instead of by grep/sed/awk: the mean, min and harmonic mean come from libvmaf's
// pooled_metrics, p1 (the 1st percentile of the per-frame scores, linear interpolation between the two nearest frames)
// from the sorted per-frame scores, exactly as the shell did. The job log gets the same line as before:
//   VMAF score: mean=.. min=.. harmonic_mean=.. p1=.. n=.. below60=.. below70=.. below75=..
// and the Flow Variables user.vmafMean, user.vmafMin, user.vmafP1, user.vmafBelow and user.vmafWorst are set, which Tag Output Metadata writes into the TDARR_VMAF_SCORE tag.
// The belowN figures count the frames whose VMAF score is under N, for each number in the countBelow input (default 60,70,75).
// They are only reported, never checked: a pass or a fail still depends on the mean, min and p1 minimums alone.
//
// Worst stretches: the per-frame scores say how many frames are low but not where. The inputs "Worst stretches: window length" (default
// 5 seconds) and "Worst stretches: how many" (default 3, 0 = off) make the plugin take the rolling mean of the per-frame scores over
// windows of that length, pick the lowest ones that do not overlap (a window that starts within one window length of an already picked
// one is skipped), and report each as its start time, its mean and its lowest frame: worst=HH:MM:SS/mean/min,HH:MM:SS/mean/min,...
// worst first, for example worst=00:23:41/61.2/48.3,00:41:05/64.0/60.1. The start time is relative to the start of the file, counted from
// the frame number and the frame rate, so it is exact for a constant frame rate. The same text goes into the job log, the Flow Variable
// user.vmafWorst, and, after the below counts, into TDARR_VMAF_SCORE (Tag Output Metadata and Tag VMAF Score). Reported only, never
// checked. With "score every Nth frame" above 1 the windows are made of the frames scored, which still span the same time.
//
// Two ways to score, chosen per run by whether the node has an NVIDIA GPU (a device file from the "GPU device file" input, by
// default /dev/nvidiactl, exists inside the container): with one, the CUDA path (NVDEC decode, scale_cuda, libvmaf_cuda, one run
// at a time under the lock file, as before); without one, the CPU path (software decode, the format filter, the plain libvmaf
// filter, one run per node at a time under the CPU lock file). The CPU path is about seven times slower than the GPU one (one clip, 6 threads), so its threads are
// limited to a share of the node's CPUs ("CPU path: percent of the node's CPUs") to leave room on the node. Both write the same per-frame JSON and everything after scoring
// is the same. A GPU node whose CUDA run fails fails the job; it does not fall back to the CPU. Both paths need the
// ffmpeg-vmaf-cuda binary from the tdarr-vmaf-cuda overlay (Tdarr's own ffmpeg has no libvmaf filter).
//
// GPU path, no NVDEC decoder: a file whose codec is not in the decoder table below is decoded on the CPU (cropped there when it
// has to be), converted to what NVDEC would have handed over (nv12, or p010le above 8 bit) and uploaded with hwupload_cuda, so it
// is still scored on the GPU. A codec that is in the table but that this card cannot decode is not detected.
//
// GPU only: with "GPU only" on, a run that would take the CPU path (no GPU device file) fails the job, so a job routed to the
// wrong node shows as not scored instead of being scored on the CPU. Off (the default), the CPU path is used as above.
//
// The "GPU device file" input can be a comma separated list: the GPU path is taken when any one of the files exists (a node in
// WSL has /dev/dxg instead of /dev/nvidiactl).
//
// Per-node GPU: the environment variable VMAF_NODE_GPU_DEVICE, set on a node, replaces the "GPU device file" input on that node.
// VMAF_NODE_CUDA_DEVICE (a GPU UUID from `nvidia-smi -L`) is given to ffmpeg as CUDA_VISIBLE_DEVICES, which pins the GPU path
// to that card whatever the device numbering is. The lock file is still one for all cards.
//
// Keeping the per-frame log: with a folder in "Keep the per-frame log", libvmaf's JSON log of a scored run is also written there,
// gzipped, as <original file name>-<job id>-<time>.vmaf.json.gz. Nothing here removes old ones. A log that cannot be saved is a
// warning in the job log, not a failure.
//
// Scoring every Nth frame (CPU path only): the input "CPU path: score every Nth frame" (default 1 = every frame) passes n_subsample=N to
// libvmaf, which then scores frame 0, N, 2N and so on. Both files are still decoded in full, so the run is not N times faster. Measured on 60 s
// of one 1080p episode, 16 threads: every 2nd frame took 56% of the CPU time and 64% of the wall time, every 4th 35% and 52%; the mean moved by
// 0.003 and 0.013, min was the same, p1 was 0.10 and 0.24 lower. A bad frame that is not scored is not seen, so min and p1 are less reliable than
// with every frame; a run of N or more bad frames is always seen. The per-frame figures (min, p1, the mean) come from the frames scored. The
// belowN counts are the counts among the frames scored times N, an estimate for the whole file, so they compare with a GPU node's. The job log
// says so, and Tag Output Metadata adds every=N to TDARR_VMAF_SCORE when N is above 1. The GPU path always scores every frame.
//
// Frame pairing: libvmaf's filter pairs a reference frame with a distorted frame by timestamp, not by position. Matroska
// timestamps are rounded to 1 ms, so at 23.976 fps (and other non-integer rates) two files with the same frames can carry
// slightly different timestamps, and some frames get paired with a neighbour. That shows up as isolated frames scoring far
// too low (down to 0.00) in a clean encode. Measured on the same two files (S01E08, 32,384 frames): the unchanged graph gave
// mean 92.822, min 0.000 and 838 frames below 50; with both inputs re-timestamped from the frame number (setpts=N/(fps*TB))
// it gave mean 96.137, min 73.383 and none below 50. So both inputs are re-timestamped from the frame number at the
// reference's frame rate before scoring. Both are first put on the same timebase (settb=1/<rate numerator>): setpts truncates
// its result to a whole tick of the input's own timebase, so with an MP4 reference (1/24000, exact) and a Matroska encode
// (1 ms, rounded down) 23 of every 24 encode frames at 23.976 fps came out early and were paired with the previous reference
// frame (issue #159: a clean 4K encode scored mean 68.08, min 0; on one timebase, mean 93.99). This assumes the two files hold the same frames in the same order (an encode of the
// reference, which is what this step is for) and a constant frame rate. The 1 ms rounding is the likely cause, not proven.
//
// Frame count: because frames are paired by number, a file with a different number of video frames than the original would be
// compared against the wrong frames from the point where they drift apart, and the score would mean nothing. Before taking the
// GPU lock this plugin counts the video packets of both files with ffprobe (one packet per frame in Matroska, no decoding) and
// fails the job when the counts differ, so a mismatch costs a read of both files instead of a full scoring run. If the count
// itself cannot be made (no ffprobe, a timeout), a warning goes to the job log and scoring goes ahead as before.
//
// Frame size (cropped and padded encodes): libvmaf and libvmaf_cuda refuse two inputs of different width or height ("input width
// must match"). An encode that had its black bars cropped (StaxRip's auto-crop, for one) is smaller than its source; an encode
// padded back to a full canvas (for Dolby Vision, for one) is larger. Before the frame count, this plugin reads the width, height
// and codec of both files with ffprobe and takes one of four ways:
//   - same size: nothing changes, scoring goes ahead as before;
//   - the working file is smaller than the reference in width and/or height (and not larger in either) and is a centered crop of
//     it: the REFERENCE is cropped to the working file's size and the two are scored;
//   - the working file is larger than the reference in width and/or height (and not smaller in either) and the reference is a
//     centered crop of it (the working file is the reference padded): the WORKING FILE is cropped back to the reference's size
//     and the two are scored, so the pad bars are not part of the score;
//   - anything else (one side larger in width and the other in height, an odd or uneven margin): the file is not scored.
// Centered: each side's margin, (larger - smaller) / 2, is a whole, even number of pixels (even, so that the chroma planes of 4:2:0
// video line up and the GPU crop is the same as the crop filter). The GPU path decodes the file to be cropped with its NVDEC
// decoder (<codec>_cuvid) and the decoder's own -crop option (top x bottom x left x right), which keeps the frames on the GPU;
// the CPU path uses the crop filter, and so does the GPU path for a file whose codec has no cuvid decoder in the table below (it is
// decoded on the CPU, see above). Nothing is ever scaled, so nothing is stretched. The content of the two files
// is not compared: that the pair is a crop or a pad, not a resize, is taken from the sizes alone.
// A pair that was adjusted is marked in the score: Flow Variable user.vmafGeom is set to geom=refcrop:L,T,R,B (the reference was
// cropped by these margins: left, top, right, bottom) or geom=padcrop:L,T,R,B (the working file was cropped by them), and Tag
// Output Metadata and Tag VMAF Score append it to TDARR_VMAF_SCORE, after the other fields, for example
// mean=95.12;min=81.3;p1=90.4;below60=0;below70=2;below75=5;geom=padcrop:4,264,4,264. A pair that needed no adjustment has no geom.
// A pair that is not scored: Flow Variable user.vmafUnscored is set to "UNSCORED: geometry mismatch", the VMAF Flow Variables
// (vmafMean, vmafMin, vmafP1, vmafBelow, vmafWorst, vmafStep, vmafGeom) are cleared, and Tag Output Metadata and Tag VMAF Score write that
// text as the TDARR_VMAF_SCORE tag instead of a score. The file leaves through the output chosen in "Output for an unscored
// file" (default 1: a re-encode cannot fix a size difference, so output 2, which the Encoder uses to encode again at a lower
// quality, would only repeat the same unscored run). If the size of either file cannot be read, a warning goes to the job log and
// scoring goes ahead as before.
//
// Exact margins from tags (TDARR_CROP and TDARR_PAD): an encode made outside Tdarr (StaxRip, for one) can carry two global tags on the
// working file: TDARR_CROP=L,T,R,B, the pixels cut off the source (the reference), and TDARR_PAD=L,T,R,B, the pixels then added to the
// cropped picture (left, top, right, bottom; 0,0,0,0 for none), so the working file is the reference minus TDARR_CROP plus TDARR_PAD.
// They are read from the working file with ffmpeg (from its probe data if ffmpeg cannot read the file). When at least one is there it
// replaces the centered rule above: the reference is cropped by TDARR_CROP and the working file by TDARR_PAD (both files, when both are
// not zero), so the two inner pictures are compared, and the pair is scored only when they are the same size. A tag that is not four
// whole numbers, a margin that is odd, or inner sizes that differ give "UNSCORED: tag/geometry mismatch", with no fallback to centered:
// a tag that does not fit the files means something upstream is wrong. When only one of the two tags is there, the other counts as
// 0,0,0,0. With neither tag, the centered rule above applies as before.
// Flow Variable user.vmafGeom holds the whole marker, which Tag Output Metadata and Tag VMAF Score append to TDARR_VMAF_SCORE as it is:
// geom=refcrop:L,T,R,B for the margins cut from the reference, geom=padcrop:L,T,R,B for those cut from the working file (written
// geom2=padcrop:L,T,R,B when both files are cropped), then geomsrc=tag or geomsrc=centered for where the margins came from.
// geomsrc=tag is written whenever the tags were used, also when they are 0,0,0,0 and nothing was cropped; geomsrc=centered only when a
// centered crop was made. Example: mean=95.12;min=81.3;p1=90.4;below60=0;below70=2;below75=5;geom=padcrop:4,264,4,264;geomsrc=tag
//
// Cropped width that is not a multiple of 8 (tags only, GPU path): NVDEC's -crop is reported unreliable there (a 1920 wide H.264
// reference cropped to 1916 scored 48.5, uncropped 95.9; issue #170). When TDARR_CROP would leave the reference such a width, the
// reference is not cropped. If TDARR_PAD covers the crop on every side, the working file is cropped by TDARR_PAD minus TDARR_CROP
// instead, back to the reference's full frame (the bars are then part of the score), and the marker gets geomref=uncropped.
// Otherwise the file is not scored. The CPU path crops with the crop filter and is not affected. A centered crop with no tags is
// not affected either.

const details = () => ({
  name: 'Run VMAF Quality Check',
  description: 'Scores the working file against the original library file (or the file named in Reference file) with ffmpeg-vmaf-cuda: on a node with an NVIDIA GPU '
    + 'with libvmaf_cuda (one run at a time under a lock file), on a node without one with the CPU libvmaf filter (one run per node at a time under a lock file, '
    + 'threads capped). Shows progress in the Tdarr worker, logs "VMAF score: mean= min= harmonic_mean= p1= n=" followed by the number of '
    + 'frames below each score in Count frames below, sets the Flow '
    + 'Variables user.vmafMean, user.vmafMin, user.vmafP1, user.vmafBelow and user.vmafWorst, and checks the mean, the lowest frame (min) and the 1st '
    + 'percentile (p1) against their minimums (the scores are rounded to whole numbers first; points the mean and the p1 are above their minimums cover shortfalls): '
    + 'output 1 when the checks pass, output 2 when they fail. It still fails the job when '
    + 'ffmpeg fails or no score can be produced. '
    + 'Before scoring it counts the video frames of both files and fails the job when they differ. '
    + 'Choose the pixel format (yuv420p or yuv420p10le) and the model (the default one or the 4K one) per node.',
  style: {
    borderColor: 'green',
  },
  tags: '',
  isStartPlugin: false,
  pType: '',
  requiresVersion: '2.11.01',
  sidebarPosition: -1,
  icon: '',
  inputs: [
    {
      name: 'referenceFile',
      label: 'Reference file',
      type: 'string',
      defaultValue: '',
      inputUI: { type: 'text' },
      tooltip: 'Full path of the file to score against. Empty = the original library file. The Validator sets this to '
        + '{{{args.variables.user.videoOnlySource}}}, the video-only file Split Streams (ffmpeg) wrote, which the encode was made from. '
        + 'If the file does not exist on this node, the original library file is used and the job log says so.',
    },
    {
      name: 'pixelFormat',
      type: 'string',
      defaultValue: 'yuv420p',
      inputUI: { type: 'dropdown', options: ['yuv420p', 'yuv420p10le'] },
      tooltip: 'Pixel format both videos are converted to before scoring (scale_cuda on the GPU path, the format filter on the CPU path). Use yuv420p10le for 10-bit video.',
    },
    {
      name: 'model',
      type: 'string',
      defaultValue: 'default',
      inputUI: { type: 'dropdown', options: ['default', 'vmaf_4k_v0.6.1'] },
      tooltip: 'VMAF model. default is libvmaf\'s built-in model (vmaf_v0.6.1); vmaf_4k_v0.6.1 is the 4K model.',
    },
    {
      name: 'minMean',
      type: 'number',
      defaultValue: '93',
      inputUI: { type: 'text' },
      tooltip: 'The quality check fails (output 2) when the mean VMAF score, rounded to a whole number, is below this.',
    },
    {
      name: 'minFrameScore',
      type: 'number',
      defaultValue: '50',
      inputUI: { type: 'text' },
      tooltip: 'Minimum for the lowest single-frame VMAF score (min), rounded to a whole number. A shortfall still passes when the points the mean and the p1 '
        + 'are above their minimums cover all shortfalls; otherwise the quality check fails (output 2). 0 = not checked. Uncalibrated starting value.',
    },
    {
      name: 'minP1',
      type: 'number',
      defaultValue: '70',
      inputUI: { type: 'text' },
      tooltip: 'Minimum for the 1st percentile of the per-frame VMAF scores (p1), rounded to a whole number. A shortfall still passes when the points the mean is '
        + 'above its minimum cover all shortfalls; otherwise the quality check fails (output 2). 0 = not checked. Uncalibrated starting value.',
    },
    {
      name: 'tierThresholds',
      label: 'Minimums per quality tier',
      type: 'string',
      defaultValue: '',
      inputUI: {
        type: 'textarea',
        style: {
          height: '140px',
        },
      },
      tooltip: 'Optional. One line per quality tier: tier=mean,min,p1, for example better=90,75,85 (minimum mean, minimum '
        + 'frame score, minimum p1, in that order; 0 turns min or p1 off). Lines are separated by new lines or semicolons. '
        + 'The tier is the library variable qualityTier, matched without regard to case. When a tier is set and listed, '
        + 'its three numbers replace the three minimums above; with no tier, a tier that is not listed, or an empty list, '
        + 'the minimums above are used. A line that is not a name, = and three numbers from 0 to 100 fails the job.',
    },
    {
      name: 'countBelow',
      label: 'Count frames below',
      type: 'string',
      defaultValue: '60,70,75',
      inputUI: { type: 'text' },
      tooltip: 'VMAF scores to count frames below: numbers above 0 up to 100, separated by commas, at most 8 (default 60,70,75). '
        + 'The job log gets belowN=<frames scoring under N> after n=, in ascending order, and Tag Output Metadata adds the same '
        + 'figures to TDARR_VMAF_SCORE. The counts are only reported; they do not change which output the file leaves through. '
        + 'Empty = not counted.',
    },
    {
      name: 'worstSeconds',
      label: 'Worst stretches: window length (seconds)',
      type: 'string',
      defaultValue: '5',
      inputUI: { type: 'text' },
      tooltip: 'Length of the windows used to find the lowest-scoring stretches: a number above 0 up to 300 seconds (default 5). '
        + 'The rolling mean of the per-frame scores is taken over windows this long; see "Worst stretches: how many".',
    },
    {
      name: 'worstCount',
      label: 'Worst stretches: how many',
      type: 'string',
      defaultValue: '3',
      inputUI: { type: 'text' },
      tooltip: 'How many of the lowest-scoring stretches to report: a whole number from 0 to 10 (default 3). Each is a window of the length '
        + 'above, none overlapping (a window that starts within one window length of a picked one is skipped). The job log gets '
        + 'worst=HH:MM:SS/mean/min,... (start time in the file, the window mean, its lowest frame), worst first, and Tag Output Metadata and '
        + 'Tag VMAF Score add the same text to TDARR_VMAF_SCORE after the below counts. Only reported; it does not change which output '
        + 'the file leaves through. 0 = not reported.',
    },
    {
      name: 'unscoredOutput',
      label: 'Output for an unscored file',
      type: 'number',
      defaultValue: '1',
      inputUI: { type: 'dropdown', options: ['1', '2'] },
      tooltip: 'When the working file and the reference differ in size in a way that is not a centered crop or pad, no score '
        + 'is made (also when it does not fit its TDARR_CROP / TDARR_PAD tags) and the TDARR_VMAF_SCORE tag becomes "UNSCORED: geometry mismatch" '
        + '("UNSCORED: tag/geometry mismatch" for the tags). This is the output the file leaves through. '
        + '1 = as if the quality check passed (default: a re-encode cannot fix a size difference). 2 = as if it failed (the Encoder then encodes again at a lower quality).',
    },
    {
      name: 'ffmpegPath',
      type: 'string',
      defaultValue: '/usr/local/bin/ffmpeg-vmaf-cuda',
      inputUI: { type: 'text' },
      tooltip: 'The VMAF ffmpeg build (from the tdarr-vmaf-cuda overlay). It runs on nodes with and without a GPU.',
    },
    {
      name: 'flockPath',
      type: 'string',
      defaultValue: 'flock',
      inputUI: { type: 'text' },
      tooltip: 'flock, found on the PATH unless a full path is given. Used for the GPU lock and the CPU lock.',
    },
    {
      name: 'lockFile',
      type: 'string',
      defaultValue: '/temp/vmaf-cuda.lock',
      inputUI: { type: 'text' },
      tooltip: 'GPU path only: one VMAF run holds this lock at a time (there is one GPU); others wait for it.',
    },
    {
      name: 'cpuLockFile',
      label: 'CPU path: lock file',
      type: 'string',
      defaultValue: '/temp/vmaf-cpu-{node}.lock',
      inputUI: { type: 'text' },
      tooltip: 'CPU path: one VMAF run on this node holds this lock at a time; another waits for it, so a node never scores two '
        + 'files on its CPU at once. {node} is replaced by the node name: /temp is shared by all nodes, and without {node} every '
        + 'node would wait for the same lock. Empty: no lock (not recommended).',
    },
    {
      name: 'reservationDir',
      label: 'CPU path: Route VMAF Job reservation directory',
      type: 'string',
      defaultValue: '/temp/.tdarr-routing/vmaf-cpu',
      inputUI: { type: 'text' },
      tooltip: 'The same directory as in Route VMAF Job. When a CPU score ends, the reservation of this node there is removed if it '
        + 'names this job, so the node can take the next one. Empty: nothing is removed.',
    },
    {
      name: 'gpuDevice',
      label: 'GPU device file',
      type: 'string',
      defaultValue: '/dev/nvidiactl',
      inputUI: { type: 'text' },
      tooltip: 'If this file exists on the node (inside the container), the NVIDIA GPU path is used: libvmaf_cuda, under the lock. '
        + 'Several files can be listed, separated by commas; one that exists is enough. '
        + 'If not, the CPU path is used. /dev/nvidiactl is there when the container has the NVIDIA runtime. A node with the '
        + 'environment variable VMAF_NODE_GPU_DEVICE uses that path instead.',
    },
    {
      name: 'gpuOnly',
      label: 'GPU only: fail instead of scoring on the CPU',
      type: 'boolean',
      defaultValue: 'false',
      inputUI: { type: 'switch' },
      tooltip: 'On: a run that would be scored on the CPU fails the job. Leave it off on a route that is meant to score on the CPU.',
    },
    {
      name: 'keepLogDir',
      label: 'Keep the per-frame log: folder',
      type: 'string',
      defaultValue: '',
      inputUI: { type: 'text' },
      tooltip: 'Folder (inside the container) to save each scored run\'s per-frame JSON log to, gzipped. Nothing here deletes old '
        + 'logs. Empty: the log is not kept.',
    },
    {
      name: 'cpuPercent',
      label: 'CPU path: percent of the node CPUs',
      type: 'number',
      defaultValue: '50',
      inputUI: { type: 'text' },
      tooltip: 'The share of the node CPUs libvmaf may use on the CPU path: a whole number from 1 to 100, rounded to a whole number of '
        + 'threads and at least 1. 100 = all of them. A lower number leaves room for other work on the node (one CPU run at a time, '
        + 'under the CPU lock file). One clip scored at 47 fps on 6 threads at 1080p.',
    },
    {
      name: 'frameStep',
      label: 'CPU path: score every Nth frame',
      type: 'number',
      defaultValue: '1',
      inputUI: { type: 'text' },
      tooltip: 'CPU path only: 1 = score every frame. 2 = every 2nd frame (libvmaf n_subsample), about 1.5 times faster and about 45% less CPU '
        + 'time; 4 = every 4th frame, about 1.9 times faster. A whole number from 1 to 10. Both files are still decoded in full. The mean barely '
        + 'moves, but a single bad frame can be skipped, so min and p1 are less reliable. The "frames below" counts are scaled by N to estimate the '
        + 'whole file. Ignored on the GPU path, which scores every frame.',
    },
    {
      name: 'tempDir',
      type: 'string',
      defaultValue: '/temp',
      inputUI: { type: 'text' },
      tooltip: 'Where libvmaf writes its per-frame JSON log while scoring; the file is removed afterwards. Letters, digits, / . _ - only.',
    },
  ],
  outputs: [
    { number: 1, tooltip: 'Checks passed: mean, min and p1 meet their minimums, or the mean and p1 surplus covers the shortfalls (also an unscored file, with the default "Output for an unscored file")' },
    { number: 2, tooltip: 'Checks failed: the mean, min or p1 is below its minimum by more than the mean and p1 surplus covers (the job log says which)' },
  ],
});

const num = (s) => Number(String(s).trim());

// 2 -> "2nd", 3 -> "3rd", 4 -> "4th" (the steps are 2 to 10)
const ordinal = (n) => `${n}${n === 2 ? 'nd' : n === 3 ? 'rd' : 'th'}`;

// "60,70,75" -> [60, 70, 75]: numbers above 0 up to 100, ascending, no duplicates, at most 8. Empty gives []. Anything else
// gives { error } (the plugin fails the job on a bad input value, as it does for the minimums).
const parseCountBelow = (text) => {
  const raw = String(text === undefined || text === null ? '' : text).trim();
  if (raw === '') return [];
  const parts = raw.split(',').map((p) => p.trim());
  const values = [];
  for (let i = 0; i < parts.length; i += 1) {
    const v = /^\d+(\.\d+)?$/.test(parts[i]) ? Number(parts[i]) : NaN;
    if (!(v > 0 && v <= 100)) return { error: `"${parts[i]}" is not a number above 0 up to 100` };
    values.push(v);
  }
  const list = values.filter((v, i) => values.indexOf(v) === i).sort((a, b) => a - b);
  if (list.length > 8) return { error: `${list.length} scores listed, at most 8 are counted` };
  return list;
};

// The window length in seconds: a number above 0 up to 300. Anything else gives { error }.
const parseWorstSeconds = (text) => {
  const raw = String(text === undefined || text === null ? '' : text).trim();
  const v = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN;
  if (!(v > 0 && v <= 300)) return { error: `"${raw}" is not a number above 0 up to 300` };
  return v;
};

// How many worst stretches to report: a whole number from 0 to 10. Anything else gives { error }.
const parseWorstCount = (text) => {
  const raw = String(text === undefined || text === null ? '' : text).trim();
  const v = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!(v >= 0 && v <= 10)) return { error: `"${raw}" is not a whole number from 0 to 10` };
  return v;
};

// Seconds -> "HH:MM:SS" (whole seconds, rounded down; the hours may have more than two digits)
const clock = (seconds) => {
  const total = Math.floor(seconds + 1e-6);
  const two = (x) => String(x).padStart(2, '0');
  return `${two(Math.floor(total / 3600))}:${two(Math.floor((total % 3600) / 60))}:${two(total % 60)}`;
};

// The `count` lowest rolling means of `size` consecutive scored frames, none overlapping: a window whose first frame is less than
// `size` frames from the first frame of one already picked is skipped. `frames` are the per-frame scores in order; `step` is the
// number of source frames between two scored frames (1 = every frame); `fps` is the frame rate. A file with fewer than `size` scored
// frames gets one window over all of them. Returns [{ start (index of the first scored frame), seconds, mean, min }], lowest mean
// first (the earlier window first on a tie).
const findWorstWindows = (frames, size, count, step, fps) => {
  const n = frames.length;
  if (n === 0 || count < 1) return [];
  const w = Math.max(1, Math.min(size, n));
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i += 1) prefix[i + 1] = prefix[i] + frames[i];
  const windows = n - w + 1;
  const means = new Float64Array(windows);
  for (let s = 0; s < windows; s += 1) means[s] = (prefix[s + w] - prefix[s]) / w;
  const order = Array.from({ length: windows }, (_, i) => i).sort((a, b) => (means[a] - means[b]) || (a - b));
  const picked = [];
  for (let i = 0; i < order.length && picked.length < count; i += 1) {
    const s = order[i];
    if (picked.every((p) => Math.abs(p - s) >= w)) picked.push(s);
  }
  return picked.map((s) => {
    let min = Infinity;
    for (let i = s; i < s + w; i += 1) if (frames[i] < min) min = frames[i];
    return { start: s, seconds: (s * step) / fps, mean: means[s], min };
  });
};

// "better=90,75,85" lines (new lines or semicolons between them) -> Map of lower-cased tier name to { minMean,
// minFrameScore, minP1 }. A later line for the same tier wins. Any line that is not a name, "=" and three numbers from 0 to
// 100 gives { error } (the plugin fails the job on a bad input value, as it does for the minimums).
const parseTierThresholds = (text) => {
  const tiers = new Map();
  const lines = String(text === undefined || text === null ? '' : text).split(/[\n;]+/);
  for (let i = 0; i < lines.length; i += 1) {
    const entry = lines[i].trim();
    if (entry !== '') {
      const m = /^([^=]+)=(.*)$/.exec(entry);
      const name = m ? m[1].trim().toLowerCase() : '';
      const parts = m ? m[2].split(',').map((p) => p.trim()) : [];
      const values = parts.map((p) => (/^\d+(\.\d+)?$/.test(p) ? Number(p) : NaN));
      if (name === '' || parts.length !== 3 || values.some((v) => !(v >= 0 && v <= 100))) {
        return { error: `"${entry}" is not a tier name, "=" and three numbers from 0 to 100 (mean,min,p1)` };
      }
      tiers.set(name, { minMean: values[0], minFrameScore: values[1], minP1: values[2] });
    }
  }
  return tiers;
};

// The library variable qualityTier, trimmed; '' when it is not set.
const tierOf = (args) => {
  try {
    const value = args.userVariables && args.userVariables.library && args.userVariables.library.qualityTier;
    return String(value === undefined || value === null ? '' : value).trim();
  } catch (e) {
    return '';
  }
};

// The filters that re-timestamp one input from its frame number (rate = { num, den }, e.g. 24000/1001). Both inputs get the
// same timebase first, so the result does not depend on the container. vmaf-pairing-test.sh runs this text through ffmpeg.
const retimeFilter = (rate) => `settb=1/${rate.num},setpts=N*${rate.den}`;

// The three quality checks. A score is rounded to a whole number (0.5 rounds up) before it is compared with its minimum, so a
// score that misses by a fraction of a point passes: 87.87 against a minimum of 88 passes, 87.49 does not. The mean is always
// checked; min and p1 only when their minimum is above 0. A score that is not a number fails.
// Borrowing: the points the rounded mean and p1 are above their minimums are a shared surplus; when it is at least the total of
// all the shortfalls, the short checks pass. The min never lends. When it is not enough, every short check fails.
// Returns { failed, savedByRounding, savedByBorrowing, surplus }: the texts of the checks that failed, of the checks that passed
// only because of the rounding and of those that passed only by borrowing, and the surplus points. fmt turns a score into text.
const checkScores = (scores, minimums, fmt = String) => {
  const failed = [];
  const savedByRounding = [];
  const short = [];
  let surplus = 0;
  let shortfall = 0;
  [
    ['mean', scores.mean, minimums.minMean, true, true],
    ['min', scores.min, minimums.minFrameScore, minimums.minFrameScore > 0, false],
    ['p1', scores.p1, minimums.minP1, minimums.minP1 > 0, true],
  ].forEach(([name, score, minimum, checked, lends]) => {
    if (!checked) return;
    const rounded = Math.round(score);
    const roundedText = Number.isFinite(rounded) ? ` (rounds to ${rounded})` : '';
    if (rounded >= minimum) {
      if (lends) surplus += rounded - minimum;
      if (!(score >= minimum)) savedByRounding.push(`${name} ${fmt(score)}${roundedText} against a minimum of ${minimum}`);
    } else if (Number.isFinite(rounded)) {
      shortfall += minimum - rounded;
      short.push(`${name} ${fmt(score)}${roundedText} is below the minimum ${minimum}`);
    } else {
      failed.push(`${name} ${fmt(score)} is below the minimum ${minimum}`);
    }
  });
  // the minimums may have decimals: allow for the floating point error of the sums
  const covered = shortfall <= surplus + 1e-9;
  if (!covered) failed.push(...short);
  return {
    failed,
    savedByRounding,
    savedByBorrowing: covered ? short : [],
    surplus,
  };
};

// Reads libvmaf's JSON log (pretty printed: one `"vmaf": <number>` line per frame, then pooled_metrics) without loading
// the whole file: a 2 hour 50 fps file has about 400,000 frames.
const readVmafLog = async (file) => {
  const fs = require('fs');
  const readline = require('readline');
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const frames = [];
  const pooled = {};
  let inPooled = false;
  let inVmaf = false;
  for await (const line of rl) {
    if (!inPooled) {
      const m = line.match(/^\s*"vmaf"\s*:\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*,?\s*$/);
      if (m) {
        frames.push(Number(m[1]));
      } else if (/^\s*"pooled_metrics"\s*:/.test(line)) {
        inPooled = true;
      }
    } else if (!inVmaf) {
      if (/^\s*"vmaf"\s*:\s*\{/.test(line)) inVmaf = true;
    } else {
      if (/^\s*\}/.test(line)) break;
      const kv = line.match(/^\s*"(min|max|mean|harmonic_mean)"\s*:\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/);
      if (kv) pooled[kv[1]] = Number(kv[2]);
    }
  }
  rl.close();
  stream.destroy();
  return { frames, pooled };
};

const percentile = (sorted, p) => {
  // p in percent; same interpolation as the shell: position (n-1)*p/100 between the two nearest sorted values
  const pos = ((sorted.length - 1) * p) / 100;
  const lo = Math.floor(pos);
  const hi = pos === lo ? lo : lo + 1;
  return pos === lo ? sorted[lo] : sorted[lo] * (hi - pos) + sorted[hi] * (pos - lo);
};

// ffprobe names to try, most likely first: the sibling of Tdarr's own ffmpeg ("tdarr-ffmpeg" gives "tdarr-ffprobe"), then the
// usual names on the PATH. One that is not there is skipped.
const ffprobeCandidates = (tdarrFfmpegPath) => {
  const path = require('path');
  const list = [];
  if (tdarrFfmpegPath) {
    const base = path.basename(String(tdarrFfmpegPath));
    if (/ffmpeg/i.test(base)) {
      const dir = path.dirname(String(tdarrFfmpegPath));
      const sibling = base.replace(/ffmpeg/i, 'ffprobe');
      list.push(dir === '.' ? sibling : path.join(dir, sibling));
    }
  }
  list.push('tdarr-ffprobe', 'ffprobe');
  return list.filter((c, i) => list.indexOf(c) === i);
};

// The packet count in ffprobe's csv output. On some files the line ends with a separator for an empty trailing field ("57052,",
// reported on a 4K Dolby Vision / HDR10 file; the cause is not confirmed), so only the text before the first comma is the count.
// NaN when that is not a plain whole number.
const parseFrameCount = (text) => {
  const first = String(text).trim().split('\n')[0].split(',')[0].trim();
  return /^\d+$/.test(first) ? Number(first) : NaN;
};

// Number of packets in the first video stream of a file ({ frames, tool } or { error }). Reads the whole file once without
// decoding it. Matroska stores one frame per block, so packets are frames; a container with a different layout would need
// another way to count.
const countVideoFrames = async ({ tdarrFfmpegPath, file, timeoutMs }) => {
  const { spawn } = require('child_process');
  const candidates = ffprobeCandidates(tdarrFfmpegPath);
  const errors = [];
  for (let c = 0; c < candidates.length; c += 1) {
    const tool = candidates[c];
    // eslint-disable-next-line no-await-in-loop
    const outcome = await new Promise((resolve) => {
      let child;
      let out = '';
      let err = '';
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch (e) { /* already gone */ }
        finish({ error: `timed out after ${Math.round(timeoutMs / 1000)} s` });
      }, timeoutMs);
      try {
        child = spawn(tool, ['-v', 'error', '-count_packets', '-select_streams', 'v:0',
          '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', file]);
      } catch (e) {
        finish({ error: `could not start: ${e.message}`, missing: true });
        return;
      }
      child.on('error', (e) => finish({ error: e.code === 'ENOENT' ? 'not found' : e.message, missing: e.code === 'ENOENT' }));
      child.stdout.on('data', (d) => { out += d.toString(); });
      child.stderr.on('data', (d) => { if (err.length < 400) err += d.toString(); });
      child.on('close', (code) => {
        const frames = parseFrameCount(out);
        if (code !== 0) finish({ error: `exit code ${code}${err ? ` (${err.trim().slice(0, 200)})` : ''}` });
        else if (!Number.isInteger(frames) || frames <= 0) finish({ error: `unreadable output "${out.trim().slice(0, 80)}"` });
        else finish({ frames });
      });
    });
    if (outcome.frames !== undefined) return { frames: outcome.frames, tool };
    errors.push(`${tool}: ${outcome.error}`);
    if (!outcome.missing) break; // the tool ran and failed: another ffprobe will not fare better
  }
  return { error: errors.join('; ') };
};

// NVDEC decoder (FFmpeg's <codec>_cuvid) for a codec_name ffprobe reports. A codec that is not here has no decoder this plugin
// will use: on the GPU path that file is decoded on the CPU and uploaded. All of these exist in the tdarr-vmaf-cuda build (checked on
// naples with `ffmpeg-vmaf-cuda -decoders`, av1_cuvid included); whether the GPU supports a given profile is up to the card.
const CUVID_DECODERS = {
  h264: 'h264_cuvid',
  hevc: 'hevc_cuvid',
  av1: 'av1_cuvid',
  vp9: 'vp9_cuvid',
  vp8: 'vp8_cuvid',
  vc1: 'vc1_cuvid',
  mpeg1video: 'mpeg1_cuvid',
  mpeg2video: 'mpeg2_cuvid',
  mpeg4: 'mpeg4_cuvid',
  mjpeg: 'mjpeg_cuvid',
};

// Codec, width, height, pixel format of the first video stream, read with ffprobe ({ codec, width, height, pix_fmt, tool } or { error }).
const probeVideoGeometry = async ({ tdarrFfmpegPath, file, timeoutMs }) => {
  const { spawn } = require('child_process');
  const candidates = ffprobeCandidates(tdarrFfmpegPath);
  const errors = [];
  for (let c = 0; c < candidates.length; c += 1) {
    const tool = candidates[c];
    // eslint-disable-next-line no-await-in-loop
    const outcome = await new Promise((resolve) => {
      let child;
      let out = '';
      let err = '';
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch (e) { /* already gone */ }
        finish({ error: `timed out after ${Math.round(timeoutMs / 1000)} s` });
      }, timeoutMs);
      try {
        child = spawn(tool, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height,pix_fmt',
          '-of', 'json', file]);
      } catch (e) {
        finish({ error: `could not start: ${e.message}`, missing: true });
        return;
      }
      child.on('error', (e) => finish({ error: e.code === 'ENOENT' ? 'not found' : e.message, missing: e.code === 'ENOENT' }));
      child.stdout.on('data', (d) => { out += d.toString(); });
      child.stderr.on('data', (d) => { if (err.length < 400) err += d.toString(); });
      child.on('close', (code) => {
        if (code !== 0) {
          finish({ error: `exit code ${code}${err ? ` (${err.trim().slice(0, 200)})` : ''}` });
          return;
        }
        let stream;
        try {
          stream = (JSON.parse(out).streams || [])[0];
        } catch (e) {
          finish({ error: `unreadable output "${out.trim().slice(0, 80)}"` });
          return;
        }
        if (!stream || !Number.isInteger(stream.width) || !Number.isInteger(stream.height) || stream.width <= 0 || stream.height <= 0) {
          finish({ error: `no video size in "${out.trim().replace(/\s+/g, ' ').slice(0, 80)}"` });
        } else {
          finish({ codec: String(stream.codec_name || ''), width: stream.width, height: stream.height, pix_fmt: String(stream.pix_fmt || '') });
        }
      });
    });
    if (outcome.width !== undefined) return { ...outcome, tool };
    errors.push(`${tool}: ${outcome.error}`);
    if (!outcome.missing) break;
  }
  return { error: errors.join('; ') };
};

// What to do about the sizes of the reference and the working file ({ width, height } each):
//   { kind: 'same' }
//   { kind: 'refcrop', top, bottom, left, right }  the working file is a centered crop of the reference: crop the reference
//   { kind: 'padcrop', top, bottom, left, right }  the reference is a centered crop of the working file (the working file is
//                                                  padded): crop the working file back to the reference's size
//   { kind: 'mismatch', reason }                   anything else: not scored
// Centered: the margin on each side, (larger - smaller) / 2, is a whole even number of pixels (so the chroma planes of 4:2:0
// video line up and the GPU and CPU crops are the same).
const planGeometry = (ref, dist) => {
  if (ref.width === dist.width && ref.height === dist.height) return { kind: 'same' };
  const sizes = `reference ${ref.width}x${ref.height}, working file ${dist.width}x${dist.height}`;
  const dw = ref.width - dist.width; // positive: the reference is wider
  const dh = ref.height - dist.height;
  if ((dw > 0 && dh < 0) || (dw < 0 && dh > 0)) {
    return { kind: 'mismatch', reason: `one file is wider and the other is taller (${sizes})` };
  }
  if (dw % 4 !== 0 || dh % 4 !== 0) {
    return { kind: 'mismatch', reason: `the size difference (${Math.abs(dw)} px wide, ${Math.abs(dh)} px high) does not give a whole, even margin on each side (${sizes})` };
  }
  const refLarger = dw >= 0 && dh >= 0;
  const w = Math.abs(dw) / 2;
  const h = Math.abs(dh) / 2;
  return { kind: refLarger ? 'refcrop' : 'padcrop', top: h, bottom: h, left: w, right: w };
};

const UNSCORED_TEXT = 'UNSCORED: geometry mismatch';
const UNSCORED_TAG_TEXT = 'UNSCORED: tag/geometry mismatch';

// "L,T,R,B" (left, top, right, bottom; whole pixels) -> { left, top, right, bottom }; null when it is not four whole numbers.
const parseMargins = (text) => {
  const m = /^\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*$/.exec(String(text));
  return m ? { left: Number(m[1]), top: Number(m[2]), right: Number(m[3]), bottom: Number(m[4]) } : null;
};

// The sizes of the reference and the working file ({ width, height } each) and the text of the TDARR_CROP and TDARR_PAD tags
// (undefined when a tag is not on the file; that one then counts as 0,0,0,0), worked out like planGeometry:
//   { kind: 'crop', ref, dist, width, height }  ref: margins to cut from the reference (TDARR_CROP), or null when it is 0,0,0,0;
//                                               dist: margins to cut from the working file (TDARR_PAD), or null; width and height:
//                                               the size both end up at (the same, or the pair is a mismatch)
//   { kind: 'mismatch', reason }                a tag that is not four whole numbers, an odd margin (so the chroma planes of 4:2:0
//                                               video would not line up), a margin that leaves nothing, or inner sizes that differ
const planTagGeometry = (ref, dist, cropText, padText) => {
  const zero = { left: 0, top: 0, right: 0, bottom: 0 };
  const margins = {};
  const tags = [['TDARR_CROP', cropText], ['TDARR_PAD', padText]];
  for (let i = 0; i < tags.length; i += 1) {
    const [name, text] = tags[i];
    if (text === undefined) {
      margins[name] = zero;
    } else {
      const m = parseMargins(text);
      if (!m) return { kind: 'mismatch', reason: `${name} "${String(text).trim().slice(0, 60)}" is not four whole numbers L,T,R,B` };
      if ([m.left, m.top, m.right, m.bottom].some((v) => v % 2 !== 0)) {
        return { kind: 'mismatch', reason: `${name} "${String(text).trim()}" has an odd margin; each margin must be an even number of pixels` };
      }
      margins[name] = m;
    }
  }
  const crop = margins.TDARR_CROP;
  const pad = margins.TDARR_PAD;
  const refW = ref.width - crop.left - crop.right;
  const refH = ref.height - crop.top - crop.bottom;
  const distW = dist.width - pad.left - pad.right;
  const distH = dist.height - pad.top - pad.bottom;
  if (!(refW > 0 && refH > 0 && distW > 0 && distH > 0)) {
    return { kind: 'mismatch', reason: `the margins leave no picture (reference ${ref.width}x${ref.height} minus TDARR_CROP is ${refW}x${refH}, working file ${dist.width}x${dist.height} minus TDARR_PAD is ${distW}x${distH})` };
  }
  if (refW !== distW || refH !== distH) {
    return { kind: 'mismatch', reason: `the reference (${ref.width}x${ref.height}) minus TDARR_CROP is ${refW}x${refH} but the working file (${dist.width}x${dist.height}) minus TDARR_PAD is ${distW}x${distH}` };
  }
  const isZero = (m) => m.left === 0 && m.top === 0 && m.right === 0 && m.bottom === 0;
  return { kind: 'crop', ref: isZero(crop) ? null : crop, dist: isZero(pad) ? null : pad, width: refW, height: refH };
};

// For a tag plan whose cropped reference width NVDEC cannot be trusted with: leave the reference whole and crop the working file
// by (TDARR_PAD - TDARR_CROP) instead, which gives the reference's full frame. plan is planTagGeometry's { kind: 'crop' } result
// with a reference crop, ref the reference's size. A mismatch when the pad does not cover the crop on every side.
const uncropReference = (plan, ref) => {
  const sides = ['left', 'top', 'right', 'bottom'];
  const pad = plan.dist || { left: 0, top: 0, right: 0, bottom: 0 };
  const extra = {};
  sides.forEach((side) => { extra[side] = pad[side] - plan.ref[side]; });
  if (sides.some((side) => extra[side] < 0)) {
    return { kind: 'mismatch', reason: `TDARR_CROP leaves the reference ${plan.width} px wide, not a multiple of 8, which the GPU crop cannot be trusted with, and TDARR_PAD does not cover the crop, so the reference cannot stay whole` };
  }
  const none = sides.every((side) => extra[side] === 0);
  return { kind: 'crop', ref: null, dist: none ? null : extra, width: ref.width, height: ref.height, uncropped: true };
};

// ffmpeg's ffmetadata text: "KEY=value" lines before the first [SECTION], with \ = ; # and newline escaped by a backslash.
// Same as in Tag VMAF Score (copied there from Tag Output Metadata), so this plugin does not depend on another plugin file.
const parseFfmetadata = (text) => {
  const unescape = (str) => str.replace(/\\(.)/g, '$1');
  const found = {};
  for (const rawLine of String(text).split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line.startsWith('[')) break;
    if (line !== '' && !line.startsWith(';') && !line.startsWith('#')) {
      let eq = -1;
      for (let i = 0; i < line.length; i += 1) {
        if (line[i] === '\\') {
          i += 1;
        } else if (line[i] === '=') {
          eq = i;
          break;
        }
      }
      if (eq > 0) found[unescape(line.slice(0, eq)).toUpperCase()] = unescape(line.slice(eq + 1));
    }
  }
  return found;
};

// The global tags of a file as { UPPERCASE_NAME: value } and where they were read from ({ tags, from }). Read with ffmpeg (Tdarr's, the
// one in args.ffmpegPath); if that cannot be run or fails, from the probe data Tdarr holds for the working file, which can be older
// than the file; if there is neither, no tags.
const readGlobalTags = async ({ args, file, timeoutMs }) => {
  const viaFfmpeg = await new Promise((resolve) => {
    if (!args.ffmpegPath) {
      resolve(null);
      return;
    }
    const { spawn } = require('child_process');
    let out = '';
    let child;
    let timer;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (e) { /* already gone */ }
      finish(null);
    }, timeoutMs);
    try {
      child = spawn(args.ffmpegPath, ['-nostdin', '-v', 'error', '-i', file, '-f', 'ffmetadata', '-']);
    } catch (e) {
      finish(null);
      return;
    }
    child.on('error', () => finish(null));
    child.stdout.on('data', (d) => { if (out.length < 1000000) out += d.toString(); });
    child.on('close', (code) => finish(code === 0 ? parseFfmetadata(out) : null));
  });
  if (viaFfmpeg !== null) return { tags: viaFfmpeg, from: 'the file (ffmpeg)' };
  const probe = args.inputFileObj && args.inputFileObj.ffProbeData;
  const tags = {};
  Object.keys((probe && probe.format && probe.format.tags) || {}).forEach((k) => {
    tags[k.toUpperCase()] = String(probe.format.tags[k]);
  });
  return { tags, from: 'the probe data (ffmpeg could not read the file)' };
};

const plugin = async (args) => {
  const lib = require('../../../../../methods/lib')();
  args.inputs = lib.loadDefaultValues(args.inputs, details);

  const fs = require('fs');
  const path = require('path');
  const { CLI } = require('../../../../FlowHelpers/1.0.0/cliUtils');

  const log = (m) => args.jobLog(`Run VMAF: ${m}`);
  const fail = (m) => { throw new Error(`Run VMAF Quality Check: ${m}`); };

  const pixelFormat = String(args.inputs.pixelFormat).trim();
  const model = String(args.inputs.model).trim();
  let minMean = num(args.inputs.minMean);
  let minFrameScore = num(args.inputs.minFrameScore);
  let minP1 = num(args.inputs.minP1);
  const ffmpegPath = String(args.inputs.ffmpegPath).trim();
  const flockPath = String(args.inputs.flockPath).trim();
  const lockFile = String(args.inputs.lockFile).trim();
  const nodeName = (() => {
    try {
      return String((args.configVars && args.configVars.config && args.configVars.config.nodeName)
        || (args.config && args.config.nodeName) || '').trim();
    } catch (e) { return ''; }
  })();
  const cpuLockFile = String(args.inputs.cpuLockFile === undefined || args.inputs.cpuLockFile === null ? '' : args.inputs.cpuLockFile)
    .trim().replace(/\{node\}/g, (nodeName || 'unknown-node').replace(/[^A-Za-z0-9._-]/g, '_'));
  const reservationDir = String(args.inputs.reservationDir === undefined || args.inputs.reservationDir === null ? '' : args.inputs.reservationDir).trim();
  // This node's Route VMAF Job reservation, removed when the CPU score ends if it names this job (see Route VMAF Job).
  const releaseReservation = () => {
    if (reservationDir === '' || nodeName === '') return;
    const d = path.join(reservationDir, nodeName.toLowerCase());
    try {
      const owner = JSON.parse(fs.readFileSync(path.join(d, 'owner.json'), 'utf8'));
      const jobId = String((args.job && args.job.jobId) || '');
      if (String(owner.jobId) !== jobId) return;
      const aside = `${d}.released-${jobId}-${Date.now()}`;
      fs.renameSync(d, aside);
      fs.rmSync(aside, { recursive: true, force: true });
      log(`released this node's VMAF CPU reservation (${d})`);
    } catch (e) {
      if (e.code !== 'ENOENT') log(`could not release the reservation in ${d}: ${e.code || e.message}`);
    }
  };
  const tempDir = String(args.inputs.tempDir).trim().replace(/\/+$/, '') || '/';
  const nodeGpuDevice = String(process.env.VMAF_NODE_GPU_DEVICE || '').trim();
  const gpuDevices = (nodeGpuDevice || String(args.inputs.gpuDevice)).split(',').map((d) => d.trim()).filter((d) => d !== '');
  const cudaDevice = String(process.env.VMAF_NODE_CUDA_DEVICE || '').trim();
  if (cudaDevice !== '' && !/^[A-Za-z0-9-]+(,[A-Za-z0-9-]+)*$/.test(cudaDevice)) fail(`VMAF_NODE_CUDA_DEVICE "${cudaDevice}" is not a GPU UUID or number`);
  const gpuOnly = String(args.inputs.gpuOnly) === 'true';
  const keepLogDir = String(args.inputs.keepLogDir === undefined || args.inputs.keepLogDir === null ? '' : args.inputs.keepLogDir).trim();
  const cpuPercent = num(args.inputs.cpuPercent);
  const frameStep = num(args.inputs.frameStep);
  const unscoredOutput = num(args.inputs.unscoredOutput);

  if (!['yuv420p', 'yuv420p10le'].includes(pixelFormat)) fail(`unknown pixel format "${pixelFormat}"`);
  if (!['default', 'vmaf_4k_v0.6.1'].includes(model)) fail(`unknown model "${model}"`);
  if (!Number.isFinite(minMean)) fail(`minimum mean "${args.inputs.minMean}" is not a number`);
  if (!Number.isFinite(minFrameScore)) fail(`minimum frame score "${args.inputs.minFrameScore}" is not a number`);
  if (!Number.isFinite(minP1)) fail(`minimum p1 "${args.inputs.minP1}" is not a number`);
  // Minimums per quality tier: a set and listed qualityTier replaces the three minimums above (see the header).
  const tierList = parseTierThresholds(args.inputs.tierThresholds);
  if (tierList.error) fail(`minimums per quality tier: ${tierList.error}`);
  let tierNote = '';
  if (tierList.size > 0) {
    const tier = tierOf(args);
    const listed = tier !== '' ? tierList.get(tier.toLowerCase()) : undefined;
    if (listed) {
      ({ minMean, minFrameScore, minP1 } = listed);
      tierNote = ` (tier ${tier}, from the tier list)`;
    } else {
      tierNote = tier === '' ? ' (qualityTier is not set, so the minimum inputs are used)'
        : ` (tier ${tier} is not in the tier list, so the minimum inputs are used)`;
    }
  }
  if (!Number.isInteger(cpuPercent) || cpuPercent < 1 || cpuPercent > 100) fail(`CPU path: percent of the node CPUs "${args.inputs.cpuPercent}" is not a whole number from 1 to 100`);
  if (unscoredOutput !== 1 && unscoredOutput !== 2) fail(`Output for an unscored file "${args.inputs.unscoredOutput}" is not 1 or 2`);
  if (!Number.isInteger(frameStep) || frameStep < 1 || frameStep > 10) fail(`CPU path: score every Nth frame "${args.inputs.frameStep}" is not a whole number from 1 to 10`);
  const countBelow = parseCountBelow(args.inputs.countBelow);
  if (!Array.isArray(countBelow)) fail(`Count frames below "${args.inputs.countBelow}": ${countBelow.error}`);
  const worstSeconds = parseWorstSeconds(args.inputs.worstSeconds);
  if (typeof worstSeconds !== 'number') fail(`Worst stretches: window length ${worstSeconds.error}`);
  const worstCount = parseWorstCount(args.inputs.worstCount);
  if (typeof worstCount !== 'number') fail(`Worst stretches: how many ${worstCount.error}`);
  // the log path is written into ffmpeg's filter graph, where ':' ',' ';' quotes and spaces are special
  if (!/^[A-Za-z0-9_./-]+$/.test(tempDir)) fail(`tempDir "${tempDir}" may only contain letters, digits, / . _ -`);

  const originalFile = args.originalLibraryFile && args.originalLibraryFile._id;
  const distorted = args.inputFileObj._id;
  // the reference: the file named in the input when it is there, else the original library file
  let reference = originalFile;
  let referenceKind = 'original';
  const wanted = String(args.inputs.referenceFile === undefined || args.inputs.referenceFile === null ? '' : args.inputs.referenceFile).trim();
  if (wanted === '' || wanted === 'undefined' || wanted === 'null') {
    log('no reference file set (no video-only file from Split Streams): scoring against the original library file');
  } else if (!fs.existsSync(wanted)) {
    log(`warning: the reference file ${wanted} does not exist on this node: scoring against the original library file instead`);
  } else {
    reference = wanted;
    referenceKind = 'video-only';
    log(`reference file: ${wanted}`);
  }
  // A denoised encode is scored against the denoised source Set Video Encoder saved, not against the noisy one.
  const flowVars = (args.variables && args.variables.user) || {};
  // A Dolby Vision Profile 5 encode is scored the same way, against the converted source, denoised or not.
  const denoisedEncode = String(flowVars.denoise) === 'true';
  const convertedEncode = String(flowVars.tdarrDoviProfile) === '5';
  if (denoisedEncode || convertedEncode) {
    // one naming rule and one completeness check, shared with the plugin that writes the file
    const enc = require('../../setVideoEncoderCpuDecode/1.0.0/index');
    const source = String(flowVars.videoOnlySource || '').trim() || wanted;
    const how = denoisedEncode ? 'encoded with denoising' : 'converted from Dolby Vision Profile 5';
    if (source === '') fail(`this file was ${how}, but there is no video-only source to find its reference by`);
    const denoised = enc.referencePathFor(source);
    const ffprobe = enc.ffprobeFor(args.ffmpegPath);
    const have = await enc.videoSecondsOf(ffprobe, denoised);
    const need = await enc.videoSecondsOf(ffprobe, source);
    // no falling back to another file here: the score would be meaningless
    if (!(have > 0) || have < need - 1) {
      fail(`this file was ${how} and its reference is ${have > 0 ? `only ${have} s of ${need} s` : 'missing'}: ${denoised}`);
    }
    reference = denoised;
    if (convertedEncode) {
      referenceKind = denoisedEncode ? 'converted and denoised source' : 'converted source';
      log(`Dolby Vision Profile 5 encode: scoring against the ${referenceKind} ${denoised}`);
    } else {
      referenceKind = 'denoised source';
      log(`denoised encode: scoring against ${denoised}`);
    }
  }
  if (!reference || !fs.existsSync(reference)) fail(`the original file ${reference} does not exist on this node`);
  if (!fs.existsSync(distorted)) fail(`the working file ${distorted} does not exist on this node`);
  if (!fs.existsSync(ffmpegPath)) fail(`${ffmpegPath} does not exist on this node (is the tdarr-vmaf-cuda overlay installed?)`);

  // Frame size (see the header): the same, a centered crop or pad, or not scorable. Done before the frame count, so a file that
  // will not be scored does not cost a read of both files.
  // What is cut from each file before scoring. ref and dist are { top, bottom, left, right, codec } or null (that file is not cropped);
  // width and height are the size both end up at. geomSource says where the margins came from: 'tag', 'centered' or null.
  const crops = { ref: null, dist: null, width: 0, height: 0 };
  let geomSource = null;
  let refUncropped = false;
  // codec and pixel format of each file, for the GPU path's choice of decoder; null when they could not be read
  const video = { ref: null, dist: null };
  const gpuDevice = gpuDevices.find((d) => fs.existsSync(d));
  const gpuDeviceThere = gpuDevice !== undefined;
  let noGpuText = 'no GPU device file is set';
  if (gpuDevices.length === 1) noGpuText = `${gpuDevices[0]} does not exist on this node`;
  if (gpuDevices.length > 1) noGpuText = `none of ${gpuDevices.join(', ')} exists on this node`;
  if (nodeGpuDevice !== '') log(`VMAF_NODE_GPU_DEVICE is set on this node: the GPU device file is ${nodeGpuDevice}`);
  {
    const [refGeo, distGeo] = await Promise.all([reference, distorted].map((file) => probeVideoGeometry({
      tdarrFfmpegPath: args.ffmpegPath, file, timeoutMs: 5 * 60 * 1000,
    })));
    if (!refGeo.error) video.ref = refGeo;
    if (!distGeo.error) video.dist = distGeo;
    if (refGeo.error || distGeo.error) {
      log(`warning: could not compare frame sizes (reference: ${refGeo.error || `${refGeo.width}x${refGeo.height}`}; working file: ${distGeo.error || `${distGeo.width}x${distGeo.height}`}); scoring anyway`);
    } else {
      const found = await readGlobalTags({ args, file: distorted, timeoutMs: 60 * 1000 });
      const cropTag = found.tags.TDARR_CROP;
      const padTag = found.tags.TDARR_PAD;
      const haveTags = cropTag !== undefined || padTag !== undefined;
      let plan;
      if (haveTags) {
        log(`the working file carries ${cropTag !== undefined ? `TDARR_CROP=${cropTag}` : 'no TDARR_CROP (counted as 0,0,0,0)'} and `
          + `${padTag !== undefined ? `TDARR_PAD=${padTag}` : 'no TDARR_PAD (counted as 0,0,0,0)'} (read from ${found.from}); these give the margins`);
        plan = planTagGeometry(refGeo, distGeo, cropTag, padTag);
      } else {
        plan = planGeometry(refGeo, distGeo);
        if (plan.kind !== 'same') {
          log(`no TDARR_CROP or TDARR_PAD tag on the working file (read from ${found.from}): the margins are taken as centered, from the frame sizes`);
        }
        if (plan.kind === 'refcrop' || plan.kind === 'padcrop') {
          const m = { top: plan.top, bottom: plan.bottom, left: plan.left, right: plan.right };
          plan = {
            kind: 'crop',
            ref: plan.kind === 'refcrop' ? m : null,
            dist: plan.kind === 'padcrop' ? m : null,
            width: Math.min(refGeo.width, distGeo.width),
            height: Math.min(refGeo.height, distGeo.height),
          };
        }
      }
      // NVDEC would do this crop only when this pair is going to be scored on the GPU (see the header)
      if (haveTags && plan.kind === 'crop' && plan.ref && plan.width % 8 !== 0 && gpuDeviceThere
        && CUVID_DECODERS[refGeo.codec] !== undefined) {
        plan = uncropReference(plan, refGeo);
        refUncropped = plan.uncropped === true;
      }
      if (plan.kind === 'mismatch') {
        const text = haveTags ? UNSCORED_TAG_TEXT : UNSCORED_TEXT;
        log(`${haveTags ? 'the TDARR_CROP / TDARR_PAD tags do not fit the files' : 'frame sizes differ and the working file is not a centered crop or pad of the reference'}: ${plan.reason}; NOT scoring, `
          + `TDARR_VMAF_SCORE will be "${text}"; leaving through output ${unscoredOutput}`);
        args.variables = args.variables || {};
        if (!args.variables.user) args.variables.user = {};
        ['vmafMean', 'vmafMin', 'vmafP1', 'vmafBelow', 'vmafWorst', 'vmafStep', 'vmafGeom'].forEach((k) => { delete args.variables.user[k]; });
        args.variables.user.vmafUnscored = text;
        return { outputFileObj: args.inputFileObj, outputNumber: unscoredOutput, variables: args.variables };
      }
      geomSource = haveTags ? 'tag' : (plan.kind === 'crop' ? 'centered' : null);
      const part = (m) => `top ${m.top}, bottom ${m.bottom}, left ${m.left}, right ${m.right} px`;
      if (refUncropped) {
        log(`TDARR_CROP would leave the reference a width that is not a multiple of 8, so the reference is not cropped; `
          + `${plan.dist ? `the working file is cropped by ${part(plan.dist)} back to the reference's ${refGeo.width}x${refGeo.height}` : `both are scored whole, ${refGeo.width}x${refGeo.height}`}`);
        if (plan.dist) crops.dist = { ...plan.dist, codec: distGeo.codec };
        crops.width = plan.width;
        crops.height = plan.height;
      } else if (plan.kind === 'same') {
        log(`both files are ${refGeo.width}x${refGeo.height}`);
      } else if (!plan.ref && !plan.dist) {
        log(`both files are ${refGeo.width}x${refGeo.height}; the tags say nothing is cropped or padded`);
      } else {
        if (plan.ref) {
          crops.ref = { ...plan.ref, codec: refGeo.codec };
          log(haveTags
            ? `the reference (${refGeo.width}x${refGeo.height}) is cropped by ${part(plan.ref)} (TDARR_CROP) before scoring`
            : `the working file (${distGeo.width}x${distGeo.height}) is a centered crop of the reference (${refGeo.width}x${refGeo.height}): `
              + `the reference is cropped by ${part(plan.ref)} before scoring`);
        }
        if (plan.dist) {
          crops.dist = { ...plan.dist, codec: distGeo.codec };
          log(haveTags
            ? `the working file (${distGeo.width}x${distGeo.height}) is cropped by ${part(plan.dist)} (TDARR_PAD) before scoring, so the pad is not scored`
            : `the working file (${distGeo.width}x${distGeo.height}) is the reference (${refGeo.width}x${refGeo.height}) padded: `
              + `the working file is cropped by ${part(plan.dist)} before scoring, so the pad is not scored`);
        }
        crops.width = plan.width;
        crops.height = plan.height;
        log(`the inner pictures, ${crops.width}x${crops.height}, are scored`);
      }
    }
  }

  // Which way to score: the GPU path when the node has the NVIDIA device file, otherwise the CPU path. Decided once, here.
  const useGpu = gpuDeviceThere;
  // on the GPU path, the files NVDEC has no decoder for: decoded on the CPU and uploaded
  const onCpu = (side) => useGpu && video[side] !== null && CUVID_DECODERS[video[side].codec] === undefined;
  ['ref', 'dist'].filter(onCpu).forEach((side) => log(`no NVDEC decoder in this plugin's table for the codec "${video[side].codec}" of the `
    + `${side === 'ref' ? 'reference' : 'working file'}: it is decoded on the CPU and uploaded to the GPU`));
  if (gpuOnly && !useGpu) {
    releaseReservation();
    fail(`"GPU only" is on and this file would be scored on the CPU: ${noGpuText}`);
  }
  // the lock this run waits for: the GPU lock, or on the CPU path the CPU lock (one CPU score per node at a time)
  const runLock = useGpu ? lockFile : cpuLockFile;
  if (runLock !== '') {
    if (path.isAbsolute(flockPath)) {
      if (!fs.existsSync(flockPath)) fail(`${flockPath} does not exist on this node`);
    } else if (!String(process.env.PATH || '').split(':').some((d) => d && fs.existsSync(path.join(d, flockPath)))) {
      fail(`${flockPath} was not found on the PATH`);
    }
  }
  const os = require('os');
  const step = useGpu ? 1 : frameStep; // the GPU path scores every frame
  if (useGpu && frameStep > 1) log(`"score every Nth frame" is ${frameStep}, but the GPU path scores every frame`);
  const nodeCpus = Math.max(1, typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length);
  const cpuThreads = Math.max(1, Math.min(nodeCpus, Math.round((nodeCpus * cpuPercent) / 100)));
  log(useGpu
    ? `scoring on the GPU (libvmaf_cuda): ${gpuDevice} exists on this node`
    : `scoring on the CPU (libvmaf, ${cpuThreads} thread${cpuThreads === 1 ? '' : 's'} of ${nodeCpus}): ${noGpuText}`);

  // Frame rate of the first video stream as an exact fraction ("24000/1001"), from the probe data Tdarr already holds.
  const frameRateOf = (fileObj) => {
    const video = ((fileObj && fileObj.ffProbeData && fileObj.ffProbeData.streams) || []).find((s) => s.codec_type === 'video');
    if (!video) return null;
    for (const text of [video.avg_frame_rate, video.r_frame_rate]) {
      const m = String(text || '').trim().match(/^(\d+)(?:\/(\d+))?$/);
      if (m) {
        const rateNum = Number(m[1]);
        const rateDen = m[2] === undefined ? 1 : Number(m[2]);
        if (rateNum > 0 && rateDen > 0) return { num: rateNum, den: rateDen, text: `${rateNum}/${rateDen}`, fps: rateNum / rateDen };
      }
    }
    return null;
  };
  const refRate = frameRateOf(args.originalLibraryFile);
  const distRate = frameRateOf(args.inputFileObj);
  const rate = refRate || distRate;
  if (!rate) fail('could not read the frame rate of the original or the working file from their probe data');
  if (!refRate) log(`the original file has no usable frame rate in its probe data; using the working file's ${rate.text}`);
  if (refRate && distRate && Math.abs(refRate.fps - distRate.fps) / refRate.fps > 0.001) {
    log(`warning: the original runs at ${refRate.text} fps and the working file at ${distRate.text}; frames are paired by position, so a frame rate change will lower the score`);
  }

  // Same number of video frames in both files, or there is nothing meaningful to score (see the header). Done before the lock
  // so that waiting for another run's GPU time is not spent on a file that cannot be scored.
  {
    const countStarted = Date.now();
    const [refCount, distCount] = await Promise.all([reference, distorted].map((file) => countVideoFrames({
      tdarrFfmpegPath: args.ffmpegPath, file, timeoutMs: 30 * 60 * 1000,
    })));
    if (refCount.error || distCount.error) {
      log(`warning: could not compare frame counts (reference: ${refCount.error || refCount.frames}; working file: ${distCount.error || distCount.frames}); scoring anyway`);
    } else if (refCount.frames !== distCount.frames) {
      const diff = distCount.frames - refCount.frames;
      log(`frame counts differ: reference (${referenceKind}) ${refCount.frames}, working file ${distCount.frames} (${diff > 0 ? '+' : ''}${diff})`);
      fail(`the reference (${referenceKind}) has ${refCount.frames} video frames and the working file has ${distCount.frames}; frames are paired by number, so `
        + 'a score would not mean anything. Not running VMAF.');
    } else {
      log(`both files have ${refCount.frames} video frames (counted in ${Math.round((Date.now() - countStarted) / 100) / 10} s)`);
    }
  }

  const vmafLog = `${tempDir}/vmaf-${process.pid}-${Date.now()}.json`;
  const modelPart = model === 'default' ? '' : `model=version=${model}:`;
  // gives both inputs identical timestamps computed from the frame number, so libvmaf pairs frame N with frame N (see the header)
  const retime = retimeFilter(rate);
  // the crop of a CPU decoded file, in front of the file that is cropped (NVDEC crops in the decoder, below)
  const cpuCrop = (side) => (crops[side] ? `crop=${crops.width}:${crops.height}:${crops[side].left}:${crops[side].top},` : '');
  // one input of the GPU graph: an NVDEC frame is on the card already, a CPU decoded one is cropped here and uploaded
  const gpuChain = (side) => {
    const upload = onCpu(side)
      ? `${cpuCrop(side)}${retime},format=${/p1[0246]|^p01/.test(video[side].pix_fmt || '') ? 'p010le' : 'nv12'},hwupload_cuda`
      : retime;
    return `${upload},scale_cuda=format=${pixelFormat}`;
  };
  const filter = useGpu
    ? `[0:v]${gpuChain('ref')}[ref];[1:v]${gpuChain('dist')}[dist];`
      + `[dist][ref]libvmaf_cuda=${modelPart}log_path=${vmafLog}:log_fmt=json`
    : `[0:v]${cpuCrop('ref')}${retime},format=${pixelFormat}[ref];`
      + `[1:v]${cpuCrop('dist')}${retime},format=${pixelFormat}[dist];`
      + `[dist][ref]libvmaf=${modelPart}n_threads=${cpuThreads}${step > 1 ? `:n_subsample=${step}` : ''}:log_path=${vmafLog}:log_fmt=json`;
  // GPU crop: the file to be cropped goes through its NVDEC decoder with the decoder's own -crop (top x bottom x left x right),
  // which decodes only the cropped area and leaves the frames on the GPU, so the rest of the graph is unchanged
  const gpuIn = (side) => (useGpu && !onCpu(side)
    ? ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda',
      ...(crops[side] ? ['-c:v', CUVID_DECODERS[crops[side].codec], '-crop', `${crops[side].top}x${crops[side].bottom}x${crops[side].left}x${crops[side].right}`] : [])]
    : []);
  const ffArgs = [
    '-xerror', '-stats_period', '5',
    ...gpuIn('ref'), '-i', reference,
    ...gpuIn('dist'), '-i', distorted,
    '-an', '-filter_complex', filter, '-f', 'null', '-',
  ];

  // length of the video in seconds, for the percentage
  const durationOf = () => {
    const probe = args.inputFileObj.ffProbeData || {};
    const fromFormat = Number(probe.format && probe.format.duration);
    if (fromFormat > 0) return fromFormat;
    const video = (probe.streams || []).find((s) => s.codec_type === 'video' && Number(s.duration) > 0);
    if (video) return Number(video.duration);
    const fromMeta = Number(args.inputFileObj.meta && args.inputFileObj.meta.Duration);
    return fromMeta > 0 ? fromMeta : 0;
  };
  const duration = durationOf();

  log(`${model === 'default' ? 'default model' : model}, ${pixelFormat}, frames paired by number at ${rate.text} fps${step > 1 ? `, every ${ordinal(step)} frame scored` : ''}, minimum mean ${minMean}, min ${minFrameScore > 0 ? minFrameScore : 'not checked'}, p1 ${minP1 > 0 ? minP1 : 'not checked'}${tierNote}; `
    + `${distorted} against ${reference}${duration > 0 ? '' : ' (duration unknown, so no percentage)'}`);
  log(runLock !== '' ? `waiting for ${runLock} if another VMAF run holds it, then ${ffmpegPath} runs` : `${ffmpegPath} runs now (no CPU lock file is set)`);

  // The helper's updateETA stats outputFilePath on every progress tick and sends the worker that file's size and an estimated
  // final size (size / percentage, kept from the first tick unless the size changes), which the worker shows as the C: and T:
  // figures. This step writes no output file (ffmpeg runs with -f null), so it must not name the working file there: a finished
  // file would be read as a growing output and show nonsense like C:5000%. A path that never exists makes the helper send 0.
  const noOutputFile = `${vmafLog}.no-output-file`;
  if (useGpu && cudaDevice !== '') log(`VMAF_NODE_CUDA_DEVICE is set on this node: CUDA_VISIBLE_DEVICES=${cudaDevice}`);
  const cli = new CLI({
    cli: runLock !== '' ? flockPath : ffmpegPath,
    spawnArgs: runLock !== '' ? [runLock, ffmpegPath, ...ffArgs] : ffArgs,
    spawnOpts: useGpu && cudaDevice !== '' ? { env: { ...process.env, CUDA_VISIBLE_DEVICES: cudaDevice } } : {},
    jobLog: args.jobLog,
    outputFilePath: noOutputFile,
    inputFileObj: args.inputFileObj,
    logFullCliOutput: args.logFullCliOutput,
    updateWorker: args.updateWorker,
    args,
  });

  // Progress: ffmpeg prints "frame=  123 fps= 45 q=-0.0 size=N/A time=00:00:05.12 bitrate=N/A speed=1.5x" every 5 s.
  // This relies on Tdarr's CLI helper calling its parseOutput member for each chunk of output and having an updateETA
  // member (read on Tdarr master; on naples the worker row does show the percentage and fps). Without them the score is
  // still produced, only the percentage is missing. The helper itself recognises ffmpeg by program name only, so it does
  // nothing here.
  const startedAt = Date.now();
  const originalParse = cli.parseOutput;
  let scoring = false;
  let lastPercent = -1;
  cli.parseOutput = (data) => {
    try {
      if (typeof originalParse === 'function') originalParse.call(cli, data);
      const text = String(data);
      const times = [...text.matchAll(/time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/g)];
      if (times.length === 0) return;
      if (!scoring) {
        scoring = true;
        log(runLock !== '' ? `scoring started after ${Math.round((Date.now() - startedAt) / 1000)} s of waiting for the lock` : 'scoring started');
      }
      if (!(duration > 0)) return;
      const t = times[times.length - 1];
      const seconds = Number(t[1]) * 3600 + Number(t[2]) * 60 + Number(t[3]);
      const percentage = Math.min(99, Math.floor((100 * seconds) / duration));
      if (percentage <= lastPercent) return;
      lastPercent = percentage;
      const fps = [...text.matchAll(/fps=\s*([\d.]+)/g)];
      const update = { percentage };
      if (fps.length > 0) update.fps = Number(fps[fps.length - 1][1]);
      if (typeof args.updateWorker === 'function') {
        args.updateWorker(update);
        if (typeof cli.updateETA === 'function') Promise.resolve(cli.updateETA(percentage)).catch(() => {});
      }
    } catch (e) {
      // progress is cosmetic: never let it break the scoring
    }
  };

  let res;
  try {
    res = await cli.runCli();
    if (res.cliExitCode !== 0) {
      log(`ffmpeg-vmaf-cuda failed with exit ${res.cliExitCode} (${useGpu ? 'GPU' : 'CPU'} path)`);
      fail(`ffmpeg-vmaf-cuda failed with exit ${res.cliExitCode} (${useGpu ? 'GPU' : 'CPU'} path)`);
    }
    if (!fs.existsSync(vmafLog)) fail(`ffmpeg-vmaf-cuda finished but wrote no log at ${vmafLog}`);

    const { frames, pooled } = await readVmafLog(vmafLog);
    if (frames.length === 0) fail(`no per-frame vmaf scores in ${vmafLog}`);

    if (keepLogDir !== '') {
      try {
        const zlib = require('zlib');
        const pipeline = require('util').promisify(require('stream').pipeline);
        fs.mkdirSync(keepLogDir, { recursive: true });
        const name = path.parse(String(originalFile || distorted)).name.slice(0, 120);
        const jobId = String((args.job && args.job.jobId) || process.pid);
        const kept = path.join(keepLogDir, `${name}-${jobId}-${Date.now()}.vmaf.json.gz`);
        await pipeline(fs.createReadStream(vmafLog), zlib.createGzip(), fs.createWriteStream(kept));
        log(`per-frame log saved: ${kept}`);
      } catch (e) {
        log(`warning: could not save the per-frame log in ${keepLogDir}: ${e.message}`);
      }
    }

    const n = frames.length;
    const sorted = Float64Array.from(frames).sort();
    const mean = Number.isFinite(pooled.mean) ? pooled.mean : frames.reduce((a, b) => a + b, 0) / n;
    const min = Number.isFinite(pooled.min) ? pooled.min : sorted[0];
    const hmean = pooled.harmonic_mean;
    const p1 = percentile(sorted, 1);
    const f = (v) => (Number.isFinite(v) ? String(Number(v.toFixed(6))) : '');
    // frames scoring under each listed number (strictly below), counted from the per-frame scores
    // (with every Nth frame scored: the count among the frames scored times N, an estimate for the whole file)
    const belowParts = countBelow.map((t) => `below${t}=${frames.reduce((c, v) => (v < t ? c + 1 : c), 0) * step}`);
    log(`VMAF score: mean=${f(mean)} min=${f(min)} harmonic_mean=${f(hmean)} p1=${f(p1)} n=${n}`
      + `${belowParts.length > 0 ? ` ${belowParts.join(' ')}` : ''}`);
    if (step > 1) {
      log(`every ${ordinal(step)} frame was scored: n is the number of frames scored, the below counts are the counts among them times ${step} `
        + '(an estimate for the whole file), and min and p1 come from the frames scored only');
    }

    // the lowest-scoring stretches (see the header): windows of worstSeconds, counted in scored frames, none overlapping
    let worstText = '';
    if (worstCount > 0) {
      const windowFrames = Math.max(1, Math.round((worstSeconds * rate.fps) / step));
      const worst = findWorstWindows(frames, windowFrames, worstCount, step, rate.fps);
      worstText = worst.map((x) => `${clock(x.seconds)}/${x.mean.toFixed(1)}/${x.min.toFixed(1)}`).join(',');
      if (worst.length > 0) {
        log(`worst stretches (windows of ${worstSeconds} s = ${windowFrames} scored frame${windowFrames === 1 ? '' : 's'}, lowest ${worstCount}, none overlapping): `
          + `${worst.map((x) => `${clock(x.seconds)} mean ${x.mean.toFixed(1)} min ${x.min.toFixed(1)}`).join('; ')}`);
      }
    }

    const round2 = (v) => Math.round(v * 100) / 100;
    // Tag Output Metadata reads these from args.variables.user, the same place the step trail lives. They used to be set
    // directly on args.variables, where Tag Output Metadata never looked, so TDARR_VMAF_SCORE could not be written.
    args.variables = args.variables || {};
    if (!args.variables.user) args.variables.user = {};
    args.variables.user.vmafMean = round2(mean);
    args.variables.user.vmafMin = round2(min);
    args.variables.user.vmafP1 = round2(p1);
    delete args.variables.user.vmafUnscored; // a score from this run replaces an unscored result from an earlier one
    // the marker appended to the score: geom=... for each cropped file, then where the margins came from
    const geomFields = [];
    const marginsText = (m) => `${m.left},${m.top},${m.right},${m.bottom}`;
    if (crops.ref) geomFields.push(`geom=refcrop:${marginsText(crops.ref)}`);
    if (crops.dist) geomFields.push(`${crops.ref ? 'geom2' : 'geom'}=padcrop:${marginsText(crops.dist)}`);
    if (refUncropped) geomFields.push('geomref=uncropped');
    if (geomSource) geomFields.push(`geomsrc=${geomSource}`);
    if (geomFields.length > 0) args.variables.user.vmafGeom = geomFields.join(';');
    else delete args.variables.user.vmafGeom;
    if (step > 1) args.variables.user.vmafStep = step;
    else delete args.variables.user.vmafStep;
    if (belowParts.length > 0) args.variables.user.vmafBelow = belowParts.join(';');
    else delete args.variables.user.vmafBelow;
    if (worstText !== '') args.variables.user.vmafWorst = `worst=${worstText}`;
    else delete args.variables.user.vmafWorst;

    // Quality checks: every check that fails is listed, then the file leaves through output 2 (see the header). The scores are
    // rounded to whole numbers before they are compared (see checkScores).
    const {
      failed: failedChecks, savedByRounding, savedByBorrowing, surplus,
    } = checkScores({ mean, min, p1 }, { minMean, minFrameScore, minP1 }, f);
    if (savedByRounding.length > 0) log(`passed only because the scores are rounded to whole numbers before the comparison: ${savedByRounding.join('; ')}`);
    if (savedByBorrowing.length > 0) {
      log(`passed by borrowing from the mean and p1 surplus of ${Math.round(surplus * 100) / 100} point(s): ${savedByBorrowing.join('; ')}`);
    }

    if (typeof args.updateWorker === 'function') {
      try { args.updateWorker({ percentage: 100 }); } catch (e) { /* cosmetic */ }
    }
    if (failedChecks.length > 0) {
      log(`quality check FAILED (${failedChecks.length} of 3): ${failedChecks.join('; ')}; leaving through output 2`);
      return { outputFileObj: args.inputFileObj, outputNumber: 2, variables: args.variables };
    }
    log('quality check passed: mean'
      + `${minFrameScore > 0 ? ', min' : ''}${minP1 > 0 ? ', p1' : ''} `
      + `${savedByBorrowing.length > 0 ? 'pass with borrowing' : 'at or above their minimums'}; leaving through output 1`);
    return { outputFileObj: args.inputFileObj, outputNumber: 1, variables: args.variables };
  } finally {
    if (!useGpu) releaseReservation();
    try {
      fs.unlinkSync(vmafLog);
    } catch (e) {
      if (e.code !== 'ENOENT') log(`could not remove ${vmafLog}: ${e.message}`);
    }
  }
};

module.exports = {
  details, plugin, retimeFilter, checkScores, parseWorstSeconds, parseWorstCount, clock, findWorstWindows, parseFrameCount, countVideoFrames, planGeometry, planTagGeometry, uncropReference, parseMargins, readGlobalTags, probeVideoGeometry,
  CUVID_DECODERS, UNSCORED_TEXT, UNSCORED_TAG_TEXT,
};
