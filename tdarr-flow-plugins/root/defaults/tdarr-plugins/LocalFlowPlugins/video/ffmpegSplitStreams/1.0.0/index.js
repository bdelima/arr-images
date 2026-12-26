/**
 * Split Streams (ffmpeg) — Local Flow Plugin
 *
 * Reads the file ONCE and writes two Matroska files with one ffmpeg command (one input, two outputs, every stream copied):
 *
 *   1. the video-only file, which becomes the flow's working file (the Encoder works on this, never on the container);
 *   2. the audio+subs file, written to <Audio+Subs Cache Directory>/<original file name>-<job id>-audiosubs.mkv, where
 *      mkvmerge Execute (mode combine) finds it later and puts the pieces back together. Its path is stored in the Flow
 *      Variable user.audioSubsFile, which combine mode and Clean Up Audio+Subs Cache read.
 *
 * Why the job id is in the name: two jobs for the same file can be alive at once (Tdarr starts a new job for a file whose
 * job it lost, while the old job is still running somewhere). With the file name alone they shared one audio+subs file,
 * and the cleanup of one deleted the file the other was about to combine (job pWK9dQK, 2026-12-09). Without a job id
 * (args.job.jobId missing) the name is <original file name>-audiosubs.mkv, as before.
 *
 * Why one command: a large remux on a hard drive takes minutes to read, and two separate passes (what the two
 * mkvmerge Execute modes audioSubs and video did) read the whole file twice. mkvmerge cannot write two outputs from
 * one read; ffmpeg can.
 *
 * Which streams go where comes from the ffmpeg command that Begin Command and the Remove Stream plugins built
 * (args.variables.ffmpegCommand.streams): the first video stream goes to the video file; every audio and subtitle
 * stream that is not marked removed goes to the audio+subs file, in source order. Streams that are removed, attachments
 * (fonts, cover images) and data streams are left out. The title and global tags are not touched here: they are removed
 * by the combine step (mkvmerge --title "" --no-global-tags). Stream language, title and default/forced flags are
 * copied. Each audio and subtitle stream is given its own default flag explicitly: left to itself the ffmpeg command line
 * tool marks the first stream of a type as default when the file gets two or more of that type and none is flagged.
 * Chapters are copied into both files (mkvmerge Execute combine takes the set in the audio+subs file).
 *
 * The path of the video-only file is also stored in the Flow Variable user.videoOnlySource, so the Validator can score the
 * encode against it (Run VMAF Quality Check, Reference file) instead of against the much larger original.
 *
 * Audio timestamps. Some sources hold audio packet timestamps that jump about (job Xbvg1K3, a 2012 mkvmerge 3.3.0 file: the DTS
 * track stepped back in 33 places, up to 92 ms off, with all of its audio there), and the stream copy answers "Non-monotonic DTS;
 * ... changing to ..." and gives several packets one timestamp. Every packet of a DTS, AC-3, E-AC-3, AAC or TrueHD track holds
 * the same number of samples, so packet N belongs at first timestamp + N * samples / sample rate. The samples per packet are
 * read with ffprobe from the stream's first frames, and the audio+subs output gets the setts bitstream filter, which moves each
 * packet to that place when it is less than "Audio Timestamp Limit" away from it (default 150 ms) and otherwise keeps the
 * source's timestamp. A real gap or overlap in a track smaller than the limit is therefore smoothed away, and the audio after
 * it is off by that much. 0 turns this off. Other codecs, AVI input, and a stream ffprobe cannot read are copied as before. If
 * ffmpeg fails with the filters in the command, it is run again without them.
 *
 * Video packet list. The same command has a third output, -f framecrc, that lists every video packet's timestamp and size. Its
 * path is stored in the Flow Variable user.videoPacketList, and Set Quality With Node Offset measures the source's peak bitrate
 * from it instead of reading the whole video again (over the network, on an encode node). Not for AVI input. If ffmpeg fails with
 * the list in the command, the command is run again without it, so the list can never be what fails a file.
 *
 * Assumed audio language. When Repair Language Tags leaves the Flow Variable user.assumedAudioLanguage (a container that cannot hold a
 * language, such as AVI, with one audio track it assumed to be in that language), the one kept audio stream, if it has no language of
 * its own, is tagged with that language in the audio+subs file, in this same copy.
 *
 * AVI input with unset timestamps. ffmpeg's AVI reader leaves the timestamps of some packets unset (seen on a DivX packed-bitstream XviD
 * file, job 7op1Q06: "Timestamps are unset in a packet for stream 0", and the Matroska muxer refused the second video packet). Nothing is
 * changed for a file that copies normally. Only when the working file is an AVI and ffmpeg fails with that message, the partly written
 * outputs are removed and the same command is run once more with -fflags +genpts (generate the missing presentation timestamps) in front
 * of -i. The Timestamp repair copy below uses the same flag when it was needed.
 *
 * Only stream selection is translated from the command. Other ffmpeg arguments in it (output arguments, overall
 * arguments) cannot apply to a stream copy and are logged as ignored.
 *
 * Subtitles in MP4 (mov_text) cannot be copied into Matroska, so they are converted to SRT text; every other stream is
 * copied as is. Failures (no video stream, nothing to keep, ffmpeg error) throw, which fails the file, and the partly
 * written files are removed.
 *
 * Timestamp repair (only for files that need it). ffmpeg has to guess the DTS of the first packets of a stream whose
 * reorder depth it does not know yet (Matroska stores presentation times only). On some files the guess is later than the
 * packet's PTS, and the stream copy then raises the PTS to the DTS: "Invalid DTS ... replacing by guess" and
 * "Non-monotonic DTS ... changing to ..." for the video output (vost#0:0). Two frames end up with the same timestamp, and
 * the Encoder's ffmpeg drops one of them, so the encode has one frame fewer than the reference (job fz2k4xc: 83018 frames
 * in, 83017 out; the original file's timestamps were fine, the copy had damaged two of them). This plugin counts those
 * warnings while it copies. When the video output produced any, it copies the video stream again, alone, through
 * the setts bitstream filter with the PTS pinned to the original and a DTS that follows the packet count, which gives
 * ffmpeg nothing to fix, and replaces the video-only file with that copy. A file that copied without those warnings is
 * left exactly as it was written, with no second read. The audio+subs file is not touched. The frame rate for the DTS
 * comes from the video stream (r_frame_rate, rounded up to a whole number); when there is none the repair is skipped and
 * logged, and the first copy stays. If the second copy fails, the first copy stays too and the failure is logged.
 */

