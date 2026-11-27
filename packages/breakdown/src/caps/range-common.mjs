// Shared helpers for range capabilities. A range cap analyses `[t0, t1)` of an
// existing source; it never decodes the whole clip and never writes a file.
/**
 * @param {import('../providers/types.mjs').CapabilityContext} ctx
 * @returns {{ t0: number, t1: number }}
 */
export function rangeOf(ctx) {
  const target = ctx.target;
  if (target?.type !== 'range' || typeof target.t0 !== 'number' || typeof target.t1 !== 'number' || !(target.t1 > target.t0)) {
    throw new Error("range capabilities need an explicit {type:'range', t0, t1} target");
  }
  return { t0: target.t0, t1: target.t1 };
}

/**
 * Mean luma of an RGB frame, 0..1.
 * @param {{ w: number, h: number, rgb: Uint8Array | Uint8ClampedArray }} frame
 */
export function lumaOf(frame) {
  const n = frame.w * frame.h;
  const step = n > 4096 ? 4 : 1;
  let sum = 0;
  let count = 0;
  for (let p = 0; p < n; p += step) {
    const i = p * 3;
    sum += 0.299 * frame.rgb[i] + 0.587 * frame.rgb[i + 1] + 0.114 * frame.rgb[i + 2];
    count++;
  }
  return count ? sum / count / 255 : 0;
}

/**
 * Mean absolute luma difference between two same-sized frames, 0..1.
 * @param {Parameters<typeof lumaOf>[0]} a
 * @param {Parameters<typeof lumaOf>[0]} b
 */
export function meanDiff(a, b) {
  if (a.w !== b.w || a.h !== b.h) return 0;
  const n = a.w * a.h;
  const step = n > 4096 ? 4 : 1;
  let sum = 0;
  let count = 0;
  for (let p = 0; p < n; p += step) {
    const i = p * 3;
    const la = 0.299 * a.rgb[i] + 0.587 * a.rgb[i + 1] + 0.114 * a.rgb[i + 2];
    const lb = 0.299 * b.rgb[i] + 0.587 * b.rgb[i + 1] + 0.114 * b.rgb[i + 2];
    sum += Math.abs(la - lb);
    count++;
  }
  return count ? sum / count / 255 : 0;
}

/** @param {number} x */
export const round3 = (x) => Math.round(x * 1000) / 1000;
