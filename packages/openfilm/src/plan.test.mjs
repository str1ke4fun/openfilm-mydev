import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filmHtml } from './film-doc.mjs';
import {
  GATE_CORPUS, GATE_VERSION, PLAN_SCHEMA, answerQuestion, autonomyProjection, coverageOk, decidePlan, deriveSpend,
  deriveStatus, effectiveDecision, evidenceRecordsOf, filmRevision, planCoverage, planFreshness, planHash, planPath,
  planView, preserve, readPlan, revision, sha256HexOf, validatePlan, writePlan,
} from './plan.mjs';
import {
  DEFAULT_BUDGET, autonomySettingsHash, effectiveAutonomy, readAutonomy, writeAutonomy,
} from './auto-edit/autonomy.mjs';

const FILM = (clips = [{ id: 'c1', src: 'assets/a.mp4' }, { id: 'c2', src: 'assets/b.mp4', at: 2 }]) =>
  filmHtml({ stage: { w: 1920, h: 1080 }, tracks: [{ clips }] });

function project({ film = FILM() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'openfilm-plan-'));
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(join(dir, 'assets', 'a.mp4'), 'a');
  writeFileSync(join(dir, 'assets', 'b.mp4'), 'b');
  writeFileSync(join(dir, 'film.html'), film);
  return dir;
}

const now = () => new Date().toISOString();
const plan = (over = {}) => ({
  schema: PLAN_SCHEMA, revision: 1, status: 'pending', createdAt: now(), updatedAt: now(),
  brief: { goal: 'cut a 45s trailer', duration: 45 }, ...over,
});
const put = (dir, value) => { mkdirSync(join(dir, '.film'), { recursive: true }); writeFileSync(planPath(dir), `${JSON.stringify(value, null, 2)}\n`); };
const codes = (list) => list.map((entry) => entry.code);
const decision = (over = {}) => ({ id: 'd1', questionId: null, answer: 'approve', via: 'host', at: now(), ...over });

test('schema and required fields are errors; unknown fields are warnings', () => {
  const dir = project();
  const { errors, warnings } = validatePlan(plan({ schema: 'openfilm.plan/1', extra: true, brief: { goal: '' } }), { project: dir });
  assert.deepEqual(codes(errors), ['schema', 'brief-goal']);
  assert.ok(codes(warnings).includes('unknown-field'));
});

test('a plan object is required, and unreadable JSON is a read error not a throw', () => {
  const dir = project();
  const { errors } = validatePlan(null, { project: dir });
  assert.deepEqual(codes(errors), ['plan-invalid']);
  mkdirSync(join(dir, '.film'), { recursive: true });
  writeFileSync(planPath(dir), '{ not json');
  const read = readPlan(dir);
  assert.equal(read.plan, null);
  assert.equal(read.error.code, 'bad-json');
});

test('blocking questions are at most 3, and question ids are unique', () => {
  const dir = project();
  const question = (id) => ({ id, header: 'h', question: 'q?', blocking: true, options: [{ label: 'a' }] });
  const { errors } = validatePlan(plan({ questions: [question('q1'), question('q2'), question('q3'), question('q4')] }), { project: dir });
  assert.ok(codes(errors).includes('too-many-blocking'));
  const dup = validatePlan(plan({ questions: [question('q1'), question('q1')] }), { project: dir });
  assert.ok(codes(dup.errors).includes('question-id-duplicate'));
});

test('shot sources stay inside the project and ranges are real', () => {
  const dir = project();
  const bad = validatePlan(plan({ shots: [
    { id: 's1', source: '../outside.mp4', range: [0, 2] },
    { id: 's2', source: 'C:/other.mp4', range: [2, 1] },
  ] }), { project: dir });
  assert.deepEqual(codes(bad.errors).filter((code) => code === 'source').length, 2);
  assert.ok(codes(bad.errors).includes('range'));
  const good = validatePlan(plan({ shots: [{ id: 's1', source: 'assets/a.mp4', range: [0, 2], confidence: 'exact' }] }), { project: dir });
  assert.deepEqual(good.errors, []);
});

test('preserve clipId has to exist in film.html', () => {
  const dir = project();
  const { errors } = validatePlan(plan({ preserve: [{ clipId: 'c2', sourceRange: [0, 2] }, { clipId: 'gone', sourceRange: [0, 2] }] }), { project: dir });
  assert.deepEqual(codes(errors), ['clip-missing']);
});