const details = () => ({
  name: 'Split Streams (ffmpeg)',
  description: 'Writes a video-only Matroska file (the new working file) and an audio+subs Matroska file (into the '
    + 'cache directory) from the working file in one pass over it, using the streams kept by the ffmpeg command '
    + 'that Begin Command and the Remove Stream plugins built. When ffmpeg\'s stream copy rewrites video timestamps '
    + '(DTS warnings), the video is copied once more with the original timestamps kept.',
  style: { borderColor: '#6efefc' },
  tags: 'video',
  isStartPlugin: false,
  pType: '',
  requiresVersion: '2.11.01',
  sidebarPosition: -1,
  icon: '',
  inputs: [
    {
      label: 'Audio+Subs Cache Directory',
      name: 'audioSubsDir',
      type: 'string',
      defaultValue: '/temp/.tdarr-remux-cache',
      inputUI: { type: 'text' },
      tooltip: 'The audio+subs file is written to <this directory>/<original file name without extension>-<job id>'
        + '-audiosubs.mkv, and its path is stored in the Flow Variable user.audioSubsFile, where mkvmerge Execute '
        + '(combine) and Clean Up Audio+Subs Cache find it.',
    },
    {
      label: 'Default Flags',
      name: 'defaultMode',
      type: 'string',
      defaultValue: 'passthrough',
      inputUI: { type: 'dropdown', options: ['passthrough', 'infer', 'infer_no_subs'] },
      tooltip: 'ffmpeg Matroska option default_mode. passthrough: every stream keeps the default flag it had in the '
        + 'source (what mkvmerge did). infer: ffmpeg marks the first stream of each type as default when none is.',
    },
    {
      label: 'Audio Timestamp Limit (ms)',
      name: 'audioTsLimitMs',
      type: 'number',
      defaultValue: '150',
      inputUI: { type: 'text' },
      tooltip: 'DTS, AC-3, E-AC-3, AAC and TrueHD packet timestamps less than this far from an even spacing are moved '
        + 'onto it, which removes jitter in the source\'s timestamps. A packet further off keeps its own timestamp. A real '
        + 'gap smaller than this is smoothed away. 0 turns this off.',
    },
    {
      label: 'ffmpeg Path',
      name: 'ffmpegPath',
      type: 'string',
      defaultValue: '',
      inputUI: { type: 'text' },
      tooltip: 'Leave empty to use the ffmpeg Tdarr gives the plugin, then ffmpeg from the PATH.',
    },
  ],
  outputs: [
    { number: 1, tooltip: 'Continue to next plugin (the working file is now the video-only file)' },
  ],
});

