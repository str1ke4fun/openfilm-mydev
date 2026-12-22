import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { filmHtml } from '../film-doc.mjs';
import { filmHashOf, filmRevOf } from './core.mjs';
import { confirmToken } from './edits.mjs';
import {
  TASK_INPUT_SCHEMA, TASK_PROGRESS_SCHEMA, TASK_SCHEMA, amendTask, bindFileBaseline, cancelTask, createTask, openTask, readTask,
  resumeTask, scanOperations, setPhase, taskStatus, updateProgress, validateTaskInput,
} from './tasks.mjs';

const FILM_A = filmHtml({ stage: { w: 320, h: 180 }, tracks: [] });
// A different film text with a different hash (used to simulate a changed/replaced film).
const FILM_B = FILM_A + '<!-- B -->\n';
const HASH_AFTER = `sha256:${'a'.repeat(64)}`;

async function project() {
  const root = await mkdtemp(join(tmpdir(), 'openfilm-tasks-'));
  await writeFile(join(root, 'film.html'), FILM_A);
  return root;
}

function taskInput(overrides = {}) {
  return {
    schema: TASK_INPUT_SCHEMA,
    originRef: 'turn-17',
    goal: 'Make the opening arrive sooner and keep the final words',
    scope: { axis: 'timeline', range: [8, 11], clips: ['face', 'door'] },
    requirements: [
      { id: 'voice', kind: 'preserve-audio', clip: 'a2', range: [8, 11] },
      { id: 'words', kind: 'preserve-file', path: 'captions/zh.vtt' },
    ],
    preferences: ['Keep the emotion of the closing line'],
    deliverables: [{ kind: 'project' }],
    ...overrides,
  };
}

async function writeIntent(root, opId, intent) {
  const dir = join(root, '.film', 'auto-edit', 'operations', opId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'intent.json'), JSON.stringify(intent, null, 2));
  return dir;
}