test('an agent-written approved status is only a warning, and derives as pending', () => {
  const dir = project();
  const p = plan({ status: 'approved' });
  const { errors, warnings } = validatePlan(p, { project: dir });
  assert.deepEqual(errors, []);
  assert.ok(codes(warnings).includes('status-mismatch'));
  assert.ok(codes(warnings).includes('approval-not-host'));
  assert.equal(deriveStatus(p, { project: dir }), 'pending');
});

test('derived status: host decision, draft, blocking questions, timeout versus skipped, staleness', () => {
  const dir = project();
  assert.equal(deriveStatus(plan({ decisions: [decision({ answer: 'approve' })] }), { project: dir }), 'approved');
  assert.equal(deriveStatus(plan({ decisions: [decision({ answer: 'revise' })] }), { project: dir }), 'rejected');
  assert.equal(deriveStatus(plan({ status: 'draft' }), { project: dir, freshness: { stale: true } }), 'draft');
  const blocking = plan({ questions: [{ id: 'q1', header: 'h', question: 'q?', blocking: true }] });
  assert.equal(deriveStatus(blocking, { project: dir }), 'question_pending');
  assert.equal(deriveStatus({ ...blocking, decisions: [{ id: 'd', questionId: 'q1', answer: 'a', via: 'timeout', at: now() }] }, { project: dir }), 'question_pending');
  assert.equal(deriveStatus({ ...blocking, decisions: [{ id: 'd', questionId: 'q1', answer: 'a', via: 'skipped', at: now() }] }, { project: dir }), 'pending');
  assert.equal(deriveStatus(plan(), { project: dir, freshness: { stale: true } }), 'expired');
});

test('filmRevision is stable and changes with film.html, assets.json and the shot media', () => {
  const dir = project();
  const p = plan({ shots: [{ id: 's1', source: 'assets/a.mp4', range: [0, 2] }] });
  const first = filmRevision(dir, p);
  assert.match(first, /^sha256:[0-9a-f]{64}$/);
  assert.equal(filmRevision(dir, p), first);
  writeFileSync(join(dir, 'film.html'), FILM([{ id: 'c1', src: 'assets/a.mp4' }]));
  const afterFilm = filmRevision(dir, p);
  assert.notEqual(afterFilm, first);
  mkdirSync(join(dir, '.film'), { recursive: true });
  writeFileSync(join(dir, '.film', 'assets.json'), '{"version":1}');
  const afterAssets = filmRevision(dir, p);
  assert.notEqual(afterAssets, afterFilm);
  utimesSync(join(dir, 'assets', 'a.mp4'), new Date(), new Date(Date.now() + 5000));
  assert.notEqual(filmRevision(dir, p), afterAssets);
});

test('freshness: baseRev exact, baseRev mismatch, and the 2s mtime tolerance', () => {
  const dir = project();
  const p = plan({ shots: [{ id: 's1', source: 'assets/a.mp4', range: [0, 2] }] });
  const baseRev = filmRevision(dir, p);
  assert.deepEqual(planFreshness(dir, { ...p, baseRev }), { stale: false, changed: [], baseRev });
  writeFileSync(join(dir, 'film.html'), FILM([{ id: 'c1', src: 'assets/a.mp4' }]));
  const stale = planFreshness(dir, { ...p, baseRev });
  assert.equal(stale.stale, true);
  assert.equal(stale.reason, 'base-rev-mismatch');

  const dir2 = project();
  const fresh = { ...plan(), updatedAt: new Date().toISOString() };
  assert.equal(planFreshness(dir2, fresh).stale, false);
  utimesSync(join(dir2, 'film.html'), new Date(), new Date(Date.parse(fresh.updatedAt) + 1000));
  assert.equal(planFreshness(dir2, fresh).stale, false, 'within 2 seconds is not stale');
  utimesSync(join(dir2, 'film.html'), new Date(), new Date(Date.parse(fresh.updatedAt) + 5000));
  const later = planFreshness(dir2, fresh);
  assert.equal(later.stale, true);
  assert.deepEqual(later.changed, ['film.html']);
});

