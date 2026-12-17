// @ts-check
/**
 * `openfilm edit apply` and `openfilm edit undo` service (SPEC-024 §5.2-5.5):
 *   read current film → strict/rebase base check → apply ops in memory → diff/preserve/locked gates →
 *   host authorization + confirm/budget → shared `commitFilm` (intent, CAS, ledger, receipt).
 * Also the shared write path for the subcommand wrappers and managed `edit add`.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AutoEditError, FILM_FILE, filmHashOf, filmRevOf, isoNow, requireHash,
} from '../../src/auto-edit/core.mjs';
import { readFilm, readFilmFile } from '../../src/film-doc.mjs';
import { applyOps, EditError } from '../../studio/server/ops.mjs';
import { readProjectFilm } from '../../studio/server/film.mjs';
import {
  computeRequestHash, commitFilm, operationDir, readOpsLedger,
} from '../../src/auto-edit/commit.mjs';
import {
  applyInverse, confirmToken, opsHashOf, planUndo, undoMatchesBefore,
} from '../../src/auto-edit/edits.mjs';
import { classifyChanges, formatDiff, mentionedClipIds, preserveHitsFor, readPreserve } from './diff.mjs';
import { actorFromEnv, assertUnlockedTracks, checkLockedTracks, confirmToken as gateConfirmToken, opsHashOf as gateOpsHashOf, prepareAuthorization } from './gate.mjs';
import { readEditLog } from './log.mjs';

export { formatDiff, confirmToken, opsHashOf };

export const EDIT_CLI_SCHEMA = 'openfilm.edit/1';

/** Read and validate film.html: `{text, value, hash, rev}`; unreadable -> `film-invalid` (exit 1). */
export async function readFilmState(root) {
  const current = await readProjectFilm(root);
  if (!current.value || !current.text.trim()) {
    throw new AutoEditError('film-invalid', (current.problems ?? []).join('\n') || `${FILM_FILE} cannot be read`, {
      exitCode: 1, where: FILM_FILE, data: { code: 'film-invalid', problems: current.problems ?? [] },
    });
  }
  const hash = filmHashOf(current.text);
  return { text: current.text, value: current.value, hash, rev: filmRevOf(hash) };
}

function baseStaleError(currentHash, currentRev, extra = {}) {
  return new AutoEditError('base-stale', `${FILM_FILE} changed since the request baseline`, {
    exitCode: 3, where: 'baseHash', expected: extra.expected ?? null, actual: currentHash, retryable: true,
    data: { code: 'base-stale', filmHash: currentHash, filmRev: currentRev, rev: currentRev, ...extra },
  });
}

/** Map an `EditError` from `applyOps` to the CLI's typed error (SPEC-024 §4). */
export function mapEditError(error, beforeValue = null, ops = []) {
  if (!(error instanceof EditError)) return error;
  const message = error.message;
  if (error.kind === 'conflict') {
    const m = /clip "([^"]+)"/.exec(message);
    let clipId = m ? m[1] : null;
    if (!clipId && beforeValue && Array.isArray(ops)) {
      const ids = mentionedClipIds(ops);
      clipId = ids.find((id) => !hasClip(beforeValue, id)) ?? null;
    }
    if (/is not in .*film|no clip|clip .* not found/i.test(message)) {
      return new AutoEditError('clip-gone', message, {
        exitCode: 3, where: 'clip', retryable: true, ...(clipId ? { actual: clipId } : {}),
        data: { code: 'clip-gone', ...(clipId ? { clipId } : {}), editKind: 'conflict' },
      });
    }
    return new AutoEditError('op-invalid', message, { exitCode: 1, where: 'ops', data: { code: 'op-invalid', editKind: 'conflict' } });
  }
  return new AutoEditError('op-invalid', message, { exitCode: 1, where: 'ops', data: { code: 'op-invalid', editKind: 'invalid' } });
}

function hasClip(value, id) {
  for (const track of value?.tracks ?? []) for (const clip of track?.clips ?? []) if (clip?.id === id) return true;
  return false;
}

