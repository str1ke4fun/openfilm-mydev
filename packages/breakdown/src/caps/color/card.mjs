// `color-card/0` projection (SPEC-012 §3.3, §5.5): a material card measured, then named in the v0
// vocabulary. Pure — no frames, no engine. Dimensions the card did not measure stay `null`.
import { MaterialCardSchema } from '../../schema/card.mjs';
import { parseColorCard } from '../../schema/color-card.mjs';

const CAST_DISTANCE = 3;
const MAGENTA_DOMINANT = 0.6;
const SPARSE_HIGHLIGHTS_L = 60;
const NEAR_NEUTRAL_CHROMA = 4;
const MIXED_SHOTS_DELTA = 3;

/** @param {unknown} v @returns {number | null} */
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * The three-step scale the spec gives: `<lo` low, `[lo,hi)` mid, `>=hi` high.
 * @param {number | null} v @param {number} lo @param {number} hi
 */
function level(v, lo, hi) {
  if (v === null) return null;
  if (v < lo) return 'low';
  return v >= hi ? 'high' : 'mid';
}

/**
 * A zone cast is named only past ΔE 3 from neutral (SPEC-012 §3.3). Lab blue carries a positive
 * `a`, so a blue zone is called magenta only when its red content is at least 30 % of its blue —
 * the ratio the spec's own led-visualizer example has (a/|b| 0.31–0.55).
 * @param {[number, number] | null} ab
 */
function castOf(ab) {
  if (!ab) return null;
  const [a, b] = ab;
  if (Math.hypot(a, b) <= CAST_DISTANCE) return 'neutral';
  if (b >= 0) return a < 0 ? 'green' : 'warm';
  return a >= 0.3 * -b ? 'magenta' : 'cool';
}

/** @param {unknown} v */
function hueSharesOf(v) {
  if (!v || typeof v !== 'object') return null;
  const shares = /** @type {Record<string, unknown>} */ (v);
  const out = { warm: num(shares.warm), green: num(shares.green), cool: num(shares.cool), magenta: num(shares.magenta) };
  return Object.values(out).every((x) => x !== null) ? /** @type {{warm: number, green: number, cool: number, magenta: number}} */ (out) : null;
}

/** @param {unknown} v */
const zoneABOf = (v) =>
  Array.isArray(v) && v.length === 2 && num(v[0]) !== null && num(v[1]) !== null
    ? /** @type {[number, number]} */ ([v[0], v[1]])
    : null;

/**
 * Warnings are only what the card itself can prove. `mixed-shots` needs a measured
 * between-shot spread (`labels.shotSpread`, ΔE00) — a shot count alone is not evidence of mixing.
 * @param {{ labels: Record<string, unknown>, shots: number, hueShares: { magenta: number } | null, Lp95: number | null, chromaP50: number | null }} facts
 */
function warningsOf({ labels, shots, hueShares, Lp95, chromaP50 }) {
  /** @type {string[]} */
  const out = [];
  if (Lp95 !== null && Lp95 < SPARSE_HIGHLIGHTS_L) out.push('sparse-highlights');
  if (chromaP50 !== null && chromaP50 < NEAR_NEUTRAL_CHROMA) out.push('near-neutral');
  const spread = num(labels.shotSpread);
  if (spread !== null && spread > MIXED_SHOTS_DELTA) out.push('mixed-shots');
  if (shots === 1) out.push('single-shot');
  if (hueShares && hueShares.magenta > MAGENTA_DOMINANT) out.push('magenta-dominant');
  return out;
}

/**
 * @param {import('../../schema/card.mjs').MaterialCard} raw
 * @returns {import('../../schema/color-card.mjs').ColorCard}
 */
export function colorCardOf(raw) {
  const card = MaterialCardSchema.parse(raw);
  const labels = /** @type {Record<string, unknown>} */ (card.labels ?? {});
  const signature = /** @type {Record<string, unknown>} */ (card.signature ?? {});
  const Lp = Array.isArray(labels.Lp) ? labels.Lp.map(num) : [null, null, null];
  const [Lp5, Lp50, Lp95] = /** @type {(number | null)[]} */ (Lp);
  const dynamicRange = num(labels.dynamicRange) ?? (Lp5 !== null && Lp95 !== null ? Lp95 - Lp5 : null);
  const chromaP50 = num(labels.chromaP50) ?? num(labels.chromaMean);
  const hueShares = hueSharesOf(labels.hueShares);
  const shots = num(signature.shotCount) ?? card.runs.length;
  const duration = card.source.duration;

  return parseColorCard({
    schema: 'color-card/0',
    source: { sha256: card.source.sha256, duration },
    ...(card.tech ? { tech: card.tech } : {}),
    signature: {
      Lp5,
      Lp50,
      Lp95,
      contrast: num(labels.contrast),
      chromaP50,
      chromaP90: num(labels.chromaP90),
      shadowAB: zoneABOf(labels.shadowAB),
      midAB: zoneABOf(labels.midAB),
      highAB: zoneABOf(labels.highAB),
      hueShares,
    },
    ...(Array.isArray(signature.palette) ? { palette: signature.palette } : {}),
    shots: { cuts: Math.max(0, shots - 1), medianSeconds: shots > 0 ? duration / shots : duration },
    tags: {
      key: level(Lp50, 30, 60),
      contrast: level(dynamicRange, 40, 70),
      saturation: level(chromaP50, 8, 15),
      cast: { shadow: castOf(zoneABOf(labels.shadowAB)), mid: castOf(zoneABOf(labels.midAB)), high: castOf(zoneABOf(labels.highAB)) },
      hue: hueShares,
    },
    warnings: warningsOf({ labels, shots, hueShares, Lp95, chromaP50 }),
    coverage: card.coverage,
    costMs: card.costMs,
  });
}
