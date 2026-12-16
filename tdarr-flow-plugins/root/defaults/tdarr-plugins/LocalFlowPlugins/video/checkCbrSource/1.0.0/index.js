/**
 * Check CBR Source — Local Flow Plugin
 *
 * Flags a source whose video is constant-bitrate padding. A real download is variable bitrate; a fake can be a nearly empty
 * picture that x264 pads with filler data up to an exact bitrate, so that it looks like a 2.5 GB episode. The file this was
 * built for was 44 minutes of 1080p25 at exactly 8,000 kbps, which re-encoded to 24 MB (0.91 percent of its size). Its video track
 * said so itself: MediaInfo reported BitRate_Mode CBR and the x264 settings string held "rc=cbr / nal_hrd=cbr / filler=1 /
 * bitrate=8000 / vbv_maxrate=8000". The bitrate-based gates cannot see it, because the padding makes the bitrate look healthy
 * (Check Source Efficiency measured 0.15 bits per pixel).
 *
 * Mode (Narrow or Broad):
 *   narrow: flag only a video track whose x264 settings string carries filler=1 or nal_hrd=cbr, the padding switches. Only x264 files
 *           that were written with them match.
 *   broad:  flag narrow's files and also any video track MediaInfo reports as BitRate_Mode CBR. That finds padding written by other
 *           encoders too, but a TV or broadcast capture, an older MPEG-2 source and some live-event feeds are CBR legitimately,
 *           so it can flag a good file. How many files in a library are CBR has not been counted.
 *
 * Where the data comes from: the MediaInfo block of the file's scan record in Tdarr (inputFileObj.mediaInfo, else
 * originalLibraryFile.mediaInfo), which the library scan wrote for the original file. No new scan is run and the file is not opened.
 * The first video track is checked. The plugin has to run on the original file, before the flow replaces the working file (in the
 * Controller, before the encode), because the later files are written by the flow and carry no MediaInfo of the release.
 *
 * Output 1: not flagged.
 * Output 2: flagged - wire this output to a Fail Flow node. The job log shows what was found.
 * Without MediaInfo (the library's MediaInfo scan is off, or the read failed) the check cannot be made: Without MediaInfo
 * chooses what happens, pass (output 1, the default, with a warning in the job log) or fail (the job fails).
 *
 * Sets the Flow Variable tdarrCbrCheck (readable by Tag Output Metadata): ok | flagged-narrow | flagged-broad | unchecked.
 */

const details = () => ({
  name: 'Check CBR Source',
  description: 'Flags a source whose video is constant-bitrate padding, from the MediaInfo in the file\'s scan record. '
    + 'Narrow: x264 settings with filler=1 or nal_hrd=cbr. Broad: that, or any video track MediaInfo reports as CBR. '
    + 'Output 1 = not flagged. Output 2 = flagged: wire it to Fail Flow. Put it in the Controller before the encode.',
  style: { borderColor: '#6efefc' },
  tags: 'video',
  isStartPlugin: false,
  pType: '',
  requiresVersion: '2.11.01',
  sidebarPosition: -1,
  icon: '',
  inputs: [
    {
      label: 'Mode',
      name: 'mode',
      type: 'string',
      defaultValue: 'narrow',
      inputUI: { type: 'dropdown', options: ['narrow', 'broad'] },
      tooltip: 'narrow: flag a video track whose x264 settings carry filler=1 or nal_hrd=cbr (padding). '
        + 'broad: also flag any video track MediaInfo reports as BitRate_Mode CBR, which finds padding from other encoders '
        + 'but also flags legitimately constant-bitrate sources (broadcast captures, older MPEG-2).',
    },
    {
      label: 'Without MediaInfo',
      name: 'withoutMediaInfo',
      type: 'string',
      defaultValue: 'pass',
      inputUI: { type: 'dropdown', options: ['pass', 'fail'] },
      tooltip: 'What to do when the file\'s scan record holds no MediaInfo for a video track. pass: leave through output 1 and say so in the '
        + 'job log. fail: fail the job, so a check that cannot be made is never silent.',
    },
  ],
  outputs: [
    { number: 1, tooltip: 'Not flagged (or, with Without MediaInfo on pass, not checkable)' },
    { number: 2, tooltip: 'Flagged: constant-bitrate padding (narrow) or CBR (broad). Fail the flow' },
  ],
});