/** Apply ops in memory and verify the result serializes and reads back. */
export function applyOpsChecked(beforeValue, ops) {
  /** @type {any} */
  let value;
  try { value = applyOps(structuredClone(beforeValue), ops); }
  catch (e) { throw mapEditError(e, beforeValue, ops); }
  const checked = readFilm(value);
  if (!checked.doc) {
    throw new AutoEditError('op-invalid', (checked.problems ?? []).join('\n') || 'ops produce an invalid film', {
      exitCode: 1, where: 'ops', data: { code: 'op-invalid', editKind: 'invalid', problems: checked.problems ?? [] },
    });
  }
  return value;
}

const sameNumber = (a, b) => typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= 1e-6;
const sameValue = (a, b) => {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') return sameNumber(a, b);
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => sameValue(x, b[i]));
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => sameValue(a[k], b[k]));
  }
  return false;
};

/**
 * `--rebase` guards: every clip named by the ops must exist in the current film and satisfy the supplied `expect`
 * guard `{src, at, time, track}` (track is the 0-based track index as in `look --json`). Mismatch -> `guard-failed`
 * (exit 3) listing each clip and field.
 */
export function assertExpectGuards(value, ops, expect = {}) {
  const guards = expect && typeof expect === 'object' ? expect : {};
  /** @type {any[]} */
  const failed = [];
  for (const id of mentionedClipIds(ops)) {
    let found = null;
    for (let t = 0; t < (value?.tracks ?? []).length && !found; t += 1) {
      const box = value.tracks[t];
      for (const clip of box?.clips ?? []) if (clip?.id === id) { found = { clip, trackIndex: t }; break; }
    }
    if (!found) { failed.push({ clipId: id, field: 'clip', expected: 'present', actual: null }); continue; }
    const guard = guards[id];
    if (!guard || typeof guard !== 'object') { failed.push({ clipId: id, field: 'expect', expected: 'guard', actual: null, reason: 'no-guard' }); continue; }
    if ('src' in guard && guard.src !== found.clip.src) failed.push({ clipId: id, field: 'src', expected: guard.src, actual: found.clip.src ?? null });
    if ('at' in guard) {
      const actual = Number(found.clip.at) || 0;
      if (!sameNumber(guard.at, actual)) failed.push({ clipId: id, field: 'at', expected: guard.at, actual });
    }
    if ('time' in guard) {
      const actual = Array.isArray(found.clip.time) ? found.clip.time : null;
      if (!sameValue(guard.time, actual)) failed.push({ clipId: id, field: 'time', expected: guard.time, actual });
    }
    if ('track' in guard) {
      if (guard.track !== found.trackIndex) failed.push({ clipId: id, field: 'track', expected: guard.track, actual: found.trackIndex });
    }
  }
  if (failed.length) {
    const first = failed[0];
    throw new AutoEditError('guard-failed', `rebase guard failed for clip "${first.clipId}" field ${first.field}`, {
      exitCode: 3, where: 'expect', expected: first.expected, actual: first.actual, retryable: true,
      data: { code: 'guard-failed', failed, guards },
    });
  }
}

/** Derive `changed` from a stored receipt diff (replays). */
export function changedFromReceiptDiff(diff) {
  /** @type {any[]} */
  const out = [];
  const classes = diff?.classes ?? {};
  for (const entry of classes.removed ?? []) out.push({ id: entry.clipId, kind: 'removed' });
  const sets = {
    replaced: new Set((classes.replaced ?? []).map((e) => e.clipId)),
    muted: new Set((classes.muted ?? []).map((e) => e.clipId)),
    shortened: new Set((classes.shortened ?? []).map((e) => e.clipId)),
    moved: new Set((classes.moved ?? []).map((e) => e.clipId)),
    retimed: new Set((classes.retimed ?? []).map((e) => e.clipId)),
  };
  for (const entry of diff?.changed ?? []) {
    if (!entry?.clipId) continue;
    const id = entry.clipId;
    const kind = sets.replaced.has(id) ? 'replaced' : sets.shortened.has(id) ? 'shortened' : sets.muted.has(id) ? 'muted' : sets.moved.has(id) ? 'moved' : 'retimed';
    const before = {};
    const after = {};
    for (const [k, v] of Object.entries(entry)) {
      if (k === 'clipId' || !Array.isArray(v) || v.length !== 2) continue;
      before[k] = structuredClone(v[0]);
      after[k] = structuredClone(v[1]);
    }
    out.push({ id, kind, before, after });
  }
  for (const entry of classes.added ?? []) out.push({ id: entry.clipId, kind: 'added' });
  return out;
}

