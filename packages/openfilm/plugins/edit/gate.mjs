// @ts-check
/**
 * Edit gates (SPEC-024 §5.5, §5.6, SPEC-031 §3.2): locked tracks, host authorization, the effective autonomy mode,
 * the destructive-confirmation token and the destructive budget. The CLI never grants autopilot itself: the host's
 * `authorize(req)` verdict is the only source of a grant, and `.film/settings.json` / `OPENFILM_AUTONOMY` can only
 * lower it.
 */
import { AutoEditError } from '../../src/auto-edit/core.mjs';
import { confirmToken, opsHashOf } from '../../src/auto-edit/edits.mjs';
import { DEFAULT_BUDGET, effectiveAutonomy } from '../../src/auto-edit/autonomy.mjs';
import { readOpsLedger } from '../../src/auto-edit/commit.mjs';

export { confirmToken, opsHashOf };
/*
 * Locked-track checks live in the core guard (SPEC-024 §5.5 unified edit domain guard) so per-op diagnostics and the
 * full before/after semantic comparison share one implementation; these re-exports keep the gate API intact.
 */
export { checkLockedTracks, assertUnlockedTracks } from '../../src/auto-edit/guard.mjs';

/**
 * Resolve the host authorize hook from an io object: `io.host` (function or `{authorize}`) or `io.authorize`.
 * @param {any} io
 * @returns {((req: any) => any) | null}
 */
export function resolveHost(io) {
  if (!io || typeof io !== 'object') return null;
  if (typeof io.authorize === 'function') return io.authorize;
  if (typeof io.host === 'function') return io.host;
  if (io.host && typeof io.host === 'object' && typeof io.host.authorize === 'function') return io.host.authorize.bind(io.host);
  return null;
}

/**
 * The default actor string (agent) from the environment.
 * @param {Record<string, any>} [env]
 * @param {any} [io]
 * @returns {{ kind: string, id: string }}
 */
export function actorFromEnv(env = process.env, io = null) {
  if (io && io.actor && typeof io.actor === 'object') return io.actor;
  const agent = typeof env?.OPENFILM_AGENT === 'string' ? env.OPENFILM_AGENT.trim() : '';
  if (agent) {
    const name = typeof env?.OPENFILM_AGENT_NAME === 'string' && env.OPENFILM_AGENT_NAME.trim() ? env.OPENFILM_AGENT_NAME.trim() : agent;
    return { kind: 'agent', id: name };
  }
  return { kind: 'agent', id: 'cli' };
}

export function hostUnavailable() {
  return new AutoEditError('host-unavailable', 'the host authorization service is not available: controlled writes are refused while offline', {
    exitCode: 1, retryable: true, where: 'host',
    data: {
      code: 'host-unavailable',
      reason: 'host-unavailable',
      nextActions: ['start-studio', 'run-auto-edit-doctor', 'use-offline-candidate'],
    },
  });
}

/**
 * Count destructive commits/undos recorded today (UTC) in the authoritative ledger.
 * @param {string} root
 * @param {number} [now]
 * @returns {Promise<number>}
 */
export async function destructiveUsageToday(root, now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  let ledger;
  try { ledger = await readOpsLedger(root); } catch { return 0; }
  let count = 0;
  for (const event of ledger?.events ?? []) {
    if (!event || !['commit', 'undo'].includes(event.kind ?? 'commit')) continue;
    const at = typeof event.at === 'string' ? event.at.slice(0, 10) : '';
    if (at !== day) continue;
    if (Array.isArray(event.destructive) && event.destructive.length) count += 1;
  }
  return count;
}

