// @ts-check
/**
 * `.film/plan.json`: the plan an agent writes for a film, and what the host makes of it. The file is plain JSON
 * (`openfilm.plan/0`, SPEC-023 §5.2, relaxed in place by SPEC-026 §5.1); this module reads it, validates it, derives
 * its status and freshness from the film and reference it was written against, and answers or decides it on the
 * host's side. Status is derived, never trusted: an agent writing `status: "approved"` does not approve anything.
 *
 * SPEC-026 extends the same format with reference slots (`shots[].slot`), a top-level `reference`, `unknowns`,
 * `role: null` and agent decisions carrying a `policy`. Which plan decision counts is `effectiveDecision(plan,
 * autonomy)`: in copilot only a host decision counts; in autopilot an agent decision bound to the current settings
 * hash counts too, unless a host decision exists. `decidedBy: 'cli'` never counts.
 *
 * Every function takes the project root explicitly (`<project>/film.html`). Reads are tolerant: a missing plan is
 * `absent`, a bad one is `invalid`, and nothing here throws for a file the person may still be fixing — only writes
 * refuse, with a `PlanError` whose `code` is stable (`no-plan`, `plan-invalid`, `plan-stale`, `plan-changed`,
 * `no-question`, `blocking-questions`).
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { writeAtomic } from '../studio/server/atomic.mjs';
import { readFilmFile } from './film-doc.mjs';
import {
  AUTONOMY_MODES, DEFAULT_BUDGET, autonomySettingsHash, effectiveAutonomy, inferDecidedBy,
} from './auto-edit/autonomy.mjs';

/** The plan file's schema. */
export const PLAN_SCHEMA = 'openfilm.plan/0';
/** The plan's statuses: what an agent may write in `status` (the host derives its own). */
export const PLAN_STATUSES = Object.freeze(['draft', 'pending', 'approved', 'rejected', 'expired']);
/** How sure a shot's evidence is. */
export const CONFIDENCES = Object.freeze(['exact', 'partial', 'guess']);
/** How a decision was made. `agent` joins in SPEC-026 §5.1 (agent decisions carry `policy`). */
export const VIAS = Object.freeze(['option', 'text', 'host', 'skipped', 'timeout', 'agent']);
/** What a host plan decision says. */
export const PLAN_ACTIONS = Object.freeze(['approve', 'revise', 'reject']);
/** The reference gate plan/0 records for a reference draft (G10 v1). */
export const GATE_VERSION = 1;
export const GATE_CORPUS = 'res-019-wingman';
/** The keys a `slot` may carry (SPEC-026 §5.1). Any other key is a veto/candidate field and is `slot-ungated`. */
export const SLOT_KEYS = Object.freeze(['at', 'duration', 'motion', 'beats', 'flags', 'evidenceIds']);
/** The keys of a top-level `reference` object. */
export const REFERENCE_KEYS = Object.freeze(['path', 'sha256', 'range', 'gate', 'scale']);
/** The G10 v1 gate: exposed capabilities become slots; everything else is listed in `unknowns`. */
export const GATE_EXPOSE = Object.freeze(['shots', 'rhythm', 'motion', 'cadence', 'kenburns', 'beatGrid']);
export const GATE_CANDIDATE = Object.freeze(['transitions', 'overlays']);
export const GATE_VETO = Object.freeze(['composition', 'embeddedAssets', 'ocr', 'packaging', 'sections']);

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

/**
 * A plan-level host decision: `via: 'host'`, an action, and not recorded as a CLI/agent caller.
 * @param {any} decision
 */
function isHostPlanDecision(decision) {
  if (!isObject(decision) || decision.questionId !== null || decision.via !== 'host' || !PLAN_ACTIONS.includes(decision.answer)) return false;
  return decision.decidedBy === undefined || decision.decidedBy === 'person' || decision.decidedBy === 'host';
}

/**
 * A plan-level agent decision that can count under autopilot: `decidedBy` starts `agent:`, and the policy it was
 * recorded under names autopilot with the current settings hash (SPEC-026 §5.4).
 * @param {any} decision @param {string | null} settingsHash
 */
function isAgentPlanDecision(decision, settingsHash) {
  if (!isObject(decision) || decision.questionId !== null || decision.via !== 'agent' || !PLAN_ACTIONS.includes(decision.answer)) return false;
  if (typeof decision.decidedBy !== 'string' || !decision.decidedBy.startsWith('agent:') || decision.decidedBy.length <= 'agent:'.length) return false;
  const policy = decision.policy;
  if (!isObject(policy) || policy.mode !== 'autopilot' || typeof policy.settingsHash !== 'string' || !policy.settingsHash) return false;
  return typeof settingsHash === 'string' && policy.settingsHash === settingsHash;
}

/**
 * Normalize an autonomy input to `{ mode, stored, settingsHash, budget, setAt }`, applying the env downgrade. The
 * env can only narrow autopilot to copilot; it never upgrades.
 * @param {any} autonomy raw settings (`{mode,budget}`), an `effectiveAutonomy` result, or null
 * @param {Record<string, string | undefined> | null} [env]
 */
export function normalizePlanAutonomy(autonomy, env = null) {
  if (!autonomy || typeof autonomy !== 'object') return null;
  const stored = autonomy.stored === 'autopilot' || autonomy.stored === 'copilot'
    ? autonomy.stored
    : autonomy.mode === 'autopilot' ? 'autopilot' : 'copilot';
  const mode = autonomy.mode === 'autopilot' ? 'autopilot' : 'copilot';
  const envMode = typeof env?.OPENFILM_AUTONOMY === 'string' ? env.OPENFILM_AUTONOMY.trim().toLowerCase() : '';
  const effectiveMode = envMode === 'copilot' ? 'copilot' : mode;
  const budget = autonomy.budget && typeof autonomy.budget === 'object' ? { ...DEFAULT_BUDGET, ...autonomy.budget } : { ...DEFAULT_BUDGET };
  const settingsHash = typeof autonomy.settingsHash === 'string'
    ? autonomy.settingsHash
    : autonomySettingsHash({ mode: stored, budget });
  return { mode: effectiveMode, stored, settingsHash, budget, setAt: typeof autonomy.setAt === 'string' ? autonomy.setAt : null };
}

/**
 * The plan decision that counts (SPEC-026 §5.4, replacing `lastHostDecision`):
 * - A host decision, once present, is final; later agent decisions never count.
 * - In copilot (the default) only a host decision counts.
 * - In autopilot an agent decision counts when `via === 'agent'`, `decidedBy` starts `agent:`, and its
 *   `policy` names autopilot with the current settings hash.
 * - `decidedBy: 'cli'` never counts in either mode.
 * @param {any} plan
 * @param {any} [autonomy] raw settings or an effectiveAutonomy result
 * @param {{ env?: Record<string, string | undefined> | null }} [options]
 * @returns {any | null}
 */
export function effectiveDecision(plan, autonomy = null, options = {}) {
  const decisions = Array.isArray(plan?.decisions) ? plan.decisions : [];
  for (let i = decisions.length - 1; i >= 0; i--) {
    const decision = decisions[i];
    if (isHostPlanDecision(decision)) return decision;
  }
  const policy = normalizePlanAutonomy(autonomy, options.env ?? null);
  if (!policy || policy.mode !== 'autopilot') return null;
  for (let i = decisions.length - 1; i >= 0; i--) {
    const decision = decisions[i];
    if (isAgentPlanDecision(decision, policy.settingsHash)) return decision;
  }
  return null;
}

