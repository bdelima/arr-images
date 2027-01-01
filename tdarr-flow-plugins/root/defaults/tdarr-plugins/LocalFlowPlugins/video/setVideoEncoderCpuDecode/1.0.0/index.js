/**
 * Set Video Encoder (CPU Decode List) — Local Flow Plugin
 *
 * A copy of Tdarr's Community plugin "Set Video Encoder" (ffmpegCommandSetVideoEncoder 1.0.0, HaveAGitGat/Tdarr_Plugins at
 * commit a4968bf, GPL-3.0, see ATTRIBUTION.md) with two additions: the input "CPU Decode Codecs", a list of source video
 * codecs that are always decoded on the CPU, denoising for the files Sample Size Check marks, and two settings for a node
 * with two Intel GPUs.
 *
 * Two GPUs. Tdarr's helpers always use the lowest numbered /dev/dri/renderD* in the container. Two per-node inputs change
 * that, both blank by default:
 *   - "Encode device per node" (naples-local=/dev/dri/renderD129): every VAAPI command of that node uses this device,
 *     whatever the encoder test picked. It does not apply to QSV or any other encoder.
 *   - "Decode on a second GPU" (naples-local=/dev/dri/renderD128:vc1): on that node, the listed source codecs are decoded on
 *     that device and encoded on the encode device, the frames going through system memory (hwdownload, hwupload). It is used
 *     instead of the CPU for a codec that is also on the CPU list, needs Hardware Decoding on and a VAAPI encoder.
 *
 * Denoising. Only when the Flow Variable user.denoise is 'true' (Sample Size Check sets it). The hardware denoiser is added to
 * the encode (denoise_vaapi or vpp_qsv; a file marked this way fails the job with any other encoder), and, the first time,
 * the same ffmpeg run also writes the denoised source as a high quality reference for Run VMAF, from one decode. The strength
 * is the one Sample Size Check chose (Flow Variables user.denoiseVaapi and user.denoiseQsv), so it is set in that plugin only;
 * without the variables it is 64 (VAAPI) or 100 (QSV).
 *
 *   <working file name>-denoised-ref.mkv, in the folder of the working file (the video-only source)
 *
 * A later pass (a re-encode after a low score) finds it there and only encodes. A reference that is shorter than the source
 * (a run that stopped part way) is written again. The reference goes in front of the stream's own output: its -map and encoder
 * arguments are written into the stream's map arguments, so Tdarr's Execute plugin runs it unchanged, and the quality
 * plugins that follow change only the main encode.
 *
 * Dolby Vision Profile 5. Only when the Flow Variable user.tdarrDoviProfile is '5' (Classify Source sets it). Profile 5
 * video is IPTPQc2, not HDR10, so the picture is converted to BT.2020 PQ limited range on the GPU during the encode:
 * tonemap_opencl with tonemap=none applies the Dolby Vision data and the frames stay on the card. The muxer's inject steps
 * then add the RPU back as Profile 8.1. It works with hevc_vaapi on Linux and hevc_qsv on Windows (D3D11 decode); these
 * commands were run by hand on both. Any other encoder, Linux QSV, CPU decoding, decoding on a second GPU, or an earlier
 * -init_hw_device fails the job. The converted picture is always written as a reference for Run VMAF (the same file and
 * rules as the denoised reference below), because a score against the Profile 5 source would mean nothing.
 *
 * Why the CPU list. Hardware decoding is all or nothing in the Community plugin. A GPU that cannot decode a codec makes the whole encode
 * fail: the Arc A380 on naples-local cannot decode MPEG-4 Part 2 (XviD / DivX), so `-hwaccel vaapi` stops with "No support
 * for codec mpeg4 profile 15" and "Failed setup for format vaapi: hwaccel initialisation returned error" (job kyHtInq,
 * 27 Dresses). Turning Hardware Decoding off in the Community plugin does not help either: for VAAPI the plugin never adds
 * the `hwupload` filter that a software-decoded stream needs to reach `hevc_vaapi` (it only uses it in its encoder test), so
 * ffmpeg stops with "Impossible to convert between the formats supported by the filter 'Parsed_null_0' and the filter
 * 'auto_scale_0'".
 *
 * What it does for a file whose video codec (ffprobe's codec_name, case does not matter) is on the list, when that video
 * stream is going to be encoded:
 *   - the hardware decoding input flags (-hwaccel, -hwaccel_device, -hwaccel_output_format) are left out, so ffmpeg decodes on
 *     the CPU, whatever the Hardware Decoding input says;
 *   - with a VAAPI encoder, the frames are uploaded to the GPU: the plugin adds `-init_hw_device vaapi=va:<device>
 *     -filter_hw_device va` to the input arguments (once, with the same render device the encoder test picked) and
 *     `-filter:v:{outputTypeIndex} format=nv12,hwupload` to the stream. This is the command that was tested on naples-local on the
 *     real XviD file (60 s, exit 0, 447 fps). Other encoders (QSV, NVENC, AMF ...) take CPU frames as they are, so they get no
 *     extra arguments; that is expected but was not tested here;
 *   - the job log says which stream took this path.
 *
 * Everything else is as in the Community plugin, argument for argument: a file whose codec is not on the list (or an empty
 * list, and that is not marked for denoising) gets exactly the command the Community plugin writes, and writes nothing extra
 * to the job log. The Community plugin's inputs have the same names and defaults, so the settings of a Community
 * "Set Video Encoder" node can be copied across. Set Quality With Node
 * Offset, Tag Encode Settings and Custom Arguments work after this plugin as they do after the Community one.
 *
 * If the list matches and an earlier node already put `-init_hw_device` into the input arguments (for example Custom
 * Arguments), the plugin leaves it alone and does not add its own `-init_hw_device` / `-filter_hw_device`; the job log says so.
 *
 * Needs Tdarr's FlowHelpers/1.0.0/hardwareUtils (getEncoder), which the Community plugin uses as well.
 * Output 1: always.
 */

