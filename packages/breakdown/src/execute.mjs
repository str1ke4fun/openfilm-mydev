// Runs a list of capability ids in dependency order and validates every record
// against the contract. Shared state means one decode per source pass.
import { createContext, createRunState } from './context.mjs';
import { EvidenceRecordSchema } from './schema/evidence.mjs';
import { createBudget } from './budget.mjs';

/** @type {Record<string, number>} */
const CONFIDENCE_RANK = { exact: 0, estimated: 1, model: 2, hypothesis: 3 };
const SPECIAL = new Set(['unsupported', 'unverified']);

/**
 * A capability's cap is the strongest confidence it may claim: a result may be weaker, never stronger.
 * @param {import('./registry.mjs').Capability} cap
 * @param {import('./schema/evidence.mjs').EvidenceRecord} record
 */
function assertConfidence(cap, record) {
  if (SPECIAL.has(record.confidence)) return;
  const got = CONFIDENCE_RANK[record.confidence];
  const max = CONFIDENCE_RANK[cap.confidenceCap];
  if (got == null || max == null || got < max) {
    throw new Error(`capability ${cap.id} returned confidence ${record.confidence}, stronger than its cap ${cap.confidenceCap}`);
  }
}

/**
 * Contract check applied to every capability result.
 * @param {import('./registry.mjs').Capability} cap
 * @param {import('./schema/evidence.mjs').EvidenceRecord[]} records
 */
export function validateCapabilityRecords(cap, records) {
  for (const record of records) {
    EvidenceRecordSchema.parse(record);
    assertConfidence(cap, record);
  }
}

/**
 * @param {{
 *   registry: import('./registry.mjs').Registry,
 *   ids: string[],
 *   source: import('./schema/source.mjs').SourceRef,
 *   target: import('./schema/evidence.mjs').EvidenceRecord['target'],
 *   targetFor?: (capId: string) => import('./schema/evidence.mjs').EvidenceRecord['target'],
 *   paramsFor?: (cap: import('./registry.mjs').Capability) => Record<string, unknown>,
 *   providers: import('./providers/types.mjs').Providers,
 *   evaluator: import('./providers/types.mjs').Evaluator,
 *   store: import('./providers/types.mjs').EvidenceStore,
 *   budget?: import('./budget.mjs').Budget,
 *   state?: ReturnType<typeof createRunState>
 * }} parts
 */
export async function executeCaps({
  registry,
  ids,
  source,
  target,
  targetFor = () => target,
  paramsFor = () => ({}),
  providers,
  evaluator,
  store,
  budget = createBudget(),
  state = createRunState(),
}) {
  const caps = registry.order(ids);
  /** @type {{ cap: import('./registry.mjs').Capability, records: import('./schema/evidence.mjs').EvidenceRecord[] }[]} */
  const results = [];
  for (const cap of caps) {
    const ctx = createContext({
      source,
      cap,
      target: targetFor(cap.id),
      params: paramsFor(cap),
      providers,
      evaluator,
      store,
      budget,
      derived: state.derived,
      frameMemo: state.frameMemo,
      pcmMemo: state.pcmMemo,
      probeMemo: state.probeMemo,
    });
    const records = await cap.run(ctx);
    validateCapabilityRecords(cap, records);
    // Dependent caps read the finished records instead of decoding again.
    state.derived.set(`records:${cap.id}`, records);
    results.push({ cap, records });
  }
  return { caps, results, state };
}
