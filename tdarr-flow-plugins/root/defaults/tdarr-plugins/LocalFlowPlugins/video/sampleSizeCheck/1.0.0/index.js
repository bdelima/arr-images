/**
 * Sample Size Check — Local Flow Plugin
 *
 * Before a whole file is encoded, encodes short clips spread over it on VAAPI, at the quality the encode will use, and
 * compares their size with the same stretches of the source. It is for grainy sources, which a re-encode can make bigger
 * than they were.
 *
 *   1. Plain check: "Plain clips" clips (10). At or under "Size target" percent of the source: encode as usual.
 *   2. Over it: the same clips again with the VAAPI denoiser. If they are less than "Minimum denoise saving" percent smaller
 *      than the plain ones, denoising does not help: output 2.
 *   3. Otherwise "Denoise clips" clips (30, the plain ones among them) are encoded with the denoiser. Over the target, the
 *      quality number goes up one step at a time, up to "Maximum quality offset", until they fit. Nothing fits: output 2.
 *
 * Each size is all the encoded clips together against all the source clips together (bytes per frame), so a high bitrate
 * stretch counts for more than a quiet one.
 *
 * It sets two Flow Variables, which carry across Go To Flow:
 *   user.denoise          'true' when the encode is to use the denoiser (Set Video Encoder (CPU Decode List) and Run VMAF read it), else 'false'
 *   user.sizeCheckOffset  the number of steps to add to the quality number. Give it to Set Re-Encode Offset as
 *                         "Starting offset": {{{args.variables.user.sizeCheckOffset}}}
 *
 * The quality it tests at is "Baseline quality" plus the offset of the library's qualityTier in "Tier offsets". Both must
 * match the Encoder flow (Set Video Encoder's quality and Set Quality With Tier Offset). Node offsets are not applied.
 * Files at or above "Skip from frame rate" are passed on unchecked.
 *
 * Output 1: encode (plain or denoised, the variables say which). Output 2: nothing fits; keep the original.
 * An ffmpeg or ffprobe failure fails the job.
 */

const details = () => ({
  name: 'Sample Size Check',
  description: 'Encodes short sample clips on VAAPI and compares them with the source, to decide before the full encode '
    + 'whether the file needs the denoiser and a higher quality number to come out smaller.',
  style: { borderColor: '#6efefc' },
  tags: 'video',
  isStartPlugin: false,
  pType: '',
  requiresVersion: '2.11.01',
  sidebarPosition: -1,
  icon: '',
  inputs: [
    {
      label: 'Size target (percent of source)',
      name: 'sizeTarget',
      type: 'number',
      defaultValue: '90',
      inputUI: { type: 'text' },
      tooltip: 'The samples must be at or under this percentage of the source.',
    },
    {
      label: 'Plain clips',
      name: 'plainClips',
      type: 'number',
      defaultValue: '10',
      inputUI: { type: 'text' },
      tooltip: 'Clips in the first check, without denoising.',
    },
    {
      label: 'Denoise clips',
      name: 'denoiseClips',
      type: 'number',
      defaultValue: '30',
      inputUI: { type: 'text' },
      tooltip: 'Clips used to judge the denoised size. The plain clips are among them. Never fewer than Plain clips.',
    },
    {
      label: 'Clip length (seconds)',
      name: 'clipSeconds',
      type: 'number',
      defaultValue: '10',
      inputUI: { type: 'text' },
      tooltip: 'Length of each clip.',
    },
    {
      label: 'Minimum denoise saving (percent)',
      name: 'minSaving',
      type: 'number',
      defaultValue: '15',
      inputUI: { type: 'text' },
      tooltip: 'The denoised clips must be at least this much smaller than the same plain clips, or the denoiser is not used.',
    },
    {
      label: 'Maximum quality offset',
      name: 'maxOffset',
      type: 'number',
      defaultValue: '8',
      inputUI: { type: 'text' },
      tooltip: 'The most steps added to the quality number while looking for a size that fits.',
    },
    {
      label: 'Baseline quality',
      name: 'baseQuality',
      type: 'number',
      defaultValue: '20',
      inputUI: { type: 'text' },
      tooltip: 'The VAAPI quality number (qp) of the Encoder flow\'s Set Video Encoder node.',
    },
    {
      label: 'Tier offsets',
      name: 'tierOffsets',
      type: 'string',
      defaultValue: 'better=+1\nbalanced=+2\nsmaller=+3\nsmallest=+4',
      inputUI: { type: 'textarea' },
      tooltip: 'The same list as Set Quality With Tier Offset: tier=offset, by the library variable qualityTier.',
    },
    {
      label: 'Denoise strength',
      name: 'denoise',
      type: 'number',
      defaultValue: '64',
      inputUI: { type: 'text' },
      tooltip: 'denoise_vaapi strength, 1 to 64.',
    },
    {
      label: 'VAAPI device',
      name: 'device',
      type: 'string',
      defaultValue: '',
      inputUI: { type: 'text' },
      tooltip: 'For example /dev/dri/renderD129. Empty: the first render device, as Set Video Encoder picks it.',
    },
    {
      label: 'CPU Decode Codecs',
      name: 'cpuDecodeCodecs',
      type: 'string',
      defaultValue: 'mpeg4',
      inputUI: { type: 'text' },
      tooltip: 'Source codecs decoded on the CPU, as on the encoder node.',
    },
    {
      label: 'Skip from frame rate',
      name: 'skipFromFps',
      type: 'number',
      defaultValue: '31',
      inputUI: { type: 'text' },
      tooltip: 'Files at or above this frame rate are passed to output 1 unchecked.',
    },
  ],
  outputs: [
    { number: 1, tooltip: 'Encode (plain or denoised)' },
    { number: 2, tooltip: 'Nothing fits: keep the original' },
  ],
});

