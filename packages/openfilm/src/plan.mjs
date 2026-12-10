// @ts-check
/**
 * `.film/plan.json`: the plan an agent writes for a film, and what the host makes of it. The file is plain JSON
 * (`openfilm.plan/0`, SPEC-023 §5.2); this module reads it, validates it, derives its status and freshness from the
 * film it was written against, and answers or decides it on the host's side. Status is derived, never trusted: an
 * agent writing `status: "approved"` does not approve anything.
 *
 * Every function takes the project root explicitly (`<project>/film.html`). Reads are tolerant: a missing plan is
 * `absent`, a bad one is `invalid`, and nothing here throws for a file the person may still be fixing — only writes
 * refuse, with a `PlanError` whose `code` is stable (`no-plan`, `plan-invalid`, `plan-stale`, `plan-changed`,
 * `no-question`, `blocking-questions`).
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { writeAtomic } from '../studio/server/atomic.mjs';
import { readFilmFile } from './film-doc.mjs';

/** The plan file's schema. */
export const PLAN_SCHEMA = 'openfilm.plan/0';
/** The plan's statuses: what an agent may write in `status` (the host derives its own). */
export const PLAN_STATUSES = Object.freeze(['draft', 'pending', 'approved', 'rejected', 'expired']);
/** How sure a shot's evidence is. */
export const CONFIDENCES = Object.freeze(['exact', 'partial', 'guess']);
/** How a decision was made. */
export const VIAS = Object.freeze(['option', 'text', 'host', 'skipped', 'timeout']);
/** What a host plan decision says. */
export const PLAN_ACTIONS = Object.freeze(['approve', 'revise', 'reject']);

/** A refusal a caller can act on: `code` is stable, `message` is for people. */
export class PlanError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'PlanError';
    this.code = code;
  }
}

/** Where a project's plan lives: `<project>/.film/plan.json`. @param {string} project @returns {string} */
export function planPath(project) {
  return resolve(project, '.film', 'plan.json');
}

/** The project as an absolute path. @param {string} project */
const rootOf = (project) => resolve(project);

