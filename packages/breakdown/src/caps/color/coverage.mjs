// `coverage`: how much of the sRGB cube the tree's outputs occupy. A low fill
// means the fit was extrapolating; the design uses it as an acceptance check.
import { LookTreeSchema } from '../../schema/look.mjs';
import { forEachPixel, R3 } from './common.mjs';
import { makeRecord } from '../record.mjs';

const SIZE = 17;

export const coverageCapability = {
  id: 'coverage',
  version: 1,
  inputs: ['frame', 'look-tree'],
  outputs: ['coverage'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('model'),
  failureModes: ['missing-tree', 'training-fit'],
  deps: ['fitTree'],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const raw = ctx.params.tree ?? ctx.derived.get('color.tree');
    if (!raw) throw new Error('coverage needs params.tree or a prior fitTree run');
    const tree = /** @type {import('../../schema/look.mjs').LookTree} */ (LookTreeSchema.parse(raw));
    const frames = await ctx.sampleFrames();
    const cells = new Set();
    let samples = 0;
    const out = [0, 0, 0];
    for (const frame of frames) {
      forEachPixel(frame, 2, (r, g, b) => {
        ctx.evaluator.apply(tree, [r, g, b], out);
        const qr = Math.min(SIZE - 1, Math.max(0, Math.round(out[0] * (SIZE - 1))));
        const qg = Math.min(SIZE - 1, Math.max(0, Math.round(out[1] * (SIZE - 1))));
        const qb = Math.min(SIZE - 1, Math.max(0, Math.round(out[2] * (SIZE - 1))));
        cells.add(qr * SIZE * SIZE + qg * SIZE + qb);
        samples++;
      });
    }
    const total = SIZE ** 3;
    const fill = R3(cells.size / total);
    const evaluation = /** @type {{over5?: number} | undefined} */ (ctx.derived.get('color.evaluation'));
    return [
      makeRecord(ctx, {
        cap: coverageCapability,
        confidence: 'model',
        m: { fill, cells: cells.size, samples, over5: evaluation?.over5 ?? null },
        warnings: fill < 0.95 ? ['coverage-low'] : undefined,
      }),
    ];
  },
};
