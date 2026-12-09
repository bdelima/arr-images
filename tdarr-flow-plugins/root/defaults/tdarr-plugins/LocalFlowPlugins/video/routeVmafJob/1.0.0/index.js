/**
 * Route VMAF Job — Local Flow Plugin
 *
 * Decides where a VMAF score is run and sends the job there by requeueing it: the CUDA node by default
 * (requireGPU,vmaf,<GPU node>), and a CPU node (requireGPU,vmaf,<node>) once the CUDA node has a queue and the CPU node would finish the job first. Put it directly
 * before the Run VMAF steps, in place of a Tags node: after a requeue the flow carries on at the node AFTER this one.
 *
 * It reads the node list (GET /api/v2/get-nodes) and the staged jobs (cruddb getAll StagedJSONDB), where a job waiting for
 * a node has the status "queued:<required tags>". This job is never counted.
 *
 * 1. VMAF jobs on the GPU node = its busy workers whose step name mentions VMAF, plus the jobs waiting for it (by name, or
 *    with the tag vmaf and no node). Fewer than the queue depth: the GPU node.
 * 2. Otherwise the open CPU nodes: in the configured order, healthy, carrying vmaf and its own name as tags, with a free GPU
 *    worker (its GPU worker limit minus its busy GPU workers minus the jobs waiting for it with requireGPU) and fewer VMAF
 *    jobs than the CPU queue depth (default 1): the VMAF jobs running on it plus the ones waiting for it by name.
 *    Every VMAF job needs a GPU worker, also on a CPU node: a GPU worker runs the CPU scoring just as well, so no job is
 *    ever sent to a CPU worker.
 * 3. Between the GPU node and the open CPU nodes, whichever finishes this job first: what the node's VMAF jobs still need +
 *    its waiting VMAF jobs + this job, each at the node's rate. A CPU node is picked only if it finishes first. Without a
 *    rate for the GPU node no comparison is made, and a CPU node without a rate is left out of it.
 * 4. When the GPU node is the pick (or no comparison can be made, or no CPU node is open): pin to it if it has a free GPU
 *    worker (its GPU worker limit minus its busy GPU workers minus the jobs waiting for it by name), otherwise pin nothing:
 *    the job goes back to the queued state with requireGPU,vmaf and no node name. When the GPU node itself is not usable,
 *    the first open CPU node is picked.
 *
 * Resolution and bit depth change scoring speed a lot, so work is counted in 1080p 8-bit frames:
 * frames x (width x height / 2073600), times the node's 10-bit factor when scored at 10 bits. A node's rate line gives its
 * 1080p 8-bit fps and, optionally, its 4K 10-bit fps; the factor is worked out from the two, because it differs between
 * nodes (CUDA about 480 and 85, 1.4; drakebay's CPU 210 and 25, 2.1). A node with no second figure uses the 10-bit factor
 * input (1.6, from 499 logged CUDA runs). A running VMAF job with an ETA is taken at its ETA, which already reflects both.
 *
 * Another job's record on the server holds its size and duration but no frame rate or pixel format: its frames are taken
 * as duration x 24 fps, and it counts as 10-bit when its step name says 10 bit, it is UHD, or its file name says 10bit,
 * HDR or DV.
 *
 * "Healthy" is: listed by the server, not paused, seen within the silent-node limit. When the pick is the node and worker
 * the job is already on, it carries on without a requeue. When it cannot choose (the server does not answer, no usable
 * node, or anything else goes wrong) it pins nothing: a job on a GPU worker of a node tagged vmaf carries on, any other is
 * requeued with requireGPU,vmaf and Tdarr places it.
 *
 * It does not requeue by itself: in a real job Tdarr ignored queueTags set by a Local plugin. It records the pick in
 * args.variables.user.routeWorkerType (always GPU for a requeue) and args.variables.user.routeNodeTags (e.g. vmaf,naples-nvidia),
 * and a Tags: Worker Type node placed right after it does the requeue (or carries on when this worker already matches).
 * Wire that node with Required Transcode Worker Type CPUorGPU (a fixed dropdown that cannot take a variable, and every VMAF job
 * runs on a GPU worker anyway, so the node tags decide) and Required Node Tags {{{args.variables.user.routeNodeTags}}}.
 * "No requeue needed" is recorded as CPUorGPU with no tags.
 *
 * Output 1: always. This plugin never fails the flow. The counts, each candidate and the pick are written to the job log.
 */

