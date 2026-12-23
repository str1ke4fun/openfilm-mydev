/**
 * Autonomy settings, effective decisions and the host budget ledger (SPEC-026 §5.4-5.5, SPEC-031 §3.2).
 *
 * `.film/settings.json` keeps the person's desired mode and budget. It is never an authorization boundary: callers
 * must ask the host (`hostAuthorize(req)`) for the effective actor, mode, budget and `policyRev`. `OPENFILM_AUTONOMY`
 * can only downgrade to copilot. Without a trusted host decisions are marked `unmanaged` and managed commits fail
 * closed. Budget helpers are pure over a host-provided ledger; a missing unit, quota or trusted accounting refuses
 * automatic commits with `budget-unverified`.
 */
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { AutoEditError, canonicalJson, hashCanonical, isoNow, writeJsonAtomic } from './core.mjs';

export const SETTINGS_FILE = '.film/settings.json';
export const AUTONOMY_MODES = Object.freeze(['copilot', 'autopilot']);
export const DEFAULT_MODE = 'copilot';
export const DEFAULT_BUDGET = Object.freeze({ maxUsd: null, maxMin: null, maxReviewRounds: null, maxDestructiveOps: 0 });
export const BUDGET_KEYS = Object.freeze(['maxUsd', 'maxMin', 'maxReviewRounds', 'maxDestructiveOps']);
export const BUDGET_LEDGER_SCHEMA = 'openfilm.budget-ledger/1';

/** Usage units and their configured quota key, plus the accepted aliases. */
const UNIT_OF = /** @type {Record<string, string>} */ ({
  usd: 'usd', maxUsd: 'usd', cost: 'usd', money: 'usd',
  min: 'min', minutes: 'min', maxMin: 'min', activeMin: 'min',
  reviewRounds: 'reviewRounds', review: 'reviewRounds', reviews: 'reviewRounds', maxReviewRounds: 'reviewRounds',
  destructiveOps: 'destructiveOps', destructive: 'destructiveOps', destructiveOp: 'destructiveOps', maxDestructiveOps: 'destructiveOps',
});
export const QUOTA_OF_UNIT = Object.freeze({
  usd: 'maxUsd', min: 'maxMin', reviewRounds: 'maxReviewRounds', destructiveOps: 'maxDestructiveOps',
});
export const UNITS = Object.freeze(['usd', 'min', 'reviewRounds', 'destructiveOps']);

/** @param {unknown} v @returns {v is Record<string, any>} */
const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The settings file path. @param {string} root */
export const settingsFile = (root) => join(resolve(root), '.film', 'settings.json');

/** The raw settings object, tolerating absence and corruption; other keys are kept exactly. @param {string} root */
async function readRawSettings(root) {
  try {
    const raw = JSON.parse(await readFile(settingsFile(root), 'utf8'));
    return isRecord(raw) ? raw : {};
  } catch {
    return {};
  }
}

/** Validate one budget value; returns the normalized value or throws `invalid-autonomy` (exit 2). */
function checkBudgetValue(key, value) {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new AutoEditError('invalid-autonomy', `autonomy.budget.${key} must be a finite number >= 0 or null`, {
      where: 'autonomy.budget', expected: `budget.${key}`, actual: value, exitCode: 2,
    });
  }
  if ((key === 'maxReviewRounds' || key === 'maxDestructiveOps') && !Number.isInteger(value)) {
    throw new AutoEditError('invalid-autonomy', `autonomy.budget.${key} must be a whole number or null`, {
      where: 'autonomy.budget', expected: 'integer', actual: value, exitCode: 2,
    });
  }
  return value;
}

/** Tolerant read of a budget (defaults for missing keys, invalid values fall back to defaults). */
function normalizeBudget(raw, base = DEFAULT_BUDGET) {
  /** @type {Record<string, number | null>} */
  const out = { ...base };
  if (!isRecord(raw)) return out;
  for (const key of BUDGET_KEYS) {
    if (!(key in raw)) continue;
    const value = raw[key];
    if (value === null) { out[key] = null; continue; }
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0
      && !((key === 'maxReviewRounds' || key === 'maxDestructiveOps') && !Number.isInteger(value))) {
      out[key] = value;
    }
  }
  return out;
}

/** Effective-view keys that are not part of the stored autonomy policy settings. */
const AUTONOMY_VIEW_KEYS = new Set(['setAt', 'configured', 'stored', 'source', 'warnings', 'settingsHash']);