/**
 * The SPEC-024 §5.3 success payload from a receipt.
 * @param {any} receipt
 * @param {{ rebased?: boolean, cas?: string, warnings?: string[], changed?: any[], destructive?: any[], decision?: any, requestedBaseHash?: string|null, skipped?: any[] }} [extra]
 */
export function successPayload(receipt, extra = {}) {
  const baseHash = receipt.baseHash ?? receipt.beforeHash ?? null;
  const filmHash = receipt.filmHash ?? receipt.afterHash ?? null;
  const baseRev = baseHash ? filmRevOf(baseHash) : null;
  const filmRev = receipt.filmRev ?? (filmHash ? filmRevOf(filmHash) : null);
  const receiptWarnings = Array.isArray(receipt.warnings) ? receipt.warnings.map((w) => (typeof w === 'string' ? w : w?.code ?? String(w))) : [];
  const warnings = [...new Set([...(extra.warnings ?? []), ...receiptWarnings])];
  const payload = {
    ok: true,
    version: 1,
    opId: receipt.opId,
    ...(receipt.kind === 'undo' || receipt.undoOf ? { kind: 'undo', undoOf: receipt.undoOf ?? null } : {}),
    baseHash,
    baseRev,
    filmHash,
    filmRev,
    rev: filmRev,
    rebased: Boolean(extra.rebased),
    replayed: Boolean(receipt.replayed),
    cas: extra.cas ?? 'hash',
    managed: true,
    changed: extra.changed ?? changedFromReceiptDiff(receipt.diff),
    destructive: extra.destructive ?? receipt.destructive ?? [],
    ...(extra.decision !== undefined ? { decision: extra.decision } : receipt.decision ? { decision: receipt.decision } : {}),
    ...(extra.requestedBaseHash ? { requestedBaseHash: extra.requestedBaseHash } : {}),
    ...(extra.skipped ? { skipped: extra.skipped } : {}),
    actor: receipt.actor ?? null,
    warnings,
    receipt,
  };
  return payload;
}

/** Map commitFilm errors to the CLI's codes (busy, film-invalid, clip-gone/op-invalid, enriched base-stale). */
export async function mapCommitError(error, root) {
  if (!(error instanceof AutoEditError)) return error;
  if (error.code === 'film-locked' || error.data?.code === 'busy') {
    return new AutoEditError('busy', error.message, { exitCode: 3, retryable: true, where: 'film.lock', data: { ...(error.data ?? {}), code: 'busy' } });
  }
  if (error.code === 'base-stale') {
    let filmHash = error.data?.filmHash ?? null;
    let filmRev = error.data?.filmRev ?? null;
    try {
      const current = await readProjectFilm(root);
      if (current.text) {
        const h = filmHashOf(current.text);
        filmHash = filmHash ?? h;
        filmRev = filmRev ?? filmRevOf(h);
      }
    } catch { /* keep what the error carried */ }
    return new AutoEditError('base-stale', error.message, {
      exitCode: 3, where: 'baseHash', retryable: true, ...(error.expected !== undefined ? { expected: error.expected } : {}), ...(error.actual !== undefined ? { actual: error.actual } : {}),
      data: { ...(error.data ?? {}), code: 'base-stale', filmHash, filmRev, ...(filmRev ? { rev: filmRev } : {}) },
    });
  }
  if (error.code === 'invalid-base') {
    return new AutoEditError('film-invalid', error.message, { exitCode: 1, where: FILM_FILE, data: { ...(error.data ?? {}), code: 'film-invalid' } });
  }
  if (error.code === 'invalid-ops') {
    if (error.data?.editKind === 'conflict') {
      return new AutoEditError('clip-gone', error.message, { exitCode: 3, where: 'ops', retryable: true, data: { code: 'clip-gone', ...(error.data ?? {}) } });
    }
    return new AutoEditError('op-invalid', error.message, { exitCode: 1, where: 'ops', data: { ...(error.data ?? {}), code: 'op-invalid' } });
  }
  return error;
}

