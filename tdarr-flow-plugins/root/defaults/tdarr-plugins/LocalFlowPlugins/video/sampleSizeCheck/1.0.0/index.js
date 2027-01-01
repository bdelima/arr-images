/**
 * Sample Size Check — Local Flow Plugin
 *
 * Before a whole file is encoded, encodes short clips spread over it on VAAPI, at the baseline quality (the best tier's),
 * and compares their size with the same stretches of the source. It is for grainy sources, which a re-encode can make bigger
 * than they were, or only a little smaller.
 *
 *   1. Plain check: "Plain clips" clips (10). At or under "Middle band" percent of the source (50): encode as usual.
 *   2. Middle band (over that, at or under "Size target"): the file fits, but is still large. The same clips again with the
 *      VAAPI denoiser at the middle band strength (32). It is used only if the denoised clips are smaller by at least
 *      "Middle band minimum saving" points of the source (15), for example 70% plain and 52% denoised is 18 points. Either
 *      way the file is encoded, at the usual quality number.
 *   3. Rescue (over "Size target"): the same clips again with the denoiser at the rescue strength (64). It is used only if
 *      they are at least "Rescue minimum saving" percent smaller than the plain ones. This decides the denoiser and nothing
 *      else.
 *   4. Rescue only: "Denoise clips" clips (30, the plain ones among them) are encoded, with the denoiser if step 2 chose it and without it
 *      if not. Over the target, the quality number goes up one step at a time, up to "Maximum quality offset", until they
 *      fit. Nothing fits: output 2.
 *
 * Each size is all the encoded clips together against all the source clips together (bytes per frame), so a high bitrate
 * stretch counts for more than a quiet one.
 *
 * It sets these Flow Variables, which carry across Go To Flow:
 *   user.denoise          'true' when the encode is to use the denoiser (Set Video Encoder (CPU Decode List) and Run VMAF read it), else 'false'
 *   user.denoiseVaapi     the strength the encoder uses with VAAPI (1 to 64); empty when not denoising
 *   user.denoiseQsv       the strength the encoder uses with QSV (1 to 100); empty when not denoising. The samples are VAAPI
 *                         only, and the QSV values are not measured: they are starting guesses.
 *   user.sizeCheckOffset  the number of steps to add to the quality number. Set Quality With Tier Offset adds it on top
 *                         of the tier's offset; there is nothing to wire.
 *
 * Dolby Vision Profile 5 files (Flow Variable user.tdarrDoviProfile is '5') are converted in every clip, plain and
 * denoised, with the same filter the encoder uses, and are still compared with the source's packet sizes. CPU decoding
 * and a second decode GPU fail the job for them.
 *
 * It tests at "Baseline quality" whatever the library's quality tier is. The offset it finds is added on top of the tier's
 * own offset in the Encoder flow, so the tiers keep their spacing. "Baseline quality" must match Set Video Encoder's quality.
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
      label: 'Middle band: plain size over (percent of source)',
      name: 'middleFrom',
      type: 'number',
      defaultValue: '50',
      inputUI: { type: 'text' },
      tooltip: 'Plain samples over this, and at or under the size target, are also tried with the middle band denoiser. '
        + 'Set it to the size target or higher to turn the middle band off.',
    },
    {
      label: 'Middle band minimum saving (points of source)',
      name: 'middleMinSaving',
      type: 'number',
      defaultValue: '15',
      inputUI: { type: 'text' },
      tooltip: 'Plain size minus denoised size, both as percent of the source: 70% plain and 52% denoised is 18 points. '
        + 'Under this, the file is encoded without denoising.',
    },
    {
      label: 'Middle band denoise strength (VAAPI)',
      name: 'middleDenoise',
      type: 'number',
      defaultValue: '32',
      inputUI: { type: 'text' },
      tooltip: 'denoise_vaapi strength, 1 to 64.',
    },
    {
      label: 'Middle band denoise strength (QSV)',
      name: 'middleQsvDenoise',
      type: 'number',
      defaultValue: '50',
      inputUI: { type: 'text' },
      tooltip: 'vpp_qsv denoise strength, 1 to 100, for a middle band file encoded with QSV. A guess, not measured.',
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
      tooltip: 'Clips used to find the quality offset, with or without the denoiser. The plain clips are among them. '
        + 'Never fewer than Plain clips.',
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
      label: 'Rescue minimum saving (percent smaller than plain)',
      name: 'minSaving',
      type: 'number',
      defaultValue: '15',
      inputUI: { type: 'text' },
      tooltip: 'Only over the size target: the denoised clips must be at least this much smaller than the same plain clips, '
        + 'or the denoiser is not used.',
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
      tooltip: 'The VAAPI quality number (qp) of the Encoder flow\'s Set Video Encoder node: the best tier\'s. Tier offsets '
        + 'are not applied here; the Encoder adds them to the offset found.',
    },
    {
      label: 'Rescue denoise strength (VAAPI)',
      name: 'denoise',
      type: 'number',
      defaultValue: '64',
      inputUI: { type: 'text' },
      tooltip: 'Over the size target: denoise_vaapi strength, 1 to 64.',
    },
    {
      label: 'Rescue denoise strength (QSV)',
      name: 'qsvDenoise',
      type: 'number',
      defaultValue: '100',
      inputUI: { type: 'text' },
      tooltip: 'Over the size target: vpp_qsv denoise strength, 1 to 100, for a file encoded with QSV. Not measured.',
    },
    {
      label: 'Encode device per node',
      name: 'device',
      type: 'string',
      defaultValue: '',
      inputUI: { type: 'textarea' },
      tooltip: 'For a node with two GPUs: one line per node, node=device, for example naples-local=/dev/dri/renderD129. '
        + 'A node with no line uses the first render device. A device path on its own applies to every node. Empty: the '
        + 'first render device.',
    },
    {
      label: 'Decode on a second GPU',
      name: 'decodeDevices',
      type: 'string',
      defaultValue: '',
      inputUI: { type: 'textarea' },
      tooltip: 'One line per node, node=device:codecs, for example naples-local=/dev/dri/renderD128:vc1. Those codecs are '
        + 'decoded on that device and encoded on the encode device, instead of on the CPU. Keep it the same as on the '
        + 'encoder nodes.',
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

// "node=value" lines (new line or ;) -> the value for this node, or ''. Node names compare without case.
const valueForNode = (text, node) => {
  let found = '';
  String(text === undefined || text === null ? '' : text).split(/[\n;]+/).forEach((line) => {
    const at = line.indexOf('=');
    if (at > 0 && node && line.slice(0, at).trim().toLowerCase() === node.toLowerCase()) found = line.slice(at + 1).trim();
  });
  return found;
};

// The "Encode device per node" input (saved as "device"): node=device lines, or one path for every node.
// '' = no device named for this node.
const encodeDeviceFor = (text, node) => {
  const value = String(text === undefined || text === null ? '' : text).trim();
  if (!value.includes('=')) return value;
  const device = valueForNode(value, node);
  if (device && !/^\/dev\/dri\/renderD\d+$/.test(device)) {
    throw new Error(`Encode device per node: "${device}" for ${node} is not a /dev/dri/renderD<number> path`);
  }
  return device;
};

// "node=device:codecs" lines: the device that decodes this codec on this node, or ''.
// Keep the rules the same as in Set Video Encoder (CPU Decode List).
const secondGpuFor = (text, node, codec) => {
  const value = valueForNode(text, node);
  if (!value) return '';
  const at = value.indexOf(':');
  const device = (at === -1 ? value : value.slice(0, at)).trim();
  const codecs = (at === -1 ? '' : value.slice(at + 1)).toLowerCase().split(/[\s,]+/).filter((c) => c !== '');
  if (!/^\/dev\/dri\/renderD\d+$/.test(device) || codecs.length === 0) {
    throw new Error(`Decode on a second GPU: "${value}" for ${node} is not device:codecs, for example /dev/dri/renderD128:vc1`);
  }
  return codecs.includes(codec) ? device : '';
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
  user.denoiseVaapi = '';
  user.denoiseQsv = '';
  user.sizeCheckOffset = '0';
  const done = (outputNumber) => ({ outputFileObj: args.inputFileObj, outputNumber, variables: args.variables });

  const file = args.inputFileObj._id;
  const ffmpeg = String(args.ffmpegPath || 'ffmpeg');
  const ffprobe = ffprobeFor(ffmpeg);

  const info = JSON.parse(await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
    'stream=codec_name,pix_fmt,avg_frame_rate,r_frame_rate:format=duration,start_time', '-of', 'json', file]));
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
  const rescue = {
    vaapi: Math.round(num(args.inputs.denoise, 64, 1, 64)),
    qsv: Math.round(num(args.inputs.qsvDenoise, 100, 1, 100)),
  };
  const middle = {
    vaapi: Math.round(num(args.inputs.middleDenoise, 32, 1, 64)),
    qsv: Math.round(num(args.inputs.middleQsvDenoise, 50, 1, 100)),
  };
  const middleFrom = num(args.inputs.middleFrom, 50, 0, 1000);
  const middleMinSaving = num(args.inputs.middleMinSaving, 15, 0, 100);
  const useDenoiser = (strengths) => {
    user.denoise = 'true';
    user.denoiseVaapi = String(strengths.vaapi);
    user.denoiseQsv = String(strengths.qsv);
  };
  const plainCount = Math.round(num(args.inputs.plainClips, 10, 1, 500));
  const denoiseCount = Math.max(plainCount, Math.round(num(args.inputs.denoiseClips, 30, 1, 500)));
  const frames = Math.max(1, Math.round(num(args.inputs.clipSeconds, 10, 1, 120) * fps));
  const span = frames / fps;

  const quality = Math.round(num(args.inputs.baseQuality, 20, 1, 51));

  const node = String((args.configVars && args.configVars.config && args.configVars.config.nodeName)
    || (args.config && args.config.nodeName) || '').trim();
  let device = encodeDeviceFor(args.inputs.device, node);
  if (device === '') {
    let found = [];
    try {
      found = fs.readdirSync('/dev/dri').filter((f) => f.startsWith('renderD')).sort();
    } catch (e) { /* no /dev/dri: keep the usual name */ }
    device = `/dev/dri/${found[0] || 'renderD128'}`;
  }

  // the same rules as the encoder node: a line for this node and codec wins over the CPU list
  const codec = String(video.codec_name).toLowerCase();
  const second = secondGpuFor(args.inputs.decodeDevices, node, codec);

  const cpuDecode = !second
    && String(args.inputs.cpuDecodeCodecs || '').toLowerCase().split(/[\s,;]+/).includes(codec);
  let hwArgs;
  if (second) {
    hwArgs = ['-init_hw_device', `vaapi=va:${device}`, '-init_hw_device', `vaapi=dec:${second}`, '-hwaccel', 'vaapi',
      '-hwaccel_device', 'dec', '-hwaccel_output_format', 'vaapi', '-filter_hw_device', 'va'];
    log(`${codec} is decoded on ${second}`);
  } else if (cpuDecode) {
    hwArgs = ['-init_hw_device', `vaapi=va:${device}`, '-filter_hw_device', 'va'];
  } else {
    hwArgs = ['-init_hw_device', `vaapi=va:${device}`, '-hwaccel', 'vaapi', '-hwaccel_device', 'va',
      '-hwaccel_output_format', 'vaapi', '-filter_hw_device', 'va'];
  }
  // Dolby Vision Profile 5: the same conversion as the encode (see Set Video Encoder (CPU Decode List))
  const enc = require('../../setVideoEncoderCpuDecode/1.0.0/index');
  const p5 = enc.isDoviProfile5(args.variables);
  if (p5) {
    if (second || cpuDecode) {
      throw new Error('Sample Size Check: this file is Dolby Vision Profile 5, which cannot be decoded on the CPU or on a second GPU');
    }
    hwArgs = enc.doviP5InputArgs('vaapi', device);
    log('Dolby Vision Profile 5: every clip is converted');
  }
  const upload = /10/.test(String(video.pix_fmt || '')) ? 'p010' : 'nv12';

  const clipFile = `${getPluginWorkDir(args)}/size-check.mkv`;

  // bytes per frame of the source from time t for one clip
  const sourceCache = new Map();
  const sourceSize = async (t) => {
    if (sourceCache.has(t)) return sourceCache.get(t);
    const from = startTime + t;
    const out = await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', `${from}%+${span + 20}`,
      '-show_entries', 'packet=pts_time,dts_time,size', '-of', 'csv=p=0', file]);
    let bytes = 0;
    let count = 0;
    out.split('\n').forEach((line) => {
      // ffprobe prints the columns in its own order: pts_time, dts_time, size. Some files have packets with no pts
      // (VC-1 kept the Video for Windows way in Matroska, for one), so the dts stands in for it.
      const [pts, dts, size] = line.split(',');
      const stamp = pts === 'N/A' ? dts : pts;
      const p = Number(stamp);
      if (stamp !== 'N/A' && p >= from - 0.001 && p < from + span - 0.001 && Number(size) > 0) {
        bytes += Number(size);
        count += 1;
      }
    });
    if (count === 0) throw new Error(`Sample Size Check: no source packets read at ${t} s`);
    sourceCache.set(t, bytes / count);
    return bytes / count;
  };

  // bytes per frame of one encoded clip; strength 0 = no denoiser
  const encodeSize = async (t, strength, qp) => {
    const chain = [];
    if (p5) chain.push(enc.doviP5Filter('vaapi'));
    if (cpuDecode) chain.push('format=nv12,hwupload');
    if (second) chain.push(`hwdownload,format=${upload},hwupload`);
    if (strength) chain.push(`denoise_vaapi=denoise=${strength}`);
    await run(ffmpeg, ['-nostdin', '-v', 'error', '-y', ...hwArgs, '-ss', String(t), '-i', file, '-map', '0:v:0',
      ...(chain.length ? ['-vf', chain.join(',')] : []), '-frames:v', String(frames), '-c:v', 'hevc_vaapi',
      '-qp', String(qp), '-fps_mode', 'passthrough', '-noautoscale', clipFile]);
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
  const measure = async (times, strength, qp) => {
    let source = 0;
    let encoded = 0;
    for (let i = 0; i < times.length; i += 1) {
      const key = `${times[i]}|${strength}|${qp}`;
      if (!encodeCache.has(key)) {
        // eslint-disable-next-line no-await-in-loop
        encodeCache.set(key, await encodeSize(times[i], strength, qp));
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
    + ` on ${device}; target ${target}% of the source`);

  try {
    const plain = await measure(plainTimes, 0, quality);
    log(`plain, ${plainTimes.length} clips: ${pct(plain)}`);
    if (plain <= Math.min(middleFrom, target)) {
      log('fits: encode without denoising');
      return done(1);
    }

    if (plain <= target) {
      const lighter = await measure(plainTimes, middle.vaapi, quality);
      const points = plain - lighter;
      log(`middle band (over ${middleFrom}%): denoised at ${middle.vaapi}, the same ${plainTimes.length} clips: `
        + `${pct(lighter)}, ${points.toFixed(1)} points of the source smaller than plain`);
      if (points >= middleMinSaving) {
        useDenoiser(middle);
        log(`fits: encode with denoising at strength ${middle.vaapi} (QSV ${middle.qsv})`);
      } else {
        log(`denoising saves less than ${middleMinSaving} points: encode without it`);
      }
      return done(1);
    }

    const sample = await measure(plainTimes, rescue.vaapi, quality);
    const saving = 100 * (1 - sample / plain);
    log(`denoised at ${rescue.vaapi}, the same ${plainTimes.length} clips: ${pct(sample)}, ${pct(saving)} smaller than plain`);
    const denoise = saving >= minSaving;
    if (!denoise) log(`denoising saves less than ${minSaving}%: not used`);
    const kind = denoise ? 'denoised' : 'plain';

    for (let step = 0; step <= maxOffset && quality + step <= 51; step += 1) {
      // eslint-disable-next-line no-await-in-loop
      const size = await measure(denoiseTimes, denoise ? rescue.vaapi : 0, quality + step);
      log(`${kind}, ${denoiseTimes.length} clips, qp ${quality + step}: ${pct(size)}`);
      if (size <= target) {
        if (denoise) useDenoiser(rescue);
        user.sizeCheckOffset = String(step);
        log(`fits: encode ${denoise ? 'with' : 'without'} denoising, quality offset +${step}`);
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
  details, plugin, spread, spreadWith,
};
