/**
 * Set VMAF Reference — Local Flow Plugin
 *
 * Sets the Flow Variable user.vmafReference, for Run VMAF's "Reference file" input:
 * {{{args.variables.user.vmafReference}}}
 *
 *   user.denoise is 'true'  the denoised reference Add Denoise wrote next to the video-only source
 *                           (<name>-denoised-ref.mkv). If it is missing or shorter than the source, the job fails: Run VMAF
 *                           would otherwise fall back to another file and give a meaningless score.
 *   otherwise               the video-only source (user.videoOnlySource)
 *
 * Place it on the VMAF node, before Run VMAF. The path is worked out here, from the video-only source as this node sees it.
 *
 * Output 1: always.
 */

const details = () => ({
  name: 'Set VMAF Reference',
  description: 'Sets the file Run VMAF scores against: the denoised reference for denoised encodes, else the video-only '
    + 'source. Fails the job if a denoised reference is missing.',
  style: { borderColor: '#6efefc' },
  tags: 'video',
  isStartPlugin: false,
  pType: '',
  requiresVersion: '2.11.01',
  sidebarPosition: -1,
  icon: '',
  inputs: [],
  outputs: [{ number: 1, tooltip: 'Continue to next plugin' }],
});

const plugin = async (args) => {
  // one naming rule and one completeness check, shared with the plugin that writes the file
  const { referencePathFor, ffprobeFor, videoSecondsOf } = require('../../addDenoise/1.0.0/index');
  if (!args.variables.user) args.variables.user = {};
  const user = args.variables.user;
  const source = String(user.videoOnlySource || '').trim();
  if (source === '') {
    throw new Error('Set VMAF Reference: the Flow Variable videoOnlySource is not set');
  }

  let reference = source;
  if (String(user.denoise) === 'true') {
    reference = referencePathFor(source);
    const ffprobe = ffprobeFor(args.ffmpegPath);
    const have = await videoSecondsOf(ffprobe, reference);
    const need = await videoSecondsOf(ffprobe, source);
    if (!(have > 0) || have < need - 1) {
      throw new Error(`Set VMAF Reference: this file was encoded with denoising and its reference is `
        + `${have > 0 ? `only ${have} s of ${need} s` : 'missing'}: ${reference}`);
    }
  }
  user.vmafReference = reference;
  args.jobLog(`Set VMAF Reference: ${reference}`);
  return { outputFileObj: args.inputFileObj, outputNumber: 1, variables: args.variables };
};

module.exports = { details, plugin };
