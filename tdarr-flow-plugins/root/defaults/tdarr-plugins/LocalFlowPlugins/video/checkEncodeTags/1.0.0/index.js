const details = () => ({
  name: 'Check Encode Tags',
  description: 'Reads the global tags the original library file already carries (the TDARR_ tags that Tag Output Metadata '
    + 'writes) and routes on them: output 1 when the file was already re-encoded, output 2 when it has TDARR_ tags but the '
    + 're-encoded test is not met (for example it only passed through the pipeline), output 3 when it has no TDARR_ tags at '
    + 'all. The re-encoded test is a list of tag names, each optionally with the values that count. It also sets Flow '
    + 'Variables from the existing tags for later nodes: prevEncodeState (encoded, processed or none), prevEncodeParams, '
    + 'prevQualityTier, prevSourceClass, prevSizeRatio, prevVmafScore, prevVmafMean, prevVmafMin, prevVmafP1, '
    + 'prevEncodeVersion, prevEncodeTrail, prevPipelineVersion. Only a tag that is present sets its variable, and a variable '
    + 'left over from earlier in the job is cleared when the tag is absent. Reads only; it never changes the file.',
  style: {
    borderColor: 'orange',
  },
  tags: '',
  isStartPlugin: false,
  pType: '',
  requiresVersion: '2.11.01',
  sidebarPosition: -1,
  icon: '',
  inputs: [
    {
      name: 'encodedWhen',
      type: 'string',
      defaultValue: 'TDARR_ENCODE_TRAIL',
      inputUI: { type: 'textarea' },
      tooltip: 'The test for "already re-encoded", one entry per line. NAME means the tag is present with a value. '
        + 'NAME=value means the tag equals that value (not case sensitive); several values separated by | mean any of them, '
        + 'for example TDARR_QUALITY_TIER=better|best. Tag names are not case sensitive. '
        + 'The default is TDARR_ENCODE_TRAIL: Tag Output Metadata writes it only on a run that re-encoded the video. '
        + 'TDARR_ENCODE_PARAMS is not a good test on its own, because a file whose encode attempt ended with the original '
        + 'restored can still carry it from before Tag Output Metadata stopped writing it on a restore.',
    },
    {
      name: 'match',
      type: 'string',
      defaultValue: 'any',
      inputUI: {
        type: 'dropdown',
        options: ['any', 'all'],
      },
      tooltip: 'any: the file counts as re-encoded when at least one line of the test is met. '
        + 'all: every line must be met. An empty test is never met.',
    },
  ],
  outputs: [
    { number: 1, tooltip: 'Already re-encoded: the re-encoded test is met' },
    { number: 2, tooltip: 'Has TDARR_ tags but the re-encoded test is not met (for example it only passed through the pipeline)' },
    { number: 3, tooltip: 'No TDARR_ tags at all (never went through the pipeline, or the tags are missing)' },
  ],
});

// Flow Variable name for each tag that is handed on, in the order they are logged.
const VARIABLE_FOR_TAG = [
  ['TDARR_ENCODE_PARAMS', 'prevEncodeParams'],
  ['TDARR_QUALITY_TIER', 'prevQualityTier'],
  ['TDARR_SOURCE_CLASS', 'prevSourceClass'],
  ['TDARR_SIZE_RATIO', 'prevSizeRatio'],
  ['TDARR_VMAF_SCORE', 'prevVmafScore'],
  ['TDARR_ENCODE_VERSION', 'prevEncodeVersion'],
  ['TDARR_ENCODE_TRAIL', 'prevEncodeTrail'],
  ['TDARR_PIPELINE_VERSION', 'prevPipelineVersion'],
];
const OWN_VARIABLES = ['prevEncodeState', 'prevVmafMean', 'prevVmafMin', 'prevVmafP1', ...VARIABLE_FOR_TAG.map((p) => p[1])];

// "NAME" or "NAME=value1|value2", one per line. Names are upper-cased, values lower-cased for comparison.
const parseTests = (text) => String(text === undefined || text === null ? '' : text)
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line !== '')
  .map((line) => {
    const eq = line.indexOf('=');
    if (eq < 0) return { name: line.toUpperCase(), values: null, raw: line };
    const values = line.slice(eq + 1).split('|').map((s) => s.trim().toLowerCase()).filter((s) => s !== '');
    return { name: line.slice(0, eq).trim().toUpperCase(), values: values.length > 0 ? values : null, raw: line };
  })
  .filter((test) => test.name !== '');

const testIsMet = (test, tags) => {
  const value = tags[test.name];
  if (value === undefined || String(value).trim() === '') return false;
  if (!test.values) return true;
  return test.values.includes(String(value).trim().toLowerCase());
};

// ffmpeg's ffmetadata text: "KEY=value" lines before the first [SECTION], with \ = ; # and newline escaped by a backslash.
const parseFfmetadata = (text) => {
  const unescape = (str) => str.replace(/\\(.)/g, '$1');
  const found = {};
  for (const rawLine of String(text).split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line.startsWith('[')) break;
    if (line === '' || line.startsWith(';') || line.startsWith('#')) continue;
    let eq = -1;
    for (let i = 0; i < line.length; i += 1) {
      if (line[i] === '\\') {
        i += 1;
      } else if (line[i] === '=') {
        eq = i;
        break;
      }
    }
    if (eq > 0) found[unescape(line.slice(0, eq)).toUpperCase()] = unescape(line.slice(eq + 1));
  }
  return found;
};