/** The latest host plan decision in the file (by append order), or null. @param {any} plan */
function lastHostDecision(plan) {
  const decisions = Array.isArray(plan.decisions) ? plan.decisions : [];
  for (let i = decisions.length - 1; i >= 0; i--) {
    const decision = decisions[i];
    if (isHostPlanDecision(decision)) return decision;
  }
  return null;
}

/** Whether a blocking question was answered (`timeout` does not count). @param {any} plan @param {string} id */
function answered(plan, id) {
  return (Array.isArray(plan.decisions) ? plan.decisions : []).some((decision) => isObject(decision) && decision.questionId === id && decision.via !== 'timeout');
}

/**
 * The status §5.4 derives from a plan whose validation errors are known.
 * @param {any} plan
 * @param {{ errors: any[], freshness?: { stale?: boolean } | null, autonomy?: any, env?: Record<string, string | undefined> | null }} known
 * @returns {'invalid'|'approved'|'rejected'|'draft'|'expired'|'question_pending'|'pending'}
 */
function deriveFrom(plan, { errors, freshness = null, autonomy = null, env = null }) {
  if (errors.length) return 'invalid';
  const decided = effectiveDecision(plan, autonomy, { env });
  if (decided) return decided.answer === 'approve' ? 'approved' : 'rejected';
  if (plan.status === 'draft') return 'draft';
  if (freshness?.stale) return 'expired';
  const questions = Array.isArray(plan.questions) ? plan.questions : [];
  if (questions.some((question) => isObject(question) && question.blocking === true && typeof question.id === 'string' && !answered(plan, question.id))) return 'question_pending';
  return 'pending';
}

/** A sha256 of 64 hex characters, lowercase preferred; null when it is not one. @param {unknown} value */
export function sha256HexOf(value) {
  return typeof value === 'string' && /^[0-9a-fA-F]{64}$/.test(value.trim()) ? value.trim().toLowerCase() : null;
}

/**
 * The evidence sets on disk for one source, latest version per capability, keyed by capability. Tolerant: a missing
 * folder, a half-written file or bad JSON is skipped, and a project with no analysis reads as `{}`. This reads the
 * same `.film/analysis/<sha>/<cap>/<paramsHash>.v<n>.json` layout as the breakdown store, without loading ffmpeg.
 * @param {string} project @param {unknown} sha256
 * @returns {Record<string, any>}
 */
export function readEvidenceSets(project, sha256) {
  const sha = sha256HexOf(sha256);
  if (!sha) return {};
  const dir = resolve(project, '.film', 'analysis', sha);
  /** @type {Record<string, any>} */
  const sets = {};
  let caps;
  try { caps = readdirSync(dir, { withFileTypes: true }); } catch { return sets; }
  for (const capEntry of caps) {
    if (!capEntry.isDirectory() || capEntry.name === 'cards') continue;
    const folder = resolve(dir, capEntry.name);
    let names;
    try { names = readdirSync(folder).filter((name) => name.endsWith('.json')); } catch { continue; }
    /** @type {{ version: number, set: any } | null} */
    let latest = null;
    for (const name of names.sort()) {
      let parsed;
      try { parsed = JSON.parse(readFileSync(resolve(folder, name), 'utf8')); } catch { continue; }
      if (!isObject(parsed)) continue;
      const fromName = Number((name.match(/\.v(\d+)\.json$/) ?? [])[1] ?? 0);
      const version = Number.isFinite(parsed.version) ? Number(parsed.version) : Number.isFinite(fromName) ? fromName : 0;
      if (!latest || version >= latest.version) latest = { version, set: parsed };
    }
    if (latest) sets[capEntry.name] = latest.set;
  }
  return sets;
}

/** Every evidence record from `readEvidenceSets`, flattened. @param {string} project @param {unknown} sha256 */
export function evidenceRecordsOf(project, sha256) {
  return Object.values(readEvidenceSets(project, sha256)).flatMap((set) => (Array.isArray(set?.records) ? set.records : []));
}

/**
 * Every error and warning in a plan (SPEC-023 §5.3, SPEC-026 §5.1). Errors make the card read-only; warnings are
 * shown folded. `autonomy` and `env` only affect the derived-status warnings.
 * @param {any} plan
 * @param {{ project: string, autonomy?: any, env?: Record<string, string | undefined> | null }} options
 * @returns {{ errors: Array<{ code: string, path?: string, message: string }>, warnings: Array<{ code: string, path?: string, message: string }> }}
 */
