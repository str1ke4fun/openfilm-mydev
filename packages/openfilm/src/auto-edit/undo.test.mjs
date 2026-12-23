import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filmHtml, readFilmFile } from '../film-doc.mjs';
import { AutoEditError, filmHashOf, filmRevOf } from './core.mjs';
import { readOpsLedger, operationDir } from './commit.mjs';
import { runOpsWrite, runUndo, undoOperation } from '../../plugins/edit/apply.mjs';
import { undoCommitted } from './trials.mjs';
import { createTask, TASK_INPUT_SCHEMA } from './tasks.mjs';

const sampleValue = {
  stage: { w: 1920, h: 1080 },
  tracks: [
    { clips: [
      { id: 'face', src: 'assets/talk.mp4', time: [2, 10.73], volume: 0 },
      { id: 'door', src: 'assets/door.mp4', at: 8.73, time: [12, 15.27], volume: 0 },
    ] },
    { clips: [{ id: 'a2', src: 'assets/talk.mp4', sound: true, time: [2, 14] }] },
    { clips: [], captions: { src: 'captions/zh.vtt' } },
  ],
};
const BASE_HTML = filmHtml(sampleValue, '');
const BASE_HASH = filmHashOf(BASE_HTML);

const HOST = async (req) => ({ allowed: true, mode: req.mode, actor: req.actor, reasons: ['host-allowed'] });
const MOVE_FACE = [{ op: 'move', clip: 'face', at: 1 }];
const INSERT_CLIP = [{ op: 'insert', clip: { id: 'newclip', src: 'assets/talk.mp4', at: 1, time: [2, 4] } }];

async function project(value = sampleValue) {
  const root = await mkdtemp(join(tmpdir(), 'openfilm-undo-'));
  await mkdir(join(root, 'assets'), { recursive: true });
  await mkdir(join(root, 'captions'), { recursive: true });
  await mkdir(join(root, '.film'), { recursive: true });
  await writeFile(join(root, 'film.html'), filmHtml(value, ''));
  await writeFile(join(root, 'assets', 'talk.mp4'), 'talk');
  await writeFile(join(root, 'assets', 'door.mp4'), 'door');
  await writeFile(join(root, 'captions', 'zh.vtt'), 'WEBVTT\n');
  return root;
}

async function filmOf(root) {
  const text = await readFile(join(root, 'film.html'), 'utf8');
  const hash = filmHashOf(text);
  return { text, value: readFilmFile(text).value, hash, rev: filmRevOf(hash) };
}

function validPlan(preserve, { approved = true, baseRev = BASE_HASH } = {}) {
  return {
    schema: 'openfilm.plan/0', revision: 1, status: approved ? 'approved' : 'draft',
    createdAt: '2026-12-17T00:00:00.000Z', updatedAt: '2026-12-17T00:00:00.000Z',
    goal: 'Keep the voice', baseRev, preserve,
    decisions: approved ? [{ questionId: null, answer: 'approve', via: 'host', at: '2026-12-17T00:00:00.000Z', decidedBy: 'person' }] : [],
  };
}

async function writePlan(root, preserve, opts = {}) {
  await writeFile(join(root, '.film', 'plan.json'), JSON.stringify(validPlan(preserve, opts), null, 2));
}

function countingHost() {
  const state = { calls: 0 };
  const authorize = async (req) => { state.calls += 1; return { allowed: true, mode: req.mode, actor: req.actor, reasons: ['host-allowed'] }; };
  return { state, authorize, io: { authorize } };
}