const describe = (s) => {
  const t = s.tags || {};
  return `#${s.index} ${s.codec_type} ${s.codec_name || '?'}${t.language ? ` ${t.language}` : ''}${t.title ? ` "${t.title}"` : ''}`;
};

// "00:12:34.56" (the time= field of ffmpeg's progress line) in seconds
const parseClock = (text) => {
  const m = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(text);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : NaN;
};

// ffmpeg's warnings about the video output's timestamps (output 0, stream 0: the video-only file); see Timestamp repair above
const VIDEO_DTS_WARNING = /\[vost#0:0\/copy[^\]]*\]\s*(?:Invalid DTS|Non-monotonic DTS)/;
const SEI_OVERREAD = /SEI type \d+ overread by \d+ bits/;
// ffmpeg's message when a demuxer hands the muxer a packet with no timestamp; see AVI input with unset timestamps above
const UNSET_TIMESTAMP = /Timestamps are unset in a packet for stream/;
const GENPTS_FLAGS = ['-fflags', '+genpts'];

// How many frames the repaired copy's DTS runs behind its position in the stream. The DTS has to be no later than the PTS of
// every packet, so this must be at least the stream's reorder depth; H.264 and HEVC allow at most 16 frames of reordering.
const DTS_LAG_FRAMES = 16;
// The DTS steps of the repair are 1/fps seconds, which must stay above the time base (1 ms in Matroska).
const MAX_REPAIR_FPS = 240;

// Counts matches of a pattern in text that arrives in chunks of any size: a match split between two chunks is counted once,
// a match inside one chunk is not counted again with the next.
const createCounter = (re) => {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  let carry = '';
  let count = 0;
  return {
    feed(text) {
      const seen = carry + String(text);
      const rx = new RegExp(re.source, flags);
      let last = 0;
      let m = rx.exec(seen);
      while (m !== null) {
        count += 1;
        last = rx.lastIndex;
        if (m[0].length === 0) rx.lastIndex += 1;
        m = rx.exec(seen);
      }
      carry = seen.slice(Math.max(last, seen.length - 200));
    },
    get count() { return count; },
  };
};

// "24000/1001", "24/1" or "23.976" as a number; NaN for anything else, including "0/0"
const parseRate = (text) => {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(?:\/\s*(\d+(?:\.\d+)?))?\s*$/.exec(text === undefined || text === null ? '' : String(text));
  if (!m) return NaN;
  const num = Number(m[1]);
  const den = m[2] === undefined ? 1 : Number(m[2]);
  return den > 0 ? num / den : NaN;
};

// The whole-number frame rate for the repair's DTS expression, from the first stream that has a usable r_frame_rate (else
// avg_frame_rate), rounded UP (23.976 -> 24): the DTS steps may be smaller than the real frame spacing, never larger, or
// the DTS would overtake the PTS. 0 when there is no rate, or it is above MAX_REPAIR_FPS (variable frame rate files report
// a very high r_frame_rate): the repair is then skipped.
const dtsFrameRate = (...streams) => {
  for (const s of streams) {
    if (s) {
      for (const key of ['r_frame_rate', 'avg_frame_rate']) {
        const rate = parseRate(s[key]);
        if (rate > 0) {
          const fps = Math.ceil(rate - 0.001);
          return fps >= 1 && fps <= MAX_REPAIR_FPS ? fps : 0;
        }
      }
    }
  }
  return 0;
};

// setts bitstream filter of the repair copy: the PTS stays what the source has, the DTS is the packet's position in the
// stream (N, counted from 0) minus DTS_LAG_FRAMES, in frames of 1/fps seconds converted to the stream's time base (TB)
const dtsRepairFilter = (fps) => `setts=pts=PTS:dts=(N-${DTS_LAG_FRAMES})/(${fps}*TB)`;

// Codecs whose packets all hold the same number of samples, see Audio timestamps at the top of the file
const GRID_CODECS = ['dts', 'ac3', 'eac3', 'aac', 'truehd'];

// The sibling of the node's ffmpeg first (tdarr-ffmpeg -> tdarr-ffprobe), then the usual names
const ffprobeCandidates = (ffmpegPath) => {
  const path = require('path');
  const list = [];
  const base = path.basename(String(ffmpegPath || ''));
  if (/ffmpeg/i.test(base)) {
    const dir = path.dirname(String(ffmpegPath));
    const sibling = base.replace(/ffmpeg/i, 'ffprobe');
    list.push(dir === '.' ? sibling : path.join(dir, sibling));
  }
  list.push('tdarr-ffprobe', 'ffprobe');
  return list.filter((c, i) => list.indexOf(c) === i);
};

// { samples, rate } of one audio stream (the most common frame size among its first frames), or null
const readFrameSize = async (ffmpegPath, file, streamIndex) => {
  const { execFile } = require('child_process');
  const probeArgs = ['-v', 'error', '-select_streams', String(streamIndex), '-read_intervals', '%+#32',
    '-show_entries', 'stream=sample_rate:frame=nb_samples', '-of', 'json', file];
  const candidates = ffprobeCandidates(ffmpegPath);
  for (let c = 0; c < candidates.length; c += 1) {
    // eslint-disable-next-line no-await-in-loop
    const out = await new Promise((resolve) => {
      execFile(candidates[c], probeArgs, { timeout: 60000, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout) => resolve(err ? null : String(stdout)));
    });
    if (out !== null) {
      try {
        const data = JSON.parse(out);
        const seen = new Map();
        (data.frames || []).forEach((f) => {
          const n = Number(f.nb_samples);
          if (n > 0) seen.set(n, (seen.get(n) || 0) + 1);
        });
        const samples = [...seen.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0])[0];
        const rate = Number(data.streams && data.streams[0] && data.streams[0].sample_rate);
        return samples > 0 && rate > 0 ? { samples, rate } : null;
      } catch (e) {
        return null;
      }
    }
  }
  return null;
};

