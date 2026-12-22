import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { filmHtml } from '../film-doc.mjs';
import { filmHashOf, filmRevOf, dependencySummary, readJsonFile, writeAtomic, appendLineDurable } from './core.mjs';
import {
  commitFilm, commitOps, commit, undoFilm, undo, undoReceipt, reconcile, reconcileOperation, reconcileAll,
  completePendingCommit, abortPendingCommit, detectUntrackedChange, operationStatus, readReceipt, readOpsLedger,
  computeRequestHash, operationDir, opDirName, validateOpId, withFilmLock, durabilityInfo,
  OP_EVENT_SCHEMA, OP_INTENT_SCHEMA, OP_RECEIPT_SCHEMA, FAILPOINT_EXIT_CODE,
} from './commit.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMMIT_URL = pathToFileURL(join(HERE, 'commit.mjs')).href;

const BASE_FILM = {
  stage: { w: 1920, h: 1080 },
  tracks: [{ clips: [{ src: 'a.mp4', id: 'a', volume: 1 }, { src: 'b.mp4', id: 'b', at: 5 }] }],
};
const VOL_DOWN = [{ op: 'set', clip: 'a', field: 'volume', value: 0.5 }];
const VOL_UP = [{ op: 'set', clip: 'a', field: 'volume', value: 0.8 }];

function project(film = BASE_FILM) {
  const root = mkdtempSync(join(tmpdir(), 'of-commit-'));
  const text = filmHtml(film);
  writeFileSync(join(root, 'film.html'), text);
  return { root, text, hash: filmHashOf(text), film };
}
const filmText = (root) => readFileSync(join(root, 'film.html'), 'utf8');
const filmNow = (root) => filmHashOf(filmText(root));
const ledgerRaw = (root) => (existsSync(join(root, '.film/ops.jsonl')) ? readFileSync(join(root, '.film/ops.jsonl'), 'utf8') : '');
const ledgerLines = (root) => ledgerRaw(root).split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));

function baseRequest(p, over = {}) {
  return {
    opId: 'op-1',
    baseHash: p.hash,
    taskId: 'task-1',
    candidateId: 'cand-1',
    actor: { kind: 'agent', id: 'session-1' },
    policyRev: 'pol-1',
    ops: VOL_DOWN,
    ...over,
  };
}

async function expectErr(promise, code, exitCode) {
  await assert.rejects(promise, (e) => {
    assert.equal(e.name, 'AutoEditError', `expected AutoEditError, got ${e?.name}: ${e?.message}`);
    assert.equal(e.code, code);
    if (exitCode !== undefined) assert.equal(e.exitCode, exitCode);
    return true;
  });
}

const CHILD_SRC = `
import { commitFilm } from ${JSON.stringify(COMMIT_URL)};
const [root, json] = process.argv.slice(1);
try {
  const receipt = await commitFilm(root, JSON.parse(json));
  console.log(JSON.stringify({ ok: true, receipt }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, code: e.code, exitCode: e.exitCode, message: e.message, data: e.data ?? null }));
  process.exit(typeof e.exitCode === 'number' ? e.exitCode : 1);
}
`;
function runChild(root, request, env = {}) {
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD_SRC, root, JSON.stringify(request)], {
    env: { ...process.env, OPENFILM_FAILPOINT: '', ...env }, encoding: 'utf8', timeout: 60000,
  });
  let out = null;
  try { out = JSON.parse(res.stdout.trim().split(/\r?\n/).pop()); } catch { out = null; }
  return { status: res.status, signal: res.signal, stdout: res.stdout, stderr: res.stderr, out };
}

/* ── happy path, ledger shape, replay ────────────────────────────────────── */

test('commitFilm writes film, fsynced intent/snapshots, one authoritative ledger line and a receipt', async () => {
  const p = project();
  const budget = { callId: 'call-1', tokens: 120 };
  const receipt = await commitFilm(p.root, baseRequest(p, {
    inverse: [{ op: 'set', clip: 'a', field: 'volume', value: 1 }],
    destructive: ['clip:a'], note: 'turn a down', run: 'run-7', budget,
    decision: { mode: 'confirm', reasons: ['volume'], budget: { tokens: 120 } },
    affectedRanges: [{ start: 0, end: 2 }],
  }));

  assert.equal(receipt.schema, OP_RECEIPT_SCHEMA);
  assert.equal(receipt.opId, 'op-1');
  assert.equal(receipt.kind, 'commit');
  assert.equal(receipt.baseHash, p.hash);
  assert.equal(receipt.filmHash, filmNow(p.root));
  assert.equal(receipt.afterHash, receipt.filmHash);
  assert.notEqual(receipt.filmHash, p.hash);
  assert.equal(receipt.filmRev, filmRevOf(receipt.filmHash));
  /* directory fsync succeeds on some filesystems (Linux) and not others (Windows): assert the receipt agrees
     with the probed capability of this project rather than hard-coding one platform's outcome. */
  const capability = await durabilityInfo(p.root);
  assert.ok(receipt.durability === 'synced' || receipt.durability === 'best-effort');
  assert.equal(receipt.durability, capability.durability);
  assert.equal(receipt.managed, capability.managed);
  assert.equal(receipt.managed, receipt.durability === 'synced');
  const durabilityWarnings = receipt.warnings.filter((w) => w.code === 'durability-best-effort');
  if (receipt.durability === 'synced') {
    assert.equal(durabilityWarnings.length, 0);
    assert.deepEqual(capability.warnings, []);
  } else {
    assert.equal(durabilityWarnings.length, 1);
    assert.match(durabilityWarnings[0].message, /best-effort/);
    assert.equal(capability.warnings[0].code, 'durability-best-effort');
  }
  assert.equal(receipt.replayed, false);
  assert.deepEqual(receipt.inverse, [{ op: 'set', clip: 'a', field: 'volume', value: 1 }]);
  assert.equal(receipt.undoable, true);
  assert.equal(receipt.budget.settled, true);
  assert.equal(receipt.budget.callId, 'call-1');
  assert.equal(receipt.budget.settlementCount, 1);

  const lines = ledgerLines(p.root);
  assert.equal(lines.length, 1);
  const ev = lines[0];
  assert.equal(ev.schema, OP_EVENT_SCHEMA);
  assert.equal(ev.v, 1);
  assert.equal(ev.kind, 'commit');
  assert.equal(ev.opId, 'op-1');
  assert.equal(ev.taskId, 'task-1');
  assert.equal(ev.candidateId, 'cand-1');
  assert.equal(ev.run, 'run-7');
  assert.equal(ev.actor, 'agent:session-1');
  assert.equal(ev.policyRev, 'pol-1');
  assert.equal(ev.baseHash, p.hash);
  assert.equal(ev.beforeHash, p.hash);
  assert.equal(ev.afterHash, receipt.filmHash);
  assert.equal(ev.filmHash, receipt.filmHash);
  assert.equal(ev.filmRev, receipt.filmRev);
  assert.equal(ev.durability, receipt.durability);
  assert.equal(ev.requestHash, computeRequestHash({ taskId: 'task-1', candidateId: 'cand-1', ops: VOL_DOWN }));
  assert.equal(typeof ev.opsHash, 'string');
  assert.deepEqual(ev.ops, VOL_DOWN);
  assert.deepEqual(ev.inverse, receipt.inverse);
  assert.deepEqual(ev.destructive, ['clip:a']);
  assert.equal(ev.note, 'turn a down');
  assert.deepEqual(ev.decision, { mode: 'confirm', reasons: ['volume'], budget: { tokens: 120 } });
  assert.equal(ev.budget.settled, true);
  assert.equal(ev.budgetReservationId, 'call-1');
  assert.deepEqual(ev.deps, { depsHash: null, depsStatus: 'unverified' });
  assert.equal(ev.budget.settlementCount, 1);
  assert.equal(typeof ev.at, 'string');

  const dir = operationDir(p.root, 'op-1');
  assert.ok(existsSync(join(dir, 'intent.json')));
  assert.ok(existsSync(join(dir, 'before.html')));
  assert.ok(existsSync(join(dir, 'after.html')));
  assert.ok(existsSync(join(dir, 'dependencies.json')));
  assert.ok(existsSync(join(dir, 'receipt.json')));
  assert.equal(readFileSync(join(dir, 'before.html'), 'utf8'), p.text);
  assert.equal(readFileSync(join(dir, 'after.html'), 'utf8'), filmText(p.root));
  const intent = await readJsonFile(join(dir, 'intent.json'));
  assert.equal(intent.schema, OP_INTENT_SCHEMA);

  /* task progress projection */
  const progress = await readJsonFile(join(p.root, '.film/auto-edit/tasks/task-1/progress.json'));
  assert.equal(progress.lastOpId, 'op-1');
  assert.equal(progress.lastFilmHash, receipt.filmHash);
  assert.equal(progress.operations['op-1'].filmHash, receipt.filmHash);

  assert.equal((await readReceipt(p.root, 'op-1')).filmHash, receipt.filmHash);
  assert.equal((await operationStatus(p.root, 'op-1')).state, 'committed');
});

