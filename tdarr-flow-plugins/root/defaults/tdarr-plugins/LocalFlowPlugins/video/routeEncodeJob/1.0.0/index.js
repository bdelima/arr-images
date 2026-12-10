/**
 * Route Encode Job — Local Flow Plugin
 *
 * Picks the encode node itself, because Tdarr's own dispatcher ignores the node priority numbers, and sends the job there
 * by requeueing it with the node's name as a required tag (requireGPU,encoder,<node name>). Put it directly before the
 * encode steps, in place of a Tags: Worker Type node: after a requeue the flow carries on at the node AFTER this one, so a
 * job is routed once and cannot bounce between nodes.
 *
 * How it chooses. It reads two things from the Tdarr server: the node list (GET /api/v2/get-nodes) and the staged jobs
 * (cruddb getAll StagedJSONDB), where a job waiting for a node has the status "queued:<required tags>".
 *
 * A node is a candidate when it carries the tag "encoder" and its own name as a tag, is not paused, was seen within the
 * silent-node limit, has a capacity curve in the inputs, and has a free GPU slot: its GPU worker limit, minus its busy GPU
 * workers, minus the jobs already waiting for it by name. This job is not counted, so the slot it holds is free.
 *
 * The unit of work is one 1080p 8-bit frame: a job weighs frames x (width x height / 2073600), times the bit-depth factor
 * for 10-bit sources. A node's curve is its total units per second with 1, 2, 3 ... encodes running, and each encode gets
 * an equal share. With k encodes already there (running, or waiting for that node by name), the cost of adding this one is
 *   this job's finish time           weight / share(k+1)
 * + the delay to the others          per job: ETA x (share(k) / share(k+1) - 1), from the worker's own ETA;
 *                                    a job with no ETA yet (just started, or still waiting): work left / share(k+1) -
 *                                    work left / share(k), estimating its work from its duration at 24 fps.
 * The cheapest node wins. Nodes within the near-tie band of the cheapest count as equal, and among those the lowest Tdarr
 * priority number wins.
 *
 * When the pick is the node and worker the job is already on, it carries on without a requeue.
 *
 * When it cannot choose (the server does not answer, no node is a candidate, or anything else goes wrong) it pins nothing:
 * a job on a GPU worker of an "encoder" node carries on where it is, any other is requeued with requireGPU,encoder and
 * Tdarr places it.
 *
 * It does not requeue by itself: in a real job Tdarr ignored queueTags set by a Local plugin. It records the pick in
 * args.variables.user.routeWorkerType (GPU or CPU) and args.variables.user.routeNodeTags (e.g. encoder,naples-local), and the
 * Tags: Worker Type node placed right after it, with Required Transcode Worker Type {{{args.variables.user.routeWorkerType}}}
 * and Required Node Tags {{{args.variables.user.routeNodeTags}}}, does the requeue (or carries on when this worker already
 * matches; "no requeue needed" is recorded as CPUorGPU with no tags).
 *
 * Output 1: always. This plugin never fails the flow. Every candidate and the pick are written to the job log.
 */

