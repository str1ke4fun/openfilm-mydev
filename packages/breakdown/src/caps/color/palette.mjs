// `palette`: k-means palette in Lab, deterministic farthest-point seeding.
import { R2, R3, forEachPixel } from './common.mjs';
import { deltaE00, hexOfLab, rgbToLab } from '../../evaluator/reference.mjs';
import { makeRecord } from '../record.mjs';

/**
 * Nearest-neighbour ΔE00 mean between two palettes, symmetrized (SPEC-012 §3.2). Swatches are
 * matched one-way each time and averaged, so a coarse palette is not punished for sharing a color.
 * @param {{ lab?: number[] }[]} a
 * @param {{ lab?: number[] }[]} b
 * @returns {number | null} null when either side has no usable swatch
 */
export function paletteDistance(a, b) {
  const labs = (/** @type {{ lab?: number[] }[]} */ list) =>
    (Array.isArray(list) ? list : []).filter((p) => Array.isArray(p?.lab) && p.lab.length >= 3);
  const A = labs(a);
  const B = labs(b);
  if (!A.length || !B.length) return null;
  const oneWay = (from, to) =>
    from.reduce((sum, p) => {
      let best = Infinity;
      for (const q of to) best = Math.min(best, deltaE00(p.lab[0], p.lab[1], p.lab[2], q.lab[0], q.lab[1], q.lab[2]));
      return sum + best;
    }, 0) / from.length;
  return R3((oneWay(A, B) + oneWay(B, A)) / 2);
}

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
