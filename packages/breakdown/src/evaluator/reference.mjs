// Reference evaluator: the normative meaning of a LookTree in sRGB 8-bit.
// Host evaluators must match this within the tolerance documented in SPEC-013.
// Pure functions only; no IO.
import { z } from 'zod';
import { LookTreeSchema } from '../schema/look.mjs';

export const KNOTS = 17;
export const TARGET_CHROMA = 0.05;
export const TONE_GAMMA = 2.2;

export const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
export const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
export const linearToSrgb = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);

const XN = 0.95047;
const YN = 1.0;
const ZN = 1.08883;

/** Linear Rec.709 luma. */
export const lumaLin = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
/** sRGB-space luma used by the saturation stage (same weights as the prototype). */
export const lumaSrgb = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/**
 * sRGB 0..1 -> Lab D65.
 * @param {number} r
 * @param {number} g
 * @param {number} b
 * @param {{L: number, a: number, b: number}} [out]
 */
export function rgbToLab(r, g, b, out = { L: 0, a: 0, b: 0 }) {
  const lr = srgbToLinear(r);
  const lg = srgbToLinear(g);
  const lb = srgbToLinear(b);
  let x = (0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb) / XN;
  let y = (0.2126729 * lr + 0.7151522 * lg + 0.072175 * lb) / YN;
  let z = (0.0193339 * lr + 0.119192 * lg + 0.9503041 * lb) / ZN;
  const f = (t) => (t > 0.008856451679 ? Math.cbrt(t) : 7.787037037 * t + 16 / 116);
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  out.L = 116 * fy - 16;
  out.a = 500 * (fx - fy);
  out.b = 200 * (fy - fz);
  return out;
}

/**
 * Lab D65 -> sRGB 0..1.
 * @param {number} L
 * @param {number} a
 * @param {number} b
 * @returns {[number, number, number]}
 */
export function labToSrgb(L, a, b) {
  const fy = (L + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const inv = (t) => {
    const t3 = t * t * t;
    return t3 > 0.008856451679 ? t3 : (t - 16 / 116) / 7.787037037;
  };
  const x = inv(fx) * XN;
  const y = inv(fy) * YN;
  const z = inv(fz) * ZN;
  const r = 3.2404542 * x - 1.5371385 * y - 0.4985314 * z;
  const g = -0.969266 * x + 1.8760108 * y + 0.041556 * z;
  const bl = 0.0556434 * x - 0.2040259 * y + 1.0572252 * z;
  return [clamp01(linearToSrgb(Math.max(0, r))), clamp01(linearToSrgb(Math.max(0, g))), clamp01(linearToSrgb(Math.max(0, bl)))];
}

/** CIEDE2000 (Sharma 2005). */
export function deltaE00(L1, a1, b1, L2, a2, b2) {
  const rad = Math.PI / 180;
  const C1 = Math.hypot(a1, b1);
  const C2 = Math.hypot(a2, b2);
  const Cm = (C1 + C2) / 2;
  const G = 0.5 * (1 - Math.sqrt(Cm ** 7 / (Cm ** 7 + 25 ** 7)));
  const ap1 = (1 + G) * a1;
  const ap2 = (1 + G) * a2;
  const Cp1 = Math.hypot(ap1, b1);
  const Cp2 = Math.hypot(ap2, b2);
  const hp1 = (Math.atan2(b1, ap1) / rad + 360) % 360;
  const hp2 = (Math.atan2(b2, ap2) / rad + 360) % 360;
  const dL = L2 - L1;
  const dC = Cp2 - Cp1;
  let dh;
  if (Cp1 * Cp2 === 0) dh = 0;
  else if (Math.abs(hp2 - hp1) <= 180) dh = hp2 - hp1;
  else dh = hp2 - hp1 > 180 ? hp2 - hp1 - 360 : hp2 - hp1 + 360;
  const dH = 2 * Math.sqrt(Cp1 * Cp2) * Math.sin((dh / 2) * rad);
  const Lm = (L1 + L2) / 2;
  const Cpm = (Cp1 + Cp2) / 2;
  let hm;
  if (Cp1 * Cp2 === 0) hm = hp1 + hp2;
  else if (Math.abs(hp1 - hp2) <= 180) hm = (hp1 + hp2) / 2;
  else hm = hp1 + hp2 < 360 ? (hp1 + hp2 + 360) / 2 : (hp1 + hp2 - 360) / 2;
  const T =
    1 -
    0.17 * Math.cos((hm - 30) * rad) +
    0.24 * Math.cos(2 * hm * rad) +
    0.32 * Math.cos((3 * hm + 6) * rad) -
    0.2 * Math.cos((4 * hm - 63) * rad);
  const dTheta = 30 * Math.exp(-(((hm - 275) / 25) ** 2));
  const Rc = 2 * Math.sqrt(Cpm ** 7 / (Cpm ** 7 + 25 ** 7));
  const Sl = 1 + (0.015 * (Lm - 50) ** 2) / Math.sqrt(20 + (Lm - 50) ** 2);
  const Sc = 1 + 0.045 * Cpm;
  const Sh = 1 + 0.015 * Cpm * T;
  const Rt = -Math.sin(2 * dTheta * rad) * Rc;
  return Math.sqrt((dL / Sl) ** 2 + (dC / Sc) ** 2 + (dH / Sh) ** 2 + Rt * (dC / Sc) * (dH / Sh));
}

/**
 * @param {number} L
 * @param {number} a
 * @param {number} b
 */
export function hexOfLab(L, a, b) {
  const [r, g, bl] = labToSrgb(L, a, b);
  return `#${[r, g, bl].map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`;
}

/** Canonical luma target: 0.95 * p^2.2 in linear light. */
export const canonY = (p) => 0.95 * p ** TONE_GAMMA;

/**
 * Piecewise-linear lookup on a knot table.
 * @param {number[]} table
 * @param {number} x
 */
export function atCurve(table, x) {
  const p = clamp01(x) * (table.length - 1);
  const i = Math.min(table.length - 2, Math.floor(p));
  return table[i] + (table[i + 1] - table[i]) * (p - i);
}

/**
 * Map a linear channel value through the anchor's quantile table to canonical luma.
 * @param {number[]} luma quantile values, evenly spaced in p
 * @param {number} Y
 */
export function cdfMap(luma, Y) {
  if (Y <= luma[0]) return canonY(0);
  if (Y >= luma[luma.length - 1]) return canonY(1);
  let lo = 0;
  let hi = luma.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (luma[mid] <= Y) lo = mid;
    else hi = mid;
  }
  const span = luma[hi] - luma[lo];
  const p = (lo + (span > 1e-12 ? (Y - luma[lo]) / span : 0)) / (luma.length - 1);
  return canonY(p);
}

