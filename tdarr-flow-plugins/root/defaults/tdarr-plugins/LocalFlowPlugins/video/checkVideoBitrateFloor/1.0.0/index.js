/**
 * Check Video Bitrate Floor — Local Flow Plugin
 *
 * Fails an implausibly small encode. A real picture does not compress to almost nothing at a constant-quality setting: the one
 * file this was built for was a 44-minute 1080p25 episode that came out of a QP 20 HEVC encode at 75 kbps (0.0015 bits per
 * pixel), 0.91 percent of the size of its source. The source was a fake: x264 constant-bitrate filler padded a nearly empty
 * picture to 8 Mbps, so the efficiency gate in front of the encode saw a healthy 0.15 bits per pixel. The size check after the
 * encode only has an upper limit, VMAF scored 95 because the picture was trivial, and the duration and health checks passed.
 *
 * This plugin measures the video bitrate of the working file and compares it with a floor that does not depend on the source:
 *
 *   bits per pixel = video bitrate / (width x height x frames per second)
 *
 * Minimum Bits Per Pixel (default 0.003, about 150 kbps at 1080p24) works for any resolution and frame rate. Minimum Video kbps
 * (default 0, off) is a plain bitrate floor on top of it. The file is below the floor when it is under either one that is set.
 * Both defaults are uncalibrated starting values: 0.003 is far under the one real encode this was compared with (a 1080p24 drama
 * that came out at about 0.057 bits per pixel), but very simple content (animation, slides) can be low and has not been checked.
 *
 * Put it right after the encode, where the working file holds the video only: the bitrate is then the whole file's. After the
 * final combine the audio is taken off at its own bitrate, or at Assumed Audio kbps when a stream reports none, which is a rough
 * figure.
 *
 * Output 1: at or above the floor, or the bitrate could not be measured (the plugin fails open, and says so in the job log and in
 *           the Flow Variable tdarrBitrateFloor, because a missing measurement should not stop a job on its own).
 * Output 2: below the floor - wire this output to a Fail Flow node.
 *
 * Video bitrate, first one that works:
 *   1. the video stream's bit_rate
 *   2. the stream tag BPS / BPS-<lang> (written by mkvmerge)
 *   3. NUMBER_OF_BYTES[-lang] x 8 / DURATION[-lang] stream tags
 *   4. the container's overall bit_rate minus the audio streams (their bit_rate, else Assumed Audio kbps)
 *   5. the file's size on disk x 8 / the container duration, minus the audio streams the same way
 *
 * Sets Flow Variables (readable by Tag Output Metadata): tdarrOutputVideoKbps, tdarrOutputBpp, tdarrBitrateFloor
 * (ok | below-floor | unmeasured).
 */

const details = () => ({
  name: 'Check Video Bitrate Floor',
  description: 'Measures the working file\'s video bitrate and fails an implausibly small one: below Minimum Bits Per Pixel '
    + '(bitrate / width x height x fps, default 0.003) or below Minimum Video kbps (default 0 = off). Put it right after the encode. '
    + 'Output 1 = at or above the floor (or not measurable). Output 2 = below the floor: wire it to Fail Flow.',
  style: { borderColor: '#6efefc' },
  tags: 'video',
  isStartPlugin: false,
  pType: '',
  requiresVersion: '2.11.01',
  sidebarPosition: -1,
  icon: '',
  inputs: [
    {
      label: 'Minimum Bits Per Pixel',
      name: 'minBpp',
      type: 'number',
      defaultValue: '0.003',
      inputUI: { type: 'text' },
      tooltip: 'The file is below the floor when video bitrate / (width x height x fps) is under this. 0 = not checked. '
        + 'Uncalibrated starting value: 0.003 is about 150 kbps at 1080p24. The fake this was built for came out at 0.0015.',
    },
    {
      label: 'Minimum Video kbps',
      name: 'minKbps',
      type: 'number',
      defaultValue: '0',
      inputUI: { type: 'text' },
      tooltip: 'The file is also below the floor when its video bitrate is under this many kbps, whatever the resolution. 0 = not checked.',
    },
    {
      label: 'Assumed Audio kbps',
      name: 'assumedAudioKbps',
      type: 'number',
      defaultValue: '256',
      inputUI: { type: 'text' },
      tooltip: 'Only used when the video bitrate has to be derived from the container bitrate or the file size: '
        + 'subtracted for each audio stream that reports no bitrate of its own. Not needed on a video-only working file.',
    },
  ],
  outputs: [
    { number: 1, tooltip: 'At or above the floor, or the bitrate could not be measured' },
    { number: 2, tooltip: 'Below the floor (Minimum Bits Per Pixel or Minimum Video kbps): fail the flow' },
  ],
});