const details = () => ({
  name: 'Route VMAF Job',
  description: 'Sends a VMAF score to the CUDA node, or to a CPU node once the CUDA node has a queue, by requeueing the '
    + 'job. Use in place of a Tags node before Run VMAF. Never fails the flow.',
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
      label: 'GPU node name',
      name: 'gpuNode',
      type: 'string',
      defaultValue: 'naples-nvidia',
      inputUI: { type: 'text' },
      tooltip: 'The CUDA scoring node. It must carry the tags vmaf and its own name.',
    },
    {
      label: 'GPU queue depth',
      name: 'queueDepth',
      type: 'number',
      defaultValue: '5',
      inputUI: { type: 'text' },
      tooltip: 'VMAF jobs running plus waiting on the GPU node before a CPU node may take one.',
    },
    {
      label: 'CPU nodes in order',
      name: 'cpuNodes',
      type: 'string',
      defaultValue: 'drakebay-gpu, ojochal-gpu',
      inputUI: { type: 'text' },
      tooltip: 'Tried in this order. Each must carry the tags vmaf and its own name.',
    },
    {
      label: 'CPU queue depth',
      name: 'cpuQueueDepth',
      type: 'number',
      defaultValue: '1',
      inputUI: { type: 'text' },
      tooltip: 'VMAF jobs running on a CPU node plus waiting for it, before the node counts as full. All of them run on '
        + 'GPU workers.',
    },
    {
      label: 'VMAF rates',
      name: 'vmafRates',
      type: 'string',
      defaultValue: '',
      inputUI: { type: 'textarea', style: { height: '80px' } },
      tooltip: 'One line per node: node=1080p 8-bit fps, 4K 10-bit fps - e.g. drakebay-gpu=210,25. The second figure is '
        + 'optional (the 10-bit factor is used without it). Used to compare when the GPU node and the open CPU nodes would finish a job.',
    },
    {
      label: '10-bit factor',
      name: 'bitDepthFactor',
      type: 'number',
      defaultValue: '1.6',
      inputUI: { type: 'text' },
      tooltip: 'How many times longer a frame takes to score at 10 bits than at 8, for a node whose rate line has no 4K '
        + '10-bit figure. 1.6 was measured on the CUDA node.',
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

const ASSUMED_FPS = 24; // only for jobs whose records carry no frame rate (other jobs in the server's lists)
const UNIT_PIXELS = 1920 * 1080;
const UHD_UNITS = (3840 * 2160) / UNIT_PIXELS; // a 4K frame is four 1080p frames

const lower = (s) => String(s === undefined || s === null ? '' : s).trim().toLowerCase();

const nodeNameOf = (args) => {
  try {
    return String((args.configVars && args.configVars.config && args.configVars.config.nodeName)
      || (args.config && args.config.nodeName) || '').trim();
  } catch (e) {
    return '';
  }
};

const parseRates = (text, log) => {
  const rates = new Map();
  String(text === undefined || text === null ? '' : text).split(/\r?\n/).forEach((raw) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) return;
    const eq = line.indexOf('=');
    const name = eq > 0 ? line.slice(0, eq).trim() : '';
    const values = eq > 0 ? line.slice(eq + 1).split(',').map((v) => Number(v.trim() || NaN)) : [];
    if (name === '' || values.length < 1 || values.length > 2 || values.some((v) => !Number.isFinite(v) || v <= 0)) {
      log(`VMAF rate line "${line}" is not node=fps or node=1080p8bit_fps,4K10bit_fps - skipped`);
      return;
    }
    const [rate, uhdRate] = values;
    rates.set(lower(name), { rate, tenBitFactor: uhdRate ? rate / (uhdRate * UHD_UNITS) : null });
  });
  return rates;
};

// "0:29:55" -> seconds; anything else ("Calc...", empty) -> 0.
const etaSeconds = (value) => {
  const m = /^(\d+):(\d{1,2}):(\d{1,2})$/.exec(String(value || '').trim());
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
};

const rateOf = (text) => {
  const parts = String(text || '').split('/');
  const value = Number(parts[0]) / Number(parts.length > 1 ? parts[1] : 1);
  return Number.isFinite(value) && value > 0 && value < 1000 ? value : 0;
};

