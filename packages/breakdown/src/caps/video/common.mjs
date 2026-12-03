// Frame primitives shared by the video capabilities. Everything here is a pure
// function over plain RGB frames: no decoder, no clock, no file system.
/** @typedef {import('../../providers/types.mjs').Frame} Frame */

export const R2 = (x) => Math.round(x * 100) / 100;
export const R3 = (x) => Math.round(x * 1000) / 1000;

/** @param {Frame} frame @param {number} i */
const lumaAt = (frame, i) => (0.299 * frame.rgb[i] + 0.587 * frame.rgb[i + 1] + 0.114 * frame.rgb[i + 2]) / 255;

/** Sampling stride that keeps a frame near `target` pixels. @param {Frame} frame @param {number} [target] */
function strideOf(frame, target = 4096) {
  const n = frame.w * frame.h;
  return Math.max(1, Math.round(Math.sqrt(n / target)));
}

/**
 * Mean luma in 0..1.
 * @param {Frame} frame
 * @param {number} [step]
 */
export function lumaOf(frame, step = 4) {
  let sum = 0;
  let count = 0;
  for (let y = 0; y < frame.h; y += step) {
    for (let x = 0; x < frame.w; x += step) {
      sum += lumaAt(frame, (y * frame.w + x) * 3);
      count++;
    }
  }
  return count ? sum / count : 0;
}

/**
 * Mean absolute luma difference, 0..1. Frames of different sizes compare 0.
 * @param {Frame} a
 * @param {Frame} b
 * @param {number} [target]
 */
export function frameDiff(a, b, target = 4096) {
  if (a.w !== b.w || a.h !== b.h) return 0;
  const step = strideOf(a, target);
  let sum = 0;
  let count = 0;
  for (let y = 0; y < a.h; y += step) {
    for (let x = 0; x < a.w; x += step) {
      const i = (y * a.w + x) * 3;
      sum += Math.abs(lumaAt(a, i) - lumaAt(b, i));
      count++;
    }
  }
  return count ? sum / count : 0;
}

/**
 * Luma histogram normalized to sum 1.
 * @param {Frame} frame
 * @param {number} [bins]
 */
export function histogram(frame, bins = 16) {
  const out = new Float64Array(bins);
  const step = strideOf(frame);
  let count = 0;
  for (let y = 0; y < frame.h; y += step) {
    for (let x = 0; x < frame.w; x += step) {
      const bin = Math.min(bins - 1, Math.floor(lumaAt(frame, (y * frame.w + x) * 3) * bins));
      out[bin]++;
      count++;
    }
  }
  if (count) for (let i = 0; i < bins; i++) out[i] /= count;
  return out;
}

/**
 * Half the L1 distance between two normalized histograms, 0..1.
 * @param {ArrayLike<number>} a
 * @param {ArrayLike<number>} b
 */
export function histogramDistance(a, b) {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += Math.abs(a[i] - b[i]);
  return Math.min(1, sum / 2);
}

/**
 * Per-cell mean RGB in 0..1, row-major.
 * @param {Frame} frame
 * @param {number} [cols]
 * @param {number} [rows]
 */
export function gridRGB(frame, cols = 6, rows = 8) {
  const out = new Float64Array(cols * rows * 3);
  const cw = frame.w / cols;
  const ch = frame.h / rows;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let n = 0;
      const x0 = Math.floor(c * cw);
      const x1 = Math.max(x0 + 1, Math.floor((c + 1) * cw));
      const y0 = Math.floor(r * ch);
      const y1 = Math.max(y0 + 1, Math.floor((r + 1) * ch));
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * frame.w + x) * 3;
          sr += frame.rgb[i] / 255;
          sg += frame.rgb[i + 1] / 255;
          sb += frame.rgb[i + 2] / 255;
          n++;
        }
      }
      const o = (r * cols + c) * 3;
      out[o] = sr / Math.max(1, n);
      out[o + 1] = sg / Math.max(1, n);
      out[o + 2] = sb / Math.max(1, n);
    }
  }
  return out;
}

