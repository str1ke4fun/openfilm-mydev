// @ts-check
/**
 * The analysis index: a projection of `.film/analysis/`, one entry per source
 * and capability with the latest stored version. It is rebuilt from the store,
 * never the other way round. `digest` covers content only (not the build time),
 * so a rebuild over the same evidence compares equal.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/** Kept in step with `ANALYSIS_DIR` in breakdown-host.mjs. */
const ANALYSIS_DIR = '.film/analysis';
const SCHEMA = 'analysis-index/0';
const VERSIONED = /\.v(\d+)\.json$/;

/** @param {string} project */
const analysisDir = (project) => join(resolve(project), ...ANALYSIS_DIR.split('/'));

/** @param {string} name */
const versionOf = (name) => {
  const match = VERSIONED.exec(name);
  return match ? Number(match[1]) : 0;
};

/**
 * Canonical JSON: object keys sorted, so a digest does not depend on insertion order.
 * @param {unknown} value
 * @returns {string}
 */
export function stable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => stable(item)).join(',')}]`;
  const entries = Object.keys(value)
    .filter((key) => /** @type {any} */ (value)[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stable(/** @type {any} */ (value)[key])}`);
  return `{${entries.join(',')}}`;
}

/** @param {unknown} body */
const digestOf = (body) => createHash('sha256').update(stable(body)).digest('hex');

/** @param {unknown} value @returns {value is Record<string, any>} */
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * @param {{ project: string }} parts
 */
export function createAnalysisIndexer({ project }) {
  const dir = analysisDir(project);
  const file = join(dir, 'index.json');

  /**
   * Walk the store and describe its latest evidence. A missing directory is an
   * empty index, not an error: nothing has been analysed yet.
   * @returns {Promise<Record<string, any>>}
   */
  async function build() {
    /** @type {Record<string, any>} */
    const sources = {};
    /** @type {string[]} */
    let shas = [];
    try {
      shas = await readdir(dir);
    } catch (error) {
      if (/** @type {any} */ (error).code !== 'ENOENT') throw error;
    }
    for (const sha of shas.sort()) {
      if (sha === 'cards' || !/^[A-Za-z0-9._-]+$/.test(sha)) continue;
      let caps = [];
      try {
        caps = await readdir(join(dir, sha));
      } catch {
        continue; // a file such as index.json, not a source folder
      }
      /** @type {Record<string, any>} */
      const byCap = {};
      for (const cap of caps.sort()) {
        if (!/^[A-Za-z0-9._-]+$/.test(cap)) continue;
        let names = [];
        try {
          names = (await readdir(join(dir, sha, cap))).filter((name) => VERSIONED.test(name));
        } catch {
          continue;
        }
        if (!names.length) continue;
        names.sort((a, b) => versionOf(a) - versionOf(b));
        const latest = names[names.length - 1];
        let set;
        try {
          set = JSON.parse(await readFile(join(dir, sha, cap, latest), 'utf8'));
        } catch {
          continue; // a broken file is not evidence; rebuilding tells the truth
        }
        const records = Array.isArray(set?.records) ? set.records : [];
        /** @type {Record<string, number>} */
        const confidence = {};
        /** @type {Set<string>} */
        const paramsHashes = new Set();
        for (const record of records) {
          const level = typeof record?.confidence === 'string' ? record.confidence : 'unknown';
          confidence[level] = (confidence[level] ?? 0) + 1;
          if (typeof record?.paramsHash === 'string') paramsHashes.add(record.paramsHash);
        }
        byCap[cap] = {
          version: versionOf(latest),
          file: `${sha}/${cap}/${latest}`,
          records: records.map((/** @type {any} */ record) => String(record?.evidenceId ?? '')).filter(Boolean),
          confidence,
          paramsHashes: [...paramsHashes].sort(),
        };
      }
      if (Object.keys(byCap).length) sources[sha] = { caps: byCap };
    }
    const body = { schema: SCHEMA, sources };
    return { ...body, generatedAt: new Date().toISOString(), digest: digestOf(body) };
  }

  /**
   * Replace the index atomically. The index is derived data: a crash during the
   * write leaves the previous index, never half of a new one.
   * @param {Record<string, any>} index
   */
  async function write(index) {
    await mkdir(dir, { recursive: true });
    const temp = `${file}.tmp-${process.pid}`;
    await writeFile(temp, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
    await rename(temp, file);
  }

  /**
   * Read the stored index, or `null` when it is missing or not an index.
   * @returns {Promise<Record<string, any> | null>}
   */
  async function read() {
    let parsed;
    try {
      parsed = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      return null;
    }
    if (!isObject(parsed) || parsed.schema !== SCHEMA || !isObject(parsed.sources) || typeof parsed.digest !== 'string') return null;
    return parsed;
  }

  return { build, write, read, file };
}
