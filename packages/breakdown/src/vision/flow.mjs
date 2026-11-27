// Sparse optical flow and a similarity fit: the measurement under `motion`.
// Shi–Tomasi corners, a 3-level Lucas–Kanade tracker and RANSAC. Pure functions
// over grayscale Float32Arrays so the same code runs in a test and in a host.
import { resizeBox, sampleBilinear } from './gray.mjs';

/** @typedef {{ x: number, y: number }} Point */
/** @typedef {{ x: number, y: number, ok: boolean, err: number }} Track */

/**
 * @param {ArrayLike<number>} gray
 * @param {number} w
 * @param {number} h
 * @param {number} x
 * @param {number} y
 */
const at = (gray, w, h, x, y) => sampleBilinear(gray, w, h, x, y);

/**
 * Central-difference gradients, clamped at the border, computed once per level.
 * @param {ArrayLike<number>} gray
 * @param {number} w
 * @param {number} h
 */
function gradients(gray, w, h) {
  const ix = new Float32Array(w * h);
  const iy = new Float32Array(w * h);
  const sample = (x, y) => gray[Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      ix[y * w + x] = (sample(x + 1, y) - sample(x - 1, y)) / 2;
      iy[y * w + x] = (sample(x, y + 1) - sample(x, y - 1)) / 2;
    }
  }
  return { ix, iy };
}

/**
 * Shi–Tomasi corners with non-maximum suppression.
 * @param {ArrayLike<number>} gray
 * @param {number} w
 * @param {number} h
 * @param {{ maxCorners?: number, quality?: number, minDistance?: number }} [options]
 * @returns {Point[]}
 */
export function cornerPoints(gray, w, h, { maxCorners = 200, quality = 0.01, minDistance = 6 } = {}) {
  if (w < 5 || h < 5) return [];
  const { ix, iy } = gradients(gray, w, h);
  const eigen = new Float32Array(w * h);
  let maxEigen = 0;
  for (let y = 2; y < h - 2; y++) {
    for (let x = 2; x < w - 2; x++) {
      let a = 0;
      let b = 0;
      let c = 0;
      for (let dy = -2; dy <= 2; dy++) {
        const row = (y + dy) * w;
        for (let dx = -2; dx <= 2; dx++) {
          const gx = ix[row + x + dx];
          const gy = iy[row + x + dx];
          a += gx * gx;
          b += gx * gy;
          c += gy * gy;
        }
      }
      const half = (a + c) / 2;
      const root = Math.sqrt(Math.max(0, ((a - c) / 2) ** 2 + b * b));
      const value = Math.max(0, half - root);
      eigen[y * w + x] = value;
      if (value > maxEigen) maxEigen = value;
    }
  }
  if (maxEigen <= 0) return [];
  const threshold = maxEigen * quality;
  /** @type {{ x: number, y: number, value: number }[]} */
  const candidates = [];
  for (let y = 2; y < h - 2; y++) {
    for (let x = 2; x < w - 2; x++) {
      const value = eigen[y * w + x];
      if (value >= threshold) candidates.push({ x, y, value });
    }
  }
  candidates.sort((p, q) => q.value - p.value);
  /** @type {Point[]} */
  const out = [];
  for (const candidate of candidates) {
    if (out.length >= maxCorners) break;
    if (out.some((point) => (point.x - candidate.x) ** 2 + (point.y - candidate.y) ** 2 < minDistance ** 2)) continue;
    out.push({ x: candidate.x, y: candidate.y });
  }
  return out;
}

/**
 * Box-downsample a pyramid level, after a binomial blur so the coarser level
 * does not alias the high-frequency texture in a real frame.
 * @param {ArrayLike<number>} gray
 * @param {number} w
 * @param {number} h
 */
function half(gray, w, h) {
  const smooth = new Float32Array(w * h);
  const k = [1, 2, 1];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      let weight = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const py = Math.min(h - 1, Math.max(0, y + dy));
        for (let dx = -1; dx <= 1; dx++) {
          const px = Math.min(w - 1, Math.max(0, x + dx));
          const wgt = k[dx + 1] * k[dy + 1];
          sum += gray[py * w + px] * wgt;
          weight += wgt;
        }
      }
      smooth[y * w + x] = sum / weight;
    }
  }
  const tw = Math.max(2, Math.floor(w / 2));
  const th = Math.max(2, Math.floor(h / 2));
  return { gray: resizeBox(smooth, w, h, tw, th), w: tw, h: th };
}

