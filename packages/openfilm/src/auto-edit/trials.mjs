/**
 * Trials and immutable candidates (SPEC-031 §3.2, §6.1-6.2):
 *
 *   .film/auto-edit/tasks/<taskId>/trials/<trialId>/trial.json   { trialId, taskId, baseHash, baseRev, taskRev, createdAt }
 *   .film/auto-edit/tasks/<taskId>/trials/<trialId>/base.html    the base film the trial was opened on
 *   .film/auto-edit/tasks/<taskId>/trials/<trialId>/<candidateId>/candidate.json  openfilm.candidate/1
 *   .film/auto-edit/tasks/<taskId>/trials/<trialId>/<candidateId>/film.html
 *   .film/auto-edit/tasks/<taskId>/trials/<trialId>/<candidateId>/dependencies.json
 *
 * Candidate ids are unique across the project and a candidate is immutable: revising a proposal creates a new
 * candidate id with `parentCandidateId`. Candidate state (proposed, stale, discarded, committing, committed,
 * commit-failed) is derived from the ledger, pending operation intents, the discard marker and the current film,
 * never trusted from candidate.json alone. Proposing, comparing and discarding never touch the main film; commit
 * goes through commitFilm (the single controlled write entry) and undo goes through planUndo plus commitFilm.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  AutoEditError, isAutoEditError, FILM_FILE, filmHashOf, filmRevOf, filmContentHashOf, requireHash, hashCanonical,
  sha256Hex, canonicalJson, isoNow, writeAtomic, writeJsonAtomic, readJsonFile, dependencySummary, roundSec,
} from './core.mjs';
import { readFilm, readFilmFile, filmHtml } from '../film-doc.mjs';
import { applyOps, EditError } from '../../studio/server/ops.mjs';
import { diffFilm } from './edits.mjs';
import { runGuard } from './guard.mjs';
import { classifyChanges } from '../../plugins/edit/diff.mjs';
import { candidateFiles } from './target.mjs';
import { readTask } from './tasks.mjs';
import { targetDependencyRefs } from './preview.mjs';

/** @typedef {import('../../studio/server/ops.mjs').FilmValue} FilmValue */
/** @typedef {import('../../studio/server/ops.mjs').Op} Op */

export const TRIAL_SCHEMA = 'openfilm.trial/1';
export const CANDIDATE_SCHEMA = 'openfilm.candidate/1';
export const TRIAL_DEPENDENCIES_SCHEMA = 'openfilm.candidate-dependencies/1';
export const TRIALS_DIR = '.film/auto-edit/tasks';
export const CANDIDATE_STATES = Object.freeze(['proposed', 'stale', 'discarded', 'committing', 'committed', 'commit-failed']);

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TASKS_ROOT = '.film/auto-edit/tasks';
const OPERATIONS_ROOT = '.film/auto-edit/operations';

const isId = (/** @type {unknown} */ v) => typeof v === 'string' && ID_RE.test(v) && !v.includes('..');
const badId = (/** @type {string} */ where, /** @type {unknown} */ value) =>
  new AutoEditError('invalid-arguments', `${where} must match [A-Za-z0-9][A-Za-z0-9._-]{0,127}`, { where, actual: value ?? null, exitCode: 2 });

/** Validate an id argument or throw `invalid-arguments` (exit 2). */
function checkId(/** @type {unknown} */ value, /** @type {string} */ where) {
  if (!isId(value)) throw badId(where, value);
  return /** @type {string} */ (value);
}

/** Absolute directory of a trial. @param {string} root @param {string} taskId @param {string} trialId */
export const trialDir = (root, taskId, trialId) => join(resolve(root), TASKS_ROOT, checkId(taskId, 'taskId'), 'trials', checkId(trialId, 'trialId'));

/** Absolute directory of a candidate. @param {string} root @param {string} taskId @param {string} trialId @param {string} candidateId */
export const candidateDir = (root, taskId, trialId, candidateId) =>
  join(trialDir(root, taskId, trialId), checkId(candidateId, 'candidateId'));

const readTextSafe = async (/** @type {string} */ file) => {
  try { return await readFile(file, 'utf8'); } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return null;
    throw e;
  }
};

/** Render film HTML, converting a serializer refusal into the typed contract error. */
function renderFilmHtml(/** @type {any} */ value, /** @type {string} */ before) {
  try {
    return filmHtml(value, before);
  } catch (e) {
    if (/** @type {any} */ (e)?.code === 'serialize-unsafe') {
      throw new AutoEditError('serialize-unsafe', /** @type {Error} */ (e).message, {
        exitCode: 1, where: FILM_FILE, retryable: false,
        data: { code: 'serialize-unsafe', clipId: /** @type {any} */ (e).details?.clipId ?? null },
      });
    }
    throw e;
  }
}

/** Content hash of the trial base snapshot for legacy candidates that lack baseContentHash. */
async function candidateBaseContentHash(/** @type {string} */ project, /** @type {any} */ candidate) {
  if (typeof candidate?.baseContentHash === 'string' && candidate.baseContentHash) return candidate.baseContentHash;
  if (!isId(candidate?.taskId) || !isId(candidate?.trialId)) return null;
  const baseText = await readTextSafe(join(project, TASKS_ROOT, candidate.taskId, 'trials', candidate.trialId, 'base.html'));
  if (baseText == null) return null;
  const parsed = readFilmFile(baseText);
  return parsed && parsed.value ? filmContentHashOf(parsed.value) : null;
}

/** Local timestamp `yyyymmddHHMMSS` in UTC, used by generated operation ids. */
export function opTimestamp(/** @type {number} */ now = Date.now()) {
  const iso = new Date(now).toISOString();
  return iso.slice(0, 19).replace(/[-:T]/g, '');
}

/** Generated operation id: `op_<yyyymmddHHMMSS>_<4 random>`. */
export function generateOpId(/** @type {number} */ now = Date.now()) {
  return `op_${opTimestamp(now)}_${randomBytes(2).toString('hex')}`;
}

const randomId = (/** @type {string} */ prefix) => `${prefix}_${randomBytes(4).toString('hex')}`;

/** Turn an applyOps failure into the typed AutoEditError with the SPEC-024 exit code. */
function opFailure(/** @type {unknown} */ e) {
  if (e instanceof AutoEditError) return e;
  const message = e instanceof Error ? e.message : String(e);
  const conflict = e instanceof EditError ? e.kind === 'conflict' : false;
  if (conflict && /not in .*film|no clip/i.test(message)) {
    return new AutoEditError('clip-gone', message, { exitCode: 3, where: 'ops', data: { editKind: 'conflict' } });
  }
  return new AutoEditError('op-invalid', message, { exitCode: 1, where: 'ops', data: { editKind: e instanceof EditError ? e.kind : 'invalid' } });
}

/** Read and parse a film text, throwing `film-invalid` (exit 1) when it does not read. */
function parseFilm(/** @type {string} */ text, /** @type {string} */ where = FILM_FILE) {
  const parsed = readFilmFile(text);
  if (!parsed || !parsed.doc || !parsed.value) {
    throw new AutoEditError('film-invalid', `${where} is not a readable film: ${(parsed?.problems ?? []).join('; ') || 'invalid'}`, {
      exitCode: 1, where, data: { problems: parsed?.problems ?? [] },
    });
  }
  return parsed;
}

/* ── trial location ──────────────────────────────────────────────────────── */

async function readTrialFile(/** @type {string} */ dir, /** @type {string} */ trialId) {
  const raw = await readJsonFile(join(dir, 'trial.json'), null);
  if (!raw || typeof raw !== 'object' || raw.trialId !== trialId) {
    throw new AutoEditError('trial-missing', `trial ${trialId} has no readable trial.json`, { where: 'trialId', actual: trialId, exitCode: 2 });
  }
  return raw;
}

/**
 * Locate a trial: `.film/auto-edit/tasks/<taskId>/trials/<trialId>/trial.json` (base.html beside it).
 * @param {string} root @param {string} trialId @param {{ taskId?: string | null }} [opts]
 * @returns {Promise<{ taskId: string, trialId: string, dir: string, trial: any, baseFile: string, baseText: string, baseHash: string, baseRev: string }>}
 */
export async function findTrial(root, trialId, { taskId = null } = {}) {
  const project = resolve(root);
  checkId(trialId, 'trialId');
  if (taskId != null) checkId(taskId, 'taskId');
  const tasks = taskId != null ? [taskId] : safeDirs(join(project, TASKS_ROOT)).filter(isId);
  /** @type {string[]} */
  const found = [];
  for (const task of tasks) {
    const dir = join(project, TASKS_ROOT, task, 'trials', trialId);
    if (existsSync(join(dir, 'trial.json'))) found.push(task);
  }
  if (!found.length) {
    throw new AutoEditError('trial-missing', `trial ${trialId} was not found${taskId != null ? ` in task ${taskId}` : ''}`, {
      where: 'trialId', expected: trialId, actual: null, exitCode: 2,
    });
  }
  if (found.length > 1) {
    throw new AutoEditError('target-ambiguous', `trial ${trialId} exists in more than one task; pass taskId`, {
      where: 'trialId', expected: 'one trial', actual: found, exitCode: 2, data: { matches: found },
    });
  }
  const task = found[0];
  const dir = join(project, TASKS_ROOT, task, 'trials', trialId);
  const trial = await readTrialFile(dir, trialId);
  const baseFile = join(dir, 'base.html');
  const baseText = await readTextSafe(baseFile);
  if (baseText === null) {
    throw new AutoEditError('trial-missing', `trial ${trialId} has no base.html snapshot`, { where: 'trialId', expected: baseFile, actual: null, exitCode: 2 });
  }
  return { taskId: task, trialId, dir, trial, baseFile, baseText, baseHash: trial.baseHash, baseRev: trial.baseRev };
}