test('planView covers absent, invalid, and the view shape', async () => {
  const dir = project();
  const absent = await planView(dir);
  assert.equal(absent.status, 'absent');
  assert.equal(absent.planHash, null);
  mkdirSync(join(dir, '.film'), { recursive: true });
  writeFileSync(planPath(dir), '{ broken');
  const invalid = await planView(dir);
  assert.equal(invalid.status, 'invalid');
  assert.equal(invalid.problems[0].level, 'error');
  put(dir, plan());
  const view = await planView(dir);
  assert.equal(view.status, 'pending');
  assert.equal(view.revision, 1);
  assert.match(view.planHash, /^[0-9a-f]{16}$/);
  assert.deepEqual(view.problems.filter((entry) => entry.level === 'error'), []);
  assert.deepEqual(codes(view.problems), ['base-rev-missing']);
});

test('writePlan: expectedRevision required, conflict refuses, success bumps revision', async () => {
  const dir = project();
  const created = await writePlan(dir, plan(), { expectedRevision: 0 });
  assert.equal(created.revision, 1);
  await assert.rejects(writePlan(dir, plan(), { expectedRevision: 0 }), (e) => e.code === 'plan-changed');
  const next = await writePlan(dir, { ...created.plan }, { expectedRevision: 1 });
  assert.equal(next.revision, 2);
  await assert.rejects(writePlan(dir, plan(), {}), (e) => e.code === 'bad-request');
});

test('answerQuestion: unknown, already answered, then written with a host decision', async () => {
  const dir = project();
  put(dir, plan({ questions: [{ id: 'q1', header: 'h', question: '16:9 or 9:16?', blocking: true }] }));
  await assert.rejects(answerQuestion(dir, { questionId: 'q9', answer: 'x', expectedRevision: 1 }), (e) => e.code === 'no-question');
  const view = await answerQuestion(dir, { questionId: 'q1', answer: '16:9', expectedRevision: 1 });
  assert.equal(view.status, 'pending');
  assert.equal(view.plan.decisions[0].via, 'host');
  assert.equal(view.revision, 2);
  await assert.rejects(answerQuestion(dir, { questionId: 'q1', answer: 'again', expectedRevision: 2 }), (e) => e.code === 'already-answered');
});

test('decidePlan: blocking, stale, invalid and non-pending refuse; pending approves', async () => {
  const dir = project();
  put(dir, plan({ questions: [{ id: 'q1', header: 'h', question: 'q?', blocking: true }] }));
  await assert.rejects(decidePlan(dir, { action: 'approve', expectedRevision: 1 }), (e) => e.code === 'blocking-questions');

  const staleDir = project();
  const stale = plan({ baseRev: 'sha256:0000' });
  put(staleDir, stale);
  await assert.rejects(decidePlan(staleDir, { action: 'approve', expectedRevision: 1 }), (e) => e.code === 'plan-stale');

  const badDir = project();
  put(badDir, plan({ schema: 'wrong' }));
  await assert.rejects(decidePlan(badDir, { action: 'approve', expectedRevision: 1 }), (e) => e.code === 'plan-invalid');

  put(dir, plan());
  const approved = await decidePlan(dir, { action: 'approve', note: 'go', expectedRevision: 1 });
  assert.equal(approved.status, 'approved');
  assert.equal(approved.plan.decisions.at(-1).answer, 'approve');
  assert.equal(approved.plan.decisions.at(-1).note, 'go');
  await assert.rejects(decidePlan(dir, { action: 'approve', expectedRevision: 2 }), (e) => e.code === 'not-pending');
});

test('decidePlan rejects a revision the caller did not read', async () => {
  const dir = project();
  put(dir, plan());
  await assert.rejects(decidePlan(dir, { action: 'reject', expectedRevision: 0 }), (e) => e.code === 'plan-changed');
});

test('revise and reject both derive as rejected', async () => {
  const dir = project();
  put(dir, plan());
  const revise = await decidePlan(dir, { action: 'revise', note: 'shorter', expectedRevision: 1 });
  assert.equal(revise.status, 'rejected');
  const dir2 = project();
  put(dir2, plan());
  const reject = await decidePlan(dir2, { action: 'reject', expectedRevision: 1 });
  assert.equal(reject.status, 'rejected');
});

