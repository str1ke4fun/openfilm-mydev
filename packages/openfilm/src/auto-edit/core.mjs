// @ts-check
/**
 * Shared primitives for the auto-edit layer (SPEC-031 §3, §4): envelope, errors, content hashes, canonical JSON,
 * atomic durable writes, dependency summaries and project-root resolution.
 *
 * Everything here is pure except the file helpers; none of it touches Studio, the desktop app or the network.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, realpath, rename, stat, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { normalizeActions, nextActionsFor as registryNextActions } from './command-registry.mjs';

export const AUTO_EDIT_DIR = '.film/auto-edit';
export const OPS_FILE = '.film/ops.jsonl';
export const FILM_FILE = 'film.html';
export const ENVELOPE_SCHEMA = 'openfilm.auto-edit/1';
/** The single CLI JSON envelope (SPEC-032 §5.8). Studio HTTP keeps ENVELOPE_SCHEMA. */
export const CLI_RESULT_SCHEMA = 'openfilm.cli-result/2';
/** API protocol advertised by Studio `GET /api/health` and negotiated by the CLI host client (SPEC-032 §5.14). */
export const STUDIO_API_PROTOCOL = 'openfilm.auto-edit/1';

/** A URL-, CLI- and log-safe code for a failure; `exitCode` 1 runtime, 2 argument or project error. */
export class AutoEditError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ retryable?: boolean, where?: string | null, expected?: unknown, actual?: unknown, exitCode?: number, data?: unknown }} [extra]
   */
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'AutoEditError';
    this.code = code;
    this.retryable = Boolean(extra.retryable);
    this.where = extra.where ?? null;
    if (extra.expected !== undefined) this.expected = extra.expected;
    if (extra.actual !== undefined) this.actual = extra.actual;
    this.exitCode = extra.exitCode ?? 1;
    if (extra.data !== undefined) this.data = extra.data;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      where: this.where,
      ...(this.expected !== undefined ? { expected: this.expected } : {}),
      ...(this.actual !== undefined ? { actual: this.actual } : {}),
      exitCode: this.exitCode,
      ...(this.data !== undefined ? { details: this.data } : {}),
    };
  }
}

export const isAutoEditError = (/** @type {unknown} */ e) => e instanceof AutoEditError;

/** Turn anything thrown into an AutoEditError. */
export function asAutoEditError(/** @type {unknown} */ e) {
  if (e instanceof AutoEditError) return e;
  const message = e instanceof Error ? e.message : String(e);
  return new AutoEditError('internal-error', message, { exitCode: 1 });
}

/** A successful envelope: `{ schema, command, ok, status, data, warnings, nextActions }`.
 * @param {{ schema?: string, command?: string, status?: string, data?: any, warnings?: any[], nextActions?: any[] }} options
 */
export function envelope({
  schema = ENVELOPE_SCHEMA,
  command = '',
  status = 'ok',
  data = null,
  warnings = [],
  nextActions = [],
} = {}) {
  return { schema, command, ok: true, status, data, warnings, nextActions };
}

/** The envelope for a partial read: the request is still answered, missing pieces are listed in `missing`.
 * @param {{ schema?: string, command?: string, data?: any, warnings?: any[], nextActions?: any[], missing?: any[] }} options
 */
export function partialEnvelope({ schema, command, data, warnings = [], nextActions = [], missing = [] } = {}) {
  return {
    schema,
    command,
    ok: true,
    status: 'partial',
    data: data === null || typeof data !== 'object' || Array.isArray(data) ? data : { ...data, missing },
    warnings: warnings.length ? warnings : missing.map((m) => ({ code: 'partial', message: String(m) })),
    nextActions,
  };
}

/** The envelope for a failure, with `error` carrying the typed reason.
 * @param {{ schema?: string, command?: string, error?: unknown, data?: any, warnings?: any[], nextActions?: any[] }} options
 */
export function errorEnvelope({ schema = ENVELOPE_SCHEMA, command = '', error, data = null, warnings = [], nextActions = [] }) {
  const e = asAutoEditError(error);
  return {
    schema,
    command,
    ok: false,
    status: 'failed',
    data,
    error: e.toJSON(),
    warnings,
    nextActions,
  };
}

