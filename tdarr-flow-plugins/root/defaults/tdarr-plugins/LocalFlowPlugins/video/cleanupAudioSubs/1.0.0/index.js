/**
 * Clean Up Audio+Subs Cache — Local Flow Plugin
 *
 * Deletes this job's audio+subs file (the one Split Streams (ffmpeg) wrote into the remux cache and mkvmerge Execute
 * combined back in). It belongs after Replace Original File, at the very end of the Muxer. Until 0.27.0 a runCli node
 * deleted the file right after the combine, before the health check; a second worker running the same job then found
 * no file and sent the job to Require Review (job pWK9dQK, 2026-12-09).
 *
 * Which file: the Flow Variable user.audioSubsFile (set by Split Streams since 0.27.0), else
 * <cache directory>/<original file name>-audiosubs.mkv, the name used before.
 *
 * Before deleting the file it writes a note next to it, <audio+subs file>.done, with the job id, the replaced file and
 * the time. If a second run of this job reaches the combine afterwards, mkvmerge Execute finds the note instead of the
 * file and ends that run on its output 2, instead of failing.
 *
 * Leftovers: audio+subs files, partial files and notes in the cache directory that have not changed for longer than
 * Keep Days are deleted too (files of jobs that failed or were sent to review, which never reach this step, and old
 * notes). Only names ending in -audiosubs.mkv, -audiosubs.partial.mkv or -audiosubs.mkv.done are touched.
 *
 * Dropped jobs: a job that was requeued, cancelled or abandoned never reaches a cleanup step, so its work folder and
 * audio+subs file stay. This step also deletes those of every job the Tdarr server no longer has: not on any worker and
 * not in the staged collection (which holds queued jobs and jobs waiting at Require Review). It looks in the directory
 * that holds this job's work folder (folders named tdarr-workDir*-<job id>) and in the audio+subs cache. Nothing is
 * deleted unless the server answers both questions and its answer includes this job. Anything changed in the last 10
 * minutes is left for a later run. .done notes are left to Keep Days. An empty Server Address turns this off.
 *
 * This runs after the library file was replaced, so it never fails the job: every problem is only logged.
 */

const details = () => ({
  name: 'Clean Up Audio+Subs Cache',
  description: 'After Replace Original File: deletes this job\'s audio+subs file from the remux cache (leaving a note '
    + 'that tells a second run of the job it is already done), the work folders and audio+subs files of jobs Tdarr no '
    + 'longer has, and cache leftovers older than Keep Days. Never fails the job.',
  style: { borderColor: '#6efefc' },
  tags: 'video',
  isStartPlugin: false,
  pType: '',
  requiresVersion: '2.11.01',
  sidebarPosition: -1,
  icon: '',
  inputs: [
    {
      label: 'Audio+Subs Cache Directory',
      name: 'audioSubsDir',
      type: 'string',
      defaultValue: '/temp/.tdarr-remux-cache',
      inputUI: { type: 'text' },
      tooltip: 'The directory Split Streams writes to. Used for the leftover cleanup, and for the file name of a job '
        + 'split before 0.27.0 (<this directory>/<original file name without extension>-audiosubs.mkv).',
    },
    {
      label: 'Keep Days',
      name: 'keepDays',
      type: 'number',
      defaultValue: '14',
      inputUI: { type: 'text' },
      tooltip: 'Leftover audio+subs files and notes in the cache directory that have not changed for longer than this '
        + 'are deleted. 0 turns the leftover cleanup off.',
    },
    {
      label: 'Server address',
      name: 'serverUrl',
      type: 'string',
      defaultValue: 'http://naples.lan:8266',
      inputUI: { type: 'text' },
      tooltip: 'The Tdarr server, asked which jobs it still has. Work folders and audio+subs files of any other job '
        + 'are deleted. Empty turns this off.',
    },
  ],
  outputs: [
    { number: 1, tooltip: 'Continue to next plugin (the working file is not changed)' },
  ],
});

const LEFTOVER = /-audiosubs(\.partial)?\.mkv(\.done)?$/;

