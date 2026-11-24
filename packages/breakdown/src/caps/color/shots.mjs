// `shots`: cut times. Uses the provider's scene detector when available; a
// provider without one yields an `unverified` record, not a fabricated cut list.
import { makeRecord } from '../record.mjs';

export const shotsCapability = {
  id: 'shots',
  version: 1,
  inputs: ['frame'],
  outputs: ['shots'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('exact'),
  failureModes: ['no-scene-provider', 'flash-cut'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const provider = ctx.providers.frame;
    if (!provider?.scenes) {
      return [
        makeRecord(ctx, {
          cap: shotsCapability,
          confidence: 'unverified',
          m: { times: [], count: 0 },
          warnings: ['no-scene-provider'],
        }),
      ];
    }
    const times = await provider.scenes(ctx.source, { threshold: Number(ctx.params.threshold ?? 0.3) });
    return [
      makeRecord(ctx, {
        cap: shotsCapability,
        confidence: 'exact',
        m: { times, count: times.length, threshold: Number(ctx.params.threshold ?? 0.3) },
      }),
    ];
  },
};
