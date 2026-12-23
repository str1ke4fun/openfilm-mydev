import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { filmHtml, readFilmFile } from '../film-doc.mjs';
import { AutoEditError, filmHashOf, filmRevOf } from './core.mjs';
import { operationDir } from './commit.mjs';
import { applyOps } from '../../studio/server/ops.mjs';
import {
  runGuard, preserveHitsFor, readPreserve, checkLockedTracks, assertUnlockedTracks,
} from './guard.mjs';
import { createTask, TASK_INPUT_SCHEMA } from './tasks.mjs';
import {
  runOpsWrite, runUndo, successPayload, assertExpectGuards,
} from '../../plugins/edit/apply.mjs';
import { prepareAuthorization } from '../../plugins/edit/gate.mjs';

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
const BASE_VALUE = readFilmFile(BASE_HTML).value;

const lockedSample = structuredClone(sampleValue);
lockedSample.tracks[0].locked = true;
const LOCKED_HTML = filmHtml(lockedSample, '');
const LOCKED_HASH = filmHashOf(LOCKED_HTML);
const LOCKED_VALUE = readFilmFile(LOCKED_HTML).value;

const HOST = async (req) => ({ allowed: true, mode: req.mode, actor: req.actor, reasons: ['host-allowed'] });
const MOVE_FACE = [{ op: 'move', clip: 'face', at: 1 }];