const upperKeys = (all) => {
  const out = {};
  Object.keys(all || {}).forEach((k) => {
    if (all[k] !== undefined && all[k] !== null && String(all[k]) !== '') out[k.toUpperCase()] = String(all[k]);
  });
  return out;
};
const hasTdarrTag = (tags) => Object.keys(tags).some((k) => k.startsWith('TDARR_'));

// The global tags of the original library file, { NAME: value } with upper-case names, and where they came from. First choice
// is the probe data Tdarr already holds (ffprobe lists a Matroska file's global tags under format.tags). When that has no
// TDARR_ tag, the file is asked directly with ffmpeg, in case the probe data was taken without the format section or before
// the tags were written. Same approach as Tag Output Metadata.
const readOriginalTags = async (args) => {
  const probe = args.originalLibraryFile && args.originalLibraryFile.ffProbeData;
  const fromProbe = upperKeys(probe && probe.format && probe.format.tags);
  if (hasTdarrTag(fromProbe)) return { tags: fromProbe, source: 'probe data' };

  const original = args.originalLibraryFile && args.originalLibraryFile._id;
  if (!original || !args.ffmpegPath) return { tags: fromProbe, source: 'probe data' };
  const { spawn } = require('child_process');
  return new Promise((resolve) => {
    let out = '';
    let child;
    const finish = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (e) { /* already gone */ }
      finish({ tags: fromProbe, source: 'probe data', note: 'ffmpeg timed out' });
    }, 60000);
    try {
      child = spawn(args.ffmpegPath, ['-nostdin', '-v', 'error', '-i', original, '-f', 'ffmetadata', '-']);
    } catch (e) {
      finish({ tags: fromProbe, source: 'probe data', note: `could not start ffmpeg: ${e.message}` });
      return;
    }
    child.on('error', (e) => finish({ tags: fromProbe, source: 'probe data', note: `ffmpeg: ${e.message}` }));
    child.stdout.on('data', (d) => { if (out.length < 1000000) out += d.toString(); });
    child.on('close', (code) => {
      if (code !== 0) {
        finish({ tags: fromProbe, source: 'probe data', note: `ffmpeg exit ${code}` });
        return;
      }
      const tags = upperKeys(parseFfmetadata(out));
      finish(hasTdarrTag(tags) ? { tags, source: 'ffmpeg' } : { tags: fromProbe, source: 'probe data and ffmpeg (no TDARR_ tags in either)' });
    });
  });
};

// mean=94.89;min=14.47;p1=55.55;below60=... -> { mean, min, p1 } as strings, only the ones present and numeric.
const parseVmafScore = (text) => {
  const out = {};
  [['mean', 'prevVmafMean'], ['min', 'prevVmafMin'], ['p1', 'prevVmafP1']].forEach(([key, variable]) => {
    const m = new RegExp(`(?:^|;)${key}=(-?[0-9]+(?:\\.[0-9]+)?)(?:;|$)`).exec(String(text || ''));
    if (m) out[variable] = m[1];
  });
  return out;
};

const plugin = async (args) => {
  const lib = require('../../../../../methods/lib')();
  args.inputs = lib.loadDefaultValues(args.inputs, details);

  const tests = parseTests(args.inputs.encodedWhen);
  const matchAll = String(args.inputs.match).trim().toLowerCase() === 'all';

  const read = await readOriginalTags(args);
  const tags = read.tags;
  const tdarrNames = Object.keys(tags).filter((k) => k.startsWith('TDARR_')).sort();

  const results = tests.map((test) => ({ test, met: testIsMet(test, tags) }));
  const encoded = results.length > 0 && (matchAll ? results.every((r) => r.met) : results.some((r) => r.met));
  let state = 'none';
  if (encoded) state = 'encoded';
  else if (tdarrNames.length > 0) state = 'processed';

  // Flow Variables: set from the tags that exist, cleared when the tag is absent so nothing stale from earlier in the job stays.
  if (!args.variables.user) args.variables.user = {};
  OWN_VARIABLES.forEach((name) => { delete args.variables.user[name]; });
  args.variables.user.prevEncodeState = state;
  VARIABLE_FOR_TAG.forEach(([tag, variable]) => {
    if (tags[tag] !== undefined) args.variables.user[variable] = tags[tag];
  });
  if (tags.TDARR_VMAF_SCORE !== undefined) Object.assign(args.variables.user, parseVmafScore(tags.TDARR_VMAF_SCORE));

  args.jobLog(`Check Encode Tags: ${tdarrNames.length} TDARR_ tags on the original file (${read.source}${read.note ? `, ${read.note}` : ''})`
    + `${tdarrNames.length > 0 ? `: ${tdarrNames.join(', ')}` : ''}`);
  if (tests.length === 0) {
    args.jobLog('Check Encode Tags: the re-encoded test is empty, so no file counts as re-encoded');
  } else {
    args.jobLog(`Check Encode Tags: test (${matchAll ? 'all' : 'any'} of): ${results.map((r) => `${r.test.raw} -> ${r.met ? 'met' : 'not met'}`).join('; ')}`);
  }
  const outputNumber = { encoded: 1, processed: 2, none: 3 }[state];
  const words = { encoded: 'already re-encoded', processed: 'processed by the pipeline but not re-encoded', none: 'no TDARR_ tags' };
  args.jobLog(`Check Encode Tags: ${words[state]}, output ${outputNumber}`);

  return { outputFileObj: args.inputFileObj, outputNumber, variables: args.variables };
};

module.exports = { details, plugin };
