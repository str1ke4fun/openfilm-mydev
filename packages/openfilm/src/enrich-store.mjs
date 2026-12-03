// @ts-check
/**
 * `.film/enrich-plans.json`: plans, approvals and the run ledger for enrichment. Evidence stays in
 * `.film/analysis/`; this file records who allowed what, what it cost, and whether it ran. Readers ignore unknown
 * fields and writers keep them.
 */
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { writeAtomic } from '../studio/server/atomic.mjs';

export const ENRICH_SCHEMA = 'enrich-plans/0';
export const ENRICH_VERSION = 1;
export const DEFAULT_DAILY_LIMIT = 50;

/** @typedef {{ plan: any, source: { sha256: string, duration?: number, id?: string }, status: string, consent: string,
 *   createdAt?: string, runAt?: string, actualCostMs?: number, error?: string, [field: string]: any }} PlanRecord */
/** @typedef {{ schema: string, version: number, at?: string, plans: Record<string, PlanRecord>,
 *   audit: Record<string, any>[], budget: { day: string, runs: number }, [field: string]: any }} EnrichBook */

/** @param {string} project */
export const enrichFile = (project) => join(project, '.film', 'enrich-plans.json');

/** @param {number} now */
export const dayOf = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

/**
 * @param {{ now?: number }} [options]
 * @returns {EnrichBook}
 */
export function emptyEnrich({ now = Date.now() } = {}) {
  return {
    schema: ENRICH_SCHEMA,
    version: ENRICH_VERSION,
    at: new Date(now).toISOString(),
    plans: {},
    audit: [],
    budget: { day: dayOf(now), runs: 0 },
  };
}

/** @param {unknown} raw @returns {raw is EnrichBook} */
function isBook(raw) {
  return Boolean(raw) && typeof raw === 'object' && /** @type {any} */ (raw).schema === ENRICH_SCHEMA
    && /** @type {any} */ (raw).version === ENRICH_VERSION && /** @type {any} */ (raw).plans
    && typeof /** @type {any} */ (raw).plans === 'object';
}

/**
 * The budget is per project and per UTC day. Exceeding it is reported, never silently downgraded.
 * @param {EnrichBook} book
 * @param {{ now?: number, limit?: number }} [options]
 */
export function checkBudget(book, { now = Date.now(), limit = DEFAULT_DAILY_LIMIT } = {}) {
  const day = dayOf(now);
  const runs = book?.budget?.day === day ? Number(book.budget.runs) || 0 : 0;
  return runs >= limit
    ? { ok: /** @type {const} */ (false), reason: 'budget-exceeded', used: runs, limit, day }
    : { ok: /** @type {const} */ (true), used: runs, limit, day };
}

/**
 * Count one run against today's budget, resetting yesterday's counter.
 * @param {EnrichBook} book @param {{ now?: number }} [options]
 */
export function noteRun(book, { now = Date.now() } = {}) {
  const day = dayOf(now);
  if (book.budget?.day !== day) book.budget = { day, runs: 0 };
  book.budget.runs = (Number(book.budget.runs) || 0) + 1;
  return book.budget;
}

/**
 * Open the ledger for one write session. The first write merges into what is on disk now. `corrupt` says the file
 * was there but unreadable.
 * @param {string} project
 * @returns {Promise<{
 *   raw: EnrichBook, file: string, corrupt: boolean,
 *   get(planId: string): PlanRecord | undefined,
 *   set(planId: string, record: PlanRecord): void,
 *   patch(fields: Partial<EnrichBook> & Record<string, any>): void,
 *   audit(entry: Record<string, any>): void,
 *   flush(): Promise<string>
 * }>}
 */
export async function openEnrich(project) {
  const file = enrichFile(project);
  /** @type {EnrichBook} */
  let raw;
  let corrupt = false;
  try {
    const text = await readFile(file, 'utf8');
    const parsed = JSON.parse(text);
    if (isBook(parsed)) raw = parsed;
    else {
      raw = emptyEnrich();
      corrupt = true;
    }
  } catch (error) {
    raw = emptyEnrich();
    corrupt = /** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT';
  }
  if (!raw.plans || typeof raw.plans !== 'object') raw.plans = {};
  if (!Array.isArray(raw.audit)) raw.audit = [];
  if (!raw.budget || typeof raw.budget !== 'object') raw.budget = { day: dayOf(), runs: 0 };
  let dirty = false;

  return {
    raw,
    file,
    corrupt,
    /** @param {string} planId */
    get(planId) {
      return raw.plans[planId];
    },
    /**
     * Merge one record; fields this writer does not know are kept.
     * @param {string} planId @param {PlanRecord} record
     */
    set(planId, record) {
      raw.plans[planId] = { ...(raw.plans[planId] ?? {}), ...record };
      dirty = true;
    },
    /** @param {Partial<EnrichBook> & Record<string, any>} fields */
    patch(fields) {
      Object.assign(raw, fields);
      dirty = true;
    },
    /** @param {Record<string, any>} entry */
    audit(entry) {
      raw.audit.push({ at: new Date().toISOString(), ...entry });
      if (raw.audit.length > 500) raw.audit = raw.audit.slice(-500);
      dirty = true;
    },
    /** @returns {Promise<string>} */
    async flush() {
      if (!dirty) return file;
      raw.schema = ENRICH_SCHEMA;
      raw.version = ENRICH_VERSION;
      raw.at = new Date().toISOString();
      await mkdir(dirname(file), { recursive: true });
      await writeAtomic(file, `${JSON.stringify(raw, null, 2)}\n`);
      dirty = false;
      return file;
    },
  };
}
