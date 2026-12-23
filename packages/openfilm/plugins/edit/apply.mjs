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
  AutoEditError, FILM_FILE, filmHashOf, filmRevOf, isoNow, requireHash, normalizeOpsInput, filmContentHashOf, contentRevOf,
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
import { runGuard, preserveHitError } from '../../src/auto-edit/guard.mjs';
import { classifyChanges, formatDiff, mentionedClipIds } from './diff.mjs';
import { actorFromEnv, confirmToken as gateConfirmToken, opsHashOf as gateOpsHashOf, prepareAuthorization, resolveHost } from './gate.mjs';
import { readEditLog } from './log.mjs';

export { formatDiff, confirmToken, opsHashOf };

export const EDIT_CLI_SCHEMA = 'openfilm.edit/1';

/** Read and validate film.html: `{text, value, hash, rev}`; unreadable -> `film-invalid` (exit 1). @param {string} root */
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

/** @param {string} currentHash @param {string} currentRev @param {Record<string, any>} [extra] */
function baseStaleError(currentHash, currentRev, extra = {}) {
  return new AutoEditError('base-stale', `${FILM_FILE} changed since the request baseline`, {
    exitCode: 3, where: 'baseHash', expected: extra.expected ?? null, actual: currentHash, retryable: true,
    data: {
      code: 'base-stale', filmHash: currentHash, filmRev: currentRev, rev: currentRev,
      currentBaseHash: currentHash, baseMatch: false, requestedBaseHash: null, ...extra,
    },
  });
}

/** Map an `EditError` from `applyOps` to the CLI's typed error (SPEC-024 §4). @param {any} error @param {any} [beforeValue] @param {any[]} [ops] */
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

/** @param {any} value @param {string} id */
function hasClip(value, id) {
  for (const track of value?.tracks ?? []) for (const clip of track?.clips ?? []) if (clip?.id === id) return true;
  return false;
}

/** Apply ops in memory and verify the result serializes and reads back. @param {any} beforeValue @param {any[]} ops */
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

/** @param {any} a @param {any} b */
const sameNumber = (a, b) => typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= 1e-6;
/** @type {(a: any, b: any) => boolean} */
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

/** Split a dot/bracket probe path: `tracks.0.clips[1].at` -> `['tracks','0','clips','1','at']`. @param {string} path */
function expectPathTokens(path) {
  const tokens = [];
  const re = /[^.[\]]+|\[(?:"([^"]*)"|'([^']*)'|([^\]]+))\]/g;
  let match;
  while ((match = re.exec(path))) {
    const raw = match[0];
    if (raw.startsWith('[')) tokens.push(match[1] ?? match[2] ?? match[3]);
    else tokens.push(raw);
  }
  return tokens;
}

/**
 * Flatten one clip's guard into `{ path, expected }` leaf checks. Flat `{src, at, time, track}` keys stay leaf
 * fields; nested objects (`{clip:{at}}`, `{tracks:{0:{clips:{1:{at}}}}}`) become dotted paths; arrays are compared
 * whole. A `{path|selector|field, expected}` selector form is accepted too. @param {any} guard
 */
function expectLeaves(guard) {
  /** @type {{ path: string, expected: any, bare: boolean }[]} */
  const leaves = [];
  const selector = typeof guard.path === 'string' ? guard.path
    : typeof guard.selector === 'string' ? guard.selector
      : typeof guard.field === 'string' && 'expected' in guard ? guard.field : null;
  if (selector) {
    leaves.push({ path: selector, expected: 'expected' in guard ? guard.expected : guard.value, bare: false });
    return leaves;
  }
  const walk = (/** @type {any} */ node, /** @type {string} */ prefix) => {
    for (const [key, value] of Object.entries(node)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length) {
        walk(value, path);
      } else {
        leaves.push({ path, expected: value, bare: !prefix && ['src', 'at', 'time', 'track'].includes(key) });
      }
    }
  };
  walk(guard, '');
  return leaves;
}

/** Resolve a probe path against the film root or the found clip; legacy flat fields read the clip. */
function resolveExpectActual(/** @type {any} */ value, /** @type {{clip:any, trackIndex:number, track?:any}} */ found, /** @type {string[]} */ tokens) {
  const first = tokens[0];
  let node;
  let rest;
  if (first === 'clip' && tokens.length === 2 && tokens[1] === 'track') return found.trackIndex;
  else if (first === 'clip') { node = found.clip; rest = tokens.slice(1); }
  else if (first === 'tracks') { node = value; rest = tokens; }
  else if (first === 'film' || first === 'root' || first === 'value') { node = value; rest = tokens.slice(1); }
  else if (first === 'clips') { node = found.track?.clips; rest = tokens.slice(1); }
  else if (first === 'track' && tokens.length === 1) return found.trackIndex;
  else if (first === 'trackIndex' && tokens.length === 1) return found.trackIndex;
  else { node = found.clip; rest = tokens; }
  for (const token of rest) {
    if (node == null) return undefined;
    node = node[/^\d+$/.test(token) ? Number(token) : token];
  }
  return node;
}