export function validatePlan(plan, { project, autonomy = null, env = null }) {
  /** @type {any[]} */ const errors = [];
  /** @type {any[]} */ const warnings = [];
  if (!isObject(plan)) {
    errors.push(problem('error', 'plan-invalid', 'the plan is a JSON object', ''));
    return { errors, warnings };
  }
  const topKnown = ['schema', 'revision', 'status', 'createdAt', 'updatedAt', 'brief', 'goal', 'reference', 'unknowns', 'shots', 'preserve', 'questions', 'decisions', 'steps', 'baseRev'];
  for (const key of unknownKeys(plan, topKnown)) warnings.push(problem('warning', 'unknown-field', `unknown field: ${key}`, key));

  if (plan.schema !== PLAN_SCHEMA) errors.push(problem('error', 'schema', `schema must be ${PLAN_SCHEMA}`, 'schema'));
  if (!Number.isInteger(plan.revision) || plan.revision < 0) errors.push(problem('error', 'revision', 'revision is a whole number, 0 or more', 'revision'));
  if (typeof plan.status !== 'string' || !PLAN_STATUSES.includes(plan.status)) errors.push(problem('error', 'status', `status is one of ${PLAN_STATUSES.join(' / ')}`, 'status'));
  if (!timeOf(plan.createdAt)) errors.push(problem('error', 'createdAt', 'createdAt is an ISO time', 'createdAt'));
  if (!timeOf(plan.updatedAt)) errors.push(problem('error', 'updatedAt', 'updatedAt is an ISO time', 'updatedAt'));
  if (plan.baseRev !== undefined && (typeof plan.baseRev !== 'string' || !plan.baseRev.startsWith('sha256:'))) errors.push(problem('error', 'baseRev', 'baseRev is a sha256: string', 'baseRev'));
  if (plan.baseRev === undefined) warnings.push(problem('warning', 'base-rev-missing', 'no baseRev: freshness falls back to file times', 'baseRev'));

  /* goal: brief.goal (SPEC-023) or a top-level goal (SPEC-026 relaxed plan/0) */
  const topGoal = typeof plan.goal === 'string' && plan.goal.trim().length > 0;
  if (plan.goal !== undefined && typeof plan.goal !== 'string') errors.push(problem('error', 'goal', 'goal is a non-empty sentence', 'goal'));

  /* brief: required unless a top-level goal is given */
  if (plan.brief === undefined) {
    if (!topGoal) errors.push(problem('error', 'brief', 'brief (or a top-level goal) is required', 'brief'));
  } else if (!isObject(plan.brief)) errors.push(problem('error', 'brief', 'brief is an object', 'brief'));
  else {
    for (const key of unknownKeys(plan.brief, ['goal', 'kind', 'duration', 'ratio', 'audience', 'delivery'])) warnings.push(problem('warning', 'unknown-field', `unknown field: brief.${key}`, `brief.${key}`));
    if (!topGoal && (typeof plan.brief.goal !== 'string' || !plan.brief.goal.trim())) errors.push(problem('error', 'brief-goal', 'brief.goal is a non-empty sentence', 'brief.goal'));
    if (plan.brief.goal !== undefined && typeof plan.brief.goal !== 'string') errors.push(problem('error', 'brief-goal', 'brief.goal is a non-empty sentence', 'brief.goal'));
    if (plan.brief.kind !== undefined && typeof plan.brief.kind !== 'string') errors.push(problem('error', 'brief-kind', 'brief.kind is a string', 'brief.kind'));
    if (plan.brief.duration !== undefined && (typeof plan.brief.duration !== 'number' || !(plan.brief.duration > 0))) errors.push(problem('error', 'brief-duration', 'brief.duration is a number of seconds, more than 0', 'brief.duration'));
    if (plan.brief.ratio !== undefined && typeof plan.brief.ratio !== 'string') errors.push(problem('error', 'brief-ratio', 'brief.ratio is a string', 'brief.ratio'));
    for (const key of ['audience', 'delivery']) if (plan.brief[key] !== undefined && typeof plan.brief[key] !== 'string') errors.push(problem('error', `brief-${key}`, `brief.${key} is a string`, `brief.${key}`));
  }

  /* reference (SPEC-026 §5.1): where the draft came from, and the gate it was read through */
  /** @type {Set<string> | null} */
  let refEvidenceIds = null;
  if (plan.reference !== undefined) {
    if (!isObject(plan.reference)) errors.push(problem('error', 'reference', 'reference is an object', 'reference'));
    else {
      const ref = plan.reference;
      for (const key of unknownKeys(ref, REFERENCE_KEYS)) warnings.push(problem('warning', 'unknown-field', `unknown field: reference.${key}`, `reference.${key}`));
      const rel = insideProject(project, ref.path);
      if (rel === null) errors.push(problem('error', 'reference-path', 'reference.path is a path inside the project', 'reference.path'));
      else if (!existsSync(resolve(project, rel))) warnings.push(problem('warning', 'reference-missing', `${rel} does not exist yet`, 'reference.path'));
      if (typeof ref.sha256 !== 'string' || !ref.sha256.trim()) errors.push(problem('error', 'reference-sha256', 'reference.sha256 is a non-empty sha256 string', 'reference.sha256'));
      if (ref.range !== undefined && !rangeOf(ref.range)) errors.push(problem('error', 'reference-range', 'reference.range is [t0, t1] with 0 <= t0 < t1', 'reference.range'));
      if (ref.gate === undefined) warnings.push(problem('warning', 'reference-gate-missing', 'reference.gate is not recorded', 'reference.gate'));
      else if (!isObject(ref.gate)) errors.push(problem('error', 'reference-gate', 'reference.gate is an object', 'reference.gate'));
      else {
        for (const key of unknownKeys(ref.gate, ['version', 'corpus'])) warnings.push(problem('warning', 'unknown-field', `unknown field: reference.gate.${key}`, `reference.gate.${key}`));
        if (!Number.isInteger(ref.gate.version) || ref.gate.version < 1) errors.push(problem('error', 'reference-gate', 'reference.gate.version is a whole number, 1 or more', 'reference.gate.version'));
        if (typeof ref.gate.corpus !== 'string' || !ref.gate.corpus.trim()) errors.push(problem('error', 'reference-gate', 'reference.gate.corpus is a non-empty string', 'reference.gate.corpus'));
      }
      if (ref.scale === undefined) warnings.push(problem('warning', 'reference-scale-missing', 'reference.scale is not recorded', 'reference.scale'));
      else if (!isObject(ref.scale)) errors.push(problem('error', 'reference-scale', 'reference.scale is an object', 'reference.scale'));
      else {
        for (const key of unknownKeys(ref.scale, ['keep', 'factor'])) warnings.push(problem('warning', 'unknown-field', `unknown field: reference.scale.${key}`, `reference.scale.${key}`));
        if (!['pace', 'count'].includes(ref.scale.keep)) errors.push(problem('error', 'reference-scale', 'reference.scale.keep is pace or count', 'reference.scale.keep'));
        if (typeof ref.scale.factor !== 'number' || !Number.isFinite(ref.scale.factor) || !(ref.scale.factor > 0)) errors.push(problem('error', 'reference-scale', 'reference.scale.factor is a number more than 0', 'reference.scale.factor'));
      }
      const records = evidenceRecordsOf(project, ref.sha256);
      if (records.length) {
        refEvidenceIds = new Set(records.map((record) => record?.evidenceId).filter((id) => typeof id === 'string' && id));
      }
    }
  }

  /* unknowns (SPEC-026 §5.1): display only, never part of status derivation */
  if (plan.unknowns !== undefined) {
    if (!Array.isArray(plan.unknowns)) errors.push(problem('error', 'unknowns', 'unknowns is a list', 'unknowns'));
    else plan.unknowns.forEach((item, i) => {
      const where = `unknowns[${i}]`;
      if (!isObject(item)) { errors.push(problem('error', 'unknowns', 'an unknown is an object', where)); return; }
      for (const key of unknownKeys(item, ['what', 'why'])) warnings.push(problem('warning', 'unknown-field', `unknown field: ${where}.${key}`, `${where}.${key}`));
      if (typeof item.what !== 'string' || !item.what.trim()) errors.push(problem('error', 'unknown-what', 'what is a non-empty capability name', `${where}.what`));
      if (typeof item.why !== 'string' || !item.why.trim()) errors.push(problem('error', 'unknown-why', 'why is a non-empty sentence', `${where}.why`));
    });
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
        for (const key of unknownKeys(shot, ['id', 'role', 'source', 'range', 'why', 'evidenceIds', 'confidence', 'slot', 'skip'])) warnings.push(problem('warning', 'unknown-field', `unknown field: ${where}.${key}`, `${where}.${key}`));
        if (typeof shot.id !== 'string' || !shot.id.trim()) errors.push(problem('error', 'shot-id', 'a shot has a non-empty id', `${where}.id`));
        else if (seen.has(shot.id)) errors.push(problem('error', 'shot-id-duplicate', `shot id "${shot.id}" is used twice`, `${where}.id`));
        else seen.add(shot.id);
        if (shot.role !== undefined && shot.role !== null && typeof shot.role !== 'string') errors.push(problem('error', 'shot-role', 'role is a string or null', `${where}.role`));

        /* skip: {why} marks a slot the agent chose not to fill */
        const skip = shot.skip;
        let skipOk = false;
        if (skip !== undefined) {
          if (!isObject(skip)) errors.push(problem('error', 'slot-skip', 'skip is an object: {why}', `${where}.skip`));
          else {
            for (const key of unknownKeys(skip, ['why'])) warnings.push(problem('warning', 'unknown-field', `unknown field: ${where}.skip.${key}`, `${where}.skip.${key}`));
            if (typeof skip.why !== 'string' || !skip.why.trim()) errors.push(problem('error', 'slot-skip', 'skip.why is a non-empty reason', `${where}.skip.why`));
            else skipOk = true;
          }
        }

        const hasSlot = shot.slot !== undefined;
        if (hasSlot) {
          if (!isObject(shot.slot)) errors.push(problem('error', 'slot', 'slot is an object', `${where}.slot`));
          else {
            const slot = shot.slot;
            for (const key of unknownKeys(slot, SLOT_KEYS)) {
              errors.push(problem('error', 'slot-ungated', `slot.${key} is not an exposed G10 slot field (${SLOT_KEYS.join(', ')})`, `${where}.slot.${key}`));
            }
            if (typeof slot.at !== 'number' || !Number.isFinite(slot.at) || slot.at < 0) errors.push(problem('error', 'slot-at', 'slot.at is a time in seconds, 0 or more', `${where}.slot.at`));
            if (typeof slot.duration !== 'number' || !Number.isFinite(slot.duration) || !(slot.duration > 0)) errors.push(problem('error', 'slot-duration', 'slot.duration is a number of seconds, more than 0', `${where}.slot.duration`));
            if (slot.motion !== undefined && (typeof slot.motion !== 'string' || !slot.motion.trim())) errors.push(problem('error', 'slot-motion', 'slot.motion is a motion label', `${where}.slot.motion`));
            if (slot.beats !== undefined && (!Array.isArray(slot.beats) || slot.beats.some((beat) => typeof beat !== 'number' || !Number.isFinite(beat)))) errors.push(problem('error', 'slot-beats', 'slot.beats is a list of times in seconds', `${where}.slot.beats`));
            if (slot.flags !== undefined && (!Array.isArray(slot.flags) || slot.flags.some((flag) => typeof flag !== 'string'))) errors.push(problem('error', 'slot-flags', 'slot.flags is a list of strings', `${where}.slot.flags`));
            if (slot.evidenceIds !== undefined) {
              if (!Array.isArray(slot.evidenceIds) || slot.evidenceIds.some((id) => typeof id !== 'string')) errors.push(problem('error', 'slot-evidence-ids', 'slot.evidenceIds is a list of ids', `${where}.slot.evidenceIds`));
              else if (refEvidenceIds && refEvidenceIds.size) {
                for (const id of slot.evidenceIds) if (!refEvidenceIds.has(id)) warnings.push(problem('warning', 'slot-evidence-missing', `slot evidence "${id}" is not in the reference evidence set`, `${where}.slot.evidenceIds`));
              }
            }
          }
        }

        const rel = insideProject(project, shot.source);
        if (hasSlot) {
          /* a slot shot may leave source/range for the agent to fill; when present they follow the usual rules */
          if (shot.source !== undefined) {
            if (rel === null) errors.push(problem('error', 'source', 'source is a path inside the project', `${where}.source`));
            else if (!existsSync(resolve(project, rel))) warnings.push(problem('warning', 'source-missing', `${rel} does not exist yet`, `${where}.source`));
          }
          if (shot.range !== undefined && !rangeOf(shot.range)) errors.push(problem('error', 'range', 'range is [t0, t1] with 0 <= t0 < t1', `${where}.range`));
          const filled = typeof shot.source === 'string' && shot.source.trim() !== '' && rel !== null && rangeOf(shot.range) !== null;
          if (plan.status !== 'draft' && !filled && !skipOk) errors.push(problem('error', 'slot-unfilled', 'a slot needs a filled source and range, or skip: {why}', where));
        } else {
          if (rel === null) errors.push(problem('error', 'source', 'source is a path inside the project', `${where}.source`));
          else if (shot.source !== undefined && !existsSync(resolve(project, shot.source))) warnings.push(problem('warning', 'source-missing', `${rel} does not exist yet`, `${where}.source`));
          if (!rangeOf(shot.range)) errors.push(problem('error', 'range', 'range is [t0, t1] with 0 <= t0 < t1', `${where}.range`));
        }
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
      for (const key of unknownKeys(decision, ['id', 'questionId', 'answer', 'via', 'at', 'note', 'decidedBy', 'baseRevAtApproval', 'policy'])) warnings.push(problem('warning', 'unknown-field', `unknown field: ${where}.${key}`, `${where}.${key}`));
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
      if (decision.via === 'agent' && decision.decidedBy === 'person') errors.push(problem('error', 'decided-by-person', 'an agent decision cannot be recorded as person', `${where}.decidedBy`));
      if (decision.baseRevAtApproval !== undefined && typeof decision.baseRevAtApproval !== 'string') errors.push(problem('error', 'base-rev-at-approval', 'baseRevAtApproval is a string', `${where}.baseRevAtApproval`));
      /* agent decisions carry the policy they were made under (SPEC-026 §5.4) */
      if (decision.policy !== undefined) {
        if (!isObject(decision.policy)) errors.push(problem('error', 'decision-policy', 'policy is an object: {mode, settingsHash}', `${where}.policy`));
        else {
          for (const key of unknownKeys(decision.policy, ['mode', 'settingsHash'])) warnings.push(problem('warning', 'unknown-field', `unknown field: ${where}.policy.${key}`, `${where}.policy.${key}`));
          if (!AUTONOMY_MODES.includes(decision.policy.mode)) errors.push(problem('error', 'decision-policy', `policy.mode is one of ${AUTONOMY_MODES.join(' / ')}`, `${where}.policy.mode`));
          if (typeof decision.policy.settingsHash !== 'string' || !decision.policy.settingsHash) errors.push(problem('error', 'decision-policy', 'policy.settingsHash is a non-empty hash', `${where}.policy.settingsHash`));
        }
      } else if (decision.via === 'agent' && decision.questionId === null) {
        warnings.push(problem('warning', 'decision-policy-missing', 'an agent plan decision records policy: {mode, settingsHash}', where));
      }
      if (decision.questionId === null && decision.via !== undefined && decision.via !== 'host' && decision.via !== 'agent') warnings.push(problem('warning', 'plan-decision-not-host', 'a plan decision is only made by the host', where));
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
    const derived = deriveFrom(plan, { errors: [], freshness: { stale: false }, autonomy, env });
    if (PLAN_STATUSES.includes(plan.status) && plan.status !== derived) warnings.push(problem('warning', 'status-mismatch', `status says "${plan.status}"; what the file holds is "${derived}"`, 'status'));
    if ((plan.status === 'approved' || plan.status === 'rejected') && !effectiveDecision(plan, autonomy, { env })) warnings.push(problem('warning', 'approval-not-host', 'only the host approves or rejects a plan (agent approval needs autopilot and a matching policy)', 'status'));
  }

  return { errors, warnings };
}

