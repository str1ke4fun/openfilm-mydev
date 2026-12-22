/**
 * Task files and phase state (SPEC-031 §3.2-3.3).
 *
 * A task exists only after an explicit create: `.film/auto-edit/tasks/<taskId>/task.json` holds the
 * `openfilm.task-input/1` fields plus revision and authorization reference; `progress.json` holds the phase,
 * sequence, last confirmed film/deps hashes and next actions. Both are written atomically. Read paths never write.
 * In-flight commit intents under `.film/auto-edit/operations/<opId>/intent.json` are never discarded by amend,
 * resume or cancel: the authoritative state is `.film/ops.jsonl`, and an intent without an authoritative event is
 * reported as pending (phase `reconcile-required` when the film no longer matches the intent's base).
 */
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import {
  AUTO_EDIT_DIR, AutoEditError, FILM_FILE, OPS_FILE, canonicalJson, filmHashOf, filmRevOf, hashCanonical, isoNow,
  normalizeHash, parseRange, readJsonFile, safeProjectPath, sha256File, shortId, writeJsonAtomic,
} from './core.mjs';
import { confirmToken } from './edits.mjs';

export const TASKS_DIR = '.film/auto-edit/tasks';
export const OPERATIONS_DIR = '.film/auto-edit/operations';
export const TASK_SCHEMA = 'openfilm.task/1';
export const TASK_INPUT_SCHEMA = 'openfilm.task-input/1';
export const TASK_PROGRESS_SCHEMA = 'openfilm.task-progress/1';
export const PROGRESS_SCHEMA = TASK_PROGRESS_SCHEMA;
export const TASK_ENVELOPE_SCHEMA = 'openfilm.task/1';
export const TASK_PHASES = Object.freeze(['ready', 'working', 'reviewing', 'paused', 'completed', 'cancelled', 'reconcile-required']);
export const HISTORY_LIMIT = 50;

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** @param {unknown} v @returns {v is Record<string, any>} */
const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** @param {string} taskId */
export function isTaskId(taskId) {
  return typeof taskId === 'string' && ID_PATTERN.test(taskId) && !taskId.includes('..');
}

function failInput(message, extra = {}) {
  return new AutoEditError('invalid-task-input', message, { exitCode: 2, ...extra });
}

function taskMissing(taskId) {
  return new AutoEditError('task-missing', `no task ${JSON.stringify(String(taskId))} in this project`, {
    where: 'taskId', actual: taskId ?? null, exitCode: 2,
  });
}

const tasksRoot = (root) => join(resolve(root), TASKS_DIR);
const taskDirOf = (root, taskId) => join(tasksRoot(root), taskId);
const taskFileOf = (root, taskId) => join(taskDirOf(root, taskId), 'task.json');
const progressFileOf = (root, taskId) => join(taskDirOf(root, taskId), 'progress.json');

/** Project-relative POSIX path. */
const relOf = (root, abs) => relative(resolve(root), abs).split(sep).join('/');

/* ── input validation ─────────────────────────────────────────────────────── */

/** Wrap parseRange failures into the task-input error family (still exit 2). */
function rangeOf(value, where) {
  try { return parseRange(value, where); }
  catch (e) {
    const err = /** @type {any} */ (e);
    throw failInput(err?.message ?? `${where} is not a valid range`, { where, expected: '[from, to] with to > from', actual: value });
  }
}

/** Validate/normalize a scope object. With `partial`, only present fields are validated and returned. */
export function normalizeScope(raw, { partial = false } = {}) {
  if (!isRecord(raw)) throw failInput('scope must be an object', { where: 'scope', actual: raw ?? null });
  /** @type {Record<string, any>} */
  const out = {};
  if ('axis' in raw || !partial) {
    if (typeof raw.axis !== 'string' || !raw.axis.trim()) {
      throw failInput('scope.axis must be a non-empty string', { where: 'scope.axis', actual: raw.axis ?? null });
    }
    out.axis = raw.axis.trim();
  }
  if ('range' in raw) {
    if (raw.range === null) { if (!partial) out.range = null; }
    else out.range = rangeOf(raw.range, 'scope.range');
  }
  if ('clips' in raw) {
    if (raw.clips === null) { if (!partial) out.clips = []; }
    else {
      if (!Array.isArray(raw.clips)) throw failInput('scope.clips must be an array of clip ids', { where: 'scope.clips', actual: raw.clips });
      out.clips = raw.clips.map((clip, i) => {
        if (typeof clip !== 'string' || !clip.trim()) throw failInput(`scope.clips[${i}] must be a non-empty string`, { where: `scope.clips[${i}]`, actual: clip });
        return clip;
      });
    }
  }
  return out;
}

function argInvalid(message, where, actual = null) {
  return new AutoEditError('invalid-arguments', message, { where, actual, exitCode: 2, data: { code: 'invalid-arguments' } });
}

function taskStale(taskId, expected, actual) {
  return new AutoEditError('task-stale', `task ${taskId} is at rev ${actual}, not ${expected}`, {
    where: 'expectedRev', expected, actual, exitCode: 3, retryable: false,
    data: { code: 'task-stale', taskId, expected, actual },
  });
}

function expectedRevOption(options) {
  const raw = options?.expectedRev ?? options?.expectedTaskRev ?? null;
  if (raw == null) return null;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    throw argInvalid('expectedRev must be a positive integer', 'expectedRev', raw);
  }
  return raw;
}

const HEX64 = /^[0-9a-f]{64}$/;

/** Normalize a preserve-file expected sha256 to 64 lowercase hex characters (accepts an optional sha256: prefix). */
function normalizeReqSha(value, where) {
  if (typeof value !== 'string') throw argInvalid(`${where} must be a 64-character hex sha256`, where, value ?? null);
  const s = value.trim().toLowerCase().replace(/^sha256:/, '');
  if (!HEX64.test(s)) throw argInvalid(`${where} must be a 64-character hex sha256`, where, value);
  return s;
}

