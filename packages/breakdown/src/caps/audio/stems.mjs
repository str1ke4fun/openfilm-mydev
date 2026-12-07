// `stems`: declared, not implemented. Without the Demucs model the honest
// answer is `unsupported`; an empty stem map would read as "measured, none".
import { makeRecord } from '../record.mjs';

export const stemsCapability = {
  id: 'stems',
  version: 1,
  inputs: ['pcm'],
  outputs: ['stem-activity'],
  cost: /** @type {const} */ ('L'),
  confidenceCap: /** @type {const} */ ('hypothesis'),
  failureModes: ['model-missing', 'out-of-domain'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    return [
      makeRecord(ctx, {
        cap: stemsCapability,
        confidence: 'unsupported',
        m: { stems: {} },
        warnings: ['stems-model-missing'],
      }),
    ];
  },
};