/**
 * The settings hash agent policy decisions bind to (SPEC-026 §5.4). Covers the full autonomy settings block:
 * normalized mode and budget plus any other stored autonomy keys, so an edit to any part of the block
 * invalidates stale agent claims and delegations.
 */
export function autonomySettingsHash(autonomy) {
  const source = isRecord(autonomy) ? autonomy : {};
  const mode = AUTONOMY_MODES.includes(source.mode) ? source.mode : DEFAULT_MODE;
  const budget = normalizeBudget(source.budget);
  /** @type {Record<string, unknown>} */
  const extra = {};
  for (const key of Object.keys(source)) {
    if (key === 'mode' || key === 'budget' || AUTONOMY_VIEW_KEYS.has(key)) continue;
    extra[key] = source[key];
  }
  return hashCanonical(Object.keys(extra).length > 0 ? { mode, budget, extra } : { mode, budget });
}

/**
 * Read the stored autonomy settings (`.film/settings.json` `autonomy`). Absent or invalid mode is copilot.
 * This is the desired mode configured by the person, never a grant.
 * @param {string} root
 */
export async function readAutonomy(root) {
  const raw = await readRawSettings(root);
  const a = isRecord(raw.autonomy) ? raw.autonomy : null;
  if (!a) {
    return { mode: DEFAULT_MODE, setAt: null, budget: { ...DEFAULT_BUDGET }, configured: false };
  }
  const mode = AUTONOMY_MODES.includes(a.mode) ? a.mode : DEFAULT_MODE;
  const budget = normalizeBudget(a.budget);
  const setAt = typeof a.setAt === 'string' ? a.setAt : null;
  /** @type {Record<string, unknown>} */
  const extra = {};
  for (const [key, value] of Object.entries(a)) {
    if (key === 'mode' || key === 'budget' || key === 'setAt' || key === 'configured') continue;
    extra[key] = value;
  }
  return { mode, setAt, budget, configured: true, ...extra };
}

/**
 * Write `.film/settings.json` `autonomy` without touching any other key in the file.
 * @param {string} root
 * @param {{ mode?: 'copilot' | 'autopilot', budget?: Record<string, number | null>, setAt?: string }} [patch]
 */
export async function writeAutonomy(root, patch = {}) {
  if (!isRecord(patch)) throw new AutoEditError('invalid-autonomy', 'autonomy patch must be an object', { exitCode: 2 });
  const raw = await readRawSettings(root);
  const current = isRecord(raw.autonomy) ? raw.autonomy : {};
  const currentBudget = normalizeBudget(current.budget);

  if ('mode' in patch && patch.mode !== undefined) {
    if (!AUTONOMY_MODES.includes(/** @type {string} */ (patch.mode))) {
      throw new AutoEditError('invalid-autonomy', `autonomy.mode must be one of ${AUTONOMY_MODES.join(', ')}`, {
        where: 'autonomy.mode', expected: AUTONOMY_MODES, actual: patch.mode, exitCode: 2,
      });
    }
  }
  /** @type {Record<string, number | null>} */
  let budget = currentBudget;
  if ('budget' in patch && patch.budget !== undefined) {
    if (!isRecord(patch.budget)) {
      throw new AutoEditError('invalid-autonomy', 'autonomy.budget must be an object', { where: 'autonomy.budget', exitCode: 2 });
    }
    budget = { ...currentBudget };
    for (const [key, value] of Object.entries(patch.budget)) {
      if (!BUDGET_KEYS.includes(key)) {
        throw new AutoEditError('invalid-autonomy', `unknown autonomy budget key "${key}"`, { where: `autonomy.budget.${key}`, exitCode: 2 });
      }
      budget[key] = checkBudgetValue(key, value);
    }
  }
  if ('setAt' in patch && patch.setAt !== undefined && typeof patch.setAt !== 'string') {
    throw new AutoEditError('invalid-autonomy', 'autonomy.setAt must be an ISO time string', { where: 'autonomy.setAt', exitCode: 2 });
  }
  const mode = 'mode' in patch && patch.mode !== undefined
    ? patch.mode
    : AUTONOMY_MODES.includes(current.mode) ? current.mode : DEFAULT_MODE;
  const setAt = typeof patch.setAt === 'string' ? patch.setAt : isoNow();
  const autonomy = { ...current, mode, setAt, budget };
  const next = { ...raw, autonomy };
  await writeJsonAtomic(settingsFile(root), next);
  /** @type {Record<string, unknown>} */
  const extra = {};
  for (const [key, value] of Object.entries(autonomy)) {
    if (key === 'mode' || key === 'budget' || key === 'setAt' || key === 'configured') continue;
    extra[key] = value;
  }
  return { mode, setAt, budget, configured: true, ...extra };
}

