// Ported color fitting math, host-free. The prototype in .dev/color-research is
// the reference; this module parameterizes frame dimensions and returns plain data.
import {
  KNOTS,
  TARGET_CHROMA,
  atCurve,
  cdfMap,
  clamp01,
  deltaE00,
  linearToSrgb,
  lumaLin,
  rgbToLab,
  srgbToLinear,
} from '../../evaluator/reference.mjs';

export const R2 = (x) => Math.round(x * 100) / 100;
export const R3 = (x) => Math.round(x * 1000) / 1000;
export const R4 = (x) => Math.round(x * 10000) / 10000;
const R6 = (x) => Math.round(x * 1e6) / 1e6;

/**
 * Iterate sampled pixels of a frame.
 * @param {import('../../providers/types.mjs').Frame} frame
 * @param {number} stride
 * @param {(r: number, g: number, b: number, i: number, x: number, y: number) => void} fn
 */
export function forEachPixel(frame, stride, fn) {
  const { w, h, rgb } = frame;
  for (let y = 0; y < h; y += stride) {
    for (let x = 0; x < w; x += stride) {
      const i = (y * w + x) * 3;
      fn(rgb[i] / 255, rgb[i + 1] / 255, rgb[i + 2] / 255, i, x, y);
    }
  }
}

/**
 * @param {number[]} sorted
 * @param {number[]} ps 0..100
 */
export function percentiles(sorted, ps) {
  return ps.map((p) => {
    const i = Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))));
    return sorted[i];
  });
}

/** @param {number[]} sorted @param {number} p 0..1 */
export function quantile(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))))];
}

/**
 * Canonical neutral anchor: gray-world WB on mid tones, luma quantiles, and a
 * desaturation factor toward TARGET_CHROMA. See RES-007/RES-008.
 * @param {import('../../providers/types.mjs').Frame[]} frames
 * @param {{ stride?: number, quantiles?: number }} [opts]
 */
export function buildAnchor(frames, { stride = 2, quantiles: qn = 65 } = {}) {
  let sr = 0;
  let sg = 0;
  let sb = 0;
  let nMid = 0;
  for (const frame of frames) {
    forEachPixel(frame, stride, (r, g, b) => {
      const lr = srgbToLinear(r);
      const lg = srgbToLinear(g);
      const lb = srgbToLinear(b);
      const Y = lumaLin(lr, lg, lb);
      if (Y > 0.002 && Y < 0.9) {
        sr += lr;
        sg += lg;
        sb += lb;
        nMid++;
      }
    });
  }
  const mr = sr / Math.max(1, nMid);
  const mg = sg / Math.max(1, nMid);
  const mb = sb / Math.max(1, nMid);
  const gray = (mr + mg + mb) / 3;
  const wb = [gray / mr, gray / mg, gray / mb].map((v) => Math.min(2.5, Math.max(0.4, v)));
  const geo = (wb[0] * wb[1] * wb[2]) ** (1 / 3);
  wb[0] /= geo;
  wb[1] /= geo;
  wb[2] /= geo;

  /** @type {number[]} */
  const ys = [];
  for (const frame of frames) {
    forEachPixel(frame, stride, (r, g, b) => {
      const lr = srgbToLinear(r) * wb[0];
      const lg = srgbToLinear(g) * wb[1];
      const lb = srgbToLinear(b) * wb[2];
      ys.push(lumaLin(lr, lg, lb));
    });
  }
  ys.sort((p, q) => p - q);
  /** @type {number[]} */
  const luma = [];
  for (let k = 0; k < qn; k++) luma.push(R6(ys[Math.round((k / (qn - 1)) * (ys.length - 1))] ?? 0));

  /** @type {number[]} */
  const chromas = [];
  for (const frame of frames) {
    forEachPixel(frame, stride, (r, g, b) => {
      const lin = [srgbToLinear(r) * wb[0], srgbToLinear(g) * wb[1], srgbToLinear(b) * wb[2]];
      const cr = cdfMap(luma, lin[0]);
      const cg = cdfMap(luma, lin[1]);
      const cb = cdfMap(luma, lin[2]);
      const Y = lumaLin(cr, cg, cb);
      if (Y < 0.002) return;
      chromas.push((Math.abs(cr - Y) + Math.abs(cg - Y) + Math.abs(cb - Y)) / 3);
    });
  }
  chromas.sort((p, q) => p - q);
  const medC = quantile(chromas, 0.5) || 1e-3;
  const desat = Math.min(2.5, Math.max(0.2, TARGET_CHROMA / medC));

  return {
    wb: /** @type {[number, number, number]} */ (wb.map(R4)),
    desat: R4(desat),
    luma,
    measured: { medianChromaAfterTone: R4(medC), quantiles: qn },
  };
}