/** @param {unknown} v @returns {v is Record<string, any>} */
function isRecord(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Interpret a host verdict. `true` / an object without an explicit denial allows; `false`, null, or an object with
 * `allowed:false` / `authorized:false` / `ok:false` / `deny:true` / `decision:'deny'|'needs-confirm'|'over-budget'`
 * denies with its code/message/exitCode carried through.
 * @param {any} verdict
 * @param {{ action: string, token: string | null, destructive: any[], baseHash: string, opsHash: string }} context
 * @returns {{ allowed: true, grant: any, mode: string } | { allowed: false, code: string, message: string, exitCode: number, data: Record<string, any> }}
 */
function interpretVerdict(verdict, { action, token, destructive, baseHash, opsHash }) {
  if (verdict === true) return { allowed: true, grant: {}, mode: 'copilot' };
  if (verdict == null || verdict === false || typeof verdict !== 'object') {
    return { allowed: false, code: 'unauthorized', message: `host denied ${action}`, exitCode: 1, data: {} };
  }
  const decisionText = typeof verdict.decision === 'string' ? verdict.decision : typeof verdict.status === 'string' ? verdict.status : null;
  const denied = verdict.allowed === false || verdict.authorized === false || verdict.ok === false || verdict.deny === true
    || verdict.denied === true || verdict.allow === false
    || decisionText === 'deny' || decisionText === 'denied' || decisionText === 'needs-confirm' || decisionText === 'over-budget'
    || verdict.code === 'needs-confirm' || verdict.code === 'over-budget';
  if (!denied) {
    const mode = verdict.mode === 'autopilot' || verdict.policy?.mode === 'autopilot' ? 'autopilot' : 'copilot';
    return { allowed: true, grant: verdict, mode };
  }
  let code = typeof verdict.code === 'string' && verdict.code ? verdict.code : null;
  if (!code && decisionText === 'needs-confirm') code = 'needs-confirm';
  if (!code && decisionText === 'over-budget') code = 'over-budget';
  const reason = typeof verdict.reason === 'string' ? verdict.reason : '';
  if (!code && reason.startsWith('delegation-')) {
    const match = /^(delegation-[A-Za-z0-9_-]+)/.exec(reason);
    code = match ? match[1] : reason;
  }
  /* Host policy/capability denials without an explicit code are authorization requirements (exit 4). Legacy
     `{allowed:false, code:'unauthorized'}` keeps exit 1, and delegation-* keeps its own typed code above. */
  if (!code && (reason === 'copilot-mode-human-required' || reason.startsWith('agent-policy-') || reason === 'unauthenticated')) {
    code = 'authorization-required';
  }
  if (!code) code = 'unauthorized';
  const exitCode = Number.isInteger(verdict.exitCode) ? verdict.exitCode
    : (code === 'needs-confirm' || code === 'over-budget' || code === 'authorization-required' || code.startsWith('delegation-') ? 4 : 1);
  const message = typeof verdict.message === 'string' ? verdict.message : typeof verdict.reason === 'string' ? verdict.reason : `host denied ${action}`;
  const confirm = destructive.length && token
    ? { required: true, token, baseHash, opsHash, reasons: destructive }
    : null;
  const data = { ...verdict, code, ...(confirm && !verdict.confirm ? { confirm } : {}) };
  if (verdict.confirm && isRecord(verdict.confirm) && !verdict.confirm.token && confirm) data.confirm = { ...confirm, ...verdict.confirm, token: verdict.confirm.token ?? token };
  return { allowed: false, code, message, exitCode, data };
}

/**
 * Prepare a controlled write: ask the host, derive the effective autonomy mode, enforce destructive confirmation
 * (copilot) or the destructive budget (autopilot), and return the authorize callback for `commitFilm`.
 *
 * @param {{
 *   root: string, io?: any, action: string, command?: string, opId: string, baseHash: string,
 *   ops: any[], destructive: any[], suppliedConfirm?: string | null, revOnly?: boolean,
 *   taskId?: string | null, candidateId?: string | null, candidate?: boolean,
 * }} args
 */
export async function prepareAuthorization({
  root, io = {}, action, command = action, opId, baseHash, ops, destructive = [], suppliedConfirm = null,
  revOnly = false, taskId = null, candidateId = null, candidate = false,
}) {
  const hostFn = resolveHost(io);
  if (!hostFn) throw hostUnavailable();
  const env = io.env ?? process.env;
  const now = typeof io.now === 'function' ? io.now() : (typeof io.now === 'number' ? io.now : Date.now());
  const autonomy = await effectiveAutonomy(root, { env });
  const policyBudget = autonomy.budget ?? { ...DEFAULT_BUDGET };
  const opsHash = opsHashOf(ops);
  const token = destructive.length ? confirmToken(baseHash, ops) : null;
  const baseActor = actorFromEnv(env, io);
  const hostPolicyRev = typeof io?.policyRev === 'string' && io.policyRev ? io.policyRev : null;
  const warnings = [];
  for (const w of autonomy.warnings ?? []) warnings.push(typeof w === 'string' ? w : (w?.code ?? w?.message ?? 'autonomy-warning'));

  const request = {
    action,
    command,
    opId,
    baseHash,
    ops,
    opsHash,
    destructive,
    confirm: { required: Boolean(token), token, supplied: suppliedConfirm ?? null, matched: Boolean(token) && suppliedConfirm === token },
    mode: autonomy.mode,
    policy: { mode: autonomy.mode, settingsHash: autonomy.settingsHash, ...(hostPolicyRev ? { policyRev: hostPolicyRev } : {}) },
    budget: policyBudget,
    actor: baseActor,
    taskId,
    candidateId,
    candidate: Boolean(candidate),
  };
  let verdict;
  try { verdict = await hostFn(request); }
  catch (e) {
    if (e instanceof AutoEditError) throw e;
    throw new AutoEditError('unauthorized', e instanceof Error ? e.message : String(e), { exitCode: 1, where: 'authorize', data: { code: 'unauthorized', cause: e instanceof Error ? e.message : String(e) } });
  }
  const interpreted = interpretVerdict(verdict, { action, token, destructive, baseHash, opsHash });
  if (!interpreted.allowed) {
    throw new AutoEditError(interpreted.code, interpreted.message, { exitCode: interpreted.exitCode, where: 'authorize', data: interpreted.data });
  }
  const grant = interpreted.grant;
  /* Host mode grants autopilot only when the stored policy is autopilot too; settings/env can only lower it. */
  let mode = interpreted.mode === 'autopilot' && autonomy.mode === 'autopilot' ? 'autopilot' : 'copilot';
  if (interpreted.mode === 'autopilot' && autonomy.mode !== 'autopilot') warnings.push('autopilot-downgraded');
  if (revOnly && mode === 'autopilot') { mode = 'copilot'; warnings.push('autopilot-requires-base-hash'); }
  if (revOnly) warnings.push('rev-only-cas');
  const budget = isRecord(grant.budget) ? { ...policyBudget, ...grant.budget } : policyBudget;

  let decision;
  if (destructive.length) {
    if (mode === 'autopilot') {
      const usage = await destructiveUsageToday(root, now);
      const quotaRaw = budget.maxDestructiveOps;
      const quota = typeof quotaRaw === 'number' && Number.isFinite(quotaRaw) ? quotaRaw : 0;
      const needed = destructive.length;
      if (usage + needed > quota) {
        throw new AutoEditError('over-budget', `autopilot budget exceeded: ${needed} destructive change(s) with ${usage} already used today, maxDestructiveOps is ${quota}`, {
          exitCode: 4, where: 'budget.maxDestructiveOps', expected: quota, actual: usage + needed, retryable: false,
          data: { code: 'over-budget', budget, usage, quota, needed, destructive, mode: 'autopilot' },
        });
      }
      decision = {
        mode: 'autopilot',
        reasons: Array.isArray(grant.reasons) ? [...grant.reasons] : ['autopilot-budget'],
        budget,
        usage,
        needed,
      };
    } else {
      if (!token || suppliedConfirm !== token) {
        const confirm = { required: true, token, baseHash, opsHash, reasons: destructive };
        throw new AutoEditError('needs-confirm', `${neededLabel(destructive)} destructive change(s) need confirmation; rerun with --confirm ${token}`, {
          exitCode: 4, where: '--confirm', expected: token, actual: suppliedConfirm ?? null, retryable: false,
          data: { code: 'needs-confirm', destructive, confirm },
        });
      }
      decision = { mode: 'copilot', reasons: ['confirmed'], budget, confirm: { token, baseHash, opsHash } };
    }
  } else {
    decision = { mode, reasons: [mode === 'autopilot' ? 'autopilot-direct' : 'non-destructive'], budget };
  }

  const actor = grant.actor !== undefined && grant.actor !== null ? grant.actor : baseActor;
  const policyRev = grant.policyRev !== undefined ? grant.policyRev : null;
  const authorizationRef = grant.authorizationRef !== undefined ? grant.authorizationRef : null;
  const authorize = async () => ({
    allowed: true,
    mode,
    trusted: true,
    host: true,
    grantedBy: 'host',
    actor,
    policyRev,
    authorizationRef,
    budget,
    reasons: decision.reasons,
  });
  return { mode, budget, decision, authorize, actor, policyRev, authorizationRef, token, warnings, grant, request };
}

function neededLabel(/** @type {any[]} */ destructive) {
  return destructive.length;
}

export { DEFAULT_BUDGET };