export const okStatusOf = (/** @type {any} */ value) => (value?.status === 'partial' ? 'partial' : 'ok');

/* ── CLI result envelope (openfilm.cli-result/2) ──────────────────────────── */

/** Default recovery actions for an error code, from the command registry. */
export function nextActionsFor(/** @type {string} */ code, ctx = {}) {
  return registryNextActions(code, ctx);
}

/**
 * The CLI success envelope: `{ schema:'openfilm.cli-result/2', command, ok, status, data, error?, warnings, nextActions }`.
 * `status` is `ok | partial | error`; `ok === (status !== 'error')`.
 * @param {{ command?: string, status?: string, data?: any, error?: unknown, warnings?: any[], nextActions?: any[] }} [options]
 */
export function cliResult({ command = '', status = 'ok', data = null, error, warnings = [], nextActions = [] } = {}) {
  const st = status === 'failed' ? 'error' : status === 'partial' ? 'partial' : error !== undefined || status === 'error' ? 'error' : 'ok';
  /** @type {Record<string, any>} */
  const out = { schema: CLI_RESULT_SCHEMA, command, ok: st !== 'error', status: st, data: data === undefined ? null : data };
  if (error !== undefined) out.error = asAutoEditError(error).toJSON();
  out.warnings = Array.isArray(warnings) ? warnings : [];
  out.nextActions = normalizeActions(nextActions);
  return out;
}

/**
 * The CLI error envelope. `error.exitCode` is the process exit status, `error.details` carries `e.data`, and
 * `nextActions` is never empty: explicit actions, then the error's own `data.nextActions`, then `ERROR_ACTIONS[code]`.
 * @param {{ command?: string, error: unknown, data?: any, warnings?: any[], nextActions?: any[] }} options
 */
export function cliError({ command = '', error, data = null, warnings = [], nextActions = [] } = /** @type {any} */ ({})) {
  const e = asAutoEditError(error);
  const errorData = /** @type {any} */ (e.data);
  const fromError = Array.isArray(errorData?.nextActions) ? errorData.nextActions : [];
  const chosen = Array.isArray(nextActions) && nextActions.length
    ? nextActions
    : fromError.length
      ? fromError
      : nextActionsFor(e.code, { command });
  return {
    schema: CLI_RESULT_SCHEMA,
    command,
    ok: false,
    status: 'error',
    data: data === undefined ? null : data,
    error: e.toJSON(),
    warnings: Array.isArray(warnings) ? warnings : [],
    nextActions: normalizeActions(chosen),
  };
}

/* ── input normalization (SPEC-032 §5.1) ──────────────────────────────────── */

const typeNameOf = (/** @type {unknown} */ value) => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);

/**
 * Normalize an ops input: a bare ops array or an object with an `ops` array. Structure errors are `invalid-input`
 * (exit 2) with `details.reason` and `where:'ops'`; JSON syntax errors are raised earlier as `invalid-json`.
 * @param {unknown} value @param {{ what?: string, allowEmpty?: boolean }} [options]
 * @returns {any[]}
 */
export function normalizeOpsInput(value, { what = 'ops', allowEmpty = false } = {}) {
  const actual = typeNameOf(value);
  const expected = 'ops[] | {ops:[]}';
  const fail = (/** @type {string} */ reason, /** @type {string} */ message, extra = {}) => {
    throw new AutoEditError('invalid-input', message, {
      exitCode: 2, where: 'ops', expected, actual, data: { code: 'invalid-input', where: 'ops', expected, actual, reason, ...extra },
    });
  };
  /** @type {unknown[]} */
  let ops;
  if (Array.isArray(value)) ops = value;
  else if (value && typeof value === 'object' && Array.isArray(/** @type {any} */ (value).ops)) ops = /** @type {any} */ (value).ops;
  else { fail('invalid-structure', `${what} input must be an ops array or an object with an ops array`); return []; }
  if (!ops.length && !allowEmpty) fail('empty-ops', `${what} input has no ops`);
  ops.forEach((op, i) => {
    if (!op || typeof op !== 'object' || Array.isArray(op)) fail('invalid-op', `${what}[${i}] must be an object`, { index: i, actual: typeNameOf(op) });
  });
  return ops;
}

