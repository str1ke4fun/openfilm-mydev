// The price table: the only place a money estimate may come from. The catalog
// ships no vendor prices; a project declares what its providers charge, in one
// currency, per minute of footage. A missing entry is unknown, not free.

const SCHEMA = 'enrich-prices/0';

/** @param {string} message @returns {never} */
function fail(message) {
  throw new Error(`invalid price table: ${message}`);
}

/**
 * Read and validate an `enrich-prices/0` table. Unknown fields survive.
 * @param {unknown} raw
 * @returns {{ schema: string, currency: string, humanLimit?: number,
 *   entries: Array<{ tool: string, perMinute: number, source: string, [field: string]: any }>,
 *   [field: string]: any }}
 */
export function parsePrices(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('expected an object');
  const table = /** @type {Record<string, any>} */ (raw);
  if (table.schema !== SCHEMA) fail(`schema must be '${SCHEMA}'`);
  if (typeof table.currency !== 'string' || !table.currency.trim()) fail('currency is required');
  if (!Array.isArray(table.entries)) fail('entries must be an array');
  if (table.humanLimit !== undefined
    && (typeof table.humanLimit !== 'number' || !Number.isFinite(table.humanLimit) || table.humanLimit < 0)) {
    fail('humanLimit must be a non-negative number');
  }
  const entries = table.entries.map((/** @type {any} */ entry, /** @type {number} */ index) => {
    if (!entry || typeof entry !== 'object') fail(`entries[${index}] must be an object`);
    if (typeof entry.tool !== 'string' || !entry.tool) fail(`entries[${index}].tool is required`);
    if (typeof entry.perMinute !== 'number' || !Number.isFinite(entry.perMinute) || entry.perMinute < 0) {
      fail(`entries[${index}].perMinute must be a non-negative number`);
    }
    if (typeof entry.source !== 'string' || !entry.source) fail(`entries[${index}].source is required`);
    return { ...entry };
  });
  return /** @type {any} */ ({ ...table, entries });
}

/** @param {number} value */
const round6 = (value) => Math.round(value * 1e6) / 1e6;

/**
 * What one tool would cost for a source of this length. `null` means the
 * table does not price it; it never means free.
 * @param {{ id: string }} tool
 * @param {{ durationSec?: number, prices?: ReturnType<typeof parsePrices> | null }} [options]
 * @returns {{ amount: number, currency: string, source: string } | null}
 */
export function quoteFor(tool, { durationSec, prices } = {}) {
  if (!prices || !tool) return null;
  const duration = Number(durationSec);
  if (!Number.isFinite(duration) || duration <= 0) return null;
  const entry = prices.entries.find((/** @type {any} */ candidate) => candidate.tool === tool.id);
  if (!entry) return null;
  return {
    amount: round6((entry.perMinute * duration) / 60),
    currency: prices.currency,
    source: entry.source,
  };
}