test('same opId + same request replays the original receipt without writing; baseHash is excluded from requestHash', async () => {
  const p = project();
  const first = await commitFilm(p.root, baseRequest(p));
  const bytesAfter = filmText(p.root);
  const rawAfter = ledgerRaw(p.root);

  const replay = await commitFilm(p.root, baseRequest(p));
  assert.equal(replay.replayed, true);
  assert.equal(replay.filmHash, first.filmHash);
  assert.equal(filmText(p.root), bytesAfter);
  assert.equal(ledgerRaw(p.root), rawAfter);
  assert.equal(ledgerLines(p.root).length, 1);

  /* the requestHash is the same for a different baseHash, taskId/candidateId absent are null */
  assert.equal(
    computeRequestHash({ taskId: 'task-1', candidateId: 'cand-1', ops: VOL_DOWN }),
    computeRequestHash({ taskId: 'task-1', candidateId: 'cand-1', ops: structuredClone(VOL_DOWN), kind: 'commit' }),
  );
  assert.notEqual(
    computeRequestHash({ taskId: 'task-1', candidateId: 'cand-1', ops: VOL_DOWN }),
    computeRequestHash({ taskId: 'task-1', candidateId: 'cand-1', ops: VOL_UP }),
  );
  assert.notEqual(
    computeRequestHash({ taskId: 'task-1', candidateId: 'cand-1', ops: VOL_DOWN }),
    computeRequestHash({ taskId: 'task-2', candidateId: 'cand-1', ops: VOL_DOWN }),
  );

  /* same opId, same request, a stale base that is neither the event base nor the current film => base-stale, not opid-reused */
  const stale = await commitFilm(p.root, baseRequest(p, { opId: 'op-2' })).catch((e) => e);
  assert.equal(stale.code, 'base-stale');
  assert.equal(stale.exitCode, 3);
  await expectErr(commitFilm(p.root, baseRequest(p, { baseHash: 'sha256:' + '0'.repeat(64) })), 'base-stale', 3);
});

test('same opId with a different request is opid-reused (exit 2); fresh opId on stale base is base-stale (exit 3)', async () => {
  const p = project();
  await commitFilm(p.root, baseRequest(p));
  await expectErr(commitFilm(p.root, baseRequest(p, { ops: VOL_UP })), 'opid-reused', 2);
  await expectErr(commitFilm(p.root, baseRequest(p, { opId: 'op-2' })), 'base-stale', 3);
  assert.equal(ledgerLines(p.root).length, 1);
});

test('input validation: invalid baseHash / opId / ops fail as usage errors and never touch the film', async () => {
  const p = project();
  const block = filmText(p.root);
  await expectErr(commitFilm(p.root, baseRequest(p, { baseHash: filmRevOf(p.hash) })), 'invalid-hash', 2);
  await expectErr(commitFilm(p.root, baseRequest(p, { baseHash: 'sha256:beef' })), 'invalid-hash', 2);
  await expectErr(commitFilm(p.root, { ...baseRequest(p), baseHash: undefined }), 'invalid-hash', 2);
  await expectErr(commitFilm(p.root, baseRequest(p, { opId: '' })), 'invalid-opid', 2);
  await expectErr(commitFilm(p.root, baseRequest(p, { opId: '../escape' })), 'invalid-opid', 2);
  await expectErr(commitFilm(p.root, baseRequest(p, { opId: 'a/b' })), 'invalid-opid', 2);
  await expectErr(commitFilm(p.root, baseRequest(p, { ops: [] })), 'invalid-ops', 2);
  await expectErr(commitFilm(p.root, baseRequest(p, { ops: [{ op: 'set', clip: 'missing', field: 'volume', value: 0.1 }] })), 'invalid-ops', 2);
  await expectErr(commitFilm(p.root, baseRequest(p, { ops: [{ op: 'set', clip: 'a', field: 'speed', value: 999 }] })), 'invalid-ops', 2);
  assert.equal(filmText(p.root), block);
  assert.equal(ledgerRaw(p.root), '');
  const opsDir = join(p.root, '.film/auto-edit/operations');
  assert.equal(existsSync(opsDir) ? readdirSync(opsDir).length : 0, 0);
});