/**
 * Resolve the canonical `--task` flag with its deprecated alias `--task-id`: same value passes, different values
 * are `conflicting-options` (exit 2).
 * @param {Record<string, any>} opts
 * @returns {string | null}
 */
export function normalizeTaskFlags(opts = {}) {
  const norm = (/** @type {unknown} */ v) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim());
  const task = norm(opts.task);
  const taskId = norm(opts['task-id']);
  if (task && taskId && task !== taskId) {
    throw new AutoEditError('conflicting-options', `--task (${task}) and --task-id (${taskId}) disagree; --task is canonical`, {
      exitCode: 2, where: 'task', expected: task, actual: taskId,
      data: { code: 'conflicting-options', options: ['--task', '--task-id'], values: { task, 'task-id': taskId } },
    });
  }
  return task ?? taskId ?? null;
}

/** Round a number for semantic comparison (film.html seconds are milliseconds). */
const semanticNum = (/** @type {unknown} */ v) => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : v;
};

/**
 * The semantic projection of a film value: numeric fields rounded, key order irrelevant (canonicalJson sorts),
 * mute folded into volume, raw whitespace dropped. Pure formatting differences read the same.
 * @param {any} value
 */
export function semanticFilmValue(value) {
  const stage = value?.stage ?? { w: 1920, h: 1080 };
  const clipOf = (/** @type {any} */ c) => {
    /** @type {Record<string, any>} */
    const out = {};
    if (c.id != null) out.id = String(c.id);
    if (c.src != null) out.src = String(c.src);
    out.at = semanticNum(c.at ?? 0);
    if (c.time !== undefined) out.time = Array.isArray(c.time) ? c.time.map(semanticNum) : [semanticNum(c.time)];
    if (c.disabled) out.disabled = true;
    out.speed = semanticNum(c.speed ?? 1);
    out.volume = semanticNum(c.volume ?? 1);
    if (c.sound) out.sound = true;
    if (c.size) out.size = { w: semanticNum(c.size.w), h: semanticNum(c.size.h) };
    if (c.class) out.class = String(c.class).trim().split(/\s+/).join(' ');
    if (c.box) {
      /** @type {Record<string, number>} */
      const box = {};
      for (const k of Object.keys(c.box).sort()) if (c.box[k] != null) box[k] = /** @type {number} */ (semanticNum(c.box[k]));
      out.box = box;
    }
    if (Array.isArray(c.fade)) out.fade = c.fade.map(semanticNum);
    if (c.style) out.style = String(c.style).split(';').map((s) => s.trim().replace(/\s*:\s*/, ': ')).filter(Boolean).sort();
    if (c.overrides !== undefined) out.overrides = c.overrides;
    if (c.attrs && Object.keys(c.attrs).length) out.attrs = Object.fromEntries(Object.entries(c.attrs).sort(([a], [b]) => a.localeCompare(b)));
    return out;
  };
  const trackOf = (/** @type {any} */ t) => {
    /** @type {Record<string, any>} */
    const out = {};
    if (t.locked) out.locked = true;
    if (t.hidden) out.hidden = true;
    if (t.muted) out.muted = true;
    if (t.attrs && Object.keys(t.attrs).length) out.attrs = Object.fromEntries(Object.entries(t.attrs).sort(([a], [b]) => a.localeCompare(b)));
    if (t.captions) out.captions = { src: String(t.captions.src ?? ''), kind: t.captions.kind ?? 'captions', ...(t.captions.srclang ? { srclang: t.captions.srclang } : {}), ...(t.captions.label ? { label: t.captions.label } : {}) };
    out.clips = (Array.isArray(t.clips) ? t.clips : []).map(clipOf);
    return out;
  };
  /** @type {Record<string, any>} */
  const out = {
    stage: { w: Number(stage.w), h: Number(stage.h) },
    tracks: (Array.isArray(value?.tracks) ? value.tracks : []).map(trackOf),
  };
  if (value?.keyframes && Object.keys(value.keyframes).length) {
    out.keyframes = Object.fromEntries(Object.entries(value.keyframes).sort(([a], [b]) => a.localeCompare(b)));
  }
  return out;
}

