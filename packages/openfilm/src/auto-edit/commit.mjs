/**
 * Controlled film writes, the project lock and the authoritative operation ledger (SPEC-031 §3, §6.3; SPEC-024 §5).
 *
 * Every controlled write (`commitFilm`) follows one fixed order inside the cross-process project lock:
 * validate -> reconcile/replay an existing opId -> re-authorize, check task revision, dependencies and base hash ->
 * compute the after text -> fsync intent -> fsync before/after/dependency snapshots -> replace film.html atomically ->
 * append and fsync the authoritative ledger event -> write the rebuildable receipt. The ledger `.film/ops.jsonl` is the
 * sole authority; receipts and task progress are projections that can always be rebuilt from it.
 *
 * Nothing here imports Studio's `film.mjs` (that file re-exports these helpers), so the module has no cycle.
 */
import { randomBytes } from 'node:crypto';
import { hostname as osHostname } from 'node:os';
import { link, mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  AutoEditError, isAutoEditError, AUTO_EDIT_DIR, OPS_FILE, FILM_FILE, filmHashOf, filmRevOf, requireHash, normalizeHash,
  hashCanonical, isoNow, writeAtomic, appendLineDurable, writeJsonAtomic, dependencySummary, statOrNull,
  filmContentHashOf, contentRevOf,
} from './core.mjs';
import { readFilm, readFilmFile, filmHtml } from '../film-doc.mjs';
import { applyOps, EditError } from '../../studio/server/ops.mjs';

/** @typedef {import('../../studio/server/ops.mjs').FilmValue} FilmValue */
/** @typedef {import('../../studio/server/ops.mjs').Op} Op */

export const OP_EVENT_SCHEMA = 'openfilm.op-event/1';
export const OP_INTENT_SCHEMA = 'openfilm.op-intent/1';
export const OP_RECEIPT_SCHEMA = 'openfilm.op-receipt/1';
export const OP_STATE_SCHEMA = 'openfilm.op-state/1';
export const LOCK_FILE = '.film/film.lock';
export const FAILPOINT_EXIT_CODE = 86;

const OPS_DIR = `${AUTO_EDIT_DIR}/operations`;
const TASKS_DIR = `${AUTO_EDIT_DIR}/tasks`;
const DEFAULT_WAIT_MS = 10000;
const DEFAULT_STALE_MS = 60000;
const HOSTNAME = osHostname();
const FAILPOINTS = new Set([
  'before-intent-fsync',
  'after-intent-fsync',
  'after-snapshot-fsync',
  'after-film-replace-before-ops-append',
  'after-ops-append-before-receipt',
]);
const AUTHORITATIVE_KINDS = new Set(['commit', 'undo']);
const EVENT_KINDS = new Set(['commit', 'undo', 'recover', 'abort']);
const OPID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,127}$/;
const ACTOR_KINDS = new Set(['agent', 'user', 'host']);

const sleep = (/** @type {number} */ ms) => new Promise((done) => setTimeout(done, ms));
const asNowFn = (/** @type {any} */ now) => (typeof now === 'function' ? now : () => (typeof now === 'number' ? now : Date.now()));

/* ── ids, paths, small helpers ───────────────────────────────────────────── */

/** Validate an operation id and return it unchanged (':' is allowed, e.g. `undo:cut-1`). */
export function validateOpId(/** @type {unknown} */ opId) {
  if (typeof opId !== 'string' || !OPID_RE.test(opId)) {
    throw new AutoEditError('invalid-opid', 'opId must match [A-Za-z0-9][A-Za-z0-9._:@+-]{0,127}', {
      exitCode: 2, where: 'opId', expected: '[A-Za-z0-9][A-Za-z0-9._:@+-]{0,127}', actual: opId ?? null,
    });
  }
  if (encodeURIComponent(opId).length > 200) {
    throw new AutoEditError('invalid-opid', 'opId is too long when encoded for a directory name', { exitCode: 2, where: 'opId', actual: opId });
  }
  return opId;
}

/** Filesystem-safe directory name of an opId (':' is not valid in Windows file names, so `undo:x` becomes `undo%3Ax`). */
export const opDirName = (/** @type {string} */ opId) => encodeURIComponent(validateOpId(opId));

/** Absolute directory holding one operation's snapshots: `.film/auto-edit/operations/<opId>/`. */
export const operationDir = (/** @type {string} */ root, /** @type {string} */ opId) => join(resolve(root), OPS_DIR, opDirName(opId));

const opsDirOf = (/** @type {string} */ root) => join(root, OPS_DIR);
const tasksDirOf = (/** @type {string} */ root) => join(root, TASKS_DIR);
const ledgerPathOf = (/** @type {string} */ root) => join(root, OPS_FILE);
const filmPathOf = (/** @type {string} */ root) => join(root, FILM_FILE);
const lockPathOf = (/** @type {string} */ root) => join(root, LOCK_FILE);
const taskDirOf = (/** @type {string} */ root, /** @type {string} */ taskId) => join(root, TASKS_DIR, encodeURIComponent(taskId));

const hasInverse = (/** @type {unknown} */ inverse) => (Array.isArray(inverse) ? inverse.length > 0 : inverse != null && inverse !== false);

async function readJsonSafe(/** @type {string} */ file) {
  /** @type {string} */
  let raw;
  try { raw = await readFile(file, 'utf8'); }
  catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return { exists: false, value: null, corrupt: false, raw: null };
    throw e;
  }
  try { return { exists: true, value: JSON.parse(raw), corrupt: false, raw }; }
  catch { return { exists: true, value: null, corrupt: true, raw }; }
}

async function readCurrent(/** @type {string} */ root) {
  let text;
  try { text = await readFile(filmPathOf(root), 'utf8'); }
  catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') text = '';
    else throw e;
  }
  const hash = filmHashOf(text);
  return { text, hash, rev: filmRevOf(hash) };
}

function normalizeActorInfo(/** @type {any} */ actor) {
  if (actor == null) return { kind: 'user', id: null, authorizationRef: null };
  if (typeof actor === 'string') {
    const m = /^(agent|user|host)(?::(.*))?$/.exec(actor.trim());
    if (m) return { kind: /** @type {'agent'|'user'|'host'} */ (m[1]), id: m[2] ?? null, authorizationRef: null };
    return { kind: 'user', id: actor, authorizationRef: null };
  }
  if (typeof actor !== 'object') {
    throw new AutoEditError('invalid-request', 'actor must be an object or "kind:id" string', { exitCode: 2, where: 'actor', actual: actor });
  }
  const kind = actor.kind ?? 'user';
  if (!ACTOR_KINDS.has(kind)) {
    throw new AutoEditError('invalid-request', 'actor.kind must be agent, user or host', { exitCode: 2, where: 'actor.kind', actual: kind });
  }
  return {
    kind,
    id: actor.id != null && actor.id !== '' ? String(actor.id) : null,
    authorizationRef: actor.authorizationRef ?? null,
    policyRev: actor.policyRev ?? null,
  };
}

const actorStringOf = (/** @type {{ kind: string, id: string | null }} */ info) => (info.id ? `${info.kind}:${info.id}` : info.kind);

/* ── cross-process project lock ──────────────────────────────────────────── */

function pidAlive(/** @type {number} */ pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return /** @type {NodeJS.ErrnoException} */ (e).code === 'EPERM'; }
}

async function readLockFile(/** @type {string} */ path) {
  let raw;
  try { raw = await readFile(path, 'utf8'); }
  catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return { exists: false, raw: null, info: null };
    throw e;
  }
  /** @type {any} */
  let info = null;
  try { info = JSON.parse(raw); } catch { info = null; }
  if (!info || typeof info !== 'object' || !Number.isInteger(info.pid) || typeof info.token !== 'string' || typeof info.hostname !== 'string' || typeof info.createdAt !== 'number') {
    info = null;
  }
  return { exists: true, raw, info };
}

async function tryCreateLock(/** @type {string} */ path, /** @type {string} */ token, /** @type {number} */ createdAt) {
  /** @type {import('node:fs/promises').FileHandle} */
  let h;
  try { h = await open(path, 'wx'); }
  catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'EEXIST') return null;
    throw e;
  }
  const body = `${JSON.stringify({ pid: process.pid, hostname: HOSTNAME, token, createdAt })}\n`;
  try {
    await h.writeFile(body);
    await h.sync();
  } finally {
    await h.close();
  }
  return { path, token, createdAt, pid: process.pid, hostname: HOSTNAME };
}

/**
 * A lock is stale only when its owner is proven gone: on this host the pid must be dead (ESRCH), a live owner is
 * never stolen; a lock from another host (or an unreadable lock) is stale only after the lease age exceeds `staleMs`.
 * No heartbeat is written (optional in the design): same-host owners are fenced by pid liveness instead.
 * @param {string} path @param {{ exists: boolean, raw: string | null, info: any }} lock @param {number} staleMs @param {number} now
 */
async function lockIsStale(path, lock, staleMs, now) {
  if (!lock.info) {
    const s = await statOrNull(path);
    const age = s ? now - s.mtimeMs : 0;
    return age > staleMs;
  }
  if (lock.info.hostname === HOSTNAME) return !pidAlive(lock.info.pid);
  const lastBeat = typeof lock.info.updatedAt === 'number' ? lock.info.updatedAt : lock.info.createdAt;
  return now - lastBeat > staleMs;
}

async function stealStaleLock(/** @type {string} */ path, /** @type {string} */ staleRaw) {
  const q = `${path}.stale-${process.pid}-${randomBytes(4).toString('hex')}`;
  try { await rename(path, q); }
  catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return false;
    throw e;
  }
  let raw = null;
  try { raw = await readFile(q, 'utf8'); } catch { raw = null; }
  if (raw !== staleRaw) {
    /* the lock changed between our inspection and the rename: put it back */
    try { await rename(q, path); }
    catch { try { await link(q, path); } catch {} }
    try { await unlink(q); } catch {}
    return false;
  }
  try { await unlink(q); } catch {}
  return true;
}

async function acquireLock(/** @type {string} */ root, { waitMs = DEFAULT_WAIT_MS, staleMs = DEFAULT_STALE_MS, now = Date.now } = {}) {
  const path = lockPathOf(root);
  await mkdir(dirname(path), { recursive: true });
  const token = randomBytes(16).toString('hex');
  const clock = asNowFn(now);
  const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
  let delay = 5;
  for (;;) {
    const createdAt = clock();
    const made = await tryCreateLock(path, token, createdAt);
    if (made) return made;
    const lock = await readLockFile(path);
    if (!lock.exists) continue;
    const checkedAt = clock();
    if (await lockIsStale(path, lock, staleMs, checkedAt)) {
      if (await stealStaleLock(path, /** @type {string} */ (lock.raw))) {
        const again = await tryCreateLock(path, token, clock());
        if (again) return again;
        continue;
      }
    }
    if (Date.now() >= deadline) {
      const owner = lock.info ? { pid: lock.info.pid, hostname: lock.info.hostname, createdAt: lock.info.createdAt } : null;
      throw new AutoEditError('film-locked', `film lock is held${owner ? ` by pid ${owner.pid} on ${owner.hostname}` : ''}`, {
        retryable: true, exitCode: 3, where: 'film.lock', data: { code: 'busy', owner, waitMs },
      });
    }
    const left = Math.max(0, deadline - Date.now());
    await sleep(Math.min(delay, left > 0 ? left : 1));
    delay = Math.min(Math.round(delay * 1.4) + 2, 80);
  }
}

async function releaseLock(/** @type {{ path: string, token: string }} */ lock) {
  const current = await readLockFile(lock.path);
  if (!current.exists || !current.info || current.info.token !== lock.token) return false;
  try { await unlink(lock.path); return true; } catch { return false; }
}

/**
 * Run `work` while holding the cross-process project lock `<root>/.film/film.lock`.
 * The lock is created with `open(..., 'wx')` and its JSON `{ pid, hostname, token, createdAt }` is fsynced. Busy locks
 * wait with backoff until `waitMs`, then throw `AutoEditError('film-locked')` (exitCode 3, retryable, data.code 'busy').
 * A stale lock is taken over only when its same-host owner pid is confirmed dead, or a foreign/unreadable lock is older
 * than `staleMs`; release only removes the file when our token still matches.
 * @template T
 * @param {string} root
 * @param {() => T | Promise<T>} work
 * @param {{ waitMs?: number, staleMs?: number, now?: () => number }} [options]
 * @returns {Promise<T>}
 */
export async function withFilmLock(root, work, { waitMs = DEFAULT_WAIT_MS, staleMs = DEFAULT_STALE_MS, now = Date.now } = {}) {
  if (typeof root !== 'string' || !root) throw new AutoEditError('invalid-project', 'project root is required', { exitCode: 2 });
  if (typeof work !== 'function') throw new AutoEditError('invalid-request', 'work must be a function', { exitCode: 2 });
  const absRoot = resolve(root);
  const lock = await acquireLock(absRoot, { waitMs, staleMs, now });
  try {
    return await work();
  } finally {
    await releaseLock(lock);
  }
}

/* ── the authoritative ledger (.film/ops.jsonl) ──────────────────────────── */

/**
 * Parse `.film/ops.jsonl`. Never writes or repairs the file. Stops at the first bad line or duplicate authoritative
 * opId and returns `corrupted: { line, reason, ... }` (1-based line number; reasons: invalid-json, invalid-event,
 * missing-opid, duplicate-opid). Raw text is returned untouched so callers can preserve it for manual recovery.
 * @param {string} root
 * @returns {Promise<{ events: any[], corrupted?: { line: number, reason: string, [k: string]: unknown }, raw: string }>}
 */