/**
 * Run one controlled ops batch.
 * @param {string} root
 * @param {{
 *   io?: any, command?: string, action?: string, opId: string, ops: any[],
 *   requestedBaseHash?: string | null, requestedBaseRev?: string | null, rebase?: boolean, expect?: any,
 *   dryRun?: boolean, confirm?: string | null, note?: string | null, taskId?: string | null, candidateId?: string | null,
 *   loaded?: { text: string, value: any, hash: string, rev: string }, now?: number,
 * }} opts
 */
export async function runOpsWrite(root, opts) {
  const io = opts.io ?? {};
  const command = opts.command ?? 'edit apply';
  const action = opts.action ?? 'edit.apply';
  const dryRun = Boolean(opts.dryRun);
  const rebase = Boolean(opts.rebase);
  const ops = opts.ops;
  const taskId = opts.taskId ?? null;
  const candidateId = opts.candidateId ?? null;
  const note = opts.note ?? null;
  const now = opts.now ?? (typeof io.now === 'number' ? io.now : undefined);
  const env = io.env ?? process.env;

  if (!Array.isArray(ops) || !ops.length) {
    throw new AutoEditError('op-invalid', 'an edit needs at least one operation', { exitCode: 1, where: 'ops', data: { code: 'op-invalid', editKind: 'invalid' } });
  }
  for (const op of ops) {
    if (!op || typeof op !== 'object' || typeof op.op !== 'string') {
      throw new AutoEditError('op-invalid', 'every operation needs an op name', { exitCode: 1, where: 'ops', data: { code: 'op-invalid', editKind: 'invalid' } });
    }
  }

  const loaded = opts.loaded ?? await readFilmState(root);
  const currentHash = loaded.hash;
  const currentRev = loaded.rev;

  /* base arguments */
  let requestedHash = null;
  let cas = 'hash';
  if (opts.requestedBaseHash != null && opts.requestedBaseHash !== '') {
    requestedHash = requireHash(opts.requestedBaseHash, 'baseHash');
    if (opts.requestedBaseRev != null && opts.requestedBaseRev !== '') {
      const revIn = String(opts.requestedBaseRev).trim().toLowerCase();
      if (revIn !== filmRevOf(requestedHash)) {
        throw new AutoEditError('usage', '--base-rev does not match --base-hash', { exitCode: 2, where: '--base-rev', data: { code: 'usage' } });
      }
    }
  } else if (opts.requestedBaseRev != null && opts.requestedBaseRev !== '') {
    cas = 'rev-only';
  } else if (!dryRun) {
    if (opts.baseRequired === false) {
      /* subcommands and `edit add` read the film themselves: the base is the hash of the read they planned on */
      requestedHash = currentHash;
    } else {
      throw new AutoEditError('usage', '--base-hash <sha256:…> is required for a controlled edit apply', { exitCode: 2, where: '--base-hash', data: { code: 'usage' } });
    }
  }

  /* dry run: pure preview on the current file; no host, no write */
  if (dryRun) {
    const before = loaded.value;
    const after = applyOpsChecked(before, ops);
    const cls = classifyChanges(before, after, ops);
    const preserveInfo = await readPreserve(root, { env });
    const preserveHits = preserveHitsFor(before, after, cls.classes, preserveInfo.preserve);
    const opsHash = opsHashOf(ops);
    const token = cls.destructive.length ? confirmToken(currentHash, ops) : null;
    const warnings = [...(preserveInfo.warnings ?? [])];
    return {
      ok: true,
      version: 1,
      dryRun: true,
      opId: opts.opId,
      baseHash: currentHash,
      baseRev: currentRev,
      filmHash: currentHash,
      filmRev: currentRev,
      rev: currentRev,
      opsHash,
      diff: cls.diff,
      changed: cls.changed,
      preserveHits,
      destructive: cls.destructive,
      confirm: token ? { required: true, token, baseHash: currentHash, opsHash, reasons: cls.destructive } : null,
      warnings,
    };
  }

  /* idempotency: same opId + same request -> replay; different -> opid-reused (checked before gates) */
  const ledger = await readOpsLedger(root);
  if (!ledger.corrupted) {
    const existing = (ledger.events ?? []).find((e) => e?.opId === opts.opId && ['commit', 'undo'].includes(e.kind ?? 'commit'));
    if (existing) {
      const requestHash = computeRequestHash({ taskId, candidateId, ops, kind: 'commit' });
      if ((existing.kind ?? 'commit') !== 'commit' || existing.requestHash !== requestHash) {
        throw new AutoEditError('opid-reused', `opId ${opts.opId} was already used for a different request`, {
          exitCode: 2, where: 'opId', expected: existing.requestHash ?? null, actual: requestHash, data: { code: 'opid-reused', opId: opts.opId },
        });
      }
      try {
        const receipt = await commitFilm(root, {
          opId: opts.opId, kind: 'commit', baseHash: requestedHash ?? currentHash, taskId, candidateId, ops,
          requestHash, actor: actorFromEnv(env, io), note, ...(now !== undefined ? { now } : {}),
        });
        return successPayload(receipt, { rebased: false, cas, warnings: [] });
      } catch (e) { throw await mapCommitError(e, root); }
    }
  }

  /* strict / rebase base check */
  let rebased = false;
  let requestedBaseHash = null;
  if (cas === 'rev-only') {
    const want = String(opts.requestedBaseRev).trim().toLowerCase();
    const accept = [currentRev, currentHash, currentHash.startsWith('sha256:') ? currentHash.slice(7) : currentHash];
    if (!accept.includes(want)) throw baseStaleError(currentHash, currentRev, { expected: want, baseRev: want });
  } else if (requestedHash !== currentHash) {
    if (!rebase) throw baseStaleError(currentHash, currentRev, { expected: requestedHash });
    if (candidateId != null) {
      throw new AutoEditError('rebase-refused', 'controlled auto-edit candidates cannot rebase; refresh the candidate instead', {
        exitCode: 1, where: '--rebase', data: { code: 'rebase-refused', candidateId, filmHash: currentHash, filmRev: currentRev },
      });
    }
    if (ops.some((op) => op.op === 'track-layout')) {
      throw new AutoEditError('op-invalid', 'track-layout is only accepted in strict mode; rerun with the current --base-hash', {
        exitCode: 1, where: 'ops', data: { code: 'op-invalid', editKind: 'invalid' },
      });
    }
    assertExpectGuards(loaded.value, ops, opts.expect ?? {});
    rebased = true;
    requestedBaseHash = requestedHash;
  }

  /* apply on the authoritative base, classify */
  const before = loaded.value;
  const after = applyOpsChecked(before, ops);
  const cls = classifyChanges(before, after, ops);

  /* preserve gate (approved plan only; refused in both modes) */
  const preserveInfo = await readPreserve(root, { env });
  const preserveHits = preserveHitsFor(before, after, cls.classes, preserveInfo.preserve);
  if (preserveHits.length) {
    throw new AutoEditError('preserve-hit', `the edit touches preserved content: ${preserveHits.map((h) => `${h.clipId} (${h.reason})`).join(', ')}`, {
      exitCode: 4, where: 'preserve', retryable: false, data: { code: 'preserve-hit', preserveHits, hits: preserveHits },
    });
  }

  /* locked-track gate */
  assertUnlockedTracks({ before, ops });

  /* host authorization, autonomy mode, confirm / budget */
  const auth = await prepareAuthorization({
    root, io, action, command, opId: opts.opId, baseHash: currentHash, ops,
    destructive: cls.destructive, suppliedConfirm: opts.confirm ?? null, revOnly: cas === 'rev-only', taskId, candidateId,
  });
  const warnings = [...(preserveInfo.warnings ?? []), ...(auth.warnings ?? [])];

  const requestHash = computeRequestHash({ taskId, candidateId, ops, kind: 'commit' });
  /** @type {any} */
  let receipt;
  try {
    receipt = await commitFilm(root, {
      opId: opts.opId,
      kind: 'commit',
      baseHash: currentHash,
      taskId,
      candidateId,
      requestHash,
      ops,
      actor: auth.actor,
      policyRev: auth.policyRev ?? undefined,
      authorizationRef: auth.authorizationRef ?? undefined,
      destructive: cls.destructive,
      affectedRanges: cls.affectedRanges,
      decision: auth.decision,
      note,
      authorize: auth.authorize,
      requireHost: true,
      ...(now !== undefined ? { now } : {}),
    });
  } catch (e) { throw await mapCommitError(e, root); }

  return successPayload(receipt, {
    rebased, cas, warnings, changed: cls.changed, destructive: cls.destructive, decision: auth.decision,
    requestedBaseHash, ...(rebased ? { requestedBaseHash } : {}),
  });
}