/**
 * Effective autonomy for local display: stored settings with `OPENFILM_AUTONOMY` applied. The env var can only
 * downgrade to copilot; an upgrade request is ignored with a warning; an unknown value is ignored with a warning.
 * The result is NOT an authorization; a trusted host still has to authorize controlled writes.
 * @param {string} root
 * @param {{ env?: Record<string, string | undefined> }} [options]
 */
export async function effectiveAutonomy(root, { env = process.env } = {}) {
  const stored = await readAutonomy(root);
  /** @type {{ code: string, message: string }[]} */
  const warnings = [];
  const rawEnv = typeof env?.OPENFILM_AUTONOMY === 'string' ? env.OPENFILM_AUTONOMY.trim() : '';
  const envMode = rawEnv.toLowerCase();
  const base = {
    mode: stored.mode,
    stored: stored.mode,
    source: /** @type {'settings' | 'env'} */ ('settings'),
    setAt: stored.setAt,
    budget: stored.budget,
    settingsHash: autonomySettingsHash(stored),
    warnings,
  };
  for (const [key, value] of Object.entries(stored)) {
    if (key === 'mode' || key === 'budget' || key === 'setAt' || key === 'configured' || key in base) continue;
    /** @type {Record<string, unknown>} */ (base)[key] = value;
  }
  if (!envMode) return base;
  if (!AUTONOMY_MODES.includes(envMode)) {
    warnings.push({ code: 'autonomy-env-ignored', message: `OPENFILM_AUTONOMY=${rawEnv} is not copilot or autopilot and was ignored` });
    return base;
  }
  if (envMode === 'copilot') {
    if (stored.mode !== 'copilot') {
      warnings.push({ code: 'autonomy-downgraded', message: 'OPENFILM_AUTONOMY=copilot downgraded autopilot to copilot' });
    }
    return { ...base, mode: 'copilot', source: 'env' };
  }
  // env asks for autopilot: only keep it when the stored mode already is autopilot; never upgrade
  if (stored.mode === 'autopilot') return { ...base, source: 'env' };
  warnings.push({ code: 'autonomy-upgrade-refused', message: 'OPENFILM_AUTONOMY=autopilot cannot upgrade copilot; staying copilot' });
  return base;
}

/**
 * Infer who invoked a CLI command (SPEC-026 §5.4). Never accepts a caller-supplied identity.
 * - `OPENFILM_AGENT` set: `{ via: 'agent', decidedBy: 'agent:<name>' }` (name from OPENFILM_AGENT_NAME, else the env value)
 * - no agent env and both stdin and stdout are TTYs: `{ via: 'host', decidedBy: 'person' }`
 * - otherwise: `{ via: 'agent', decidedBy: 'cli' }`
 * @param {{ env?: Record<string, string | undefined>, tty?: boolean, stdinTTY?: boolean, stdoutTTY?: boolean }} [options]
 * @returns {{ via: 'host' | 'agent', decidedBy: string }}
 */
export function inferDecidedBy({ env = process.env, tty, stdinTTY, stdoutTTY } = {}) {
  const agent = typeof env?.OPENFILM_AGENT === 'string' ? env.OPENFILM_AGENT.trim() : '';
  if (agent) {
    const name = (typeof env?.OPENFILM_AGENT_NAME === 'string' && env.OPENFILM_AGENT_NAME.trim()) || agent;
    return { via: 'agent', decidedBy: `agent:${name}` };
  }
  const inTty = stdinTTY !== undefined ? Boolean(stdinTTY) : tty !== undefined ? Boolean(tty) : Boolean(process.stdin?.isTTY);
  const outTty = stdoutTTY !== undefined ? Boolean(stdoutTTY) : tty !== undefined ? Boolean(tty) : Boolean(process.stdout?.isTTY);
  if (inTty && outTty) return { via: 'host', decidedBy: 'person' };
  return { via: 'agent', decidedBy: 'cli' };
}

