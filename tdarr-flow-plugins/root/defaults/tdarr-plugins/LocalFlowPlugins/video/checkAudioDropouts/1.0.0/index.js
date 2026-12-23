/**
 * Check Audio Dropouts — Local Flow Plugin
 *
 * Looks for audio dropouts in the English default audio stream of the working file: stretches of digital silence cut into
 * the middle of loud audio. A bad release can carry dozens of them (in the file this was built for, 44 in five minutes of a
 * race, the longest 0.9 s); the audio data is intact and the container has no gaps, so a decode check and a timestamp check
 * both pass, and what a listener hears is crackling or static where the sound cuts out and comes back.
 *
 * A second reason to flag the file is a stream that is silent for most of its length. A release can carry a track of
 * digital silence for the whole episode (one such file was 44 minutes of silence in 1.4 MB of AAC): there is no sound for a
 * dropout to be cut into, so the dropout count stays at 0, and the silence is listed as "ignored" because it starts at the
 * start of the stream. The same scan adds up every silence it found (at or below the Silence Level on all channels, at least
 * the Minimum Silence Length) and compares the total with the stream's length. At or above Silent Share To Flag The File (default
 * 90 percent) the file is flagged. 0 turns this off. A silent track is rare on a real episode, but a silent film or a stream
 * of near-silence at a low level is not a bad release, so the share is a setting.
 *
 * Output 1: fewer dropouts than the minimum were found, and the stream is not silent for the flagged share - carry on.
 * Output 2: the minimum number of dropouts or more were found, or the stream is silent for the flagged share or more - wire
 *           this output to a Fail Flow node. Every spot is written to the job log so the result can be reviewed independently.
 * A scan that cannot be made (no ffmpeg, no audio stream tagged with an accepted language, ffmpeg failing or timing out,
 * a bad input value) fails the job; it never leaves through output 1.
 *
 * Which file is scanned (File To Scan). working (the default): the flow's working file, as before. audioSubs: the audio+subs
 * file that Split Streams (ffmpeg) wrote into the remux cache, whose path is in the Flow Variable user.audioSubsFile. Put the
 * step after Split Streams and choose audioSubs, and the scan reads that small cache file instead of the original, which may
 * sit on a hard drive that Split Streams has just read once. The working file is not touched either way, and the flow carries
 * on with it. With audioSubs a missing variable or file fails the job (the step is before Split Streams, or the file was
 * removed); the probe data Tdarr holds describes the working file, so it is not used as a stand-in for the audio+subs file.
 *
 * Which stream is scanned: the audio streams tagged with an accepted language (default eng, the same exact match as Require
 * English Audio and the "Remove non-english audio" step); among them the one flagged default, or the first of them when none
 * is flagged. The job log lists every audio stream and says which one was chosen and why. The streams are read from the file
 * itself with ffprobe (from the probe data Tdarr holds if ffprobe cannot be run), so a stream removed earlier in the flow is
 * not picked.
 *
 * What counts as a dropout. One ffmpeg pass decodes the stream once (as float, in frames of 1536 samples, 32 ms at 48 kHz, so the
 * figures do not depend on the codec) and reports two things: every stretch of silence (all channels at or below the silence level together, at least the minimum
 * length, found with ffmpeg's silencedetect), and, for every frame, the highest peak and
 * the largest step from one sample to the next. A silence is counted as a dropout when it is no longer than the maximum
 * dropout length and the sound around it is loud: the loudest of the three frames before it, and the loudest of the three
 * frames after it, both at or above the loud level, i.e. it is cut into the middle of sound. The frame that holds the cut
 * itself is skipped, because a codec smears a cut across it (an AC3 encode of a hard cut to zero has a quiet frame on each
 * side of the silence before the sound is at full level again). A silence at the start or end of the stream, one after a
 * fade (the frames before it are quiet), and a long silence are not counted, and are listed as ignored with the reason. The
 * step of the frame that holds each edge is logged and can also be required (Minimum edge step); it is the largest step
 * anywhere in the frame, not exactly at the cut, and a smeared cut has a small one, so it is off by default. A fade into
 * silence that is under about 0.4 s long can still count (a fade-out that short is still loud in the last frames before the
 * silence); a longer fade is far below the loud level by then and is ignored.
 *
 * Limits: the default numbers are uncalibrated starting values (tried only on synthetic clips); read the job log of real files
 * and adjust. Only silence across all channels together is found: a dropout in a single channel is not. A real digital silence of under the maximum
 * length between two loud sounds (a hard cut in a film mix, for one) is counted like a dropout; the minimum number of dropouts
 * is there so that one or two of those do not flag a file.
 */

