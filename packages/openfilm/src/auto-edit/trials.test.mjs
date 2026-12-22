import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, stat, utimes } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filmHtml, readFilmFile } from '../film-doc.mjs';
import { applyOps } from '../../studio/server/ops.mjs';
import { filmHashOf, filmContentHashOf, AUTO_EDIT_DIR, sha256Hex, canonicalJson } from './core.mjs';
import { TASK_INPUT_SCHEMA, createTask } from './tasks.mjs';
import {
  createTrial, proposeCandidate, propose, getCandidate, trialStatus, listTrialCandidates, refreshCandidate,
  discardCandidate, discard, compareTrial, compare, commitCandidate, undoCommitted, mapAnchorToTimeline,
  TRIAL_SCHEMA, CANDIDATE_SCHEMA, trialDir, candidateDir,
} from './trials.mjs';
import { readOpsLedger } from './commit.mjs';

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
const OPS_A = [
  { op: 'props', edits: [
    { clip: 'face', prop: 'end', value: 10.4 },
    { clip: 'door', prop: 'at', value: 8.4 },
    { clip: 'door', prop: 'start', value: 11.67 },
  ] },
];
const OPS_B = [
  { op: 'props', edits: [
    { clip: 'face', prop: 'end', value: 10.6 },
    { clip: 'door', prop: 'at', value: 8.6 },
    { clip: 'door', prop: 'start', value: 11.87 },
  ] },
];

const HOST = async (req) => ({ allowed: true, mode: req.mode, actor: req.actor, reasons: ['host-allowed'] });

function planDoc(preserve, baseRev = filmHashOf(BASE_HTML)) {
  return {
    schema: 'openfilm.plan/0', revision: 1, status: 'approved',
    createdAt: '2026-12-17T00:00:00.000Z', updatedAt: '2026-12-17T00:00:00.000Z',
    goal: 'Keep the voice', baseRev, preserve,
    decisions: [{ questionId: null, answer: 'approve', via: 'host', at: '2026-12-17T00:00:00.000Z', decidedBy: 'person' }],
  };
}

async function project(value = sampleValue) {
  const root = await mkdtemp(join(tmpdir(), 'openfilm-trials-'));
  await mkdir(join(root, 'assets'), { recursive: true });
  await mkdir(join(root, 'captions'), { recursive: true });
  await writeFile(join(root, 'film.html'), filmHtml(value, ''));
  await writeFile(join(root, 'assets', 'talk.mp4'), 'talk');
  await writeFile(join(root, 'assets', 'door.mp4'), 'door');
  await writeFile(join(root, 'captions', 'zh.vtt'), 'WEBVTT\n');
  return root;
}

async function makeTask(root, now = Date.UTC(2026, 11, 17, 8, 0, 0)) {
  const created = await createTask(root, {
    schema: TASK_INPUT_SCHEMA, originRef: 'turn-1', goal: 'Tighten the opening', scope: { axis: 'timeline', range: [8, 11] },
    requirements: [{ id: 'voice', kind: 'preserve-audio', clip: 'a2', range: [8, 11] }],
    preferences: [], deliverables: [{ kind: 'project' }],
  }, { now });
  return created.taskId;
}

async function setup(now = Date.UTC(2026, 11, 17, 8, 0, 0)) {
  const root = await project();
  const taskId = await makeTask(root, now);
  const trial = await createTrial(root, { taskId, baseHash: filmHashOf(BASE_HTML), now });
  return { root, taskId, trial };
}