const num = (value, fallback, min, max) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

const parseRate = (text) => {
  const m = /^(\d+)(?:\/(\d+))?$/.exec(String(text || '').trim());
  if (!m) return 0;
  const den = m[2] === undefined ? 1 : Number(m[2]);
  return den > 0 ? Number(m[1]) / den : 0;
};

const tierOffset = (text, tier) => {
  let offset = 0;
  String(text || '').split(/[\n,;]+/).forEach((raw) => {
    const m = /^([^=]+)=\s*([+-]?\d+)$/.exec(raw.trim());
    if (m && m[1].trim().toLowerCase() === tier.toLowerCase()) offset = Number(m[2]);
  });
  return offset;
};

// clip start times: the middle of each of n equal parts, kept inside the file
const spread = (n, duration, span) => {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const t = (duration * (i + 0.5)) / n;
    out.push(Math.round(Math.max(0, Math.min(t, duration - span)) * 1000) / 1000);
  }
  return out;
};

// n times spread over the file that include every one of `keep`: each kept time takes the place of the nearest one
const spreadWith = (n, duration, span, keep) => {
  const out = spread(n, duration, span);
  const taken = new Set();
  keep.forEach((t) => {
    let best = -1;
    out.forEach((v, i) => {
      if (!taken.has(i) && (best < 0 || Math.abs(v - t) < Math.abs(out[best] - t))) best = i;
    });
    if (best >= 0) {
      out[best] = t;
      taken.add(best);
    }
  });
  return out;
};

const ffprobeFor = (ffmpegPath) => {
  const path = require('path');
  const base = path.basename(String(ffmpegPath || ''));
  if (!/ffmpeg/i.test(base)) return 'ffprobe';
  const sibling = base.replace(/ffmpeg/i, 'ffprobe');
  const dir = path.dirname(String(ffmpegPath));
  return dir === '.' ? sibling : path.join(dir, sibling);
};

const run = (command, commandArgs) => new Promise((resolve, reject) => {
  const { execFile } = require('child_process');
  execFile(command, commandArgs, { timeout: 600000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (err) reject(new Error(`${command} failed: ${String(stderr || err.message).trim().slice(-600)}`));
    else resolve(String(stdout));
  });
});

