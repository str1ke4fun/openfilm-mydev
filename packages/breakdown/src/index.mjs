// Public API. `createBreakdown` wires the registry, reference evaluator and a
// store; capabilities stay host-independent and replaceable through providers.
import { Registry } from './registry.mjs';
import { registerColorCapabilities } from './caps/color/index.mjs';
import { registerVideoCapabilities } from './caps/video/index.mjs';
import { registerTextCapabilities } from './caps/text/index.mjs';
import { registerAudioCapabilities } from './caps/audio/index.mjs';
import { referenceEvaluator } from './evaluator/reference.mjs';
import { createMemoryStore } from './store/memory.mjs';
import { createBudget } from './budget.mjs';
import { executeCaps } from './execute.mjs';
import { cacheKey, inputFingerprint, paramsHash } from './hash.mjs';
import { materialize, runCapabilities } from './materialize.mjs';
import { parseSourceRef } from './schema/source.mjs';

/**
 * @param {{
 *   providers?: import('./providers/types.mjs').Providers,
 *   evaluator?: import('./providers/types.mjs').Evaluator,
 *   store?: import('./providers/types.mjs').EvidenceStore,
 *   budget?: import('./budget.mjs').Budget,
 *   capabilities?: import('./registry.mjs').Capability[],
 *   registerBuiltins?: boolean,
 *   calibrationId?: string
 * }} [options]
 */
