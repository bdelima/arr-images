/**
 * Log Queue State - Local Flow Plugin
 *
 * Writes to the job log what the Tdarr server says about THIS job right now: its staged records and the workers (on
 * any node) that hold it, together with the node's own clock, the node and worker type this run is on, the flow's
 * queue tags and the last step trail entry. It exists to find out whether one job is ever queued or running twice:
 * a job running normally is held by one worker, so "workers holding this job: 2" is a duplicate, and a staged record
 * that does not match the worker the job came from is a second queue entry. The node clock is there because the job
 * log's own timestamps for a remote node can arrive late.
 *
 * It only reads (get-nodes and cruddb getAll StagedJSONDB, the same two calls Route Encode Job makes). It changes
 * nothing: the file, the flow variables and the routing are passed through untouched. Output 1: always. If the server
 * does not answer in time, or answers something unexpected, that is logged and the flow carries on.
 *
 * Put it directly after a step whose queue state you want to see, for example the first node of a flow.
 */

const details = () => ({
  name: 'Log Queue State',
  description: 'Logs the staged records and the workers that hold this job, with the node\'s own clock, to find a job '
    + 'that is queued or running twice. Read-only; never changes the job or the routing and never fails the flow.',
  style: { borderColor: '#6efefc' },
  tags: 'video',
  isStartPlugin: false,
  pType: '',
  requiresVersion: '2.20.01',
  sidebarPosition: -1,
  icon: '',
  inputs: [
    {
      label: 'Label',
      name: 'label',
      type: 'string',
      defaultValue: '',
      inputUI: { type: 'text' },
      tooltip: 'Where this node sits, e.g. muxer-start. It is added to every log line so several of these in one flow '
        + 'can be told apart.',
    },
    {
      label: 'Server address',
      name: 'serverUrl',
      type: 'string',
      defaultValue: 'http://naples.lan:8266',
      inputUI: { type: 'text' },
      tooltip: 'The Tdarr server, as every node can reach it.',
    },
    {
      label: 'Request timeout seconds',
      name: 'timeoutSeconds',
      type: 'number',
      defaultValue: '5',
      inputUI: { type: 'text' },
      tooltip: 'How long to wait for each answer from the server.',
    },
  ],
  outputs: [
    { number: 1, tooltip: 'Continue to next plugin' },
  ],
});

const nodeNameOf = (args) => {
  try {
    return String((args.configVars && args.configVars.config && args.configVars.config.nodeName)
      || (args.config && args.config.nodeName) || '').trim();
  } catch (e) {
    return '';
  }
};

// Read-only. What the server's lists say about THIS job right now: its staged records and the workers holding it. A job
// that is queued or running twice shows up here as more than one worker, or a record besides the one this run came
// from. It never changes the routing; a problem is only logged.
const describeJobState = ({
  nodesBody, stagedBody, jobId, filePath,
}) => {
  const lines = [];
  const short = (v) => String(v).replace(/\s+/g, ' ').slice(0, 60);
  const staged = Array.isArray(stagedBody) ? stagedBody : [];
  const mine = staged.filter((r) => r && ((jobId !== '' && String((r.job || {}).jobId || '') === jobId)
    || (filePath !== '' && String((r.originalLibraryFile || {})._id || '') === filePath)));
  lines.push(`staged records for this job: ${mine.length}`);
  mine.forEach((r, i) => {
    const facts = Object.keys(r)
      .filter((k) => ['string', 'number', 'boolean'].includes(typeof r[k]))
      .map((k) => `${k}=${short(r[k])}`);
    lines.push(`staged record ${i + 1}: jobId=${short((r.job || {}).jobId || '')}; ${facts.join('; ').slice(0, 400)}`);
  });
  const holding = [];
  Object.values(nodesBody || {}).forEach((n) => {
    Object.entries((n && n.workers) || {}).forEach(([id, w]) => {
      if (jobId !== '' && JSON.stringify(w || {}).includes(jobId)) {
        holding.push(`${short((n || {}).nodeName || '?')}/${short(id)} (${short((w || {}).workerType || '?')}`
          + `${(w || {}).idle === true ? ', idle' : ''})`);
      }
    });
  });
  lines.push(`workers holding this job: ${holding.length}${holding.length > 0 ? ` - ${holding.join('; ')}` : ''}`);
  return lines;
};