test('semantic no-op returns a noOp receipt and writes nothing; afterText commits work', async () => {
  const p = project();
  const same = [{ op: 'set', clip: 'a', field: 'volume', value: 1 }];
  const noOp = await commitFilm(p.root, baseRequest(p, { ops: same }));
  assert.equal(noOp.noOp, true);
  assert.equal(noOp.replayed, false);
  assert.equal(noOp.beforeHash, p.hash);
  assert.equal(noOp.afterHash, p.hash);
  assert.equal(noOp.rawHashBefore, p.hash);
  assert.equal(noOp.rawHashAfter, p.hash);
  assert.equal(noOp.bytesChanged, false);
  assert.equal(noOp.semanticChanged, false);
  assert.equal(noOp.contentHashBefore, noOp.contentHashAfter);
  assert.equal(noOp.contentRevBefore, noOp.contentRevAfter);
  assert.equal(filmNow(p.root), p.hash);
  assert.equal(ledgerRaw(p.root), '');
  assert.equal(existsSync(join(p.root, '.film/auto-edit/operations')) ? readdirSync(join(p.root, '.film/auto-edit/operations')).length : 0, 0);

  /* a raw formatting drift is left byte-for-byte alone too */
  const drifted = p.text.replace('at="5"', 'at="5.000"');
  writeFileSync(join(p.root, 'film.html'), drifted);
  const driftedNoOp = await commitFilm(p.root, baseRequest(p, { opId: 'op-noop-drift', baseHash: filmHashOf(drifted), ops: same }));
  assert.equal(driftedNoOp.noOp, true);
  assert.equal(filmText(p.root), drifted);
  writeFileSync(join(p.root, 'film.html'), p.text);

  const newText = filmHtml({ ...BASE_FILM, stage: { w: 1280, h: 720 } });
  const after = await commitFilm(p.root, { opId: 'op-after-text', baseHash: p.hash, afterText: newText, actor: { kind: 'user', id: 'me' } });
  assert.equal(after.filmHash, filmHashOf(newText));
  assert.equal(after.kind, 'commit');
  assert.equal(after.undoable, false);
  assert.equal(filmText(p.root), newText);
  const ev = ledgerLines(p.root)[0];
  assert.equal(ev.afterHash, filmHashOf(newText));
  assert.equal(ev.ops, null);
  assert.equal(ev.requestHash, computeRequestHash({ taskId: null, candidateId: null, ops: null, afterText: newText }));

  /* same opId + same afterText replays */
  const again = await commitFilm(p.root, { opId: 'op-after-text', baseHash: p.hash, afterText: newText, actor: { kind: 'user', id: 'me' } });
  assert.equal(again.replayed, true);
  assert.equal(ledgerLines(p.root).length, 1);
});

test('T5 receipt, intent and event carry raw and semantic hashes, bytesChanged and semanticChanged', async () => {
  const p = project();
  const receipt = await commitFilm(p.root, baseRequest(p));
  assert.equal(receipt.rawHashBefore, p.hash);
  assert.equal(receipt.rawHashAfter, receipt.afterHash);
  assert.equal(receipt.beforeHash, p.hash);
  assert.equal(receipt.rawHashAfter, receipt.filmHash);
  assert.match(receipt.contentHashBefore, /^sha256:[0-9a-f]{64}$/);
  assert.match(receipt.contentHashAfter, /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(receipt.contentHashBefore, receipt.contentHashAfter);
  assert.equal(receipt.contentRevBefore, `rev:${receipt.contentHashBefore.slice(7, 23)}`);
  assert.equal(receipt.contentRevAfter, `rev:${receipt.contentHashAfter.slice(7, 23)}`);
  assert.equal(receipt.bytesChanged, true);
  assert.equal(receipt.semanticChanged, true);
  const intent = await readJsonFile(join(operationDir(p.root, 'op-1'), 'intent.json'));
  assert.equal(intent.rawHashBefore, receipt.rawHashBefore);
  assert.equal(intent.contentHashBefore, receipt.contentHashBefore);
  assert.equal(intent.contentHashAfter, receipt.contentHashAfter);
  assert.equal(intent.bytesChanged, true);
  assert.equal(intent.semanticChanged, true);
  const ev = ledgerLines(p.root)[0];
  assert.equal(ev.rawHashBefore, receipt.rawHashBefore);
  assert.equal(ev.rawHashAfter, receipt.rawHashAfter);
  assert.equal(ev.contentHashBefore, receipt.contentHashBefore);
  assert.equal(ev.contentHashAfter, receipt.contentHashAfter);
  assert.equal(ev.contentRevBefore, receipt.contentRevBefore);
  assert.equal(ev.contentRevAfter, receipt.contentRevAfter);
  assert.equal(ev.bytesChanged, true);
  assert.equal(ev.semanticChanged, true);
});

test('T5 legacy ledger events and receipts missing new fields are backfilled on reconcile', async () => {
  const p = project();
  const first = await commitFilm(p.root, baseRequest(p));
  const ev = ledgerLines(p.root)[0];
  for (const key of ['rawHashBefore', 'rawHashAfter', 'contentHashBefore', 'contentHashAfter', 'contentRevBefore', 'contentRevAfter', 'bytesChanged', 'semanticChanged']) delete ev[key];
  writeFileSync(join(p.root, '.film/ops.jsonl'), `${JSON.stringify(ev)}\n`);
  const receiptFile = join(operationDir(p.root, 'op-1'), 'receipt.json');
  const stored = JSON.parse(readFileSync(receiptFile, 'utf8'));
  for (const key of ['rawHashBefore', 'rawHashAfter', 'contentHashBefore', 'contentHashAfter', 'contentRevBefore', 'contentRevAfter', 'bytesChanged', 'semanticChanged']) delete stored[key];
  writeFileSync(receiptFile, JSON.stringify(stored));
  const rec = await reconcileOperation(p.root, 'op-1');
  assert.equal(rec.state, 'committed');
  assert.equal(rec.receipt.rawHashBefore, p.hash);
  assert.equal(rec.receipt.rawHashAfter, first.afterHash);
  assert.equal(rec.receipt.bytesChanged, true);
  assert.equal(rec.receipt.contentHashBefore, null);
  assert.equal(rec.receipt.contentRevBefore, null);
  /* rebuild from the legacy event alone fills the raw fields too */
  rmSync(receiptFile);
  const rebuilt = await reconcileOperation(p.root, 'op-1');
  assert.equal(rebuilt.state, 'receipt-rebuilt');
  assert.equal(rebuilt.receipt.rawHashBefore, p.hash);
  assert.equal(rebuilt.receipt.rawHashAfter, first.afterHash);
  assert.equal(rebuilt.receipt.bytesChanged, true);
});

test('commitOps/commit aliases are exported and commit through the same ledger', async () => {
  assert.equal(commit, commitOps);
  const p = project();
  const receipt = await commit(p.root, baseRequest(p));
  assert.equal(receipt.opId, 'op-1');
  assert.equal((await reconcile(p.root, { opId: 'op-1' })).state, 'committed');
});

/* ── dependencies and authorization ──────────────────────────────────────── */

test('dependencies: matching expectedDepsHash passes, changed refs are dependency-stale (exit 3)', async () => {
  const p = project();
  mkdirSync(join(p.root, 'assets'), { recursive: true });
  writeFileSync(join(p.root, 'assets/dep.txt'), 'version-1');
  const refs = [{ path: 'assets/dep.txt', role: 'source' }];
  const summary = await dependencySummary(p.root, refs);
  assert.equal(summary.depsStatus, 'complete');

  const receipt = await commitFilm(p.root, baseRequest(p, {
    opId: 'dep-ok', deps: { refs }, expectedDepsHash: summary.depsHash, expectedDepsStatus: 'complete',
  }));
  assert.equal(receipt.depsStatus, 'complete');
  assert.equal(ledgerLines(p.root)[0].deps.depsHash, summary.depsHash);

  const p2 = project();
  mkdirSync(join(p2.root, 'assets'), { recursive: true });
  writeFileSync(join(p2.root, 'assets/dep.txt'), 'version-2');
  await expectErr(commitFilm(p2.root, baseRequest(p2, {
    opId: 'dep-stale', deps: { refs }, expectedDepsHash: summary.depsHash,
  })), 'dependency-stale', 3);
  assert.equal(filmNow(p2.root), p2.hash);
  assert.equal(ledgerRaw(p2.root), '');
});

test('authorization hook: allow, needs-confirm/over-budget pass-through (exit 4), generic deny (exit 1), requireHost', async () => {
  const p = project();
  await expectErr(commitFilm(p.root, baseRequest(p, { requireHost: true })), 'host-unavailable', 1);

  await expectErr(commitFilm(p.root, baseRequest(p, {
    authorize: async () => ({ allowed: false, code: 'needs-confirm', message: 'needs a human', exitCode: 4 }),
  })), 'needs-confirm', 4);
  await expectErr(commitFilm(p.root, baseRequest(p, {
    authorize: async () => ({ allowed: false, code: 'over-budget', message: 'over budget', exitCode: 4 }),
  })), 'over-budget', 4);
  await expectErr(commitFilm(p.root, baseRequest(p, { authorize: async () => false })), 'unauthorized', 1);

  /* self-declared autopilot without a host grant or trusted marker is rejected */
  await expectErr(commitFilm(p.root, baseRequest(p, {
    authorize: async () => ({ allowed: true }),
    decision: { mode: 'autopilot', reasons: ['self'] },
  })), 'unauthorized', 1);

  /* host grant decides identity, policy revision and decision record */
  const seen = [];
  const receipt = await commitFilm(p.root, baseRequest(p, {
    requireHost: true,
    decision: { mode: 'ask', reasons: ['initial'] },
    authorize: async (req) => {
      seen.push(req);
      return {
        allowed: true, mode: 'autopilot', reasons: ['policy-ok'], budget: { tokens: 5 },
        actor: { kind: 'host', id: 'host-1' }, policyRev: 'pol-2', authorizationRef: 'auth-9',
      };
    },
  }));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].opId, 'op-1');
  assert.equal(seen[0].baseHash, p.hash);
  assert.deepEqual(seen[0].ops, VOL_DOWN);
  assert.equal(receipt.actor, 'host:host-1');
  assert.equal(receipt.policyRev, 'pol-2');
  assert.equal(receipt.authorizationRef, 'auth-9');
  assert.equal(receipt.decision.mode, 'autopilot');
  assert.deepEqual(receipt.decision.reasons, ['policy-ok']);
  const ev = ledgerLines(p.root)[0];
  assert.equal(ev.actor, 'host:host-1');
  assert.equal(ev.policyRev, 'pol-2');
  assert.equal(ev.authorizationRef, 'auth-9');
  assert.equal(ev.decision.mode, 'autopilot');
  assert.equal(receipt.budget.settled, true);
});