/** A path inside the project as a `/` path, or null when it leaves the project. @param {string} project @param {string} source */
function insideProject(project, source) {
  if (typeof source !== 'string' || !source.trim() || source.includes('\0')) return null;
  if (isAbsolute(source)) return null;
  const rel = relative(rootOf(project), resolve(project, source));
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`)) return null;
  return rel.split(sep).join('/');
}

/** A range `[t0, t1]` with `0 <= t0 < t1`, or null. @param {unknown} range */
function rangeOf(range) {
  if (!Array.isArray(range) || range.length !== 2) return null;
  const [t0, t1] = range;
  if (typeof t0 !== 'number' || typeof t1 !== 'number' || !Number.isFinite(t0) || !Number.isFinite(t1)) return null;
  if (t0 < 0 || t0 >= t1) return null;
  return /** @type {[number, number]} */ ([t0, t1]);
}

/** An ISO time that parses, or null. @param {unknown} value */
const timeOf = (value) => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null);

/** Whether a value is a plain object. @param {unknown} value */
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** The keys of `object` not in `known`, as a list. */
const unknownKeys = (object, known) => Object.keys(object).filter((key) => !known.includes(key));

/** A problem: an error or a warning, with a stable code and a place. */
const problem = (level, code, message, path) => ({ level, code, ...(path ? { path } : {}), message });

/** The clip ids a film.html holds, or null when it has none that read. @param {string} project */
function filmClipIds(project) {
  const file = resolve(project, 'film.html');
  if (!existsSync(file)) return null;
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  const { value, problems } = readFilmFile(text);
  if (!value || problems.length) return null;
  const ids = new Set();
  for (const track of value.tracks ?? []) for (const clip of track?.clips ?? []) if (clip && typeof clip.id === 'string') ids.add(clip.id);
  return ids;
}

/** The latest host plan decision in the file (by append order), or null. @param {any} plan */
function lastHostDecision(plan) {
  const decisions = Array.isArray(plan.decisions) ? plan.decisions : [];
  for (let i = decisions.length - 1; i >= 0; i--) {
    const decision = decisions[i];
    if (isObject(decision) && decision.questionId === null && decision.via === 'host' && PLAN_ACTIONS.includes(decision.answer)) return decision;
  }
  return null;
}

/** Whether a blocking question was answered (`timeout` does not count). @param {any} plan @param {string} id */
function answered(plan, id) {
  return (Array.isArray(plan.decisions) ? plan.decisions : []).some((decision) => isObject(decision) && decision.questionId === id && decision.via !== 'timeout');
}

/**
 * The status §5.4 derives from a plan whose validation errors are known.
 * @param {any} plan @param {{ errors: any[], freshness?: { stale?: boolean } | null }} known
 * @returns {'invalid'|'approved'|'rejected'|'draft'|'expired'|'question_pending'|'pending'}
 */
function deriveFrom(plan, { errors, freshness = null }) {
  if (errors.length) return 'invalid';
  const host = lastHostDecision(plan);
  if (host) return host.answer === 'approve' ? 'approved' : 'rejected';
  if (plan.status === 'draft') return 'draft';
  if (freshness?.stale) return 'expired';
  const questions = Array.isArray(plan.questions) ? plan.questions : [];
  if (questions.some((question) => isObject(question) && question.blocking === true && typeof question.id === 'string' && !answered(plan, question.id))) return 'question_pending';
  return 'pending';
}

/**
 * Every error and warning in a plan (SPEC-023 §5.3). Errors make the card read-only; warnings are shown folded.
 * @param {any} plan @param {{ project: string }} options
 * @returns {{ errors: Array<{ code: string, path?: string, message: string }>, warnings: Array<{ code: string, path?: string, message: string }> }}
 */
export function validatePlan(plan, { project }) {
  /** @type {any[]} */ const errors = [];
  /** @type {any[]} */ const warnings = [];
  if (!isObject(plan)) {
    errors.push(problem('error', 'plan-invalid', 'the plan is a JSON object', ''));
    return { errors, warnings };
  }
  const topKnown = ['schema', 'revision', 'status', 'createdAt', 'updatedAt', 'brief', 'shots', 'preserve', 'questions', 'decisions', 'steps', 'baseRev'];
  for (const key of unknownKeys(plan, topKnown)) warnings.push(problem('warning', 'unknown-field', `unknown field: ${key}`, key));

  if (plan.schema !== PLAN_SCHEMA) errors.push(problem('error', 'schema', `schema must be ${PLAN_SCHEMA}`, 'schema'));
  if (!Number.isInteger(plan.revision) || plan.revision < 0) errors.push(problem('error', 'revision', 'revision is a whole number, 0 or more', 'revision'));
  if (typeof plan.status !== 'string' || !PLAN_STATUSES.includes(plan.status)) errors.push(problem('error', 'status', `status is one of ${PLAN_STATUSES.join(' / ')}`, 'status'));
  if (!timeOf(plan.createdAt)) errors.push(problem('error', 'createdAt', 'createdAt is an ISO time', 'createdAt'));
  if (!timeOf(plan.updatedAt)) errors.push(problem('error', 'updatedAt', 'updatedAt is an ISO time', 'updatedAt'));
  if (plan.baseRev !== undefined && (typeof plan.baseRev !== 'string' || !plan.baseRev.startsWith('sha256:'))) errors.push(problem('error', 'baseRev', 'baseRev is a sha256: string', 'baseRev'));
  if (plan.baseRev === undefined) warnings.push(problem('warning', 'base-rev-missing', 'no baseRev: freshness falls back to file times', 'baseRev'));

  /* brief */
  if (!isObject(plan.brief)) errors.push(problem('error', 'brief', 'brief is required', 'brief'));
  else {
    for (const key of unknownKeys(plan.brief, ['goal', 'kind', 'duration', 'ratio', 'audience', 'delivery'])) warnings.push(problem('warning', 'unknown-field', `unknown field: brief.${key}`, `brief.${key}`));
    if (typeof plan.brief.goal !== 'string' || !plan.brief.goal.trim()) errors.push(problem('error', 'brief-goal', 'brief.goal is a non-empty sentence', 'brief.goal'));
    if (plan.brief.kind !== undefined && typeof plan.brief.kind !== 'string') errors.push(problem('error', 'brief-kind', 'brief.kind is a string', 'brief.kind'));
    if (plan.brief.duration !== undefined && (typeof plan.brief.duration !== 'number' || !(plan.brief.duration > 0))) errors.push(problem('error', 'brief-duration', 'brief.duration is a number of seconds, more than 0', 'brief.duration'));
    if (plan.brief.ratio !== undefined && typeof plan.brief.ratio !== 'string') errors.push(problem('error', 'brief-ratio', 'brief.ratio is a string', 'brief.ratio'));
    for (const key of ['audience', 'delivery']) if (plan.brief[key] !== undefined && typeof plan.brief[key] !== 'string') errors.push(problem('error', `brief-${key}`, `brief.${key} is a string`, `brief.${key}`));
  }

  const clips = filmClipIds(project);
  if (clips === null) warnings.push(problem('warning', 'film-unreadable', 'film.html is missing or does not read: clips and freshness cannot be checked', 'film.html'));

  /* shots */
  if (plan.shots !== undefined) {
    if (!Array.isArray(plan.shots)) errors.push(problem('error', 'shots', 'shots is a list', 'shots'));
    else {
      const seen = new Set();
      plan.shots.forEach((shot, i) => {
        const where = `shots[${i}]`;
        if (!isObject(shot)) { errors.push(problem('error', 'shot', 'a shot is an object', where)); return; }
        for (const key of unknownKeys(shot, ['id', 'role', 'source', 'range', 'why', 'evidenceIds', 'confidence'])) warnings.push(problem('warning', 'unknown-field', `unknown field: ${where}.${key}`, `${where}.${key}`));
        if (typeof shot.id !== 'string' || !shot.id.trim()) errors.push(problem('error', 'shot-id', 'a shot has a non-empty id', `${where}.id`));
        else if (seen.has(shot.id)) errors.push(problem('error', 'shot-id-duplicate', `shot id "${shot.id}" is used twice`, `${where}.id`));
        else seen.add(shot.id);
        if (shot.role !== undefined && typeof shot.role !== 'string') errors.push(problem('error', 'shot-role', 'role is a string', `${where}.role`));
        const rel = insideProject(project, shot.source);
        if (rel === null) errors.push(problem('error', 'source', 'source is a path inside the project', `${where}.source`));
        else if (shot.source !== undefined && !existsSync(resolve(project, shot.source))) warnings.push(problem('warning', 'source-missing', `${rel} does not exist yet`, `${where}.source`));
        if (!rangeOf(shot.range)) errors.push(problem('error', 'range', 'range is [t0, t1] with 0 <= t0 < t1', `${where}.range`));
        if (shot.why !== undefined && typeof shot.why !== 'string') errors.push(problem('error', 'shot-why', 'why is a string', `${where}.why`));
        if (shot.evidenceIds !== undefined && (!Array.isArray(shot.evidenceIds) || shot.evidenceIds.some((id) => typeof id !== 'string'))) errors.push(problem('error', 'evidence-ids', 'evidenceIds is a list of ids', `${where}.evidenceIds`));
        if (shot.confidence !== undefined && !CONFIDENCES.includes(shot.confidence)) errors.push(problem('error', 'confidence', `confidence is one of ${CONFIDENCES.join(' / ')}`, `${where}.confidence`));
      });
    }
  }

  /* preserve */
  if (plan.preserve !== undefined) {
    if (!Array.isArray(plan.preserve)) errors.push(problem('error', 'preserve', 'preserve is a list', 'preserve'));
    else plan.preserve.forEach((item, i) => {
      const where = `preserve[${i}]`;
      if (!isObject(item)) { errors.push(problem('error', 'preserve', 'a preserve item is an object', where)); return; }
      for (const key of unknownKeys(item, ['clipId', 'sourceRange', 'track', 'reason'])) warnings.push(problem('warning', 'unknown-field', `unknown field: ${where}.${key}`, `${where}.${key}`));
      if (typeof item.clipId !== 'string' || !item.clipId.trim()) errors.push(problem('error', 'clip-id', 'clipId is a non-empty clip id', `${where}.clipId`));
      else if (clips && !clips.has(item.clipId)) errors.push(problem('error', 'clip-missing', `no clip "${item.clipId}" in film.html`, `${where}.clipId`));
      if (!rangeOf(item.sourceRange)) errors.push(problem('error', 'source-range', 'sourceRange is [t0, t1] with 0 <= t0 < t1', `${where}.sourceRange`));
      for (const key of ['track', 'reason']) if (item[key] !== undefined && typeof item[key] !== 'string') errors.push(problem('error', `preserve-${key}`, `${key} is a string`, `${where}.${key}`));
    });
  }

  /* questions */
  const questionIds = new Set();
  if (plan.questions !== undefined) {
    if (!Array.isArray(plan.questions)) errors.push(problem('error', 'questions', 'questions is a list', 'questions'));
    else {
      let blocking = 0;
      plan.questions.forEach((question, i) => {
        const where = `questions[${i}]`;
        if (!isObject(question)) { errors.push(problem('error', 'question', 'a question is an object', where)); return; }
        for (const key of unknownKeys(question, ['id', 'header', 'question', 'options', 'default', 'blocking', 'multi', 'detail'])) warnings.push(problem('warning', 'unknown-field', `unknown field: ${where}.${key}`, `${where}.${key}`));
        if (typeof question.id !== 'string' || !question.id.trim()) errors.push(problem('error', 'question-id', 'a question has a non-empty id', `${where}.id`));
        else if (questionIds.has(question.id)) errors.push(problem('error', 'question-id-duplicate', `question id "${question.id}" is used twice`, `${where}.id`));
        else questionIds.add(question.id);
        if (typeof question.header !== 'string') errors.push(problem('error', 'question-header', 'header is a string', `${where}.header`));
        if (typeof question.question !== 'string' || !question.question.trim()) errors.push(problem('error', 'question-text', 'question is a non-empty sentence', `${where}.question`));
        if (question.options !== undefined) {
          if (!Array.isArray(question.options)) errors.push(problem('error', 'options', 'options is a list', `${where}.options`));
          else {
            if (!question.options.length) warnings.push(problem('warning', 'options-empty', 'no options: the answer is free text', `${where}.options`));
            question.options.forEach((option, j) => {
              if (!isObject(option)) errors.push(problem('error', 'option', 'an option is an object', `${where}.options[${j}]`));
              else {
                for (const key of unknownKeys(option, ['label', 'description'])) warnings.push(problem('warning', 'unknown-field', `unknown field: ${where}.options[${j}].${key}`, `${where}.options[${j}].${key}`));
                if (typeof option.label !== 'string' || !option.label.trim()) errors.push(problem('error', 'option-label', 'an option has a non-empty label', `${where}.options[${j}].label`));
                if (option.description !== undefined && typeof option.description !== 'string') errors.push(problem('error', 'option-description', 'description is a string', `${where}.options[${j}].description`));
              }
            });
          }
        }
        if (question.default !== undefined && typeof question.default !== 'string') errors.push(problem('error', 'question-default', 'default is a string', `${where}.default`));
        if (question.blocking !== undefined) {
          if (typeof question.blocking !== 'boolean') errors.push(problem('error', 'question-blocking', 'blocking is true or false', `${where}.blocking`));
          else if (question.blocking) blocking++;
        }
        if (question.multi !== undefined && typeof question.multi !== 'boolean') errors.push(problem('error', 'question-multi', 'multi is true or false', `${where}.multi`));
        if (question.detail !== undefined && question.detail !== null && typeof question.detail !== 'string') errors.push(problem('error', 'question-detail', 'detail is text', `${where}.detail`));
      });
      if (blocking > 3) errors.push(problem('error', 'too-many-blocking', `at most 3 blocking questions (there are ${blocking})`, 'questions'));
    }
  }

  /* decisions */
  if (plan.decisions !== undefined) {
    if (!Array.isArray(plan.decisions)) errors.push(problem('error', 'decisions', 'decisions is a list', 'decisions'));
    else plan.decisions.forEach((decision, i) => {
      const where = `decisions[${i}]`;
      if (!isObject(decision)) { errors.push(problem('error', 'decision', 'a decision is an object', where)); return; }
      for (const key of unknownKeys(decision, ['id', 'questionId', 'answer', 'via', 'at', 'note', 'decidedBy', 'baseRevAtApproval'])) warnings.push(problem('warning', 'unknown-field', `unknown field: ${where}.${key}`, `${where}.${key}`));
      if (decision.id !== undefined && typeof decision.id !== 'string') errors.push(problem('error', 'decision-id', 'id is a string', `${where}.id`));
      if (decision.questionId === undefined) errors.push(problem('error', 'questionId', 'questionId is a question id or null', `${where}.questionId`));
      else if (decision.questionId !== null && typeof decision.questionId !== 'string') errors.push(problem('error', 'questionId', 'questionId is a question id or null', `${where}.questionId`));
      else if (typeof decision.questionId === 'string' && !questionIds.has(decision.questionId)) errors.push(problem('error', 'question-missing', `no question "${decision.questionId}"`, `${where}.questionId`));
      const answer = decision.answer;
      const answerOk = (typeof answer === 'string' && answer.trim()) || (Array.isArray(answer) && answer.length > 0 && answer.every((a) => typeof a === 'string' && a.trim()));
      if (!answerOk) errors.push(problem('error', 'answer', 'answer is a label, free text, or a list of labels', `${where}.answer`));
      if (typeof decision.via !== 'string' || !VIAS.includes(decision.via)) errors.push(problem('error', 'via', `via is one of ${VIAS.join(' / ')}`, `${where}.via`));
      if (!timeOf(decision.at)) errors.push(problem('error', 'decision-at', 'at is an ISO time', `${where}.at`));
      if (decision.note !== undefined && typeof decision.note !== 'string') errors.push(problem('error', 'decision-note', 'note is a string', `${where}.note`));
      if (decision.decidedBy !== undefined && typeof decision.decidedBy !== 'string') errors.push(problem('error', 'decided-by', 'decidedBy is a string', `${where}.decidedBy`));
      if (decision.baseRevAtApproval !== undefined && typeof decision.baseRevAtApproval !== 'string') errors.push(problem('error', 'base-rev-at-approval', 'baseRevAtApproval is a string', `${where}.baseRevAtApproval`));
      if (decision.questionId === null && decision.via !== undefined && decision.via !== 'host') warnings.push(problem('warning', 'plan-decision-not-host', 'a plan decision is only made by the host', where));
    });
  }

  /* steps */
  if (plan.steps !== undefined) {
    if (!Array.isArray(plan.steps)) errors.push(problem('error', 'steps', 'steps is a list', 'steps'));
    else {
      if (!plan.steps.length) warnings.push(problem('warning', 'steps-empty', 'no steps yet', 'steps'));
      plan.steps.forEach((step, i) => {
        const where = `steps[${i}]`;
        if (!isObject(step)) { errors.push(problem('error', 'step', 'a step is an object', where)); return; }
        for (const key of unknownKeys(step, ['id', 'op', 'target', 'why', 'destructive'])) warnings.push(problem('warning', 'unknown-field', `unknown field: ${where}.${key}`, `${where}.${key}`));
        if (step.id !== undefined && typeof step.id !== 'string') errors.push(problem('error', 'step-id', 'id is a string', `${where}.id`));
        if (typeof step.op !== 'string' || !step.op.trim()) errors.push(problem('error', 'step-op', 'op is a non-empty operation', `${where}.op`));
        if (typeof step.target !== 'string' || !step.target.trim()) errors.push(problem('error', 'step-target', 'target is a non-empty target', `${where}.target`));
        if (step.why !== undefined && typeof step.why !== 'string') errors.push(problem('error', 'step-why', 'why is a string', `${where}.why`));
        if (step.destructive !== undefined && typeof step.destructive !== 'boolean') errors.push(problem('error', 'step-destructive', 'destructive is true or false', `${where}.destructive`));
      });
    }
  }

  /* status is the agent's note, not the truth: the host derives it */
  if (!errors.length) {
    const derived = deriveFrom(plan, { errors: [], freshness: { stale: false } });
    if (PLAN_STATUSES.includes(plan.status) && plan.status !== derived) warnings.push(problem('warning', 'status-mismatch', `status says "${plan.status}"; what the file holds is "${derived}"`, 'status'));
    if ((plan.status === 'approved' || plan.status === 'rejected') && !lastHostDecision(plan)) warnings.push(problem('warning', 'approval-not-host', 'only the host approves or rejects a plan', 'status'));
  }

  return { errors, warnings };
}

/**
 * The plan's status (SPEC-023 §5.4). Validation errors (given or computed) make it `invalid`.
 * @param {any} plan
 * @param {{ project?: string, freshness?: { stale?: boolean } | null, problems?: any[] | null }} [options]
 * @returns {'invalid'|'approved'|'rejected'|'draft'|'expired'|'question_pending'|'pending'}
 */
export function deriveStatus(plan, options = {}) {
  const errors = options.problems ? options.problems.filter((entry) => entry?.level === 'error') : validatePlan(plan, { project: options.project ?? '.' }).errors;
  return deriveFrom(plan, { errors, freshness: options.freshness ?? null });
}

/** The plan on disk: `{ plan, error, bytes }`; a missing file is `{ plan: null, error: null }` and bad JSON never throws. @param {string} project */
export function readPlan(project) {
  const file = planPath(project);
  if (!existsSync(file)) return { plan: null, error: null, bytes: null };
  let bytes;
  try { bytes = readFileSync(file); } catch (e) {
    return { plan: null, error: { code: 'unreadable', message: `${file}: ${e instanceof Error ? e.message : String(e)}` }, bytes: null };
  }
  try { return { plan: JSON.parse(bytes.toString('utf8')), error: null, bytes }; }
  catch (e) { return { plan: null, error: { code: 'bad-json', message: `${file}: ${e instanceof Error ? e.message : String(e)}` }, bytes }; }
}

/** The project's media sources, deduplicated and sorted, as `/` paths. @param {string} project @param {any} plan */
function shotSources(project, plan) {
  const sources = new Set();
  for (const shot of Array.isArray(plan?.shots) ? plan.shots : []) {
    const rel = insideProject(project, shot?.source);
    if (rel) sources.add(rel);
  }
  return [...sources].sort();
}

/**
 * The film as the host sees it: `"sha256:"` over `film.html`, `.film/assets.json` and every shot's source (SPEC-023
 * §5.5). Null when film.html does not exist or does not read.
 * @param {string} project @param {any} plan @returns {string | null}
 */
export function filmRevision(project, plan) {
  const film = resolve(project, 'film.html');
  if (!existsSync(film)) return null;
  let filmBytes;
  try { filmBytes = readFileSync(film); } catch { return null; }
  const assetsFile = resolve(project, '.film', 'assets.json');
  let assetsBytes = Buffer.alloc(0);
  try { assetsBytes = readFileSync(assetsFile); } catch { /* no manifest: its part is empty */ }
  const hash = createHash('sha256');
  hash.update('film.html\0');
  hash.update(filmBytes);
  hash.update('\0');
  hash.update('assets.json\0');
  hash.update(assetsBytes);
  hash.update('\0');
  for (const rel of shotSources(project, plan)) {
    const file = resolve(project, rel);
    let size = -1;
    let mtimeMs = 0;
    try { const stat = statSync(file); size = stat.size; mtimeMs = stat.mtimeMs; } catch { /* missing media: a warning elsewhere */ }
    hash.update('media\0');
    hash.update(rel);
    hash.update('\0');
    hash.update(String(size));
    hash.update('\0');
    hash.update(String(mtimeMs));
    hash.update('\n');
  }
  return `sha256:${hash.digest('hex')}`;
}

/**
 * Whether the plan was written against the film as it is now (SPEC-023 §5.5).
 * @param {string} project @param {any} plan
 * @returns {{ stale: boolean, reason?: string, changed: string[], baseRev: string | null }}
 */
export function planFreshness(project, plan) {
  const baseRev = typeof plan?.baseRev === 'string' ? plan.baseRev : null;
  const current = filmRevision(project, plan);
  if (baseRev) {
    if (current === null) return { stale: false, reason: 'freshness-unknown', changed: [], baseRev };
    if (current === baseRev) return { stale: false, changed: [], baseRev };
    return { stale: true, reason: 'base-rev-mismatch', changed: [], baseRev };
  }
  const updated = timeOf(plan?.updatedAt);
  if (!existsSync(resolve(project, 'film.html')) || updated === null) return { stale: false, reason: 'freshness-unknown', changed: [], baseRev: null };
  const after = Date.parse(updated) + 2000;
  const changed = [];
  const later = (file, label) => {
    try { if (statSync(file).mtimeMs > after) changed.push(label); } catch { /* missing file is not newer */ }
  };
  later(resolve(project, 'film.html'), 'film.html');
  later(resolve(project, '.film', 'assets.json'), 'assets.json');
  for (const rel of shotSources(project, plan)) later(resolve(project, rel), rel);
  return changed.length
    ? { stale: true, reason: 'file-changed', changed, baseRev: null }
    : { stale: false, reason: 'file-times-ok', changed, baseRev: null };
}

/** The plan as one read model (SPEC-023 §6.1). @param {string} project @returns {Promise<any>} */
export async function planView(project) {
  const { plan, error, bytes } = readPlan(project);
  const planHash = bytes ? createHash('sha256').update(bytes).digest('hex').slice(0, 16) : null;
  if (error) {
    return {
      project: rootOf(project), plan: null, status: 'invalid', revision: null,
      problems: [problem('error', error.code, error.message, null)],
      freshness: { stale: false, changed: [], baseRev: null }, updatedAt: null, planHash,
    };
  }
  if (!plan) {
    return {
      project: rootOf(project), plan: null, status: 'absent', revision: null, problems: [],
      freshness: { stale: false, changed: [], baseRev: null }, updatedAt: null, planHash: null,
    };
  }
  const { errors, warnings } = validatePlan(plan, { project });
  const freshness = planFreshness(project, plan);
  const problems = [...errors.map((entry) => ({ ...entry, level: 'error' })), ...warnings.map((entry) => ({ ...entry, level: 'warning' }))];
  if (freshness.reason === 'freshness-unknown') problems.push(problem('warning', 'freshness-unknown', 'film.html is missing or does not read: freshness cannot be checked', 'film.html'));
  const status = deriveFrom(plan, { errors, freshness });
  return {
    project: rootOf(project), plan, status,
    revision: Number.isInteger(plan.revision) ? plan.revision : null,
    problems, freshness,
    updatedAt: timeOf(plan.updatedAt), planHash,
  };
}

/**
 * Write a plan whole, at `revision + 1` (SPEC-023 §5.6). The caller must say which revision it edited.
 * @param {string} project @param {any} plan @param {{ expectedRevision: number }} options
 * @returns {Promise<any>} the new view
 */
export async function writePlan(project, plan, options = {}) {
  const { expectedRevision } = options;
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) throw new PlanError('bad-request', 'expectedRevision is a whole number, 0 or more');
  const current = readPlan(project);
  const revision = current.plan && Number.isInteger(current.plan.revision) ? current.plan.revision : 0;
  if (revision !== expectedRevision) throw new PlanError('plan-changed', `the plan is at revision ${revision}, not ${expectedRevision}: read it again`);
  const next = { ...plan, revision: revision + 1, updatedAt: new Date().toISOString() };
  const { errors } = validatePlan(next, { project });
  if (errors.length) throw new PlanError('plan-invalid', errors.map((entry) => (entry.path ? `${entry.path}: ${entry.message}` : entry.message)).join('; '));
  await mkdir(resolve(project, '.film'), { recursive: true });
  await writeAtomic(planPath(project), `${JSON.stringify(next, null, 2)}\n`);
  return planView(project);
}

/** A decision id not used yet. @param {any} plan */
function decisionId(plan) {
  const used = new Set((Array.isArray(plan.decisions) ? plan.decisions : []).map((decision) => decision?.id).filter(Boolean));
  let n = (Array.isArray(plan.decisions) ? plan.decisions.length : 0) + 1;
  while (used.has(`d${n}`)) n++;
  return `d${n}`;
}

/** A write is for the revision the caller read: a plan changed since is refused before anything else is judged. */
function expectRevision(view, expectedRevision) {
  const revision = view.plan && Number.isInteger(view.plan.revision) ? view.plan.revision : 0;
  if (revision !== expectedRevision) throw new PlanError('plan-changed', `the plan is at revision ${revision}, not ${expectedRevision}: read it again`);
}

/**
 * Answer one question on the host's side (SPEC-023 §6.1). The question must exist and not be answered.
 * @param {string} project
 * @param {{ questionId: string, answer: string | string[], expectedRevision: number }} options
 * @returns {Promise<any>} the new view
 */
export async function answerQuestion(project, { questionId, answer, expectedRevision }) {
  const view = await planView(project);
  if (!view.plan) throw new PlanError('no-plan', 'there is no plan to answer');
  expectRevision(view, expectedRevision);
  if (view.status === 'invalid') throw new PlanError('plan-invalid', 'the plan has errors: fix it before answering');
  if (view.status === 'expired') throw new PlanError('plan-stale', 'the plan was written against a different film');
  if (view.status === 'draft') throw new PlanError('plan-draft', 'the agent is still writing the plan');
  if (view.status === 'approved' || view.status === 'rejected') throw new PlanError('not-pending', 'the plan has already been decided');
  const question = (Array.isArray(view.plan.questions) ? view.plan.questions : []).find((entry) => entry?.id === questionId);
  if (!question) throw new PlanError('no-question', `no question "${questionId}"`);
  if (answered(view.plan, questionId)) throw new PlanError('already-answered', `question "${questionId}" is already answered`);
  const decision = { id: decisionId(view.plan), questionId, answer, via: 'host', at: new Date().toISOString() };
  const decisions = [...(Array.isArray(view.plan.decisions) ? view.plan.decisions : []), decision];
  return writePlan(project, { ...view.plan, decisions }, { expectedRevision });
}

/**
 * Approve, ask for changes, or reject a plan (SPEC-023 §6.1, §6.8). Only a complete, fresh, host-decided-waiting
 * plan can be decided.
 * @param {string} project
 * @param {{ action: 'approve' | 'revise' | 'reject', note?: string, expectedRevision: number, decidedBy?: string }} options
 * @returns {Promise<any>} the new view
 */
export async function decidePlan(project, { action, note, expectedRevision, decidedBy = 'person' }) {
  if (!PLAN_ACTIONS.includes(action)) throw new PlanError('bad-request', `action is one of ${PLAN_ACTIONS.join(' / ')}`);
  const view = await planView(project);
  if (!view.plan) throw new PlanError('no-plan', 'there is no plan to decide');
  expectRevision(view, expectedRevision);
  if (view.status === 'invalid') throw new PlanError('plan-invalid', 'the plan has errors: fix it before deciding');
  if (view.status === 'expired' || view.freshness.reason === 'freshness-unknown') throw new PlanError('plan-stale', 'the plan does not match the film as it is now');
  if (view.status === 'question_pending') throw new PlanError('blocking-questions', 'blocking questions are not answered yet');
  if (view.status !== 'pending') throw new PlanError('not-pending', `the plan is ${view.status}, not waiting for a decision`);
  const decision = {
    id: decisionId(view.plan), questionId: null, answer: action, via: 'host',
    at: new Date().toISOString(), ...(note ? { note } : {}), decidedBy,
    ...(view.plan.baseRev ? {} : { baseRevAtApproval: filmRevision(project, view.plan) ?? undefined }),
  };
  const decisions = [...(Array.isArray(view.plan.decisions) ? view.plan.decisions : []), decision];
  return writePlan(project, { ...view.plan, decisions }, { expectedRevision });
}

/**
 * A plan as human lines: its status, goal, unanswered questions, decisions, freshness and problems.
 * @param {any} view @returns {string[]}
 */
export function formatPlan(view) {
  if (view.status === 'absent') return ['no plan'];
  const lines = [`plan: ${view.status}`];
  if (view.revision !== null) lines.push(`revision: ${view.revision}`);
  if (view.updatedAt) lines.push(`updated: ${view.updatedAt}`);
  const plan = view.plan;
  if (plan?.brief?.goal) lines.push(`goal: ${plan.brief.goal}`);
  if (view.freshness?.reason && view.freshness.reason !== 'file-times-ok') lines.push(`freshness: ${view.freshness.reason}${view.freshness.changed?.length ? ` (${view.freshness.changed.join(', ')})` : ''}`);
  const questions = Array.isArray(plan?.questions) ? plan.questions : [];
  if (questions.length) {
    lines.push('questions:');
    for (const question of questions) {
      const state = answered(plan, question.id) ? 'answered' : question.blocking ? 'blocking' : 'open';
      lines.push(`  ${question.id} [${state}] ${question.header}: ${question.question}`);
      const options = (Array.isArray(question.options) ? question.options : []).map((option) => option.label);
      if (options.length) lines.push(`    options: ${options.join(' | ')}`);
    }
  }
  const decisions = Array.isArray(plan?.decisions) ? plan.decisions : [];
  if (decisions.length) {
    lines.push('decisions:');
    for (const decision of decisions) {
      const answer = Array.isArray(decision.answer) ? decision.answer.join(', ') : decision.answer;
      const what = decision.questionId === null ? 'plan' : decision.questionId;
      lines.push(`  ${what} = ${answer} (${decision.via}${decision.note ? `: ${decision.note}` : ''})`);
    }
  }
  if (view.problems?.length) {
    lines.push('problems:');
    for (const entry of view.problems) lines.push(`  ${entry.level === 'error' ? '!' : '?'} [${entry.code}]${entry.path ? ` ${entry.path}:` : ''} ${entry.message}`);
  }
  return lines;
}

export const PLAN_HELP = `openfilm plan show|check|answer|approve|reject

  The plan an agent wrote for the film (.film/plan.json): read it, answer its questions, and approve, ask for
  changes, or reject it. Plans are approved on the host's side; an agent writing "approved" does not count.

  show   [project]                          the derived status, goal, questions, decisions, freshness, problems
  check  [project]                          the same, as a check: 1 when the plan has errors or is out of date
  answer <questionId> <value> [project]     answer one question (--multi a,b for a multi-select answer)
  approve [project]                         approve: no blocking questions, no errors, not out of date
  reject  [project]                         reject (--revise for "change it this way", --reason "...")

  --json      one JSON object (the plan view, plus ok)
  --help      this text`;

/**
 * The project around a folder, for the CLI: the folder itself when it holds `film.html`, else the nearest one above.
 * Deliberately local rather than `locate()` from `shared.mjs`: that module imports `host.mjs` and with it Playwright,
 * which the plan CLI and the desktop main process have no use for.
 * @param {string} target @param {string} base @returns {string}
 */
function locateProject(target, base) {
  const abs = resolve(base, target);
  if (!existsSync(abs)) throw new PlanError('usage', `${target}: no such file or folder`);
  const start = statSync(abs).isDirectory() ? abs : dirname(abs);
  for (let up = start; ; up = dirname(up)) {
    if (existsSync(join(up, 'film.html'))) return up;
    if (dirname(up) === up) break;
  }
  throw new PlanError('usage', `${target}: no film.html here or above ('openfilm open' makes a project)`);
}

/** @typedef {{ code: number, lines: string[], stderr?: string[] }} CommandResult */

/**
 * `openfilm plan` (SPEC-023 §6.2). Its own options per subcommand, parsed here. Exit status: 0 done, 1 the plan
 * refuses or is out of date, 2 a wrong command or no project.
 * @param {string[]} argv
 * @param {{ run?: string, cwd?: string }} [options]
 * @returns {Promise<CommandResult>}
 */
export async function planCommand(argv, { run = 'openfilm', cwd = process.cwd() } = {}) {
  const named = (text) => text.replace(/^( {2})?openfilm(?= )/gm, `$1${run}`);
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') return { code: 0, lines: [named(PLAN_HELP)] };
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        json: { type: 'boolean' }, note: { type: 'string' }, reason: { type: 'string' },
        revise: { type: 'boolean' }, multi: { type: 'string' }, coverage: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    return { code: 2, lines: [], stderr: [`${run} plan: ${e instanceof Error ? e.message.replace(/\. To specify a positional argument.*$/s, '') : String(e)}`] };
  }
  const { values: o, positionals } = parsed;
  const [sub, ...rest] = positionals;
  if (o.help || !sub) return { code: 0, lines: [named(PLAN_HELP)] };
  const json = o.json === true;
  /** The project around a folder, or a usage error. */
  const project = (target) => locateProject(target ?? '.', cwd);
  try {
    if (sub === 'show') {
      const view = await planView(project(rest[0]));
      return { code: view.status === 'invalid' ? 1 : 0, lines: [json ? JSON.stringify({ ok: view.status !== 'invalid', ...view }, null, 2) : formatPlan(view).join('\n')] };
    }
    if (sub === 'check') {
      if (o.coverage) return { code: 1, lines: ['coverage not implemented'], ...(json ? {} : {}) };
      const view = await planView(project(rest[0]));
      const bad = view.status === 'invalid' || view.status === 'expired';
      return { code: bad ? 1 : 0, lines: [json ? JSON.stringify({ ok: !bad, ...view }, null, 2) : formatPlan(view).join('\n')] };
    }
    if (sub === 'answer') {
      const [questionId, value, folder] = rest;
      const answerFrom = o.multi ?? value;
      if (!questionId || !answerFrom) return { code: 2, lines: [], stderr: [`${run} plan answer: answer <questionId> <value> [project]`] };
      const view = await planView(project(folder));
      if (view.status === 'invalid' || view.status === 'absent') throw new PlanError('plan-invalid', formatPlan(view).join('\n'));
      const answer = o.multi !== undefined ? o.multi.split(',').map((part) => part.trim()).filter(Boolean) : value;
      const next = await answerQuestion(view.project, { questionId, answer, expectedRevision: view.revision });
      return { code: 0, lines: [json ? JSON.stringify({ ok: true, ...next }, null, 2) : formatPlan(next).join('\n')] };
    }
    if (sub === 'approve' || sub === 'reject') {
      const action = sub === 'approve' ? 'approve' : o.revise ? 'revise' : 'reject';
      const note = sub === 'approve' ? o.note : o.reason ?? o.note;
      const view = await planView(project(rest[0]));
      if (view.status === 'absent') throw new PlanError('no-plan', 'no plan');
      const next = await decidePlan(view.project, { action, note, expectedRevision: view.revision });
      return { code: 0, lines: [json ? JSON.stringify({ ok: true, ...next }, null, 2) : formatPlan(next).join('\n')] };
    }
    return { code: 2, lines: [], stderr: [`${run} plan: no such command "${sub}"`, named(PLAN_HELP)] };
  } catch (e) {
    const known = e instanceof PlanError;
    const message = e instanceof Error ? e.message : String(e);
    return { code: known && e.code === 'usage' ? 2 : 1, lines: [], stderr: [`${run} plan ${sub}: ${message}`] };
  }
}