export async function readOpsLedger(root) {
  const absRoot = resolve(root);
  let raw = '';
  try { raw = await readFile(ledgerPathOf(absRoot), 'utf8'); }
  catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'ENOENT') throw e;
  }
  /** @type {any[]} */
  const events = [];
  /** @type {{ line: number, reason: string, [k: string]: unknown } | undefined} */
  let corrupted;
  /** @type {Map<string, number>} */
  const seen = new Map();
  if (raw) {
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      let ev;
      try { ev = JSON.parse(line); }
      catch (e) {
        corrupted = { line: i + 1, reason: 'invalid-json', message: e instanceof Error ? e.message : String(e), rawLine: line.slice(0, 500) };
        break;
      }
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
        corrupted = { line: i + 1, reason: 'invalid-event', rawLine: line.slice(0, 500) };
        break;
      }
      if (typeof ev.opId !== 'string' || !ev.opId) {
        corrupted = { line: i + 1, reason: 'missing-opid', rawLine: line.slice(0, 500) };
        break;
      }
      if (typeof ev.kind !== 'string' || !EVENT_KINDS.has(ev.kind)) {
        corrupted = { line: i + 1, reason: 'invalid-event', opId: ev.opId, rawLine: line.slice(0, 500) };
        break;
      }
      if (AUTHORITATIVE_KINDS.has(ev.kind)) {
        const firstLine = seen.get(ev.opId);
        if (firstLine !== undefined) {
          corrupted = { line: i + 1, reason: 'duplicate-opid', opId: ev.opId, firstLine, rawLine: line.slice(0, 500) };
          break;
        }
        seen.set(ev.opId, i + 1);
      }
      events.push(ev);
    }
  }
  return { events, ...(corrupted ? { corrupted } : {}), raw };
}

/* ── request hash ────────────────────────────────────────────────────────── */

/**
 * Canonical idempotency key of a request: ops + taskId + candidateId (plus kind/undoOf when not a plain commit).
 * Base hash, time, actor and budget are deliberately excluded so a retry with a stale baseline is classified by CAS
 * (`base-stale`), never as id reuse (`opid-reused`).
 * @param {{ taskId?: string | null, candidateId?: string | null, ops?: Op[] | null, kind?: string, undoOf?: string | null, afterText?: string }} [r]
 */
export function computeRequestHash({ taskId = null, candidateId = null, ops = null, kind = 'commit', undoOf = null, afterText } = {}) {
  const k = kind ?? 'commit';
  /** @type {Record<string, unknown>} */
  const payload = { taskId: taskId ?? null, candidateId: candidateId ?? null, ops: ops ?? null };
  if (k !== 'commit') payload.kind = k;
  if (k === 'undo' && undoOf != null) payload.undoOf = undoOf;
  if (ops == null && typeof afterText === 'string') payload.afterTextHash = filmHashOf(afterText);
  return hashCanonical(payload);
}

/* ── diff / inverse fallbacks (edits.mjs supplies the real ones when present) ── */

function clipsById(/** @type {any} */ value) {
  /** @type {Map<string, any>} */
  const map = new Map();
  for (const track of value?.tracks ?? []) {
    for (const clip of track?.clips ?? []) if (clip && typeof clip.id === 'string') map.set(clip.id, clip);
  }
  return map;
}

/** Minimal structural diff used when edits.mjs has no `diffFilm`. */
export function fallbackDiff(/** @type {any} */ beforeValue, /** @type {any} */ afterValue) {
  const before = clipsById(beforeValue);
  const after = clipsById(afterValue);
  /** @type {{ id: string, change: 'added' | 'removed' | 'changed', before?: any, after?: any }[]} */
  const clips = [];
  const ids = [...new Set([...before.keys(), ...after.keys()])].sort();
  for (const id of ids) {
    const b = before.get(id);
    const a = after.get(id);
    if (!b) clips.push({ id, change: 'added', after: a });
    else if (!a) clips.push({ id, change: 'removed', before: b });
    else if (canonicalJson(b) !== canonicalJson(a)) clips.push({ id, change: 'changed', before: b, after: a });
  }
  const stageChanged = canonicalJson(beforeValue?.stage ?? null) !== canonicalJson(afterValue?.stage ?? null);
  const trackAttrs = (/** @type {any} */ v) => (v?.tracks ?? []).map((/** @type {any} */ t) => ({ attrs: t.attrs ?? null, locked: t.locked ?? false, hidden: t.hidden ?? false, muted: t.muted ?? false, captions: t.captions ?? null }));
  const trackShapeChanged = canonicalJson(trackAttrs(beforeValue)) !== canonicalJson(trackAttrs(afterValue));
  return {
    schema: 'openfilm.film-diff/1',
    changed: clips.length > 0 || stageChanged || trackShapeChanged,
    clips,
    stageChanged,
    tracksChanged: trackShapeChanged,
  };
}

const CLIP_DIRECT_PROPS = new Set(['at', 'time', 'box', 'size', 'volume', 'speed', 'overrides', 'src', 'style', 'attrs']);

/**
 * Best-effort inverse ops for the common single-clip edits, used only when edits.mjs does not export
 * `inverseForOps`. Returns an ops array, or null when any op cannot be inverted safely.
 */
export function fallbackInverseOps(/** @type {any} */ beforeValue, /** @type {Op[] | null | undefined} */ ops) {
  if (!Array.isArray(ops) || !ops.length) return null;
  const before = clipsById(beforeValue);
  /** @type {Map<string, number>} */
  const trackIndex = new Map();
  (beforeValue?.tracks ?? []).forEach((/** @type {any} */ t, /** @type {number} */ i) => t?.clips?.forEach((/** @type {any} */ c) => { if (c?.id) trackIndex.set(c.id, i); }));
  /** @type {Op[]} */
  const inverse = [];
  for (const op of [...ops].reverse()) {
    if (!op || typeof op !== 'object') return null;
    if (op.op === 'set') {
      const clip = before.get(op.clip);
      if (!clip) return null;
      inverse.push({ op: 'set', clip: op.clip, field: op.field, value: clip[op.field] ?? null });
    } else if (op.op === 'stage') {
      inverse.push({ op: 'stage', w: beforeValue?.stage?.w ?? 1920, h: beforeValue?.stage?.h ?? 1080 });
    } else if (op.op === 'props') {
      if (!Array.isArray(op.edits) || !op.edits.length) return null;
      /** @type {any[]} */
      const edits = [];
      for (const e of op.edits) {
        const clip = before.get(e.clip);
        if (!clip) return null;
        let prev;
        if (CLIP_DIRECT_PROPS.has(e.prop)) prev = clip[e.prop] ?? null;
        else if (e.prop === 'start') prev = Array.isArray(clip.time) ? clip.time[0] ?? 0 : 0;
        else if (e.prop === 'end') prev = Array.isArray(clip.time) && clip.time.length === 2 ? clip.time[1] : null;
        else if (e.prop === 'link') prev = clip.attrs?.['data-link'] ?? null;
        else if (e.prop === 'props') prev = clip.attrs?.['data-props'] ?? null;
        else return null;
        edits.push({ clip: e.clip, prop: e.prop, value: prev });
      }
      inverse.push({ op: 'props', edits });
    } else if (op.op === 'move') {
      const clip = before.get(op.clip);
      if (!clip) return null;
      const t = trackIndex.get(op.clip);
      inverse.push({ op: 'move', clip: op.clip, at: Number(clip.at ?? 0), ...(t != null ? { track: t } : {}) });
    } else if (op.op === 'track') {
      const t = beforeValue?.tracks?.[op.track];
      if (!t) return null;
      inverse.push({ op: 'track', track: op.track, field: op.field, value: Boolean(t[op.field]) });
    } else if (op.op === 'captions') {
      inverse.push({ op: 'uncaptions', src: op.captions?.src });
    } else if (op.op === 'uncaptions') {
      const at = (beforeValue?.tracks ?? []).findIndex((/** @type {any} */ t) => t?.captions?.src === op.src);
      if (at < 0) return null;
      inverse.push({ op: 'captions', at, captions: beforeValue.tracks[at].captions });
    } else {
      return null;
    }
  }
  return inverse;
}

let editHelpersCache = null;
async function loadEditHelpers(/** @type {any} */ provided = null) {
  if (provided && typeof provided === 'object') return provided;
  if (editHelpersCache) return editHelpersCache;
  try {
    const mod = await import('./edits.mjs');
    if (mod && typeof mod === 'object') editHelpersCache = mod;
    return editHelpersCache;
  } catch {
    return null;
  }
}

async function resolveDiffInverse(/** @type {any} */ beforeValue, /** @type {any} */ afterValue, /** @type {Op[] | null} */ ops, /** @type {any} */ request) {
  const helpers = await loadEditHelpers(request._editHelpers);
  let diff = request.diff;
  if (diff === undefined) {
    let computed;
    if (helpers && typeof helpers.diffFilm === 'function') {
      try { computed = await helpers.diffFilm(beforeValue, afterValue); } catch { computed = undefined; }
    }
    if (computed === undefined) computed = fallbackDiff(beforeValue, afterValue);
    diff = computed;
  }
  let inverse = request.inverse;
  if (inverse === undefined) {
    let computed;
    if (ops && helpers && typeof helpers.inverseForOps === 'function') {
      try { computed = await helpers.inverseForOps(beforeValue, ops, afterValue); } catch { computed = undefined; }
      if (computed && typeof computed === 'object' && !Array.isArray(computed) && Array.isArray(computed.inverse)) computed = computed.inverse;
    }
    if (computed === undefined) computed = ops ? fallbackInverseOps(beforeValue, ops) : null;
    inverse = computed ?? null;
  }
  return { diff, inverse: inverse ?? null };
}

/* ── authorization, budget, durability ───────────────────────────────────── */

function normalizeBudget(/** @type {any} */ budget, /** @type {string | null | undefined} */ budgetReservationId, /** @type {string} */ opId) {
  const hasBudget = budget !== undefined && budget !== null;
  if (!hasBudget && budgetReservationId == null) return null;
  const base = hasBudget ? (typeof budget === 'object' ? { ...budget } : { maximum: budget }) : {};
  const callId = base.callId ?? base.opId ?? base.reservationId ?? budgetReservationId ?? opId;
  const reservationId = budgetReservationId ?? base.reservationId ?? base.callId ?? opId;
  return { ...base, callId, reservationId, reserved: base.reserved ?? reservationId, settled: false };
}

const settleBudget = (/** @type {any} */ budget, /** @type {string} */ at) => (budget ? { ...budget, settled: true, settledAt: at, settlementCount: 1 } : null);
const releaseBudget = (/** @type {any} */ budget, /** @type {string} */ at) => (budget ? { ...budget, released: true, releasedAt: at, settled: false } : null);

const trustedMarkerOf = (/** @type {any} */ obj) => Boolean(
  obj && typeof obj === 'object' && (
    obj.trusted === true || obj.trustedHost === true || obj.hostGranted === true || obj.host === true ||
    obj.source === 'host' || obj.grantedBy === 'host' || obj.verifiedBy === 'host'
  ),
);

/**
 * Interpret a host `authorize` verdict: `true` allows without extra fields; `false`, `null`, `undefined` or an object
 * with `allowed:false` / `ok:false` / `authorized:false` / `deny:true` denies. A denial carries `code`, `message` and
 * `exitCode` through (e.g. needs-confirm -> 4, over-budget -> 4, base-stale -> 3).
 */
function interpretAuthorization(/** @type {any} */ verdict) {
  if (verdict === true) return { allowed: true, grant: null, deny: null };
  if (verdict == null || verdict === false) return { allowed: false, grant: null, deny: { code: 'unauthorized', exitCode: 1 } };
  if (typeof verdict !== 'object') return { allowed: false, grant: null, deny: { code: 'unauthorized', exitCode: 1 } };
  const decisionText = typeof verdict.decision === 'string' ? verdict.decision : typeof verdict.status === 'string' ? verdict.status : null;
  const denied = verdict.allowed === false || verdict.authorized === false || verdict.ok === false || verdict.deny === true
    || verdict.denied === true || verdict.allow === false
    || decisionText === 'deny' || decisionText === 'denied' || decisionText === 'needs-confirm' || decisionText === 'over-budget';
  if (denied) {
    const deny = { ...verdict };
    if (!deny.code && verdict.decision === 'needs-confirm') deny.code = 'needs-confirm';
    if (!deny.code && verdict.decision === 'over-budget') deny.code = 'over-budget';
    return { allowed: false, grant: verdict, deny };
  }
  return { allowed: true, grant: verdict, deny: null };
}

function denialError(/** @type {any} */ deny, /** @type {string} */ opId) {
  const code = typeof deny.code === 'string' && deny.code ? deny.code : 'unauthorized';
  const defaultExit = code === 'needs-confirm' || code === 'over-budget' ? 4 : code === 'base-stale' ? 3 : 1;
  const exitCode = Number.isInteger(deny.exitCode) ? deny.exitCode : defaultExit;
  const message = typeof deny.message === 'string' ? deny.message : typeof deny.reason === 'string' ? deny.reason : `host denied ${opId}`;
  return new AutoEditError(code, message, {
    exitCode, where: 'authorize', retryable: false,
    ...(deny.expected !== undefined ? { expected: deny.expected } : {}),
    ...(deny.actual !== undefined ? { actual: deny.actual } : {}),
    data: { decision: deny, ...(deny.data && typeof deny.data === 'object' ? deny.data : {}) },
  });
}

/**
 * Run the host authorization hook (and enforce the autopilot rule). Returns effective identity fields and the
 * decision record. Autopilot may only be granted by the host: either an `authorize` hook result that grants it
 * (mode 'autopilot'), or a decision carrying a trusted-host marker; a self-declared `decision:{mode:'autopilot'}`
 * without either is rejected as unauthorized.
 */
