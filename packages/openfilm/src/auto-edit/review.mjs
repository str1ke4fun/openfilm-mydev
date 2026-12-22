/**
 * Task-level review, artifacts, delivery and requirement verification (SPEC-031 §2.1, §7.2-7.3, §9.2-9.3).
 *
 * All functions here are additive under the task folder: they write `reviews/`, `reviews/<id>/assessments/`,
 * `artifacts/` and `deliveries/`, never `task.json`, never `progress.json`, never `.film/review.json` and never
 * `film.html`. A task review is an immutable measurement record bound to one target identity, task revision,
 * scope, provided material and dependency summary; assessments append events; delivery status is derived; a
 * delivery receipt is written only after the host authorizes and every current condition still holds.
 *
 * SPEC-031 §2.1 names `observeResult`, `recordAssessment` and `deliveryStatus`; they are exported as wrappers of
 * `runTaskReview`, `assessTaskReview` and `taskReviewStatus`.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import {
  AutoEditError, asAutoEditError, coveredSeconds, dependencySummary, depsKeyOf, envelope, errorEnvelope, filmRevOf,
  findProjectRoot,
  hashCanonical, isoNow, normalizeHash, parseRange, projectRel, readJsonFile, requireHash, roundSec, safeProjectPath,
  sha256File, sha256Hex, shortId, statOrNull, uncoveredRanges, writeAtomic, writeJsonAtomic,
} from './core.mjs';
import { TASKS_DIR, TASK_ENVELOPE_SCHEMA, isTaskId, normalizeScope, readTask, scanOperations, collectCandidateIds, currentFilmState } from './tasks.mjs';
import { artifactFiles, parseTarget, targetView } from './target.mjs';
import { readSnapshot, uses } from './observation.mjs';
import { probeMedia, reviewStatus as legacyReviewStatus } from '../review.mjs';
import { readFilmFile } from '../film-doc.mjs';

export const TASK_REVIEW_SCHEMA = 'openfilm.task-review/1';
export const TASK_ASSESSMENT_SCHEMA = 'openfilm.task-assessment/1';
export const TASK_ARTIFACT_SCHEMA = 'openfilm.task-artifact/1';
export const TASK_DELIVERY_SCHEMA = 'openfilm.task-delivery/1';
export const REQUIREMENTS_SCHEMA = 'openfilm.requirement-checks/1';
export const REVIEWS_DIR = 'reviews';
export const ARTIFACTS_DIR = 'artifacts';
export const DELIVERIES_DIR = 'deliveries';
const ASSESSMENTS_DIR = 'assessments';
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CHECK_STATES = new Set(['pass', 'fail', 'unknown', 'skip', 'unreviewed']);
const ASSESSMENT_STATES = new Set(['pass', 'fail', 'unknown', 'unreviewed', 'partial']);
const FILE_DELIVERABLE_KINDS = new Set(['file', 'mp4', 'video', 'render', 'export', 'media']);
const PROJECT_DELIVERABLE_KINDS = new Set(['project', 'editable', 'film', 'editable-project']);
const DURATION_KINDS = new Set(['duration', 'duration-total', 'required-duration', 'format.duration']);
const RESOLUTION_KINDS = new Set(['resolution', 'dimensions', 'format.resolution', 'video-resolution']);
const REQUIRED_RANGE_KINDS = new Set(['required-range', 'required-source', 'must-use', 'use-source']);
const EXCLUDED_RANGE_KINDS = new Set(['excluded-range', 'forbidden-range', 'excluded-source', 'must-not-use']);
const ROLE_KINDS = new Set(['role', 'reference', 'rights', 'permission', 'role-permission']);
const PRESERVE_AUDIO_KINDS = new Set(['preserve-audio', 'audio-preserve']);
const PRESERVE_FILE_KINDS = new Set(['preserve-file', 'file-preserve']);
const PROJECT_KINDS = new Set(['project', 'editable-project']);
const FILE_KINDS = new Set(['file', 'media-file', 'artifact-file']);

/** @param {unknown} v @returns {v is Record<string, any>} */
const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
/** @param {unknown} v @returns {v is string} */
const isId = (v) => typeof v === 'string' && ID_PATTERN.test(v) && !v.includes('..');

/** @param {string} message @param {string} [where] @param {any} [actual] @param {number} [exitCode] */
function argError(message, where = 'arguments', actual = null, exitCode = 2) {
  return new AutoEditError('invalid-arguments', message, { where, actual, exitCode });
}

/** Project-relative posix path without a leading `./`. */
const normRel = (/** @type {string} */ p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '');

/** @param {string} root @param {string} taskId @param {...string} parts */
function taskRel(root, taskId, ...parts) {
  return `${TASKS_DIR}/${taskId}/${parts.join('/')}`;
}

/** Resolve a task-relative write path safely; escapes/ADS/devices/symlink escapes throw `path-denied`. */
async function safeTaskRel(root, taskId, rel) {
  if (!isTaskId(taskId)) throw new AutoEditError('invalid-arguments', `bad task id: ${JSON.stringify(taskId)}`, { where: 'taskId', actual: taskId, exitCode: 2 });
  return safeProjectPath(root, taskRel(root, taskId, rel));
}

/** @param {string} abs @param {any} value */
async function writeJsonAt(abs, value) {
  await mkdir(dirname(abs), { recursive: true });
  await writeJsonAtomic(abs, value);
}

/** @param {string} dir */
async function listJsonNames(dir) {
  let entries = [];
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter((e) => e.isFile() && e.name.endsWith('.json') && isId(e.name.slice(0, -5)))
    .map((e) => e.name.slice(0, -5))
    .sort();
}

/** @param {string} root @param {string} rel */
const relPosix = (root, rel) => projectRel(root, rel);

/* ── artifacts ──────────────────────────────────────────────────────────────── */

/** @param {string} root @param {string} taskId */
async function readArtifacts(root, taskId) {
  const dir = join(root, TASKS_DIR, taskId, ARTIFACTS_DIR);
  const names = await listJsonNames(dir);
  /** @type {any[]} */
  const out = [];
  for (const name of names) {
    const rec = await readJsonFile(join(dir, `${name}.json`), null);
    if (!isRecord(rec)) continue;
    out.push({ ...rec, artifactId: name });
  }
  out.sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || String(a.artifactId).localeCompare(String(b.artifactId)));
  return out;
}

/**
 * Integrity reasons for an artifact record: file exists, bytes still hash to the recorded fileHash, deps unchanged,
 * not superseded. `checkCurrent` additionally requires the record's filmHash to equal the current main film.
 * Codes are `stale` (with `cause`), `missing`, `unknown`, `path-denied`, `superseded`, `task-mismatch`.
 * @param {string} root @param {any} task @param {any} art
 * @param {{ checkCurrent?: boolean, currentFilmHash?: string | null, throwDenied?: boolean, expectedFilmHash?: string | null }} [opts]
 */
async function artifactReasons(root, task, art, { checkCurrent = false, currentFilmHash = null, throwDenied = false, expectedFilmHash = null } = {}) {
  /** @type {any[]} */
  const reasons = [];
  if (!isRecord(art)) return [{ code: 'unknown', cause: 'artifact-corrupt', message: 'artifact record is unreadable' }];
  if (art.taskId && task && art.taskId !== task.taskId) reasons.push({ code: 'task-mismatch', expected: task.taskId, actual: art.taskId, message: 'artifact belongs to another task' });
  if (art.superseded === true || ['superseded', 'discarded', 'invalid'].includes(String(art.status ?? '').toLowerCase())) {
    reasons.push({ code: 'superseded', message: 'artifact was superseded' });
  }
  const rel = typeof art.path === 'string' && art.path ? art.path : null;
  if (!rel) reasons.push({ code: 'missing', message: 'artifact record has no path' });
  else {
    let abs = null;
    try { abs = await safeProjectPath(root, rel, { allowMissing: false }); }
    catch (e) {
      const err = asAutoEditError(e);
      const code = err.code === 'path-denied' ? 'path-denied' : 'missing';
      if (code === 'path-denied' && throwDenied) throw err;
      reasons.push({ code, path: rel, message: err.message });
    }
    if (abs) {
      const st = await statOrNull(abs);
      if (!st || !st.isFile) reasons.push({ code: 'missing', path: rel, message: 'artifact file is missing' });
      else if (!art.fileHash) reasons.push({ code: 'unknown', cause: 'file-hash-missing', path: rel, message: 'artifact has no recorded fileHash' });
      else {
        const hash = await sha256File(abs);
        if (hash !== art.fileHash) reasons.push({ code: 'stale', cause: 'file-changed', path: rel, expected: art.fileHash, actual: hash, message: 'artifact file bytes changed after registration' });
      }
    }
  }
  if (Array.isArray(art.deps) && art.deps.length && art.depsHash) {
    const sum = await dependencySummary(root, art.deps);
    if (sum.depsHash !== art.depsHash) reasons.push({ code: 'stale', cause: 'deps-changed', expected: art.depsHash, actual: sum.depsHash, message: 'artifact dependencies changed' });
  }
  if (expectedFilmHash && art.filmHash && art.filmHash !== expectedFilmHash) {
    reasons.push({ code: 'stale', cause: 'artifact-film-mismatch', expected: expectedFilmHash, actual: art.filmHash, message: 'artifact was built from another film version' });
  }
  if (checkCurrent) {
    if (!art.filmHash) reasons.push({ code: 'unknown', cause: 'film-unverified', message: 'artifact has no filmHash' });
    else if (currentFilmHash && art.filmHash !== currentFilmHash) {
      reasons.push({ code: 'stale', cause: 'film-changed', expected: art.filmHash, actual: currentFilmHash, message: 'film changed after the artifact was produced' });
    } else if (!currentFilmHash) reasons.push({ code: 'missing', cause: 'film-missing', message: 'the project has no current film' });
  }
  return reasons;
}

/** @param {any} art */
function artifactSummary(art) {
  return {
    artifactId: art.artifactId, path: art.path ?? null, kind: art.kind ?? null, filmHash: art.filmHash ?? null,
    filmRev: art.filmHash ? filmRevOf(art.filmHash) : null, fileHash: art.fileHash ?? null, createdAt: art.createdAt ?? null,
    ...(art.size != null ? { size: art.size } : {}),
  };
}

/**
 * Register a rendered artifact under `.film/auto-edit/tasks/<taskId>/artifacts/<artifactId>.json`. The path must
 * exist, stay inside the project and not be an escape/ADS/device/symlink escape (`path-denied`). The record binds
 * the file's actual bytes (`fileHash`) to the film version, dependencies, render settings and check records.
 * When `kind` is `project`/`html` (or the path ends in `.html`) the html is snapshotted beside the record as
 * `<artifactId>.html` so `artifact:<id>` targets resolve to it. Previous artifacts are never modified.
 *
 * @param {string} root
 * @param {{ taskId: string, artifactId?: string, path: string, kind?: string, filmHash?: string, depsHash?: string | null, deps?: any[] | null, sourceTarget?: any, renderSettings?: any, checks?: any[], template?: string, note?: string, now?: number | Date }} options
 */
export async function registerArtifact(root, options = /** @type {any} */ ({})) {
  const project = resolve(root);
  const o = isRecord(options) ? options : {};
  const { task } = await readTask(project, o.taskId);
  const kind = typeof o.kind === 'string' && o.kind.trim() ? o.kind.trim() : 'file';
  if (typeof o.path !== 'string' || !o.path.trim()) throw argError('registerArtifact needs a path', 'path', o.path ?? null);
  const abs = await safeProjectPath(project, o.path, { allowMissing: false });
  const st = await statOrNull(abs);
  if (!st || !st.isFile) throw new AutoEditError('path-missing', `${o.path} is not a readable file`, { where: o.path, exitCode: 2 });
  const rel = normRel(o.path);
  if (rel === 'film.html' || rel === '.film/review.json' || rel.startsWith('.film/auto-edit/tasks/')) {
    throw new AutoEditError('path-denied', `artifact path ${rel} is reserved`, { where: o.path, exitCode: 2 });
  }
  const fileHash = await sha256File(abs);
  let filmHash;
  if (o.filmHash != null) filmHash = requireHash(o.filmHash, 'filmHash');
  else {
    const view = targetView(project, o.sourceTarget ?? 'main', { taskId: task.taskId });
    filmHash = view.filmHash;
  }
  let depsHash = o.depsHash ?? null;
  let depsStatus = depsHash ? 'complete' : 'unverified';
  /** @type {any[]} */
  let dependencies = [];
  let depsRefs = null;
  if (Array.isArray(o.deps)) {
    const sum = await dependencySummary(project, o.deps);
    depsHash = depsHash ?? sum.depsHash;
    depsStatus = depsHash === sum.depsHash ? sum.depsStatus : depsStatus;
    dependencies = sum.dependencies;
    depsRefs = o.deps;
  } else if (o.deps === null) {
    depsRefs = [];
  }
  const checks = normalizeChecks(o.checks, 'checks', 'host');

  let artifactId = o.artifactId;
  if (artifactId != null) {
    if (!isId(artifactId)) throw argError(`bad artifactId: ${JSON.stringify(artifactId)}`, 'artifactId', artifactId);
    if (existsSync(join(project, TASKS_DIR, task.taskId, ARTIFACTS_DIR, `${artifactId}.json`))) {
      throw new AutoEditError('artifact-id-exists', `artifact ${artifactId} already exists; artifacts are immutable`, { where: 'artifactId', actual: artifactId, exitCode: 1 });
    }
  } else {
    for (let attempt = 0; attempt < 64 && !artifactId; attempt += 1) {
      const candidate = `a${shortId(`${task.taskId}|${rel}|${fileHash}|${nowMs(o.now)}|${attempt}`, 10)}`;
      if (!existsSync(join(project, TASKS_DIR, task.taskId, ARTIFACTS_DIR, `${candidate}.json`))) artifactId = candidate;
    }
    if (!artifactId) throw new AutoEditError('artifact-id-exhausted', 'could not allocate a unique artifact id', { exitCode: 1 });
  }

  /** @type {Record<string, any>} */
  let htmlRel = null;
  let htmlHash = null;
  const isHtmlKind = ['project', 'html', 'film', 'editable'].includes(kind) || /\.html?$/i.test(rel);
  if (isHtmlKind) {
    const text = readFileSync(abs, 'utf8');
    htmlHash = `sha256:${sha256HexText(text)}`;
    const htmlAbs = await safeTaskRel(project, task.taskId, `${ARTIFACTS_DIR}/${artifactId}.html`);
    await mkdir(dirname(htmlAbs), { recursive: true });
    await writeAtomic(htmlAbs, text);
    htmlRel = `${TASKS_DIR}/${task.taskId}/${ARTIFACTS_DIR}/${artifactId}.html`;
  }

  const at = isoNow(nowMs(o.now));
  /** @type {Record<string, any>} */
  const record = {
    schema: TASK_ARTIFACT_SCHEMA,
    artifactId,
    taskId: task.taskId,
    taskRev: task.taskRev,
    kind,
    path: rel,
    fileHash,
    size: st.size,
    filmHash,
    filmRev: filmRevOf(filmHash),
    depsHash,
    depsStatus,
    ...(depsRefs ? { deps: depsRefs } : {}),
    dependencies,
    renderSettings: o.renderSettings ?? null,
    checks,
    ...(o.sourceTarget !== undefined ? { sourceTarget: o.sourceTarget } : {}),
    ...(o.template !== undefined ? { template: String(o.template) } : {}),
    ...(o.note !== undefined ? { note: String(o.note) } : {}),
    ...(htmlRel ? { html: htmlRel, htmlHash } : {}),
    createdAt: at,
  };
  const jsonAbs = await safeTaskRel(project, task.taskId, `${ARTIFACTS_DIR}/${artifactId}.json`);
  await writeJsonAt(jsonAbs, record);
  return { ...record, path: rel };
}

/** @param {number | Date | undefined} now */
function nowMs(now) {
  if (now instanceof Date) return now.getTime();
  return typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
}

/** @param {string} text */
function sha256HexText(text) {
  return sha256Hex(text);
}

/**
 * Re-verify an artifact on disk: re-hash its file, re-check dependencies and compare its filmHash with the current
 * film. Read-only; never mutates the artifact record or the file. `artifactIdOrOptions` may be an id (with
 * `{ taskId }` as the third argument) or `{ artifactId, taskId }`. Throws `path-denied` if the recorded path is
 * an escape, and `target-missing` when the artifact record does not exist.
 *
 * @param {string} root
 * @param {string | { artifactId?: string, id?: string, taskId?: string | null }} artifactIdOrOptions
 * @param {{ taskId?: string | null, now?: number | Date }} [maybeOptions]
 */
export async function recheckArtifact(root, artifactIdOrOptions, maybeOptions = {}) {
  const project = resolve(root);
  let artifactId;
  let taskId = null;
  let now;
  if (typeof artifactIdOrOptions === 'string') {
    artifactId = artifactIdOrOptions;
    taskId = maybeOptions?.taskId ?? null;
    now = maybeOptions?.now;
  } else if (isRecord(artifactIdOrOptions)) {
    artifactId = artifactIdOrOptions.artifactId ?? artifactIdOrOptions.id;
    taskId = artifactIdOrOptions.taskId ?? null;
    now = artifactIdOrOptions.now ?? maybeOptions?.now;
  }
  if (!isId(artifactId)) throw argError(`bad artifactId: ${JSON.stringify(artifactId ?? null)}`, 'artifactId', artifactId ?? null);
  const hit = artifactFiles(project, { id: /** @type {string} */ (artifactId), taskId });
  const { task } = await readTask(project, hit.taskId);
  const art = { ...hit.record, artifactId: hit.id };
  const current = await currentFilmState(project);
  const integrityReasons = await artifactReasons(project, task, art, { checkCurrent: false, throwDenied: true });
  const filmReasons = art.filmHash && current.filmHash && art.filmHash !== current.filmHash
    ? [{ code: 'stale', cause: 'film-changed', expected: art.filmHash, actual: current.filmHash, message: 'film changed after the artifact was produced' }]
    : (!art.filmHash ? [{ code: 'unknown', cause: 'film-unverified', message: 'artifact has no filmHash' }] : []);
  const staleReasons = [...integrityReasons, ...filmReasons];
  return {
    schema: TASK_REVIEW_SCHEMA,
    kind: 'artifact-recheck',
    taskId: hit.taskId,
    artifactId: hit.id,
    path: art.path ?? null,
    artifactKind: art.kind ?? null,
    filmHash: art.filmHash ?? null,
    filmRev: art.filmHash ? filmRevOf(art.filmHash) : null,
    fileHash: art.fileHash ?? null,
    currentFilmHash: current.filmHash,
    currentFilmRev: current.filmRev,
    staleReasons,
    fresh: staleReasons.length === 0,
    checkedAt: isoNow(nowMs(now)),
    artifact: art,
  };
}

/* ── normalization helpers ─────────────────────────────────────────────────── */

/** @param {any} raw @param {string} [where] */
function normalizeProvided(raw, where = 'provided') {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw argError(`${where} must be an array of { ref, modality }`, where, raw);
  return raw.map((p, i) => {
    if (typeof p === 'string') {
      if (!p.trim()) throw argError(`${where}[${i}] must not be empty`, `${where}[${i}]`, p);
      return { ref: p.trim(), modality: 'file' };
    }
    if (!isRecord(p) || typeof p.ref !== 'string' || !p.ref.trim()) throw argError(`${where}[${i}] needs a non-empty ref`, `${where}[${i}]`, p ?? null);
    const modality = typeof p.modality === 'string' && p.modality.trim() ? p.modality.trim() : 'file';
    return { ref: p.ref.trim(), modality };
  });
}

/** @param {{ ref: string, modality: string }[]} provided */
function channelsOf(provided) {
  const has = (/** @type {string[]} */ names) => provided.some((p) => names.includes(p.modality.toLowerCase()));
  return {
    text: true,
    image: has(['image', 'sheet', 'screenshot', 'frame', 'video']),
    audio: has(['audio', 'sound', 'music', 'video']),
    video: has(['video']),
  };
}