// setts bitstream filter for one audio stream: packet N belongs at first timestamp + N * samples / rate (TB is the stream's
// time base). A packet less than limitMs from that place is moved there, one further off keeps the source's timestamp.
const audioGridFilter = (samples, rate, limitMs) => {
  const at = `STARTPTS+N*${samples}/${rate}/TB`;
  return `setts=ts='if(lt(abs(TS-(${at})),${limitMs / 1000}/TB),${at},TS)'`;
};

// "-<job id>" for the audio+subs file name, '' when the job id is not known. Only letters, digits, - and _ are kept.
const audioSubsJobTag = (args) => {
  const id = String((args && args.job && args.job.jobId) || '').replace(/[^A-Za-z0-9_-]/g, '');
  return id === '' ? '' : `-${id}`;
};

const plugin = async (args) => {
  const lib = require('../../../../../methods/lib')();
  args.inputs = lib.loadDefaultValues(args.inputs, details);

  const fs = require('fs');
  const path = require('path');
  const { CLI } = require('../../../../FlowHelpers/1.0.0/cliUtils');
  const { getPluginWorkDir, getFileName } = require('../../../../FlowHelpers/1.0.0/fileUtils');

  const cmd = args.variables && args.variables.ffmpegCommand;
  if (!cmd || !Array.isArray(cmd.streams)) {
    throw new Error('Split Streams (ffmpeg): no ffmpeg command in progress, place this after Begin Command and the '
      + 'Remove Stream plugins');
  }
  const defaultMode = String(args.inputs.defaultMode || 'passthrough');
  if (!['passthrough', 'infer', 'infer_no_subs'].includes(defaultMode)) {
    throw new Error(`Split Streams (ffmpeg): unknown default flags mode "${defaultMode}"`);
  }

  const workingFile = args.inputFileObj._id;
  const originalFile = (args.originalLibraryFile && args.originalLibraryFile._id) || workingFile;
  const nameBase = (args.originalLibraryFile && args.originalLibraryFile.fileNameWithoutExtension)
    || getFileName(originalFile);

  const video = cmd.streams.find((s) => s.codec_type === 'video');
  if (!video) throw new Error(`Split Streams (ffmpeg): ${workingFile} has no video stream`);
  const kept = cmd.streams.filter((s) => !s.removed && (s.codec_type === 'audio' || s.codec_type === 'subtitle'));
  if (kept.length === 0) {
    throw new Error('Split Streams (ffmpeg): no audio or subtitle stream is kept, so there is nothing to put in the '
      + 'audio+subs file');
  }

  const ignored = [];
  cmd.streams.forEach((s) => {
    if ((s === video || kept.includes(s)) && (s.outputArgs || []).some((a) => String(a).trim() !== '')) {
      ignored.push(`stream #${s.index}`);
    }
  });
  if ((cmd.overallOuputArguments || []).length > 0) ignored.push('overall output arguments');
  if ((cmd.overallInputArguments || []).length > 0) ignored.push('overall input arguments');
  if (ignored.length > 0) {
    args.jobLog(`Split Streams (ffmpeg): arguments in the ffmpeg command cannot apply to a stream copy and are `
      + `ignored: ${ignored.join(', ')}`);
  }

  const ffmpeg = String(args.inputs.ffmpegPath || '') || String(args.ffmpegPath || '') || 'ffmpeg';

  const outDir = getPluginWorkDir(args);
  const videoOut = `${outDir}/${getFileName(workingFile)}.mkv`;
  const cacheDir = String(args.inputs.audioSubsDir);
  const jobTag = audioSubsJobTag(args);
  const audioSubsOut = path.join(cacheDir, `${nameBase}${jobTag}-audiosubs.mkv`);
  // written under another name and renamed when ffmpeg is done, so combine mode never finds a half-written file
  const audioSubsTmp = path.join(cacheDir, `${nameBase}${jobTag}-audiosubs.partial.mkv`);
  fs.mkdirSync(cacheDir, { recursive: true });

  // mov_text (MP4 timed text) cannot be copied into Matroska; convert those to SRT text
  const convert = [];
  let subOut = 0;
  kept.forEach((s) => {
    if (s.codec_type !== 'subtitle') return;
    if (s.codec_name === 'mov_text') convert.push(`-c:s:${subOut}`, 'srt');
    subOut += 1;
  });

  // Repair Language Tags (case 3: a container such as AVI that cannot hold a language) leaves the Flow Variable
  // user.assumedAudioLanguage when the file has one audio track with no language that it assumed to be in that language. The
  // audio+subs file is written here anyway, so the tag goes on in the same copy (no extra remux). Only when exactly one audio
  // stream is kept and it has no language tag of its own.
  const assumedLanguage = String((args.variables && args.variables.user && args.variables.user.assumedAudioLanguage) || '').trim().toLowerCase();
  const keptAudio = kept.filter((s) => s.codec_type === 'audio');
  const languageArgs = [];
  if (/^[a-z]{3}$/.test(assumedLanguage) && keptAudio.length === 1 && String((keptAudio[0].tags && keptAudio[0].tags.language) || '').trim() === '') {
    languageArgs.push('-metadata:s:a:0', `language=${assumedLanguage}`);
    args.jobLog(`Split Streams (ffmpeg): Flow Variable user.assumedAudioLanguage is "${assumedLanguage}" and the one kept audio stream `
      + `(#${keptAudio[0].index}) has no language: tagging it "${assumedLanguage}" in the audio+subs file`);
  }

  // +default / -default sets or clears that one flag and leaves the other dispositions (forced, hearing impaired, ...) as
  // copied. Naming any disposition also stops ffmpeg choosing a default itself (see the top of the file).
  const dispositionArgs = kept.flatMap((s, i) => [
    `-disposition:${i}`, s.disposition && Number(s.disposition.default) === 1 ? '+default' : '-default',
  ]);

  // Input flags: none, except -fflags +genpts for the AVI retry (see AVI input with unset timestamps at the top of the file)
  let inputFlags = [];
  const isAvi = String((args.inputFileObj && args.inputFileObj.ffProbeData && args.inputFileObj.ffProbeData.format
    && args.inputFileObj.ffProbeData.format.format_name) || '').toLowerCase().split(',').map((f) => f.trim()).includes('avi')
    || String((args.inputFileObj && args.inputFileObj.container) || '').toLowerCase() === 'avi';
  // See Audio timestamps at the top of the file; the -bsf options of the audio+subs output
  const limitMs = Number(args.inputs.audioTsLimitMs);
  if (!Number.isFinite(limitMs) || limitMs < 0) {
    throw new Error(`Split Streams (ffmpeg): the audio timestamp limit "${args.inputs.audioTsLimitMs}" is not 0 or a `
      + 'number of milliseconds');
  }
  let gridArgs = [];
  if (limitMs > 0 && !isAvi) {
    for (let i = 0; i < keptAudio.length; i += 1) {
      const s = keptAudio[i];
      if (GRID_CODECS.includes(s.codec_name)) {
        // eslint-disable-next-line no-await-in-loop
        const size = await readFrameSize(ffmpeg, workingFile, s.index);
        if (size) {
          gridArgs.push(`-bsf:a:${i}`, audioGridFilter(size.samples, size.rate, limitMs));
          args.jobLog(`Split Streams (ffmpeg): stream #${s.index} ${s.codec_name}: ${size.samples} samples at ${size.rate} Hz `
            + `per packet; timestamps less than ${limitMs} ms from that spacing are moved onto it`);
        } else {
          args.jobLog(`Split Streams (ffmpeg): stream #${s.index} ${s.codec_name}: ffprobe gave no frame size, so its `
            + 'timestamps are copied as they are');
        }
      }
    }
  }
  // See Video packet list at the top of the file; '' when none is written
  let packetList = isAvi ? '' : `${outDir}/video-packets.framecrc`;
  const buildSpawnArgs = () => [
    '-hide_banner', '-nostdin', '-y', '-stats', '-loglevel', 'warning',
    ...inputFlags, '-i', workingFile,
    '-map', `0:${video.index}`, '-c', 'copy', '-default_mode', defaultMode, videoOut,
    ...kept.flatMap((s) => ['-map', `0:${s.index}`]),
    '-c', 'copy', ...convert, ...languageArgs, ...dispositionArgs, ...gridArgs, '-map_chapters', '0', '-default_mode', defaultMode,
    audioSubsTmp,
    ...(packetList ? ['-map', `0:${video.index}`, '-c', 'copy', '-f', 'framecrc', packetList] : []),
  ];
  const spawnArgs = buildSpawnArgs();

  args.jobLog(`Split Streams (ffmpeg): ${workingFile}`);
  args.jobLog(`  video-only file (becomes the working file): ${describe(video)} -> ${videoOut}`);
  args.jobLog(`  audio+subs file: ${kept.map(describe).join('; ')} -> ${audioSubsOut}`);
  const left = cmd.streams.filter((s) => s !== video && !kept.includes(s));
  if (left.length > 0) args.jobLog(`  left out: ${left.map(describe).join('; ')}`);
  args.jobLog(`Split Streams (ffmpeg): ${ffmpeg} ${spawnArgs.join(' ')}`);

  // Naming a path that never exists makes the CLI helper send 0 for the output size, as mkvmerge Execute does: the
  // helper's size estimate means nothing for two outputs.
  const noStatsFile = `${videoOut}.no-size-stats`;

  // percentage from ffmpeg's own progress line (time=...) against the file's duration; cosmetic, never breaks the copy
  const duration = Number(args.inputFileObj && args.inputFileObj.ffProbeData && args.inputFileObj.ffProbeData.format
    && args.inputFileObj.ffProbeData.format.duration)
    || Number(args.inputFileObj && args.inputFileObj.meta && args.inputFileObj.meta.Duration) || 0;

  // Runs one ffmpeg command and watches its output: progress for the worker, and counts of two kinds of warning.
  // seiOverreads: ffmpeg's "SEI type N overread by M bits" warning (-loglevel warning) is how a spliced-in H.264 segment shows
  // up (new SPS after its SEI); it goes on to the Flow Variable user.h264SeiOverread, for Detect H.264 SEI/SPS Splice.
  // dtsWarnings: the timestamp warnings of the video output, see Timestamp repair above.
  const runFfmpeg = async (ffmpegArgs) => {
    const cli = new CLI({
      cli: ffmpeg,
      spawnArgs: ffmpegArgs,
      spawnOpts: {},
      jobLog: args.jobLog,
      outputFilePath: noStatsFile,
      inputFileObj: args.inputFileObj,
      logFullCliOutput: args.logFullCliOutput,
      updateWorker: args.updateWorker,
      args,
    });
    const originalParse = cli.parseOutput;
    const sei = createCounter(SEI_OVERREAD);
    const dts = createCounter(VIDEO_DTS_WARNING);
    const unset = createCounter(UNSET_TIMESTAMP);
    let lastPercent = -1;
    cli.parseOutput = (data) => {
      try {
        sei.feed(data);
        dts.feed(data);
        unset.feed(data);
      } catch (e) {
        // counting is cosmetic
      }
      try {
        if (typeof originalParse === 'function') originalParse.call(cli, data);
        if (!(duration > 0)) return;
        const found = [...String(data).matchAll(/time=(\d+:\d{2}:\d{2}(?:\.\d+)?)/g)];
        if (found.length === 0) return;
        const secs = parseClock(found[found.length - 1][1]);
        if (!(secs >= 0)) return;
        const percentage = Math.min(100, Math.floor((secs / duration) * 100));
        if (percentage <= lastPercent) return;
        lastPercent = percentage;
        if (percentage > 0 && typeof args.updateWorker === 'function') {
          args.updateWorker({ percentage });
          if (typeof cli.updateETA === 'function') Promise.resolve(cli.updateETA(percentage)).catch(() => {});
        }
      } catch (e) {
        // progress is cosmetic
      }
    };
    const res = await cli.runCli();
    return { cli, res, seiOverreads: sei.count, dtsWarnings: dts.count, unsetTimestamps: unset.count };
  };

  const removeQuietly = (f) => {
    try {
      fs.unlinkSync(f);
    } catch (e) {
      // not there
    }
  };

  // Timestamp repair (see the top of the file): copy the video stream again, alone, with the PTS kept and a DTS ffmpeg has
  // nothing to fix, and replace the video-only file with it. Never fails the job except for a cancel: when the second copy
  // cannot be made the first one stays, as it was before this repair existed.
  const videoFix = `${outDir}/${getFileName(workingFile)}.dtsfix.mkv`;
  const repairVideoTimestamps = async (warnings) => {
    args.jobLog(`Split Streams (ffmpeg): ffmpeg gave ${warnings} timestamp warning(s) for the video output (Invalid DTS / `
      + 'Non-monotonic DTS): its stream copy changed packet timestamps, so two frames can share one and the encode would drop '
      + 'one. Copying the video again with the original timestamps kept');
    const sourceStream = ((args.inputFileObj.ffProbeData && args.inputFileObj.ffProbeData.streams) || [])
      .find((s) => s.index === video.index);
    const fps = dtsFrameRate(video, sourceStream);
    if (!fps) {
      args.jobLog('Split Streams (ffmpeg): timestamp repair skipped: the video stream has no usable frame rate (none, or '
        + `above ${MAX_REPAIR_FPS} fps as variable frame rate files report); the first video-only file stays`);
      return;
    }
    const fixArgs = [
      '-hide_banner', '-nostdin', '-y', '-stats', '-loglevel', 'warning',
      ...inputFlags, '-i', workingFile,
      '-map', `0:${video.index}`, '-c', 'copy', '-bsf:v', dtsRepairFilter(fps), '-avoid_negative_ts', 'disabled',
      '-default_mode', defaultMode, videoFix,
    ];
    args.jobLog(`Split Streams (ffmpeg): ${ffmpeg} ${fixArgs.join(' ')}`);
    const second = await runFfmpeg(fixArgs);
    if (second.cli.cancelled) throw new Error('Split Streams (ffmpeg): ffmpeg was cancelled');
    if (second.res.cliExitCode !== 0 || !fs.existsSync(videoFix) || fs.statSync(videoFix).size === 0) {
      removeQuietly(videoFix);
      args.jobLog(`Split Streams (ffmpeg): the repair copy failed (exit ${second.res.cliExitCode}); the first video-only file `
        + 'stays, with the timestamp problem');
      return;
    }
    const firstSize = fs.statSync(videoOut).size;
    fs.renameSync(videoFix, videoOut);
    args.jobLog(`Split Streams (ffmpeg): the video-only file is now the repaired copy (${fs.statSync(videoOut).size} bytes, the `
      + `first copy was ${firstSize})`);
    if (second.dtsWarnings > 0) {
      args.jobLog(`Split Streams (ffmpeg): the repaired copy still gave ${second.dtsWarnings} timestamp warning(s); the `
        + 'encode may still lose a frame (Run VMAF Quality Check will stop the job on a frame count mismatch)');
    } else {
      args.jobLog('Split Streams (ffmpeg): the repaired copy gave no timestamp warnings');
    }
  };

  let seiOverreads = 0;
  let audioSubsRenamed = false;
  try {
    let first = await runFfmpeg(spawnArgs);
    if (packetList && first.res.cliExitCode !== 0 && !first.cli.cancelled) {
      args.jobLog('Split Streams (ffmpeg): the copy failed; removing the partly written files and running it again without the video '
        + 'packet list');
      [videoOut, audioSubsTmp, packetList].forEach(removeQuietly);
      packetList = '';
      const plainArgs = buildSpawnArgs();
      args.jobLog(`Split Streams (ffmpeg): ${ffmpeg} ${plainArgs.join(' ')}`);
      first = await runFfmpeg(plainArgs);
    }
    if (gridArgs.length > 0 && first.res.cliExitCode !== 0 && !first.cli.cancelled) {
      args.jobLog('Split Streams (ffmpeg): the copy failed; removing the partly written files and running it again without the audio '
        + 'timestamp filters');
      [videoOut, audioSubsTmp].forEach(removeQuietly);
      gridArgs = [];
      const unfiltered = buildSpawnArgs();
      args.jobLog(`Split Streams (ffmpeg): ${ffmpeg} ${unfiltered.join(' ')}`);
      first = await runFfmpeg(unfiltered);
    }
    if (isAvi && first.res.cliExitCode !== 0 && !first.cli.cancelled && first.unsetTimestamps > 0) {
      args.jobLog('Split Streams (ffmpeg): the AVI gave packets without timestamps and the copy failed; removing the partly written files '
        + 'and running the command again with -fflags +genpts');
      removeQuietly(videoOut);
      removeQuietly(audioSubsTmp);
      inputFlags = GENPTS_FLAGS;
      const retryArgs = buildSpawnArgs();
      args.jobLog(`Split Streams (ffmpeg): ${ffmpeg} ${retryArgs.join(' ')}`);
      first = await runFfmpeg(retryArgs);
    }
    if (first.res.cliExitCode !== 0 || first.cli.cancelled) {
      throw new Error(`Split Streams (ffmpeg): ffmpeg ${first.cli.cancelled ? 'was cancelled' : `failed (exit ${first.res.cliExitCode})`}`);
    }
    seiOverreads = first.seiOverreads;
    [videoOut, audioSubsTmp].forEach((f) => {
      if (!fs.existsSync(f) || fs.statSync(f).size === 0) {
        throw new Error(`Split Streams (ffmpeg): ffmpeg reported success but ${f} is missing or empty`);
      }
    });
    fs.renameSync(audioSubsTmp, audioSubsOut);
    audioSubsRenamed = true;
    if (first.dtsWarnings > 0) await repairVideoTimestamps(first.dtsWarnings);
  } catch (e) {
    removeQuietly(videoOut);
    removeQuietly(videoFix);
    removeQuietly(audioSubsTmp);
    if (audioSubsRenamed) removeQuietly(audioSubsOut);
    if (packetList) removeQuietly(packetList);
    args.jobLog(`Split Streams (ffmpeg): failed, the partly written files were removed: ${e.message}`);
    throw e;
  }

  args.jobLog(`Split Streams (ffmpeg): done. video-only ${fs.statSync(videoOut).size} bytes, audio+subs `
    + `${fs.statSync(audioSubsOut).size} bytes`);

  // the next Begin Command starts a fresh command on the new working file
  cmd.init = false;

  // Where the video-only file is, for later steps that want the exact file the encode is made from: Run VMAF Quality Check's
  // Reference file input reads {{{args.variables.user.videoOnlySource}}}. The file stays in the job's work directory.
  args.variables = args.variables || {};
  if (!args.variables.user) args.variables.user = {};
  args.variables.user.videoOnlySource = videoOut;
  args.variables.user.audioSubsFile = audioSubsOut;
  args.variables.user.h264SeiOverread = seiOverreads;
  args.variables.user.videoPacketList = packetList && fs.existsSync(packetList) ? packetList : '';
  if (seiOverreads > 0) {
    args.jobLog(`Split Streams (ffmpeg): ffmpeg gave ${seiOverreads} "SEI type N overread" warning(s) while copying the video `
      + '(Flow Variable h264SeiOverread); Detect H.264 SEI/SPS Splice can use this to look for a spliced-in segment');
  }

  return { outputFileObj: { _id: videoOut }, outputNumber: 1, variables: args.variables };
};

module.exports = {
  details, plugin, audioSubsJobTag, createCounter, UNSET_TIMESTAMP, parseRate, dtsFrameRate, dtsRepairFilter, VIDEO_DTS_WARNING, SEI_OVERREAD,
  audioGridFilter, readFrameSize, GRID_CODECS,
};