/**
 * The plan's status (SPEC-023 §5.4, SPEC-026 §5.4). Validation errors (given or computed) make it `invalid`.
 * @param {any} plan
 * @param {{ project?: string, freshness?: { stale?: boolean } | null, problems?: any[] | null, autonomy?: any, env?: Record<string, string | undefined> | null }} [options]
 * @returns {'invalid'|'approved'|'rejected'|'draft'|'expired'|'question_pending'|'pending'}
 */
export function deriveStatus(plan, options = {}) {
  const errors = options.problems ? options.problems.filter((entry) => entry?.level === 'error') : validatePlan(plan, { project: options.project ?? '.', autonomy: options.autonomy ?? null, env: options.env ?? null }).errors;
  return deriveFrom(plan, { errors, freshness: options.freshness ?? null, autonomy: options.autonomy ?? null, env: options.env ?? null });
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
  /* SPEC-026 §5.1: the reference's sha256 is part of the base revision; replacing it expires the plan */
  const referenceSha = isObject(plan?.reference) && typeof plan.reference.sha256 === 'string' ? plan.reference.sha256.trim() : '';
  if (referenceSha) {
    hash.update('reference\0');
    hash.update(referenceSha);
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

/* ── autonomy projection and budget derivation (SPEC-026 §5.5) ───────────── */

const ZERO_SPENT = Object.freeze({ usd: 0, min: 0, reviewRounds: 0, destructiveOps: 0 });
const SPEND_UNITS = [['maxUsd', 'usd'], ['maxMin', 'min'], ['maxReviewRounds', 'reviewRounds'], ['maxDestructiveOps', 'destructiveOps']];

/** How many destructive operations one ledger value stands for. @param {unknown} value */
function destructiveCountOf(value) {
  if (value === true) return 1;
  if (value === false || value == null) return 0;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (Array.isArray(value)) return value.length;
  if (isObject(value)) return 1;
  return 0;
}

/** Destructive entries of one ops.jsonl event. @param {any} event */
function destructiveOfEvent(event) {
  if (event.destructive !== undefined) return destructiveCountOf(event.destructive);
  if (event.destructiveOps !== undefined) return destructiveCountOf(event.destructiveOps);
  if (event.destructiveCount !== undefined) return destructiveCountOf(event.destructiveCount);
  for (const key of ['ops', 'operations', 'entries', 'items', 'changes', 'actions']) {
    if (!Array.isArray(event[key])) continue;
    return event[key].filter((entry) => isObject(entry) && (entry.destructive === true || entry.destructive === 1 || entry.destructive === 'true'
      || (isObject(entry.classification) && entry.classification.destructive === true) || (isObject(entry.diff) && entry.diff.destructive === true))).length;
  }
  return 0;
}

/** The autonomy mode an ops.jsonl event ran under, lowercase, or null. @param {any} event */
function modeOfEvent(event) {
  const raw = event.mode ?? event.autonomy?.mode ?? event.policy?.mode ?? event.decision?.mode ?? event.authorization?.mode ?? event.grant?.mode ?? null;
  return typeof raw === 'string' ? raw.trim().toLowerCase() : null;
}

/** Whether an ops.jsonl event is an authoritative commit (not an undo, abort, recovery or failure). @param {any} event */
function isCommitEvent(event) {
  const kind = typeof event.kind === 'string' ? event.kind.toLowerCase() : typeof event.type === 'string' ? event.type.toLowerCase() : '';
  if (kind) {
    if (kind === 'undo' || kind === 'revert' || kind === 'restore' || kind === 'rollback' || kind === 'abort' || kind === 'recover' || kind === 'recovery' || kind === 'failed' || kind === 'cancel' || kind === 'cancelled') return false;
  }
  if (typeof event.status === 'string' && ['failed', 'aborted', 'cancelled', 'canceled', 'reverted', 'released'].includes(event.status.toLowerCase())) return false;
  return true;
}

/** Read `.film/ops.jsonl` tolerant of absence and bad lines. @param {string} project @returns {any[]} */
export function readOpsEvents(project) {
  let text;
  try { text = readFileSync(resolve(project, '.film', 'ops.jsonl'), 'utf8'); } catch { return []; }
  /** @type {any[]} */
  const events = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (isObject(event)) events.push(event);
    } catch { /* a half-written line is skipped, never fatal */ }
  }
  return events;
}

