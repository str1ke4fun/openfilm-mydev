// Synthetic transition cases with exact truth. Each case is a frame provider
// plus a source ref, so the bench runs the same engine a host runs.
import { sha256Hex, stableStringify } from '../../src/hash.mjs';

export const CASE_KINDS = ['cut', 'dissolve', 'fade', 'wipe', 'flash', 'jump'];

/**
 * @param {string} kind
 * @param {number} t
 * @param {number} x
 * @param {number} width
 */
function colorAt(kind, t, x, width) {
  const a = [0.1 + (0.75 * x) / (width - 1), 0.15, 0.15];
  const b = [0.15, 0.15, 0.1 + (0.75 * x) / (width - 1)];
  const blend = (p, q, u) => [p[0] + (q[0] - p[0]) * u, p[1] + (q[1] - p[1]) * u, p[2] + (q[2] - p[2]) * u];
  if (kind === 'cut') return t < 4 ? a : b;
  if (kind === 'dissolve') {
    if (t < 4) return a;
    if (t > 4.4) return b;
    return blend(a, b, (t - 4) / 0.4);
  }
  if (kind === 'fade') {
    if (t < 4) return a;
    if (t > 4.5) return b;
    const u = (t - 4) / 0.5;
    return u < 0.5 ? blend(a, [0, 0, 0], u * 2) : blend([0, 0, 0], b, (u - 0.5) * 2);
  }
  if (kind === 'wipe') {
    if (t < 4) return a;
    if (t > 4.4) return b;
    return x < ((t - 4) / 0.4) * width ? b : a;
  }
  if (kind === 'flash') {
    if (t < 4) return a;
    if (t < 4.06) return [1, 1, 1];
    return b;
  }
  if (kind === 'jump') {
    const left = x < width / 2;
    const red = [0.8, 0.2, 0.2];
    const green = [0.2, 0.7, 0.2];
    return (t >= 4 ? left : !left) ? red : green;
  }
  throw new Error(`unknown synthetic transition: ${kind}`);
}

/**
 * @param {string} kind
 * @param {{ at?: number, duration?: number, width?: number, height?: number, fps?: number }} [options]
 */
export function createCase(kind, { at = 4, duration = 6, width = 64, height = 36, fps = 30 } = {}) {
  if (!CASE_KINDS.includes(kind)) throw new Error(`unknown case kind: ${kind}`);
  const provider = {
    kind: 'frames',
    async *frames(_src, opts = {}) {
      const start = opts.start ?? 0;
      const end = opts.end ?? duration;
      const rate = opts.fps ?? 12.5;
      const max = opts.max ?? 20;
      const n = Math.min(max, Math.max(0, Math.round((end - start) * rate)));
      for (let i = 0; i < n; i++) {
        const t = start + i / rate;
        const rgb = new Uint8Array(width * height * 3);
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const [r, g, b] = colorAt(kind, t, x, width);
            const o = (y * width + x) * 3;
            rgb[o] = Math.round(r * 255);
            rgb[o + 1] = Math.round(g * 255);
            rgb[o + 2] = Math.round(b * 255);
          }
        }
        yield { t: Math.round(t * 1000) / 1000, w: width, h: height, rgb };
      }
    },
    async scenes() {
      return [at];
    },
  };
  const truth = kind === 'cut' || kind === 'jump'
    ? [{ t0: at, t1: at, kind }]
    : [{ t0: at, t1: at + (kind === 'fade' ? 0.5 : kind === 'flash' ? 0.06 : 0.4), kind }];
  return {
    name: `synthetic-${kind}`,
    kind,
    at,
    provider,
    source: {
      schema: 'source-ref/0',
      id: `synthetic-${kind}.mp4`,
      sha256: sha256Hex(stableStringify({ kind, at, width, height, fps })),
      duration,
      tech: { width, height, fps },
    },
    truth: { transitions: truth },
  };
}

/** @param {{ at?: number, duration?: number }} [options] */
export function allCases(options = {}) {
  return CASE_KINDS.map((kind) => createCase(kind, options));
}