/**
 * 2×2 solve, returning null when the system is degenerate.
 * @param {number} a
 * @param {number} b
 * @param {number} c
 * @param {number} d
 * @param {number} e
 * @param {number} f
 */
function solve2(a, b, c, d, e, f) {
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-9) return null;
  return { x: (e * d - b * f) / det, y: (a * f - e * c) / det };
}

/**
 * Pyramidal Lucas–Kanade. Points live in `prev` coordinates; the result is the
 * tracked position in `next` coordinates.
 * @param {ArrayLike<number>} prev
 * @param {ArrayLike<number>} next
 * @param {number} w
 * @param {number} h
 * @param {Point[]} points
 * @param {{ levels?: number, window?: number, iterations?: number }} [options]
 * @returns {Track[]}
 */
export function trackLK(prev, next, w, h, points, { levels = 3, window = 7, iterations = 5 } = {}) {
  /** @type {{gray: ArrayLike<number>, w: number, h: number}[]} */
  const prevPyr = [{ gray: prev, w, h }];
  /** @type {{gray: ArrayLike<number>, w: number, h: number}[]} */
  const nextPyr = [{ gray: next, w, h }];
  for (let l = 1; l < levels; l++) {
    prevPyr.push(half(prevPyr[l - 1].gray, prevPyr[l - 1].w, prevPyr[l - 1].h));
    nextPyr.push(half(nextPyr[l - 1].gray, nextPyr[l - 1].w, nextPyr[l - 1].h));
  }
  const grads = prevPyr.map((level) => gradients(level.gray, level.w, level.h));
  const top = levels - 1;
  /** @type {Track[]} */
  const out = [];
  for (const point of points) {
    let u = 0;
    let v = 0;
    let ok = true;
    let err = 0;
    for (let l = top; l >= 0; l--) {
      const p = prevPyr[l];
      const q = nextPyr[l];
      const { ix, iy } = grads[l];
      // The point itself lives at `x`,`y` in the previous image; only `u`,`v`
      // carry the displacement, so the coarse estimate is upsampled separately.
      const x = point.x / 2 ** l;
      const y = point.y / 2 ** l;
      if (l < top) {
        u *= 2;
        v *= 2;
      }
      for (let it = 0; it < iterations; it++) {
        let a = 0;
        let b = 0;
        let c = 0;
        let hx = 0;
        let hy = 0;
        for (let dy = -window; dy <= window; dy++) {
          const row = (Math.round(y) + dy) * p.w;
          for (let dx = -window; dx <= window; dx++) {
            const px = Math.round(x) + dx;
            const py = Math.round(y) + dy;
            if (px < 2 || py < 2 || px >= p.w - 2 || py >= p.h - 2) continue;
            const gx = ix[row + px];
            const gy = iy[row + px];
            const error = at(p.gray, p.w, p.h, px, py) - at(q.gray, q.w, q.h, px + u, py + v);
            a += gx * gx;
            b += gx * gy;
            c += gy * gy;
            hx += error * gx;
            hy += error * gy;
          }
        }
        const delta = solve2(a, b, b, c, hx, hy);
        if (!delta) {
          ok = false;
          break;
        }
        u = Math.min(window, Math.max(-window, u + delta.x));
        v = Math.min(window, Math.max(-window, v + delta.y));
        if (Math.abs(delta.x) < 0.01 && Math.abs(delta.y) < 0.01) break;
      }
      if (!ok) break;
      // Window residual at this level: a weak texture gives a large error.
      let sum = 0;
      let n = 0;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const px = x + dx;
          const py = y + dy;
          if (px < 1 || py < 1 || px >= p.w - 1 || py >= p.h - 1) continue;
          sum += Math.abs(at(p.gray, p.w, p.h, px, py) - at(q.gray, q.w, q.h, px + u, py + v));
          n++;
        }
      }
      err += n ? sum / n : 1;
    }
    const tx = point.x + u;
    const ty = point.y + v;
    const inside = tx >= 2 && ty >= 2 && tx < w - 2 && ty < h - 2;
    out.push({ x: tx, y: ty, ok: ok && inside, err });
  }
  return out;
}