/** @param {any} raw @param {string} [where] @param {string} [byDefault] */
function normalizeChecks(raw, where = 'checks', byDefault = 'host') {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw argError(`${where} must be an array`, where, raw);
  const seen = new Set();
  return raw.map((c, i) => {
    if (!isRecord(c) || typeof c.id !== 'string' || !c.id.trim()) throw argError(`${where}[${i}] needs a non-empty id`, `${where}[${i}]`, c ?? null);
    const id = c.id.trim();
    if (seen.has(id)) throw argError(`duplicate check id "${id}"`, `${where}[${i}].id`, id);
    seen.add(id);
    if (!CHECK_STATES.has(c.state)) throw argError(`${where}[${i}].state must be pass, fail, unknown, skip or unreviewed`, `${where}[${i}].state`, c.state);
    /** @type {Record<string, any>} */
    const out = { id, state: c.state, by: typeof c.by === 'string' && c.by ? c.by : byDefault };
    if (Array.isArray(c.refs)) out.refs = c.refs.map((r) => String(r));
    else if (typeof c.ref === 'string' && c.ref) out.refs = [c.ref];
    const reason = typeof c.reason === 'string' && c.reason ? c.reason : typeof c.message === 'string' && c.message ? c.message : null;
    if (reason) out.reason = reason;
    if (c.required === false) out.required = false;
    if (c.data !== undefined) out.data = c.data;
    return out;
  });
}

/** @param {any} raw @param {string} [where] */
function normalizeDeps(raw, where = 'deps') {
  if (raw == null) return null;
  if (!Array.isArray(raw)) throw argError(`${where} must be an array of { path, role? }`, where, raw);
  return raw.map((d, i) => {
    if (typeof d === 'string') {
      if (!d.trim()) throw argError(`${where}[${i}] must not be empty`, `${where}[${i}]`, d);
      return { path: normRel(d.trim()) };
    }
    if (!isRecord(d) || typeof d.path !== 'string' || !d.path.trim()) throw argError(`${where}[${i}] needs a path`, `${where}[${i}]`, d ?? null);
    return { path: normRel(d.path.trim()), ...(typeof d.role === 'string' && d.role ? { role: d.role } : {}) };
  });
}

/** @param {any} scope @param {any} timelineRange @param {any} taskScope */
function resolveReviewScope(scope, timelineRange, taskScope) {
  if (timelineRange != null) {
    let range;
    try { range = parseRange(timelineRange, 'timelineRange'); }
    catch (e) {
      const err = asAutoEditError(e);
      throw new AutoEditError('invalid-range', err.message, { where: 'timelineRange', expected: 'from:to', actual: timelineRange, exitCode: 2 });
    }
    return { axis: 'timeline', range };
  }
  if (scope != null) return normalizeScope(scope);
  if (isRecord(taskScope) && typeof taskScope.axis === 'string') {
    /** @type {Record<string, any>} */
    const out = { axis: taskScope.axis };
    if (Array.isArray(taskScope.range)) out.range = [Number(taskScope.range[0]), Number(taskScope.range[1])];
    if (Array.isArray(taskScope.clips)) out.clips = taskScope.clips.map(String);
    return out;
  }
  return { axis: 'project' };
}

/** Standard error code for a legacy SPEC-027 done status (SPEC-031 §7.3 mapping table). */
export function mapLegacyReviewStatus(status) {
  switch (String(status ?? '')) {
    case 'not-reviewed':
    case 'no-render':
      return 'pending';
    case 'stale':
      return 'stale';
    case 'failing':
      return 'needs-revision';
    case 'needs-signoff':
      return 'blocked';
    case 'done':
    case 'done-with-waivers':
      return 'ready';
    case 'delivered':
      return 'delivered';
    default:
      return 'pending';
  }
}

/* ── review records ─────────────────────────────────────────────────────────── */

/** @param {any} parsed @param {any} view */
function targetDescOf(parsed, view) {
  if (parsed.kind === 'main') return { kind: 'main', filmHash: view.filmHash, filmRev: view.filmRev };
  return { kind: parsed.kind, id: parsed.id, filmHash: view.filmHash, filmRev: view.filmRev };
}

/** @param {any} parsed */
function targetKeyOf(parsed) {
  return parsed.kind === 'main' ? 'main' : `${parsed.kind}:${parsed.id}`;
}

/** @param {any} target */
function targetKeyOfDesc(target) {
  if (!isRecord(target)) return 'main';
  return target.kind === 'main' || !target.kind ? 'main' : `${target.kind}:${target.id ?? ''}`;
}

/** @param {string} root @param {string} taskId @param {string} reviewId */
async function readReviewRecord(root, taskId, reviewId) {
  if (!isId(reviewId)) throw argError(`bad reviewId: ${JSON.stringify(reviewId ?? null)}`, 'reviewId', reviewId ?? null);
  const file = join(root, TASKS_DIR, taskId, REVIEWS_DIR, `${reviewId}.json`);
  let text;
  try { text = await readFile(file, 'utf8'); }
  catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') throw new AutoEditError('review-missing', `review ${reviewId} was not found in task ${taskId}`, { where: reviewId, actual: reviewId, exitCode: 2 });
    throw asAutoEditError(e);
  }
  let rec;
  try { rec = JSON.parse(text); }
  catch { throw new AutoEditError('review-corrupt', `review ${reviewId} is not valid JSON`, { where: reviewId, exitCode: 1 }); }
  if (!isRecord(rec) || rec.reviewId !== reviewId || rec.taskId !== taskId) {
    throw new AutoEditError('review-corrupt', `review ${reviewId} does not match task ${taskId}`, { where: reviewId, exitCode: 1 });
  }
  return rec;
}

/** @param {string} root @param {string} taskId @param {string} reviewId */
async function readAssessmentEvents(root, taskId, reviewId) {
  const dir = join(root, TASKS_DIR, taskId, REVIEWS_DIR, reviewId, ASSESSMENTS_DIR);
  const names = await listJsonNames(dir);
  /** @type {any[]} */
  const out = [];
  for (const name of names) {
    const ev = await readJsonFile(join(dir, `${name}.json`), null);
    if (!isRecord(ev)) continue;
    out.push({ ...ev, eventId: typeof ev.eventId === 'string' && ev.eventId ? ev.eventId : name });
  }
  out.sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')) || String(a.eventId).localeCompare(String(b.eventId)));
  return out;
}

/**
 * Read one task review with its appended assessments merged in (read-only). `reviewId` alone scans every task
 * folder; with `taskId` only that task is checked. The stored `reviews/<reviewId>.json` is never modified.
 * @param {string} root
 * @param {{ taskId?: string | null, reviewId: string }} options
 */
export async function readTaskReview(root, options = /** @type {any} */ ({})) {
  const project = resolve(root);
  const o = isRecord(options) ? options : {};
  const reviewId = o.reviewId;
  if (!isId(reviewId)) throw argError(`bad reviewId: ${JSON.stringify(reviewId ?? null)}`, 'reviewId', reviewId ?? null);
  let taskId = o.taskId != null ? String(o.taskId) : null;
  if (taskId == null) {
    const dirRoot = join(project, TASKS_DIR);
    /** @type {string[]} */
    const matches = [];
    let tasks = [];
    try { tasks = (await readdir(dirRoot, { withFileTypes: true })).filter((e) => e.isDirectory() && isTaskId(e.name)).map((e) => e.name); } catch { /* none */ }
    for (const t of tasks) {
      if (existsSync(join(dirRoot, t, REVIEWS_DIR, `${reviewId}.json`))) matches.push(t);
    }
    if (!matches.length) throw new AutoEditError('review-missing', `review ${reviewId} was not found`, { where: reviewId, actual: reviewId, exitCode: 2 });
    if (matches.length > 1) throw new AutoEditError('review-ambiguous', `review ${reviewId} exists in more than one task; pass taskId`, { where: reviewId, expected: 'one task', actual: matches, exitCode: 2, data: { matches } });
    taskId = matches[0];
  }
  if (!isTaskId(taskId)) throw argError(`bad taskId: ${JSON.stringify(taskId)}`, 'taskId', taskId);
  const review = await readReviewRecord(project, taskId, reviewId);
  const assessments = await readAssessmentEvents(project, taskId, reviewId);
  const file = join(project, TASKS_DIR, taskId, REVIEWS_DIR, `${reviewId}.json`);
  return { ...review, assessments, path: relPosix(project, file) };
}

/**
 * Run one task review round: bind an immutable measurement record to the resolved target, task revision, scope,
 * provided material, dependency summary and check records, and write `reviews/<reviewId>.json`. Never runs
 * render, never edits film.html, task.json or `.film/review.json`. Subjective items stay `unreviewed` unless an
 * assessment says otherwise; missing image/audio channels are reported in `channels`.
 *
 * @param {string} root
 * @param {{ taskId: string, target?: any, timelineRange?: any, scope?: any, provided?: any[], deps?: any[] | null, checks?: any[], assess?: any, assessment?: any, input?: any, reviewId?: string, actor?: string, policyRev?: string | number | null, note?: string, now?: number | Date }} options
 */
export async function runTaskReview(root, options = /** @type {any} */ ({})) {
  const project = resolve(root);
  if (!isRecord(options)) throw argError('runTaskReview options must be an object');
  const o = options;
  const { task } = await readTask(project, o.taskId);
  const taskId = task.taskId;
  const targetSpec = o.target === undefined || o.target === null ? 'main' : o.target;
  const parsed = parseTarget(targetSpec, { taskId });
  const view = targetView(project, parsed, { taskId });
  const scope = resolveReviewScope(o.scope, o.timelineRange, task.scope);
  const provided = normalizeProvided(o.provided);
  const channels = channelsOf(provided);
  const actor = typeof o.actor === 'string' && o.actor.trim() ? o.actor.trim() : 'agent';
  const now = nowMs(o.now);
  const createdAt = isoNow(now);

  /** @type {any[]} */
  const checks = [];
  /** @type {Record<string, any>} */
  const targetEvidence = { filmHash: view.filmHash, filmRev: view.filmRev, source: view.origin.kind };
  if (view.origin.fallback) targetEvidence.fallback = view.origin.fallback;
  if (view.origin.path) targetEvidence.path = view.origin.path;
  checks.push({ id: 'target-resolved', state: 'pass', by: 'host', refs: [targetKeyOf(parsed)], data: targetEvidence });

  const parsedFilm = readFilmFile(view.filmText);
  checks.push({
    id: 'film-parse', state: parsedFilm.problems.length ? 'fail' : 'pass', by: 'host',
    ...(parsedFilm.problems.length ? { reason: 'film-invalid', refs: parsedFilm.problems.slice(0, 20) } : { data: { stage: parsedFilm.doc?.stage ?? null, tracks: parsedFilm.doc?.tracks?.length ?? 0 } }),
  });

  if (parsed.kind === 'candidate') {
    let state = 'unknown';
    let reason = null;
    let candidateState = null;
    try {
      const { getCandidate } = await import('./trials.mjs');
      const cand = await getCandidate(project, parsed.id, { taskId, trialId: parsed.trialId ?? undefined });
      candidateState = cand?.state ?? 'unknown';
      if (['proposed', 'committing', 'committed'].includes(candidateState)) state = 'pass';
      else { state = 'fail'; reason = `candidate-${candidateState}`; }
    } catch (e) {
      const err = asAutoEditError(e);
      reason = err.code ?? 'candidate-state-unavailable';
    }
    checks.push({ id: 'candidate-state', state, by: 'host', ...(reason ? { reason } : {}), ...(candidateState ? { data: { state: candidateState } } : {}) });
  }

  if (parsed.kind === 'artifact') {
    let art = null;
    try {
      const hit = artifactFiles(project, { id: parsed.id, taskId });
      art = { ...hit.record, artifactId: hit.id };
    } catch { /* targetView already resolved the artifact; a missing record is reported below */ }
    if (art) {
      const reasons = await artifactReasons(project, task, art, { checkCurrent: false, expectedFilmHash: view.filmHash });
      checks.push({
        id: 'artifact-integrity', state: reasons.length ? 'fail' : 'pass', by: 'host', refs: [`artifact:${parsed.id}`],
        ...(reasons.length ? { reason: reasons[0].cause ?? reasons[0].code, data: { reasons } } : { data: { artifactId: parsed.id, fileHash: art.fileHash ?? null, filmHash: art.filmHash ?? null } }),
      });
    } else {
      checks.push({ id: 'artifact-integrity', state: 'unknown', by: 'host', reason: 'artifact-record-missing' });
    }
  }

  checks.push({ id: 'scope', state: 'pass', by: 'host', data: { scope } });

  const depsRefs = normalizeDeps(o.deps);
  let depsSummary = { depsHash: null, depsStatus: 'unverified', dependencies: [] };
  if (depsRefs != null) {
    depsSummary = await dependencySummary(project, depsRefs);
    checks.push({
      id: 'dependencies', state: depsSummary.depsStatus === 'complete' ? 'pass' : 'unknown', by: 'host',
      ...(depsSummary.depsStatus !== 'complete' ? { reason: 'dependency-unverified' } : {}),
      data: { depsHash: depsSummary.depsHash, depsStatus: depsSummary.depsStatus },
    });
  }

  const extraChecks = normalizeChecks(o.checks, 'checks', 'host');
  const existingCheckIds = new Set(checks.map((c) => c.id));
  for (const c of extraChecks) {
    if (existingCheckIds.has(c.id)) throw argError(`check id "${c.id}" is already recorded by the host`, 'checks', c.id);
    checks.push(c);
  }

  const reviewsDir = join(project, TASKS_DIR, taskId, REVIEWS_DIR);
  let reviewId = o.reviewId;
  if (reviewId != null) {
    if (!isId(String(reviewId))) throw argError(`bad reviewId: ${JSON.stringify(reviewId)}`, 'reviewId', reviewId);
    reviewId = String(reviewId);
    if (existsSync(join(reviewsDir, `${reviewId}.json`))) {
      throw new AutoEditError('review-id-exists', `review ${reviewId} already exists; review records are immutable`, { where: 'reviewId', actual: reviewId, exitCode: 1 });
    }
  } else {
    for (let attempt = 0; attempt < 64 && !reviewId; attempt += 1) {
      const candidate = `rv${shortId(`${taskId}|${targetKeyOf(parsed)}|${view.filmHash}|${createdAt}|${attempt}`, 8)}`;
      if (!existsSync(join(reviewsDir, `${candidate}.json`))) reviewId = candidate;
    }
    if (!reviewId) throw new AutoEditError('review-id-exhausted', 'could not allocate a unique review id', { exitCode: 1 });
  }

  const evidence = [...new Set(checks.flatMap((c) => (Array.isArray(c.refs) ? c.refs : [])).map(String))];
  /** @type {Record<string, any>} */
  const record = {
    schema: TASK_REVIEW_SCHEMA,
    reviewId,
    taskId,
    taskRev: task.taskRev,
    target: targetDescOf(parsed, view),
    scope,
    provided,
    channels,
    checks,
    assessments: [],
    delivery: 'pending',
    createdAt,
    policyRev: o.policyRev ?? (isRecord(task.authorization) ? task.authorization.policyRev ?? null : null),
    depsHash: depsSummary.depsHash,
    depsStatus: depsSummary.depsStatus,
    ...(depsRefs != null ? { deps: depsRefs } : {}),
    dependencies: depsSummary.dependencies,
    method: { name: 'openfilm.task-review', version: 1 },
    actor,
    ...(o.note != null ? { note: String(o.note) } : {}),
    evidence,
  };
  const abs = await safeTaskRel(project, taskId, `${REVIEWS_DIR}/${reviewId}.json`);
  await writeJsonAt(abs, record);
  return record;
}

/** @param {any} v */
function canonicalAssessmentBody(v) {
  const { at: _at, deduplicated: _deduplicated, ...rest } = isRecord(v) ? v : {};
  return hashCanonical(rest);
}

/** @param {any} input @param {number} i */
function normalizeAssessmentInput(input, i) {
  const where = `input[${i}]`;
  if (!isRecord(input)) throw argError(`${where} must be an object`, where, input ?? null);
  if (typeof input.question !== 'string' || !input.question.trim()) throw argError(`${where}.question must be a non-empty string`, `${where}.question`, input.question ?? null);
  const byRaw = input.by == null ? 'agent' : String(input.by).trim().toLowerCase();
  if (!['agent', 'human', 'person', 'host'].includes(byRaw)) throw argError(`${where}.by must be agent, human or host`, `${where}.by`, input.by);
  const by = byRaw === 'person' ? 'human' : byRaw;
  const answer = input.answer == null ? null : typeof input.answer === 'string' ? input.answer : String(input.answer);
  const state = input.state == null ? null : String(input.state).trim();
  if (state != null && !ASSESSMENT_STATES.has(state)) throw argError(`${where}.state must be pass, fail, unknown, unreviewed or partial`, `${where}.state`, input.state);
  const reason = input.reason == null ? null : String(input.reason);
  if ((answer == null || !answer.trim()) && state == null) throw argError(`${where} needs an answer or a state`, where, input);
  const refs = Array.isArray(input.refs) ? input.refs.map(String) : typeof input.ref === 'string' ? [input.ref] : [];
  let window = null;
  if (input.window != null) {
    try { window = parseRange(input.window, `${where}.window`); }
    catch { throw argError(`${where}.window must be "from:to" or [from, to]`, `${where}.window`, input.window); }
  }
  let eventId = input.eventId ?? input.id ?? null;
  if (eventId != null && !isId(String(eventId))) throw argError(`${where}.eventId is not a valid id`, `${where}.eventId`, eventId);
  return {
    by, question: input.question.trim(), refs, answer, state, reason, window,
    eventId: eventId == null ? null : String(eventId),
    basis: typeof input.basis === 'string' && input.basis ? input.basis : null,
    blocking: input.blocking === true,
    scope: isRecord(input.scope) ? input.scope : null,
  };
}

/**
 * Append assessment events to `reviews/<reviewId>/assessments/<eventId>.json`; never touches the immutable review
 * record. An explicit `eventId` that already exists with the same content is idempotent; with different content
 * it throws `assessment-id-conflict`. Each event records the basis, references, coverage window and target identity.
 *
 * @param {string} root
 * @param {{ taskId: string, reviewId: string, input: any, actor?: string, now?: number | Date }} options
 */
export async function assessTaskReview(root, options = /** @type {any} */ ({})) {
  const project = resolve(root);
  if (!isRecord(options)) throw argError('assessTaskReview options must be an object');
  const o = options;
  if (typeof o.reviewId !== 'string' || !o.reviewId) throw argError('assessTaskReview needs reviewId', 'reviewId', o.reviewId ?? null);
  const { task } = await readTask(project, o.taskId);
  const taskId = task.taskId;
  const review = await readReviewRecord(project, taskId, o.reviewId);
  if (o.input == null || typeof o.input !== 'object') throw argError('assessTaskReview needs an input object or array', 'input', o.input ?? null);
  let rawInputs;
  if (Array.isArray(o.input)) rawInputs = o.input;
  else if (Array.isArray(o.input.assessments)) rawInputs = o.input.assessments;
  else rawInputs = [o.input];
  if (!rawInputs.length) throw argError('assessment input has no events', 'input', o.input);
  const normalized = rawInputs.map((item, i) => normalizeAssessmentInput(item, i));
  const now = nowMs(o.now);
  const at = isoNow(now);
  const events = await readAssessmentEvents(project, taskId, review.reviewId);
  /** @type {Map<string, any>} */
  const byId = new Map(events.map((e) => [e.eventId, e]));
  const dir = join(project, TASKS_DIR, taskId, REVIEWS_DIR, review.reviewId, ASSESSMENTS_DIR);
  /** @type {any[]} */
  const written = [];
  let deduplicated = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    const n = normalized[i];
    let eventId = n.eventId;
    if (!eventId) {
      for (let attempt = 0; attempt < 64 && !eventId; attempt += 1) {
        const candidate = `ev${shortId(`${taskId}|${review.reviewId}|${i}|${n.question}|${n.answer ?? n.state ?? ''}|${at}|${attempt}`, 10)}`;
        if (!byId.has(candidate) && !existsSync(join(dir, `${candidate}.json`))) eventId = candidate;
      }
      if (!eventId) throw new AutoEditError('event-id-exhausted', 'could not allocate a unique assessment event id', { exitCode: 1 });
    }
    /** @type {Record<string, any>} */
    const payload = {
      schema: TASK_ASSESSMENT_SCHEMA,
      eventId,
      taskId,
      reviewId: review.reviewId,
      taskRev: task.taskRev,
      filmHash: review.target?.filmHash ?? null,
      target: review.target ?? null,
      by: n.by,
      question: n.question,
      refs: n.refs,
      ...(n.answer != null ? { answer: n.answer } : {}),
      ...(n.state != null ? { state: n.state } : {}),
      ...(n.reason != null ? { reason: n.reason } : {}),
      ...(n.basis ? { basis: n.basis } : {}),
      ...(n.blocking ? { blocking: true } : {}),
      coverage: { scope: n.scope ?? review.scope ?? null, ...(n.window ? { window: n.window } : {}) },
      ...(n.window ? { window: n.window } : {}),
      at,
      actor: typeof o.actor === 'string' && o.actor.trim() ? o.actor.trim() : n.by,
    };
    const fileRel = `${REVIEWS_DIR}/${review.reviewId}/${ASSESSMENTS_DIR}/${eventId}.json`;
    const abs = await safeTaskRel(project, taskId, fileRel);
    const existing = byId.get(eventId) ?? (existsSync(abs) ? await readJsonFile(abs, null) : null);
    if (existing) {
      if (canonicalAssessmentBody(existing) !== canonicalAssessmentBody(payload)) {
        throw new AutoEditError('assessment-id-conflict', `assessment ${eventId} already exists with different content`, { where: 'eventId', actual: eventId, exitCode: 1 });
      }
      deduplicated += 1;
      written.push({ ...existing, eventId, deduplicated: true });
      continue;
    }
    await writeJsonAt(abs, payload);
    byId.set(eventId, payload);
    written.push(payload);
  }
  const all = [...byId.values()].sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')) || String(a.eventId).localeCompare(String(b.eventId)));
  return {
    schema: TASK_REVIEW_SCHEMA,
    taskId,
    reviewId: review.reviewId,
    taskRev: task.taskRev,
    filmHash: review.target?.filmHash ?? null,
    eventIds: written.map((w) => w.eventId),
    events: written,
    written: written.filter((w) => !w.deduplicated).length,
    deduplicated,
    assessment: written.length === 1 ? written[0] : null,
    assessments: all,
    review: { ...review, assessments: all },
  };
}