async function authorizeRequest(/** @type {any} */ request, /** @type {any} */ info) {
  const { opId, requestHash, actorInfo, actorString, policyRev, authorizationRef, baseHash, ops, afterText, inverse, destructive, deps, budgetNorm } = info;
  if (request.authorize !== undefined && typeof request.authorize !== 'function') {
    throw new AutoEditError('invalid-request', 'authorize must be a function', { exitCode: 2, where: 'authorize' });
  }
  const requestedMode = (request.decision && typeof request.decision === 'object' && request.decision.mode) || request.mode || null;
  let grant = null;
  if (typeof request.authorize === 'function') {
    const authRequest = {
      opId, requestHash: requestHash ?? null, kind: request.kind ?? 'commit', taskId: request.taskId ?? null, candidateId: request.candidateId ?? null,
      actor: actorInfo, actorString, policyRev, authorizationRef,
      baseHash, ops: ops ?? null, ...(afterText !== undefined ? { afterText } : {}),
      inverse: inverse ?? null, destructive, decision: request.decision ?? null, note: request.note ?? null,
      deps, budget: budgetNorm, request,
    };
    let verdict;
    try { verdict = await request.authorize(authRequest); }
    catch (e) {
      if (e instanceof AutoEditError) throw e;
      throw new AutoEditError('unauthorized', e instanceof Error ? e.message : String(e), { exitCode: 1, where: 'authorize', data: { cause: e instanceof Error ? e.message : String(e) } });
    }
    const verdictInfo = interpretAuthorization(verdict);
    if (!verdictInfo.allowed) throw denialError(verdictInfo.deny ?? {}, opId);
    grant = verdictInfo.grant && typeof verdictInfo.grant === 'object' ? verdictInfo.grant : null;
  }
  const grantMode = grant && typeof grant === 'object' ? grant.mode ?? null : null;
  if (requestedMode === 'autopilot' || grantMode === 'autopilot') {
    const trusted = typeof request.authorize === 'function'
      ? (grantMode === 'autopilot' || trustedMarkerOf(grant))
      : (trustedMarkerOf(request.decision) || trustedMarkerOf(request.authorization) || trustedMarkerOf(request));
    if (!trusted) {
      throw new AutoEditError('unauthorized', 'autopilot must be granted by the host (trusted host marker or authorize hook)', {
        exitCode: 1, where: 'authorize', data: { reason: 'autopilot-not-granted', mode: 'autopilot' },
      });
    }
  }
  const effectiveActor = grant && grant.actor !== undefined && grant.actor !== null ? normalizeActorInfo(grant.actor) : actorInfo;
  const effectiveActorString = grant && grant.actor !== undefined && grant.actor !== null ? actorStringOf(effectiveActor) : actorString;
  const effectivePolicyRev = grant && grant.policyRev !== undefined ? grant.policyRev : policyRev;
  const effectiveAuthRef = grant && grant.authorizationRef !== undefined ? grant.authorizationRef : authorizationRef;
  let decisionRecord = request.decision ?? null;
  if (grant && typeof grant === 'object') {
    const hasGrantDecision = ['mode', 'reasons', 'budget'].some((k) => Object.prototype.hasOwnProperty.call(grant, k) && grant[k] !== undefined);
    if (hasGrantDecision) {
      const base = decisionRecord && typeof decisionRecord === 'object' ? decisionRecord : {};
      decisionRecord = {
        ...base,
        ...(grant.mode !== undefined ? { mode: grant.mode } : {}),
        ...(grant.reasons !== undefined ? { reasons: grant.reasons } : {}),
        ...(grant.budget !== undefined ? { budget: grant.budget } : {}),
      };
    }
  }
  return {
    actorInfo: effectiveActor,
    actorString: effectiveActorString,
    policyRev: effectivePolicyRev ?? null,
    authorizationRef: effectiveAuthRef ?? null,
    decision: decisionRecord,
    grant,
  };
}

async function probeDurability(/** @type {string} */ dir) {
  const probe = join(dir, `.durability-${process.pid}-${randomBytes(4).toString('hex')}`);
  let synced = true;
  try {
    await mkdir(dir, { recursive: true });
    const h = await open(probe, 'wx');
    try {
      await h.writeFile('ok');
      try { await h.sync(); } catch { synced = false; }
    } finally { await h.close(); }
    try { await unlink(probe); } catch { synced = false; }
    try {
      const d = await open(dir, 'r');
      try { await d.sync(); } catch { synced = false; }
      await d.close();
    } catch { synced = false; }
  } catch { synced = false; }
  return synced ? 'synced' : 'best-effort';
}

/**
 * Durability capability of the filesystem holding `root` (or the temp dir when no root is given).
 * Returns `{ durability: 'synced' | 'best-effort', managed, warnings }`.
 * @param {string} [root]
 */
export async function durabilityInfo(root) {
  const dir = root ? join(resolve(root), '.film') : join(await (async () => (await import('node:os')).tmpdir())(), 'openfilm-durability-probe');
  const durability = await probeDurability(dir);
  return {
    durability,
    managed: durability === 'synced',
    warnings: durability === 'synced' ? [] : [{ code: 'durability-best-effort', message: 'this filesystem cannot fsync a directory: commits are best-effort, not fully durable' }],
  };
}

/**
 * Throw `unmanaged` when the project filesystem lacks fsync durability (Windows directories cannot be fsynced).
 * Accepts a root path or a `durabilityInfo` result. Returns the info when managed.
 * @param {string | { managed: boolean, durability: string, warnings: any[] }} [rootOrInfo]
 */
export async function assertManaged(rootOrInfo) {
  const info = rootOrInfo && typeof rootOrInfo === 'object' ? rootOrInfo : await durabilityInfo(/** @type {string | undefined} */ (rootOrInfo));
  if (!info.managed) {
    throw new AutoEditError('unmanaged', 'this project filesystem cannot guarantee fsync durability', { exitCode: 1, data: info });
  }
  return info;
}

/* ── failpoints ──────────────────────────────────────────────────────────── */

async function hitFailpoint(/** @type {any} */ request, /** @type {string} */ name) {
  if (typeof request.failpointHook === 'function') await request.failpointHook(name);
  if (process.env.OPENFILM_FAILPOINT === name) process.exit(FAILPOINT_EXIT_CODE);
  if (request.failpoint === name) {
    throw new AutoEditError('failpoint', `failpoint ${name}`, { exitCode: 1, where: name, data: { failpoint: name } });
  }
}

/* ── intent / event / receipt shapes ─────────────────────────────────────── */

function eventFromIntent(/** @type {any} */ intent, /** @type {string} */ at, /** @type {string} */ durability) {
  const kind = intent.kind ?? 'commit';
  const budget = settleBudget(intent.budget ?? null, at);
  const rawHashBefore = intent.rawHashBefore ?? intent.baseHash ?? null;
  const rawHashAfter = intent.rawHashAfter ?? intent.afterHash ?? null;
  const contentHashBefore = intent.contentHashBefore ?? null;
  const contentHashAfter = intent.contentHashAfter ?? null;
  const contentRevBefore = intent.contentRevBefore ?? (contentHashBefore ? contentRevOf(contentHashBefore) : null);
  const contentRevAfter = intent.contentRevAfter ?? (contentHashAfter ? contentRevOf(contentHashAfter) : null);
  return {
    schema: OP_EVENT_SCHEMA,
    v: 1,
    kind,
    opId: intent.opId,
    taskId: intent.taskId ?? null,
    candidateId: intent.candidateId ?? null,
    at,
    run: intent.run ?? null,
    actor: intent.actor ?? 'user',
    actorKind: intent.actorInfo?.kind ?? null,
    actorId: intent.actorInfo?.id ?? null,
    policyRev: intent.policyRev ?? null,
    authorizationRef: intent.authorizationRef ?? null,
    baseHash: intent.baseHash,
    beforeHash: intent.baseHash,
    afterHash: intent.afterHash,
    filmHash: intent.afterHash,
    filmRev: filmRevOf(intent.afterHash),
    rawHashBefore,
    rawHashAfter,
    contentHashBefore,
    contentHashAfter,
    contentRevBefore,
    contentRevAfter,
    bytesChanged: intent.bytesChanged ?? (rawHashBefore != null && rawHashAfter != null ? rawHashBefore !== rawHashAfter : null),
    semanticChanged: intent.semanticChanged ?? (contentHashBefore && contentHashAfter ? contentHashBefore !== contentHashAfter : null),
    ...(intent.formatRebase ? { formatRebase: true } : {}),
    ...(intent.proposedBaseHash ? { proposedBaseHash: intent.proposedBaseHash } : {}),
    ...(intent.noOp ? { noOp: true } : {}),
    requestHash: intent.requestHash,
    opsHash: intent.opsHash ?? null,
    ops: intent.ops ?? null,
    inverse: intent.inverse ?? null,
    destructive: intent.destructive ?? [],
    decision: intent.decision ?? null,
    note: intent.note ?? null,
    ...(kind === 'undo' ? { undoOf: intent.undoOf ?? null } : {}),
    diff: intent.diff ?? null,
    affectedRanges: intent.affectedRanges ?? [],
    deps: intent.deps ? { depsHash: intent.deps.depsHash ?? null, depsStatus: intent.deps.depsStatus ?? 'unverified' } : { depsHash: null, depsStatus: 'unverified' },
    budget,
    budgetReservationId: intent.budgetReservationId ?? null,
    durability,
  };
}

function receiptFromEvent(/** @type {any} */ event, /** @type {{ replayed?: boolean }} */ extra = {}) {
  const noOp = Boolean(event.noOp);
  const rawDurability = event.durability ?? (noOp ? 'noop' : 'best-effort');
  const durability = rawDurability === 'fsync' ? 'synced' : rawDurability;
  const warnings = durability === 'synced' || noOp
    ? []
    : [{ code: 'durability-best-effort', durability: 'best-effort', message: 'this filesystem cannot fsync a directory: commit durability is best-effort' }];
  const kind = event.kind ?? 'commit';
  const rawHashBefore = event.rawHashBefore ?? event.beforeHash ?? event.baseHash ?? null;
  const rawHashAfter = event.rawHashAfter ?? event.afterHash ?? event.filmHash ?? null;
  const contentHashBefore = event.contentHashBefore ?? null;
  const contentHashAfter = event.contentHashAfter ?? null;
  const contentRevBefore = event.contentRevBefore ?? (contentHashBefore ? contentRevOf(contentHashBefore) : null);
  const contentRevAfter = event.contentRevAfter ?? (contentHashAfter ? contentRevOf(contentHashAfter) : null);
  const bytesChanged = event.bytesChanged ?? (rawHashBefore != null && rawHashAfter != null ? rawHashBefore !== rawHashAfter : null);
  const semanticChanged = event.semanticChanged ?? (contentHashBefore && contentHashAfter ? contentHashBefore !== contentHashAfter : null);
  return {
    schema: OP_RECEIPT_SCHEMA,
    opId: event.opId,
    kind,
    ...(kind === 'undo' || event.undoOf ? { undoOf: event.undoOf ?? null } : {}),
    taskId: event.taskId ?? null,
    candidateId: event.candidateId ?? null,
    actor: event.actor ?? null,
    policyRev: event.policyRev ?? null,
    authorizationRef: event.authorizationRef ?? null,
    run: event.run ?? null,
    requestHash: event.requestHash ?? null,
    opsHash: event.opsHash ?? null,
    budgetReservationId: event.budgetReservationId ?? null,
    baseHash: event.baseHash ?? event.beforeHash ?? null,
    beforeHash: event.beforeHash ?? event.baseHash ?? null,
    afterHash: event.afterHash ?? event.filmHash ?? null,
    filmHash: event.filmHash ?? event.afterHash ?? null,
    filmRev: event.filmRev ?? filmRevOf(event.filmHash ?? event.afterHash ?? ''),
    rawHashBefore,
    rawHashAfter,
    contentHashBefore,
    contentHashAfter,
    contentRevBefore,
    contentRevAfter,
    bytesChanged,
    semanticChanged,
    ...(event.formatRebase ? { formatRebase: true } : {}),
    ...(event.proposedBaseHash ? { proposedBaseHash: event.proposedBaseHash } : {}),
    ...(noOp ? { noOp: true } : {}),
    diff: event.diff ?? null,
    affectedRanges: event.affectedRanges ?? [],
    destructive: event.destructive ?? [],
    decision: event.decision ?? null,
    note: event.note ?? null,
    deps: event.deps ?? { depsHash: null, depsStatus: 'unverified' },
    depsStatus: event.deps?.depsStatus ?? 'unverified',
    inverse: event.inverse ?? null,
    undoable: hasInverse(event.inverse),
    budget: event.budget ?? null,
    durability,
    managed: durability === 'synced',
    warnings,
    replayed: Boolean(extra.replayed),
    at: event.at ?? null,
  };
}

/**
 * The stored receipt when present, with any new fields missing from a legacy receipt/rebuilt event backfilled from
 * the event's raw `beforeHash`/`afterHash` (derived every time, never treated as authoritative).
 */
function storedOrDerivedReceipt(/** @type {any} */ event, /** @type {any} */ stored) {
  const derived = receiptFromEvent(event);
  if (!stored || typeof stored !== 'object' || stored.opId !== event.opId) return derived;
  return { ...derived, ...stored };
}

async function writeTaskProgress(/** @type {string} */ root, /** @type {any} */ event) {
  const taskId = event.taskId;
  if (typeof taskId !== 'string' || !taskId) return;
  try {
    const file = join(taskDirOf(root, taskId), 'progress.json');
    const prev = await readJsonSafe(file);
    const base = prev.value && typeof prev.value === 'object' ? prev.value : {};
    const ops = base.operations && typeof base.operations === 'object' && !Array.isArray(base.operations) ? { ...base.operations } : {};
    if (!ops[event.opId]) ops[event.opId] = { opId: event.opId, kind: event.kind, filmHash: event.filmHash ?? event.afterHash ?? null, at: event.at ?? null };
    const next = {
      schema: 'openfilm.task-progress/1',
      taskId,
      updatedAt: event.at ?? null,
      lastOpId: event.opId,
      lastFilmHash: event.filmHash ?? event.afterHash ?? null,
      operations: ops,
    };
    await writeJsonAtomic(file, next);
  } catch { /* projection only: never fail a committed ledger write */ }
}

function appendLedgerLine(/** @type {string} */ root, /** @type {any} */ event) {
  return appendLineDurable(ledgerPathOf(root), JSON.stringify(event));
}

/* ── dependency and task checks ──────────────────────────────────────────── */

async function resolveDependencies(/** @type {string} */ root, /** @type {any} */ request, /** @type {any} */ spec) {
  const refs = Array.isArray(spec?.refs) ? spec.refs : null;
  const expectedHashRaw = request.expectedDepsHash ?? spec?.expectedDepsHash ?? spec?.depsHash ?? null;
  const expectedStatus = request.expectedDepsStatus ?? spec?.expectedDepsStatus ?? spec?.depsStatus ?? null;
  /** @type {{ depsHash: string | null, depsStatus: string, dependencies: any }} */
  let summary;
  if (refs) summary = await dependencySummary(root, refs);
  else if (spec && (spec.depsHash !== undefined || spec.depsStatus !== undefined)) {
    summary = { depsHash: spec.depsHash ?? null, depsStatus: spec.depsStatus ?? 'unverified', dependencies: spec.dependencies ?? null };
  } else {
    summary = { depsHash: null, depsStatus: 'unverified', dependencies: null };
  }
  const actualHash = summary.depsHash ?? null;
  const actualStatus = summary.depsStatus ?? 'unverified';
  const expectedHash = expectedHashRaw == null ? null : (normalizeHash(String(expectedHashRaw)) ?? String(expectedHashRaw));
  if (expectedHash != null && expectedHash !== actualHash) {
    throw new AutoEditError('dependency-stale', 'dependencies changed since the target was planned', {
      exitCode: 3, where: 'dependencies', expected: expectedHash, actual: actualHash, retryable: true,
      data: { depsStatus: actualStatus, expectedDepsStatus: expectedStatus },
    });
  }
  if (expectedStatus != null && expectedStatus !== actualStatus) {
    throw new AutoEditError('dependency-stale', `dependency status is ${actualStatus}, planned ${expectedStatus}`, {
      exitCode: 3, where: 'dependencies', expected: expectedStatus, actual: actualStatus, retryable: true,
      data: { depsHash: actualHash },
    });
  }
  return { depsHash: actualHash, depsStatus: actualStatus, dependencies: summary.dependencies ?? null, refs, expectedDepsHash: expectedHash, expectedDepsStatus: expectedStatus };
}

