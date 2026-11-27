// Grayscale frames and the tiny image operations the vision core needs.
// Values are 0..1; every function works on plain typed arrays.
/** @typedef {import('../providers/types.mjs').Frame} Frame */

/**
 * BT.601 luma of an RGB frame.
 * @param {Frame} frame
 * @returns {Float32Array}
 */
export function toGray(frame) {
  const n = frame.w * frame.h;
  const out = new Float32Array(n);
  for (let p = 0; p < n; p++) {
    const i = p * 3;
    out[p] = (0.299 * frame.rgb[i] + 0.587 * frame.rgb[i + 1] + 0.114 * frame.rgb[i + 2]) / 255;
  }
  return out;
}

/**
 * @param {ArrayLike<number>} values
 * @returns {{ mean: number, variance: number }}
 */
export function meanVar(values) {
  const n = values.length;
  if (!n) return { mean: 0, variance: 0 };
  let sum = 0;
  for (let i = 0; i < n; i++) sum += values[i];
  const mean = sum / n;
  let variance = 0;
  for (let i = 0; i < n; i++) variance += (values[i] - mean) ** 2;
  return { mean, variance: variance / n };
}

/**
 * Normalized luma histogram.
 * @param {ArrayLike<number>} values
 * @param {number} [bins]
 */
export function grayHistogram(values, bins = 16) {
  const out = new Float64Array(bins);
  if (!values.length) return out;
  for (let i = 0; i < values.length; i++) {
    const bin = Math.min(bins - 1, Math.max(0, Math.floor(values[i] * bins)));
    out[bin]++;
  }
  for (let i = 0; i < bins; i++) out[i] /= values.length;
  return out;
}

/**
 * Area-average downscale (and upscale when the target is larger: nearest).
 * @param {ArrayLike<number>} src
 * @param {number} w
 * @param {number} h
 * @param {number} tw
 * @param {number} th
 * @returns {Float32Array}
 */
export function resizeBox(src, w, h, tw, th) {
  const out = new Float32Array(tw * th);
  if (tw <= 0 || th <= 0) return out;
  const sx = w / tw;
  const sy = h / th;
  for (let ty = 0; ty < th; ty++) {
    const y0 = Math.floor(ty * sy);
    const y1 = Math.max(y0 + 1, Math.floor((ty + 1) * sy));
    for (let tx = 0; tx < tw; tx++) {
      const x0 = Math.floor(tx * sx);
      const x1 = Math.max(x0 + 1, Math.floor((tx + 1) * sx));
      let sum = 0;
      let n = 0;
      for (let y = y0; y < y1 && y < h; y++) {
        for (let x = x0; x < x1 && x < w; x++) {
          sum += src[y * w + x];
          n++;
        }
      }
      out[ty * tw + tx] = n ? sum / n : 0;
    }
  }
  return out;
}

/**
 * Bilinear sample, clamped at the border.
 * @param {ArrayLike<number>} gray
 * @param {number} w
 * @param {number} h
 * @param {number} x
 * @param {number} y
 */
export function sampleBilinear(gray, w, h, x, y) {
  const cx = Math.min(w - 1, Math.max(0, x));
  const cy = Math.min(h - 1, Math.max(0, y));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(w - 1, x0 + 1);
  const y1 = Math.min(h - 1, y0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;
  const a = gray[y0 * w + x0];
  const b = gray[y0 * w + x1];
  const c = gray[y1 * w + x0];
  const d = gray[y1 * w + x1];
  return a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + d * fx * fy;
}
