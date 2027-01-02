/* eslint-disable no-await-in-loop */
/**
 * DoVi/HDR: Mux To MKV
 *
 * The steps of the Dolby Vision / HDR10+ re-injection, one plugin per step, are wired in the Muxer flow:
 * Look In Source -> Extract (HDR10+ and/or RPU) -> Count Encode Frames -> Check RPU Frame Count -> Write Raw HEVC Stream
 * -> Inject (HDR10+, then RPU) -> Mux To MKV -> Verify Result -> Clean Up Work Files.
 * They share their results through the Flow Variables user.inj*, and every file they write is next to the working file
 * (in the job's cache folder) and listed in user.injTemp, so Clean Up (or a failure) removes it. The working file is
 * the re-encode (HEVC, no RPU, no HDR10+); the Flow Variable videoOnlySource is the video-only MKV it was made from.
 *
 * Runs mkvmerge on the injected raw stream: the frame timestamps come from user.injTimestamps (the encode's), and the
 * colour values a raw stream cannot carry (matrix, range, transfer, primaries, mastering display, MaxCLL/MaxFALL) from
 * the encode's own probe data. For a Profile 5 source (user.injMode 3), which has no HDR10 values of its own, the
 * mastering display and MaxCLL/MaxFALL come from the converted RPU instead (dovi_tool info -s): the L6 metadata, MaxFALL
 * from the L1 content light level when L6 says 0, and the display primaries when L9 names DCI-P3 D65. A value the RPU
 * does not settle (no L6 or several, MaxCLL 0, no L9 or another name) is left out and the log says so. Writes the MKV (user.injOutput) with the working file's own name, in an "inject" folder
 * inside the working file's folder, and it becomes the working file. The name matters: Tdarr names the file that
 * replaces the original after the working file, so a suffix such as "-injected" would end up in the library.
 * mkvmerge exit code 1 (warnings) is accepted.
 *
 * With a timestamps file, mkvmerge declares a frame duration taken from the millisecond timestamps (42 ms for 23.976 and
 * 24 fps, which reads as 23.81 fps), and --default-duration does not change it. So mkvpropedit writes the duration into
 * the header afterwards, from the encode's frame rate. It is left as mkvmerge wrote it when the timestamps do not have
 * that rate (a variable frame rate). The timestamps themselves are not touched.
 *
 * Output 1: always (a failed mux throws).
 */

const details = () => ({
  name: 'DoVi/HDR: Mux To MKV',
  description: 'Muxes the injected raw HEVC stream into an MKV with the encode\'s frame timestamps and colour/HDR10 values. The MKV becomes the working file.',
  style: { borderColor: '#6efefc' },
  tags: 'video',
  isStartPlugin: false,
  pType: '',
  requiresVersion: '2.11.01',
  sidebarPosition: -1,
  icon: '',
  inputs: [],
  outputs: [
    { number: 1, tooltip: 'Continue to next plugin' },
  ],
});