/**
 * Apply the canonical-neutral anchor to one sRGB pixel.
 * @param {number} r
 * @param {number} g
 * @param {number} b
 * @param {{wb: [number, number, number], desat: number, luma: number[]}} anchor
 * @param {number[]} [out]
 * @returns {number[]}
 */
export function anchorPixel(r, g, b, anchor, out = [0, 0, 0]) {
  const lin = [srgbToLinear(r) * anchor.wb[0], srgbToLinear(g) * anchor.wb[1], srgbToLinear(b) * anchor.wb[2]];
  let R = cdfMap(anchor.luma, lin[0]);
  let G = cdfMap(anchor.luma, lin[1]);
  let B = cdfMap(anchor.luma, lin[2]);
  const Y = lumaLin(R, G, B);
  R = Y + (R - Y) * anchor.desat;
  G = Y + (G - Y) * anchor.desat;
  B = Y + (B - Y) * anchor.desat;
  out[0] = linearToSrgb(clamp01(R));
  out[1] = linearToSrgb(clamp01(G));
  out[2] = linearToSrgb(clamp01(B));
  return out;
}

/**
 * @param {number[]} table
 * @param {number} x
 */
function lut1dAt(table, x) {
  const p = clamp01(x) * (table.length - 1);
  const i = Math.min(table.length - 2, Math.floor(p));
  return table[i] + (table[i + 1] - table[i]) * (p - i);
}

/**
 * Trilinear lookup. Layout is red-major: `((r*size + g)*size + b)*3`.
 * @param {number[]} data
 * @param {number} size
 * @param {number} r
 * @param {number} g
 * @param {number} b
 * @param {number[]} out
 */
