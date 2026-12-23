// @ts-check
/**
 * Studio HTTP adapter for the auto-edit routes (SPEC-031 §9.3).
 *
 * Every route is a thin protocol conversion over the shared `src/auto-edit/*` service layer: the host derives the
 * project root from the Studio project registry, the actor from the authenticated connection plus effective
 * autonomy settings, and rejects identity claims made in request bodies. Service errors keep their typed code and
 * data; the adapter only maps them to an HTTP status and a uniform JSON envelope.
 */
import { existsSync } from 'node:fs';
import { access, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { HttpError, json, readJson } from './http.mjs';
import { applyOps } from './ops.mjs';
import { filmHtml, readFilmFile } from '../../src/film-doc.mjs';
import {
  AutoEditError,
  ENVELOPE_SCHEMA,
  asAutoEditError,
  envelope,
  errorEnvelope,
  filmContentHashOf,
  filmHashOf,
  hashCanonical,
  isoNow,
} from '../../src/auto-edit/core.mjs';
import {
  AUTONOMY_MODES, autonomySettingsHash, effectiveAutonomy, effectiveDecision, readAutonomy, writeAutonomy,
} from '../../src/auto-edit/autonomy.mjs';
import {
  delegationPolicyRev,
  isDelegationProjectId,
  readDelegationRecord,
  summarizeDelegation,
  verifyDelegation,
  writeDelegationRecord,
} from '../../src/auto-edit/delegation.mjs';
import { durabilityInfo, operationDir } from '../../src/auto-edit/commit.mjs';
import { readEditLog } from '../../plugins/edit/log.mjs';
import { runOpsWrite, undoOperation, successPayload, readFilmState } from '../../plugins/edit/apply.mjs';
import { classifyChanges } from '../../plugins/edit/diff.mjs';
import { prepareAuthorization } from '../../plugins/edit/gate.mjs';

/* ── service loading ─────────────────────────────────────────────────────── */

/** @type {Record<string, () => Promise<any>>} */
const SERVICE_LOADERS = {
  target: () => import('../../src/auto-edit/target.mjs'),
  observation: () => import('../../src/auto-edit/observation.mjs'),
  context: () => import('../../src/auto-edit/context.mjs'),
  tasks: () => import('../../src/auto-edit/tasks.mjs'),
  edits: () => import('../../src/auto-edit/edits.mjs'),
  trials: () => import('../../src/auto-edit/trials.mjs'),
  preview: () => import('../../src/auto-edit/preview.mjs'),
  commit: () => import('../../src/auto-edit/commit.mjs'),
  review: () => import('../../src/auto-edit/review.mjs'),
  experience: () => import('../../src/auto-edit/experience.mjs'),
  autonomy: () => import('../../src/auto-edit/autonomy.mjs'),
};

/** @type {Map<string, Promise<any>>} */
const serviceCache = new Map();

/**
 * Load one auto-edit service module on first use. A module that is not installed yet becomes a typed
 * `service-unavailable` error (HTTP 503) rather than a crash of the Studio process.
 * @param {string} name
 * @returns {Promise<any>}
 */
export async function loadService(name) {
  const load = SERVICE_LOADERS[name];
  if (!load) throw new AutoEditError('service-unavailable', `unknown auto-edit service ${name}`, { exitCode: 1, data: { service: name } });
  if (serviceCache.has(name)) return serviceCache.get(name);
  const pending = load().catch((e) => {
    serviceCache.delete(name);
    if (e && (e.code === 'ERR_MODULE_NOT_FOUND' || e.code === 'MODULE_NOT_FOUND')) {
      throw new AutoEditError('service-unavailable', `the auto-edit ${name} service is not installed in this build`, {
        exitCode: 1, retryable: true, data: { service: name },
      });
    }
    throw e;
  });
  serviceCache.set(name, pending);
  return pending;
}

/**
 * Resolve one exported function from a service module. A missing export is a typed 503 so the route contract stays
 * explicit while modules land, instead of a bare TypeError.
 * @param {string} service
 * @param {string} exportName
 * @returns {Promise<any>}
 */
async function serviceFn(service, exportName) {
  const mod = await loadService(service);
  const fn = mod?.[exportName];
  if (typeof fn !== 'function') {
    throw new AutoEditError('service-unavailable', `${service}.${exportName} is not available in this build`, {
      exitCode: 1, retryable: true, data: { service, export: exportName },
    });
  }
  return fn;
}

/** Test seam: forget cached module promises (used after stubbing modules in tests). */
export function resetServiceCache() {
  serviceCache.clear();
}

/* ── route matching ──────────────────────────────────────────────────────── */

/**
 * @typedef {{ name: string, params: Record<string, string>, command: string }} AutoEditMatch
 */

/**
 * Match a project-scoped `rest` path (the part after `/api/projects/{id}/`) to an auto-edit route. Returns null when
 * the path does not belong to this module so the existing Studio dispatcher can continue.
 * @param {string} rest
 * @returns {AutoEditMatch | null}
 */
export function matchAutoEditRoute(rest) {
  const clean = String(rest ?? '').replace(/\/+$/, '');
  if (clean === 'context' || clean === 'auto-edit/context') {
    return { name: 'context-project', params: {}, command: 'context project' };
  }
  if (clean === 'context/material' || clean === 'auto-edit/context/material') {
    return { name: 'context-material', params: {}, command: 'context material' };
  }
  if (clean !== 'auto-edit' && !clean.startsWith('auto-edit/')) return null;
  const sub = clean === 'auto-edit' ? '' : clean.slice('auto-edit/'.length);
  const segs = sub.split('/').filter(Boolean);
  if (!segs.length) return { name: 'index', params: {}, command: 'auto-edit' };
  const [a, b, c, d] = segs;
  const len = segs.length;

  if (a === 'delegation') {
    if (len === 1) return { name: 'delegation', params: {}, command: 'delegation' };
    return null;
  }
  if (a === 'edit') {
    if (len === 2 && b === 'apply') return { name: 'edit-apply', params: {}, command: 'edit apply' };
    if (len === 2 && b === 'undo') return { name: 'edit-undo', params: {}, command: 'edit undo' };
    return null;
  }
  if (a === 'tasks') {
    if (len === 1) return { name: 'tasks-create', params: {}, command: 'task create' };
    if (len === 2) return { name: 'task', params: { taskId: b }, command: 'task status' };
    if (len === 3) {
      if (c === 'cancel') return { name: 'task-cancel', params: { taskId: b }, command: 'task cancel' };
      if (c === 'resume') return { name: 'task-resume', params: { taskId: b }, command: 'task resume' };
      if (c === 'trials') return { name: 'task-trials', params: { taskId: b }, command: 'trial create' };
      if (c === 'commit') return { name: 'task-commit', params: { taskId: b }, command: 'trial commit' };
      if (c === 'reviews') return { name: 'task-reviews', params: { taskId: b }, command: 'task review run' };
      if (c === 'review-status') return { name: 'task-review-status', params: { taskId: b }, command: 'task review status' };
      if (c === 'deliver') return { name: 'task-deliver', params: { taskId: b }, command: 'task deliver' };
    }
    return null;
  }
  if (a === 'trials') {
    if (len === 2) return { name: 'trial', params: { trialId: b }, command: 'trial status' };
    if (len === 3 && c === 'candidates') return { name: 'trial-candidates', params: { trialId: b }, command: 'trial propose' };
    if (len === 3 && c === 'compare') return { name: 'trial-compare', params: { trialId: b }, command: 'trial compare' };
    return null;
  }
  if (a === 'candidates') {
    if (len === 2) return { name: 'candidate', params: { candidateId: b }, command: 'trial status' };
    if (len === 3 && c === 'preview') return { name: 'candidate-preview', params: { candidateId: b }, command: 'trial preview' };
    if (len === 3 && c === 'discard') return { name: 'candidate-discard', params: { candidateId: b }, command: 'trial discard' };
    if (len === 3 && c === 'refresh') return { name: 'candidate-refresh', params: { candidateId: b }, command: 'trial refresh' };
    return null;
  }
  if (a === 'operations') {
    if (len === 2) return { name: 'operation', params: { opId: b }, command: 'operation status' };
    if (len === 3 && c === 'undo') return { name: 'operation-undo', params: { opId: b }, command: 'trial undo' };
    return null;
  }
  if (a === 'reviews') {
    if (len === 3 && c === 'assessments') return { name: 'review-assessments', params: { reviewId: b }, command: 'task review assess' };
    if (len === 2) return { name: 'review', params: { reviewId: b }, command: 'task review' };
    return null;
  }
  if (a === 'experience') {
    if (len === 2 && b === 'find') return { name: 'experience-find', params: {}, command: 'experience find' };
    if (len === 2) return { name: 'experience-card', params: { cardId: b }, command: 'experience show' };
    return null;
  }
  if (a === 'context' && len === 1) return { name: 'context-project', params: {}, command: 'context project' };
  if (a === 'context' && len === 2 && b === 'material') return { name: 'context-material', params: {}, command: 'context material' };
  return null;
}

/** Methods allowed for each matched route; anything else is a 405 with a uniform body. */
const ALLOWED_METHODS = {
  index: ['GET'],
  delegation: ['GET', 'POST'],
  'edit-apply': ['POST'],
  'edit-undo': ['POST'],
  'context-project': ['GET'],
  'context-material': ['POST'],
  'tasks-create': ['POST'],
  task: ['GET', 'PATCH'],
  'task-cancel': ['POST'],
  'task-resume': ['POST'],
  'task-trials': ['POST'],
  'task-commit': ['POST'],
  'task-reviews': ['POST'],
  'task-review-status': ['GET'],
  'task-deliver': ['POST'],
  trial: ['GET'],
  'trial-candidates': ['GET', 'POST'],
  'trial-compare': ['POST'],
  candidate: ['GET'],
  'candidate-preview': ['POST'],
  'candidate-discard': ['POST'],
  'candidate-refresh': ['POST'],
  operation: ['GET'],
  'operation-undo': ['POST'],
  review: ['GET'],
  'review-assessments': ['POST'],
  'experience-find': ['POST'],
  'experience-card': ['GET'],
};

/* ── error mapping ───────────────────────────────────────────────────────── */

const STATUS_401 = new Set(['unauthenticated', 'not-authenticated', 'key-required', 'studio-key-required']);

const STATUS_404 = new Set([
  'target-missing', 'task-missing', 'trial-missing', 'candidate-missing', 'card-missing', 'review-missing',
  'artifact-missing', 'operation-missing', 'op-not-found', 'delivery-missing', 'receipt-missing', 'not-found', 'no-such-task',
  'no-such-trial', 'no-such-candidate', 'no-such-review', 'no-such-artifact', 'no-such-card', 'no-such-operation',
  'unknown-task', 'unknown-trial', 'unknown-candidate', 'unknown-review', 'unknown-artifact', 'unknown-card',
  'unknown-operation', 'missing-resource', 'no-such-project',
]);

const STATUS_403 = new Set([
  'unauthorized', 'forbidden', 'not-authorized', 'host-denied', 'delegation-required', 'policy-denied',
  'actor-required', 'authorization-required', 'authorization-invalid', 'host-authorization-required',
  'host-required', 'human-required', 'person-required', 'user-required', 'signoff-forbidden', 'review-forbidden', 'not-authorized',
  'managed-required', 'copilot-mode', 'agent-not-authorized', 'not-permitted', 'protected-scope', 'scope-denied',
]);

const STATUS_409 = new Set([
  'base-stale', 'task-stale', 'dependency-stale', 'deps-stale', 'candidate-stale', 'stale', 'opid-reused',
  'film-locked', 'lock-held', 'lock-busy', 'project-locked', 'reconcile-required', 'conflict', 'task-conflict',
  'review-conflict', 'budget-conflict', 'event-id-conflict', 'assessment-id-conflict', 'review-id-exists', 'cursor-stale', 'snapshot-unstable', 'already-committed',
  'already-delivered', 'delivery-conflict', 'trial-closed', 'candidate-committing', 'candidate-not-proposed',
  'candidate-state', 'state-conflict', 'status-conflict', 'in-flight', 'pending-operation', 'commit-in-progress',
  'film-changed', 'artifact-stale', 'review-stale', 'delivery-stale', 'artifact-changed', 'review-changed',
  'in-flight-commit',
  'task-rev-conflict', 'trial-stale', 'base-changed', 'deps-changed', 'operation-in-flight', 'undo-conflict',
  'delivery-exists', 'delivery-id-conflict', 'review-superseded', 'cannot-cancel', 'candidate-committed', 'candidate-discarded',
  'not-discardable', 'not-refreshable', 'already-undone',
  'needs-confirm', 'preserve-hit', 'locked-track', 'rebase-refused',
]);

const STATUS_422 = new Set([
  'invalid-ops', 'invalid-op', 'invalid-operation', 'invalid-opset', 'op-invalid', 'invalid-target',
  'no-change', 'undo-blocked', 'plan-invalid',
  'scope-violation', 'out-of-scope', 'protected', 'protected-change', 'budget-unverified', 'over-budget',
  'budget-exhausted', 'preview-unsupported', 'unsupported', 'unsupported-target', 'anchor-missing',
  'anchor-ambiguous', 'deliver-blocked', 'needs-revision', 'missing-requirements', 'review-incomplete',
  'delivery-incomplete', 'delivery-not-ready', 'requirement-failed', 'artifact-unverified', 'delivery-unverified',
  'task-not-ready', 'not-ready', 'requirement-unmet', 'requirements-unmet', 'file-changed', 'hash-mismatch',
  'content-mismatch', 'artifact-hash-mismatch', 'review-not-current', 'review-missing-for-target', 'target-invalid',
  'unsupported-preview', 'preview-unavailable', 'dependency-missing', 'deps-missing', 'invalid-diff', 'rebase-failed',
]);

const STATUS_503 = new Set(['service-unavailable', 'unavailable', 'module-missing', 'backend-unavailable']);

/**
 * HTTP status for a typed auto-edit error. Domain conflicts are 409, authorization failures 403, invalid
 * arguments 400, invalid operations/targets/requirements 422, missing named records 404 and failpoints/internal
 * failures 500.
 * @param {{ code?: string, exitCode?: number, status?: number, name?: string, data?: any }} error
 */
export function httpStatusForError(error) {
  if (error instanceof HttpError) {
    if (error.status === 401 || error.status === 403 || error.status === 404 || error.status === 413) return error.status;
    return error.status >= 400 && error.status < 600 ? error.status : 400;
  }
  const code = String(error?.code ?? '');
  // A refused delivery carries per-item reasons. Stale/blocked conditions are state conflicts (409); missing,
  // unknown, unmet or mismatched items need revision/fixup (422). The reasons stay in the response `data`.
  if (code === 'delivery-refused') {
    const reasons = Array.isArray(error?.data?.reasons) ? error.data.reasons : [];
    return reasons.some((/** @type {any} */ r) => r && (r.code === 'stale' || r.code === 'blocked')) ? 409 : 422;
  }
  if (STATUS_401.has(code)) return 401;
  if (STATUS_404.has(code)) return 404;
  if (STATUS_403.has(code)) return 403;
  if (STATUS_409.has(code)) return 409;
  if (STATUS_422.has(code)) return 422;
  if (STATUS_503.has(code)) return 503;
  if (code === 'method-not-allowed') return 405;
  if (code === 'internal-error' || code === 'failpoint' || code === 'failpoint-triggered' || code.endsWith('-corrupt') || code.startsWith('failpoint-')) return 500;
  // Missing named records: `<thing>-missing` is a 404 unless it is an input argument.
  if (/-missing$/.test(code) && !/^(missing-|argument-|field-|param-)/.test(code)) return 404;
  if (/^invalid-(ops?|operation|opset)$/.test(code)) return 422;
  if (/^invalid-/.test(code) || /^bad-/.test(code) || /^malformed-/.test(code) || /^missing-/.test(code)) return 400;
  if (/^unsupported-/.test(code) || /^undo-/.test(code) || /^over-/.test(code)) return 422;
  if (/stale$|conflict$|locked$|reused$|in-flight$/.test(code)) return 409;
  if (/unauthor|forbidden|denied|not-authorized|delegation/.test(code)) return 403;
  if (/corrupt$|internal|failpoint/.test(code)) return 500;
  switch (error?.exitCode) {
    case 2: return 400;
    case 3: return 409;
    case 4: return 409;
    default: return 500;
  }
}

/**
 * Convert any thrown value into the route's HTTP status and uniform error envelope.
 * @param {unknown} error
 * @param {string} command
 * @returns {{ status: number, body: Record<string, any> }}
 */
export function errorResponse(error, command) {
  if (error instanceof HttpError && !(error instanceof AutoEditError)) {
    const code = error.status === 413 ? 'body-too-large'
      : error.status === 405 ? 'method-not-allowed'
        : error.status === 401 ? 'unauthenticated'
          : error.status === 403 ? 'forbidden'
            : error.status === 404 ? 'not-found'
              : 'invalid-argument';
    const ae = new AutoEditError(code, error.message, { exitCode: error.status === 500 ? 1 : 2, data: error.extra });
    return { status: httpStatusForError(error), body: errorEnvelope({ command, error: ae, data: /** @type {any} */ (error.extra ?? null) }) };
  }
  const ae = error instanceof AutoEditError ? error : asAutoEditError(error);
  const data = ae.data !== undefined ? ae.data : null;
  return { status: httpStatusForError(/** @type {any} */ (error)), body: errorEnvelope({ command, error: ae, data: /** @type {any} */ (data) }) };
}

/**
 * Normalize a service result into the Studio response envelope while keeping a service envelope intact.
 * @param {string} command
 * @param {unknown} result
 * @returns {{ status: number, body: Record<string, any> }}
 */
export function okResponse(command, result) {
  if (result && typeof result === 'object') {
    const r = /** @type {Record<string, any>} */ (result);
    if (r.ok === true && 'data' in r) {
      return {
        status: 200,
        body: {
          schema: r.schema ?? ENVELOPE_SCHEMA,
          command: r.command ?? command,
          ok: true,
          status: r.status ?? 'ok',
          data: r.data ?? null,
          warnings: Array.isArray(r.warnings) ? r.warnings : [],
          nextActions: Array.isArray(r.nextActions) ? r.nextActions : [],
        },
      };
    }
    if (r.schema && r.status && 'data' in r && !('ok' in r)) {
      return { status: 200, body: envelope({ schema: r.schema, command: r.command ?? command, status: r.status, data: r.data, warnings: r.warnings ?? [], nextActions: r.nextActions ?? [] }) };
    }
  }
  return { status: 200, body: envelope({ command, data: /** @type {any} */ (result ?? null) }) };
}

/* ── actor, authorization and policy ─────────────────────────────────────── */

/** Fields a caller may never use to assert who it is or what policy applies. */
const IDENTITY_FIELDS = new Set([
  'actor', 'actorId', 'actor_id', 'decidedBy', 'decided_by', 'via', 'authorized', 'authorizedBy', 'authorized_by',
  'hostAuthorized', 'host_authorized', 'hostAuthorize', 'user', 'userId', 'user_id', 'caller', 'principal', 'role',
  'managed', 'unmanaged', 'policy', 'policyRev', 'policy_rev', 'settingsHash', 'settings_hash', 'autonomy',
  'claimedPolicy', 'claimed_policy', 'delegation', 'delegated', 'delegatedBy', 'delegated_by', 'approvedBy',
  'approved_by', 'authorization', 'permissions', 'scopes',
]);

/** @param {unknown} value @returns {unknown} */
function scrubDeep(value) {
  if (Array.isArray(value)) return value.map((item) => scrubDeep(item));
  if (!value || typeof value !== 'object') return value;
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, item] of Object.entries(/** @type {Record<string, unknown>} */ (value))) {
    if (IDENTITY_FIELDS.has(key)) continue;
    out[key] = scrubDeep(item);
  }
  return out;
}