async function verifyIntentDependencies(/** @type {string} */ root, /** @type {any} */ intent) {
  const deps = intent.deps;
  if (!deps || !Array.isArray(deps.refs)) return;
  const summary = await dependencySummary(root, deps.refs);
  const actualHash = summary.depsHash ?? null;
  const actualStatus = summary.depsStatus ?? 'unverified';
  if (actualHash !== (deps.depsHash ?? null) || actualStatus !== (deps.depsStatus ?? 'unverified')) {
    throw new AutoEditError('dependency-stale', 'dependencies changed since the pending intent was recorded', {
      exitCode: 3, where: 'dependencies', expected: deps.depsHash ?? null, actual: actualHash, retryable: true,
      data: { depsStatus: actualStatus, expectedDepsStatus: deps.depsStatus ?? 'unverified' },
    });
  }
}

async function checkTaskRevision(/** @type {string} */ root, /** @type {any} */ request) {
  const expected = request.expectedTaskRev ?? request.taskRev;
  if (expected === undefined || expected === null) return null;
  if (typeof request.taskId !== 'string' || !request.taskId) {
    throw new AutoEditError('invalid-request', 'taskId is required to check a task revision', { exitCode: 2, where: 'taskId' });
  }
  const t = await readJsonSafe(join(taskDirOf(root, request.taskId), 'task.json'));
  const actual = t.value && typeof t.value === 'object' ? (t.value.rev ?? t.value.revision ?? t.value.taskRev ?? null) : null;
  if (actual !== expected) {
    throw new AutoEditError('task-stale', 'task revision changed since the request was prepared', {
      exitCode: 3, where: 'task', expected, actual, retryable: true, data: { taskId: request.taskId },
    });
  }
  return actual;
}

async function computeAfter(/** @type {any} */ request, /** @type {string} */ baseText, /** @type {Op[] | null} */ ops, /** @type {string | undefined} */ afterTextInput) {
  const baseParsed = readFilmFile(baseText);
  if (!baseParsed || !baseParsed.doc || !baseParsed.value) {
    throw new AutoEditError('invalid-base', `${FILM_FILE} on disk is not a readable film`, {
      exitCode: 1, where: FILM_FILE, data: { problems: baseParsed?.problems ?? [] },
    });
  }
  if (ops) {
    let value;
    try { value = applyOps(structuredClone(baseParsed.value), ops); }
    catch (e) {
      if (e instanceof EditError) {
        throw new AutoEditError('invalid-ops', e.message, { exitCode: 2, where: 'ops', data: { editKind: e.kind } });
      }
      throw e;
    }
    const parsed = readFilm(value);
    if (!parsed.doc) {
      throw new AutoEditError('invalid-ops', parsed.problems.join('\n') || 'ops produce an invalid film', {
        exitCode: 2, where: 'ops', data: { problems: parsed.problems, editKind: 'invalid' },
      });
    }
    let text;
    try { text = filmHtml(value, baseText); }
    catch (e) {
      if (e && /** @type {any} */ (e).code === 'serialize-unsafe') {
        const se = /** @type {any} */ (e);
        throw new AutoEditError('serialize-unsafe', se.message, {
          exitCode: 1, where: FILM_FILE, retryable: false,
          data: { code: 'serialize-unsafe', clipId: se.details?.clipId ?? null },
        });
      }
      throw e;
    }
    const checked = readFilmFile(text);
    if (!checked.doc) {
      throw new AutoEditError('invalid-ops', checked.problems.join('\n') || 'serialized film does not read back', {
        exitCode: 2, where: 'ops', data: { problems: checked.problems, editKind: 'invalid' },
      });
    }
    if (typeof request?.rawAfterText === 'string') {
      const rawChecked = readFilmFile(request.rawAfterText);
      if (rawChecked.doc && rawChecked.value && filmContentHashOf(rawChecked.value) === filmContentHashOf(checked.value)) {
        return { baseValue: baseParsed.value, afterValue: rawChecked.value, text: request.rawAfterText };
      }
    }
    return { baseValue: baseParsed.value, afterValue: checked.value, text };
  }
  const checked = readFilmFile(/** @type {string} */ (afterTextInput));
  if (!checked.doc) {
    throw new AutoEditError('invalid-ops', checked.problems.join('\n') || 'afterText is not a readable film', {
      exitCode: 2, where: 'afterText', data: { problems: checked.problems, editKind: 'invalid' },
    });
  }
  return { baseValue: baseParsed.value, afterValue: checked.value, text: /** @type {string} */ (afterTextInput) };
}

async function cleanupOperationFiles(/** @type {string} */ dir, /** @type {string[]} */ names = ['intent.json', 'before.html', 'after.html', 'dependencies.json', 'receipt.json', 'state.json']) {
  for (const name of names) {
    try { await unlink(join(dir, name)); }
    catch (e) { if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'ENOENT') throw e; }
  }
}

async function appendEventLine(/** @type {string} */ root, /** @type {any} */ event, /** @type {string} */ ledgerRaw, { fsync = true } = {}) {
  const json = JSON.stringify(event);
  const line = ledgerRaw && !ledgerRaw.endsWith('\n') ? `\n${json}` : json;
  await appendLineDurable(ledgerPathOf(root), line, { fsync });
}

async function existingEventResult(/** @type {string} */ root, /** @type {any} */ event, ctx) {
  const { requestHash, baseHash, kind, undoOf, currentHash } = ctx;
  const evKind = AUTHORITATIVE_KINDS.has(event.kind) ? event.kind : 'commit';
  const matches = (event.requestHash ?? null) === requestHash && evKind === kind
    && (kind !== 'undo' || (event.undoOf ?? null) === (undoOf ?? null));
  if (!matches) {
    throw new AutoEditError('opid-reused', `opId ${event.opId} was already used by a different request`, {
      exitCode: 2, where: 'opId', expected: event.requestHash ?? null, actual: requestHash, data: { opId: event.opId },
    });
  }
  const proposedBase = event.formatRebase === true && typeof event.proposedBaseHash === 'string'
    ? event.proposedBaseHash
    : null;
  if (event.baseHash && baseHash !== event.baseHash && baseHash !== currentHash && baseHash !== proposedBase) {
    throw new AutoEditError('base-stale', `${FILM_FILE} changed since the request baseline`, {
      exitCode: 3, where: 'baseHash', expected: baseHash, actual: currentHash, retryable: true, data: { opId: event.opId },
    });
  }
  const stored = await readJsonSafe(join(operationDir(root, event.opId), 'receipt.json'));
  const receipt = storedOrDerivedReceipt(event, stored.value);
  return { ...receipt, replayed: true };
}

/* ── commitFilm ──────────────────────────────────────────────────────────── */

/**
 * The single controlled write entry (SPEC-031 §6.3). See the file header for the fixed order and SPEC-024 §5 for
 * request/idempotency semantics. Returns an `openfilm.op-receipt/1` receipt (with `replayed: true` when an existing
 * ledger event was returned).
 *
 * @param {string} root
 * @param {any} request
 */
