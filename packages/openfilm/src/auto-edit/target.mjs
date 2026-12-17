// @ts-check
/**
 * Target resolution for auto-edit reads (SPEC-031 §3.1, §6.2): the main film, a trial candidate, or a saved
 * artifact. Every read names exactly one target and reports the content identity it actually resolved; a missing
 * candidate or artifact is an error, never a silent fallback to the main film.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { AutoEditError, FILM_FILE, filmHashOf, filmRevOf, safeProjectPath } from './core.mjs';

export const TASKS_DIR = '.film/auto-edit/tasks';
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** @param {unknown} value @returns {value is string} */
const isId = (value) => typeof value === 'string' && ID_PATTERN.test(value) && !value.includes('..');

/** @param {string} root @param {string} rel */
const posixRel = (root, rel) => relative(root, rel).split(sep).join('/');

/**
 * Parse a target reference: `'main'`, `'candidate:<id>'`, `'artifact:<id>'`, or an object
 * `{ kind, id?, candidateId?, artifactId?, taskId?, trialId? }`. Throws `invalid-target` (exit 2) on bad input.
 * @param {unknown} spec
 * @param {{ taskId?: string | null }} [opts]
 * @returns {{ kind: 'main' } | { kind: 'candidate', id: string, taskId: string | null, trialId: string | null } | { kind: 'artifact', id: string, taskId: string | null }}
 */
export function parseTarget(spec, opts = {}) {
  const defaultTask = opts.taskId == null ? null : String(opts.taskId);
  if (defaultTask != null && !isId(defaultTask)) {
    throw new AutoEditError('invalid-target', `bad task id: ${JSON.stringify(defaultTask)}`, { where: 'taskId', exitCode: 2 });
  }
  if (spec == null || spec === 'main') return { kind: 'main' };
  if (typeof spec === 'string') {
    if (spec === 'main') return { kind: 'main' };
    const match = /^(candidate|artifact):(.+)$/.exec(spec);
    if (!match) {
      throw new AutoEditError('invalid-target', `unknown target ${JSON.stringify(spec)}; expected main, candidate:<id> or artifact:<id>`, { where: 'target', expected: 'main|candidate:<id>|artifact:<id>', actual: spec, exitCode: 2 });
    }
    const [, kind, id] = match;
    if (!isId(id)) {
      throw new AutoEditError('invalid-target', `bad ${kind} id: ${JSON.stringify(id)}`, { where: 'target', actual: id, exitCode: 2 });
    }
    return kind === 'candidate'
      ? { kind: 'candidate', id, taskId: defaultTask, trialId: null }
      : { kind: 'artifact', id, taskId: defaultTask };
  }
  if (typeof spec !== 'object' || Array.isArray(spec)) {
    throw new AutoEditError('invalid-target', 'target must be a string or an object with kind', { where: 'target', actual: spec, exitCode: 2 });
  }
  const value = /** @type {any} */ (spec);
  const kind = value.kind ?? value.type;
  const taskId = value.taskId == null ? defaultTask : String(value.taskId);
  if (taskId != null && !isId(taskId)) {
    throw new AutoEditError('invalid-target', `bad task id: ${JSON.stringify(taskId)}`, { where: 'target.taskId', actual: taskId, exitCode: 2 });
  }
  if (kind === 'main') return { kind: 'main' };
  const id = kind === 'candidate' ? value.id ?? value.candidateId : kind === 'artifact' ? value.id ?? value.artifactId : value.id;
  if (kind !== 'candidate' && kind !== 'artifact') {
    throw new AutoEditError('invalid-target', `unknown target kind ${JSON.stringify(kind)}`, { where: 'target.kind', expected: 'main|candidate|artifact', actual: kind, exitCode: 2 });
  }
  if (!isId(id)) {
    throw new AutoEditError('invalid-target', `bad ${kind} id: ${JSON.stringify(id)}`, { where: 'target.id', actual: id, exitCode: 2 });
  }
  if (kind === 'candidate') {
    const trialId = value.trialId == null ? null : String(value.trialId);
    if (trialId != null && !isId(trialId)) {
      throw new AutoEditError('invalid-target', `bad trial id: ${JSON.stringify(trialId)}`, { where: 'target.trialId', actual: trialId, exitCode: 2 });
    }
    return { kind: 'candidate', id, taskId, trialId };
  }
  return { kind: 'artifact', id, taskId };
}

/** @param {string} dir */
function listDir(dir) {
  try { return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name); } catch { return []; }
}

