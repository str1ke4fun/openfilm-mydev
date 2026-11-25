// Directory EvidenceStore: one JSON file per version, laid out like
// `<dir>/<sha256>/<cap>/<paramsHash>.v<n>.json`. Old versions are kept.
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseEvidenceSet } from '../schema/evidence.mjs';
import { parseMaterialCard } from '../schema/card.mjs';

/** Filesystem-safe path segment. */
const safe = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '_');

/**
 * @param {string} key  `<sha256>:<cap>:<paramsHash>:<fingerprint>`
 */
function parts(key) {
  const [sha, cap, ph, fp = ''] = key.split(':');
  return { sha: safe(sha), cap: safe(cap), ph: safe(ph), fp: safe(fp) };
}

/**
 * @param {string} dir
 * @param {string} key
 */
function fileBase(dir, key) {
  const p = parts(key);
  return join(dir, p.sha, p.cap, p.fp ? `${p.ph}.${p.fp}` : p.ph);
}

/**
 * @param {string} key
 */
function cardFile(dir, key) {
  const [sha, kind = 'card'] = key.split(':');
  return join(dir, 'cards', `${safe(sha)}.${safe(kind)}.json`);
}

/**
 * @param {{ dir: string }} options
 */
export function createDirectoryStore({ dir }) {
  /**
   * @param {string} key
   * @returns {Promise<number[]>}
   */
  async function versions(key) {
    const base = fileBase(dir, key);
    const folder = join(base, '..');
    const prefix = `${base.split(/[\\/]/).pop()}.v`;
    let names;
    try {
      names = await readdir(folder);
    } catch {
      return [];
    }
    return names
      .filter((n) => n.startsWith(prefix) && n.endsWith('.json'))
      .map((n) => Number(n.slice(prefix.length, -'.json'.length)))
      .filter((n) => Number.isInteger(n) && n > 0)
      .sort((a, b) => a - b);
  }

  /**
   * @param {string} key
   * @param {number} version
   */
  async function readVersion(key, version) {
    const base = fileBase(dir, key);
    const text = await readFile(`${base}.v${version}.json`, 'utf8');
    return parseEvidenceSet(JSON.parse(text));
  }

  return {
    /** @param {string} key */
    async get(key) {
      const all = await versions(key);
      if (!all.length) return null;
      return readVersion(key, all[all.length - 1]);
    },
    /**
     * @param {string} key
     * @param {import('../schema/evidence.mjs').EvidenceSet} set
     */
    async put(key, set) {
      const all = await versions(key);
      const version = Math.max(all[all.length - 1] ?? 0, set.version ?? 0) + 1;
      const base = fileBase(dir, key);
      await mkdir(join(base, '..'), { recursive: true });
      await writeFile(`${base}.v${version}.json`, `${JSON.stringify({ ...set, version }, null, 2)}\n`, 'utf8');
    },
    /**
     * @param {{ source?: string, cap?: string, since?: number, limit?: number }} [query]
     */
    async list(query = {}) {
      /** @type {import('../schema/evidence.mjs').EvidenceSet[]} */
      const out = [];
      let shas = [];
      try {
        shas = await readdir(dir);
      } catch {
        return out;
      }
      for (const sha of shas.sort()) {
        if (sha === 'cards' || query.source && sha !== safe(query.source)) continue;
        let caps = [];
        try {
          caps = await readdir(join(dir, sha));
        } catch {
          continue;
        }
        for (const cap of caps.sort()) {
          if (query.cap && cap !== safe(query.cap)) continue;
          const files = (await readdir(join(dir, sha, cap))).filter((n) => n.endsWith('.json'));
          if (!files.length) continue;
          const latest = files.sort((a, b) => versionOf(a) - versionOf(b)).pop();
          if (!latest) continue;
          const set = parseEvidenceSet(JSON.parse(await readFile(join(dir, sha, cap, latest), 'utf8')));
          out.push(set);
          if (query.limit && out.length >= query.limit) return out;
        }
      }
      return out;
    },
    versions,
    /** @param {string} key */
    async getCard(key) {
      try {
        const text = await readFile(cardFile(dir, key), 'utf8');
        return parseMaterialCard(JSON.parse(text));
      } catch {
        return null;
      }
    },
    /**
     * @param {string} key
     * @param {import('../schema/card.mjs').MaterialCard} card
     */
    async putCard(key, card) {
      const file = cardFile(dir, key);
      await mkdir(join(file, '..'), { recursive: true });
      await writeFile(file, `${JSON.stringify(card, null, 2)}\n`, 'utf8');
    },
  };
}

/** @param {string} name */
function versionOf(name) {
  const m = /\.v(\d+)\.json$/.exec(name);
  return m ? Number(m[1]) : 0;
}

/** @typedef {ReturnType<typeof createDirectoryStore>} DirectoryStore */