test('cancel/reject from the authorize hook is not caught; confirmation token is accepted when host allows', async () => {
  const p = project();
  await expectErr(commitFilm(p.root, baseRequest(p, {
    authorize: async () => ({ allowed: false, code: 'denied', message: 'no' }),
  })), 'denied', 1);
  const receipt = await commitFilm(p.root, baseRequest(p, {
    authorize: async () => ({ allowed: true, mode: 'confirm', reasons: ['confirmed'], actor: { kind: 'user', id: 'u1' } }),
  }));
  assert.equal(receipt.actor, 'user:u1');
  assert.equal(receipt.decision.mode, 'confirm');
});

/* ── failpoints: hard crash + reconciliation ─────────────────────────────── */

test('failpoint before-intent-fsync: child exits 86, nothing durable, reconcile reports absent', async () => {
  const p = project();
  const res = runChild(p.root, baseRequest(p), { OPENFILM_FAILPOINT: 'before-intent-fsync' });
  assert.equal(res.status, FAILPOINT_EXIT_CODE, res.stderr);
  assert.equal(filmText(p.root), p.text);
  assert.equal(ledgerRaw(p.root), '');
  assert.equal(existsSync(join(operationDir(p.root, 'op-1'), 'intent.json')), false);
  const rec = await reconcileOperation(p.root, 'op-1');
  assert.equal(rec.state, 'absent');
  assert.equal((await operationStatus(p.root, 'op-1')).state, 'absent');
});

test('failpoint after-intent-fsync: intent pending -> complete exactly once (ledger/budget once), then idempotent', async () => {
  const p = project();
  const res = runChild(p.root, baseRequest(p, { budget: { callId: 'call-pending', tokens: 10 } }), { OPENFILM_FAILPOINT: 'after-intent-fsync' });
  assert.equal(res.status, FAILPOINT_EXIT_CODE, res.stderr);
  assert.equal(filmText(p.root), p.text);
  assert.equal(ledgerRaw(p.root), '');
  assert.ok(existsSync(join(operationDir(p.root, 'op-1'), 'intent.json')));
  assert.equal(existsSync(join(operationDir(p.root, 'op-1'), 'after.html')), false);

  const rec = await reconcileOperation(p.root, 'op-1');
  assert.equal(rec.state, 'intent-pending');
  assert.equal(rec.mainAtBase, true);
  assert.equal(rec.canComplete, true);
  assert.equal(rec.canAbort, true);
  assert.equal((await operationStatus(p.root, 'op-1')).state, 'committing');
  assert.equal(rec.budget.settled, false);

  const done = await completePendingCommit(p.root, 'op-1');
  assert.equal(done.state, 'completed');
  assert.equal(done.receipt.opId, 'op-1');
  assert.equal(done.receipt.baseHash, p.hash);
  assert.equal(done.budget.settled, true);
  assert.equal(done.budget.settlementCount, 1);
  assert.equal(ledgerLines(p.root).length, 1);
  assert.equal(ledgerLines(p.root)[0].budget.settled, true);
  assert.equal(ledgerLines(p.root)[0].budget.settlementCount, 1);
  assert.notEqual(filmNow(p.root), p.hash);
  assert.ok(existsSync(join(operationDir(p.root, 'op-1'), 'before.html')));
  assert.ok(existsSync(join(operationDir(p.root, 'op-1'), 'after.html')));

  /* second completion is idempotent: no second event/receipt rewrite/film write */
  const bytes = filmText(p.root);
  const raw = ledgerRaw(p.root);
  const again = await completePendingCommit(p.root, 'op-1');
  assert.equal(again.state, 'committed');
  assert.equal(again.alreadyCommitted, true);
  assert.equal(again.receipt.replayed, true);
  assert.equal(ledgerRaw(p.root), raw);
  assert.equal(filmText(p.root), bytes);
  const rec2 = await reconcileOperation(p.root, 'op-1');
  assert.equal(rec2.state, 'committed');
  assert.equal(rec2.receipt.filmHash, done.receipt.filmHash);
  assert.equal(ledgerLines(p.root).length, 1);
  assert.equal(ledgerLines(p.root)[0].budget.settlementCount, 1);
});