const REF_SHA = 'a'.repeat(64);
const relaxedPlan = (over = {}) => ({
  schema: PLAN_SCHEMA, revision: 1, status: 'draft', createdAt: now(), updatedAt: now(),
  goal: 'follow the reference',
  reference: { path: 'assets/a.mp4', sha256: REF_SHA, range: [0, 4], gate: { version: GATE_VERSION, corpus: GATE_CORPUS }, scale: { keep: 'count', factor: 1 } },
  shots: [
    { id: 's01', role: null, slot: { at: 0, duration: 2, motion: 'pushIn', beats: [0.5, 1.5], flags: ['flash'], evidenceIds: ['ref:shots:1'] } },
    { id: 's02', role: null, slot: { at: 2, duration: 2, flags: [], evidenceIds: [] }, skip: { why: 'no matching source' } },
    { id: 's03', role: 'broll', source: 'assets/a.mp4', range: [0, 2], slot: { at: 2, duration: 2 } },
  ],
  unknowns: [{ what: 'transitions', why: 'candidate (G10 v1): positions only' }],
  ...over,
});

test('relaxed plan/0 accepts goal, reference, slots and unknowns; old plans still validate', () => {
  const dir = project();
  const relaxed = relaxedPlan();
  const clean = validatePlan(relaxed, { project: dir });
  assert.deepEqual(clean.errors, []);
  assert.equal(clean.warnings.some((w) => ['unknown-field', 'slot-ungated', 'slot-unfilled', 'slot-evidence-missing'].includes(w.code)), false);
  assert.equal(deriveStatus(relaxed, { project: dir }), 'draft');

  const old = validatePlan(plan(), { project: dir });
  assert.deepEqual(old.errors, []);
  assert.equal(old.warnings.some((w) => w.code.startsWith('slot') || w.code.startsWith('reference') || w.code === 'unknown-field'), false);

  assert.equal(sha256HexOf('A'.repeat(64)), 'a'.repeat(64));
  assert.equal(sha256HexOf('abc'), null);
  assert.equal(sha256HexOf(null), null);

  const evDir = join(dir, '.film', 'analysis', REF_SHA, 'shots');
  mkdirSync(evDir, { recursive: true });
  writeFileSync(join(evDir, 'p.v1.json'), JSON.stringify({
    schema: 'evidence/0', source: { sha256: REF_SHA, duration: 4 }, version: 1,
    records: [{ evidenceId: 'ref:shots:1', cap: 'shots' }], relations: [],
  }));
  assert.equal(evidenceRecordsOf(dir, REF_SHA).length, 1);
  const evCheck = validatePlan(relaxedPlan({ shots: [{ id: 's01', role: null, slot: { at: 0, duration: 1, evidenceIds: ['ref:shots:1', 'ref:missing:2'] } }] }), { project: dir });
  assert.deepEqual(evCheck.errors, []);
  assert.deepEqual(evCheck.warnings.filter((w) => w.code === 'slot-evidence-missing').map((w) => w.message), ['slot evidence "ref:missing:2" is not in the reference evidence set']);
});

