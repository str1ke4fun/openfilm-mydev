// `enrich-plan/0`: one gap, one tool, one price, one consent level. The plan
// binds to the source, card revision, tool version, provider version and
// params it was made for: evidence that moved makes it stale instead of
// silently applying to a different card.
import { sha256Hex, stableStringify } from '../hash.mjs';
import { consentFor } from './catalog.mjs';
import { quoteFor } from './pricing.mjs';

const PLAN_TTL_MS = 24 * 60 * 60 * 1000;

/** @param {Date | string | number} value */
const asDate = (value) => (value instanceof Date ? value : new Date(value));

/**
 * @param {{
 *   tagCard: { revision: number, source?: { sha256?: string } },
 *   field: string,
 *   tool: import('./catalog.mjs').ToolDef,
 *   source: { sha256: string, duration?: number },
 *   params?: Record<string, unknown>,
 *   durationSec?: number,
 *   prices?: ReturnType<import('./pricing.mjs').parsePrices> | null,
 *   providerVersion?: string | number | null,
 *   now?: Date | string
 * }} parts
 * @returns {Record<string, any>}
 */
export function buildPlan({
  tagCard,
  field,
  tool,
  source,
  params = {},
  durationSec,
  prices = null,
  providerVersion = null,
  now = new Date(),
}) {
  const at = asDate(now);
  const provider = providerVersion ?? null;
  // The full hash: a plan is filed by it, so a collision must be impossible.
  // A provider release is part of the measurement, so it is part of the hash.
  const bindingHash = sha256Hex(
    stableStringify({ cap: tool.cap ?? tool.id, version: tool.version, params, providerVersion: provider }),
  );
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
  const money = quoteFor(tool, { durationSec: durationSec ?? source.duration, prices }) ?? tool.cost.money;
  return {
    schema: 'enrich-plan/0',
    planId,
    field,
    tool: {
      id: tool.id,
      version: tool.version,
      cap: tool.cap,
      provider: tool.provider,
      providerVersion: provider,
    },
    cost: {
      class: tool.costClass,
      wallMs: tool.cost.wallMs,
      money,
      confidenceCap: tool.confidenceCap,
    },
    consent: consentFor(tool, { money, humanLimit: prices?.humanLimit }),
    effects: tool.cost.effects,
    binding: {
      sourceSha: source.sha256,
      revision: tagCard.revision,
      toolVersion: tool.version,
      providerVersion: provider,
      paramsHash: bindingHash,
    },
    createdAt: at.toISOString(),
    expiresAt: new Date(at.getTime() + PLAN_TTL_MS).toISOString(),
  };
}

/**
 * @param {{ binding: { sourceSha: string, revision: number, toolVersion?: number, providerVersion?: string | number | null },
 *   tool?: { providerVersion?: string | number | null }, expiresAt: string }} plan
 * @param {{ tagCard: { revision: number }, sourceSha: string, now?: Date | string,
 *   toolVersion?: number, providerVersion?: string | number | null }} current
 * @returns {{ ok: boolean, reason: string }}
 */
export function planMatches(plan, { tagCard, sourceSha, now = new Date(), toolVersion, providerVersion }) {
  if (plan.binding.sourceSha !== sourceSha) return { ok: false, reason: 'source-changed' };
  if (plan.binding.revision !== tagCard.revision) return { ok: false, reason: 'card-changed' };
  if (typeof toolVersion === 'number' && plan.binding.toolVersion !== undefined && plan.binding.toolVersion !== toolVersion) {
    return { ok: false, reason: 'tool-changed' };
  }
  if (providerVersion !== undefined
    && (plan.binding.providerVersion ?? plan.tool?.providerVersion ?? null) !== (providerVersion ?? null)) {
    return { ok: false, reason: 'provider-changed' };
  }
  if (Date.parse(plan.expiresAt) < asDate(now).getTime()) return { ok: false, reason: 'plan-expired' };
  return { ok: true, reason: '' };
}