function safeDirs(/** @type {string} */ dir) {
  try { return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; }
}

/* ── ids ─────────────────────────────────────────────────────────────────── */

function allCandidateDirs(/** @type {string} */ root) {
  const project = resolve(root);
  /** @type {{ candidateId: string, taskId: string, trialId: string, dir: string }[]} */
  const out = [];
  for (const task of safeDirs(join(project, TASKS_ROOT)).filter(isId)) {
    for (const trial of safeDirs(join(project, TASKS_ROOT, task, 'trials')).filter(isId)) {
      const trialRoot = join(project, TASKS_ROOT, task, 'trials', trial);
      const entries = safeDirs(trialRoot);
      if (existsSync(join(trialRoot, 'trial.json'))) {
        for (const cand of entries) {
          if (cand === 'base.html' || cand === 'trial.json') continue;
          if (existsSync(join(trialRoot, cand, 'candidate.json'))) out.push({ candidateId: cand, taskId: task, trialId: trial, dir: join(trialRoot, cand) });
        }
      }
    }
  }
  return out;
}

/** Whether a candidate id is already used anywhere in the project. @param {string} root @param {string} candidateId */
export function candidateIdExists(root, candidateId) {
  if (!isId(candidateId)) return false;
  const project = resolve(root);
  for (const task of safeDirs(join(project, TASKS_ROOT)).filter(isId)) {
    for (const trial of safeDirs(join(project, TASKS_ROOT, task, 'trials')).filter(isId)) {
      const trialRoot = join(project, TASKS_ROOT, task, 'trials', trial);
      if (existsSync(join(trialRoot, candidateId, 'candidate.json')) || existsSync(join(trialRoot, candidateId))) return true;
    }
  }
  return allCandidateDirs(project).some((c) => c.candidateId === candidateId);
}

function uniqueCandidateId(/** @type {string} */ root, /** @type {string} */ preferred) {
  for (let i = 0; i < 64; i += 1) {
    const id = i === 0 ? preferred : `${preferred}_${i}`;
    if (!candidateIdExists(root, id)) return id;
  }
  return randomId('c');
}

/* ── trial creation ──────────────────────────────────────────────────────── */

/**
 * Open a trial on the current film. `baseHash` must be the full sha256 of the current film.html; a mismatch is
 * `base-stale` (exit 3) and writes nothing. `taskRev` defaults to the task's current revision.
 * @param {string} root
 * @param {{ taskId: string, baseHash: string, taskRev?: number | null, trialId?: string | null, now?: number }} args
 */
export async function createTrial(root, args = /** @type {any} */ ({})) {
  const project = resolve(root);
  const taskId = checkId(args.taskId, 'taskId');
  const baseHash = requireHash(args.baseHash, 'baseHash');
  const now = typeof args.now === 'number' ? args.now : Date.now();
  const currentText = (await readTextSafe(join(project, FILM_FILE))) ?? '';
  const currentHash = filmHashOf(currentText);
  const currentRev = filmRevOf(currentHash);
  if (currentHash !== baseHash) {
    throw new AutoEditError('base-stale', `${FILM_FILE} changed since the trial base`, {
      exitCode: 3, where: 'baseHash', expected: baseHash, actual: currentHash, retryable: true,
      data: { filmHash: currentHash, filmRev: currentRev },
    });
  }
  /* the trial belongs to an existing task; its revision anchors the trial to the task state */
  let taskRev = args.taskRev;
  if (taskRev === undefined || taskRev === null) {
    const found = await readTask(project, taskId);
    taskRev = found.task.taskRev ?? null;
  }
  let trialId = args.trialId != null ? checkId(args.trialId, 'trialId') : randomId('tr');
  let dir = trialDir(project, taskId, trialId);
  if (existsSync(dir)) {
    if (args.trialId != null) {
      throw new AutoEditError('id-exists', `trial ${trialId} already exists`, { where: 'trialId', actual: trialId, exitCode: 2 });
    }
    for (let i = 0; i < 32 && existsSync(dir); i += 1) { trialId = randomId('tr'); dir = trialDir(project, taskId, trialId); }
  }
  const at = isoNow(now);
  const trial = {
    schema: TRIAL_SCHEMA,
    trialId,
    taskId,
    baseHash,
    baseRev: filmRevOf(baseHash),
    taskRev: taskRev ?? null,
    createdAt: at,
  };
  await mkdir(dir, { recursive: true });
  await writeAtomic(join(dir, 'base.html'), currentText);
  await writeJsonAtomic(join(dir, 'trial.json'), trial);
  return { ...trial, dir, baseFile: join(dir, 'base.html') };
}

/* ── ledger / pending state inspection ───────────────────────────────────── */

async function readLedgerEvents(/** @type {string} */ root) {
  const commit = await import('./commit.mjs');
  const ledger = await commit.readOpsLedger(resolve(root));
  return { events: Array.isArray(ledger?.events) ? ledger.events : [], corrupted: ledger?.corrupted ?? null };
}

async function readPendingOperations(/** @type {string} */ root) {
  const project = resolve(root);
  const opRoot = join(project, OPERATIONS_ROOT);
  /** @type {{ opId: string, intent: any, state: any }[]} */
  const out = [];
  for (const name of safeDirs(opRoot)) {
    const dir = join(opRoot, name);
    const intent = await readJsonFile(join(dir, 'intent.json'), null);
    const state = await readJsonFile(join(dir, 'state.json'), null);
    const opId = intent?.opId ?? (() => { try { return decodeURIComponent(name); } catch { return name; } })();
    if (intent || state) out.push({ opId, intent, state });
  }
  return out;
}

/* ── candidate reading and derived state ─────────────────────────────────── */

async function locateCandidate(root, candidateIdOrOpts, opts = {}) {
  const project = resolve(root);
  const input = typeof candidateIdOrOpts === 'string' ? { id: candidateIdOrOpts, ...opts } : (candidateIdOrOpts ?? {});
  const id = input.id ?? input.candidateId;
  if (!isId(id)) throw badId('candidateId', id);
  const found = candidateFiles(project, { id, taskId: input.taskId ?? null, trialId: input.trialId ?? null });
  const dir = found.dir;
  const trialRoot = dirname(dir);
  const trialId = found.trialId;
  const trial = await readJsonFile(join(trialRoot, 'trial.json'), null);
  if (!trial || typeof trial !== 'object') {
    throw new AutoEditError('trial-missing', `candidate ${id} has no trial.json beside it`, { where: 'trialId', actual: trialId, exitCode: 2 });
  }
  return { ...found, trialId, trialDir: trialRoot, trial };
}

async function storedDependencies(/** @type {string} */ dir) {
  const raw = await readJsonFile(join(dir, 'dependencies.json'), null);
  if (raw && typeof raw === 'object') return raw;
  return { schema: TRIAL_DEPENDENCIES_SCHEMA, refs: [], depsHash: null, depsStatus: 'unverified', dependencies: [] };
}

/**
 * Derive one candidate's state from authoritative evidence:
 * committed (ledger event) > committing (pending intent) > commit-failed (aborted intent/state) >
 * discarded (marker) > stale (film or deps or task changed since base) > proposed.
 */