test('failpoint after-snapshot-fsync: abort when main is still at base releases budget and leaves film/ledger alone', async () => {
  const p = project();
  const res = runChild(p.root, baseRequest(p, { budget: { callId: 'call-abort', tokens: 10 } }), { OPENFILM_FAILPOINT: 'after-snapshot-fsync' });
  assert.equal(res.status, FAILPOINT_EXIT_CODE, res.stderr);
  assert.equal(filmText(p.root), p.text);
  assert.equal(ledgerRaw(p.root), '');
  assert.ok(existsSync(join(operationDir(p.root, 'op-1'), 'after.html')));
  const rec = await reconcileOperation(p.root, 'op-1');
  assert.equal(rec.state, 'intent-pending');
  assert.equal(rec.mainAtBase, true);

  const aborted = await abortPendingCommit(p.root, 'op-1', { reason: 'user cancelled' });
  assert.equal(aborted.state, 'aborted');
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.mainAtBase, true);
  assert.equal(aborted.budget.released, true);
  assert.equal(aborted.budget.settled, false);
  assert.equal(filmText(p.root), p.text);
  assert.equal(ledgerRaw(p.root), '');
  assert.equal((await reconcileOperation(p.root, 'op-1')).state, 'aborted');
  assert.equal((await operationStatus(p.root, 'op-1')).state, 'aborted');
  assert.equal((await reconcileOperation(p.root, 'op-1')).budget.settled, false);

  /* aborting twice stays aborted and does not touch the film */
  const twice = await abortPendingCommit(p.root, 'op-1');
  assert.equal(twice.state, 'aborted');
  assert.equal(twice.alreadyAborted, true);
  assert.equal(filmText(p.root), p.text);
  assert.equal(ledgerRaw(p.root), '');

  /* the same opId may be committed again after abort */
  const retry = await commitFilm(p.root, baseRequest(p, { opId: 'op-1' }));
  assert.equal(retry.opId, 'op-1');
  assert.equal(retry.replayed, false);
  assert.equal(ledgerLines(p.root).length, 1);
});

test('failpoint after-film-replace-before-ops-append: reconcile completes from after, appending the event once', async () => {
  const p = project();
  const res = runChild(p.root, baseRequest(p, { budget: { callId: 'call-after', tokens: 10 } }), { OPENFILM_FAILPOINT: 'after-film-replace-before-ops-append' });
  assert.equal(res.status, FAILPOINT_EXIT_CODE, res.stderr);
  const afterBytes = filmText(p.root);
  assert.notEqual(afterBytes, p.text);
  assert.equal(ledgerRaw(p.root), '');
  assert.equal(existsSync(join(operationDir(p.root, 'op-1'), 'receipt.json')), false);

  const st = await operationStatus(p.root, 'op-1');
  assert.equal(st.state, 'committing');
  assert.equal(st.mainAtAfter, true);
  assert.deepEqual(st.nextActions, ['reconcile']);

  const rec = await reconcileOperation(p.root, 'op-1');
  assert.equal(rec.state, 'completed-from-after');
  assert.equal(rec.completed, true);
  assert.equal(rec.receipt.filmHash, filmHashOf(afterBytes));
  assert.equal(rec.receipt.schema, OP_RECEIPT_SCHEMA);
  assert.equal(filmText(p.root), afterBytes);
  assert.equal(ledgerLines(p.root).length, 1);
  assert.equal(ledgerLines(p.root)[0].budget.settled, true);
  assert.equal(ledgerLines(p.root)[0].budget.settlementCount, 1);
  assert.ok(existsSync(join(operationDir(p.root, 'op-1'), 'receipt.json')));

  /* reconcile again: committed with the same receipt, film/ledger untouched */
  const raw = ledgerRaw(p.root);
  const again = await reconcileOperation(p.root, 'op-1');
  assert.equal(again.state, 'committed');
  assert.equal(again.receipt.filmHash, rec.receipt.filmHash);
  assert.equal(ledgerRaw(p.root), raw);
  assert.equal(filmText(p.root), afterBytes);
});

test('failpoint after-ops-append-before-receipt: reconcile rebuilds the receipt without rewriting film or ledger', async () => {
  const p = project();
  const res = runChild(p.root, baseRequest(p, { taskId: 'task-r', budget: { callId: 'call-r', tokens: 3 } }), { OPENFILM_FAILPOINT: 'after-ops-append-before-receipt' });
  assert.equal(res.status, FAILPOINT_EXIT_CODE, res.stderr);
  const afterBytes = filmText(p.root);
  const raw = ledgerRaw(p.root);
  assert.equal(ledgerLines(p.root).length, 1);
  assert.equal(existsSync(join(operationDir(p.root, 'op-1'), 'receipt.json')), false);
  assert.equal((await operationStatus(p.root, 'op-1')).receiptMissing, true);

  const rec = await reconcileOperation(p.root, 'op-1');
  assert.equal(rec.state, 'receipt-rebuilt');
  assert.equal(rec.receipt.opId, 'op-1');
  assert.equal(rec.receipt.filmHash, filmHashOf(afterBytes));
  assert.equal(rec.receipt.budget.settled, true);
  assert.equal(rec.receipt.replayed, false);
  assert.equal(filmText(p.root), afterBytes);
  assert.equal(ledgerRaw(p.root), raw);
  assert.ok(existsSync(join(operationDir(p.root, 'op-1'), 'receipt.json')));

  const again = await reconcileOperation(p.root, 'op-1');
  assert.equal(again.state, 'committed');
  assert.equal(filmText(p.root), afterBytes);
  assert.equal(ledgerRaw(p.root), raw);
  /* progress projection was rebuildable */
  const progress = await readJsonFile(join(p.root, '.film/auto-edit/tasks/task-r/progress.json'));
  assert.equal(progress.lastFilmHash, filmHashOf(afterBytes));
});

test('failpoint request.failpoint throws AutoEditError failpoint in-process and leaves a pending intent', async () => {
  const p = project();
  const err = await commitFilm(p.root, baseRequest(p, { failpoint: 'after-intent-fsync' })).catch((e) => e);
  assert.equal(err.code, 'failpoint');
  assert.equal(err.data.failpoint, 'after-intent-fsync');
  assert.equal(filmNow(p.root), p.hash);
  assert.equal((await reconcileOperation(p.root, 'op-1')).state, 'intent-pending');
  const aborted = await abortPendingCommit(p.root, 'op-1');
  assert.equal(aborted.state, 'aborted');
});

/* ── divergence, ledger corruption, untracked changes ────────────────────── */

test('main diverged from both base and after: reconcile-required, film is never overwritten', async () => {
  const p = project();
  const res = runChild(p.root, baseRequest(p), { OPENFILM_FAILPOINT: 'after-intent-fsync' });
  assert.equal(res.status, FAILPOINT_EXIT_CODE, res.stderr);
  const foreign = filmHtml({ ...BASE_FILM, stage: { w: 1440, h: 1080 } });
  writeFileSync(join(p.root, 'film.html'), foreign);

  const rec = await reconcileOperation(p.root, 'op-1');
  assert.equal(rec.state, 'reconcile-required');
  assert.equal(rec.reason, 'main-diverged');
  assert.equal(rec.mainAtBase, false);
  assert.equal(rec.mainAtAfter, false);
  assert.equal(filmText(p.root), foreign);
  assert.equal(ledgerRaw(p.root), '');
  const state = await readJsonFile(join(operationDir(p.root, 'op-1'), 'state.json'));
  assert.equal(state.state, 'reconcile-required');
  assert.equal(state.reason, 'main-diverged');

  const complete = await completePendingCommit(p.root, 'op-1');
  assert.equal(complete.state, 'reconcile-required');
  assert.equal(filmText(p.root), foreign);
  assert.equal(ledgerRaw(p.root), '');
  await expectErr(abortPendingCommit(p.root, 'op-1'), 'reconcile-required', 1);
  assert.equal(filmText(p.root), foreign);
  assert.equal((await operationStatus(p.root, 'op-1')).state, 'reconcile-required');
  /* the next commit with the same opId stays blocked pending reconciliation */
  await expectErr(commitFilm(p.root, baseRequest(p, { baseHash: filmHashOf(foreign) })), 'reconcile-required', 1);
  assert.equal(filmText(p.root), foreign);
});