function lut3dAt(data, size, r, g, b, out) {
  const pos = (v) => clamp01(v) * (size - 1);
  const rf = pos(r);
  const gf = pos(g);
  const bf = pos(b);
  const r0 = Math.min(size - 2, Math.floor(rf));
  const g0 = Math.min(size - 2, Math.floor(gf));
  const b0 = Math.min(size - 2, Math.floor(bf));
  const fr = rf - r0;
  const fg = gf - g0;
  const fb = bf - b0;
  for (let c = 0; c < 3; c++) {
    let acc = 0;
    for (let dr = 0; dr < 2; dr++) {
      for (let dg = 0; dg < 2; dg++) {
        for (let db = 0; db < 2; db++) {
          const w = (dr ? fr : 1 - fr) * (dg ? fg : 1 - fg) * (db ? fb : 1 - fb);
          if (!w) continue;
          const idx = (((r0 + dr) * size + (g0 + dg)) * size + (b0 + db)) * 3 + c;
          acc += w * data[idx];
        }
      }
    }
    out[c] = acc;
  }
}

/**
 * Apply the full tree (anchor + ops, then `amount` blend) to one sRGB pixel.
 * @param {import('../schema/look.mjs').LookTree} tree
 * @param {ArrayLike<number>} rgb
 * @param {Uint8Array | number[]} [out]
 * @returns {Uint8Array | number[]}
 */
export function applyTree(tree, rgb, out = [0, 0, 0]) {
  const r0 = clamp01(rgb[0]);
  const g0 = clamp01(rgb[1]);
  const b0 = clamp01(rgb[2]);
  let [r, g, b] = anchorPixel(r0, g0, b0, tree.anchor.params);

  for (const op of tree.ops) {
    switch (op.op) {
      case 'channelMix': {
        const m = op.rows;
        const R = m[0][0] * r + m[0][1] * g + m[0][2] * b + m[0][3];
        const G = m[1][0] * r + m[1][1] * g + m[1][2] * b + m[1][3];
        const B = m[2][0] * r + m[2][1] * g + m[2][2] * b + m[2][3];
        r = clamp01(R);
        g = clamp01(G);
        b = clamp01(B);
        break;
      }
      case 'exposure': {
        const k = 2 ** op.value;
        r = clamp01(linearToSrgb(srgbToLinear(r) * k));
        g = clamp01(linearToSrgb(srgbToLinear(g) * k));
        b = clamp01(linearToSrgb(srgbToLinear(b) * k));
        break;
      }
      case 'contrast': {
        r = clamp01((r - 0.5) * op.value + 0.5);
        g = clamp01((g - 0.5) * op.value + 0.5);
        b = clamp01((b - 0.5) * op.value + 0.5);
        break;
      }
      case 'saturation': {
        const Y = lumaSrgb(r, g, b);
        r = clamp01(Y + (r - Y) * op.value);
        g = clamp01(Y + (g - Y) * op.value);
        b = clamp01(Y + (b - Y) * op.value);
        break;
      }
      case 'toneCurve': {
        const cr = op.r ?? op.all;
        const cg = op.g ?? op.all;
        const cb = op.b ?? op.all;
        if (!cr || !cg || !cb) throw new Error('toneCurve is missing channels');
        r = clamp01(atCurve(cr, r));
        g = clamp01(atCurve(cg, g));
        b = clamp01(atCurve(cb, b));
        break;
      }
      case 'lut1d': {
        r = clamp01(lut1dAt(op.r, r));
        g = clamp01(lut1dAt(op.g, g));
        b = clamp01(lut1dAt(op.b, b));
        break;
      }
      case 'lut3d': {
        const o = [0, 0, 0];
        lut3dAt(op.data, op.size, r, g, b, o);
        r = clamp01(o[0]);
        g = clamp01(o[1]);
        b = clamp01(o[2]);
        break;
      }
      default:
        throw new Error(`unknown look op: ${/** @type {{op: string}} */ (op).op}`);
    }
  }

  const a = tree.amount;
  if (a < 1) {
    r = r0 + (r - r0) * a;
    g = g0 + (g - g0) * a;
    b = b0 + (b - b0) * a;
  }
  out[0] = r;
  out[1] = g;
  out[2] = b;
  return out;
}

/**
 * Semantic readout of a tree. These numbers are derived, never stored in `ops`.
 * @param {import('../schema/look.mjs').LookTree} tree
 */
