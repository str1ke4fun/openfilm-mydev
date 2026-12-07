// `events`: declared, not implemented. Without the AudioSet model the honest
// answer is `unsupported`; an empty label list would read as "measured, silent".
import { makeRecord } from '../record.mjs';

export const eventsCapability = {
  id: 'events',
  version: 1,
  inputs: ['pcm'],
  outputs: ['event-labels'],
  cost: /** @type {const} */ ('L'),
  confidenceCap: /** @type {const} */ ('hypothesis'),
  failureModes: ['model-missing', 'out-of-domain'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    return [
      makeRecord(ctx, {
        cap: eventsCapability,
        confidence: 'unsupported',
        m: { events: [] },
        warnings: ['events-model-missing'],
      }),
    ];
  },
};