/** Semantic content hash of a film value: `sha256:<64 hex>` over the canonical semantic projection. */
export function filmContentHashOf(/** @type {any} */ value) {
  return hashCanonical(semanticFilmValue(value));
}

/** Display revision of a semantic content hash: `rev:<first 16 hex>`. */
export function contentRevOf(/** @type {string} */ hash) {
  const raw = String(hash ?? '');
  const hex = raw.startsWith('sha256:') ? raw.slice(7) : raw.startsWith('rev:') ? raw.slice(4) : raw;
  return `rev:${hex.slice(0, 16)}`;
}

/* ── hashing ─────────────────────────────────────────────────────────────── */

/** sha256 of bytes or text, as 64 lowercase hex characters. */
export function sha256Hex(/** @type {string | Uint8Array} */ data) {
  return createHash('sha256').update(data).digest('hex');
}

/** The content identity of a film.html text: `sha256:<64 hex>`. The sole CAS key for controlled writes. */
export function filmHashOf(/** @type {string} */ text) {
  return `sha256:${sha256Hex(text)}`;
}

/** The display revision of a film hash (or a raw hex digest): its first 16 hex characters. */
export function filmRevOf(/** @type {string} */ hashOrText) {
  const hex = String(hashOrText).startsWith('sha256:') ? String(hashOrText).slice(7) : /^[0-9a-f]{16,64}$/i.test(String(hashOrText)) ? String(hashOrText) : sha256Hex(String(hashOrText));
  return hex.slice(0, 16);
}

/** Normalize a caller-supplied hash: full sha256 or a 16-char display rev is never accepted as a CAS key. */
export function normalizeHash(/** @type {string | null | undefined} */ value) {
  if (value == null) return null;
  const s = String(value).trim().toLowerCase();
  if (!/^(sha256:)?[0-9a-f]{64}$/.test(s)) return null;
  return s.startsWith('sha256:') ? s : `sha256:${s}`;
}

/** Require a full content hash; reject display revisions and malformed values with `invalid-hash`. */
export function requireHash(/** @type {string | null | undefined} */ value, /** @type {string} */ where = 'hash') {
  const h = normalizeHash(value);
  if (!h) throw new AutoEditError('invalid-hash', `${where} must be sha256:<64 hex> (filmHash, not filmRev)`, { where, expected: 'sha256:<64 hex>', actual: value ?? null, exitCode: 2 });
  return h;
}

/** Canonical JSON: object keys sorted, array order kept, undefined members dropped, no whitespace. */
export function canonicalJson(/** @type {unknown} */ value) {
  /** @param {any} v @returns {any} */
  const walk = (v) => {
    if (v === undefined) return undefined;
    if (v === null || typeof v !== 'object') return typeof v === 'number' && !Number.isFinite(v) ? null : v;
    if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : walk(x)));
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const k of Object.keys(/** @type {Record<string, unknown>} */ (v)).sort()) {
      const w = walk(/** @type {any} */ (v)[k]);
      if (w !== undefined) out[k] = w;
    }
    return out;
  };
  return JSON.stringify(walk(value) ?? null);
}

export const hashCanonical = (/** @type {unknown} */ value) => `sha256:${sha256Hex(canonicalJson(value))}`;

export async function sha256File(/** @type {string} */ file) {
  const data = await readFile(file);
  return `sha256:${sha256Hex(data)}`;
}

/* ── ranges ──────────────────────────────────────────────────────────────── */

/**
 * Parse a `[from, to)` range from `"a:b"` or `[a, b]`. Seconds, finite, non-negative, `to > from`.
 * @param {string | number[] | null | undefined} input
 * @param {string} [where]
 * @returns {[number, number]}
 */
