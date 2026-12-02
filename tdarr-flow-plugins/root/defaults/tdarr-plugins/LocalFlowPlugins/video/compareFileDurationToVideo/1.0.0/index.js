/**
 * Compare File Duration To Video — Local Flow Plugin
 *
 * Compares the length of the working file with the length of the VIDEO stream of the original library file. It is a
 * replacement for the community plugin Compare File Duration Ratio in flows that drop audio or subtitle tracks.
 *
 * Why it exists: the community plugin compares the working file with the original's container duration, and a Matroska
 * container is as long as its longest stream. When the original carries an audio track that runs longer than the video
 * (a dubbed track with a longer tail, for example) and the pipeline drops that track, the working file is shorter than the
 * original's container by exactly that difference, and the community plugin fails a file that lost nothing. The video is
 * the one stream the pipeline never drops, so its length is the length the working file is expected to have.
 *
 * What it reads: the working file's container duration (ffProbeData.format.duration, the same value the community plugin
 * uses) and the original's video stream duration, from the original library file's scan data:
 *   1. the stream's own duration field, when ffprobe reports one (MP4 does, Matroska usually does not);
 *   2. otherwise the stream's DURATION tag (Matroska writes one per track, as clock time like 02:10:15.850000000; a tag
 *      with a language suffix such as DURATION-eng counts too).
 * Attached pictures (cover art, flagged attached_pic) are not video. If the original has several real video streams the
 * longest one is used. If no video stream carries a duration, the plugin falls back to the original's container duration
 * and says so in the job log, which makes it behave like the community plugin for that file.
 *
 * The limits are the community plugin's: percentages of the original's video duration, defaults 99.5 and 100.5.
 *
 * Output 1: the working file's duration is within the limits.
 * Output 2: the working file is shorter than the lower limit.
 * Output 3: the working file is longer than the upper limit.
 * (The same three outputs, in the same order, as Compare File Duration Ratio, so a node can be swapped without moving
 * its edges.)
 *
 * The plugin fails the flow (reason in the job log) when the original has no video stream, when no duration can be read
 * for the original or the working file, or when the limits are not numbers (the lower above 0, the upper not below the
 * lower). It changes nothing but the output it leaves through.
 */

const details = () => ({
  name: 'Compare File Duration To Video',
  description: 'Compares the working file duration with the original file\'s video stream duration (not its container, '
    + 'which a dropped longer audio or subtitle track inflates). Output 1: within the limits. Output 2: shorter than '
    + 'the lower limit. Output 3: longer than the upper limit.',
  style: { borderColor: 'orange' },
  tags: 'video',
  isStartPlugin: false,
  pType: '',
  requiresVersion: '2.11.01',
  sidebarPosition: -1,
  icon: '',
  inputs: [
    {
      label: 'Greater Than',
      name: 'greaterThan',
      type: 'number',
      defaultValue: '99.5',
      inputUI: { type: 'text' },
      tooltip: 'Lower limit, in percent of the original file\'s video stream duration. The working file has to be at '
        + 'least this long. Default 99.5.',
    },
    {
      label: 'Less Than',
      name: 'lessThan',
      type: 'number',
      defaultValue: '100.5',
      inputUI: { type: 'text' },
      tooltip: 'Upper limit, in percent of the original file\'s video stream duration. The working file has to be at '
        + 'most this long. Default 100.5.',
    },
  ],
  outputs: [
    { number: 1, tooltip: 'The working file duration is within the limits' },
    { number: 2, tooltip: 'The working file is shorter than the lower limit (Greater Than)' },
    { number: 3, tooltip: 'The working file is longer than the upper limit (Less Than)' },
  ],
});