test('relaxed plan/0 errors: slot keys, slot values, reference, unknowns and unfilled slots', () => {
  const dir = project();
  const badSlot = validatePlan(relaxedPlan({
    shots: [{ id: 's01', role: null, slot: { at: -1, duration: 0, motion: '', beats: ['x'], flags: [1], evidenceIds: [2], transition: 'fade' } }],
  }), { project: dir });
  const slotCodes = codes(badSlot.errors);
  for (const code of ['slot-ungated', 'slot-at', 'slot-duration', 'slot-motion', 'slot-beats', 'slot-flags', 'slot-evidence-ids']) {
    assert.ok(slotCodes.includes(code), `expected ${code} in ${slotCodes}`);
  }

  const unfilled = validatePlan(relaxedPlan({ status: 'pending', shots: [{ id: 's01', role: null, slot: { at: 0, duration: 1 } }] }), { project: dir });
  assert.deepEqual(codes(unfilled.errors), ['slot-unfilled']);
  const skipped = validatePlan(relaxedPlan({ status: 'pending', shots: [{ id: 's01', role: null, slot: { at: 0, duration: 1 }, skip: { why: 'nothing fits' } }] }), { project: dir });
  assert.deepEqual(codes(skipped.errors), []);
  const filled = validatePlan(relaxedPlan({ status: 'pending', shots: [{ id: 's01', role: null, slot: { at: 0, duration: 1 }, source: 'assets/a.mp4', range: [0, 1] }] }), { project: dir });
  assert.deepEqual(codes(filled.errors), []);
  const emptySkip = validatePlan(relaxedPlan({ status: 'pending', shots: [{ id: 's01', role: null, slot: { at: 0, duration: 1 }, skip: { why: '  ' } }] }), { project: dir });
  assert.ok(codes(emptySkip.errors).includes('slot-skip'));
  assert.ok(codes(emptySkip.errors).includes('slot-unfilled'));

  const badRef = validatePlan(relaxedPlan({
    reference: { path: '../outside.mp4', sha256: '', range: [3, 1], gate: { version: 0, corpus: '' }, scale: { keep: 'fast', factor: 0 } },
  }), { project: dir });
  const refCodes = codes(badRef.errors);
  for (const code of ['reference-path', 'reference-sha256', 'reference-range', 'reference-gate', 'reference-scale']) {
    assert.ok(refCodes.includes(code), `expected ${code} in ${refCodes}`);
  }
  const missingRef = validatePlan(relaxedPlan({ reference: { ...relaxedPlan().reference, path: 'assets/missing.mp4' } }), { project: dir });
  assert.deepEqual(codes(missingRef.errors), []);
  assert.ok(codes(missingRef.warnings).includes('reference-missing'));
  const bareRef = validatePlan(relaxedPlan({ reference: { path: 'assets/a.mp4', sha256: REF_SHA } }), { project: dir });
  assert.deepEqual(codes(bareRef.errors), []);
  for (const code of ['reference-gate-missing', 'reference-scale-missing']) assert.ok(codes(bareRef.warnings).includes(code), `expected warning ${code}`);

  const badUnknowns = validatePlan(relaxedPlan({ unknowns: [{ what: '', why: '' }] }), { project: dir });
  assert.ok(codes(badUnknowns.errors).includes('unknown-what'));
  assert.ok(codes(badUnknowns.errors).includes('unknown-why'));
  assert.ok(codes(validatePlan(relaxedPlan({ unknowns: {} }), { project: dir }).errors).includes('unknowns'));

  const extra = validatePlan(relaxedPlan({ extra: true }), { project: dir });
  assert.deepEqual(codes(extra.errors), []);
  assert.ok(codes(extra.warnings).includes('unknown-field'));
});

test('planHash, revision and preserve read the raw plan for SPEC-031 gating', async () => {
  const dir = project();
  assert.equal(planHash(dir), null);
  assert.equal(revision(dir), null);
  assert.deepEqual(preserve(dir), []);
  assert.equal(planHash(null), null);
  assert.equal(revision(null), null);
  assert.deepEqual(preserve(null), []);

  put(dir, plan({ preserve: [{ clipId: 'c1', sourceRange: [0, 2] }] }));
  const expected = createHash('sha256').update(readFileSync(planPath(dir))).digest('hex').slice(0, 16);
  assert.equal(planHash(dir), expected);
  assert.equal(revision(dir), 1);
  assert.deepEqual(preserve(dir), [{ clipId: 'c1', sourceRange: [0, 2] }]);

  const view = await planView(dir);
  assert.equal(view.planHash, expected);
  assert.equal(planHash(view), expected);
  assert.equal(revision(view), 1);
  assert.deepEqual(preserve(view), [{ clipId: 'c1', sourceRange: [0, 2] }]);

  const next = await writePlan(dir, { ...view.plan, goal: 'changed' }, { expectedRevision: 1 });
  assert.notEqual(planHash(dir), expected);
  assert.equal(revision(next), 2);
  assert.equal(revision(dir), 2);

  writeFileSync(planPath(dir), '{ broken');
  assert.equal(planHash(dir), null);
  assert.equal(revision(dir), null);
  assert.deepEqual(preserve(dir), []);
  const invalid = await planView(dir);
  assert.equal(invalid.status, 'invalid');
  assert.equal(revision(invalid), null);
  assert.deepEqual(preserve(invalid), []);
});

test('the reference sha256 is part of baseRev and changing it expires the plan', () => {
  const dir = project();
  const p = relaxedPlan({ status: 'pending', baseRev: undefined });
  const base = filmRevision(dir, p);
  const replaced = filmRevision(dir, { ...p, reference: { ...p.reference, sha256: 'b'.repeat(64) } });
  assert.notEqual(base, replaced);
  assert.equal(filmRevision(dir, plan()), filmRevision(dir, plan({ reference: undefined })));
  assert.equal(planFreshness(dir, { ...p, baseRev: base }).stale, false);
  const stale = planFreshness(dir, { ...p, baseRev: base, reference: { ...p.reference, sha256: 'b'.repeat(64) } });
  assert.equal(stale.stale, true);
  assert.equal(stale.reason, 'base-rev-mismatch');
});