const num = (v) => Number(String(v === undefined || v === null ? '' : v).trim());

const parseRate = (raw) => {
  if (raw === undefined || raw === null || raw === '') return 0;
  const parts = String(raw).split('/');
  const n = Number(parts[0]);
  const d = parts.length > 1 ? Number(parts[1]) : 1;
  if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0) return 0;
  return n / d;
};

// mkvmerge statistics tag, e.g. "02:40:13.440000000"
const parseClock = (raw) => {
  const m = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(String(raw || '').trim());
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
};

const tagValue = (tags, baseName) => {
  if (!tags) return undefined;
  const wanted = baseName.toUpperCase();
  const keys = Object.keys(tags);
  for (let i = 0; i < keys.length; i += 1) {
    const upper = keys[i].toUpperCase();
    if (upper === wanted || upper.startsWith(`${wanted}-`)) return tags[keys[i]];
  }
  return undefined;
};

const pickVideoStream = (streams) => {
  if (!Array.isArray(streams)) return undefined;
  return streams.find((s) => s.codec_type === 'video'
    && !(s.disposition && Number(s.disposition.attached_pic) === 1)
    && !['mjpeg', 'png', 'bmp', 'gif'].includes(String(s.codec_name || '')));
};

const getFps = (videoStream) => {
  const avg = parseRate(videoStream.avg_frame_rate);
  if (avg > 0 && avg <= 240) return avg;
  const r = parseRate(videoStream.r_frame_rate);
  if (r > 0 && r <= 240) return r;
  return 0;
};

// The audio streams' share of a container bitrate: their own bit_rate, else the assumed one.
const audioBitsPerSecond = (probe, assumedAudioKbps) => {
  const streams = probe && Array.isArray(probe.streams) ? probe.streams : [];
  let total = 0;
  streams.forEach((s) => {
    if (s.codec_type === 'audio') {
      const own = Number(s.bit_rate);
      total += own > 0 ? own : assumedAudioKbps * 1000;
    }
  });
  return total;
};

// { bps, source } or { bps: 0, source: 'unknown' }. fileBytes is the size on disk (0 when unknown).
const getVideoBitrate = (videoStream, probe, assumedAudioKbps, fileBytes) => {
  const direct = Number(videoStream.bit_rate);
  if (direct > 0) return { bps: direct, source: 'stream bit_rate' };

  const bpsTag = Number(tagValue(videoStream.tags, 'BPS'));
  if (bpsTag > 0) return { bps: bpsTag, source: 'stream tag BPS' };

  const bytes = Number(tagValue(videoStream.tags, 'NUMBER_OF_BYTES'));
  const secs = parseClock(tagValue(videoStream.tags, 'DURATION'));
  if (bytes > 0 && secs > 0) return { bps: (bytes * 8) / secs, source: 'stream tags NUMBER_OF_BYTES / DURATION' };

  const audioBps = audioBitsPerSecond(probe, assumedAudioKbps);
  const containerBps = Number(probe && probe.format && probe.format.bit_rate);
  if (containerBps > 0 && containerBps - audioBps > 0) {
    return { bps: containerBps - audioBps, source: 'container bit_rate minus audio' };
  }

  const duration = Number(probe && probe.format && probe.format.duration);
  if (fileBytes > 0 && duration > 0 && (fileBytes * 8) / duration - audioBps > 0) {
    return { bps: (fileBytes * 8) / duration - audioBps, source: 'file size / duration minus audio' };
  }
  return { bps: 0, source: 'unknown' };
};