/** Build a temp project with the given film value (defaults to the sample). */
async function project(value = sampleValue) {
  const root = await mkdtemp(join(tmpdir(), 'openfilm-guard-'));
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

const errorOf = (/** @type {any} */ err, code, exitCode, where) => {
  assert.ok(err instanceof AutoEditError, `expected AutoEditError, got ${err}`);
  assert.equal(err.code, code);
  assert.equal(err.exitCode, exitCode);
  if (where) assert.equal(err.where, where);
  return true;
};

const FACE_PRESERVE = [{ clipId: 'face', sourceRange: [2, 10.73] }];
const A2_PRESERVE = [{ clipId: 'a2', sourceRange: [2, 14] }];

test('preserve guard: semantic reasons cover removed, replaced, source-range, disabled, track muted/hidden and unknown styles', () => {
  /* existing reasons: removed, replaced, source-range */
  const removed = structuredClone(BASE_VALUE);
  removed.tracks[0].clips = removed.tracks[0].clips.filter((c) => c.id !== 'face');
  assert.equal(preserveHitsFor(BASE_VALUE, removed, null, FACE_PRESERVE)[0]?.reason, 'removed');
  assert.equal(preserveHitsFor(BASE_VALUE, removed, null, FACE_PRESERVE)[0]?.afterRange, null);

  const replaced = structuredClone(BASE_VALUE);
  replaced.tracks[0].clips[0].src = 'assets/door.mp4';
  assert.equal(preserveHitsFor(BASE_VALUE, replaced, null, FACE_PRESERVE)[0]?.reason, 'replaced');

  const trimmed = structuredClone(BASE_VALUE);
  trimmed.tracks[0].clips[0].time = [2, 8];
  const rangeHit = preserveHitsFor(BASE_VALUE, trimmed, null, FACE_PRESERVE)[0];
  assert.equal(rangeHit?.reason, 'source-range');
  assert.deepEqual(rangeHit?.afterRange, [2, 8]);

  /* a preserve item whose clip never existed and still is absent is conservatively removed */
  const ghostHit = preserveHitsFor(BASE_VALUE, BASE_VALUE, null, [{ clipId: 'ghost', sourceRange: [0, 1] }]);
  assert.equal(ghostHit[0]?.clipId, 'ghost');
  assert.equal(ghostHit[0]?.reason, 'removed');

  /* disabled: invisible and inaudible even without a class diff */
  const disabled = structuredClone(BASE_VALUE);
  disabled.tracks[1].clips[0].disabled = true;
  assert.equal(preserveHitsFor(BASE_VALUE, disabled, null, A2_PRESERVE)[0]?.reason, 'disabled');

  /* after track flags, not only per-clip diff classes */
  const trackMuted = structuredClone(BASE_VALUE);
  trackMuted.tracks[1].muted = true;
  assert.equal(preserveHitsFor(BASE_VALUE, trackMuted, null, A2_PRESERVE)[0]?.reason, 'muted');

  const trackHidden = structuredClone(BASE_VALUE);
  trackHidden.tracks[1].hidden = true;
  assert.equal(preserveHitsFor(BASE_VALUE, trackHidden, null, A2_PRESERVE)[0]?.reason, 'hidden');

  /* classes-only semantics still work: muted entries / track-hidden entries */
  const classesMuted = { muted: [{ clipId: 'a2', reason: 'track-hidden', track: 1 }] };
  assert.equal(preserveHitsFor(BASE_VALUE, BASE_VALUE, classesMuted, A2_PRESERVE)[0]?.reason, 'hidden');
  assert.equal(preserveHitsFor(BASE_VALUE, BASE_VALUE, { muted: [{ clipId: 'a2', reason: 'volume' }] }, A2_PRESERVE)[0]?.reason, 'muted');

  /* arbitrary CSS/attrs hiding is unknown and blocks; unchanged controls do not trigger */
  for (const [key, value] of [['style', 'opacity: 0'], ['class', 'hidden'], ['attrs', { hidden: 'hidden' }]]) {
    const hidden = structuredClone(BASE_VALUE);
    hidden.tracks[0].clips[0][key] = value;
    const hit = preserveHitsFor(BASE_VALUE, hidden, null, FACE_PRESERVE)[0];
    assert.equal(hit?.reason, 'unknown', `changing ${key} must be an unknown hit`);
  }

  const styledBefore = structuredClone(BASE_VALUE);
  styledBefore.tracks[0].clips[0].style = 'opacity: 1';
  styledBefore.tracks[0].clips[0].class = 'hero';
  styledBefore.tracks[0].clips[0].attrs = { title: 'Speaker' };
  const styledAfter = structuredClone(styledBefore);
  assert.deepEqual(preserveHitsFor(styledBefore, styledAfter, null, FACE_PRESERVE), []);

  /* removing clip control while only presentation differs from baseline also blocks */
  const styleRemoved = structuredClone(styledBefore);
  delete styleRemoved.tracks[0].clips[0].style;
  assert.equal(preserveHitsFor(styledBefore, styleRemoved, null, FACE_PRESERVE)[0]?.reason, 'unknown');
});

test('locked tracks: per-op diagnostics remain, before/after semantics catch props, flags, reorders and layout bypasses', () => {
  /* per-op remains callable without after */
  const moveOp = checkLockedTracks({ before: LOCKED_VALUE, ops: MOVE_FACE });
  assert.equal(moveOp.length >= 1, true);
  assert.equal(moveOp[0].track, 1);
  assert.equal(moveOp[0].trackIndex, 0);
  assert.equal(moveOp[0].reason, 'clip-on-locked-track');
  assert.equal(moveOp[0].message, 'Track 1 is locked');

  /* props setting locked:false bypasses the old per-op rules, semantic comparison catches it */
  const unlockByProps = [{ op: 'props', edits: [{ clip: 'face', prop: 'locked', value: false }] }];
  assert.deepEqual(checkLockedTracks({ before: LOCKED_VALUE, ops: unlockByProps }), []);
  const afterUnlock = applyOps(structuredClone(LOCKED_VALUE), unlockByProps);
  const unlockViolations = checkLockedTracks({ before: LOCKED_VALUE, ops: unlockByProps, after: afterUnlock });
  assert.equal(unlockViolations.length, 1);
  assert.equal(unlockViolations[0].track, 1);
  assert.equal(unlockViolations[0].trackIndex, 0);
  assert.equal(unlockViolations[0].reason, 'locked-track-changed');

  /* track op muting/hiding a locked track: per-op says nothing, semantic comparison catches it */
  for (const field of ['muted', 'hidden']) {
    const ops = [{ op: 'track', track: 0, field, value: true }];
    assert.deepEqual(checkLockedTracks({ before: LOCKED_VALUE, ops }), []);
    const after = applyOps(structuredClone(LOCKED_VALUE), ops);
    const violations = checkLockedTracks({ before: LOCKED_VALUE, ops, after });
    assert.equal(violations.some((v) => v.trackIndex === 0 && v.reason === 'locked-track-changed'), true, `track ${field} must be blocked`);
  }

  /* direct clip edit through props on a locked track has no per-op violation, semantic catches it */
  const editClip = [{ op: 'props', edits: [{ clip: 'face', prop: 'volume', value: 0.5 }] }];
  assert.deepEqual(checkLockedTracks({ before: LOCKED_VALUE, ops: editClip }), []);
  const afterEdit = applyOps(structuredClone(LOCKED_VALUE), editClip);
  assert.equal(checkLockedTracks({ before: LOCKED_VALUE, ops: editClip, after: afterEdit })[0]?.reason, 'locked-track-changed');

  /* reorder touching / shifting a locked track is blocked both per-op and semantically */
  const reorder = [{ op: 'reorder', from: 1, to: 0 }];
  const perOpReorder = checkLockedTracks({ before: LOCKED_VALUE, ops: reorder });
  assert.equal(perOpReorder.some((v) => v.reason === 'reorder-locked' && v.track === 1), true);
  const afterReorder = applyOps(structuredClone(LOCKED_VALUE), reorder);
  const semanticReorder = checkLockedTracks({ before: LOCKED_VALUE, ops: reorder, after: afterReorder });
  assert.equal(semanticReorder.some((v) => v.track === 1 && v.reason === 'locked-track-changed'), true);

  /* track-layout touching a locked track is blocked per-op */
  const layout = [{ op: 'track-layout', at: 0, from: [['face', 'door'], ['a2']], to: [['a2'], ['face', 'door']] }];
  const layoutViolations = checkLockedTracks({ before: LOCKED_VALUE, ops: layout });
  assert.equal(layoutViolations.some((v) => v.track === 1 && v.reason === 'track-layout-locked'), true);

  /* no false positives: edits on unlocked tracks and untouched locked track pass */
  const editUnlocked = [{ op: 'props', edits: [{ clip: 'a2', prop: 'volume', value: 0.5 }] }];
  const afterUnlocked = applyOps(structuredClone(LOCKED_VALUE), editUnlocked);
  assert.deepEqual(checkLockedTracks({ before: LOCKED_VALUE, ops: editUnlocked, after: afterUnlocked }), []);
  /* reorder that only moves the unlocked tail leaves track 1 untouched */
  const tailReorder = [{ op: 'reorder', from: 2, to: 1 }];
  const afterTail = applyOps(structuredClone(LOCKED_VALUE), tailReorder);
  assert.deepEqual(checkLockedTracks({ before: LOCKED_VALUE, ops: tailReorder, after: afterTail }), []);
  assert.deepEqual(checkLockedTracks({ before: LOCKED_VALUE, ops: [{ op: 'track-layout', at: 1, from: [['a2']], to: [['a2']] }] }), []);
  assert.deepEqual(checkLockedTracks({ before: LOCKED_VALUE, ops: [], after: LOCKED_VALUE }), []);

  /* assertUnlockedTracks uses the semantic comparison and keeps the typed error shape */
  assert.throws(
    () => assertUnlockedTracks({ before: LOCKED_VALUE, ops: unlockByProps, after: afterUnlock }),
    (err) => {
      assert.equal(err.code, 'locked-track');
      assert.equal(err.message, 'Track 1 is locked');
      assert.equal(err.exitCode, 1);
      assert.equal(err.where, 'tracks');
      assert.equal(err.data.code, 'locked-track');
      assert.equal(err.data.track, 1);
      assert.equal(err.data.trackIndex, 0);
      assert.equal(err.data.clipId, null);
      assert.equal(err.data.violations.length, 1);
      return true;
    },
  );
});

test('readPreserve is fail-closed for corrupt or invalid plans, warns when absent or not approved', async () => {
  const root = await project();
  try {
    const absent = await readPreserve(root);
    assert.equal(absent.status, 'absent');
    assert.deepEqual(absent.preserve, []);
    assert.deepEqual(absent.warnings, ['no-plan']);

    await writePlan(root, FACE_PRESERVE, { approved: false });
    const draft = await readPreserve(root);
    assert.equal(draft.status, 'draft');
    assert.deepEqual(draft.preserve, []);
    assert.deepEqual(draft.warnings, ['plan-not-approved']);

    await writePlan(root, FACE_PRESERVE);
    const approved = await readPreserve(root);
    assert.equal(approved.status, 'approved');
    assert.equal(approved.preserve.length, 1);
    assert.deepEqual(approved.warnings, []);

    /* unreadable / corrupt JSON must throw plan-invalid, never become no-plan */
    await writeFile(join(root, '.film', 'plan.json'), '{not json');
    await assert.rejects(() => readPreserve(root), (err) => errorOf(err, 'plan-invalid', 1, 'plan'));
    await assert.rejects(() => readPreserve(root), (err) => {
      assert.equal(err.data.code, 'plan-invalid');
      assert.equal(err.data.status, 'invalid');
      assert.equal(err.data.reason, 'bad-json');
      assert.equal(Array.isArray(err.data.problems) && err.data.problems.length > 0, true);
      return true;
    });

    /* valid JSON that fails plan validation is also invalid */
    const invalid = validPlan([{ clipId: 'ghost', sourceRange: [0, 1] }]);
    await writeFile(join(root, '.film', 'plan.json'), JSON.stringify(invalid, null, 2));
    await assert.rejects(() => readPreserve(root), (err) => {
      assert.equal(err instanceof AutoEditError, true);
      assert.equal(err.code, 'plan-invalid');
      assert.equal(err.exitCode, 1);
      assert.equal(err.where, 'plan');
      assert.equal(err.data.code, 'plan-invalid');
      assert.equal(err.data.status, 'invalid');
      assert.equal(err.data.problems.length > 0, true);
      return true;
    });

    /* other non-approved statuses warn; they do not throw */
    const rejected = validPlan(FACE_PRESERVE);
    rejected.status = 'rejected';
    rejected.decisions = [{ questionId: null, answer: 'reject', via: 'host', at: '2026-12-17T00:00:00.000Z', decidedBy: 'person' }];
    await writeFile(join(root, '.film', 'plan.json'), JSON.stringify(rejected, null, 2));
    const notApproved = await readPreserve(root);
    assert.equal(notApproved.status, 'rejected');
    assert.deepEqual(notApproved.preserve, []);
    assert.deepEqual(notApproved.warnings, ['plan-not-approved']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('corrupt plan fails dry-run and real apply without touching the film or asking the host', async () => {
  const root = await project();
  try {
    await writeFile(join(root, '.film', 'plan.json'), '{broken');
    let hostCalls = 0;
    const io = { authorize: async () => { hostCalls += 1; return { allowed: true }; } };

    await assert.rejects(() => runOpsWrite(root, {
      opId: 'op_corrupt_dry', ops: MOVE_FACE, dryRun: true, io,
    }), (err) => errorOf(err, 'plan-invalid', 1, 'plan'));
    assert.equal(hostCalls, 0);
    assert.equal((await filmOf(root)).hash, BASE_HASH);

    await assert.rejects(() => runOpsWrite(root, {
      opId: 'op_corrupt_real', ops: MOVE_FACE, requestedBaseHash: BASE_HASH, io,
    }), (err) => errorOf(err, 'plan-invalid', 1, 'plan'));
    assert.equal(hostCalls, 0);
    assert.equal((await filmOf(root)).hash, BASE_HASH);
    assert.equal(existsSync(join(root, '.film', 'ops.jsonl')), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('dry-run reports semantic preserve unknown hits and locked violations without writing; absent/draft warnings stay intact', async () => {
  const root = await project();
  try {
    await writePlan(root, FACE_PRESERVE);
    const styleOps = [{ op: 'props', edits: [{ clip: 'face', prop: 'style', value: 'opacity: 0' }] }];
    const dry = await runOpsWrite(root, { opId: 'op_style_dry', ops: styleOps, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.preserveHits.length, 1);
    assert.equal(dry.preserveHits[0].clipId, 'face');
    assert.equal(dry.preserveHits[0].reason, 'unknown');
    assert.equal(dry.locked.ok, true);
    assert.deepEqual(dry.locked.violations, []);
    assert.deepEqual(dry.lockedTracks, dry.locked);
    assert.deepEqual(dry.warnings, []);
    assert.equal((await filmOf(root)).hash, BASE_HASH);
    assert.equal(existsSync(join(root, '.film', 'ops.jsonl')), false);

    /* draft plan is not enforced and carries the plan-not-approved warning */
    await writePlan(root, FACE_PRESERVE, { approved: false });
    const draftDry = await runOpsWrite(root, { opId: 'op_draft_dry', ops: styleOps, dryRun: true });
    assert.deepEqual(draftDry.preserveHits, []);
    assert.deepEqual(draftDry.warnings, ['plan-not-approved']);

    /* no plan keeps no-plan */
    await rm(join(root, '.film', 'plan.json'));
    const noPlanDry = await runOpsWrite(root, { opId: 'op_noplan_dry', ops: MOVE_FACE, dryRun: true });
    assert.deepEqual(noPlanDry.warnings, ['no-plan']);
    assert.deepEqual(noPlanDry.preserveHits, []);
  } finally { await rm(root, { recursive: true, force: true }); }

  const lockedRoot = await project(lockedSample);
  try {
    const dry = await runOpsWrite(lockedRoot, {
      opId: 'op_locked_dry', ops: [{ op: 'props', edits: [{ clip: 'face', prop: 'volume', value: 0.5 }] }], dryRun: true,
    });
    assert.equal(dry.locked.ok, false);
    assert.equal(dry.lockedViolations.some((v) => v.track === 1 && v.reason === 'locked-track-changed'), true);
    assert.equal(dry.lockedTracks.violations.length, dry.lockedViolations.length);
    assert.equal((await filmOf(lockedRoot)).hash, LOCKED_HASH);
    assert.equal(existsSync(join(lockedRoot, '.film', 'ops.jsonl')), false);
  } finally { await rm(lockedRoot, { recursive: true, force: true }); }
});

test('successPayload and replay report managed from the receipt instead of hardcoding true', async () => {
  const falsePayload = successPayload({ opId: 'op_false', kind: 'commit', managed: false, durability: 'best-effort', warnings: ['durability-best-effort'] }, {});
  assert.equal(falsePayload.managed, false);
  assert.equal(falsePayload.durability, 'best-effort');
  assert.equal(falsePayload.receipt.managed, false);
  assert.equal(falsePayload.warnings.includes('durability-best-effort'), true);

  const truePayload = successPayload({ opId: 'op_true', kind: 'commit', managed: true, durability: 'synced' }, {});
  assert.equal(truePayload.managed, true);
  assert.equal(truePayload.durability, 'synced');

  const undefinedPayload = successPayload({ opId: 'op_undefined', kind: 'commit' }, {});
  assert.equal(undefinedPayload.managed, false);
  assert.equal(undefinedPayload.durability, null);

  const root = await project();
  try {
    const first = await runOpsWrite(root, { opId: 'op_managed', ops: MOVE_FACE, requestedBaseHash: BASE_HASH, io: { authorize: HOST } });
    assert.equal(first.managed, first.receipt.managed === true);
    assert.equal(first.durability, first.receipt.durability ?? null);
    const replay = await runOpsWrite(root, { opId: 'op_managed', ops: MOVE_FACE, requestedBaseHash: BASE_HASH, io: { authorize: HOST } });
    assert.equal(replay.replayed, true);
    assert.equal(replay.managed, replay.receipt.managed === true);
    assert.equal(replay.managed, first.managed);
    assert.equal(existsSync(join(root, '.film', 'ops.jsonl')), true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('undo: preserve hit and locked-track violations fail closed before host authorization', async () => {
  /* preserve violation: undo of an insert removes a clip the approved plan preserves */
  const root = await project();
  try {
    const inserted = await runOpsWrite(root, {
      opId: 'op_insert_new', ops: [{ op: 'insert', clip: { id: 'newclip', src: 'assets/talk.mp4', at: 1, time: [2, 4] } }],
      requestedBaseHash: BASE_HASH, io: { authorize: HOST },
    });
    assert.equal(inserted.ok, true);
    const afterInsert = await filmOf(root);
    assert.ok(afterInsert.value.tracks.some((t) => t.clips.some((c) => c.id === 'newclip')));
    await writePlan(root, [{ clipId: 'newclip', sourceRange: [2, 4] }], { baseRev: afterInsert.hash });
    let hostCalls = 0;
    await assert.rejects(() => runUndo(root, {
      targetOpId: 'op_insert_new',
      io: { authorize: async () => { hostCalls += 1; return { allowed: true }; } },
    }), (err) => {
      assert.equal(err.code, 'preserve-hit');
      assert.equal(err.exitCode, 4);
      assert.equal(err.where, 'preserve');
      assert.equal(err.retryable, false);
      assert.equal(err.data.code, 'preserve-hit');
      assert.equal(err.data.preserveHits[0].clipId, 'newclip');
      assert.equal(err.data.preserveHits[0].reason, 'removed');
      assert.equal(err.data.hits.length, 1);
      return true;
    });
    assert.equal(hostCalls, 0);
    assert.equal((await filmOf(root)).hash, afterInsert.hash);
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
    let hostCalls = 0;
    await assert.rejects(() => runUndo(lockedRoot, {
      targetOpId: 'op_move_then_lock',
      io: { authorize: async () => { hostCalls += 1; return { allowed: true }; } },
    }), (err) => {
      assert.equal(err.code, 'locked-track');
      assert.equal(err.exitCode, 1);
      assert.equal(err.where, 'tracks');
      assert.equal(err.data.track, 1);
      assert.equal(err.data.trackIndex, 0);
      assert.equal(err.data.violations.some((v) => v.trackIndex === 0), true);
      return true;
    });
    assert.equal(hostCalls, 0);
    assert.equal((await filmOf(lockedRoot)).hash, lockedFilm.hash);
  } finally { await rm(lockedRoot, { recursive: true, force: true }); }
});

test('undo projection verification: skipped fields do not skip verifying the applied fields', async () => {
  /* target commit changes a2 at 0 -> 1 and volume (default) -> 0.5; a later commit reverts volume, so undo skips
     volume and must still restore + verify the clip position */
  const root = await project();
  try {
    const targetOps = [{ op: 'props', edits: [{ clip: 'a2', prop: 'at', value: 1 }, { clip: 'a2', prop: 'volume', value: 0.5 }] }];
    await runOpsWrite(root, { opId: 'op_target', ops: targetOps, requestedBaseHash: BASE_HASH, io: { authorize: HOST } });
    const changed = await filmOf(root);
    assert.equal(changed.value.tracks[1].clips.find((c) => c.id === 'a2').at, 1);
    await runOpsWrite(root, {
      opId: 'op_revert_volume', ops: [{ op: 'props', edits: [{ clip: 'a2', prop: 'volume', value: null }] }],
      requestedBaseHash: changed.hash, io: { authorize: HOST },
    });
    const undone = await runUndo(root, { targetOpId: 'op_target', io: { authorize: HOST } });
    assert.equal(undone.ok, true);
    assert.equal(undone.kind, 'undo');
    assert.equal(undone.skipped.some((s) => s.clipId === 'a2' && s.field === 'volume' && s.reason === 'already-before'), true);
    const restored = await filmOf(root);
    const a2 = restored.value.tracks[1].clips.find((c) => c.id === 'a2');
    assert.equal(Number(a2.at) || 0, 0);
    assert.equal(a2.volume, undefined);
  } finally { await rm(root, { recursive: true, force: true }); }

  /* failure case: tamper the target evidence so the skipped-field undo restores a wrong raw value; verification
     must fail with undo-blocked instead of being skipped */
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
    let hostCalls = 0;
    await assert.rejects(() => runUndo(badRoot, {
      targetOpId: 'op_target_bad',
      io: { authorize: async () => { hostCalls += 1; return { allowed: true }; } },
    }), (err) => {
      assert.equal(err.code, 'undo-blocked');
      assert.equal(err.exitCode, 4);
      assert.equal(err.where, 'undo');
      assert.equal(err.data.code, 'undo-blocked');
      assert.equal(err.data.blocked[0].reason, 'verification-failed');
      return true;
    });
    assert.equal(hostCalls, 0);
    assert.equal((await filmOf(badRoot)).hash, current.hash);
  } finally { await rm(badRoot, { recursive: true, force: true }); }
});

test('nested expect guards match dotted, bracket, nested-object and selector paths consistently', () => {
  const guardOps = MOVE_FACE;
  assert.doesNotThrow(() => assertExpectGuards(BASE_VALUE, guardOps, {
    face: {
      src: 'assets/talk.mp4', at: 0, time: [2, 10.73], track: 0,
      'tracks.0.clips.1.at': 8.73,
      'tracks[0].clips[1].src': 'assets/door.mp4',
      'clip.at': 0,
      'clip.time': [2, 10.73],
      'clip.track': 0,
    },
  }));
  assert.doesNotThrow(() => assertExpectGuards(BASE_VALUE, guardOps, {
    face: { clip: { at: 0, time: [2, 10.73], track: 0 }, tracks: { 0: { clips: { 1: { at: 8.73, time: [12, 15.27] } } } } },
  }));
  assert.doesNotThrow(() => assertExpectGuards(BASE_VALUE, guardOps, {
    face: { path: 'tracks.0.clips.1.at', expected: 8.73 },
  }));

  assert.throws(() => assertExpectGuards(BASE_VALUE, guardOps, { face: { 'tracks.0.clips.1.at': 99 } }), (err) => {
    assert.equal(err.code, 'guard-failed');
    assert.equal(err.exitCode, 3);
    assert.equal(err.where, 'expect');
    assert.equal(err.retryable, true);
    assert.equal(err.data.code, 'guard-failed');
    assert.equal(err.data.failed[0].clipId, 'face');
    assert.equal(err.data.failed[0].field, 'tracks.0.clips.1.at');
    assert.equal(err.data.failed[0].expected, 99);
    assert.equal(err.data.failed[0].actual, 8.73);
    return true;
  });

  assert.throws(() => assertExpectGuards(BASE_VALUE, guardOps, {
    face: { clip: { at: 3 }, tracks: { 0: { clips: { 0: { time: [2, 99] } } } } },
  }), (err) => {
    assert.equal(err.code, 'guard-failed');
    const fields = err.data.failed.map((f) => f.field);
    assert.deepEqual(fields.includes('clip.at'), true);
    assert.deepEqual(fields.includes('tracks.0.clips.0.time'), true);
    const atFailure = err.data.failed.find((f) => f.field === 'clip.at');
    assert.equal(atFailure.expected, 3);
    assert.equal(atFailure.actual, 0);
    return true;
  });

  /* legacy failure shape stays intact */
  assert.throws(() => assertExpectGuards(BASE_VALUE, guardOps, { face: { src: 'assets/door.mp4', track: 9 } }), (err) => {
    assert.equal(err.data.failed[0].field, 'src');
    assert.equal(err.data.failed[0].expected, 'assets/door.mp4');
    assert.equal(err.data.failed[1].field, 'track');
    assert.equal(err.data.failed[1].expected, 9);
    return true;
  });
});

test('host delegation denial maps to exit 4 with a clear code while legacy unauthorized stays exit 1', async () => {
  const root = await project();
  try {
    const ops = MOVE_FACE;
    const destructive = [];
    await assert.rejects(() => prepareAuthorization({
      root, io: { authorize: async () => ({ authorized: false, reason: 'delegation-required' }) },
      action: 'edit.apply', opId: 'op_delegation', baseHash: BASE_HASH, ops, destructive,
    }), (err) => {
      assert.equal(err.code, 'delegation-required');
      assert.equal(err.exitCode, 4);
      assert.equal(err.where, 'authorize');
      assert.equal(err.data.code, 'delegation-required');
      assert.equal(typeof err.message, 'string');
      return true;
    });
    await assert.rejects(() => prepareAuthorization({
      root, io: { authorize: async () => ({ authorized: false, reason: 'delegation-required: run from terminal' }) },
      action: 'edit.apply', opId: 'op_delegation2', baseHash: BASE_HASH, ops, destructive,
    }), (err) => {
      assert.equal(err.code, 'delegation-required');
      assert.equal(err.exitCode, 4);
      return true;
    });
    await assert.rejects(() => prepareAuthorization({
      root, io: { authorize: async () => ({ allowed: false, code: 'unauthorized', message: 'not allowed' }) },
      action: 'edit.apply', opId: 'op_denied', baseHash: BASE_HASH, ops, destructive,
    }), (err) => {
      assert.equal(err.code, 'unauthorized');
      assert.equal(err.exitCode, 1);
      return true;
    });

    /* through apply: guard passes, host denial surfaces as typed delegation exit 4 without writing */
    await assert.rejects(() => runOpsWrite(root, {
      opId: 'op_delegation_apply', ops, requestedBaseHash: BASE_HASH,
      io: { authorize: async () => ({ authorized: false, reason: 'delegation-required' }) },
    }), (err) => {
      assert.equal(err.code, 'delegation-required');
      assert.equal(err.exitCode, 4);
      return true;
    });
    assert.equal((await filmOf(root)).hash, BASE_HASH);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('runGuard combines preserve and locked checks and throws preserve-hit before locked-track', async () => {
  const root = await project(lockedSample);
  try {
    await writePlan(root, FACE_PRESERVE, { baseRev: LOCKED_HASH });
    const ops = [{ op: 'props', edits: [{ clip: 'face', prop: 'style', value: 'opacity: 0' }, { clip: 'face', prop: 'locked', value: false }] }];
    const before = LOCKED_VALUE;
    const after = applyOps(structuredClone(before), ops);
    const report = await runGuard({ root, before, after, ops });
    assert.equal(report.ok, false);
    assert.equal(report.preserve.status, 'approved');
    assert.deepEqual(report.preserve.warnings, []);
    assert.equal(report.preserveHits[0].reason, 'unknown');
    assert.equal(report.lockedViolations[0].reason, 'locked-track-changed');

    await assert.rejects(() => runGuard({ root, before, after, ops, throwOnHit: true }), (err) => {
      assert.equal(err.code, 'preserve-hit');
      assert.equal(err.exitCode, 4);
      assert.equal(err.where, 'preserve');
      assert.equal(err.data.preserveHits[0].clipId, 'face');
      assert.equal(err.data.hits.length, 1);
      return true;
    });

    /* only locked violation: locked-track exit 1 is thrown when preserve is clean */
    await writePlan(root, [], { baseRev: LOCKED_HASH });
    await assert.rejects(() => runGuard({ root, before, after, ops, throwOnHit: true }), (err) => {
      assert.equal(err.code, 'locked-track');
      assert.equal(err.exitCode, 1);
      assert.equal(err.where, 'tracks');
      assert.equal(err.data.track, 1);
      assert.equal(err.data.trackIndex, 0);
      assert.equal(err.data.violations.some((v) => v.reason === 'locked-track-changed'), true);
      return true;
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function writeTask(root, requirements, scope = { axis: 'project' }) {
  const created = await createTask(root, {
    schema: TASK_INPUT_SCHEMA, originRef: 'turn-1', goal: 'Keep the voice', scope,
    requirements, preferences: [], deliverables: [{ kind: 'project' }],
  }, { now: Date.UTC(2026, 11, 17, 8, 0, 0) });
  return created.taskId;
}

test('T3 task preserve-audio requirements block dry-run and apply with unified hits schema', async () => {
  const root = await project();
  try {
    const taskId = await writeTask(root, [{ id: 'voice', kind: 'preserve-audio', clip: 'a2', range: [2, 3] }]);
    const cases = [
      ['volume', [{ op: 'props', edits: [{ clip: 'a2', prop: 'volume', value: 0.2 }] }], 'volume'],
      ['shorten', [{ op: 'props', edits: [{ clip: 'a2', prop: 'end', value: 2.5 }] }], 'range'],
      ['remove', [{ op: 'remove', clip: 'a2' }], 'clip'],
      ['mute', [{ op: 'track', track: 1, field: 'muted', value: true }], 'track.muted'],
      ['move', [{ op: 'move', clip: 'a2', at: 0.5 }], 'range'],
    ];
    for (const [label, ops, property] of cases) {
      const beforeHtml = await readFile(join(root, 'film.html'), 'utf8');
      for (const dryRun of [true, false]) {
        await assert.rejects(() => runOpsWrite(root, {
          io: { authorize: HOST }, opId: `op_t3_${label}_${dryRun}`, ops, requestedBaseHash: BASE_HASH, dryRun, taskId, baseRequired: true,
        }), (err) => {
          assert.equal(err.code, 'preserve-hit', `${label} dryRun=${dryRun}`);
          assert.equal(err.exitCode, 4);
          assert.equal(err.retryable, false);
          const hit = err.data.hits[0];
          assert.equal(hit.requirementId, 'voice');
          assert.equal(hit.source, 'task');
          assert.equal(hit.object.clipId, 'a2');
          if (property) assert.equal(hit.property, property);
          assert.ok('before' in hit && 'after' in hit && 'range' in hit);
          assert.deepEqual(hit.range, [2, 3]);
          assert.ok(hit.severity === 'block' || hit.severity === 'unknown');
          return true;
        }, `${label} dryRun=${dryRun}`);
      }
      assert.equal(await readFile(join(root, 'film.html'), 'utf8'), beforeHtml, `film unchanged for ${label}`);
    }
    /* an unprotected clip can still change */
    const ok = await runOpsWrite(root, {
      io: { authorize: HOST }, opId: 'op_t3_ok', ops: [{ op: 'props', edits: [{ clip: 'door', prop: 'at', value: 9 }] }],
      requestedBaseHash: BASE_HASH, dryRun: true, taskId, baseRequired: true,
    });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.hits, []);
    assert.equal(ok.checked.task, taskId);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('T3 plan and task hits are both listed; half-open range boundaries do not intersect', async () => {
  /* a2 covers timeline [0,12); add vo2 starting exactly at the protected window end [1,2) */
  const withVo = structuredClone(sampleValue);
  withVo.tracks[1].clips.push({ id: 'vo2', src: 'assets/talk.mp4', sound: true, at: 1, time: [4, 5] });
  const root = await project(withVo);
  try {
    const taskId = await writeTask(root, [{ id: 'voice', kind: 'preserve-audio', clip: 'a2', range: [2, 3] }]);
    await writePlan(root, [{ clipId: 'face', sourceRange: [2, 10.73] }]);
    /* changing vo2 (timeline [1,2)) does not touch protected source [2,3) → timeline [0,1) */
    const beforeValue = readFilmFile(await readFile(join(root, 'film.html'), 'utf8')).value;
    const boundaryOps = [{ op: 'props', edits: [{ clip: 'vo2', prop: 'volume', value: 0.4 }] }];
    const boundary = await runGuard({
      root, before: beforeValue, after: applyOps(structuredClone(withVo), boundaryOps), ops: boundaryOps, taskId,
    });
    assert.equal(boundary.ok, true);
    assert.deepEqual(boundary.hits, []);
    /* both task and plan sources are listed together */
    const ops = [{ op: 'props', edits: [{ clip: 'a2', prop: 'volume', value: 0.1 }] }, { op: 'remove', clip: 'face' }];
    const before = readFilmFile(await readFile(join(root, 'film.html'), 'utf8')).value;
    const after = applyOps(structuredClone(before), ops);
    const report = await runGuard({ root, before, after, ops, taskId });
    assert.equal(report.ok, false);
    assert.equal(report.hits.some((h) => h.source === 'task'), true);
    assert.equal(report.hits.some((h) => h.source === 'plan'), true);
    assert.ok(report.hits.every((h) => h.requirementId && h.object && h.property && 'before' in h && 'after' in h && 'range' in h && h.severity));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('T3 unknown requirement kinds block related writes with severity unknown', async () => {
  const root = await project();
  try {
    const taskId = await writeTask(root, [{ id: 'look', kind: 'preserve-visual', clip: 'face' }]);
    const ops = [{ op: 'move', clip: 'door', at: 9 }];
    const before = readFilmFile(await readFile(join(root, 'film.html'), 'utf8')).value;
    const after = applyOps(structuredClone(before), ops);
    await assert.rejects(() => runGuard({ root, before, after, ops, taskId, throwOnHit: true }), (err) => {
      assert.equal(err.code, 'preserve-hit');
      assert.equal(err.exitCode, 4);
      const hit = err.data.hits.find((h) => h.requirementId === 'look');
      assert.ok(hit);
      assert.equal(hit.source, 'task');
      assert.equal(hit.severity, 'unknown');
      return true;
    });
    /* no semantic change → no hit */
    const quiet = await runGuard({ root, before, after: structuredClone(before), ops: [], taskId });
    assert.equal(quiet.ok, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('T4 preserve-file baseline-required and file-changed hits block dry-run and apply', async () => {
  const root = await project();
  try {
    const taskId = await writeTask(root, [{ id: 'notes', kind: 'preserve-file', path: 'captions/zh.vtt' }]);
    const ops = MOVE_FACE;
    const beforeHtml = await readFile(join(root, 'film.html'), 'utf8');
    for (const dryRun of [true, false]) {
      await assert.rejects(() => runOpsWrite(root, {
        io: { authorize: HOST }, opId: `op_t4_unbound_${dryRun}`, ops, requestedBaseHash: BASE_HASH, dryRun, taskId, baseRequired: true,
      }), (err) => {
        assert.equal(err.code, 'preserve-hit');
        assert.equal(err.exitCode, 4);
        assert.equal(err.data.reason, 'baseline-required');
        assert.equal(err.data.requirementId, 'notes');
        assert.equal(err.data.path, 'captions/zh.vtt');
        assert.equal(err.data.nextActions[0], 'bind-file');
        const hit = err.data.hits[0];
        assert.equal(hit.requirementId, 'notes');
        assert.equal(hit.source, 'task');
        assert.equal(hit.property, 'file-sha256');
        assert.equal(hit.severity, 'block');
        return true;
      });
    }
    assert.equal(await readFile(join(root, 'film.html'), 'utf8'), beforeHtml);
    const sha = createHash('sha256').update('WEBVTT\n').digest('hex');
    const boundTask = await writeTask(root, [{ id: 'notes', kind: 'preserve-file', path: 'captions/zh.vtt', sha256: sha }]);
    const ok = await runOpsWrite(root, {
      io: { authorize: HOST }, opId: 'op_t4_bound_ok', ops, requestedBaseHash: BASE_HASH, dryRun: true, taskId: boundTask, baseRequired: true,
    });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.hits, []);
    await writeFile(join(root, 'captions', 'zh.vtt'), 'WEBVTT\n00:00.000 --> 00:01.000\nhi\n');
    for (const dryRun of [true, false]) {
      await assert.rejects(() => runOpsWrite(root, {
        io: { authorize: HOST }, opId: `op_t4_changed_${dryRun}`, ops, requestedBaseHash: BASE_HASH, dryRun, taskId: boundTask, baseRequired: true,
      }), (err) => {
        assert.equal(err.code, 'preserve-hit');
        assert.equal(err.exitCode, 4);
        assert.equal(err.data.reason, 'file-changed');
        assert.equal(err.data.expected, sha);
        const hit = err.data.hits[0];
        assert.equal(hit.requirementId, 'notes');
        assert.equal(hit.source, 'task');
        assert.equal(hit.property, 'file-sha256');
        assert.equal(hit.severity, 'block');
        assert.equal(hit.expected, sha);
        assert.notEqual(hit.actual, sha);
        return true;
      });
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('preserve guard: box/size changes are unknown and open-ended source clips cover to infinity', async () => {
  for (const [key, value] of [['box', { x: 4000, y: 0 }], ['size', { w: 1, h: 1 }]]) {
    const hidden = structuredClone(BASE_VALUE);
    hidden.tracks[0].clips[0][key] = value;
    const hit = preserveHitsFor(BASE_VALUE, hidden, null, FACE_PRESERVE)[0];
    assert.equal(hit?.reason, 'unknown', `changing ${key} must be an unknown hit`);
  }

  const openValue = structuredClone(sampleValue);
  openValue.tracks[1].clips[0] = { id: 'a2', src: 'assets/talk.mp4', sound: true, time: [2] };
  const openRoot = await project(openValue);
  try {
    const taskId = await writeTask(openRoot, [{ id: 'voice', kind: 'preserve-audio', clip: 'a2', range: [2, 50] }]);
    const before = readFilmFile(await readFile(join(openRoot, 'film.html'), 'utf8')).value;
    const trimOps = [{ op: 'props', edits: [{ clip: 'a2', prop: 'end', value: 20 }] }];
    const after = applyOps(structuredClone(before), trimOps);
    const report = await runGuard({ root: openRoot, before, after, ops: trimOps, taskId });
    assert.equal(report.ok, false, JSON.stringify(report.hits));
    assert.equal(report.hits.some((h) => h.requirementId === 'voice' && h.reason === 'range-uncovered'), true, JSON.stringify(report.hits));
  } finally { await rm(openRoot, { recursive: true, force: true }); }
});

test('runGuard enforces task scope and fails closed for an explicit unknown taskId', async () => {
  const root = await project();
  try {
    const taskId = await writeTask(root, [{ id: 'voice', kind: 'preserve-audio', clip: 'a2', range: [2, 3] }], { axis: 'timeline', range: [0, 13], clips: ['door'] });
    const before = readFilmFile(await readFile(join(root, 'film.html'), 'utf8')).value;
    const outsideOps = [{ op: 'props', edits: [{ clip: 'face', prop: 'volume', value: 0.5 }] }];
    const outsideAfter = applyOps(structuredClone(before), outsideOps);
    const scoped = await runGuard({ root, before, after: outsideAfter, ops: outsideOps, taskId });
    assert.equal(scoped.ok, false, JSON.stringify(scoped));
    assert.equal(scoped.hits.some((h) => h.source === 'scope' && h.reason === 'out-of-scope' && h.property === 'clip'), true, JSON.stringify(scoped.hits));
    assert.ok(scoped.checked.scope);
    const insideOps = [{ op: 'props', edits: [{ clip: 'door', prop: 'volume', value: 0.5 }] }];
    const insideAfter = applyOps(structuredClone(before), insideOps);
    const inside = await runGuard({ root, before, after: insideAfter, ops: insideOps, taskId });
    assert.equal(inside.ok, true, JSON.stringify(inside.hits));

    await assert.rejects(() => runGuard({ root, before, after: insideAfter, ops: insideOps, taskId: 't_missing' }), (err) => {
      assert.equal(err instanceof AutoEditError, true);
      assert.ok(['task-missing', 'task-not-found'].includes(err.code), `unexpected code ${err.code}`);
      return true;
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('prepareAuthorization forwards io.policyRev in the request policy and omits it when absent', async () => {
  const root = await project();
  try {
    let seen = null;
    await prepareAuthorization({
      root, io: { authorize: async (req) => { seen = req; return { allowed: true }; }, policyRev: 'rev-42' },
      action: 'edit.apply', opId: 'op_rev', baseHash: BASE_HASH, ops: MOVE_FACE, destructive: [],
    });
    assert.equal(seen.policy.policyRev, 'rev-42');
    assert.equal(seen.policy.mode, seen.mode);
    await prepareAuthorization({
      root, io: { authorize: async (req) => { seen = req; return { allowed: true }; } },
      action: 'edit.apply', opId: 'op_rev2', baseHash: BASE_HASH, ops: MOVE_FACE, destructive: [],
    });
    assert.equal('policyRev' in seen.policy, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