async function deriveState({ root, candidate, trial, dir, currentHash, currentText, ledgerEvents, pendingOps }) {
  const project = resolve(root);
  const id = candidate.candidateId;
  const committedEvent = [...ledgerEvents].reverse().find((e) => (e.kind === 'commit' || e.kind === 'undo') && e.candidateId === id && e.kind === 'commit');
  if (committedEvent) return { state: 'committed', opId: committedEvent.opId ?? null, filmHash: committedEvent.filmHash ?? committedEvent.afterHash ?? null };
  const mine = pendingOps.filter((op) => op.intent?.candidateId === id || op.state?.candidateId === id);
  const live = mine.find((op) => {
    const aborted = op.intent?.state === 'aborted' || op.state?.state === 'aborted';
    return !aborted && !(op.intent?.kind === 'undo');
  });
  if (live) {
    const reconcile = live.state?.state === 'reconcile-required';
    return { state: 'committing', opId: live.opId, reconcileRequired: Boolean(reconcile) };
  }
  const failed = mine.find((op) => op.intent?.state === 'aborted' || op.state?.state === 'aborted' || op.intent?.kind === 'commit');
  if (failed && (failed.intent?.state === 'aborted' || failed.state?.state === 'aborted')) return { state: 'commit-failed', opId: failed.opId, reason: failed.state?.reason ?? 'aborted' };
  if (existsSync(join(dir, 'discarded.json'))) {
    const marker = await readJsonFile(join(dir, 'discarded.json'), null);
    return { state: 'discarded', discardedAt: marker?.at ?? null, ...(marker?.reason ? { reason: marker.reason } : {}) };
  }
  if (currentHash !== candidate.baseHash) {
    /* formatting-only external drift keeps a candidate fresh; semantic changes make it stale */
    const baseContent = await candidateBaseContentHash(project, candidate);
    const currentRead = typeof currentText === 'string' ? readFilmFile(currentText) : null;
    const currentContent = currentRead && currentRead.value ? filmContentHashOf(currentRead.value) : null;
    if (baseContent == null || currentContent == null || baseContent !== currentContent) {
      return { state: 'stale', reason: 'film-changed', filmHash: currentHash };
    }
  }
  /* dependencies recorded with the candidate must still hash the same */
  const deps = await storedDependencies(dir);
  if (Array.isArray(deps.refs) && deps.refs.length) {
    const now = await dependencySummary(project, deps.refs);
    if ((now.depsHash ?? null) !== (deps.depsHash ?? null) || (now.depsStatus ?? 'unverified') !== (deps.depsStatus ?? 'unverified')) {
      return { state: 'stale', reason: 'dependencies-changed', depsHash: now.depsHash ?? null };
    }
  }
  const expectedTaskRev = candidate?.taskRev != null ? candidate.taskRev : (trial?.taskRev ?? null);
  if (expectedTaskRev != null) {
    const taskRaw = await readJsonFile(join(project, TASKS_ROOT, trial.taskId, 'task.json'), null);
    if (taskRaw && typeof taskRaw === 'object') {
      const rev = taskRaw.taskRev ?? taskRaw.rev ?? taskRaw.revision ?? null;
      if (rev != null && rev !== expectedTaskRev) return { state: 'stale', reason: 'task-rev-changed', taskRev: rev };
    }
  }
  return { state: 'proposed' };
}

/* ── propose ─────────────────────────────────────────────────────────────── */

/**
 * Propose an immutable candidate against a trial base: apply `ops` to base.html, write the new snapshot and
 * candidate.json. Never touches film.html. Explicit candidate ids already in use throw `id-exists` (exit 2).
 * @param {string} root
 * @param {{ trialId: string, taskId?: string | null, candidateId?: string | null, ops: Op[], now?: number, parentCandidateId?: string | null, reviewed?: boolean }} args
 */
export async function proposeCandidate(root, args = /** @type {any} */ ({})) {
  const project = resolve(root);
  const trialId = checkId(args.trialId, 'trialId');
  const found = await findTrial(project, trialId, { taskId: args.taskId ?? null });
  const { taskId, dir: trialRoot, trial, baseText, baseHash } = found;
  if (!Array.isArray(args.ops) || args.ops.length === 0) {
    throw new AutoEditError('invalid-ops', 'ops must be a non-empty array', { where: 'ops', exitCode: 2, actual: args.ops ?? null });
  }
  const ops = structuredClone(args.ops);
  for (const op of ops) {
    if (!op || typeof op !== 'object' || typeof op.op !== 'string') {
      throw new AutoEditError('op-invalid', 'each op must be an object with an op name', { where: 'ops', exitCode: 1, actual: op ?? null });
    }
  }
  const candidateId = args.candidateId != null ? checkId(args.candidateId, 'candidateId') : null;
  if (candidateId && candidateIdExists(project, candidateId)) {
    throw new AutoEditError('id-exists', `candidate id ${candidateId} is already used in this project`, {
      where: 'candidateId', expected: 'an unused candidate id', actual: candidateId, exitCode: 2,
    });
  }
  const id = candidateId ?? uniqueCandidateId(project, randomId('c'));
  const parentCandidateId = args.parentCandidateId != null ? checkId(args.parentCandidateId, 'parentCandidateId') : null;

  const baseParsed = parseFilm(baseText, `trial ${trialId} base.html`);
  let afterValue;
  try { afterValue = applyOps(structuredClone(baseParsed.value), ops); } catch (e) { throw opFailure(e); }
  const parsed = readFilm(afterValue);
  if (!parsed.doc) {
    throw new AutoEditError('op-invalid', parsed.problems.join('\n') || 'ops produce an invalid film', { exitCode: 1, where: 'ops', data: { problems: parsed.problems } });
  }
  const text = renderFilmHtml(afterValue, baseText);
  const checked = readFilmFile(text);
  if (!checked.doc || !checked.value) {
    throw new AutoEditError('op-invalid', checked.problems.join('\n') || 'serialized candidate does not read back', { exitCode: 1, where: 'ops', data: { problems: checked.problems } });
  }
  const candidateHash = filmHashOf(text);
  const candidateRev = filmRevOf(candidateHash);
  const candidateBaseHash = requireHash(baseHash, 'baseHash');
  if (candidateHash === candidateBaseHash) {
    throw new AutoEditError('no-change', 'the ops leave the trial base unchanged', {
      exitCode: 1, where: 'ops', data: { baseHash: candidateBaseHash, candidateHash, filmHash: candidateBaseHash, filmRev: filmRevOf(candidateBaseHash) },
    });
  }
  const diff = diffFilm(baseParsed.value, checked.value);
  const baseContentHash = filmContentHashOf(baseParsed.value);
  const requestHash = hashCanonical({ taskId, candidateId: id, ops });
  const refs = targetDependencyRefs(project, { filmText: text }, checked.value);
  const summary = await dependencySummary(project, refs);
  const at = isoNow(typeof args.now === 'number' ? args.now : Date.now());
  const dir = candidateDir(project, taskId, trialId, id);
  await mkdir(dir, { recursive: true });
  await writeAtomic(join(dir, FILM_FILE), text);
  await writeJsonAtomic(join(dir, 'dependencies.json'), {
    schema: TRIAL_DEPENDENCIES_SCHEMA,
    candidateId: id,
    baseHash: candidateBaseHash,
    baseContentHash,
    candidateHash,
    refs,
    depsHash: summary.depsHash ?? null,
    depsStatus: summary.depsStatus ?? 'unverified',
    dependencies: summary.dependencies ?? [],
    computedAt: at,
  });
  /** @type {Record<string, any>} */
  const candidate = {
    schema: CANDIDATE_SCHEMA,
    candidateId: id,
    trialId,
    taskId,
    state: 'proposed',
    baseHash: candidateBaseHash,
    baseRev: trial.baseRev ?? filmRevOf(candidateBaseHash),
    baseContentHash,
    candidateHash,
    candidateRev,
    affectedRanges: diff.affectedRanges ?? [],
    changed: diff.changed,
    diff,
    classes: diff.classes,
    unchangedBindings: diff.unchangedBindings ?? [],
    ops,
    requestHash,
    taskRev: trial.taskRev ?? null,
    ...(parentCandidateId ? { parentCandidateId } : {}),
    reviewed: Boolean(args.reviewed),
    createdAt: at,
    depsHash: summary.depsHash ?? null,
    depsStatus: summary.depsStatus ?? 'unverified',
  };
  /* candidate.json is written last: its presence is what makes the candidate exist */
  await writeJsonAtomic(join(dir, 'candidate.json'), candidate);
  return { ...candidate, dir, state: 'proposed' };
}

/** SPEC-031 §2.1 alias for proposeCandidate. */
export const propose = proposeCandidate;

/* ── get / list ──────────────────────────────────────────────────────────── */

/**
 * Read one candidate with its derived state. The stored candidate.json stays immutable (`state: 'proposed'`);
 * the returned object carries the state derived from the ledger, pending ops, discard marker and current film.
 * @param {string} root @param {string | { id?: string, candidateId?: string, taskId?: string | null, trialId?: string | null }} candidateIdOrOpts
 */
export async function getCandidate(root, candidateIdOrOpts, opts = {}) {
  const project = resolve(root);
  const hit = await locateCandidate(project, candidateIdOrOpts, opts);
  const candidate = hit.candidate;
  const currentText = (await readTextSafe(join(project, FILM_FILE))) ?? '';
  const currentHash = filmHashOf(currentText);
  const { events } = await readLedgerEvents(project);
  const pendingOps = await readPendingOperations(project);
  const derived = await deriveState({ root: project, candidate, trial: hit.trial, dir: hit.dir, currentHash, currentText, ledgerEvents: events, pendingOps });
  return {
    ...candidate,
    ...derived,
    state: derived.state,
    stateReason: derived.reason ?? null,
    ...(derived.opId ? { committedOpId: derived.state === 'committed' ? derived.opId : undefined, pendingOpId: derived.state === 'committing' ? derived.opId : undefined } : {}),
    dir: hit.dir,
    json: hit.json,
    film: hit.film,
    trialDir: hit.trialDir,
  };
}