/**
 * Spend since the effective approval, counted from the authoritative `.film/ops.jsonl` (SPEC-026 §5.5): only events
 * after the effective approval, under `mode: autopilot`, counting each unique commit's destructive entries once and
 * ignoring undo/abort/recovery events.
 * @param {string} project @param {any} decided @param {{ mode?: string } | null} autonomy
 */
export function deriveSpend(project, decided, autonomy) {
  const spent = { ...ZERO_SPENT };
  if (!autonomy || autonomy.mode !== 'autopilot' || !decided || decided.answer !== 'approve') return spent;
  const since = timeOf(decided.at);
  if (since === null) return spent;
  const sinceMs = Date.parse(since);
  const seen = new Set();
  for (const event of readOpsEvents(project)) {
    if (!isCommitEvent(event)) continue;
    if (modeOfEvent(event) !== 'autopilot') continue;
    const at = timeOf(event.at ?? event.ts ?? event.time ?? event.createdAt ?? event.timestamp);
    if (at === null || Date.parse(at) < sinceMs) continue;
    const key = typeof event.opId === 'string' && event.opId ? event.opId
      : typeof event.eventId === 'string' && event.eventId ? event.eventId
        : typeof event.id === 'string' && event.id ? event.id : null;
    if (key !== null) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    spent.destructiveOps += destructiveOfEvent(event);
    const usage = isObject(event.usage) ? event.usage : isObject(event.budget?.usage) ? event.budget.usage : null;
    if (usage) {
      const usd = Number(usage.usd ?? usage.costUsd ?? usage.amountUsd ?? 0);
      const min = Number(usage.min ?? usage.minutes ?? usage.activeMin ?? usage.durationMin ?? 0);
      const rounds = Number(usage.reviewRounds ?? usage.reviews ?? 0);
      if (Number.isFinite(usd) && usd > 0) spent.usd += usd;
      if (Number.isFinite(min) && min > 0) spent.min += min;
      if (Number.isFinite(rounds) && rounds > 0) spent.reviewRounds += rounds;
    }
  }
  /* dollar amounts are summed in binary floats; round to micro-dollars so 0.4 + 0.2 reads as 0.6 */
  spent.usd = Math.round(spent.usd * 1e6) / 1e6;
  return spent;
}

/**
 * The `autonomy` projection `plan show --json` carries (SPEC-026 §5.5). Display only: a write gate must still ask
 * the host `authorize(req)`.
 * @param {string} project @param {any} decided @param {any} autonomy normalized plan autonomy or null
 */
export function autonomyProjection(project, decided, autonomy) {
  const policy = autonomy ?? normalizePlanAutonomy(null);
  const mode = policy?.mode === 'autopilot' ? 'autopilot' : 'copilot';
  const limits = policy?.budget ?? { ...DEFAULT_BUDGET };
  const spent = deriveSpend(project, decided, policy);
  /** @type {string[]} */
  const exhausted = [];
  for (const [limitKey, unitKey] of SPEND_UNITS) {
    const quota = limits[limitKey];
    if (typeof quota !== 'number' || !Number.isFinite(quota)) continue;
    if (spent[unitKey] > quota) exhausted.push(limitKey);
  }
  return { mode, policyRev: null, limits, spent, exhausted };
}