const details = () => ({
  name: 'Check Audio Dropouts',
  description: 'Scans the English default audio stream (the stream tagged with an accepted language that is flagged default, '
    + 'else the first one) for dropouts: short stretches of digital silence cut into loud audio, which sound like crackling. '
    + 'It also flags a stream that is silent for most of its length (default 90 percent or more). '
    + 'Output 1 = fewer than the minimum number of dropouts found and not mostly silent. Output 2 = either flag: wire it to Fail Flow. '
    + 'Every spot is written to the job log. A scan that cannot be made fails the job.',
  style: { borderColor: '#6efefc' },
  tags: 'video',
  isStartPlugin: false,
  pType: '',
  requiresVersion: '2.11.01',
  sidebarPosition: -1,
  icon: '',
  inputs: [
    {
      label: 'File To Scan',
      name: 'source',
      type: 'string',
      defaultValue: 'working',
      inputUI: { type: 'dropdown', options: ['working', 'audioSubs'] },
      tooltip: 'working: the file the flow is on now. audioSubs: the audio+subs file Split Streams (ffmpeg) wrote into the '
        + 'remux cache (Flow Variable user.audioSubsFile), so this step has to come after Split Streams. The flow carries on '
        + 'with the working file either way.',
    },
    {
      label: 'Accepted Audio Languages',
      name: 'languages',
      type: 'string',
      defaultValue: 'eng',
      inputUI: { type: 'text' },
      tooltip: 'Comma separated tags.language values that count as English, e.g. eng or eng,en. Matched exactly. '
        + 'Among the streams with one of these languages, the one flagged default is scanned, else the first.',
    },
    {
      label: 'Minimum Dropouts To Flag The File',
      name: 'minDropouts',
      type: 'number',
      defaultValue: '5',
      inputUI: { type: 'text' },
      tooltip: 'The file leaves through output 2 when at least this many dropouts are found, otherwise through output 1. '
        + 'A whole number of 1 or more. Uncalibrated starting value: one or two hard cuts to silence can be part of a '
        + 'film mix.',
    },
    {
      label: 'Silence Level (dB)',
      name: 'silenceDb',
      type: 'number',
      defaultValue: '-70',
      inputUI: { type: 'text' },
      tooltip: 'Audio at or below this level (all channels together) is silence. A number from -120 to -30. '
        + 'The decoded signal of a dropout is exactly zero, so there is little between -70 and -90.',
    },
    {
      label: 'Minimum Silence Length (ms)',
      name: 'minSilenceMs',
      type: 'number',
      defaultValue: '20',
      inputUI: { type: 'text' },
      tooltip: 'Silences shorter than this are not looked at. A number from 1 to 1000.',
    },
    {
      label: 'Maximum Dropout Length (seconds)',
      name: 'maxDropoutSeconds',
      type: 'number',
      defaultValue: '1',
      inputUI: { type: 'text' },
      tooltip: 'A silence longer than this is not counted as a dropout (it is listed as ignored). A number from 0.05 to 60. '
        + 'The dropouts in the file this was built for were between 0.02 and 0.9 seconds.',
    },
    {
      label: 'Loud Level (dB)',
      name: 'loudDb',
      type: 'number',
      defaultValue: '-25',
      inputUI: { type: 'text' },
      tooltip: 'A silence is only counted when the loudest of the three frames before it and the loudest of the three frames after '
        + 'it both peak at or above this level, i.e. it is cut into the middle of sound and is not a fade or a pause. The frame '
        + 'that holds the cut is skipped. A number from -90 to 0.',
    },
    {
      label: 'Minimum Edge Step',
      name: 'minEdgeStep',
      type: 'number',
      defaultValue: '0',
      inputUI: { type: 'text' },
      tooltip: 'When above 0, a silence is only counted when the largest sample-to-sample step in the frame that holds its start or '
        + 'in the frame that holds its end is at least this (full scale is 1). That is the largest step anywhere in the frame, '
        + 'not exactly at the cut, and a codec smears a cut, so it is only a rough sign of a hard edge. 0 = not required (the '
        + 'steps are still logged). A number from 0 to 2.',
    },
    {
      label: 'Silent Share To Flag The File (%)',
      name: 'minSilentPercent',
      type: 'number',
      defaultValue: '90',
      inputUI: { type: 'text' },
      tooltip: 'The file leaves through output 2 when the scanned stream is silent (at or below the Silence Level on all '
        + 'channels, in stretches of at least the Minimum Silence Length) for at least this percentage of its length, whatever '
        + 'the dropout count. 0 = off. A number from 0 to 100. Uncalibrated starting value: the file this was added for was '
        + '100 percent silent.',
    },
    {
      label: 'Spots To List In The Job Log',
      name: 'maxLoggedSpots',
      type: 'number',
      defaultValue: '200',
      inputUI: { type: 'text' },
      tooltip: 'At most this many dropouts, and at most this many ignored silences, are listed one by one in the job log; the '
        + 'rest are only counted. A whole number from 1 to 5000.',
    },
  ],
  outputs: [
    { number: 1, tooltip: 'Fewer dropouts than the minimum were found, and the stream is not silent for the flagged share' },
    { number: 2, tooltip: 'The minimum number of dropouts or more were found, or the stream is mostly silent: fail the flow (review)' },
  ],
});