/** All candidates of a trial with derived states. @param {string} root @param {string} trialId @param {{ taskId?: string | null }} [opts] */
export async function listTrialCandidates(root, trialId, opts = {}) {
  const project = resolve(root);
  /** @type {{ taskId: string, trialId: string, dir: string }[]} */
  const trials = [];
  if (trialId == null) {
    const tasks = opts.taskId != null ? [checkId(opts.taskId, 'taskId')] : safeDirs(join(project, TASKS_ROOT)).filter(isId);
    for (const task of tasks) {
      for (const tr of safeDirs(join(project, TASKS_ROOT, task, 'trials')).filter(isId)) {
        const dir = join(project, TASKS_ROOT, task, 'trials', tr);
        if (existsSync(join(dir, 'trial.json'))) trials.push({ taskId: task, trialId: tr, dir });
      }
    }
  } else {
    const found = await findTrial(project, checkId(trialId, 'trialId'), { taskId: opts.taskId ?? null });
    trials.push({ taskId: found.taskId, trialId: found.trialId, dir: found.dir });
  }
  /** @type {any[]} */
  const out = [];
  for (const t of trials) {
    const entries = safeDirs(t.dir).filter(isId);
    for (const id of entries) {
      if (!existsSync(join(t.dir, id, 'candidate.json'))) continue;
      try {
        const c = await getCandidate(project, { id, taskId: t.taskId, trialId: t.trialId });
        out.push({ ...c, trialId: t.trialId, taskId: c.taskId ?? t.taskId });
      } catch (e) {
        if (isAutoEditError(e) && e.code === 'target-missing') continue;
        throw e;
      }
    }
  }
  out.sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? ''))
    || String(a.candidateId).localeCompare(String(b.candidateId))
    || String(a.trialId ?? '').localeCompare(String(b.trialId ?? '')));
  return out;
}

/**
 * Trial status: trial.json, current film vs base, and every candidate with its derived state.
 * @param {string} root @param {string} trialId @param {{ taskId?: string | null }} [opts]
 */
export async function trialStatus(root, trialId, opts = {}) {
  const project = resolve(root);
  const found = await findTrial(project, trialId, { taskId: opts.taskId ?? null });
  const currentText = (await readTextSafe(join(project, FILM_FILE))) ?? '';
  const currentHash = filmHashOf(currentText);
  const baseRead = found.baseText ? readFilmFile(found.baseText) : null;
  const currentRead = currentText ? readFilmFile(currentText) : null;
  const stale = currentHash !== found.trial.baseHash
    && !(baseRead?.value && currentRead?.value && filmContentHashOf(baseRead.value) === filmContentHashOf(currentRead.value));
  const candidates = await listTrialCandidates(project, trialId, { taskId: found.taskId });
  /** @type {Record<string, number>} */
  const counts = Object.fromEntries(CANDIDATE_STATES.map((s) => [s, 0]));
  for (const c of candidates) if (c.state in counts) counts[c.state] += 1;
  const committed = candidates.find((c) => c.state === 'committed') ?? null;
  return {
    schema: TRIAL_SCHEMA,
    trialId: found.trialId,
    taskId: found.taskId,
    baseHash: found.trial.baseHash,
    baseRev: found.trial.baseRev ?? filmRevOf(found.trial.baseHash),
    taskRev: found.trial.taskRev ?? null,
    createdAt: found.trial.createdAt ?? null,
    currentHash,
    currentRev: filmRevOf(currentHash),
    stale,
    status: committed ? 'committed' : candidates.some((c) => c.state === 'proposed' || c.state === 'committing') ? 'active' : 'open',
    counts,
    candidates,
  };
}

/* ── refresh ─────────────────────────────────────────────────────────────── */

/** Read raw candidate records in one trial directory (no derived state). */
async function readTrialCandidateRecords(/** @type {string} */ project, /** @type {any} */ old) {
  const dir = join(project, TASKS_ROOT, old.taskId, 'trials', old.trialId);
  /** @type {{ id: string, candidate: any }[]} */
  const out = [];
  for (const id of safeDirs(dir).filter(isId)) {
    const raw = await readJsonFile(join(dir, id, 'candidate.json'), null);
    if (raw && typeof raw === 'object') out.push({ id, candidate: raw });
  }
  return out;
}

/** Current task revision for a refreshed candidate (prefers task.json, falls back to the trial record). */
async function currentTaskRev(/** @type {string} */ project, /** @type {any} */ old) {
  const taskRaw = await readJsonFile(join(project, TASKS_ROOT, old.taskId, 'task.json'), null);
  if (taskRaw && typeof taskRaw === 'object') {
    const rev = taskRaw.taskRev ?? taskRaw.rev ?? taskRaw.revision ?? null;
    if (rev != null) return rev;
  }
  const trialRaw = await readJsonFile(join(project, TASKS_ROOT, old.taskId, 'trials', old.trialId, 'trial.json'), null);
  return trialRaw?.taskRev ?? null;
}

/** Deterministic refresh candidate id: `c_` + first 12 hex of the canonical request hash. */
function refreshIdFor(/** @type {Record<string, any>} */ input) {
  return `c_${sha256Hex(canonicalJson(input)).slice(0, 12)}`;
}

/**
 * Refresh a stale or failed candidate by replaying its ops on the current film. Default refresh is
 * deterministic and idempotent: repeating it returns the same candidate with `replayed: true`. An explicit
 * `newRevision` with a non-empty `reason` creates a new revision while keeping the old candidate.
 * @param {string} root @param {string} candidateId
 * @param {{ taskId?: string | null, trialId?: string | null, candidateId?: string | null, newRevision?: boolean, reason?: string | null, rendererRev?: string | null, now?: number }} [opts]
 */