const details = () => ({
  name: 'Set Video Encoder (CPU Decode List)',
  description: 'Set the video encoder for all streams, like Set Video Encoder, but source codecs on the "CPU Decode Codecs" '
    + 'list (for example mpeg4 = XviD/DivX) are decoded on the CPU instead of the GPU, with the upload step a VAAPI '
    + 'encoder needs. Files whose codec is not on the list get exactly the Set Video Encoder command.',
  style: {
    borderColor: '#6efefc',
  },
  tags: 'video',
  isStartPlugin: false,
  pType: '',
  requiresVersion: '2.11.01',
  sidebarPosition: -1,
  icon: '',
  inputs: [
    {
      label: 'Output Codec',
      name: 'outputCodec',
      type: 'string',
      defaultValue: 'hevc',
      inputUI: {
        type: 'dropdown',
        options: [
          'hevc',
          'h264',
          'av1',
        ],
      },
      tooltip: 'Specify codec of the output file',
    },
    {
      label: 'Enable FFmpeg Preset',
      name: 'ffmpegPresetEnabled',
      type: 'boolean',
      defaultValue: 'true',
      inputUI: {
        type: 'switch',
      },
      tooltip: 'Specify whether to use an FFmpeg preset',
    },
    {
      label: 'FFmpeg Preset',
      name: 'ffmpegPreset',
      type: 'string',
      defaultValue: 'fast',
      inputUI: {
        type: 'dropdown',
        options: [
          'veryslow',
          'slower',
          'slow',
          'medium',
          'fast',
          'faster',
          'veryfast',
          'superfast',
          'ultrafast',
        ],
        displayConditions: {
          logic: 'AND',
          sets: [
            {
              logic: 'AND',
              inputs: [
                {
                  name: 'ffmpegPresetEnabled',
                  value: 'true',
                  condition: '===',
                },
              ],
            },
          ],
        },
      },
      tooltip: 'FFmpeg preset. Auto-converts for GPU encoders: NVENC uses p1-p7,'
        + ' AMF uses quality/balanced/speed, QSV uses CPU names directly.'
        + ' Ignored for VAAPI/rkmpp/videotoolbox.',
    },
    {
      label: 'Enable FFmpeg Quality',
      name: 'ffmpegQualityEnabled',
      type: 'boolean',
      defaultValue: 'true',
      inputUI: {
        type: 'switch',
      },
      tooltip: 'Specify whether to set crf (or qp for GPU encoding)',
    },
    {
      label: 'FFmpeg Quality',
      name: 'ffmpegQuality',
      type: 'number',
      defaultValue: '25',
      inputUI: {
        type: 'text',
        displayConditions: {
          logic: 'AND',
          sets: [
            {
              logic: 'AND',
              inputs: [
                {
                  name: 'ffmpegQualityEnabled',
                  value: 'true',
                  condition: '===',
                },
              ],
            },
          ],
        },
      },
      tooltip: 'Specify ffmpeg quality crf (or qp for GPU encoding)',
    },
    {
      label: 'Hardware Encoding',
      name: 'hardwareEncoding',
      type: 'boolean',
      defaultValue: 'true',
      inputUI: {
        type: 'switch',
      },
      tooltip: 'Specify whether to use hardware encoding if available',
    },
    {
      label: 'Hardware Type',
      name: 'hardwareType',
      type: 'string',
      defaultValue: 'auto',
      inputUI: {
        type: 'dropdown',
        options: [
          'auto',
          'nvenc',
          'rkmpp',
          'qsv',
          'vaapi',
          'videotoolbox',
        ],
      },
      tooltip: 'Specify codec of the output file',
    },
    {
      label: 'Hardware Decoding',
      name: 'hardwareDecoding',
      type: 'boolean',
      defaultValue: 'true',
      inputUI: {
        type: 'switch',
      },
      tooltip: 'Specify whether to use hardware decoding if available. Codecs on the CPU Decode Codecs list are decoded '
        + 'on the CPU whatever this says.',
    },
    {
      label: 'CPU Decode Codecs',
      name: 'cpuDecodeCodecs',
      type: 'string',
      defaultValue: 'mpeg4',
      inputUI: {
        type: 'text',
      },
      tooltip: 'Source video codecs (ffprobe codec_name, for example mpeg4 for XviD/DivX) that are always decoded on the '
        + 'CPU. Separate them with commas or spaces; case does not matter. Empty = none, and the plugin then writes '
        + 'exactly what Set Video Encoder writes. With a VAAPI encoder the decoded frames are uploaded to the GPU '
        + 'with hwupload.',
    },
    {
      label: 'Encode device per node',
      name: 'encodeDevices',
      type: 'string',
      defaultValue: '',
      inputUI: { type: 'textarea' },
      tooltip: 'For a node with two GPUs: one line per node, node=device, for example naples-local=/dev/dri/renderD129. '
        + 'VAAPI only. A node with no line uses the first render device, as before.',
    },
    {
      label: 'Decode on a second GPU',
      name: 'decodeDevices',
      type: 'string',
      defaultValue: '',
      inputUI: { type: 'textarea' },
      tooltip: 'One line per node, node=device:codecs, for example naples-local=/dev/dri/renderD128:vc1. Those codecs are '
        + 'decoded on that device and encoded on the encode device. It is used instead of the CPU for a codec on both lists. '
        + 'Needs Hardware Decoding on and a VAAPI encoder.',
    },
    {
      label: 'Force Encoding',
      name: 'forceEncoding',
      type: 'boolean',
      defaultValue: 'true',
      inputUI: {
        type: 'switch',
      },
      tooltip: 'Specify whether to force encoding if stream already has the target codec',
    },
    {
      label: 'VAAPI reference quality',
      name: 'vaapiRefQuality',
      type: 'number',
      defaultValue: '14',
      inputUI: { type: 'text' },
      tooltip: 'For files marked for denoising, and Dolby Vision Profile 5 files: qp of the VMAF reference file (hevc_vaapi).',
    },
    {
      label: 'QSV reference quality',
      name: 'qsvRefQuality',
      type: 'number',
      defaultValue: '12',
      inputUI: { type: 'text' },
      tooltip: 'For files marked for denoising, and Dolby Vision Profile 5 files: global_quality of the VMAF reference file (hevc_qsv).',
    },
  ],
  outputs: [
    {
      number: 1,
      tooltip: 'Continue to next plugin',
    },
  ],
});

