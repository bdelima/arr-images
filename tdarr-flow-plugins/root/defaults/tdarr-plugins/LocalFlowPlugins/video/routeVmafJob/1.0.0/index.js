/**
 * Route VMAF Job — Local Flow Plugin
 *
 * Decides where a VMAF score runs and records it for a Tags: Worker Type node placed right after it (Required Transcode Worker
 * Type CPUorGPU, Required Node Tags {{{args.variables.user.routeNodeTags}}}), which does the requeue. Every requeue names a
 * node: the job is never left unpinned, because an unpinned requireGPU,vmaf is met by any node tagged vmaf, so a job already
 * on a CPU node simply stayed there and scored on its CPU.
 *
 * The rules:
 * 1. The GPU node (naples-nvidia) is the default. Its VMAF jobs = its workers whose step name mentions VMAF + the jobs waiting
 *    for it (by name, or tagged vmaf with no node name). Below the queue depth (5): the job goes to the GPU node.
 * 2. When the GPU queue is full, a job that is at most 1920x1080 and 8-bit may go to a CPU node (drakebay-gpu, ojochal-gpu, in
 *    that order) that has NO VMAF job: none running (a worker whose step name mentions VMAF) and none waiting for it by name,
 *    and a free GPU worker (or the job is already on one of its GPU workers). 4K (anything above 1920x1080) and 10-bit jobs
 *    never go to a CPU node.
 * 3. Anything else - no CPU node qualifies, the job is 4K or 10-bit, the server does not answer in time, any error - queues
 *    the job for the GPU node by name (requireGPU,vmaf,<GPU node>): it waits there for a free GPU worker.
 * When the pick is the node and GPU worker the job is already on, it carries on without a requeue.
 *
 * The count is read from the server at one moment, so two jobs routed at the same time could both see a CPU node as empty.
 * So a CPU pick must also claim the node's reservation: the directory <reservation dir>/<node> (default
 * /temp/.tdarr-routing/vmaf-cpu, on the cache mount every node shares), made with mkdir, which only one caller can do. A job
 * that cannot claim it does not go to that node. The reservation names its job (owner.json) and is removed by Run VMAF when
 * the CPU score ends. A reservation whose job the server no longer lists (not running, not staged) for 5 minutes, or that is
 * older than 6 hours, is taken over: renamed away first (a rename only one caller can do), and only if it still names the same
 * job. Before routing, a job drops any reservation it holds itself. Run VMAF also scores on the CPU under a per-node lock file,
 * so a CPU node never runs two VMAF scores at once even if a reservation were lost.
 *
 * Output 1: always. This plugin never fails the flow. The counts and the pick are written to the job log.
 */

const details = () => ({
  name: 'Route VMAF Job',
  description: 'Sends a VMAF score to the CUDA node, or - only when its queue is full - a 1080p 8-bit job to a CPU node '
    + 'that has no VMAF job. Everything else waits for the CUDA node. Use before a Tags: Worker Type node. Never fails the flow.',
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
      tooltip: 'VMAF jobs running plus waiting on the GPU node before a CPU node may take a 1080p 8-bit job.',
    },
    {
      label: 'CPU nodes in order',
      name: 'cpuNodes',
      type: 'string',
      defaultValue: 'drakebay-gpu, ojochal-gpu',
      inputUI: { type: 'text' },
      tooltip: 'Tried in this order, for 1080p 8-bit jobs only, one VMAF job per node. Each must carry the tags vmaf and its own name.',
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
      label: 'Reservation directory',
      name: 'reservationDir',
      type: 'string',
      defaultValue: '/temp/.tdarr-routing/vmaf-cpu',
      inputUI: { type: 'text' },
      tooltip: 'On a mount every node shares (the Tdarr cache). A CPU node takes a job only after the job claims <this>/<node> '
        + 'with mkdir. Run VMAF must be given the same directory. Empty: no reservation (two jobs routed at once can both take a node).',
    },
    {
      label: 'Request timeout seconds',
      name: 'timeoutSeconds',
      type: 'number',
      defaultValue: '15',
      inputUI: { type: 'text' },
      tooltip: 'How long to wait for each answer from the server. No answer in time: the job is queued for the GPU node.',
    },
  ],
  outputs: [
    { number: 1, tooltip: 'Continue to next plugin' },
  ],
});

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