const plugin = async (args) => {
  const lib = require('../../../../../methods/lib')();
  args.inputs = lib.loadDefaultValues(args.inputs, details);

  const fs = require('fs');
  const { getPluginWorkDir } = require('../../../../FlowHelpers/1.0.0/fileUtils');
  const log = (m) => args.jobLog(`Sample Size Check: ${m}`);

  if (!args.variables.user) args.variables.user = {};
  const user = args.variables.user;
  user.denoise = 'false';
  user.sizeCheckOffset = '0';
  const done = (outputNumber) => ({ outputFileObj: args.inputFileObj, outputNumber, variables: args.variables });

  const file = args.inputFileObj._id;
  const ffmpeg = String(args.ffmpegPath || 'ffmpeg');
  const ffprobe = ffprobeFor(ffmpeg);

  const info = JSON.parse(await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
    'stream=codec_name,avg_frame_rate,r_frame_rate:format=duration,start_time', '-of', 'json', file]));
  const video = (info.streams || [])[0];
  if (!video) throw new Error(`Sample Size Check: ${file} has no video stream`);
  const fps = parseRate(video.avg_frame_rate) || parseRate(video.r_frame_rate);
  // Matroska's duration is where the file ends, so a start time is taken off it
  const startTime = Number(info.format && info.format.start_time) || 0;
  const duration = Number(info.format && info.format.duration) - Math.max(0, startTime);
  if (!(fps > 0) || !(duration > 0)) throw new Error(`Sample Size Check: no frame rate or duration for ${file}`);

  const skipFromFps = num(args.inputs.skipFromFps, 31, 1, 1000);
  if (fps >= skipFromFps) {
    log(`${fps.toFixed(3)} fps is not below ${skipFromFps}: not checked`);
    return done(1);
  }

  const target = num(args.inputs.sizeTarget, 90, 1, 1000);
  const minSaving = num(args.inputs.minSaving, 15, 0, 100);
  const maxOffset = Math.round(num(args.inputs.maxOffset, 8, 0, 30));
  const strength = Math.round(num(args.inputs.denoise, 64, 1, 64));
  const plainCount = Math.round(num(args.inputs.plainClips, 10, 1, 500));
  const denoiseCount = Math.max(plainCount, Math.round(num(args.inputs.denoiseClips, 30, 1, 500)));
  const frames = Math.max(1, Math.round(num(args.inputs.clipSeconds, 10, 1, 120) * fps));
  const span = frames / fps;

  const tier = String((args.userVariables && args.userVariables.library && args.userVariables.library.qualityTier) || '').trim();
  const offsetOfTier = tier === '' ? 0 : tierOffset(args.inputs.tierOffsets, tier);
  const quality = Math.round(num(num(args.inputs.baseQuality, 20, 1, 51) + offsetOfTier, 20, 1, 51));

  let device = String(args.inputs.device || '').trim();
  if (device === '') {
    let found = [];
    try {
      found = fs.readdirSync('/dev/dri').filter((f) => f.startsWith('renderD')).sort();
    } catch (e) { /* no /dev/dri: keep the usual name */ }
    device = `/dev/dri/${found[0] || 'renderD128'}`;
  }

  const cpuDecode = String(args.inputs.cpuDecodeCodecs || '').toLowerCase().split(/[\s,;]+/)
    .includes(String(video.codec_name).toLowerCase());
  const hwArgs = cpuDecode
    ? ['-init_hw_device', `vaapi=va:${device}`, '-filter_hw_device', 'va']
    : ['-init_hw_device', `vaapi=va:${device}`, '-hwaccel', 'vaapi', '-hwaccel_device', 'va',
      '-hwaccel_output_format', 'vaapi', '-filter_hw_device', 'va'];

  const clipFile = `${getPluginWorkDir(args)}/size-check.mkv`;

  // bytes per frame of the source from time t for one clip
  const sourceCache = new Map();
  const sourceSize = async (t) => {
    if (sourceCache.has(t)) return sourceCache.get(t);
    const from = startTime + t;
    const out = await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', `${from}%+${span + 20}`,
      '-show_entries', 'packet=pts_time,size', '-of', 'csv=p=0', file]);
    let bytes = 0;
    let count = 0;
    out.split('\n').forEach((line) => {
      const [pts, size] = line.split(',');
      const p = Number(pts);
      if (pts !== 'N/A' && p >= from - 0.001 && p < from + span - 0.001 && Number(size) > 0) {
        bytes += Number(size);
        count += 1;
      }
    });
    if (count === 0) throw new Error(`Sample Size Check: no source packets read at ${t} s`);
    sourceCache.set(t, bytes / count);
    return bytes / count;
  };

  // bytes per frame of one encoded clip
  const encodeSize = async (t, denoise, qp) => {
    const chain = [];
    if (cpuDecode) chain.push('format=nv12,hwupload');
    if (denoise) chain.push(`denoise_vaapi=denoise=${strength}`);
    await run(ffmpeg, ['-nostdin', '-v', 'error', '-y', ...hwArgs, '-ss', String(t), '-i', file, '-map', '0:v:0',
      ...(chain.length ? ['-vf', chain.join(',')] : []), '-frames:v', String(frames), '-c:v', 'hevc_vaapi',
      '-qp', String(qp), '-fps_mode', 'passthrough', clipFile]);
    const out = await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=size', '-of',
      'csv=p=0', clipFile]);
    let bytes = 0;
    let count = 0;
    out.split('\n').forEach((line) => {
      const size = parseInt(line, 10);
      if (size > 0) {
        bytes += size;
        count += 1;
      }
    });
    if (count === 0) throw new Error(`Sample Size Check: the clip at ${t} s encoded no frames`);
    return bytes / count;
  };

  const encodeCache = new Map();
  // percentage of the source that the clips at these times come to
  const measure = async (times, denoise, qp) => {
    let source = 0;
    let encoded = 0;
    for (let i = 0; i < times.length; i += 1) {
      const key = `${times[i]}|${denoise}|${qp}`;
      if (!encodeCache.has(key)) {
        // eslint-disable-next-line no-await-in-loop
        encodeCache.set(key, await encodeSize(times[i], denoise, qp));
      }
      // eslint-disable-next-line no-await-in-loop
      source += await sourceSize(times[i]);
      encoded += encodeCache.get(key);
      if (typeof args.updateWorker === 'function') {
        try { args.updateWorker({ percentage: Math.round((100 * (i + 1)) / times.length) }); } catch (e) { /* cosmetic */ }
      }
    }
    return (100 * encoded) / source;
  };

  const pct = (v) => `${v.toFixed(1)}%`;
  const plainTimes = spread(plainCount, duration, span);
  const denoiseTimes = spreadWith(denoiseCount, duration, span, plainTimes);

  log(`${fps.toFixed(3)} fps, ${(duration / 60).toFixed(1)} min, clips of ${frames} frames, hevc_vaapi qp ${quality}`
    + `${tier ? ` (tier ${tier})` : ''} on ${device}; target ${target}% of the source`);

  try {
    const plain = await measure(plainTimes, false, quality);
    log(`plain, ${plainTimes.length} clips: ${pct(plain)}`);
    if (plain <= target) {
      log('fits: encode without denoising');
      return done(1);
    }

    const sample = await measure(plainTimes, true, quality);
    const saving = 100 * (1 - sample / plain);
    log(`denoised, the same ${plainTimes.length} clips: ${pct(sample)}, ${pct(saving)} smaller than plain`);
    if (saving < minSaving) {
      log(`denoising saves less than ${minSaving}%: keep the original`);
      return done(2);
    }

    for (let step = 0; step <= maxOffset && quality + step <= 51; step += 1) {
      // eslint-disable-next-line no-await-in-loop
      const size = await measure(denoiseTimes, true, quality + step);
      log(`denoised, ${denoiseTimes.length} clips, qp ${quality + step}: ${pct(size)}`);
      if (size <= target) {
        user.denoise = 'true';
        user.sizeCheckOffset = String(step);
        log(`fits: encode with denoising, quality offset +${step}`);
        return done(1);
      }
    }
    log(`nothing up to offset +${maxOffset} fits: keep the original`);
    return done(2);
  } finally {
    try { fs.unlinkSync(clipFile); } catch (e) { /* nothing was written */ }
  }
};

module.exports = {
  details, plugin, spread, spreadWith, tierOffset,
};