const plugin = async (args) => {
  const lib = require('../../../../../methods/lib')();
  args.inputs = lib.loadDefaultValues(args.inputs, details);

  const fs = require('fs');
  const log = (m) => args.jobLog(`Check Video Bitrate Floor: ${m}`);
  const fail = (m) => { throw new Error(`Check Video Bitrate Floor: ${m}`); };

  const minBpp = num(args.inputs.minBpp);
  const minKbps = num(args.inputs.minKbps);
  const assumedAudioKbps = num(args.inputs.assumedAudioKbps);
  if (!(minBpp >= 0 && minBpp <= 1)) fail(`Minimum Bits Per Pixel "${args.inputs.minBpp}" is not a number from 0 to 1`);
  if (!(minKbps >= 0 && minKbps <= 1000000)) fail(`Minimum Video kbps "${args.inputs.minKbps}" is not a number from 0 to 1000000`);
  if (!(assumedAudioKbps >= 0 && assumedAudioKbps <= 100000)) fail(`Assumed Audio kbps "${args.inputs.assumedAudioKbps}" is not a number from 0 to 100000`);

  if (!args.variables) args.variables = {};
  if (!args.variables.user) args.variables.user = {};
  const done = (outputNumber, decision) => {
    args.variables.user.tdarrBitrateFloor = decision;
    return { outputFileObj: args.inputFileObj, outputNumber, variables: args.variables };
  };

  if (minBpp === 0 && minKbps === 0) {
    log('both floors are 0, nothing is checked, leaving through output 1');
    return done(1, 'ok');
  }

  const file = args.inputFileObj && args.inputFileObj._id;
  const probe = args.inputFileObj && args.inputFileObj.ffProbeData;
  const video = pickVideoStream(probe && probe.streams);
  if (!video) {
    log('no video stream found in the probe data: not measured, leaving through output 1');
    return done(1, 'unmeasured');
  }

  let fileBytes = 0;
  try { fileBytes = fs.statSync(file).size; } catch (e) { /* the probe data may still be enough */ }

  const width = Number(video.width);
  const height = Number(video.height);
  const fps = getFps(video);
  const { bps, source } = getVideoBitrate(video, probe, assumedAudioKbps, fileBytes);
  if (!(width > 0 && height > 0 && fps > 0 && bps > 0)) {
    log(`could not measure (width=${video.width}, height=${video.height}, fps=${fps || 'unknown'}, bitrate source=${source}): leaving through output 1`);
    return done(1, 'unmeasured');
  }

  const kbps = bps / 1000;
  const bpp = bps / (width * height * fps);
  args.variables.user.tdarrOutputVideoKbps = String(Math.round(kbps));
  args.variables.user.tdarrOutputBpp = bpp.toFixed(4);

  const reasons = [];
  if (minBpp > 0 && bpp < minBpp) reasons.push(`${bpp.toFixed(4)} bits per pixel is under the floor ${minBpp}`);
  if (minKbps > 0 && kbps < minKbps) reasons.push(`${Math.round(kbps)} kbps is under the floor ${minKbps} kbps`);

  log(`${String(video.codec_name || '?')} ${width}x${height} @ ${fps.toFixed(3)} fps, video ${Math.round(kbps)} kbps (${source}) = ${bpp.toFixed(4)} bits/pixel; `
    + `floor: ${minBpp > 0 ? `${minBpp} bits/pixel` : 'no bits/pixel floor'}, ${minKbps > 0 ? `${minKbps} kbps` : 'no kbps floor'}: `
    + `${reasons.length > 0 ? `BELOW THE FLOOR (${reasons.join('; ')}), leaving through output 2` : 'at or above the floor, leaving through output 1'}`);

  return done(reasons.length > 0 ? 2 : 1, reasons.length > 0 ? 'below-floor' : 'ok');
};

module.exports = { details, plugin, getVideoBitrate };