test('corrupted ledger tail: readOpsLedger reports it, raw log is never modified, commit/reconcile refuse with reconcile-required', async () => {
  const p = project();
  await commitFilm(p.root, baseRequest(p));
  const goodRaw = ledgerRaw(p.root);
  const corruptRaw = `${goodRaw}{"schema":"openfilm.op-event/1","opId":"half-writ`;
  writeFileSync(join(p.root, '.film/ops.jsonl'), corruptRaw);

  const ledger = await readOpsLedger(p.root);
  assert.equal(ledger.events.length, 1);
  assert.equal(ledger.corrupted.line, 2);
  assert.equal(ledger.corrupted.reason, 'invalid-json');
  assert.equal(ledger.raw, corruptRaw);

  await expectErr(commitFilm(p.root, baseRequest(p, { opId: 'op-2' })), 'reconcile-required', 1);
  assert.equal(readFileSync(join(p.root, '.film/ops.jsonl'), 'utf8'), corruptRaw);

  const rec = await reconcileOperation(p.root, 'op-2');
  assert.equal(rec.state, 'reconcile-required');
  assert.equal(rec.reason, 'ledger-corrupt');
  assert.equal(rec.corrupted.line, 2);
  assert.equal(readFileSync(join(p.root, '.film/ops.jsonl'), 'utf8'), corruptRaw);
  assert.equal((await operationStatus(p.root, 'op-2')).state, 'reconcile-required');
  const all = await reconcileAll(p.root);
  assert.equal(all.ok, false);
  assert.ok(all.reconcileRequired.some((r) => r.reason === 'ledger-corrupt'));
  assert.equal(readFileSync(join(p.root, '.film/ops.jsonl'), 'utf8'), corruptRaw);
});

test('conflicting duplicate opId events in the ledger are detected as corruption and preserved', async () => {
  const p = project();
  await commitFilm(p.root, baseRequest(p));
  const line1 = ledgerLines(p.root)[0];
  const raw = `${JSON.stringify(line1)}\n${JSON.stringify({ ...line1, ops: VOL_UP, afterHash: '0'.repeat(64), filmHash: '0'.repeat(64) })}\n`;
  writeFileSync(join(p.root, '.film/ops.jsonl'), raw);
  const ledger = await readOpsLedger(p.root);
  assert.equal(ledger.corrupted.reason, 'duplicate-opid');
  assert.equal(ledger.corrupted.opId, 'op-1');
  const rec = await reconcileOperation(p.root, 'op-1');
  assert.equal(rec.state, 'reconcile-required');
  assert.equal(rec.reason, 'ledger-corrupt');
  assert.equal(readFileSync(join(p.root, '.film/ops.jsonl'), 'utf8'), raw);
});

test('untracked film change is detected against the latest ledger filmHash or an explicit expected hash', async () => {
  const p = project();
  const receipt = await commitFilm(p.root, baseRequest(p));
  const ok = await detectUntrackedChange(p.root);
  assert.equal(ok.state, 'ok');
  assert.equal(ok.untracked, false);
  assert.equal(ok.expected, receipt.filmHash);

  const foreign = filmHtml({ ...BASE_FILM, stage: { w: 640, h: 360 } });
  writeFileSync(join(p.root, 'film.html'), foreign);
  const bad = await detectUntrackedChange(p.root);
  assert.equal(bad.state, 'reconcile-required');
  assert.equal(bad.reason, 'untracked-change');
  assert.equal(bad.untracked, true);
  assert.equal(bad.expected, receipt.filmHash);
  assert.equal(bad.actual, filmHashOf(foreign));

  const all = await reconcileAll(p.root);
  assert.equal(all.ok, false);
  assert.ok(all.reconcileRequired.some((r) => r.reason === 'untracked-change'));

  /* explicit expected hash: stale expectation is an untracked change, current hash is fine */
  const stale = await detectUntrackedChange(p.root, receipt.filmHash);
  assert.equal(stale.untracked, true);
  const fresh = await detectUntrackedChange(p.root, filmHashOf(foreign));
  assert.equal(fresh.untracked, false);
});

test('reconcile for an absent operation is absent only when the film matches the ledger baseline', async () => {
  const p = project();
  const absent = await reconcileOperation(p.root, 'never-ran');
  assert.equal(absent.state, 'absent');
  assert.equal((await operationStatus(p.root, 'never-ran')).state, 'absent');

  /* with a ledger baseline and a changed film, an unknown opId sees the untracked change */
  await commitFilm(p.root, baseRequest(p));
  writeFileSync(join(p.root, 'film.html'), filmHtml({ ...BASE_FILM, stage: { w: 100, h: 100 } }));
  const rec = await reconcileOperation(p.root, 'never-ran');
  assert.equal(rec.state, 'reconcile-required');
  assert.equal(rec.reason, 'untracked-change');
});

test('a receipt without a ledger event or intent is reconcile-required, never trusted', async () => {
  const p = project();
  await commitFilm(p.root, baseRequest(p));
  const committedBytes = filmText(p.root);
  writeFileSync(join(p.root, '.film/ops.jsonl'), '');
  rmSync(join(operationDir(p.root, 'op-1'), 'intent.json'));
  const rec = await reconcileOperation(p.root, 'op-1');
  assert.equal(rec.state, 'reconcile-required');
  assert.equal(rec.reason, 'receipt-without-ledger');
  assert.equal(filmText(p.root), committedBytes);
  assert.equal(ledgerRaw(p.root), '');
  const st = await operationStatus(p.root, 'op-1');
  assert.equal(st.state, 'reconcile-required');
});

/* ── undo ────────────────────────────────────────────────────────────────── */

