// `stats`: clip-level color statistics in Lab. Cheap, exact, card-grade.
import { R2, R3, R4, forEachPixel, percentiles } from './common.mjs';
import { rgbToLab } from '../../evaluator/reference.mjs';
import { makeRecord } from '../record.mjs';

/**
 * @param {import('../../providers/types.mjs').Frame[]} frames
 * @param {{ stride?: number }} [opts]
 */
export function computeStats(frames, { stride = 2 } = {}) {
  const lab = { L: 0, a: 0, b: 0 };
  /** @type {number[]} */
  const Ls = [];
  /** @type {number[]} */
  const as = [];
  /** @type {number[]} */
  const bs = [];
  /** @type {number[]} */
  const chroma = [];
  const hue = new Array(12).fill(0);
  let n = 0;
  let clippedHi = 0;
  let clippedLo = 0;
  let skinN = 0;
  let skinL = 0;
  let skinA = 0;
  let skinB = 0;
  /** @type {{Lmean: number, chroma: number}[]} */
  const perFrame = [];

  for (const frame of frames) {
    let fL = 0;
    let fC = 0;
    let fN = 0;
    forEachPixel(frame, stride, (r, g, b) => {
      rgbToLab(r, g, b, lab);
      Ls.push(lab.L);
      as.push(lab.a);
      bs.push(lab.b);
      const C = Math.hypot(lab.a, lab.b);
      chroma.push(C);
      if (C > 5) {
        const h = ((Math.atan2(lab.b, lab.a) * 180) / Math.PI + 360) % 360;
        hue[Math.min(11, Math.floor(h / 30))]++;
      }
      if (r > 0.98 || g > 0.98 || b > 0.98) clippedHi++;
      if (r < 0.02 && g < 0.02 && b < 0.02) clippedLo++;
      const Y = 0.299 * r + 0.587 * g + 0.114 * b;
      const Cb = -0.168736 * r - 0.331264 * g + 0.5 * b + 0.5;
      const Cr = 0.5 * r - 0.418688 * g - 0.081312 * b + 0.5;
      if (Y > 0.15 && Cb >= 0.302 && Cb <= 0.498 && Cr >= 0.522 && Cr <= 0.678) {
        skinN++;
        skinL += lab.L;
        skinA += lab.a;
        skinB += lab.b;
      }
      fL += lab.L;
      fC += C;
      fN++;
      n++;
    });
    perFrame.push({ Lmean: R2(fL / Math.max(1, fN)), chroma: R2(fC / Math.max(1, fN)) });
  }

  Ls.sort((p, q) => p - q);
  as.sort((p, q) => p - q);
  bs.sort((p, q) => p - q);
  const mean = (arr) => arr.reduce((s, v) => s + v, 0) / Math.max(1, arr.length);
  const std = (arr, m) => Math.sqrt(arr.reduce((s, v) => s + (v - m) ** 2, 0) / Math.max(1, arr.length));

  const Lm = mean(Ls);
  const am = mean(as);
  const bm = mean(bs);
  const Cs = chroma.sort((p, q) => p - q);
  const [Lp5, Lp50, Lp95] = percentiles(Ls, [5, 50, 95]);
  const hueTotal = hue.reduce((s, v) => s + v, 0);
  return {
    pixels: n,
    frames: frames.length,
    labMean: [R2(Lm), R2(am), R2(bm)],
    labStd: [R2(std(Ls, Lm)), R2(std(as, am)), R2(std(bs, bm))],
    Lp: [R2(Lp5), R2(Lp50), R2(Lp95)],
    chromaMean: R2(mean(Cs)),
    chromaP95: R2(Cs[Math.floor(Cs.length * 0.95)] ?? 0),
    contrast: R2(std(Ls, Lm)),
    dynamicRange: R2(Lp95 - Lp5),
    clippedHiPct: R2((100 * clippedHi) / Math.max(1, n)),
    clippedLoPct: R2((100 * clippedLo) / Math.max(1, n)),
    skinPct: R2((100 * skinN) / Math.max(1, n)),
    skinLab: skinN ? [R2(skinL / skinN), R2(skinA / skinN), R2(skinB / skinN)] : null,
    hueHist: hue.map((v) => R4(v / Math.max(1, hueTotal))),
    perFrame,
  };
}

export const statsCapability = {
  id: 'stats',
  version: 1,
  inputs: ['frame'],
  outputs: ['stats'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('exact'),
  failureModes: ['monochrome', 'empty-highlights', 'tiny-frames'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const frames = await ctx.sampleFrames();
    const m = computeStats(frames, { stride: Number(ctx.params.stride ?? 2) });
    return [makeRecord(ctx, { cap: statsCapability, confidence: 'exact', m })];
  },
};
