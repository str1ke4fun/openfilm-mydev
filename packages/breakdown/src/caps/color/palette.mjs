// `palette`: k-means palette in Lab, deterministic farthest-point seeding.
import { R2, R3, forEachPixel } from './common.mjs';
import { hexOfLab, rgbToLab } from '../../evaluator/reference.mjs';
import { makeRecord } from '../record.mjs';

/**
 * @param {import('../../providers/types.mjs').Frame[]} frames
 * @param {{ k?: number, stride?: number, frameStep?: number, iters?: number }} [opts]
 */
export function computePalette(frames, { k = 5, stride = 4, frameStep = 3, iters = 14 } = {}) {
  /** @type {number[]} */
  const pts = [];
  for (let f = 0; f < frames.length; f += frameStep) {
    forEachPixel(frames[f], stride, (r, g, b) => {
      const lab = rgbToLab(r, g, b);
      pts.push(lab.L, lab.a, lab.b);
    });
  }
  const n = Math.floor(pts.length / 3);
  if (n === 0) return [];
  const kk = Math.min(k, n);
  const pick = [Math.floor(n * 0.37) * 3];
  while (pick.length < kk) {
    let best = -1;
    let bestD = -1;
    for (let p = 0; p < n; p += 7) {
      const o = p * 3;
      let d = Infinity;
      for (const q of pick) d = Math.min(d, (pts[o] - pts[q]) ** 2 + (pts[o + 1] - pts[q + 1]) ** 2 + (pts[o + 2] - pts[q + 2]) ** 2);
      if (d > bestD) {
        bestD = d;
        best = o;
      }
    }
    pick.push(best < 0 ? 0 : best);
  }
  const centers = pick.map((o) => [pts[o], pts[o + 1], pts[o + 2]]);
  const counts = new Array(kk).fill(0);
  for (let it = 0; it < iters; it++) {
    const sums = centers.map(() => [0, 0, 0]);
    counts.fill(0);
    for (let p = 0; p < n; p += 2) {
      const o = p * 3;
      const L = pts[o];
      const a = pts[o + 1];
      const b = pts[o + 2];
      let bi = 0;
      let bd = Infinity;
      for (let c = 0; c < kk; c++) {
        const cc = centers[c];
        const d = (L - cc[0]) ** 2 + (a - cc[1]) ** 2 + (b - cc[2]) ** 2;
        if (d < bd) {
          bd = d;
          bi = c;
        }
      }
      sums[bi][0] += L;
      sums[bi][1] += a;
      sums[bi][2] += b;
      counts[bi]++;
    }
    for (let c = 0; c < kk; c++) if (counts[c]) centers[c] = sums[c].map((v) => v / counts[c]);
  }
  const total = counts.reduce((s, v) => s + v, 0) || 1;
  return centers
    .map((c, i) => ({
      lab: [R2(c[0]), R2(c[1]), R2(c[2])],
      hex: hexOfLab(c[0], c[1], c[2]),
      share: R3(counts[i] / total),
    }))
    .sort((p, q) => q.share - p.share);
}

export const paletteCapability = {
  id: 'palette',
  version: 1,
  inputs: ['frame'],
  outputs: ['palette'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('exact'),
  failureModes: ['monochrome', 'tiny-frames'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const frames = await ctx.sampleFrames();
    const palette = computePalette(frames, {
      k: Number(ctx.params.k ?? 5),
      stride: Number(ctx.params.stride ?? 4),
      frameStep: Number(ctx.params.frameStep ?? 3),
    });
    return [makeRecord(ctx, { cap: paletteCapability, confidence: 'exact', m: { palette } })];
  },
};