test('undoFilm commits a new ledger event, restores the film, keeps the original, and replays by undo opId', async () => {
  assert.equal(undo, undoFilm);
  const p = project();
  const original = await commitFilm(p.root, baseRequest(p));
  const afterOriginal = filmText(p.root);
  const inverse = original.inverse;
  assert.ok(Array.isArray(inverse) && inverse.length > 0);

  const undoReq = {
    opId: 'undo:op-1',
    undoOf: 'op-1',
    baseHash: original.filmHash,
    actor: { kind: 'user', id: 'me' },
    inverse,
  };
  assert.equal(opDirName('undo:op-1'), 'undo%3Aop-1');
  const undone = await undoFilm(p.root, undoReq);
  assert.equal(undone.kind, 'undo');
  assert.equal(undone.opId, 'undo:op-1');
  assert.equal(undone.undoOf, 'op-1');
  assert.equal(undone.baseHash, original.filmHash);
  assert.equal(undone.filmHash, p.hash);
  assert.equal(undone.receiptKind, undefined);
  assert.equal(filmText(p.root), p.text);
  assert.equal(filmText(p.root) !== afterOriginal, true);

  const lines = ledgerLines(p.root);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].kind, 'commit');
  assert.equal(lines[0].opId, 'op-1');
  assert.equal(lines[1].kind, 'undo');
  assert.equal(lines[1].opId, 'undo:op-1');
  assert.equal(lines[1].undoOf, 'op-1');
  assert.equal(lines[1].baseHash, original.filmHash);
  assert.equal(lines[1].filmHash, p.hash);
  assert.deepEqual(lines[1].ops, inverse);
  assert.ok(existsSync(join(operationDir(p.root, 'undo:op-1'), 'receipt.json')));
  assert.ok(existsSync(join(operationDir(p.root, 'op-1'), 'intent.json')), 'original operation evidence remains');

  const mapping = await undoReceipt(p.root, 'undo:op-1');
  assert.equal(mapping.schema, 'openfilm.undo-receipt/1');
  assert.equal(mapping.undoOf, 'op-1');
  assert.equal(mapping.originalOpId, 'op-1');
  assert.equal(mapping.beforeHash, original.filmHash);
  assert.equal(mapping.afterHash, p.hash);
  assert.equal(mapping.originalReceipt.opId, 'op-1');
  assert.equal(await undoReceipt(p.root, 'op-1'), null);
  const fromObject = await undoReceipt(p.root, undone);
  assert.equal(fromObject.undoOf, 'op-1');

  /* replaying the same undo opId + request returns the original result and does not touch film/ledger */
  const raw = ledgerRaw(p.root);
  const replay = await undoFilm(p.root, undoReq);
  assert.equal(replay.replayed, true);
  assert.equal(replay.filmHash, p.hash);
  assert.equal(ledgerRaw(p.root), raw);
  assert.equal(filmText(p.root), p.text);

  /* the opId is single-use for a different inverse */
  await expectErr(undoFilm(p.root, { ...undoReq, inverse: VOL_UP }), 'opid-reused', 2);
  assert.equal((await operationStatus(p.root, 'undo:op-1')).state, 'undo');
});

test('undoFilm requires undoOf and ops/inverse; kind undo-of normalizes to undo', async () => {
  const p = project();
  await expectErr(undoFilm(p.root, { opId: 'u1', baseHash: p.hash, ops: VOL_DOWN }), 'invalid-request', 2);
  await expectErr(undoFilm(p.root, { opId: 'u1', undoOf: 'op-1', baseHash: p.hash }), 'invalid-ops', 2);

  const original = await commitFilm(p.root, baseRequest(p));
  const undone = await commitFilm(p.root, {
    opId: 'u2', kind: 'undo-of', undoOf: 'op-1', baseHash: original.filmHash, ops: original.inverse, actor: { kind: 'user', id: 'me' },
  });
  assert.equal(undone.kind, 'undo');
  assert.equal(filmText(p.root), p.text);
  assert.equal(ledgerLines(p.root).at(-1).undoOf, 'op-1');
});

/* ── cross-process lock via commitFilm ───────────────────────────────────── */

test('two processes committing different opIds from the same base: exactly one wins, the other is base-stale', async () => {
  const p = project();
  const childScript = `
import { commitFilm } from ${JSON.stringify(COMMIT_URL)};
const [root, json] = process.argv.slice(1);
try {
  const receipt = await commitFilm(root, JSON.parse(json));
  console.log(JSON.stringify({ ok: true, opId: receipt.opId, filmHash: receipt.filmHash }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, code: e.code, exitCode: e.exitCode }));
  process.exit(typeof e.exitCode === 'number' ? e.exitCode : 1);
}
`;
  const { spawn } = await import('node:child_process');
  const launch = (req) => new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, p.root, JSON.stringify(req)], { env: { ...process.env, OPENFILM_FAILPOINT: '' } });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', (code) => {
      let parsed = null;
      try { parsed = JSON.parse(out.trim().split(/\r?\n/).pop()); } catch {}
      resolve({ code, out, parsed });
    });
  });
  const [a, b] = await Promise.all([
    launch(baseRequest(p, { opId: 'race-a', ops: VOL_DOWN })),
    launch(baseRequest(p, { opId: 'race-b', ops: VOL_UP })),
  ]);
  const results = [a, b];
  const okOnes = results.filter((r) => r.parsed?.ok);
  const losers = results.filter((r) => !r.parsed?.ok);
  assert.equal(okOnes.length, 1, JSON.stringify(results.map((r) => r.parsed)));
  assert.equal(losers.length, 1);
  assert.equal(losers[0].parsed.code, 'base-stale');
  assert.equal(losers[0].code, 3);
  assert.equal(ledgerLines(p.root).length, 1);
  assert.equal(ledgerLines(p.root)[0].opId, okOnes[0].parsed.opId);
  assert.equal(filmNow(p.root), okOnes[0].parsed.filmHash);
  assert.equal(existsSync(join(p.root, '.film/film.lock')), false);
});

test('two processes committing the same opId and request: both succeed, one replayed, one ledger line', async () => {
  const p = project();
  const childScript = `
import { commitFilm } from ${JSON.stringify(COMMIT_URL)};
const [root, json] = process.argv.slice(1);
try {
  const receipt = await commitFilm(root, JSON.parse(json));
  console.log(JSON.stringify({ ok: true, replayed: receipt.replayed, filmHash: receipt.filmHash }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, code: e.code, exitCode: e.exitCode }));
  process.exit(typeof e.exitCode === 'number' ? e.exitCode : 1);
}
`;
  const { spawn } = await import('node:child_process');
  const launch = () => new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, p.root, JSON.stringify(baseRequest(p))], { env: { ...process.env, OPENFILM_FAILPOINT: '' } });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', (code) => {
      let parsed = null;
      try { parsed = JSON.parse(out.trim().split(/\r?\n/).pop()); } catch {}
      resolve({ code, out, parsed });
    });
  });
  const [a, b] = await Promise.all([launch(), launch()]);
  for (const r of [a, b]) assert.equal(r.parsed?.ok, true, JSON.stringify(r.out));
  assert.equal([a, b].filter((r) => r.parsed.replayed === false).length, 1, JSON.stringify([a.parsed, b.parsed]));
  assert.equal([a, b].filter((r) => r.parsed.replayed === true).length, 1);
  assert.equal(ledgerLines(p.root).length, 1);
  assert.equal(filmNow(p.root), a.parsed.filmHash);
  assert.equal(a.parsed.filmHash, b.parsed.filmHash);
});

/* ── misc ────────────────────────────────────────────────────────────────── */

test('validateOpId and operationDir keep ids inside the operations directory', () => {
  assert.equal(validateOpId('op-1'), 'op-1');
  assert.equal(opDirName('undo:op-1'), 'undo%3Aop-1');
  const dir = operationDir('C:/proj', 'undo:op-1');
  assert.equal(dir, join('C:/proj', '.film/auto-edit/operations', 'undo%3Aop-1'));
  assert.throws(() => validateOpId('..'), (e) => e.code === 'invalid-opid' && e.exitCode === 2);
  assert.throws(() => operationDir('C:/proj', '../../etc'), (e) => e.code === 'invalid-opid');
});