/**
 * Remove identity/policy assertions from a request body before it reaches a service. The host is the only source of
 * actor and policy; the service is always given the host-derived values explicitly.
 * @param {unknown} body
 * @returns {Record<string, any>}
 */
export function sanitizeBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {};
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, value] of Object.entries(/** @type {Record<string, any>} */ (body))) {
    if (IDENTITY_FIELDS.has(key)) continue;
    if (key === 'projectId' || key === 'project_id' || key === 'root' || key === 'projectRoot') continue;
    out[key] = scrubDeep(value);
  }
  return out;
}

/**
 * Filesystem durability for the project. `durabilityInfo(root)` probes inside `.film`; when that folder does not
 * exist yet, read-only routes must not create it, so probe from the temp directory (the capability is per machine
 * filesystem, not per file).
 * @param {string} root
 */
async function hostDurability(root) {
  return existsSync(join(root, '.film')) ? durabilityInfo(root) : durabilityInfo();
}

/**
 * Build the host context for one request: project root from the registry, caller from the authenticated Studio
 * connection, policy from effective autonomy settings plus the host-owned delegation store, and a host authorizer
 * passed to the service layer.
 *
 * `.film/settings.json` is never trusted as a grant. A person connection is the host's own user. An agent connection
 * is authorized in autopilot only when a person delegation record exists for this Studio project id, matches the
 * canonical project path, matches the current settings hash (mode + budget) and its claimed policy; a copied project
 * or a direct settings edit fails closed. `managed` is honest: it comes from the filesystem's real durability.
 * @param {string} root
 * @param {{ caller?: string | null, projectId?: string }} conn
 */
export async function hostContext(root, conn = {}) {
  const caller = conn.caller === 'person' || conn.caller === 'agent' ? conn.caller : null;
  const projectId = typeof conn.projectId === 'string' && conn.projectId.trim() ? conn.projectId.trim() : null;
  const durability = await hostDurability(root);
  const managed = Boolean(durability.managed);
  const actor = caller === 'person' ? 'person' : caller === 'agent' ? 'agent:studio' : null;
  const via = caller === 'person' ? 'host' : caller === 'agent' ? 'agent' : null;

  /**
   * Read the current autonomy, delegation record, verification and policy revision from disk. Called once to
   * build the request context and again at every authorization decision, so a revoke or settings edit that lands
   * while a request is in flight is never authorized from a stale snapshot.
   */
  const snapshot = async () => {
    const autonomy = await effectiveAutonomy(root);
    const storedMode = AUTONOMY_MODES.includes(autonomy.stored) ? autonomy.stored : autonomy.mode;
    const record = projectId ? readDelegationRecord(projectId) : null;
    const verification = record
      ? verifyDelegation({ record, projectId, root, mode: storedMode, budget: autonomy.budget, settingsHash: autonomy.settingsHash })
      : { ok: false, reason: 'delegation-missing' };
    const delegationValid = Boolean(record && projectId && verification.ok);
    const rawRecordRevision = record ? record.revision : null;
    const recordRevision = Number.isInteger(rawRecordRevision) && rawRecordRevision > 0 ? rawRecordRevision : 0;
    // A valid delegation owns the policy revision while the effective host mode still matches the stored grant.
    // An environment downgrade changes the effective policy, so the revision must change with it.
    const policyRev = record && delegationValid && autonomy.mode === storedMode
      ? record.policyRev
      : delegationPolicyRev({ projectId, revision: recordRevision, mode: autonomy.mode, budget: autonomy.budget, settingsHash: autonomy.settingsHash });
    return { autonomy, record, verification, delegationValid, delegation: summarizeDelegation(record, verification), policyRev };
  };

  const initial = await snapshot();
  const autonomy = initial.autonomy;
  const policyRev = initial.policyRev;
  const delegation = initial.delegation;
  const agentAutopilot = caller === 'agent' && initial.delegationValid && autonomy.mode === 'autopilot';
  const untrustedBudget = { ...autonomy.budget, trusted: false };
  const personBudget = { ...autonomy.budget, trusted: true };
  const delegationBudget = { ...(initial.record?.budget ?? autonomy.budget), trusted: true };
  const budget = caller === 'person' ? personBudget : agentAutopilot ? delegationBudget : untrustedBudget;
  const trusted = budget.trusted === true;
  const connectionMode = caller === 'person' ? autonomy.mode : agentAutopilot ? 'autopilot' : 'copilot';
  /** @type {Record<string, any>} */
  const policy = { mode: connectionMode, settingsHash: autonomy.settingsHash, policyRev };

  /**
   * @param {Awaited<ReturnType<typeof snapshot>>} state
   * @param {string} reason
   * @param {Record<string, any>} [extra]
   */
  const deny = (state, reason, extra = {}) => ({
    authorized: false,
    reason,
    actor,
    via,
    mode: 'copilot',
    policyRev: state.policyRev,
    budget: { ...state.autonomy.budget, trusted: false },
    managed,
    durability: durability.durability,
    ...extra,
  });

  /**
   * Host authorizer (SPEC-026 §5.4, SPEC-031 §3.2, §9.3). A person connection is the host's own user; an agent
   * connection needs a valid host delegation plus a complete matching policy claim (mode, settingsHash and
   * policyRev) checked against the host state read at decision time. Nothing in the HTTP body or in project files
   * can create or raise this decision.
   * @param {Record<string, any>} req
   */
  const hostAuthorize = async (req) => {
    const fresh = await snapshot();
    if (caller === 'person') {
      return {
        authorized: true,
        actor: 'person',
        via: 'host',
        mode: fresh.autonomy.mode,
        policyRev: fresh.policyRev,
        budget: { ...fresh.autonomy.budget, trusted: true },
        managed,
        durability: durability.durability,
        authorizationRef: projectId ? `person:${projectId}` : null,
      };
    }
    if (caller !== 'agent') {
      return deny(fresh, 'unauthenticated', { actor: null, via: null });
    }
    const decidedBy = req && typeof req.decidedBy === 'string' && req.decidedBy.startsWith('agent:') ? req.decidedBy : (actor ?? 'agent:studio');
    if (fresh.autonomy.mode !== 'autopilot') {
      return deny(fresh, 'copilot-mode-human-required', { actor: decidedBy, via: 'agent' });
    }
    if (!projectId || !fresh.record) {
      return deny(fresh, 'delegation-missing', { actor: decidedBy, via: 'agent' });
    }
    if (!fresh.verification.ok) {
      return deny(fresh, fresh.verification.reason ?? 'delegation-settings-changed', { actor: decidedBy, via: 'agent' });
    }
    const claimed = req && typeof req.policy === 'object' && req.policy ? req.policy : null;
    if (!claimed || claimed.mode !== 'autopilot') {
      return deny(fresh, 'agent-policy-missing', { actor: decidedBy, via: 'agent' });
    }
    if (claimed.settingsHash !== fresh.autonomy.settingsHash) {
      return deny(fresh, 'agent-policy-settings-changed', { actor: decidedBy, via: 'agent' });
    }
    if (typeof claimed.policyRev !== 'string' || !claimed.policyRev) {
      return deny(fresh, 'agent-policy-missing', { actor: decidedBy, via: 'agent' });
    }
    if (claimed.policyRev !== fresh.policyRev) {
      return deny(fresh, 'agent-policy-rev-mismatch', { actor: decidedBy, via: 'agent' });
    }
    return {
      authorized: true,
      actor: decidedBy,
      via: 'agent',
      mode: 'autopilot',
      policyRev: fresh.policyRev,
      budget: { ...(fresh.record.budget ?? fresh.autonomy.budget), trusted: true },
      managed,
      durability: durability.durability,
      authorizationRef: `delegation:${projectId}:r${fresh.record.revision}`,
      delegation: { projectId, revision: fresh.record.revision, policyRev: fresh.policyRev },
    };
  };

  /**
   * Effective decision for one action using the host authorizer, with the connection's identity as the claim.
   * @param {Record<string, any>} [claim]
   */
  const decide = async (claim = {}) => effectiveDecision(
    {
      ...claim,
      // The connection is the only source of via/decidedBy; a caller-supplied claim was stripped from the body.
      via: claim.via ?? via ?? undefined,
      decidedBy: claim.decidedBy ?? actor ?? undefined,
      ...(claim.policy !== undefined ? { policy: claim.policy } : {}),
    },
    { hostAuthorize, autonomy },
  );

  return {
    root,
    projectId,
    caller,
    actor,
    via,
    autonomy,
    budget,
    trusted,
    policy,
    policyRev,
    managed,
    durability: durability.durability,
    durabilityWarnings: durability.warnings,
    delegation,
    hostAuthorize,
    decide,
  };
}