const VAAPI_UPLOAD_FILTER = 'format=nv12,hwupload';

// "mpeg4, MSMPEG4v3;wmv3" -> ['mpeg4', 'msmpeg4v3', 'wmv3']
const parseCodecList = (value) => (value === undefined || value === null ? '' : String(value))
  .split(/[\s,;]+/)
  .map((codec) => codec.trim().toLowerCase())
  .filter((codec) => codec !== '');

const RENDER_DEVICE = /^\/dev\/dri\/renderD\d+$/;

const nodeNameOf = (args) => {
  try {
    return String((args.configVars && args.configVars.config && args.configVars.config.nodeName)
      || (args.config && args.config.nodeName) || '').trim();
  } catch (e) {
    return '';
  }
};

// "node=value" lines (new line or ;) -> the value for this node, or ''. Node names compare without case.
const valueForNode = (text, node) => {
  let found = '';
  String(text === undefined || text === null ? '' : text).split(/[\n;]+/).forEach((line) => {
    const at = line.indexOf('=');
    if (at > 0 && node && line.slice(0, at).trim().toLowerCase() === node.toLowerCase()) found = line.slice(at + 1).trim();
  });
  return found;
};

const encodeDeviceFor = (text, node) => {
  const device = valueForNode(text, node);
  if (device && !RENDER_DEVICE.test(device)) {
    throw new Error(`Encode device per node: "${device}" for ${node} is not a /dev/dri/renderD<number> path`);
  }
  return device;
};