/** Resolve the autonomy view input: given or read from `.film/settings.json` with the env downgrade. */
async function resolvePlanAutonomy(project, options = {}) {
  const env = options.env ?? process.env;
  if (options.autonomy !== undefined && options.autonomy !== null) return normalizePlanAutonomy(options.autonomy, env);
  const effective = await effectiveAutonomy(project, { env });
  return normalizePlanAutonomy(effective, env);
}

/**
 * The plan as one read model (SPEC-023 §6.1, SPEC-026 §5.1-5.5). `options.env` feeds the autonomy env downgrade;
 * `options.autonomy` overrides the settings read for callers that already resolved it.
 * @param {string} project
 * @param {{ env?: Record<string, string | undefined>, autonomy?: any }} [options]
 * @returns {Promise<any>}
 */
export async function planView(project, options = {}) {
  const env = options.env ?? process.env;
  const autonomy = await resolvePlanAutonomy(project, options);
  const { plan, error, bytes } = readPlan(project);
  const planHash = bytes ? createHash('sha256').update(bytes).digest('hex').slice(0, 16) : null;
  if (error) {
    return {
      project: rootOf(project), plan: null, status: 'invalid', revision: null,
      problems: [problem('error', error.code, error.message, null)],
      freshness: { stale: false, changed: [], baseRev: null }, updatedAt: null, planHash,
      preserve: [], effective: null, effectiveDecision: null,
      autonomy: autonomyProjection(project, null, autonomy),
    };
  }
  if (!plan) {
    return {
      project: rootOf(project), plan: null, status: 'absent', revision: null, problems: [],
      freshness: { stale: false, changed: [], baseRev: null }, updatedAt: null, planHash: null,
      preserve: [], effective: null, effectiveDecision: null,
      autonomy: autonomyProjection(project, null, autonomy),
    };
  }
  const { errors, warnings } = validatePlan(plan, { project, autonomy, env });
  const freshness = planFreshness(project, plan);
  const problems = [...errors.map((entry) => ({ ...entry, level: 'error' })), ...warnings.map((entry) => ({ ...entry, level: 'warning' }))];
  if (freshness.reason === 'freshness-unknown') problems.push(problem('warning', 'freshness-unknown', 'film.html is missing or does not read: freshness cannot be checked', 'film.html'));
  const status = deriveFrom(plan, { errors, freshness, autonomy, env });
  const decided = effectiveDecision(plan, autonomy, { env });
  return {
    project: rootOf(project), plan, status,
    revision: Number.isInteger(plan.revision) ? plan.revision : null,
    problems, freshness,
    updatedAt: timeOf(plan.updatedAt), planHash,
    preserve: Array.isArray(plan.preserve) ? plan.preserve : [],
    effective: decided, effectiveDecision: decided,
    autonomy: autonomyProjection(project, decided, autonomy),
  };
}

/**
 * SPEC-031 helpers over a project root or a planView: the content hash (first 16 hex of sha256 over raw bytes), the
 * integer revision, and the preserve list. A missing or unreadable plan is null/null/[].
 * @param {string | any} target
 */
export function planHash(target) {
  if (typeof target === 'string') {
    const { plan, error, bytes } = readPlan(target);
    if (!plan || error || !bytes) return null;
    return createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  }
  if (!isObject(target)) return null;
  if ('planHash' in target) return typeof target.planHash === 'string' ? target.planHash : null;
  if (typeof target.project === 'string') return planHash(target.project);
  return null;
}

/** @param {string | any} target @returns {number | null} */
export function revision(target) {
  if (typeof target === 'string') {
    const { plan, error } = readPlan(target);
    if (!plan || error) return null;
    return Number.isInteger(plan.revision) ? plan.revision : null;
  }
  if (!isObject(target)) return null;
  if ('revision' in target) return Number.isInteger(target.revision) ? target.revision : null;
  if (typeof target.project === 'string') return revision(target.project);
  return null;
}

/** @param {string | any} target @returns {any[]} */
export function preserve(target) {
  if (typeof target === 'string') {
    const { plan, error } = readPlan(target);
    if (!plan || error) return [];
    return Array.isArray(plan.preserve) ? plan.preserve : [];
  }
  if (!isObject(target)) return [];
  if (Array.isArray(target.preserve)) return target.preserve;
  if (isObject(target.plan) && Array.isArray(target.plan.preserve)) return target.plan.preserve;
  if (typeof target.project === 'string' && !('plan' in target)) return preserve(target.project);
  return [];
}

/**
 * Write a plan whole, at `revision + 1` (SPEC-023 §5.6). The caller must say which revision it edited.
 * @param {string} project @param {any} plan
 * @param {{ expectedRevision: number, env?: Record<string, string | undefined>, autonomy?: any }} options
 * @returns {Promise<any>} the new view
 */
export async function writePlan(project, plan, options = {}) {
  const { expectedRevision } = options;
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) throw new PlanError('bad-request', 'expectedRevision is a whole number, 0 or more');
  const current = readPlan(project);
  const currentRevision = current.plan && Number.isInteger(current.plan.revision) ? current.plan.revision : 0;
  if (currentRevision !== expectedRevision) throw new PlanError('plan-changed', `the plan is at revision ${currentRevision}, not ${expectedRevision}: read it again`);
  const next = { ...plan, revision: currentRevision + 1, updatedAt: new Date().toISOString() };
  const env = options.env ?? process.env;
  const autonomy = options.autonomy !== undefined ? normalizePlanAutonomy(options.autonomy, env) : normalizePlanAutonomy(await effectiveAutonomy(project, { env }), env);
  const { errors } = validatePlan(next, { project, autonomy, env });
  if (errors.length) throw new PlanError('plan-invalid', errors.map((entry) => (entry.path ? `${entry.path}: ${entry.message}` : entry.message)).join('; '));
  await mkdir(resolve(project, '.film'), { recursive: true });
  await writeAtomic(planPath(project), `${JSON.stringify(next, null, 2)}\n`);
  return planView(project, { env, autonomy });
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
 * Resolve who is making a decision or answer.
 * - A desktop/programmatic caller that passes neither `via` nor `decidedBy` is the host (`person`), as in R-525.
 * - `decidedBy` starting `agent:` or equal to `cli` with no `via` is an agent decision.
 * - A `via: 'agent'` decision can never be recorded as `person` (SPEC-026 §5.5).
 * - `inferDecidedBy` from the autonomy module is used by the CLI (`planCli`); it never accepts a caller-supplied
 *   identity from a flag.
 * @param {{ via?: string, decidedBy?: string, env?: Record<string, string | undefined>, tty?: boolean,
 *   stdinTTY?: boolean, stdoutTTY?: boolean, autonomy?: any }} options
 */