/**
 * `--rebase` guards: every clip named by the ops must exist in the current film and satisfy the supplied `expect`
 * guard. Legacy flat fields `{src, at, time, track}` (track is the 0-based track index as in `look --json`) are
 * checked against the named clip. Nested probes are also accepted and resolved consistently:
 *   - dotted or bracket paths to film fields: `'tracks.0.clips.1.at'`, `'tracks[0].clips[1].at'`
 *   - clip-relative paths: `'clip.at'`, `'src'`, `'track'`
 *   - nested objects: `{ clip: { at: 1, time: [2, 3] }, tracks: { 0: { clips: { 1: { at: 1 } } } } }`
 *   - selector form: `{ path: 'tracks.0.clips.1.at', expected: 1 }`
 * Mismatch -> `guard-failed` (exit 3) listing each clip and field/path.
 */
/** @param {any} value @param {any[]} ops @param {any} [expect] */
export function assertExpectGuards(value, ops, expect = {}) {
  const guards = expect && typeof expect === 'object' ? expect : {};
  /** @type {any[]} */
  const failed = [];
  for (const id of mentionedClipIds(ops)) {
    let found = null;
    for (let t = 0; t < (value?.tracks ?? []).length && !found; t += 1) {
      const box = value.tracks[t];
      for (const clip of box?.clips ?? []) if (clip?.id === id) { found = { clip, trackIndex: t, track: box }; break; }
    }
    if (!found) { failed.push({ clipId: id, field: 'clip', expected: 'present', actual: null }); continue; }
    const guard = guards[id];
    if (!guard || typeof guard !== 'object') { failed.push({ clipId: id, field: 'expect', expected: 'guard', actual: null, reason: 'no-guard' }); continue; }
    for (const leaf of expectLeaves(guard)) {
      const tokens = expectPathTokens(leaf.path);
      const literalKey = leaf.bare && tokens.length === 1 ? tokens[0] : null;
      if (literalKey === 'src') {
        if (leaf.expected !== found.clip.src) failed.push({ clipId: id, field: 'src', expected: leaf.expected, actual: found.clip.src ?? null });
        continue;
      }
      if (literalKey === 'track') {
        if (leaf.expected !== found.trackIndex) failed.push({ clipId: id, field: 'track', expected: leaf.expected, actual: found.trackIndex });
        continue;
      }
      let actual = resolveExpectActual(value, found, tokens);
      const last = tokens[tokens.length - 1];
      if (last === 'at' && (actual == null || Number.isNaN(Number(actual)))) actual = 0;
      if (actual === undefined) actual = null;
      const ok = literalKey === 'at'
        ? (typeof actual === 'number' && sameNumber(leaf.expected, actual))
        : sameValue(leaf.expected, actual);
      if (!ok) {
        const field = leaf.path;
        failed.push({ clipId: id, field, expected: leaf.expected, actual: actual ?? null });
      }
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

/** Derive `changed` from a stored receipt diff (replays). Handles unified `changed[]` and legacy raw receipts. */
/** @param {any} diff */
export function changedFromReceiptDiff(diff) {
  const list = Array.isArray(diff?.changed) ? diff.changed : null;
  const unified = Boolean(list && list.length && list.every((/** @type {any} */ e) => e && typeof e === 'object' && typeof e.property === 'string' && typeof e.class === 'string'));
  if (unified && list) {
    return list.map((/** @type {any} */ e) => ({
      clipId: e.clipId ?? null,
      track: e.track ?? null,
      property: e.property,
      before: structuredClone(e.before ?? null),
      after: structuredClone(e.after ?? null),
      class: e.class,
      range: Array.isArray(e.range) ? structuredClone(e.range) : null,
      id: e.clipId ?? null,
      kind: e.class,
    }));
  }
  /** @type {any[]} */
  const out = [];
  const classes = diff?.classes ?? {};
  for (const entry of classes.removed ?? []) out.push({ id: entry.clipId, kind: 'removed' });
  const sets = {
    replaced: new Set((classes.replaced ?? []).map((/** @type {any} */ e) => e.clipId)),
    muted: new Set((classes.muted ?? []).map((/** @type {any} */ e) => e.clipId)),
    shortened: new Set((classes.shortened ?? []).map((/** @type {any} */ e) => e.clipId)),
    moved: new Set((classes.moved ?? []).map((/** @type {any} */ e) => e.clipId)),
    retimed: new Set((classes.retimed ?? []).map((/** @type {any} */ e) => e.clipId)),
  };
  for (const entry of Array.isArray(diff?.changed) ? diff.changed : []) {
    if (!entry?.clipId) continue;
    const id = entry.clipId;
    const kind = sets.replaced.has(id) ? 'replaced' : sets.shortened.has(id) ? 'shortened' : sets.muted.has(id) ? 'muted' : sets.moved.has(id) ? 'moved' : 'retimed';
    /** @type {Record<string, any>} */
    const before = {};
    /** @type {Record<string, any>} */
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
 * @param {{ rebased?: boolean, cas?: string, warnings?: string[], changed?: any[], destructive?: any[], decision?: any, requestedBaseHash?: string|null, skipped?: any[], undoOf?: string|null, [key: string]: any }} [extra]
 */
export function successPayload(receipt, extra = {}) {
  const baseHash = receipt.baseHash ?? receipt.beforeHash ?? null;
  const filmHash = receipt.filmHash ?? receipt.afterHash ?? null;
  const baseRev = baseHash ? filmRevOf(baseHash) : null;
  const filmRev = receipt.filmRev ?? (filmHash ? filmRevOf(filmHash) : null);
  const rawHashBefore = receipt.rawHashBefore ?? baseHash;
  const rawHashAfter = receipt.rawHashAfter ?? filmHash;
  const contentHashBefore = receipt.contentHashBefore ?? null;
  const contentHashAfter = receipt.contentHashAfter ?? null;
  const contentRevBefore = receipt.contentRevBefore ?? (contentHashBefore ? contentRevOf(contentHashBefore) : null);
  const contentRevAfter = receipt.contentRevAfter ?? (contentHashAfter ? contentRevOf(contentHashAfter) : null);
  const receiptWarnings = Array.isArray(receipt.warnings) ? receipt.warnings.map((/** @type {any} */ w) => (typeof w === 'string' ? w : w?.code ?? String(w))) : [];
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
    rawHashBefore,
    rawHashAfter,
    contentHashBefore,
    contentHashAfter,
    contentRevBefore,
    contentRevAfter,
    bytesChanged: receipt.bytesChanged ?? null,
    semanticChanged: receipt.semanticChanged ?? null,
    noOp: receipt.noOp === true,
    ...(receipt.formatRebase ? { formatRebase: true } : {}),
    ...(receipt.proposedBaseHash ? { proposedBaseHash: receipt.proposedBaseHash } : {}),
    rebased: Boolean(extra.rebased),
    replayed: Boolean(receipt.replayed),
    cas: extra.cas ?? 'hash',
    managed: receipt.managed === true,
    durability: receipt.durability ?? null,
    changed: extra.changed ?? changedFromReceiptDiff(receipt.diff),
    destructive: extra.destructive ?? receipt.destructive ?? [],
    ...(extra.decision !== undefined ? { decision: extra.decision } : receipt.decision ? { decision: receipt.decision } : {}),
    requestedBaseHash: extra.requestedBaseHash ?? null,
    currentBaseHash: extra.currentBaseHash ?? baseHash,
    baseMatch: extra.baseMatch !== undefined ? extra.baseMatch : null,
    contentMatch: extra.contentMatch !== undefined ? extra.contentMatch : null,
    ...(extra.hits ? { hits: extra.hits } : {}),
    ...(extra.affectedRanges ? { affectedRanges: extra.affectedRanges } : {}),
    ...(extra.skipped ? { skipped: extra.skipped } : {}),
    actor: receipt.actor ?? null,
    warnings,
    receipt,
  };
  return payload;
}

/** Map commitFilm errors to the CLI's codes (busy, film-invalid, clip-gone/op-invalid, enriched base-stale). @param {any} error @param {string} root */
export async function mapCommitError(error, root) {
  if (!(error instanceof AutoEditError)) return error;
  /** @type {any} */
  const data = error.data ?? {};
  if (error.code === 'film-locked' || data.code === 'busy') {
    return new AutoEditError('busy', error.message, { exitCode: 3, retryable: true, where: 'film.lock', data: { ...data, code: 'busy' } });
  }
  if (error.code === 'base-stale') {
    let filmHash = data.filmHash ?? null;
    let filmRev = data.filmRev ?? null;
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
      data: { ...data, code: 'base-stale', filmHash, filmRev, ...(filmRev ? { rev: filmRev } : {}) },
    });
  }
  if (error.code === 'invalid-base') {
    return new AutoEditError('film-invalid', error.message, { exitCode: 1, where: FILM_FILE, data: { ...data, code: 'film-invalid' } });
  }
  if (error.code === 'invalid-ops') {
    if (data.editKind === 'conflict') {
      return new AutoEditError('clip-gone', error.message, { exitCode: 3, where: 'ops', retryable: true, data: { ...data, code: 'clip-gone' } });
    }
    return new AutoEditError('op-invalid', error.message, { exitCode: 1, where: 'ops', data: { ...data, code: 'op-invalid' } });
  }
  return error;
}

/** Resolve the requested base flags for an ops write; throws usage when base hash and rev disagree. @param {any} opts @param {{ dryRun: boolean, currentHash: string }} ctx */
function resolveBaseArgs(opts, { dryRun, currentHash }) {
  /** @type {string | null} */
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
  return { requestedHash, cas };
}

/**
 * Whether the requested raw base's semantic content still matches the current film, using ledger content hashes
 * when the raw base is not current. Returns null when no base was requested. @param {string} root @param {string | null} requestedHash @param {string} currentHash @param {string} currentContentHash
 */
async function requestedContentMatch(root, requestedHash, currentHash, currentContentHash) {
  if (!requestedHash) return null;
  if (requestedHash === currentHash) return true;
  try {
    const ledger = await readOpsLedger(root);
    for (const event of [...(ledger.events ?? [])].reverse()) {
      if (!event || typeof event !== 'object') continue;
      if ((event.filmHash === requestedHash || event.afterHash === requestedHash) && typeof event.contentHashAfter === 'string') {
        return event.contentHashAfter === currentContentHash;
      }
      if ((event.baseHash === requestedHash || event.beforeHash === requestedHash) && typeof event.contentHashBefore === 'string') {
        return event.contentHashBefore === currentContentHash;
      }
    }
  } catch { /* no ledger: the raw hashes differ and content equality cannot be proven */ }
  return false;
}

/**
 * Shared pre-write pipeline (SPEC-032 §5.1-§5.2): normalize ops → read film → validate the requested base →
 * apply in memory → classify → unified guard. Dry-run returns this preview without writing or contacting the
 * host; the real write continues with host authorization and `commitFilm`.
 * @param {any} opts
 */
export async function prepareWrite(opts) {
  const io = opts.io ?? {};
  const root = opts.root;
  const dryRun = Boolean(opts.dryRun);
  const rebase = Boolean(opts.rebase);
  const candidateId = opts.candidateId ?? null;
  const taskId = opts.taskId ?? null;
  const env = io.env ?? process.env;

  const ops = normalizeOpsInput(opts.ops, { what: 'ops' });
  for (const op of ops) {
    if (!op || typeof op !== 'object' || typeof op.op !== 'string') {
      throw new AutoEditError('op-invalid', 'every operation needs an op name', { exitCode: 1, where: 'ops', data: { code: 'op-invalid', editKind: 'invalid' } });
    }
  }

  const loaded = opts.loaded ?? await readFilmState(root);
  const currentHash = loaded.hash;
  const currentRev = loaded.rev;
  const currentContentHash = filmContentHashOf(loaded.value);
  const currentContentRev = contentRevOf(currentContentHash);

  const { requestedHash, cas } = resolveBaseArgs(opts, { dryRun, currentHash });
  const contentMatch = await requestedContentMatch(root, requestedHash, currentHash, currentContentHash);
  let baseMatch = /** @type {boolean | null} */ (requestedHash === null ? null : requestedHash === currentHash);
  let rebased = false;
  let requestedBaseHash = null;
  let requestedBaseRev = null;

  /* strict / rebase base validation runs before previews too; nothing below writes */
  if (cas === 'rev-only') {
    const want = String(opts.requestedBaseRev).trim().toLowerCase();
    const accept = [currentRev, currentHash, currentHash.startsWith('sha256:') ? currentHash.slice(7) : currentHash];
    requestedBaseRev = want;
    if (!accept.includes(want)) {
      throw baseStaleError(currentHash, currentRev, {
        expected: want, baseRev: want, requestedBaseHash: null, requestedBaseRev: want,
        currentBaseHash: currentHash, baseMatch: false, contentMatch,
      });
    }
    baseMatch = true;
  } else if (requestedHash !== null && requestedHash !== currentHash) {
    if (!rebase) {
      throw baseStaleError(currentHash, currentRev, {
        expected: requestedHash, requestedBaseHash: requestedHash,
        currentBaseHash: currentHash, baseMatch: false, contentMatch,
      });
    }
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
  } else if (requestedHash !== null) {
    baseMatch = true;
  }

  const before = loaded.value;
  const after = applyOpsChecked(before, ops);
  const cls = classifyChanges(before, after, ops);
  const guard = await runGuard({ root, before, after, ops, classes: cls.classes, env, throwOnHit: !dryRun, taskId, candidateId });
    if (dryRun) {
    const taskHits = guard.hits.filter((h) => h.source === 'task');
    if (taskHits.length) throw preserveHitError(taskHits);
  }
  const opsHash = opsHashOf(ops);
  const afterContentHash = filmContentHashOf(after);
  const noOp = afterContentHash === currentContentHash;
  const token = cls.destructive.length ? confirmToken(currentHash, ops) : null;
  const confirm = token ? { required: true, token, baseHash: currentHash, opsHash, reasons: cls.destructive } : null;
  const warnings = [...(guard.preserve.warnings ?? []), ...(rebased ? ['rebased'] : [])];
  const locked = { ok: guard.lockedViolations.length === 0, violations: guard.lockedViolations };

  const preview = {
    ok: true,
    version: 1,
    dryRun,
    opId: opts.opId,
    baseHash: currentHash,
    baseRev: currentRev,
    filmHash: currentHash,
    filmRev: currentRev,
    rev: currentRev,
    requestedBaseHash: requestedHash ?? null,
    requestedBaseRev: requestedBaseRev ?? (requestedHash ? filmRevOf(requestedHash) : null),
    currentBaseHash: currentHash,
    currentContentHash,
    currentContentRev,
    contentHashAfter: afterContentHash,
    contentRevAfter: contentRevOf(afterContentHash),
    noOp,
    baseMatch,
    contentMatch,
    rebased,
    cas,
    opsHash,
    diff: cls.diff,
    changed: cls.changed,
    preserveHits: guard.preserveHits,
    hits: guard.hits,
    affectedRanges: guard.affectedRanges,
    checked: guard.checked,
    locked,
    lockedTracks: locked,
    lockedViolations: guard.lockedViolations,
    destructive: cls.destructive,
    confirm,
    ...(dryRun ? { decision: { mode: 'dry-run', reasons: ['preview'], ...(confirm ? { confirm: { token, baseHash: currentHash, opsHash } } : {}) } } : {}),
    warnings,
  };
  return {
    preview, ops, loaded, before, after, cls, guard, currentHash, currentRev, currentContentHash, currentContentRev,
    requestedHash, requestedBaseHash, baseMatch, contentMatch, rebased, cas, opsHash, warnings, token, confirm,
  };
}

/**
 * Run one controlled ops batch.
 * @param {string} root
 * @param {{
 *   io?: any, command?: string, action?: string, opId: string, ops: any[],
 *   requestedBaseHash?: string | null, requestedBaseRev?: string | null, rebase?: boolean, expect?: any,
 *   dryRun?: boolean, confirm?: string | null, note?: string | null, taskId?: string | null, candidateId?: string | null,
 *   loaded?: { text: string, value: any, hash: string, rev: string }, now?: number, baseRequired?: boolean,
 * }} opts
 */
export async function runOpsWrite(root, opts) {
  const io = opts.io ?? {};
  const command = opts.command ?? 'edit apply';
  const action = opts.action ?? 'edit.apply';
  const dryRun = Boolean(opts.dryRun);
  const env = io.env ?? process.env;
  const taskId = opts.taskId ?? null;
  const candidateId = opts.candidateId ?? null;
  const note = opts.note ?? null;
  const now = opts.now ?? (typeof io.now === 'number' ? io.now : undefined);

  /* dry run: shared preview pipeline on the current file; no host, no write, no intent/before/after */
  if (dryRun) {
    const prepared = await prepareWrite({ ...opts, root, io, dryRun: true, taskId, candidateId, now });
    return prepared.preview;
  }

  const ops = normalizeOpsInput(opts.ops, { what: 'ops' });
  for (const op of ops) {
    if (!op || typeof op !== 'object' || typeof op.op !== 'string') {
      throw new AutoEditError('op-invalid', 'every operation needs an op name', { exitCode: 1, where: 'ops', data: { code: 'op-invalid', editKind: 'invalid' } });
    }
  }

  const loaded = opts.loaded ?? await readFilmState(root);
  const currentHash = loaded.hash;
  const currentRev = loaded.rev;
  const { requestedHash: replayRequestedHash, cas: replayCas } = resolveBaseArgs(opts, { dryRun: false, currentHash });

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
          opId: opts.opId, kind: 'commit', baseHash: replayRequestedHash ?? currentHash, taskId, candidateId, ops,
          requestHash, actor: actorFromEnv(env, io), note, ...(now !== undefined ? { now } : {}),
        });
        const currentContentHash = filmContentHashOf(loaded.value);
        const contentMatch = await requestedContentMatch(root, replayRequestedHash, currentHash, currentContentHash);
        return successPayload(receipt, {
          rebased: false, cas: replayCas, warnings: [],
          requestedBaseHash: replayRequestedHash, currentBaseHash: currentHash,
          baseMatch: replayRequestedHash === null ? null : replayRequestedHash === currentHash, contentMatch,
        });
      } catch (e) { throw await mapCommitError(e, root); }
    }
  }

  /* shared pipeline: normalize → read → base validation → apply → classify → guard */
  const prepared = await prepareWrite({ ...opts, root, io, ops, dryRun: false, taskId, candidateId, now, loaded });
  const cls = prepared.cls;

  /* host authorization, autonomy mode, confirm / budget */
  const auth = await prepareAuthorization({
    root, io, action, command, opId: opts.opId, baseHash: prepared.currentHash, ops: prepared.ops,
    destructive: cls.destructive, suppliedConfirm: opts.confirm ?? null, revOnly: prepared.cas === 'rev-only', taskId, candidateId,
  });
  const warnings = [...prepared.warnings, ...(auth.warnings ?? [])];

  const requestHash = computeRequestHash({ taskId, candidateId, ops: prepared.ops, kind: 'commit' });
  /** @type {any} */
  let receipt;
  try {
    receipt = await commitFilm(root, {
      opId: opts.opId,
      kind: 'commit',
      baseHash: prepared.currentHash,
      taskId,
      candidateId,
      requestHash,
      ops: prepared.ops,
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
    rebased: prepared.rebased, cas: prepared.cas, warnings, changed: cls.changed, destructive: cls.destructive,
    decision: auth.decision, requestedBaseHash: prepared.requestedBaseHash,
    currentBaseHash: prepared.currentHash, baseMatch: prepared.baseMatch, contentMatch: prepared.contentMatch,
    hits: prepared.guard.hits, affectedRanges: prepared.guard.affectedRanges,
  });
}