/**
 * Mean per-cell RGB distance between two frames.
 * @param {Frame} a
 * @param {Frame} b
 * @param {number} [cols]
 * @param {number} [rows]
 */
export function blockDiff(a, b, cols = 6, rows = 8) {
  const ga = gridRGB(a, cols, rows);
  const gb = gridRGB(b, cols, rows);
  let sum = 0;
  const cells = cols * rows;
  for (let c = 0; c < cells; c++) {
    const o = c * 3;
    sum += (Math.abs(ga[o] - gb[o]) + Math.abs(ga[o + 1] - gb[o + 1]) + Math.abs(ga[o + 2] - gb[o + 2])) / 3;
  }
  return cells ? sum / cells : 0;
}

/**
 * Least-squares position of `frame` on the line from `a` to `b`.
 * @param {Frame} a
 * @param {Frame} b
 * @param {Frame} frame
 * @returns {{ alpha: number, residual: number }}
 */
export function linearBlendResidual(a, b, frame) {
  if (a.w !== b.w || a.h !== b.h || frame.w !== a.w || frame.h !== a.h) return { alpha: 0, residual: 1 };
  const step = strideOf(a);
  let dot = 0;
  let norm = 0;
  let count = 0;
  for (let y = 0; y < a.h; y += step) {
    for (let x = 0; x < a.w; x += step) {
      const i = (y * a.w + x) * 3;
      for (let k = 0; k < 3; k++) {
        const d = (b.rgb[i + k] - a.rgb[i + k]) / 255;
        const f = (frame.rgb[i + k] - a.rgb[i + k]) / 255;
        dot += d * f;
        norm += d * d;
      }
      count++;
    }
  }
  if (!norm) return { alpha: 0, residual: 1 };
  const alpha = Math.min(1, Math.max(0, dot / norm));
  let residual = 0;
  let n = 0;
  for (let y = 0; y < a.h; y += step) {
    for (let x = 0; x < a.w; x += step) {
      const i = (y * a.w + x) * 3;
      for (let k = 0; k < 3; k++) {
        const expected = a.rgb[i + k] + alpha * (b.rgb[i + k] - a.rgb[i + k]);
        residual += Math.abs(frame.rgb[i + k] - expected);
        n++;
      }
    }
  }
  return { alpha: R3(alpha), residual: n ? residual / n / 255 : 1 };
}

/**
 * How far a frame has moved from `a` to `b`, cell by cell: the fraction of
 * cells closer to `b`, and the left/right split at 50% progress.
 * @param {Frame} a
 * @param {Frame} b
 * @param {Frame} frame
 * @param {number} [cols]
 * @param {number} [rows]
 * @returns {{ progress: number, left: number, right: number, top: number, bottom: number }}
 */
export function wipeProgress(a, b, frame, cols = 6, rows = 8) {
  const ga = gridRGB(a, cols, rows);
  const gb = gridRGB(b, cols, rows);
  const gf = gridRGB(frame, cols, rows);
  let switched = 0;
  let left = 0;
  let leftN = 0;
  let right = 0;
  let rightN = 0;
  let top = 0;
  let topN = 0;
  let bottom = 0;
  let bottomN = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const o = (r * cols + c) * 3;
      const toA = Math.abs(gf[o] - ga[o]) + Math.abs(gf[o + 1] - ga[o + 1]) + Math.abs(gf[o + 2] - ga[o + 2]);
      const toB = Math.abs(gf[o] - gb[o]) + Math.abs(gf[o + 1] - gb[o + 1]) + Math.abs(gf[o + 2] - gb[o + 2]);
      const isB = toB < toA ? 1 : 0;
      switched += isB;
      if (c < cols / 2) {
        left += isB;
        leftN++;
      } else {
        right += isB;
        rightN++;
      }
      if (r < rows / 2) {
        top += isB;
        topN++;
      } else {
        bottom += isB;
        bottomN++;
      }
    }
  }
  const cells = cols * rows;
  return {
    progress: cells ? switched / cells : 0,
    left: leftN ? left / leftN : 0,
    right: rightN ? right / rightN : 0,
    top: topN ? top / topN : 0,
    bottom: bottomN ? bottom / bottomN : 0,
  };
}