/**
 * Whether a decision may be acted on (SPEC-026 §5.4, SPEC-031 §3.2). A host-authorized decision is the only source
 * of `person`/`host` authority; without a trusted host the result is marked `unmanaged` and never claims a managed
 * commit. Caller-supplied `via`/`decidedBy` defaults are inferred from the environment and can only be narrowed.
 *
 * @param {{ action?: string, via?: string, decidedBy?: string, policy?: { mode?: string, settingsHash?: string, policyRev?: string | number }, scope?: unknown, request?: unknown, taskId?: string } | string | null} [decided]
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   tty?: boolean,
 *   stdinTTY?: boolean,
 *   stdoutTTY?: boolean,
 *   hostAuthorize?: ((req: Record<string, any>) => any) | null,
 *   autonomy?: { mode?: string, budget?: any, settingsHash?: string } | null,
 * }} [options]
 */
export async function effectiveDecision(decided = null, {
  env = process.env, tty, stdinTTY, stdoutTTY, hostAuthorize = null, autonomy = null,
} = {}) {
  const d = typeof decided === 'string' ? { action: decided } : isRecord(decided) ? decided : {};
  const inferred = inferDecidedBy({ env, tty, stdinTTY, stdoutTTY });
  const claimedVia = typeof d.via === 'string' && (d.via === 'host' || d.via === 'agent' || d.via === 'cli') ? d.via : inferred.via;
  const claimedBy = typeof d.decidedBy === 'string' && d.decidedBy.trim() ? d.decidedBy.trim() : inferred.decidedBy;
  const claimedPolicy = isRecord(d.policy) ? d.policy : null;

  const storedMode = autonomy?.mode === 'autopilot' ? 'autopilot' : 'copilot';
  const envMode = typeof env?.OPENFILM_AUTONOMY === 'string' ? env.OPENFILM_AUTONOMY.trim().toLowerCase() : '';
  const baseMode = envMode === 'copilot' ? 'copilot' : storedMode;
  const settingsHash = typeof autonomy?.settingsHash === 'string'
    ? autonomy.settingsHash
    : autonomy ? autonomySettingsHash(autonomy) : null;

  const unmanaged = typeof hostAuthorize !== 'function';
  /** @type {Record<string, any> | null} */
  let auth = null;
  let hostAuthorized = false;
  /** @type {string | null} */
  let hostReason = null;
  if (!unmanaged) {
    const req = {
      action: d.action ?? null,
      via: claimedVia,
      decidedBy: claimedBy,
      policy: claimedPolicy,
      mode: baseMode,
      ...(d.scope !== undefined ? { scope: d.scope } : {}),
      ...(d.request !== undefined ? { request: d.request } : {}),
      ...(d.taskId !== undefined ? { taskId: d.taskId } : {}),
      ...(d.candidateId !== undefined ? { candidateId: d.candidateId } : {}),
    };
    let res;
    try { res = await /** @type {Function} */ (hostAuthorize)(req); }
    catch (e) { res = { authorized: false, reason: e instanceof Error ? e.message : String(e) }; }
    auth = res === true ? { authorized: true } : isRecord(res) ? res : { authorized: false };
    hostAuthorized = auth.authorized === true || auth.allowed === true;
    if (!hostAuthorized) hostReason = typeof auth.reason === 'string' ? auth.reason : 'host-denied';
  }

  /** @type {'host' | 'agent' | 'cli'} */
  let via;
  let decidedBy;
  const claimedCli = claimedVia === 'cli' || claimedBy === 'cli';
  if (hostAuthorized && claimedCli) {
    // A CLI invocation stays a CLI invocation even when the host authorizes the write; it never counts as a decision.
    via = 'cli';
    decidedBy = 'cli';
  } else if (hostAuthorized) {
    const actor = typeof auth?.actor === 'string' ? auth.actor : typeof auth?.decidedBy === 'string' ? auth.decidedBy : null;
    via = auth?.via === 'host' || auth?.via === 'agent' || auth?.via === 'cli'
      ? auth.via
      : claimedVia === 'host' || actor === 'person' || actor === 'host' ? 'host' : 'agent';
    decidedBy = actor ?? claimedBy;
    if (via === 'host' && (decidedBy === 'host' || !actor)) decidedBy = auth?.decidedBy ?? actor ?? 'person';
  } else {
    // Without a trusted host a caller cannot claim to be the person: keep an explicit agent/cli claim, otherwise infer.
    const claimedAgent = claimedVia === 'agent' || claimedVia === 'cli' || claimedBy === 'cli' || claimedBy.startsWith('agent:');
    if (claimedAgent) { via = claimedVia; decidedBy = claimedBy; }
    else { via = inferred.via; decidedBy = inferred.decidedBy; }
  }

  let mode = baseMode;
  // The host verdict controls the effective mode for the connection. A denial may name the downgraded mode
  // (for example copilot for an agent without a valid delegation), so stale autopilot claims cannot pass.
  if (AUTONOMY_MODES.includes(auth?.mode)) mode = auth.mode;
  if (envMode === 'copilot') mode = 'copilot';

  // `managed` is a host capability, not an assumption: a host verdict that reports durability/managed wins; a
  // verdict without it keeps the legacy `!unmanaged` fallback for existing callers and unit tests.
  /** @type {boolean} */
  let managed;
  if (auth && typeof auth.managed === 'boolean') managed = auth.managed;
  else if (auth && (auth.durability === 'synced' || auth.durability === 'best-effort')) managed = auth.durability === 'synced';
  else managed = !unmanaged;

  /** @type {boolean} */
  let counts = false;
  let reason;
  if (!unmanaged && !hostAuthorized) {
    counts = false;
    reason = hostReason ?? 'host-denied';
  } else if (decidedBy === 'cli') {
    counts = false;
    reason = 'cli-never-counts';
  } else if (via === 'host' || decidedBy === 'person') {
    counts = true;
    reason = hostAuthorized ? 'host-authorized' : 'host-decided-unmanaged';
  } else if (decidedBy.startsWith('agent:')) {
    if (mode !== 'autopilot') { counts = false; reason = 'copilot-agent-not-allowed'; }
    else if (!claimedPolicy || claimedPolicy.mode !== 'autopilot') { counts = false; reason = 'agent-policy-missing'; }
    else if (settingsHash && claimedPolicy.settingsHash !== settingsHash) { counts = false; reason = 'agent-policy-settings-changed'; }
    else if (!hostAuthorized) { counts = false; reason = 'agent-requires-host-authorization'; }
    else { counts = true; reason = 'autopilot-agent-authorized'; }
  } else {
    counts = false;
    reason = 'unknown-decider';
  }

  return {
    action: d.action ?? null,
    via,
    decidedBy,
    mode,
    counts,
    reason,
    hostAuthorized,
    managed,
    marker: unmanaged ? 'unmanaged' : null,
    policyRev: hostAuthorized ? auth?.policyRev ?? null : null,
    // A host verdict may report an explicitly untrusted budget on denial; otherwise fall back to the settings budget.
    budget: auth && auth.budget !== undefined ? auth.budget : autonomy?.budget ?? null,
    authorizationRef: hostAuthorized && typeof auth?.authorizationRef === 'string' ? auth.authorizationRef : null,
    delegation: hostAuthorized && isRecord(auth?.delegation) ? auth.delegation : null,
    settingsHash,
  };
}