/* ── query and body helpers ──────────────────────────────────────────────── */

/**
 * @param {URLSearchParams | Record<string, any> | undefined} search
 * @returns {Record<string, any>}
 */
function readQuery(search) {
  /** @type {Record<string, any>} */
  const out = {};
  if (!search) return out;
  if (search instanceof URLSearchParams) {
    for (const [key, value] of search.entries()) {
      if (key in out) out[key] = Array.isArray(out[key]) ? [...out[key], value] : [out[key], value];
      else out[key] = value;
    }
    return out;
  }
  for (const [key, value] of Object.entries(search)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** @param {unknown} value */
function listOf(value) {
  if (value == null) return undefined;
  if (Array.isArray(value)) return value.flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter(Boolean);
  return String(value).split(',').map((v) => v.trim()).filter(Boolean);
}

/** @param {unknown} value */
function intOf(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) return value;
  return Math.trunc(n);
}

/** @param {unknown} value */
function numberOrString(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) && /^[+-]?\d+(\.\d+)?$/.test(String(value).trim()) ? n : value;
}

/**
 * Options for `context.projectContext`: task binding, incremental cursor/since, target, field selection and budget.
 * @param {Record<string, any>} q
 */
function contextProjectArgs(q = {}) {
  /** @type {Record<string, any>} */
  const options = {};
  if (q.task !== undefined) options.taskId = stringOf(q.task);
  else if (q.taskId !== undefined) options.taskId = stringOf(q.taskId);
  if (q.since !== undefined) options.since = stringOf(q.since);
  if (q.cursor !== undefined) options.cursor = stringOf(q.cursor);
  if (q.target !== undefined) options.target = stringOf(q.target);
  if (q.fields !== undefined) options.fields = listOf(q.fields);
  if (q.budget !== undefined) options.budget = intOf(q.budget);
  else if (q.maxBytes !== undefined) options.budget = intOf(q.maxBytes);
  if (q.sinceBudget !== undefined) options.sinceBudget = intOf(q.sinceBudget);
  else if (q.since_budget !== undefined) options.sinceBudget = intOf(q.since_budget);
  if (q.limit !== undefined) options.limit = intOf(q.limit);
  return options;
}

/**
 * Options for `context.materialContext`: one of source+range, timeline+target or query, plus paging fields.
 * @param {Record<string, any>} input
 */
function contextMaterialArgs(input = {}) {
  /** @type {Record<string, any>} */
  const options = {};
  if (input.source !== undefined) options.source = input.source;
  if (input.range !== undefined) options.range = rangeOf(input.range);
  if (input.timeline !== undefined) options.timeline = rangeOf(input.timeline);
  if (input.target !== undefined) options.target = input.target;
  if (input.query !== undefined) options.query = input.query;
  if (input.task !== undefined) options.taskId = stringOf(input.task);
  else if (input.taskId !== undefined) options.taskId = stringOf(input.taskId);
  if (input.cursor !== undefined) options.cursor = stringOf(input.cursor);
  if (input.limit !== undefined) options.limit = intOf(input.limit);
  if (input.neighbors !== undefined) options.neighbors = intOf(input.neighbors);
  if (input.fields !== undefined) options.fields = listOf(input.fields);
  if (input.budget !== undefined) options.budget = intOf(input.budget);
  return options;
}

/** @param {unknown} value */
function stringOf(value) {
  return typeof value === 'string' ? value : value == null ? undefined : String(value);
}

/** @param {unknown} value */
function rangeOf(value) {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    const m = value.trim().match(/^([+-]?\d*\.?\d+):([+-]?\d*\.?\d+)$/);
    if (m) return [Number(m[1]), Number(m[2])];
    return value;
  }
  return value;
}

/** @param {unknown} body */
function requireBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AutoEditError('invalid-body', 'request body must be a JSON object', { where: 'body', exitCode: 2 });
  }
  return /** @type {Record<string, any>} */ (body);
}

/* ── authorization gates ─────────────────────────────────────────────────── */

/**
 * Ask the host for a decision on an action, with the connection identity as the claim and the host policy as the
 * policy. Returns the effective decision; callers that need a grant use `requireDelegated`.
 * @param {any} host
 * @param {string} action
 * @param {Record<string, any>} [extra]
 */
async function hostDecision(host, action, extra = {}) {
  return host.decide({ action, policy: host.policy, ...extra });
}

/**
 * Require a host-authorized, counting decision for a controlled action. A person connection is always authorized;
 * an agent connection must be in effective autopilot with a matching host policy. Throws 403-typed errors.
 * @param {any} host
 * @param {string} action
 * @param {Record<string, any>} [extra]
 */
async function requireDelegated(host, action, extra = {}) {
  const decision = await hostDecision(host, action, extra);
  if (decision.counts) return decision;
  const code = decision.hostAuthorized ? 'unauthorized' : 'delegation-required';
  throw new AutoEditError(code, `host authorization is required for ${action}: ${decision.reason}`, {
    where: 'authorization', exitCode: 4, retryable: false,
    data: {
      action,
      reason: decision.reason,
      via: decision.via,
      decidedBy: decision.decidedBy,
      mode: decision.mode,
      hostAuthorized: decision.hostAuthorized,
      policyRev: host.policyRev,
    },
  });
}

/**
 * Whether an agent connection needs a delegated grant to act on this task. A task explicitly recorded as an
 * unauthorized draft (`authorization.trusted === false`) is not controlled; everything else, including an
 * unreadable authorization state, fails closed. A person connection is the host user and never gated here.
 * @param {any} host
 * @param {string} taskId
 */
async function isControlledTask(host, taskId) {
  if (host.caller !== 'agent') return false;
  try {
    const readTask = await serviceFn('tasks', 'readTask');
    const { task } = await readTask(host.root, taskId);
    return task?.authorization?.trusted !== false;
  } catch (error) {
    if (error instanceof AutoEditError && error.code === 'task-missing') throw error;
    return true;
  }
}

/**
 * Actor recorded in the operation ledger, derived only from the host decision (never from the request body).
 * A person connection is a user actor; a delegated agent keeps its `agent:<name>` identity; host-driven grants are
 * recorded as `host`.
 * @param {any} decision
 */
function actorOf(decision) {
  const decidedBy = String(decision?.decidedBy ?? 'person');
  if (decidedBy === 'person') return { kind: 'user', id: 'person' };
  if (decidedBy === 'agent' || decidedBy === 'agent:studio') return { kind: 'agent', id: 'studio' };
  if (decidedBy.startsWith('agent:')) return { kind: 'agent', id: decidedBy.slice('agent:'.length) || 'studio' };
  return { kind: 'host', id: decidedBy };
}

/**
 * Grant handed to the commit service's `authorize` hook. The host has already decided; this only translates the
 * effective decision into the shape `commitFilm` expects (allowed, actor, mode, policyRev, budget).
 * @param {any} host
 * @param {any} decision
 */
function commitGrant(host, decision) {
  const mode = decision?.mode ?? host.autonomy.mode;
  return {
    allowed: true,
    authorized: true,
    actor: actorOf(decision),
    via: decision?.via ?? host.via ?? 'host',
    mode,
    policyRev: decision?.policyRev ?? host.policyRev,
    authorizationRef: decision?.authorizationRef ?? null,
    budget: decision?.budget ?? host.budget,
  };
}

/** @param {any} decision */
function commitDelegation(decision) {
  return decision?.delegation && typeof decision.delegation === 'object' ? decision.delegation : null;
}

/**
 * Decision object passed to `commitFilm` as `request.decision`. `trusted` mirrors whether the host grant counts.
 * @param {any} host
 * @param {any} decision
 */
function commitDecision(host, decision) {
  return {
    mode: decision?.mode ?? host.autonomy.mode,
    via: decision?.via ?? host.via ?? 'host',
    decidedBy: decision?.decidedBy ?? host.actor ?? 'person',
    reasons: [],
    policyRev: decision?.policyRev ?? host.policyRev,
    budget: decision?.budget ?? host.budget,
    trusted: Boolean(decision?.counts),
    authorizationRef: decision?.authorizationRef ?? null,
    delegation: commitDelegation(decision),
  };
}

