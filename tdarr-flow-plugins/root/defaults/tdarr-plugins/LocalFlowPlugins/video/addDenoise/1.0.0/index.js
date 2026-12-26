/**
 * Add Denoise — Local Flow Plugin
 *
 * Does nothing unless the Flow Variable user.denoise is 'true' (Sample Size Check sets it). Then it adds the hardware
 * denoiser to the video encode that Set Video Encoder configured (VAAPI or QSV), and, the first time, has the same ffmpeg
 * run also write the denoised source as a high quality reference file, from one decode:
 *
 *   <working file name>-denoised-ref.mkv, in the folder of the working file (the video-only source)
 *
 * Set VMAF Reference hands that file to Run VMAF. A later pass (a re-encode after a low score) finds it there and only
 * encodes. A reference that is shorter than the source (a run that stopped part way) is written again.
 *
 * Place it after Tag Encode Settings and before Custom Arguments and Execute: it must see the final encoder and quality,
 * and it adds ",denoise=<n>" to the encode settings Tag Encode Settings recorded.
 *
 * The reference goes in front of the stream's own output in the command: its -map and encoder arguments are written into
 * the stream's map arguments, so Tdarr's Execute plugin runs it unchanged. The working file has one video stream.
 *
 * Output 1: always. A denoise job whose encoder is not VAAPI or QSV fails.
 */

const details = () => ({
  name: 'Add Denoise',
  description: 'For files Sample Size Check marked: adds the VAAPI or QSV denoiser to the encode and saves the denoised '
    + 'source as the VMAF reference. Does nothing for other files.',
  style: { borderColor: '#6efefc' },
  tags: 'video',
  isStartPlugin: false,
  pType: '',
  requiresVersion: '2.11.01',
  sidebarPosition: -1,
  icon: '',
  inputs: [
    {
      label: 'VAAPI denoise strength',
      name: 'vaapiStrength',
      type: 'number',
      defaultValue: '64',
      inputUI: { type: 'text' },
      tooltip: 'denoise_vaapi strength, 1 to 64. Keep it the same as Sample Size Check.',
    },
    {
      label: 'QSV denoise strength',
      name: 'qsvStrength',
      type: 'number',
      defaultValue: '100',
      inputUI: { type: 'text' },
      tooltip: 'vpp_qsv denoise strength, 1 to 100.',
    },
    {
      label: 'VAAPI reference quality',
      name: 'vaapiRefQuality',
      type: 'number',
      defaultValue: '14',
      inputUI: { type: 'text' },
      tooltip: 'qp of the reference file (hevc_vaapi).',
    },
    {
      label: 'QSV reference quality',
      name: 'qsvRefQuality',
      type: 'number',
      defaultValue: '12',
      inputUI: { type: 'text' },
      tooltip: 'global_quality of the reference file (hevc_qsv).',
    },
  ],
  outputs: [{ number: 1, tooltip: 'Continue to next plugin' }],
});

const FILTER_FLAG = '-filter:v:{outputTypeIndex}';

const referencePathFor = (file) => {
  const path = require('path');
  const parsed = path.parse(String(file));
  return path.join(parsed.dir, `${parsed.name}-denoised-ref.mkv`);
};

const ffprobeFor = (ffmpegPath) => {
  const path = require('path');
  const base = path.basename(String(ffmpegPath || ''));
  if (!/ffmpeg/i.test(base)) return 'ffprobe';
  const sibling = base.replace(/ffmpeg/i, 'ffprobe');
  const dir = path.dirname(String(ffmpegPath));
  return dir === '.' ? sibling : path.join(dir, sibling);
};

// Seconds of video up to the last frame, or 0 when the file is missing or cannot be read. The header's duration alone is
// not trusted: a file that was cut short keeps the full figure there.
const videoSecondsOf = async (ffprobe, file) => {
  const fs = require('fs');
  if (!fs.existsSync(file)) return 0;
  const { execFile } = require('child_process');
  const run = (params) => new Promise((resolve) => {
    execFile(ffprobe, ['-v', 'error', ...params, file], { timeout: 600000, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout) => resolve(err ? '' : String(stdout)));
  });
  let header = {};
  try {
    header = JSON.parse(await run(['-show_entries', 'format=duration,start_time', '-of', 'json'])).format || {};
  } catch (e) {
    return 0;
  }
  const end = Number(header.duration);
  if (!(end > 0)) return 0;
  const packets = await run(['-select_streams', 'v:0', '-read_intervals', `${Math.max(0, end - 60)}%`,
    '-show_entries', 'packet=pts_time', '-of', 'csv=p=0']);
  let last = -1;
  packets.split('\n').forEach((line) => {
    const t = parseFloat(line);
    if (t > last) last = t;
  });
  // Matroska timestamps can start later than zero
  return last < 0 ? 0 : last - Math.max(0, Number(header.start_time) || 0);
};