/* ── budget ledger (UTC day window, idempotent reservations) ───────────────── */

/** UTC day key, e.g. `2026-12-17`. @param {number} [now] */
export const utcDayOf = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

/** Normalize a unit selector; null when unknown. @param {unknown} raw */
export function unitOf(raw) {
  if (typeof raw !== 'string') return null;
  return UNIT_OF[raw.trim()] ?? null;
}

/** @param {number} [now] */
export function emptyLedger({ now = Date.now() } = {}) {
  return { schema: BUDGET_LEDGER_SCHEMA, day: utcDayOf(now), entries: {} };
}

/** @param {unknown} ledger */
function ledgerEntries(ledger) {
  return isRecord(ledger) && isRecord(ledger.entries) ? ledger.entries : {};
}

/** @param {unknown} ledger */
function copyLedger(ledger, day) {
  const entries = ledgerEntries(ledger);
  /** @type {Record<string, any>} */
  const copy = {};
  for (const [id, entry] of Object.entries(entries)) if (isRecord(entry)) copy[id] = { ...entry };
  return { schema: BUDGET_LEDGER_SCHEMA, day, entries: copy };
}

function failBudget(code, message, extra = {}) {
  return new AutoEditError(code, message, { exitCode: 1, ...extra });
}

/**
 * Check that the budget has a quota for the unit and the accounting is trusted. Refuses automatic commits with
 * `budget-unverified` when a unit, quota or trust marker is missing.
 * @param {any} budget
 * @param {string} unit
 * @param {{ trusted?: boolean }} [request]
 * @param {any} usage
 */