export function parseRange(input, where = 'range') {
  /** @type {unknown[]} */
  let pair;
  if (typeof input === 'string') {
    const m = input.trim().match(/^([+-]?\d*\.?\d+):([+-]?\d*\.?\d+)$/);
    if (!m) throw new AutoEditError('invalid-range', `${where} must be "from:to" in seconds`, { where, expected: 'from:to', actual: input, exitCode: 2 });
    pair = [Number(m[1]), Number(m[2])];
  } else if (Array.isArray(input) && input.length === 2) {
    pair = input;
  } else {
    throw new AutoEditError('invalid-range', `${where} must be [from, to] in seconds`, { where, expected: '[from,to]', actual: input ?? null, exitCode: 2 });
  }
  const [from, to] = pair.map((v) => (typeof v === 'number' ? v : Number(v)));
  if (!Number.isFinite(from) || !Number.isFinite(to)) {
    throw new AutoEditError('invalid-range', `${where} must hold finite seconds`, { where, expected: 'finite seconds', actual: input, exitCode: 2 });
  }
  if (from < 0 || to < 0) {
    throw new AutoEditError('invalid-range', `${where} must not be negative`, { where, expected: '>= 0', actual: [from, to], exitCode: 2 });
  }
  if (!(to > from)) {
    throw new AutoEditError('invalid-range', `${where} must end after it starts`, { where, expected: 'to > from', actual: [from, to], exitCode: 2 });
  }
  return [from, to];
}

/** Half-open intersection; adjacent endpoints do not overlap. Null when they do not meet. */
export function intersectRange(/** @type {[number, number]} */ a, /** @type {[number, number]} */ b) {
  const lo = Math.max(a[0], b[0]);
  const hi = Math.min(a[1], b[1]);
  return lo < hi ? /** @type {[number, number]} */ ([lo, hi]) : null;
}

/** Round for display only; internal computation keeps raw precision. */
export const roundSec = (/** @type {number} */ n, /** @type {number} */ digits = 6) => {
  const k = 10 ** digits;
  return Math.round(n * k) / k;
};

/** Union length of sorted or unsorted half-open ranges, clamped to `[from, to)`. */
export function coveredSeconds(/** @type {[number, number][]} */ ranges, /** @type {[number, number] | null} */ clamp = null) {
  /** @type {[number, number][]} */
  const clipped = [];
  for (const r of ranges) {
    const c = clamp ? intersectRange(r, clamp) : r;
    if (c) clipped.push(c);
  }
  clipped.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let total = 0;
  let cur = null;
  for (const r of clipped) {
    if (!cur) { cur = [r[0], r[1]]; continue; }
    if (r[0] <= cur[1]) cur[1] = Math.max(cur[1], r[1]);
    else { total += cur[1] - cur[0]; cur = [r[0], r[1]]; }
  }
  if (cur) total += cur[1] - cur[0];
  return total;
}

/** The gaps of `[from, to)` not covered by `ranges`, sorted. */
export function uncoveredRanges(/** @type {[number, number][]} */ ranges, /** @type {[number, number]} */ query) {
  /** @type {[number, number][]} */
  const clipped = [];
  for (const r of ranges) {
    const c = intersectRange(r, query);
    if (c) clipped.push(c);
  }
  clipped.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  /** @type {[number, number][]} */
  const gaps = [];
  let at = query[0];
  for (const r of clipped) {
    if (r[0] > at) gaps.push([at, r[0]]);
    at = Math.max(at, r[1]);
  }
  if (at < query[1]) gaps.push([at, query[1]]);
  return gaps;
}

/* ── files ───────────────────────────────────────────────────────────────── */

/** ISO time helper so tests can freeze the clock through an explicit `now`. */
export const isoNow = (/** @type {number} */ now = Date.now()) => new Date(now).toISOString();

/**
 * Write a file durably: same-directory temp file, fsync, atomic rename, then best-effort directory fsync.
 * Returns `{ durability: 'synced' | 'best-effort' }` (Windows cannot fsync a directory handle).
 * @param {string} file @param {string | Uint8Array} data
 * @param {{ fsync?: boolean, mode?: number, io?: Record<string, any> }} [o]
 */
