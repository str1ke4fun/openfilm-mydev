// `tag-card`: a projection of the evidence store, not a second source of
// truth. Each declared field resolves to one of the six fact states; the card
// also says what could fill a gap and what the current evidence may be used
// for. Nothing here invents a value for a field that was never measured.
import { gate, CONSUMER_ACTIONS } from './validity.mjs';
import { jointOf } from './joint.mjs';
import { toolsForField, consentFor } from './enrich/catalog.mjs';
import { paramsHash } from './hash.mjs';

/**
 * @typedef {{ key: string, caps: string[], requiredFor: string[], needs?: (providers: any) => boolean, missing?: string }} FieldSpec
 * @typedef {{ state: string, confidence?: string, evidence: string[], value?: Record<string, unknown>, reason?: string,
 *   warnings?: string[] }} Fact
 */

/** The declared fields, in card order. `needs` answers "can this environment measure it at all". */
export const FIELDS = Object.freeze([
  { key: 'structure', caps: ['shots'], requiredFor: ['cut-by-shot', 'search', 'style-report'], needs: (p) => Boolean(p.frame?.frames || p.frame?.scenes), missing: 'no-frame-provider' },
  { key: 'cadence', caps: ['cadence'], requiredFor: ['speed-change'], needs: (p) => Boolean(p.frame?.frames), missing: 'no-frame-provider' },
  { key: 'motion', caps: ['motion', 'kenburns'], requiredFor: ['style-report'], needs: (p) => Boolean(p.frame?.frames), missing: 'no-frame-provider' },
  { key: 'overlays', caps: ['overlays'], requiredFor: ['clean-reuse'], needs: (p) => Boolean(p.frame?.frames), missing: 'no-frame-provider' },
  { key: 'text', caps: ['ocr', 'packaging'], requiredFor: ['search', 'clean-reuse'], needs: (p) => Boolean(p.frame?.ocr), missing: 'no-ocr-provider' },
  { key: 'subject', caps: ['composition'], requiredFor: ['reframe'], needs: (p) => Boolean(p.frame?.faces), missing: 'no-face-provider' },
  { key: 'audio', caps: ['probeAudio', 'loudness', 'silence', 'music_activity'], requiredFor: ['search', 'style-report'], needs: (p) => Boolean(p.audio?.pcm), missing: 'no-audio-provider' },
  { key: 'beat', caps: ['beatGrid', 'tempo', 'onset'], requiredFor: ['music-structure-edit'], needs: (p) => Boolean(p.audio?.pcm), missing: 'no-audio-provider' },
  { key: 'sections', caps: ['sections'], requiredFor: ['music-structure-edit'], needs: (p) => Boolean(p.audio?.pcm), missing: 'no-audio-provider' },
  { key: 'color', caps: ['stats', 'palette'], requiredFor: ['style-report'], needs: (p) => Boolean(p.frame?.frames), missing: 'no-frame-provider' },
]);

/** Which field backs each consumer action. `null` means the action reads the whole card. */
const AFFORDANCES = Object.freeze([
  { id: 'display', field: null },
  { id: 'search', field: 'structure' },
  { id: 'cut-by-shot', field: 'structure' },
  { id: 'speed-change', field: 'cadence' },
  { id: 'reframe', field: 'subject' },
  { id: 'clean-reuse', field: 'text' },
  { id: 'delete-source', field: 'structure' },
  { id: 'style-report', field: 'color' },
  { id: 'music-structure-edit', field: 'sections' },
]);

const STRENGTH = { exact: 0, estimated: 1, model: 2, hypothesis: 3, unverified: 4 };

/** @param {import('./schema/evidence.mjs').EvidenceRecord} record */
const rank = (record) => STRENGTH[record.confidence] ?? 5;

/**
 * One field from its records and the environment.
 * @param {FieldSpec} spec
 * @param {import('./schema/evidence.mjs').EvidenceRecord[]} records
 * @param {any} providers
 * @returns {Fact}
 */