export async function refreshCandidate(root, candidateId, opts = {}) {
  const project = resolve(root);
  const old = await getCandidate(project, { id: checkId(candidateId, 'candidateId'), taskId: opts.taskId ?? null, trialId: opts.trialId ?? null });
  if (old.state === 'committing') {
    throw new AutoEditError('reconcile-required', `candidate ${old.candidateId} has a commit in progress; reconcile before refreshing`, {
      exitCode: 1, where: 'candidateId', retryable: false,
      data: { code: 'reconcile-required', candidateId: old.candidateId, state: old.state, ...(old.pendingOpId ? { opId: old.pendingOpId } : {}) },
    });
  }
  const newRevision = opts.newRevision === true;
  const reasonText = opts.reason != null ? String(opts.reason).trim() : '';
  if (newRevision && !reasonText) {
    throw new AutoEditError('invalid-arguments', '--new-revision needs a non-empty --reason <text>', {
      exitCode: 2, where: '--reason', data: { code: 'invalid-arguments', missing: ['reason'] },
    });
  }
  const oldRendererRev = old.rendererRev != null ? String(old.rendererRev) : null;
  const rendererRev = opts.rendererRev !== undefined
    ? (opts.rendererRev != null && String(opts.rendererRev).trim() !== '' ? String(opts.rendererRev) : null)
    : oldRendererRev;
  const rendererChanged = rendererRev !== oldRendererRev;
  if (!['stale', 'commit-failed'].includes(old.state)) {
    if (old.state === 'proposed' && !newRevision && !rendererChanged) {
      return { ...old, replayed: true };
    }
    if (old.state !== 'proposed') {
      throw new AutoEditError('not-refreshable', `candidate ${old.candidateId} is ${old.state}; only a stale or failed candidate can be refreshed`, {
        exitCode: 1, where: 'candidateId', data: { candidateId: old.candidateId, state: old.state }, retryable: false,
      });
    }
  }
  const currentText = (await readTextSafe(join(project, FILM_FILE))) ?? '';
  const currentHash = filmHashOf(currentText);
  if (currentHash === old.candidateHash) {
    /* the film already equals what the candidate proposed: nothing to replay */
    throw new AutoEditError('not-refreshable', `candidate ${old.candidateId} already matches the current film`, {
      exitCode: 1, where: 'candidateId', data: { candidateId: old.candidateId, state: old.state }, retryable: false,
    });
  }
  const baseParsed = parseFilm(currentText);
  /* rebuild the ops on the new base and verify the result reads back */
  let afterValue;
  try { afterValue = applyOps(structuredClone(baseParsed.value), structuredClone(old.ops)); } catch (e) { throw opFailure(e); }
  const parsed = readFilm(afterValue);
  if (!parsed.doc) {
    throw new AutoEditError('op-invalid', parsed.problems.join('\n') || 'replayed ops produce an invalid film', { exitCode: 1, where: 'ops', data: { problems: parsed.problems, candidateId: old.candidateId } });
  }
  const text = renderFilmHtml(afterValue, currentText);
  const checked = readFilmFile(text);
  if (!checked.doc || !checked.value) {
    throw new AutoEditError('op-invalid', checked.problems.join('\n') || 'replayed candidate does not read back', { exitCode: 1, where: 'ops', data: { problems: checked.problems } });
  }
  const candidateHash = filmHashOf(text);
  if (candidateHash === currentHash) {
    throw new AutoEditError('no-change', 'replaying the candidate leaves the current film unchanged', { exitCode: 1, where: 'ops' });
  }
  const baseContentHash = filmContentHashOf(baseParsed.value);
  const refs2 = targetDependencyRefs(project, { filmText: text }, checked.value);
  const summary = await dependencySummary(project, refs2);
  const depsHash = summary.depsHash ?? null;
  const taskRev = await currentTaskRev(project, old);
  /** @type {Record<string, any>} */
  const idInput = {
    kind: 'refresh',
    parentCandidateId: old.candidateId,
    taskId: old.taskId,
    trialId: old.trialId,
    ops: old.ops,
    baseHash: currentHash,
    baseContentHash,
    depsHash,
    taskRev: taskRev ?? null,
    rendererRev,
    intent: newRevision ? 'explicit' : 'default',
  };
  if (newRevision) {
    const records = await readTrialCandidateRecords(project, old);
    /* Same explicit reason on the same baseline replays the existing revision instead of minting another. */
    for (const rec of records) {
      const c = rec.candidate;
      if (c.parentCandidateId !== old.candidateId || c.refreshReason !== reasonText || typeof c.refreshRevision !== 'number') continue;
      const input = { ...idInput, reason: reasonText, revision: c.refreshRevision };
      if (rec.id === refreshIdFor(input) && c.requestHash === hashCanonical(input)) {
        const existing = await getCandidate(project, { id: rec.id, taskId: old.taskId, trialId: old.trialId });
        return { ...existing, replayed: true };
      }
    }
    const prior = records.filter((r) => r.candidate.parentCandidateId === old.candidateId
      && (typeof r.candidate.refreshRevision === 'number' || typeof r.candidate.refreshReason === 'string'));
    idInput.reason = reasonText;
    idInput.revision = prior.length + 1;
  }
  const requestHash = hashCanonical(idInput);
  const explicitId = opts.candidateId != null ? checkId(opts.candidateId, 'candidateId') : null;
  const newId = explicitId ?? refreshIdFor(idInput);
  const dir = candidateDir(project, old.taskId, old.trialId, newId);
  if (existsSync(dir)) {
    const existingRaw = await readJsonFile(join(dir, 'candidate.json'), null);
    if (!explicitId && existingRaw && typeof existingRaw === 'object' && existingRaw.requestHash === requestHash) {
      const existing = await getCandidate(project, { id: newId, taskId: old.taskId, trialId: old.trialId });
      return { ...existing, replayed: true };
    }
    if (!explicitId) {
      throw new AutoEditError('candidate-id-collision', `candidate id ${newId} already exists with a different refresh request`, {
        exitCode: 1, where: 'candidateId', actual: newId, retryable: false,
        data: { candidateId: newId, expectedRequestHash: requestHash, actualRequestHash: existingRaw?.requestHash ?? null },
      });
    }
    throw new AutoEditError('id-exists', `candidate id ${newId} is already used in this project`, { where: 'candidateId', actual: newId, exitCode: 2 });
  }
  if (explicitId && candidateIdExists(project, newId)) {
    throw new AutoEditError('id-exists', `candidate id ${newId} is already used in this project`, { where: 'candidateId', actual: newId, exitCode: 2 });
  }
  if (!explicitId) {
    /* collision outside this trial/task directory still refuses rather than reusing a foreign id */
    const all = allCandidateDirs(project);
    if (all.some((c) => c.candidateId === newId)) {
      throw new AutoEditError('candidate-id-collision', `candidate id ${newId} is already used in another trial`, {
        exitCode: 1, where: 'candidateId', actual: newId, retryable: false,
        data: { candidateId: newId, expectedRequestHash: requestHash, actualRequestHash: null },
      });
    }
  }
  const diff = diffFilm(baseParsed.value, checked.value);
  const at = isoNow(typeof opts.now === 'number' ? opts.now : Date.now());
  await mkdir(dir, { recursive: true });
  /* Keep the refresh base beside the snapshot so commit/verify can guard and diff against the real drift base. */
  await writeAtomic(join(dir, 'base.html'), currentText);
  await writeAtomic(join(dir, FILM_FILE), text);
  await writeJsonAtomic(join(dir, 'dependencies.json'), {
    schema: TRIAL_DEPENDENCIES_SCHEMA, candidateId: newId, baseHash: currentHash, baseContentHash, candidateHash,
    refs: refs2, depsHash, depsStatus: summary.depsStatus ?? 'unverified',
    dependencies: summary.dependencies ?? [], computedAt: at,
  });
  /** @type {Record<string, any>} */
  const candidate = {
    schema: CANDIDATE_SCHEMA,
    candidateId: newId,
    trialId: old.trialId,
    taskId: old.taskId,
    state: 'proposed',
    baseHash: currentHash,
    baseRev: filmRevOf(currentHash),
    baseContentHash,
    candidateHash,
    candidateRev: filmRevOf(candidateHash),
    affectedRanges: diff.affectedRanges ?? [],
    changed: diff.changed,
    diff,
    classes: diff.classes,
    unchangedBindings: diff.unchangedBindings ?? [],
    ops: structuredClone(old.ops),
    requestHash,
    parentCandidateId: old.candidateId,
    ...(newRevision ? { refreshReason: reasonText, refreshRevision: idInput.revision } : {}),
    ...(rendererRev != null ? { rendererRev } : {}),
    taskRev: taskRev ?? null,
    reviewed: false,
    createdAt: at,
    depsHash,
    depsStatus: summary.depsStatus ?? 'unverified',
  };
  await writeJsonAtomic(join(dir, 'candidate.json'), candidate);
  return { ...candidate, dir, state: 'proposed', replayed: false };
}

/* ── discard ─────────────────────────────────────────────────────────────── */

/**
 * Discard a candidate by writing a discard marker. The candidate snapshot stays immutable. A committed or
 * committing candidate cannot be discarded (`not-discardable`, exit 1).
 * @param {string} root @param {string} candidateId
 * @param {{ taskId?: string | null, trialId?: string | null, now?: number, reason?: string }} [opts]
 */
export async function discardCandidate(root, candidateId, opts = {}) {
  const project = resolve(root);
  const c = await getCandidate(project, { id: checkId(candidateId, 'candidateId'), taskId: opts.taskId ?? null, trialId: opts.trialId ?? null });
  if (c.state === 'committed' || c.state === 'committing') {
    throw new AutoEditError('not-discardable', `candidate ${c.candidateId} is ${c.state} and cannot be discarded`, {
      exitCode: 1, where: 'candidateId', data: { candidateId: c.candidateId, state: c.state }, retryable: false,
    });
  }
  const markerFile = join(c.dir, 'discarded.json');
  if (c.state !== 'discarded') {
    const at = isoNow(typeof opts.now === 'number' ? opts.now : Date.now());
    await writeJsonAtomic(markerFile, {
      schema: 'openfilm.candidate-discard/1',
      candidateId: c.candidateId,
      at,
      ...(opts.reason ? { reason: String(opts.reason) } : {}),
    });
  }
  return getCandidate(project, { id: c.candidateId, taskId: c.taskId, trialId: c.trialId });
}

/** SPEC-031 §2.1 alias for discardCandidate. */
export const discard = discardCandidate;

/* ── compare ─────────────────────────────────────────────────────────────── */

function flattenClips(/** @type {any} */ value) {
  /** @type {{ clip: any, track: number, index: number }[]} */
  const out = [];
  const tracks = Array.isArray(value?.tracks) ? value.tracks : [];
  tracks.forEach((track, ti) => {
    const clips = Array.isArray(track?.clips) ? track.clips : [];
    clips.forEach((clip, ci) => { if (clip && typeof clip === 'object') out.push({ clip, track: ti, index: ci }); });
  });
  return out;
}

/**
 * Map a source time of a clip to the timeline axis for one film value: `at + (sourceTime - sourceStart) / speed`.
 * Returns `{ status: 'ok', timelineTime, sourceStart, sourceEnd, speed, at }` or `{ status: 'anchor-missing'|'anchor-ambiguous', ... }`.
 */
export function mapAnchorToTimeline(/** @type {any} */ value, /** @type {{ clipId: string, sourceTime: number }} */ anchor) {
  const hits = flattenClips(value).filter((e) => e.clip.id === anchor.clipId);
  if (!hits.length) return { status: 'anchor-missing', clipId: anchor.clipId, sourceTime: anchor.sourceTime, reason: 'clip-not-found' };
  if (hits.length > 1) {
    return {
      status: 'anchor-ambiguous', clipId: anchor.clipId, sourceTime: anchor.sourceTime, reason: 'duplicate-clip-id',
      matches: hits.map((h) => ({ track: h.track, index: h.index, clipId: h.clip.id, src: h.clip.src ?? null })),
    };
  }
  const clip = hits[0].clip;
  const at = Number.isFinite(Number(clip.at)) ? Number(clip.at) : 0;
  const rawSpeed = Number(clip.speed);
  const speed = Number.isFinite(rawSpeed) && rawSpeed !== 0 ? rawSpeed : 1;
  const time = Array.isArray(clip.time) ? clip.time : [];
  const hasRange = time.length >= 2 && Number.isFinite(Number(time[0])) && Number.isFinite(Number(time[1]));
  if (!hasRange) {
    if (anchor.sourceTime === 0) {
      return { status: 'ok', clipId: anchor.clipId, sourceTime: anchor.sourceTime, at, speed, sourceStart: 0, sourceEnd: 0, track: hits[0].track, timelineTime: roundSec(at, 6) };
    }
    return { status: 'anchor-missing', clipId: anchor.clipId, sourceTime: anchor.sourceTime, reason: 'clip-has-no-source-range', at, speed, track: hits[0].track };
  }
  const sourceStart = Number(time[0]);
  const sourceEnd = Number(time[1]);
  const src = anchor.sourceTime;
  /* the source range is [start, end) on the source axis; the mapping needs a direction-consistent speed */
  const dir = speed < 0 ? -1 : 1;
  const inRange = dir > 0 ? src >= sourceStart && src <= sourceEnd : src <= sourceStart && src >= sourceEnd;
  if (!inRange) {
    return {
      status: 'anchor-missing', clipId: anchor.clipId, sourceTime: anchor.sourceTime, reason: 'source-time-outside-clip',
      sourceRange: [sourceStart, sourceEnd], at, speed, track: hits[0].track,
    };
  }
  const timelineTime = roundSec(at + (src - sourceStart) / speed, 6);
  return {
    status: 'ok', clipId: anchor.clipId, sourceTime: anchor.sourceTime, timelineTime,
    sourceStart, sourceEnd, sourceRange: [sourceStart, sourceEnd], speed, at, track: hits[0].track,
  };
}