export async function commitFilm(root, request = {}) {
  if (typeof root !== 'string' || !root) throw new AutoEditError('invalid-project', 'project root is required', { exitCode: 2 });
  if (!request || typeof request !== 'object') throw new AutoEditError('invalid-request', 'request must be an object', { exitCode: 2 });
  const absRoot = resolve(root);

  /* 0. validate */
  const opId = validateOpId(request.opId);
  const baseHash = requireHash(request.baseHash, 'baseHash');
  const rawKind = request.kind ?? 'commit';
  const kind = rawKind === 'undo-of' ? 'undo' : rawKind;
  if (kind !== 'commit' && kind !== 'undo') {
    throw new AutoEditError('invalid-request', 'kind must be commit, undo or undo-of', { exitCode: 2, where: 'kind', actual: rawKind });
  }
  const undoOf = kind === 'undo' ? (request.undoOf ?? null) : null;
  if (kind === 'undo' && (typeof undoOf !== 'string' || !undoOf)) {
    throw new AutoEditError('invalid-request', 'an undo needs undoOf naming the operation it reverts', { exitCode: 2, where: 'undoOf' });
  }
  const opsProvided = request.ops !== undefined;
  if (opsProvided) {
    if (!Array.isArray(request.ops) || request.ops.length === 0) {
      throw new AutoEditError('invalid-ops', 'ops must be a non-empty array', { exitCode: 2, where: 'ops', actual: request.ops ?? null });
    }
  } else if (typeof request.afterText !== 'string') {
    throw new AutoEditError('invalid-ops', 'a commit needs ops or afterText', { exitCode: 2, where: 'ops' });
  }
  /** @type {Op[] | null} */
  const ops = opsProvided ? request.ops : null;
  const taskId = request.taskId ?? null;
  const candidateId = request.candidateId ?? null;
  if (taskId !== null && typeof taskId !== 'string') throw new AutoEditError('invalid-request', 'taskId must be a string or null', { exitCode: 2, where: 'taskId' });
  if (candidateId !== null && typeof candidateId !== 'string') throw new AutoEditError('invalid-request', 'candidateId must be a string or null', { exitCode: 2, where: 'candidateId' });
  if (request.failpoint != null && !FAILPOINTS.has(request.failpoint)) {
    throw new AutoEditError('invalid-request', `unknown failpoint ${request.failpoint}`, { exitCode: 2, where: 'failpoint', actual: request.failpoint });
  }
  if (request.destructive !== undefined && !Array.isArray(request.destructive)) {
    throw new AutoEditError('invalid-request', 'destructive must be an array', { exitCode: 2, where: 'destructive' });
  }
  if (request.affectedRanges !== undefined && !Array.isArray(request.affectedRanges)) {
    throw new AutoEditError('invalid-request', 'affectedRanges must be an array', { exitCode: 2, where: 'affectedRanges' });
  }
  const requestHash = request.requestHash !== undefined && request.requestHash !== null
    ? requireHash(request.requestHash, 'requestHash')
    : computeRequestHash({ taskId, candidateId, ops, kind, undoOf, ...(ops ? {} : { afterText: request.afterText }) });

  if (request.requireHost && typeof request.authorize !== 'function') {
    throw new AutoEditError('host-unavailable', 'this commit requires the host authorization service', {
      exitCode: 1, where: 'authorize', retryable: true, data: { reason: 'host-unavailable' },
    });
  }

  const actorInfo = normalizeActorInfo(request.actor);
  const actorString = actorStringOf(actorInfo);
  const policyRev = request.policyRev ?? actorInfo.policyRev ?? null;
  const authorizationRef = request.authorizationRef ?? actorInfo.authorizationRef ?? null;
  let budgetReservationId = request.budgetReservationId ?? request.budget?.reservationId ?? request.budget?.callId ?? request.budget?.opId ?? null;
  let budgetNorm = normalizeBudget(request.budget, budgetReservationId, opId);
  if (budgetReservationId == null && budgetNorm) budgetReservationId = budgetNorm.reservationId ?? null;
  const destructive = Array.isArray(request.destructive) ? [...request.destructive] : [];
  const affectedRanges = Array.isArray(request.affectedRanges) ? structuredClone(request.affectedRanges) : [];
  const run = request.run !== undefined ? request.run : (process.env.OPENFILM_RUN ?? null);
  const clock = request.now !== undefined && typeof request.now === 'number' ? () => /** @type {number} */ (request.now) : () => Date.now();
  /* Commit durability mode: fsync by default; `fsync: false` / `noFsync: true` selects best-effort writes. */
  const fsync = request.fsync !== false && request.noFsync !== true;
  const writeOpts = fsync ? undefined : { fsync: false };

  /* 1. reconcile / replay an existing opId first (scan the authoritative ledger and pending evidence) */
  const preLedger = await readOpsLedger(absRoot);
  if (preLedger.corrupted) {
    throw new AutoEditError('reconcile-required', 'the ops ledger is corrupt; reconcile before committing', {
      exitCode: 1, where: OPS_FILE, data: { opId, reason: 'ledger-corrupt', corrupted: preLedger.corrupted },
    });
  }
  const preCurrent = await readCurrent(absRoot);
  const preEvent = preLedger.events.find((e) => e.opId === opId && AUTHORITATIVE_KINDS.has(e.kind));
  if (preEvent) return existingEventResult(absRoot, preEvent, { requestHash, baseHash, kind, undoOf, currentHash: preCurrent.hash });

  const preDir = operationDir(absRoot, opId);
  const preIntent = await readJsonSafe(join(preDir, 'intent.json'));
  const preState = await readJsonSafe(join(preDir, 'state.json'));
  const preReceipt = await readJsonSafe(join(preDir, 'receipt.json'));
  if (preIntent.exists && preIntent.corrupt) {
    throw new AutoEditError('reconcile-required', `operation ${opId} has a corrupt intent`, { exitCode: 1, where: 'opId', data: { opId, reason: 'intent-corrupt' } });
  }
  if (preIntent.value && preIntent.value.opId === opId) {
    if (preState.value?.state === 'reconcile-required') {
      throw new AutoEditError('reconcile-required', `operation ${opId} requires reconciliation`, {
        exitCode: 1, where: 'opId', data: { opId, reason: preState.value.reason ?? 'reconcile-required', state: preState.value },
      });
    }
    const aborted = preIntent.value.state === 'aborted' || preState.value?.state === 'aborted';
    if (!aborted) {
      if (preIntent.value.requestHash !== requestHash || (preIntent.value.kind ?? 'commit') !== kind
        || (kind === 'undo' && (preIntent.value.undoOf ?? null) !== undoOf)) {
        throw new AutoEditError('opid-reused', `opId ${opId} already has a pending intent for a different request`, {
          exitCode: 2, where: 'opId', expected: preIntent.value.requestHash ?? null, actual: requestHash, data: { opId },
        });
      }
      const rec = await reconcileOperation(absRoot, opId, { authorize: request.authorize, now: clock() });
      if (rec.state === 'completed-from-after' || rec.state === 'receipt-rebuilt' || rec.state === 'committed') {
        return { ...(rec.receipt ?? {}), replayed: true, recovered: rec.state };
      }
      throw new AutoEditError('reconcile-required', `operation ${opId} has an unfinished intent (${rec.state})`, {
        exitCode: 1, where: 'opId', data: { opId, reconcile: rec },
      });
    }
  } else if (!preIntent.exists && preReceipt.exists && !preEvent) {
    throw new AutoEditError('reconcile-required', `operation ${opId} has a receipt without an intent or ledger event`, {
      exitCode: 1, where: 'opId', data: { opId, reason: 'receipt-without-ledger' },
    });
  }

  /* 2-8. inside the project lock */
  return withFilmLock(absRoot, async () => {
    const ledger = await readOpsLedger(absRoot);
    if (ledger.corrupted) {
      throw new AutoEditError('reconcile-required', 'the ops ledger is corrupt; reconcile before committing', {
        exitCode: 1, where: OPS_FILE, data: { opId, reason: 'ledger-corrupt', corrupted: ledger.corrupted },
      });
    }
    const startCurrent = await readCurrent(absRoot);
    const racedEvent = ledger.events.find((e) => e.opId === opId && AUTHORITATIVE_KINDS.has(e.kind));
    if (racedEvent) return existingEventResult(absRoot, racedEvent, { requestHash, baseHash, kind, undoOf, currentHash: startCurrent.hash });

    const dir = operationDir(absRoot, opId);
    const intentPre = await readJsonSafe(join(dir, 'intent.json'));
    const statePre = await readJsonSafe(join(dir, 'state.json'));
    const receiptPre = await readJsonSafe(join(dir, 'receipt.json'));
    if (intentPre.exists && intentPre.corrupt) {
      throw new AutoEditError('reconcile-required', `operation ${opId} has a corrupt intent`, { exitCode: 1, where: 'opId', data: { opId, reason: 'intent-corrupt' } });
    }
    if (intentPre.value && intentPre.value.opId === opId) {
      if (statePre.value?.state === 'reconcile-required') {
        throw new AutoEditError('reconcile-required', `operation ${opId} requires reconciliation`, {
          exitCode: 1, where: 'opId', data: { opId, reason: statePre.value.reason ?? 'reconcile-required', state: statePre.value },
        });
      }
      const aborted = intentPre.value.state === 'aborted' || statePre.value?.state === 'aborted';
      if (!aborted) {
        if (intentPre.value.requestHash !== requestHash || (intentPre.value.kind ?? 'commit') !== kind
          || (kind === 'undo' && (intentPre.value.undoOf ?? null) !== undoOf)) {
          throw new AutoEditError('opid-reused', `opId ${opId} already has a pending intent for a different request`, {
            exitCode: 2, where: 'opId', expected: intentPre.value.requestHash ?? null, actual: requestHash, data: { opId },
          });
        }
        const rec = await reconcileLocked(absRoot, opId, { authorize: request.authorize, now: clock() });
        if (rec.state === 'completed-from-after' || rec.state === 'receipt-rebuilt' || rec.state === 'committed') {
          return { ...(rec.receipt ?? {}), replayed: true, recovered: rec.state };
        }
        throw new AutoEditError('reconcile-required', `operation ${opId} has an unfinished intent (${rec.state})`, {
          exitCode: 1, where: 'opId', data: { opId, reconcile: rec },
        });
      }
    } else if (!intentPre.exists && receiptPre.exists && !racedEvent) {
      throw new AutoEditError('reconcile-required', `operation ${opId} has a receipt without an intent or ledger event`, {
        exitCode: 1, where: 'opId', data: { opId, reason: 'receipt-without-ledger' },
      });
    }

    /* 2. authorization, task revision, current film, dependencies, base CAS */
    const authz = await authorizeRequest(request, {
      opId, requestHash, actorInfo, actorString, policyRev, authorizationRef, baseHash, ops, afterText: ops ? undefined : request.afterText,
      inverse: request.inverse ?? null, destructive, deps: request.deps ?? null, budgetNorm,
    });
    if (!budgetNorm && authz.grant && authz.grant.budget && typeof authz.grant.budget === 'object') {
      budgetNorm = normalizeBudget(authz.grant.budget, null, opId);
      if (budgetReservationId == null) budgetReservationId = budgetNorm.reservationId ?? null;
    }
    await checkTaskRevision(absRoot, request);
    const current = await readCurrent(absRoot);
    const deps = await resolveDependencies(absRoot, request, request.deps);
    if (current.hash !== baseHash) {
      throw new AutoEditError('base-stale', `${FILM_FILE} changed since baseHash`, {
        exitCode: 3, where: 'baseHash', expected: baseHash, actual: current.hash, retryable: true,
        data: { filmRev: current.rev },
      });
    }

    /* 3. compute after text, verify read-back; a semantic no-op returns a noOp receipt and writes nothing */
    const computed = await computeAfter(request, current.text, ops, ops ? undefined : request.afterText);
    const afterText = computed.text;
    const afterHash = filmHashOf(afterText);
    const beforeContentHash = filmContentHashOf(computed.baseValue);
    const afterContentHash = filmContentHashOf(computed.afterValue);
    const semanticChanged = beforeContentHash !== afterContentHash;
    const bytesChanged = afterText !== current.text;
    const { diff, inverse } = await resolveDiffInverse(computed.baseValue, computed.afterValue, ops, request);
    const at = isoNow(clock());
    if (!semanticChanged) {
      const depsLite = { depsHash: deps.depsHash ?? null, depsStatus: deps.depsStatus ?? 'unverified' };
      const noOpEvent = {
        schema: OP_EVENT_SCHEMA,
        v: 1,
        kind,
        ...(kind === 'undo' ? { undoOf } : {}),
        opId,
        taskId,
        candidateId,
        at,
        run,
        actor: authz.actorString,
        actorKind: authz.actorInfo?.kind ?? null,
        actorId: authz.actorInfo?.id ?? null,
        policyRev: authz.policyRev ?? null,
        authorizationRef: authz.authorizationRef ?? null,
        baseHash: current.hash,
        beforeHash: current.hash,
        afterHash: current.hash,
        filmHash: current.hash,
        filmRev: current.rev,
        rawHashBefore: current.hash,
        rawHashAfter: current.hash,
        contentHashBefore: beforeContentHash,
        contentHashAfter: afterContentHash,
        contentRevBefore: contentRevOf(beforeContentHash),
        contentRevAfter: contentRevOf(afterContentHash),
        bytesChanged: false,
        semanticChanged: false,
        noOp: true,
        requestHash,
        opsHash: ops ? hashCanonical(ops) : null,
        ops: ops ?? null,
        inverse: null,
        destructive: [],
        decision: authz.decision ?? null,
        note: request.note ?? null,
        diff: diff ?? null,
        affectedRanges: [],
        deps: depsLite,
        budget: null,
        budgetReservationId: budgetReservationId ?? null,
        durability: 'noop',
        ...(request.formatRebase ? { formatRebase: true } : {}),
        ...(request.proposedBaseHash ? { proposedBaseHash: request.proposedBaseHash } : {}),
      };
      return { ...receiptFromEvent(noOpEvent), noOp: true, replayed: false };
    }
    const probe = await probeDurability(join(absRoot, '.film'));

    const intent = {
      schema: OP_INTENT_SCHEMA,
      v: 1,
      opId,
      requestHash,
      kind,
      ...(kind === 'undo' ? { undoOf } : {}),
      baseHash,
      afterHash,
      rawHashBefore: current.hash,
      rawHashAfter: afterHash,
      contentHashBefore: beforeContentHash,
      contentHashAfter: afterContentHash,
      contentRevBefore: contentRevOf(beforeContentHash),
      contentRevAfter: contentRevOf(afterContentHash),
      bytesChanged,
      semanticChanged,
      ...(request.formatRebase ? { formatRebase: true } : {}),
      ...(request.proposedBaseHash ? { proposedBaseHash: request.proposedBaseHash } : {}),
      taskId,
      candidateId,
      actor: authz.actorString,
      actorInfo: authz.actorInfo,
      policyRev: authz.policyRev ?? null,
      authorizationRef: authz.authorizationRef ?? null,
      run,
      budgetReservationId: budgetReservationId ?? null,
      ops,
      opsHash: ops ? hashCanonical(ops) : null,
      afterTextHash: afterHash,
      ...(ops ? {} : { afterText }),
      ...(typeof request.rawAfterText === 'string' ? { rawAfterText: request.rawAfterText } : {}),
      inverse,
      diff,
      affectedRanges,
      destructive,
      decision: authz.decision ?? null,
      note: request.note ?? null,
      deps: {
        depsHash: deps.depsHash ?? null,
        depsStatus: deps.depsStatus ?? 'unverified',
        refs: deps.refs ?? null,
        expectedDepsHash: deps.expectedDepsHash ?? null,
        expectedDepsStatus: deps.expectedDepsStatus ?? null,
        dependencies: deps.dependencies ?? null,
      },
      budget: budgetNorm,
      durability: probe,
      failpoints: { requested: request.failpoint ?? null, env: process.env.OPENFILM_FAILPOINT ?? null },
      state: 'pending',
      createdAt: at,
    };

    /* 4. fsync intent */
    await cleanupOperationFiles(dir);
    await hitFailpoint(request, 'before-intent-fsync');
    await writeJsonAtomic(join(dir, 'intent.json'), intent, writeOpts);

    /* 5. fsync snapshots */
    await hitFailpoint(request, 'after-intent-fsync');
    await writeAtomic(join(dir, 'before.html'), current.text, writeOpts);
    await writeAtomic(join(dir, 'after.html'), afterText, writeOpts);
    await writeJsonAtomic(join(dir, 'dependencies.json'), {
      schema: 'openfilm.op-dependencies/1',
      opId,
      baseHash,
      afterHash,
      depsHash: deps.depsHash ?? null,
      depsStatus: deps.depsStatus ?? 'unverified',
      refs: deps.refs ?? null,
      expectedDepsHash: deps.expectedDepsHash ?? null,
      expectedDepsStatus: deps.expectedDepsStatus ?? null,
      dependencies: deps.dependencies ?? null,
      checkedAt: at,
    }, writeOpts);
    await hitFailpoint(request, 'after-snapshot-fsync');

    /* 6. re-check the base hash under the lock, then replace film.html atomically */
    const again = await readCurrent(absRoot);
    if (again.hash !== baseHash) {
      await cleanupOperationFiles(dir);
      throw new AutoEditError('base-stale', `${FILM_FILE} changed before the film could be replaced`, {
        exitCode: 3, where: 'baseHash', expected: baseHash, actual: again.hash, retryable: true,
        data: { filmRev: again.rev },
      });
    }
    const wr = await writeAtomic(filmPathOf(absRoot), afterText, writeOpts);
    const durability = fsync && probe === 'synced' && wr.durability === 'synced' ? 'synced' : 'best-effort';
    await hitFailpoint(request, 'after-film-replace-before-ops-append');

    /* 7. append and fsync the authoritative event */
    const event = eventFromIntent(intent, isoNow(clock()), durability);
    await appendEventLine(absRoot, event, ledger.raw, writeOpts);
    await hitFailpoint(request, 'after-ops-append-before-receipt');

    /* 8. receipt (rebuildable projection) and optional progress projection */
    const receipt = receiptFromEvent(event);
    await writeJsonAtomic(join(dir, 'receipt.json'), receipt, writeOpts);
    await writeTaskProgress(absRoot, event);
    return receipt;
  });
}

/* ── reconciliation (§6.3 recovery table) ────────────────────────────────── */

async function readTextSafe(/** @type {string} */ file) {
  try { return await readFile(file, 'utf8'); }
  catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return null;
    throw e;
  }
}

async function markReconcileRequired(/** @type {string} */ dir, /** @type {string} */ opId, /** @type {string} */ reason, /** @type {any} */ extra, /** @type {string} */ at) {
  const stateRec = { schema: OP_STATE_SCHEMA, opId, state: 'reconcile-required', reason, ...extra, checkedAt: at };
  try { await writeJsonAtomic(join(dir, 'state.json'), stateRec); } catch { /* evidence is best effort on a broken ledger */ }
  return stateRec;
}

async function verifyRecoveryAuthorization(/** @type {any} */ intent, /** @type {any} */ authorize, /** @type {string} */ opId) {
  if (typeof authorize !== 'function') return null;
  const baseHash = normalizeHash(intent.baseHash);
  const authReq = {
    opId,
    requestHash: intent.requestHash ?? null,
    kind: intent.kind ?? 'commit',
    taskId: intent.taskId ?? null,
    candidateId: intent.candidateId ?? null,
    actor: intent.actorInfo ?? normalizeActorInfo(intent.actor),
    actorString: intent.actor ?? null,
    policyRev: intent.policyRev ?? null,
    authorizationRef: intent.authorizationRef ?? null,
    baseHash,
    ops: intent.ops ?? null,
    inverse: intent.inverse ?? null,
    destructive: intent.destructive ?? [],
    decision: intent.decision ?? null,
    note: intent.note ?? null,
    deps: intent.deps ?? null,
    budget: intent.budget ?? null,
    recover: true,
    intent,
  };
  let verdict;
  try { verdict = await authorize(authReq); }
  catch (e) {
    if (e instanceof AutoEditError) throw e;
    throw new AutoEditError('unauthorized', e instanceof Error ? e.message : String(e), { exitCode: 1, where: 'authorize', data: { cause: e instanceof Error ? e.message : String(e) } });
  }
  const v = interpretAuthorization(verdict);
  if (!v.allowed) throw denialError(v.deny ?? {}, opId);
  const requestedMode = intent.decision && typeof intent.decision === 'object' ? intent.decision.mode ?? null : null;
  const grantMode = v.grant && typeof v.grant === 'object' ? v.grant.mode ?? null : null;
  if (requestedMode === 'autopilot' && grantMode !== 'autopilot' && !trustedMarkerOf(v.grant)) {
    throw new AutoEditError('unauthorized', 'autopilot must be granted by the host', { exitCode: 1, where: 'authorize', data: { reason: 'autopilot-not-granted', mode: 'autopilot' } });
  }
  return v.grant && typeof v.grant === 'object' ? v.grant : null;
}