test('effectiveDecision: host wins, autopilot agent decisions need agent: and the current settings hash, cli never counts', () => {
  const dir = project();
  const budget = { ...DEFAULT_BUDGET };
  const autonomy = { mode: 'autopilot', budget };
  const hash = autonomySettingsHash(autonomy);
  const agentApprove = (over = {}) => decision({
    answer: 'approve', via: 'agent', decidedBy: 'agent:claude', policy: { mode: 'autopilot', settingsHash: hash }, ...over,
  });
  const agentOnly = plan({ decisions: [agentApprove()] });

  assert.equal(effectiveDecision(agentOnly, null), null);
  assert.equal(effectiveDecision(agentOnly, { mode: 'copilot', budget }), null);
  assert.equal(deriveStatus(agentOnly, { project: dir }), 'pending');

  assert.equal(effectiveDecision(agentOnly, autonomy).answer, 'approve');
  assert.equal(deriveStatus(agentOnly, { project: dir, autonomy }), 'approved');

  assert.equal(effectiveDecision(agentOnly, autonomy, { env: { OPENFILM_AUTONOMY: 'copilot' } }), null);
  assert.equal(deriveStatus(agentOnly, { project: dir, autonomy, env: { OPENFILM_AUTONOMY: 'copilot' } }), 'pending');
  assert.equal(effectiveDecision(agentOnly, { mode: 'copilot', budget }, { env: { OPENFILM_AUTONOMY: 'autopilot' } }), null);

  const changedBudget = { ...budget, maxDestructiveOps: 5 };
  assert.equal(effectiveDecision(agentOnly, { mode: 'autopilot', budget: changedBudget }), null);
  assert.equal(deriveStatus(agentOnly, { project: dir, autonomy: { mode: 'autopilot', budget: changedBudget } }), 'pending');

  assert.equal(effectiveDecision(plan({ decisions: [agentApprove({ policy: undefined })] }), autonomy), null);
  assert.equal(effectiveDecision(plan({ decisions: [agentApprove({ policy: { mode: 'copilot', settingsHash: hash } })] }), autonomy), null);
  assert.equal(effectiveDecision(plan({ decisions: [agentApprove({ decidedBy: 'cli' })] }), autonomy), null, 'a cli decision never counts');
  assert.equal(effectiveDecision(plan({ decisions: [agentApprove({ decidedBy: 'person' })] }), autonomy), null);

  const hostReject = decision({ answer: 'reject', via: 'host', decidedBy: 'person' });
  const hostThenAgent = plan({ decisions: [hostReject, agentApprove()] });
  assert.equal(effectiveDecision(hostThenAgent, autonomy).answer, 'reject');
  assert.equal(deriveStatus(hostThenAgent, { project: dir, autonomy }), 'rejected');

  assert.equal(effectiveDecision(plan({ decisions: [decision({ answer: 'approve' })] }), null).answer, 'approve');
  const twoHost = plan({ decisions: [decision({ answer: 'approve' }), decision({ answer: 'revise', via: 'host' })] });
  assert.equal(effectiveDecision(twoHost, null).answer, 'revise');
});