/** @param {string} file @param {string} what @returns {any} */
function readJsonStrict(file, what) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (error) {
    throw new AutoEditError('target-missing', `${what} is missing: ${file}`, { where: what, exitCode: 2 });
  }
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
    return value;
  } catch (error) {
    throw new AutoEditError('target-corrupt', `${what} does not read as JSON: ${/** @type {Error} */ (error).message}`, { where: what, exitCode: 2 });
  }
}

/**
 * Locate trial candidate files (`candidate.json` + sibling `film.html`) under
 * `.film/auto-edit/tasks/<taskId>/trials/<trialId>/<candidateId>/`. When `taskId` is given only that task is
 * searched; a missing candidate throws `target-missing` (exit 2); more than one match without `taskId` throws
 * `target-ambiguous`.
 * @param {string} root
 * @param {{ id: string, taskId?: string | null, trialId?: string | null }} ref
 * @returns {{ id: string, taskId: string, trialId: string, dir: string, json: string, film: string, candidate: any }}
 */
export function candidateFiles(root, { id, taskId = null, trialId = null }) {
  const project = resolve(root);
  if (!isId(id)) throw new AutoEditError('invalid-target', `bad candidate id: ${JSON.stringify(id)}`, { where: 'target', exitCode: 2 });
  if (taskId != null && !isId(taskId)) throw new AutoEditError('invalid-target', `bad task id: ${JSON.stringify(taskId)}`, { where: 'target.taskId', exitCode: 2 });
  if (trialId != null && !isId(trialId)) throw new AutoEditError('invalid-target', `bad trial id: ${JSON.stringify(trialId)}`, { where: 'target.trialId', exitCode: 2 });
  const tasks = taskId != null ? [taskId] : listDir(join(project, TASKS_DIR)).filter(isId);
  /** @type {{ id: string, taskId: string, trialId: string, dir: string, json: string, film: string, candidate: any }[]} */
  const found = [];
  for (const task of tasks) {
    const trials = trialId != null ? [trialId] : listDir(join(project, TASKS_DIR, task, 'trials')).filter(isId);
    for (const trial of trials) {
      const dir = join(project, TASKS_DIR, task, 'trials', trial, id);
      const json = join(dir, 'candidate.json');
      if (!existsSync(json)) continue;
      found.push({ id, taskId: task, trialId: trial, dir, json, film: join(dir, FILM_FILE), candidate: null });
    }
  }
  if (!found.length) {
    throw new AutoEditError('target-missing', `candidate ${id} was not found${taskId != null ? ` in task ${taskId}` : ''}`, { where: 'target', expected: `candidate:${id}`, actual: null, exitCode: 2 });
  }
  if (found.length > 1) {
    throw new AutoEditError('target-ambiguous', `candidate ${id} exists in more than one task; pass taskId`, {
      where: 'target', expected: 'one candidate', actual: found.map((f) => `${f.taskId}/${f.trialId}`), exitCode: 2,
      data: { matches: found.map((f) => ({ taskId: f.taskId, trialId: f.trialId })) },
    });
  }
  const hit = found[0];
  hit.candidate = readJsonStrict(hit.json, 'candidate.json');
  if (!existsSync(hit.film)) {
    throw new AutoEditError('target-missing', `candidate ${id} has no film.html snapshot`, { where: `candidate:${id}`, expected: hit.film, actual: null, exitCode: 2 });
  }
  return hit;
}

/**
 * Locate an artifact record `.film/auto-edit/tasks/<taskId>/artifacts/<artifactId>.json` and its sibling
 * `<artifactId>.html` when present.
 * @param {string} root
 * @param {{ id: string, taskId?: string | null }} ref
 * @returns {{ id: string, taskId: string, json: string, html: string, record: any, hasHtml: boolean }}
 */
export function artifactFiles(root, { id, taskId = null }) {
  const project = resolve(root);
  if (!isId(id)) throw new AutoEditError('invalid-target', `bad artifact id: ${JSON.stringify(id)}`, { where: 'target', exitCode: 2 });
  if (taskId != null && !isId(taskId)) throw new AutoEditError('invalid-target', `bad task id: ${JSON.stringify(taskId)}`, { where: 'target.taskId', exitCode: 2 });
  const tasks = taskId != null ? [taskId] : listDir(join(project, TASKS_DIR)).filter(isId);
  /** @type {{ id: string, taskId: string, json: string, html: string, record: any, hasHtml: boolean }[]} */
  const found = [];
  for (const task of tasks) {
    const json = join(project, TASKS_DIR, task, 'artifacts', `${id}.json`);
    if (!existsSync(json)) continue;
    const html = join(project, TASKS_DIR, task, 'artifacts', `${id}.html`);
    found.push({ id, taskId: task, json, html, record: null, hasHtml: existsSync(html) });
  }
  if (!found.length) {
    throw new AutoEditError('target-missing', `artifact ${id} was not found${taskId != null ? ` in task ${taskId}` : ''}`, { where: 'target', expected: `artifact:${id}`, actual: null, exitCode: 2 });
  }
  if (found.length > 1) {
    throw new AutoEditError('target-ambiguous', `artifact ${id} exists in more than one task; pass taskId`, {
      where: 'target', expected: 'one artifact', actual: found.map((f) => f.taskId), exitCode: 2,
      data: { matches: found.map((f) => ({ taskId: f.taskId })) },
    });
  }
  const hit = found[0];
  hit.record = readJsonStrict(hit.json, 'artifact json');
  return hit;
}