// "/dev/dri/renderD128:vc1,h264" -> { device, codecs }, or null when the node has no line
const decodeEntryFor = (text, node) => {
  const value = valueForNode(text, node);
  if (!value) return null;
  const at = value.indexOf(':');
  const device = (at === -1 ? value : value.slice(0, at)).trim();
  const codecs = at === -1 ? [] : parseCodecList(value.slice(at + 1));
  if (!RENDER_DEVICE.test(device) || codecs.length === 0) {
    throw new Error(`Decode on a second GPU: "${value}" for ${node} is not device:codecs, for example /dev/dri/renderD128:vc1`);
  }
  return { device, codecs };
};

// the hardware decoding flags for the second GPU, and the filter that moves the frames to the encode device
const secondGpuInputArgs = (device) => ['-init_hw_device', `vaapi=dec:${device}`, '-hwaccel', 'vaapi',
  '-hwaccel_device', 'dec', '-hwaccel_output_format', 'vaapi'];
const secondGpuFilter = (pixFmt) => `hwdownload,format=${/10/.test(String(pixFmt || '')) ? 'p010' : 'nv12'},hwupload`;

const withDevice = (inputArgs, device) => (inputArgs || [])
  .map((arg, i) => (inputArgs[i - 1] === '-hwaccel_device' ? device : arg));

// the render device getEncoder chose for a VAAPI encoder is in its hardware decoding input arguments
const deviceFromInputArgs = (inputArgs) => {
  const at = Array.isArray(inputArgs) ? inputArgs.indexOf('-hwaccel_device') : -1;
  return at !== -1 && inputArgs[at + 1] ? String(inputArgs[at + 1]) : '';
};

const FILTER_FLAG = '-filter:v:{outputTypeIndex}';

// Dolby Vision Profile 5 (see the header). Sample Size Check and Run VMAF use these too.
const isDoviProfile5 = (variables) => String((variables && variables.user && variables.user.tdarrDoviProfile) || '') === '5';

// api is 'vaapi' or 'qsv': the kind of frames the encoder takes. The source carries no colour tags, hence setparams.
const doviP5Filter = (api) => 'setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc,'
  + 'hwmap=derive_device=opencl:mode=read,'
  + 'tonemap_opencl=format=p010:p=bt2020:t=smpte2084:m=bt2020:r=tv:tonemap=none,'
  + `hwmap=derive_device=${api}:mode=write:reverse=1,format=${api}`;