// Shared by the DoVi/HDR plugins (each plugin file carries its own copy so a plugin stays one self-contained file).
// The steps pass their results on in Flow Variables (user.inj*), and every file they write is next to the working file
// (inside the job's cache folder) and listed in user.injTemp so that Clean Up, or a failure, can remove it.
const helpers = (args, label) => {
  const { spawn } = require('child_process');
  const fs = require('fs');
  const path = require('path');

  if (!args.variables) args.variables = {};
  if (!args.variables.user) args.variables.user = {};
  const { user } = args.variables;

  const log = (m) => args.jobLog(`${label}: ${m}`);
  const tail = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(-300);
  const remove = (file) => { try { fs.unlinkSync(file); } catch (e) { /* not there */ } };
  const temps = () => (Array.isArray(user.injTemp) ? user.injTemp : []);
  const cleanTemps = () => {
    const files = temps();
    files.forEach(remove);
    user.injTemp = [];
    return files.length;
  };
  // Throws away everything this job made for the inject: the work files and an injected MKV that was not accepted.
  const discard = () => {
    cleanTemps();
    if (user.injOutput) remove(String(user.injOutput));
    user.injOutput = '';
  };
  // A problem that fails the job (a missing tool or file, a command that errored): clean up and throw.
  const fail = (m) => {
    log(`FAILED: ${m}`);
    discard();
    throw new Error(`${label}: ${m}`);
  };
  // A result the flow can route (wired to Fail Flow on the canvas): clean up and leave through that output.
  const reject = (m, outputNumber) => {
    log(`FAILED: ${m}`);
    discard();
    return { outputFileObj: args.inputFileObj, outputNumber, variables: args.variables };
  };
  const leave = (outputNumber) => ({ outputFileObj: args.inputFileObj, outputNumber, variables: args.variables });

  // Progress for the worker (the percentage and ETA the Tdarr UI shows). Tdarr's own CLI helper only reads progress from
  // ffmpeg, HandBrake and a few encoders, and these steps run their programs themselves, so dovi_tool, hdr10plus_tool, ffprobe
  // and mkvmerge showed nothing and a long step looked hung. track says how to measure one run:
  //   { file } the program reads this file from start to end once: the share of it the program has read so far (the
  //            "rchar" of /proc/<pid>/io, polled every second, Linux only) is the percentage;
  //   { mkvmerge: true } the program prints "Progress: N%" itself;
  //   from / to (default 0 and 100) place the run inside a step that runs several programs one after the other.
  // Progress is cosmetic: a file that cannot be measured, an unreadable /proc or a worker without updateWorker just
  // means no percentage, and the run itself is never affected. The size figures are sent as 0, as Run VMAF does, because
  // the size of a work file says nothing about how far along the step is.
  const clock = (seconds) => {
    const t = Math.max(0, Math.round(seconds));
    return `${Math.floor(t / 3600)}:${String(Math.floor((t % 3600) / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
  };
  const tracker = (track) => {
    if (!track || typeof args.updateWorker !== 'function') return null;
    const from = track.from === undefined ? 0 : track.from;
    const to = track.to === undefined ? 100 : track.to;
    const began = Date.now();
    let last = -1;
    const report = (fraction) => {
      try {
        const f = Math.min(1, Math.max(0, fraction));
        const percentage = Math.min(Math.max(from, to - 1), Math.floor(from + (to - from) * f));
        if (percentage <= last) return;
        last = percentage;
        const update = { percentage, outputFileSizeInGbytes: 0, estSize: 0 };
        if (f > 0.01) update.ETA = clock(((Date.now() - began) / 1000) * ((1 - f) / f));
        args.updateWorker(update);
      } catch (e) {
        // cosmetic
      }
    };
    const finish = () => {
      try { args.updateWorker({ percentage: to, outputFileSizeInGbytes: 0, estSize: 0 }); } catch (e) { /* cosmetic */ }
    };
    return { report, finish };
  };

  // Runs a program (no shell). stdout is only kept when collect is set; the text kept for messages is the last
  // 6000 characters of stderr (and of stdout when it is not collected). track (see above) turns on progress reporting.
  const run = (cmd, argv, collect, track) => new Promise((resolve) => {
    let text = '';
    let data = '';
    let child;
    try {
      child = spawn(cmd, argv, { env: { ...process.env, LC_ALL: 'C.UTF-8' } });
    } catch (e) {
      resolve({ code: -1, text: e.message, data });
      return;
    }
    const progress = tracker(track);
    let timer = null;
    if (progress && track.file) {
      let total = 0;
      try { total = fs.statSync(track.file).size; } catch (e) { total = 0; }
      if (total > 0 && child.pid) {
        timer = setInterval(() => {
          try {
            const m = /^rchar:\s*(\d+)/m.exec(fs.readFileSync(`/proc/${child.pid}/io`, 'utf8'));
            if (m) progress.report(Number(m[1]) / total);
          } catch (e) {
            // no /proc, or not readable: no percentage
          }
        }, 1000);
        timer.unref();
      }
    }
    const keep = (d) => { text = (text + d.toString()).slice(-6000); };
    const watch = (d) => {
      if (!progress || !track.mkvmerge) return;
      const found = [...String(d).matchAll(/Progress:\s*(\d{1,3})%/g)];
      if (found.length > 0) progress.report(Number(found[found.length - 1][1]) / 100);
    };
    child.on('error', (e) => { clearInterval(timer); resolve({ code: -1, text: e.code === 'ENOENT' ? 'not found' : e.message, data }); });
    child.stdout.on('data', (d) => { watch(d); if (collect) data += d.toString(); else keep(d); });
    child.stderr.on('data', (d) => { watch(d); keep(d); });
    child.on('close', (code) => {
      clearInterval(timer);
      if (progress && code === 0) progress.finish();
      resolve({ code, text, data });
    });
  });

  const workingFile = () => String(args.inputFileObj && args.inputFileObj._id ? args.inputFileObj._id : '');
  const keyOf = (file) => path.basename(file).replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 60);
  // A work file next to the working file; it is listed so that Clean Up (or a failure) removes it.
  const tmp = (name) => {
    const file = path.join(path.dirname(workingFile()), `${keyOf(workingFile())}-inject-${name}`);
    user.injTemp = [...temps(), file];
    return file;
  };
  // Removes a work file as soon as it is not needed any more.
  const drop = (file) => { remove(file); user.injTemp = temps().filter((f) => f !== file); };

  const ffmpeg = () => String(args.ffmpegPath || 'ffmpeg');
  // ffprobe: the sibling of Tdarr's ffmpeg first, then the usual names.
  const ffprobe = async () => {
    const base = path.basename(ffmpeg());
    const candidates = [];
    if (/ffmpeg/i.test(base)) candidates.push(path.join(path.dirname(ffmpeg()), base.replace(/ffmpeg/i, 'ffprobe')));
    candidates.push('tdarr-ffprobe', 'ffprobe');
    for (const c of candidates) {
      if ((await run(c, ['-version'])).code === 0) return c;
    }
    return fail(`ffprobe was not found (tried ${candidates.join(', ')})`);
  };
  const encodeVideo = () => {
    const streams = (args.inputFileObj && args.inputFileObj.ffProbeData && args.inputFileObj.ffProbeData.streams) || [];
    return streams.find((s) => s.codec_type === 'video');
  };
  const needSource = () => {
    const source = String(user.injSource || '');
    if (source === '' || !fs.existsSync(source)) fail(`the video-only source "${source}" is not there on this node`);
    return source;
  };
  const rpuFrameCount = async (file) => {
    const info = await run('dovi_tool', ['info', '-i', file, '-s']);
    const m = /Frames:\s*(\d+)/.exec(info.text);
    return m ? Number(m[1]) : 0;
  };

  return {
    user, log, tail, remove, run, fail, reject, leave, discard, cleanTemps, workingFile, keyOf, tmp, drop, ffmpeg, ffprobe,
    encodeVideo, needSource, rpuFrameCount, fs, path,
  };
};

// mkvmerge's HDR10 options from the text of "dovi_tool info -s" (dovi_tool 2.3.4, src/dovi/rpu_info.rs). notes says what
// was left out and why.
const hdr10FromRpuSummary = (text) => {
  const lines = String(text || '').split(/\r?\n/);
  const options = [];
  const notes = [];

  const l6 = [];
  const at = lines.findIndex((l) => /^\s*L6 metadata/.test(l));
  if (at !== -1) {
    const value = /Mastering display: ([\d.]+)\/([\d.]+) nits\. MaxCLL: (\d+) nits, MaxFALL: (\d+) nits/;
    // one entry is on the "L6 metadata:" line, several are on the lines under it
    for (let i = at; i < lines.length; i += 1) {
      const m = value.exec(lines[i]);
      if (m) l6.push(m.slice(1).map(Number));
      else if (i > at) break;
    }
  }
  if (l6.length !== 1) {
    notes.push(`${l6.length === 0 ? 'no L6 metadata' : `${l6.length} L6 entries`}: mastering display luminance, MaxCLL and MaxFALL left unset`);
  } else {
    const [min, max, cll, fall] = l6[0];
    if (max > 0) options.push('--max-luminance', `0:${max}`, '--min-luminance', `0:${min}`);
    else notes.push('L6 has no mastering display luminance: left unset');
    if (cll > 0) options.push('--max-content-light', `0:${cll}`);
    else notes.push('L6 MaxCLL is 0: MaxCLL left unset');
    let maxFall = fall;
    if (maxFall === 0) {
      const l1 = /RPU content light level \(L1\):.*MaxFALL: ([\d.]+) nits/.exec(String(text));
      maxFall = l1 ? Math.round(Number(l1[1])) : 0;
    }
    if (maxFall > 0) options.push('--max-frame-light', `0:${maxFall}`);
    else notes.push('no MaxFALL in L6 or L1: left unset');
  }

  const l9 = /^\s*L9 MDP: (.*)$/m.exec(String(text));
  // a count in brackets follows the name when not every frame has it
  const name = l9 ? l9[1].trim().replace(/ \(\d+\)$/, '') : '';
  if (name === 'DCI-P3 D65') {
    options.push('--chromaticity-coordinates', '0:0.680,0.320,0.265,0.690,0.150,0.060',
      '--white-colour-coordinates', '0:0.3127,0.3290');
  } else {
    notes.push(`${name === '' ? 'no L9 metadata' : `L9 names "${l9[1].trim()}"`}: display primaries and white point left unset`);
  }
  return { options, notes };
};

// The encode's frame rate, when its frame timestamps agree with it: at least 99% of the steps from one frame to the next
// are within 1 ms of one frame (the timestamps are whole milliseconds; a few gaps do not change what the rate is).
// times are in ms. Returns { rate, ns } (the rate as ffprobe wrote it, one frame in nanoseconds), or null.
const frameDuration = (rates, times) => {
  if (times.length < 2) return null;
  for (const rate of rates) {
    const [a, b] = String(rate || '').split('/');
    const fps = b === undefined ? Number(a) : Number(a) / Number(b);
    if (Number.isFinite(fps) && fps > 0) {
      const frame = 1000 / fps;
      let near = 0;
      for (let i = 1; i < times.length; i += 1) if (Math.abs(times[i] - times[i - 1] - frame) < 1) near += 1;
      if (near >= 0.99 * (times.length - 1)) return { rate, ns: Math.round(frame * 1e6) };
    }
  }
  return null;
};

const plugin = async (args) => {
  const h = helpers(args, 'DoVi/HDR: Mux To MKV');
  const { user } = h;
  const current = String(user.injCurrent || '');
  const tsFile = String(user.injTimestamps || '');
  if (current === '' || tsFile === '') h.fail('there is no injected stream or no timestamps file (the steps before this one have to run first)');

  const num = { bt709: 1, smpte170m: 6, bt470bg: 5, bt2020nc: 9, bt2020c: 10 };
  const trc = { bt709: 1, smpte170m: 6, smpte2084: 16, 'arib-std-b67': 18, linear: 8 };
  const prim = { bt709: 1, bt470bg: 5, smpte170m: 6, bt2020: 9, smpte431: 11, smpte432: 12 };
  const range = { tv: 1, pc: 2 };
  const colour = [];
  const video = h.encodeVideo();
  if (video) {
    if (num[video.color_space]) colour.push('--colour-matrix', `0:${num[video.color_space]}`);
    if (range[video.color_range]) colour.push('--colour-range', `0:${range[video.color_range]}`);
    if (trc[video.color_transfer]) colour.push('--colour-transfer-characteristics', `0:${trc[video.color_transfer]}`);
    if (prim[video.color_primaries]) colour.push('--colour-primaries', `0:${prim[video.color_primaries]}`);
    const fr = (s) => { const [a, b] = String(s).split('/'); const d = b === undefined ? 1 : Number(b); return d ? Number(a) / d : NaN; };
    const side = (type) => (video.side_data_list || []).find((d) => d.side_data_type === type);
    const md = user.injMode === 3 ? undefined : side('Mastering display metadata');
    if (md) {
      const v = ['red_x', 'red_y', 'green_x', 'green_y', 'blue_x', 'blue_y', 'white_point_x', 'white_point_y', 'max_luminance', 'min_luminance'].map((k) => fr(md[k]));
      if (v.every((x) => Number.isFinite(x))) {
        colour.push('--chromaticity-coordinates', `0:${v.slice(0, 6).map((x) => x.toFixed(5)).join(',')}`,
          '--white-colour-coordinates', `0:${v[6].toFixed(5)},${v[7].toFixed(5)}`,
          '--max-luminance', `0:${v[8].toFixed(4)}`, '--min-luminance', `0:${v[9].toFixed(6)}`);
      }
    }
    const cl = user.injMode === 3 ? undefined : side('Content light level metadata');
    if (cl && Number.isFinite(Number(cl.max_content)) && Number.isFinite(Number(cl.max_average))) {
      colour.push('--max-content-light', `0:${Number(cl.max_content)}`, '--max-frame-light', `0:${Number(cl.max_average)}`);
    }
  }
  if (user.injMode === 3) {
    const info = await h.run('dovi_tool', ['info', '-s', '-i', String(user.injRpu || '')], true);
    if (info.code !== 0) h.fail(`dovi_tool info failed on the RPU (exit ${info.code}): ${h.tail(info.text)}`);
    const hdr10 = hdr10FromRpuSummary(info.data);
    hdr10.notes.forEach((n) => h.log(`Profile 5 HDR10 values: ${n}`));
    h.log(`Profile 5 HDR10 values from the RPU: ${hdr10.options.join(' ') || 'none'}`);
    colour.push(...hdr10.options);
  }
  // Same file name as the working file (without its extension, plus .mkv), in a folder of its own so it cannot overwrite
  // the working file mkvmerge reads from. The folder is inside the job's cache folder, which Tdarr removes with the job.
  const folder = h.path.join(h.path.dirname(h.workingFile()), 'inject');
  const out = h.path.join(folder, `${h.path.parse(h.workingFile()).name}.mkv`);
  try {
    h.fs.mkdirSync(folder, { recursive: true });
  } catch (e) {
    h.fail(`cannot create ${folder}: ${e.message}`);
  }
  user.injOutput = out;
  const r = await h.run('mkvmerge', ['-o', out, ...colour, '--timestamps', `0:${tsFile}`, current], false, { mkvmerge: true });
  if (r.code > 1 || r.code === -1) h.fail(`mkvmerge failed (exit ${r.code}): ${h.tail(r.text)}`);
  h.drop(current);
  const times = h.fs.readFileSync(tsFile, 'utf8').split('\n').filter((l) => l !== '' && !l.startsWith('#')).map(Number);
  const duration = frameDuration(video ? [video.r_frame_rate, video.avg_frame_rate] : [], times);
  if (duration) {
    const edit = await h.run(String(args.mkvpropeditPath || 'mkvpropedit'), [out, '--edit', 'track:v1', '--set', `default-duration=${duration.ns}`]);
    if (edit.code > 1 || edit.code === -1) h.fail(`mkvpropedit could not set the frame duration (exit ${edit.code}): ${h.tail(edit.text)}`);
    h.log(`frame rate in the header set to ${duration.rate} fps (${duration.ns} ns a frame)`);
  } else {
    h.log('the encode has no constant frame rate that its timestamps agree with: frame rate in the header left as mkvmerge wrote it');
  }
  h.log(`wrote ${out}; it is the working file now`);
  return { outputFileObj: { _id: out }, outputNumber: 1, variables: args.variables };
};

module.exports = { details, plugin, hdr10FromRpuSummary, frameDuration };
