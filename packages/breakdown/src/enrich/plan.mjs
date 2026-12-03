// `enrich-plan/0`: one gap, one tool, one price, one consent level. The plan
// binds to the source and card revision it was made for: evidence that moved
// makes it stale instead of silently applying to a different card.
import { sha256Hex, stableStringify } from '../hash.mjs';
import { consentFor } from './catalog.mjs';

const PLAN_TTL_MS = 24 * 60 * 60 * 1000;

/** @param {Date | string | number} value */
const asDate = (value) => (value instanceof Date ? value : new Date(value));

/**
 * @param {{
 *   tagCard: { revision: number, source?: { sha256?: string } },
 *   field: string,
 *   tool: import('./catalog.mjs').ToolDef,
 *   source: { sha256: string },
 *   params?: Record<string, unknown>,
 *   now?: Date | string
 * }} parts
 * @returns {Record<string, any>}
 */
export function buildPlan({ tagCard, field, tool, source, params = {}, now = new Date() }) {
  const at = asDate(now);
  // The full hash: a plan is filed by it, so a collision must be impossible.
  const bindingHash = sha256Hex(stableStringify({ cap: tool.cap ?? tool.id, version: tool.version, params }));
  const planId = `ep_${sha256Hex(
    stableStringify({
      field,
      paramsHash: bindingHash,
      revision: tagCard.revision,
      source: source.sha256,
      tool: tool.id,
      version: tool.version,
    }),
  ).slice(0, 16)}`;
  return {
    schema: 'enrich-plan/0',
    planId,
    field,
    tool: { id: tool.id, version: tool.version, cap: tool.cap },
    cost: tool.cost,
    consent: consentFor(tool),
    binding: {
      sourceSha: source.sha256,
      revision: tagCard.revision,
      toolVersion: tool.version,
      paramsHash: bindingHash,
    },
    createdAt: at.toISOString(),
    expiresAt: new Date(at.getTime() + PLAN_TTL_MS).toISOString(),
  };
}

/**
 * @param {{ binding: { sourceSha: string, revision: number }, expiresAt: string }} plan
 * @param {{ tagCard: { revision: number }, sourceSha: string, now?: Date | string }} current
 * @returns {{ ok: boolean, reason: string }}
 */
export function planMatches(plan, { tagCard, sourceSha, now = new Date() }) {
  if (plan.binding.sourceSha !== sourceSha) return { ok: false, reason: 'source-changed' };
  if (plan.binding.revision !== tagCard.revision) return { ok: false, reason: 'card-changed' };
  if (Date.parse(plan.expiresAt) < asDate(now).getTime()) return { ok: false, reason: 'plan-expired' };
  return { ok: true, reason: '' };
}
