"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

/**
 * Clean Up Failed Job Files
 *
 * For the failure path, after On Flow Error -> Require Review. A job that fails never reaches the Muxer's Clean Up
 * Audio+Subs Cache, and Tdarr keeps the work folder of a job sent to review, so its video-only copy, encodes and
 * denoise reference stay in the cache.
 *
 * Deletes, for this job only:
 *   - every file in the job's work folder (args.workDir, named tdarr-workDir*-<job id>) and the sub-folders that
 *     leaves empty. Keep Awake's *.lease files are left alone, and so is any other tdarr-workDir* folder inside it.
 *   - this job's audio+subs file and partial file (names ending -<job id>-audiosubs[.partial].mkv)
 *
 * The working file it hands on is the original library file, so nothing points at a deleted file. It writes no .done
 * note, because nothing was combined. It never fails the job: every problem is only logged.
 */

const details = () => ({
  name: 'Clean Up Failed Job Files',
  description: 'For the failure path (after Require Review): deletes this job\'s files in its work folder and its '
    + 'audio+subs file in the remux cache. The original library file is not touched. Never fails the job.',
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
      tooltip: 'The directory Split Streams writes to. Only this job\'s files in it are deleted.',
    },
  ],
  outputs: [
    { number: 1, tooltip: 'Continue to next plugin (the working file is now the original library file)' },
  ],
});

const plugin = async (args) => {
  const lib = require('../../../../../methods/lib')();
  args.inputs = lib.loadDefaultValues(args.inputs, details);
  const fs = require('fs');
  const path = require('path');

  const log = (m) => args.jobLog(`Clean Up Failed Job Files: ${m}`);
  const gib = (n) => `${(n / (1024 ** 3)).toFixed(2)} GiB`;
  const jobId = String((args.job && args.job.jobId) || '').replace(/[^A-Za-z0-9_-]/g, '');
  const original = (args.originalLibraryFile && args.originalLibraryFile._id) || '';
  const user = (args.variables && args.variables.user) || {};
  let count = 0;
  let bytes = 0;

  const remove = (file) => {
    if (original && path.resolve(file) === path.resolve(String(original))) return;
    try {
      const st = fs.lstatSync(file);
      fs.unlinkSync(file);
      count += 1;
      bytes += st.size;
      log(`deleted ${file} (${gib(st.size)})`);
    } catch (e) {
      if (e.code !== 'ENOENT') log(`could not delete ${file}: ${e.message}`);
    }
  };

  const list = (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      if (e.code !== 'ENOENT') log(`could not read ${dir}: ${e.message}`);
      return [];
    }
  };

  // Symbolic links are not followed: isDirectory() is false for them, so only the link itself is removed.
  const emptyDir = (dir) => {
    list(dir).forEach((entry) => {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('tdarr-workDir')) return;
        emptyDir(p);
        try {
          fs.rmdirSync(p);
        } catch (e) {
          // not empty
        }
      } else if (!entry.name.endsWith('.lease')) {
        remove(p);
      }
    });
  };

  if (!jobId) {
    log('no job id, so nothing can be told apart as this job\'s: nothing deleted');
  } else {
    const workDir = args.workDir ? path.resolve(String(args.workDir)) : '';
    const name = path.basename(workDir);
    if (name.startsWith('tdarr-workDir') && name.endsWith(`-${jobId}`)) emptyDir(workDir);
    else log(`work folder "${workDir}" is not named for job ${jobId}: left as it is`);

    const dirs = new Set([path.resolve(String(args.inputs.audioSubsDir || '/temp/.tdarr-remux-cache'))]);
    if (user.audioSubsFile) dirs.add(path.resolve(path.dirname(String(user.audioSubsFile))));
    const endings = [`-${jobId}-audiosubs.mkv`, `-${jobId}-audiosubs.partial.mkv`];
    dirs.forEach((dir) => {
      list(dir).forEach((entry) => {
        if (!entry.isDirectory() && endings.some((end) => entry.name.endsWith(end))) remove(path.join(dir, entry.name));
      });
    });
    log(`deleted ${count} file(s), ${gib(bytes)}`);
  }

  return {
    outputFileObj: args.originalLibraryFile || args.inputFileObj,
    outputNumber: 1,
    variables: args.variables,
  };
};

exports.details = details;
exports.plugin = plugin;