/**
 * Apply the anchor to a frame, returning a new Uint8Array.
 * @param {import('../../providers/types.mjs').Frame} frame
 * @param {{wb: [number, number, number], desat: number, luma: number[]}} anchor
 */
export function anchorFrame(frame, anchor) {
  const dst = new Uint8Array(frame.rgb.length);
  const out = [0, 0, 0];
  const { w, h, rgb } = frame;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      const lin = [srgbToLinear(rgb[i] / 255) * anchor.wb[0], srgbToLinear(rgb[i + 1] / 255) * anchor.wb[1], srgbToLinear(rgb[i + 2] / 255) * anchor.wb[2]];
      let R = cdfMap(anchor.luma, lin[0]);
      let G = cdfMap(anchor.luma, lin[1]);
      let B = cdfMap(anchor.luma, lin[2]);
      const Y = lumaLin(R, G, B);
      R = Y + (R - Y) * anchor.desat;
      G = Y + (G - Y) * anchor.desat;
      B = Y + (B - Y) * anchor.desat;
      out[0] = clamp01(linearToSrgb(clamp01(R)));
      out[1] = clamp01(linearToSrgb(clamp01(G)));
      out[2] = clamp01(linearToSrgb(clamp01(B)));
      dst[i] = Math.round(out[0] * 255);
      dst[i + 1] = Math.round(out[1] * 255);
      dst[i + 2] = Math.round(out[2] * 255);
    }
  }
  return { ...frame, rgb: dst };
}

/**
 * @param {import('../../providers/types.mjs').Frame[]} frames
 * @param {{wb: [number, number, number], desat: number, luma: number[]}} anchor
 */
export function anchorFrames(frames, anchor) {
  return frames.map((f) => anchorFrame(f, anchor));
}

/**
 * (anchor(clip) -> clip) pixel pairs.
 * @param {import('../../providers/types.mjs').Frame[]} frames
 * @param {import('../../providers/types.mjs').Frame[]} anchored
 * @param {{ stride?: number, maxPairs?: number }} [opts]
 */
export function pairsOf(frames, anchored, { stride = 1, maxPairs = 200000 } = {}) {
  /** @type {{s: [number, number, number], t: [number, number, number]}[]} */
  const out = [];
  const lim = Math.min(frames.length, anchored.length);
  outer: for (let f = 0; f < lim; f++) {
    const t = frames[f];
    const s = anchored[f];
    for (let y = 0; y < t.h; y += stride) {
      for (let x = 0; x < t.w; x += stride) {
        const i = (y * t.w + x) * 3;
        out.push({
          s: [s.rgb[i] / 255, s.rgb[i + 1] / 255, s.rgb[i + 2] / 255],
          t: [t.rgb[i] / 255, t.rgb[i + 1] / 255, t.rgb[i + 2] / 255],
        });
        if (out.length >= maxPairs) break outer;
      }
    }
  }
  return out;
}

/** Gaussian elimination with partial pivoting. */
function solve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    [M[c], M[piv]] = [M[piv], M[c]];
    const d = M[c][c] || 1e-12;
    for (let j = c; j <= n; j++) M[c][j] /= d;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c];
      if (f) for (let j = c; j <= n; j++) M[r][j] -= f * M[c][j];
    }
  }
  return M.map((row) => row[n]);
}

/**
 * Ridge-regularized 3x4 channel matrix.
 * @param {{s: [number, number, number], t: [number, number, number]}[]} pairs
 * @param {number} [lambda]
 */