// Deletes the leftovers in dir older than keepDays; returns the names deleted. Never throws.
const pruneLeftovers = (fs, path, dir, keepDays, now, keep) => {
  const removed = [];
  const days = Number(keepDays);
  if (!(days > 0)) return removed;
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    return removed;
  }
  const limit = now - days * 24 * 3600 * 1000;
  names.forEach((name) => {
    if (!LEFTOVER.test(name)) return;
    const f = path.join(dir, name);
    if (keep.includes(f)) return;
    try {
      const st = fs.lstatSync(f);
      if (st.isFile() && st.mtimeMs < limit) {
        fs.unlinkSync(f);
        removed.push(name);
      }
    } catch (e) {
      // gone already, or not ours to delete
    }
  });
  return removed;
};

const WORKDIR = /^tdarr-workDir\d*-([A-Za-z0-9_-]+)$/;
const JOBFILE = /-audiosubs(\.partial)?\.mkv$/;
const QUIET_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 15000;

// One JSON request with an overall deadline. Rejects on anything but HTTP 200 with JSON.
const requestJson = (url, body) => new Promise((resolve, reject) => {
  const target = new URL(url);
  const lib = target.protocol === 'https:' ? require('https') : require('http');
  const data = body === undefined ? null : JSON.stringify(body);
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
      if (res.statusCode !== 200) { fail(new Error(`HTTP ${res.statusCode} from ${target.pathname}`)); return; }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        clearTimeout(timer);
        resolve(parsed);
      } catch (e) {
        fail(new Error(`not JSON from ${target.pathname}`));
      }
    });
  });
  timer = setTimeout(() => req.destroy(new Error(`no answer from ${target.pathname} in ${TIMEOUT_MS / 1000} s`)), TIMEOUT_MS);
  req.on('error', fail);
  if (data !== null) req.write(data);
  req.end();
});

// The ids of the jobs the server still has: on a worker of any node, or staged (queued, processing or at review).
const fetchLiveJobIds = async (server) => {
  const base = String(server).replace(/\/+$/, '');
  const [nodes, staged] = await Promise.all([
    requestJson(`${base}/api/v2/get-nodes`),
    requestJson(`${base}/api/v2/cruddb`, { data: { collection: 'StagedJSONDB', mode: 'getAll' } }),
  ]);
  if (!nodes || typeof nodes !== 'object' || !Array.isArray(staged)) throw new Error('the server\'s lists are not in the expected form');
  const ids = new Set();
  const add = (x) => { const id = String(((x || {}).job || {}).jobId || ''); if (id) ids.add(id); };
  Object.values(nodes).forEach((n) => Object.values((n || {}).workers || {}).forEach(add));
  staged.forEach(add);
  return ids;
};

// Size and newest change of a file or folder (symbolic links are not followed).
const measure = (fs, path, target) => {
  const st = fs.lstatSync(target);
  let bytes = st.isDirectory() ? 0 : st.size;
  let newest = st.mtimeMs;
  if (st.isDirectory()) {
    fs.readdirSync(target).forEach((name) => {
      const inner = measure(fs, path, path.join(target, name));
      bytes += inner.bytes;
      newest = Math.max(newest, inner.newest);
    });
  }
  return { bytes, newest };
};