async function resolveActor(project, options = {}) {
  const env = options.env ?? process.env;
  const autonomy = await resolvePlanAutonomy(project, options);
  let via = options.via;
  let decidedBy = options.decidedBy;
  if (via === undefined) {
    if (typeof decidedBy === 'string' && (decidedBy.startsWith('agent:') || decidedBy === 'cli')) via = 'agent';
    else via = 'host';
  }
  if (via !== 'host' && via !== 'agent') throw new PlanError('bad-request', 'via is host or agent for a recorded decision');
  if (via === 'host') {
    if (decidedBy === undefined) decidedBy = 'person';
    if (decidedBy !== 'person' && decidedBy !== 'host') throw new PlanError('bad-request', 'a host decision is recorded as person');
  } else {
    if (decidedBy === undefined) decidedBy = inferDecidedBy({ env, tty: options.tty, stdinTTY: options.stdinTTY, stdoutTTY: options.stdoutTTY }).decidedBy;
    if (decidedBy === 'person' || decidedBy === 'host') throw new PlanError('bad-request', 'an agent decision cannot be recorded as person');
    if (decidedBy !== 'cli' && !decidedBy.startsWith('agent:')) throw new PlanError('bad-request', 'an agent decision is decidedBy agent:<name> or cli');
  }
  const policy = via === 'agent'
    ? (isObject(options.policy) ? options.policy : { mode: autonomy?.mode ?? 'copilot', settingsHash: autonomy?.settingsHash ?? autonomySettingsHash({ mode: 'copilot' }) })
    : undefined;
  return { via, decidedBy, policy, autonomy, env };
}

/**
 * Answer one question on the host's side (SPEC-023 §6.1), or by an agent in autopilot (SPEC-026 §5.4-5.5).
 * The question must exist and not be answered.
 * @param {string} project
 * @param {{ questionId: string, answer: string | string[], expectedRevision: number, via?: 'host' | 'agent',
 *   decidedBy?: string, policy?: any, env?: Record<string, string | undefined>, tty?: boolean, stdinTTY?: boolean,
 *   stdoutTTY?: boolean, autonomy?: any }} options
 * @returns {Promise<any>} the new view
 */
export async function answerQuestion(project, { questionId, answer, expectedRevision, ...rest }) {
  const actor = await resolveActor(project, rest);
  const view = await planView(project, { env: actor.env, autonomy: actor.autonomy });
  if (!view.plan) throw new PlanError('no-plan', 'there is no plan to answer');
  expectRevision(view, expectedRevision);
  if (view.status === 'invalid') throw new PlanError('plan-invalid', 'the plan has errors: fix it before answering');
  if (view.status === 'expired') throw new PlanError('plan-stale', 'the plan was written against a different film');
  if (view.status === 'draft') throw new PlanError('plan-draft', 'the agent is still writing the plan');
  if (view.status === 'approved' || view.status === 'rejected') throw new PlanError('not-pending', 'the plan has already been decided');
  const question = (Array.isArray(view.plan.questions) ? view.plan.questions : []).find((entry) => entry?.id === questionId);
  if (!question) throw new PlanError('no-question', `no question "${questionId}"`);
  if (answered(view.plan, questionId)) throw new PlanError('already-answered', `question "${questionId}" is already answered`);
  const decision = {
    id: decisionId(view.plan), questionId, answer, via: actor.via, at: new Date().toISOString(),
    ...(actor.decidedBy ? { decidedBy: actor.decidedBy } : {}),
    ...(actor.policy ? { policy: actor.policy } : {}),
  };
  const decisions = [...(Array.isArray(view.plan.decisions) ? view.plan.decisions : []), decision];
  return writePlan(project, { ...view.plan, decisions }, { expectedRevision, env: actor.env, autonomy: actor.autonomy });
}

/**
 * Approve, ask for changes, or reject a plan (SPEC-023 §6.1, §6.8; SPEC-026 §5.4; SPEC-032 §5.12). Only a complete,
 * fresh, waiting plan can be decided. In autopilot an agent approve binds to `policy: {mode, settingsHash}` and counts
 * while the settings hash is unchanged. Elsewhere (copilot, or a `cli` caller) an agent/CLI approve is ignored: nothing
 * is written and the returned view carries `approvalOutcome: 'ignored'`, `reason: 'copilot-mode'`, `status: 'pending'`
 * and `effectiveDecision: null`, so repeating the same request has no side effect.
 * @param {string} project
 * @param {{ action: 'approve' | 'revise' | 'reject', note?: string, expectedRevision: number, decidedBy?: string,
 *   via?: 'host' | 'agent', policy?: any, env?: Record<string, string | undefined>, tty?: boolean, stdinTTY?: boolean,
 *   stdoutTTY?: boolean, autonomy?: any }} options
 * @returns {Promise<any>} the new view
 */
export async function decidePlan(project, { action, note, expectedRevision, ...rest }) {
  if (!PLAN_ACTIONS.includes(action)) throw new PlanError('bad-request', `action is one of ${PLAN_ACTIONS.join(' / ')}`);
  const actor = await resolveActor(project, rest);
  const view = await planView(project, { env: actor.env, autonomy: actor.autonomy });
  if (!view.plan) throw new PlanError('no-plan', 'there is no plan to decide');
  expectRevision(view, expectedRevision);
  if (view.status === 'invalid') throw new PlanError('plan-invalid', 'the plan has errors: fix it before deciding');
  if (view.status === 'expired' || view.freshness.reason === 'freshness-unknown') throw new PlanError('plan-stale', 'the plan does not match the film as it is now');
  if (view.status === 'question_pending') throw new PlanError('blocking-questions', 'blocking questions are not answered yet');
  if (view.status !== 'pending') throw new PlanError('not-pending', `the plan is ${view.status}, not waiting for a decision`);
  const decision = {
    id: decisionId(view.plan), questionId: null, answer: action, via: actor.via,
    at: new Date().toISOString(), ...(note ? { note } : {}), decidedBy: actor.decidedBy,
    ...(actor.policy ? { policy: actor.policy } : {}),
    ...(view.plan.baseRev ? {} : { baseRevAtApproval: filmRevision(project, view.plan) ?? undefined }),
  };
  // SPEC-032 §5.12: an agent/CLI approve that cannot form an effective approval in the current mode is ignored:
  // no decision is recorded, the plan stays pending, and repeating the request returns the same ignored result.
  if (action === 'approve' && actor.via === 'agent' && !isAgentPlanDecision(decision, actor.autonomy?.settingsHash)) {
    return {
      ...view,
      status: 'pending',
      effective: null,
      effectiveDecision: null,
      approvalOutcome: 'ignored',
      reason: 'copilot-mode',
      decisionRecorded: false,
      guidance: 'the plan is still pending; a person must approve it in Studio (autopilot lets an agent approve only with an agent identity and a matching agent policy)',
      nextActions: ['request-studio-approval', 'run-auto-edit-doctor'],
    };
  }
  const decisions = [...(Array.isArray(view.plan.decisions) ? view.plan.decisions : []), decision];
  return writePlan(project, { ...view.plan, decisions }, { expectedRevision, env: actor.env, autonomy: actor.autonomy });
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
  const goal = plan?.brief?.goal ?? plan?.goal;
  if (goal) lines.push(`goal: ${goal}`);
  if (isObject(plan?.reference) && typeof plan.reference.path === 'string' && plan.reference.path) {
    const range = rangeOf(plan.reference.range);
    lines.push(`reference: ${plan.reference.path}${range ? ` [${range[0]}:${range[1]}]` : ''}`);
  }
  if (view.freshness?.reason && view.freshness.reason !== 'file-times-ok') lines.push(`freshness: ${view.freshness.reason}${view.freshness.changed?.length ? ` (${view.freshness.changed.join(', ')})` : ''}`);
  if (view.autonomy && typeof view.autonomy === 'object') {
    const limits = view.autonomy.limits ?? {};
    const spent = view.autonomy.spent ?? {};
    lines.push(`autonomy: ${view.autonomy.mode}${view.autonomy.exhausted?.length ? ` (exhausted: ${view.autonomy.exhausted.join(', ')})` : ''}`);
    lines.push(`budget: destructive ${spent.destructiveOps ?? 0}/${limits.maxDestructiveOps ?? '-'}, usd ${spent.usd ?? 0}/${limits.maxUsd ?? '-'}, min ${spent.min ?? 0}/${limits.maxMin ?? '-'}, reviews ${spent.reviewRounds ?? 0}/${limits.maxReviewRounds ?? '-'}`);
  }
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
      const by = typeof decision.decidedBy === 'string' && decision.decidedBy && decision.decidedBy !== 'person' && decision.decidedBy !== 'host' ? ` by ${decision.decidedBy}` : '';
      lines.push(`  ${what} = ${answer} (${decision.via}${decision.note ? `: ${decision.note}` : ''})${by}`);
    }
  }
  const unknowns = Array.isArray(plan?.unknowns) ? plan.unknowns : [];
  if (unknowns.length) {
    lines.push('unknowns:');
    for (const item of unknowns) if (isObject(item)) lines.push(`  ${item.what}: ${item.why}`);
  }
  const slots = Array.isArray(plan?.shots) ? plan.shots.filter((shot) => isObject(shot?.slot)) : [];
  if (slots.length) {
    lines.push('slots:');
    for (const shot of slots) {
      const state = shot.skip ? `skip (${shot.skip.why})` : shot.source && shot.range ? 'filled' : 'empty';
      const s = shot.slot;
      lines.push(`  ${shot.id} [${state}] at ${s.at} +${s.duration}s${s.motion ? ` ${s.motion}` : ''}${Array.isArray(s.flags) && s.flags.length ? ` flags: ${s.flags.join(', ')}` : ''}`);
    }
  }
  if (view.problems?.length) {
    lines.push('problems:');
    for (const entry of view.problems) lines.push(`  ${entry.level === 'error' ? '!' : '?'} [${entry.code}]${entry.path ? ` ${entry.path}:` : ''} ${entry.message}`);
  }
  return lines;
}