// the device and decoding flags that go with doviP5Filter; device is the VAAPI render device (not used for QSV)
const doviP5InputArgs = (api, device) => (api === 'vaapi'
  ? ['-init_hw_device', `vaapi=va:${device}`, '-init_hw_device', 'opencl=ocl@va', '-filter_hw_device', 'ocl',
    '-hwaccel', 'vaapi', '-hwaccel_device', 'va', '-hwaccel_output_format', 'vaapi']
  : ['-init_hw_device', 'd3d11va=dx11:,vendor=0x8086', '-init_hw_device', 'qsv=qs@dx11', '-init_hw_device',
    'opencl=ocl@dx11', '-filter_hw_device', 'qs', '-hwaccel', 'd3d11va', '-hwaccel_output_format', 'd3d11']);

// 'vaapi' or 'qsv', or a thrown error for an encoder or system the Profile 5 conversion was not tested with
const doviP5Api = (encoder) => {
  if (encoder === 'hevc_vaapi' && process.platform === 'linux') return 'vaapi';
  if (encoder === 'hevc_qsv' && process.platform === 'win32') return 'qsv';
  throw new Error('Set Video Encoder (CPU Decode List): this file is Dolby Vision Profile 5, which can be converted with '
    + `hevc_vaapi on Linux or hevc_qsv on Windows only, not "${encoder}" on ${process.platform}`);
};

// For GPU encodes, set on every output. Without it ffmpeg adds a software scaler that holds the output to the first
// frame's size, and when the hardware decoder resets partway through a file and the filters are rebuilt, that scaler
// cannot take GPU frames: "Impossible to convert between the formats" and the encode fails near the reset.
const NO_AUTOSCALE = '-noautoscale';

// the denoised reference for a working file; Run VMAF uses the same rule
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
    '-show_entries', 'packet=pts_time,dts_time', '-of', 'csv=p=0']);
  let last = -1;
  packets.split('\n').forEach((line) => {
    // the dts stands in for a packet with no pts (VC-1 kept the Video for Windows way in Matroska, for one)
    const [pts, dts] = line.split(',');
    const t = parseFloat(pts === 'N/A' ? dts : pts);
    if (t > last) last = t;
  });
  // Matroska timestamps can start later than zero
  return last < 0 ? 0 : last - Math.max(0, Number(header.start_time) || 0);
};

const within = (value, fallback, max) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n >= 1 && n <= max ? n : fallback;
};

// for a stream that has just been given its encoder, and is marked for denoising or is Dolby Vision Profile 5: adds the
// denoiser, and the reference output while there is none
const addReference = async (args, stream, encoder, { denoise, convert }) => {
  const log = (m) => args.jobLog(`Set Video Encoder (CPU Decode List): ${m}`);
  const command = args.variables.ffmpegCommand;
  const isVaapi = encoder === 'hevc_vaapi';
  if (denoise && !isVaapi && encoder !== 'hevc_qsv') {
    throw new Error(`Set Video Encoder (CPU Decode List): this file needs denoising, which needs hevc_vaapi or hevc_qsv, `
      + `not "${encoder}"`);
  }
  const user = args.variables.user || {};
  const strength = isVaapi ? within(user.denoiseVaapi, 64, 64) : within(user.denoiseQsv, 100, 100);

  // the upload filter of the CPU decode path, or the Profile 5 conversion, comes before the denoiser
  const chain = [];
  const filterAt = stream.outputArgs.indexOf(FILTER_FLAG);
  if (filterAt !== -1) {
    chain.push(stream.outputArgs[filterAt + 1]);
    stream.outputArgs.splice(filterAt, 2);
  }
  if (denoise && !isVaapi && !command.hardwareDecoding) {
    // decoded on the CPU: vpp_qsv needs the frames on the GPU
    if (!command.overallInputArguments.includes('-init_hw_device')) {
      command.overallInputArguments.push('-init_hw_device', 'qsv=qs', '-filter_hw_device', 'qs');
    }
    chain.push('format=nv12,hwupload=extra_hw_frames=64');
  }
  if (denoise) chain.push(isVaapi ? `denoise_vaapi=denoise=${strength}` : `vpp_qsv=denoise=${strength}`);
  command.shouldProcess = true;
  const what = [convert ? 'converting Dolby Vision Profile 5' : '', denoise ? 'denoising' : ''].filter((w) => w).join(' and ');

  const input = args.inputFileObj._id;
  const reference = referencePathFor(input);
  const ffprobe = ffprobeFor(args.ffmpegPath);
  const have = await videoSecondsOf(ffprobe, reference);
  if (have > 0 && have >= (await videoSecondsOf(ffprobe, input)) - 1) {
    stream.outputArgs.push(FILTER_FLAG, chain.join(','));
    log(`${what} (${chain.join(',')}); the reference is already there: ${reference}`);
    return;
  }

  const refQuality = String(isVaapi
    ? within(args.inputs.vaapiRefQuality, 14, 51)
    : within(args.inputs.qsvRefQuality, 12, 51));
  stream.mapArgs = [
    '-filter_complex', `[0:${stream.index}]${chain.join(',')},split=2[dnref][dnmain]`,
    '-map', '[dnref]', '-c:v', encoder, isVaapi ? '-qp' : '-global_quality', refQuality,
    '-fps_mode', 'passthrough', NO_AUTOSCALE, reference,
    '-map', '[dnmain]',
  ];
  log(`${what} (${chain.join(',')}); also writing the reference (${encoder} ${refQuality}): ${reference}`);
};