async function detectUntrackedChangeLocked(/** @type {string} */ root, /** @type {any} */ current, /** @type {any} */ ledger, /** @type {string | null} */ expectedHash, /** @type {any} */ now) {
  const at = isoNow(asNowFn(now)());
  let expected = null;
  let source = null;
  let lastEvent = null;
  if (expectedHash != null) {
    expected = requireHash(expectedHash, 'expectedHash');
    source = 'caller';
  } else {
    lastEvent = [...ledger.events].reverse().find((e) => AUTHORITATIVE_KINDS.has(e.kind) && (e.filmHash || e.afterHash)) ?? null;
    if (lastEvent) {
      expected = normalizeHash(lastEvent.filmHash ?? lastEvent.afterHash);
      if (expected) source = 'ledger';
    }
  }
  if (expected && current.hash !== expected) {
    return {
      state: 'reconcile-required', reason: 'untracked-change', untracked: true,
      expected, actual: current.hash, expectedHash: expected, currentHash: current.hash, currentRev: current.rev, mainHash: current.hash,
      filmHash: current.hash, source, ...(lastEvent ? { lastEvent } : {}), checkedAt: at,
    };
  }
  return {
    state: 'ok', untracked: false, expected, actual: current.hash, expectedHash: expected,
    currentHash: current.hash, currentRev: current.rev, mainHash: current.hash, source, checkedAt: at,
  };
}

async function reconcileLocked(/** @type {string} */ root, /** @type {string} */ opId, { authorize, now = Date.now } = {}) {
  const clock = asNowFn(now);
  const at = isoNow(clock());
  const ledger = await readOpsLedger(root);
  const current = await readCurrent(root);
  const dir = operationDir(root, opId);
  if (ledger.corrupted) {
    const stateRec = await markReconcileRequired(dir, opId, 'ledger-corrupt', { corrupted: ledger.corrupted, currentHash: current.hash, currentRev: current.rev, mainHash: current.hash }, at);
    return { state: 'reconcile-required', reason: 'ledger-corrupt', opId, corrupted: ledger.corrupted, raw: ledger.raw, currentHash: current.hash, currentRev: current.rev, mainHash: current.hash, stateRecord: stateRec };
  }
  const event = ledger.events.find((e) => e.opId === opId && AUTHORITATIVE_KINDS.has(e.kind));
  if (event) {
    const receiptFile = await readJsonSafe(join(dir, 'receipt.json'));
    const hasReceipt = Boolean(receiptFile.value && typeof receiptFile.value === 'object' && receiptFile.value.opId === opId);
    const afterHash = event.afterHash ?? event.filmHash ?? null;
    if (!hasReceipt) {
      const receipt = receiptFromEvent(event);
      await writeJsonAtomic(join(dir, 'receipt.json'), receipt);
      await writeTaskProgress(root, event);
      return {
        state: 'receipt-rebuilt', opId, rebuiltReceipt: true, receipt, event,
        filmHash: event.filmHash ?? event.afterHash ?? null, afterHash, currentHash: current.hash, currentRev: current.rev, mainHash: current.hash,
        mainAtAfter: current.hash === afterHash, kind: event.kind ?? 'commit', ...(event.undoOf ? { undoOf: event.undoOf } : {}),
      };
    }
    return {
      state: 'committed', opId, kind: event.kind ?? 'commit', ...(event.undoOf ? { undoOf: event.undoOf } : {}),
      receipt: storedOrDerivedReceipt(event, receiptFile.value), event,
      filmHash: event.filmHash ?? event.afterHash ?? null, afterHash,
      currentHash: current.hash, currentRev: current.rev, mainHash: current.hash, mainAtAfter: current.hash === afterHash,
    };
  }
  const intentFile = await readJsonSafe(join(dir, 'intent.json'));
  const stateFile = await readJsonSafe(join(dir, 'state.json'));
  const receiptFile = await readJsonSafe(join(dir, 'receipt.json'));
  if (stateFile.value && stateFile.value.state === 'reconcile-required') {
    const intentValue = intentFile.value ?? null;
    return {
      state: 'reconcile-required', reason: stateFile.value.reason ?? 'reconcile-required', opId,
      mainAtBase: intentValue ? current.hash === normalizeHash(intentValue.baseHash) : null,
      mainAtAfter: intentValue ? current.hash === normalizeHash(intentValue.afterHash) : null,
      mainHash: current.hash, currentHash: current.hash, currentRev: current.rev,
      intent: intentValue, taskId: intentValue?.taskId ?? null, candidateId: intentValue?.candidateId ?? null,
      baseHash: intentValue?.baseHash ?? null, afterHash: intentValue?.afterHash ?? null, stateRecord: stateFile.value,
    };
  }
  if (intentFile.corrupt || (intentFile.exists && (!intentFile.value || typeof intentFile.value !== 'object' || intentFile.value.opId !== opId))) {
    const stateRec = await markReconcileRequired(dir, opId, 'intent-corrupt', { currentHash: current.hash, currentRev: current.rev, mainHash: current.hash }, at);
    return { state: 'reconcile-required', reason: 'intent-corrupt', opId, currentHash: current.hash, currentRev: current.rev, mainHash: current.hash, stateRecord: stateRec };
  }
  const intent = intentFile.exists ? intentFile.value : null;
  if (!intent) {
    if (receiptFile.exists) {
      const stateRec = await markReconcileRequired(dir, opId, 'receipt-without-ledger', { receipt: receiptFile.value ?? null, currentHash: current.hash, currentRev: current.rev, mainHash: current.hash }, at);
      return { state: 'reconcile-required', reason: 'receipt-without-ledger', opId, receipt: receiptFile.value ?? null, currentHash: current.hash, currentRev: current.rev, mainHash: current.hash, stateRecord: stateRec };
    }
    if (stateFile.value && stateFile.value.state === 'aborted') {
      return {
        state: 'aborted', opId, aborted: true, alreadyAborted: true,
        mainAtBase: Boolean(stateFile.value.baseHash && current.hash === stateFile.value.baseHash),
        mainAtAfter: Boolean(stateFile.value.afterHash && current.hash === stateFile.value.afterHash),
        mainHash: current.hash, currentHash: current.hash, currentRev: current.rev,
        budget: stateFile.value.budget ?? null, stateRecord: stateFile.value,
      };
    }
    const untracked = await detectUntrackedChangeLocked(root, current, ledger, null, clock());
    if (untracked.untracked) return { ...untracked, opId, mainHash: current.hash };
    return { state: 'absent', opId, currentHash: current.hash, currentRev: current.rev, mainHash: current.hash };
  }
  if (intent.state === 'aborted' || (stateFile.value && stateFile.value.state === 'aborted')) {
    const baseHash = normalizeHash(intent.baseHash);
    const afterHash = normalizeHash(intent.afterHash);
    if (current.hash === afterHash && afterHash !== baseHash) {
      const stateRec = await markReconcileRequired(dir, opId, 'aborted-but-main-at-after', { baseHash, afterHash, mainHash: current.hash, currentHash: current.hash, currentRev: current.rev, taskId: intent.taskId ?? null, candidateId: intent.candidateId ?? null }, at);
      return { state: 'reconcile-required', reason: 'aborted-but-main-at-after', opId, baseHash, afterHash, mainAtBase: false, mainAtAfter: true, mainHash: current.hash, currentHash: current.hash, currentRev: current.rev, intent, stateRecord: stateRec };
    }
    return {
      state: 'aborted', opId, aborted: true, alreadyAborted: true,
      mainAtBase: current.hash === baseHash, mainAtAfter: current.hash === afterHash,
      mainHash: current.hash, currentHash: current.hash, currentRev: current.rev,
      budget: stateFile.value?.budget ?? intent.budget ?? null, baseHash, afterHash, intent,
      ...(intent.taskId ? { taskId: intent.taskId } : {}), ...(intent.candidateId ? { candidateId: intent.candidateId } : {}),
    };
  }
  const baseHash = normalizeHash(intent.baseHash);
  const afterHash = normalizeHash(intent.afterHash);
  if (!baseHash || !afterHash) {
    const stateRec = await markReconcileRequired(dir, opId, 'intent-corrupt', { currentHash: current.hash, currentRev: current.rev, mainHash: current.hash }, at);
    return { state: 'reconcile-required', reason: 'intent-corrupt', opId, currentHash: current.hash, currentRev: current.rev, mainHash: current.hash, stateRecord: stateRec };
  }
  const common = { opId, baseHash, afterHash, kind: intent.kind ?? 'commit', ...(intent.kind === 'undo' ? { undoOf: intent.undoOf ?? null } : {}), taskId: intent.taskId ?? null, candidateId: intent.candidateId ?? null, mainHash: current.hash, currentHash: current.hash, currentRev: current.rev, intent };
  if (current.hash === baseHash && current.hash !== afterHash) {
    return {
      ...common, state: 'intent-pending', mainAtBase: true, mainAtAfter: false,
      requestHash: intent.requestHash ?? null, budget: intent.budget ?? null, canComplete: true, canAbort: true,
    };
  }
  if (current.hash === afterHash) {
    /* main already holds the after bytes: append the authoritative event once and rebuild the receipt */
    try { await verifyIntentDependencies(root, intent); }
    catch (e) {
      if (e instanceof AutoEditError && e.code === 'dependency-stale') {
        const stateRec = await markReconcileRequired(dir, opId, 'dependency-stale', { expected: e.expected ?? null, actual: e.actual ?? null, baseHash, afterHash, mainHash: current.hash, currentHash: current.hash, currentRev: current.rev, taskId: intent.taskId ?? null, candidateId: intent.candidateId ?? null }, at);
        return { ...common, state: 'reconcile-required', reason: 'dependency-stale', expected: e.expected ?? null, actual: e.actual ?? null, mainAtBase: false, mainAtAfter: true, stateRecord: stateRec };
      }
      throw e;
    }
    await verifyRecoveryAuthorization(intent, authorize, opId);
    const probe = await probeDurability(join(root, '.film'));
    const eventAt = isoNow(clock());
    const event = eventFromIntent(intent, eventAt, probe);
    await appendEventLine(root, event, ledger.raw);
    const receipt = receiptFromEvent(event);
    await writeJsonAtomic(join(dir, 'receipt.json'), receipt);
    await writeTaskProgress(root, event);
    return {
      ...common, state: 'completed-from-after', completed: true, receipt, event,
      filmHash: afterHash, beforeHash: baseHash, mainAtBase: current.hash === baseHash, mainAtAfter: true, mainHash: afterHash,
      currentHash: afterHash, currentRev: filmRevOf(afterHash), budget: event.budget ?? null, budgetSettled: Boolean(event.budget),
    };
  }
  /* main is neither base nor after: never overwrite; mark reconcile-required */
  const stateRec = await markReconcileRequired(dir, opId, 'main-diverged', { baseHash, afterHash, mainHash: current.hash, currentHash: current.hash, currentRev: current.rev, taskId: intent.taskId ?? null, candidateId: intent.candidateId ?? null }, at);
  return { ...common, state: 'reconcile-required', reason: 'main-diverged', mainAtBase: false, mainAtAfter: false, stateRecord: stateRec };
}

/**
 * Reconcile one operation against the authoritative ledger and the snapshots (§6.3 recovery table).
 * States: intent-pending | completed-from-after | reconcile-required | receipt-rebuilt | committed | aborted | absent.
 * Never rewrites film.html when main is neither base nor after; never borrows a receipt as authority.
 * @param {string} root @param {string} opId @param {{ authorize?: Function, now?: number | (() => number), waitMs?: number, staleMs?: number }} [options]
 */
export async function reconcileOperation(root, opId, { authorize, now = Date.now, waitMs, staleMs } = {}) {
  if (typeof root !== 'string' || !root) throw new AutoEditError('invalid-project', 'project root is required', { exitCode: 2 });
  validateOpId(opId);
  const absRoot = resolve(root);
  return withFilmLock(absRoot, () => reconcileLocked(absRoot, opId, { authorize, now }), { waitMs, staleMs });
}

