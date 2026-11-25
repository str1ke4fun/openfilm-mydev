// `probeAudio`: container/codec/sample-rate facts via the provider.
import { makeRecord } from '../record.mjs';

export const probeAudioCapability = {
  id: 'probeAudio',
  version: 1,
  inputs: ['probe'],
  outputs: ['tech'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('exact'),
  failureModes: ['missing-metadata', 'variable-frame-rate'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const tech = await ctx.probe();
    return [makeRecord(ctx, { cap: probeAudioCapability, confidence: 'exact', m: { tech } })];
  },
};