const SCAN_TIMEOUT_MS = 120 * 60 * 1000;
const FRAME_SAMPLES = 1536;

const num = (s) => Number(String(s).trim());

const pad = (n, width = 2) => String(n).padStart(width, '0');
// 1482.275625 -> "00:24:42.276"
const clock = (seconds) => {
  const ms = Math.max(0, Math.round(seconds * 1000));
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor((ms % 3600000) / 60000))}:${pad(Math.floor((ms % 60000) / 1000))}.${pad(ms % 1000, 3)}`;
};
// 1795 -> "0:29:55", the form the worker list shows an ETA in
const etaClock = (seconds) => {
  const t = Math.max(0, Math.round(seconds));
  return `${Math.floor(t / 3600)}:${pad(Math.floor((t % 3600) / 60))}:${pad(t % 60)}`;
};
const level = (v) => (v === -Infinity ? '-inf dB' : `${v.toFixed(1)} dB`);

// ffmpeg prints levels as numbers, "-inf" for an all-zero frame and "nan" when it has nothing to say.
const toNumber = (text) => {
  const t = String(text).trim().toLowerCase();
  if (t === '-inf') return -Infinity;
  if (t === 'inf') return Infinity;
  return Number(t);
};

const describeStream = (s) => {
  const tags = s.tags || {};
  const parts = [`#${s.index}`, String(s.codec_name || '?')];
  if (s.channels) parts.push(`${s.channels}ch`);
  parts.push(`language=${tags.language === undefined ? '(none)' : tags.language}`);
  if (s.disposition && Number(s.disposition.default) === 1) parts.push('default');
  if (tags.title) parts.push(`title="${tags.title}"`);
  return parts.join(' ');
};

// The stream to scan, from the audio streams of the file: among those tagged with an accepted language, the one flagged
// default, else the first. Returns { stream, why } or { error }.
const pickAudioStream = (audio, accepted) => {
  const matching = audio.filter((s) => accepted.includes(String((s.tags && s.tags.language) || '').trim()));
  if (matching.length === 0) {
    return { error: audio.length === 0 ? 'the file has no audio stream' : `none of the ${audio.length} audio stream(s) is tagged [${accepted.join(', ')}]` };
  }
  const flagged = matching.filter((s) => s.disposition && Number(s.disposition.default) === 1);
  if (flagged.length > 0) {
    return { stream: flagged[0], why: `tagged [${accepted.join(', ')}] and flagged default${flagged.length > 1 ? ' (the first of several)' : ''}` };
  }
  return { stream: matching[0], why: `the first stream tagged [${accepted.join(', ')}] (none of them is flagged default)` };
};