const normReqPath = (value) => String(value ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');

function normalizeRequirements(raw) {
  if (!Array.isArray(raw)) throw failInput('requirements must be an array', { where: 'requirements', actual: raw });
  const seen = new Set();
  return raw.map((item, i) => {
    const where = `requirements[${i}]`;
    if (!isRecord(item)) throw failInput(`${where} must be an object`, { where, actual: item });
    if (typeof item.id !== 'string' || !item.id.trim()) throw failInput(`${where}.id must be a non-empty string`, { where: `${where}.id`, actual: item.id ?? null });
    const id = item.id.trim();
    if (seen.has(id)) throw failInput(`duplicate requirement id "${id}"`, { where: `${where}.id`, actual: id });
    seen.add(id);
    if (typeof item.kind !== 'string' || !item.kind.trim()) throw failInput(`${where}.kind must be a non-empty string`, { where: `${where}.kind`, actual: item.kind ?? null });
    /** @type {Record<string, any>} */
    const out = { ...item, id, kind: item.kind.trim() };
    if ('range' in out && out.range !== null) out.range = rangeOf(out.range, `${where}.range`);
    for (const key of ['clip', 'path', 'note', 'reason']) {
      if (key in out && out[key] !== null && typeof out[key] !== 'string') {
        throw failInput(`${where}.${key} must be a string`, { where: `${where}.${key}`, actual: out[key] });
      }
    }
    if (out.kind === 'preserve-file') {
      const path = typeof out.path === 'string' ? out.path.trim() : '';
      if (!path) throw argInvalid(`${where}.path is required for preserve-file`, `${where}.path`, out.path ?? null);
      out.path = path;
      const aliases = ['sha256', 'hash', 'expectedHash'].filter((k) => item[k] !== undefined && item[k] !== null);
      if (aliases.length) {
        const values = aliases.map((k) => normalizeReqSha(item[k], `${where}.${k}`));
        if (new Set(values).size > 1) throw argInvalid(`${where} has conflicting sha256 aliases`, `${where}.sha256`, values);
        out.sha256 = values[0];
      } else {
        delete out.sha256;
      }
      delete out.hash;
      delete out.expectedHash;
    }
    return out;
  });
}

function normalizePreferences(raw) {
  if (!Array.isArray(raw)) throw failInput('preferences must be an array of strings', { where: 'preferences', actual: raw });
  return raw.map((item, i) => {
    if (typeof item !== 'string' || !item.trim()) throw failInput(`preferences[${i}] must be a non-empty string`, { where: `preferences[${i}]`, actual: item });
    return item;
  });
}

function normalizeDeliverables(raw) {
  if (!Array.isArray(raw)) throw failInput('deliverables must be an array', { where: 'deliverables', actual: raw });
  return raw.map((item, i) => {
    const where = `deliverables[${i}]`;
    if (!isRecord(item)) throw failInput(`${where} must be an object`, { where, actual: item });
    if (typeof item.kind !== 'string' || !item.kind.trim()) throw failInput(`${where}.kind must be a non-empty string`, { where: `${where}.kind`, actual: item.kind ?? null });
    if ('path' in item && item.path !== null && typeof item.path !== 'string') {
      throw failInput(`${where}.path must be a string`, { where: `${where}.path`, actual: item.path });
    }
    return { ...item, kind: item.kind.trim() };
  });
}

/**
 * Validate and normalize a task input. On create (`partial: false`) `schema`, `goal` and `scope.axis` are required;
 * on amend (`partial: true`) only the provided fields are validated and returned.
 * @param {unknown} input
 * @param {{ partial?: boolean }} [options]
 */
export function validateTaskInput(input, { partial = false } = {}) {
  if (!isRecord(input)) throw failInput('task input must be a JSON object', { where: 'input', actual: input ?? null });
  if ('schema' in input && input.schema !== TASK_INPUT_SCHEMA) {
    throw failInput(`task input schema must be ${TASK_INPUT_SCHEMA}`, { where: 'schema', expected: TASK_INPUT_SCHEMA, actual: input.schema ?? null });
  }
  if (!partial && input.schema === undefined) {
    throw failInput(`task input schema must be ${TASK_INPUT_SCHEMA}`, { where: 'schema', expected: TASK_INPUT_SCHEMA, actual: null });
  }
  /** @type {Record<string, any>} */
  const out = {};
  if ('originRef' in input && input.originRef !== undefined) {
    if (input.originRef !== null && (typeof input.originRef !== 'string' || !input.originRef.trim())) {
      throw failInput('originRef must be a non-empty string or null', { where: 'originRef', actual: input.originRef });
    }
    out.originRef = input.originRef === null ? null : input.originRef.trim();
  } else if (!partial) out.originRef = null;
  if ('goal' in input && input.goal !== undefined) {
    if (typeof input.goal !== 'string' || !input.goal.trim()) throw failInput('goal must be a non-empty string', { where: 'goal', actual: input.goal });
    out.goal = input.goal.trim();
  } else if (!partial) {
    throw failInput('goal is required', { where: 'goal', expected: 'non-empty string', actual: null });
  }
  if ('scope' in input && input.scope !== undefined) out.scope = normalizeScope(input.scope, { partial });
  else if (!partial) throw failInput('scope is required', { where: 'scope', expected: 'object with axis', actual: null });
  if ('requirements' in input) {
    if (input.requirements === undefined || input.requirements === null) { if (!partial) out.requirements = []; }
    else out.requirements = normalizeRequirements(input.requirements);
  } else if (!partial) out.requirements = [];
  if ('preferences' in input) {
    if (input.preferences === undefined || input.preferences === null) { if (!partial) out.preferences = []; }
    else out.preferences = normalizePreferences(input.preferences);
  } else if (!partial) out.preferences = [];
  if ('deliverables' in input) {
    if (input.deliverables === undefined || input.deliverables === null) { if (!partial) out.deliverables = []; }
    else out.deliverables = normalizeDeliverables(input.deliverables);
  } else if (!partial) out.deliverables = [];
  return out;
}

/* ── task files ───────────────────────────────────────────────────────────── */

function defaultProgress(at = isoNow()) {
  return {
    schema: TASK_PROGRESS_SCHEMA,
    phase: 'ready',
    seq: 0,
    lastConfirmedFilmHash: null,
    lastConfirmedFilmRev: null,
    lastConfirmedDepsHash: null,
    nextActions: [],
    pendingOps: [],
    activeCandidates: [],
    updatedAt: at,
  };
}

function normalizeProgress(raw, task) {
  const base = defaultProgress(task?.updatedAt ?? isoNow());
  if (!isRecord(raw)) return base;
  const out = { ...base, ...raw };
  out.schema = TASK_PROGRESS_SCHEMA;
  if (!TASK_PHASES.includes(out.phase)) out.phase = 'ready';
  if (!Number.isInteger(out.seq) || out.seq < 0) out.seq = 0;
  if (!Array.isArray(out.nextActions)) out.nextActions = [];
  if (!Array.isArray(out.pendingOps)) out.pendingOps = [];
  if (!Array.isArray(out.activeCandidates)) out.activeCandidates = [];
  for (const key of ['lastConfirmedFilmHash', 'lastConfirmedFilmRev', 'lastConfirmedDepsHash']) {
    if (typeof out[key] !== 'string') out[key] = null;
  }
  if (typeof out.updatedAt !== 'string') out.updatedAt = task?.updatedAt ?? isoNow();
  return out;
}

function normalizeTask(raw, taskId) {
  if (!isRecord(raw) || raw.taskId !== taskId) return null;
  const out = {
    ...raw,
    schema: TASK_SCHEMA,
    taskId,
    taskRev: Number.isInteger(raw.taskRev) && raw.taskRev >= 1 ? raw.taskRev : 1,
    history: Array.isArray(raw.history) ? raw.history : [],
    requirements: Array.isArray(raw.requirements) ? raw.requirements : [],
    preferences: Array.isArray(raw.preferences) ? raw.preferences : [],
    deliverables: Array.isArray(raw.deliverables) ? raw.deliverables : [],
  };
  if (typeof out.goal !== 'string') out.goal = '';
  if (typeof out.originRef !== 'string') out.originRef = null;
  if (!isRecord(out.scope)) out.scope = { axis: 'project' };
  return out;
}

/** The authorization reference recorded at create time; plain data, never a grant. */
function authorizationOf(host, at) {
  if (host === null || host === undefined) return null;
  if (typeof host === 'string') return host.trim() ? { ref: host.trim(), at } : null;
  if (!isRecord(host)) return null;
  /** @type {Record<string, any>} */
  const out = {};
  const ref = host.ref ?? host.authorizationRef ?? host.reference ?? null;
  if (typeof ref === 'string' && ref) out.ref = ref;
  if (host.policyRev !== undefined && host.policyRev !== null) out.policyRev = host.policyRev;
  if (typeof host.decidedBy === 'string' && host.decidedBy) out.decidedBy = host.decidedBy;
  if (typeof host.mode === 'string' && host.mode) out.mode = host.mode;
  if (host.trusted !== undefined) out.trusted = Boolean(host.trusted);
  out.at = at;
  return Object.keys(out).length > 1 ? out : null;
}

/**
 * Create a task explicitly on disk. No project file is copied. The task id is `t` + a short stable hash, unique
 * within `.film/auto-edit/tasks/`.
 * @param {string} root
 * @param {unknown} input
 * @param {{ now?: number, host?: any }} [options]
 */
export async function createTask(root, input, { now = Date.now(), host = null } = {}) {
  const project = resolve(root);
  const normalized = validateTaskInput(input, { partial: false });
  const at = isoNow(now);
  const dirRoot = tasksRoot(project);
  await mkdir(dirRoot, { recursive: true });
  let taskId = '';
  let dir = '';
  for (let attempt = 0; attempt < 64; attempt += 1) {
    taskId = `t${shortId(`${normalized.originRef ?? ''}|${normalized.goal}|${now}|${attempt}`, 8)}`;
    dir = join(dirRoot, taskId);
    if (!existsSync(dir)) break;
    taskId = '';
  }
  if (!taskId) throw new AutoEditError('task-id-exhausted', 'could not allocate a unique task id', { exitCode: 1 });
  /** @type {Record<string, any>} */
  const task = {
    schema: TASK_SCHEMA,
    taskId,
    taskRev: 1,
    createdAt: at,
    updatedAt: at,
    originRef: normalized.originRef,
    goal: normalized.goal,
    scope: normalized.scope,
    requirements: normalized.requirements,
    preferences: normalized.preferences,
    deliverables: normalized.deliverables,
  };
  const authorization = authorizationOf(host, at);
  if (authorization) task.authorization = authorization;
  task.history = [];
  const progress = defaultProgress(at);
  await mkdir(dir, { recursive: true });
  await writeJsonAtomic(taskFileOf(project, taskId), task);
  await writeJsonAtomic(progressFileOf(project, taskId), progress);
  return { taskId, taskRev: 1, task, progress, nextActions: ['observe-project', 'propose-candidate'] };
}

/** Alias suggested by SPEC-031 §2.1. */
export const openTask = createTask;

/**
 * Read a task and its progress. Missing/bad ids and absent or unreadable files throw `task-missing` (exit 2).
 * @param {string} root @param {string} taskId
 */
export async function readTask(root, taskId) {
  if (!isTaskId(taskId)) throw taskMissing(taskId);
  const project = resolve(root);
  const raw = await readJsonFile(taskFileOf(project, taskId), null);
  const task = normalizeTask(raw, taskId);
  if (!task) throw taskMissing(taskId);
  const rawProgress = await readJsonFile(progressFileOf(project, taskId), null);
  return { task, progress: normalizeProgress(rawProgress, task), dir: taskDirOf(project, taskId) };
}

/* ── pending operations and reviews ──────────────────────────────────────── */

const RESOLVED_EVENT_KINDS = new Set([
  'commit', 'committed', 'undo', 'undone', 'rollback', 'rolled-back', 'rolled_back', 'rollback-done',
  'restore', 'restored', 'recover', 'recovered', 'abort', 'aborted', 'release', 'released', 'discard', 'discarded',
]);

function eventKindOf(ev) {
  const raw = ev.kind ?? ev.type ?? ev.event ?? ev.action ?? '';
  const kind = String(raw).toLowerCase();
  const state = String(ev.state ?? ev.status ?? '').toLowerCase();
  if (RESOLVED_EVENT_KINDS.has(kind)) return kind;
  if (RESOLVED_EVENT_KINDS.has(state)) return state;
  return kind;
}

function isResolvedEvent(ev) {
  return RESOLVED_EVENT_KINDS.has(eventKindOf(ev));
}

function pickHash(...values) {
  for (const value of values) {
    if (typeof value !== 'string' || !value) continue;
    if (value.startsWith('sha256:') || /^[0-9a-f]{64}$/i.test(value)) {
      const h = normalizeHash(value);
      if (h) return h;
    }
  }
  return null;
}

function intentHashes(intent) {
  const base = pickHash(
    intent.baseHash, intent.beforeHash, intent.filmHashBefore, intent.expectedBaseHash, intent.base_hash,
    intent.before?.filmHash, intent.before?.hash, intent.base?.filmHash, intent.base?.hash,
    intent.current?.filmHash, intent.baseFilmHash,
  );
  const after = pickHash(
    intent.afterHash, intent.candidateHash, intent.filmHashAfter, intent.resultHash, intent.newHash, intent.after_hash,
    intent.after?.filmHash, intent.after?.hash, intent.candidate?.filmHash, intent.candidate?.hash, intent.afterFilmHash,
  );
  return { base, after };
}

function filmStateOf(base, after, current) {
  if (!current) return 'unknown';
  if (after && current === after) return 'after';
  if (base && current === base) return 'base';
  if (base || after) return 'other';
  return 'unknown';
}

/** Current film.html hash, or null when absent/unreadable. Read-only. */
export async function currentFilmState(root) {
  try {
    const text = await readFile(join(resolve(root), FILM_FILE), 'utf8');
    const hash = filmHashOf(text);
    return { filmHash: hash, filmRev: filmRevOf(hash) };
  } catch {
    return { filmHash: null, filmRev: null };
  }
}

/** Candidate ids referenced by task or progress records (plain strings or objects). */
export function collectCandidateIds(task, progress) {
  const ids = new Set();
  const sources = [
    task?.activeCandidates, task?.pendingOps, task?.pendingOperations, task?.candidates,
    progress?.activeCandidates, progress?.pendingOps, progress?.pendingOperations, progress?.candidates,
  ];
  for (const source of sources) {
    if (Array.isArray(source)) {
      for (const item of source) {
        if (typeof item === 'string' && item) ids.add(item);
        else if (isRecord(item)) {
          const id = item.candidateId ?? item.id ?? item.candidate ?? item.opId;
          if (typeof id === 'string' && id) ids.add(id);
        }
      }
    } else if (isRecord(source)) {
      for (const key of Object.keys(source)) ids.add(key);
    }
  }
  return [...ids];
}

/**
 * Scan `.film/auto-edit/operations/<opId>/intent.json` and compare with the authoritative `.film/ops.jsonl`.
 * Read-only; never calls commit code.
 * @param {string} root
 * @param {{ taskId?: string | null, candidateIds?: string[] }} [options]
 */
export async function scanOperations(root, { taskId = null, candidateIds = [] } = {}) {
  const project = resolve(root);
  const opsDir = join(project, OPERATIONS_DIR);
  const wanted = new Set(candidateIds ?? []);
  let names = [];
  try {
    names = (await readdir(opsDir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch { /* no operations yet */ }

  /** @type {Array<Record<string, any>>} */
  const intents = [];
  for (const name of names) {
    const dir = join(opsDir, name);
    const intent = await readJsonFile(join(dir, 'intent.json'), null);
    if (!isRecord(intent)) continue;
    const opId = typeof intent.opId === 'string' && intent.opId ? intent.opId : name;
    const intentTaskId = typeof intent.taskId === 'string' && intent.taskId ? intent.taskId : null;
    const candidateId = typeof intent.candidateId === 'string' && intent.candidateId
      ? intent.candidateId
      : typeof intent.candidate_id === 'string' && intent.candidate_id ? intent.candidate_id : null;
    if (taskId != null) {
      const matches = intentTaskId === taskId || (candidateId != null && wanted.has(candidateId));
      if (!matches) continue;
    }
    intents.push({ name, dir, opId, intentTaskId, candidateId, intent });
  }

  const current = await currentFilmState(project);
  if (!intents.length) return { pending: [], all: [], currentFilmHash: current.filmHash, currentFilmRev: current.filmRev };

  const knownOpIds = new Set(intents.map((entry) => entry.opId));
  /** @type {Map<string, Array<Record<string, any>>>} */
  const eventsByOp = new Map();
  let logText = '';
  try { logText = await readFile(join(project, OPS_FILE), 'utf8'); } catch { /* no log yet */ }
  for (const line of logText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    /** @type {any} */ let ev;
    try { ev = JSON.parse(trimmed); } catch { continue; }
    if (!isRecord(ev)) continue;
    let opId = null;
    for (const candidate of [ev.opId, ev.op, ev.id, ev.operationId, ev.op_id]) {
      if (typeof candidate === 'string' && knownOpIds.has(candidate)) { opId = candidate; break; }
    }
    if (!opId) continue;
    if (!eventsByOp.has(opId)) eventsByOp.set(opId, []);
    eventsByOp.get(opId).push({ kind: eventKindOf(ev), at: ev.at ?? ev.createdAt ?? null, event: ev });
  }

  const all = intents.map(({ name, dir, opId, intentTaskId, candidateId, intent }) => {
    const { base, after } = intentHashes(intent);
    const events = eventsByOp.get(opId) ?? [];
    const resolved = events.some(isResolvedEvent);
    const filmState = filmStateOf(base, after, current.filmHash);
    return {
      opId,
      name,
      dir,
      rel: relOf(project, dir),
      taskId: intentTaskId,
      candidateId,
      baseHash: base,
      afterHash: after,
      filmState,
      resolved,
      events: events.map(({ kind, at }) => ({ kind, at })),
      intentAt: intent.createdAt ?? intent.at ?? null,
      filmHash: current.filmHash,
    };
  });
  all.sort((a, b) => (a.opId < b.opId ? -1 : a.opId > b.opId ? 1 : 0));
  const pending = all.filter((entry) => !entry.resolved);
  return { pending, all, currentFilmHash: current.filmHash, currentFilmRev: current.filmRev };
}

/**
 * Last valid review whose recorded film hash matches `filmHash`. Read-only scan of
 * `.film/auto-edit/tasks/<taskId>/reviews/*.json`.
 * @param {string} root @param {string} taskId @param {string | null} filmHash
 */
export async function lastValidReviewFor(root, taskId, filmHash) {
  if (!filmHash) return null;
  const project = resolve(root);
  const dir = join(taskDirOf(project, taskId), 'reviews');
  let names = [];
  try { names = (await readdir(dir)).filter((n) => n.endsWith('.json')); } catch { return null; }
  /** @type {Array<Record<string, any>>} */
  const matches = [];
  for (const name of names) {
    const file = join(dir, name);
    const review = await readJsonFile(file, null);
    if (!isRecord(review)) continue;
    const recorded = pickHash(
      review.filmHash, review.targetFilmHash, review.reviewedFilmHash, review.targetHash,
      review.film?.hash, review.target?.filmHash, review.target?.hash, review.before?.filmHash,
    );
    if (recorded !== filmHash) continue;
    const status = String(review.status ?? review.outcome ?? '').toLowerCase();
    if (status === 'stale' || status === 'invalid' || status === 'failed' || status === 'superseded') continue;
    const at = review.finishedAt ?? review.completedAt ?? review.createdAt ?? review.at ?? review.updatedAt ?? null;
    let mtime = 0;
    try { mtime = (await stat(file)).mtimeMs; } catch { /* ignore */ }
    matches.push({
      reviewId: typeof review.reviewId === 'string' ? review.reviewId : name.replace(/\.json$/, ''),
      path: relOf(project, file),
      at: typeof at === 'string' ? at : null,
      filmHash: recorded,
      decision: review.decision ?? review.verdict ?? (isRecord(review.done) ? review.done.status : null) ?? null,
      status: review.status ?? review.outcome ?? null,
      round: review.round ?? null,
      mtime,
    });
  }
  if (!matches.length) return null;
  matches.sort((a, b) => {
    const ta = a.at ? Date.parse(a.at) || 0 : 0;
    const tb = b.at ? Date.parse(b.at) || 0 : 0;
    return tb - ta || b.mtime - a.mtime || (a.reviewId < b.reviewId ? -1 : 1);
  });
  const best = matches[0];
  return {
    reviewId: best.reviewId, path: best.path, at: best.at, filmHash: best.filmHash,
    decision: best.decision, status: best.status, round: best.round,
  };
}

/** Next actions for a phase. */
export function nextActionsFor(phase, pending = []) {
  switch (phase) {
    case 'reconcile-required': return ['reconcile-operations'];
    case 'ready': return ['begin-work'];
    case 'working': return pending.length ? ['finish-inflight-operation'] : ['continue-work'];
    case 'reviewing': return ['review-candidates'];
    case 'paused': return ['resume'];
    case 'completed': return ['deliver'];
    case 'cancelled': return [];
    default: return [];
  }
}

function phaseFromPending(progressPhase, pending) {
  if (!pending.length) return progressPhase;
  const uncertain = pending.some((p) => p.filmState !== 'base');
  if (uncertain) return 'reconcile-required';
  if (progressPhase === 'ready' || progressPhase === 'paused' || progressPhase === 'reconcile-required') return 'working';
  return progressPhase === 'cancelled' || progressPhase === 'completed' ? 'reconcile-required' : progressPhase;
}

/** Public, compact pending-operation view. */
function pendingView(entry) {
  return {
    opId: entry.opId, rel: entry.rel, taskId: entry.taskId, candidateId: entry.candidateId,
    baseHash: entry.baseHash, afterHash: entry.afterHash, filmState: entry.filmState, intentAt: entry.intentAt,
  };
}

/**
 * Read-only status: task + progress + derived phase/nextActions + pending operation reconciliation +
 * last valid review for the current film. Never writes.
 * @param {string} root @param {string} taskId
 */
export async function taskStatus(root, taskId) {
  const project = resolve(root);
  const { task, progress } = await readTask(project, taskId);
  const candidateIds = collectCandidateIds(task, progress);
  const scan = await scanOperations(project, { taskId, candidateIds });
  const pending = scan.pending;
  const phase = phaseFromPending(progress.phase, pending);
  const current = await currentFilmState(project);
  const lastValidReview = await lastValidReviewFor(project, taskId, current.filmHash);
  const nextActions = nextActionsFor(phase, pending);
  return {
    taskId: task.taskId,
    taskRev: task.taskRev,
    phase,
    storedPhase: progress.phase,
    seq: progress.seq,
    task,
    progress,
    nextActions,
    pendingOperations: pending.map(pendingView),
    inFlight: pending.length > 0,
    acceptsNewWork: phase !== 'cancelled' && phase !== 'completed' && phase !== 'reconcile-required',
    lastConfirmedFilmHash: progress.lastConfirmedFilmHash,
    lastConfirmedFilmRev: progress.lastConfirmedFilmRev,
    lastConfirmedDepsHash: progress.lastConfirmedDepsHash,
    currentFilmHash: current.filmHash,
    currentFilmRev: current.filmRev,
    lastValidReview,
  };
}

/* ── amend / progress / resume / cancel ──────────────────────────────────── */

function snapshotForHistory(task, at) {
  /** @type {Record<string, any>} */
  const snap = {
    taskRev: task.taskRev,
    updatedAt: task.updatedAt,
    archivedAt: at,
    originRef: task.originRef,
    goal: task.goal,
    scope: task.scope,
    requirements: task.requirements,
    preferences: task.preferences,
    deliverables: task.deliverables,
  };
  if (task.authorization !== undefined) snap.authorization = task.authorization;
  return snap;
}

/**
 * Amend a task with optimistic concurrency: `expectedRev` (or `expectedTaskRev`) must equal `task.taskRev` or
 * `task-stale` (exit 3) is thrown. Provided fields replace (scope merges); prior revisions are kept in `history`.
 * @param {string} root @param {string} taskId
 * @param {{ expectedRev?: number, expectedTaskRev?: number, input: unknown, now?: number }} options
 */
export async function amendTask(root, taskId, { expectedRev, expectedTaskRev, input, now = Date.now() } = /** @type {any} */ ({})) {
  const project = resolve(root);
  const { task, progress } = await readTask(project, taskId);
  const expected = expectedRev ?? expectedTaskRev;
  if (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 1) {
    throw failInput('amend requires expectedRev (or expectedTaskRev) as a positive integer', { where: 'expectedRev', actual: expected ?? null });
  }
  const normalized = validateTaskInput(input, { partial: true });
  if (task.taskRev !== expected) throw taskStale(taskId, expected, task.taskRev);
  const at = isoNow(now);
  /** @type {Record<string, any>} */
  const next = {
    ...task,
    taskRev: task.taskRev + 1,
    updatedAt: at,
  };
  if ('originRef' in normalized) next.originRef = normalized.originRef;
  if ('goal' in normalized) next.goal = normalized.goal;
  if ('scope' in normalized) {
    const merged = { ...(task.scope ?? {}), ...normalized.scope };
    next.scope = normalizeScope(merged, { partial: false });
  }
  let baselineCleared = false;
  if ('requirements' in normalized) {
    const prevById = new Map((task.requirements ?? []).filter((r) => isRecord(r) && typeof r.id === 'string').map((r) => [r.id, r]));
    next.requirements = normalized.requirements.map((req) => {
      if (!isRecord(req) || req.kind !== 'preserve-file') return req;
      const prev = prevById.get(req.id);
      if (!prev || prev.kind !== 'preserve-file') return req;
      const pathChanged = normReqPath(prev.path) !== normReqPath(req.path);
      const prevSha = typeof prev.sha256 === 'string' ? prev.sha256.trim().toLowerCase().replace(/^sha256:/, '') : null;
      const nextSha = typeof req.sha256 === 'string' ? req.sha256.trim().toLowerCase().replace(/^sha256:/, '') : null;
      const shaChanged = prevSha !== nextSha;
      if (pathChanged || shaChanged) {
        baselineCleared = true;
        const cleared = { ...req };
        delete cleared.sha256;
        delete cleared.hash;
        delete cleared.expectedHash;
        delete cleared.size;
        delete cleared.mtime;
        delete cleared.boundAt;
        delete cleared.boundBy;
        delete cleared.boundSource;
        delete cleared.boundRev;
        return cleared;
      }
      if (prev.boundSource) {
        return {
          ...req,
          ...(prev.boundAt !== undefined ? { boundAt: prev.boundAt } : {}),
          ...(prev.boundBy !== undefined ? { boundBy: prev.boundBy } : {}),
          ...(prev.boundSource !== undefined ? { boundSource: prev.boundSource } : {}),
          ...(prev.boundRev !== undefined ? { boundRev: prev.boundRev } : {}),
          ...(prev.size !== undefined ? { size: prev.size } : {}),
          ...(prev.mtime !== undefined ? { mtime: prev.mtime } : {}),
        };
      }
      return req;
    });
  }
  if ('preferences' in normalized) next.preferences = normalized.preferences;
  if ('deliverables' in normalized) next.deliverables = normalized.deliverables;
  const history = [...(task.history ?? []), snapshotForHistory(task, at)];
  next.history = history.length > HISTORY_LIMIT ? history.slice(history.length - HISTORY_LIMIT) : history;

  const nextProgress = {
    ...progress,
    seq: progress.seq + 1,
    updatedAt: at,
    nextActions: progress.nextActions,
  };
  await writeJsonAtomic(taskFileOf(project, taskId), next);
  await writeJsonAtomic(progressFileOf(project, taskId), nextProgress);
  return {
    taskId, taskRev: next.taskRev, task: next, progress: nextProgress,
    ...(baselineCleared ? { warnings: ['baseline-cleared'] } : {}),
  };
}

/**
 * Bind a preserve-file requirement to a user-confirmed content digest (SPEC-032 §5.3). Reads the project file
 * safely, requires an explicit confirm token over the binding summary, and updates task.json/progress.json
 * atomically. Replaying the same token against the same binding is idempotent (`replayed: true`).
 * @param {string} root
 * @param {{ taskId: string, requirementId: string, expectedRev: number, sha256?: string | null, confirm?: string | null, actor?: string | null, now?: number }} options
 */
export async function bindFileBaseline(root, options = /** @type {any} */ ({})) {
  const { taskId, requirementId, expectedRev, sha256 = null, confirm = null, actor = null, now = Date.now() } = options;
  const project = resolve(root);
  const { task, progress } = await readTask(project, taskId);
  if (typeof expectedRev !== 'number' || !Number.isInteger(expectedRev) || expectedRev < 1) {
    throw argInvalid('bind-file requires expectedRev as a positive integer', 'expectedRev', expectedRev ?? null);
  }
  if (typeof requirementId !== 'string' || !requirementId.trim()) throw argInvalid('bind-file requires a requirement id', 'requirementId', requirementId ?? null);
  const reqId = requirementId.trim();
  const requirements = Array.isArray(task.requirements) ? task.requirements : [];
  const reqIndex = requirements.findIndex((r) => isRecord(r) && r.id === reqId);
  if (reqIndex < 0) throw argInvalid(`task ${taskId} has no requirement "${reqId}"`, 'requirementId', reqId);
  const req = requirements[reqIndex];
  if (req.kind !== 'preserve-file') throw argInvalid(`requirement "${reqId}" is not preserve-file`, 'requirementId', req.kind ?? null);
  const rel = normReqPath(req.path);
  if (!rel) throw argInvalid(`requirement "${reqId}" has no path`, 'path', req.path ?? null);
  const abs = await safeProjectPath(project, rel, { allowMissing: false });
  let st;
  try { st = await stat(abs); }
  catch { throw new AutoEditError('path-missing', `${rel} does not exist`, { where: 'path', actual: rel, exitCode: 2 }); }
  if (!st.isFile()) throw new AutoEditError('path-missing', `${rel} is not a file`, { where: 'path', actual: rel, exitCode: 2 });
  const actualHash = (await sha256File(abs)).replace(/^sha256:/, '').toLowerCase();
  let declaredHash = actualHash;
  if (sha256 !== undefined && sha256 !== null && sha256 !== '') {
    declaredHash = normalizeReqSha(sha256, '--sha256');
    if (declaredHash !== actualHash) {
      throw new AutoEditError('file-changed', `${rel} does not match the supplied sha256`, {
        exitCode: 4, where: '--sha256', expected: declaredHash, actual: actualHash,
        data: { code: 'file-changed', requirementId: reqId, path: rel, expected: declaredHash, actual: actualHash },
      });
    }
  }
  const summary = { taskId: task.taskId, requirementId: reqId, path: rel, sha256: declaredHash, size: st.size, expectedRev };
  const token = confirmToken({ action: 'task.bind-file', ...summary });
  if (confirm === token && req.boundSource === 'user-confirm' && req.sha256 === declaredHash && req.size === st.size && req.boundRev != null) {
    return {
      taskId: task.taskId, requirementId: reqId, taskRev: task.taskRev, seq: progress.seq, replayed: true,
      requirement: req, task, progress, path: rel, sha256: req.sha256, size: req.size, boundAt: req.boundAt, boundRev: req.boundRev,
    };
  }
  if (task.taskRev !== expectedRev) throw taskStale(taskId, expectedRev, task.taskRev);
  if (!confirm || confirm !== token) {
    throw new AutoEditError('needs-confirm', `bind-file for ${rel} needs confirmation`, {
      exitCode: 4, where: '--confirm', data: { code: 'needs-confirm', confirm: { required: true, token, summary } },
    });
  }
  const at = isoNow(now);
  const boundReq = {
    ...req, path: rel, sha256: declaredHash, size: st.size, mtime: st.mtime.toISOString(),
    boundAt: at, boundBy: actor ?? 'user', boundSource: 'user-confirm', boundRev: task.taskRev + 1,
  };
  const nextRequirements = requirements.slice();
  nextRequirements[reqIndex] = boundReq;
  const next = { ...task, requirements: nextRequirements, taskRev: task.taskRev + 1, updatedAt: at };
  const nextProgress = { ...progress, seq: progress.seq + 1, updatedAt: at };
  await writeJsonAtomic(taskFileOf(project, taskId), next);
  await writeJsonAtomic(progressFileOf(project, taskId), nextProgress);
  return {
    taskId: task.taskId, requirementId: reqId, taskRev: next.taskRev, seq: nextProgress.seq, replayed: false,
    requirement: boundReq, task: next, progress: nextProgress, path: rel, sha256: boundReq.sha256, size: boundReq.size,
    boundAt: at, boundRev: boundReq.boundRev,
  };
}

/**
 * Atomically merge a progress patch. Payload validation happens before any write. An omitted `seq` increments;
 * an explicit `seq` must equal `progress.seq + 1`, otherwise `seq-regression` (exit 2) is thrown. Repeating the
 * same patch (same request digest) is idempotent: it returns the stored progress with `replayed: true` and writes
 * nothing. `updatedAt` defaults to now.
 * @param {string} root @param {string} taskId @param {Record<string, any>} patch @param {{ now?: number, requestId?: string | null }} [options]
 */
export async function updateProgress(root, taskId, patch = {}, { now = Date.now(), requestId = null, expectedRev = null, expectedTaskRev = null } = {}) {
  if (!isRecord(patch)) throw failInput('progress patch must be an object', { where: 'patch', actual: patch });
  if ('phase' in patch && !TASK_PHASES.includes(patch.phase)) {
    throw failInput(`phase must be one of ${TASK_PHASES.join(', ')}, or an omitted phase`, { where: 'phase', expected: TASK_PHASES, actual: patch.phase });
  }
  for (const key of ['nextActions', 'pendingOps', 'activeCandidates']) {
    if (key in patch && !Array.isArray(patch[key])) throw failInput(`${key} must be an array`, { where: key, actual: patch[key] });
  }
  const revExpected = expectedRevOption({ expectedRev, expectedTaskRev });
  const project = resolve(root);
  const { task, progress } = await readTask(project, taskId);
  const { schema: _schema, updatedAt: _updatedAt, seq: patchSeq, requestId: patchRequestId, ...rest } = patch;
  const explicitRequestId = requestId ?? patchRequestId ?? null;
  const digestInput = { patch: rest, ...(explicitRequestId != null ? { requestId: String(explicitRequestId) } : {}) };
  let digest;
  try { digest = hashCanonical(digestInput); } catch { digest = hashCanonical(canonicalJson(digestInput)); }
  if (progress.lastPatchDigest && progress.lastPatchDigest === digest) {
    return { ...progress, replayed: true, taskRev: task.taskRev };
  }
  if (revExpected != null && task.taskRev !== revExpected) throw taskStale(taskId, revExpected, task.taskRev);
  if ('seq' in patch) {
    if (!Number.isInteger(patchSeq)) {
      throw new AutoEditError('seq-regression', `progress seq must be an integer equal to ${progress.seq + 1}`, {
        where: 'seq', expected: progress.seq + 1, actual: patchSeq ?? null, exitCode: 2, retryable: false,
        data: { code: 'seq-regression', expected: progress.seq + 1, actual: patchSeq ?? null },
      });
    }
    if (patchSeq !== progress.seq + 1) {
      throw new AutoEditError('seq-regression', `progress seq must advance from ${progress.seq} to ${progress.seq + 1}, not ${patchSeq}`, {
        where: 'seq', expected: progress.seq + 1, actual: patchSeq, exitCode: 2, retryable: false,
        data: { code: 'seq-regression', expected: progress.seq + 1, actual: patchSeq },
      });
    }
  }
  const seq = progress.seq + 1;
  const at = patch.updatedAt ?? isoNow(now);
  const next = {
    ...progress,
    ...rest,
    schema: TASK_PROGRESS_SCHEMA,
    seq,
    updatedAt: at,
    lastPatchDigest: digest,
  };
  const nextTask = { ...task, taskRev: task.taskRev + 1, updatedAt: at };
  await writeJsonAtomic(taskFileOf(project, taskId), nextTask);
  await writeJsonAtomic(progressFileOf(project, taskId), next);
  return { ...next, taskRev: nextTask.taskRev };
}

/** Aliases used by some callers/design notes for the same monotonic progress merge. */
export const mergeProgress = updateProgress;
export const patchProgress = updateProgress;

/**
 * Set the phase and optional extra progress fields.
 * @param {string} root @param {string} taskId @param {string} phase
 * @param {{ now?: number, patch?: Record<string, any> }} [options]
 */
export async function setPhase(root, taskId, phase, { now = Date.now(), patch = {}, expectedRev = null, expectedTaskRev = null } = {}) {
  if (!TASK_PHASES.includes(phase)) {
    throw failInput(`phase must be one of ${TASK_PHASES.join(', ')}`, { where: 'phase', expected: TASK_PHASES, actual: phase });
  }
  return updateProgress(root, taskId, { ...patch, phase }, { now, expectedRev, expectedTaskRev });
}

/**
 * Lazily ask commit.mjs to reconcile a pending operation. Tolerates absence and signature differences; any
 * failure is ignored (the intent remains pending and the verdict stays read-only).
 */
async function tryReconcile(project, pending) {
  if (!pending.length) return;
  /** @type {any} */ let commit = null;
  try { commit = await import('./commit.mjs'); } catch { return; }
  const fn = commit?.reconcileOperation;
  if (typeof fn !== 'function') return;
  for (const entry of pending) {
    try { await fn(project, entry.opId); }
    catch {
      try { await fn({ root: project, opId: entry.opId }); } catch { /* tolerate */ }
    }
  }
}

/**
 * Resume a task: reconcile pending operations (never overwriting in-flight transactions), derive the phase from
 * the reconciled state, update `lastConfirmed*` when nothing is in flight, and return the resumed point.
 * @param {string} root @param {string} taskId @param {{ now?: number, reconcile?: boolean }} [options]
 */
export async function resumeTask(root, taskId, { now = Date.now(), reconcile = true, expectedRev = null, expectedTaskRev = null } = {}) {
  const project = resolve(root);
  const { task, progress } = await readTask(project, taskId);
  const revExpected = expectedRevOption({ expectedRev, expectedTaskRev });
  if (revExpected != null && task.taskRev !== revExpected) throw taskStale(taskId, revExpected, task.taskRev);
  const candidateIds = collectCandidateIds(task, progress);
  let scan = await scanOperations(project, { taskId, candidateIds });
  if (reconcile && scan.pending.length) {
    await tryReconcile(project, scan.pending);
    scan = await scanOperations(project, { taskId, candidateIds });
  }
  const pending = scan.pending;
  const at = isoNow(now);
  let phase;
  if (pending.length) {
    phase = phaseFromPending(progress.phase, pending);
    if (phase === 'ready' || phase === 'paused') phase = 'working';
  } else if (progress.phase === 'reconcile-required') {
    phase = 'paused';
  } else if (progress.phase === 'paused') {
    phase = 'working';
  } else {
    phase = progress.phase;
  }
  const nextActions = nextActionsFor(phase, pending);
  const lastValidReview = await lastValidReviewFor(project, taskId, scan.currentFilmHash);
  /** @type {Record<string, any>} */
  const next = {
    ...progress,
    phase,
    seq: progress.seq + 1,
    updatedAt: at,
    pendingOps: pending.map((entry) => entry.opId),
    nextActions,
  };
  if (!pending.length && scan.currentFilmHash) {
    next.lastConfirmedFilmHash = scan.currentFilmHash;
    next.lastConfirmedFilmRev = scan.currentFilmRev;
  }
  const nextTask = { ...task, taskRev: task.taskRev + 1, updatedAt: at };
  await writeJsonAtomic(taskFileOf(project, taskId), nextTask);
  await writeJsonAtomic(progressFileOf(project, taskId), next);
  const resumedPoint = {
    phase,
    seq: next.seq,
    lastConfirmedFilmHash: next.lastConfirmedFilmHash,
    lastConfirmedFilmRev: next.lastConfirmedFilmRev,
    lastConfirmedDepsHash: next.lastConfirmedDepsHash,
    pendingOperations: pending.map(pendingView),
    at,
  };
  return {
    taskId,
    taskRev: nextTask.taskRev,
    phase,
    resumedPoint,
    nextActions,
    pendingOperations: pending.map(pendingView),
    lastValidReview,
    task: nextTask,
    progress: next,
  };
}

/**
 * Cancel a task. If any in-flight commit intent exists for this task or its candidates, the cancel is refused
 * (`cancelled: false`, reason `in-flight-commit`) and no intent is discarded or modified. Otherwise the phase
 * becomes `cancelled` and future work is blocked.
 * @param {string} root @param {string} taskId @param {{ now?: number }} [options]
 */
export async function cancelTask(root, taskId, { now = Date.now(), expectedRev = null, expectedTaskRev = null } = {}) {
  const project = resolve(root);
  const { task, progress } = await readTask(project, taskId);
  const revExpected = expectedRevOption({ expectedRev, expectedTaskRev });
  if (progress.phase !== 'cancelled' && revExpected != null && task.taskRev !== revExpected) {
    throw taskStale(taskId, revExpected, task.taskRev);
  }
  const candidateIds = collectCandidateIds(task, progress);
  const scan = await scanOperations(project, { taskId, candidateIds });
  const pending = scan.pending;
  if (pending.length) {
    const phase = phaseFromPending(progress.phase, pending);
    return {
      cancelled: false,
      taskId,
      taskRev: task.taskRev,
      phase,
      pendingOperations: pending.map(pendingView),
      reason: 'in-flight-commit',
      nextActions: ['reconcile-operations'],
    };
  }
  if (progress.phase === 'cancelled') {
    return {
      cancelled: true, taskId, taskRev: task.taskRev, phase: 'cancelled', pendingOperations: [], nextActions: [], replayed: true,
      task, progress,
    };
  }
  const at = isoNow(now);
  const next = {
    ...progress,
    phase: 'cancelled',
    seq: progress.seq + 1,
    updatedAt: at,
    cancelledAt: at,
    pendingOps: [],
    nextActions: [],
  };
  const nextTask = { ...task, taskRev: task.taskRev + 1, updatedAt: at };
  await writeJsonAtomic(taskFileOf(project, taskId), nextTask);
  await writeJsonAtomic(progressFileOf(project, taskId), next);
  return {
    cancelled: true, taskId, taskRev: nextTask.taskRev, phase: 'cancelled', pendingOperations: [], nextActions: [],
    task: nextTask, progress: next,
  };
}
