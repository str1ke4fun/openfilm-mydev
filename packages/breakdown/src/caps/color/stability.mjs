// `stability`: split-half (even/odd frames) reconstruction error. A tree whose
// error depends on which frames it was fitted on is not stable enough to reuse.
import { LookTreeSchema } from '../../schema/look.mjs';
import { evaluateFrames, R3 } from './common.mjs';
import { makeRecord } from '../record.mjs';

export const stabilityCapability = {
  id: 'stability',
  version: 1,
  inputs: ['frame', 'look-tree'],
  outputs: ['stability'],
  cost: /** @type {const} */ ('M'),
  confidenceCap: /** @type {const} */ ('model'),
  failureModes: ['missing-tree', 'too-few-frames'],
  deps: ['fitTree'],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const raw = ctx.params.tree ?? ctx.derived.get('color.tree');
    if (!raw) throw new Error('stability needs params.tree or a prior fitTree run');
    const tree = /** @type {import('../../schema/look.mjs').LookTree} */ (LookTreeSchema.parse(raw));
    const frames = await ctx.sampleFrames();
    const opts = { stride: Number(ctx.params.stride ?? 1), maxFrames: Number(ctx.params.maxFrames ?? 120) };
    const even = evaluateFrames(frames, tree, ctx.evaluator, { ...opts, filter: (i) => i % 2 === 0 });
    const odd = evaluateFrames(frames, tree, ctx.evaluator, { ...opts, filter: (i) => i % 2 === 1 });
    return [
      makeRecord(ctx, {
        cap: stabilityCapability,
        confidence: 'model',
        m: {
          evenMeanDE: even.mean,
          oddMeanDE: odd.mean,
          maxDiff: R3(Math.abs(even.mean - odd.mean)),
          frames: frames.length,
        },
        warnings: frames.length < 4 ? ['too-few-frames'] : undefined,
      }),
    ];
  },
};
