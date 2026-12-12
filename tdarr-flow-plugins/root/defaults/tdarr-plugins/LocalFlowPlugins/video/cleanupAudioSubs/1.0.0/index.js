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
 * This runs after the library file was replaced, so it never fails the job: every problem is only logged.
 */

const details = () => ({
  name: 'Clean Up Audio+Subs Cache',
  description: 'After Replace Original File: deletes this job\'s audio+subs file from the remux cache (leaving a note '
    + 'that tells a second run of the job it is already done), and deletes cache leftovers older than Keep Days. '
    + 'Never fails the job.',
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

  return { outputFileObj: args.inputFileObj, outputNumber: 1, variables: args.variables };
};

module.exports = { details, plugin, pruneLeftovers, LEFTOVER };