const details = () => ({
  name: 'Route Encode Job',
  description: 'Picks the encode node by cost (this job\'s finish time plus the delay to jobs already there) and requeues '
    + 'the job to it. Use in place of a Tags: Worker Type node before encoding. Never fails the flow.',
  style: { borderColor: 'yellow' },
  tags: 'video',
  isStartPlugin: false,
  pType: '',
  requiresVersion: '2.20.01',
  sidebarPosition: -1,
  icon: '',
  inputs: [
    {
      label: 'Server address',
      name: 'serverUrl',
      type: 'string',
      defaultValue: 'http://naples.lan:8266',
      inputUI: { type: 'text' },
      tooltip: 'The Tdarr server, as every node can reach it.',
    },
    {
      label: 'Capacity curves',
      name: 'capacityCurves',
      type: 'string',
      defaultValue: '',
      inputUI: { type: 'textarea', style: { height: '120px' } },
      tooltip: 'One line per node: node=c1,c2,c3 - total 1080p 8-bit frames per second with 1, 2, 3 ... encodes '
        + 'running, e.g. naples-local=602,830,1076,851. A node with no line is never picked. Past the last number, '
        + 'the last number is used.',
    },
    {
      label: 'Near-tie band percent',
      name: 'tieBandPercent',
      type: 'number',
      defaultValue: '10',
      inputUI: { type: 'text' },
      tooltip: 'Nodes whose cost is within this percentage of the lowest count as equal; the lowest priority number wins.',
    },
    {
      label: 'Silent-node limit seconds',
      name: 'silentSeconds',
      type: 'number',
      defaultValue: '120',
      inputUI: { type: 'text' },
      tooltip: 'A node the server has not heard from for longer than this is skipped.',
    },
    {
      label: 'Bit-depth factor',
      name: 'bitDepthFactor',
      type: 'number',
      defaultValue: '1.0',
      inputUI: { type: 'text' },
      tooltip: 'Multiplies the weight of a 10-bit source. 8-bit is 1.0.',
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

const UNIT_PIXELS = 1920 * 1080;
const ASSUMED_FPS = 24; // only for jobs whose records carry no frame rate (other jobs in the server's lists)

const lower = (s) => String(s === undefined || s === null ? '' : s).trim().toLowerCase();

const nodeNameOf = (args) => {
  try {
    return String((args.configVars && args.configVars.config && args.configVars.config.nodeName)
      || (args.config && args.config.nodeName) || '').trim();
  } catch (e) {
    return '';
  }
};

// One curve per line (commas are part of the value, so lines are split on new lines only).
const parseCurves = (text, log) => {
  const curves = new Map();
  String(text === undefined || text === null ? '' : text).split(/\r?\n/).forEach((raw) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) return;
    const eq = line.indexOf('=');
    const name = eq > 0 ? line.slice(0, eq).trim() : '';
    const values = eq > 0 ? line.slice(eq + 1).split(',').map((v) => v.trim()).filter((v) => v !== '').map(Number) : [];
    if (name === '' || values.length === 0 || values.some((v) => !Number.isFinite(v) || v <= 0)) {
      log(`capacity curve line "${line}" is not node=number,number,... - skipped`);
      return;
    }
    curves.set(lower(name), values);
  });
  return curves;
};

// Total units per second with k encodes running; past the end of the curve the last value is used.
const capacity = (curve, k) => curve[Math.min(k, curve.length) - 1];
const share = (curve, k) => capacity(curve, k) / k;

// "0:29:55" -> seconds; anything else ("Calc...", empty) -> 0.
const etaSeconds = (value) => {
  const m = /^(\d+):(\d{1,2}):(\d{1,2})$/.exec(String(value || '').trim());
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
};

const videoStreamOf = (fileObj) => {
  const streams = (fileObj && fileObj.ffProbeData && fileObj.ffProbeData.streams) || [];
  return streams.find((s) => s && s.codec_type === 'video' && !(s.disposition && Number(s.disposition.attached_pic) === 1))
    || null;
};

const rateOf = (text) => {
  const parts = String(text || '').split('/');
  const value = Number(parts[0]) / Number(parts.length > 1 ? parts[1] : 1);
  return Number.isFinite(value) && value > 0 && value < 1000 ? value : 0;
};

const durationOf = (fileObj, stream) => {
  const candidates = [
    fileObj && fileObj.ffProbeData && fileObj.ffProbeData.format && fileObj.ffProbeData.format.duration,
    stream && stream.duration,
    fileObj && fileObj.duration,
  ];
  const found = candidates.map(Number).find((d) => Number.isFinite(d) && d > 0);
  return found || 0;
};

// Frames, size and bit depth of a file, from its scan data. null when there is no video or no way to count frames.
const videoFacts = (fileObj) => {
  const stream = videoStreamOf(fileObj);
  if (!stream) return null;
  const width = Number(stream.width);
  const height = Number(stream.height);
  if (!(width > 0 && height > 0)) return null;
  const tags = stream.tags || {};
  const tagKey = Object.keys(tags).find((k) => /^number_of_frames/i.test(k));
  let frames = Number(stream.nb_frames) || Number(tagKey ? tags[tagKey] : 0) || 0;
  let framesFrom = 'frame count';
  if (!(frames > 0)) {
    const fps = rateOf(stream.avg_frame_rate) || rateOf(stream.r_frame_rate);
    const duration = durationOf(fileObj, stream);
    if (!(duration > 0)) return null;
    frames = Math.round(duration * (fps || ASSUMED_FPS));
    framesFrom = fps ? `duration x ${fps.toFixed(3)} fps` : `duration x ${ASSUMED_FPS} fps (no frame rate in the scan)`;
  }
  const tenBit = /(p10|p12|10le|12le|10be|12be)/.test(String(stream.pix_fmt || ''))
    || Number(stream.bits_per_raw_sample) > 8 || /main 10/i.test(String(stream.profile || ''));
  return { frames, width, height, tenBit, framesFrom };
};

const weightOf = (facts, bitDepthFactor) => facts.frames * ((facts.width * facts.height) / UNIT_PIXELS)
  * (facts.tenBit ? bitDepthFactor : 1);

// The server's lists in a plain shape. Waiting jobs are the staged records whose status is "queued:<tags>".
const readNodes = (nodesJson) => Object.values(nodesJson || {}).map((n) => ({
  name: String(n.nodeName || ''),
  tags: String(n.nodeTags || '').split(',').map((t) => t.trim()).filter((t) => t !== ''),
  priority: Number.isFinite(Number(n.priority)) ? Number(n.priority) : Number((n.config || {}).priority) || 0,
  paused: n.nodePaused === true,
  lastSeen: Number(n.lastSeenTime) || 0,
  gpuLimit: Number((n.workerLimits || {}).transcodegpu) || 0,
  workers: Object.values(n.workers || {}).filter((w) => w && w.idle !== true),
}));

const readQueued = (staged) => (Array.isArray(staged) ? staged : [])
  .filter((r) => r && /^queued:/i.test(String(r.status || '')))
  .map((r) => ({
    jobId: String((r.job || {}).jobId || ''),
    tags: String(r.status).slice('queued:'.length).split(',').map(lower).filter((t) => t !== ''),
    file: r.originalLibraryFile || null,
  }));

const stagedFileByJob = (staged) => new Map((Array.isArray(staged) ? staged : [])
  .map((r) => [String(((r || {}).job || {}).jobId || ''), (r || {}).originalLibraryFile || null]));

// The estimated work of another job, from the little its staged record holds (resolution and duration).
const estimateWeight = (fileObj, bitDepthFactor) => {
  const facts = fileObj ? videoFacts(fileObj) : null;
  return facts ? weightOf(facts, bitDepthFactor) : 0;
};

/**
 * The decision, with no I/O. Returns { pick, rows, skipped }: pick is a row or null; rows are the costed candidates.
 */
const chooseEncodeNode = ({
  nodes, queued, files, curves, weight, jobId, now, silentSeconds, tieBandPercent, bitDepthFactor,
}) => {
  const rows = [];
  const skipped = [];
  nodes.forEach((n) => {
    const key = lower(n.name);
    const tags = n.tags.map(lower);
    const skip = (why) => skipped.push(`${n.name}: ${why}`);
    if (!tags.includes('encoder')) return;
    if (!tags.includes(key)) { skip('does not carry its own name as a tag, so a job could not be sent to it'); return; }
    if (n.paused) { skip('paused'); return; }
    const silent = (now - n.lastSeen) / 1000;
    if (silent > silentSeconds) { skip(`not seen for ${Math.round(silent)} s`); return; }
    const curve = curves.get(key);
    if (!curve) { skip('no capacity curve entered'); return; }

    const others = n.workers.filter((w) => String((w.job || {}).jobId || '') !== jobId);
    const busyGpu = others.filter((w) => w.workerType === 'transcodegpu').length;
    const waiting = queued.filter((q) => q.jobId !== jobId && q.tags.includes(key)
      && q.tags.some((t) => t.startsWith('requiregpu')));
    const free = n.gpuLimit - busyGpu - waiting.length;
    if (free <= 0) { skip(`no free GPU slot (limit ${n.gpuLimit}, busy ${busyGpu}, waiting for it ${waiting.length})`); return; }

    const running = others.filter((w) => /encode/i.test(String(w.status || '')));
    const waitingEncodes = waiting.filter((q) => q.tags.includes('encoder'));
    const k = running.length + waitingEncodes.length;
    const newShare = share(curve, k + 1);
    const finish = weight / newShare;
    let slowdown = 0;
    if (k > 0) {
      const oldShare = share(curve, k);
      const delayOfWork = (work) => work / newShare - work / oldShare;
      running.forEach((w) => {
        const eta = etaSeconds(w.ETA);
        if (eta > 0) {
          slowdown += eta * (oldShare / newShare - 1);
          return;
        }
        const done = Math.min(Math.max(Number(w.percentage) || 0, 0), 100) / 100;
        slowdown += delayOfWork(estimateWeight(files.get(String((w.job || {}).jobId || '')), bitDepthFactor) * (1 - done));
      });
      waitingEncodes.forEach((q) => { slowdown += delayOfWork(estimateWeight(q.file, bitDepthFactor)); });
    }
    rows.push({
      name: n.name,
      tag: n.tags.find((t) => lower(t) === key),
      priority: n.priority,
      free,
      k,
      share: newShare,
      finish,
      slowdown,
      cost: finish + slowdown,
    });
  });

  if (rows.length === 0) return { pick: null, rows, skipped, pool: [] };
  const best = Math.min(...rows.map((r) => r.cost));
  const pool = rows.filter((r) => r.cost <= best * (1 + tieBandPercent / 100) + 1e-9);
  const pick = [...pool].sort((a, b) => a.priority - b.priority || a.cost - b.cost)[0];
  return { pick, rows, skipped, pool };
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
  const log = (m) => args.jobLog(`Route Encode Job: ${m}`);
  const done = () => ({ outputFileObj: args.inputFileObj, outputNumber: 1, variables: args.variables });
  // Tdarr did not requeue after this Local plugin set queueTags (it did after the Community Tags: Worker Type plugin), so
  // the pick is only recorded here, as a worker type and node tags for a Tags: Worker Type node placed right after this one.
  const record = (workerType, nodeTags) => {
    args.variables.queueTags = '';
    args.variables.user = args.variables.user || {};
    args.variables.user.routeWorkerType = workerType;
    args.variables.user.routeNodeTags = nodeTags;
  };

  const here = nodeNameOf(args);
  const myTags = String(args.nodeTags || '').split(',').map(lower);
  const onGpu = args.workerType === 'transcodegpu';

  const stay = (why) => {
    record('CPUorGPU', '');
    log(`${why}: continuing on ${here || 'this node'} without a requeue`);
    return done();
  };
  const requeue = (tags, why) => {
    const [type, ...rest] = tags.split(',');
    record(type.replace(/^require/, ''), rest.join(','));
    log(`${why}: the job needs ${tags}; the Tags: Worker Type node after this one requeues it`);
    return done();
  };
  // No pin: carry on if this worker can encode, otherwise let Tdarr place the job.
  const noPin = (why) => (onGpu && myTags.includes('encoder')
    ? stay(why)
    : requeue('requireGPU,encoder', why));

  try {
    const number = (name, fallback, min) => {
      const raw = String(args.inputs[name] === undefined || args.inputs[name] === null ? '' : args.inputs[name]).trim();
      const value = Number(raw);
      if (raw !== '' && Number.isFinite(value) && value >= min) return value;
      log(`input ${name} "${raw}" is not a number of at least ${min}, using ${fallback}`);
      return fallback;
    };
    const server = String(args.inputs.serverUrl || '').trim().replace(/\/+$/, '');
    const curves = parseCurves(args.inputs.capacityCurves, log);
    const tieBandPercent = number('tieBandPercent', 10, 0);
    const silentSeconds = number('silentSeconds', 120, 1);
    const bitDepthFactor = number('bitDepthFactor', 1, 0.01);
    const timeoutMs = number('timeoutSeconds', 5, 0.1) * 1000;

    const facts = videoFacts(args.inputFileObj) || videoFacts(args.originalLibraryFile);
    if (!facts) return noPin('could not read the frame count and size of this file');
    const weight = weightOf(facts, bitDepthFactor);
    log(`this job: ${facts.frames} frames (${facts.framesFrom}), ${facts.width}x${facts.height}, `
      + `${facts.tenBit ? '10-bit' : '8-bit'}, weight ${Math.round(weight)}; now on ${here || '(unknown node)'} `
      + `(${args.workerType || 'unknown worker'})`);

    const [nodes, staged] = await Promise.all([
      requestJson(`${server}/api/v2/get-nodes`, undefined, timeoutMs),
      requestJson(`${server}/api/v2/cruddb`, { data: { collection: 'StagedJSONDB', mode: 'getAll' } }, timeoutMs),
    ]);
    const list = readNodes(nodes.body);
    log(`server answered: get-nodes HTTP ${nodes.status}, ${list.length} nodes, ${nodes.ms} ms; `
      + `staged jobs HTTP ${staged.status}, ${staged.ms} ms`);

    try {
      queueStateLines(args, nodes.body, staged.body).forEach((l) => log(`queue state: ${l}`));
    } catch (e) {
      log(`queue state: could not read the lists for this job (${e && e.message ? e.message : e})`);
    }

    const jobId = String((args.job && args.job.jobId) || '');
    const result = chooseEncodeNode({
      nodes: list,
      queued: readQueued(staged.body),
      files: stagedFileByJob(staged.body),
      curves,
      weight,
      jobId,
      now: nodes.now,
      silentSeconds,
      tieBandPercent,
      bitDepthFactor,
    });
    result.skipped.forEach((s) => log(`skipped ${s}`));
    result.rows.forEach((r) => log(`${r.name} (priority ${r.priority}): free slots ${r.free}, encodes there ${r.k}, `
      + `share ${r.share.toFixed(1)}/s, finish ${r.finish.toFixed(1)} s + slowdown ${r.slowdown.toFixed(1)} s `
      + `= cost ${r.cost.toFixed(1)} s`));

    const { pick } = result;
    if (!pick) return noPin('no node is a candidate');
    log(`within ${tieBandPercent}% of the cheapest: ${result.pool.map((r) => r.name).join(', ')}; pick ${pick.name}`);
    if (lower(pick.name) === lower(here) && onGpu) return stay(`the pick is the node this job is on`);
    return requeue(`requireGPU,encoder,${pick.tag}`, `pick ${pick.name}`);
  } catch (error) {
    return noPin(`routing failed (${error && error.message ? error.message : error})`);
  }
};

module.exports = {
  details, plugin, parseCurves, etaSeconds, videoFacts, weightOf, readNodes, readQueued, stagedFileByJob, chooseEncodeNode,
  queueStateLines, describeJobState,
};