test('createTrial writes base.html and trial.json, requires the current full base hash and existing task', async () => {
  const root = await project();
  try {
    const taskId = await makeTask(root);
    const trial = await createTrial(root, { taskId, baseHash: filmHashOf(BASE_HTML), trialId: 'tr1', now: 1 });
    assert.equal(trial.schema, TRIAL_SCHEMA);
    assert.equal(trial.trialId, 'tr1');
    assert.equal(trial.taskId, taskId);
    assert.equal(trial.baseHash, filmHashOf(BASE_HTML));
    assert.equal(trial.baseRev, filmHashOf(BASE_HTML).slice(7, 23));
    assert.equal(trial.taskRev, 1);
    assert.equal(await readFile(join(root, AUTO_EDIT_DIR, 'tasks', taskId, 'trials', 'tr1', 'base.html'), 'utf8'), BASE_HTML);
    const tj = JSON.parse(await readFile(join(trialDir(root, taskId, 'tr1'), 'trial.json'), 'utf8'));
    assert.equal(tj.trialId, 'tr1');
    assert.equal(tj.baseHash, filmHashOf(BASE_HTML));
    assert.equal(tj.createdAt, new Date(1).toISOString());
    // a stale base hash conflicts with exit code 3 and writes nothing
    await assert.rejects(() => createTrial(root, { taskId, baseHash: `sha256:${'0'.repeat(64)}`, trialId: 'tr2' }), (e) => {
      assert.equal(e.code, 'base-stale');
      assert.equal(e.exitCode, 3);
      assert.equal(e.data.filmRev, trial.baseRev);
      return true;
    });
    assert.equal(existsSync(trialDir(root, taskId, 'tr2')), false);
    // duplicate trial id
    await assert.rejects(() => createTrial(root, { taskId, baseHash: filmHashOf(BASE_HTML), trialId: 'tr1' }), (e) => e.code === 'id-exists' && e.exitCode === 2);
    // missing task
    await assert.rejects(() => createTrial(root, { taskId: 't_missing', baseHash: filmHashOf(BASE_HTML) }), (e) => e.code === 'task-missing');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('propose creates immutable independent candidates A and B without touching the main film', async () => {
  const { root, taskId, trial } = await setup();
  try {
    assert.equal(propose, proposeCandidate);
    assert.equal(compare, compareTrial);
    assert.equal(discard, discardCandidate);
    const cA = await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'cA', ops: OPS_A, now: 10 });
    const cB = await propose(root, { trialId: trial.trialId, candidateId: 'cB', ops: OPS_B, now: 11 });
    assert.equal(cA.schema, CANDIDATE_SCHEMA);
    assert.equal(cA.state, 'proposed');
    assert.equal(cA.trialId, trial.trialId);
    assert.equal(cA.taskId, taskId);
    assert.equal(cA.baseHash, trial.baseHash);
    assert.equal(cA.baseRev, trial.baseRev);
    assert.equal(cA.reviewed, false);
    assert.ok(Array.isArray(cA.changed) && cA.changed.length > 0);
    assert.ok(cA.changed.some((/** @type {any} */ c) => c.clipId === 'face'));
    assert.ok(cA.diff && Array.isArray(cA.diff.changed));
    assert.equal(cA.classes.shortened.some((c) => c.clipId === 'face'), true);
    assert.deepEqual(cA.unchangedBindings, ['a2', 'captions/zh.vtt']);
    assert.deepEqual(cA.affectedRanges, cA.classes ? cA.affectedRanges : []);
    assert.match(cA.candidateHash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(cA.candidateRev, cA.candidateHash.slice(7, 23));
    assert.match(cA.requestHash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(cB.candidateId, 'cB');
    assert.notEqual(cA.candidateHash, cB.candidateHash);
    // predecessor chain is recorded only on refresh
    assert.equal('parentCandidateId' in cA, false);
    // baseline bytes unchanged; candidate snapshots differ
    assert.equal(await readFile(join(root, 'film.html'), 'utf8'), BASE_HTML);
    const filmA = await readFile(join(candidateDir(root, taskId, trial.trialId, 'cA'), 'film.html'), 'utf8');
    const filmB = await readFile(join(candidateDir(root, taskId, trial.trialId, 'cB'), 'film.html'), 'utf8');
    assert.notEqual(filmA, BASE_HTML);
    assert.notEqual(filmA, filmB);
    assert.equal(filmHashOf(filmA), cA.candidateHash);
    const stored = JSON.parse(await readFile(join(candidateDir(root, taskId, trial.trialId, 'cA'), 'candidate.json'), 'utf8'));
    assert.equal(stored.schema, CANDIDATE_SCHEMA);
    assert.equal(stored.state, 'proposed');
    assert.equal(stored.candidateHash, cA.candidateHash);
    const deps = JSON.parse(await readFile(join(candidateDir(root, taskId, trial.trialId, 'cA'), 'dependencies.json'), 'utf8'));
    assert.equal(deps.candidateId, 'cA');
    assert.ok(deps.refs.some((r) => r.path === 'assets/talk.mp4'));
    assert.ok(deps.refs.some((r) => r.path === 'captions/zh.vtt'));
    // candidate ids are unique project-wide, and existing ids are refused
    await assert.rejects(() => proposeCandidate(root, { trialId: trial.trialId, candidateId: 'cA', ops: OPS_B }), (e) => e.code === 'id-exists' && e.exitCode === 2);
    const trial2 = await createTrial(root, { taskId, baseHash: filmHashOf(BASE_HTML), trialId: 'tr2' });
    await assert.rejects(() => proposeCandidate(root, { trialId: trial2.trialId, candidateId: 'cA', ops: OPS_B }), (e) => e.code === 'id-exists' && e.exitCode === 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('candidates are immutable snapshots and state derives proposed, stale, discarded', async () => {
  const { root, taskId, trial } = await setup();
  try {
    const cA = await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'cA', ops: OPS_A, now: 10 });
    const before = await readFile(join(candidateDir(root, taskId, trial.trialId, 'cA'), 'film.html'), 'utf8');
    const cj = await readFile(join(candidateDir(root, taskId, trial.trialId, 'cA'), 'candidate.json'), 'utf8');
    const got = await getCandidate(root, 'cA');
    assert.equal(got.state, 'proposed');
    assert.equal(got.candidateHash, cA.candidateHash);
    const list = await listTrialCandidates(root, trial.trialId);
    assert.deepEqual(list.map((c) => c.candidateId), ['cA']);
    const st = await trialStatus(root, trial.trialId);
    assert.equal(st.status, 'active');
    assert.equal(st.stale, false);
    assert.equal(st.counts.proposed, 1);
    // a main edit makes the candidate stale without rewriting its snapshot
    const newerValue = structuredClone(sampleValue);
    newerValue.tracks[1].clips[0].volume = 0.25;
    const newer = filmHtml(newerValue, BASE_HTML);
    await writeFile(join(root, 'film.html'), newer);
    const stale = await getCandidate(root, 'cA');
    assert.equal(stale.state, 'stale');
    assert.equal(stale.stateReason, 'film-changed');
    assert.equal(await readFile(join(candidateDir(root, taskId, trial.trialId, 'cA'), 'film.html'), 'utf8'), before);
    assert.equal(await readFile(join(candidateDir(root, taskId, trial.trialId, 'cA'), 'candidate.json'), 'utf8'), cj);
    // discard writes a marker only; a discarded candidate stays discarded and is not discardable twice with error
    const dropped = await discardCandidate(root, 'cA', { now: 20, reason: 'not needed' });
    assert.equal(dropped.state, 'discarded');
    assert.equal(dropped.discardedAt, new Date(20).toISOString());
    assert.equal(await readFile(join(candidateDir(root, taskId, trial.trialId, 'cA'), 'film.html'), 'utf8'), before);
    const again = await discard(root, 'cA');
    assert.equal(again.state, 'discarded');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('refresh replays ops onto the newer film as a new candidate with parentCandidateId', async () => {
  const { root, taskId, trial } = await setup();
  try {
    const cA = await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'cA', ops: OPS_A, now: 10 });
    const filmA = await readFile(join(candidateDir(root, taskId, trial.trialId, 'cA'), 'film.html'), 'utf8');
    // a later main edit that keeps the same clips: change the voice clip's volume on the main film
    const newerValue = structuredClone(sampleValue);
    newerValue.tracks[1].clips[0].volume = 0.5;
    const newerText = filmHtml(newerValue, BASE_HTML);
    if (newerText === BASE_HTML) throw new Error('test setup: newer text must differ');
    await writeFile(join(root, 'film.html'), newerText);
    assert.equal((await getCandidate(root, 'cA')).state, 'stale');
    const fresh = await refreshCandidate(root, 'cA', { candidateId: 'cA2', now: 30 });
    assert.equal(fresh.candidateId, 'cA2');
    assert.equal(fresh.parentCandidateId, 'cA');
    assert.equal(fresh.baseHash, filmHashOf(newerText));
    assert.equal(fresh.trialId, trial.trialId);
    assert.equal(fresh.state, 'proposed');
    assert.deepEqual(fresh.ops, cA.ops);
    assert.notEqual(fresh.candidateHash, cA.candidateHash);
    // old candidate untouched and still stale
    assert.equal(await readFile(join(candidateDir(root, taskId, trial.trialId, 'cA'), 'film.html'), 'utf8'), filmA);
    assert.equal((await getCandidate(root, 'cA')).state, 'stale');
    assert.equal((await getCandidate(root, 'cA2')).state, 'proposed');
    // a proposed candidate on the current base replays itself unchanged
    const self = await refreshCandidate(root, 'cA2', { candidateId: 'cA3' });
    assert.equal(self.candidateId, 'cA2');
    assert.equal(self.replayed, true);
    assert.equal(existsSync(join(candidateDir(root, taskId, trial.trialId, 'cA3'), 'candidate.json')), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('compare maps the a2 anchor to window [7.73, 9.73], reports missing and ambiguous anchors, and follows speed', async () => {
  const { root, trial } = await setup();
  try {
    await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'cA', ops: OPS_A });
    await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'cB', ops: OPS_B });
    const res = await compareTrial(root, {
      trialId: trial.trialId, targets: ['base', 'cA', 'cB'],
      anchor: { clipId: 'a2', sourceTime: 10.73, before: 1, after: 1 },
    });
    assert.equal(res.ok, true);
    assert.equal(res.status, 'ok');
    assert.deepEqual(res.windows.base, [7.73, 9.73]);
    assert.deepEqual(res.windows.cA, [7.73, 9.73]);
    assert.deepEqual(res.windows.cB, [7.73, 9.73]);
    const base = res.targets.find((t) => t.target === 'base');
    assert.equal(base.status, 'ok');
    assert.equal(base.timelineTime, 8.73);
    assert.deepEqual(base.sourceRange, [2, 14]);
    // flat anchor fields work too
    const flat = await compare(root, { trialId: trial.trialId, targets: ['base'], clipId: 'a2', sourceTime: 10.73, before: 1, after: 1 });
    assert.deepEqual(flat.windows.base, [7.73, 9.73]);

    // a clip missing from the candidate is anchor-missing, not silently borrowed from base
    const removeDoor = [{ op: 'remove', clip: 'door' }];
    await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'cCut', ops: removeDoor });
    const miss = await compareTrial(root, {
      trialId: trial.trialId, targets: ['base', 'cCut'], anchor: { clipId: 'door', sourceTime: 13, before: 0.5, after: 0.5 },
    });
    assert.equal(miss.status, 'partial');
    assert.deepEqual(miss.windows.base, [9.23, 10.23]);
    assert.equal(miss.windows.cCut, null);
    assert.deepEqual(miss.missing, ['cCut']);
    const cut = miss.targets.find((t) => t.target === 'cCut');
    assert.equal(cut.status, 'anchor-missing');
    assert.equal(cut.reason, 'clip-not-found');
    assert.ok(Array.isArray(miss.warnings) && miss.warnings.some((w) => w.code === 'anchor-missing' && w.target === 'cCut'));
    assert.ok(miss.nextActions.some((a) => a.action === 'inspect-structural-diff'));

    // sourceTime outside the clip source range is also anchor-missing
    const outside = mapAnchorToTimeline(readFilmFile(BASE_HTML).value, { clipId: 'a2', sourceTime: 20 });
    assert.equal(outside.status, 'anchor-missing');
    assert.equal(outside.reason, 'source-time-outside-clip');

    // a duplicate clip id is anchor-ambiguous with its matches listed
    const dupValue = {
      stage: { w: 1920, h: 1080 },
      tracks: [
        { clips: [{ id: 'x', src: 'assets/talk.mp4', time: [0, 4], at: 0 }] },
        { clips: [{ id: 'x', src: 'assets/door.mp4', time: [0, 4], at: 5 }] },
      ],
    };
    const dup = mapAnchorToTimeline(dupValue, { clipId: 'x', sourceTime: 1 });
    assert.equal(dup.status, 'anchor-ambiguous');
    assert.equal(dup.matches.length, 2);

    // speed maps differently: same source time lands at a different timeline time
    const speedValue = {
      stage: { w: 1920, h: 1080 },
      tracks: [{ clips: [{ id: 'sp', src: 'assets/talk.mp4', time: [2, 14], at: 1, speed: 2 }] }],
    };
    const mapped = mapAnchorToTimeline(speedValue, { clipId: 'sp', sourceTime: 10.73 });
    assert.equal(mapped.status, 'ok');
    assert.equal(mapped.timelineTime, 1 + (10.73 - 2) / 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('commitCandidate writes only through commitFilm, records the ledger and replays idempotently', async () => {
  const { root, taskId, trial } = await setup();
  try {
    const cA = await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'cA', ops: OPS_A, now: 10 });
    const baseBefore = await readFile(join(root, 'film.html'), 'utf8');
    assert.equal(baseBefore, BASE_HTML);
    const receipt = await commitCandidate(root, {
      candidateId: 'cA', opId: 'op_trial_1', baseHash: trial.baseHash,
      actor: { kind: 'user', id: 'person' }, note: 'tighten opening', now: 100,
    });
    assert.equal(receipt.opId, 'op_trial_1');
    assert.equal(receipt.beforeHash, trial.baseHash);
    assert.equal(receipt.afterHash, cA.candidateHash);
    assert.equal(receipt.filmHash, cA.candidateHash);
    assert.equal(receipt.candidateId, 'cA');
    assert.equal(receipt.taskId, taskId);
    assert.equal(receipt.replayed, false);
    assert.equal(await readFile(join(root, 'film.html'), 'utf8'), await readFile(join(candidateDir(root, taskId, trial.trialId, 'cA'), 'film.html'), 'utf8'));
    const state = await getCandidate(root, 'cA');
    assert.equal(state.state, 'committed');
    assert.equal(state.committedOpId, 'op_trial_1');
    const ledger = await readOpsLedger(root);
    assert.equal(ledger.events.length, 1);
    assert.equal(ledger.events[0].kind, 'commit');
    assert.equal(ledger.events[0].candidateId, 'cA');
    assert.equal(ledger.events[0].baseHash, trial.baseHash);
    assert.equal(ledger.events[0].filmHash, cA.candidateHash);
    assert.equal(ledger.events[0].requestHash, cA.requestHash);
    assert.equal(ledger.events[0].note, 'tighten opening');
    assert.ok(Array.isArray(ledger.events[0].ops));
    // idempotent replay of the same opId
    const replay = await commitCandidate(root, { candidateId: 'cA', opId: 'op_trial_1', baseHash: trial.baseHash, now: 101 });
    assert.equal(replay.replayed, true);
    assert.equal(replay.afterHash, cA.candidateHash);
    // a different opId for the already committed candidate is refused
    await assert.rejects(() => commitCandidate(root, { candidateId: 'cA', opId: 'op_trial_2' }), (e) => e.code === 'candidate-committed' && e.exitCode === 1);
    // discarded candidates cannot be committed
    const cB = await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'cB', ops: OPS_B });
    void cB;
    // cB was proposed on the trial base, which is no longer current: commit is base-stale (exit 3)
    await assert.rejects(() => commitCandidate(root, { candidateId: 'cB', opId: 'op_trial_3' }), (e) => {
      assert.equal(e.code, 'base-stale');
      assert.equal(e.exitCode, 3);
      assert.equal(e.data.filmHash, cA.candidateHash);
      assert.equal(e.data.requestedBaseHash, trial.baseHash);
      assert.equal(e.data.currentBaseHash, cA.candidateHash);
      assert.equal(e.data.baseMatch, false);
      assert.equal(e.data.contentMatch, false);
      return true;
    });
    await assert.rejects(() => commitCandidate(root, { candidateId: 'cB', opId: 'op_trial_4', baseHash: 'sha256:' + '0'.repeat(64) }), (e) => {
      assert.equal(e.code, 'base-stale');
      assert.equal(e.exitCode, 3);
      assert.equal(e.data.requestedBaseHash, 'sha256:' + '0'.repeat(64));
      assert.equal(e.data.candidateBaseHash, trial.baseHash);
      assert.equal(e.data.currentBaseHash, cA.candidateHash);
      assert.equal(e.data.baseMatch, false);
      return true;
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('undoCommitted restores only the fields the commit changed and preserves later unrelated edits', async () => {
  const { root, trial } = await setup();
  try {
    await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'cA', ops: OPS_A });
    const receipt = await commitCandidate(root, { candidateId: 'cA', opId: 'op_trial_1', baseHash: trial.baseHash, now: 100 });
    assert.equal(receipt.filmHash, filmHashOf(await readFile(join(root, 'film.html'), 'utf8')));
    // a later unrelated human edit: mute the voice track clip by changing a2 volume
    const afterCommit = readFile(join(root, 'film.html'), 'utf8');
    const cur = readFilmFile(await afterCommit).value;
    const humanOps = [{ op: 'props', edits: [{ clip: 'a2', prop: 'volume', value: 0.5 }] }];
    const humanValue = applyOps(structuredClone(cur), humanOps);
    const humanHtml = filmHtml(humanValue, await afterCommit);
    await writeFile(join(root, 'film.html'), humanHtml);
    let hostCalls = 0;
    const host = async (req) => { hostCalls += 1; return { allowed: true, mode: req.mode, actor: req.actor, reasons: ['host-allowed'] }; };
    /* restoring the door's original start shortens it back: destructive, so copilot needs an explicit confirm */
    let confirm = null;
    await assert.rejects(() => undoCommitted(root, {
      undoOf: 'op_trial_1', opId: 'undo:op_trial_1', now: 200,
      actor: { kind: 'user', id: 'person' },
      io: { authorize: host },
    }), (e) => {
      assert.equal(e.code, 'needs-confirm');
      assert.equal(e.exitCode, 4);
      confirm = e.data.confirm.token;
      assert.ok(confirm);
      return true;
    });
    assert.equal(hostCalls, 1);
    const undo = await undoCommitted(root, {
      undoOf: 'op_trial_1', opId: 'undo:op_trial_1', now: 200,
      actor: { kind: 'user', id: 'person' }, confirm,
      io: { authorize: host },
    });
    assert.equal(hostCalls, 2);
    assert.equal(undo.kind, 'undo');
    assert.equal(undo.undoOf, 'op_trial_1');
    assert.equal(undo.opId, 'undo:op_trial_1');
    assert.equal(undo.replayed, false);
    const finalValue = readFilmFile(await readFile(join(root, 'film.html'), 'utf8')).value;
    const flat = (value) => value.tracks.flatMap((t) => t.clips);
    const face = flat(finalValue).find((c) => c.id === 'face');
    const door = flat(finalValue).find((c) => c.id === 'door');
    const a2 = flat(finalValue).find((c) => c.id === 'a2');
    const orig = readFilmFile(BASE_HTML).value;
    const origFace = orig.tracks.flatMap((t) => t.clips).find((c) => c.id === 'face');
    const origDoor = orig.tracks.flatMap((t) => t.clips).find((c) => c.id === 'door');
    // the committed changes are reverted (source end back to 10.73; door back at 8.73 / start 12)
    assert.equal(face.time[1], origFace.time[1]);
    assert.equal(door.at, origDoor.at);
    assert.equal(door.time[0], origDoor.time[0]);
    // the later unrelated human volume edit stays
    assert.equal(a2.volume, 0.5);
    const ledger = await readOpsLedger(root);
    assert.equal(ledger.events.length, 2);
    assert.equal(ledger.events[1].kind, 'undo');
    assert.equal(ledger.events[1].undoOf, 'op_trial_1');
    // replaying the same undo id is idempotent and does not consult the host again
    let replayHostCalls = 0;
    const replay = await undoCommitted(root, {
      undoOf: 'op_trial_1', opId: 'undo:op_trial_1', now: 201,
      io: { authorize: async () => { replayHostCalls += 1; return { allowed: true }; } },
    });
    assert.equal(replay.replayed, true);
    assert.equal(replay.opId, 'undo:op_trial_1');
    assert.equal(replay.undoOf, 'op_trial_1');
    assert.equal(replayHostCalls, 0);
    assert.equal(replay.state, 'undone');
    assert.equal((await readOpsLedger(root)).events.length, 2);
    // undoing the same operation again now clashes on the current base hash (base-stale, exit 3)
    await assert.rejects(() => undoCommitted(root, { undoOf: 'op_trial_1', baseHash: receipt.baseHash }), (e) => e.code === 'base-stale' && e.exitCode === 3);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('undoCommitted blocks with exit 4 when a changed field was changed again, never overwriting it', async () => {
  const { root, trial } = await setup();
  try {
    await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'cA', ops: OPS_A });
    await commitCandidate(root, { candidateId: 'cA', opId: 'op_trial_1', baseHash: trial.baseHash });
    const committedText = await readFile(join(root, 'film.html'), 'utf8');
    const cur = readFilmFile(committedText).value;
    const humanValue = applyOps(structuredClone(cur), [{ op: 'props', edits: [{ clip: 'face', prop: 'end', value: 9.5 }] }]);
    const humanHtml = filmHtml(humanValue, committedText);
    await writeFile(join(root, 'film.html'), humanHtml);
    let hostCalls = 0;
    await assert.rejects(() => undoCommitted(root, {
      undoOf: 'op_trial_1', opId: 'undo:op_trial_1',
      io: { authorize: async () => { hostCalls += 1; return { allowed: true }; } },
    }), (e) => {
      assert.equal(e.code, 'undo-blocked');
      assert.equal(e.exitCode, 4);
      assert.equal(e.data.code, 'undo-blocked');
      assert.equal(e.data.irreversible, true);
      assert.ok(e.data.blocked.some((b) => b.clipId === 'face' && ['time', 'sourceEnd'].includes(b.field)));
      return true;
    });
    assert.equal(hostCalls, 0);
    // the film was not touched
    assert.equal(await readFile(join(root, 'film.html'), 'utf8'), humanHtml);
    // unknown operation is a usage error (exit 2)
    await assert.rejects(() => undoCommitted(root, { undoOf: 'op_nope' }), (e) => e.code === 'op-not-found' && e.exitCode === 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

const DOOR_MOVE = [{ op: 'props', edits: [{ clip: 'door', prop: 'at', value: 8.4 }] }];

test('commitCandidate guard blocks preserve violations before any write', async () => {
  const { root, taskId, trial } = await setup();
  try {
    await writeFile(join(root, '.film', 'plan.json'), JSON.stringify(planDoc([{ clipId: 'face', sourceRange: [2, 10.73] }], trial.baseHash), null, 2));
    const cases = [
      ['c_disable', 'disabled', (v) => { v.tracks[0].clips.find((c) => c.id === 'face').disabled = true; }],
      ['c_style', 'unknown', (v) => { v.tracks[0].clips.find((c) => c.id === 'face').style = 'opacity: 0'; }],
      ['c_class', 'unknown', (v) => { v.tracks[0].clips.find((c) => c.id === 'face').class = 'hidden'; }],
      ['c_muted', 'muted', (v) => { v.tracks[0].muted = true; }],
      ['c_hidden', 'hidden', (v) => { v.tracks[0].hidden = true; }],
    ];
    for (const [candidateId, reason, mutate] of cases) {
      await proposeCandidate(root, { trialId: trial.trialId, candidateId, ops: DOOR_MOVE, now: 10 });
      const dir = candidateDir(root, taskId, trial.trialId, candidateId);
      const original = await readFile(join(dir, 'film.html'), 'utf8');
      const value = structuredClone(readFilmFile(original).value);
      mutate(value);
      await writeFile(join(dir, 'film.html'), filmHtml(value, original));
      await assert.rejects(() => commitCandidate(root, { candidateId, opId: `op_${candidateId}`, baseHash: trial.baseHash }), (e) => {
        assert.equal(e.code, 'preserve-hit');
        assert.equal(e.exitCode, 4);
        assert.equal(e.where, 'preserve');
        assert.equal(e.retryable, false);
        assert.equal(e.data.code, 'preserve-hit');
        assert.equal(e.data.preserveHits[0].clipId, 'face');
        assert.equal(e.data.preserveHits[0].reason, reason);
        assert.equal(e.data.hits.length, 1);
        return true;
      });
      assert.equal(await readFile(join(root, 'film.html'), 'utf8'), BASE_HTML, `film untouched for ${candidateId}`);
      assert.equal((await readOpsLedger(root)).events.length, 0, `ledger untouched for ${candidateId}`);
    }
    /* a valid candidate that only touches the door still commits with the approved preserve plan */
    await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'c_ok', ops: DOOR_MOVE, now: 11 });
    const ok = await commitCandidate(root, { candidateId: 'c_ok', opId: 'op_ok', baseHash: trial.baseHash, now: 100 });
    assert.equal(ok.replayed, false);
    assert.equal(ok.candidateId, 'c_ok');
    assert.equal((await readOpsLedger(root)).events.length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('commitCandidate guard blocks locked-track changes before any write', async () => {
  const lockedValue = structuredClone(sampleValue);
  lockedValue.tracks[0].locked = true;
  const lockedHtml = filmHtml(lockedValue, '');
  const root = await project(lockedValue);
  try {
    const taskId = await makeTask(root);
    const trial = await createTrial(root, { taskId, baseHash: filmHashOf(lockedHtml), now: Date.UTC(2026, 11, 17, 8, 0, 0) });
    const cases = [
      ['c_unlock', [{ op: 'props', edits: [{ clip: 'face', prop: 'locked', value: false }] }]],
      ['c_mute', [{ op: 'track', track: 0, field: 'muted', value: true }]],
      ['c_hide', [{ op: 'track', track: 0, field: 'hidden', value: true }]],
      ['c_reorder', [{ op: 'reorder', from: 0, to: 1 }]],
    ];
    for (const [candidateId, ops] of cases) {
      await proposeCandidate(root, { trialId: trial.trialId, candidateId, ops, now: 10 });
      await assert.rejects(() => commitCandidate(root, { candidateId, opId: `op_${candidateId}`, baseHash: trial.baseHash }), (e) => {
        assert.equal(e.code, 'locked-track');
        assert.equal(e.exitCode, 1);
        assert.equal(e.where, 'tracks');
        assert.equal(e.data.track, 1);
        assert.equal(e.data.trackIndex, 0);
        assert.ok(Array.isArray(e.data.violations) && e.data.violations.some((v) => v.trackIndex === 0));
        return true;
      });
      assert.equal(await readFile(join(root, 'film.html'), 'utf8'), lockedHtml, `film untouched for ${candidateId}`);
      assert.equal((await readOpsLedger(root)).events.length, 0, `ledger untouched for ${candidateId}`);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('commitCandidate fails closed on corrupt plan and unreadable snapshots, and replay wins over guard', async () => {
  {
    const { root, taskId, trial } = await setup();
    try {
      /* corrupt candidate snapshot: fresh commit fails closed with candidate-invalid (exit 4) */
      await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'c_badfilm', ops: DOOR_MOVE, now: 10 });
      const badDir = candidateDir(root, taskId, trial.trialId, 'c_badfilm');
      await writeFile(join(badDir, 'film.html'), 'not a film');
      await assert.rejects(() => commitCandidate(root, { candidateId: 'c_badfilm', opId: 'op_badfilm', baseHash: trial.baseHash }), (e) => {
        assert.equal(e.code, 'candidate-invalid');
        assert.equal(e.exitCode, 4);
        assert.equal(e.data.candidateId, 'c_badfilm');
        assert.ok(e.data.reason);
        return true;
      });
      assert.equal(await readFile(join(root, 'film.html'), 'utf8'), BASE_HTML);
      assert.equal((await readOpsLedger(root)).events.length, 0);

      /* corrupt plan on a fresh commit fails closed with plan-invalid (exit 1) */
      await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'c_plan', ops: DOOR_MOVE, now: 11 });
      await writeFile(join(root, '.film', 'plan.json'), '{not-json');
      await assert.rejects(() => commitCandidate(root, { candidateId: 'c_plan', opId: 'op_plan', baseHash: trial.baseHash }), (e) => {
        assert.equal(e.code, 'plan-invalid');
        assert.equal(e.exitCode, 1);
        assert.equal(e.where, 'plan');
        return true;
      });
      assert.equal(await readFile(join(root, 'film.html'), 'utf8'), BASE_HTML);
      assert.equal((await readOpsLedger(root)).events.length, 0);

      /* a normal commit succeeds once the plan is gone, and its retry replays even with a corrupt plan */
      await rm(join(root, '.film', 'plan.json'));
      const first = await commitCandidate(root, { candidateId: 'c_plan', opId: 'op_plan', baseHash: trial.baseHash, now: 100 });
      assert.equal(first.replayed, false);
      await writeFile(join(root, '.film', 'plan.json'), '{not-json');
      let hostCalls = 0;
      const replay = await commitCandidate(root, {
        candidateId: 'c_plan', opId: 'op_plan', baseHash: trial.baseHash, now: 101,
        authorize: async () => { hostCalls += 1; return { allowed: true }; },
      });
      assert.equal(replay.replayed, true);
      assert.equal(replay.opId, first.opId);
      assert.equal(replay.afterHash, first.afterHash);
      assert.equal(hostCalls, 0);
      assert.equal((await readOpsLedger(root)).events.length, 1);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
  {
    /* missing trial base snapshot fails closed with reconcile-required (exit 1) */
    const { root, taskId, trial } = await setup();
    try {
      await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'c_base', ops: DOOR_MOVE, now: 10 });
      await rm(join(trialDir(root, taskId, trial.trialId), 'base.html'));
      await assert.rejects(() => commitCandidate(root, { candidateId: 'c_base', opId: 'op_base', baseHash: trial.baseHash }), (e) => {
        assert.equal(e.code, 'reconcile-required');
        assert.equal(e.exitCode, 1);
        assert.equal(e.data.candidateId, 'c_base');
        assert.equal(e.data.reason, 'base-missing');
        return true;
      });
      assert.equal(await readFile(join(root, 'film.html'), 'utf8'), BASE_HTML);
      assert.equal((await readOpsLedger(root)).events.length, 0);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test('T5 formatting-only drift keeps candidates fresh and commitCandidate formatRebases onto the current raw text', async () => {
  const { root, taskId, trial } = await setup();
  try {
    const cA = await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'cA', ops: OPS_A, now: 10 });
    assert.equal(cA.baseContentHash, filmContentHashOf(readFilmFile(BASE_HTML).value));
    // external formatting drift: numeric padding and a raw numeric form on an untouched clip
    const drifted = BASE_HTML.replace('at="8.73"', 'at="8.730"').replace(
      '<video id="face" src="assets/talk.mp4#t=2,10.73" muted>',
      '<video id="face" src="assets/talk.mp4#t=2,10.73" muted volume="0.0">',
    );
    assert.notEqual(drifted, BASE_HTML);
    assert.equal(filmContentHashOf(readFilmFile(drifted).value), cA.baseContentHash);
    await writeFile(join(root, 'film.html'), drifted);
    assert.equal((await getCandidate(root, 'cA')).state, 'proposed');
    const st = await trialStatus(root, trial.trialId);
    assert.equal(st.stale, false);
    assert.equal(st.currentHash, filmHashOf(drifted));
    const receipt = await commitCandidate(root, {
      candidateId: 'cA', opId: 'op_fmt', baseHash: trial.baseHash,
      actor: { kind: 'user', id: 'person' }, now: 100,
    });
    assert.equal(receipt.replayed, false);
    assert.equal(receipt.formatRebase, true);
    assert.equal(receipt.proposedBaseHash, cA.baseHash);
    assert.equal(receipt.beforeHash, filmHashOf(drifted));
    assert.equal(receipt.rawHashBefore, filmHashOf(drifted));
    assert.equal(receipt.bytesChanged, true);
    assert.equal(receipt.semanticChanged, true);
    const committed = await readFile(join(root, 'film.html'), 'utf8');
    assert.ok(committed.includes('volume="0.0"'), 'external formatting on an untouched field must survive');
    assert.equal(receipt.filmHash, filmHashOf(committed));
    assert.equal((await getCandidate(root, 'cA')).state, 'committed');

    /* replay of a format-rebased commit returns the original receipt for the candidate's proposed base */
    const replay = await commitCandidate(root, {
      candidateId: 'cA', opId: 'op_fmt', baseHash: trial.baseHash,
      actor: { kind: 'user', id: 'person' }, now: 101,
    });
    assert.equal(replay.replayed, true);
    assert.equal(replay.opId, 'op_fmt');
    assert.equal(replay.formatRebase, true);
    assert.equal(replay.proposedBaseHash, cA.baseHash);
    assert.equal(replay.filmHash, receipt.filmHash);
    assert.equal(await readFile(join(root, 'film.html'), 'utf8'), committed);
    assert.equal((await readOpsLedger(root)).events.length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('T5 proposeCandidate converts serialize-unsafe to a typed AutoEditError and writes no candidate', async () => {
  const root = await project();
  try {
    const multiline = BASE_HTML.replace(
      '<video id="door" src="assets/door.mp4#t=12,15.27" at="8.73" muted></video>',
      '<video id="door" src="assets/door.mp4#t=12,15.27" at="8.73"\n         muted></video>',
    );
    assert.notEqual(multiline, BASE_HTML);
    await writeFile(join(root, 'film.html'), multiline);
    const now = Date.UTC(2026, 11, 17, 8, 0, 0);
    const taskId = await makeTask(root, now);
    const trial = await createTrial(root, { taskId, baseHash: filmHashOf(multiline), now });
    await assert.rejects(() => proposeCandidate(root, { trialId: trial.trialId, candidateId: 'cUnsafe', ops: OPS_A }), (e) => {
      assert.equal(e.name, 'AutoEditError');
      assert.equal(e.code, 'serialize-unsafe');
      assert.equal(e.exitCode, 1);
      assert.equal(e.where, 'film.html');
      assert.equal(e.data.clipId, 'door');
      return true;
    });
    assert.equal(existsSync(candidateDir(root, taskId, trial.trialId, 'cUnsafe')), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('T15 refresh is deterministic and idempotent, and baseline changes mint a new parent-linked candidate', async () => {
  const { root, taskId, trial } = await setup();
  try {
    const cA = await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'cA', ops: OPS_A, now: 10 });
    const newerValue = structuredClone(sampleValue);
    newerValue.tracks[1].clips[0].volume = 0.5;
    const newerText = filmHtml(newerValue, BASE_HTML);
    await writeFile(join(root, 'film.html'), newerText);
    assert.equal((await getCandidate(root, 'cA')).state, 'stale');

    const first = await refreshCandidate(root, 'cA', { now: 30 });
    assert.match(first.candidateId, /^c_[0-9a-f]{12}$/);
    assert.equal(first.parentCandidateId, 'cA');
    assert.equal(first.replayed, false);
    assert.equal(first.baseHash, filmHashOf(newerText));
    assert.equal(first.baseContentHash, filmContentHashOf(readFilmFile(newerText).value));
    assert.equal(first.taskRev, trial.taskRev);
    const expectedInput = {
      kind: 'refresh', parentCandidateId: 'cA', taskId, trialId: trial.trialId, ops: cA.ops,
      baseHash: filmHashOf(newerText), baseContentHash: first.baseContentHash,
      depsHash: first.depsHash, taskRev: trial.taskRev, rendererRev: null, intent: 'default',
    };
    assert.equal(first.candidateId, `c_${sha256Hex(canonicalJson(expectedInput)).slice(0, 12)}`);

    const dir = candidateDir(root, taskId, trial.trialId, first.candidateId);
    const candidateFile = join(dir, 'candidate.json');
    const filmFile = join(dir, 'film.html');
    const oldTime = new Date(Date.UTC(2020, 0, 1));
    await utimes(candidateFile, oldTime, oldTime);
    await utimes(filmFile, oldTime, oldTime);
    const beforeJson = await readFile(candidateFile, 'utf8');
    const beforeFilm = await readFile(filmFile, 'utf8');
    const cjTime = (await stat(candidateFile)).mtimeMs;
    const filmTime = (await stat(filmFile)).mtimeMs;

    const second = await refreshCandidate(root, 'cA', { now: 40 });
    assert.equal(second.candidateId, first.candidateId);
    assert.equal(second.replayed, true);
    assert.equal(second.parentCandidateId, 'cA', 'replayed refresh must not deepen the parent chain');
    assert.equal((await stat(candidateFile)).mtimeMs, cjTime);
    assert.equal((await stat(filmFile)).mtimeMs, filmTime);
    assert.equal(await readFile(candidateFile, 'utf8'), beforeJson);
    assert.equal(await readFile(filmFile, 'utf8'), beforeFilm);

    // refreshing the fresh proposed candidate returns itself with replayed:true
    const self = await refreshCandidate(root, first.candidateId);
    assert.equal(self.candidateId, first.candidateId);
    assert.equal(self.replayed, true);
    assert.equal((await getCandidate(root, 'cA')).state, 'stale', 'the original candidate is kept');

    // a further film change gives a different deterministic id and keeps the earlier candidates
    const newerValue2 = structuredClone(sampleValue);
    newerValue2.tracks[1].clips[0].volume = 0.75;
    const newerText2 = filmHtml(newerValue2, BASE_HTML);
    await writeFile(join(root, 'film.html'), newerText2);
    const third = await refreshCandidate(root, 'cA', { now: 50 });
    assert.notEqual(third.candidateId, first.candidateId);
    assert.equal(third.parentCandidateId, 'cA');
    assert.equal(third.baseHash, filmHashOf(newerText2));
    assert.ok(existsSync(join(candidateDir(root, taskId, trial.trialId, first.candidateId), 'candidate.json')));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('refreshed candidates commit from their own drift base and formatRebase after later formatting drift', async () => {
  const { root, taskId, trial } = await setup();
  try {
    await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'cA', ops: OPS_A, now: 10 });
    const driftedValue = structuredClone(sampleValue);
    driftedValue.stage.w = 1280;
    const driftedText = filmHtml(driftedValue, BASE_HTML);
    await writeFile(join(root, 'film.html'), driftedText);
    assert.equal((await getCandidate(root, 'cA')).state, 'stale');

    const refreshed = await refreshCandidate(root, 'cA', { now: 30 });
    const refreshedDir = candidateDir(root, taskId, trial.trialId, refreshed.candidateId);
    assert.equal(await readFile(join(refreshedDir, 'base.html'), 'utf8'), driftedText);
    const receipt = await commitCandidate(root, {
      candidateId: refreshed.candidateId, opId: 'op_ref_commit', baseHash: refreshed.baseHash,
      actor: { kind: 'user', id: 'person' }, now: 100,
    });
    assert.equal(receipt.replayed, false);
    assert.equal(receipt.beforeHash, refreshed.baseHash);
    assert.equal(receipt.filmHash, refreshed.candidateHash);
    const committed = await readFile(join(root, 'film.html'), 'utf8');
    assert.equal(committed, await readFile(join(refreshedDir, 'film.html'), 'utf8'));
    assert.equal(readFilmFile(committed).value.stage.w, 1280, 'the drift base survives in the committed film');
    const event = (await readOpsLedger(root)).events[0];
    assert.equal(event.baseHash, refreshed.baseHash);
    assert.ok(!(event.diff?.changed ?? []).some((/** @type {any} */ c) => c.property === 'stage'), 'diff is against the refresh base');
    assert.equal((await getCandidate(root, refreshed.candidateId)).state, 'committed');

    // a second refreshed candidate whose base later receives formatting-only drift commits with formatRebase
    const base2Hash = filmHashOf(committed);
    const trial2 = await createTrial(root, { taskId, baseHash: base2Hash, now: 40 });
    await proposeCandidate(root, { trialId: trial2.trialId, candidateId: 'cB', ops: OPS_B, now: 41 });
    const drift2Value = structuredClone(readFilmFile(committed).value);
    drift2Value.stage.w = 1440;
    const drift2Text = filmHtml(drift2Value, committed);
    await writeFile(join(root, 'film.html'), drift2Text);
    const refreshed2 = await refreshCandidate(root, 'cB', { now: 50 });
    assert.ok(drift2Text.includes('assets/talk.mp4#t=2,14'), 'the untouched audio clip is written as before');
    const formattedText = drift2Text.replace('assets/talk.mp4#t=2,14', 'assets/talk.mp4#t=2.000,14.000');
    assert.notEqual(formattedText, drift2Text);
    assert.equal(filmContentHashOf(readFilmFile(formattedText).value), filmContentHashOf(readFilmFile(drift2Text).value));
    await writeFile(join(root, 'film.html'), formattedText);
    const receipt2 = await commitCandidate(root, {
      candidateId: refreshed2.candidateId, opId: 'op_ref_fmt', baseHash: refreshed2.baseHash,
      actor: { kind: 'user', id: 'person' }, now: 110,
    });
    assert.equal(receipt2.formatRebase, true);
    assert.equal(receipt2.proposedBaseHash, refreshed2.baseHash);
    assert.equal(receipt2.beforeHash, filmHashOf(formattedText));
    const committed2 = await readFile(join(root, 'film.html'), 'utf8');
    assert.ok(committed2.includes('#t=2.000,14.000'), 'formatting drift after refresh is preserved');
    assert.equal(readFilmFile(committed2).value.stage.w, 1440);
    assert.equal(receipt2.filmHash, filmHashOf(committed2));
    const replay2 = await commitCandidate(root, {
      candidateId: refreshed2.candidateId, opId: 'op_ref_fmt', baseHash: refreshed2.baseHash,
      actor: { kind: 'user', id: 'person' }, now: 111,
    });
    assert.equal(replay2.replayed, true);
    assert.equal(replay2.formatRebase, true);
    assert.equal(replay2.proposedBaseHash, refreshed2.baseHash);
    assert.equal((await readOpsLedger(root)).events.length, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('T15 refresh id changes with rendererRev, dependencies and taskRev and records them on the candidate', async () => {
  const { root, taskId, trial } = await setup();
  try {
    await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'cA', ops: OPS_A, now: 10 });
    const newerValue = structuredClone(sampleValue);
    newerValue.tracks[1].clips[0].volume = 0.5;
    await writeFile(join(root, 'film.html'), filmHtml(newerValue, BASE_HTML));

    const plain = await refreshCandidate(root, 'cA', { now: 30 });
    const rendered = await refreshCandidate(root, 'cA', { now: 31, rendererRev: 'renderer-a@1' });
    assert.notEqual(rendered.candidateId, plain.candidateId);
    assert.equal(rendered.rendererRev, 'renderer-a@1');
    assert.equal(rendered.parentCandidateId, 'cA');
    const raw = JSON.parse(await readFile(join(candidateDir(root, taskId, trial.trialId, rendered.candidateId), 'candidate.json'), 'utf8'));
    assert.equal(raw.rendererRev, 'renderer-a@1');
    assert.ok(raw.baseContentHash);
    const rendered2 = await refreshCandidate(root, 'cA', { now: 32, rendererRev: 'renderer-a@2' });
    assert.notEqual(rendered2.candidateId, rendered.candidateId);
    assert.equal(rendered2.parentCandidateId, 'cA');

    // dependency content change alters the refresh id even when the film did not change
    const filmBeforeDeps = await readFile(join(root, 'film.html'), 'utf8');
    await writeFile(join(root, 'assets', 'talk.mp4'), 'talk-changed');
    assert.equal((await getCandidate(root, plain.candidateId)).state, 'stale');
    assert.equal((await getCandidate(root, plain.candidateId)).stateReason, 'dependencies-changed');
    const depsRefreshed = await refreshCandidate(root, plain.candidateId, { now: 33 });
    assert.notEqual(depsRefreshed.candidateId, plain.candidateId);
    assert.equal(depsRefreshed.parentCandidateId, plain.candidateId);
    assert.equal(await readFile(join(root, 'film.html'), 'utf8'), filmBeforeDeps);

    // task revision change alters the refresh id and the refreshed candidate is fresh at the new rev
    const taskFile = join(root, AUTO_EDIT_DIR, 'tasks', taskId, 'task.json');
    const taskRaw = JSON.parse(await readFile(taskFile, 'utf8'));
    taskRaw.taskRev = 2;
    await writeFile(taskFile, JSON.stringify(taskRaw, null, 2));
    assert.equal((await getCandidate(root, depsRefreshed.candidateId)).state, 'stale');
    assert.equal((await getCandidate(root, depsRefreshed.candidateId)).stateReason, 'task-rev-changed');
    const revRefreshed = await refreshCandidate(root, depsRefreshed.candidateId, { now: 34 });
    assert.notEqual(revRefreshed.candidateId, depsRefreshed.candidateId);
    assert.equal(revRefreshed.parentCandidateId, depsRefreshed.candidateId);
    assert.equal(revRefreshed.taskRev, 2);
    assert.equal((await getCandidate(root, revRefreshed.candidateId)).state, 'proposed');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('T15 refresh rejects an existing deterministic id with a different requestHash as candidate-id-collision', async () => {
  const { root, taskId, trial } = await setup();
  try {
    await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'cA', ops: OPS_A, now: 10 });
    const newerValue = structuredClone(sampleValue);
    newerValue.tracks[1].clips[0].volume = 0.5;
    await writeFile(join(root, 'film.html'), filmHtml(newerValue, BASE_HTML));
    const first = await refreshCandidate(root, 'cA', { now: 30 });
    const candidateFile = join(candidateDir(root, taskId, trial.trialId, first.candidateId), 'candidate.json');
    const raw = JSON.parse(await readFile(candidateFile, 'utf8'));
    raw.requestHash = `sha256:${'0'.repeat(64)}`;
    await writeFile(candidateFile, JSON.stringify(raw, null, 2));
    await assert.rejects(() => refreshCandidate(root, 'cA', { now: 31 }), (e) => {
      assert.equal(e.code, 'candidate-id-collision');
      assert.equal(e.exitCode, 1);
      assert.equal(e.data.candidateId, first.candidateId);
      return true;
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('T15 refresh --new-revision requires a reason and forms idempotent incrementing revisions', async () => {
  const { root, taskId, trial } = await setup();
  try {
    const cA = await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'cA', ops: OPS_A, now: 10 });
    const newerValue = structuredClone(sampleValue);
    newerValue.tracks[1].clips[0].volume = 0.5;
    const newerText = filmHtml(newerValue, BASE_HTML);
    await writeFile(join(root, 'film.html'), newerText);

    await assert.rejects(() => refreshCandidate(root, 'cA', { newRevision: true, now: 20 }), (e) => e.code === 'invalid-arguments' && e.exitCode === 2);
    await assert.rejects(() => refreshCandidate(root, 'cA', { newRevision: true, reason: '   ', now: 20 }), (e) => e.code === 'invalid-arguments' && e.exitCode === 2);

    const r1 = await refreshCandidate(root, 'cA', { newRevision: true, reason: 'recompute framing', now: 31 });
    assert.match(r1.candidateId, /^c_[0-9a-f]{12}$/);
    assert.equal(r1.refreshReason, 'recompute framing');
    assert.equal(r1.refreshRevision, 1);
    assert.equal(r1.parentCandidateId, 'cA');
    const defaultId = `c_${sha256Hex(canonicalJson({
      kind: 'refresh', parentCandidateId: 'cA', taskId, trialId: trial.trialId, ops: cA.ops,
      baseHash: filmHashOf(newerText), baseContentHash: r1.baseContentHash,
      depsHash: r1.depsHash, taskRev: trial.taskRev, rendererRev: null, intent: 'default',
    })).slice(0, 12)}`;
    assert.notEqual(r1.candidateId, defaultId, 'explicit revision id must differ from the default refresh id');
    const raw = JSON.parse(await readFile(join(candidateDir(root, taskId, trial.trialId, r1.candidateId), 'candidate.json'), 'utf8'));
    assert.equal(raw.refreshReason, 'recompute framing');
    assert.equal(raw.refreshRevision, 1);

    const again = await refreshCandidate(root, 'cA', { newRevision: true, reason: 'recompute framing', now: 32 });
    assert.equal(again.candidateId, r1.candidateId);
    assert.equal(again.replayed, true);
    assert.equal(again.refreshRevision, 1);

    const r2 = await refreshCandidate(root, 'cA', { newRevision: true, reason: 'second opinion', now: 33 });
    assert.notEqual(r2.candidateId, r1.candidateId);
    assert.equal(r2.refreshRevision, 2);
    assert.equal(r2.parentCandidateId, 'cA');
    assert.equal((await getCandidate(root, 'cA')).state, 'stale', 'old candidate is preserved');
    const listed = await listTrialCandidates(root, trial.trialId);
    assert.equal(listed.length, 3);
    assert.ok(listed.some((c) => c.candidateId === r1.candidateId && c.refreshReason === 'recompute framing'));
    assert.ok(listed.some((c) => c.candidateId === r2.candidateId && c.refreshRevision === 2));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('T15 refresh reports reconcile-required for committing and keeps committed/discarded errors', async () => {
  const { root, taskId, trial } = await setup();
  try {
    await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'cA', ops: OPS_A, now: 10 });
    const opDir = join(root, AUTO_EDIT_DIR, 'operations', 'op_pending');
    await mkdir(opDir, { recursive: true });
    await writeFile(join(opDir, 'intent.json'), JSON.stringify({
      schema: 'openfilm.op-intent/1', opId: 'op_pending', kind: 'commit', candidateId: 'cA', state: 'intent',
    }));
    assert.equal((await getCandidate(root, 'cA')).state, 'committing');
    await assert.rejects(() => refreshCandidate(root, 'cA'), (e) => {
      assert.equal(e.code, 'reconcile-required');
      assert.equal(e.exitCode, 1);
      return true;
    });
    await rm(opDir, { recursive: true, force: true });

    const cB = await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'cB', ops: OPS_B, now: 11 });
    void cB;
    await discardCandidate(root, 'cB', { now: 12 });
    await assert.rejects(() => refreshCandidate(root, 'cB'), (e) => e.code === 'not-refreshable' && e.exitCode === 1);

    await commitCandidate(root, {
      candidateId: 'cA', opId: 'op_trial_refresh', actor: { kind: 'user', id: 'person' }, now: 100,
    });
    assert.equal((await getCandidate(root, 'cA')).state, 'committed');
    await assert.rejects(() => refreshCandidate(root, 'cA'), (e) => e.code === 'not-refreshable' && e.exitCode === 1);
    assert.equal(taskId, trial.taskId);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('T15 listTrialCandidates supports all trials when trialId is null and each item carries trialId', async () => {
  const { root, taskId, trial } = await setup();
  try {
    await proposeCandidate(root, { trialId: trial.trialId, candidateId: 'cA', ops: OPS_A, now: 10 });
    const tr2 = await createTrial(root, { taskId, baseHash: filmHashOf(BASE_HTML), trialId: 'tr2', now: 11 });
    await proposeCandidate(root, { trialId: tr2.trialId, candidateId: 'cB', ops: OPS_B, now: 12 });
    const task2 = await makeTask(root, Date.UTC(2026, 11, 17, 9, 0, 0));
    assert.notEqual(task2, taskId);
    const tr3 = await createTrial(root, { taskId: task2, baseHash: filmHashOf(BASE_HTML), trialId: 'tr3', now: 13 });
    await proposeCandidate(root, { trialId: tr3.trialId, candidateId: 'cC', ops: OPS_A, now: 14 });

    const all = await listTrialCandidates(root, null);
    assert.deepEqual(all.map((c) => c.candidateId).sort(), ['cA', 'cB', 'cC']);
    assert.deepEqual(all.map((c) => c.trialId).sort(), [trial.trialId, 'tr2', 'tr3'].sort());
    for (const c of all) assert.ok(c.trialId, 'every item carries trialId');

    const onlyFirst = await listTrialCandidates(root, trial.trialId);
    assert.deepEqual(onlyFirst.map((c) => c.candidateId), ['cA']);
    assert.equal(onlyFirst[0].trialId, trial.trialId);

    const task1Only = await listTrialCandidates(root, null, { taskId });
    assert.deepEqual(task1Only.map((c) => c.candidateId).sort(), ['cA', 'cB']);
    assert.ok(task1Only.every((c) => c.taskId === taskId));
    const task2Only = await listTrialCandidates(root, null, { taskId: task2 });
    assert.deepEqual(task2Only.map((c) => c.candidateId), ['cC']);
  } finally { await rm(root, { recursive: true, force: true }); }
});