export function fitMatrix(pairs, lambda = 0.05) {
  const ATA = Array.from({ length: 4 }, () => new Array(4).fill(0));
  const ATB = [[], [], []].map(() => new Array(4).fill(0));
  for (const p of pairs) {
    const v = [p.s[0], p.s[1], p.s[2], 1];
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) ATA[i][j] += v[i] * v[j];
      ATB[0][i] += v[i] * p.t[0];
      ATB[1][i] += v[i] * p.t[1];
      ATB[2][i] += v[i] * p.t[2];
    }
  }
  const ident = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]];
  return [0, 1, 2].map((c) => {
    const A = ATA.map((row) => row.slice());
    const b = ATB[c].slice();
    for (let i = 0; i < 4; i++) {
      A[i][i] += lambda;
      b[i] += lambda * ident[c][i];
    }
    return solve(A, b);
  });
}

/** Pool adjacent violators: smallest non-decreasing sequence in squared distance. */
export function isotonic(v) {
  /** @type {{sum: number, n: number, value: number}[]} */
  const blocks = [];
  for (const x of v) {
    blocks.push({ sum: x, n: 1, value: x });
    while (blocks.length > 1) {
      const a = blocks[blocks.length - 2];
      const b = blocks[blocks.length - 1];
      if (a.value <= b.value) break;
      blocks.pop();
      blocks.pop();
      const sum = a.sum + b.sum;
      const n = a.n + b.n;
      blocks.push({ sum, n, value: sum / n });
    }
  }
  /** @type {number[]} */
  const out = [];
  for (const b of blocks) for (let i = 0; i < b.n; i++) out.push(b.value);
  return out;
}

/**
 * 17-knot per-channel curve, linear interpolation basis, ridge toward identity.
 * @param {{s: [number, number, number], t: [number, number, number]}[]} pairs
 * @param {number} channel
 * @param {number} [lambda]
 */
export function fitCurve(pairs, channel, lambda = 1e-3) {
  const n = KNOTS;
  const A = Array.from({ length: n }, () => new Array(n).fill(0));
  const b = new Array(n).fill(0);
  const support = new Array(n).fill(0);
  const step = Math.max(1, Math.floor(pairs.length / 120000));
  for (let k = 0; k < pairs.length; k += step) {
    const x = clamp01(pairs[k].s[channel]);
    const y = pairs[k].t[channel];
    const p = x * (n - 1);
    const i = Math.min(n - 2, Math.floor(p));
    const w = p - i;
    A[i][i] += (1 - w) * (1 - w);
    A[i][i + 1] += (1 - w) * w;
    A[i + 1][i] += w * (1 - w);
    A[i + 1][i + 1] += w * w;
    b[i] += (1 - w) * y;
    b[i + 1] += w * y;
    support[i] += 1 - w;
    support[i + 1] += w;
  }
  for (let i = 0; i < n; i++) {
    A[i][i] += lambda;
    b[i] += lambda * (i / (n - 1));
  }
  const fitted = solve(A, b);

  const total = support.reduce((s, v) => s + v, 0) || 1;
  const floor = Math.max(8, total * 0.002);
  let first = fitted.findIndex((_, i) => support[i] > floor);
  let last = -1;
  for (let i = n - 1; i >= 0; i--) {
    if (support[i] > floor) {
      last = i;
      break;
    }
  }
  if (first < 0) first = 0;
  if (last < 0) last = n - 1;
  for (let i = 0; i < first; i++) fitted[i] = first === 0 ? fitted[0] : (fitted[first] * i) / first;
  for (let i = last + 1; i < n; i++) {
    const t = (i - last) / (n - 1 - last || 1);
    fitted[i] = Math.min(1, fitted[last] + (1 - fitted[last]) * t);
  }
  return isotonic(fitted.map((v) => Math.min(1, Math.max(0, v))));
}

