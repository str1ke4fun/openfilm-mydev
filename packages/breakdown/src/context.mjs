// Capability context assembly. A context is per capability run; the frame/PCM/
// probe memos and the `derived` map are shared across the capabilities of one
// materialize pass so a clip is decoded and fitted once.
import { paramsHash } from './hash.mjs';
import { collectFrames } from './frames.mjs';
import { stableStringify } from './hash.mjs';

/** @typedef {import('./providers/types.mjs').CapabilityContext} CapabilityContext */

/**
 * @param {{
 *   source: import('./schema/source.mjs').SourceRef,
 *   cap: import('./registry.mjs').Capability,
 *   target: import('./schema/evidence.mjs').EvidenceRecord['target'],
 *   params?: Record<string, unknown>,
 *   providers: import('./providers/types.mjs').Providers,
 *   evaluator: import('./providers/types.mjs').Evaluator,
 *   store: import('./providers/types.mjs').EvidenceStore,
 *   budget: import('./budget.mjs').Budget,
 *   derived?: Map<string, unknown>,
 *   frameMemo?: Map<string, Promise<import('./providers/types.mjs').Frame[]>>,
 *   pcmMemo?: Map<string, Promise<Float32Array[]>>,
 *   probeMemo?: Map<string, Promise<import('./schema/source.mjs').Tech>>
 * }} parts
 * @returns {CapabilityContext}
 */
export function createContext({
  source,
  cap,
  target,
  params = {},
  providers,
  evaluator,
  store,
  budget,
  derived = new Map(),
  frameMemo = new Map(),
  pcmMemo = new Map(),
  probeMemo = new Map(),
}) {
  const ph = paramsHash(cap.id, cap.version, params);

  /** @param {object} [opts] */
  const sampleFrames = async (opts = {}) => {
    const merged = { max: Number(params.maxFrames ?? 48), ...opts };
    const key = stableStringify(merged);
    let hit = frameMemo.get(key);
    if (!hit) {
      if (!providers.frame) throw new Error(`capability ${cap.id} needs a frame provider`);
      hit = collectFrames(providers.frame, source, merged);
      frameMemo.set(key, hit);
    }
    return hit;
  };

  /** @param {object} [opts] */
  const pcm = async (opts = {}) => {
    const key = stableStringify(opts);
    let hit = pcmMemo.get(key);
    if (!hit) {
      if (!providers.audio) throw new Error(`capability ${cap.id} needs an audio provider`);
      hit = providers.audio.pcm(source, /** @type {any} */ (opts));
      pcmMemo.set(key, hit);
    }
    return hit;
  };

  const probe = async () => {
    let hit = probeMemo.get('tech');
    if (!hit) {
      const provider = providers.probe ?? providers.audio;
      if (!provider) throw new Error(`capability ${cap.id} needs a media probe provider`);
      hit = provider.probe(source);
      probeMemo.set('tech', hit);
    }
    return hit;
  };

  return {
    source,
    target,
    params,
    paramsHash: ph,
    providers,
    evaluator,
    store,
    budget,
    sampleFrames,
    pcm,
    probe,
    derived,
  };
}

/**
 * Shared run state for one source pass.
 */
export function createRunState() {
  return {
    derived: /** @type {Map<string, unknown>} */ (new Map()),
    frameMemo: /** @type {Map<string, Promise<import('./providers/types.mjs').Frame[]>>} */ (new Map()),
    pcmMemo: /** @type {Map<string, Promise<Float32Array[]>>} */ (new Map()),
    probeMemo: /** @type {Map<string, Promise<import('./schema/source.mjs').Tech>>} */ (new Map()),
  };
}