export function annotateTree(tree) {
  const lab = { L: 0, a: 0, b: 0 };
  const evalAt = (r, g, b) => {
    const o = applyTree(tree, [r, g, b]);
    return rgbToLab(o[0], o[1], o[2], lab);
  };
  const gray = (v) => evalAt(v, v, v);
  const black = gray(0);
  const mid = gray(0.5);
  const white = gray(1);
  const band = (v) => {
    const l = gray(v);
    return { L: round3(l.L), a: round3(l.a), b: round3(l.b) };
  };
  const chromaOf = (c) => {
    const o = applyTree(tree, c);
    const l = rgbToLab(o[0], o[1], o[2]);
    return Math.hypot(l.a, l.b);
  };
  const gains = {
    red: chromaOf([0.8, 0.1, 0.1]) / Math.max(1e-6, Math.hypot(...labOf([0.8, 0.1, 0.1]).slice(1))),
    green: chromaOf([0.1, 0.8, 0.1]) / Math.max(1e-6, Math.hypot(...labOf([0.1, 0.8, 0.1]).slice(1))),
    blue: chromaOf([0.1, 0.1, 0.8]) / Math.max(1e-6, Math.hypot(...labOf([0.1, 0.1, 0.8]).slice(1))),
  };
  const mix = tree.ops.find((o) => o.op === 'channelMix');
  const mixLeak = mix
    ? Math.abs(mix.rows[0][1]) + Math.abs(mix.rows[0][2]) + Math.abs(mix.rows[1][0]) +
      Math.abs(mix.rows[1][2]) + Math.abs(mix.rows[2][0]) + Math.abs(mix.rows[2][1])
    : 0;
  return {
    blackPoint: { L: round3(black.L), a: round3(black.a), b: round3(black.b) },
    midGrayL: round3(mid.L),
    whitePoint: { L: round3(white.L), a: round3(white.a), b: round3(white.b) },
    bands: { shadow: band(0.2), mid: band(0.5), high: band(0.8) },
    localChromaGains: {
      red: round3(gains.red),
      green: round3(gains.green),
      blue: round3(gains.blue),
    },
    mixLeak: round3(mixLeak),
    saturation: round3(tree.ops.find((o) => o.op === 'saturation')?.value ?? 1),
  };
}

/**
 * @param {[number, number, number]} rgb
 */
function labOf(rgb) {
  const l = rgbToLab(rgb[0], rgb[1], rgb[2]);
  return [l.L, l.a, l.b];
}

const round3 = (x) => Math.round(x * 1000) / 1000;

/**
 * Bake a `.cube` LUT from a tree.
 * @param {import('../schema/look.mjs').LookTree} tree
 * @param {number} [size]
 * @returns {string}
 */
export function cubeText(tree, size = 17) {
  const lines = [`TITLE "${tree.id}"`, `LUT_3D_SIZE ${size}`, 'DOMAIN_MIN 0 0 0', 'DOMAIN_MAX 1 1 1', ''];
  const b = [0, 0, 0];
  for (let ri = 0; ri < size; ri++) {
    for (let gi = 0; gi < size; gi++) {
      for (let bi = 0; bi < size; bi++) {
        // .cube is blue-major: red changes slowest, blue fastest.
        applyTree(tree, [ri / (size - 1), gi / (size - 1), bi / (size - 1)], b);
        lines.push(`${b[0].toFixed(6)} ${b[1].toFixed(6)} ${b[2].toFixed(6)}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * The reference evaluator. Hosts may wrap their own renderer, but must match
 * `apply` within the drift thresholds in SPEC-013 §10.2.
 */
export function createReferenceEvaluator() {
  return {
    /** @type {import('../providers/types.mjs').Evaluator['apply']} */
    apply(tree, rgb, out = [0, 0, 0]) {
      return applyTree(/** @type {import('../schema/look.mjs').LookTree} */ (tree), rgb, out);
    },
    /** @type {import('../providers/types.mjs').Evaluator['annotate']} */
    annotate(tree) {
      return annotateTree(/** @type {import('../schema/look.mjs').LookTree} */ (tree));
    },
    /** @type {import('../providers/types.mjs').Evaluator['compile']} */
    async compile(tree, target) {
      const parsed = LookTreeSchema.parse(tree);
      if (target === 'params' || target === 'json') {
        return { bytes: new TextEncoder().encode(JSON.stringify(parsed)), format: 'params' };
      }
      if (target === 'cube') {
        return { bytes: new TextEncoder().encode(cubeText(parsed, 17)), format: 'cube' };
      }
      throw new Error(`reference evaluator cannot compile to ${target}`);
    },
  };
}

/** @type {import('../providers/types.mjs').Evaluator} */
export const referenceEvaluator = createReferenceEvaluator();