/* ── requirement verification ──────────────────────────────────────────────── */

/** @param {any} req */
function durationBounds(req) {
  const src = isRecord(req.expected) ? req.expected : req;
  const boundsRaw = src.bounds ?? src.range ?? null;
  if (Array.isArray(boundsRaw) && boundsRaw.length === 2 && Number.isFinite(Number(boundsRaw[0])) && Number.isFinite(Number(boundsRaw[1]))) {
    const min = Number(boundsRaw[0]);
    const max = Number(boundsRaw[1]);
    if (max >= min) return { min, max };
  }
  if (src.min != null && src.max != null && Number.isFinite(Number(src.min)) && Number.isFinite(Number(src.max))) {
    const min = Number(src.min);
    const max = Number(src.max);
    if (max >= min) return { min, max };
  }
  const value = Number(src.seconds ?? src.duration ?? src.value ?? src.target ?? NaN);
  if (!Number.isFinite(value)) return null;
  let tolerance = src.tolerance ?? src.toleranceSec ?? src.epsilon ?? req.tolerance ?? req.toleranceSec ?? null;
  if (tolerance == null) tolerance = 0.1;
  tolerance = Number(tolerance);
  if (!Number.isFinite(tolerance) || tolerance < 0) return null;
  return { target: value, tolerance, min: roundSec(value - tolerance, 6), max: roundSec(value + tolerance, 6) };
}

/** @param {any} req */
function sizeOf(req) {
  const src = isRecord(req.expected) ? req.expected : req;
  let width = Number(src.width ?? req.width);
  let height = Number(src.height ?? req.height);
  const value = src.size ?? req.size ?? src.value ?? req.value ?? src.expected ?? req.expected;
  if ((!Number.isFinite(width) || !Number.isFinite(height)) && Array.isArray(value) && value.length === 2) {
    width = Number(value[0]);
    height = Number(value[1]);
  }
  if ((!Number.isFinite(width) || !Number.isFinite(height)) && typeof value === 'string') {
    const match = /^(\d+)\s*[x×:]\s*(\d+)$/i.exec(value.trim());
    if (match) { width = Number(match[1]); height = Number(match[2]); }
  }
  return Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0 ? { width, height } : null;
}

/**
 * Picture clips are only provably visible when neither a class nor arbitrary CSS can hide them. A film does not
 * execute style sheets here, so any class or non-custom style declaration leaves visibility unknown.
 * @param {any} raw
 * @param {unknown} kind
 */
function clipCssVisibility(raw, kind) {
  if (!['video', 'still', 'page'].includes(String(kind))) return 'visible';
  if (!isRecord(raw)) return 'unknown';
  if (typeof raw.class === 'string' && raw.class.trim()) return 'unknown';
  const style = typeof raw.style === 'string' ? raw.style.trim() : '';
  if (style) {
    for (const part of style.split(';')) {
      const text = part.trim();
      if (!text) continue;
      const colon = text.indexOf(':');
      if (colon <= 0) return 'unknown';
      const prop = text.slice(0, colon).trim().toLowerCase();
      if (!prop.startsWith('--')) return 'unknown';
    }
  }
  return 'visible';
}

/** @param {unknown} value @returns {{ range: [number, number] } | { point: number } | { invalid: true } | null} */
function parseFilmWindowValue(value) {
  if (value == null) return null;
  const num = (/** @type {unknown} */ v) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN);
  if (Array.isArray(value) && value.length === 2) {
    const a = num(value[0]);
    const b = num(value[1]);
    if (Number.isFinite(a) && Number.isFinite(b) && a >= 0 && b > a) return { range: [a, b] };
    return { invalid: true };
  }
  if (typeof value === 'number' || typeof value === 'string') {
    if (typeof value === 'string') {
      const text = value.trim();
      const m = /^([+-]?(?:\d+\.?\d*|\.\d+))\s*:\s*([+-]?(?:\d+\.?\d*|\.\d+))$/.exec(text);
      if (m) {
        const a = Number(m[1]);
        const b = Number(m[2]);
        return a >= 0 && b > a ? { range: [a, b] } : { invalid: true };
      }
    }
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? { point: n } : { invalid: true };
  }
  if (isRecord(value)) {
    for (const key of ['timeline', 'timelineRange', 'filmRange', 'filmTimeRange', 'filmWindow', 'timelineWindow', 'timeWindow', 'range', 'window']) {
      if (value[key] !== undefined) {
        const nested = parseFilmWindowValue(value[key]);
        if (nested) return nested;
      }
    }
    const a = num(value.from ?? value.start ?? value.t0);
    const b = num(value.to ?? value.end ?? value.t1);
    if (Number.isFinite(a) && Number.isFinite(b)) return a >= 0 && b > a ? { range: [a, b] } : { invalid: true };
    const length = num(value.duration ?? value.length ?? value.span);
    if (Number.isFinite(a) && a >= 0 && Number.isFinite(length) && length > 0) return { range: [a, a + length] };
    const point = num(value.at ?? value.time ?? value.point ?? value.startAt ?? value.filmAt);
    if (Number.isFinite(point) && point >= 0) return { point };
  }
  return { invalid: true };
}

/** Optional film position / time window of a required range requirement. @param {any} req */
function filmWindowOf(req) {
  for (const src of [req, isRecord(req.expected) ? req.expected : null]) {
    if (!isRecord(src)) continue;
    for (const key of ['timelineRange', 'filmRange', 'filmTimeRange', 'timelineWindow', 'filmWindow', 'filmTime', 'timeWindow', 'timeline', 'window', 'targetRange', 'targetWindow', 'targetTime', 'filmPosition', 'positionInFilm', 'requiredPosition', 'position', 'filmAt', 'at', 'filmStart', 'timelineStart', 'startAt']) {
      if (src[key] !== undefined) return { key, ...parseFilmWindowValue(src[key]) };
    }
  }
  return null;
}

/** Optional minimum required duration for a required range requirement. @param {any} req */
function minDurationOf(req) {
  for (const src of [req, isRecord(req.expected) ? req.expected : null]) {
    if (!isRecord(src)) continue;
    for (const key of ['minDuration', 'minDurationSec', 'minSeconds', 'minimumDuration', 'minimumSec', 'atLeast', 'durationMin', 'minSec', 'requiredDuration', 'durationSeconds', 'minLength', 'lengthMin']) {
      if (src[key] !== undefined) {
        let value = src[key];
        if (isRecord(value)) value = value.min ?? value.atLeast ?? value.gte ?? value.seconds ?? value.value;
        const n = Number(value);
        return Number.isFinite(n) && n >= 0 ? { min: n } : { invalid: true };
      }
    }
    for (const key of ['duration', 'seconds']) {
      if (src[key] === undefined) continue;
      let raw = src[key];
      if (Array.isArray(raw) && raw.length === 2) raw = raw[0];
      else if (isRecord(raw)) raw = raw.min ?? raw.atLeast ?? raw.gte ?? raw.from;
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 ? { min: n } : { invalid: true };
    }
  }
  return null;
}

/** Optional explicit ordering constraints of a required range requirement. @param {any} req */
function orderConstraintsOf(req) {
  /** @type {{ relation: 'before'|'after'|'sequence', value: any }[]} */
  const out = [];
  for (const src of [req, isRecord(req.expected) ? req.expected : null]) {
    if (!isRecord(src)) continue;
    for (const key of ['before', 'beforeSource', 'beforeRef', 'orderBefore', 'precedes', 'preceding', 'followedBy', 'mustPrecede', 'mustComeBefore']) if (src[key] != null) out.push({ relation: 'before', value: src[key] });
    for (const key of ['after', 'afterSource', 'afterRef', 'orderAfter', 'follows', 'following', 'precededBy', 'mustFollow', 'mustComeAfter']) if (src[key] != null) out.push({ relation: 'after', value: src[key] });
    if (Array.isArray(src.order)) out.push({ relation: 'sequence', value: src.order });
    else if (Array.isArray(src.sequence)) out.push({ relation: 'sequence', value: src.sequence });
    else if (isRecord(src.order)) {
      if (src.order.before != null) out.push({ relation: 'before', value: src.order.before });
      if (src.order.after != null) out.push({ relation: 'after', value: src.order.after });
      if (Array.isArray(src.order.sequence)) out.push({ relation: 'sequence', value: src.order.sequence });
    }
  }
  return out;
}

/**
 * Evaluate the task's explicit requirements against a target (SPEC-031 §7.3, §9.2 E2/T20). Verification is
 * conservative: when identity, provenance, a query or a measurement is incomplete the state is `unverified`
 * (never `pass`). Duration and resolution are measured from an actual registered artifact file with ffprobe
 * (`format.duration`, `v:0` width/height), never from timeline declarations. Range requirements use the complete
 * `uses` query with content copies and provable derivations; required ranges must be fully covered by visible
 * picture clips, excluded ranges and forbidden roles must have zero intersection. `preserve-audio` fails if the
 * mapped audio is muted; `preserve-file` fails on a hash mismatch; `role` is prohibited in film unless allowed.
 *
 * States: `pass`, `fail`, `stale`, `missing`, `unverified`, `unknown`.
 * @param {string} root
 * @param {{ taskId: string, target?: any, now?: number | Date }} options
 */