/**
 * Compare the same anchor across the trial base and named candidates. `anchor`: `{ clipId, sourceTime, before, after }`
 * maps the source time on each target's own version of the clip (speed and at differ per version), giving a
 * timeline window `[timelineTime - before, timelineTime + after]`. A clip absent in a target is `anchor-missing`;
 * a duplicate id is `anchor-ambiguous`.
 * @param {string} root
 * @param {{ trialId: string, taskId?: string | null, targets?: string[], anchor?: { clipId?: string, sourceTime?: number, before?: number, after?: number }, clipId?: string, sourceTime?: number, before?: number, after?: number }} args
 */
export async function compareTrial(root, args = /** @type {any} */ ({})) {
  const project = resolve(root);
  const trialId = checkId(args.trialId, 'trialId');
  const found = await findTrial(project, trialId, { taskId: args.taskId ?? null });
  const anchorArg = args.anchor && typeof args.anchor === 'object' ? args.anchor : {};
  const clipId = anchorArg.clipId ?? args.clipId ?? args.anchorClip ?? null;
  const sourceTime = Number(anchorArg.sourceTime ?? args.sourceTime);
  const before = Number(anchorArg.before ?? args.before ?? 0);
  const after = Number(anchorArg.after ?? args.after ?? 0);
  if (typeof clipId !== 'string' || !clipId) {
    throw new AutoEditError('invalid-arguments', 'an anchor clipId is required (--anchor <clipId>)', { where: 'anchor', exitCode: 2 });
  }
  if (!Number.isFinite(sourceTime)) {
    throw new AutoEditError('invalid-arguments', 'anchor sourceTime must be a finite number of seconds (--source-time)', { where: 'sourceTime', exitCode: 2 });
  }
  if (!Number.isFinite(before) || before < 0 || !Number.isFinite(after) || after < 0) {
    throw new AutoEditError('invalid-arguments', 'anchor before/after must be non-negative seconds', { where: 'anchor', exitCode: 2 });
  }
  const baseValueForDiff = found.baseText != null ? (readFilmFile(found.baseText).value ?? null) : null;
  const rawTargets = Array.isArray(args.targets) && args.targets.length ? args.targets : ['base', ...listTrialCandidateIds(found.dir)];
  const targets = rawTargets.map((t) => String(t ?? '').trim()).filter(Boolean);

  /** @type {any[]} */
  const results = [];
  /** @type {Record<string, [number, number] | null>} */
  const windows = {};
  /** @type {string[]} */
  const missing = [];
  /** @type {string[]} */
  const ambiguous = [];
  for (const raw of targets) {
    const label = raw.replace(/^candidate:/, '');
    /** @type {{ label: string, candidateId: string | null, text: string | null, status: string, reason?: string }} */
    let source;
    if (label === 'base' || label === 'main') {
      source = { label: raw, candidateId: null, text: found.baseText, status: 'ok' };
    } else {
      const candDir = join(found.dir, label);
      if (!isId(label) || !existsSync(join(candDir, 'candidate.json'))) {
        throw new AutoEditError('target-missing', `candidate ${label} was not found in trial ${trialId}`, {
          where: 'targets', expected: `base or a candidate of ${trialId}`, actual: raw, exitCode: 2, data: { trialId, targets: rawTargets },
        });
      }
      const text = await readTextSafe(join(candDir, FILM_FILE));
      source = { label: raw, candidateId: label, text, status: 'ok' };
    }
    const parsed = source.text != null ? readFilmFile(source.text) : null;
    if (!parsed || !parsed.value) {
      results.push({ target: raw, candidateId: source.candidateId, status: 'film-invalid', clipId, sourceTime, window: null });
      windows[raw] = null;
      continue;
    }
    const mapped = mapAnchorToTimeline(parsed.value, { clipId, sourceTime });
    if (mapped.status !== 'ok') {
      if (mapped.status === 'anchor-ambiguous') ambiguous.push(raw); else missing.push(raw);
      results.push({
        target: raw, candidateId: source.candidateId, status: mapped.status,
        clipId, sourceTime, reason: mapped.reason ?? null,
        ...(mapped.matches ? { matches: mapped.matches } : {}),
        ...(mapped.sourceRange ? { sourceRange: mapped.sourceRange } : {}),
        window: null,
      });
      windows[raw] = null;
      continue;
    }
    const window = [roundSec(mapped.timelineTime - before, 6), roundSec(mapped.timelineTime + after, 6)];
    windows[raw] = window;
    results.push({
      target: raw, candidateId: source.candidateId, status: 'ok', clipId, sourceTime,
      timelineTime: mapped.timelineTime, window, before, after,
      speed: mapped.speed, at: mapped.at, sourceRange: [mapped.sourceStart, mapped.sourceEnd], track: mapped.track,
      ...(baseValueForDiff && source.candidateId ? { diff: diffFilm(baseValueForDiff, parsed.value) } : {}),
    });
  }
  const invalidTargets = results.filter((r) => r.status === 'film-invalid' || r.status === 'candidate-missing').map((r) => r.target);
  const problems = missing.length + ambiguous.length + invalidTargets.length;
  /** @type {{ code: string, target: string, reason: string | null, message: string }[]} */
  const warnings = [];
  for (const r of results) {
    if (r.status === 'ok') continue;
    warnings.push({
      code: r.status,
      target: r.target,
      reason: r.reason ?? null,
      message: r.status === 'anchor-missing'
        ? `anchor ${clipId} @ ${sourceTime}s could not be mapped in ${r.target}${r.reason ? ` (${r.reason})` : ''}`
        : `${r.target} could not be compared: ${r.status}`,
    });
  }
  /** @type {{ action: string, reason: string }[]} */
  const nextActions = problems
    ? [
      { action: 'inspect-structural-diff', reason: 'at least one target has no comparable anchor window; inspect the structural diff before using the comparison' },
      ...(missing.length || ambiguous.length ? [{ action: 'observe-project', reason: 'resolve the anchor clip in the missing or ambiguous targets' }] : []),
    ]
    : [];
  return {
    schema: 'openfilm.trial-compare/1',
    trialId,
    taskId: found.taskId,
    baseHash: found.trial.baseHash,
    anchor: { clipId, sourceTime, before, after },
    targets: results,
    results,
    windows,
    missing,
    ambiguous,
    warnings,
    nextActions,
    status: problems ? 'partial' : 'ok',
    ok: true,
  };
}

function listTrialCandidateIds(/** @type {string} */ trialDirAbs) {
  return safeDirs(trialDirAbs).filter((name) => isId(name) && existsSync(join(trialDirAbs, name, 'candidate.json')));
}

/** SPEC-031 §2.1 alias for compareTrial. */
export const compare = compareTrial;

/* ── commit ──────────────────────────────────────────────────────────────── */

/**
 * Destructive entries for a candidate, derived from its stored diff classes: removed, replaced, muted and
 * shortened (SPEC-024 §5.5). Recorded in the ledger so destructive usage is accounted the same way as `edit`.
 * @param {any} c
 * @returns {{ id: string, kind: 'removed' | 'replaced' | 'muted' | 'shortened' }[]}
 */
export function candidateDestructive(c) {
  const classes = c?.classes ?? {};
  /** @type {{ id: string, kind: 'removed' | 'replaced' | 'muted' | 'shortened' }[]} */
  const out = [];
  for (const e of classes.removed ?? []) out.push({ id: e.clipId ?? e.id, kind: 'removed' });
  for (const e of classes.replaced ?? []) out.push({ id: e.clipId ?? e.id, kind: 'replaced' });
  for (const e of classes.muted ?? []) out.push({ id: e.clipId ?? e.id, kind: 'muted' });
  for (const e of classes.shortened ?? []) out.push({ id: e.clipId ?? e.id, kind: 'shortened' });
  return out;
}

