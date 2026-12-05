// `fitTree`: fit the openfilm.look tree (anchor + channelMix + saturation +
// toneCurve) and measure its reconstruction error against the source frames.
import { R3, buildAnchor, evaluateAnchor, evaluateFrames, fitTree as fitTreeFromFrames, anchorFrames } from './common.mjs';
import { makeRecord } from '../record.mjs';

export const fitTreeCapability = {
  id: 'fitTree',
  version: 1,
  inputs: ['frame'],
  outputs: ['look-tree', 'fit-metrics'],
  cost: /** @type {const} */ ('M'),
  confidenceCap: /** @type {const} */ ('model'),
  failureModes: ['poor-convergence', 'low-coverage', 'train-eval-overlap'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const frames = await ctx.sampleFrames();
    const anchor = /** @type {ReturnType<typeof buildAnchor>} */ (ctx.derived.get('color.anchor') ?? buildAnchor(frames));
    const tree = fitTreeFromFrames(frames, {
      id: String(ctx.params.treeId ?? `${ctx.source.id}/tree-1`),
      source: { type: 'single-clip', sha256: ctx.source.sha256, duration: ctx.source.duration, frames: frames.length },
      anchor,
      amount: Number(ctx.params.amount ?? 1),
    });
    const anchored = anchorFrames(frames, anchor);
    const metrics = evaluateFrames(frames, tree, ctx.evaluator, {
      stride: Number(ctx.params.stride ?? 1),
      maxFrames: Number(ctx.params.maxFrames ?? 120),
    });
    const baseline = evaluateAnchor(frames, anchored, {
      stride: Number(ctx.params.stride ?? 1),
      maxFrames: Number(ctx.params.maxFrames ?? 120),
    });

    ctx.derived.set('color.tree', tree);
    ctx.derived.set('color.anchored', anchored);
    ctx.derived.set('color.evaluation', metrics);

    const warnings = [];
    if (metrics.mean > 3) warnings.push('fit-residual-high');
    if (metrics.over5 > 0.05) warnings.push('tail-warning');
    return [
      makeRecord(ctx, {
        cap: fitTreeCapability,
        confidence: 'model',
        md: { tree, anchorRef: 'canonical-neutral-v1' },
        m: {
          meanDE: metrics.mean,
          p50: metrics.p50,
          p90: metrics.p90,
          p95: metrics.p95,
          p99: metrics.p99,
          maxDE: metrics.max,
          over5: metrics.over5,
          over10: metrics.over10,
          anchorMeanDE: baseline.mean,
          anchorP90: baseline.p90,
          frames: frames.length,
          improvement: R3(baseline.mean > 0 ? 1 - metrics.mean / baseline.mean : 0),
        },
        warnings,
      }),
    ];
  },
};
