// `annotate`: semantic readout of a tree (white/black point, gray L, band tints,
// local chroma gains, mix leak). Derived, never stored in `ops`.
import { LookTreeSchema } from '../../schema/look.mjs';
import { makeRecord } from '../record.mjs';

export const annotateCapability = {
  id: 'annotate',
  version: 1,
  inputs: ['look-tree'],
  outputs: ['semantics'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('model'),
  failureModes: ['missing-tree'],
  deps: ['fitTree'],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const raw = ctx.params.tree ?? ctx.derived.get('color.tree');
    if (!raw) throw new Error('annotate needs params.tree or a prior fitTree run');
    const tree = LookTreeSchema.parse(raw);
    const semantics = ctx.evaluator.annotate(/** @type {import('../../schema/look.mjs').LookTree} */ (tree));
    return [makeRecord(ctx, { cap: annotateCapability, confidence: 'model', m: semantics })];
  },
};