/** @param {string} path */
async function readTextOrNull(path) {
  try { return await readFile(path, 'utf8'); } catch (error) {
    if (error && /** @type {any} */ (error).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Public view of a task's authorization status returned at creation.
 * @param {any} host
 * @param {any} decision
 * @param {any} input
 */
function taskAuthorizationView(host, decision, input) {
  return {
    authorized: Boolean(decision.counts),
    managed: Boolean(decision.managed) && Boolean(host.managed),
    hostAuthorized: Boolean(decision.hostAuthorized),
    via: decision.via,
    decidedBy: decision.decidedBy,
    mode: decision.mode,
    reason: decision.reason,
    policyRev: host.policyRev,
    settingsHash: decision.settingsHash ?? host.autonomy.settingsHash,
    authorizationRef: decision.authorizationRef ?? null,
    delegation: commitDelegation(decision),
    scope: input && typeof input === 'object' ? input.scope ?? null : null,
    deliverables: Array.isArray(input?.deliverables) ? input.deliverables.map((/** @type {any} */ d) => d?.kind).filter(Boolean) : [],
  };
}

/**
 * Decisions the host must present to the user before controlled work can proceed.
 * @param {any} authorization
 */
function missingDecisionsFor(authorization) {
  if (authorization.authorized) return [];
  return [{
    id: 'authorization',
    kind: 'authorization',
    action: 'task-create',
    reason: authorization.reason,
    summary: authorization.mode === 'copilot'
      ? 'Draft only: the host must confirm this delegation before any controlled write.'
      : 'The host has not confirmed a delegation for this task.',
  }];
}

/* ── host delegation (person only) ───────────────────────────────────────── */

/**
 * Read or update the host-owned delegation for the current Studio project (R-531). Only a person connection (the
 * host's own user) may read or write it; an agent connection must never create, raise or revoke its own grant.
 * POST writes `.film/settings.json` through `writeAutonomy` and the host delegation record with the same final
 * mode and budget, returning a fresh monotonic revision and policyRev. `revoke: true` forces mode `copilot`.
 * @param {any} ctx
 */
async function handleDelegation({ root, method, body, host }) {
  if (host.caller !== 'person') {
    throw new AutoEditError('forbidden', 'auto-edit delegation is a person-only host decision', {
      where: 'authorization', exitCode: 4, retryable: false,
      data: { caller: host.caller ?? null, reason: 'person-required' },
    });
  }
  const projectId = host.projectId;
  if (method !== 'POST') {
    const autonomy = await effectiveAutonomy(root);
    const record = projectId ? readDelegationRecord(projectId) : null;
    const storedMode = AUTONOMY_MODES.includes(autonomy.stored) ? autonomy.stored : autonomy.mode;
    const verification = record && projectId
      ? verifyDelegation({ record, projectId, root, mode: storedMode, budget: autonomy.budget, settingsHash: autonomy.settingsHash })
      : { ok: false, reason: 'delegation-missing' };
    return {
      ok: true,
      projectId: projectId ?? null,
      mode: autonomy.mode,
      budget: autonomy.budget,
      settingsHash: autonomy.settingsHash,
      policyRev: host.policyRev,
      revision: record?.revision ?? null,
      delegation: summarizeDelegation(record, verification),
    };
  }
  if (!projectId) {
    throw new AutoEditError('invalid-arguments', 'auto-edit delegation requires a Studio project id', { where: 'projectId', exitCode: 2 });
  }
  if (!isDelegationProjectId(projectId)) {
    throw new AutoEditError('invalid-arguments', 'projectId must be a safe Studio project id', {
      where: 'projectId', expected: 'safe project id', actual: projectId, exitCode: 2,
    });
  }
  const raw = requireBody(body);
  if ('revoke' in raw && raw.revoke !== undefined && typeof raw.revoke !== 'boolean') {
    throw new AutoEditError('invalid-arguments', 'revoke must be a boolean', { where: 'revoke', actual: raw.revoke, exitCode: 2 });
  }
  if (raw.mode !== undefined && !AUTONOMY_MODES.includes(raw.mode)) {
    throw new AutoEditError('invalid-arguments', `mode must be one of ${AUTONOMY_MODES.join(', ')}`, {
      where: 'mode', expected: AUTONOMY_MODES, actual: raw.mode, exitCode: 2,
    });
  }
  if (raw.budget !== undefined && (typeof raw.budget !== 'object' || raw.budget === null || Array.isArray(raw.budget))) {
    throw new AutoEditError('invalid-arguments', 'budget must be an object', { where: 'budget', actual: raw.budget, exitCode: 2 });
  }
  const revoke = raw.revoke === true;
  const current = await readAutonomy(root);
  const mode = revoke ? 'copilot' : raw.mode !== undefined ? raw.mode : current.mode;
  // Validate and write settings first: a rejected value writes neither settings nor the host record.
  const written = await writeAutonomy(root, {
    mode,
    ...(raw.budget !== undefined ? { budget: raw.budget } : {}),
    setAt: isoNow(),
  });
  const record = await writeDelegationRecord(
    { projectId, root, mode: written.mode, budget: written.budget },
    { settingsHash: autonomySettingsHash(written) },
  );
  const verification = verifyDelegation({
    record, projectId, root, mode: written.mode, budget: written.budget, settingsHash: record.settingsHash,
  });
  return {
    ok: true,
    projectId,
    mode: written.mode,
    budget: written.budget,
    settingsHash: record.settingsHash,
    policyRev: record.policyRev,
    revision: record.revision,
    delegation: summarizeDelegation(record, verification),
  };
}

/* ── context handlers ────────────────────────────────────────────────────── */

/**
 * Normalize a context service result so coverage/status/warnings survive in the route envelope. A service that
 * already returns a full envelope is passed through; a raw context object keeps its own `status` (for example
 * `partial` with a coverage summary) instead of collapsing to `ok`.
 * @param {string} command
 * @param {any} result
 */
function contextEnvelope(command, result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const r = /** @type {Record<string, any>} */ (result);
  if (r.ok === true && 'data' in r) return { ...r, command: r.command ?? command };
  if (r.schema && typeof r.status === 'string' && 'data' in r && !('ok' in r)) return { ...r, command: r.command ?? command };
  return {
    schema: typeof r.schema === 'string' ? r.schema : ENVELOPE_SCHEMA,
    command,
    ok: true,
    status: typeof r.status === 'string' ? r.status : 'ok',
    data: r,
    warnings: Array.isArray(r.warnings) ? r.warnings : [],
    nextActions: Array.isArray(r.nextActions) ? r.nextActions : [],
  };
}

/**
 * Read-only project (or, with `view=material`, material) context. Never runs analysis, uploads or writes project
 * files; missing or unavailable groups are reported as coverage instead of triggering background work.
 * @param {any} ctx
 */
async function handleContextProject({ root, query }) {
  const q = query && typeof query === 'object' ? query : {};
  if (q.view === 'material') {
    const materialContext = await serviceFn('context', 'materialContext');
    const { view: _view, ...rest } = q;
    return contextEnvelope('context material', await materialContext(root, contextMaterialArgs(rest)));
  }
  const projectContext = await serviceFn('context', 'projectContext');
  return contextEnvelope('context project', await projectContext(root, contextProjectArgs(q)));
}

/**
 * Read-only material context around a source range, a timeline window or a content query.
 * @param {any} ctx
 */
async function handleContextMaterial({ root, query, body }) {
  const materialContext = await serviceFn('context', 'materialContext');
  const raw = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const merged = { ...(query && typeof query === 'object' ? query : {}), ...raw };
  return contextEnvelope('context material', await materialContext(root, contextMaterialArgs(merged)));
}

/* ── task handlers ───────────────────────────────────────────────────────── */

/** @param {any} ctx */
async function handleTasksCreate({ root, body, host }) {
  const raw = requireBody(body);
  let input;
  if (raw.input && typeof raw.input === 'object' && !Array.isArray(raw.input)) {
    input = { ...raw.input };
    if (input.originRef === undefined && raw.originRef !== undefined) input.originRef = raw.originRef;
  } else {
    input = raw;
  }
  const decision = await hostDecision(host, 'task-create', {
    ...(input && typeof input === 'object' && 'scope' in input ? { scope: input.scope } : {}),
    request: { originRef: input && typeof input === 'object' ? input.originRef ?? null : null },
  });
  const authorization = taskAuthorizationView(host, decision, input);
  const missingDecisions = missingDecisionsFor(authorization);
  const createTask = await serviceFn('tasks', 'createTask');
  const hostRef = {
    ref: input && typeof input === 'object' && typeof input.originRef === 'string' ? input.originRef : null,
    policyRev: host.policyRev,
    decidedBy: decision.decidedBy,
    mode: decision.mode,
    trusted: Boolean(decision.counts),
  };
  const created = await createTask(root, input, { host: hostRef });
  return { ...created, authorization, missingDecisions };
}

/** @param {any} ctx */
async function handleTaskGet({ root, params }) {
  const taskStatus = await serviceFn('tasks', 'taskStatus');
  return taskStatus(root, params.taskId);
}

/** @param {any} ctx */
async function handleTaskPatch({ root, params, body, host }) {
  const raw = requireBody(body);
  const taskId = params.taskId;
  if (host.caller === 'agent' && await isControlledTask(host, taskId)) {
    await requireDelegated(host, 'task-amend', { taskId });
  }
  const expectedRev = raw.expectedTaskRev ?? raw.expectedRev;
  let input = raw.input;
  if (input === undefined) {
    const { expectedTaskRev: _e, expectedRev: _r, input: _i, ...rest } = raw;
    input = rest;
  }
  const amendTask = await serviceFn('tasks', 'amendTask');
  return amendTask(root, taskId, { expectedTaskRev: expectedRev, expectedRev, input });
}

/** @param {any} ctx */
async function handleTaskCancel({ root, params, host }) {
  const taskId = params.taskId;
  if (host.caller === 'agent' && await isControlledTask(host, taskId)) {
    await requireDelegated(host, 'task-cancel', { taskId });
  }
  const cancelTask = await serviceFn('tasks', 'cancelTask');
  const result = await cancelTask(root, taskId);
  if (result && result.cancelled === false) {
    throw new AutoEditError(result.reason ?? 'in-flight-commit', `task ${taskId} has an in-flight operation and was not cancelled`, {
      where: 'taskId', exitCode: 4, retryable: true, data: result,
    });
  }
  return result;
}

/** @param {any} ctx */
async function handleTaskResume({ root, params, host }) {
  const taskId = params.taskId;
  if (host.caller === 'agent' && await isControlledTask(host, taskId)) {
    await requireDelegated(host, 'task-resume', { taskId });
  }
  const resumeTask = await serviceFn('tasks', 'resumeTask');
  return resumeTask(root, taskId);
}

/* ── trial and candidate handlers ────────────────────────────────────────── */

/**
 * Recompute a candidate's film from its trial base and stored ops and compare it with the immutable candidate
 * snapshot. The host verifies candidate content and stored ops before any commit so a tampered or inconsistent
 * candidate is refused (422) without touching the main film.
 * @param {any} candidate
 */
async function verifyCandidateContent(candidate) {
  const candidateId = candidate?.candidateId ?? 'unknown';
  const ops = Array.isArray(candidate?.ops) ? candidate.ops : [];
  if (!ops.length) {
    throw new AutoEditError('invalid-ops', `candidate ${candidateId} has no stored ops`, { where: 'ops', exitCode: 2, data: { candidateId } });
  }
  const filmPath = typeof candidate.film === 'string' ? candidate.film : join(String(candidate.dir ?? ''), 'film.html');
  const filmText = await readTextOrNull(filmPath);
  if (filmText == null) {
    throw new AutoEditError('target-missing', `candidate ${candidateId} has no film.html snapshot`, { where: 'candidateId', actual: candidateId, exitCode: 2 });
  }
  const basePath = candidate.trialDir ? join(candidate.trialDir, 'base.html') : null;
  let baseText = basePath ? await readTextOrNull(basePath) : null;
  if (baseText == null) {
    throw new AutoEditError('trial-missing', `candidate ${candidateId} has no trial base snapshot`, { where: 'trialId', actual: candidate.trialId ?? null, exitCode: 2 });
  }
  const trialBaseHash = filmHashOf(baseText);
  if (typeof candidate.baseHash === 'string' && candidate.baseHash && candidate.baseHash !== trialBaseHash) {
    /* Refreshed candidate: verify against the base snapshot stored beside the candidate at refresh time. */
    const refreshBasePath = candidate.dir ? join(candidate.dir, 'base.html') : null;
    const refreshBaseText = refreshBasePath ? await readTextOrNull(refreshBasePath) : null;
    if (refreshBaseText == null) {
      throw new AutoEditError('candidate-invalid', `candidate ${candidateId} has no refresh base snapshot`, { where: 'candidateId', exitCode: 4, data: { candidateId, reason: 'refresh-base-missing' } });
    }
    if (filmHashOf(refreshBaseText) !== candidate.baseHash) {
      throw new AutoEditError('content-mismatch', `candidate ${candidateId} refresh base.html does not match its baseHash`, {
        where: 'candidateId', expected: candidate.baseHash, actual: filmHashOf(refreshBaseText), exitCode: 2, data: { candidateId },
      });
    }
    baseText = refreshBaseText;
  }
  const baseParsed = readFilmFile(baseText);
  if (!baseParsed?.value) {
    throw new AutoEditError('film-invalid', `the trial base for candidate ${candidateId} is not a readable film`, { where: 'base', exitCode: 1 });
  }
  if (typeof candidate.baseContentHash === 'string' && candidate.baseContentHash
    && filmContentHashOf(baseParsed.value) !== candidate.baseContentHash) {
    throw new AutoEditError('content-mismatch', `candidate ${candidateId} base content does not match baseContentHash`, {
      where: 'candidateId', expected: candidate.baseContentHash, actual: filmContentHashOf(baseParsed.value), exitCode: 2, data: { candidateId },
    });
  }
  let afterValue;
  try {
    afterValue = applyOps(structuredClone(baseParsed.value), structuredClone(ops));
  } catch (error) {
    throw new AutoEditError('invalid-ops', `stored ops do not apply to the trial base: ${error instanceof Error ? error.message : String(error)}`, {
      where: 'ops', exitCode: 2, data: { candidateId },
    });
  }
  const expectedText = filmHtml(afterValue, baseText);
  const expectedHash = filmHashOf(expectedText);
  const snapshotHash = filmHashOf(filmText);
  if (snapshotHash !== expectedHash) {
    throw new AutoEditError('content-mismatch', `candidate ${candidateId} film.html does not match its stored ops`, {
      where: 'candidateId', expected: expectedHash, actual: snapshotHash, exitCode: 2, data: { candidateId },
    });
  }
  if (typeof candidate.candidateHash === 'string' && candidate.candidateHash !== expectedHash) {
    throw new AutoEditError('content-mismatch', `candidate ${candidateId} candidateHash does not match its stored ops`, {
      where: 'candidateId', expected: candidate.candidateHash, actual: expectedHash, exitCode: 2, data: { candidateId },
    });
  }
  let expectedRequestHash;
  if (candidate.parentCandidateId) {
    const explicit = candidate.refreshReason != null || candidate.refreshRevision != null;
    /** @type {Record<string, any>} */
    const refreshInput = {
      kind: 'refresh',
      parentCandidateId: candidate.parentCandidateId,
      taskId: candidate.taskId,
      trialId: candidate.trialId,
      ops,
      baseHash: candidate.baseHash,
      baseContentHash: candidate.baseContentHash ?? null,
      depsHash: candidate.depsHash ?? null,
      taskRev: candidate.taskRev ?? null,
      rendererRev: candidate.rendererRev != null ? String(candidate.rendererRev) : null,
      intent: explicit ? 'explicit' : 'default',
    };
    if (explicit) {
      refreshInput.reason = candidate.refreshReason;
      refreshInput.revision = candidate.refreshRevision;
    }
    expectedRequestHash = hashCanonical(refreshInput);
  } else {
    expectedRequestHash = hashCanonical({ taskId: candidate.taskId, candidateId: candidate.candidateId, ops });
  }
  if (typeof candidate.requestHash === 'string' && candidate.requestHash !== expectedRequestHash) {
    throw new AutoEditError('content-mismatch', `candidate ${candidateId} requestHash does not match its stored ops`, {
      where: 'candidateId', expected: candidate.requestHash, actual: expectedRequestHash, exitCode: 2, data: { candidateId },
    });
  }
  /* baseValue/afterValue are the verified snapshots: callers derive destructive classes from them, never from the
   * mutable stored candidate.classes. */
  return { candidateHash: expectedHash, ops, baseValue: baseParsed.value, afterValue };
}

/** @param {any} ctx */
async function handleTaskTrialsCreate({ root, params, body, host }) {
  const raw = requireBody(body);
  const taskId = params.taskId;
  if (host.caller === 'agent' && await isControlledTask(host, taskId)) {
    await requireDelegated(host, 'trial-create', { taskId });
  }
  const createTrial = await serviceFn('trials', 'createTrial');
  /** @type {Record<string, any>} */
  const args = { taskId, baseHash: raw.baseHash };
  if (raw.taskRev !== undefined && raw.taskRev !== null) args.taskRev = Number(raw.taskRev);
  if (raw.trialId !== undefined && raw.trialId !== null) args.trialId = raw.trialId;
  return createTrial(root, args);
}

/** @param {any} ctx */
async function handleTrialGet({ root, params, query }) {
  const trialStatus = await serviceFn('trials', 'trialStatus');
  return trialStatus(root, params.trialId, { taskId: stringOf(query?.taskId) ?? null });
}

/** @param {any} ctx */
async function handleTrialCandidatesGet({ root, params, query }) {
  const listTrialCandidates = await serviceFn('trials', 'listTrialCandidates');
  return listTrialCandidates(root, params.trialId, { taskId: stringOf(query?.taskId) ?? null });
}

/** @param {any} ctx */
async function handleTrialCandidatesPost({ root, params, body, host }) {
  const raw = requireBody(body);
  const ops = raw.ops;
  if (!Array.isArray(ops) || !ops.length) {
    throw new AutoEditError('invalid-ops', 'ops must be a non-empty array', { where: 'ops', exitCode: 2 });
  }
  let taskId = raw.taskId !== undefined && raw.taskId !== null ? stringOf(raw.taskId) : null;
  if (host.caller === 'agent') {
    const findTrial = await serviceFn('trials', 'findTrial');
    const found = await findTrial(root, params.trialId, { taskId });
    taskId = String(found.taskId ?? '');
    if (await isControlledTask(host, taskId)) {
      await requireDelegated(host, 'trial-propose', { taskId, trialId: params.trialId });
    }
  }
  const proposeCandidate = await serviceFn('trials', 'proposeCandidate');
  /** @type {Record<string, any>} */
  const args = { trialId: params.trialId, ops };
  if (taskId) args.taskId = taskId;
  if (raw.candidateId !== undefined && raw.candidateId !== null) args.candidateId = raw.candidateId;
  if (raw.parentCandidateId !== undefined && raw.parentCandidateId !== null) args.parentCandidateId = raw.parentCandidateId;
  return proposeCandidate(root, args);
}

/** @param {any} ctx */
async function handleTrialCompare({ root, params, body }) {
  const raw = requireBody(body);
  const compareTrial = await serviceFn('trials', 'compareTrial');
  /** @type {Record<string, any>} */
  const args = { trialId: params.trialId };
  if (raw.taskId !== undefined && raw.taskId !== null) args.taskId = raw.taskId;
  if (raw.targets !== undefined && raw.targets !== null) {
    args.targets = Array.isArray(raw.targets) ? raw.targets.map(String) : listOf(raw.targets);
  }
  if (raw.anchor !== undefined && raw.anchor !== null) args.anchor = raw.anchor;
  if (raw.clipId !== undefined) args.clipId = raw.clipId;
  if (raw.anchorClip !== undefined) args.anchorClip = raw.anchorClip;
  if (raw.sourceTime !== undefined) args.sourceTime = numberOrString(raw.sourceTime);
  if (raw.before !== undefined) args.before = numberOrString(raw.before);
  if (raw.after !== undefined) args.after = numberOrString(raw.after);
  return compareTrial(root, args);
}

/** @param {any} ctx */
async function handleCandidateGet({ root, params, query }) {
  const getCandidate = await serviceFn('trials', 'getCandidate');
  return getCandidate(root, {
    id: params.candidateId,
    taskId: stringOf(query?.taskId) ?? null,
    trialId: stringOf(query?.trialId) ?? null,
  });
}

/** @param {any} ctx */
async function handleCandidateDiscard({ root, params, body, host }) {
  const raw = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const getCandidate = await serviceFn('trials', 'getCandidate');
  const candidate = await getCandidate(root, { id: params.candidateId, taskId: raw.taskId ?? null, trialId: raw.trialId ?? null });
  if (host.caller === 'agent' && await isControlledTask(host, candidate.taskId)) {
    await requireDelegated(host, 'trial-discard', { taskId: candidate.taskId, candidateId: params.candidateId });
  }
  const discardCandidate = await serviceFn('trials', 'discardCandidate');
  return discardCandidate(root, params.candidateId, {
    taskId: candidate.taskId,
    trialId: candidate.trialId,
    ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
  });
}

/** @param {any} ctx */
async function handleCandidateRefresh({ root, params, body, host }) {
  const raw = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const getCandidate = await serviceFn('trials', 'getCandidate');
  const candidate = await getCandidate(root, { id: params.candidateId, taskId: raw.taskId ?? null, trialId: raw.trialId ?? null });
  if (host.caller === 'agent' && await isControlledTask(host, candidate.taskId)) {
    await requireDelegated(host, 'trial-refresh', { taskId: candidate.taskId, candidateId: params.candidateId });
  }
  const refreshCandidate = await serviceFn('trials', 'refreshCandidate');
  const newCandidateId = raw.newCandidateId ?? raw.candidateId;
  return refreshCandidate(root, params.candidateId, {
    taskId: candidate.taskId,
    trialId: candidate.trialId,
    ...(newCandidateId !== undefined && newCandidateId !== null ? { candidateId: newCandidateId } : {}),
  });
}

/**
 * Commit one verified candidate through the shared transaction. The actor, policy revision and authorization come
 * only from the host decision; stale base/task/dependencies map to 409, unauthorized to 403 and invalid ops or
 * candidate content to 422. A failed commit is never retried automatically; callers inspect the op status route.
 * @param {any} ctx
 */
async function handleTaskCommit({ root, params, body, host }) {
  const raw = requireBody(body);
  const taskId = params.taskId;
  const candidateId = raw.candidateId;
  if (typeof candidateId !== 'string' || !candidateId) {
    throw new AutoEditError('invalid-request', 'candidateId is required', { where: 'candidateId', exitCode: 2 });
  }
  if (typeof raw.baseHash !== 'string' || !raw.baseHash) {
    throw new AutoEditError('invalid-request', 'baseHash (the current filmHash) is required', { where: 'baseHash', exitCode: 2 });
  }
  if (typeof raw.opId !== 'string' || !raw.opId) {
    throw new AutoEditError('invalid-request', 'opId is required for an idempotent commit', { where: 'opId', exitCode: 2 });
  }
  const rawTaskRev = raw.taskRev ?? raw.expectedTaskRev;
  if (rawTaskRev !== undefined && rawTaskRev !== null && !Number.isFinite(Number(rawTaskRev))) {
    throw new AutoEditError('invalid-request', 'taskRev must be a number', { where: 'taskRev', exitCode: 2 });
  }
  const decision = await requireDelegated(host, 'trial-commit', { taskId, candidateId });
  const getCandidate = await serviceFn('trials', 'getCandidate');
  const candidate = await getCandidate(root, { id: candidateId, taskId });
  const verified = await verifyCandidateContent(candidate);
  const commitCandidate = await serviceFn('trials', 'commitCandidate');
  const grant = commitGrant(host, decision);
  /* Destructive candidates pass the same confirmation/budget gate as edit apply. Already committed, stale or
   * discarded candidates skip it so idempotent replay works before any second confirmation. Classes are computed
   * from the verified base and candidate snapshots, never read from mutable candidate.json metadata. */
  const candidateDestructive = await serviceFn('trials', 'candidateDestructive');
  const destructive = candidateDestructive({
    classes: classifyChanges(verified.baseValue, verified.afterValue, verified.ops).classes,
  });
  const auth = candidate.state === 'proposed' && destructive.length > 0
    ? await prepareAuthorization({
      root,
      io: { authorize: async () => ({ ...grant, policy: { mode: decision.mode, settingsHash: host.autonomy.settingsHash, policyRev: host.policyRev } }), env: process.env },
      action: 'trial.commit',
      command: 'trial commit',
      opId: raw.opId,
      baseHash: raw.baseHash,
      ops: Array.isArray(candidate.ops) ? candidate.ops : [],
      destructive,
      suppliedConfirm: raw.confirm ?? null,
      taskId,
      candidateId,
      candidate: true,
    })
    : null;
  const baseDecision = commitDecision(host, decision);
  const finalDecision = auth
    ? {
      ...baseDecision,
      mode: auth.decision.mode,
      reasons: auth.decision.reasons ?? baseDecision.reasons,
      ...(auth.decision.budget ? { budget: auth.decision.budget } : {}),
      ...(auth.decision.confirm ? { confirm: auth.decision.confirm } : {}),
      ...(auth.decision.usage !== undefined ? { usage: auth.decision.usage, needed: auth.decision.needed } : {}),
    }
    : baseDecision;
  /** @type {Record<string, any>} */
  const args = {
    candidateId,
    taskId,
    baseHash: raw.baseHash,
    opId: raw.opId,
    actor: actorOf(decision),
    policyRev: grant.policyRev,
    authorizationRef: grant.authorizationRef,
    authorize: auth ? auth.authorize : async () => grant,
    requireHost: true,
    decision: finalDecision,
  };
  if (rawTaskRev !== undefined && rawTaskRev !== null) args.expectedTaskRev = Number(rawTaskRev);
  if (typeof raw.note === 'string') args.note = raw.note;
  if (typeof raw.failpoint === 'string') args.failpoint = raw.failpoint;
  return commitCandidate(root, args);
}

/* ── review and delivery handlers ────────────────────────────────────────── */

const TASKS_DIR = '.film/auto-edit/tasks';

/** @param {string} path */
async function pathExists(path) {
  try { await access(path); return true; } catch (error) {
    if (error && /** @type {any} */ (error).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Validate one identifier used as a path segment or route parameter.
 * @param {unknown} value
 * @param {string} where
 */
function safeSegment(value, where) {
  const s = typeof value === 'string' ? value : value == null ? '' : String(value);
  if (!s || s === '.' || s === '..' || s.includes('/') || s.includes('\\') || s.includes('\0')) {
    throw new AutoEditError('invalid-request', `${where} is not a valid identifier`, { where, exitCode: 2, actual: s || null });
  }
  return s;
}

/**
 * Locate the task that owns a review. The assessments route names only the review, so the host resolves the task
 * from the project's task review directories (or a caller-supplied hint) and never guesses across projects.
 * @param {string} root
 * @param {string} reviewId
 * @param {string | null} [hintedTaskId]
 */
async function findReviewTaskId(root, reviewId, hintedTaskId = null) {
  const review = safeSegment(reviewId, 'reviewId');
  /** @param {string} taskId */
  const owns = async (taskId) => {
    const dir = join(root, TASKS_DIR, safeSegment(taskId, 'taskId'), 'reviews');
    return (await pathExists(join(dir, `${review}.json`))) || (await pathExists(join(dir, review)));
  };
  if (hintedTaskId) {
    const hinted = safeSegment(hintedTaskId, 'taskId');
    if (await owns(hinted)) return hinted;
  }
  /** @type {string[]} */
  const matches = [];
  /** @type {any[]} */
  let entries = [];
  try {
    entries = await readdir(join(root, TASKS_DIR), { withFileTypes: true });
  } catch (error) {
    if (!error || /** @type {any} */ (error).code !== 'ENOENT') throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (await owns(entry.name)) matches.push(entry.name);
  }
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new AutoEditError('review-ambiguous', `review ${review} exists in multiple tasks; pass taskId`, {
      where: 'reviewId', exitCode: 2, data: { reviewId: review, taskIds: matches },
    });
  }
  throw new AutoEditError('review-missing', `review ${review} was not found`, { where: 'reviewId', exitCode: 2, data: { reviewId: review } });
}

/**
 * Run a task-level review for one target (main, candidate:<id> or artifact:<id>). Only task review records are
 * written; the SPEC-027 `.film/review.json` is never touched. Agent connections need a delegated grant on a
 * controlled task.
 * @param {any} ctx
 */
async function handleTaskReviewsPost({ root, params, body, host }) {
  if (!host.caller) throw new AutoEditError('unauthenticated', 'task review requires an authenticated Studio connection', { where: 'authorization', exitCode: 4 });
  const raw = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const taskId = params.taskId;
  if (host.caller === 'agent' && await isControlledTask(host, taskId)) {
    await requireDelegated(host, 'task-review', { taskId });
  }
  const runTaskReview = await serviceFn('review', 'runTaskReview');
  /** @type {Record<string, any>} */
  const args = { taskId };
  if (raw.target !== undefined && raw.target !== null) args.target = String(raw.target);
  if (raw.timelineRange !== undefined && raw.timelineRange !== null) args.timelineRange = rangeOf(raw.timelineRange);
  if (Array.isArray(raw.provided)) args.provided = raw.provided;
  if (raw.scope !== undefined && raw.scope !== null) args.scope = raw.scope;
  if (typeof raw.reviewId === 'string' && raw.reviewId) args.reviewId = raw.reviewId;
  if (typeof raw.note === 'string') args.note = raw.note;
  if (host.actor) args.actor = host.actor;
  if (host.policyRev !== undefined && host.policyRev !== null) args.policyRev = host.policyRev;
  return runTaskReview(root, args);
}

/**
 * Append an assessment event to a task review. The reviewer identity is taken from the connection, not from the
 * body; the service writes an immutable event file under the review's assessments directory.
 * @param {any} ctx
 */
async function handleReviewAssessmentsPost({ root, params, body, host }) {
  if (!host.caller) throw new AutoEditError('unauthenticated', 'review assessment requires an authenticated Studio connection', { where: 'authorization', exitCode: 4 });
  const raw = requireBody(body);
  const reviewId = safeSegment(params.reviewId, 'reviewId');
  const taskHint = raw.taskId ?? raw.task;
  const taskId = await findReviewTaskId(root, reviewId, taskHint != null ? stringOf(taskHint) : null);
  if (host.caller === 'agent' && await isControlledTask(host, taskId)) {
    await requireDelegated(host, 'task-review-assess', { taskId, reviewId });
  }
  // Accept a single assessment, an array, or `{input: {assessments: [...]}}`; the CLI `--input` shape is the same.
  const rawInput = raw.input !== undefined ? raw.input : raw;
  /** @type {any} */
  let input;
  if (Array.isArray(rawInput)) {
    input = rawInput.map((item) => (item && typeof item === 'object' && !Array.isArray(item) ? { ...item } : item));
  } else if (rawInput && typeof rawInput === 'object') {
    input = { ...rawInput };
    delete input.taskId;
    delete input.task;
    if (Array.isArray(input.assessments)) {
      input.assessments = input.assessments.map((/** @type {any} */ item) => (item && typeof item === 'object' && !Array.isArray(item) ? { ...item } : item));
    }
  } else {
    input = {};
  }
  // The host is the only source of the reviewer identity; an agent request cannot claim to be the user.
  // `assessTaskReview` accepts agent/human/host, so a person connection is recorded as human.
  const identity = host.caller === 'person' ? 'human' : host.caller === 'agent' ? 'agent' : null;
  if (identity) {
    if (Array.isArray(input)) {
      for (const item of input) if (item && typeof item === 'object' && !Array.isArray(item)) item.by = identity;
    } else if (Array.isArray(input.assessments)) {
      for (const item of input.assessments) if (item && typeof item === 'object' && !Array.isArray(item)) item.by = identity;
    } else {
      input.by = identity;
    }
  }
  const assessTaskReview = await serviceFn('review', 'assessTaskReview');
  /** @type {Record<string, any>} */
  const args = { taskId, reviewId, input };
  if (host.actor) args.actor = host.actor;
  return assessTaskReview(root, args);
}

/**
 * Derive the task delivery status from the stored reviews, artifacts, pending operations and task revision.
 * Read-only.
 * @param {any} ctx
 */
async function handleTaskReviewStatus({ root, params }) {
  const taskReviewStatus = await serviceFn('review', 'taskReviewStatus');
  return taskReviewStatus(root, { taskId: params.taskId });
}

/**
 * Read one stored task review record. Never falls back to the SPEC-027 `.film/review.json`.
 * @param {any} ctx
 */
async function handleReviewGet({ root, params, query }) {
  const reviewId = safeSegment(params.reviewId, 'reviewId');
  const readTaskReview = await serviceFn('review', 'readTaskReview');
  /** @type {Record<string, any>} */
  const args = { reviewId };
  const taskHint = query?.taskId ?? query?.task;
  if (taskHint !== undefined && taskHint !== null && taskHint !== '') args.taskId = stringOf(taskHint);
  return readTaskReview(root, args);
}

/**
 * Sign off one delivery: recheck authorization, the film hash, artifact files and required task review conditions
 * through `review.deliverTask`. The same deliveryId and payload only reads the original receipt (idempotent, no
 * rewrite); stale, missing or unknown items come back with per-item reasons (409/422). The host authorizer is the
 * only source of the delivery actor; the body cannot assert it.
 * @param {any} ctx
 */
async function handleTaskDeliver({ root, params, body, host }) {
  if (!host.caller) throw new AutoEditError('unauthenticated', 'delivery requires an authenticated Studio connection', { where: 'authorization', exitCode: 4 });
  const raw = requireBody(body);
  const taskId = params.taskId;
  if (typeof raw.filmHash !== 'string' || !raw.filmHash) {
    throw new AutoEditError('invalid-request', 'filmHash (the full current filmHash) is required', { where: 'filmHash', exitCode: 2 });
  }
  if (typeof raw.deliveryId !== 'string' || !raw.deliveryId) {
    throw new AutoEditError('invalid-request', 'deliveryId is required for an idempotent delivery', { where: 'deliveryId', exitCode: 2 });
  }
  const artifactIds = raw.artifactIds === undefined || raw.artifactIds === null ? [] : raw.artifactIds;
  const reviewIds = raw.reviewIds === undefined || raw.reviewIds === null ? [] : raw.reviewIds;
  if (!Array.isArray(artifactIds) || !artifactIds.every((id) => typeof id === 'string' && id)) {
    throw new AutoEditError('invalid-request', 'artifactIds must be an array of artifact ids', { where: 'artifactIds', exitCode: 2 });
  }
  if (!Array.isArray(reviewIds) || !reviewIds.every((id) => typeof id === 'string' && id)) {
    throw new AutoEditError('invalid-request', 'reviewIds must be an array of review ids', { where: 'reviewIds', exitCode: 2 });
  }
  const rawRev = raw.taskRev ?? raw.expectedRev ?? raw.expectedTaskRev;
  if (rawRev !== undefined && rawRev !== null && !Number.isFinite(Number(rawRev))) {
    throw new AutoEditError('invalid-request', 'taskRev must be a number', { where: 'taskRev', exitCode: 2 });
  }
  const claim = { taskId, deliveryId: raw.deliveryId };
  // Sign-off is a host decision: a person connection counts directly, an agent connection needs a delegated
  // autopilot grant. A draft task owned by an agent is still refused here, because no host authorized the sign-off.
  const decision = await requireDelegated(host, 'task-deliver', claim);
  const grant = {
    ...commitGrant(host, decision),
    decidedBy: decision.decidedBy ?? host.actor ?? null,
    managed: Boolean(decision.managed) && Boolean(host.managed),
    hostAuthorized: Boolean(decision.hostAuthorized),
  };
  const hostAuthorize = async () => grant;
  Object.assign(hostAuthorize, grant);
  const deliverTask = await serviceFn('review', 'deliverTask');
  /** @type {Record<string, any>} */
  const args = {
    taskId,
    filmHash: raw.filmHash,
    artifactIds,
    reviewIds,
    deliveryId: raw.deliveryId,
    hostAuthorize,
    managed: grant.managed,
    // `deliverTask` records a string actor; derive it only from the authenticated connection/decision.
    actor: String(host.actor ?? decision.decidedBy ?? 'agent'),
    policyRev: grant.policyRev,
  };
  if (rawRev !== undefined && rawRev !== null) args.expectedRev = Number(rawRev);
  if (typeof raw.note === 'string') args.note = raw.note;
  return deliverTask(root, args);
}

/* ── experience handlers ─────────────────────────────────────────────────── */

/** @param {any} ctx */
async function handleExperienceFind({ root, body }) {
  const raw = requireBody(body);
  const findCases = await serviceFn('experience', 'findCases');
  const taskId = raw.taskId ?? raw.task;
  return findCases({
    root,
    ...(taskId !== undefined ? { taskId } : {}),
    query: raw.query,
    ...(raw.limit !== undefined ? { limit: intOf(raw.limit) } : {}),
    ...(raw.routes !== undefined ? { routes: listOf(raw.routes) } : {}),
  });
}

/** @param {any} ctx */
async function handleExperienceCard({ root, params, query }) {
  const showCard = await serviceFn('experience', 'showCard');
  const version = query?.version;
  return showCard({
    root,
    cardId: params.cardId,
    ...(version !== undefined && version !== null && version !== '' ? { version: intOf(version) } : {}),
  });
}

/* ── preview handlers ────────────────────────────────────────────────────── */

/**
 * Preview one candidate over a window. Only cache entries and association records are written; the main film is
 * never touched. When the capability is `unsupported` the response still carries `previewCapability` and
 * `depsStatus` with `status: 'unsupported'`, and the target remains the candidate (never a silent main fallback).
 * @param {any} ctx
 */
async function handleCandidatePreview({ root, params, body }) {
  const raw = requireBody(body);
  const previewCandidate = await serviceFn('preview', 'previewCandidate');
  const timelineRange = raw.timelineRange ?? raw.timeline_range ?? raw.timeline;
  /** @type {Record<string, any>} */
  const opts = {
    candidateId: params.candidateId,
    ...(raw.taskId !== undefined && raw.taskId !== null ? { taskId: raw.taskId } : {}),
    ...(raw.trialId !== undefined && raw.trialId !== null ? { trialId: raw.trialId } : {}),
  };
  if (timelineRange !== undefined && timelineRange !== null) opts.timelineRange = timelineRange;
  for (const key of ['mode', 'resolution', 'fps', 'mixMode', 'subtitleMode', 'normalized', 'deps', 'fonts', 'page']) {
    if (raw[key] !== undefined) opts[key] = raw[key];
  }
  const result = await previewCandidate(root, opts);
  return {
    schema: result?.schema ?? ENVELOPE_SCHEMA,
    command: 'trial preview',
    ok: true,
    status: result?.ok === false ? (result.status ?? 'unsupported') : (result?.status ?? 'ok'),
    data: {
      ...result,
      previewCapability: result?.previewCapability ?? result?.capability ?? null,
    },
    warnings: Array.isArray(result?.warnings) ? result.warnings : [],
    nextActions: Array.isArray(result?.nextActions) ? result.nextActions : [],
  };
}

/* ── edit handlers ───────────────────────────────────────────────────────── */

const EDIT_APPLY_ACTION = /^edit\.[A-Za-z][A-Za-z0-9_.-]*$/;
const EDIT_UNDO_ACTIONS = ['edit.undo', 'trial.undo', 'operation.undo'];

/**
 * Validate the action name sent by a write caller. The edit routes only accept their own domain's actions; other
 * domains use their own routes and host decisions.
 * @param {Record<string, any>} raw
 * @param {string} fallback
 * @param {RegExp | string[]} allowed
 */
function editActionOf(raw, fallback, allowed) {
  const action = raw.action === undefined || raw.action === null || raw.action === '' ? fallback : raw.action;
  const valid = typeof action === 'string'
    && (allowed instanceof RegExp ? allowed.test(action) : allowed.includes(action));
  if (!valid) {
    throw new AutoEditError('invalid-action', `unsupported edit action ${String(action)}`, {
      where: 'action', exitCode: 2, actual: action ?? null,
    });
  }
  return action;
}

/**
 * Apply a controlled ops batch for an authenticated Studio connection. Dry-run is a pure local preview on the
 * current film (no host call, no write). A real apply passes the host's authorizer to `runOpsWrite`, so
 * `prepareAuthorization` is the one external decision and `commitFilm` reuses its grant.
 * @param {any} ctx
 */
async function handleEditApply({ root, body, host }) {
  if (!host.caller) {
    throw new AutoEditError('unauthenticated', 'edit apply requires an authenticated Studio connection', {
      where: 'authorization', exitCode: 4,
    });
  }
  const raw = requireBody(body);
  const action = editActionOf(raw, 'edit.apply', EDIT_APPLY_ACTION);
  const dryRun = raw.dryRun === true;
  let opId = raw.opId;
  if ((typeof opId !== 'string' || !opId) && dryRun) opId = 'dry-run';
  if (typeof opId !== 'string' || !opId) {
    throw new AutoEditError('invalid-request', 'opId is required for an idempotent edit apply', { where: 'opId', exitCode: 2 });
  }
  if (raw.expect !== undefined && raw.expect !== null && (typeof raw.expect !== 'object' || Array.isArray(raw.expect))) {
    throw new AutoEditError('invalid-request', 'expect must be an object of field guards', { where: 'expect', exitCode: 2 });
  }
  return runOpsWrite(root, {
    io: { authorize: host.hostAuthorize, env: process.env, policyRev: host.policyRev },
    command: 'edit apply',
    action,
    opId,
    ops: raw.ops,
    requestedBaseHash: raw.baseHash ?? null,
    requestedBaseRev: raw.baseRev ?? null,
    rebase: raw.rebase === true,
    expect: raw.expect ?? {},
    dryRun,
    confirm: raw.confirm ?? null,
    note: typeof raw.note === 'string' ? raw.note : null,
    taskId: raw.taskId != null && raw.taskId !== '' ? stringOf(raw.taskId) : null,
    candidateId: raw.candidateId != null && raw.candidateId !== '' ? stringOf(raw.candidateId) : null,
  });
}

/**
 * Read-only preview for a dry-run undo probe. Mirrors the replay/base/evidence/plan checks without running the
 * guard, asking the host for authorization, or writing any file.
 * @param {string} root
 * @param {{ targetOpId: string, newOpId: string | null, requestedBaseHash: string | null }} opts
 */
async function previewEditUndo(root, { targetOpId, newOpId, requestedBaseHash }) {
  const log = await readEditLog(root);
  const target = [...log.events].reverse().find((e) => e?.opId === targetOpId && ['commit', 'undo'].includes(e.kind ?? 'commit'));
  if (!target) {
    throw new AutoEditError('op-not-found', `no committed operation ${targetOpId}`, {
      exitCode: 2, where: 'opId', actual: targetOpId, data: { code: 'op-not-found', opId: targetOpId },
    });
  }
  const loaded = await readFilmState(root);
  const plannedNewOpId = newOpId ?? `undo:${targetOpId}`;
  const prior = log.events.find((e) => e?.opId === plannedNewOpId && ['commit', 'undo'].includes(e.kind ?? 'commit'));
  if (prior) {
    if (prior.kind === 'undo' && prior.undoOf === targetOpId) {
      return {
        ok: true, dryRun: true, replayed: true, state: 'undone', targetOpId, undoOf: targetOpId,
        opId: plannedNewOpId, currentHash: loaded.hash, currentRev: loaded.rev, baseHash: loaded.hash,
        baseRev: loaded.rev, filmHash: loaded.hash, filmRev: loaded.rev, rev: loaded.rev,
        planned: [], skipped: [], warnings: [],
      };
    }
    throw new AutoEditError('opid-reused', `opId ${plannedNewOpId} was already used for a different request`, {
      exitCode: 2, where: 'opId', actual: plannedNewOpId, data: { code: 'opid-reused', opId: plannedNewOpId },
    });
  }
  if (typeof requestedBaseHash === 'string' && requestedBaseHash && requestedBaseHash !== loaded.hash) {
    throw new AutoEditError('base-stale', 'film.html changed since the request baseline', {
      exitCode: 3, where: 'baseHash', expected: requestedBaseHash, actual: loaded.hash, retryable: true,
      data: { code: 'base-stale', filmHash: loaded.hash, filmRev: loaded.rev, rev: loaded.rev },
    });
  }
  const dir = operationDir(root, targetOpId);
  const beforeText = await readTextOrNull(join(dir, 'before.html'));
  const afterText = await readTextOrNull(join(dir, 'after.html'));
  if (beforeText == null || afterText == null) {
    throw new AutoEditError('undo-unavailable', `operation ${targetOpId} has no before/after evidence to undo from`, {
      exitCode: 1, where: 'opId', actual: targetOpId, data: { code: 'undo-unavailable', opId: targetOpId },
    });
  }
  const beforeParsed = readFilmFile(beforeText);
  const afterParsed = readFilmFile(afterText);
  if (!beforeParsed?.value || !afterParsed?.value) {
    throw new AutoEditError('undo-unavailable', `operation ${targetOpId} evidence does not read as a film`, {
      exitCode: 1, where: 'opId', actual: targetOpId, data: { code: 'undo-unavailable', opId: targetOpId },
    });
  }
  const planUndo = await serviceFn('edits', 'planUndo');
  const targetOps = Array.isArray(target.ops) ? target.ops : [];
  const plan = planUndo({
    currentValue: loaded.value,
    targetOp: { ops: targetOps, beforeValue: beforeParsed.value, afterValue: afterParsed.value },
    currentRev: loaded.rev,
  });
  if (plan?.blocked?.length) {
    const first = plan.blocked[0];
    throw new AutoEditError('undo-blocked', `undo of ${targetOpId} is blocked: ${first.reason ?? first.code}`, {
      exitCode: 4, where: 'undo', retryable: false,
      data: { code: 'undo-blocked', opId: targetOpId, blocked: plan.blocked, irreversible: true },
    });
  }
  const planned = Array.isArray(plan?.ops) ? plan.ops : [];
  return {
    ok: true, dryRun: true, replayed: false, state: planned.length ? 'would-undo' : 'already-before',
    targetOpId, undoOf: targetOpId, opId: plannedNewOpId, currentHash: loaded.hash, currentRev: loaded.rev,
    baseHash: loaded.hash, baseRev: loaded.rev, filmHash: loaded.hash, filmRev: loaded.rev, rev: loaded.rev,
    planned, skipped: plan?.skipped ?? [], warnings: [],
  };
}

/**
 * Undo one committed operation with a typed inverse. The shared `undoOperation` core replays by `newOpId`, checks
 * the optional strict base hash, plans and verifies the inverse, runs the unified guard, and takes the single host
 * authorization decision through `prepareAuthorization`. Already-before plans return their clean state record.
 * `dryRun: true` performs a read-only preview (never calls the host or writes the film).
 * @param {any} ctx
 */
async function handleEditUndo({ root, body, host }) {
  if (!host.caller) {
    throw new AutoEditError('unauthenticated', 'edit undo requires an authenticated Studio connection', {
      where: 'authorization', exitCode: 4,
    });
  }
  const raw = requireBody(body);
  const action = editActionOf(raw, 'edit.undo', EDIT_UNDO_ACTIONS);
  const targetOpId = raw.undoOf ?? raw.opId;
  if (typeof targetOpId !== 'string' || !targetOpId) {
    throw new AutoEditError('invalid-request', 'undoOf (the operation id to undo) is required', {
      where: 'undoOf', exitCode: 2,
    });
  }
  const newOpId = raw.newOpId ?? raw.undoOpId ?? null;
  if (newOpId !== null && (typeof newOpId !== 'string' || !newOpId)) {
    throw new AutoEditError('invalid-request', 'newOpId must be a non-empty string', { where: 'newOpId', exitCode: 2 });
  }
  if (raw.dryRun === true) {
    return previewEditUndo(root, {
      targetOpId,
      newOpId,
      requestedBaseHash: raw.baseHash ?? raw.requestedBaseHash ?? null,
    });
  }
  const result = await undoOperation(root, {
    targetOpId,
    newOpId,
    io: { authorize: host.hostAuthorize, env: process.env, policyRev: host.policyRev },
    action,
    command: 'edit undo',
    requestedBaseHash: raw.baseHash ?? raw.requestedBaseHash ?? null,
    confirm: raw.confirm ?? null,
    note: typeof raw.note === 'string' ? raw.note : null,
    ...(raw.taskId !== undefined ? { taskId: raw.taskId } : {}),
    ...(raw.candidateId !== undefined ? { candidateId: raw.candidateId } : {}),
    alreadyBefore: true,
  });
  if (result.alreadyBefore) {
    return {
      ok: true, replayed: false, state: 'already-before', undone: false, alreadyBefore: true,
      opId: result.opId, targetOpId: result.targetOpId, undoOf: result.undoOf ?? targetOpId,
      skipped: result.skipped ?? [], warnings: result.warnings ?? [],
      currentHash: result.currentHash ?? null, currentRev: result.currentRev ?? null,
      baseHash: result.baseHash ?? null, baseRev: result.baseRev ?? null,
      filmHash: result.filmHash ?? null, filmRev: result.filmRev ?? null, rev: result.rev ?? null,
    };
  }
  return successPayload(result.receipt, {
    rebased: false, cas: 'hash', warnings: result.warnings ?? [],
    ...(result.replayed ? {} : {
      changed: result.changed, destructive: result.destructive, decision: result.decision, skipped: result.skipped ?? [],
    }),
  });
}

/* ── operation handlers ──────────────────────────────────────────────────── */

/**
 * GET an operation's authoritative state. `absent` is returned only when the commit service confirmed there is no
 * intent, receipt, state or ledger event for the id; any other failure propagates as an error (never as absent).
 * @param {any} ctx
 */
async function handleOperationGet({ root, params }) {
  const operationStatus = await serviceFn('commit', 'operationStatus');
  const status = await operationStatus(root, params.opId);
  return status;
}

/**
 * Undo a committed operation with a typed inverse, a new opId and the current filmHash as base. The target op is
 * the route parameter; the inverse is guarded field by field against the current film, so unrelated later edits are
 * preserved and any conflicting later edit blocks the undo instead of overwriting it.
 * @param {any} ctx
 */
async function handleOperationUndo({ root, params, body, host }) {
  const raw = requireBody(body);
  const targetOpId = params.opId;
  const newOpId = raw.newOpId ?? raw.undoOpId ?? raw.opId;
  if (typeof newOpId !== 'string' || !newOpId) {
    throw new AutoEditError('invalid-request', 'newOpId is required for an undo', { where: 'newOpId', exitCode: 2 });
  }
  const baseHash = raw.baseHash;
  if (typeof baseHash !== 'string' || !baseHash) {
    throw new AutoEditError('invalid-request', 'baseHash (the current filmHash) is required for an undo', { where: 'baseHash', exitCode: 2 });
  }
  const runUndoOperation = () => undoOperation(root, {
    targetOpId,
    newOpId,
    io: { authorize: host.hostAuthorize, env: process.env, policyRev: host.policyRev },
    action: 'operation.undo',
    command: 'operation undo',
    requestedBaseHash: baseHash,
    confirm: raw.confirm ?? null,
    note: typeof raw.note === 'string' ? raw.note : null,
    ...(raw.taskId !== undefined ? { taskId: raw.taskId } : {}),
    ...(raw.candidateId !== undefined ? { candidateId: raw.candidateId } : {}),
    alreadyBefore: true,
  });
  /* A retry with the same newOpId returns the original receipt (or opid-reused) before any target-state
     precheck: later edits must never turn an idempotent retry into a different error. */
  const log = await readEditLog(root);
  if (log.events.some((e) => e?.opId === newOpId && ['commit', 'undo'].includes(e.kind ?? 'commit'))) {
    const replayed = await runUndoOperation();
    return { ...replayed.receipt, undoOf: targetOpId, skipped: replayed.skipped ?? [] };
  }
  const operationStatus = await serviceFn('commit', 'operationStatus');
  const operationDir = await serviceFn('commit', 'operationDir');
  const planUndo = await serviceFn('edits', 'planUndo');

  const status = await operationStatus(root, targetOpId);
  if (status.state === 'absent') {
    throw new AutoEditError('operation-missing', `operation ${targetOpId} was not found`, {
      where: 'opId', exitCode: 2, data: { opId: targetOpId },
    });
  }
  if (status.state === 'reconcile-required' || status.state === 'reconcile') {
    throw new AutoEditError('reconcile-required', `operation ${targetOpId} needs reconciliation before it can be undone`, {
      where: 'opId', exitCode: 4, retryable: true, data: status,
    });
  }
  if (status.state === 'committing') {
    throw new AutoEditError('in-flight-commit', `operation ${targetOpId} is still committing and cannot be undone yet`, {
      where: 'opId', exitCode: 4, retryable: true, data: status,
    });
  }
  if (status.state === 'aborted') {
    throw new AutoEditError('undo-blocked', `operation ${targetOpId} was aborted and has nothing to undo`, {
      where: 'opId', exitCode: 4, data: { opId: targetOpId, blocked: [{ code: 'undo-blocked', reason: 'operation-aborted' }], skipped: [] },
    });
  }

  const dir = operationDir(root, targetOpId);
  const intentText = await readTextOrNull(join(dir, 'intent.json'));
  /** @type {any} */
  let intent = null;
  if (intentText) { try { intent = JSON.parse(intentText); } catch { intent = null; } }
  const ops = Array.isArray(intent?.ops) ? intent.ops : [];
  if (!ops.length) {
    throw new AutoEditError('undo-blocked', `operation ${targetOpId} has no stored ops to invert`, {
      where: 'opId', exitCode: 4,
      data: { opId: targetOpId, blocked: [{ code: 'undo-blocked', reason: 'ops-missing' }], skipped: [] },
    });
  }
  const beforeText = await readTextOrNull(join(dir, 'before.html'));
  const afterText = await readTextOrNull(join(dir, 'after.html'));
  const currentText = await readTextOrNull(join(root, 'film.html'));
  if (beforeText == null || afterText == null || currentText == null) {
    throw new AutoEditError('undo-blocked', `operation ${targetOpId} is missing film snapshots needed for a typed undo`, {
      where: 'opId', exitCode: 4,
      data: { opId: targetOpId, blocked: [{ code: 'undo-blocked', reason: 'evidence-missing' }], skipped: [] },
    });
  }
  const beforeParsed = readFilmFile(beforeText);
  const afterParsed = readFilmFile(afterText);
  const currentParsed = readFilmFile(currentText);
  if (!beforeParsed?.value || !afterParsed?.value || !currentParsed?.value) {
    throw new AutoEditError('undo-blocked', `operation ${targetOpId} has unreadable film snapshots`, {
      where: 'opId', exitCode: 4,
      data: { opId: targetOpId, blocked: [{ code: 'undo-blocked', reason: 'evidence-unreadable' }], skipped: [] },
    });
  }
  const plan = planUndo({
    currentValue: currentParsed.value,
    targetOp: { ops, beforeValue: beforeParsed.value, afterValue: afterParsed.value },
    currentRev: status.currentRev,
  });
  if (!plan || plan.canUndo === false || (Array.isArray(plan.blocked) && plan.blocked.length)) {
    const reasons = (/** @type {any[]} */ (plan?.blocked ?? [])).map((/** @type {any} */ b) => b.reason ?? b.message ?? b.code).filter(Boolean);
    throw new AutoEditError('undo-blocked', `operation ${targetOpId} cannot be undone: ${reasons.join('; ') || 'later edits conflict'}`, {
      where: 'opId', exitCode: 4,
      data: { opId: targetOpId, blocked: plan?.blocked ?? [], skipped: plan?.skipped ?? [] },
    });
  }

  const result = await runUndoOperation();
  if (result.alreadyBefore) {
    return {
      state: 'already-before', undone: false, opId: newOpId, targetOpId,
      skipped: result.skipped ?? plan.skipped ?? [], currentHash: result.currentHash ?? status.currentHash ?? null,
      currentRev: result.currentRev ?? status.currentRev ?? null,
    };
  }
  return { ...result.receipt, undoOf: targetOpId, skipped: result.skipped ?? [] };
}

/* ── index handler ───────────────────────────────────────────────────────── */

/**
 * Discovery for `GET /api/projects/{id}/auto-edit`: the project-scoped route table with allowed methods.
 * Read-only and independent of any agent state.
 */
function handleIndex() {
  return {
    schema: ENVELOPE_SCHEMA,
    routes: Object.entries(ALLOWED_METHODS)
      .filter(([name]) => name !== 'index')
      .map(([name, methods]) => ({ name, methods: [...methods] })),
    schemas: {
      envelope: ENVELOPE_SCHEMA,
      taskInput: 'openfilm.task-input/1',
      taskReview: 'openfilm.task-review/1',
      operationIntent: 'openfilm.op-intent/1',
      operationReceipt: 'openfilm.op-receipt/1',
    },
  };
}

/* ── route handlers ──────────────────────────────────────────────────────── */

/** @type {Record<string, (input: any) => any>} */
const HANDLERS = {
  index: handleIndex,
  delegation: handleDelegation,
  'edit-apply': handleEditApply,
  'edit-undo': handleEditUndo,
  'context-project': handleContextProject,
  'context-material': handleContextMaterial,
  'tasks-create': handleTasksCreate,
  task: (ctx) => (ctx.method === 'PATCH' ? handleTaskPatch(ctx) : handleTaskGet(ctx)),
  'task-cancel': handleTaskCancel,
  'task-resume': handleTaskResume,
  'task-trials': handleTaskTrialsCreate,
  'task-commit': handleTaskCommit,
  'task-reviews': handleTaskReviewsPost,
  'task-review-status': handleTaskReviewStatus,
  'task-deliver': handleTaskDeliver,
  trial: handleTrialGet,
  'trial-candidates': (ctx) => (ctx.method === 'POST' ? handleTrialCandidatesPost(ctx) : handleTrialCandidatesGet(ctx)),
  'trial-compare': handleTrialCompare,
  candidate: handleCandidateGet,
  'candidate-discard': handleCandidateDiscard,
  'candidate-refresh': handleCandidateRefresh,
  'candidate-preview': handleCandidatePreview,
  operation: handleOperationGet,
  'operation-undo': handleOperationUndo,
  review: handleReviewGet,
  'review-assessments': handleReviewAssessmentsPost,
  'experience-find': handleExperienceFind,
  'experience-card': handleExperienceCard,
};

/** @type {Record<string, string[]>} */
const ROUTE_METHODS = ALLOWED_METHODS;

/**
 * Dispatch one already-routed auto-edit request. The body is a parsed JSON value (or undefined for GET/HEAD).
 * Returns the HTTP status and envelope body; never throws for expected service errors.
 *
 * @param {{
 *   root: string,
 *   projectId?: string | null,
 *   rest: string,
 *   method?: string,
 *   query?: URLSearchParams | Record<string, any>,
 *   body?: unknown,
 *   caller?: string | null,
 *   req?: any,
 * }} request
 * @returns {Promise<{ status: number, body: Record<string, any>, handled: boolean }>}
 */
export async function autoEditRequest(request) {
  const method = String(request.method ?? 'GET').toUpperCase();
  const match = matchAutoEditRoute(request.rest);
  if (!match) return { status: 404, body: errorEnvelope({ command: '', error: new AutoEditError('not-found', 'no such API', { exitCode: 2 }) }), handled: false };
  const allowed = ROUTE_METHODS[match.name] ?? [];
  if (!allowed.includes(method)) {
    const err = new AutoEditError('method-not-allowed', `${method} is not allowed for ${match.command}; allowed: ${allowed.join(', ')}`, {
      where: 'method', expected: allowed.join('|'), actual: method, exitCode: 2, data: { allowed },
    });
    return { status: 405, body: errorResponse(err, match.command).body, handled: true };
  }
  if (!request.root) {
    const err = new AutoEditError('internal-error', 'the project root is unavailable', { exitCode: 1 });
    return { status: 500, body: errorEnvelope({ command: match.command, error: err }), handled: true };
  }
  const handler = HANDLERS[match.name];
  if (!handler) {
    const err = new AutoEditError('service-unavailable', `${match.command} is not wired to a service yet`, {
      exitCode: 1, retryable: true, data: { route: match.name },
    });
    return { status: 503, body: errorEnvelope({ command: match.command, error: err }), handled: true };
  }
  try {
    const host = await hostContext(request.root, { caller: request.caller, projectId: request.projectId ?? undefined });
    // Writes need an authenticated Studio connection. In the HTTP server `authorize` already rejects unknown keys;
    // this keeps direct adapter calls fail-closed instead of creating unattributed drafts. The delegation route
    // handles its own person-only check so an unknown caller gets the same 403 `forbidden` as an agent.
    if (match.name !== 'delegation' && !host.caller && method !== 'GET' && method !== 'HEAD') {
      throw new AutoEditError('unauthenticated', 'an authenticated Studio connection is required for write routes', {
        where: 'authorization', exitCode: 4,
      });
    }
    const query = readQuery(request.query);
    const body = request.body === undefined ? undefined : sanitizeBody(request.body);
    const result = await handler({ ...request, match, params: match.params, method, query, body, host, command: match.command });
    return { ...okResponse(match.command, result), handled: true };
  } catch (error) {
    return { ...errorResponse(error, match.command), handled: true };
  }
}

/**
 * Studio route hook, matching the other modular route handlers: returns true when the path belongs to auto-edit,
 * writes the JSON response and never throws for service errors.
 * @param {any} req
 * @param {any} res
 * @param {string} root
 * @param {string} rest
 * @param {URL} [url]
 * @param {{ caller?: string | null, projectId?: string, onChange?: (event: any) => void }} [ctx]
 * @returns {Promise<boolean>}
 */
export async function autoEditRoute(req, res, root, rest, url, ctx = {}) {
  const match = matchAutoEditRoute(rest);
  if (!match) return false;
  const method = String(req?.method ?? 'GET').toUpperCase();
  /** @type {{ status: number, body: Record<string, any> } | null} */
  let outcome = null;
  let body;
  try {
    if (method !== 'GET' && method !== 'HEAD' && method !== 'DELETE') {
      body = await readJson(req);
    }
  } catch (error) {
    outcome = errorResponse(error, match.command);
  }
  if (!outcome) {
    let query;
    try {
      query = url ? new URLSearchParams(url.search) : undefined;
    } catch {
      query = undefined;
    }
    const result = await autoEditRequest({
      root, projectId: ctx.projectId ?? null, rest, method, query, body, caller: ctx.caller ?? null, req,
    });
    outcome = { status: result.status, body: result.body };
  }
  json(res, outcome.status, outcome.body);
  return true;
}

export default autoEditRoute;