function actorOf(/** @type {any} */ actor, /** @type {any} */ fallback) {
  if (actor !== undefined && actor !== null) return actor;
  return fallback;
}

/**
 * Commit a candidate through the shared transaction (commitFilm): film.html, lock, ledger and receipt are all
 * commitFilm's. The request must carry the candidate's baseHash (or none, which means the candidate's base); a
 * controlled candidate is never rebased, so a changed base fails with `base-stale` (exit 3).
 * @param {string} root
 * @param {{ candidateId: string, taskId?: string | null, trialId?: string | null, opId?: string, baseHash?: string, actor?: any, policyRev?: string | null, authorizationRef?: string | null, note?: string, decision?: any, authorize?: Function, requireHost?: boolean, expectedTaskRev?: number | null, now?: number, failpoint?: string, mode?: string }} args
 */
export async function commitCandidate(root, args = /** @type {any} */ ({})) {
  const project = resolve(root);
  const candidateId = checkId(args.candidateId, 'candidateId');
  const c = await getCandidate(project, { id: candidateId, taskId: args.taskId ?? null, trialId: args.trialId ?? null });
  const now = typeof args.now === 'number' ? args.now : Date.now();
  const opId = args.opId != null ? String(args.opId) : generateOpId(now);
  if (c.state === 'committed') {
    const prev = c.committedOpId ?? null;
    if (prev && prev !== opId) {
      throw new AutoEditError('candidate-committed', `candidate ${candidateId} was already committed as ${prev}`, {
        exitCode: 1, where: 'candidateId', data: { candidateId, state: 'committed', opId: prev }, retryable: false,
      });
    }
  } else if (c.state === 'discarded') {
    throw new AutoEditError('candidate-discarded', `candidate ${candidateId} was discarded`, { exitCode: 1, where: 'candidateId', data: { candidateId, state: 'discarded' }, retryable: false });
  } else if (c.state === 'committing') {
    throw new AutoEditError('reconcile-required', `candidate ${candidateId} has a pending commit (${c.pendingOpId ?? 'unknown'})`, {
      exitCode: 1, where: 'candidateId', data: { candidateId, state: 'committing', opId: c.pendingOpId ?? null, reason: 'commit-pending' },
    });
  }
  /* Raw and semantic base facts: formatting-only drift allows a controlled format rebase; semantic drift is stale. */
  const currentText = (await readTextSafe(join(project, FILM_FILE))) ?? '';
  const currentHash = filmHashOf(currentText);
  const currentRead = currentText ? readFilmFile(currentText) : null;
  const baseTextSnap = (await readTextSafe(join(c.trialDir, 'base.html'))) ?? '';
  const baseReadSnap = baseTextSnap ? readFilmFile(baseTextSnap) : null;
  const candidateBaseContentHash = typeof c.baseContentHash === 'string' && c.baseContentHash
    ? c.baseContentHash
    : (baseReadSnap?.value ? filmContentHashOf(baseReadSnap.value) : null);
  const currentContentHash = currentRead?.value ? filmContentHashOf(currentRead.value) : null;
  const contentMatch = currentContentHash != null && candidateBaseContentHash != null
    && currentContentHash === candidateBaseContentHash;
  const formatRebase = c.state === 'proposed' && currentHash !== c.baseHash && contentMatch;
  /* baseHash, when given, must be the candidate's own base (or the current raw when only formatting drifted) */
  let requestedBase = c.baseHash;
  if (args.baseHash != null) {
    requestedBase = requireHash(args.baseHash, 'baseHash');
    if (requestedBase !== c.baseHash && !(formatRebase && requestedBase === currentHash)) {
      throw new AutoEditError('base-stale', `candidate ${candidateId} was proposed on a different base; refresh it instead of rebasing`, {
        exitCode: 3, where: 'baseHash', expected: c.baseHash, actual: requestedBase, retryable: true,
        data: {
          candidateId, filmHash: currentHash, filmRev: filmRevOf(currentHash), candidateBaseHash: c.baseHash,
          requestedBaseHash: requestedBase, currentBaseHash: currentHash, baseMatch: false, contentMatch,
        },
      });
    }
  }
  /* a stale candidate is never rebased or committed onto a newer film */
  if (c.state === 'stale') {
    throw new AutoEditError('base-stale', `${FILM_FILE} changed since candidate ${candidateId} was proposed`, {
      exitCode: 3, where: 'baseHash', expected: c.baseHash, actual: currentHash, retryable: true,
      data: {
        candidateId, filmHash: currentHash, filmRev: filmRevOf(currentHash), candidateState: 'stale', reason: c.stateReason ?? null,
        requestedBaseHash: c.baseHash, currentBaseHash: currentHash, baseMatch: false, contentMatch,
      },
    });
  }
  const commit = await import('./commit.mjs');

  /* Replay wins over the guard and host: a candidate already committed as this opId, or an existing ledger event
   * with this opId, is handed straight to commitFilm (which replays the original receipt or reports opid-reused). */
  let replayLike = c.state === 'committed';
  if (!replayLike) {
    let ledger = null;
    try { ledger = await commit.readOpsLedger(project); } catch { ledger = null; }
    /* an unreadable/corrupt ledger is left to commitFilm so it fails closed with reconcile-required */
    if (!ledger || ledger.corrupted) replayLike = true;
    else if ((ledger.events ?? []).some((e) => e?.opId === opId && ['commit', 'undo'].includes(e.kind ?? 'commit'))) replayLike = true;
  }

  let baseValue = null;
  let candValue = null;
  /** @type {any} */
  let computedClasses = null;
  if (!replayLike) {
    /* Fail closed when the trial base or candidate snapshot is missing/unreadable: never skip the guard/diff. */
    const trialBaseText = await readTextSafe(join(c.trialDir, 'base.html'));
    if (trialBaseText == null) {
      throw new AutoEditError('reconcile-required', `trial ${c.trialId ?? ''} has no base snapshot to guard candidate ${candidateId} against`, {
        exitCode: 1, where: 'trialId', retryable: false,
        data: { code: 'reconcile-required', candidateId, trialId: c.trialId ?? null, reason: 'base-missing' },
      });
    }
    const trialBaseParsed = readFilmFile(trialBaseText);
    if (!trialBaseParsed || !trialBaseParsed.value) {
      throw new AutoEditError('reconcile-required', `trial ${c.trialId ?? ''} base snapshot is not a readable film`, {
        exitCode: 1, where: 'trialId', retryable: true,
        data: { code: 'reconcile-required', candidateId, trialId: c.trialId ?? null, reason: 'base-unreadable', problems: trialBaseParsed?.problems ?? [] },
      });
    }
    let baseParsed = trialBaseParsed;
    let baseText = trialBaseText;
    if (typeof c.baseHash === 'string' && c.baseHash && c.baseHash !== filmHashOf(trialBaseText)) {
      /* Refreshed candidate: its guard base is the snapshot stored at refresh time, not the original trial base. */
      const refreshBaseText = await readTextSafe(join(c.dir, 'base.html'));
      if (refreshBaseText == null) {
        throw new AutoEditError('candidate-invalid', `candidate ${candidateId} has no refresh base snapshot`, {
          exitCode: 4, where: 'candidateId', retryable: false,
          data: { code: 'candidate-invalid', candidateId, reason: 'refresh-base-missing' },
        });
      }
      const refreshBaseParsed = readFilmFile(refreshBaseText);
      if (!refreshBaseParsed || !refreshBaseParsed.value) {
        throw new AutoEditError('candidate-invalid', `candidate ${candidateId} refresh base snapshot is not a readable film`, {
          exitCode: 4, where: 'candidateId', retryable: false,
          data: { code: 'candidate-invalid', candidateId, reason: 'refresh-base-unreadable', problems: refreshBaseParsed?.problems ?? [] },
        });
      }
      if (filmHashOf(refreshBaseText) !== c.baseHash) {
        throw new AutoEditError('candidate-invalid', `candidate ${candidateId} refresh base snapshot does not match its baseHash`, {
          exitCode: 4, where: 'candidateId', retryable: false,
          expected: c.baseHash, actual: filmHashOf(refreshBaseText),
          data: { code: 'candidate-invalid', candidateId, reason: 'refresh-base-mismatch' },
        });
      }
      if (typeof c.baseContentHash === 'string' && c.baseContentHash && filmContentHashOf(refreshBaseParsed.value) !== c.baseContentHash) {
        throw new AutoEditError('candidate-invalid', `candidate ${candidateId} refresh base content does not match baseContentHash`, {
          exitCode: 4, where: 'candidateId', retryable: false,
          expected: c.baseContentHash, actual: filmContentHashOf(refreshBaseParsed.value),
          data: { code: 'candidate-invalid', candidateId, reason: 'refresh-base-content-mismatch' },
        });
      }
      baseText = refreshBaseText;
      baseParsed = refreshBaseParsed;
    }
    baseValue = baseParsed.value;
    const candText = await readTextSafe(join(c.dir, FILM_FILE));
    if (candText == null) {
      throw new AutoEditError('candidate-invalid', `candidate ${candidateId} has no film snapshot to commit`, {
        exitCode: 4, where: 'candidateId', retryable: false,
        data: { code: 'candidate-invalid', candidateId, reason: 'candidate-missing' },
      });
    }
    const candParsed = readFilmFile(candText);
    candValue = candParsed && candParsed.value ? candParsed.value : null;
    if (!candValue) {
      throw new AutoEditError('candidate-invalid', `candidate ${candidateId} film snapshot is not a readable film`, {
        exitCode: 4, where: 'candidateId', retryable: false,
        data: { code: 'candidate-invalid', candidateId, reason: 'candidate-unreadable', problems: candParsed?.problems ?? [] },
      });
    }
    if (formatRebase) {
      /* Only formatting differed: replay the ops on the current raw film so the guard/diff see current values. */
      const snapshotValue = candValue;
      const currentValue = currentRead?.value ?? null;
      if (!currentValue) {
        throw new AutoEditError('base-stale', `${FILM_FILE} is not a readable film`, {
          exitCode: 3, where: 'baseHash', expected: c.baseHash, actual: currentHash, retryable: true,
          data: {
            candidateId, filmHash: currentHash, filmRev: filmRevOf(currentHash), candidateState: c.state,
            reason: 'film-unreadable', requestedBaseHash: c.baseHash, currentBaseHash: currentHash, baseMatch: false, contentMatch,
          },
        });
      }
      let replayedValue;
      try { replayedValue = applyOps(structuredClone(currentValue), structuredClone(c.ops)); } catch (e) { throw opFailure(e); }
      const replayedRead = readFilm(replayedValue);
      if (!replayedRead.doc) {
        throw new AutoEditError('op-invalid', replayedRead.problems.join('\n') || 'replayed ops produce an invalid film', {
          exitCode: 1, where: 'ops', data: { problems: replayedRead.problems, candidateId },
        });
      }
      if (filmContentHashOf(replayedValue) !== filmContentHashOf(snapshotValue)) {
        throw new AutoEditError('base-stale', `replaying candidate ${candidateId} ops no longer produces its snapshot`, {
          exitCode: 3, where: 'baseHash', expected: c.baseHash, actual: currentHash, retryable: true,
          data: {
            candidateId, filmHash: currentHash, filmRev: filmRevOf(currentHash), candidateState: c.state,
            reason: 'replay-mismatch', requestedBaseHash: c.baseHash, currentBaseHash: currentHash, baseMatch: false, contentMatch,
          },
        });
      }
      baseValue = currentValue;
      candValue = replayedValue;
    }
    /* Unified domain guard: preserve plan hits (disabled/unknown CSS/track hide) and locked-track changes block
     * before commitFilm or any write. Classes are always recomputed from the actual snapshots: candidate.json's
     * stored classes are mutable and never trusted for guard, confirmation, budget or ledger accounting. */
    computedClasses = classifyChanges(baseValue, candValue, Array.isArray(c.ops) ? c.ops : []).classes;
    const env = args.env ?? (args.io && typeof args.io === 'object' ? args.io.env : undefined) ?? process.env;
    await runGuard({ root: project, before: baseValue, after: candValue, ops: Array.isArray(c.ops) ? c.ops : [], classes: computedClasses, env, throwOnHit: true, taskId: c.taskId ?? null, candidateId: c.candidateId ?? null });
  }

  const deps = replayLike ? { refs: null } : await storedDependencies(c.dir);
  const depsSpec = Array.isArray(deps.refs)
    ? { refs: deps.refs, depsHash: deps.depsHash ?? null, depsStatus: deps.depsStatus ?? 'unverified' }
    : null;
  const trip = (await readJsonFile(join(c.trialDir, 'trial.json'), null)) ?? {};
  const requestDiff = baseValue && candValue ? diffFilm(baseValue, candValue) : null;
  const request = {
    opId,
    requestHash: c.requestHash,
    taskId: c.taskId,
    candidateId: c.candidateId,
    actor: actorOf(args.actor, { kind: 'agent', id: 'trial' }),
    ...(args.policyRev !== undefined ? { policyRev: args.policyRev } : {}),
    ...(args.authorizationRef !== undefined ? { authorizationRef: args.authorizationRef } : {}),
    baseHash: formatRebase ? currentHash : c.baseHash,
    ops: structuredClone(c.ops),
    kind: 'commit',
    ...(formatRebase ? { formatRebase: true, proposedBaseHash: c.baseHash } : {}),
    destructive: candidateDestructive(computedClasses ? { classes: computedClasses } : c),
    ...(requestDiff ? { diff: requestDiff } : {}),
    affectedRanges: formatRebase && requestDiff ? (requestDiff.affectedRanges ?? []) : (c.affectedRanges ?? []),
    ...(depsSpec ? { deps: depsSpec, expectedDepsHash: depsSpec.depsHash, expectedDepsStatus: depsSpec.depsStatus } : {}),
    ...(args.note !== undefined ? { note: args.note } : {}),
    ...(args.decision !== undefined ? { decision: args.decision } : args.mode ? { mode: args.mode } : {}),
    ...(typeof args.authorize === 'function' ? { authorize: args.authorize } : {}),
    ...(args.requireHost ? { requireHost: true } : {}),
    ...(args.failpoint !== undefined ? { failpoint: args.failpoint } : {}),
    now,
    /* A refreshed candidate carries the task revision it was refreshed against; prefer it over trial.json. */
    ...(args.expectedTaskRev === undefined && (c.taskRev ?? trip.taskRev) != null ? { expectedTaskRev: c.taskRev ?? trip.taskRev } : {}),
    ...(args.expectedTaskRev !== undefined ? { expectedTaskRev: args.expectedTaskRev } : {}),
  };
  if (!request.authorize) delete request.authorize;
  const receipt = await commit.commitFilm(project, request);
  return { ...receipt, candidateId: c.candidateId, state: 'committed' };
}

