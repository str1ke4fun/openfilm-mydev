// @ts-check
/**
 * `.film/cards.json`: the derived read model of the material cards, keyed by project path. The facts stay in
 * `.film/analysis/`; this file is safe to delete and is rebuilt by `openfilm breakdown index`. Readers ignore unknown
 * fields and writers keep them, so an older CLI and a newer Studio can share one project.
 */
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { writeAtomic } from '../studio/server/atomic.mjs';
import { SUMMARY_VERSION } from './card-summary.mjs';

export const CARDS_SCHEMA = 'cards-index/0';
export const CARDS_VERSION = 1;

/** The six file states a reader may see. */
export const CARD_STATES = Object.freeze(['none', 'running', 'partial', 'done', 'stale', 'failed']);

/**
 * @typedef {{
 *   fp?: string, sha256?: string, size?: number, mtime?: number, kind?: 'video' | 'audio' | 'image',
 *   duration?: number, origin?: string, state?: string, at?: string, costMs?: number,
 *   warnings?: string[], coverage?: Record<string, any>, color?: any, audio?: any,
 *   [field: string]: any
 * }} CardEntry
 * @typedef {{ schema: string, version: number, summaryVersion?: number, at?: string, index?: any,
 *   media: Record<string, CardEntry>, [field: string]: any }} CardsIndex
 */

/** @param {string} project */
export const cardsFile = (project) => join(project, '.film', 'cards.json');

/**
 * @param {{ now?: number }} [options]
 * @returns {CardsIndex}
 */
export function emptyCards({ now = Date.now() } = {}) {
  return {
    schema: CARDS_SCHEMA,
    version: CARDS_VERSION,
    summaryVersion: SUMMARY_VERSION,
    at: new Date(now).toISOString(),
    index: { state: 'idle', done: 0, total: 0, by: 'cli' },
    media: {},
  };
}

/** @param {unknown} raw @returns {raw is CardsIndex} */
function isIndex(raw) {
  return Boolean(raw) && typeof raw === 'object' && /** @type {any} */ (raw).schema === CARDS_SCHEMA
    && /** @type {any} */ (raw).version === CARDS_VERSION && /** @type {any} */ (raw).media
    && typeof /** @type {any} */ (raw).media === 'object';
}

/**
 * Open the index for one write session. The first write merges into what is on disk now, so entries written by
 * another process in the meantime survive. `corrupt` says the file was there but unreadable.
 * @param {string} project
 * @returns {Promise<{
 *   raw: CardsIndex, file: string, corrupt: boolean,
 *   get(path: string): CardEntry | undefined,
 *   set(path: string, entry: CardEntry): void,
 *   patch(fields: Partial<CardsIndex> & Record<string, any>): void,
 *   flush(): Promise<string>
 * }>}
 */
export async function openCards(project) {
  const file = cardsFile(project);
  /** @type {CardsIndex} */
  let raw;
  let corrupt = false;
  try {
    const text = await readFile(file, 'utf8');
    const parsed = JSON.parse(text);
    if (isIndex(parsed)) raw = parsed;
    else {
      raw = emptyCards();
      corrupt = true;
    }
  } catch (error) {
    raw = emptyCards();
    corrupt = /** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT';
  }
  if (!raw.media || typeof raw.media !== 'object') raw.media = {};
  let dirty = false;

  return {
    raw,
    file,
    corrupt,
    /** @param {string} path */
    get(path) {
      return raw.media[path];
    },
    /**
     * Merge one entry; fields this writer does not know are kept.
     * @param {string} path @param {CardEntry} entry
     */
    set(path, entry) {
      raw.media[path] = { ...(raw.media[path] ?? {}), ...entry };
      dirty = true;
    },
    /** @param {Partial<CardsIndex> & Record<string, any>} fields */
    patch(fields) {
      Object.assign(raw, fields);
      dirty = true;
    },
    /** @returns {Promise<string>} */
    async flush() {
      if (!dirty) return file;
      raw.schema = CARDS_SCHEMA;
      raw.version = CARDS_VERSION;
      raw.summaryVersion = SUMMARY_VERSION;
      raw.at = new Date().toISOString();
      await mkdir(dirname(file), { recursive: true });
      await writeAtomic(file, `${JSON.stringify(raw, null, 2)}\n`);
      dirty = false;
      return file;
    },
  };
}

/**
 * The state to show for an entry now. A file whose size or time changed since the card was written is `stale`: its
 * numbers are still in the file but must not be read as this file's.
 * @param {CardEntry | undefined} entry
 * @param {{ size?: number, mtime?: number, [key: string]: any }} [now]
 * @returns {'none' | 'running' | 'partial' | 'done' | 'stale' | 'failed'}
 */
export function stateOf(entry, { size, mtime } = {}) {
  if (!entry || typeof entry !== 'object') return 'none';
  const changed = size != null && mtime != null && Number.isFinite(entry.size) && Number.isFinite(entry.mtime)
    && (entry.size !== size || entry.mtime !== mtime);
  if (changed) return 'stale';
  return CARD_STATES.includes(String(entry.state)) ? /** @type {any} */ (entry.state) : 'none';
}

/**
 * How much of the library has a card, and how many files the film uses without one.
 * @param {CardsIndex | null | undefined} index
 * @param {{ path: string, kind: string }[]} media
 * @param {string[]} usedPaths
 */
export function libraryCoverage(index, media, usedPaths = []) {
  const entries = index?.media ?? {};
  const current = new Map(media.map((file) => [file.path, file]));
  let total = 0;
  let analyzed = 0;
  for (const file of media) {
    if (file.kind !== 'video' && file.kind !== 'audio') continue;
    total++;
    if (stateOf(entries[file.path], file) === 'done') analyzed++;
  }
  let unanalyzedUsed = 0;
  for (const path of usedPaths) {
    const state = stateOf(entries[path], current.get(path));
    if (state === 'none' || state === 'failed' || state === 'stale') unanalyzedUsed++;
  }
  return { analyzed, total, unanalyzedUsed };
}