export function createBreakdown({
  providers = {},
  evaluator = referenceEvaluator,
  store = /** @type {import('./providers/types.mjs').EvidenceStore} */ (createMemoryStore()),
  budget = createBudget(),
  capabilities = [],
  registerBuiltins = true,
  calibrationId,
} = {}) {
  if (calibrationId != null && (typeof calibrationId !== 'string' || !calibrationId)) {
    throw new Error('calibrationId must be a non-empty string');
  }
  const registry = new Registry();
  if (registerBuiltins) {
    registerColorCapabilities(registry);
    registerVideoCapabilities(registry);
    registerTextCapabilities(registry);
    registerAudioCapabilities(registry);
  }
  for (const cap of capabilities) registry.register(cap);

  const engine = { registry, providers, evaluator, store, budget, calibrationId };

  return {
    registry,
    providers,
    evaluator,
    store,
    budget,

    /**
     * Register one more capability. No core change is required.
     * @param {import('./registry.mjs').Capability} capability
     */
    register(capability) {
      registry.register(capability);
      return this;
    },

    /** @returns {{ id: string, version: number, cost: string, confidenceCap: string, failureModes: string[], deps: string[] }[]} */
    capabilities() {
      return registry.list().map(({ id, version, cost, confidenceCap, failureModes, deps }) => ({
        id,
        version,
        cost,
        confidenceCap,
        failureModes,
        deps,
      }));
    },

    /**
     * Run one capability (and its dependencies) against a source.
     * @param {string} id
     * @param {{
     *   source: import('./schema/source.mjs').SourceRef,
     *   params?: Record<string, unknown>,
     *   target?: import('./schema/evidence.mjs').EvidenceRecord['target'],
     *   budget?: import('./budget.mjs').Budget
     * }} options
     * @returns {Promise<import('./schema/evidence.mjs').EvidenceRecord[]>}
     */
    async run(id, { source, params, target, budget }) {
      const parsed = parseSourceRef(source);
      const { results } = await runCapabilities(engine, [id], parsed, {
        params,
        target: target ?? targetOf(kindOf(id)),
        budget,
      });
      const result = results.find((r) => r.cap.id === id);
      if (!result) throw new Error(`capability did not run: ${id}`);
      return result.records;
    },

    /**
     * Run one capability (and its dependencies) and persist the records under
     * the same cache key materialize() reads. A whole-file probe always re-runs:
     * it is how a host asks for fresher evidence. A range probe is a pure
     * function of source + target + params, so a stored hit is returned with
     * `cached: true` unless `force` is set.
     * @param {string} id
     * @param {{
     *   source: import('./schema/source.mjs').SourceRef,
     *   params?: Record<string, unknown>,
     *   target?: import('./schema/evidence.mjs').EvidenceRecord['target'],
     *   budget?: import('./budget.mjs').Budget,
     *   force?: boolean
     * }} options
     * @returns {Promise<{ id: string, records: import('./schema/evidence.mjs').EvidenceRecord[], caps: string[], costMs: number, cached: boolean }>}
     */
    async probe(id, { source, params = {}, target, budget, force = false }) {
      const parsed = parseSourceRef(source);
      const cap = registry.get(id);
      // A calibration id is part of the parameters: evidence measured under one
      // calibration must not be served to a caller running under another.
      if (calibrationId) params = { ...params, calibrationId };
      const t = target ?? targetOf(kindOf(id));
      const rangeMode = t.type === 'range';
      // A range probe still runs its whole-file dependencies on their natural
      // target; only the range caps are keyed by the range.
      const targetFor = (/** @type {string} */ capId) =>
        rangeMode && !capId.startsWith('range.') ? targetOf(kindOf(capId)) : t;
      const fingerprintFor = (/** @type {string} */ capId) =>
        inputFingerprint({ target: targetFor(capId), tech: parsed.tech, duration: parsed.duration });
      const keyFor = (/** @type {import('./registry.mjs').Capability} */ capEntry) =>
        cacheKey({
          source: parsed.sha256,
          cap: capEntry.id,
          paramsHash: paramsHash(capEntry.id, capEntry.version, params),
          fingerprint: fingerprintFor(capEntry.id),
        });

      if (rangeMode && !force) {
        const hit = await store.get(keyFor(cap));
        if (hit?.records?.length) {
          return {
            id: cap.id,
            records: hit.records,
            caps: registry.order([cap.id]).map((entry) => entry.id),
            costMs: 0,
            cached: true,
          };
        }
      }

      const runBudget = budget ?? engine.budget;
      for (const dependency of registry.order([cap.id])) {
        if (!runBudget.allows(dependency.cost)) {
          throw new Error(`capability not allowed by budget: ${dependency.id}`);
        }
      }
      const started = Date.now();
      const { results } = await executeCaps({
        registry,
        ids: [cap.id],
        source: parsed,
        target: t,
        targetFor,
        paramsFor: () => params,
        providers,
        evaluator,
        store,
        budget: runBudget,
      });
      if (runBudget.exceeded()) throw new Error(`budget exceeded while probing ${cap.id}`);

      for (const result of results) {
        // `unsupported` answers "not measured"; it is not evidence, so a probe
        // returns it without overwriting what the store holds.
        if (result.records.length && result.records.every((record) => record.confidence === 'unsupported')) continue;
        const key = keyFor(result.cap);
        const previous = await store.get(key);
        await store.put(key, {
          schema: 'evidence/0',
          source: { sha256: parsed.sha256, duration: parsed.duration },
          version: (previous?.version ?? 0) + 1,
          records: result.records,
          relations: [],
        });
      }

      const own = results.find((result) => result.cap.id === cap.id);
      return {
        id: cap.id,
        records: own ? own.records : [],
        caps: results.map((result) => result.cap.id),
        costMs: Date.now() - started,
        cached: false,
      };
    },

    /**
     * Generate material cards (idempotent; cache hits return stored records).
     * @param {import('./schema/source.mjs').SourceRef | import('./schema/source.mjs').SourceRef[]} sources
     * @param {{
     *   caps?: string[], kind?: 'color' | 'audio', budget?: import('./budget.mjs').Budget,
     *   store?: import('./providers/types.mjs').EvidenceStore,
     *   providers?: import('./providers/types.mjs').Providers,
     *   params?: Record<string, unknown>, force?: boolean
     * }} [options]
     */
    async materialize(sources, options = {}) {
      return materialize(engine, sources, options);
    },

    /**
     * Read a stored card, or materialize it if missing.
     * @param {import('./schema/source.mjs').SourceRef} source
     * @param {{ kind?: 'color' | 'audio', force?: boolean }} [options]
     */
    async card(source, { kind = 'color', force = false } = {}) {
      const parsed = parseSourceRef(source);
      const key = `${parsed.sha256}:${kind}`;
      if (!force && store.getCard) {
        const stored = await store.getCard(key);
        if (stored) return stored;
      }
      const { cards, skipped } = await materialize(engine, parsed, { kind, force });
      if (!cards.length) throw new Error(`no ${kind} card produced for ${parsed.id}: ${skipped.join(', ')}`);
      return cards[0];
    },
  };
}