test('runUndo: real undo asks the host once; replay of the same newOpId never asks the host', async () => {
  const root = await project();
  try {
    await runOpsWrite(root, { opId: 'op_move', ops: MOVE_FACE, requestedBaseHash: BASE_HASH, io: { authorize: HOST } });
    const moved = await filmOf(root);
    assert.notEqual(moved.hash, BASE_HASH);

    const host = countingHost();
    const undone = await runUndo(root, { targetOpId: 'op_move', io: host.io });
    assert.equal(host.state.calls, 1);
    assert.equal(undone.ok, true);
    assert.equal(undone.kind, 'undo');
    assert.equal(undone.undoOf, 'op_move');
    assert.equal(undone.opId, 'undo:op_move');
    assert.equal(undone.replayed, false);
    assert.equal((await filmOf(root)).hash, BASE_HASH);
    assert.equal((await readOpsLedger(root)).events.length, 2);

    /* replay with a counting host: no host call, no extra ledger event */
    const replay = await runUndo(root, { targetOpId: 'op_move', io: host.io });
    assert.equal(host.state.calls, 1);
    assert.equal(replay.replayed, true);
    assert.equal(replay.opId, 'undo:op_move');
    assert.equal(replay.undoOf, 'op_move');
    assert.equal((await readOpsLedger(root)).events.length, 2);
    assert.equal((await filmOf(root)).hash, BASE_HASH);

    /* replay works without any host at all (offline CLI replay) */
    const offline = await runUndo(root, { targetOpId: 'op_move' });
    assert.equal(offline.replayed, true);
    assert.equal(offline.kind, 'undo');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('runUndo destructive undo needs --confirm in copilot and succeeds with the token', async () => {
  const root = await project();
  try {
    await runOpsWrite(root, { opId: 'op_ins', ops: INSERT_CLIP, requestedBaseHash: BASE_HASH, io: { authorize: HOST } });
    const inserted = await filmOf(root);
    assert.ok(inserted.value.tracks.some((t) => t.clips.some((c) => c.id === 'newclip')));
    const host = countingHost();

    let token = null;
    await assert.rejects(() => runUndo(root, { targetOpId: 'op_ins', io: host.io }), (err) => {
      assert.equal(err.code, 'needs-confirm');
      assert.equal(err.exitCode, 4);
      assert.equal(err.where, '--confirm');
      assert.equal(err.data.code, 'needs-confirm');
      token = err.data.confirm.token;
      assert.ok(token);
      assert.equal(err.data.confirm.baseHash, inserted.hash);
      return true;
    });
    assert.equal(host.state.calls, 1);
    assert.equal((await filmOf(root)).hash, inserted.hash);
    assert.equal((await readOpsLedger(root)).events.length, 1);

    const done = await runUndo(root, { targetOpId: 'op_ins', confirm: token, io: host.io });
    assert.equal(host.state.calls, 2);
    assert.equal(done.ok, true);
    assert.equal(done.kind, 'undo');
    assert.equal(done.undoOf, 'op_ins');
    assert.equal((await filmOf(root)).hash, BASE_HASH);
    assert.equal((await readOpsLedger(root)).events.length, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('undoCommitted: destructive confirm, single host decision, replay without host and no double ledger', async () => {
  const root = await project();
  try {
    await runOpsWrite(root, { opId: 'op_ins', ops: INSERT_CLIP, requestedBaseHash: BASE_HASH, io: { authorize: HOST } });
    const inserted = await filmOf(root);
    const host = countingHost();

    let token = null;
    await assert.rejects(() => undoCommitted(root, { undoOf: 'op_ins', opId: 'undo:op_ins', io: host.io }), (err) => {
      assert.equal(err.code, 'needs-confirm');
      assert.equal(err.exitCode, 4);
      token = err.data.confirm.token;
      assert.ok(token);
      return true;
    });
    assert.equal(host.state.calls, 1);
    assert.equal((await filmOf(root)).hash, inserted.hash);
    assert.equal((await readOpsLedger(root)).events.length, 1);

    const undone = await undoCommitted(root, { undoOf: 'op_ins', opId: 'undo:op_ins', confirm: token, io: host.io });
    assert.equal(host.state.calls, 2);
    assert.equal(undone.kind, 'undo');
    assert.equal(undone.opId, 'undo:op_ins');
    assert.equal(undone.undoOf, 'op_ins');
    assert.equal(undone.state, 'undone');
    assert.ok(Array.isArray(undone.skipped));
    assert.equal(undone.replayed, false);
    assert.equal((await filmOf(root)).hash, BASE_HASH);
    assert.equal((await readOpsLedger(root)).events.length, 2);

    /* idempotent retry: same newOpId returns the original receipt, no host decision, no extra ledger event */
    const replay = await undoCommitted(root, { undoOf: 'op_ins', opId: 'undo:op_ins', io: host.io });
    assert.equal(host.state.calls, 2);
    assert.equal(replay.replayed, true);
    assert.equal(replay.opId, 'undo:op_ins');
    assert.equal(replay.undoOf, 'op_ins');
    assert.equal(replay.state, 'undone');
    assert.equal(replay.afterHash, undone.afterHash);
    assert.equal((await readOpsLedger(root)).events.length, 2);
    assert.equal((await filmOf(root)).hash, BASE_HASH);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('undoCommitted autopilot destructive undo over budget fails with over-budget before writing', async () => {
  const root = await project();
  try {
    await runOpsWrite(root, { opId: 'op_ins', ops: INSERT_CLIP, requestedBaseHash: BASE_HASH, io: { authorize: HOST } });
    const inserted = await filmOf(root);
    await writeFile(join(root, '.film', 'settings.json'), JSON.stringify({
      autonomy: { mode: 'autopilot', budget: { maxDestructiveOps: 0 } },
    }, null, 2));
    const host = countingHost();
    await assert.rejects(() => undoCommitted(root, { undoOf: 'op_ins', opId: 'undo:op_ins', io: host.io }), (err) => {
      assert.equal(err.code, 'over-budget');
      assert.equal(err.exitCode, 4);
      assert.equal(err.where, 'budget.maxDestructiveOps');
      assert.equal(err.data.code, 'over-budget');
      assert.equal(err.data.quota, 0);
      assert.equal(err.data.needed, 1);
      return true;
    });
    assert.equal(host.state.calls, 1);
    assert.equal((await filmOf(root)).hash, inserted.hash);
    assert.equal((await readOpsLedger(root)).events.length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('undoCommitted: preserve hit and locked-track violation fail closed before host authorization', async () => {
  /* preserve violation: undo of an insert removes a clip the approved plan preserves */
  const root = await project();
  try {
    await runOpsWrite(root, { opId: 'op_insert_new', ops: INSERT_CLIP, requestedBaseHash: BASE_HASH, io: { authorize: HOST } });
    const afterInsert = await filmOf(root);
    await writePlan(root, [{ clipId: 'newclip', sourceRange: [2, 4] }], { baseRev: afterInsert.hash });
    const host = countingHost();
    await assert.rejects(() => undoCommitted(root, { undoOf: 'op_insert_new', io: host.io }), (err) => {
      assert.equal(err.code, 'preserve-hit');
      assert.equal(err.exitCode, 4);
      assert.equal(err.where, 'preserve');
      assert.equal(err.data.code, 'preserve-hit');
      assert.equal(err.data.preserveHits[0].clipId, 'newclip');
      assert.equal(err.data.preserveHits[0].reason, 'removed');
      return true;
    });
    assert.equal(host.state.calls, 0);
    assert.equal((await filmOf(root)).hash, afterInsert.hash);
    assert.equal((await readOpsLedger(root)).events.length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }

  /* locked-track violation: lock the track after committing a move, then try to undo the move */
  const lockedRoot = await project();
  try {
    await runOpsWrite(lockedRoot, { opId: 'op_move_then_lock', ops: MOVE_FACE, requestedBaseHash: BASE_HASH, io: { authorize: HOST } });
    const moved = await filmOf(lockedRoot);
    await runOpsWrite(lockedRoot, {
      opId: 'op_lock_after', ops: [{ op: 'track', track: 0, field: 'locked', value: true }],
      requestedBaseHash: moved.hash, io: { authorize: HOST },
    });
    const lockedFilm = await filmOf(lockedRoot);
    const host = countingHost();
    await assert.rejects(() => undoCommitted(lockedRoot, { undoOf: 'op_move_then_lock', io: host.io }), (err) => {
      assert.equal(err.code, 'locked-track');
      assert.equal(err.exitCode, 1);
      assert.equal(err.where, 'tracks');
      assert.equal(err.data.track, 1);
      assert.equal(err.data.trackIndex, 0);
      assert.ok(err.data.violations.some((v) => v.trackIndex === 0));
      return true;
    });
    assert.equal(host.state.calls, 0);
    assert.equal((await filmOf(lockedRoot)).hash, lockedFilm.hash);
    assert.equal((await readOpsLedger(lockedRoot)).events.length, 2);
  } finally { await rm(lockedRoot, { recursive: true, force: true }); }
});

test('undoCommitted projection verification runs even with skipped fields (pass and forced mismatch)', async () => {
  const root = await project();
  try {
    const targetOps = [{ op: 'props', edits: [{ clip: 'a2', prop: 'at', value: 1 }, { clip: 'a2', prop: 'volume', value: 0.5 }] }];
    await runOpsWrite(root, { opId: 'op_target', ops: targetOps, requestedBaseHash: BASE_HASH, io: { authorize: HOST } });
    const changed = await filmOf(root);
    await runOpsWrite(root, {
      opId: 'op_revert_volume', ops: [{ op: 'props', edits: [{ clip: 'a2', prop: 'volume', value: null }] }],
      requestedBaseHash: changed.hash, io: { authorize: HOST },
    });
    const host = countingHost();
    const undone = await undoCommitted(root, { undoOf: 'op_target', opId: 'undo:op_target', io: host.io });
    assert.equal(host.state.calls, 1);
    assert.equal(undone.replayed, false);
    assert.equal(undone.state, 'undone');
    assert.ok(undone.skipped.some((s) => s.clipId === 'a2' && s.field === 'volume' && s.reason === 'already-before'));
    const restored = await filmOf(root);
    const a2 = restored.value.tracks[1].clips.find((c) => c.id === 'a2');
    assert.equal(Number(a2.at) || 0, 0);
    assert.equal(a2.volume, undefined);
    assert.equal((await readOpsLedger(root)).events.length, 3);

    /* replay does not call the host again */
    const replay = await undoCommitted(root, { undoOf: 'op_target', opId: 'undo:op_target', io: host.io });
    assert.equal(host.state.calls, 1);
    assert.equal(replay.replayed, true);
    assert.equal((await readOpsLedger(root)).events.length, 3);
  } finally { await rm(root, { recursive: true, force: true }); }

  /* forced mismatch: tampered target evidence restores a wrong raw value; verification must fail closed */
  const badRoot = await project();
  try {
    const targetOps = [{ op: 'props', edits: [{ clip: 'a2', prop: 'at', value: 1 }, { clip: 'a2', prop: 'volume', value: 0.5 }] }];
    await runOpsWrite(badRoot, { opId: 'op_target_bad', ops: targetOps, requestedBaseHash: BASE_HASH, io: { authorize: HOST } });
    const changed = await filmOf(badRoot);
    await runOpsWrite(badRoot, {
      opId: 'op_revert_volume_bad', ops: [{ op: 'props', edits: [{ clip: 'a2', prop: 'volume', value: null }] }],
      requestedBaseHash: changed.hash, io: { authorize: HOST },
    });
    const beforeFile = join(operationDir(badRoot, 'op_target_bad'), 'before.html');
    const beforeText = await readFile(beforeFile, 'utf8');
    assert.match(beforeText, /<audio id="a2" src=/);
    await writeFile(beforeFile, beforeText.replace('<audio id="a2" src=', '<audio id="a2" at="0" src='));
    const current = await filmOf(badRoot);
    const host = countingHost();
    await assert.rejects(() => undoCommitted(badRoot, { undoOf: 'op_target_bad', io: host.io }), (err) => {
      assert.equal(err.code, 'undo-blocked');
      assert.equal(err.exitCode, 4);
      assert.equal(err.where, 'undo');
      assert.equal(err.data.code, 'undo-blocked');
      assert.equal(err.data.blocked[0].reason, 'verification-failed');
      assert.ok(err.data.blocked.some((b) => b.reason === 'projection-mismatch'));
      return true;
    });
    assert.equal(host.state.calls, 0);
    assert.equal((await filmOf(badRoot)).hash, current.hash);
    assert.equal((await readOpsLedger(badRoot)).events.length, 2);
  } finally { await rm(badRoot, { recursive: true, force: true }); }
});

test('undoCommitted requires a host by default and keeps old-style closure authorize working without a second call', async () => {
  const root = await project();
  try {
    await runOpsWrite(root, { opId: 'op_move', ops: MOVE_FACE, requestedBaseHash: BASE_HASH, io: { authorize: HOST } });
    const moved = await filmOf(root);
    await assert.rejects(() => undoCommitted(root, { undoOf: 'op_move', opId: 'undo:op_move' }), (err) => {
      assert.equal(err.code, 'host-unavailable');
      assert.equal(err.exitCode, 1);
      assert.equal(err.where, 'host');
      assert.equal(err.data.code, 'host-unavailable');
      return true;
    });
    assert.equal((await filmOf(root)).hash, moved.hash);
    assert.equal((await readOpsLedger(root)).events.length, 1);

    /* old Studio style: precomputed decision plus an authorize closure; still exactly one invocation */
    let closureCalls = 0;
    const authorize = async () => { closureCalls += 1; return { allowed: true, trusted: true, mode: 'copilot', actor: { kind: 'user', id: 'person' } }; };
    const done = await undoCommitted(root, {
      undoOf: 'op_move', opId: 'undo:op_move', authorize,
      decision: { mode: 'copilot', via: 'host', decidedBy: 'person', reasons: ['confirmed'], budget: {} },
    });
    assert.equal(closureCalls, 1);
    assert.equal(done.state, 'undone');
    assert.equal(done.undoOf, 'op_move');
    assert.equal(done.replayed, false);
    assert.equal(done.decision.mode, 'copilot');
    assert.equal((await filmOf(root)).hash, BASE_HASH);
    assert.equal((await readOpsLedger(root)).events.length, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('undoOperation: alreadyBefore option, no-change error, opid-reused and base-stale before host', async () => {
  const root = await project();
  try {
    const volumeOps = [{ op: 'props', edits: [{ clip: 'a2', prop: 'volume', value: 0.5 }] }];
    await runOpsWrite(root, { opId: 'op_vol', ops: volumeOps, requestedBaseHash: BASE_HASH, io: { authorize: HOST } });
    const changed = await filmOf(root);
    const host = countingHost();

    /* strict base hash mismatch is rejected before planning and before asking the host */
    await assert.rejects(() => undoOperation(root, { targetOpId: 'op_vol', newOpId: 'undo:op_vol', baseHash: BASE_HASH, io: host.io }), (err) => {
      assert.equal(err.code, 'base-stale');
      assert.equal(err.exitCode, 3);
      return true;
    });
    assert.equal(host.state.calls, 0);
    assert.equal((await filmOf(root)).hash, changed.hash);

    /* reusing the target's opId as the new undo opId is opid-reused before host */
    await assert.rejects(() => undoOperation(root, { targetOpId: 'op_vol', newOpId: 'op_vol', io: host.io }), (err) => {
      assert.equal(err.code, 'opid-reused');
      assert.equal(err.exitCode, 2);
      assert.equal(err.where, 'opId');
      return true;
    });
    assert.equal(host.state.calls, 0);

    /* put the film back by hand so every field the target changed is already-before (empty plan) */
    await writeFile(join(root, 'film.html'), BASE_HTML);
    await assert.rejects(() => undoOperation(root, { targetOpId: 'op_vol', io: host.io }), (err) => {
      assert.equal(err.code, 'no-change');
      assert.equal(err.exitCode, 1);
      assert.equal(err.data.code, 'no-change');
      assert.ok(err.data.skipped.some((s) => s.clipId === 'a2' && s.field === 'volume' && s.reason === 'already-before'));
      return true;
    });
    assert.equal(host.state.calls, 0);

    const already = await undoOperation(root, { targetOpId: 'op_vol', newOpId: 'undo:op_vol', alreadyBefore: true, io: host.io });
    assert.equal(host.state.calls, 0);
    assert.equal(already.ok, true);
    assert.equal(already.alreadyBefore, true);
    assert.equal(already.state, 'already-before');
    assert.equal(already.undone, false);
    assert.equal(already.receipt, null);
    assert.equal(already.opId, 'undo:op_vol');
    assert.equal(already.targetOpId, 'op_vol');
    assert.equal(already.undoOf, 'op_vol');
    assert.ok(already.skipped.some((s) => s.clipId === 'a2' && s.field === 'volume' && s.reason === 'already-before'));
    assert.equal(existsSync(join(root, '.film', 'ops.jsonl')), true);
    assert.equal((await readOpsLedger(root)).events.length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('undoOperation returns one host decision for a real undo and rolls the receipt fields', async () => {
  const root = await project();
  try {
    await runOpsWrite(root, { opId: 'op_move', ops: MOVE_FACE, requestedBaseHash: BASE_HASH, io: { authorize: HOST } });
    const host = countingHost();
    const result = await undoOperation(root, {
      targetOpId: 'op_move', newOpId: 'undo:op_move', io: host.io, action: 'trial.undo', command: 'trial undo',
      taskId: null, candidateId: null, note: 'undo it', now: 123456,
    });
    assert.equal(host.state.calls, 1);
    assert.equal(result.ok, true);
    assert.equal(result.replayed, false);
    assert.equal(result.alreadyBefore, false);
    assert.equal(result.state, 'undone');
    assert.equal(result.opId, 'undo:op_move');
    assert.equal(result.undoOf, 'op_move');
    assert.equal(result.receipt.kind, 'undo');
    assert.equal(result.receipt.undoOf, 'op_move');
    assert.equal(result.receipt.note, 'undo it');
    assert.ok(Array.isArray(result.skipped));
    assert.ok(Array.isArray(result.warnings));
    assert.ok(Array.isArray(result.changed) && result.changed.length > 0);
    assert.ok(Array.isArray(result.destructive));
    assert.equal((await filmOf(root)).hash, BASE_HASH);
    assert.equal((await readOpsLedger(root)).events.length, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('undoOperation refuses caller taskId/candidateId that differ from the target operation and records the target identity', async () => {
  const root = await project();
  try {
    const taskSpec = (goal) => ({
      schema: TASK_INPUT_SCHEMA, originRef: 'turn-1', goal, scope: { axis: 'timeline', range: [0, 30] },
      requirements: [], preferences: [], deliverables: [{ kind: 'project' }],
    });
    const taskA = await createTask(root, taskSpec('Move face'), { now: 1 });
    const taskB = await createTask(root, taskSpec('Other task'), { now: 2 });
    await runOpsWrite(root, {
      opId: 'op_task_move', ops: MOVE_FACE, requestedBaseHash: BASE_HASH, io: { authorize: HOST },
      taskId: taskA.taskId, candidateId: 'cand_a',
    });
    const moved = await filmOf(root);
    const host = countingHost();

    /* a caller cannot swap in another task/candidate to pass the guard under a different scope */
    await assert.rejects(() => undoOperation(root, {
      targetOpId: 'op_task_move', taskId: taskB.taskId, io: host.io,
    }), (err) => {
      assert.equal(err.code, 'invalid-arguments');
      assert.equal(err.exitCode, 2);
      assert.equal(err.where, 'taskId');
      assert.equal(err.data.expectedTaskId, taskA.taskId);
      return true;
    });
    await assert.rejects(() => undoOperation(root, {
      targetOpId: 'op_task_move', taskId: taskA.taskId, candidateId: 'cand_b', io: host.io,
    }), (err) => {
      assert.equal(err.code, 'invalid-arguments');
      assert.equal(err.exitCode, 2);
      assert.equal(err.where, 'candidateId');
      assert.equal(err.data.expectedCandidateId, 'cand_a');
      return true;
    });
    assert.equal(host.state.calls, 0);
    assert.equal((await filmOf(root)).hash, moved.hash);

    const ok = await undoOperation(root, {
      targetOpId: 'op_task_move', newOpId: 'undo:op_task_move', taskId: taskA.taskId, candidateId: 'cand_a', io: host.io,
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.state, 'undone');
    assert.equal(host.state.calls, 1);
    const ledger = (await readOpsLedger(root)).events;
    const undoEvent = ledger.find((e) => e.opId === 'undo:op_task_move');
    assert.equal(undoEvent.kind, 'undo');
    assert.equal(undoEvent.taskId, taskA.taskId);
    assert.equal(undoEvent.candidateId, 'cand_a');
    assert.equal((await filmOf(root)).hash, BASE_HASH);

    /* an operation without a task cannot be undone under a claimed task */
    await runOpsWrite(root, { opId: 'op_plain', ops: MOVE_FACE, requestedBaseHash: BASE_HASH, io: { authorize: HOST } });
    await assert.rejects(() => undoOperation(root, {
      targetOpId: 'op_plain', taskId: taskA.taskId, io: host.io,
    }), (err) => {
      assert.equal(err.code, 'invalid-arguments');
      assert.equal(err.exitCode, 2);
      assert.equal(err.where, 'taskId');
      assert.equal(err.data.expectedTaskId, null);
      return true;
    });
    assert.equal(host.state.calls, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});