function factOf(spec, records, providers) {
  const present = records.filter((record) => spec.caps.includes(record.cap));
  const usable = present.filter((record) => record.confidence !== 'unsupported').sort((a, b) => rank(a) - rank(b));

  if (usable.length) {
    const best = usable[0];
    const state = best.confidence === 'exact' || best.confidence === 'estimated' ? 'known' : 'partial';
    const value = best.m ?? best.l ?? best.md;
    const warnings = [...new Set(usable.flatMap((record) => record.warnings ?? []))].sort();
    return {
      state,
      confidence: best.confidence,
      evidence: usable.map((record) => record.evidenceId),
      ...(value ? { value } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
  }

  if (present.length) {
    // The capability ran and said it cannot measure: that is an answer.
    const warning = present.flatMap((record) => record.warnings ?? [])[0];
    return { state: 'unsupported', confidence: 'unsupported', evidence: [], reason: warning ?? 'unsupported' };
  }

  if (providers && spec.needs && !spec.needs(providers)) {
    return { state: 'unsupported', confidence: 'unsupported', evidence: [], reason: spec.missing ?? 'unsupported' };
  }
  return { state: 'unknown', evidence: [], reason: 'not-probed' };
}

/** @param {string} field @param {string} state @param {string} reason @param {string[]} requiredFor @param {any} providers */
function unknownOf(field, state, reason, requiredFor, providers) {
  const options = state === 'unknown' ? toolsForField(field, { providers }) : [];
  return {
    field,
    state,
    reason,
    requiredFor,
    options: options.map((tool) => ({
      tool: tool.id,
      provider: tool.provider ?? null,
      costClass: tool.costClass,
      wallMs: tool.cost.wallMs,
      money: tool.cost.money,
      consent: consentFor(tool),
    })),
  };
}

/**
 * @param {{
 *   source: { sha256: string, duration?: number, tech?: Record<string, unknown> },
 *   records: import('./schema/evidence.mjs').EvidenceRecord[],
 *   providers?: any,
 *   cards?: unknown[],
 *   enrichments?: Record<string, unknown>[],
 *   now?: Date | string
 * }} parts
 */
export function projectTagCard({ source, records = [], providers = {}, enrichments = [], now = new Date() }) {
  const at = now instanceof Date ? now : new Date(now);
  // Cross-capability confidence: the card reads the adjusted projection, while
  // every producer record stays exactly as it was measured and stored.
  const adjusted = jointOf(records);
  /** @type {Record<string, Fact>} */
  const facts = {};
  /** @type {Record<string, unknown>[]} */
  const unknowns = [];
  const warnings = new Set();

  for (const spec of FIELDS) {
    const fact = factOf(spec, adjusted, providers);
    for (const warning of /** @type {string[]} */ (fact.warnings ?? [])) warnings.add(warning);
    facts[spec.key] = {
      state: fact.state,
      ...(fact.confidence ? { confidence: fact.confidence } : {}),
      evidence: fact.evidence,
      ...(fact.value ? { value: fact.value } : {}),
      ...(fact.reason ? { reason: fact.reason } : {}),
    };
    if (fact.state === 'unknown' || fact.state === 'unsupported' || fact.state === 'partial') {
      unknowns.push(unknownOf(spec.key, fact.state, String(fact.reason ?? 'partial'), spec.requiredFor, providers));
    }
  }

  const affordances = AFFORDANCES.map(({ id, field }) => {
    const fact = field ? facts[field] : null;
    const confidence = fact?.confidence ?? 'unsupported';
    const verdict = gate(id, {
      confidence,
      warnings: /** @type {string[]} */ (fact?.warnings ?? []),
      ...(fact?.evidence?.length ? { evidenceId: fact.evidence[0] } : {}),
    });
    const reason = verdict.reason || (fact?.state !== 'known' ? String(fact?.reason ?? '') : '');
    return {
      id,
      status: verdict.status,
      gate: CONSUMER_ACTIONS[id].minState ?? 'any',
      evidence: /** @type {string[]} */ (fact?.evidence ?? []),
      ...(reason ? { reason } : {}),
    };
  });

  const caps = [...new Set(records.map((record) => record.cap))].sort();
  return {
    schema: 'tag-card/1',
    source: {
      sha256: source.sha256,
      duration: Number(source.duration) || 0,
      ...(source.tech ? { tech: source.tech } : {}),
    },
    revision: 1 + records.length,
    createdAt: at.toISOString(),
    layers: { base: { caps }, enrichments },
    facts,
    unknowns,
    affordances,
    warnings: [...warnings].sort(),
    provenance: { engine: 'breakdown', policy: 'consent/1', paramsHash: paramsHash('tag-card', 1) },
  };
}