// The number of video frames of a file from its scan data; 0 when it cannot be worked out.
const framesOf = (fileObj) => {
  const streams = (fileObj && fileObj.ffProbeData && fileObj.ffProbeData.streams) || [];
  const stream = streams.find((s) => s && s.codec_type === 'video'
    && !(s.disposition && Number(s.disposition.attached_pic) === 1)) || null;
  if (stream) {
    const tags = stream.tags || {};
    const tagKey = Object.keys(tags).find((k) => /^number_of_frames/i.test(k));
    const counted = Number(stream.nb_frames) || Number(tagKey ? tags[tagKey] : 0) || 0;
    if (counted > 0) return counted;
  }
  const duration = [
    fileObj && fileObj.ffProbeData && fileObj.ffProbeData.format && fileObj.ffProbeData.format.duration,
    stream && stream.duration,
    fileObj && fileObj.duration,
  ].map(Number).find((d) => Number.isFinite(d) && d > 0) || 0;
  const fps = stream ? rateOf(stream.avg_frame_rate) || rateOf(stream.r_frame_rate) : 0;
  return Math.round(duration * (fps || ASSUMED_FPS));
};

// Whether a file is scored at 10 bits: from its pixel format when the scan data has one, else (the server's slim records)
// from its size and name.
const isTenBit = (fileObj) => {
  const streams = (fileObj && fileObj.ffProbeData && fileObj.ffProbeData.streams) || [];
  const stream = streams.find((s) => s && s.codec_type === 'video'
    && !(s.disposition && Number(s.disposition.attached_pic) === 1)) || {};
  if (stream.pix_fmt || stream.bits_per_raw_sample || stream.profile) {
    return /(p10|p12|10le|12le|10be|12be)/.test(String(stream.pix_fmt || ''))
      || Number(stream.bits_per_raw_sample) > 8 || /main 10/i.test(String(stream.profile || ''));
  }
  const name = String((fileObj && (fileObj._id || fileObj.file)) || '').split('/').pop();
  return Number(stream.width) >= 3000 || /(10.?bit|(^|[^a-z])(hdr(10)?(p|\+)?|dv|dovi)([^a-z]|$))/i.test(name);
};

// The scoring work of a file in 1080p 8-bit frames; 0 when its frames cannot be worked out. An unknown size counts as 1080p.
const workOf = (fileObj, bitDepthFactor, tenBit) => {
  const streams = (fileObj && fileObj.ffProbeData && fileObj.ffProbeData.streams) || [];
  const stream = streams.find((s) => s && s.codec_type === 'video'
    && !(s.disposition && Number(s.disposition.attached_pic) === 1)) || {};
  const pixels = Number(stream.width) * Number(stream.height);
  const size = pixels > 0 ? pixels / UNIT_PIXELS : 1;
  return framesOf(fileObj) * size * (tenBit || isTenBit(fileObj) ? bitDepthFactor : 1);
};