export async function writeAtomic(file, data, { fsync = true, mode, io = {} } = {}) {
  const fs = { mkdir, open, rename, unlink, ...io };
  const dir = dirname(file);
  await fs.mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let durability = fsync ? 'synced' : 'best-effort';
  const h = await fs.open(tmp, 'wx', mode);
  try {
    await h.writeFile(data);
    if (fsync) await h.sync();
  } catch (e) {
    try { await h.close(); } catch {}
    try { await fs.unlink(tmp); } catch {}
    throw e;
  }
  try { await h.close(); }
  catch (e) {
    try { await fs.unlink(tmp); } catch {}
    throw e;
  }
  try {
    await fs.rename(tmp, file);
  } catch (e) {
    try { await fs.unlink(tmp); } catch {}
    throw e;
  }
  if (fsync) {
    try {
      const d = await fs.open(dir, 'r');
      try { await d.sync(); } catch { durability = 'best-effort'; }
      await d.close();
    } catch { durability = 'best-effort'; }
  }
  return { durability };
}

/**
 * Append one line durably (open in append mode, write, fsync, close). On a write or fsync failure the file is
 * rolled back to its previous size (or removed when newly created), so a failed append never leaves a half line.
 */
export async function appendLineDurable(/** @type {string} */ file, /** @type {string} */ line, /** @type {{ fsync?: boolean, io?: Record<string, any> }} */ { fsync = true, io = {} } = {}) {
  const fs = { mkdir, open, unlink, stat, ...io };
  await fs.mkdir(dirname(file), { recursive: true });
  let existed = true;
  try { await fs.stat(file); } catch (e) { if (/** @type {any} */ (e)?.code === 'ENOENT') existed = false; else throw e; }
  const h = await fs.open(file, 'a+');
  let prevSize = 0;
  try {
    const st = await h.stat();
    prevSize = st && typeof st.size === 'number' ? st.size : 0;
    await h.writeFile(line.endsWith('\n') ? line : `${line}\n`);
    if (fsync) await h.sync();
  } catch (e) {
    try { await h.close(); } catch {}
    if (existed) {
      /* Windows refuses to truncate an append-mode handle; roll back through a separate read/write handle. */
      try {
        const t = await fs.open(file, 'r+');
        try { await t.truncate(prevSize); } finally { try { await t.close(); } catch {} }
      } catch {}
    } else {
      try { await fs.unlink(file); } catch {}
    }
    throw e;
  }
  await h.close();
  return { durability: fsync ? 'synced' : 'best-effort' };
}

export async function readJsonFile(/** @type {string} */ file, fallback = null) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT' && fallback !== undefined) return fallback;
    if (e instanceof SyntaxError && fallback !== undefined) return fallback;
    throw e;
  }
}