test('autonomy settings live in settings.json: read defaults, writes preserve other keys, env only downgrades', async () => {
  const dir = project();
  const fresh = await readAutonomy(dir);
  assert.equal(fresh.mode, 'copilot');
  assert.equal(fresh.configured, false);
  assert.deepEqual(fresh.budget, { ...DEFAULT_BUDGET });

  mkdirSync(join(dir, '.film'), { recursive: true });
  writeFileSync(join(dir, '.film', 'settings.json'), JSON.stringify({
    theme: 'dark',
    autonomy: { mode: 'autopilot', setAt: '2026-12-10T08:00:00Z', budget: { maxUsd: 2, maxMin: 60, maxReviewRounds: 3, maxDestructiveOps: 10 } },
  }));
  const read = await readAutonomy(dir);
  assert.deepEqual(read, {
    mode: 'autopilot', setAt: '2026-12-10T08:00:00Z',
    budget: { maxUsd: 2, maxMin: 60, maxReviewRounds: 3, maxDestructiveOps: 10 }, configured: true,
  });

  const written = await writeAutonomy(dir, { budget: { maxDestructiveOps: 2 } });
  assert.equal(written.mode, 'autopilot');
  assert.equal(written.budget.maxUsd, 2);
  assert.equal(written.budget.maxDestructiveOps, 2);
  const onDisk = JSON.parse(readFileSync(join(dir, '.film', 'settings.json'), 'utf8'));
  assert.equal(onDisk.theme, 'dark', 'other settings survive an autonomy write');
  assert.equal(onDisk.autonomy.mode, 'autopilot');
  assert.equal(onDisk.autonomy.budget.maxUsd, 2);
  assert.equal(onDisk.autonomy.budget.maxDestructiveOps, 2);
  assert.equal(typeof onDisk.autonomy.setAt, 'string');

  const downgraded = await effectiveAutonomy(dir, { env: { OPENFILM_AUTONOMY: 'copilot' } });
  assert.equal(downgraded.mode, 'copilot');
  assert.equal(downgraded.stored, 'autopilot');
  assert.equal(downgraded.source, 'env');
  const normal = await effectiveAutonomy(dir, { env: {} });
  assert.equal(normal.mode, 'autopilot');
  assert.equal(normal.settingsHash, autonomySettingsHash({ mode: 'autopilot', budget: onDisk.autonomy.budget }));

  const copilotDir = project();
  await writeAutonomy(copilotDir, { mode: 'copilot' });
  const refused = await effectiveAutonomy(copilotDir, { env: { OPENFILM_AUTONOMY: 'autopilot' } });
  assert.equal(refused.mode, 'copilot');
  assert.ok(refused.warnings.some((w) => w.code === 'autonomy-upgrade-refused'));
});

test('autonomyProjection: spend counts only unique autopilot commits after the effective approval, strict over-budget, policyRev null', async () => {
  const dir = project();
  const budget = { ...DEFAULT_BUDGET, maxUsd: 0.5, maxMin: 3, maxReviewRounds: 0, maxDestructiveOps: 3 };
  const autonomy = { mode: 'autopilot', budget };
  const hash = autonomySettingsHash(autonomy);
  const approvedAt = '2026-12-17T00:00:00.000Z';
  const decided = decision({ answer: 'approve', via: 'agent', decidedBy: 'agent:claude', at: approvedAt, policy: { mode: 'autopilot', settingsHash: hash } });
  const lines = [
    { kind: 'commit', at: '2026-12-16T23:59:59.000Z', mode: 'autopilot', opId: 'before', destructive: [{}, {}] },
    { kind: 'commit', at: '2026-12-17T00:00:00.000Z', mode: 'autopilot', opId: 'o1', destructive: [{}, {}], usage: { usd: 0.4, min: 2, reviewRounds: 1 } },
    { kind: 'commit', at: '2026-12-17T00:00:01.000Z', mode: 'autopilot', opId: 'o1', destructive: [{}, {}, {}] },
    { kind: 'undo', at: '2026-12-17T00:00:02.000Z', mode: 'autopilot', opId: 'undo1', destructive: [{}, {}, {}] },
    { kind: 'commit', at: '2026-12-17T00:00:03.000Z', mode: 'copilot', opId: 'o2', destructive: [{}, {}, {}] },
    { kind: 'commit', at: '2026-12-17T00:00:04.000Z', mode: 'autopilot', opId: 'o3', destructive: true },
    { kind: 'commit', at: '2026-12-17T00:00:05.000Z', mode: 'autopilot', opId: 'o4', ops: [{ destructive: true }, { destructive: false }], usage: { usd: 0.2, min: 1 } },
    { kind: 'commit', at: '2026-12-17T00:00:06.000Z', mode: 'autopilot', opId: 'o5', destructive: false },
  ];
  mkdirSync(join(dir, '.film'), { recursive: true });
  writeFileSync(join(dir, '.film', 'ops.jsonl'), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);

  const zero = { usd: 0, min: 0, reviewRounds: 0, destructiveOps: 0 };
  assert.deepEqual(deriveSpend(dir, decided, autonomy), { usd: 0.6, min: 3, reviewRounds: 1, destructiveOps: 4 });
  assert.deepEqual(deriveSpend(dir, { ...decided, answer: 'revise' }, autonomy), zero);
  assert.deepEqual(deriveSpend(dir, null, autonomy), zero);
  assert.deepEqual(deriveSpend(dir, decided, { mode: 'copilot', budget }), zero);

  const projection = autonomyProjection(dir, decided, autonomy);
  assert.equal(projection.mode, 'autopilot');
  assert.equal(projection.policyRev, null);
  assert.deepEqual(projection.limits, budget);
  assert.deepEqual(projection.spent, { usd: 0.6, min: 3, reviewRounds: 1, destructiveOps: 4 });
  assert.deepEqual(projection.exhausted, ['maxUsd', 'maxReviewRounds', 'maxDestructiveOps']);

  const boundary = autonomyProjection(dir, decided, { mode: 'autopilot', budget: { maxUsd: 0.6, maxMin: 3, maxReviewRounds: 1, maxDestructiveOps: 4 } });
  assert.deepEqual(boundary.exhausted, [], 'spent equal to quota is not exhausted');
  const copilot = autonomyProjection(dir, decided, { mode: 'copilot', budget });
  assert.equal(copilot.mode, 'copilot');
  assert.deepEqual(copilot.spent, zero);
  assert.deepEqual(copilot.exhausted, []);

  put(dir, plan({ decisions: [decided] }));
  const view = await planView(dir, { autonomy, env: {} });
  assert.equal(view.status, 'approved');
  assert.equal(view.effective.answer, 'approve');
  assert.deepEqual(view.autonomy.spent, { usd: 0.6, min: 3, reviewRounds: 1, destructiveOps: 4 });
  assert.deepEqual(view.autonomy.exhausted, ['maxUsd', 'maxReviewRounds', 'maxDestructiveOps']);
  const downgraded = await planView(dir, { autonomy, env: { OPENFILM_AUTONOMY: 'copilot' } });
  assert.equal(downgraded.status, 'pending');
  assert.equal(downgraded.effective, null);
  assert.equal(downgraded.autonomy.mode, 'copilot');
  assert.deepEqual(downgraded.autonomy.spent, zero);
});