// ffprobe names to try, most likely first: the sibling of Tdarr's own ffmpeg ("tdarr-ffmpeg" gives "tdarr-ffprobe"), then the
// usual names on the PATH.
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

// The audio streams of the file as ffprobe reports them ({ streams, from } or { error }).
const probeAudioStreams = async ({ tdarrFfmpegPath, file, timeoutMs }) => {
  const { execFile } = require('child_process');
  const errors = [];
  const candidates = ffprobeCandidates(tdarrFfmpegPath);
  for (let c = 0; c < candidates.length; c += 1) {
    const tool = candidates[c];
    // eslint-disable-next-line no-await-in-loop
    const outcome = await new Promise((resolve) => {
      execFile(tool, ['-v', 'error', '-select_streams', 'a', '-show_entries',
        'stream=index,codec_name,channels:stream_disposition=default:stream_tags=language,title', '-of', 'json', file],
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          resolve({ error: err.code === 'ENOENT' ? 'not found' : `${err.message}${stderr ? ` (${String(stderr).trim().slice(0, 200)})` : ''}`, missing: err.code === 'ENOENT' });
          return;
        }
        try {
          resolve({ streams: JSON.parse(stdout).streams || [] });
        } catch (e) {
          resolve({ error: `unreadable output "${String(stdout).trim().slice(0, 80)}"` });
        }
      });
    });
    if (outcome.streams) return { streams: outcome.streams, from: tool };
    errors.push(`${tool}: ${outcome.error}`);
    if (!outcome.missing) break; // the tool ran and failed: another ffprobe will not fare better
  }
  return { error: errors.join('; ') };
};

// Index of the frame that holds time t: the last frame that starts at or before t; -1 when t is before the first frame.
const frameAt = (times, t) => {
  let lo = 0;
  let hi = times.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
};

// Total length in seconds of the silences, each cut to the stream (a silence with no end runs to the end of the stream).
const silentSecondsOf = (silences, streamSeconds) => silences.reduce((sum, s) => {
  const start = Math.max(0, s.start);
  const end = Math.min(streamSeconds, s.end === null ? streamSeconds : s.end);
  return sum + Math.max(0, end - start);
}, 0);

// Sorts the silences into dropouts and ignored ones.
//   frames: { times, peaks, steps, frameSeconds } - for every audio frame its start time, highest peak (dB) and largest step
//   silences: [{ start, end }] in seconds, end null for a silence that runs to the end of the stream
//   opts: { loudDb, maxDropoutSeconds, minEdgeStep }
// The sound before a silence is the loudest of the (up to) three frames before the frame that holds its start, the sound after
// it the loudest of the three frames after the frame that holds its end; the frames that hold the cuts are skipped because a
// codec smears a cut across them. Returns { dropouts, ignored }, each spot { start, end, seconds, peakBefore, peakAfter,
// stepBefore, stepAfter, reason? } (the steps are those of the frames that hold the cuts).
const SOUND_FRAMES = 3;
const findDropouts = (frames, silences, opts) => {
  const { times, peaks, steps } = frames;
  const n = times.length;
  const dropouts = [];
  const ignored = [];
  const loudest = (from, to) => {
    let best = -Infinity;
    for (let i = from; i <= to; i += 1) if (peaks[i] > best) best = peaks[i];
    return best;
  };
  silences.forEach((s) => {
    const spot = { start: s.start, end: s.end, seconds: s.end === null ? null : s.end - s.start, peakBefore: null, peakAfter: null, stepBefore: null, stepAfter: null };
    const cutIn = n > 0 ? frameAt(times, s.start - 0.001) : -1; // the frame that holds the start of the silence
    const cutOut = n > 0 && s.end !== null ? frameAt(times, s.end + 0.001) : -1; // the frame that holds its end
    if (cutIn >= 0) spot.stepBefore = steps[cutIn];
    if (cutOut >= 0) spot.stepAfter = steps[cutOut];
    const hasBefore = cutIn >= 1;
    const hasAfter = cutOut >= 0 && cutOut + 1 <= n - 1;
    if (hasBefore) spot.peakBefore = loudest(Math.max(0, cutIn - SOUND_FRAMES), cutIn - 1);
    if (hasAfter) spot.peakAfter = loudest(cutOut + 1, Math.min(n - 1, cutOut + SOUND_FRAMES));
    let reason = null;
    if (s.end === null) reason = 'runs to the end of the stream';
    else if (!hasBefore) reason = 'at the start of the stream (no sound before it)';
    else if (!hasAfter) reason = 'at the end of the stream (no sound after it)';
    else if (spot.seconds > opts.maxDropoutSeconds) reason = `longer than ${opts.maxDropoutSeconds} s`;
    else if (!(spot.peakBefore >= opts.loudDb)) reason = `quiet before it (peak ${level(spot.peakBefore)}, below ${opts.loudDb} dB): a fade or a pause`;
    else if (!(spot.peakAfter >= opts.loudDb)) reason = `quiet after it (peak ${level(spot.peakAfter)}, below ${opts.loudDb} dB): a fade or a pause`;
    else if (opts.minEdgeStep > 0 && !(Math.max(spot.stepBefore, spot.stepAfter) >= opts.minEdgeStep)) {
      reason = `edge step ${Math.max(spot.stepBefore, spot.stepAfter).toFixed(2)} is below ${opts.minEdgeStep}`;
    }
    if (reason === null) dropouts.push(spot);
    else ignored.push({ ...spot, reason });
  });
  return { dropouts, ignored };
};