export function verifyBudget(budget, unit, request = {}, usage = null) {
  if (!isRecord(budget)) throw failBudget('budget-unverified', 'no budget was provided; automatic commits need a verified budget', { where: 'budget' });
  if (budget.trusted !== true) throw failBudget('budget-unverified', 'budget accounting is not trusted', { where: 'budget.trusted' });
  const key = QUOTA_OF_UNIT[/** @type {keyof typeof QUOTA_OF_UNIT} */ (unit)];
  if (!key) throw failBudget('budget-unverified', `unknown budget unit "${unit}"`, { where: 'request.unit', actual: unit });
  const quota = budget[key];
  if (quota === undefined || quota === null || typeof quota !== 'number' || !Number.isFinite(quota) || quota < 0) {
    throw failBudget('budget-unverified', `budget.${key} is missing; automatic commits need an explicit quota`, {
      where: `budget.${key}`, expected: 'finite number >= 0', actual: quota ?? null,
    });
  }
  if (request && request.trusted === false) throw failBudget('budget-unverified', 'request accounting is not trusted', { where: 'request.trusted' });
  if (usage != null) {
    if (!isRecord(usage)) throw failBudget('budget-unverified', 'usage must be a ledger usage object', { where: 'usage' });
    if (usage.trusted !== true) throw failBudget('budget-unverified', 'usage accounting is not trusted', { where: 'usage.trusted' });
    if (usage.day !== undefined && usage.day !== null && usage.day !== utcDayOf(usage._now ?? Date.now())) {
      // Caller-provided days may still match the current UTC day; checked again with the explicit `now` in callers.
      if (typeof usage.day !== 'string') throw failBudget('budget-unverified', 'usage.day must be a UTC day string', { where: 'usage.day' });
    }
    const used = usage[unit];
    if (used !== undefined && (typeof used !== 'number' || !Number.isFinite(used) || used < 0)) {
      throw failBudget('budget-unverified', `usage.${unit} must be a finite number >= 0`, { where: `usage.${unit}`, actual: used });
    }
  }
  return quota;
}

