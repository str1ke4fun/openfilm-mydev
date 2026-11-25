// In-memory EvidenceStore for tests and short-lived hosts. Versioned like the
// directory store: `put` appends, `get` returns the highest version.
import { sha256Hex, stableStringify } from '../hash.mjs';

/**
 * @param {Record<string, import('../schema/evidence.mjs').EvidenceSet>} [seed]
 */
export function createMemoryStore(seed = {}) {
  /** @type {Map<string, Map<number, import('../schema/evidence.mjs').EvidenceSet>>} */
  const sets = new Map();
  /** @type {Map<string, import('../schema/card.mjs').MaterialCard>} */
  const cards = new Map();
  /** @type {Map<string, number>} */
  const counters = new Map();

  for (const [key, set] of Object.entries(seed)) {
    sets.set(key, new Map([[set.version, structuredClone(set)]]));
    counters.set(key, set.version);
  }

  /** @param {string} key */
  function versionsOf(key) {
    const byVersion = sets.get(key);
    return byVersion ? [...byVersion.keys()].sort((a, b) => a - b) : [];
  }

  return {
    /** @param {string} key */
    async get(key) {
      const versions = versionsOf(key);
      if (versions.length === 0) return null;
      const byVersion = sets.get(key);
      const latest = byVersion?.get(versions[versions.length - 1]);
      return latest ? structuredClone(latest) : null;
    },
    /**
     * @param {string} key
     * @param {import('../schema/evidence.mjs').EvidenceSet} set
     */
    async put(key, set) {
      const byVersion = sets.get(key) ?? new Map();
      const next = Math.max(counters.get(key) ?? 0, 0) + 1;
      const version = set.version > next ? set.version : next;
      byVersion.set(version, structuredClone({ ...set, version }));
      sets.set(key, byVersion);
      counters.set(key, version);
    },
    /**
     * @param {{ source?: string, cap?: string, since?: number, limit?: number }} [query]
     */
    async list(query = {}) {
      const out = [];
      for (const key of [...sets.keys()].sort()) {
        const versions = versionsOf(key);
        if (!versions.length) continue;
        const set = sets.get(key)?.get(versions[versions.length - 1]);
        if (!set) continue;
        if (query.source && set.source.sha256 !== query.source) continue;
        if (query.cap && !set.records.some((r) => r.cap === query.cap)) continue;
        out.push(structuredClone(set));
        if (query.limit && out.length >= query.limit) break;
      }
      return out;
    },
    /** @param {string} key */
    async versions(key) {
      return versionsOf(key);
    },
    /** @param {string} key */
    async getCard(key) {
      const card = cards.get(key);
      return card ? structuredClone(card) : null;
    },
    /**
     * @param {string} key
     * @param {import('../schema/card.mjs').MaterialCard} card
     */
    async putCard(key, card) {
      cards.set(key, structuredClone(card));
    },
    /** Test helper: a stable view of everything stored. */
    snapshot() {
      return {
        sets: [...sets.entries()].map(([key, byVersion]) => ({
          key,
          versions: [...byVersion.keys()].sort((a, b) => a - b),
          hash: sha256Hex(stableStringify([...byVersion.values()])),
        })),
        cards: [...cards.keys()].sort(),
      };
    },
  };
}

/** @typedef {ReturnType<typeof createMemoryStore>} MemoryStore */
