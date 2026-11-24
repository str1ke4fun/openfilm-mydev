// Public API. `createBreakdown` wires the registry, reference evaluator and a
// store; capabilities stay host-independent and replaceable through providers.
import { Registry } from './registry.mjs';
import { registerColorCapabilities } from './caps/color/index.mjs';
import { registerAudioCapabilities } from './caps/audio/index.mjs';
import { referenceEvaluator } from './evaluator/reference.mjs';
import { createMemoryStore } from './store/memory.mjs';
import { createBudget } from './budget.mjs';
import { materialize, runCapabilities } from './materialize.mjs';
import { parseSourceRef } from './schema/source.mjs';

/**
 * @param {{
 *   providers?: import('./providers/types.mjs').Providers,
 *   evaluator?: import('./providers/types.mjs').Evaluator,
 *   store?: import('./providers/types.mjs').EvidenceStore,
 *   budget?: import('./budget.mjs').Budget,
 *   capabilities?: import('./registry.mjs').Capability[],
 *   registerBuiltins?: boolean
 * }} [options]
 */
export function createBreakdown({
  providers = {},
  evaluator = referenceEvaluator,
  store = /** @type {import('./providers/types.mjs').EvidenceStore} */ (createMemoryStore()),
  budget = createBudget(),
  capabilities = [],
  registerBuiltins = true,
} = {}) {
  const registry = new Registry();
  if (registerBuiltins) {
    registerColorCapabilities(registry);
    registerAudioCapabilities(registry);
  }
  for (const cap of capabilities) registry.register(cap);

  const engine = { registry, providers, evaluator, store, budget };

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

    /** @returns {{ id: string, version: number, cost: string, confidenceCap: string, deps: string[] }[]} */
    capabilities() {
      return registry.list().map(({ id, version, cost, confidenceCap, deps }) => ({
        id,
        version,
        cost,
        confidenceCap,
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
      const kind = id.startsWith('probe') || isAudioCap(id) ? 'audio' : 'color';
      const { results } = await runCapabilities(engine, [id], parsed, {
        params,
        target: target ?? (kind === 'audio' ? { type: 'file' } : { type: 'clip' }),
        budget,
      });
      const result = results.find((r) => r.cap.id === id);
      if (!result) throw new Error(`capability did not run: ${id}`);
      return result.records;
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
]);

/** @param {string} id */
function isAudioCap(id) {
  return AUDIO_CAPS.has(id);
}

// Convenience re-exports so a host can use one entry point.
export { Registry } from './registry.mjs';
export { createBudget, COST_LEVELS } from './budget.mjs';
export { createMemoryStore } from './store/memory.mjs';
export { createDirectoryStore } from './store/directory.mjs';
export { createReferenceEvaluator, referenceEvaluator } from './evaluator/reference.mjs';
export {
  createSyntheticFrameProvider,
  createSyntheticAudioProvider,
  syntheticSource,
  clickChannels,
  toneChannels,
  silenceChannels,
  mixChannels,
} from './providers/synthetic.mjs';
export { parseSourceRef } from './schema/source.mjs';
export { parseEvidenceSet } from './schema/evidence.mjs';
export { parseMaterialCard } from './schema/card.mjs';
export { SCHEMAS, JSON_SCHEMAS, jsonSchema } from './schema/index.mjs';
export { paramsHash, cacheKey, inputFingerprint } from './hash.mjs';
