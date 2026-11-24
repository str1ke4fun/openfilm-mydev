// Cost levels and a simple run budget. Capabilities declare cost; the scheduler
// refuses or degrades when the budget is exhausted. Pure, no IO.

/** @typedef {'S' | 'M' | 'L' | 'XL'} Cost */
/** @typedef {'stop' | 'degrade'} ExceedPolicy */

/** @type {readonly Cost[]} */
export const COST_LEVELS = Object.freeze(['S', 'M', 'L', 'XL']);

/**
 * @param {string} cost
 * @param {string} level
 * @returns {boolean}
 */
export function costAtMost(cost, level) {
  const a = COST_LEVELS.indexOf(/** @type {Cost} */ (cost));
  const b = COST_LEVELS.indexOf(/** @type {Cost} */ (level));
  if (a < 0 || b < 0) return false;
  return a <= b;
}

/**
 * @param {string} cost
 * @returns {Cost}
 */
export function costOf(cost) {
  if (!COST_LEVELS.includes(/** @type {Cost} */ (cost))) throw new Error(`unknown cost level: ${cost}`);
  return /** @type {Cost} */ (cost);
}

/**
 * A budget instance is passed through the context. `allows` answers whether a
 * capability of that cost may run; `consumed` tracks wall-clock.
 * @param {{
 *   level?: Cost,
 *   wallMs?: number,
 *   onExceed?: ExceedPolicy,
 *   now?: () => number
 * }} [options]
 */
export function createBudget({ level = 'L', wallMs = Number.POSITIVE_INFINITY, onExceed = 'stop', now = Date.now } = {}) {
  costOf(level);
  if (onExceed !== 'stop' && onExceed !== 'degrade') throw new Error(`unknown onExceed policy: ${onExceed}`);
  const startedAt = now();
  return {
    level,
    wallMs,
    onExceed,
    /**
     * @param {Cost} cost
     * @returns {boolean}
     */
    allows(cost) {
      if (!costAtMost(cost, level)) return false;
      return now() - startedAt < wallMs;
    },
    /** @returns {number} */
    elapsed() {
      return now() - startedAt;
    },
    /** @returns {boolean} */
    exceeded() {
      return now() - startedAt >= wallMs;
    },
  };
}

/** @typedef {ReturnType<typeof createBudget>} Budget */