/** Read an op before/after pair written by commitFilm for undo planning. @param {string} root @param {string} opId */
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
  return { beforeValue: before.value, afterValue: after.value, beforeText, afterText };
}

/** Typed conflicts extracted from planUndo/applyInverse blocked entries (SPEC-032 §5.4). @param {any[]} blocked */
function undoConflicts(blocked) {
  return (blocked ?? []).map((/** @type {any} */ b) => ({
    clipId: b?.clipId ?? null,
    track: b?.track ?? b?.actualTrack ?? null,
    property: b?.property ?? b?.field ?? null,
    expected: b?.expected ?? null,
    actual: b?.actual ?? null,
  }));
}

/**
 * Shared undo core used by `runUndo` (CLI), `undoCommitted` (trials) and Studio operation undo.
 *
 * Fixed order: validate + read ledger/film -> idempotent replay (`newOpId`) before any gate -> optional strict
 * `baseHash` -> read before/after evidence -> plan typed inverse -> restore + verify affected projection (even when
 * some fields were skipped) -> unified guard (preserve + locked tracks) -> one host authorization decision
 * (`prepareAuthorization`, including confirm/budget) -> `commitFilm` (`kind: 'undo'`).
 *
 * @param {string} root
 * @param {{
 *   targetOpId: string, newOpId?: string | null, io?: any, env?: Record<string, string | undefined>, actor?: any,
 *   action?: string, command?: string, confirm?: string | null, suppliedConfirm?: string | null,
 *   baseHash?: string | null, requestedBaseHash?: string | null, note?: string | null, now?: number,
 *   taskId?: string | null, candidateId?: string | null, policyRev?: string | null, authorizationRef?: string | null,
 *   decision?: any, authorize?: Function, requireHost?: boolean, alreadyBefore?: boolean, returnAlreadyBefore?: boolean,
 * }} opts
 */