export async function writeJsonAtomic(/** @type {string} */ file, /** @type {unknown} */ value, o = {}) {
  return writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`, o);
}

export async function statOrNull(/** @type {string} */ file) {
  try {
    const s = await stat(file);
    return { size: s.size, mtimeMs: s.mtimeMs, isFile: s.isFile(), isDirectory: s.isDirectory() };
  } catch { return null; }
}

/** Find the project root around `start`: the nearest folder holding film.html. */
export function findProjectRoot(/** @type {string} */ start = process.cwd()) {
  let dir = resolve(start);
  for (let i = 0; i < 64; i++) {
    if (existsSync(join(dir, FILM_FILE))) return dir;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  throw new AutoEditError('not-a-project', `no ${FILM_FILE} in ${resolve(start)} or its folders`, { where: start, exitCode: 2 });
}

const RESERVED_WIN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * Resolve a project-relative path safely: no `..` escape, absolute / drive / UNC / device path, Windows ADS (`:`),
 * reserved device name, or symlink whose real path leaves `root`. Returns the absolute path.
 * @param {string} root @param {string} rel @param {{ allowMissing?: boolean } } [o]
 */
export async function safeProjectPath(root, rel, { allowMissing = true } = {}) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) {
    throw new AutoEditError('path-denied', 'a project path must be a non-empty relative path', { where: String(rel), exitCode: 2 });
  }
  const slashed = rel.replace(/\\/g, '/');
  if (slashed.startsWith('/') || isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || slashed.startsWith('//')) {
    throw new AutoEditError('path-denied', 'absolute, drive and UNC paths are not allowed', { where: rel, exitCode: 2 });
  }
  for (const seg of slashed.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') throw new AutoEditError('path-denied', '".." is not allowed in a project path', { where: rel, exitCode: 2 });
    if (seg.includes(':')) throw new AutoEditError('path-denied', 'Windows ADS streams are not allowed', { where: rel, exitCode: 2 });
    if (RESERVED_WIN.test(seg.replace(/[. ]+$/, ''))) throw new AutoEditError('path-denied', 'reserved device names are not allowed', { where: rel, exitCode: 2 });
  }
  const realRoot = await realpath(root).catch(() => resolve(root));
  const abs = resolve(realRoot, slashed);
  if (!inside(realRoot, abs)) throw new AutoEditError('path-denied', 'the path leaves the project root', { where: rel, exitCode: 2 });
  let probe = abs;
  for (let i = 0; i < 64; i++) {
    try {
      const real = await realpath(probe);
      if (!inside(realRoot, probe === abs ? real : resolve(real, relative(probe, abs)))) {
        throw new AutoEditError('path-denied', 'a symbolic link leaves the project root', { where: rel, exitCode: 2 });
      }
      break;
    } catch (e) {
      if (e instanceof AutoEditError) throw e;
      if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT' && allowMissing) {
        const up = dirname(probe);
        if (up === probe) throw new AutoEditError('path-denied', 'the path leaves the project root', { where: rel, exitCode: 2 });
        probe = up;
        continue;
      }
      if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') throw new AutoEditError('path-missing', `${rel} does not exist`, { where: rel, exitCode: 2 });
      throw e;
    }
  }
  return abs;
}

const inside = (/** @type {string} */ root, /** @type {string} */ abs) => {
  const rel = relative(root, abs);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel) && rel.split(sep)[0] !== '..');
};

/** Project-relative POSIX path for display and stable keys. */
export const projectRel = (/** @type {string} */ root, /** @type {string} */ abs) => relative(root, abs).split(sep).join('/');

/* ── dependencies ────────────────────────────────────────────────────────── */

/**
 * Content summary of the files a target reads (SPEC-031 §3.1): stable-sorted by project-relative path and role.
 * @param {string} root
 * @param {{ path: string, role?: string }[] | null | undefined} refs
 */
export async function dependencySummary(root, refs) {
  if (refs == null) return { depsHash: null, depsStatus: 'unverified', dependencies: [] };
  /** @type {Map<string, { path: string, role: string }>} */
  const uniq = new Map();
  for (const r of refs) {
    if (!r || typeof r.path !== 'string') continue;
    const path = r.path.replace(/\\/g, '/').replace(/^\.\//, '');
    const role = r.role ?? 'file';
    uniq.set(`${path}\0${role}`, { path, role });
  }
  const sorted = [...uniq.values()].sort((a, b) => a.path.localeCompare(b.path) || a.role.localeCompare(b.role));
  /** @type {{ path: string, role: string, exists: boolean, hash: string | null, size: number | null }[]} */
  const dependencies = [];
  let missing = 0;
  for (const r of sorted) {
    let abs;
    try { abs = await safeProjectPath(root, r.path); } catch { missing++; dependencies.push({ ...r, exists: false, hash: null, size: null }); continue; }
    try {
      const s = await stat(abs);
      if (!s.isFile()) { missing++; dependencies.push({ ...r, exists: false, hash: null, size: null }); continue; }
      dependencies.push({ ...r, exists: true, hash: await sha256File(abs), size: s.size });
    } catch {
      missing++;
      dependencies.push({ ...r, exists: false, hash: null, size: null });
    }
  }
  if (!dependencies.length) return { depsHash: null, depsStatus: 'unverified', dependencies };
  const depsHash = hashCanonical(dependencies.map((d) => ({ path: d.path, role: d.role, hash: d.hash })));
  return { depsHash, depsStatus: missing ? 'partial' : 'complete', dependencies };
}

/** Normalize a dependency summary to its comparable form. */
export const depsKeyOf = (/** @type {any} */ summary) => (summary && typeof summary.depsHash === 'string' ? `${summary.depsHash}|${summary.depsStatus}` : 'unverified');

/** Stable random-free suffix for ids when the caller has no counter: short content-derived token. */
export const shortId = (/** @type {string} */ seed, /** @type {number} */ length = 8) => sha256Hex(seed).slice(0, length);
