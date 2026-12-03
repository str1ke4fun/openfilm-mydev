// @ts-check
/**
 * `.film/derived.json`: the index of derived assets (`derived-index/0`). The files live under `assets/derived/`; this
 * file is what makes them findable, and what stops a second `derive` from writing the same bytes again. A missing or
 * unreadable index reads empty and is reported: the files on disk are not deleted, only forgotten (a later `derive`
 * writes them again, and `--gc` collects what nothing references).
 */
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { writeAtomic } from '../studio/server/atomic.mjs';

export const DERIVED_SCHEMA = 'derived-index/0';
export const DERIVED_VERSION = 1;

/** @param {string} project */
export const derivedFile = (project) => join(project, '.film', 'derived.json');

/** @param {{ now?: number }} [options] */
export function emptyDerived({ now = Date.now() } = {}) {
  return { schema: DERIVED_SCHEMA, version: DERIVED_VERSION, updatedAt: new Date(now).toISOString(), assets: {} };
}

/** @param {unknown} raw */
function isIndex(raw) {
  return Boolean(raw) && typeof raw === 'object' && /** @type {any} */ (raw).schema === DERIVED_SCHEMA
    && /** @type {any} */ (raw).assets && typeof /** @type {any} */ (raw).assets === 'object';
}

/**
 * @param {string} project
 * @returns {Promise<{
 *   raw: any, file: string, corrupt: boolean,
 *   get(id: string): any | undefined,
 *   list(): any[],
 *   set(asset: any): void,
 *   remove(id: string): boolean,
 *   flush(): Promise<string>
 * }>}
 */
export async function openDerived(project) {
  const file = derivedFile(project);
  /** @type {any} */
  let raw;
  let corrupt = false;
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    if (isIndex(parsed)) raw = parsed;
    else {
      raw = emptyDerived();
      corrupt = true;
    }
  } catch (error) {
    raw = emptyDerived();
    corrupt = /** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT';
  }
  if (!raw.assets || typeof raw.assets !== 'object') raw.assets = {};
  let dirty = false;

  return {
    raw,
    file,
    corrupt,
    /** @param {string} id */
    get(id) {
      return raw.assets[id];
    },
    list() {
      return Object.values(raw.assets);
    },
    /** @param {any} asset */
    set(asset) {
      raw.assets[String(asset.id)] = { ...(raw.assets[String(asset.id)] ?? {}), ...asset };
      dirty = true;
    },
    /** @param {string} id */
    remove(id) {
      if (!raw.assets[id]) return false;
      delete raw.assets[id];
      dirty = true;
      return true;
    },
    /** @returns {Promise<string>} */
    async flush() {
      if (!dirty) return file;
      raw.schema = DERIVED_SCHEMA;
      raw.version = DERIVED_VERSION;
      raw.updatedAt = new Date().toISOString();
      await mkdir(dirname(file), { recursive: true });
      await writeAtomic(file, `${JSON.stringify(raw, null, 2)}\n`);
      dirty = false;
      return file;
    },
  };
}