const AUDIO_CAPS = new Set([
  'loudness',
  'silence',
  'stereo',
  'hpss',
  'onset',
  'tempo',
  'music_activity',
  'vad',
  'overlap',
  'energy_curve',
  'beatGrid',
  'sections',
  'chords',
  'melody',
  'stems',
  'events',
]);

/** @param {string} id */
export function isAudioCap(id) {
  return AUDIO_CAPS.has(id);
}

/** @param {string} id @returns {'color' | 'audio'} */
function kindOf(id) {
  return id.startsWith('probe') || isAudioCap(id) ? 'audio' : 'color';
}

/** @param {'color' | 'audio'} kind @returns {import('./schema/evidence.mjs').EvidenceRecord['target']} */
function targetOf(kind) {
  return kind === 'audio' ? { type: 'file' } : { type: 'clip' };
}

// Convenience re-exports so a host can use one entry point.
export { Registry } from './registry.mjs';
export { createBudget, COST_LEVELS } from './budget.mjs';
export { createMemoryStore } from './store/memory.mjs';
export { createDirectoryStore } from './store/directory.mjs';
export { createReferenceEvaluator, referenceEvaluator } from './evaluator/reference.mjs';
export { createFfmpegProviders, techFromFfprobe } from './providers/ffmpeg.mjs';
export {
  createSyntheticFrameProvider,
  createSyntheticOcrProvider,
  createSyntheticAudioProvider,
  syntheticSource,
  clickChannels,
  toneChannels,
  silenceChannels,
  mixChannels,
} from './providers/synthetic.mjs';
export { parseSourceRef } from './schema/source.mjs';
export { parseEvidenceSet } from './schema/evidence.mjs';
export {
  BOUNDARY_MODES,
  DerivedAssetSchema,
  DerivedIndexSchema,
  ProposalIndexSchema,
  RANGE_CLAIMS,
  PROPOSAL_STATUSES,
  RangeProposalSchema,
  RangeRefSchema,
  RangeValueError,
  derivationKey,
  derivedId,
  normalizeRange,
} from './schema/range.mjs';
export { parseMaterialCard } from './schema/card.mjs';
export { ColorCardSchema, parseColorCard } from './schema/color-card.mjs';
export { colorCardOf } from './caps/color/card.mjs';
export { colorTreeOf } from './caps/color/tree.mjs';
export { verdictOf, planBreakdown, planApply, paletteDistance } from './color-tasks.mjs';
export { gateCaps, refusalFor } from './eval-gate.mjs';
export { GATE_TABLE } from './eval/truth-table.mjs';
export { parseTagCard, TagCardSchema, FactSchema } from './schema/tag-card.mjs';
export { projectTagCard } from './tag-card.mjs';
export { WARNING_CODES, CONSUMER_ACTIONS, gate, stateOf, assertWarning, isWarning } from './validity.mjs';
export { DUPLICATE_LIMIT, FPS_FLOOR, jointOf } from './joint.mjs';
export { BIN_EDGES, CORPUS_LAYERS, bucketOf, calibrate, nominalScore } from './calibration.mjs';
export { ENRICH_TOOLS, toolsForField, consentFor } from './enrich/catalog.mjs';
export { buildPlan, planMatches } from './enrich/plan.mjs';
export { parsePrices, quoteFor } from './enrich/pricing.mjs';
export { SCHEMAS, JSON_SCHEMAS, jsonSchema } from './schema/index.mjs';
export { buildAudioMap, joinAudioVisual, queryAudioMap, segmentAt } from './audio-map.mjs';
export { paramsHash, cacheKey, inputFingerprint } from './hash.mjs';