/* ── undo ────────────────────────────────────────────────────────────────── */

/**
 * Undo a committed operation through the shared undo core (`plugins/edit/apply.mjs` `undoOperation`): typed per-field
 * inverse planned against the current film (planUndo), projection verification, unified guard (preserve + locked
 * tracks), one host authorization decision (confirm/budget/delegation) and commitFilm as `kind: 'undo'`, `undoOf`
 * the original op. Later unrelated edits are preserved; if a field the operation changed was changed again by someone
 * else the undo is blocked (`undo-blocked`, exit 4). Never requires the whole-film hash to equal the old snapshot and
 * never restores whole snapshots. Idempotent on `newOpId`/`opId`: replaying the same undo returns the original
 * receipt without a second host decision or ledger event.
 * @param {string} root
 * @param {{ undoOf?: string, opId?: string, newOpId?: string, targetOpId?: string, baseHash?: string, taskId?: string | null, candidateId?: string | null, actor?: any, policyRev?: string | null, authorizationRef?: string | null, note?: string, decision?: any, authorize?: Function, requireHost?: boolean, io?: any, env?: Record<string, string | undefined>, action?: string, command?: string, confirm?: string | null, suppliedConfirm?: string | null, now?: number, alreadyBefore?: boolean, returnAlreadyBefore?: boolean }} args
 */
export async function undoCommitted(root, args = /** @type {any} */ ({})) {
  const project = resolve(root);
  const original = args.undoOf ?? args.targetOpId ?? args.opId ?? null;
  if (typeof original !== 'string' || !original) {
    throw new AutoEditError('invalid-arguments', 'undo needs the opId of the operation to undo', { where: 'undoOf', exitCode: 2 });
  }
  const explicitNew = args.newOpId != null ? String(args.newOpId) : (args.undoOf != null && args.opId != null ? String(args.opId) : null);
  const now = typeof args.now === 'number' ? args.now : Date.now();
  const newOpId = explicitNew ?? generateOpId(now);
  const ioActor = args.io && typeof args.io === 'object' && args.io.actor !== undefined;
  const actor = args.actor !== undefined ? args.actor : (ioActor ? undefined : { kind: 'agent', id: 'trial' });
  const apply = await import('../../plugins/edit/apply.mjs');
  const result = await apply.undoOperation(project, {
    targetOpId: original,
    newOpId,
    io: args.io,
    env: args.env,
    actor,
    action: args.action,
    command: args.command,
    confirm: args.confirm ?? args.suppliedConfirm ?? null,
    baseHash: args.baseHash ?? null,
    note: args.note ?? null,
    now,
    taskId: args.taskId,
    candidateId: args.candidateId,
    policyRev: args.policyRev,
    authorizationRef: args.authorizationRef,
    decision: args.decision,
    authorize: args.authorize,
    requireHost: args.requireHost,
    alreadyBefore: args.alreadyBefore ?? args.returnAlreadyBefore ?? false,
  });
  if (result.alreadyBefore) return result;
  return { ...result.receipt, undoOf: original, skipped: result.skipped ?? [], state: 'undone' };
}

/** SPEC-031 §2.1 convenience names. */
export const trials = {
  createTrial, proposeCandidate, propose, getCandidate, trialStatus, listTrialCandidates, refreshCandidate,
  discardCandidate, discard, compareTrial, compare, commitCandidate, undoCommitted, findTrial,
};