async function completeLocked(/** @type {string} */ root, /** @type {string} */ opId, { authorize, now = Date.now } = {}) {
  const clock = asNowFn(now);
  const at = isoNow(clock());
  const ledger = await readOpsLedger(root);
  const current = await readCurrent(root);
  const dir = operationDir(root, opId);
  if (ledger.corrupted) {
    const stateRec = await markReconcileRequired(dir, opId, 'ledger-corrupt', { corrupted: ledger.corrupted, currentHash: current.hash, currentRev: current.rev, mainHash: current.hash }, at);
    return { state: 'reconcile-required', reason: 'ledger-corrupt', opId, completed: false, corrupted: ledger.corrupted, currentHash: current.hash, currentRev: current.rev, stateRecord: stateRec };
  }
  const event = ledger.events.find((e) => e.opId === opId && AUTHORITATIVE_KINDS.has(e.kind));
  if (event) {
    const rf = await readJsonSafe(join(dir, 'receipt.json'));
    if (!(rf.value && rf.value.opId === opId)) {
      const rebuilt = receiptFromEvent(event);
      await writeJsonAtomic(join(dir, 'receipt.json'), rebuilt);
      const receipt = { ...rebuilt, replayed: true };
      return { state: 'receipt-rebuilt', opId, receipt, alreadyCommitted: true, replayed: true, event, currentHash: current.hash, currentRev: current.rev };
    }
    return { state: 'committed', opId, receipt: { ...storedOrDerivedReceipt(event, rf.value), replayed: true }, alreadyCommitted: true, replayed: true, event, currentHash: current.hash, currentRev: current.rev };
  }
  const intentFile = await readJsonSafe(join(dir, 'intent.json'));
  const stateFile = await readJsonSafe(join(dir, 'state.json'));
  if (intentFile.corrupt) {
    const stateRec = await markReconcileRequired(dir, opId, 'intent-corrupt', { currentHash: current.hash, currentRev: current.rev, mainHash: current.hash }, at);
    return { state: 'reconcile-required', reason: 'intent-corrupt', opId, completed: false, currentHash: current.hash, currentRev: current.rev, stateRecord: stateRec };
  }
  if (!intentFile.value || intentFile.value.opId !== opId) {
    if (intentFile.exists) {
      const stateRec = await markReconcileRequired(dir, opId, 'intent-corrupt', { currentHash: current.hash, currentRev: current.rev, mainHash: current.hash }, at);
      return { state: 'reconcile-required', reason: 'intent-corrupt', opId, completed: false, currentHash: current.hash, currentRev: current.rev, stateRecord: stateRec };
    }
    return { state: 'absent', opId, completed: false, currentHash: current.hash, currentRev: current.rev };
  }
  const intent = intentFile.value;
  if (stateFile.value && stateFile.value.state === 'reconcile-required') {
    return { state: 'reconcile-required', reason: stateFile.value.reason ?? 'reconcile-required', opId, completed: false, currentHash: current.hash, currentRev: current.rev, intent, stateRecord: stateFile.value };
  }
  if (intent.state === 'aborted' || (stateFile.value && stateFile.value.state === 'aborted')) {
    return { state: 'aborted', opId, completed: false, aborted: true, currentHash: current.hash, currentRev: current.rev, budget: stateFile.value?.budget ?? intent.budget ?? null, intent };
  }
  const baseHash = normalizeHash(intent.baseHash);
  const afterHash = normalizeHash(intent.afterHash);
  if (!baseHash || !afterHash) {
    const stateRec = await markReconcileRequired(dir, opId, 'intent-corrupt', { currentHash: current.hash, currentRev: current.rev, mainHash: current.hash }, at);
    return { state: 'reconcile-required', reason: 'intent-corrupt', opId, completed: false, currentHash: current.hash, currentRev: current.rev, stateRecord: stateRec };
  }
  if (current.hash === afterHash) {
    const res = await reconcileLocked(root, opId, { authorize, now: clock() });
    if (res.state === 'completed-from-after') return { ...res, state: 'completed', completed: true, completedFromAfter: true };
    return { ...res, completed: false };
  }
  if (current.hash !== baseHash) {
    const stateRec = await markReconcileRequired(dir, opId, 'main-diverged', { baseHash, afterHash, mainHash: current.hash, currentHash: current.hash, currentRev: current.rev, taskId: intent.taskId ?? null, candidateId: intent.candidateId ?? null }, at);
    return { state: 'reconcile-required', reason: 'main-diverged', opId, completed: false, baseHash, afterHash, mainAtBase: false, mainAtAfter: false, mainHash: current.hash, currentHash: current.hash, currentRev: current.rev, intent, stateRecord: stateRec };
  }
  /* main is at base: re-verify authorization and dependencies, rebuild missing snapshots, write film/ledger/receipt */
  await verifyRecoveryAuthorization(intent, authorize, opId);
  await verifyIntentDependencies(root, intent);
  const beforeSnap = await readTextSafe(join(dir, 'before.html'));
  const afterSnap = await readTextSafe(join(dir, 'after.html'));
  const beforeText = beforeSnap !== null && filmHashOf(beforeSnap) === baseHash ? beforeSnap : current.text;
  if (filmHashOf(beforeText) !== baseHash) {
    const stateRec = await markReconcileRequired(dir, opId, 'snapshot-mismatch', { baseHash, afterHash, mainHash: current.hash, currentHash: current.hash, currentRev: current.rev }, at);
    return { state: 'reconcile-required', reason: 'snapshot-mismatch', opId, completed: false, baseHash, afterHash, currentHash: current.hash, currentRev: current.rev, stateRecord: stateRec };
  }
  let afterText = afterSnap !== null && filmHashOf(afterSnap) === afterHash ? afterSnap : null;
  if (afterText === null) {
    if (Array.isArray(intent.ops)) {
      if (typeof intent.rawAfterText === 'string' && filmHashOf(intent.rawAfterText) === afterHash) {
        afterText = intent.rawAfterText;
      } else {
        try {
          const computed = await computeAfter({}, beforeText, intent.ops, undefined);
          if (filmHashOf(computed.text) === afterHash) afterText = computed.text;
        } catch { afterText = null; }
      }
    } else if (typeof intent.afterText === 'string' && filmHashOf(intent.afterText) === afterHash) {
      afterText = intent.afterText;
    }
    if (afterText === null) {
      const stateRec = await markReconcileRequired(dir, opId, 'snapshot-missing', { baseHash, afterHash, mainHash: current.hash, currentHash: current.hash, currentRev: current.rev }, at);
      return { state: 'reconcile-required', reason: 'snapshot-missing', opId, completed: false, baseHash, afterHash, currentHash: current.hash, currentRev: current.rev, stateRecord: stateRec };
    }
  }
  if (beforeSnap === null || filmHashOf(beforeSnap) !== baseHash) await writeAtomic(join(dir, 'before.html'), beforeText);
  if (afterSnap === null || filmHashOf(afterSnap) !== afterHash) await writeAtomic(join(dir, 'after.html'), afterText);
  const depsSnap = await readJsonSafe(join(dir, 'dependencies.json'));
  if (!depsSnap.exists) {
    await writeJsonAtomic(join(dir, 'dependencies.json'), {
      schema: 'openfilm.op-dependencies/1', opId, baseHash, afterHash,
      depsHash: intent.deps?.depsHash ?? null, depsStatus: intent.deps?.depsStatus ?? 'unverified',
      refs: intent.deps?.refs ?? null, expectedDepsHash: intent.deps?.expectedDepsHash ?? null,
      expectedDepsStatus: intent.deps?.expectedDepsStatus ?? null, dependencies: intent.deps?.dependencies ?? null, checkedAt: at,
    });
  }
  const again = await readCurrent(root);
  if (again.hash !== baseHash) {
    throw new AutoEditError('base-stale', `${FILM_FILE} changed before the pending commit could be completed`, {
      exitCode: 3, where: 'baseHash', expected: baseHash, actual: again.hash, retryable: true, data: { opId },
    });
  }
  const wr = await writeAtomic(filmPathOf(root), afterText);
  const probe = await probeDurability(join(root, '.film'));
  const durability = probe === 'synced' && wr.durability === 'synced' ? 'synced' : 'best-effort';
  const eventAt = isoNow(clock());
  const committedEvent = eventFromIntent(intent, eventAt, durability);
  await appendEventLine(root, committedEvent, ledger.raw);
  const receipt = receiptFromEvent(committedEvent);
  await writeJsonAtomic(join(dir, 'receipt.json'), receipt);
  await writeTaskProgress(root, committedEvent);
  return {
    state: 'completed', opId, completed: true, receipt, event: committedEvent,
    kind: intent.kind ?? 'commit', ...(intent.kind === 'undo' ? { undoOf: intent.undoOf ?? null } : {}),
    taskId: intent.taskId ?? null, candidateId: intent.candidateId ?? null,
    baseHash, beforeHash: baseHash, afterHash, filmHash: afterHash, filmRev: filmRevOf(afterHash),
    currentHash: afterHash, currentRev: filmRevOf(afterHash), mainAtBase: true, mainAtAfter: true,
    budget: committedEvent.budget ?? null, budgetSettled: Boolean(committedEvent.budget),
  };
}

/**
 * Complete an intent that is still pending at baseHash (e.g. a crash after `after-intent-fsync` or
 * `after-snapshot-fsync`). Re-verifies authorization/dependencies, rebuilds missing snapshots, writes the film,
 * appends the ledger event once and writes the receipt. Idempotent once the ledger event exists.
 * @param {string} root @param {string} opId @param {{ authorize?: Function, now?: number | (() => number), waitMs?: number, staleMs?: number }} [options]
 */
export async function completePendingCommit(root, opId, { authorize, now = Date.now, waitMs, staleMs } = {}) {
  if (typeof root !== 'string' || !root) throw new AutoEditError('invalid-project', 'project root is required', { exitCode: 2 });
  validateOpId(opId);
  const absRoot = resolve(root);
  return withFilmLock(absRoot, () => completeLocked(absRoot, opId, { authorize, now }), { waitMs, staleMs });
}

/**
 * Abort a pending intent only while film.html is still exactly at the intent's baseHash. Releases the budget
 * reservation, marks the intent/state aborted, leaves film.html and the ledger untouched. Refuses with
 * `reconcile-required` once the film has moved.
 * @param {string} root @param {string} opId @param {{ now?: number | (() => number), reason?: string, waitMs?: number, staleMs?: number }} [options]
 */
export async function abortPendingCommit(root, opId, { now = Date.now, reason = 'aborted', waitMs, staleMs } = {}) {
  if (typeof root !== 'string' || !root) throw new AutoEditError('invalid-project', 'project root is required', { exitCode: 2 });
  validateOpId(opId);
  const absRoot = resolve(root);
  return withFilmLock(absRoot, async () => {
    const clock = asNowFn(now);
    const at = isoNow(clock());
    const ledger = await readOpsLedger(absRoot);
    const current = await readCurrent(absRoot);
    const dir = operationDir(absRoot, opId);
    if (ledger.corrupted) {
      const stateRec = await markReconcileRequired(dir, opId, 'ledger-corrupt', { corrupted: ledger.corrupted, currentHash: current.hash, currentRev: current.rev }, at);
      return { state: 'reconcile-required', reason: 'ledger-corrupt', opId, aborted: false, corrupted: ledger.corrupted, currentHash: current.hash, currentRev: current.rev, stateRecord: stateRec };
    }
    const event = ledger.events.find((e) => e.opId === opId && AUTHORITATIVE_KINDS.has(e.kind));
    if (event) {
      const rf = await readJsonSafe(join(dir, 'receipt.json'));
      const receipt = storedOrDerivedReceipt(event, rf.value);
      return { state: 'committed', opId, aborted: false, receipt, currentHash: current.hash, currentRev: current.rev };
    }
    const intentFile = await readJsonSafe(join(dir, 'intent.json'));
    const stateFile = await readJsonSafe(join(dir, 'state.json'));
    if (intentFile.corrupt || (intentFile.exists && (!intentFile.value || intentFile.value.opId !== opId))) {
      const stateRec = await markReconcileRequired(dir, opId, 'intent-corrupt', { currentHash: current.hash, currentRev: current.rev }, at);
      return { state: 'reconcile-required', reason: 'intent-corrupt', opId, aborted: false, currentHash: current.hash, currentRev: current.rev, stateRecord: stateRec };
    }
    if (!intentFile.value) {
      return stateFile.value?.state === 'aborted'
        ? { state: 'aborted', opId, aborted: true, alreadyAborted: true, mainAtBase: Boolean(stateFile.value.baseHash && current.hash === stateFile.value.baseHash), currentHash: current.hash, currentRev: current.rev, budget: stateFile.value.budget ?? null }
        : { state: 'absent', opId, aborted: false, currentHash: current.hash, currentRev: current.rev };
    }
    const intent = intentFile.value;
    if (intent.state === 'aborted' || (stateFile.value && stateFile.value.state === 'aborted')) {
      const baseHash = normalizeHash(intent.baseHash);
      return { state: 'aborted', opId, aborted: true, alreadyAborted: true, mainAtBase: current.hash === baseHash, currentHash: current.hash, currentRev: current.rev, budget: stateFile.value?.budget ?? (intent.budget ? releaseBudget(intent.budget, at) : null), intent };
    }
    if (stateFile.value && stateFile.value.state === 'reconcile-required') {
      throw new AutoEditError('reconcile-required', `cannot abort ${opId}: operation requires reconciliation (${stateFile.value.reason ?? 'reconcile-required'})`, {
        exitCode: 1, where: 'opId',
        data: { opId, reason: stateFile.value.reason ?? 'reconcile-required', aborted: false, currentHash: current.hash, currentRev: current.rev, state: stateFile.value },
      });
    }
    const baseHash = normalizeHash(intent.baseHash);
    const afterHash = normalizeHash(intent.afterHash);
    if (!baseHash || !afterHash) {
      const stateRec = await markReconcileRequired(dir, opId, 'intent-corrupt', { currentHash: current.hash, currentRev: current.rev }, at);
      return { state: 'reconcile-required', reason: 'intent-corrupt', opId, aborted: false, currentHash: current.hash, currentRev: current.rev, stateRecord: stateRec };
    }
    if (current.hash !== baseHash) {
      if (current.hash !== afterHash) {
        await markReconcileRequired(dir, opId, 'main-diverged', { baseHash, afterHash, mainHash: current.hash, currentHash: current.hash, currentRev: current.rev }, at);
      }
      throw new AutoEditError('reconcile-required', `cannot abort ${opId}: ${FILM_FILE} is no longer at baseHash`, {
        exitCode: 1, where: 'opId',
        data: { opId, reason: current.hash === afterHash ? 'main-at-after' : 'main-diverged', baseHash, afterHash, currentHash: current.hash, currentRev: current.rev },
      });
    }
    const released = releaseBudget(intent.budget ?? null, at);
    const nextIntent = { ...intent, state: 'aborted', abortedAt: at, abortReason: reason, budget: released ?? null };
    await writeJsonAtomic(join(dir, 'intent.json'), nextIntent);
    const stateRec = {
      schema: OP_STATE_SCHEMA, opId, state: 'aborted', reason, abortedAt: at, baseHash, afterHash,
      mainHash: current.hash, currentHash: current.hash, currentRev: current.rev, mainAtBase: true,
      budget: released ?? null, released: Boolean(intent.budget),
    };
    await writeJsonAtomic(join(dir, 'state.json'), stateRec);
    return {
      state: 'aborted', opId, aborted: true, mainAtBase: true, mainAtAfter: current.hash === afterHash,
      mainHash: current.hash, currentHash: current.hash, currentRev: current.rev,
      budget: released ?? null, released: Boolean(intent.budget), at, stateRecord: stateRec,
    };
  }, { waitMs, staleMs });
}

/**
 * Detect a film.html change that no ledger event accounts for: compare the current film hash with `expectedHash`,
 * or with the `filmHash` of the latest authoritative ledger event when no expected hash is given.
 * Returns `{ state: 'ok', untracked: false, ... }` or `{ state: 'reconcile-required', reason: 'untracked-change', untracked: true, expected, actual, ... }`.
 * @param {string} root @param {string | null} [expectedHash] @param {{ now?: number | (() => number) }} [options]
 */
