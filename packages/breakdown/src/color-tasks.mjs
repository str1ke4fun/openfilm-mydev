// The two task views (SPEC-012 §7): what to run next, and whether a fit may be accepted. Pure
// decisions over evidence — a low mean never overrides low coverage, and a missing number refuses.
import { paletteDistance } from './caps/color/palette.mjs';

export { paletteDistance };

/** SPEC-012 v0: nothing is accepted below this much of the 17³ output cube. */
export const MIN_FILL = 0.95;
/** §0.13: the ≤1.5 row additionally needs this fill; a thinner cube only reaches the tail row. */
export const ACCEPT_FILL = 0.98;
export const ACCEPT_MEAN = 1.5;
export const ACCEPT_OVER5 = 0.02;
export const TAIL_MEAN = 3;
export const P90_CHECK = 8;

/** @param {unknown} v @returns {number | null} */
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * @param {{
 *   fit?: { meanDE?: number, mean?: number, over5?: number, p90?: number } | null,
 *   coverage?: { fill?: number } | null
 * }} parts
 */
export function verdictOf({ fit = null, coverage = null } = {}) {
  const meanDE = num(fit?.meanDE ?? fit?.mean);
  const over5 = num(fit?.over5);
  const p90 = num(fit?.p90);
  const fill = num(coverage?.fill);

  /** @type {string[]} */
  const reasons = [];
  if (meanDE === null) reasons.push('residual-unknown');
  if (fill === null) reasons.push('coverage-unknown');
  if (meanDE === null || fill === null) {
    return { verdict: 'refuse', meanDE, over5, fill, reasons, next: ['more-samples', 'per-shot'] };
  }

  if (fill < MIN_FILL) {
    reasons.push('coverage-low');
    return { verdict: 'refuse', meanDE, over5, fill, reasons, next: ['more-samples', 'per-shot'] };
  }
  if (p90 !== null && p90 > P90_CHECK) reasons.push('p90-high');
  if (fill < ACCEPT_FILL) reasons.push('coverage-tail');

  if (meanDE <= ACCEPT_MEAN && over5 !== null && over5 <= ACCEPT_OVER5 && fill >= ACCEPT_FILL) {
    return { verdict: 'accept', meanDE, over5, fill, reasons, next: [] };
  }
  if (meanDE <= TAIL_MEAN) {
    reasons.push('tail-high');
    return { verdict: 'accept-tail', meanDE, over5, fill, reasons, next: [] };
  }
  reasons.push('residual-high');
  return { verdict: 'refuse', meanDE, over5, fill, reasons, next: ['more-samples', 'per-shot', 'bake-lut'] };
}

const PLAN_REASONS = new Set([
  'mixed-shots',
  'single-shot',
  'sparse-highlights',
  'near-neutral',
  'magenta-dominant',
  'flat-highlight-curve',
  'coverage-low',
]);

/**
 * The initial probe a card justifies. Global fitting is the default; mixed shots ask for per-shot,
 * which this package does not yet implement — the plan defers it instead of pretending it ran.
 * @param {{ warnings?: string[] } | null} card
 */
export function planBreakdown(card = null) {
  const warnings = Array.isArray(card?.warnings) ? card.warnings : [];
  const perShot = warnings.includes('mixed-shots');
  return {
    mode: perShot ? 'fitPerShot' : 'fitTree',
    caps: ['fitTree', 'evaluate', 'annotate', 'coverage'],
    ...(perShot ? { deferred: ['fitPerShot'] } : {}),
    reasons: warnings.filter((w) => PLAN_REASONS.has(w)),
  };
}

/**
 * Applying a source tree to a target clip (SPEC-012 §7.2). `amount` 0.75 is the RES-002 optimum;
 * the report must carry both the joint and the palette distance.
 * @param {{ sourceTree?: { id?: string } | null, targetCard?: { source?: { sha256?: string } } | null, amount?: number }} parts
 */
export function planApply({ sourceTree = null, targetCard = null, amount = 0.75 } = {}) {
  return {
    amount,
    caps: ['anchor', 'evaluate'],
    transfer: 'crossTransfer',
    compare: ['joint', 'palette'],
    source: sourceTree?.id ?? null,
    target: targetCard?.source?.sha256 ?? null,
  };
}