test('createTask writes task.json and progress.json atomically and copies nothing else', async () => {
  const root = await project();
  try {
    assert.equal(openTask, createTask);
    assert.equal(existsSync(join(root, '.film', 'auto-edit', 'tasks')), false);
    const created = await createTask(root, taskInput(), { now: Date.UTC(2026, 11, 17, 8, 0, 0), host: { ref: 'turn-17', policyRev: 'p3', decidedBy: 'person' } });
    assert.match(created.taskId, /^t[0-9a-f]{8}$/);
    assert.equal(created.taskRev, 1);
    assert.equal(created.task.schema, TASK_SCHEMA);
    assert.equal(created.task.taskId, created.taskId);
    assert.equal(created.task.taskRev, 1);
    assert.equal(created.task.createdAt, '2026-12-17T08:00:00.000Z');
    assert.equal(created.task.originRef, 'turn-17');
    assert.equal(created.task.goal, taskInput().goal);
    assert.deepEqual(created.task.scope, { axis: 'timeline', range: [8, 11], clips: ['face', 'door'] });
    assert.deepEqual(created.task.requirements, taskInput().requirements);
    assert.deepEqual(created.task.preferences, taskInput().preferences);
    assert.deepEqual(created.task.deliverables, [{ kind: 'project' }]);
    assert.deepEqual(created.task.authorization, { ref: 'turn-17', policyRev: 'p3', decidedBy: 'person', at: '2026-12-17T08:00:00.000Z' });
    assert.deepEqual(created.task.history, []);
    assert.equal(created.progress.schema, TASK_PROGRESS_SCHEMA);
    assert.equal(created.progress.phase, 'ready');
    assert.equal(created.progress.seq, 0);
    assert.equal(created.progress.lastConfirmedFilmHash, null);
    assert.equal(created.progress.lastConfirmedFilmRev, null);
    assert.equal(created.progress.lastConfirmedDepsHash, null);
    assert.deepEqual(created.progress.nextActions, []);
    assert.deepEqual(created.progress.pendingOps, []);

    const dir = join(root, '.film', 'auto-edit', 'tasks', created.taskId);
    assert.deepEqual((await readdir(dir)).sort(), ['progress.json', 'task.json']);
    const diskTask = JSON.parse(await readFile(join(dir, 'task.json'), 'utf8'));
    assert.equal(diskTask.taskId, created.taskId);
    const diskProgress = JSON.parse(await readFile(join(dir, 'progress.json'), 'utf8'));
    assert.equal(diskProgress.phase, 'ready');
    // no project files were copied or changed
    assert.equal(await readFile(join(root, 'film.html'), 'utf8'), FILM_A);
    assert.deepEqual((await readdir(join(root, '.film', 'auto-edit'))).sort(), ['tasks']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('createTask ids stay unique even with identical input and clock', async () => {
  const root = await project();
  try {
    const now = 1766000000000;
    const a = await createTask(root, taskInput(), { now });
    const b = await createTask(root, taskInput(), { now });
    assert.notEqual(a.taskId, b.taskId);
    const c = await createTask(root, taskInput(), { now });
    assert.notEqual(c.taskId, a.taskId);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('validateTaskInput/createTask reject structural and range errors with invalid-task-input exit 2', async () => {
  const root = await project();
  try {
    const bad = [
      null,
      { goal: 'x', scope: { axis: 'timeline' } }, // missing schema
      { schema: 'other/1', goal: 'x', scope: { axis: 'timeline' } },
      taskInput({ goal: '   ' }),
      taskInput({ goal: undefined }),
      taskInput({ scope: { axis: '' } }),
      taskInput({ scope: { axis: 'timeline', range: [5, 2] } }),
      taskInput({ scope: { axis: 'timeline', range: [-1, 2] } }),
      taskInput({ scope: { axis: 'timeline', range: '0:2:3' } }),
      taskInput({ scope: { axis: 'timeline', range: [0, NaN] } }),
      taskInput({ scope: { axis: 'timeline', clips: 'face' } }),
      taskInput({ scope: 'everything' }),
      taskInput({ requirements: 'none' }),
      taskInput({ requirements: [{ id: 'a', kind: 'x' }, { id: 'a', kind: 'y' }] }),
      taskInput({ requirements: [{ kind: 'x' }] }),
      taskInput({ requirements: [{ id: 'a', kind: '' }] }),
      taskInput({ requirements: [{ id: 'a', kind: 'x', range: [9, 3] }] }),
      taskInput({ requirements: [{ id: 'a', kind: 'x', path: 5 }] }),
      taskInput({ preferences: [1] }),
      taskInput({ deliverables: [{ kind: '' }] }),
      taskInput({ deliverables: ['project'] }),
      taskInput({ originRef: '' }),
    ];
    for (const input of bad) {
      await assert.rejects(() => createTask(root, input), (err) => {
        assert.equal(err.code, 'invalid-task-input', `for ${JSON.stringify(input)}`);
        assert.equal(err.exitCode, 2);
        return true;
      });
    }
    assert.equal(existsSync(join(root, '.film', 'auto-edit', 'tasks')), false);
    // valid partial input passes and skips required fields
    assert.deepEqual(validateTaskInput({ preferences: ['p'] }, { partial: true }), { preferences: ['p'] });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('readTask returns the task or throws task-missing exit 2 for absent, bad or traversal ids', async () => {
  const root = await project();
  try {
    const { taskId } = await createTask(root, taskInput());
    const read = await readTask(root, taskId);
    assert.equal(read.task.taskId, taskId);
    assert.equal(read.progress.phase, 'ready');
    assert.ok(read.dir.endsWith(taskId));
    for (const bad of ['tmissing', '../escape', '', null, 'tasks/x/y']) {
      await assert.rejects(() => readTask(root, bad), (err) => {
        assert.equal(err.code, 'task-missing');
        assert.equal(err.exitCode, 2);
        return true;
      });
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('amendTask enforces expectedRev with task-stale exit 3 and keeps bounded history', async () => {
  const root = await project();
  try {
    const { taskId } = await createTask(root, taskInput(), { now: Date.UTC(2026, 11, 17, 8, 0, 0) });
    // missing expectedRev is an argument error
    await assert.rejects(() => amendTask(root, taskId, { input: { goal: 'new' } }), (err) => err.code === 'invalid-task-input' && err.exitCode === 2);
    // stale revision
    await assert.rejects(() => amendTask(root, taskId, { expectedRev: 2, input: { goal: 'new' } }), (err) => {
      assert.equal(err.code, 'task-stale');
      assert.equal(err.exitCode, 3);
      assert.equal(err.expected, 2);
      assert.equal(err.actual, 1);
      return true;
    });
    // rejected amend changed nothing
    const before = await readTask(root, taskId);
    assert.equal(before.task.taskRev, 1);
    assert.equal(before.task.goal, taskInput().goal);

    const amended = await amendTask(root, taskId, {
      expectedTaskRev: 1,
      now: Date.UTC(2026, 11, 17, 8, 5, 0),
      input: {
        goal: 'Tighten the opening further',
        scope: { clips: ['face'] },
        requirements: [{ id: 'voice', kind: 'preserve-audio', clip: 'a2', range: [8, 10] }],
      },
    });
    assert.equal(amended.taskRev, 2);
    assert.equal(amended.task.goal, 'Tighten the opening further');
    // scope merges: axis and range survive, clips are replaced
    assert.deepEqual(amended.task.scope, { axis: 'timeline', range: [8, 11], clips: ['face'] });
    assert.deepEqual(amended.task.requirements, [{ id: 'voice', kind: 'preserve-audio', clip: 'a2', range: [8, 10] }]);
    assert.deepEqual(amended.task.preferences, taskInput().preferences); // omitted fields stay
    assert.deepEqual(amended.task.deliverables, taskInput().deliverables);
    assert.equal(amended.task.history.length, 1);
    assert.equal(amended.task.history[0].taskRev, 1);
    assert.equal(amended.task.history[0].goal, taskInput().goal);
    assert.equal(amended.task.history[0].taskId, undefined); // snapshots hold revisions, not nested history/taskId
    assert.equal(amended.progress.seq, 1);

    const second = await amendTask(root, taskId, { expectedRev: 2, input: { preferences: ['shorter'], deliverables: [{ kind: 'file', path: 'out/cut.mp4' }] } });
    assert.equal(second.taskRev, 3);
    assert.equal(second.task.goal, 'Tighten the opening further');
    assert.deepEqual(second.task.preferences, ['shorter']);
    assert.deepEqual(second.task.deliverables, [{ kind: 'file', path: 'out/cut.mp4' }]);
    assert.equal(second.task.history.length, 2);
    assert.equal(second.task.history[1].taskRev, 2);

    // invalid amend is rejected and leaves the revision untouched
    await assert.rejects(() => amendTask(root, taskId, { expectedRev: 3, input: { scope: { range: [4, 1] } } }), (err) => err.code === 'invalid-task-input' && err.exitCode === 2);
    assert.equal((await readTask(root, taskId)).task.taskRev, 3);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('taskStatus derives the phase from persisted intents without writing', async () => {
  const root = await project();
  try {
    const { taskId } = await createTask(root, taskInput());
    const dir = join(root, '.film', 'auto-edit', 'tasks', taskId);
    const taskBytes = await readFile(join(dir, 'task.json'), 'utf8');
    const progressBytes = await readFile(join(dir, 'progress.json'), 'utf8');

    const fresh = await taskStatus(root, taskId);
    assert.equal(fresh.phase, 'ready');
    assert.equal(fresh.storedPhase, 'ready');
    assert.deepEqual(fresh.nextActions, ['begin-work']);
    assert.deepEqual(fresh.pendingOperations, []);
    assert.equal(fresh.inFlight, false);
    assert.equal(fresh.acceptsNewWork, true);
    assert.equal(fresh.currentFilmHash, filmHashOf(FILM_A));
    assert.equal(fresh.currentFilmRev, filmRevOf(fresh.currentFilmHash));
    assert.equal(fresh.lastValidReview, null);

    // persisted intent whose base is the current film: in flight, not yet reconciled
    const opDir = await writeIntent(root, 'op-base', { opId: 'op-base', taskId, candidateId: 'c1', baseHash: filmHashOf(FILM_A), afterHash: HASH_AFTER, createdAt: '2026-12-17T08:10:00.000Z' });
    const intentBefore = await readFile(join(opDir, 'intent.json'), 'utf8');
    const baseInFlight = await taskStatus(root, taskId);
    assert.equal(baseInFlight.phase, 'working');
    assert.equal(baseInFlight.inFlight, true);
    assert.equal(baseInFlight.pendingOperations.length, 1);
    assert.equal(baseInFlight.pendingOperations[0].opId, 'op-base');
    assert.equal(baseInFlight.pendingOperations[0].filmState, 'base');
    assert.deepEqual(baseInFlight.nextActions, ['finish-inflight-operation']);

    // film now matches the intent's after hash, but ops.jsonl has no authoritative event yet
    await writeFile(join(root, 'film.html'), FILM_B);
    const after = await taskStatus(root, taskId);
    assert.equal(after.currentFilmHash, filmHashOf(FILM_B));
    assert.equal(after.pendingOperations[0].filmState, 'other'); // afterHash is HASH_AFTER, not film B
    assert.equal(after.phase, 'reconcile-required');
    assert.equal(after.acceptsNewWork, false);
    assert.deepEqual(after.nextActions, ['reconcile-operations']);

    // make the film match the intent's after hash exactly
    const arbitrary = '<!-- after -->\n' + FILM_B;
    const intentAfter = { ...JSON.parse(intentBefore), afterHash: filmHashOf(arbitrary) };
    await writeFile(join(opDir, 'intent.json'), JSON.stringify(intentAfter));
    await writeFile(join(root, 'film.html'), arbitrary);
    const matching = await taskStatus(root, taskId);
    assert.equal(matching.pendingOperations[0].filmState, 'after');
    assert.equal(matching.phase, 'reconcile-required');

    // unrelated intent for another task is ignored; intent referenced through progress candidate ids is found
    await writeIntent(root, 'op-other', { opId: 'op-other', taskId: 'tother', candidateId: 'zz', baseHash: filmHashOf(arbitrary), afterHash: HASH_AFTER });
    assert.equal((await taskStatus(root, taskId)).pendingOperations.length, 1);

    // authoritative ops.jsonl commit event resolves the intent
    await writeFile(join(root, '.film', 'ops.jsonl'), JSON.stringify({ kind: 'commit', opId: 'op-base', at: '2026-12-17T08:11:00.000Z' }) + '\n');
    const resolved = await taskStatus(root, taskId);
    assert.deepEqual(resolved.pendingOperations, []);
    assert.equal(resolved.inFlight, false);
    assert.equal(resolved.phase, 'ready');

    // read-only: task and progress files untouched by every status call
    assert.equal(await readFile(join(dir, 'task.json'), 'utf8'), taskBytes);
    assert.equal(await readFile(join(dir, 'progress.json'), 'utf8'), progressBytes);
    assert.equal(await readFile(join(opDir, 'intent.json'), 'utf8'), JSON.stringify(intentAfter));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('cancelTask refuses to discard an in-flight commit and cancels otherwise', async () => {
  const root = await project();
  try {
    const { taskId } = await createTask(root, taskInput());
    const progressFile = join(root, '.film', 'auto-edit', 'tasks', taskId, 'progress.json');
    const opDir = await writeIntent(root, 'op-1', { opId: 'op-1', taskId, candidateId: 'c1', baseHash: filmHashOf(FILM_A), afterHash: HASH_AFTER });
    const refusals = [];
    const intentBefore = await readFile(join(opDir, 'intent.json'), 'utf8');
    const progressBefore = await readFile(progressFile, 'utf8');

    const refusedBase = await cancelTask(root, taskId);
    refusals.push(refusedBase);
    assert.equal(refusedBase.cancelled, false);
    assert.equal(refusedBase.reason, 'in-flight-commit');
    assert.equal(refusedBase.phase, 'working');
    assert.equal(refusedBase.pendingOperations.length, 1);
    assert.equal(refusedBase.pendingOperations[0].opId, 'op-1');
    assert.deepEqual(refusedBase.nextActions, ['reconcile-operations']);
    // nothing discarded, nothing rewritten
    assert.equal(await readFile(join(opDir, 'intent.json'), 'utf8'), intentBefore);
    assert.equal(await readFile(progressFile, 'utf8'), progressBefore);

    // after film replacement the refusal reports reconcile-required
    await writeFile(join(root, 'film.html'), '<!-- changed -->' + FILM_B);
    const refusedOther = await cancelTask(root, taskId);
    assert.equal(refusedOther.cancelled, false);
    assert.equal(refusedOther.phase, 'reconcile-required');
    assert.equal(await readFile(progressFile, 'utf8'), progressBefore);

    // once the transaction is authoritative in ops.jsonl, cancel proceeds
    await writeFile(join(root, '.film', 'ops.jsonl'), JSON.stringify({ kind: 'commit', opId: 'op-1' }) + '\n');
    const cancelled = await cancelTask(root, taskId);
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.phase, 'cancelled');
    assert.deepEqual(cancelled.nextActions, []);
    assert.deepEqual(cancelled.pendingOperations, []);
    assert.equal(cancelled.progress.phase, 'cancelled');
    assert.equal(cancelled.progress.pendingOps.length, 0);
    assert.equal(cancelled.progress.seq, 1);
    assert.equal(existsSync(join(opDir, 'intent.json')), true); // history is kept
    const onDisk = JSON.parse(await readFile(progressFile, 'utf8'));
    assert.equal(onDisk.phase, 'cancelled');
    assert.ok(onDisk.cancelledAt);

    // idempotent repeat
    const again = await cancelTask(root, taskId);
    assert.equal(again.cancelled, true);
    assert.equal(again.replayed, true);
    assert.equal(again.progress.seq, 1);

    // resume keeps a cancelled task cancelled; status blocks new work
    const resumed = await resumeTask(root, taskId);
    assert.equal(resumed.phase, 'cancelled');
    assert.deepEqual(resumed.nextActions, []);
    const status = await taskStatus(root, taskId);
    assert.equal(status.phase, 'cancelled');
    assert.equal(status.acceptsNewWork, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('cancelTask is refused when the intent only references a candidate id tracked in progress', async () => {
  const root = await project();
  try {
    const { taskId } = await createTask(root, taskInput());
    const progress = await updateProgress(root, taskId, { activeCandidates: ['cand-9'] });
    assert.equal(progress.activeCandidates[0], 'cand-9');
    await writeIntent(root, 'op-cand', { opId: 'op-cand', candidateId: 'cand-9', baseHash: filmHashOf(FILM_A), afterHash: HASH_AFTER });
    const refused = await cancelTask(root, taskId);
    assert.equal(refused.cancelled, false);
    assert.equal(refused.reason, 'in-flight-commit');
    assert.equal(refused.pendingOperations[0].opId, 'op-cand');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('resumeTask reconciles in-flight work, fills lastConfirmed hashes and keeps terminal phases', async () => {
  const root = await project();
  try {
    const { taskId } = await createTask(root, taskInput());
    const ready = await resumeTask(root, taskId, { now: Date.UTC(2026, 11, 17, 9, 0, 0) });
    assert.equal(ready.phase, 'ready');
    assert.equal(ready.resumedPoint.phase, 'ready');
    assert.equal(ready.resumedPoint.lastConfirmedFilmHash, filmHashOf(FILM_A));
    assert.equal(ready.resumedPoint.lastConfirmedFilmRev, filmRevOf(filmHashOf(FILM_A)));
    assert.deepEqual(ready.pendingOperations, []);
    assert.equal(ready.progress.seq, 1);
    assert.equal(ready.progress.lastConfirmedFilmHash, filmHashOf(FILM_A));

    // an in-flight base intent moves the resumed phase to working without touching the intent
    const opDir = await writeIntent(root, 'op-w', { opId: 'op-w', taskId, baseHash: filmHashOf(FILM_A), afterHash: HASH_AFTER });
    const intentBefore = await readFile(join(opDir, 'intent.json'), 'utf8');
    const working = await resumeTask(root, taskId);
    assert.equal(working.phase, 'working');
    assert.deepEqual(working.pendingOperations.map((p) => p.opId), ['op-w']);
    assert.deepEqual(working.progress.pendingOps, ['op-w']);
    assert.deepEqual(working.nextActions, ['finish-inflight-operation']);
    assert.equal(await readFile(join(opDir, 'intent.json'), 'utf8'), intentBefore);

    // the film no longer matches the base: resume reports reconcile-required
    await writeFile(join(root, 'film.html'), '<!-- moved -->' + FILM_B);
    const stuck = await resumeTask(root, taskId);
    assert.equal(stuck.phase, 'reconcile-required');
    assert.deepEqual(stuck.nextActions, ['reconcile-operations']);
    // lastConfirmedFilmHash is not advanced while the transaction is unresolved
    assert.equal(stuck.progress.lastConfirmedFilmHash, filmHashOf(FILM_A));
    assert.equal(await readFile(join(opDir, 'intent.json'), 'utf8'), intentBefore);

    // committing in the log resolves the intent; resume settles to paused (needs a human decision)
    await writeFile(join(root, '.film', 'ops.jsonl'), JSON.stringify({ kind: 'commit', opId: 'op-w' }) + '\n');
    const settled = await resumeTask(root, taskId);
    assert.equal(settled.phase, 'paused');
    assert.deepEqual(settled.nextActions, ['resume']);
    assert.equal(settled.progress.lastConfirmedFilmHash, filmHashOf('<!-- moved -->' + FILM_B));
    assert.deepEqual(settled.progress.pendingOps, []);

    // paused resumes to working on the next resume call
    const continued = await resumeTask(root, taskId);
    assert.equal(continued.phase, 'working');

    // completed stays completed even with no pending work
    await setPhase(root, taskId, 'completed');
    const completed = await resumeTask(root, taskId);
    assert.equal(completed.phase, 'completed');
    assert.deepEqual(completed.nextActions, ['deliver']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('updateProgress and setPhase merge atomically and validate phases and arrays', async () => {
  const root = await project();
  try {
    const { taskId } = await createTask(root, taskInput());
    const updated = await updateProgress(root, taskId, { phase: 'reviewing', activeCandidates: ['c1'], nextActions: ['review-candidates'], extra: 'keep' }, { now: Date.UTC(2026, 11, 17, 10, 0, 0) });
    assert.equal(updated.phase, 'reviewing');
    assert.equal(updated.seq, 1);
    assert.equal(updated.extra, 'keep');
    assert.equal(updated.updatedAt, '2026-12-17T10:00:00.000Z');
    assert.equal(updated.lastConfirmedFilmHash, null);
    const phased = await setPhase(root, taskId, 'paused', { patch: { pendingOps: ['op-1'] } });
    assert.equal(phased.phase, 'paused');
    assert.equal(phased.seq, 2);
    assert.deepEqual(phased.pendingOps, ['op-1']);
    assert.deepEqual(phased.activeCandidates, ['c1']);

    await assert.rejects(() => setPhase(root, taskId, 'napping'), (err) => err.code === 'invalid-task-input' && err.exitCode === 2);
    await assert.rejects(() => updateProgress(root, taskId, { nextActions: 'go' }), (err) => err.code === 'invalid-task-input' && err.exitCode === 2);
    const disk = JSON.parse(await readFile(join(root, '.film', 'auto-edit', 'tasks', taskId, 'progress.json'), 'utf8'));
    assert.equal(disk.phase, 'paused');
    assert.equal(disk.seq, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('lastValidReview matches only reviews bound to the current film hash', async () => {
  const root = await project();
  try {
    const { taskId } = await createTask(root, taskInput());
    const reviews = join(root, '.film', 'auto-edit', 'tasks', taskId, 'reviews');
    await mkdir(reviews, { recursive: true });
    const currentHash = filmHashOf(FILM_A);
    await writeFile(join(reviews, 'r-old.json'), JSON.stringify({ reviewId: 'r-old', filmHash: `sha256:${'f'.repeat(64)}`, decision: 'reject', status: 'valid', createdAt: '2026-12-17T08:00:00.000Z' }));
    await writeFile(join(reviews, 'r-1.json'), JSON.stringify({ reviewId: 'r-1', filmHash: currentHash, decision: 'accept', status: 'valid', createdAt: '2026-12-17T08:30:00.000Z', round: 1 }));
    await writeFile(join(reviews, 'r-2.json'), JSON.stringify({ reviewId: 'r-2', filmHash: currentHash, decision: 'revise', status: 'valid', createdAt: '2026-12-17T09:30:00.000Z', round: 2 }));
    const status = await taskStatus(root, taskId);
    assert.equal(status.lastValidReview.reviewId, 'r-2');
    assert.equal(status.lastValidReview.decision, 'revise');
    assert.equal(status.lastValidReview.round, 2);
    assert.ok(status.lastValidReview.path.endsWith('/reviews/r-2.json'));
    // once the film changes, neither review matches
    await writeFile(join(root, 'film.html'), FILM_B);
    assert.equal((await taskStatus(root, taskId)).lastValidReview, null);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('scanOperations ignores other tasks and reports resolved entries', async () => {
  const root = await project();
  try {
    const { taskId } = await createTask(root, taskInput());
    await writeIntent(root, 'op-a', { opId: 'op-a', taskId, baseHash: `${'b'.repeat(64)}`, afterHash: HASH_AFTER });
    await writeIntent(root, 'op-b', { opId: 'op-b', taskId, baseHash: `${'c'.repeat(64)}`, afterHash: HASH_AFTER });
    await writeIntent(root, 'op-c', { opId: 'op-c', taskId: 'telse', baseHash: filmHashOf(FILM_A) });
    await writeFile(join(root, '.film', 'ops.jsonl'), [
      JSON.stringify({ event: 'recover', opId: 'op-b', state: 'recovered' }),
      'not json',
      JSON.stringify({ kind: 'intent', opId: 'op-a' }),
    ].join('\n') + '\n');
    const scan = await scanOperations(root, { taskId });
    assert.deepEqual(scan.all.map((e) => e.opId), ['op-a', 'op-b']);
    assert.deepEqual(scan.pending.map((e) => e.opId), ['op-a']); // op-b resolved by recover; a non-resolved 'intent' event keeps op-a pending
    assert.equal(scan.all.find((e) => e.opId === 'op-a').baseHash, `sha256:${'b'.repeat(64)}`); // raw hex normalized
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('T4 preserve-file requirements normalize sha256 and validate path', async () => {
  const root = await project();
  try {
    const sha = createHash('sha256').update('notes').digest('hex');
    const ok = await createTask(root, taskInput({ requirements: [{ id: 'notes', kind: 'preserve-file', path: 'notes.txt', hash: `SHA256:${sha.toUpperCase()}` }] }));
    assert.equal(ok.task.requirements[0].sha256, sha);
    assert.equal(ok.task.requirements[0].hash, undefined);
    for (const bad of [
      { requirements: [{ id: 'notes', kind: 'preserve-file', path: 'notes.txt', sha256: 'xyz' }] },
      { requirements: [{ id: 'notes', kind: 'preserve-file', path: 'notes.txt', expectedHash: 'a'.repeat(63) }] },
      { requirements: [{ id: 'notes', kind: 'preserve-file', sha256: sha }] },
      { requirements: [{ id: 'notes', kind: 'preserve-file', path: '  ' }] },
    ]) {
      await assert.rejects(() => createTask(root, taskInput(bad)), (err) => {
        assert.equal(err.code, 'invalid-arguments');
        assert.equal(err.exitCode, 2);
        return true;
      });
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('T4 bindFileBaseline confirms, binds, replays idempotently and amend clears the binding', async () => {
  const root = await project();
  try {
    await writeFile(join(root, 'notes.txt'), 'notes');
    const sha = createHash('sha256').update('notes').digest('hex');
    const created = await createTask(root, taskInput({ requirements: [{ id: 'notes', kind: 'preserve-file', path: 'notes.txt' }] }));
    const taskId = created.taskId;
    await assert.rejects(() => bindFileBaseline(root, { taskId, requirementId: 'notes', expectedRev: 2 }), (err) => {
      assert.equal(err.code, 'task-stale'); assert.equal(err.exitCode, 3); return true;
    });
    await assert.rejects(() => bindFileBaseline(root, { taskId, requirementId: 'notes', expectedRev: 1, sha256: 'b'.repeat(64) }), (err) => {
      assert.equal(err.code, 'file-changed'); assert.equal(err.exitCode, 4); return true;
    });
    assert.equal((await readTask(root, taskId)).task.taskRev, 1);
    let pending = null;
    await assert.rejects(() => bindFileBaseline(root, { taskId, requirementId: 'notes', expectedRev: 1 }), (err) => {
      assert.equal(err.code, 'needs-confirm'); assert.equal(err.exitCode, 4);
      const c = err.data.confirm;
      assert.equal(c.required, true);
      assert.match(c.token, /^[0-9a-f]{12}$/);
      assert.deepEqual(c.summary, { taskId, requirementId: 'notes', path: 'notes.txt', sha256: sha, size: 5, expectedRev: 1 });
      assert.equal(c.token, confirmToken({ action: 'task.bind-file', ...c.summary }));
      pending = c; return true;
    });
    await assert.rejects(() => bindFileBaseline(root, { taskId, requirementId: 'notes', expectedRev: 1, confirm: '000000000000' }), (err) => {
      assert.equal(err.code, 'needs-confirm'); assert.equal(err.exitCode, 4); return true;
    });
    const bound = await bindFileBaseline(root, { taskId, requirementId: 'notes', expectedRev: 1, confirm: pending.token, actor: 'person-1', now: Date.UTC(2026, 11, 18, 9, 0, 0) });
    assert.equal(bound.replayed, false);
    assert.equal(bound.taskRev, 2);
    assert.equal(bound.seq, 1);
    assert.equal(bound.requirement.sha256, sha);
    assert.equal(bound.requirement.size, 5);
    assert.equal(bound.requirement.boundSource, 'user-confirm');
    assert.equal(bound.requirement.boundBy, 'person-1');
    assert.equal(bound.requirement.boundAt, '2026-12-18T09:00:00.000Z');
    assert.equal(bound.requirement.boundRev, 2);
    const stored = await readTask(root, taskId);
    assert.equal(stored.task.taskRev, 2);
    assert.equal(stored.progress.seq, 1);
    assert.equal(stored.task.requirements[0].sha256, sha);
    const replay = await bindFileBaseline(root, { taskId, requirementId: 'notes', expectedRev: 1, confirm: pending.token });
    assert.equal(replay.replayed, true);
    assert.equal(replay.taskRev, 2);
    assert.equal((await readTask(root, taskId)).task.taskRev, 2);
    assert.equal((await readTask(root, taskId)).progress.seq, 1);
    const amended = await amendTask(root, taskId, { expectedRev: 2, input: { requirements: [{ id: 'notes', kind: 'preserve-file', path: 'other.txt' }] } });
    assert.equal(amended.taskRev, 3);
    assert.equal(amended.progress.seq, 2);
    assert.deepEqual(amended.warnings, ['baseline-cleared']);
    const req = amended.task.requirements[0];
    assert.equal(req.path, 'other.txt');
    assert.equal(req.sha256, undefined);
    assert.equal(req.boundSource, undefined);
    assert.equal(req.boundAt, undefined);
    assert.equal(req.boundRev, undefined);
    await writeFile(join(root, 'other.txt'), 'other');
    const sha2 = createHash('sha256').update('changed-version').digest('hex');
    let token2 = null;
    await assert.rejects(() => bindFileBaseline(root, { taskId, requirementId: 'notes', expectedRev: 3 }), (err) => {
      token2 = err.data.confirm.token; return err.code === 'needs-confirm';
    });
    await bindFileBaseline(root, { taskId, requirementId: 'notes', expectedRev: 3, confirm: token2 });
    const am2 = await amendTask(root, taskId, { expectedRev: 4, input: { requirements: [{ id: 'notes', kind: 'preserve-file', path: 'other.txt', sha256: sha2 }] } });
    assert.deepEqual(am2.warnings, ['baseline-cleared']);
    assert.equal(am2.task.requirements[0].sha256, undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});


test('T16 progress patch enforces monotonic seq and idempotent replay without rewriting', async () => {
  const root = await project();
  try {
    const created = await createTask(root, taskInput());
    assert.ok(created.nextActions.includes('observe-project'));
    assert.ok(created.nextActions.includes('propose-candidate'));
    const { taskId } = created;
    const progressFile = join(root, '.film', 'auto-edit', 'tasks', taskId, 'progress.json');

    const first = await updateProgress(root, taskId, { phase: 'working', activeCandidates: ['c1'] }, { now: Date.UTC(2026, 11, 17, 10, 0, 0) });
    assert.equal(first.seq, 1);
    assert.equal(first.replayed, undefined);
    const afterFirst = await readFile(progressFile, 'utf8');

    /* replaying the same request digest returns the stored result without writing or bumping seq */
    const replay = await updateProgress(root, taskId, { phase: 'working', activeCandidates: ['c1'] }, { now: Date.UTC(2026, 11, 17, 11, 0, 0) });
    assert.equal(replay.replayed, true);
    assert.equal(replay.seq, 1);
    assert.equal(await readFile(progressFile, 'utf8'), afterFirst, 'replay writes nothing');

    /* explicit seq equal to the current value, lower, or higher than current+1 is rejected */
    for (const badSeq of [0, 1, 3]) {
      await assert.rejects(
        () => updateProgress(root, taskId, { phase: 'reviewing', seq: badSeq }),
        (err) => err.code === 'seq-regression' && err.exitCode === 2 && err.data?.code === 'seq-regression' && err.expected === 2 && err.actual === badSeq,
      );
      assert.equal(await readFile(progressFile, 'utf8'), afterFirst, 'rejected seq writes nothing');
    }

    /* payload validation happens before any write too */
    await assert.rejects(
      () => updateProgress(root, taskId, { phase: 'working', nextActions: 'not-an-array', seq: 2 }),
      (err) => err.code === 'invalid-task-input' && err.exitCode === 2,
    );
    assert.equal(await readFile(progressFile, 'utf8'), afterFirst);

    /* explicit seq exactly progress.seq+1 is accepted */
    const explicit = await updateProgress(root, taskId, { phase: 'reviewing', seq: 2 });
    assert.equal(explicit.seq, 2);
    assert.equal(explicit.phase, 'reviewing');

    /* omitted seq automatically advances */
    const auto = await updateProgress(root, taskId, { nextActions: ['review-candidates'] });
    assert.equal(auto.seq, 3);
  } finally { await rm(root, { recursive: true, force: true }); }
});


test('T16 task write entrypoints keep taskRev CAS and increment on every write', async () => {
  const root = await project();
  try {
    await writeFile(join(root, 'notes.txt'), 'notes');
    const created = await createTask(root, taskInput({ requirements: [{ id: 'notes', kind: 'preserve-file', path: 'notes.txt' }] }));
    const { taskId } = created;
    assert.equal(created.taskRev, 1);
    const taskFile = join(root, '.film', 'auto-edit', 'tasks', taskId, 'task.json');
    const progressFile = join(root, '.film', 'auto-edit', 'tasks', taskId, 'progress.json');
    const revSnapshot = async () => ({
      task: JSON.parse(await readFile(taskFile, 'utf8')).taskRev,
      seq: JSON.parse(await readFile(progressFile, 'utf8')).seq,
      taskText: await readFile(taskFile, 'utf8'),
      progressText: await readFile(progressFile, 'utf8'),
    });
    const before = await revSnapshot();

    await assert.rejects(
      () => updateProgress(root, taskId, { phase: 'working' }, { expectedRev: 99 }),
      (err) => err.code === 'task-stale' && err.exitCode === 3 && err.data?.code === 'task-stale' && err.data?.expected === 99 && err.data?.actual === 1,
    );
    assert.deepEqual(await revSnapshot(), before, 'stale patch writes nothing');
    await assert.rejects(
      () => updateProgress(root, taskId, { phase: 'working' }, { expectedRev: 0 }),
      (err) => err.code === 'invalid-arguments' && err.exitCode === 2,
    );
    const patched = await updateProgress(root, taskId, { phase: 'working' }, { expectedRev: 1 });
    assert.equal(patched.taskRev, 2);
    assert.equal(patched.seq, 1);
    let snap = await revSnapshot();
    assert.equal(snap.task, 2);
    assert.equal(snap.seq, 1);

    await assert.rejects(
      () => resumeTask(root, taskId, { expectedRev: 1 }),
      (err) => err.code === 'task-stale' && err.exitCode === 3,
    );
    assert.deepEqual(await revSnapshot(), snap, 'stale resume writes nothing');
    const resumed = await resumeTask(root, taskId, { expectedRev: 2 });
    assert.equal(resumed.taskRev, 3);
    assert.equal(resumed.task.taskRev, 3);
    assert.equal(resumed.progress.seq, 2);
    snap = await revSnapshot();
    assert.equal(snap.task, 3);
    assert.equal(snap.seq, 2);

    await assert.rejects(
      () => cancelTask(root, taskId, { expectedRev: 2 }),
      (err) => err.code === 'task-stale' && err.exitCode === 3,
    );
    assert.deepEqual(await revSnapshot(), snap, 'stale cancel writes nothing');
    const cancelled = await cancelTask(root, taskId, { expectedRev: 3 });
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.taskRev, 4);
    assert.equal(cancelled.task.taskRev, 4);
    assert.equal(cancelled.progress.seq, 3);
    snap = await revSnapshot();
    assert.equal(snap.task, 4);
    assert.equal(snap.seq, 3);

    /* terminal replay does not rewrite or bump taskRev */
    const replayCancel = await cancelTask(root, taskId, { expectedRev: 3 });
    assert.equal(replayCancel.replayed, true);
    assert.equal(replayCancel.taskRev, 4);
    assert.deepEqual(await revSnapshot(), snap);

    await assert.rejects(
      () => amendTask(root, taskId, { expectedRev: 3, input: { goal: 'changed goal' } }),
      (err) => err.code === 'task-stale' && err.exitCode === 3,
    );
    assert.deepEqual(await revSnapshot(), snap, 'stale amend writes nothing');
    const amended = await amendTask(root, taskId, { expectedRev: 4, input: { goal: 'changed goal' } });
    assert.equal(amended.taskRev, 5);
    snap = await revSnapshot();
    assert.equal(snap.task, 5);
    assert.equal(snap.seq, 4);

    await assert.rejects(
      () => bindFileBaseline(root, { taskId, requirementId: 'notes', expectedRev: 4 }),
      (err) => err.code === 'task-stale' && err.exitCode === 3 && err.data?.code === 'task-stale' && err.data?.expected === 4 && err.data?.actual === 5,
    );
    assert.deepEqual(await revSnapshot(), snap, 'stale bind writes nothing');
  } finally { await rm(root, { recursive: true, force: true }); }
});