export async function detectUntrackedChange(root, expectedHash = null, { now = Date.now } = {}) {
  if (typeof root !== 'string' || !root) throw new AutoEditError('invalid-project', 'project root is required', { exitCode: 2 });
  const absRoot = resolve(root);
  const ledger = await readOpsLedger(absRoot);
  const current = await readCurrent(absRoot);
  if (ledger.corrupted) {
    return { state: 'reconcile-required', reason: 'ledger-corrupt', untracked: null, corrupted: ledger.corrupted, raw: ledger.raw, currentHash: current.hash, currentRev: current.rev, mainHash: current.hash };
  }
  return detectUntrackedChangeLocked(absRoot, current, ledger, expectedHash ?? null, now);
}

/**
 * Undo a committed operation as a new controlled commit: new opId, `undoOf` the original opId, baseHash CAS against
 * the current film, and the inverse ops applied to the current value. The original ledger event stays.
 * Accepts `ops` (to apply) or an `inverse` ops array (used as the ops to apply when `ops` is absent).
 * @param {string} root @param {any} request
 */
export async function undoFilm(root, request = {}) {
  if (!request || typeof request !== 'object') throw new AutoEditError('invalid-request', 'undo request must be an object', { exitCode: 2 });
  const undoOf = request.undoOf;
  if (typeof undoOf !== 'string' || !undoOf) {
    throw new AutoEditError('invalid-request', 'undoFilm requires undoOf naming the operation it reverts', { exitCode: 2, where: 'undoOf' });
  }
  let ops = request.ops;
  let inverse = request.inverse;
  if (ops === undefined) {
    if (Array.isArray(request.inverse)) {
      ops = request.inverse;
      inverse = request.redo ?? request.inverseOfUndo ?? null;
    } else if (request.inverse && typeof request.inverse === 'object' && Array.isArray(request.inverse.ops)) {
      ops = request.inverse.ops;
      inverse = request.inverse.redo ?? null;
    } else if (request.inverse && typeof request.inverse === 'object' && Array.isArray(request.inverse.inverse)) {
      ops = request.inverse.inverse;
      inverse = request.inverse.redo ?? null;
    }
  }
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new AutoEditError('invalid-ops', 'undoFilm requires ops or an inverse ops array to apply', { exitCode: 2, where: 'ops' });
  }
  return commitFilm(root, { ...request, ops, inverse: inverse === undefined ? null : inverse, kind: 'undo', undoOf });
}

/**
 * Map an undo receipt (or its opId) to its undo relationship: which operation it reverts and what the film was
 * before/after the undo. Returns null when the operation is absent or is not an undo.
 */
export async function undoReceipt(root, opIdOrReceipt, maybeReceipt = null) {
  let receipt = null;
  let original = null;
  if (root && typeof root === 'object' && typeof opIdOrReceipt !== 'string') {
    receipt = root;
    opIdOrReceipt = undefined;
    root = null;
  }
  if (typeof opIdOrReceipt === 'string') {
    receipt = await readReceipt(root, opIdOrReceipt);
    if (!receipt) return null;
  } else if (opIdOrReceipt && typeof opIdOrReceipt === 'object') {
    receipt = opIdOrReceipt;
  }
  if (!receipt || typeof receipt !== 'object') return null;
  if (receipt.kind !== 'undo' && !receipt.undoOf) return null;
  original = maybeReceipt ?? (typeof root === 'string' && receipt.undoOf ? await readReceipt(root, receipt.undoOf) : null);
  return {
    schema: 'openfilm.undo-receipt/1',
    opId: receipt.opId ?? null,
    kind: 'undo',
    undoOf: receipt.undoOf ?? null,
    originalOpId: receipt.undoOf ?? null,
    beforeHash: receipt.beforeHash ?? null,
    afterHash: receipt.afterHash ?? null,
    filmHash: receipt.filmHash ?? receipt.afterHash ?? null,
    filmRev: receipt.filmRev ?? null,
    restoredFromHash: original?.afterHash ?? original?.filmHash ?? null,
    restoredToHash: receipt.afterHash ?? receipt.filmHash ?? null,
    originalReceipt: original,
    receipt,
    at: receipt.at ?? null,
    replayed: Boolean(receipt.replayed),
  };
}

/* ── receipts, status, service wrappers ──────────────────────────────────── */

/**
 * Read the rebuildable `receipt.json` of an operation. Returns null when it is absent or corrupt; callers that need
 * authority must reconcile against the ledger instead of trusting this file.
 * @param {string} root @param {string} opId
 */
export async function readReceipt(root, opId) {
  if (typeof root !== 'string' || !root) throw new AutoEditError('invalid-project', 'project root is required', { exitCode: 2 });
  validateOpId(opId);
  const file = await readJsonSafe(join(operationDir(root, opId), 'receipt.json'));
  if (!file.exists || file.corrupt) return null;
  const value = file.value;
  if (!value || typeof value !== 'object' || value.opId !== opId) return null;
  return value;
}

/**
 * Read-only status of one operation id, derived from the ledger first and then from the operation directory.
 * States: 'committed' | 'undo' (ledger event exists), 'committing' (pending intent, main at base or after),
 * 'reconcile-required' (main diverged, corrupt evidence, ledger corrupt, receipt without ledger), 'aborted',
 * 'absent' (no event, no intent, no receipt, no reconcile state).
 * @param {string} root @param {string} opId
 */
export async function operationStatus(root, opId) {
  if (typeof root !== 'string' || !root) throw new AutoEditError('invalid-project', 'project root is required', { exitCode: 2 });
  validateOpId(opId);
  const absRoot = resolve(root);
  const ledger = await readOpsLedger(absRoot);
  const current = await readCurrent(absRoot);
  const dir = operationDir(absRoot, opId);
  if (ledger.corrupted) {
    return { state: 'reconcile-required', reason: 'ledger-corrupt', opId, committed: false, corrupted: ledger.corrupted, currentHash: current.hash, currentRev: current.rev };
  }
  const event = ledger.events.find((e) => e.opId === opId && AUTHORITATIVE_KINDS.has(e.kind));
  const intentFile = await readJsonSafe(join(dir, 'intent.json'));
  const stateFile = await readJsonSafe(join(dir, 'state.json'));
  const receiptFile = await readJsonSafe(join(dir, 'receipt.json'));
  if (event) {
    const hasReceipt = Boolean(receiptFile.value && typeof receiptFile.value === 'object' && receiptFile.value.opId === opId);
    const receipt = storedOrDerivedReceipt(event, receiptFile.value);
    const afterHash = event.afterHash ?? event.filmHash ?? null;
    return {
      state: event.kind === 'undo' ? 'undo' : 'committed', opId, kind: event.kind ?? 'commit',
      ...(event.undoOf ? { undoOf: event.undoOf } : {}),
      committed: true, pending: false, receipt, receiptMissing: !hasReceipt,
      filmHash: event.filmHash ?? event.afterHash ?? null, afterHash,
      currentHash: current.hash, currentRev: current.rev, mainAtAfter: current.hash === afterHash,
      at: event.at ?? null,
    };
  }
  const intent = intentFile.value && typeof intentFile.value === 'object' && intentFile.value.opId === opId ? intentFile.value : null;
  if (stateFile.value && stateFile.value.state === 'reconcile-required') {
    return {
      state: 'reconcile-required', reason: stateFile.value.reason ?? 'reconcile-required', opId, committed: false, pending: false,
      baseHash: intent?.baseHash ?? stateFile.value.baseHash ?? null, afterHash: intent?.afterHash ?? stateFile.value.afterHash ?? null,
      currentHash: current.hash, currentRev: current.rev, intent, stateRecord: stateFile.value,
    };
  }
  if (intentFile.corrupt || (intentFile.exists && !intent)) {
    return { state: 'reconcile-required', reason: 'intent-corrupt', opId, committed: false, pending: false, currentHash: current.hash, currentRev: current.rev };
  }
  if (!intent) {
    if (receiptFile.exists) {
      return { state: 'reconcile-required', reason: 'receipt-without-ledger', opId, committed: false, pending: false, receipt: receiptFile.value ?? null, currentHash: current.hash, currentRev: current.rev };
    }
    if (stateFile.value && stateFile.value.state === 'aborted') {
      return {
        state: 'aborted', opId, aborted: true, committed: false, pending: false,
        mainAtBase: Boolean(stateFile.value.baseHash && current.hash === stateFile.value.baseHash),
        mainAtAfter: Boolean(stateFile.value.afterHash && current.hash === stateFile.value.afterHash),
        currentHash: current.hash, currentRev: current.rev, budget: stateFile.value.budget ?? null, stateRecord: stateFile.value,
      };
    }
    return { state: 'absent', opId, committed: false, pending: false, currentHash: current.hash, currentRev: current.rev };
  }
  if (intent.state === 'aborted' || (stateFile.value && stateFile.value.state === 'aborted')) {
    return {
      state: 'aborted', opId, aborted: true, committed: false, pending: false,
      mainAtBase: current.hash === normalizeHash(intent.baseHash),
      mainAtAfter: current.hash === normalizeHash(intent.afterHash),
      currentHash: current.hash, currentRev: current.rev,
      budget: stateFile.value?.budget ?? intent.budget ?? null, intent, stateRecord: stateFile.value ?? null,
    };
  }
  const baseHash = normalizeHash(intent.baseHash);
  const afterHash = normalizeHash(intent.afterHash);
  if (!baseHash || !afterHash) {
    return { state: 'reconcile-required', reason: 'intent-corrupt', opId, committed: false, pending: false, currentHash: current.hash, currentRev: current.rev, intent };
  }
  if (current.hash === baseHash || current.hash === afterHash) {
    return {
      state: 'committing', opId, committed: false, pending: true,
      kind: intent.kind ?? 'commit', ...(intent.kind === 'undo' ? { undoOf: intent.undoOf ?? null } : {}),
      taskId: intent.taskId ?? null, candidateId: intent.candidateId ?? null,
      baseHash, afterHash, requestHash: intent.requestHash ?? null,
      mainAtBase: current.hash === baseHash, mainAtAfter: current.hash === afterHash, recoverable: true,
      currentHash: current.hash, currentRev: current.rev,
      intent, budget: intent.budget ?? null,
      nextActions: current.hash === baseHash ? ['reconcile', 'complete', 'abort'] : ['reconcile'],
    };
  }
  return {
    state: 'reconcile-required', reason: 'main-diverged', opId, committed: false, pending: false,
    kind: intent.kind ?? 'commit', taskId: intent.taskId ?? null, candidateId: intent.candidateId ?? null,
    baseHash, afterHash, currentHash: current.hash, currentRev: current.rev, intent,
  };
}

/**
 * Reconcile an operation by id, or scan every known operation and the film baseline when `opId` is omitted.
 * @param {string} root @param {{ opId?: string, authorize?: Function, now?: number | (() => number), waitMs?: number, staleMs?: number }} [options]
 */
export async function reconcile(root, options = {}) {
  if (typeof options === 'string') return reconcileOperation(root, options);
  const { opId, ...rest } = options ?? {};
  if (opId !== undefined && opId !== null) return reconcileOperation(root, opId, rest);
  return reconcileAll(root, rest);
}

/**
 * Reconcile every operation directory and every ledger opId, then report whether the current film is accounted for
 * by the ledger. Reads only (apart from rebuilding receipts / appending events through each op's recovery state).
 * @param {string} root @param {{ authorize?: Function, now?: number | (() => number), waitMs?: number, staleMs?: number }} [options]
 */
export async function reconcileAll(root, { authorize, now = Date.now, waitMs, staleMs } = {}) {
  if (typeof root !== 'string' || !root) throw new AutoEditError('invalid-project', 'project root is required', { exitCode: 2 });
  const absRoot = resolve(root);
  const dirs = await readdir(opsDirOf(absRoot), { withFileTypes: true }).catch(() => []);
  const ids = [];
  const seen = new Set();
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    let opId;
    try { opId = decodeURIComponent(d.name); } catch { continue; }
    if (seen.has(opId) || !OPID_RE.test(opId)) continue;
    seen.add(opId);
    ids.push(opId);
  }
  const ledgerBefore = await readOpsLedger(absRoot);
  if (!ledgerBefore.corrupted) {
    for (const ev of ledgerBefore.events) {
      if (!AUTHORITATIVE_KINDS.has(ev.kind) || typeof ev.opId !== 'string' || seen.has(ev.opId)) continue;
      if (!OPID_RE.test(ev.opId)) continue;
      seen.add(ev.opId);
      ids.push(ev.opId);
    }
  }
  ids.sort();
  const results = [];
  for (const opId of ids) {
    try {
      results.push(await reconcileOperation(absRoot, opId, { authorize, now, waitMs, staleMs }));
    } catch (e) {
      if (isAutoEditError(e)) results.push({ state: 'reconcile-required', reason: e.code, opId, error: e.toJSON() });
      else throw e;
    }
  }
  /** @type {any} */
  let untracked = null;
  if (ledgerBefore.corrupted) {
    untracked = { state: 'reconcile-required', reason: 'ledger-corrupt', untracked: null, corrupted: ledgerBefore.corrupted };
  } else {
    const check = await detectUntrackedChange(absRoot, null, { now });
    if (check.untracked) untracked = check;
  }
  const reconcileRequired = results.filter((r) => r && r.state === 'reconcile-required');
  if (untracked && !reconcileRequired.some((r) => r.reason === 'untracked-change' || r.reason === 'ledger-corrupt')) {
    reconcileRequired.push(untracked);
  }
  return {
    schema: 'openfilm.reconcile-report/1',
    ok: reconcileRequired.length === 0,
    opIdCount: ids.length,
    results,
    operations: results,
    reconcileRequired,
    ...(untracked ? { untracked } : {}),
    currentHash: (await readCurrent(absRoot)).hash,
  };
}

/**
 * Service wrapper for a controlled commit. Computes diff/inverse through `edits.mjs` when that module exists (with a
 * minimal built-in fallback otherwise) and forwards to `commitFilm`, which owns the lock, CAS, ledger and receipts.
 * @param {string} root @param {any} request
 */
export async function commitOps(root, request = {}) {
  if (!request || typeof request !== 'object') throw new AutoEditError('invalid-request', 'commit request must be an object', { exitCode: 2 });
  const next = { ...request };
  if (next.kind === undefined) next.kind = 'commit';
  return commitFilm(root, next);
}

/* SPEC-031 §2.1 names: commit / reconcile / undo. */
export const commit = commitOps;
export const undo = undoFilm;
export { AutoEditError, isAutoEditError };