// At most 1920x1080 and 8-bit: the only jobs a CPU node may score.
const isCpuEligible = (fileObj) => {
  const streams = (fileObj && fileObj.ffProbeData && fileObj.ffProbeData.streams) || [];
  const stream = streams.find((s) => s && s.codec_type === 'video'
    && !(s.disposition && Number(s.disposition.attached_pic) === 1)) || {};
  const width = Number(stream.width) || 0;
  const height = Number(stream.height) || 0;
  if (width <= 0 || height <= 0) return { ok: false, why: 'its size is unknown' };
  if (width > 1920 || height > 1080) return { ok: false, why: `it is ${width}x${height}, above 1920x1080` };
  if (isTenBit(fileObj)) return { ok: false, why: 'it is 10-bit' };
  return { ok: true, why: `it is ${width}x${height} 8-bit` };
};

/**
 * The decision, with no I/O. Returns { pick, notes }: pick is { kind: 'gpu' | 'cpu', name, tag, why }, or null when the GPU
 * node is not set (the caller then queues for the GPU node name anyway).
 */
const chooseVmafNode = ({
  nodes, queued, file, jobId, here, workerType, now, silentSeconds, gpuNode, cpuNodes, queueDepth, exclude = new Map(),
}) => {
  const notes = [];
  const byName = new Map(nodes.map((n) => [lower(n.name), n]));
  const jobOf = (w) => String((w.job || {}).jobId || '');
  const others = (n) => n.workers.filter((w) => jobOf(w) !== jobId);
  const scoring = (n) => others(n).filter((w) => /vmaf/i.test(String(w.status || '')));
  const waitingFor = (key) => queued.filter((q) => q.jobId !== jobId && q.tags.includes(key));
  const gpuKey = lower(gpuNode);
  const toGpu = (why) => ({ pick: { kind: 'gpu', name: gpuNode, tag: (byName.get(gpuKey) || { tags: [] }).tags.find((t) => lower(t) === gpuKey) || gpuNode, why }, notes });

  // The GPU queue: VMAF jobs running on the GPU node, waiting for it by name, or waiting tagged vmaf with no node named.
  const gpu = byName.get(gpuKey);
  const cpuKeys = cpuNodes.map(lower);
  const gpuWaiting = queued.filter((q) => q.jobId !== jobId && q.tags.includes('vmaf')
    && (q.tags.includes(gpuKey) || !q.tags.some((t) => byName.has(t) || cpuKeys.includes(t))));
  const onGpu = (gpu ? scoring(gpu).length : 0) + gpuWaiting.length;
  notes.push(`${gpuNode}: ${gpu ? scoring(gpu).length : 0} VMAF job(s) running, ${gpuWaiting.length} waiting, queue depth ${queueDepth}`
    + (gpu ? '' : ' (not registered with the server)'));
  if (onGpu < queueDepth) return toGpu('the GPU queue has room');

  const eligible = isCpuEligible(file);
  if (!eligible.ok) return toGpu(`the GPU queue is full, but ${eligible.why}, so it never goes to a CPU node`);

  for (const name of cpuNodes) {
    const key = lower(name);
    const n = byName.get(key);
    const skip = (why) => notes.push(`skipped ${name}: ${why}`);
    if (exclude.has(key)) { skip(exclude.get(key)); continue; }
    if (!n) { skip('not registered with the server'); continue; }
    const tags = n.tags.map(lower);
    if (!tags.includes('vmaf')) { skip('does not carry the tag vmaf'); continue; }
    if (!tags.includes(key)) { skip('does not carry its own name as a tag'); continue; }
    if (n.paused) { skip('paused'); continue; }
    const silent = (now - n.lastSeen) / 1000;
    if (silent > silentSeconds) { skip(`not seen for ${Math.round(silent)} s`); continue; }
    const running = scoring(n).length;
    const waiting = waitingFor(key).filter((q) => q.tags.includes('vmaf')).length;
    if (running + waiting > 0) { skip(`already has a VMAF job (${running} running, ${waiting} waiting)`); continue; }
    const isHere = key === lower(here) && workerType === 'transcodegpu';
    const busyGpu = others(n).filter((w) => w.workerType === 'transcodegpu').length;
    const pinned = waitingFor(key).filter((q) => q.tags.some((t) => t.startsWith('requiregpu'))).length;
    const free = n.gpuLimit - busyGpu - pinned;
    if (!isHere && free <= 0) { skip(`no free GPU worker (limit ${n.gpuLimit}, busy ${busyGpu}, waiting for it ${pinned})`); continue; }
    notes.push(`${name}: no VMAF job, ${isHere ? 'the job is already on one of its GPU workers' : `free GPU workers ${free}`}`);
    return { pick: { kind: 'cpu', name: n.name, tag: n.tags.find((t) => lower(t) === key), why: `the GPU queue is full and ${eligible.why}` }, notes };
  }
  return toGpu('the GPU queue is full and no CPU node is free');
};