/** Build the (matrix, saturation, curves) triple for fit pairs. */
export function fitOps(pairs) {
  const sample = [];
  const step = Math.max(1, Math.floor(pairs.length / 20000));
  for (let i = 0; i < pairs.length; i += step) sample.push(pairs[i]);

  const mixed = (mix) =>
    sample.map((p) => {
      const v = [p.s[0], p.s[1], p.s[2], 1];
      return {
        s: /** @type {[number, number, number]} */ ([0, 1, 2].map((c) => clamp01(mix[c][0] * v[0] + mix[c][1] * v[1] + mix[c][2] * v[2] + mix[c][3]))),
        t: p.t,
      };
    });
  const fitSatCurves = (mp) => {
    let best = { sat: 1, curves: /** @type {number[][] | null} */ (null), mse: Infinity };
    for (let s10 = 30; s10 <= 200; s10 += 2.5) {
      const sat = s10 / 100;
      const sp = mp.map((p) => {
        const Y = 0.2126 * p.s[0] + 0.7152 * p.s[1] + 0.0722 * p.s[2];
        return {
          s: /** @type {[number, number, number]} */ ([clamp01(Y + (p.s[0] - Y) * sat), clamp01(Y + (p.s[1] - Y) * sat), clamp01(Y + (p.s[2] - Y) * sat)]),
          t: p.t,
        };
      });
      const curves = [0, 1, 2].map((c) => fitCurve(sp, c));
      let mse = 0;
      let n = 0;
      for (let k = 0; k < sp.length; k += 3) {
        for (let c = 0; c < 3; c++) {
          const d = atCurve(curves[c], sp[k].s[c]) - sp[k].t[c];
          mse += d * d;
        }
        n++;
      }
      mse /= Math.max(1, n);
      if (mse < best.mse) best = { sat, curves, mse };
    }
    return best;
  };

  const mix1 = fitMatrix(pairs);
  const best1 = fitSatCurves(mixed(mix1));

  const invCurve = (curve) => (y) => {
    if (y <= curve[0]) return 0;
    if (y >= curve[KNOTS - 1]) return 1;
    let lo = 0;
    let hi = KNOTS - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (curve[mid] <= y) lo = mid;
      else hi = mid;
    }
    const span = curve[hi] - curve[lo];
    return (lo + (span > 1e-9 ? (y - curve[lo]) / span : 0)) / (KNOTS - 1);
  };
  const invs = (best1.curves ?? []).map(invCurve);
  const adjusted = sample.map((p) => {
    const pre = [0, 1, 2].map((c) => invs[c](p.t[c]));
    const Y = 0.2126 * pre[0] + 0.7152 * pre[1] + 0.0722 * pre[2];
    return { s: p.s, t: /** @type {[number, number, number]} */ ([0, 1, 2].map((c) => clamp01(Y + (pre[c] - Y) / best1.sat))) };
  });
  const mix2 = fitMatrix(adjusted);
  const best2 = fitSatCurves(mixed(mix2));

  const useSecond = best2.mse < best1.mse * 0.995;
  return useSecond
    ? { mix: mix2, sat: best2.sat, curves: /** @type {number[][]} */ (best2.curves), mse: best2.mse, pass2: true }
    : { mix: mix1, sat: best1.sat, curves: /** @type {number[][]} */ (best1.curves), mse: best1.mse, pass2: false };
}

/**
 * Evaluate a tree against source frames: tree(original) vs original.
 * @param {import('../../providers/types.mjs').Frame[]} frames
 * @param {import('../../schema/look.mjs').LookTree} tree
 * @param {import('../../providers/types.mjs').Evaluator} evaluator
 * @param {{ stride?: number, maxFrames?: number, filter?: (index: number) => boolean }} [opts]
 */