const readNodes = (nodesJson) => Object.values(nodesJson || {}).map((n) => ({
  name: String(n.nodeName || ''),
  tags: String(n.nodeTags || '').split(',').map((t) => t.trim()).filter((t) => t !== ''),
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

/**
 * The decision, with no I/O. Returns { pick, notes }: pick is { kind: 'gpu' | 'cpu', name, tag, why } or null.
 */
const chooseVmafNode = ({
  nodes, queued, files, rates, file, jobId, now, silentSeconds, gpuNode, cpuNodes, queueDepth, cpuQueueDepth, bitDepthFactor,
}) => {
  const notes = [];
  const byName = new Map(nodes.map((n) => [lower(n.name), n]));
  const jobOf = (w) => String((w.job || {}).jobId || '');
  const others = (n) => n.workers.filter((w) => jobOf(w) !== jobId);
  const scoring = (n) => others(n).filter((w) => /vmaf/i.test(String(w.status || '')));
  const waitingFor = (key) => queued.filter((q) => q.jobId !== jobId && q.tags.includes(key));
  const waitingScores = (key) => waitingFor(key).filter((q) => q.tags.includes('vmaf'));

  // A node that can be sent to, or null with the reason noted.
  const usable = (name, tag) => {
    const key = lower(name);
    const n = byName.get(key);
    const skip = (why) => { notes.push(`skipped ${name}: ${why}`); return null; };
    if (!n) return skip('not registered with the server');
    const tags = n.tags.map(lower);
    if (!tags.includes(tag)) return skip(`does not carry the tag ${tag}`);
    if (!tags.includes(key)) return skip('does not carry its own name as a tag, so a job could not be sent to it');
    if (n.paused) return skip('paused');
    const silent = (now - n.lastSeen) / 1000;
    if (silent > silentSeconds) return skip(`not seen for ${Math.round(silent)} s`);
    return { node: n, key, name: n.name, tag: n.tags.find((t) => lower(t) === key) };
  };

  const gpu = usable(gpuNode, 'vmaf');
  let onGpu = 0;
  let gpuWaiting = [];
  if (gpu) {
    const cpuKeys = cpuNodes.map(lower);
    // Waiting for the GPU node by name, or for any vmaf node (no node named).
    gpuWaiting = queued.filter((q) => q.jobId !== jobId && q.tags.includes('vmaf')
      && (q.tags.includes(gpu.key) || !q.tags.some((t) => byName.has(t) || cpuKeys.includes(t))));
    onGpu = scoring(gpu.node).length + gpuWaiting.length;
    notes.push(`${gpu.name}: ${scoring(gpu.node).length} VMAF job(s) running, ${gpuWaiting.length} waiting, `
      + `queue depth ${queueDepth}`);
    if (onGpu < queueDepth) return { pick: { kind: 'gpu', name: gpu.name, tag: gpu.tag, why: 'the GPU queue has room' }, notes };
  }

  const cpus = cpuNodes.map((name) => usable(name, 'vmaf')).filter(Boolean);
  const cpuPick = (c, why) => ({ pick: { kind: 'cpu', name: c.name, tag: c.tag, why }, notes });
  // Open CPU nodes: a free GPU worker (every VMAF job runs on one) and fewer VMAF jobs (running, or waiting for the node)
  // than the depth.
  const open = cpus.filter((c) => {
    const busyGpuWorkers = others(c.node).filter((w) => w.workerType === 'transcodegpu').length;
    const pinned = waitingFor(c.key).filter((q) => q.tags.some((t) => t.startsWith('requiregpu'))).length;
    const free = c.node.gpuLimit - busyGpuWorkers - pinned;
    const jobs = scoring(c.node).length + waitingScores(c.key).length;
    notes.push(`${c.name}: free GPU workers ${free}, VMAF jobs ${jobs}, CPU queue depth ${cpuQueueDepth}`);
    return free > 0 && jobs < cpuQueueDepth;
  });

  if (!gpu) return open.length > 0 ? cpuPick(open[0], 'the GPU node is not usable') : { pick: null, notes };
  const toGpu = (why) => ({ pick: { kind: 'gpu', name: gpu.name, tag: gpu.tag, why }, notes });
  // The GPU node when it has a free GPU worker, otherwise no pin: the job goes back to the queued state.
  const busyGpu = others(gpu.node).filter((w) => w.workerType === 'transcodegpu').length;
  const freeGpu = gpu.node.gpuLimit - busyGpu - waitingFor(gpu.key).filter((q) => q.tags.some((t) => t.startsWith('requiregpu'))).length;
  notes.push(`${gpu.name}: free GPU workers ${freeGpu}`);
  const gpuOrQueue = (why) => (freeGpu > 0 ? toGpu(why)
    : { pick: { kind: 'queue', name: '', tag: '', why: `${why}, but the GPU node has no free GPU worker` }, notes });
  if (open.length === 0) return gpuOrQueue('no CPU node is open');
  const gpuRate = rates.get(gpu.key);
  if (!gpuRate) return gpuOrQueue('no VMAF rate entered for the GPU node, so completion times cannot be compared');

  // Seconds until a node would finish this job: its running VMAF jobs (their ETA, else the work left of one just started or
  // waiting for the GPU lock), then its waiting ones, then this one.
  const secondsFor = (n, waitingJobs, { rate, tenBitFactor }) => {
    const factor = tenBitFactor || bitDepthFactor;
    const secondsLeft = (w) => {
      const eta = etaSeconds(w.ETA);
      if (eta > 0) return eta;
      const done = Math.min(Math.max(Number(w.percentage) || 0, 0), 100) / 100;
      const tenBit = /10.?bit/i.test(String(w.status || ''));
      return (workOf(files.get(jobOf(w)), factor, tenBit) * (1 - done)) / rate;
    };
    return scoring(n).reduce((sum, w) => sum + secondsLeft(w), 0)
      + waitingJobs.reduce((sum, q) => sum + workOf(q.file, factor) / rate, 0)
      + workOf(file, factor) / rate;
  };
  const gpuSeconds = secondsFor(gpu.node, gpuWaiting, gpuRate);
  notes.push(`${gpu.name} would finish this job in ${Math.round(gpuSeconds)} s`);

  let best = null;
  open.forEach((c) => {
    const rate = rates.get(c.key);
    if (!rate) { notes.push(`${c.name}: no VMAF rate entered, left out of the comparison`); return; }
    const seconds = secondsFor(c.node, waitingScores(c.key), rate);
    notes.push(`${c.name} would finish this job in ${Math.round(seconds)} s`);
    if (best === null || seconds < best.seconds) best = { c, seconds };
  });
  if (best !== null && best.seconds < gpuSeconds) return cpuPick(best.c, 'it finishes this job first');
  return gpuOrQueue('the GPU node finishes this job first');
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
  const log = (m) => args.jobLog(`Route VMAF Job: ${m}`);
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
  // No pin: carry on if this worker can score, otherwise let Tdarr place the job.
  const noPin = (why) => (args.workerType === 'transcodegpu' && myTags.includes('vmaf')
    ? stay(why)
    : requeue('requireGPU,vmaf', why));

  try {
    const number = (name, fallback, min) => {
      const raw = String(args.inputs[name] === undefined || args.inputs[name] === null ? '' : args.inputs[name]).trim();
      const value = Number(raw);
      if (raw !== '' && Number.isFinite(value) && value >= min) return value;
      log(`input ${name} "${raw}" is not a number of at least ${min}, using ${fallback}`);
      return fallback;
    };
    const server = String(args.inputs.serverUrl || '').trim().replace(/\/+$/, '');
    const gpuNode = String(args.inputs.gpuNode || '').trim();
    const cpuNodes = String(args.inputs.cpuNodes || '').split(/[,;\r\n]+/).map((s) => s.trim()).filter((s) => s !== '');
    const queueDepth = number('queueDepth', 5, 0);
    const cpuQueueDepth = number('cpuQueueDepth', 1, 0);
    const silentSeconds = number('silentSeconds', 120, 1);
    const timeoutMs = number('timeoutSeconds', 5, 0.1) * 1000;
    const rates = parseRates(args.inputs.vmafRates, log);

    const bitDepthFactor = number('bitDepthFactor', 1.6, 0.01);
    const mine = framesOf(args.inputFileObj) ? args.inputFileObj : args.originalLibraryFile;
    log(`this job: ${framesOf(mine) || 'unknown'} frames, ${isTenBit(mine) ? '10-bit' : '8-bit'}, `
      + `${Math.round(workOf(mine, 1))} frames at 1080p size; now on ${here || '(unknown node)'} (${args.workerType || 'unknown worker'})`);

    const [nodes, staged] = await Promise.all([
      requestJson(`${server}/api/v2/get-nodes`, undefined, timeoutMs),
      requestJson(`${server}/api/v2/cruddb`, { data: { collection: 'StagedJSONDB', mode: 'getAll' } }, timeoutMs),
    ]);
    const list = readNodes(nodes.body);
    log(`server answered: get-nodes HTTP ${nodes.status}, ${list.length} nodes, ${nodes.ms} ms; `
      + `staged jobs HTTP ${staged.status}, ${staged.ms} ms`);

    const { pick, notes } = chooseVmafNode({
      nodes: list,
      queued: readQueued(staged.body),
      files: stagedFileByJob(staged.body),
      rates,
      file: mine,
      bitDepthFactor,
      jobId: String((args.job && args.job.jobId) || ''),
      now: nodes.now,
      silentSeconds,
      gpuNode,
      cpuNodes,
      queueDepth,
      cpuQueueDepth,
    });
    notes.forEach(log);
    if (!pick) return noPin('no node is usable');
    log(`pick ${pick.kind === 'queue' ? 'no node' : pick.name}: ${pick.why}`);
    if (pick.kind === 'queue') return requeue('requireGPU,vmaf', 'the job is left unpinned');
    if (lower(pick.name) === lower(here) && args.workerType === 'transcodegpu') return stay('the pick is the node this job is on');
    return requeue(`requireGPU,vmaf,${pick.tag}`, `pick ${pick.name}`);
  } catch (error) {
    return noPin(`routing failed (${error && error.message ? error.message : error})`);
  }
};

module.exports = {
  details, plugin, parseRates, etaSeconds, framesOf, isTenBit, workOf, readNodes, readQueued, stagedFileByJob, chooseVmafNode,
};