/** Read an op before/after pair written by commitFilm for undo planning. */
async function readOpEvidence(root, opId) {
  const dir = operationDir(root, opId);
  let beforeText, afterText;
  try { beforeText = await readFile(join(dir, 'before.html'), 'utf8'); } catch { beforeText = null; }
  try { afterText = await readFile(join(dir, 'after.html'), 'utf8'); } catch { afterText = null; }
  if (beforeText == null || afterText == null) {
    throw new AutoEditError('undo-unavailable', `operation ${opId} has no before/after evidence to undo from`, {
      exitCode: 1, where: 'opId', actual: opId, data: { code: 'undo-unavailable', opId },
    });
  }
  const before = readFilmFile(beforeText);
  const after = readFilmFile(afterText);
  if (!before.value || !after.value) {
    throw new AutoEditError('undo-unavailable', `operation ${opId} evidence does not read as a film`, {
      exitCode: 1, where: 'opId', actual: opId, data: { code: 'undo-unavailable', opId },
    });
  }
  return { beforeValue: before.value, afterValue: after.value };
}

/**
 * `edit undo <opId>`: typed per-field inverse via `planUndo`/`applyInverse`, committed through `commitFilm` as a new
 * undo operation (`undo:<opId>` by default). Later unrelated edits are preserved; conflicting fields -> `undo-blocked`
 * (exit 4). The whole-film hash is never required to equal the pre-commit hash.
 * @param {string} root
 * @param {{ io?: any, command?: string, targetOpId: string, newOpId?: string | null, requestedBaseHash?: string | null, confirm?: string | null, note?: string | null, now?: number }} opts
 */