// MediaInfo's "track" is an array, or a single object when the file has only one track.
const tracksOf = (mediaInfo) => {
  const t = mediaInfo && mediaInfo.track;
  if (Array.isArray(t)) return t;
  return t && typeof t === 'object' ? [t] : [];
};

// "cabac=0 / ref=1 / rc=cbr / filler=1 / ..." -> { cabac: '0', ref: '1', rc: 'cbr', filler: '1' }
const parseX264Settings = (text) => {
  const out = {};
  String(text || '').split('/').forEach((part) => {
    const m = /^\s*([A-Za-z0-9_.-]+)=(.*?)\s*$/.exec(part);
    if (m) out[m[1].toLowerCase()] = m[2];
  });
  return out;
};

// { flagged, reasons } for one MediaInfo video track in the given mode.
const checkVideoTrack = (video, mode) => {
  const settings = parseX264Settings(video.Encoded_Library_Settings);
  const narrow = [];
  if (String(settings.filler) === '1') narrow.push('x264 filler=1');
  if (String(settings.nal_hrd || '').toLowerCase() === 'cbr') narrow.push('x264 nal_hrd=cbr');
  const reasons = narrow.slice();
  if (mode === 'broad' && String(video.BitRate_Mode || '').toUpperCase() === 'CBR') reasons.push('MediaInfo BitRate_Mode CBR');
  return { flagged: reasons.length > 0, reasons, settings };
};

const plugin = async (args) => {
  const lib = require('../../../../../methods/lib')();
  args.inputs = lib.loadDefaultValues(args.inputs, details);

  const log = (m) => args.jobLog(`Check CBR Source: ${m}`);
  const fail = (m) => { throw new Error(`Check CBR Source: ${m}`); };

  const mode = String(args.inputs.mode === undefined || args.inputs.mode === null ? '' : args.inputs.mode).trim().toLowerCase();
  const withoutMediaInfo = String(args.inputs.withoutMediaInfo === undefined || args.inputs.withoutMediaInfo === null ? '' : args.inputs.withoutMediaInfo)
    .trim().toLowerCase();
  if (mode !== 'narrow' && mode !== 'broad') fail(`Mode "${args.inputs.mode}" is not narrow or broad`);
  if (withoutMediaInfo !== 'pass' && withoutMediaInfo !== 'fail') fail(`Without MediaInfo "${args.inputs.withoutMediaInfo}" is not pass or fail`);

  if (!args.variables) args.variables = {};
  if (!args.variables.user) args.variables.user = {};
  const done = (outputNumber, decision) => {
    args.variables.user.tdarrCbrCheck = decision;
    return { outputFileObj: args.inputFileObj, outputNumber, variables: args.variables };
  };

  const candidates = [args.inputFileObj && args.inputFileObj.mediaInfo, args.originalLibraryFile && args.originalLibraryFile.mediaInfo];
  let video;
  for (let i = 0; i < candidates.length && !video; i += 1) {
    video = tracksOf(candidates[i]).find((t) => t && t['@type'] === 'Video');
  }
  if (!video) {
    const why = 'the file\'s scan record holds no MediaInfo for a video track (is the library\'s MediaInfo scan on?)';
    if (withoutMediaInfo === 'fail') fail(`${why}, and Without MediaInfo is fail`);
    log(`warning: ${why}: not checked, leaving through output 1`);
    return done(1, 'unchecked');
  }

  const { flagged, reasons, settings } = checkVideoTrack(video, mode);
  const seen = [
    `BitRate_Mode ${video.BitRate_Mode || '(none)'}`,
    `BitRate_Nominal ${video.BitRate_Nominal || '(none)'}`,
    `Format_Profile ${video.Format_Profile || '(none)'}`,
    `library ${video.Encoded_Library_Name || '(none)'}`,
    `x264 rc=${settings.rc === undefined ? '(none)' : settings.rc} nal_hrd=${settings.nal_hrd === undefined ? '(none)' : settings.nal_hrd} filler=${settings.filler === undefined ? '(none)' : settings.filler}`,
  ].join(', ');
  log(`first video track: ${seen}; mode ${mode}: ${flagged ? `FLAGGED (${reasons.join(' and ')}), leaving through output 2` : 'not flagged, leaving through output 1'}`);
  return done(flagged ? 2 : 1, flagged ? `flagged-${mode}` : 'ok');
};

module.exports = { details, plugin, parseX264Settings, checkVideoTrack };