/**
 * 2D similarity from matched point pairs: dst ≈ s·R·src + t.
 * @param {Point[]} src
 * @param {Point[]} dst
 */
export function fitSimilarity(src, dst) {
  const n = Math.min(src.length, dst.length);
  if (n < 2) return null;
  let sx = 0;
  let sy = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    sx += src[i].x;
    sy += src[i].y;
    dx += dst[i].x;
    dy += dst[i].y;
  }
  sx /= n;
  sy /= n;
  dx /= n;
  dy /= n;
  let denom = 0;
  let a = 0;
  let b = 0;
  for (let i = 0; i < n; i++) {
    const px = src[i].x - sx;
    const py = src[i].y - sy;
    const qx = dst[i].x - dx;
    const qy = dst[i].y - dy;
    denom += px * px + py * py;
    a += px * qx + py * qy;
    b += px * qy - py * qx;
  }
  if (denom <= 1e-9) return null;
  const scale = Math.sqrt(a * a + b * b) / denom;
  const rotation = Math.atan2(b, a);
  const cos = Math.cos(rotation) * scale;
  const sin = Math.sin(rotation) * scale;
  return {
    scale,
    rotation,
    tx: dx - (cos * sx - sin * sy),
    ty: dy - (sin * sx + cos * sy),
  };
}

/**
 * @param {{scale:number,rotation:number,tx:number,ty:number}} model
 * @param {Point} point
 */
function apply(model, point) {
  const cos = Math.cos(model.rotation) * model.scale;
  const sin = Math.sin(model.rotation) * model.scale;
  return { x: cos * point.x - sin * point.y + model.tx, y: sin * point.x + cos * point.y + model.ty };
}

/**
 * Deterministic LCG so a bench number can be reproduced.
 * @param {number} seed
 */
function rngOf(seed = 1) {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/**
 * RANSAC over a similarity transform.
 * @param {Point[]} src
 * @param {Point[]} dst
 * @param {{ threshold?: number, iterations?: number, seed?: number }} [options]
 * @returns {{ scale:number, rotation:number, tx:number, ty:number, inlierRatio:number, residualPx:number, inliers:number[] } | null}
 */
export function ransacSimilarity(src, dst, { threshold = 1.5, iterations = 200, seed = 7 } = {}) {
  const n = Math.min(src.length, dst.length);
  if (n < 3) return null;
  const random = rngOf(seed);
  let best = null;
  /** @type {number[]} */
  let bestInliers = [];
  for (let it = 0; it < iterations; it++) {
    const i = Math.floor(random() * n);
    let j = Math.floor(random() * n);
    let k = Math.floor(random() * n);
    if (j === i) j = (j + 1) % n;
    if (k === i || k === j) k = (k + 2) % n;
    if (i === j || j === k || i === k) continue;
    const model = fitSimilarity([src[i], src[j], src[k]], [dst[i], dst[j], dst[k]]);
    if (!model) continue;
    /** @type {number[]} */
    const inliers = [];
    for (let p = 0; p < n; p++) {
      const projected = apply(model, src[p]);
      if (Math.hypot(projected.x - dst[p].x, projected.y - dst[p].y) <= threshold) inliers.push(p);
    }
    if (inliers.length > bestInliers.length) {
      bestInliers = inliers;
      best = model;
    }
  }
  if (!best || bestInliers.length < 3) return null;
  const refined = fitSimilarity(
    bestInliers.map((i) => src[i]),
    bestInliers.map((i) => dst[i]),
  );
  const model = refined ?? best;
  let residual = 0;
  for (const i of bestInliers) {
    const projected = apply(model, src[i]);
    residual += (projected.x - dst[i].x) ** 2 + (projected.y - dst[i].y) ** 2;
  }
  return {
    ...model,
    inlierRatio: bestInliers.length / n,
    residualPx: Math.sqrt(residual / bestInliers.length),
    inliers: bestInliers,
  };
}
