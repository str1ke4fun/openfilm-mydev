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
import { studioKind, trackKind } from '../../studio/server/ops.mjs';

export { confirmToken, opsHashOf };

/** Resolve the host authorize hook from an io object: `io.host` (function or `{authorize}`) or `io.authorize`. */
export function resolveHost(io) {
  if (!io || typeof io !== 'object') return null;
  if (typeof io.authorize === 'function') return io.authorize;
  if (typeof io.host === 'function') return io.host;
  if (io.host && typeof io.host === 'object' && typeof io.host.authorize === 'function') return io.host.authorize.bind(io.host);
  return null;
}

/** The default actor string (agent) from the environment. */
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
    exitCode: 1, retryable: true, where: 'host', data: { code: 'host-unavailable', reason: 'host-unavailable' },
  });
}

/**
 * Locked-track gate (SPEC-024 §5.5). Returns violations `{ track (1-based), trackIndex, clipId, reason }`; never throws.
 * Rules: a named clip on a locked track; a move/insert whose target track is locked; a track op that would unlock a
 * locked track; a props track move to a locked track; a track-layout touching a locked track.
 * @param {{ before: any, ops: any[] }} args
 */
export function checkLockedTracks({ before, ops }) {
  /** @type {any[]} */
  const violations = [];
  const tracks = Array.isArray(before?.tracks) ? before.tracks : [];
  const locked = (/** @type {number} */ index) => Boolean(tracks[index]?.locked);
  const push = (/** @type {number} */ index, /** @type {string} */ reason, /** @type {string | null} */ clipId = null) => {
    if (!Number.isInteger(index) || index < 0 || index >= tracks.length) return;
    violations.push({ track: index + 1, trackIndex: index, clipId, reason, message: `Track ${index + 1} is locked` });
  };
  const find = (/** @type {string} */ id) => {
    for (let t = 0; t < tracks.length; t += 1) {
      const index = (tracks[t]?.clips ?? []).findIndex((/** @type {any} */ c) => c?.id === id);
      if (index >= 0) return { trackIndex: t, clip: tracks[t].clips[index] };
    }
    return null;
  };
  const opList = Array.isArray(ops) ? ops : [];
  for (const op of opList) {
    if (!op || typeof op !== 'object') continue;
    switch (op.op) {
      case 'move': {
        const at = find(op.clip);
        if (!at) break;
        if (locked(at.trackIndex)) push(at.trackIndex, 'clip-on-locked-track', op.clip);
        if (typeof op.track === 'number' && locked(op.track)) push(op.track, 'move-target-locked', op.clip);
        break;
      }
      case 'insert': {
        if (typeof op.from === 'string') {
          const at = find(op.from);
          if (at && locked(at.trackIndex)) push(at.trackIndex, 'clip-on-locked-track', op.from);
        }
        if (typeof op.after === 'string') {
          const at = find(op.after);
          if (at) {
            if (locked(at.trackIndex)) push(at.trackIndex, 'insert-target-locked', op.after);
          }
        } else if (typeof op.track === 'number') {
          if (locked(op.track)) push(op.track, 'insert-target-locked', op.clip?.id ?? null);
        } else if (op.newTrack == null && !(op.track && typeof op.track === 'object')) {
          /* no track named: ops.mjs puts it on the last track showing its kind, else a new track at the end */
          const kind = studioKind(op.from != null ? find(op.from)?.clip ?? op.clip : op.clip);
          let target = -1;
          for (let i = tracks.length - 1; i >= 0; i -= 1) {
            const t = tracks[i];
            if (t?.clips?.length && trackKind(t) === kind) { target = i; break; }
          }
          if (target >= 0 && locked(target)) push(target, 'insert-target-locked', op.clip?.id ?? null);
        }
        break;
      }
      case 'track': {
        if (op.field === 'locked' && !op.value && locked(op.track)) push(op.track, 'unlock-locked-track', null);
        break;
      }
      case 'props': {
        for (const edit of Array.isArray(op.edits) ? op.edits : []) {
          if (edit?.prop !== 'track') continue;
          const at = edit.clip ? find(edit.clip) : null;
          if (at && locked(at.trackIndex)) push(at.trackIndex, 'clip-on-locked-track', edit.clip);
          if (typeof edit.value === 'number' && locked(edit.value)) push(edit.value, 'move-target-locked', edit.clip ?? null);
        }
        break;
      }
      case 'track-layout': {
        const at = Number.isInteger(op.at) ? op.at : 0;
        const span = Math.max(Array.isArray(op.from) ? op.from.length : 0, Array.isArray(op.to) ? op.to.length : 0);
        for (let i = at; i < at + span; i += 1) if (locked(i)) push(i, 'track-layout-locked', null);
        break;
      }
      case 'reorder': {
        if (Number.isInteger(op.from) && locked(op.from)) push(op.from, 'reorder-locked', null);
        if (Number.isInteger(op.to) && locked(op.to)) push(op.to, 'reorder-locked', null);
        break;
      }
      default:
        if (typeof op.clip === 'string') {
          const at = find(op.clip);
          if (at && locked(at.trackIndex)) push(at.trackIndex, 'clip-on-locked-track', op.clip);
        }
    }
  }
  /* de-duplicate by track+clip+reason */
  const seen = new Set();
  return violations.filter((v) => {
    const key = `${v.trackIndex}|${v.clipId ?? ''}|${v.reason}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Throw `locked-track` (exit 1) for the first locked-track violation, message `Track n is locked`. */
export function assertUnlockedTracks(args) {
  const violations = checkLockedTracks(args);
  if (violations.length) {
    const first = violations[0];
    throw new AutoEditError('locked-track', first.message, {
      exitCode: 1, where: 'tracks', data: { code: 'locked-track', track: first.track, trackIndex: first.trackIndex, clipId: first.clipId ?? null, violations },
    });
  }
}

/** Count destructive commits/undos recorded today (UTC) in the authoritative ledger. */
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

function isRecord(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Interpret a host verdict. `true` / an object without an explicit denial allows; `false`, null, or an object with
 * `allowed:false` / `authorized:false` / `ok:false` / `deny:true` / `decision:'deny'|'needs-confirm'|'over-budget'`
 * denies with its code/message/exitCode carried through.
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
  if (!code) code = 'unauthorized';
  const exitCode = Number.isInteger(verdict.exitCode) ? verdict.exitCode : (code === 'needs-confirm' || code === 'over-budget' ? 4 : 1);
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
    policy: { mode: autonomy.mode, settingsHash: autonomy.settingsHash },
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