// Seconds from a clock time such as "02:10:15.850000000" or "0:00:07", or from plain seconds ("7.5"). NaN if it is none.
const parseClock = (value) => {
  const text = String(value === undefined || value === null ? '' : value).trim();
  const clock = /^(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(text);
  if (clock) return Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
  return NaN;
};

// The duration of one stream in seconds and where it came from, or null when the scan data has none.
const streamDuration = (stream) => {
  const field = Number(stream.duration);
  if (Number.isFinite(field) && field > 0) return { seconds: field, source: 'duration field' };
  const tags = stream.tags && typeof stream.tags === 'object' ? stream.tags : {};
  const keys = Object.keys(tags).filter((k) => /^duration(-[a-z0-9_-]+)?$/i.test(k)).sort();
  for (let i = 0; i < keys.length; i += 1) {
    const seconds = parseClock(tags[keys[i]]);
    if (Number.isFinite(seconds) && seconds > 0) return { seconds, source: `tag ${keys[i]}` };
  }
  return null;
};

const containerDuration = (fileObj) => {
  const seconds = Number(fileObj && fileObj.ffProbeData && fileObj.ffProbeData.format
    ? fileObj.ffProbeData.format.duration : NaN);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
};

const isRealVideo = (stream) => stream && stream.codec_type === 'video'
  && !(stream.disposition && Number(stream.disposition.attached_pic) === 1);

const plugin = async (args) => {
  const lib = require('../../../../../methods/lib')();
  args.inputs = lib.loadDefaultValues(args.inputs, details);

  const log = (m) => args.jobLog(`Compare File Duration To Video: ${m}`);
  const fail = (m) => {
    log(m);
    throw new Error(`Compare File Duration To Video: ${m}`);
  };

  const parseLimit = (name, label) => {
    const raw = args.inputs[name] === undefined || args.inputs[name] === null ? '' : String(args.inputs[name]).trim();
    const value = Number(raw.replace(/%$/, ''));
    if (raw === '' || !Number.isFinite(value) || value <= 0) {
      fail(`the ${label} input "${raw}" is not a number above 0 (it is a percentage of the original's video duration)`);
    }
    return value;
  };
  const lower = parseLimit('greaterThan', 'Greater Than');
  const upper = parseLimit('lessThan', 'Less Than');
  if (upper < lower) fail(`the Less Than limit ${upper} is below the Greater Than limit ${lower}`);

  const original = args.originalLibraryFile;
  const streams = original && original.ffProbeData && Array.isArray(original.ffProbeData.streams)
    ? original.ffProbeData.streams : [];
  const videos = streams.filter(isRealVideo);
  if (videos.length === 0) fail('the original library file has no video stream in its scan data');

  const working = containerDuration(args.inputFileObj);
  if (working === 0) fail('the working file has no readable duration (ffProbeData.format.duration)');

  // Every real video stream with a duration, the longest one wins.
  let best = null;
  videos.forEach((stream) => {
    const found = streamDuration(stream);
    const label = `video stream #${stream.index} (${stream.codec_name || 'unknown codec'})`;
    if (found) {
      log(`${label}: ${found.seconds.toFixed(3)} s from the ${found.source}`);
      if (best === null || found.seconds > best.seconds) best = { ...found, label };
    } else {
      log(`${label}: no duration in the scan data`);
    }
  });

  const container = containerDuration(original);
  if (best === null) {
    if (container === 0) fail('the original has no video stream duration and no container duration to fall back on');
    log(`no video stream of the original carries a duration, so its container duration ${container.toFixed(3)} s is `
      + 'used instead (the same value Compare File Duration Ratio compares with)');
    best = { seconds: container, source: 'container duration', label: 'container' };
  } else if (container > 0 && Math.abs(container - best.seconds) >= 0.5) {
    log(`the original's container is ${container.toFixed(3)} s, ${(container - best.seconds).toFixed(3)} s `
      + `${container > best.seconds ? 'longer' : 'shorter'} than its video (a longer track that the pipeline drops?)`);
  }

  const expected = best.seconds;
  const percent = (working / expected) * 100;
  const described = `the working file has duration ${working.toFixed(3)} s, ${percent.toFixed(3)}% of the original's `
    + `video duration ${expected.toFixed(3)} s (${best.label}, ${best.source})`;

  // Compared as working * 100 against limit * expected, with no division, so a file exactly on a limit (100.5% of 200 s
  // is 201 s) is not pushed outside by floating point: (100.5 / 100) * 200 is 200.99999999999997.
  let outputNumber = 1;
  if (working * 100 > upper * expected) outputNumber = 3;
  else if (working * 100 < lower * expected) outputNumber = 2;

  if (outputNumber === 1) {
    log(`${described}: within the limits ${lower}% to ${upper}% (output 1)`);
  } else if (outputNumber === 2) {
    log(`${described}: shorter than the lower limit ${lower}% (output 2)`);
  } else {
    log(`${described}: longer than the upper limit ${upper}% (output 3)`);
  }

  return { outputFileObj: args.inputFileObj, outputNumber, variables: args.variables };
};

module.exports = { details, plugin, parseClock, streamDuration };