// Decodes the stream once and collects the silences and the per-frame figures (see the header). Rejects when ffmpeg cannot
// be run, fails or times out.
const scanStream = ({ ffmpegPath, file, streamIndex, silenceDb, minSilenceMs, timeoutMs, durationSeconds, onProgress }) => new Promise((resolve, reject) => {
  const { spawn } = require('child_process');
  const readline = require('readline');
  // aformat first: FLAC and PCM decode to integers, whose steps would be in integer units, AC3 and DTS to floats. asetnsamples
  // gives every codec the same frame (AC3's 1536 samples): FLAC decodes in 4096, TrueHD in tens of samples
  const filter = `aformat=sample_fmts=fltp,asetnsamples=n=${FRAME_SAMPLES}:p=0,silencedetect=noise=${silenceDb}dB:d=${minSilenceMs / 1000},`
    + 'astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=Peak_level+Max_difference,'
    + 'ametadata=mode=print:file=-';
  const ffArgs = ['-nostdin', '-hide_banner', '-nostats', '-v', 'info', '-i', file, '-map', `0:${streamIndex}`,
    '-vn', '-sn', '-dn', '-af', filter, '-f', 'null', '-'];

  const times = [];
  const peaks = [];
  const steps = [];
  const silences = [];
  let current = null; // the frame being read: { t, peak, step }
  let stderrTail = '';
  let settled = false;
  let child;
  let lastPercent = -1;

  const settle = (fn, value) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    fn(value);
  };
  const timer = setTimeout(() => {
    try { child.kill('SIGKILL'); } catch (e) { /* already gone */ }
    settle(reject, new Error(`the scan did not finish within ${Math.round(timeoutMs / 60000)} minutes`));
  }, timeoutMs);

  const closeFrame = () => {
    if (current !== null && Number.isFinite(current.t)) {
      times.push(current.t);
      peaks.push(Number.isNaN(current.peak) ? -Infinity : current.peak);
      steps.push(Number.isNaN(current.step) ? 0 : current.step);
      if (durationSeconds > 0 && onProgress) {
        const percent = Math.min(99, Math.floor((100 * current.t) / durationSeconds));
        if (percent > lastPercent) {
          lastPercent = percent;
          onProgress(percent);
        }
      }
    }
    current = null;
  };

  try {
    child = spawn(ffmpegPath, ffArgs);
  } catch (e) {
    settle(reject, new Error(`could not start ${ffmpegPath}: ${e.message}`));
    return;
  }
  child.on('error', (e) => settle(reject, new Error(`${ffmpegPath}: ${e.message}`)));

  const out = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  out.on('line', (line) => {
    const f = /^frame:\d+\s+pts:\S+\s+pts_time:(\S+)/.exec(line);
    if (f) {
      closeFrame();
      current = { t: Number(f[1]), peak: NaN, step: NaN };
    } else if (current !== null) {
      const kv = /^lavfi\.astats\.Overall\.(Peak_level|Max_difference)=(.*)$/.exec(line);
      if (kv) current[kv[1] === 'Peak_level' ? 'peak' : 'step'] = toNumber(kv[2]);
    }
  });
  const err = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
  err.on('line', (line) => {
    const start = /silence_start:\s*(-?[0-9.eE+-]+)/.exec(line);
    const end = /silence_end:\s*(-?[0-9.eE+-]+)/.exec(line);
    if (start) {
      silences.push({ start: Number(start[1]), end: null });
    } else if (end && silences.length > 0 && silences[silences.length - 1].end === null) {
      silences[silences.length - 1].end = Number(end[1]);
    } else {
      stderrTail = `${stderrTail}${line}\n`.slice(-1500);
    }
  });

  child.on('close', (code, signal) => {
    // let the readers drain what is left before the result is built
    setImmediate(() => {
      closeFrame();
      if (code !== 0) {
        settle(reject, new Error(`ffmpeg exited with ${code === null ? `signal ${signal}` : `code ${code}`}: ${stderrTail.trim().split('\n').slice(-4).join(' | ')}`));
      } else if (times.length === 0) {
        settle(reject, new Error('ffmpeg finished but reported no audio frames'));
      } else {
        const frameSeconds = times.length > 1 ? (times[times.length - 1] - times[0]) / (times.length - 1) : 0.032;
        settle(resolve, { times, peaks, steps, frameSeconds, silences });
      }
    });
  });
});