export async function undoOperation(root, opts = /** @type {any} */ ({})) {
  const targetOpId = opts.targetOpId;
  if (typeof targetOpId !== 'string' || !targetOpId) {
    throw new AutoEditError('usage', 'undo needs an opId', { exitCode: 2, where: 'opId', data: { code: 'usage' } });
  }
  const providedIo = opts.io && typeof opts.io === 'object' ? opts.io : {};
  /* Direct `authorize` functions are accepted as the host hook when `io` carries none (old Studio closures). */
  const io = !resolveHost(providedIo) && typeof opts.authorize === 'function'
    ? { ...providedIo, authorize: opts.authorize }
    : providedIo;
  const env = opts.env ?? io.env ?? process.env;
  const now = opts.now ?? (typeof io.now === 'number' ? io.now : undefined);
  const command = opts.command ?? 'edit undo';
  const action = opts.action ?? 'edit.undo';
  const log = await readEditLog(root);
  const target = [...log.events].reverse().find((e) => e?.opId === targetOpId && ['commit', 'undo'].includes(e.kind ?? 'commit'));
  if (!target) {
    throw new AutoEditError('op-not-found', `no committed operation ${targetOpId}`, {
      exitCode: 2, where: 'opId', actual: targetOpId, data: { code: 'op-not-found', opId: targetOpId },
    });
  }
  /* The undone operation's own task/candidate are authoritative for the guard: a caller may not swap in a
   * different (or missing) task to drop its requirements/scope. */
  const targetTaskId = typeof target.taskId === 'string' && target.taskId ? target.taskId : null;
  const targetCandidateId = typeof target.candidateId === 'string' && target.candidateId ? target.candidateId : null;
  const requestedTaskId = opts.taskId === undefined || opts.taskId === null || opts.taskId === '' ? null : String(opts.taskId);
  const requestedCandidateId = opts.candidateId === undefined || opts.candidateId === null || opts.candidateId === '' ? null : String(opts.candidateId);
  if (requestedTaskId !== null && requestedTaskId !== targetTaskId) {
    throw new AutoEditError('invalid-arguments', `undo of ${targetOpId} must use its own task ${targetTaskId ?? '(none)'}, not ${requestedTaskId}`, {
      exitCode: 2, where: 'taskId', actual: requestedTaskId, data: { code: 'invalid-arguments', opId: targetOpId, expectedTaskId: targetTaskId },
    });
  }
  if (requestedCandidateId !== null && requestedCandidateId !== targetCandidateId) {
    throw new AutoEditError('invalid-arguments', `undo of ${targetOpId} must use its own candidate ${targetCandidateId ?? '(none)'}, not ${requestedCandidateId}`, {
      exitCode: 2, where: 'candidateId', actual: requestedCandidateId, data: { code: 'invalid-arguments', opId: targetOpId, expectedCandidateId: targetCandidateId },
    });
  }
  const loaded = await readFilmState(root);
  const newOpId = opts.newOpId ?? `undo:${targetOpId}`;

  /* idempotent replay: an existing undo event for this target with the same request wins over every gate/host */
  const prior = log.events.find((e) => e?.opId === newOpId && ['commit', 'undo'].includes(e.kind ?? 'commit'));
  if (prior) {
    if (prior.kind === 'undo' && prior.undoOf === targetOpId && Array.isArray(prior.ops) && prior.ops.length) {
      const requestHash = computeRequestHash({ taskId: prior.taskId ?? null, candidateId: prior.candidateId ?? null, ops: prior.ops, kind: 'undo', undoOf: targetOpId });
      if (prior.requestHash === requestHash) {
        try {
          const receipt = await commitFilm(root, {
            opId: newOpId, kind: 'undo', undoOf: targetOpId, baseHash: loaded.hash,
            taskId: prior.taskId ?? null, candidateId: prior.candidateId ?? null, ops: prior.ops, requestHash,
            actor: actorFromEnv(env, io), note: opts.note ?? null, ...(now !== undefined ? { now } : {}),
          });
          return {
            ok: true, replayed: true, receipt, undoOf: targetOpId, opId: newOpId, state: 'undone', alreadyBefore: false,
            warnings: [], skipped: [], changed: changedFromReceiptDiff(receipt.diff),
            destructive: receipt.destructive ?? [], decision: receipt.decision ?? null,
          };
        } catch (e) { throw await mapCommitError(e, root); }
      }
    }
    throw new AutoEditError('opid-reused', `opId ${newOpId} was already used for a different request`, {
      exitCode: 2, where: 'opId', actual: newOpId, data: { code: 'opid-reused', opId: newOpId },
    });
  }

  /* strict base hash check, when the caller supplied one */
  const rawBase = opts.requestedBaseHash ?? opts.baseHash ?? null;
  if (rawBase != null && rawBase !== '') {
    const baseHash = requireHash(rawBase, 'baseHash');
    if (baseHash !== loaded.hash) throw baseStaleError(loaded.hash, loaded.rev, { expected: baseHash });
  }

  const { beforeValue, afterValue, beforeText, afterText: targetAfterText } = await readOpEvidence(root, targetOpId);
  const targetOps = Array.isArray(target.ops) ? target.ops : [];
  const plan = planUndo({
    currentValue: loaded.value,
    targetOp: { ops: targetOps, beforeValue, afterValue },
    currentRev: loaded.rev,
  });
  if (plan.blocked?.length) {
    const first = plan.blocked[0];
    throw new AutoEditError('undo-blocked', `undo of ${targetOpId} is blocked: ${first.reason ?? first.code}${first.clipId ? ` on clip "${first.clipId}"` : ''}${first.field ? ` (${first.field})` : ''}`, {
      exitCode: 4, where: 'undo', retryable: false, data: { code: 'undo-blocked', opId: targetOpId, blocked: plan.blocked, conflicts: undoConflicts(plan.blocked), irreversible: true },
    });
  }
  if (!plan.ops?.length) {
    if (opts.alreadyBefore ?? opts.returnAlreadyBefore) {
      return {
        ok: true, alreadyBefore: true, undone: false, state: 'already-before', replayed: false, receipt: null,
        opId: newOpId, targetOpId, undoOf: targetOpId, skipped: plan.skipped ?? [], warnings: [],
        currentHash: loaded.hash, currentRev: loaded.rev, baseHash: loaded.hash, baseRev: loaded.rev,
        filmHash: loaded.hash, filmRev: loaded.rev, rev: loaded.rev,
      };
    }
    throw new AutoEditError('no-change', `operation ${targetOpId} is already undone or its fields match their pre-commit values`, {
      exitCode: 1, where: 'undo', actual: targetOpId, data: { code: 'no-change', opId: targetOpId, skipped: plan.skipped ?? [], undoable: false },
    });
  }
  const applied = applyInverse(loaded.value, plan);
  if (applied.blocked?.length) {
    throw new AutoEditError('undo-blocked', `undo of ${targetOpId} could not be applied: ${applied.blocked[0]?.message ?? applied.blocked[0]?.reason ?? 'inverse failed'}`, {
      exitCode: 4, where: 'undo', retryable: false, data: { code: 'undo-blocked', opId: targetOpId, blocked: applied.blocked, conflicts: undoConflicts(applied.blocked), irreversible: true },
    });
  }
  /* Verify the affected projection even when some fields were skipped: skipped fields are already-before, the applied
   * fields must still restore their pre-commit values. Never skip the whole check because one field was skipped. */
  if (!undoMatchesBefore(beforeValue, afterValue, applied.value)) {
    throw new AutoEditError('undo-blocked', `undo of ${targetOpId} would not restore the pre-commit values`, {
      exitCode: 4, where: 'undo', retryable: false,
      data: {
        code: 'undo-blocked', opId: targetOpId, irreversible: true,
        blocked: [
          { code: 'undo-blocked', reason: 'verification-failed', field: 'affected', property: 'affected', clipId: null, track: null, expected: null, actual: null },
          { code: 'undo-blocked', reason: 'projection-mismatch', field: 'affected', property: 'affected', clipId: null, track: null, expected: null, actual: null },
        ],
        conflicts: [
          { clipId: null, track: null, property: 'affected', expected: null, actual: null },
          { clipId: null, track: null, property: 'affected', expected: null, actual: null },
        ],
      },
    });
  }
  const cls = classifyChanges(loaded.value, applied.value, plan.ops);
  const taskId = targetTaskId;
  const candidateId = targetCandidateId;
  /* unified domain guard: undo cannot disable/unhide/replace preserved material or touch locked tracks */
  const guard = await runGuard({ root, before: loaded.value, after: applied.value, ops: plan.ops, classes: cls.classes, env, throwOnHit: true, taskId, candidateId });
  const authIo = {
    ...io, env,
    ...(opts.actor && typeof opts.actor === 'object' ? { actor: opts.actor } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  };
  /* one external host decision for this undo (confirm / budget / delegation all inside prepareAuthorization) */
  const auth = await prepareAuthorization({
    root, io: authIo, action, command, opId: newOpId, baseHash: loaded.hash, ops: plan.ops,
    destructive: cls.destructive, suppliedConfirm: opts.confirm ?? opts.suppliedConfirm ?? null, taskId, candidateId,
  });
  const exactRestore = loaded.hash === filmHashOf(targetAfterText)
    && filmContentHashOf(applied.value) === filmContentHashOf(beforeValue);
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
      ...(exactRestore ? { rawAfterText: beforeText } : {}),
      inverse: targetOps,
      destructive: cls.destructive,
      affectedRanges: cls.affectedRanges,
      decision: opts.decision !== undefined ? opts.decision : auth.decision,
      note: opts.note ?? null,
      actor: opts.actor !== undefined ? opts.actor : auth.actor,
      policyRev: opts.policyRev !== undefined ? opts.policyRev : (auth.policyRev ?? undefined),
      authorizationRef: opts.authorizationRef !== undefined ? opts.authorizationRef : (auth.authorizationRef ?? undefined),
      authorize: auth.authorize,
      requireHost: true,
      ...(now !== undefined ? { now } : {}),
    });
  } catch (e) { throw await mapCommitError(e, root); }
  return {
    ok: true, replayed: Boolean(receipt.replayed), receipt, undoOf: targetOpId, opId: newOpId, state: 'undone',
    alreadyBefore: false, skipped: plan.skipped ?? [], warnings: [...(guard.preserve.warnings ?? []), ...(auth.warnings ?? [])],
    changed: cls.changed, destructive: cls.destructive, decision: auth.decision, actor: auth.actor,
    policyRev: auth.policyRev, authorizationRef: auth.authorizationRef, guard, plan, cls,
  };
}

