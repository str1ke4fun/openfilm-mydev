// `anchor`: canonical-neutral-v1 parameters. A first-class evidence record; the
// tree embeds it, but it is also useful on its own (anchor-only baseline).
import { buildAnchor } from './common.mjs';
import { makeRecord } from '../record.mjs';

export const anchorCapability = {
  id: 'anchor',
  version: 1,
  inputs: ['frame'],
  outputs: ['anchor'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('model'),
  failureModes: ['no-midtones', 'flat-luma'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const frames = await ctx.sampleFrames();
    const anchor = buildAnchor(frames, { stride: Number(ctx.params.stride ?? 2) });
    ctx.derived.set('color.anchor', anchor);
    const block = {
      id: /** @type {const} */ ('canonical-neutral-v1'),
      version: /** @type {const} */ (1),
      params: anchor,
    };
    return [
      makeRecord(ctx, {
        cap: anchorCapability,
        confidence: 'model',
        md: { anchor: block },
        m: anchor.measured,
      }),
    ];
  },
};