export async function runUndo(root, opts) {
  const io = opts.io ?? {};
  const env = io.env ?? process.env;
  const command = opts.command ?? 'edit undo';
  const targetOpId = opts.targetOpId;
  if (typeof targetOpId !== 'string' || !targetOpId) {
    throw new AutoEditError('usage', 'undo needs an opId', { exitCode: 2, where: 'opId', data: { code: 'usage' } });
  }
  const now = opts.now ?? (typeof io.now === 'number' ? io.now : undefined);
  const log = await readEditLog(root);
  const target = log.events.find((e) => e?.opId === targetOpId && ['commit', 'undo'].includes(e.kind ?? 'commit'));
  if (!target) {
    throw new AutoEditError('op-not-found', `no committed operation ${targetOpId}`, {
      exitCode: 2, where: 'opId', actual: targetOpId, data: { code: 'op-not-found', opId: targetOpId },
    });
  }
  const loaded = await readFilmState(root);
  const newOpId = opts.newOpId ?? `undo:${targetOpId}`;

  /* replay of an undo that already ran */
  const prior = log.events.find((e) => e?.opId === newOpId && ['commit', 'undo'].includes(e.kind ?? 'commit'));
  if (prior) {
    if (prior.kind === 'undo' && prior.undoOf === targetOpId && Array.isArray(prior.ops) && prior.ops.length) {
      const requestHash = computeRequestHash({ taskId: prior.taskId ?? null, candidateId: prior.candidateId ?? null, ops: prior.ops, kind: 'undo', undoOf: targetOpId });
      try {
        const receipt = await commitFilm(root, {
          opId: newOpId, kind: 'undo', undoOf: targetOpId, baseHash: loaded.hash,
          taskId: prior.taskId ?? null, candidateId: prior.candidateId ?? null, ops: prior.ops, requestHash,
          actor: actorFromEnv(env, io), note: opts.note ?? null, ...(now !== undefined ? { now } : {}),
        });
        return successPayload(receipt, { rebased: false, cas: 'hash', warnings: [], undoOf: targetOpId });
      } catch (e) { throw await mapCommitError(e, root); }
    }
    throw new AutoEditError('opid-reused', `opId ${newOpId} was already used for a different request`, {
      exitCode: 2, where: 'opId', actual: newOpId, data: { code: 'opid-reused', opId: newOpId },
    });
  }

  if (opts.requestedBaseHash != null && opts.requestedBaseHash !== '') {
    const baseHash = requireHash(opts.requestedBaseHash, 'baseHash');
    if (baseHash !== loaded.hash) throw baseStaleError(loaded.hash, loaded.rev, { expected: baseHash });
  }

  const { beforeValue, afterValue } = await readOpEvidence(root, targetOpId);
  const targetOps = Array.isArray(target.ops) ? target.ops : [];
  const plan = planUndo({
    currentValue: loaded.value,
    targetOp: { ops: targetOps, beforeValue, afterValue },
    currentRev: loaded.rev,
  });
  if (plan.blocked?.length) {
    const first = plan.blocked[0];
    throw new AutoEditError('undo-blocked', `undo of ${targetOpId} is blocked: ${first.reason ?? first.code}${first.clipId ? ` on clip "${first.clipId}"` : ''}${first.field ? ` (${first.field})` : ''}`, {
      exitCode: 4, where: 'undo', retryable: false, data: { code: 'undo-blocked', opId: targetOpId, blocked: plan.blocked, irreversible: true },
    });
  }
  if (!plan.ops?.length) {
    throw new AutoEditError('no-change', `operation ${targetOpId} is already undone or its fields match their pre-commit values`, {
      exitCode: 1, where: 'undo', actual: targetOpId, data: { code: 'no-change', opId: targetOpId, skipped: plan.skipped ?? [] },
    });
  }
  const applied = applyInverse(loaded.value, plan);
  if (applied.blocked?.length) {
    throw new AutoEditError('undo-blocked', `undo of ${targetOpId} could not be applied: ${applied.blocked[0]?.message ?? applied.blocked[0]?.reason ?? 'inverse failed'}`, {
      exitCode: 4, where: 'undo', retryable: false, data: { code: 'undo-blocked', opId: targetOpId, blocked: applied.blocked, irreversible: true },
    });
  }
  if (!(plan.skipped ?? []).length && !undoMatchesBefore(beforeValue, afterValue, applied.value)) {
    throw new AutoEditError('undo-blocked', `undo of ${targetOpId} would not restore the pre-commit values`, {
      exitCode: 4, where: 'undo', retryable: false, data: { code: 'undo-blocked', opId: targetOpId, blocked: [{ code: 'undo-blocked', reason: 'verification-failed', field: 'affected' }], irreversible: true },
    });
  }
  const cls = classifyChanges(loaded.value, applied.value, plan.ops);
  const taskId = target.taskId ?? null;
  const candidateId = target.candidateId ?? null;
  const auth = await prepareAuthorization({
    root, io, action: 'edit.undo', command, opId: newOpId, baseHash: loaded.hash, ops: plan.ops,
    destructive: cls.destructive, suppliedConfirm: opts.confirm ?? null, taskId, candidateId,
  });
  const requestHash = computeRequestHash({ taskId, candidateId, ops: plan.ops, kind: 'undo', undoOf: targetOpId });
  /** @type {any} */
  let receipt;
  try {
    receipt = await commitFilm(root, {
      opId: newOpId,
      kind: 'undo',
      undoOf: targetOpId,
      baseHash: loaded.hash,
      taskId,
      candidateId,
      requestHash,
      ops: plan.ops,
      destructive: cls.destructive,
      affectedRanges: cls.affectedRanges,
      decision: auth.decision,
      note: opts.note ?? null,
      actor: auth.actor,
      policyRev: auth.policyRev ?? undefined,
      authorizationRef: auth.authorizationRef ?? undefined,
      authorize: auth.authorize,
      requireHost: true,
      ...(now !== undefined ? { now } : {}),
    });
  } catch (e) { throw await mapCommitError(e, root); }
  return successPayload(receipt, {
    rebased: false, cas: 'hash', warnings: auth.warnings ?? [], changed: cls.changed,
    destructive: cls.destructive, decision: auth.decision, undoOf: targetOpId, skipped: plan.skipped ?? [],
  });
}

export { gateConfirmToken, gateOpsHashOf };