test('planCoverage sums slots, skips and legacy shots; coverageOk allows max(0.5 s, 3%)', () => {
  const p = plan({
    brief: { goal: 'g', duration: 10 },
    shots: [
      { id: 's1', role: null, source: 'assets/a.mp4', range: [0, 2], slot: { at: 0, duration: 4 } },
      { id: 's2', role: null, slot: { at: 4, duration: 4 }, skip: { why: 'none' } },
      { id: 's3', role: null, slot: { at: 8, duration: 2 } },
    ],
  });
  const cov = planCoverage(p);
  assert.deepEqual(cov, { slots: { total: 3, filled: 1, skipped: 1, empty: 1 }, duration: { target: 10, planned: 4, delta: -6 } });
  assert.equal(coverageOk(cov), false, 'an empty slot fails coverage');

  const okCov = { slots: { total: 2, filled: 1, skipped: 1, empty: 0 }, duration: { target: 10, planned: 10.5, delta: 0.5 } };
  assert.equal(coverageOk(okCov), true);
  assert.equal(coverageOk({ ...okCov, duration: { target: 10, planned: 10.51, delta: 0.51 } }), false);
  assert.equal(coverageOk({ ...okCov, duration: { target: 100, planned: 103, delta: 3 } }), true);
  assert.equal(coverageOk({ ...okCov, duration: { target: 100, planned: 102, delta: -3 } }), true);
  assert.equal(coverageOk({ ...okCov, duration: { target: 100, planned: 103.01, delta: 3.01 } }), false);

  const refPlan = plan({
    brief: undefined, goal: 'g',
    reference: { path: 'assets/a.mp4', sha256: REF_SHA, range: [1, 5], gate: { version: GATE_VERSION, corpus: GATE_CORPUS }, scale: { keep: 'count', factor: 1 } },
    shots: [{ id: 's1', role: null, source: 'assets/a.mp4', range: [0, 2], slot: { at: 0, duration: 4 } }],
  });
  assert.equal(planCoverage(refPlan).duration.target, 4);
  const slotTarget = plan({ brief: { goal: 'g' }, shots: [{ id: 's1', role: null, slot: { at: 0, duration: 5 } }] });
  assert.equal(planCoverage(slotTarget).duration.target, 5);
  const legacy = plan({ brief: { goal: 'g', duration: 4 }, shots: [{ id: 's1', source: 'assets/a.mp4', range: [0, 4] }] });
  assert.deepEqual(planCoverage(legacy), { slots: { total: 0, filled: 0, skipped: 0, empty: 0 }, duration: { target: 4, planned: 4, delta: 0 } });
  assert.deepEqual(planCoverage(null), { slots: { total: 0, filled: 0, skipped: 0, empty: 0 }, duration: { target: 0, planned: 0, delta: 0 } });
});