/**
 * Slot coverage of a plan (SPEC-026 §5.2). `slots` counts slot shots: filled (source and range), skipped (`skip.why`),
 * empty. `duration.target` is the brief duration (else the reference range, else the sum of slot durations); `planned`
 * is the sum of filled slot durations plus ranges of legacy shots without a slot. `delta = planned - target`.
 * @param {any} plan
 * @returns {{ slots: { total: number, filled: number, skipped: number, empty: number }, duration: { target: number, planned: number, delta: number } }}
 */
export function planCoverage(plan) {
  const round3 = (value) => Math.round(value * 1000) / 1000;
  const shots = Array.isArray(plan?.shots) ? plan.shots.filter(isObject) : [];
  let total = 0; let filled = 0; let skipped = 0; let empty = 0;
  let planned = 0; let slotSum = 0; let legacyPlanned = 0;
  for (const shot of shots) {
    if (isObject(shot.slot)) {
      total++;
      const range = rangeOf(shot.range);
      const fill = typeof shot.source === 'string' && shot.source.trim() !== '' && range !== null;
      const slotDur = typeof shot.slot.duration === 'number' && Number.isFinite(shot.slot.duration) && shot.slot.duration > 0 ? shot.slot.duration : null;
      if (slotDur !== null) slotSum += slotDur;
      if (fill) {
        filled++;
        planned += slotDur ?? (range[1] - range[0]);
      } else if (isObject(shot.skip) && typeof shot.skip.why === 'string' && shot.skip.why.trim()) {
        skipped++;
      } else empty++;
    } else {
      const range = rangeOf(shot.range);
      const fill = typeof shot.source === 'string' && shot.source.trim() !== '' && range !== null;
      if (fill) legacyPlanned += range[1] - range[0];
    }
  }
  planned += legacyPlanned;
  const briefDur = typeof plan?.brief?.duration === 'number' && Number.isFinite(plan.brief.duration) && plan.brief.duration > 0 ? plan.brief.duration : null;
  const refRange = isObject(plan?.reference) ? rangeOf(plan.reference.range) : null;
  let target;
  if (briefDur !== null) target = briefDur;
  else if (refRange) target = refRange[1] - refRange[0];
  else if (slotSum > 0) target = slotSum;
  else target = planned;
  const plannedR = round3(planned);
  const targetR = round3(target);
  return {
    slots: { total, filled, skipped, empty },
    duration: { target: targetR, planned: plannedR, delta: round3(plannedR - targetR) },
  };
}

/** Whether coverage passes: no empty slot and |delta| <= max(0.5 s, 3% of target). @param {ReturnType<typeof planCoverage>} coverage */
export function coverageOk(coverage) {
  if (coverage.slots.empty > 0) return false;
  const allowed = Math.max(0.5, coverage.duration.target * 0.03);
  return Math.abs(coverage.duration.delta) <= allowed + 1e-9;
}

export const PLAN_HELP = `openfilm plan show|check|answer|approve|reject

  The plan an agent wrote for the film (.film/plan.json): read it, answer its questions, and approve, ask for
  changes, or reject it. Plans are approved on the host's side; an agent writing "approved" does not count.

  show   [project]                          the derived status, goal, questions, decisions, freshness, problems
  check  [project]                          the same, as a check: 1 when the plan has errors or is out of date
  answer <questionId> <value> [project]     answer one question (--multi a,b for a multi-select answer)
  approve [project]                         approve: no blocking questions, no errors, not out of date
  reject  [project]                         reject (--revise for "change it this way", --reason "...")

  draft --goal "<text>"                     draft a plan (a reference draft with --from-ref <path>)
        [--from-ref <path>] [--range t0:t1] [--duration <s>] [--keep pace|count] [--no-probe]
        [--shots-from <json>] [--write [--replace --expected-revision <n>]]
  candidates <slotId> [--limit 5]           source/range candidates for one slot, with their scores
  check --coverage                          slot fill and duration coverage; 1 when short or empty

  Options: --json one JSON object; --help this text. Which decision counts is inferred from the caller:
  OPENFILM_AGENT -> agent:<name>, an interactive terminal -> person, anything else -> cli (never counts).`;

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

/**
 * `openfilm plan` (SPEC-023 §6.2, SPEC-026 §5.2). The command implementation lives in `plan-cli.mjs` so the bin
 * router and this legacy wrapper share it; a programmatic caller without a terminal gets the R-525 host/person
 * default for decisions, while the CLI router infers the caller (SPEC-026 §5.4).
 * @param {string[]} argv
 * @param {{ run?: string, cwd?: string, env?: Record<string, string | undefined> }} [options]
 * @returns {Promise<any>}
 */
export async function planCommand(argv, options = {}) {
  const mod = await import('./plan-cli.mjs');
  return mod.planCommandLegacy(argv, options);
}

export { locateProject };