const GRACE_MS = 5 * 60 * 1000; // a reservation whose job the server does not list is kept this long (the server may lag)
const MAX_AGE_MS = 6 * 60 * 60 * 1000; // a reservation older than this is taken over whatever its job is doing

// The job ids the server knows: running on a worker of any node, or staged (queued or processing).
const liveJobIds = (nodes, staged) => {
  const ids = new Set();
  nodes.forEach((n) => n.workers.forEach((w) => { const id = String((w.job || {}).jobId || ''); if (id) ids.add(id); }));
  (Array.isArray(staged) ? staged : []).forEach((r) => { const id = String(((r || {}).job || {}).jobId || ''); if (id) ids.add(id); });
  return ids;
};

/**
 * Reservations of CPU nodes, one directory per node under dir. fs and path are passed in so the tests can use a temp dir.
 * claim(node) -> { ok, why }; dropMine(jobId) removes every reservation that names jobId.
 */
const reservations = ({ fs, path, dir, jobId, file, here, now, live, log }) => {
  const nodeDir = (node) => path.join(dir, lower(node));
  const readOwner = (d) => { try { return JSON.parse(fs.readFileSync(path.join(d, 'owner.json'), 'utf8')); } catch (e) { return null; } };
  const writeOwner = (d) => fs.writeFileSync(path.join(d, 'owner.json'),
    JSON.stringify({ jobId, file: String(file || ''), node: path.basename(d), by: here, created: now }));
  // Renames d away (only one caller can) and removes it, but only if it still names the owner that was judged stale.
  const takeOver = (d, owner) => {
    const aside = `${d}.stale-${jobId}-${now}`;
    try { fs.renameSync(d, aside); } catch (e) { return false; }
    const moved = readOwner(aside);
    const same = (moved === null && owner === null)
      || (moved && owner && String(moved.jobId) === String(owner.jobId) && Number(moved.created) === Number(owner.created));
    if (!same) {
      // it was claimed again in the meantime: put it back if the name is still free
      try { fs.renameSync(aside, d); } catch (e) { log(`a fresh reservation for ${path.basename(d)} was moved aside by mistake and could not be put back`); }
      return false;
    }
    try { fs.rmSync(aside, { recursive: true, force: true }); } catch (e) { /* removed later */ }
    return true;
  };
  const claim = (node) => {
    const d = nodeDir(node);
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { return { ok: false, why: `cannot create ${dir}: ${e.code || e.message}` }; }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        fs.mkdirSync(d);
        writeOwner(d);
        return { ok: true, why: `claimed ${d}` };
      } catch (e) {
        if (e.code !== 'EEXIST') return { ok: false, why: `cannot claim ${d}: ${e.code || e.message}` };
      }
      const owner = readOwner(d);
      if (owner && String(owner.jobId) === jobId) { writeOwner(d); return { ok: true, why: `${d} is already held by this job` }; }
      let age;
      if (owner) age = now - Number(owner.created);
      else { try { age = Date.now() - fs.statSync(d).mtimeMs; } catch (e) { age = 0; } }
      const isLive = owner ? live.has(String(owner.jobId)) : true;
      const held = owner ? `held by job ${owner.jobId} from ${owner.by || '?'}, ${Math.round(age / 60000)} min old, `
        + `${isLive ? 'still running or queued' : 'not listed by the server'}` : 'held (its owner file is not written yet)';
      const stale = (owner ? !isLive && age > GRACE_MS : age > GRACE_MS) || age > MAX_AGE_MS;
      if (!stale || attempt > 0) return { ok: false, why: `reserved: ${held}` };
      if (!takeOver(d, owner)) return { ok: false, why: `reserved: ${held}; another job took it over first` };
      log(`took over the stale reservation of ${node} (${held})`);
    }
    return { ok: false, why: 'reserved' };
  };
  const dropMine = () => {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { return; }
    names.filter((n) => !n.includes('.stale-')).forEach((n) => {
      const d = path.join(dir, n);
      const owner = readOwner(d);
      if (owner && String(owner.jobId) === jobId && takeOver(d, owner)) log(`dropped this job's earlier reservation of ${n}`);
    });
  };
  return { claim, dropMine };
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
  const gpuNode = String(args.inputs.gpuNode || '').trim() || 'naples-nvidia';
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
  const sendTo = (name, tag, why) => (lower(name) === lower(here) && args.workerType === 'transcodegpu'
    ? stay(`${why}; the pick is the node this job is on`)
    : requeue(`requireGPU,vmaf,${tag || name}`, `${why}; pick ${name}`));

  try {
    const number = (name, fallback, min) => {
      const raw = String(args.inputs[name] === undefined || args.inputs[name] === null ? '' : args.inputs[name]).trim();
      const value = Number(raw);
      if (raw !== '' && Number.isFinite(value) && value >= min) return value;
      log(`input ${name} "${raw}" is not a number of at least ${min}, using ${fallback}`);
      return fallback;
    };
    const server = String(args.inputs.serverUrl || '').trim().replace(/\/+$/, '');
    const cpuNodes = String(args.inputs.cpuNodes || '').split(/[,;\r\n]+/).map((s) => s.trim()).filter((s) => s !== '');
    const queueDepth = number('queueDepth', 5, 0);
    const silentSeconds = number('silentSeconds', 120, 1);
    const timeoutMs = number('timeoutSeconds', 15, 0.1) * 1000;

    const mine = framesOf(args.inputFileObj) ? args.inputFileObj : args.originalLibraryFile;
    log(`this job: ${framesOf(mine) || 'unknown'} frames, ${isTenBit(mine) ? '10-bit' : '8-bit'}; `
      + `now on ${here || '(unknown node)'} (${args.workerType || 'unknown worker'})`);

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
    const resDir = String(args.inputs.reservationDir === undefined || args.inputs.reservationDir === null ? '' : args.inputs.reservationDir).trim();
    const res = resDir === '' ? null : reservations({
      fs: require('fs'), path: require('path'), dir: resDir, jobId, file: mine && (mine._id || mine.file), here,
      now: nodes.now, live: liveJobIds(list, staged.body), log,
    });
    if (res) res.dropMine();
    const exclude = new Map();
    for (;;) {
      const { pick, notes } = chooseVmafNode({
        nodes: list,
        queued: readQueued(staged.body),
        file: mine,
        jobId,
        here,
        workerType: args.workerType,
        now: nodes.now,
        silentSeconds,
        gpuNode,
        cpuNodes,
        queueDepth,
        exclude,
      });
      if (pick.kind === 'cpu' && res) {
        const got = res.claim(pick.name);
        if (!got.ok) { exclude.set(lower(pick.name), got.why); continue; }
        notes.push(`${pick.name}: ${got.why}`);
      }
      notes.forEach(log);
      log(`pick ${pick.name}: ${pick.why}`);
      return sendTo(pick.name, pick.tag, pick.kind === 'cpu' ? 'CPU overflow' : 'GPU node');
    }
  } catch (error) {
    return sendTo(gpuNode, gpuNode, `routing failed (${error && error.message ? error.message : error}), so the job waits for the GPU node`);
  }
};

module.exports = {
  details, plugin, framesOf, isTenBit, readNodes, readQueued, isCpuEligible, chooseVmafNode, liveJobIds, reservations,
  queueStateLines, describeJobState,
};
