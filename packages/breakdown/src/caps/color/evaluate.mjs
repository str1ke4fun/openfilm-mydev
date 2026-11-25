// `evaluate`: ΔE00 metrics for a given tree (or the derived one). Also exports
// crossTransfer, used by RES-008-style blind-transfer experiments.
import { LookTreeSchema } from '../../schema/look.mjs';
import { evaluateFrames } from './common.mjs';
import { makeRecord } from '../record.mjs';

/**
 * @param {import('../../providers/types.mjs').CapabilityContext} ctx
 * @returns {import('../../schema/look.mjs').LookTree}
 */
function treeOf(ctx) {
  const tree = ctx.params.tree ?? ctx.derived.get('color.tree');
  if (!tree) throw new Error('evaluate needs params.tree or a prior fitTree run');
  return /** @type {import('../../schema/look.mjs').LookTree} */ (LookTreeSchema.parse(tree));
}

export const evaluateCapability = {
  id: 'evaluate',
  version: 1,
  inputs: ['frame', 'look-tree'],
  outputs: ['delta-e'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('model'),
  failureModes: ['missing-tree', 'train-eval-overlap'],
  deps: ['fitTree'],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const frames = await ctx.sampleFrames();
    const tree = treeOf(ctx);
    const m = evaluateFrames(frames, tree, ctx.evaluator, {
      stride: Number(ctx.params.stride ?? 1),
      maxFrames: Number(ctx.params.maxFrames ?? 120),
    });
    return [makeRecord(ctx, { cap: evaluateCapability, confidence: 'model', m })];
  },
};

/**
 * Apply a source tree to a target clip and report reconstruction error. This is
 * the blind cross-transfer metric from RES-008; no fitting on the target.
 * @param {import('../../providers/types.mjs').Frame[]} targetFrames
 * @param {import('../../schema/look.mjs').LookTree} sourceTree
 * @param {import('../../providers/types.mjs').Evaluator} evaluator
 * @param {{ stride?: number, maxFrames?: number }} [opts]
 */
export function crossTransfer(targetFrames, sourceTree, evaluator, opts = {}) {
  return evaluateFrames(targetFrames, sourceTree, evaluator, opts);
}