const plugin = async (args) => {
  const lib = require('../../../../../methods/lib')();
  args.inputs = lib.loadDefaultValues(args.inputs, details);

  const fs = require('fs');
  const log = (m) => args.jobLog(`Check Audio Dropouts: ${m}`);
  const fail = (m) => { throw new Error(`Check Audio Dropouts: ${m}`); };

  const accepted = String(args.inputs.languages || '').split(',').map((l) => l.trim()).filter((l) => l !== '');
  const minDropouts = num(args.inputs.minDropouts);
  const silenceDb = num(args.inputs.silenceDb);
  const minSilenceMs = num(args.inputs.minSilenceMs);
  const maxDropoutSeconds = num(args.inputs.maxDropoutSeconds);
  const loudDb = num(args.inputs.loudDb);
  const minEdgeStep = num(args.inputs.minEdgeStep);
  const minSilentPercent = num(args.inputs.minSilentPercent);
  const maxLoggedSpots = num(args.inputs.maxLoggedSpots);

  if (accepted.length === 0) fail('no accepted audio languages are set, so no stream can be chosen');
  if (!Number.isInteger(minDropouts) || minDropouts < 1) fail(`Minimum Dropouts "${args.inputs.minDropouts}" is not a whole number of 1 or more`);
  if (!(silenceDb >= -120 && silenceDb <= -30)) fail(`Silence Level "${args.inputs.silenceDb}" is not a number from -120 to -30`);
  if (!(minSilenceMs >= 1 && minSilenceMs <= 1000)) fail(`Minimum Silence Length "${args.inputs.minSilenceMs}" is not a number from 1 to 1000`);
  if (!(maxDropoutSeconds >= 0.05 && maxDropoutSeconds <= 60)) fail(`Maximum Dropout Length "${args.inputs.maxDropoutSeconds}" is not a number from 0.05 to 60`);
  if (!(loudDb >= -90 && loudDb <= 0)) fail(`Loud Level "${args.inputs.loudDb}" is not a number from -90 to 0`);
  if (!(minEdgeStep >= 0 && minEdgeStep <= 2)) fail(`Minimum Edge Step "${args.inputs.minEdgeStep}" is not a number from 0 to 2`);
  if (!(minSilentPercent >= 0 && minSilentPercent <= 100)) fail(`Silent Share "${args.inputs.minSilentPercent}" is not a number from 0 to 100`);
  if (!Number.isInteger(maxLoggedSpots) || maxLoggedSpots < 1 || maxLoggedSpots > 5000) fail(`Spots To List "${args.inputs.maxLoggedSpots}" is not a whole number from 1 to 5000`);

  const source = String(args.inputs.source === undefined || args.inputs.source === null ? 'working' : args.inputs.source).trim();
  if (source !== 'working' && source !== 'audioSubs') fail(`File To Scan "${args.inputs.source}" is not working or audioSubs`);
  let file;
  if (source === 'audioSubs') {
    file = args.variables && args.variables.user && args.variables.user.audioSubsFile;
    if (!file) fail('File To Scan is audioSubs, but the Flow Variable user.audioSubsFile is empty: Split Streams (ffmpeg) has not run before this step');
    if (!fs.existsSync(file)) fail(`the audio+subs file ${file} does not exist on this node`);
  } else {
    file = args.inputFileObj && args.inputFileObj._id;
    if (!file || !fs.existsSync(file)) fail(`the working file ${file} does not exist on this node`);
  }
  if (!args.ffmpegPath) fail('Tdarr gave the plugin no ffmpeg path');
  log(`scanning the ${source === 'audioSubs' ? 'audio+subs file' : 'working file'} ${file}`);

  // This step has no frame rate, and the worker list keeps the last one sent (Split Streams' ffmpeg), so zero it.
  if (typeof args.updateWorker === 'function') {
    try { args.updateWorker({ fps: 0 }); } catch (e) { /* cosmetic */ }
  }

  // The audio streams: from the file itself, from the probe data Tdarr holds when ffprobe cannot be run (working file only:
  // that data describes the working file).
  let audio;
  const probed = await probeAudioStreams({ tdarrFfmpegPath: args.ffmpegPath, file, timeoutMs: 5 * 60 * 1000 });
  if (probed.streams) {
    audio = probed.streams;
  } else {
    const held = source === 'working' && args.inputFileObj.ffProbeData && args.inputFileObj.ffProbeData.streams;
    if (!Array.isArray(held)) fail(`could not read the audio streams of ${file} (ffprobe: ${probed.error}; ${source === 'working' ? 'no probe data held either' : 'the probe data Tdarr holds describes the working file, not this one'})`);
    log(`warning: ffprobe could not be run (${probed.error}); using the probe data Tdarr holds for the file`);
    audio = held.filter((s) => s.codec_type === 'audio');
  }
  log(`audio streams: ${audio.length > 0 ? audio.map(describeStream).join('; ') : '(none)'}`);
  const picked = pickAudioStream(audio, accepted);
  if (picked.error) fail(`${picked.error}, so there is no English default audio stream to scan`);
  const chosen = picked.stream;
  log(`scanning stream #${chosen.index} (${describeStream(chosen)}): ${picked.why}`);
  log(`silence = at most ${silenceDb} dB on all channels for at least ${minSilenceMs} ms; a dropout = such a silence of at most ${maxDropoutSeconds} s `
    + `with sound at ${loudDb} dB or louder on both sides${minEdgeStep > 0 ? ` and an edge step of at least ${minEdgeStep}` : ''}; `
    + `the file is flagged at ${minDropouts} or more dropouts. In the lines below, "peak" is the loudest of the 3 frames of ${FRAME_SAMPLES} samples `
    + '(32 ms at 48 kHz) before (after) the silence, not counting the frame that holds the cut, and "step" is the largest sample-to-sample step '
    + '(full scale = 1) in the frame that holds that edge');

  const probeDuration = Number(args.inputFileObj.ffProbeData && args.inputFileObj.ffProbeData.format && args.inputFileObj.ffProbeData.format.duration);
  const startedAt = Date.now();
  let scan;
  try {
    scan = await scanStream({
      ffmpegPath: args.ffmpegPath,
      file,
      streamIndex: chosen.index,
      silenceDb,
      minSilenceMs,
      timeoutMs: SCAN_TIMEOUT_MS,
      durationSeconds: probeDuration > 0 ? probeDuration : 0,
      onProgress: (percentage) => {
        if (typeof args.updateWorker !== 'function') return;
        try {
          // The worker list shows a percentage, an ETA and size figures. This step has no output file, so the size figures
          // are sent as 0 (as Run VMAF and the Dolby Vision steps do), and the ETA is the time spent so far scaled by the
          // share still to do, sent from 2% on because the first percent is too early to project from.
          const update = { percentage, fps: 0, outputFileSizeInGbytes: 0, estSize: 0 };
          if (percentage >= 2) update.ETA = etaClock(((Date.now() - startedAt) / 1000) * ((100 - percentage) / percentage));
          args.updateWorker(update);
        } catch (e) { /* cosmetic */ }
      },
    });
  } catch (e) {
    fail(`the scan of stream #${chosen.index} failed: ${e.message}`);
  }
  const seconds = Math.round((Date.now() - startedAt) / 100) / 10;
  const streamSeconds = scan.times[scan.times.length - 1] + scan.frameSeconds;
  log(`scan done in ${seconds} s: ${scan.times.length} frames, ${clock(streamSeconds)} of audio, ${scan.silences.length} silence(s) of at least ${minSilenceMs} ms`);

  const { dropouts, ignored } = findDropouts(scan, scan.silences, { loudDb, maxDropoutSeconds, minEdgeStep });
  const step = (v) => (v === null ? 'n/a' : v.toFixed(2));
  const spotText = (d) => `${clock(d.start)} (${d.start.toFixed(3)} s) for ${d.seconds === null ? 'the rest of the stream' : `${d.seconds.toFixed(3)} s`}; `
    + `before: peak ${d.peakBefore === null ? 'n/a' : level(d.peakBefore)}, step ${step(d.stepBefore)}; `
    + `after: peak ${d.peakAfter === null ? 'n/a' : level(d.peakAfter)}, step ${step(d.stepAfter)}`;

  dropouts.slice(0, maxLoggedSpots).forEach((d, i) => log(`dropout ${i + 1}: ${spotText(d)}`));
  if (dropouts.length > maxLoggedSpots) log(`${dropouts.length - maxLoggedSpots} more dropout(s) not listed (Spots To List is ${maxLoggedSpots})`);
  ignored.slice(0, maxLoggedSpots).forEach((d, i) => log(`ignored silence ${i + 1}: ${spotText(d)}; not counted: ${d.reason}`));
  if (ignored.length > maxLoggedSpots) log(`${ignored.length - maxLoggedSpots} more ignored silence(s) not listed`);

  if (!args.variables) args.variables = {};
  if (!args.variables.user) args.variables.user = {};
  args.variables.user.audioDropoutCount = dropouts.length;
  args.variables.user.audioDropoutStream = chosen.index;

  const flaggedDropouts = dropouts.length >= minDropouts;
  const silentSeconds = silentSecondsOf(scan.silences, streamSeconds);
  const silentPercent = streamSeconds > 0 ? Math.min(100, (100 * silentSeconds) / streamSeconds) : 0;
  const flaggedSilent = minSilentPercent > 0 && silentPercent >= minSilentPercent;
  args.variables.user.audioSilentPercent = Number(silentPercent.toFixed(2));
  log(`${dropouts.length} dropout(s) and ${ignored.length} ignored silence(s) in stream #${chosen.index}: `
    + `${flaggedDropouts ? `FLAGGED (${dropouts.length} is at least the minimum ${minDropouts})` : `not flagged (the minimum is ${minDropouts})`}`);
  log(`silent share: ${silentSeconds.toFixed(1)} s of ${streamSeconds.toFixed(1)} s (${silentPercent.toFixed(1)} percent) of stream #${chosen.index} is at most ${silenceDb} dB on all channels: `
    + `${minSilentPercent === 0 ? 'not checked (Silent Share is 0)' : flaggedSilent ? `FLAGGED (at least the limit ${minSilentPercent} percent)` : `not flagged (the limit is ${minSilentPercent} percent)`}`);
  const flagged = flaggedDropouts || flaggedSilent;
  log(flagged
    ? `FLAGGED (${[flaggedDropouts ? 'dropouts' : null, flaggedSilent ? 'silent stream' : null].filter(Boolean).join(' and ')}), leaving through output 2`
    : 'not flagged, leaving through output 1');
  if (typeof args.updateWorker === 'function') {
    try { args.updateWorker({ percentage: 100, outputFileSizeInGbytes: 0, estSize: 0, ETA: '0:00:00' }); } catch (e) { /* cosmetic */ }
  }
  return { outputFileObj: args.inputFileObj, outputNumber: flagged ? 2 : 1, variables: args.variables };
};

module.exports = { details, plugin, pickAudioStream, findDropouts, silentSecondsOf, scanStream, clock };