// The lines for the job log: the node's own clock (the job log's timestamps for a remote node can be late), where this
// run is, the flow's queue tags and the last step trail entry, then describeJobState.
const queueStateLines = (args, nodesBody, stagedBody) => {
  const jobId = String((args.job && args.job.jobId) || '');
  const filePath = String((args.originalLibraryFile && args.originalLibraryFile._id) || '');
  const trail = String((args.variables && args.variables.user && args.variables.user.tdarrTrail) || '');
  return [
    `node clock ${new Date().toISOString()}; job ${jobId || 'unknown'}; flow queueTags "${(args.variables || {}).queueTags || ''}"; `
    + `last trail entry "${trail.split(';').filter((e) => e.trim() !== '').pop() || 'none'}"`,
    ...describeJobState({
      nodesBody, stagedBody, jobId, filePath,
    }),
  ];
};

// One JSON request with an overall deadline. Resolves { body, status, ms, now } (now: the server's clock).
const requestJson = (url, body, timeoutMs) => new Promise((resolve, reject) => {
  const target = new URL(url);
  const lib = target.protocol === 'https:' ? require('https') : require('http');
  const data = body === undefined ? null : JSON.stringify(body);
  const started = Date.now();
  let timer = null;
  const fail = (e) => { clearTimeout(timer); reject(e); };
  const req = lib.request(target, {
    method: data === null ? 'GET' : 'POST',
    headers: data === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
  }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('error', fail);
    res.on('end', () => {
      clearTimeout(timer);
      if (res.statusCode !== 200) { reject(new Error(`HTTP ${res.statusCode} from ${target.pathname}`)); return; }
      try {
        resolve({
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          status: res.statusCode,
          ms: Date.now() - started,
          now: Date.parse(res.headers.date) || Date.now(),
        });
      } catch (e) {
        reject(new Error(`${target.pathname} did not return JSON`));
      }
    });
  });
  timer = setTimeout(() => req.destroy(new Error(`no answer from ${target.pathname} in ${timeoutMs} ms`)), timeoutMs);
  req.on('error', fail);
  if (data !== null) req.write(data);
  req.end();
});

const plugin = async (args) => {
  const lib = require('../../../../../methods/lib')();
  args.inputs = lib.loadDefaultValues(args.inputs, details);
  const label = String(args.inputs.label === undefined || args.inputs.label === null ? '' : args.inputs.label).trim();
  const log = (m) => args.jobLog(`Log Queue State${label !== '' ? ` [${label}]` : ''}: ${m}`);
  const done = () => ({ outputFileObj: args.inputFileObj, outputNumber: 1, variables: args.variables });

  try {
    const server = String(args.inputs.serverUrl || '').trim().replace(/\/+$/, '');
    const seconds = Number(String(args.inputs.timeoutSeconds === undefined ? '' : args.inputs.timeoutSeconds).trim());
    const timeoutMs = (Number.isFinite(seconds) && seconds >= 0.1 ? seconds : 5) * 1000;
    log(`on ${nodeNameOf(args) || '(unknown node)'} (${args.workerType || 'unknown worker'})`);
    const [nodes, staged] = await Promise.all([
      requestJson(`${server}/api/v2/get-nodes`, undefined, timeoutMs),
      requestJson(`${server}/api/v2/cruddb`, { data: { collection: 'StagedJSONDB', mode: 'getAll' } }, timeoutMs),
    ]);
    queueStateLines(args, nodes.body, staged.body).forEach((l) => log(l));
  } catch (error) {
    log(`could not read the server's lists (${error && error.message ? error.message : error}); carrying on`);
  }
  return done();
};

module.exports = {
  details, plugin, describeJobState, queueStateLines,
};