export async function verifyRequirements(root, options = /** @type {any} */ ({})) {
  const project = resolve(root);
  if (!isRecord(options)) throw argError('verifyRequirements options must be an object');
  const o = options;
  const { task } = await readTask(project, o.taskId);
  const taskId = task.taskId;
  const targetSpec = o.target === undefined || o.target === null ? 'main' : o.target;
  const parsed = parseTarget(targetSpec, { taskId });
  const view = targetView(project, parsed, { taskId });
  const now = nowMs(o.now);
  const artifacts = await readArtifacts(project, taskId);
  /** @type {Map<string, any>} */
  const probeCache = new Map();
  /* raw clip declarations (class, style, box) for the visibility checks below */
  const parsedTargetFilm = readFilmFile(view.filmText);
  /** @type {Map<string, any>} */
  const rawClipById = new Map();
  for (const [ti, track] of (parsedTargetFilm.value?.tracks ?? parsedTargetFilm.doc?.tracks ?? []).entries()) {
    if (!track || !Array.isArray(track.clips)) continue;
    track.clips.forEach((raw, ci) => {
      if (!isRecord(raw)) return;
      const id = typeof raw.id === 'string' && raw.id ? raw.id : `t${ti}c${ci}`;
      rawClipById.set(id, raw);
    });
  }

  /** @param {any[]} rows */
  const summarizeRows = (rows) => rows.map((row) => ({
    clipId: row.clipId, track: row.track, source: row.source, timeline: row.timeline, speed: row.speed,
    visibility: row.visibility, match: row.match, ...(row.basis ? { basis: row.basis } : {}),
  }));

  /** @param {string} abs */
  const probeOf = async (abs) => {
    if (probeCache.has(abs)) return probeCache.get(abs);
    let out;
    try {
      const r = probeMedia(abs);
      out = r && typeof r === 'object' && 'error' in r ? { ok: false, error: String(r.error), code: 'probe-failed' } : { ok: true, ...r };
    } catch (e) {
      const err = asAutoEditError(e);
      out = { ok: false, error: err.message, code: err.code === 'ffprobe-missing' ? 'ffprobe-missing' : 'probe-failed' };
    }
    probeCache.set(abs, out);
    return out;
  };

  /** Resolve the actual artifact file behind a media requirement; never trusts a timeline declaration. */
  const measuredFor = async (/** @type {any} */ req) => {
    /** @type {any} */
    let art = null;
    if (typeof req.artifact === 'string' && req.artifact) {
      art = artifacts.find((a) => a.artifactId === req.artifact) ?? null;
      if (!art) return { state: 'missing', reason: 'artifact-missing', message: `artifact ${req.artifact} was not found in task ${taskId}` };
    } else if (typeof req.path === 'string' && req.path) {
      const want = normRel(req.path);
      const matches = artifacts.filter((a) => normRel(String(a.path ?? '')) === want);
      if (matches.length) art = matches[matches.length - 1];
      else if (parsed.kind === 'artifact') {
        const hit = artifacts.find((a) => a.artifactId === parsed.id);
        if (hit && normRel(String(hit.path ?? '')) === want) art = hit;
      }
      if (!art) return { state: 'unverified', reason: 'artifact-missing', message: `no registered artifact matches ${want}` };
    } else if (parsed.kind === 'artifact') {
      art = artifacts.find((a) => a.artifactId === parsed.id) ?? null;
      if (!art) return { state: 'missing', reason: 'artifact-missing', message: `artifact ${parsed.id} was not found in task ${taskId}` };
    } else {
      return { state: 'unverified', reason: 'no-artifact-target', message: 'media requirements need an artifact target or a registered artifact path' };
    }
    const reasons = await artifactReasons(project, task, art, { checkCurrent: false });
    if (reasons.length) {
      const first = reasons[0];
      return { state: first.code === 'stale' ? 'stale' : first.code === 'missing' ? 'missing' : 'unverified', reason: first.cause ?? first.code, reasons, artifactId: art.artifactId };
    }
    if (art.filmHash && view.filmHash && art.filmHash !== view.filmHash) {
      return { state: 'stale', reason: 'artifact-film-mismatch', expected: view.filmHash, actual: art.filmHash, artifactId: art.artifactId };
    }
    let abs;
    try { abs = await safeProjectPath(project, art.path, { allowMissing: false }); }
    catch (e) {
      const err = asAutoEditError(e);
      return { state: 'missing', reason: err.code === 'path-denied' ? 'path-denied' : 'artifact-missing', message: err.message, artifactId: art.artifactId };
    }
    return { artifactId: art.artifactId, art, rel: normRel(String(art.path)), abs, fileHash: art.fileHash ?? null };
  };

  const checkPreserveAudio = async (/** @type {any} */ req) => {
    const snap = await readSnapshot(project, { taskId, target: targetSpec });
    /** @type {any[]} */
    const clipMatches = [];
    if (typeof req.clip === 'string' && req.clip) {
      clipMatches.push(...snap.film.clips.filter((c) => c.id === req.clip || c.src === req.clip || normRel(String(c.src ?? '').split(/[?#]/, 1)[0]) === normRel(req.clip) || c.path === normRel(req.clip)));
    }
    let sourceRef = req.source ?? req.path ?? req.asset ?? null;
    let query = req.range != null ? parseRange(req.range, 'requirement.range') : null;
    if (!sourceRef && clipMatches.length) {
      sourceRef = clipMatches[0].path ?? normRel(String(clipMatches[0].src ?? '').split(/[?#]/, 1)[0]);
      if (!query) query = clipMatches[0].sourceRange ?? null;
      if (clipMatches.every((c) => c.muted)) {
        return { state: 'fail', reason: 'muted', message: `clip ${req.clip} is muted`, expected: 'audible', actual: 'muted', evidence: { clips: clipMatches.map((c) => ({ id: c.id, muted: c.muted, volume: c.volume, timeline: c.timeline })) } };
      }
    }
    if (typeof sourceRef !== 'string' || !sourceRef) return { state: 'unverified', reason: 'source-missing', message: 'preserve-audio needs clip, source, path or asset' };
    if (!query) return { state: 'unverified', reason: 'range-missing', message: 'preserve-audio needs a range when no clip is resolved' };
    const u = await uses(project, { sourceRef, sourceRange: query, target: targetSpec, taskId, match: 'lineage' });
    const ev = { sourceRef, sourcePath: u.sourcePath, sha256: u.sha256, query: u.query, complete: u.complete, intersections: summarizeRows(u.intersections), ...(u.limitations ? { limitations: u.limitations } : {}) };
    if (!u.complete) return { state: 'unverified', reason: 'query-incomplete', evidence: ev };
    if (!u.intersections.length) return { state: 'fail', reason: 'not-used', message: 'the required audio source range is not mapped into the target', expected: u.query, actual: { coveredSec: 0 }, evidence: ev };
    /** @type {Map<string, any>} */
    const clipById = new Map(snap.film.clips.map((c) => [c.id, c]));
    /** @type {[number, number][]} */
    const audible = [];
    let mutedOverlap = false;
    for (const row of u.intersections) {
      const clip = clipById.get(row.clipId);
      const ok = clip ? !clip.muted && (clip.volume == null || Number(clip.volume) > 0) : row.visibility !== 'hidden';
      if (ok) audible.push(/** @type {[number, number]} */ ([row.source[0], row.source[1]]));
      else mutedOverlap = true;
    }
    const uncovered = uncoveredRanges(audible, u.query);
    if (!uncovered.length) return { state: 'pass', evidence: { ...ev, audibleRanges: audible.map((r) => [roundSec(r[0]), roundSec(r[1])]) } };
    if (!audible.length || mutedOverlap) {
      return {
        state: 'fail', reason: 'muted', message: audible.length ? 'part of the required audio range is muted' : 'the mapped audio is muted',
        expected: u.query, actual: { audibleRanges: audible, uncovered }, evidence: ev,
      };
    }
    return { state: 'fail', reason: 'range-not-covered', expected: u.query, actual: { audibleRanges: audible, uncovered }, evidence: ev };
  };

  const checkPreserveFile = async (/** @type {any} */ req) => {
    const rel = typeof req.path === 'string' ? normRel(req.path) : null;
    if (!rel) return { state: 'unverified', reason: 'path-missing' };
    let abs;
    try { abs = await safeProjectPath(project, rel, { allowMissing: false }); }
    catch (e) {
      const err = asAutoEditError(e);
      return { state: 'fail', reason: err.code === 'path-denied' ? 'path-denied' : 'file-missing', where: rel, message: err.message };
    }
    const st = await statOrNull(abs);
    if (!st || !st.isFile) return { state: 'fail', reason: 'file-missing', where: rel };
    const hash = await sha256File(abs);
    const art = artifacts.filter((a) => normRel(String(a.path ?? '')) === rel).at(-1) ?? null;
    if (art) {
      const reasons = await artifactReasons(project, task, art, { checkCurrent: false });
      if (reasons.length) return { state: 'stale', reason: reasons[0].cause ?? reasons[0].code, reasons, where: rel, evidence: { artifactId: art.artifactId } };
    }
    let want = normalizeHash(req.sha256 ?? req.hash ?? req.expectedHash ?? null);
    if (!want && art && art.fileHash) want = normalizeHash(art.fileHash);
    if (!want && req.fromVersion != null) want = null;
    if (!want) {
      const snap = await readSnapshot(project, { taskId, target: targetSpec });
      const asset = (snap.manifest.assets ?? []).find((a) => normRel(String(a.path ?? '')) === rel);
      if (asset?.sha256) want = normalizeHash(asset.sha256);
      if (!want) return { state: 'unverified', reason: 'expected-hash-missing', where: rel, evidence: { fileHash: hash }, nextActions: ['bind-file'] };
    }
    if (hash !== want) return { state: 'fail', reason: 'file-changed', where: rel, expected: want, actual: hash };
    return { state: 'pass', where: rel, evidence: { fileHash: hash, ...(art ? { artifactId: art.artifactId } : {}) } };
  };

  const checkRange = async (/** @type {any} */ req, /** @type {boolean} */ excluded) => {
    const source = req.source ?? req.path ?? req.asset ?? req.clip;
    if (typeof source !== 'string' || !source) return { state: 'unverified', reason: 'source-missing' };
    let query;
    if (req.range == null) {
      if (!excluded) return { state: 'unverified', reason: 'range-missing' };
      query = /** @type {[number, number]} */ ([0, 1e9]);
    } else {
      query = parseRange(req.range, 'requirement.range');
    }
    const u = await uses(project, { sourceRef: source, sourceRange: query, target: targetSpec, taskId, match: 'lineage' });
    const ev = {
      sourceRef: source, sourcePath: u.sourcePath, sha256: u.sha256, query: u.query, complete: u.complete,
      coveredSec: u.coveredSec, match: u.match, intersections: summarizeRows(u.intersections),
      ...(u.limitations ? { limitations: u.limitations } : {}),
    };
    if (!u.sha256) return { state: 'unverified', reason: 'source-hash-unknown', evidence: ev };
    if (!u.complete) return { state: 'unverified', reason: 'query-incomplete', evidence: ev };

    const snap = await readSnapshot(project, { taskId, target: targetSpec });
    /** @type {Map<string, any>} */
    const clipById = new Map();
    for (const track of snap.tracks ?? []) {
      for (const c of track.clips ?? []) clipById.set(c.id, { ...c, trackHidden: track.hidden === true, trackMuted: track.muted === true });
    }
    for (const c of snap.film?.clips ?? []) {
      if (!clipById.has(c.id)) clipById.set(c.id, { ...c, trackHidden: c.visibility === 'hidden', trackMuted: false });
    }

    /** Assess whether one mapped row is provably seen or heard in the film. */
    const assessRow = (/** @type {any} */ row) => {
      const clip = clipById.get(row.clipId);
      if (!clip) {
        return { clipId: row.clipId, kind: null, isPicture: false, disabled: false, trackHidden: false, trackMuted: false, muted: false, css: 'unknown', visual: 'unknown', audio: 'unknown' };
      }
      const kind = String(clip.kind ?? '');
      const isPicture = ['video', 'still', 'page'].includes(kind);
      const isVideo = kind === 'video';
      const isSound = kind === 'sound';
      const disabled = clip.disabled === true;
      const trackHidden = clip.trackHidden === true || clip.visibility === 'hidden';
      const trackMuted = clip.trackMuted === true;
      const muted = clip.muted === true || trackMuted || Number(clip.volume ?? 1) <= 0;
      const css = isPicture ? clipCssVisibility(rawClipById.get(row.clipId), kind) : 'visible';
      let visual = 'n/a';
      if (isPicture) visual = disabled || trackHidden ? 'hidden' : css === 'unknown' ? 'unknown' : 'visible';
      let audio = 'n/a';
      if (isVideo || isSound) audio = disabled || trackHidden ? 'silent' : muted ? 'muted' : 'audible';
      return { clipId: row.clipId, kind, isPicture, isVideo, isSound, disabled, trackHidden, trackMuted, muted, css, visual, audio };
    };

    /** @param {ReturnType<typeof assessRow>} a */
    const appearsVisually = (a) => a.isPicture && a.visual === 'visible';
    /** @param {ReturnType<typeof assessRow>} a */
    const appearsAudibly = (a) => (a.isVideo || a.isSound) && a.audio === 'audible';
    /** @param {ReturnType<typeof assessRow>} a */
    const mayBeVisible = (a) => a.isPicture && a.visual === 'unknown';
    /** @param {ReturnType<typeof assessRow>} a @returns {'confirmed'|'blocked'|'unknown'} */
    const requiredStateOf = (a) => {
      if (a.disabled || a.trackHidden) return 'blocked';
      if (a.isSound) return a.audio === 'audible' ? 'confirmed' : 'blocked';
      if (!a.isPicture) return 'unknown';
      if (a.isVideo) {
        if (a.audio === 'muted' || a.audio === 'silent') return 'blocked';
        if (a.visual === 'unknown') return 'unknown';
        if (a.visual === 'hidden') return 'blocked';
        return a.audio === 'audible' ? 'confirmed' : 'unknown';
      }
      if (a.visual === 'hidden') return 'blocked';
      return a.visual === 'unknown' ? 'unknown' : 'confirmed';
    };

    if (excluded) {
      /** @type {any[]} */
      const violating = [];
      /** @type {any[]} */
      const unknown = [];
      /** @type {any[]} */
      const ignored = [];
      for (const row of u.intersections) {
        const a = assessRow(row);
        /* CSS/class hiding is not executed here: keep the whole appearance unknown rather than deciding either way */
        if (mayBeVisible(a)) unknown.push({ row, a });
        else if (appearsVisually(a) || appearsAudibly(a)) violating.push({ row, a });
        else ignored.push({ row, a });
      }
      if (violating.length) {
        const rows = violating.map((v) => v.row);
        return {
          state: 'fail', reason: 'forbidden-content', expected: 'zero intersection',
          actual: {
            intersections: summarizeRows(rows),
            coveredSec: roundSec(coveredSeconds(rows.map((r) => /** @type {[number, number]} */ ([r.source[0], r.source[1]])), u.query)),
            ...(unknown.length ? { unknown: summarizeRows(unknown.map((v) => v.row)) } : {}),
          },
          evidence: {
            ...ev,
            offending: summarizeRows(rows),
            appearances: violating.map((v) => ({ clipId: v.a.clipId, kind: v.a.kind, visual: v.a.visual, audio: v.a.audio, css: v.a.css })),
            ...(unknown.length ? { unknown: summarizeRows(unknown.map((v) => v.row)) } : {}),
          },
        };
      }
      if (unknown.length) {
        return {
          state: 'unverified', reason: 'visibility-unknown',
          message: 'mapped clips may be visible through CSS or classes that are not executed here',
          expected: 'zero intersection',
          actual: { unknown: summarizeRows(unknown.map((v) => v.row)), ignored: summarizeRows(ignored.map((v) => v.row)) },
          evidence: { ...ev, unknown: summarizeRows(unknown.map((v) => v.row)), ignored: summarizeRows(ignored.map((v) => v.row)) },
        };
      }
      return { state: 'pass', evidence: { ...ev, ...(ignored.length ? { ignored: summarizeRows(ignored.map((v) => v.row)) } : {}) } };
    }

    /** @type {any[]} */
    const confirmedRows = [];
    /** @type {any[]} */
    const unknownRows = [];
    /** @type {any[]} */
    const blockedRows = [];
    for (const row of u.intersections) {
      const a = assessRow(row);
      const state = requiredStateOf(a);
      if (state === 'confirmed') confirmedRows.push(row);
      else if (state === 'unknown') unknownRows.push(row);
      else blockedRows.push(row);
    }
    /** @type {[number, number][]} */
    const confirmedRanges = confirmedRows.map((row) => /** @type {[number, number]} */ ([row.source[0], row.source[1]]));
    const uncovered = uncoveredRanges(confirmedRanges, u.query);
    const pictureRows = confirmedRows.filter((row) => ['video', 'still', 'page'].includes(String(clipById.get(row.clipId)?.kind ?? '')));
    const audibleRows = confirmedRows.filter((row) => ['video', 'sound'].includes(String(clipById.get(row.clipId)?.kind ?? '')));
    /** @type {[number, number][]} */
    const visibleRanges = pictureRows.map((row) => /** @type {[number, number]} */ ([row.source[0], row.source[1]]));
    /** @type {[number, number][]} */
    const audibleRanges = audibleRows.map((row) => /** @type {[number, number]} */ ([row.source[0], row.source[1]]));
    const ev2 = {
      ...ev,
      visible: summarizeRows(pictureRows),
      visibleRanges,
      visibleCoveredSec: roundSec(coveredSeconds(visibleRanges, u.query)),
      audible: summarizeRows(audibleRows),
      audibleRanges,
      audibleCoveredSec: roundSec(coveredSeconds(audibleRanges, u.query)),
      confirmedCoveredSec: roundSec(coveredSeconds(confirmedRanges, u.query)),
      ...(unknownRows.length ? { unknown: summarizeRows(unknownRows) } : {}),
      ...(blockedRows.length ? { blocked: summarizeRows(blockedRows) } : {}),
    };
    if (uncovered.length) {
      if (unknownRows.length) {
        return {
          state: 'unverified', reason: 'visibility-unknown',
          message: 'part of the required range is only on clips whose visibility CSS or classes leave unknown',
          expected: u.query,
          actual: { coveredRanges: confirmedRanges, uncovered, unknown: summarizeRows(unknownRows) },
          evidence: ev2,
        };
      }
      if (blockedRows.length) {
        const details = blockedRows.map(assessRow);
        const onlyMuted = details.every((d) => (d.isVideo || d.isSound) && d.audio === 'muted' && d.visual !== 'hidden') && details.some((d) => d.isVideo || d.isSound);
        return {
          state: 'fail', reason: onlyMuted ? 'muted' : 'not-visible',
          message: onlyMuted ? 'the required range is mapped only to muted audio' : 'the required range is mapped only to disabled, hidden or inaudible clips',
          expected: u.query,
          actual: { visibleRanges, audibleRanges, uncovered, blocked: summarizeRows(blockedRows) },
          evidence: ev2,
        };
      }
      if (!u.intersections.length) {
        const srcPath = u.sourcePath ? normRel(String(u.sourcePath)) : null;
        const disabled = srcPath ? (snap.film?.clips ?? []).filter((c) => {
          if (!c.disabled) return false;
          const cpath = normRel(String(c.path ?? c.src ?? '').split(/[?#]/, 1)[0]);
          if (cpath !== srcPath) return false;
          if (u.query[0] >= 1e8) return true;
          return Array.isArray(c.sourceRange) && c.sourceRange[0] < u.query[1] && c.sourceRange[1] > u.query[0];
        }) : [];
        if (disabled.length) {
          return {
            state: 'fail', reason: 'not-visible', message: 'the required source range is only on disabled clips',
            expected: u.query, actual: { uncovered },
            evidence: { ...ev2, disabled: disabled.map((c) => ({ id: c.id, track: c.track, sourceRange: c.sourceRange, timeline: c.timeline })) },
          };
        }
      }
      if (u.intersections.length) {
        return { state: 'fail', reason: 'not-visible', expected: u.query, actual: { visibleRanges, uncovered }, evidence: ev2 };
      }
      return { state: 'fail', reason: 'range-not-covered', expected: u.query, actual: { uncovered: u.uncovered ?? uncovered }, evidence: ev2 };
    }

    /* The source range is covered; now check the film-side constraints that the requirement actually states. */
    const EPS = 1e-6;
    const timelineSpans = confirmedRows.map((row) => /** @type {[number, number]} */ ([row.timeline[0], row.timeline[1]]));
    const spanStart = (spans) => Math.min(...spans.map((s) => s[0]));
    const spanEnd = (spans) => Math.max(...spans.map((s) => s[1]));

    const minDur = minDurationOf(req);
    if (minDur) {
      if (minDur.invalid) return { state: 'unverified', reason: 'duration-invalid', message: 'minimum duration must be a non-negative number', evidence: ev2 };
      const timelineSec = roundSec(coveredSeconds(timelineSpans));
      const sourceSec = roundSec(coveredSeconds(confirmedRanges, u.query));
      ev2.timelineCoveredSec = timelineSec;
      ev2.sourceCoveredSec = sourceSec;
      if (timelineSec + EPS < minDur.min) {
        return {
          state: 'fail', reason: 'duration-too-short', expected: { minDuration: minDur.min },
          actual: { timelineSec, sourceSec, timelineRanges: timelineSpans }, evidence: ev2,
        };
      }
    }

    const win = filmWindowOf(req);
    if (win) {
      if (win.invalid) return { state: 'unverified', reason: 'position-invalid', message: 'film position must be a time window or start time in seconds', evidence: ev2 };
      if ('range' in win) {
        const [w0, w1] = win.range;
        const inside = timelineSpans.every((s) => s[0] >= w0 - EPS && s[1] <= w1 + EPS);
        if (!inside) {
          return {
            state: 'fail', reason: 'position-mismatch', expected: { filmRange: win.range },
            actual: { timelineRanges: timelineSpans }, evidence: ev2,
          };
        }
        ev2.filmWindow = { range: win.range };
      } else {
        const start = spanStart(timelineSpans);
        if (Math.abs(start - win.point) > EPS) {
          return {
            state: 'fail', reason: 'position-mismatch', expected: { filmAt: win.point },
            actual: { timelineRanges: timelineSpans, start }, evidence: ev2,
          };
        }
        ev2.filmWindow = { at: win.point };
      }
    }

    /* Implied order: once clips are sorted by their film time, their source ranges must not run backwards. */
    const impliedOrder = !(req.ordered === false || (isRecord(req.order) && req.order.implied === false));
    if (impliedOrder && confirmedRows.length > 1) {
      const ordered = [...confirmedRows].sort((a, b) => (a.timeline[0] - b.timeline[0]) || (a.timeline[1] - b.timeline[1]) || (a.track - b.track) || String(a.clipId).localeCompare(String(b.clipId)));
      for (let i = 1; i < ordered.length; i++) {
        const prev = ordered[i - 1];
        const next = ordered[i];
        if (next.timeline[0] > prev.timeline[0] + EPS && next.source[0] + EPS < prev.source[0]) {
          return {
            state: 'fail', reason: 'order-mismatch', expected: 'source ranges progress forward in film order',
            actual: { rows: ordered.map((r) => ({ clipId: r.clipId, source: r.source, timeline: r.timeline })) }, evidence: ev2,
          };
        }
      }
    }

    /** Resolve an explicit order reference to film timeline spans. */
    const resolveOrderRef = async (/** @type {any} */ raw) => {
      const toPoint = (/** @type {any} */ v) => {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
        if (typeof v === 'string' && /^\s*[+-]?(?:\d+\.?\d*|\.\d+)\s*$/.test(v)) {
          const n = Number(v);
          if (Number.isFinite(n) && n >= 0) return n;
        }
        return null;
      };
      const pair = (/** @type {any} */ a, /** @type {any} */ b) => {
        const x = Number(a);
        const y = Number(b);
        return Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y > x ? /** @type {[number, number][]} */ ([[x, y]]) : null;
      };
      const bySource = async (/** @type {string} */ ref, /** @type {[number, number]} */ range) => {
        const byClip = () => {
          const clip = clipById.get(ref);
          if (!clip) return null;
          if (clip.disabled || clip.trackHidden) return { complete: false, spans: [] };
          return Array.isArray(clip.timeline) && clip.timeline.length === 2
            ? { complete: true, spans: /** @type {[number, number][]} */ ([[clip.timeline[0], clip.timeline[1]]]) }
            : null;
        };
        try {
          const res = await uses(project, { sourceRef: ref, sourceRange: range, target: targetSpec, taskId, match: 'lineage' });
          if (!res.sha256 || !res.complete) return byClip() ?? { complete: false, spans: [] };
          const spans = res.intersections.map((r) => /** @type {[number, number]} */ ([r.timeline[0], r.timeline[1]]));
          if (spans.length) return { complete: true, spans };
          return byClip() ?? { complete: true, spans: [] };
        } catch {
          return byClip() ?? { complete: false, spans: [] };
        }
      };
      const byRequirement = async (/** @type {string} */ ref) => {
        if (ref === req.id) return { complete: true, spans: timelineSpans };
        const other = (task.requirements ?? []).find((r) => isRecord(r) && r !== req && r.id === ref);
        if (!other) return null;
        const otherSource = other.source ?? other.path ?? other.asset ?? other.clip;
        if (typeof otherSource !== 'string' || !otherSource) return null;
        let otherRange = /** @type {[number, number]} */ ([0, 1e9]);
        if (other.range != null) {
          try { otherRange = parseRange(other.range, 'order.range'); } catch { return null; }
        }
        return bySource(otherSource, otherRange);
      };
      if (raw == null) return { complete: false, spans: [] };
      const point = toPoint(raw);
      if (point != null) return { complete: true, spans: [[point, point]] };
      if (typeof raw === 'string') {
        const text = raw.trim();
        if (!text) return { complete: false, spans: [] };
        const m = /^([+-]?(?:\d+\.?\d*|\.\d+))\s*:\s*([+-]?(?:\d+\.?\d*|\.\d+))$/.exec(text);
        if (m) {
          const spans = pair(m[1], m[2]);
          return { complete: Boolean(spans), spans: spans ?? [] };
        }
        const res = await bySource(text, [0, 1e9]);
        if (res.complete && res.spans.length) return res;
        return (await byRequirement(text)) ?? res;
      }
      if (Array.isArray(raw)) {
        if (raw.length === 2) {
          const spans = pair(raw[0], raw[1]);
          if (spans) return { complete: true, spans };
        }
        return { complete: false, spans: [] };
      }
      if (isRecord(raw)) {
        const ref = raw.source ?? raw.path ?? raw.asset ?? raw.clip;
        if (typeof ref === 'string' && ref) {
          let range = /** @type {[number, number]} */ ([0, 1e9]);
          if (raw.range != null || raw.sourceRange != null) {
            try { range = parseRange(raw.range ?? raw.sourceRange, 'order.range'); } catch { return { complete: false, spans: [] }; }
          }
          return bySource(ref, range);
        }
        const rawPair = raw.timelineRange ?? raw.filmRange ?? raw.timeline ?? (Array.isArray(raw.range) ? raw.range : null);
        if (Array.isArray(rawPair) && rawPair.length === 2) {
          const spans = pair(rawPair[0], rawPair[1]);
          if (spans) return { complete: true, spans };
        }
        const p = toPoint(raw.at ?? raw.time ?? raw.filmAt ?? raw.point);
        if (p != null) return { complete: true, spans: [[p, p]] };
      }
      return { complete: false, spans: [] };
    };

    const constraints = orderConstraintsOf(req);
    if (constraints.length) {
      const curStart = spanStart(timelineSpans);
      const curEnd = spanEnd(timelineSpans);
      for (const constraint of constraints) {
        if (constraint.relation === 'before' || constraint.relation === 'after') {
          const ref = await resolveOrderRef(constraint.value);
          if (!ref.complete || !ref.spans.length) {
            return { state: 'unverified', reason: 'order-reference-missing', message: `order reference ${JSON.stringify(constraint.value)} could not be resolved in the film`, evidence: ev2 };
          }
          const refStart = spanStart(ref.spans);
          const refEnd = spanEnd(ref.spans);
          const ok = constraint.relation === 'before' ? curEnd <= refStart + EPS : curStart >= refEnd - EPS;
          if (!ok) {
            return {
              state: 'fail', reason: 'order-mismatch',
              expected: constraint.relation === 'before' ? { before: constraint.value } : { after: constraint.value },
              actual: { timelineRanges: timelineSpans, reference: ref.spans }, evidence: ev2,
            };
          }
        } else if (constraint.relation === 'sequence') {
          const items = Array.isArray(constraint.value) ? constraint.value : [];
          if (items.length < 2) continue;
          /** @type {{ label: any, spans: [number, number][] }[]} */
          const seq = [];
          for (const item of items) {
            const self = item === source || item === req.id
              || (isRecord(item) && (item.self === true || item.ref === 'self' || item.requirementId === req.id || (item.source === source && item.range == null && item.sourceRange == null)));
            if (self) {
              seq.push({ label: item, spans: timelineSpans });
              continue;
            }
            const ref = await resolveOrderRef(item);
            if (!ref.complete || !ref.spans.length) {
              return { state: 'unverified', reason: 'order-reference-missing', message: `order item ${JSON.stringify(item)} could not be resolved in the film`, evidence: ev2 };
            }
            seq.push({ label: item, spans: ref.spans });
          }
          for (let i = 1; i < seq.length; i++) {
            if (spanEnd(seq[i - 1].spans) > spanStart(seq[i].spans) + EPS) {
              return {
                state: 'fail', reason: 'order-mismatch', expected: { order: constraint.value },
                actual: { sequence: seq.map((s) => ({ item: s.label, timelineRanges: s.spans })) }, evidence: ev2,
              };
            }
          }
        }
      }
    }

    return { state: 'pass', evidence: ev2 };
  };

  const checkRole = async (/** @type {any} */ req) => {
    const role = typeof req.role === 'string' && req.role ? req.role : typeof req.value === 'string' && req.value ? req.value : null;
    const explicit = req.source ?? req.path ?? req.asset ?? null;
    /** @type {string[]} */
    let sources = [];
    if (typeof explicit === 'string' && explicit) sources = [explicit];
    else if (role) {
      const snap = await readSnapshot(project, { taskId, target: targetSpec });
      /** @type {string[]} */
      const refs = [];
      for (const a of snap.manifest.assets ?? []) {
        if (!a || a.role !== role) continue;
        if (typeof a.id === 'string' && a.id) refs.push(a.id);
        else if (typeof a.path === 'string' && a.path) refs.push(a.path);
      }
      sources = [...new Set(refs)];
    }
    if (!sources.length) return { state: 'unverified', reason: 'role-source-missing', message: `no asset with role ${role ?? '(none)'} was found` };
    const allowed = req.allowed === true || req.allowInFilm === true || req.allow === true || req.permission === 'allowed';
    if (allowed) return { state: 'pass', reason: 'allowed', evidence: { role, sources } };
    /** @type {any[]} */
    const results = [];
    for (const src of sources) {
      const sub = await checkRange({ ...req, source: src, range: req.range ?? [0, 1e9] }, true);
      results.push({ source: src, state: sub.state, reason: sub.reason ?? null, evidence: sub.evidence ?? null, ...(sub.actual !== undefined ? { actual: sub.actual } : {}) });
    }
    const bad = results.find((r) => r.state !== 'pass');
    if (bad) {
      return {
        state: bad.state,
        reason: bad.reason === 'forbidden-content' ? 'forbidden-content' : bad.reason ?? 'role-check-failed',
        expected: 'zero intersection',
        ...(bad.actual !== undefined ? { actual: bad.actual } : {}),
        evidence: { role, sources: results.map((r) => ({ source: r.source, state: r.state, reason: r.reason, sha256: r.evidence?.sha256 ?? null, coveredSec: r.evidence?.coveredSec ?? 0 })) },
      };
    }
    return { state: 'pass', evidence: { role, sources: results.map((r) => ({ source: r.source, state: r.state, sha256: r.evidence?.sha256 ?? null, coveredSec: r.evidence?.coveredSec ?? 0 })) } };
  };

  const checkProject = async (/** @type {any} */ req) => {
    const snap = await readSnapshot(project, { taskId, target: targetSpec });
    if (snap.film.status !== 'ok') return { state: 'fail', reason: 'film-invalid', actual: snap.film.problems ?? [] };
    /** @type {any[]} */
    const deps = [];
    if (Array.isArray(req.deps)) deps.push(...req.deps.map((d) => (typeof d === 'string' ? { path: d } : d)));
    if (typeof req.path === 'string' && req.path) deps.push({ path: req.path });
    /** @type {string[]} */
    const checked = [];
    for (const d of deps) {
      if (!isRecord(d) || typeof d.path !== 'string' || !d.path) return { state: 'unverified', reason: 'dependency-invalid' };
      let abs;
      try { abs = await safeProjectPath(project, d.path, { allowMissing: false }); }
      catch (e) {
        const err = asAutoEditError(e);
        return { state: 'fail', reason: err.code === 'path-denied' ? 'path-denied' : 'dependency-missing', where: d.path, message: err.message };
      }
      const st = await statOrNull(abs);
      if (!st || !st.isFile) return { state: 'fail', reason: 'dependency-missing', where: d.path };
      checked.push(normRel(d.path));
    }
    return { state: 'pass', evidence: { filmHash: snap.filmHash, filmRev: snap.filmRev, duration: snap.film.duration, tracks: snap.tracks.length, clips: snap.film.clipCount, ...(checked.length ? { dependencies: checked } : {}) } };
  };

  const checkFile = async (/** @type {any} */ req) => {
    const rel = typeof req.path === 'string' ? normRel(req.path) : null;
    if (!rel) return { state: 'unverified', reason: 'path-missing' };
    let abs;
    try { abs = await safeProjectPath(project, rel, { allowMissing: false }); }
    catch (e) {
      const err = asAutoEditError(e);
      return { state: 'fail', reason: err.code === 'path-denied' ? 'path-denied' : 'file-missing', where: rel, message: err.message };
    }
    const st = await statOrNull(abs);
    if (!st || !st.isFile) return { state: 'fail', reason: 'file-missing', where: rel };
    const hash = await sha256File(abs);
    const art = artifacts.filter((a) => normRel(String(a.path ?? '')) === rel).at(-1) ?? null;
    /** @type {any} */
    let provenance = null;
    if (art) {
      const reasons = await artifactReasons(project, task, art, { checkCurrent: false });
      if (reasons.length) return { state: 'stale', reason: reasons[0].cause ?? reasons[0].code, reasons, where: rel, evidence: { artifactId: art.artifactId } };
      if (art.filmHash && view.filmHash && art.filmHash !== view.filmHash) {
        return { state: 'stale', reason: 'artifact-film-mismatch', where: rel, expected: view.filmHash, actual: art.filmHash, evidence: { artifactId: art.artifactId } };
      }
      provenance = { artifactId: art.artifactId, filmHash: art.filmHash ?? null, sourceTarget: art.sourceTarget ?? null };
    }
    const expectedHash = normalizeHash(req.sha256 ?? req.hash ?? req.expectedHash ?? null);
    if (expectedHash && hash !== expectedHash) {
      return { state: 'fail', reason: 'file-changed', where: rel, expected: expectedHash, actual: hash, ...(provenance ? { evidence: { provenance } } : {}) };
    }
    if (!expectedHash && !provenance) {
      const snap = await readSnapshot(project, { taskId, target: targetSpec });
      const asset = (snap.manifest.assets ?? []).find((a) => normRel(String(a.path ?? '')) === rel);
      const want = asset?.sha256 ? normalizeHash(asset.sha256) : null;
      if (!want) return { state: 'unverified', reason: 'expected-hash-missing', where: rel, evidence: { fileHash: hash } };
      if (hash !== want) return { state: 'fail', reason: 'file-changed', where: rel, expected: want, actual: hash };
      provenance = { source: '.film/assets.json', assetId: asset?.id ?? null };
    }
    const baseEvidence = { file: rel, fileHash: hash, ...(provenance ? { provenance } : {}) };
    const wantsProbe = ['duration', 'seconds', 'min', 'max', 'bounds', 'width', 'height', 'size', 'streams'].some((k) => req[k] !== undefined)
      || (Array.isArray(req.streams) && req.streams.length > 0);
    if (!wantsProbe) return { state: 'pass', where: rel, evidence: baseEvidence };
    const probe = await probeOf(abs);
    if (!probe.ok) return { state: 'unverified', reason: probe.code ?? 'probe-failed', message: probe.error, where: rel, evidence: baseEvidence };
    /** @type {Record<string, any>} */
    const measured = {};
    if (req.duration !== undefined || req.seconds !== undefined || req.min !== undefined || req.max !== undefined || req.bounds !== undefined) {
      const bounds = durationBounds(req);
      if (!bounds) return { state: 'unverified', reason: 'expected-invalid', where: rel };
      if (probe.duration == null) return { state: 'unverified', reason: 'duration-unmeasured', where: rel, evidence: baseEvidence };
      const actual = roundSec(probe.duration, 6);
      measured.duration = actual;
      measured.durationMethod = 'ffprobe format.duration';
      if (!(actual >= bounds.min - 1e-6 && actual <= bounds.max + 1e-6)) {
        return { state: 'fail', reason: 'duration-out-of-range', where: rel, expected: bounds, actual, measured, evidence: baseEvidence };
      }
    }
    const wantSize = sizeOf(req);
    if (wantSize) {
      if (probe.width == null || probe.height == null) return { state: 'unverified', reason: 'video-stream-missing', where: rel, evidence: baseEvidence };
      measured.width = probe.width;
      measured.height = probe.height;
      measured.stream = 'v:0';
      if (probe.width !== wantSize.width || probe.height !== wantSize.height) {
        return { state: 'fail', reason: 'resolution-mismatch', where: rel, expected: wantSize, actual: { width: probe.width, height: probe.height }, measured, evidence: baseEvidence };
      }
    }
    if (Array.isArray(req.streams)) {
      const have = { video: Boolean(probe.hasVideo), audio: Boolean(probe.hasAudio) };
      const want = [...new Set(req.streams.map(String))];
      measured.streams = { video: have.video, audio: have.audio };
      for (const kind of want) {
        if (!(kind in have)) return { state: 'unverified', reason: 'stream-unsupported', where: rel, actual: kind };
        if (!have[/** @type {'video' | 'audio'} */ (kind)]) return { state: 'fail', reason: 'stream-missing', where: rel, expected: kind, actual: measured.streams, measured };
      }
    }
    return { state: 'pass', where: rel, ...(Object.keys(measured).length ? { measured } : {}), evidence: { ...baseEvidence, ...(Object.keys(measured).length ? { measurement: measured } : {}) } };
  };

  /** @param {any} req */
  const evaluate = async (req) => {
    const kind = String(req.kind ?? '');
    if (DURATION_KINDS.has(kind) || RESOLUTION_KINDS.has(kind)) {
      const m = await measuredFor(req);
      if (m.state) return m;
      const probe = await probeOf(m.abs);
      const baseEvidence = { file: m.rel, artifactId: m.artifactId, fileHash: m.fileHash };
      if (DURATION_KINDS.has(kind)) {
        const bounds = durationBounds(req);
        if (!bounds) return { state: 'unverified', reason: 'expected-invalid', message: 'duration needs seconds/value (with tolerance) or min/max bounds' };
        if (!probe.ok) return { state: 'unverified', reason: probe.code ?? 'probe-failed', message: probe.error, evidence: baseEvidence };
        if (probe.duration == null) return { state: 'unverified', reason: 'duration-unmeasured', message: 'ffprobe reported no format.duration', evidence: baseEvidence };
        const actual = roundSec(probe.duration, 6);
        const evidence = { ...baseEvidence, measurement: { method: 'ffprobe', field: 'format.duration', value: actual, unit: 's' } };
        if (!(actual >= bounds.min - 1e-6 && actual <= bounds.max + 1e-6)) {
          return { state: 'fail', reason: 'duration-out-of-range', expected: bounds, actual, measured: { duration: actual }, evidence };
        }
        return { state: 'pass', expected: bounds, measured: { duration: actual }, evidence };
      }
      const want = sizeOf(req);
      if (!want) return { state: 'unverified', reason: 'expected-invalid', message: 'resolution needs width/height, size or WxH value' };
      if (!probe.ok) return { state: 'unverified', reason: probe.code ?? 'probe-failed', message: probe.error, evidence: baseEvidence };
      if (probe.width == null || probe.height == null) return { state: 'unverified', reason: 'video-stream-missing', message: 'no v:0 video stream with width/height', evidence: baseEvidence };
      const actual = { width: probe.width, height: probe.height };
      const evidence = { ...baseEvidence, measurement: { method: 'ffprobe', stream: 'v:0', field: 'width,height', value: actual } };
      if (actual.width !== want.width || actual.height !== want.height) {
        return { state: 'fail', reason: 'resolution-mismatch', expected: want, actual, measured: actual, evidence };
      }
      return { state: 'pass', expected: want, measured: actual, evidence };
    }
    if (PRESERVE_AUDIO_KINDS.has(kind)) return checkPreserveAudio(req);
    if (PRESERVE_FILE_KINDS.has(kind)) return checkPreserveFile(req);
    if (REQUIRED_RANGE_KINDS.has(kind)) return checkRange(req, false);
    if (EXCLUDED_RANGE_KINDS.has(kind)) return checkRange(req, true);
    if (ROLE_KINDS.has(kind)) return checkRole(req);
    if (PROJECT_KINDS.has(kind)) return checkProject(req);
    if (FILE_KINDS.has(kind)) return checkFile(req);
    return { state: 'unverified', reason: 'unsupported-kind', message: `requirement kind ${JSON.stringify(kind)} is not supported` };
  };

  /** @type {any[]} */
  const results = [];
  for (const req of task.requirements) {
    const required = req.required !== false && req.optional !== true;
    let out;
    try {
      out = await evaluate(req);
    } catch (e) {
      const err = asAutoEditError(e);
      if (err.code === 'task-missing') throw e;
      out = { state: err.code === 'path-denied' ? 'fail' : 'unverified', reason: err.code === 'path-denied' ? 'path-denied' : err.code || 'requirement-error', detail: err.message };
    }
    if (!out || typeof out !== 'object') out = { state: 'unverified', reason: 'requirement-error' };
    /** @type {Record<string, any>} */
    const row = { id: req.id, kind: req.kind, ...(req.clip ? { clip: req.clip } : {}), ...(req.path ? { path: req.path } : {}), required, state: out.state };
    for (const key of ['reason', 'message', 'expected', 'actual', 'measured', 'evidence', 'reasons', 'where', 'detail', 'limitations', 'nextActions']) {
      if (out[key] !== undefined) row[key] = out[key];
    }
    results.push(row);
  }
  const requiredRows = results.filter((r) => r.required);
  const allPassed = requiredRows.every((r) => r.state === 'pass');
  const anyFailed = requiredRows.some((r) => r.state === 'fail');
  const anyStale = requiredRows.some((r) => r.state === 'stale');
  const anyUnverified = requiredRows.some((r) => ['unverified', 'unknown', 'missing'].includes(r.state));
  return {
    schema: REQUIREMENTS_SCHEMA,
    taskId,
    taskRev: task.taskRev,
    target: targetDescOf(parsed, view),
    checkedAt: isoNow(now),
    requirements: results,
    allPassed,
    verified: allPassed,
    anyFailed,
    anyStale,
    anyUnverified,
  };
}

/* ── derived task status ───────────────────────────────────────────────────── */

/** @param {any} d */
function isFileDeliverable(d) {
  if (!isRecord(d)) return false;
  if (PROJECT_DELIVERABLE_KINDS.has(String(d.kind ?? ''))) return false;
  if (FILE_DELIVERABLE_KINDS.has(String(d.kind ?? ''))) return true;
  return typeof d.path === 'string' && d.path.trim().length > 0;
}

/** @param {any} art */
function artifactIsProjectLike(art) {
  return ['project', 'html', 'film', 'editable', 'editable-project'].includes(String(art?.kind ?? ''));
}

/** @param {any[]} items */
function dedupeReasons(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const subject = item.item ?? item.deliverable ?? item.target ?? item.opId ?? '';
    const key = `${item.kind ?? ''}|${subject}|${item.code ?? ''}|${item.cause ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * Derive everything delivery and status depend on from disk. Read-only. Shared by taskReviewStatus and
 * deliverTask so both apply exactly the same rules.
 */
async function computeTaskState(root, options = {}) {
  const project = resolve(root);
  const o = isRecord(options) ? options : {};
  const { task, progress } = await readTask(project, o.taskId);
  const taskId = task.taskId;
  const now = nowMs(o.now);
  const current = await currentFilmState(project);

  /** @type {any[]} */
  const blocked = [];
  const phase = typeof progress.phase === 'string' ? progress.phase : null;
  const candIds = collectCandidateIds(task, progress);
  const ops = await scanOperations(project, { taskId, candidateIds: candIds });
  if (phase === 'cancelled') blocked.push({ code: 'task-cancelled', phase });
  for (const p of ops.pending) {
    blocked.push({ code: 'pending-operation', opId: p.opId, candidateId: p.candidateId ?? null, filmState: p.filmState ?? null, rel: p.rel ?? null });
  }
  if (phase === 'reconcile-required' && !ops.pending.length) blocked.push({ code: 'reconcile-required', phase });
  const auth = isRecord(task.authorization) ? task.authorization : null;
  if (auth) {
    const authStatus = String(auth.status ?? auth.state ?? '').toLowerCase();
    if (['revoked', 'denied', 'rejected', 'expired', 'invalid'].includes(authStatus)) blocked.push({ code: 'authorization-invalid', authorizationStatus: authStatus });
  }
  {
    const pauseReason = String(progress.pauseReason ?? progress.pausedReason ?? '').toLowerCase();
    const decisionRaw = isRecord(progress.userDecision) ? progress.userDecision.decision ?? progress.userDecision.action : progress.userDecision ?? progress.decision;
    const decision = String(decisionRaw ?? '').toLowerCase();
    const rejectWords = ['rejected', 'reject', 'denied', 'declined'];
    if (progress.rejected === true || rejectWords.includes(decision) || pauseReason === 'user-rejected') {
      blocked.push({ code: 'user-rejected', ...(progress.reason ? { reason: String(progress.reason) } : {}) });
    }
  }
  if (progress.blocked === true || progress.blockedReason) blocked.push({ code: 'task-blocked', reason: progress.blockedReason ?? null });

  const artifactRecords = await readArtifacts(project, taskId);
  /** @type {any[]} */
  const artifactStates = [];
  for (const art of artifactRecords) {
    const reasons = await artifactReasons(project, task, art, { checkCurrent: true, currentFilmHash: current.filmHash });
    artifactStates.push({ ...artifactSummary(art), current: reasons.length === 0, reasons });
  }

  const reviewsDir = join(project, TASKS_DIR, taskId, REVIEWS_DIR);
  const reviewNames = await listJsonNames(reviewsDir);
  /** @type {Map<string, any>} */
  const viewCache = new Map();
  const viewFor = async (/** @type {any} */ target) => {
    const key = targetKeyOfDesc(target);
    if (viewCache.has(key)) return viewCache.get(key);
    let out;
    try {
      const spec = !target || target.kind === 'main' ? 'main' : { kind: target.kind, id: target.id };
      out = { view: targetView(project, spec, { taskId }) };
    } catch (e) {
      const err = asAutoEditError(e);
      out = { error: err.code || 'target-unreadable', message: err.message };
    }
    viewCache.set(key, out);
    return out;
  };

  /** @type {any[]} */
  const reviewStates = [];
  for (const rid of reviewNames) {
    let review;
    let mtimeMs = 0;
    try { mtimeMs = (await statOrNull(join(reviewsDir, rid + '.json')))?.mtimeMs ?? 0; } catch { mtimeMs = 0; }
    try { review = await readReviewRecord(project, taskId, rid); }
    catch (e) {
      const err = asAutoEditError(e);
      reviewStates.push({ reviewId: rid, corrupt: true, code: err.code, message: err.message, fresh: false, staleReasons: [{ code: 'unknown', cause: err.code }], outcome: 'stale', target: { kind: 'main' }, targetKey: 'main', failedChecks: [], unknownChecks: [], blockingFailed: [], blockingOpen: [], assessments: [], assessmentCount: 0, createdAt: null, mtimeMs });
      continue;
    }
    const assessments = await readAssessmentEvents(project, taskId, rid);
    /** @type {any[]} */
    const staleReasons = [];
    const target = isRecord(review.target) ? review.target : { kind: 'main', filmHash: null };
    const key = targetKeyOfDesc(target);
    if (review.taskRev !== task.taskRev) staleReasons.push({ code: 'stale', cause: 'task-revised', expected: task.taskRev, actual: review.taskRev ?? null });
    const tv = await viewFor(target);
    if (tv.error) staleReasons.push({ code: tv.error === 'target-missing' ? 'missing' : 'unknown', cause: tv.error, ...(tv.message ? { message: tv.message } : {}) });
    else if (target.filmHash && tv.view.filmHash !== target.filmHash) staleReasons.push({ code: 'stale', cause: 'target-changed', expected: target.filmHash, actual: tv.view.filmHash });
    if (target.kind === 'artifact') {
      const art = artifactRecords.find((a) => a.artifactId === target.id);
      if (!art) staleReasons.push({ code: 'missing', cause: 'artifact-missing', artifactId: target.id ?? null });
      else {
        const ar = await artifactReasons(project, task, art, { checkCurrent: false, expectedFilmHash: target.filmHash ?? null });
        for (const r of ar) staleReasons.push({ code: r.code, cause: r.cause ?? r.code, ...(r.message ? { message: r.message } : {}) });
        if (target.filmHash && art.filmHash && art.filmHash !== target.filmHash) staleReasons.push({ code: 'stale', cause: 'artifact-film-mismatch', expected: target.filmHash, actual: art.filmHash });
      }
    }
    if (Array.isArray(review.deps) && review.deps.length && review.depsHash) {
      const sum = await dependencySummary(project, review.deps);
      if (sum.depsHash !== review.depsHash) staleReasons.push({ code: 'stale', cause: 'deps-changed', expected: review.depsHash, actual: sum.depsHash });
    }
    const checks = Array.isArray(review.checks) ? review.checks : [];
    const failedChecks = checks.filter((c) => c?.required !== false && c?.state === 'fail').map((c) => ({ id: c.id, by: c.by ?? null, reason: c.reason ?? null }));
    const unknownChecks = checks.filter((c) => c?.required !== false && ['unknown', 'unreviewed'].includes(c?.state)).map((c) => ({ id: c.id, by: c.by ?? null, state: c.state, reason: c.reason ?? null }));
    const blockingFailed = assessments.filter((a) => a.blocking === true && a.state === 'fail').map((a) => ({ eventId: a.eventId, question: a.question, reason: a.reason ?? null }));
    const blockingOpen = assessments.filter((a) => a.blocking === true && !['pass', 'fail'].includes(String(a.state ?? 'unreviewed'))).map((a) => ({ eventId: a.eventId, question: a.question, state: a.state ?? 'unreviewed' }));
    const fresh = staleReasons.length === 0;
    const outcome = !fresh ? 'stale' : (failedChecks.length || blockingFailed.length) ? 'needs-revision' : (unknownChecks.length || blockingOpen.length) ? 'pending' : 'ready';
    reviewStates.push({
      reviewId: rid, review, target, targetKey: key, taskRev: review.taskRev ?? null, createdAt: review.createdAt ?? null, mtimeMs,
      filmHash: target.filmHash ?? null, fresh, staleReasons, outcome, failedChecks, unknownChecks, blockingFailed, blockingOpen,
      assessments, assessmentCount: assessments.length, ...(review.delivery ? { delivery: review.delivery } : {}),
    });
  }

  /** @type {Map<string, any[]>} */
  const groupMap = new Map();
  for (const r of reviewStates) {
    if (!groupMap.has(r.targetKey)) groupMap.set(r.targetKey, []);
    groupMap.get(r.targetKey).push(r);
  }
  /** @type {Map<string, any>} */
  const groups = new Map();
  for (const [key, list] of groupMap) {
    const sorted = [...list].sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || (a.mtimeMs ?? 0) - (b.mtimeMs ?? 0) || String(a.reviewId).localeCompare(String(b.reviewId)));
    groups.set(key, { all: sorted, latest: sorted[sorted.length - 1] });
  }

  let requirements;
  try {
    requirements = await verifyRequirements(project, { taskId, target: 'main', now });
  } catch (e) {
    const err = asAutoEditError(e);
    if (err.code === 'task-missing') throw e;
    requirements = {
      schema: REQUIREMENTS_SCHEMA, taskId, taskRev: task.taskRev, target: { kind: 'main', filmHash: current.filmHash, filmRev: current.filmRev },
      checkedAt: isoNow(now), requirements: [], allPassed: false, verified: false, anyFailed: false, anyStale: false, anyUnverified: true,
      error: { code: err.code, message: err.message },
    };
  }

  /** @type {any[]} */ const stale = [];
  /** @type {any[]} */ const needsRevision = [];
  /** @type {any[]} */ const pending = [];
  for (const r of reviewStates) if (r.corrupt) stale.push({ code: 'review-corrupt', target: r.targetKey, reviewId: r.reviewId, reason: r.code ?? 'review-corrupt' });
  const reqRows = Array.isArray(requirements.requirements) ? requirements.requirements : [];
  const reqFailed = reqRows.filter((r) => r.required !== false && r.state === 'fail');
  const reqStale = reqRows.filter((r) => r.required !== false && r.state === 'stale');
  const reqOpen = reqRows.filter((r) => r.required !== false && ['unverified', 'unknown', 'missing'].includes(r.state));
  if (reqFailed.length) needsRevision.push({ code: 'requirement-failed', requirements: reqFailed.map((r) => ({ id: r.id, kind: r.kind, reason: r.reason ?? null, expected: r.expected, actual: r.actual })) });
  if (reqStale.length) stale.push({ code: 'requirement-stale', requirements: reqStale.map((r) => ({ id: r.id, kind: r.kind, reason: r.reason ?? null })) });
  if (reqOpen.length) pending.push({ code: 'requirement-unverified', requirements: reqOpen.map((r) => ({ id: r.id, kind: r.kind, state: r.state, reason: r.reason ?? null })) });
  if (requirements.error) pending.push({ code: 'requirements-error', error: requirements.error });

  const rawDeliverables = Array.isArray(task.deliverables) && task.deliverables.length ? task.deliverables : [{ kind: 'project' }];
  /** @type {any[]} */ const deliverables = [];
  for (let i = 0; i < rawDeliverables.length; i += 1) {
    const d = isRecord(rawDeliverables[i]) ? rawDeliverables[i] : { kind: 'project' };
    const id = typeof d.id === 'string' && d.id ? d.id : `d${i + 1}`;
    const kind = String(d.kind ?? 'project');
    const dPath = typeof d.path === 'string' && d.path.trim() ? normRel(d.path.trim()) : null;
    if (!isFileDeliverable(d)) {
      deliverables.push({ id, kind, axis: 'project', ...(dPath ? { path: dPath } : {}), matchByPath: Boolean(dPath), artifactId: null, candidateArtifactIds: [], artifactCurrent: null, state: 'pending', reason: 'review-missing' });
      continue;
    }
    let matches;
    if (dPath) matches = artifactRecords.filter((a) => normRel(String(a.path ?? '')) === dPath);
    else {
      const fileLike = artifactRecords.filter((a) => !artifactIsProjectLike(a));
      matches = fileLike.length ? fileLike : artifactRecords;
    }
    const candidateArtifactIds = matches.map((a) => a.artifactId);
    const latest = matches.length ? matches[matches.length - 1] : null;
    if (!latest) {
      deliverables.push({ id, kind, axis: 'file', ...(dPath ? { path: dPath } : {}), matchByPath: Boolean(dPath), artifactId: null, candidateArtifactIds: [], artifactCurrent: false, state: 'pending', reason: 'artifact-missing' });
      pending.push({ code: 'artifact-missing', deliverable: id, ...(dPath ? { path: dPath } : {}) });
      continue;
    }
    const ast = artifactStates.find((a) => a.artifactId === latest.artifactId);
    const ar = ast?.reasons ?? [];
    /** @type {Record<string, any>} */
    const row = { id, kind, axis: 'file', ...(dPath ? { path: dPath } : {}), matchByPath: Boolean(dPath), artifactId: latest.artifactId, filePath: latest.path ?? null, candidateArtifactIds, artifactCurrent: ar.length === 0 };
    if (ar.length) {
      const isStale = ar.some((r) => r.code === 'stale');
      const reason = ar[0]?.cause ?? ar[0]?.code ?? 'artifact-unverified';
      row.state = isStale ? 'stale' : 'pending';
      row.reason = reason;
      row.reasons = ar;
      if (isStale) stale.push({ code: 'artifact-stale', deliverable: id, artifactId: latest.artifactId, reason, reasons: ar });
      else pending.push({ code: 'deliverable-unverified', deliverable: id, artifactId: latest.artifactId, reason, reasons: ar });
    } else {
      const currentCands = candidateArtifactIds.filter((aid) => artifactStates.find((a) => a.artifactId === aid)?.current);
      if (!dPath && currentCands.length > 1) {
        row.state = 'pending';
        row.reason = 'artifact-ambiguous';
        pending.push({ code: 'artifact-ambiguous', deliverable: id, candidateArtifactIds: currentCands });
      } else {
        row.state = 'pending';
        row.reason = 'review-missing';
      }
    }
    deliverables.push(row);
  }

  const mainLatest = groups.get('main')?.latest ?? null;
  if (!mainLatest) pending.push({ code: 'review-missing', target: 'main' });
  else if (!mainLatest.fresh) stale.push({ code: 'review-stale', target: 'main', reviewId: mainLatest.reviewId, reasons: mainLatest.staleReasons });
  else if (mainLatest.failedChecks.length) needsRevision.push({ code: 'check-failed', target: 'main', reviewId: mainLatest.reviewId, checks: mainLatest.failedChecks });
  else if (mainLatest.blockingFailed.length) needsRevision.push({ code: 'assessment-failed', target: 'main', reviewId: mainLatest.reviewId, assessments: mainLatest.blockingFailed });
  else if (mainLatest.unknownChecks.length) pending.push({ code: 'check-unknown', target: 'main', reviewId: mainLatest.reviewId, checks: mainLatest.unknownChecks });
  else if (mainLatest.blockingOpen.length) pending.push({ code: 'assessment-open', target: 'main', reviewId: mainLatest.reviewId, assessments: mainLatest.blockingOpen });

  for (const d of deliverables) {
    if (d.axis === 'project') {
      if (!mainLatest) { d.state = 'pending'; d.reason = 'review-missing'; }
      else if (!mainLatest.fresh) { d.state = 'stale'; d.reason = mainLatest.staleReasons[0]?.cause ?? 'review-stale'; }
      else if (mainLatest.outcome === 'needs-revision') { d.state = 'needs-revision'; d.reason = mainLatest.failedChecks[0]?.reason ?? 'check-failed'; }
      else if (mainLatest.outcome === 'pending') { d.state = 'pending'; d.reason = 'review-incomplete'; }
      else { d.state = 'ready'; d.reason = null; }
      continue;
    }
    if (!d.artifactId || !d.artifactCurrent || d.reason === 'artifact-ambiguous') continue;
    const g = groups.get(`artifact:${d.artifactId}`);
    const rev = g?.latest ?? null;
    if (!rev) { d.state = 'pending'; d.reason = 'review-missing'; pending.push({ code: 'review-missing', target: `artifact:${d.artifactId}`, deliverable: d.id }); continue; }
    if (!rev.fresh) { d.state = 'stale'; d.reason = rev.staleReasons[0]?.cause ?? 'review-stale'; stale.push({ code: 'review-stale', target: `artifact:${d.artifactId}`, reviewId: rev.reviewId, reasons: rev.staleReasons }); continue; }
    if (rev.failedChecks.length || rev.blockingFailed.length) {
      d.state = 'needs-revision'; d.reason = 'check-failed';
      needsRevision.push({ code: 'check-failed', target: `artifact:${d.artifactId}`, reviewId: rev.reviewId, checks: rev.failedChecks, ...(rev.blockingFailed.length ? { assessments: rev.blockingFailed } : {}) });
      continue;
    }
    if (rev.unknownChecks.length || rev.blockingOpen.length) {
      d.state = 'pending'; d.reason = 'review-incomplete';
      pending.push({ code: 'check-unknown', target: `artifact:${d.artifactId}`, reviewId: rev.reviewId, checks: rev.unknownChecks, ...(rev.blockingOpen.length ? { assessments: rev.blockingOpen } : {}) });
      continue;
    }
    d.state = 'ready'; d.reason = null;
  }

  const deliveryDir = join(project, TASKS_DIR, taskId, DELIVERIES_DIR);
  const deliveryNames = await listJsonNames(deliveryDir);
  /** @type {any[]} */ const deliveries = [];
  const reviewById = new Map(reviewStates.map((r) => [r.reviewId, r]));
  for (const name of deliveryNames) {
    const rec = await readJsonFile(join(deliveryDir, `${name}.json`), null);
    if (!isRecord(rec)) continue;
    const row = { ...rec, deliveryId: typeof rec.deliveryId === 'string' ? rec.deliveryId : name };
    const mismatches = [];
    if (row.taskId !== taskId) mismatches.push('task-mismatch');
    if (row.taskRev !== task.taskRev) mismatches.push('task-revised');
    if (!current.filmHash || row.filmHash !== current.filmHash) mismatches.push('film-changed');
    for (const id of Array.isArray(row.artifactIds) ? row.artifactIds : []) {
      const st = artifactStates.find((a) => a.artifactId === id);
      if (!st || !st.current) mismatches.push(`artifact-not-current:${id}`);
    }
    for (const id of Array.isArray(row.reviewIds) ? row.reviewIds : []) {
      const st = reviewById.get(id);
      if (!st || !st.fresh) mismatches.push(`review-not-fresh:${id}`);
    }
    deliveries.push({ ...row, matches: mismatches.length === 0, mismatches });
  }
  deliveries.sort((a, b) => String(b.deliveredAt ?? b.at ?? '').localeCompare(String(a.deliveredAt ?? a.at ?? '')) || String(b.deliveryId).localeCompare(String(a.deliveryId)));

  return {
    project, task, progress, taskId, taskRev: task.taskRev, now, current,
    blocked: dedupeReasons(blocked), stale: dedupeReasons(stale), needsRevision: dedupeReasons(needsRevision), pending: dedupeReasons(pending),
    artifactRecords, artifactStates, reviewStates, groups, requirements, deliverables, deliveries,
    matchingDeliveries: deliveries.filter((d) => d.matches), latestDelivery: deliveries[0] ?? null, mainLatest,
  };
}

/** @param {string} status */
function nextActionsForTaskStatus(status) {
  switch (status) {
    case 'blocked': return ['resolve-blockers', 'task-status'];
    case 'stale': return ['task-review-run'];
    case 'needs-revision': return ['revise', 'task-review-run'];
    case 'pending': return ['task-review-run', 'task-review-assess'];
    case 'ready': return ['task-deliver'];
    case 'delivered': return ['mark-task-completed'];
    default: return [];
  }
}

/**
 * Derive the task review/delivery status from disk (SPEC-031 §7.3). Priority: blocked > stale > needs-revision >
 * pending > ready; a matching delivery receipt turns ready into delivered. Candidate-target reviews are reported
 * in `reviews` but do not gate delivery. `legacy` carries the SPEC-027 done status mapped through the §7.3 table.
 *
 * @param {string} root
 * @param {{ taskId: string, target?: any, now?: number | Date, env?: Record<string, string | undefined> }} options
 */
export async function taskReviewStatus(root, options = /** @type {any} */ ({})) {
  const project = resolve(root);
  if (!isRecord(options)) throw argError('taskReviewStatus options must be an object');
  const o = options;
  const state = await computeTaskState(project, o);
  /** @type {'blocked'|'stale'|'needs-revision'|'pending'|'ready'|'delivered'} */
  let status;
  if (state.blocked.length) status = 'blocked';
  else if (state.stale.length) status = 'stale';
  else if (state.needsRevision.length) status = 'needs-revision';
  else if (state.pending.length) status = 'pending';
  else status = 'ready';
  let delivery = null;
  const matching = state.matchingDeliveries;
  if (status === 'ready' && matching.length) { status = 'delivered'; delivery = matching[0]; }
  else if (matching.length) delivery = matching[0];
  let legacy = null;
  try {
    const ls = await legacyReviewStatus(project, { env: o.env });
    legacy = { status: ls.status, mapped: mapLegacyReviewStatus(ls.status), filmRev: ls.filmRev ?? null, done: ls.done?.status ?? null };
  } catch { legacy = null; }
  const reasonList = [...state.blocked, ...state.stale, ...state.needsRevision, ...state.pending];
  return {
    schema: TASK_REVIEW_SCHEMA,
    kind: 'task-review-status',
    taskId: state.taskId,
    taskRev: state.taskRev,
    status,
    ok: status === 'ready' || status === 'delivered',
    ready: status === 'ready',
    delivered: status === 'delivered',
    blocked: state.blocked,
    stale: state.stale,
    needsRevision: state.needsRevision,
    pending: state.pending,
    reasons: reasonList,
    film: { filmHash: state.current.filmHash, filmRev: state.current.filmRev },
    task: {
      taskId: state.taskId, taskRev: state.taskRev, phase: state.progress.phase ?? null, goal: state.task.goal ?? null,
      scope: state.task.scope ?? null, deliverables: state.task.deliverables ?? [],
    },
    requirements: state.requirements,
    deliverables: state.deliverables,
    artifacts: state.artifactStates,
    reviews: state.reviewStates,
    delivery,
    deliveries: state.deliveries,
    latestDelivery: state.latestDelivery,
    legacy,
    nextActions: nextActionsForTaskStatus(status),
    checkedAt: isoNow(state.now),
  };
}

/* ── delivery ──────────────────────────────────────────────────────────────── */

/**
 * Deliver a task (SPEC-031 §7.3, §9.3). Every condition is re-derived from disk at delivery time: fresh reviews
 * for every deliverable, current artifacts, met requirements, no pending operations or blockers, no failing or
 * open blocking assessments, and the expected task revision and film hash. Never writes task.json or
 * progress.json; a managed delivery writes only `deliveries/<deliveryId>.json`.
 *
 * Authorization: with `managed: true` the host must supply `hostAuthorize` (a function receiving the exact
 * request, or a plain decision object); a missing authorizer throws `authorization-required` (exit 4), a denial
 * throws `not-authorized` (exit 4). With `managed: false` nothing is authorized or written and a readiness report
 * is returned. `managed` defaults to true only when `hostAuthorize` is supplied. A refused managed delivery throws
 * `delivery-refused` (exit 1) with `data.reasons` entries `{ kind, item, code, cause?, message?, ... }` where
 * `code` is one of `stale`, `missing`, `unknown`, `unmet`, `blocked`, `ambiguous`, `mismatch`. Replaying the same
 * `deliveryId` with the same request returns the stored receipt with `idempotent: true`; a different request under
 * the same id throws `delivery-id-conflict` (exit 1).
 *
 * @param {string} root
 * @param {{ taskId: string, expectedRev?: string | number, taskRev?: string | number, filmHash?: string, artifactIds?: string[], reviewIds?: string[], deliveryId: string, hostAuthorize?: any, managed?: boolean, note?: string, actor?: string, policyRev?: string | number | null, now?: number | Date }} options
 */
export async function deliverTask(root, options = /** @type {any} */ ({})) {
  const project = resolve(root);
  if (!isRecord(options)) throw argError('deliverTask options must be an object');
  const o = options;
  if (typeof o.taskId !== 'string' || !o.taskId) throw argError('deliverTask needs taskId', 'taskId', o.taskId ?? null);
  const deliveryId = o.deliveryId;
  if (!isId(deliveryId)) throw argError(`bad deliveryId: ${JSON.stringify(deliveryId ?? null)}`, 'deliveryId', deliveryId ?? null);
  const artifactIdsInput = o.artifactIds == null ? [] : o.artifactIds;
  const reviewIdsInput = o.reviewIds == null ? [] : o.reviewIds;
  if (!Array.isArray(artifactIdsInput)) throw argError('artifactIds must be an array', 'artifactIds', artifactIdsInput);
  if (!Array.isArray(reviewIdsInput)) throw argError('reviewIds must be an array', 'reviewIds', reviewIdsInput);
  for (const id of artifactIdsInput) if (!isId(String(id))) throw argError(`bad artifactId: ${JSON.stringify(id)}`, 'artifactIds', id);
  for (const id of reviewIdsInput) if (!isId(String(id))) throw argError(`bad reviewId: ${JSON.stringify(id)}`, 'reviewIds', id);
  const explicitFilm = o.filmHash != null ? requireHash(o.filmHash, 'filmHash') : null;
  const state = await computeTaskState(project, { taskId: o.taskId, now: o.now });
  const { task, taskId, taskRev, current, now } = state;
  const normFilm = explicitFilm ?? current.filmHash ?? null;
  const sortedArtifacts = [...new Set(artifactIdsInput.map(String))].sort();
  const sortedReviews = [...new Set(reviewIdsInput.map(String))].sort();
  const requestHash = hashCanonical({ taskId, taskRev, filmHash: normFilm, artifactIds: sortedArtifacts, reviewIds: sortedReviews });
  const deliveryAbs = await safeTaskRel(project, taskId, `${DELIVERIES_DIR}/${deliveryId}.json`);
  if (existsSync(deliveryAbs)) {
    const existing = await readJsonFile(deliveryAbs, null);
    if (!isRecord(existing)) throw new AutoEditError('delivery-id-conflict', `delivery ${deliveryId} exists but is unreadable`, { where: 'deliveryId', actual: deliveryId, exitCode: 1 });
    if (existing.requestHash && existing.requestHash === requestHash) return { ...existing, deliveryId, idempotent: true };
    throw new AutoEditError('delivery-id-conflict', `delivery ${deliveryId} already exists with a different request`, { where: 'deliveryId', actual: deliveryId, exitCode: 1 });
  }

  const hostAuthorize = o.hostAuthorize;
  const managed = o.managed === false ? false : o.managed === true ? true : (typeof hostAuthorize === 'function' || isRecord(hostAuthorize));
  const nowIso = isoNow(now);
  /** @type {any} */ let authResult = null;
  let authRef = null;
  let policyRev = o.policyRev ?? (isRecord(task.authorization) ? task.authorization.policyRev ?? null : null);
  let actor = typeof o.actor === 'string' && o.actor.trim() ? o.actor.trim() : 'agent';
  if (managed) {
    if (typeof hostAuthorize !== 'function' && !isRecord(hostAuthorize)) {
      throw new AutoEditError('authorization-required', `managed delivery ${deliveryId} needs a host authorization decision`, { where: 'hostAuthorize', exitCode: 4 });
    }
    let decision;
    if (typeof hostAuthorize === 'function') {
      try {
        decision = await hostAuthorize({
          kind: 'deliver', operation: 'deliver', taskId, taskRev, filmHash: normFilm, artifactIds: sortedArtifacts, reviewIds: sortedReviews,
          deliveryId, scope: task.scope ?? null, now: nowIso,
          requirements: state.requirements.requirements.map((r) => ({ id: r.id, kind: r.kind, required: r.required !== false, state: r.state })),
        });
      } catch (e) {
        if (e instanceof AutoEditError) throw e;
        const err = asAutoEditError(e);
        throw new AutoEditError('not-authorized', `host authorization failed: ${err.message}`, { where: 'hostAuthorize', exitCode: 4 });
      }
    } else decision = hostAuthorize;
    const allow = decision === true || (isRecord(decision) && (decision.allow === true || decision.allowed === true || decision.authorized === true || decision.granted === true || ['allow', 'allowed', 'approved', 'approve', 'grant', 'granted'].includes(String(decision.decision ?? decision.verdict ?? '').toLowerCase())));
    if (!allow) {
      const reasonText = isRecord(decision) ? decision.reason ?? decision.message ?? decision.decision ?? 'denied' : 'denied';
      throw new AutoEditError('not-authorized', `host did not authorize delivery ${deliveryId}: ${String(reasonText)}`, {
        where: 'hostAuthorize', expected: 'allow', actual: isRecord(decision) ? (decision.decision ?? decision.verdict ?? null) : decision ?? null, exitCode: 4,
        data: { deliveryId, decision: isRecord(decision) ? decision : { decision: decision ?? null } },
      });
    }
    authResult = isRecord(decision) ? decision : { decision: 'allow' };
    authRef = authResult.ref ?? authResult.authorizationRef ?? authResult.reference ?? null;
    if (policyRev == null && authResult.policyRev != null) policyRev = authResult.policyRev;
    if (!o.actor && typeof (authResult.actor ?? authResult.by) === 'string' && (authResult.actor ?? authResult.by)) actor = authResult.actor ?? authResult.by;
  }

  /** @type {any[]} */ const reasons = [];
  /** @type {any[]} */ const warnings = [];

  const revWanted = o.expectedRev ?? o.taskRev ?? null;
  if (revWanted != null && String(revWanted) !== String(taskRev)) {
    reasons.push({ kind: 'task', item: 'taskRev', code: 'stale', cause: 'task-revised', expected: taskRev, actual: revWanted });
  }
  for (const b of state.blocked) {
    reasons.push({ kind: 'task', item: `block:${b.code}${b.opId ? `:${b.opId}` : ''}`, code: 'blocked', cause: b.code, ...(b.opId ? { opId: b.opId } : {}), ...(b.phase ? { phase: b.phase } : {}), ...(b.reason ? { message: String(b.reason) } : {}) });
  }
  if (!normFilm) reasons.push({ kind: 'film', item: 'filmHash', code: 'missing', message: 'the project has no film.html to deliver' });
  else if (!current.filmHash) reasons.push({ kind: 'film', item: 'filmHash', code: 'missing', cause: 'film-missing', expected: normFilm, actual: null });
  else if (current.filmHash !== normFilm) reasons.push({ kind: 'film', item: 'filmHash', code: 'stale', cause: 'film-changed', expected: normFilm, actual: current.filmHash });

  for (const r of state.requirements.requirements) {
    if (r.state === 'pass') continue;
    const required = r.required !== false;
    if (!required) {
      warnings.push({ kind: 'requirement', item: r.id, state: r.state, reason: r.reason ?? null });
      continue;
    }
    if (r.state === 'fail') {
      reasons.push({ kind: 'requirement', item: r.id, code: 'unmet', cause: r.reason ?? 'requirement-failed', ...(r.expected !== undefined ? { expected: r.expected } : {}), ...(r.actual !== undefined ? { actual: r.actual } : {}), ...(r.message ? { message: r.message } : {}) });
    } else if (r.state === 'stale') {
      reasons.push({ kind: 'requirement', item: r.id, code: 'stale', cause: r.reason ?? 'requirement-stale', ...(r.message ? { message: r.message } : {}) });
    } else {
      reasons.push({ kind: 'requirement', item: r.id, code: 'unknown', cause: r.reason ?? `requirement-${r.state}`, ...(r.message ?? r.detail ? { message: r.message ?? r.detail } : {}) });
    }
  }

  /** @type {string[]} */ let selectedArtifacts = [];
  if (sortedArtifacts.length) {
    selectedArtifacts = [...sortedArtifacts];
    for (const id of selectedArtifacts) {
      const rec = state.artifactRecords.find((a) => a.artifactId === id);
      if (!rec) { reasons.push({ kind: 'artifact', item: id, code: 'missing', cause: 'artifact-missing' }); continue; }
      const ast = state.artifactStates.find((a) => a.artifactId === id);
      const dls = state.deliverables.filter((d) => d.axis === 'file' && d.candidateArtifactIds.includes(id));
      if (!dls.length) reasons.push({ kind: 'artifact', item: id, code: 'mismatch', cause: 'not-a-deliverable', message: `artifact ${id} does not satisfy any task deliverable` });
      const filmBad = Boolean(rec.filmHash && normFilm && rec.filmHash !== normFilm);
      if (ast && !ast.current) {
        const ar = ast.reasons ?? [];
        const isStale = filmBad || ar.some((r) => r.code === 'stale');
        reasons.push({ kind: 'artifact', item: id, code: isStale ? 'stale' : 'unknown', cause: filmBad ? 'artifact-film-mismatch' : (ar[0]?.cause ?? ar[0]?.code ?? 'artifact-not-current'), ...(ar.length ? { reasons: ar } : {}), ...(filmBad ? { expected: normFilm, actual: rec.filmHash } : {}) });
      } else if (filmBad) {
        reasons.push({ kind: 'artifact', item: id, code: 'stale', cause: 'artifact-film-mismatch', expected: normFilm, actual: rec.filmHash });
      }
    }
    for (const d of state.deliverables) {
      if (d.axis !== 'file') continue;
      const chosen = selectedArtifacts.filter((id) => d.candidateArtifactIds.includes(id));
      if (!chosen.length) { reasons.push({ kind: 'deliverable', item: d.id, code: 'missing', cause: 'artifact-missing', ...(d.path ? { path: d.path } : {}) }); continue; }
      if (!d.matchByPath && chosen.length > 1) reasons.push({ kind: 'deliverable', item: d.id, code: 'ambiguous', cause: 'multiple-artifacts', candidateArtifactIds: chosen });
    }
  } else {
    for (const d of state.deliverables) {
      if (d.axis !== 'file') continue;
      const currentCands = d.candidateArtifactIds.filter((id) => state.artifactStates.find((a) => a.artifactId === id)?.current);
      if (!d.matchByPath && currentCands.length > 1) {
        reasons.push({ kind: 'deliverable', item: d.id, code: 'ambiguous', cause: 'multiple-artifacts', candidateArtifactIds: currentCands });
        continue;
      }
      if (!d.artifactId) { reasons.push({ kind: 'deliverable', item: d.id, code: 'missing', cause: 'artifact-missing', ...(d.path ? { path: d.path } : {}), ...(d.kind ? { deliverableKind: d.kind } : {}) }); continue; }
      if (!d.artifactCurrent) {
        const isStale = d.state === 'stale';
        reasons.push({ kind: 'artifact', item: d.artifactId, code: isStale ? 'stale' : 'unknown', cause: d.reason ?? 'artifact-not-current', deliverable: d.id });
        continue;
      }
      if (!selectedArtifacts.includes(d.artifactId)) selectedArtifacts.push(d.artifactId);
    }
    selectedArtifacts = [...new Set(selectedArtifacts)].sort();
  }

  const reviewById = new Map(state.reviewStates.map((r) => [r.reviewId, r]));
  for (const r of state.reviewStates) if (r.corrupt) reasons.push({ kind: 'review', item: r.reviewId, code: 'missing', cause: r.code ?? 'review-corrupt' });
  const addReviewReasons = (/** @type {any} */ rev, /** @type {string} */ itemKind, /** @type {string} */ item) => {
    if (rev.corrupt) { reasons.push({ kind: itemKind, item, code: 'missing', cause: rev.code ?? 'review-corrupt' }); return false; }
    if (!rev.fresh) { reasons.push({ kind: itemKind, item, code: 'stale', cause: rev.staleReasons[0]?.cause ?? 'review-stale', reasons: rev.staleReasons }); return false; }
    let ok = true;
    if (rev.failedChecks.length) { reasons.push({ kind: itemKind, item, code: 'unmet', cause: 'check-failed', checks: rev.failedChecks }); ok = false; }
    if (rev.blockingFailed.length) { reasons.push({ kind: itemKind, item, code: 'blocked', cause: 'assessment-failed', assessments: rev.blockingFailed }); ok = false; }
    if (rev.unknownChecks.length) { reasons.push({ kind: itemKind, item, code: 'unknown', cause: 'check-unknown', checks: rev.unknownChecks }); ok = false; }
    if (rev.blockingOpen.length) { reasons.push({ kind: itemKind, item, code: 'unknown', cause: 'assessment-open', assessments: rev.blockingOpen }); ok = false; }
    return ok;
  };

  /** @type {string[]} */ let selectedReviews = [];
  if (sortedReviews.length) {
    selectedReviews = [...sortedReviews];
    for (const id of selectedReviews) {
      const rev = reviewById.get(id);
      if (!rev) { reasons.push({ kind: 'review', item: id, code: 'missing', cause: 'review-missing' }); continue; }
      addReviewReasons(rev, 'review', id);
    }
    for (const d of state.deliverables) {
      if (d.axis === 'project') {
        const covers = selectedReviews.some((id) => { const r = reviewById.get(id); return r && !r.corrupt && r.targetKey === 'main'; });
        if (!covers) reasons.push({ kind: 'review', item: `${d.id}:main`, code: 'missing', cause: 'review-missing', deliverable: d.id, target: 'main' });
      } else {
        const dArtifacts = selectedArtifacts.filter((id) => d.candidateArtifactIds.includes(id));
        const covers = dArtifacts.some((aid) => selectedReviews.some((rid) => { const r = reviewById.get(rid); return r && !r.corrupt && r.targetKey === `artifact:${aid}`; }));
        if (!covers) reasons.push({ kind: 'review', item: `${d.id}:artifact`, code: 'missing', cause: 'review-missing', deliverable: d.id });
      }
    }
  } else {
    for (const d of state.deliverables) {
      if (d.axis === 'project') {
        const rev = state.mainLatest;
        if (!rev) { reasons.push({ kind: 'review', item: `${d.id}:main`, code: 'missing', cause: 'review-missing', deliverable: d.id, target: 'main' }); continue; }
        const ok = addReviewReasons(rev, 'review', rev.reviewId);
        if (ok && !selectedReviews.includes(rev.reviewId)) selectedReviews.push(rev.reviewId);
      } else {
        const dArtifacts = selectedArtifacts.filter((id) => d.candidateArtifactIds.includes(id));
        if (!dArtifacts.length) {
          if (!reasons.some((r) => (r.kind === 'deliverable' || r.kind === 'artifact') && r.deliverable === d.id)) {
            reasons.push({ kind: 'review', item: d.id, code: 'missing', cause: 'review-missing', deliverable: d.id });
          }
          continue;
        }
        for (const aid of dArtifacts) {
          const rev = state.groups.get(`artifact:${aid}`)?.latest ?? null;
          if (!rev) { reasons.push({ kind: 'review', item: `artifact:${aid}`, code: 'missing', cause: 'review-missing', deliverable: d.id, target: `artifact:${aid}` }); continue; }
          const ok = addReviewReasons(rev, 'review', rev.reviewId);
          if (ok && !selectedReviews.includes(rev.reviewId)) selectedReviews.push(rev.reviewId);
        }
      }
    }
    selectedReviews = [...new Set(selectedReviews)].sort();
  }

  const uniqueReasons = dedupeReasons(reasons);
  const guessStatus = uniqueReasons.some((r) => r.code === 'blocked') ? 'blocked'
    : uniqueReasons.some((r) => r.code === 'stale') ? 'stale'
      : uniqueReasons.some((r) => r.code === 'unmet') ? 'needs-revision'
        : uniqueReasons.length ? 'pending' : 'ready';
  const reqSummary = state.requirements.requirements.map((r) => ({ id: r.id, kind: r.kind, required: r.required !== false, state: r.state, ...(r.reason ? { reason: r.reason } : {}), ...(r.nextActions ? { nextActions: r.nextActions } : {}) }));
  const dlSummary = state.deliverables.map((d) => ({ id: d.id, kind: d.kind, axis: d.axis, ...(d.path ? { path: d.path } : {}), artifactId: d.artifactId ?? null, state: d.state, reason: d.reason ?? null }));

  if (!managed) {
    return {
      schema: TASK_REVIEW_SCHEMA,
      kind: 'delivery-report',
      taskId, taskRev, deliveryId,
      managed: false, delivered: false, ready: uniqueReasons.length === 0, status: guessStatus,
      filmHash: normFilm, filmRev: normFilm ? filmRevOf(normFilm) : null,
      artifactIds: selectedArtifacts, reviewIds: selectedReviews,
      reasons: uniqueReasons, warnings,
      requirements: reqSummary, deliverables: dlSummary,
      ...(o.note != null ? { note: String(o.note) } : {}),
      nextActions: uniqueReasons.length ? ['resolve-delivery-reasons'] : ['deliver-managed'],
      at: nowIso,
    };
  }
  if (uniqueReasons.length) {
    throw new AutoEditError('delivery-refused', `delivery ${deliveryId} refused: ${uniqueReasons.length} condition(s) not met (${[...new Set(uniqueReasons.map((r) => r.code))].join(', ')})`, {
      where: 'deliver', expected: 'all delivery conditions met', actual: { reasons: uniqueReasons }, exitCode: 1,
      data: { deliveryId, taskId, taskRev, filmHash: normFilm, status: guessStatus, reasons: uniqueReasons, artifactIds: selectedArtifacts, reviewIds: selectedReviews },
    });
  }
  const receipt = {
    schema: TASK_DELIVERY_SCHEMA,
    deliveryId, taskId, taskRev,
    filmHash: normFilm, filmRev: filmRevOf(/** @type {string} */ (normFilm)),
    artifactIds: selectedArtifacts, reviewIds: selectedReviews,
    delivered: true, managed: true,
    actor, policyRev, via: 'host',
    ...(authRef ? { authorizationRef: String(authRef) } : {}),
    authorization: { decision: 'allow', ...(authRef ? { ref: String(authRef) } : {}) },
    requestHash,
    ...(o.note != null ? { note: String(o.note) } : {}),
    ...(warnings.length ? { warnings } : {}),
    requirements: state.requirements.requirements.map((r) => ({ id: r.id, kind: r.kind, required: r.required !== false, state: r.state })),
    artifacts: selectedArtifacts.map((id) => { const a = state.artifactRecords.find((x) => x.artifactId === id) ?? {}; return { artifactId: id, path: a.path ?? null, fileHash: a.fileHash ?? null, filmHash: a.filmHash ?? null }; }),
    reviews: selectedReviews.map((id) => { const r = state.reviewStates.find((x) => x.reviewId === id); return { reviewId: id, target: r?.target ?? null }; }),
    nextActions: ['mark-task-completed'],
    at: nowIso,
    deliveredAt: nowIso,
  };
  await writeJsonAt(deliveryAbs, receipt);
  return receipt;
}

/* ── SPEC-031 §2.1 aliases ─────────────────────────────────────────────────── */

export const recordAssessment = assessTaskReview;
export const deliveryStatus = taskReviewStatus;

/**
 * Combined observe-and-assess entry point (SPEC-031 §2.1). Options are `runTaskReview` options plus an optional
 * `assess`, `assessment` or `input` value (one assessment input object, an array, or `{ assessments: [...] }`).
 * Without one it returns the review record. With one it runs the review, appends the assessments through
 * `assessTaskReview`, and returns the merged review (`assessments` and `review.assessments` include the events;
 * `assessment` is the single event when exactly one was submitted).
 * @param {string} root
 * @param {any} [options]
 */
export async function observeResult(root, options = /** @type {any} */ ({})) {
  const o = isRecord(options) ? options : {};
  const { assess: _assess, assessment, input, ...rest } = o;
  const review = await runTaskReview(root, rest);
  const a = assessment ?? input;
  if (a == null) return review;
  const result = await assessTaskReview(root, { taskId: review.taskId, reviewId: review.reviewId, input: a, now: rest.now });
  return {
    ...result.review,
    reviewId: result.reviewId,
    assessment: result.assessment,
    assessments: result.assessments,
    written: result.written,
    deduplicated: result.deduplicated,
    review: result.review,
    delivery: result.review.delivery ?? 'pending',
  };
}

/* ── CLI ───────────────────────────────────────────────────────────────────── */

export const TASK_REVIEW_CLI_HELP = `openfilm task review — run, assess and inspect task review rounds

usage:
  openfilm task review run --task <taskId> [options]
  openfilm task review assess --task <taskId> --review <reviewId> [options]
  openfilm task review status --task <taskId> [options]
  openfilm task review help

options for run:
  --task <taskId>            task to review (required)
  --target <spec>            main (default), candidate:<candidateId> or artifact:<artifactId>
  --range <from:to>          review a timeline window (timeline scope)
  --scope <axis|json>        scope object; a bare word becomes {"axis": "<word>"}
  --provided <ref>           material the reviewer was shown; repeatable
  --modality <name>          modality for --provided (file, image, audio, video, text)
  --check <id>=<state>       extra check; state is pass, fail, unknown, skip or unreviewed; repeatable
  --deps <path>              project dependency to hash with the review; repeatable
  --review-id <id>           explicit review id (records are immutable; an existing id is refused)
  --actor <name>             who ran the review (default agent)
  --policy-rev <rev>         authorization policy revision to bind
  --note <text>              free-form note
  --root <dir>               project folder (default: nearest folder with film.html)
  --json                     print one JSON line

options for assess:
  --task <taskId>            task id (required)
  --review <reviewId>        review to assess (required)
  --question <text>          question being assessed (required without --input)
  --answer <text>            free-form answer
  --state <state>            pass, fail, unknown, unreviewed or partial
  --by <agent|human|host>    who answered (default agent)
  --ref <ref>                evidence reference; repeatable
  --window <from:to>         coverage window inside the target timeline
  --reason <text>            reason for the state
  --basis <text>             basis for the judgement
  --blocking                 the assessment blocks delivery unless it passes
  --event-id <id>            explicit event id; replaying the same content is idempotent
  --input <json|@file>       full assessment input (one object, an array, or {"assessments": [...]})
  --actor <name>             actor recorded on the event
  --root <dir>               project folder
  --json                     print one JSON line

options for status:
  --task <taskId>            task id (required)
  --root <dir>               project folder
  --json                     print one JSON line

exit status: 0 ok, 1 the review or delivery was refused, 2 usage or project error`;

export const TASK_DELIVER_CLI_HELP = `openfilm task deliver — authorize and record a task delivery

usage:
  openfilm task deliver --task <taskId> --delivery-id <id> [options]
  openfilm task deliver help

options:
  --task <taskId>        task to deliver (required)
  --delivery-id <id>     idempotency key for this delivery (required)
  --film-hash <sha256>   film hash the host reviewed (default: current film.html)
  --expected-rev <rev>   task revision the host expects; a mismatch refuses the delivery
  --artifact <id>        artifact to deliver; repeatable (default: latest current artifact per deliverable)
  --review <id>          review to cite; repeatable (default: latest fresh review per deliverable)
  --managed              require host authorization and write a delivery receipt
  --unmanaged            report readiness only; never writes a receipt
  --note <text>          free-form note stored on the receipt
  --root <dir>           project folder (default: nearest folder with film.html)
  --json                 print one JSON line

A delivery is managed only when the host supplies an authorization decision (io.hostAuthorize) or --managed is
given; without either, deliver runs as an unmanaged readiness report and writes nothing. Managed delivery needs a
host authorization that allows the exact request; a missing authorizer or a denial exits 4. Every condition is
re-derived from disk at delivery time: fresh reviews for every deliverable, current artifacts, met requirements,
no pending operations, no blocking assessments and a matching task revision.

exit status: 0 delivered or ready report, 1 refused or not ready, 2 usage or project error, 4 not authorized`;

/** @param {any} io @param {boolean} isErr @param {string} line */
function ioLine(io, isErr, line) {
  const sink = isErr ? (io?.err ?? process.stderr) : (io?.out ?? process.stdout);
  if (typeof sink === 'function') sink(line);
  else sink.write(String(line) + '\n');
}

/**
 * Flag parser: `--name value`, `--name=value`, boolean flags, repeatable values and positionals.
 * @param {string[]} rest
 * @param {{ values?: string[], repeat?: string[], flags?: string[], allowPositionals?: boolean }} spec
 */
function parseFlags(rest, { values = [], repeat = [], flags = [], allowPositionals = false } = {}) {
  /** @type {Record<string, any>} */
  const out = { _: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--') { out._.push(...rest.slice(i + 1)); break; }
    if (arg === '-h') { out.help = true; continue; }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
      if (name === 'help') { out.help = true; continue; }
      if (flags.includes(name)) {
        if (inline !== undefined) throw argError(`--${name} does not take a value`, `--${name}`, inline);
        out[name] = true;
        continue;
      }
      if (repeat.includes(name)) {
        let value = inline;
        if (value === undefined) {
          if (i + 1 >= rest.length || rest[i + 1].startsWith('--')) throw argError(`--${name} needs a value`, `--${name}`);
          value = rest[++i];
        }
        if (!Array.isArray(out[name])) out[name] = [];
        out[name].push(value);
        continue;
      }
      if (!values.includes(name)) throw argError(`unknown option --${name}`, `--${name}`);
      let value = inline;
      if (value === undefined) {
        if (i + 1 >= rest.length || rest[i + 1].startsWith('--')) throw argError(`--${name} needs a value`, `--${name}`);
        value = rest[++i];
      }
      out[name] = value;
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') throw argError(`unknown option ${arg}`, arg);
    out._.push(arg);
    if (!allowPositionals) throw argError(`unexpected argument ${arg}`, arg);
  }
  return out;
}

/** @param {string} cwd @param {string | undefined} rootOpt */
function resolveCliRoot(cwd, rootOpt) {
  const base = typeof cwd === 'string' && cwd ? cwd : process.cwd();
  if (typeof rootOpt === 'string' && rootOpt.trim()) return resolve(base, rootOpt);
  return findProjectRoot(base);
}

/** @param {any} review */
function reviewHuman(review) {
  const t = review.target ?? { kind: 'main' };
  const tlabel = t.kind === 'main' ? 'main' : `${t.kind}:${t.id}`;
  const lines = [];
  lines.push(`task review ${review.reviewId} - task ${review.taskId} rev ${review.taskRev} - target ${tlabel}`);
  lines.push(`film ${t.filmHash ?? 'unknown'} (${t.filmRev ?? 'unknown'})`);
  const counts = { pass: 0, fail: 0, unknown: 0, skip: 0, unreviewed: 0 };
  const checks = Array.isArray(review.checks) ? review.checks : [];
  for (const c of checks) if (c && c.state in counts) counts[c.state] += 1;
  lines.push(`checks: ${checks.length} (${counts.pass} pass, ${counts.fail} fail, ${counts.unknown} unknown, ${counts.unreviewed} unreviewed, ${counts.skip} skip)`);
  for (const c of checks) {
    if (!c || c.state === 'pass') continue;
    lines.push(`  ${String(c.state).toUpperCase().padEnd(10)} ${c.id}${c.reason ? ` - ${c.reason}` : ''}`);
  }
  const ch = review.channels ?? {};
  lines.push(`channels: text=${ch.text ? 'yes' : 'no'} image=${ch.image ? 'yes' : 'no'} audio=${ch.audio ? 'yes' : 'no'} video=${ch.video ? 'yes' : 'no'}`);
  const sc = review.scope ?? {};
  lines.push(`scope: ${sc.axis ?? 'project'}${Array.isArray(sc.range) ? ` [${sc.range[0]}, ${sc.range[1]}]` : ''}`);
  lines.push(`assessments: ${Array.isArray(review.assessments) ? review.assessments.length : 0}`);
  lines.push(`review: .film/auto-edit/tasks/${review.taskId}/reviews/${review.reviewId}.json`);
  return lines.join('\n');
}

/** @param {any} result */
function assessHuman(result) {
  return [
    `task assessment ${(result.eventIds ?? []).join(', ')} - review ${result.reviewId} - task ${result.taskId}`,
    `events written: ${result.written}, deduplicated: ${result.deduplicated}`,
    `assessments on review: ${Array.isArray(result.assessments) ? result.assessments.length : 0}`,
  ].join('\n');
}

/** @param {any} st */
function statusHuman(st) {
  const lines = [`task ${st.taskId} rev ${st.taskRev} - status ${st.status}`];
  lines.push(`film ${st.film?.filmHash ?? 'none'} (${st.film?.filmRev ?? 'unknown'})`);
  if (st.blocked?.length) { lines.push('blocked:'); for (const b of st.blocked) lines.push(`  ${b.code}${b.opId ? ` ${b.opId}` : ''}${b.reason ? ` - ${b.reason}` : ''}`); }
  if (st.stale?.length) { lines.push('stale:'); for (const s of st.stale) lines.push(`  ${s.code}${s.reviewId ? ` ${s.reviewId}` : ''}${s.target ? ` (${s.target})` : ''}`); }
  if (st.needsRevision?.length) { lines.push('needs-revision:'); for (const n of st.needsRevision) lines.push(`  ${n.code}${n.reviewId ? ` ${n.reviewId}` : ''}${Array.isArray(n.requirements) ? ` - ${n.requirements.map((r) => r.id).join(', ')}` : ''}`); }
  if (st.pending?.length) { lines.push('pending:'); for (const p of st.pending) lines.push(`  ${p.code}${p.reviewId ? ` ${p.reviewId}` : ''}${Array.isArray(p.requirements) ? ` - ${p.requirements.map((r) => r.id).join(', ')}` : ''}`); }
  if (Array.isArray(st.deliverables) && st.deliverables.length) lines.push(`deliverables: ${st.deliverables.map((d) => `${d.id}=${d.state}${d.reason ? `(${d.reason})` : ''}`).join(', ')}`);
  if (Array.isArray(st.requirements?.requirements) && st.requirements.requirements.length) lines.push(`requirements: ${st.requirements.requirements.map((r) => `${r.id}=${r.state}`).join(', ')}`);
  if (st.delivery?.deliveryId) lines.push(`delivery: ${st.delivery.deliveryId} (${st.delivery.deliveredAt ?? st.delivery.at ?? ''})`);
  lines.push(`next: ${(st.nextActions ?? []).join(', ') || 'none'}`);
  return lines.join('\n');
}

/** @param {any} r @param {string | null} receiptPath */
function deliverHuman(r, receiptPath) {
  const lines = [];
  const mode = r.managed ? 'managed' : 'unmanaged';
  const outcome = r.delivered ? 'delivered' : r.ready ? 'ready' : 'not ready';
  lines.push(`task deliver ${r.deliveryId} - task ${r.taskId} rev ${r.taskRev} - ${mode} - ${outcome}`);
  lines.push(`film ${r.filmHash ?? 'none'}${r.filmRev ? ` (${r.filmRev})` : ''}`);
  lines.push(`artifacts: ${(r.artifactIds ?? []).join(', ') || 'none'}`);
  lines.push(`reviews: ${(r.reviewIds ?? []).join(', ') || 'none'}`);
  if (Array.isArray(r.reasons) && r.reasons.length) {
    lines.push('reasons:');
    for (const x of r.reasons) lines.push(`  [${x.code}] ${x.kind ?? ''} ${x.item ?? ''}${x.cause ? ` - ${x.cause}` : ''}${x.message ? `: ${x.message}` : ''}`);
  }
  if (receiptPath) lines.push(`receipt: ${receiptPath}`);
  if (Array.isArray(r.nextActions) && r.nextActions.length) lines.push(`next: ${r.nextActions.join(', ')}`);
  return lines.join('\n');
}

/**
 * Run one `openfilm task review` invocation (argv after `task review`, including `--json`).
 * Exit status: 0 ok, 1 review/assessment refused or failed, 2 usage or project error.
 * @param {string[]} argv
 * @param {{ cwd?: string, out?: ((line: string) => void) | NodeJS.WritableStream, err?: ((line: string) => void) | NodeJS.WritableStream, env?: Record<string, string | undefined>, now?: number | Date }} [io]
 */
export async function taskReviewCli(argv = [], io = {}) {
  const raw = Array.isArray(argv) ? argv.map(String) : [];
  const json = raw.includes('--json');
  const args = raw.filter((a) => a !== '--json');
  const cwd = /** @type {any} */ (io)?.cwd ?? process.cwd();
  const env = /** @type {any} */ (io)?.env ?? process.env;
  const now = /** @type {any} */ (io)?.now;
  const first = args[0] ?? '';
  let sub;
  let rest;
  if (['run', 'assess', 'status', 'help'].includes(first)) { sub = first; rest = args.slice(1); }
  else if (first === '' || first.startsWith('-')) { sub = 'run'; rest = args; }
  else { sub = first; rest = args.slice(1); }
  const command = sub === 'run' ? 'task review run' : sub === 'help' ? 'task review' : `task review ${sub}`;
  try {
    if (sub === 'help' || args.includes('--help') || args.includes('-h')) {
      if (json) ioLine(io, false, JSON.stringify(envelope({ schema: TASK_ENVELOPE_SCHEMA, command: 'task review', status: 'ok', data: { usage: TASK_REVIEW_CLI_HELP } })));
      else ioLine(io, false, TASK_REVIEW_CLI_HELP);
      return 0;
    }
    if (!['run', 'assess', 'status'].includes(sub)) throw argError(`unknown task review subcommand "${first}"; expected run, assess, status or help`, 'subcommand', first);

    if (sub === 'run') {
      const opts = parseFlags(rest, {
        values: ['task', 'target', 'range', 'timeline-range', 'scope', 'note', 'actor', 'policy-rev', 'review-id', 'root', 'modality'],
        repeat: ['provided', 'check', 'deps'],
      });
      if (typeof opts.task !== 'string' || !opts.task.trim()) throw argError('task review run needs --task <taskId>', '--task');
      if (opts.modality !== undefined && !String(opts.modality).trim()) throw argError('--modality must not be empty', '--modality', opts.modality);
      const root = resolveCliRoot(cwd, opts.root);
      const provided = (Array.isArray(opts.provided) ? opts.provided : []).map((ref) => ({ ref: String(ref), modality: opts.modality == null ? 'file' : String(opts.modality) }));
      const checks = (Array.isArray(opts.check) ? opts.check : []).map((text) => {
        const s = String(text);
        const eq = s.indexOf('=');
        if (eq < 1) throw argError(`--check expects <id>=<state>, not ${JSON.stringify(s)}`, '--check', s);
        const id = s.slice(0, eq);
        const state = s.slice(eq + 1);
        if (!CHECK_STATES.has(state)) throw argError(`--check state must be pass, fail, unknown, skip or unreviewed, not ${JSON.stringify(state)}`, '--check', state);
        return { id, state, by: 'host' };
      });
      let scope;
      if (opts.scope !== undefined) {
        const text = String(opts.scope).trim();
        if (text.startsWith('{')) {
          try { scope = JSON.parse(text); } catch { throw argError('--scope JSON is not valid JSON', '--scope', opts.scope); }
        } else if (text) scope = { axis: text };
        else throw argError('--scope must not be empty', '--scope', opts.scope);
      }
      const review = await runTaskReview(root, {
        taskId: opts.task,
        ...(opts.target !== undefined ? { target: opts.target } : {}),
        ...(opts.range !== undefined ? { timelineRange: opts.range } : {}),
        ...(opts['timeline-range'] !== undefined ? { timelineRange: opts['timeline-range'] } : {}),
        ...(scope !== undefined ? { scope } : {}),
        provided,
        ...(opts.deps !== undefined ? { deps: opts.deps } : {}),
        checks,
        ...(opts['review-id'] !== undefined ? { reviewId: opts['review-id'] } : {}),
        ...(opts.actor !== undefined ? { actor: opts.actor } : {}),
        ...(opts['policy-rev'] !== undefined ? { policyRev: opts['policy-rev'] } : {}),
        ...(opts.note !== undefined ? { note: opts.note } : {}),
        ...(now !== undefined ? { now } : {}),
      });
      if (json) ioLine(io, false, JSON.stringify(envelope({ schema: TASK_ENVELOPE_SCHEMA, command: 'task review run', status: 'ok', data: review, nextActions: ['task-review-status', 'task-review-assess'] })));
      else ioLine(io, false, reviewHuman(review));
      return 0;
    }

    if (sub === 'assess') {
      const opts = parseFlags(rest, {
        values: ['task', 'review', 'question', 'answer', 'state', 'by', 'reason', 'basis', 'window', 'event-id', 'input', 'actor', 'root'],
        repeat: ['ref'],
        flags: ['blocking'],
      });
      if (typeof opts.task !== 'string' || !opts.task.trim()) throw argError('task review assess needs --task <taskId>', '--task');
      if (typeof opts.review !== 'string' || !opts.review.trim()) throw argError('task review assess needs --review <reviewId>', '--review');
      const root = resolveCliRoot(cwd, opts.root);
      /** @type {any} */
      let input;
      if (opts.input !== undefined) {
        const text = String(opts.input);
        let rawText = text;
        if (text.startsWith('@')) {
          try { rawText = await readFile(resolve(cwd, text.slice(1)), 'utf8'); }
          catch { throw argError(`--input file ${text.slice(1)} is not readable`, '--input', text); }
        }
        try { input = JSON.parse(rawText); }
        catch { throw argError('--input is not valid JSON', '--input', text); }
      } else {
        if (typeof opts.question !== 'string' || !opts.question.trim()) throw argError('task review assess needs --question <text> or --input <json|@file>', '--question');
        input = {
          question: opts.question,
          ...(opts.answer !== undefined ? { answer: opts.answer } : {}),
          ...(opts.state !== undefined ? { state: opts.state } : {}),
          ...(opts.by !== undefined ? { by: opts.by } : {}),
          ...(Array.isArray(opts.ref) ? { refs: opts.ref.map(String) } : {}),
          ...(opts.window !== undefined ? { window: opts.window } : {}),
          ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
          ...(opts.basis !== undefined ? { basis: opts.basis } : {}),
          ...(opts.blocking === true ? { blocking: true } : {}),
          ...(opts['event-id'] !== undefined ? { eventId: opts['event-id'] } : {}),
        };
      }
      const result = await assessTaskReview(root, { taskId: opts.task, reviewId: opts.review, input, ...(opts.actor !== undefined ? { actor: opts.actor } : {}), ...(now !== undefined ? { now } : {}) });
      if (json) ioLine(io, false, JSON.stringify(envelope({ schema: TASK_ENVELOPE_SCHEMA, command: 'task review assess', status: 'ok', data: result, nextActions: ['task-review-status'] })));
      else ioLine(io, false, assessHuman(result));
      return 0;
    }

    const opts = parseFlags(rest, { values: ['task', 'root'] });
    if (typeof opts.task !== 'string' || !opts.task.trim()) throw argError('task review status needs --task <taskId>', '--task');
    const root = resolveCliRoot(cwd, opts.root);
    const st = await taskReviewStatus(root, { taskId: opts.task, env, ...(now !== undefined ? { now } : {}) });
    if (json) ioLine(io, false, JSON.stringify(envelope({ schema: TASK_ENVELOPE_SCHEMA, command: 'task review status', status: 'ok', data: st, nextActions: st.nextActions ?? [] })));
    else ioLine(io, false, statusHuman(st));
    return 0;
  } catch (e) {
    const err = asAutoEditError(e);
    if (json) ioLine(io, false, JSON.stringify(errorEnvelope({ schema: TASK_ENVELOPE_SCHEMA, command, error: err, data: err.data ?? null })));
    else ioLine(io, true, `openfilm ${command}: ${err.code}: ${err.message}`);
    return typeof err.exitCode === 'number' ? err.exitCode : 1;
  }
}

/**
 * Run one `openfilm task deliver` invocation (argv after `task deliver`, including `--json`).
 * Exit status: 0 delivered or ready report, 1 refused or unmanaged not ready, 2 usage or project error, 4 not authorized.
 * @param {string[]} argv
 * @param {{ cwd?: string, out?: ((line: string) => void) | NodeJS.WritableStream, err?: ((line: string) => void) | NodeJS.WritableStream, env?: Record<string, string | undefined>, now?: number | Date, hostAuthorize?: any, managed?: boolean }} [io]
 */
export async function taskDeliverCli(argv = [], io = {}) {
  const raw = Array.isArray(argv) ? argv.map(String) : [];
  const json = raw.includes('--json');
  const args = raw.filter((a) => a !== '--json');
  const cwd = /** @type {any} */ (io)?.cwd ?? process.cwd();
  const now = /** @type {any} */ (io)?.now;
  const first = args[0] ?? '';
  const rest = first === 'deliver' ? args.slice(1) : args;
  const command = 'task deliver';
  try {
    if (first === 'help' || args.includes('--help') || args.includes('-h')) {
      if (json) ioLine(io, false, JSON.stringify(envelope({ schema: TASK_ENVELOPE_SCHEMA, command, status: 'ok', data: { usage: TASK_DELIVER_CLI_HELP } })));
      else ioLine(io, false, TASK_DELIVER_CLI_HELP);
      return 0;
    }
    if (first && first !== 'deliver' && !first.startsWith('-')) throw argError(`unknown task deliver subcommand "${first}"; expected deliver or help`, 'subcommand', first);
    const opts = parseFlags(rest, {
      values: ['task', 'delivery-id', 'delivery', 'film-hash', 'film', 'expected-rev', 'task-rev', 'note', 'root'],
      repeat: ['artifact', 'review'],
      flags: ['managed', 'unmanaged'],
    });
    if (opts.managed === true && opts.unmanaged === true) throw argError('--managed and --unmanaged are mutually exclusive', '--managed');
    if (typeof opts.task !== 'string' || !opts.task.trim()) throw argError('task deliver needs --task <taskId>', '--task');
    const deliveryId = opts['delivery-id'] ?? opts.delivery;
    if (typeof deliveryId !== 'string' || !deliveryId.trim()) throw argError('task deliver needs --delivery-id <id>', '--delivery-id');
    const root = resolveCliRoot(cwd, opts.root);
    const filmHash = opts['film-hash'] ?? opts.film;
    const expectedRev = opts['expected-rev'] ?? opts['task-rev'];
    const artifactIds = Array.isArray(opts.artifact) ? opts.artifact.map(String) : [];
    const reviewIds = Array.isArray(opts.review) ? opts.review.map(String) : [];
    const ioManaged = /** @type {any} */ (io)?.managed;
    const managedOpt = opts.managed === true ? true : opts.unmanaged === true ? false : ioManaged;
    const result = await deliverTask(root, {
      taskId: opts.task,
      deliveryId,
      ...(filmHash !== undefined ? { filmHash } : {}),
      ...(expectedRev !== undefined ? { expectedRev } : {}),
      artifactIds,
      reviewIds,
      hostAuthorize: /** @type {any} */ (io)?.hostAuthorize,
      ...(managedOpt !== undefined ? { managed: managedOpt } : {}),
      ...(opts.note !== undefined ? { note: opts.note } : {}),
      ...(now !== undefined ? { now } : {}),
    });
    if (json) {
      ioLine(io, false, JSON.stringify(envelope({ schema: TASK_ENVELOPE_SCHEMA, command, status: 'ok', data: result, nextActions: result.nextActions ?? [] })));
    } else {
      const receiptRel = result.delivered ? `.film/auto-edit/tasks/${result.taskId}/deliveries/${result.deliveryId}.json` : null;
      ioLine(io, false, deliverHuman(result, receiptRel));
    }
    if (result.managed) return 0;
    return result.ready ? 0 : 1;
  } catch (e) {
    const err = asAutoEditError(e);
    if (json) ioLine(io, false, JSON.stringify(errorEnvelope({ schema: TASK_ENVELOPE_SCHEMA, command, error: err, data: err.data ?? null })));
    else ioLine(io, true, `openfilm ${command}: ${err.code}: ${err.message}`);
    return typeof err.exitCode === 'number' ? err.exitCode : 1;
  }
}

export default taskReviewCli;