test('reconcileAll reports a clean project and lists pending operations', async () => {
  const p = project();
  const empty = await reconcileAll(p.root);
  assert.equal(empty.ok, true);
  assert.equal(empty.results.length, 0);
  assert.equal(empty.untracked, undefined);

  const res = runChild(p.root, baseRequest(p), { OPENFILM_FAILPOINT: 'after-intent-fsync' });
  assert.equal(res.status, FAILPOINT_EXIT_CODE, res.stderr);
  const report = await reconcileAll(p.root);
  assert.equal(report.ok, true);
  assert.equal(report.results.length, 1);
  assert.equal(report.results[0].state, 'intent-pending');
  assert.equal(report.currentHash, p.hash);
  assert.equal((await reconcile(p.root, { opId: 'op-1' })).state, 'intent-pending');
});


/* ── T17 durability matrix ───────────────────────────────────────────────── */

test('T17 writeAtomic and appendLineDurable are all-or-nothing under injected fs failures', async () => {
  const fsp = await import('node:fs/promises');
  const dir = mkdtempSync(join(tmpdir(), 'of-durability-'));
  try {
    const target = join(dir, 'target.txt');
    await fsp.writeFile(target, 'old');
    const tmpLeftovers = async () => (await fsp.readdir(dir)).filter((n) => n.endsWith('.tmp'));

    for (const stage of ['write', 'sync', 'rename']) {
      let calls = 0;
      const io = {};
      if (stage === 'write' || stage === 'sync') {
        io.open = async (...args) => {
          const h = await fsp.open(...args);
          if (args[1] === 'wx') {
            calls += 1;
            return {
              writeFile: async (data) => {
                if (stage === 'write') { await h.writeFile('partial'); throw new Error('injected-write'); }
                return h.writeFile(data);
              },
              sync: async () => {
                if (stage === 'sync') throw new Error('injected-sync');
                return h.sync();
              },
              close: () => h.close(),
            };
          }
          return h;
        };
      } else {
        io.rename = async () => { throw new Error('injected-rename'); };
      }
      await assert.rejects(() => writeAtomic(target, 'new', { io }), /injected-/);
      assert.equal(await fsp.readFile(target, 'utf8'), 'old', `old file preserved on ${stage} failure`);
      assert.deepEqual(await tmpLeftovers(), [], `no temp file left on ${stage} failure`);
      assert.ok(calls <= 1);
    }

    /* fsync:false still writes atomically but reports best-effort */
    const fast = await writeAtomic(target, 'new-fast', { fsync: false });
    assert.equal(fast.durability, 'best-effort');
    assert.equal(await fsp.readFile(target, 'utf8'), 'new-fast');
    assert.deepEqual(await tmpLeftovers(), []);

    /* append failures never leave a partial line and roll back to the previous bytes */
    const log = join(dir, 'ops.jsonl');
    await fsp.writeFile(log, '{"n":1}\n');
    for (const stage of ['write', 'sync']) {
      const io = {
        open: async (...args) => {
          const h = await fsp.open(...args);
          return {
            stat: () => h.stat(),
            writeFile: async (data) => {
              if (stage === 'write') { await h.writeFile('{"n":'); throw new Error('injected-append-write'); }
              return h.writeFile(data);
            },
            sync: async () => {
              if (stage === 'sync') throw new Error('injected-append-sync');
              return h.sync();
            },
            truncate: (n) => h.truncate(n),
            close: () => h.close(),
          };
        },
      };
      await assert.rejects(() => appendLineDurable(log, '{"n":2}', { io }), /injected-append-/);
      assert.equal(await fsp.readFile(log, 'utf8'), '{"n":1}\n', `previous ledger preserved on ${stage} failure`);
    }
    const fresh = join(dir, 'fresh.jsonl');
    const ioFresh = {
      open: async (...args) => {
        const h = await fsp.open(...args);
        return {
          stat: () => h.stat(),
          writeFile: async () => { throw new Error('injected-fresh-write'); },
          sync: () => h.sync(),
          truncate: (n) => h.truncate(n),
          close: () => h.close(),
        };
      },
    };
    await assert.rejects(() => appendLineDurable(fresh, 'x', { io: ioFresh }), /injected-fresh/);
    assert.equal(existsSync(fresh), false, 'failed first append removes the new file');

    const bestEffort = await appendLineDurable(log, '{"n":2}', { fsync: false });
    assert.equal(bestEffort.durability, 'best-effort');
    assert.equal(await fsp.readFile(log, 'utf8'), '{"n":1}\n{"n":2}\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T17 commitFilm marks best-effort and fsync durability truthfully in receipts and replays', async () => {
  const p1 = project();
  const noFsyncReceipt = await commitFilm(p1.root, baseRequest(p1, { fsync: false }));
  assert.equal(noFsyncReceipt.durability, 'best-effort');
  assert.equal(noFsyncReceipt.managed, false);
  const warn = noFsyncReceipt.warnings.find((w) => w.code === 'durability-best-effort');
  assert.ok(warn);
  assert.equal(warn.durability, 'best-effort');
  assert.equal(ledgerLines(p1.root)[0].durability, 'best-effort');

  const p2 = project();
  const noFsyncAlias = await commitFilm(p2.root, baseRequest(p2, { noFsync: true }));
  assert.equal(noFsyncAlias.durability, 'best-effort');
  assert.equal(noFsyncAlias.managed, false);
  assert.equal(ledgerLines(p2.root)[0].durability, 'best-effort');

  const p3 = project();
  const capability = await durabilityInfo(p3.root);
  const forced = await commitFilm(p3.root, baseRequest(p3));
  assert.equal(forced.durability, capability.durability);
  assert.equal(forced.managed, forced.durability === 'synced');
  if (forced.durability === 'synced') {
    assert.deepEqual(forced.warnings, []);
  } else {
    assert.equal(forced.warnings.find((w) => w.code === 'durability-best-effort')?.durability, 'best-effort');
  }
  const replayed = await commitFilm(p3.root, baseRequest(p3));
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.durability, forced.durability);
});

test('T17 reconcile tolerates legacy events and receipts missing durability', async () => {
  const p = project();
  const receipt = await commitFilm(p.root, baseRequest(p), );
  const ledgerPath = join(p.root, '.film/ops.jsonl');
  const events = ledgerLines(p.root).map((ev) => { const { durability, ...legacy } = ev; return legacy; });
  writeFileSync(ledgerPath, events.map((ev) => JSON.stringify(ev)).join('\n') + '\n');
  const receiptPath = join(operationDir(p.root, 'op-1'), 'receipt.json');
  const stored = JSON.parse(readFileSync(receiptPath, 'utf8'));
  delete stored.durability;
  delete stored.managed;
  delete stored.warnings;
  writeFileSync(receiptPath, JSON.stringify(stored, null, 2) + '\n');

  const reconciled = await reconcileOperation(p.root, 'op-1');
  assert.equal(reconciled.state, 'committed');
  assert.equal(reconciled.receipt.durability, 'best-effort');
  assert.equal(reconciled.receipt.managed, false);
  assert.equal(reconciled.receipt.warnings.find((w) => w.code === 'durability-best-effort')?.durability, 'best-effort');

  rmSync(receiptPath);
  const rebuilt = await reconcileOperation(p.root, 'op-1');
  assert.equal(rebuilt.state, 'receipt-rebuilt');
  assert.equal(rebuilt.receipt.durability, 'best-effort');
  assert.equal(rebuilt.receipt.filmHash, receipt.filmHash);
});