// Deletes the work folders and audio+subs files of jobs the server no longer has. Never throws; problems are logged.
const sweepDropped = async ({ fs, path, workRoot, audioDir, server, jobId, now, log }) => {
  const names = (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      if (e.code !== 'ENOENT') log(`could not read ${dir}: ${e.message}`);
      return [];
    }
  };
  // Listed before the server is asked: whatever is here now belongs to a job that started before the question, so a
  // job that is still going is in the answer.
  const folders = names(workRoot).filter((e) => e.isDirectory() && WORKDIR.test(e.name)).map((e) => e.name);
  const files = names(audioDir).filter((e) => e.isFile() && JOBFILE.test(e.name)).map((e) => e.name);

  let live;
  try {
    live = await fetchLiveJobIds(server);
  } catch (e) {
    log(`dropped jobs not swept: ${e.message}`);
    return;
  }
  if (!jobId || !live.has(jobId)) {
    log(`dropped jobs not swept: the server's lists do not include this job (${jobId || 'no job id'}), so they cannot be relied on`);
    return;
  }

  const gone = folders.filter((name) => !live.has(WORKDIR.exec(name)[1])).map((name) => path.join(workRoot, name));
  const ids = [...live];
  files.filter((name) => !ids.some((id) => name.endsWith(`-${id}-audiosubs.mkv`) || name.endsWith(`-${id}-audiosubs.partial.mkv`)))
    .forEach((name) => gone.push(path.join(audioDir, name)));

  let count = 0;
  let total = 0;
  gone.forEach((target) => {
    try {
      const { bytes, newest } = measure(fs, path, target);
      if (now - newest < QUIET_MS) return;
      fs.rmSync(target, { recursive: true, force: true });
      count += 1;
      total += bytes;
      log(`deleted ${target} (${(bytes / (1024 ** 3)).toFixed(2)} GiB), left by a job Tdarr no longer has`);
    } catch (e) {
      log(`could not delete ${target}: ${e.message}`);
    }
  });
  log(`dropped jobs: ${count} item(s) deleted, ${(total / (1024 ** 3)).toFixed(2)} GiB`);
};

// The directory that holds this job's work folder: the parent of the nearest folder named tdarr-workDir*-<job id>.
const workRootOf = (path, workDir, jobId) => {
  let dir = workDir ? path.resolve(String(workDir)) : '';
  while (dir && dir !== path.dirname(dir)) {
    const m = WORKDIR.exec(path.basename(dir));
    if (m && m[1] === jobId) return path.dirname(dir);
    dir = path.dirname(dir);
  }
  return '';
};

const plugin = async (args) => {
  const lib = require('../../../../../methods/lib')();
  args.inputs = lib.loadDefaultValues(args.inputs, details);
  const fs = require('fs');
  const path = require('path');
  const os = require('os');

  const log = (m) => args.jobLog(`Clean Up Audio+Subs Cache: ${m}`);
  const dir = String(args.inputs.audioSubsDir || '/temp/.tdarr-remux-cache');
  const user = (args.variables && args.variables.user) || {};
  const nameBase = (args.originalLibraryFile && args.originalLibraryFile.fileNameWithoutExtension) || '';
  let file = '';
  if (user.audioSubsFile) file = String(user.audioSubsFile);
  else if (nameBase) file = path.join(dir, `${nameBase}-audiosubs.mkv`);

  const keep = [];
  if (!file) {
    log('no audio+subs file known for this job (no Flow Variable audioSubsFile, no original file name)');
  } else {
    const note = `${file}.done`;
    keep.push(note);
    try {
      fs.writeFileSync(note, JSON.stringify({
        jobId: String((args.job && args.job.jobId) || ''),
        file: (args.inputFileObj && args.inputFileObj._id) || '',
        by: os.hostname(),
        at: new Date().toISOString(),
      }));
    } catch (e) {
      log(`could not write ${note}: ${e.message}`);
    }
    try {
      fs.unlinkSync(file);
      log(`deleted ${file}`);
    } catch (e) {
      log(e.code === 'ENOENT' ? `${file} was already gone` : `could not delete ${file}: ${e.message}`);
    }
  }

  const removed = pruneLeftovers(fs, path, dir, args.inputs.keepDays, Date.now(), keep);
  if (removed.length > 0) {
    log(`deleted ${removed.length} leftover(s) older than ${args.inputs.keepDays} days: ${removed.slice(0, 20).join(', ')}`
      + `${removed.length > 20 ? ', ...' : ''}`);
  }

  const server = String(args.inputs.serverUrl || '').trim();
  if (server) {
    const jobId = String((args.job && args.job.jobId) || '');
    const workRoot = workRootOf(path, args.workDir, jobId);
    if (!workRoot) log(`dropped jobs not swept: the work folder "${args.workDir || ''}" is not named for job ${jobId || '(no id)'}`);
    else await sweepDropped({ fs, path, workRoot, audioDir: path.resolve(dir), server, jobId, now: Date.now(), log });
  }

  return { outputFileObj: args.inputFileObj, outputNumber: 1, variables: args.variables };
};

module.exports = { details, plugin, pruneLeftovers, LEFTOVER, sweepDropped, workRootOf };