const plugin = async (args) => {
  const lib = require('../../../../../methods/lib')();
  // eslint-disable-next-line no-param-reassign
  args.inputs = lib.loadDefaultValues(args.inputs, details);

  const { getEncoder } = require('../../../../FlowHelpers/1.0.0/hardwareUtils');
  const { checkFfmpegCommandInit } = require('../../../../FlowHelpers/1.0.0/interfaces/flowUtils');

  checkFfmpegCommandInit(args);

  const hardwareDecodingInput = args.inputs.hardwareDecoding === true;
  const hardwareType = String(args.inputs.hardwareType);
  const cpuDecodeCodecs = parseCodecList(args.inputs.cpuDecodeCodecs);
  const targetCodec = String(args.inputs.outputCodec);
  const forceEncoding = args.inputs.forceEncoding === true;

  // a video stream this plugin is going to encode (same test as in the loop below) whose codec is on the list
  const isEncoded = (stream) => stream.codec_type === 'video'
    && stream.codec_name !== 'mjpeg'
    && (forceEncoding || stream.codec_name !== targetCodec);
  const onList = (stream) => isEncoded(stream) && cpuDecodeCodecs.includes(String(stream.codec_name).toLowerCase());

  // the hardware decoding input flags come before -i, so they are for the whole file: one stream on the list switches
  // them off for every stream of this job
  const node = nodeNameOf(args);
  const encodeDevice = encodeDeviceFor(args.inputs.encodeDevices, node);
  const second = decodeEntryFor(args.inputs.decodeDevices, node);
  const onSecondGpu = (stream) => hardwareDecodingInput && second !== null && isEncoded(stream)
    && second.codecs.includes(String(stream.codec_name).toLowerCase());
  const useSecond = args.variables.ffmpegCommand.streams.some(onSecondGpu);
  const cpuDecode = args.variables.ffmpegCommand.streams.some((s) => onList(s) && !onSecondGpu(s));
  const hardwareDecoding = hardwareDecodingInput && !cpuDecode && !useSecond;
  // eslint-disable-next-line no-param-reassign
  args.variables.ffmpegCommand.hardwareDecoding = hardwareDecoding;

  // whether an earlier node already put -init_hw_device in the input arguments (before this plugin adds its own)
  const initWasThere = args.variables.ffmpegCommand.overallInputArguments.includes('-init_hw_device');
  let initAdded = false;
  let initNoted = false;
  const denoise = String((args.variables.user && args.variables.user.denoise) || '') === 'true';
  let denoised = false;

  // Dolby Vision Profile 5: everything it cannot be combined with fails here, before anything is added to the command
  const p5 = isDoviProfile5(args.variables);
  let p5Added = false;
  let converted = false;
  if (p5) {
    const refuse = (why) => {
      throw new Error(`Set Video Encoder (CPU Decode List): this file is Dolby Vision Profile 5, and ${why}`);
    };
    if (!hardwareDecodingInput) refuse('Hardware Decoding is off');
    if (useSecond) refuse('"Decode on a second GPU" names its codec for this node');
    if (cpuDecode) refuse('its codec is on the CPU Decode Codecs list');
    if (initWasThere || args.variables.ffmpegCommand.streams.some((s) => (s.inputArgs || []).includes('-init_hw_device'))) {
      refuse('the input arguments already hold -init_hw_device');
    }
  }

  for (let i = 0; i < args.variables.ffmpegCommand.streams.length; i += 1) {
    const stream = args.variables.ffmpegCommand.streams[i];

    if (stream.codec_type === 'video' && stream.codec_name !== 'mjpeg') {
      const { ffmpegPresetEnabled, ffmpegQualityEnabled } = args.inputs;
      const ffmpegPreset = String(args.inputs.ffmpegPreset);
      const ffmpegQuality = String(args.inputs.ffmpegQuality);
      const hardwarEncoding = args.inputs.hardwareEncoding === true;

      if (
        forceEncoding
        || stream.codec_name !== targetCodec
      ) {
        args.variables.ffmpegCommand.shouldProcess = true;

        // eslint-disable-next-line no-await-in-loop
        const encoderProperties = await getEncoder({
          targetCodec,
          hardwareEncoding: hardwarEncoding,
          hardwareType,
          args,
        });

        stream.outputArgs.push('-c:{outputIndex}', encoderProperties.encoder);

        if (ffmpegQualityEnabled) {
          if (encoderProperties.isGpu) {
            if (encoderProperties.encoder === 'hevc_qsv') {
              stream.outputArgs.push('-global_quality', ffmpegQuality);
            } else {
              stream.outputArgs.push('-qp', ffmpegQuality);
            }
          } else {
            stream.outputArgs.push('-crf', ffmpegQuality);
          }
        }

        if (ffmpegPresetEnabled) {
          if (targetCodec !== 'av1' && ffmpegPreset) {
            let presetToUse = ffmpegPreset;
            // Convert CPU preset names to GPU-specific presets for hardware encoders
            if (encoderProperties.isGpu) {
              if (encoderProperties.encoder.includes('nvenc')) {
                const nvencPresetMap = {
                  veryslow: 'p7',
                  slower: 'p7',
                  slow: 'p6',
                  medium: 'p5',
                  fast: 'p4',
                  faster: 'p3',
                  veryfast: 'p2',
                  superfast: 'p1',
                  ultrafast: 'p1',
                };
                presetToUse = nvencPresetMap[ffmpegPreset] || 'p5';
              } else if (encoderProperties.encoder.includes('amf')) {
                const amfPresetMap = {
                  veryslow: 'quality',
                  slower: 'quality',
                  slow: 'quality',
                  medium: 'balanced',
                  fast: 'balanced',
                  faster: 'speed',
                  veryfast: 'speed',
                  superfast: 'speed',
                  ultrafast: 'speed',
                };
                presetToUse = amfPresetMap[ffmpegPreset] || 'balanced';
              } else if (encoderProperties.encoder.includes('qsv')) {
                // QSV: Uses CPU-style preset names directly
              } else {
                // VAAPI, rkmpp, videotoolbox: -preset not supported
                presetToUse = null;
              }
            }
            if (presetToUse) {
              stream.outputArgs.push('-preset', presetToUse);
            }
          }
        }

        const isVaapiEncoder = String(encoderProperties.encoder).includes('vaapi');
        const encoderInputArgs = isVaapiEncoder && encodeDevice
          ? withDevice(encoderProperties.inputArgs, encodeDevice)
          : encoderProperties.inputArgs;
        if (encodeDevice && !isVaapiEncoder) {
          args.jobLog(`Set Video Encoder (CPU Decode List): the encode device applies to VAAPI only, `
            + `not ${encoderProperties.encoder}`);
        }

        const p5Api = p5 ? doviP5Api(String(encoderProperties.encoder)) : '';
        if (p5) {
          if (!p5Added) {
            const device = encodeDevice || deviceFromInputArgs(encoderProperties.inputArgs) || '/dev/dri/renderD128';
            stream.inputArgs.push(...doviP5InputArgs(p5Api, device));
            p5Added = true;
          }
        } else if (hardwareDecoding) {
          stream.inputArgs.push(...encoderInputArgs);
        }

        if (encoderProperties.outputArgs) {
          stream.outputArgs.push(...encoderProperties.outputArgs);
        }

        // decode on the second GPU: its own flags, and the frames are moved to the encode device
        if (useSecond && isVaapiEncoder) {
          const overall = args.variables.ffmpegCommand.overallInputArguments;
          if (initWasThere) {
            throw new Error('Set Video Encoder (CPU Decode List): the input arguments already hold -init_hw_device; '
              + 'decoding on a second GPU sets the devices itself');
          }
          const device = encodeDevice || deviceFromInputArgs(encoderProperties.inputArgs);
          if (!initAdded) {
            overall.push('-init_hw_device', device ? `vaapi=va:${device}` : 'vaapi=va', '-filter_hw_device', 'va');
            initAdded = true;
          }
          stream.inputArgs.push(...secondGpuInputArgs(second.device));
          stream.outputArgs.push(FILTER_FLAG, secondGpuFilter(stream.pix_fmt));
          args.jobLog(`Set Video Encoder (CPU Decode List): video stream ${stream.index} is ${stream.codec_name}: decoded `
            + `on ${second.device}, encoded on ${device || 'the default VAAPI device'}`);
        } else if (useSecond) {
          args.jobLog(`Set Video Encoder (CPU Decode List): decoding on a second GPU needs a VAAPI encoder, not `
            + `${encoderProperties.encoder}; ${stream.codec_name} is decoded on the CPU`);
        }

        // the CPU decode path: nothing is added to the command unless this job has a stream on the list
        if (cpuDecode) {
          const isVaapi = String(encoderProperties.encoder).includes('vaapi');

          if (onList(stream)) {
            args.jobLog(`Set Video Encoder (CPU Decode List): video stream ${stream.index} is ${stream.codec_name}, which is on `
              + `the CPU decode list (${cpuDecodeCodecs.join(', ')}); it is decoded on the CPU, no hardware decoding flags`
              + `${isVaapi ? ', frames uploaded to the VAAPI device with hwupload' : ''}`);
          }

          if (isVaapi) {
            const overall = args.variables.ffmpegCommand.overallInputArguments;
            if (initWasThere) {
              if (!initNoted) {
                args.jobLog('Set Video Encoder (CPU Decode List): the input arguments already hold -init_hw_device, '
                  + 'so none is added; its device must be named "va" for the upload filter to find it');
                initNoted = true;
              }
            } else if (!initAdded) {
              const device = deviceFromInputArgs(encoderInputArgs);
              overall.push('-init_hw_device', device ? `vaapi=va:${device}` : 'vaapi=va', '-filter_hw_device', 'va');
              initAdded = true;
            }
            stream.outputArgs.push(FILTER_FLAG, VAAPI_UPLOAD_FILTER);
          }
        }

        if (encoderProperties.isGpu) stream.outputArgs.push(NO_AUTOSCALE);

        if (p5) stream.outputArgs.push(FILTER_FLAG, doviP5Filter(p5Api));

        if (denoise || p5) {
          // eslint-disable-next-line no-await-in-loop
          await addReference(args, stream, String(encoderProperties.encoder), { denoise, convert: p5 });
          denoised = denoise;
          converted = p5;
        }
      }
    }
  }

  if (denoise && !denoised) {
    throw new Error('Set Video Encoder (CPU Decode List): this file needs denoising, but no video stream is being encoded');
  }

  if (p5 && !converted) {
    throw new Error('Set Video Encoder (CPU Decode List): this file is Dolby Vision Profile 5, but no video stream is being encoded');
  }

  return {
    outputFileObj: args.inputFileObj,
    outputNumber: 1,
    variables: args.variables,
  };
};

module.exports = {
  details, plugin, parseCodecList, referencePathFor, ffprobeFor, videoSecondsOf, isDoviProfile5, doviP5Filter, doviP5InputArgs,
};
