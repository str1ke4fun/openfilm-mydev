// Stable hashing for cache keys. Host-independent: no paths, clocks or environment.
import { createHash } from 'node:crypto';

/**
 * Deterministic JSON with sorted object keys. Typed arrays become plain arrays.
 * @param {unknown} value
 * @returns {string}
 */
export function stableStringify(value) {
  return JSON.stringify(normalize(value));
}

/**
 * @param {unknown} value
 * @returns {unknown}
 */
function normalize(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
    if (typeof value === 'bigint') return String(value);
    return value;
  }
  if (ArrayBuffer.isView(value)) {
    return Array.from(/** @type {ArrayLike<number>} */ (/** @type {unknown} */ (value)));
  }
  if (Array.isArray(value)) return value.map(normalize);
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = normalize(/** @type {Record<string, unknown>} */ (value)[key]);
  return out;
}

/**
 * @param {string | Uint8Array} input
 * @returns {string} lowercase hex
 */
export function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

/**
 * Hash of an implementation and its parameters. Changing the algorithm version
 * invalidates old cache entries without a manual purge.
 * @param {string} cap
 * @param {number} version
 * @param {Record<string, unknown>} [params]
 * @returns {string}
 */
export function paramsHash(cap, version, params = {}) {
  return sha256Hex(stableStringify({ cap, version, params })).slice(0, 16);
}

/**
 * Fingerprint of the input side of a capability: target range, upstream versions.
 * @param {...unknown} parts
 * @returns {string}
 */
export function inputFingerprint(...parts) {
  return sha256Hex(stableStringify(parts)).slice(0, 16);
}

/**
 * Cache key for one evidence record.
 * @param {{ source: string, cap: string, paramsHash: string, fingerprint?: string }} parts
 * @returns {string}
 */
export function cacheKey({ source, cap, paramsHash: ph, fingerprint = '' }) {
  return `${source}:${cap}:${ph}:${fingerprint}`;
}