const strengthOf = (value, fallback, max) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n >= 1 && n <= max ? n : fallback;
};

const plugin = async (args) => {
  const lib = require('../../../../../methods/lib')();
  args.inputs = lib.loadDefaultValues(args.inputs, details);
  const { checkFfmpegCommandInit } = require('../../../../FlowHelpers/1.0.0/interfaces/flowUtils');
  checkFfmpegCommandInit(args);

  const log = (m) => args.jobLog(`Add Denoise: ${m}`);
  const done = () => ({ outputFileObj: args.inputFileObj, outputNumber: 1, variables: args.variables });

  const user = args.variables.user || {};
  if (String(user.denoise) !== 'true') {
    log('not needed for this file');
    return done();
  }

  const command = args.variables.ffmpegCommand;
  const stream = command.streams.find((s) => s.codec_type === 'video' && !s.removed
    && s.outputArgs.indexOf('-c:{outputIndex}') !== -1);
  const encoder = stream ? String(stream.outputArgs[stream.outputArgs.indexOf('-c:{outputIndex}') + 1]) : '';
  const isVaapi = encoder === 'hevc_vaapi';
  const isQsv = encoder === 'hevc_qsv';
  if (!isVaapi && !isQsv) {
    throw new Error(`Add Denoise: this file needs denoising, which needs hevc_vaapi or hevc_qsv, not "${encoder}"`);
  }

  const strength = isVaapi
    ? strengthOf(args.inputs.vaapiStrength, 64, 64)
    : strengthOf(args.inputs.qsvStrength, 100, 100);

  // an upload filter the encoder plugin already put on the stream (CPU decode) comes before the denoiser
  const chain = [];
  const filterAt = stream.outputArgs.indexOf(FILTER_FLAG);
  if (filterAt !== -1) {
    chain.push(stream.outputArgs[filterAt + 1]);
    stream.outputArgs.splice(filterAt, 2);
  }
  if (isQsv && !stream.inputArgs.includes('-hwaccel')) {
    // decoded on the CPU: vpp_qsv needs the frames on the GPU
    if (!command.overallInputArguments.includes('-init_hw_device')) {
      command.overallInputArguments.push('-init_hw_device', 'qsv=qs', '-filter_hw_device', 'qs');
    }
    chain.push('format=nv12,hwupload=extra_hw_frames=64');
  }
  chain.push(isVaapi ? `denoise_vaapi=denoise=${strength}` : `vpp_qsv=denoise=${strength}`);

  command.shouldProcess = true;
  if (user.tdarrEncodeParams) user.tdarrEncodeParams = `${user.tdarrEncodeParams},denoise=${strength}`;

  const input = args.inputFileObj._id;
  const reference = referencePathFor(input);
  const ffprobe = ffprobeFor(args.ffmpegPath);
  const have = await videoSecondsOf(ffprobe, reference);
  const need = await videoSecondsOf(ffprobe, input);

  if (have > 0 && have >= need - 1) {
    stream.outputArgs.push(FILTER_FLAG, chain.join(','));
    log(`${chain.join(',')}; the reference is already there: ${reference}`);
    return done();
  }

  const refQuality = String(isVaapi
    ? strengthOf(args.inputs.vaapiRefQuality, 14, 51)
    : strengthOf(args.inputs.qsvRefQuality, 12, 51));
  stream.mapArgs = [
    '-filter_complex', `[0:${stream.index}]${chain.join(',')},split=2[dnref][dnmain]`,
    '-map', '[dnref]', '-c:v', encoder, isVaapi ? '-qp' : '-global_quality', refQuality,
    '-fps_mode', 'passthrough', reference,
    '-map', '[dnmain]',
  ];
  log(`${chain.join(',')}; also writing the reference (${encoder} ${refQuality}): ${reference}`);
  return done();
};

module.exports = {
  details, plugin, referencePathFor, ffprobeFor, videoSecondsOf,
};
