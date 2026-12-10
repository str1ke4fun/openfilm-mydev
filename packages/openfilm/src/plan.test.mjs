import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filmHtml } from './film-doc.mjs';
import {
  PLAN_SCHEMA, answerQuestion, decidePlan, deriveStatus, filmRevision, planFreshness, planPath, planView,
  readPlan, validatePlan, writePlan,
} from './plan.mjs';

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