/**
 * Resolve a target to the files behind it without reading the film text: main → `film.html`; candidate → its
 * snapshot; artifact → its sibling html when present, otherwise the main film marked `fallback: 'main'`.
 * @param {string} root
 * @param {unknown} target
 * @param {{ taskId?: string | null }} [opts]
 * @returns {{ target: { kind: 'main' } | { kind: 'candidate', id: string, taskId: string | null, trialId: string | null } | { kind: 'artifact', id: string, taskId: string | null }, filmPath: string, origin: { kind: 'main' | 'candidate' | 'artifact', id?: string, taskId?: string, trialId?: string, path?: string, fallback?: string, artifactPath?: string } }}
 */
export function findTargetFile(root, target, opts = {}) {
  const project = resolve(root);
  const parsed = parseTarget(target, opts);
  if (parsed.kind === 'main') {
    const filmPath = join(project, FILM_FILE);
    if (!existsSync(filmPath)) throw new AutoEditError('target-missing', 'the project has no film.html', { where: 'main', expected: FILM_FILE, actual: null, exitCode: 2 });
    return { target: parsed, filmPath, origin: { kind: 'main', path: FILM_FILE } };
  }
  if (parsed.kind === 'candidate') {
    const hit = candidateFiles(project, { id: parsed.id, taskId: parsed.taskId, trialId: parsed.trialId });
    return {
      target: { ...parsed, taskId: hit.taskId, trialId: hit.trialId },
      filmPath: hit.film,
      origin: { kind: 'candidate', id: hit.id, taskId: hit.taskId, trialId: hit.trialId, path: posixRel(project, hit.film) },
    };
  }
  const hit = artifactFiles(project, { id: parsed.id, taskId: parsed.taskId });
  if (hit.hasHtml) {
    return {
      target: { ...parsed, taskId: hit.taskId },
      filmPath: hit.html,
      origin: { kind: 'artifact', id: hit.id, taskId: hit.taskId, path: posixRel(project, hit.html) },
    };
  }
  const main = join(project, FILM_FILE);
  if (!existsSync(main)) throw new AutoEditError('target-missing', `artifact ${parsed.id} has no film html and the project has no film.html`, { where: `artifact:${parsed.id}`, exitCode: 2 });
  return {
    target: { ...parsed, taskId: hit.taskId },
    filmPath: main,
    origin: { kind: 'artifact', id: hit.id, taskId: hit.taskId, path: posixRel(project, hit.html), fallback: 'main', artifactPath: posixRel(project, hit.json) },
  };
}

/**
 * Read a target into an immutable-shape view: the project root, entry name, film text, content hash/rev and where
 * the text came from. Candidate and artifact targets never silently become main; only an artifact whose sibling
 * html is missing falls back, and says so in `origin.fallback`.
 * @param {string} root
 * @param {unknown} [target]
 * @param {{ taskId?: string | null }} [opts]
 * @returns {{ root: string, entry: string, filmText: string, filmHash: string, filmRev: string, origin: { kind: 'main' | 'candidate' | 'artifact', id?: string, taskId?: string, trialId?: string, path?: string, fallback?: string, artifactPath?: string } }}
 */
export function targetView(root, target = 'main', opts = {}) {
  const project = resolve(root);
  const found = findTargetFile(project, target, opts);
  let filmText;
  try {
    filmText = readFileSync(found.filmPath, 'utf8');
  } catch (error) {
    throw new AutoEditError('target-missing', `cannot read ${found.filmPath}: ${/** @type {Error} */ (error).message}`, { where: found.origin.kind, exitCode: 2 });
  }
  const filmHash = filmHashOf(filmText);
  return {
    root: project,
    entry: FILM_FILE,
    filmText,
    filmHash,
    filmRev: filmRevOf(filmHash),
    origin: found.origin,
  };
}