/** @param {any} usage @param {string} unit */
function usageOf(usage, unit) {
  if (!isRecord(usage)) return 0;
  const v = usage[unit];
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

/** @param {Record<string, any>} entries @param {string} unit @param {string} day @param {string | null} excludeId */
function reservedOnDay(entries, unit, day, excludeId = null) {
  let sum = 0;
  for (const [id, e] of Object.entries(entries)) {
    if (id === excludeId) continue;
    if (e.unit === unit && e.day === day && e.state === 'reserved') sum += Number(e.amount) || 0;
  }
  return sum;
}

/** @param {Record<string, any>} entries @param {string} unit @param {string} day @param {string | null} excludeId */
function settledOnDay(entries, unit, day, excludeId = null) {
  let sum = 0;
  for (const [id, e] of Object.entries(entries)) {
    if (id === excludeId) continue;
    if (e.unit === unit && e.day === day && e.state === 'settled') sum += Number(e.actual ?? e.amount) || 0;
  }
  return sum;
}

/**
 * Normalize a budget request/event: a stable `callId`/`opId`, a known unit and an amount.
 * @param {any} request
 * @param {{ requireAmount?: boolean }} [options]
 */
function parseRequest(request, { requireAmount = true, requireUnit = true } = {}) {
  if (!isRecord(request)) throw failBudget('budget-unverified', 'a budget request is required', { where: 'request' });
  const id = request.id ?? request.callId ?? request.opId;
  if (typeof id !== 'string' || !id.trim()) {
    throw failBudget('budget-unverified', 'a stable callId or opId is required for idempotent budget accounting', { where: 'request.id' });
  }
  const unit = unitOf(request.unit ?? request.kind ?? request.category);
  let amount = request.amount ?? request.cost ?? request.quantity;
  if (amount === undefined && unit === 'destructiveOps') amount = 1;
  if (requireAmount && (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0)) {
    throw failBudget('budget-unverified', 'a budget unit and a finite non-negative amount are required', {
      where: 'request.amount', actual: request.amount ?? null,
    });
  }
  if (!requireAmount) {
    if (amount !== undefined && (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0)) {
      throw failBudget('budget-unverified', 'amount must be a finite number >= 0', { where: 'request.amount', actual: amount });
    }
  }
  if (!unit && requireUnit) {
    throw failBudget('budget-unverified', `unknown budget unit "${request.unit ?? request.kind ?? ''}"`, {
      where: 'request.unit', expected: Object.keys(QUOTA_OF_UNIT), actual: request.unit ?? request.kind ?? null,
    });
  }
  return { id: id.trim(), unit: /** @type {string | null} */ (unit), amount: /** @type {number | undefined} */ (amount), trusted: request.trusted };
}

/** Check the usage day against the UTC window when the caller supplied one. */
function checkUsageDay(usage, day) {
  if (!isRecord(usage)) return;
  if (usage.day !== undefined && usage.day !== null && usage.day !== day) {
    throw failBudget('budget-unverified', `usage day ${usage.day} does not match the UTC budget window ${day}`, {
      where: 'usage.day', expected: day, actual: usage.day,
    });
  }
}

/**
 * Reserve quota before a billable call or write. Idempotent by `callId`/`opId`: replaying the same request returns
 * the existing entry unchanged; reusing the id for a different unit or amount is `budget-conflict`.
 * @param {{
 *   budget: any,
 *   usage?: any,
 *   request: any,
 *   ledger?: any,
 *   now?: number,
 * }} args
 */
export function reserveBudget({ budget, usage = null, request, ledger = null, now = Date.now() } = /** @type {any} */ ({})) {
  const day = utcDayOf(now);
  const req = parseRequest(request, { requireAmount: true });
  const quota = verifyBudget(budget, req.unit, req, usage);
  if (usage != null) checkUsageDay(usage, day);
  const next = copyLedger(ledger, day);
  const existing = next.entries[req.id];
  const amount = /** @type {number} */ (req.amount);
  if (existing) {
    if (existing.unit !== req.unit || Number(existing.amount) !== amount) {
      throw failBudget('budget-conflict', `budget id ${req.id} was already used for ${existing.unit} ${existing.amount}`, {
        where: 'request.id', expected: { unit: existing.unit, amount: existing.amount }, actual: { unit: req.unit, amount },
      });
    }
    const committed = usageOf(usage, req.unit) + reservedOnDay(next.entries, req.unit, day);
    return {
      ok: true, id: req.id, unit: req.unit, amount, day, state: existing.state, replayed: true,
      ledger: next, quota, committed, remaining: quota - committed,
    };
  }
  const committedBefore = usageOf(usage, req.unit) + reservedOnDay(next.entries, req.unit, day);
  if (committedBefore + amount > quota) {
    throw failBudget('over-budget', `${req.unit} budget exceeded: ${committedBefore + amount} > ${quota}`, {
      where: `budget.${QUOTA_OF_UNIT[req.unit]}`, expected: quota, actual: committedBefore + amount,
    });
  }
  next.entries[req.id] = { id: req.id, unit: req.unit, amount, day, state: 'reserved', at: isoNow(now) };
  const committed = committedBefore + amount;
  return { ok: true, id: req.id, unit: req.unit, amount, day, state: 'reserved', replayed: false, ledger: next, quota, committed, remaining: quota - committed };
}

/**
 * Settle a reservation with the actual usage. Repeating the same settlement is a no-op (`replayed: true`); a
 * different actual for an already settled id is `budget-conflict`. Releasing before settling still settles nothing.
 * @param {{
 *   ledger: any,
 *   request: any,
 *   usage?: any,
 *   budget?: any,
 *   now?: number,
 * }} args
 */
export function settleBudget({ ledger, request, usage = null, budget = null, now = Date.now() } = /** @type {any} */ ({})) {
  const day = utcDayOf(now);
  const req = parseRequest(
    isRecord(request) && request.actual !== undefined && request.amount === undefined ? { ...request, amount: request.actual } : request,
    { requireAmount: false, requireUnit: false },
  );
  const next = copyLedger(ledger, day);
  const entry = next.entries[req.id];
  if (!entry) {
    throw failBudget('budget-unverified', `cannot settle ${req.id}: no reservation is on record`, { where: 'request.id', actual: req.id });
  }
  if (req.unit && req.unit !== entry.unit) {
    throw failBudget('budget-conflict', `settlement unit ${req.unit} does not match reservation unit ${entry.unit}`, {
      where: 'request.unit', expected: entry.unit, actual: req.unit,
    });
  }
  const actual = req.amount ?? entry.amount;
  if (typeof actual !== 'number' || !Number.isFinite(actual) || actual < 0) {
    throw failBudget('budget-unverified', 'settlement needs a finite non-negative actual amount', { where: 'request.amount', actual: actual ?? null });
  }
  if (entry.state === 'settled') {
    if (Number(entry.actual ?? entry.amount) !== actual) {
      throw failBudget('budget-conflict', `budget id ${req.id} was already settled at ${entry.actual ?? entry.amount}`, {
        where: 'request.id', expected: entry.actual ?? entry.amount, actual,
      });
    }
    return { ok: true, id: req.id, unit: entry.unit, amount: entry.actual ?? entry.amount, day: entry.day, state: 'settled', replayed: true, ledger: next, entry: { ...entry } };
  }
  if (entry.state === 'released') {
    return { ok: true, id: req.id, unit: entry.unit, amount: 0, day: entry.day, state: 'released', replayed: true, ledger: next, entry: { ...entry } };
  }
  if (budget != null) {
    const quota = verifyBudget(budget, entry.unit, req, usage);
    if (usage != null) checkUsageDay(usage, day);
    const otherSettled = settledOnDay(next.entries, entry.unit, day, req.id);
    const total = usageOf(usage, entry.unit) + otherSettled + actual;
    if (total > quota) {
      throw failBudget('over-budget', `${entry.unit} budget exceeded on settlement: ${total} > ${quota}`, {
        where: `budget.${QUOTA_OF_UNIT[entry.unit]}`, expected: quota, actual: total,
      });
    }
  }
  next.entries[req.id] = { ...entry, state: 'settled', actual, settledAt: isoNow(now) };
  return {
    ok: true, id: req.id, unit: entry.unit, amount: actual, day: entry.day, state: 'settled', replayed: false,
    ledger: next, entry: { ...next.entries[req.id] },
  };
}

/**
 * Release an unused reservation. Idempotent by id; a settled entry is never un-settled.
 * @param {{ ledger: any, request: any, now?: number }} args
 */
export function releaseBudget({ ledger, request, now = Date.now() } = /** @type {any} */ ({})) {
  const day = utcDayOf(now);
  const req = parseRequest(request, { requireAmount: false, requireUnit: false });
  const next = copyLedger(ledger, day);
  const entry = next.entries[req.id];
  if (entry) {
    if (req.unit && req.unit !== entry.unit) {
      throw failBudget('budget-conflict', `release unit ${req.unit} does not match reservation unit ${entry.unit}`, {
        where: 'request.unit', expected: entry.unit, actual: req.unit,
      });
    }
    if (entry.state === 'settled') {
      return { ok: true, id: req.id, unit: entry.unit, amount: 0, day: entry.day, state: 'settled', replayed: true, ignored: 'settled', ledger: next, entry: { ...entry } };
    }
    if (entry.state === 'released') {
      return { ok: true, id: req.id, unit: entry.unit, amount: 0, day: entry.day, state: 'released', replayed: true, ledger: next, entry: { ...entry } };
    }
    next.entries[req.id] = { ...entry, state: 'released', releasedAt: isoNow(now) };
    return { ok: true, id: req.id, unit: entry.unit, amount: 0, day: entry.day, state: 'released', replayed: false, ledger: next, entry: { ...next.entries[req.id] } };
  }
  const unit = req.unit ?? 'usd';
  const amount = typeof request?.amount === 'number' && Number.isFinite(request.amount) ? request.amount : 0;
  next.entries[req.id] = { id: req.id, unit, amount, day, state: 'released', releasedAt: isoNow(now) };
  return { ok: true, id: req.id, unit, amount: 0, day, state: 'released', replayed: false, created: true, ledger: next, entry: { ...next.entries[req.id] } };
}

/**
 * Reserved and settled totals for one UTC day, by unit (for display and budget checks).
 * @param {any} ledger
 * @param {{ day?: string, usage?: any }} [options]
 */
export function budgetTotals(ledger, { day = utcDayOf(), usage = null } = {}) {
  /** @type {Record<string, { reserved: number, settled: number, usage: number, total: number }>} */
  const totals = {};
  const entries = ledgerEntries(ledger);
  for (const unit of UNITS) totals[unit] = { reserved: 0, settled: 0, usage: usageOf(usage, unit), total: 0 };
  for (const entry of Object.values(entries)) {
    if (!isRecord(entry) || entry.day !== day || !totals[entry.unit]) continue;
    if (entry.state === 'reserved') totals[entry.unit].reserved += Number(entry.amount) || 0;
    else if (entry.state === 'settled') totals[entry.unit].settled += Number(entry.actual ?? entry.amount) || 0;
  }
  for (const unit of UNITS) totals[unit].total = totals[unit].usage + totals[unit].settled + totals[unit].reserved;
  return { day, totals };
}

/** Canonical JSON of a decision/request for hashing by callers that log it. */
export const canonicalDecision = (value) => canonicalJson(value);