export function evaluateFrames(frames, tree, evaluator, { stride = 1, maxFrames = 200, filter } = {}) {
  /** @type {number[]} */
  const vals = [];
  /** @type {number[]} */
  const perFrame = [];
  const out = [0, 0, 0];
  let used = 0;
  for (let f = 0; f < frames.length && used < maxFrames; f++) {
    if (filter && !filter(f)) continue;
    used++;
    const frame = frames[f];
    let sum = 0;
    let n = 0;
    forEachPixel(frame, stride, (r, g, b) => {
      evaluator.apply(tree, [r, g, b], out);
      const l1 = rgbToLab(out[0], out[1], out[2]);
      const l2 = rgbToLab(r, g, b);
      const d = deltaE00(l1.L, l1.a, l1.b, l2.L, l2.a, l2.b);
      sum += d;
      n++;
      if (vals.length < 300000) vals.push(d);
    });
    perFrame.push(R3(sum / Math.max(1, n)));
  }
  vals.sort((p, q) => p - q);
  const q = (p) => R3(vals[Math.min(vals.length - 1, Math.floor(vals.length * p))] ?? 0);
  return {
    mean: R3(vals.reduce((a, v) => a + v, 0) / Math.max(1, vals.length)),
    p50: q(0.5),
    p90: q(0.9),
    p95: q(0.95),
    p99: q(0.99),
    max: R3(vals[vals.length - 1] ?? 0),
    over5: R3(vals.filter((v) => v > 5).length / Math.max(1, vals.length)),
    over10: R3(vals.filter((v) => v > 10).length / Math.max(1, vals.length)),
    perFrame,
  };
}

/**
 * Baseline: anchor-only vs original.
 * @param {import('../../providers/types.mjs').Frame[]} frames
 * @param {import('../../providers/types.mjs').Frame[]} anchored
 * @param {{ stride?: number, maxFrames?: number }} [opts]
 */
export function evaluateAnchor(frames, anchored, { stride = 1, maxFrames = 200 } = {}) {
  /** @type {number[]} */
  const vals = [];
  const lim = Math.min(frames.length, anchored.length, maxFrames);
  for (let f = 0; f < lim; f++) {
    const t = frames[f];
    const a = anchored[f];
    for (let y = 0; y < t.h; y += stride) {
      for (let x = 0; x < t.w; x += stride) {
        const i = (y * t.w + x) * 3;
        const l1 = rgbToLab(a.rgb[i] / 255, a.rgb[i + 1] / 255, a.rgb[i + 2] / 255);
        const l2 = rgbToLab(t.rgb[i] / 255, t.rgb[i + 1] / 255, t.rgb[i + 2] / 255);
        vals.push(deltaE00(l1.L, l1.a, l1.b, l2.L, l2.a, l2.b));
      }
    }
  }
  vals.sort((p, q) => p - q);
  return { mean: R3(vals.reduce((a, v) => a + v, 0) / Math.max(1, vals.length)), p90: R3(quantile(vals, 0.9)) };
}

/**
 * Build a LookTree from frames: anchor + fitted ops.
 * @param {import('../../providers/types.mjs').Frame[]} frames
 * @param {{
 *   id?: string, source?: Record<string, unknown>, anchor?: ReturnType<typeof buildAnchor>,
 *   pass2?: boolean, amount?: number, measured?: Record<string, unknown>
 * }} [opts]
 */
export function fitTree(frames, { id = 'tree', source = {}, anchor, pass2 = true, amount = 1, measured = {} } = {}) {
  const a = anchor ?? buildAnchor(frames);
  const anchored = anchorFrames(frames, a);
  const pairs = pairsOf(frames, anchored);
  const fit = fitOps(pairs);
  const anchorBlock = {
    id: /** @type {const} */ ('canonical-neutral-v1'),
    version: /** @type {const} */ (1),
    params: { wb: a.wb, desat: a.desat, luma: a.luma, ...(a.measured ? { measured: a.measured } : {}) },
  };
  // The `pass2` flag in the prototype only selects the better of two fits; both
  // are already computed. `pass2` is kept for parity with the research output.
  void pass2;
  return {
    kind: /** @type {const} */ ('openfilm.look'),
    version: /** @type {const} */ (1),
    id,
    space: /** @type {const} */ ('srgb'),
    amount,
    anchor: anchorBlock,
    source,
    ops: [
      { op: /** @type {const} */ ('channelMix'), rows: fit.mix.map((row) => row.map(R4)) },
      { op: /** @type {const} */ ('saturation'), value: R3(fit.sat) },
      { op: /** @type {const} */ ('toneCurve'), points: KNOTS, r: fit.curves[0].map(R4), g: fit.curves[1].map(R4), b: fit.curves[2].map(R4) },
    ],
    assets: [],
    confidence: { structure: 'canonical', fitResidualMse: R4(fit.mse), measured },
    untested: ['ACEScct', '10-bit', 'HDR'],
  };
}