/**
 * `edit undo <opId>`: typed per-field inverse via `planUndo`/`applyInverse`, committed through `commitFilm` as a new
 * undo operation (`undo:<opId>` by default). Later unrelated edits are preserved; conflicting fields -> `undo-blocked`
 * (exit 4). The whole-film hash is never required to equal the pre-commit hash.
 * @param {string} root
 * @param {{ io?: any, env?: any, command?: string, action?: string, targetOpId: string, newOpId?: string | null, requestedBaseHash?: string | null, confirm?: string | null, note?: string | null, taskId?: string | null, candidateId?: string | null, now?: number }} opts
 */
export async function runUndo(root, opts) {
  const io = opts.io ?? {};
  const env = io.env ?? process.env;
  const targetOpId = opts.targetOpId;
  if (typeof targetOpId !== 'string' || !targetOpId) {
    throw new AutoEditError('usage', 'undo needs an opId', { exitCode: 2, where: 'opId', data: { code: 'usage' } });
  }
  const now = opts.now ?? (typeof io.now === 'number' ? io.now : undefined);
  const result = await undoOperation(root, {
    targetOpId, newOpId: opts.newOpId ?? `undo:${targetOpId}`, io, env,
    requestedBaseHash: opts.requestedBaseHash ?? null, confirm: opts.confirm ?? null, note: opts.note ?? null,
    ...(opts.taskId !== undefined ? { taskId: opts.taskId } : {}),
    ...(opts.candidateId !== undefined ? { candidateId: opts.candidateId } : {}),
    now, action: opts.action ?? 'edit.undo', command: opts.command ?? 'edit undo',
  });
  if (result.alreadyBefore) return result;
  return successPayload(result.receipt, {
    rebased: false, cas: 'hash', warnings: result.warnings ?? [], undoOf: targetOpId,
    ...(result.replayed ? {} : { changed: result.changed, destructive: result.destructive, decision: result.decision, skipped: result.skipped ?? [] }),
  });
}

export { gateConfirmToken, gateOpsHashOf };
