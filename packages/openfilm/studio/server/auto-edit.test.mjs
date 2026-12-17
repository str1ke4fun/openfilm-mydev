// @ts-check
/**
 * Studio auto-edit route tests (SPEC-031 §9.3). Direct handler tests use temp projects and call `autoEditRequest`
 * without opening a socket; one wiring test starts Studio on an ephemeral port to prove the project dispatcher
 * reaches the adapter for both `/context` and `/auto-edit/...` paths.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filmHtml, readFilmFile } from '../../src/film-doc.mjs';
import { filmHashOf, sha256Hex } from '../../src/auto-edit/core.mjs';
import { commitFilm } from '../../src/auto-edit/commit.mjs';
import { installPackage, revokeSource } from '../../src/auto-edit/experience.mjs';
import {
  autoEditRequest, matchAutoEditRoute, sanitizeBody, httpStatusForError, okResponse,
} from './auto-edit.mjs';
import { startStudio } from './server.mjs';
import { agentKeyOf } from './projects.mjs';

const DOOR = { stage: { w: 320, h: 180 }, tracks: [{ clips: [{ id: 'door', src: 'assets/take.mp4', at: 8, time: [10, 14], speed: 2 }] }] };
const TASK_INPUT = {
  schema: 'openfilm.task-input/1',
  originRef: 'turn-17',
  goal: 'Let the door moment come earlier and keep the last words and subtitles',
  scope: { axis: 'timeline', range: [8, 11], clips: ['face', 'door'] },
  requirements: [{ id: 'voice', kind: 'preserve-audio', clip: 'a2', range: [8, 11] }],
  preferences: ['keep the feeling at the end of the line'],
  deliverables: [{ kind: 'project' }],
};

/** A temp project with a valid film.html; optional extra files. */
function makeProject(t, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'of-auto-edit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'film.html'), filmHtml(DOOR));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

/** Recursive file tree with content hashes, for "read-only means no writes" checks. */
function treeOf(dir) {
  /** @type {Record<string, string>} */
  const out = {};
  const walk = (d, prefix) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = join(d, entry.name);
      if (entry.isDirectory()) { out[`${rel}/`] = 'dir'; walk(abs, rel); }
      else out[rel] = sha256Hex(readFileSync(abs));
    }
  };
  walk(dir, '');
  return out;
}

/** Direct route call: same code path as HTTP minus socket/JSON parsing. */
async function call(root, rest, { method = 'GET', query, body, caller = 'person', projectId = 'p1' } = {}) {
  return autoEditRequest({ root, projectId, rest, method, query, body, caller });
}

async function createTaskViaRoute(root, input = TASK_INPUT, opts = {}) {
  const res = await call(root, 'auto-edit/tasks', { method: 'POST', body: input, ...opts });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data;
}

/* ── helpers: routing, errors, sanitizing ────────────────────────────────── */

test('route matching covers SPEC-031 §9.3 paths and leaves other project routes alone', () => {
  assert.equal(matchAutoEditRoute('markers')?.name, undefined);
  assert.equal(matchAutoEditRoute('history')?.name, undefined);
  assert.equal(matchAutoEditRoute('context')?.name, 'context-project');
  assert.equal(matchAutoEditRoute('context/material')?.name, 'context-material');
  assert.equal(matchAutoEditRoute('auto-edit/context')?.name, 'context-project');
  assert.equal(matchAutoEditRoute('auto-edit/context/')?.name, 'context-project');
  assert.equal(matchAutoEditRoute('auto-edit/tasks')?.name, 'tasks-create');
  assert.deepEqual(matchAutoEditRoute('auto-edit/tasks/t1')?.params, { taskId: 't1' });
  assert.equal(matchAutoEditRoute('auto-edit/tasks/t1/cancel')?.name, 'task-cancel');
  assert.equal(matchAutoEditRoute('auto-edit/tasks/t1/trials')?.name, 'task-trials');
  assert.equal(matchAutoEditRoute('auto-edit/tasks/t1/commit')?.name, 'task-commit');
  assert.equal(matchAutoEditRoute('auto-edit/tasks/t1/reviews')?.name, 'task-reviews');
  assert.equal(matchAutoEditRoute('auto-edit/tasks/t1/review-status')?.name, 'task-review-status');
  assert.equal(matchAutoEditRoute('auto-edit/tasks/t1/deliver')?.name, 'task-deliver');
  assert.equal(matchAutoEditRoute('auto-edit/trials/tr1/candidates')?.name, 'trial-candidates');
  assert.equal(matchAutoEditRoute('auto-edit/trials/tr1/compare')?.name, 'trial-compare');
  assert.equal(matchAutoEditRoute('auto-edit/candidates/c1/preview')?.name, 'candidate-preview');
  assert.deepEqual(matchAutoEditRoute('auto-edit/operations/op1')?.params, { opId: 'op1' });
  assert.equal(matchAutoEditRoute('auto-edit/operations/op1/undo')?.name, 'operation-undo');
  assert.equal(matchAutoEditRoute('auto-edit/reviews/rv1/assessments')?.name, 'review-assessments');
  assert.equal(matchAutoEditRoute('auto-edit/experience/find')?.name, 'experience-find');
  assert.deepEqual(matchAutoEditRoute('auto-edit/experience/interview-cut')?.params, { cardId: 'interview-cut' });
});

test('error codes map to the route status contract', () => {
  assert.equal(httpStatusForError({ code: 'task-missing', exitCode: 2 }), 404);
  assert.equal(httpStatusForError({ code: 'card-missing', exitCode: 2 }), 404);
  assert.equal(httpStatusForError({ code: 'target-missing', exitCode: 2 }), 404);
  assert.equal(httpStatusForError({ code: 'delegation-required', exitCode: 4 }), 403);
  assert.equal(httpStatusForError({ code: 'unauthorized', exitCode: 4 }), 403);
  assert.equal(httpStatusForError({ code: 'base-stale', exitCode: 1 }), 409);
  assert.equal(httpStatusForError({ code: 'task-stale', exitCode: 1 }), 409);
  assert.equal(httpStatusForError({ code: 'dependency-stale', exitCode: 1 }), 409);
  assert.equal(httpStatusForError({ code: 'opid-reused', exitCode: 1 }), 409);
  assert.equal(httpStatusForError({ code: 'reconcile-required', exitCode: 1 }), 409);
  assert.equal(httpStatusForError({ code: 'invalid-ops', exitCode: 2 }), 422);
  assert.equal(httpStatusForError({ code: 'undo-blocked', exitCode: 4 }), 422);
  assert.equal(httpStatusForError({ code: 'invalid-range', exitCode: 2 }), 400);
  assert.equal(httpStatusForError({ code: 'invalid-task-input', exitCode: 2 }), 400);
  assert.equal(httpStatusForError({ code: 'failpoint-triggered', exitCode: 1 }), 500);
  assert.equal(httpStatusForError({ code: 'internal-error', exitCode: 1 }), 500);
  assert.equal(httpStatusForError({ code: 'delivery-refused', exitCode: 1, data: { reasons: [{ kind: 'film', code: 'stale' }] } }), 409);
  assert.equal(httpStatusForError({ code: 'delivery-refused', exitCode: 1, data: { reasons: [{ kind: 'review', code: 'missing' }] } }), 422);
  assert.equal(httpStatusForError({ code: 'delivery-id-conflict', exitCode: 1 }), 409);
  assert.equal(httpStatusForError({ code: 'assessment-id-conflict', exitCode: 1 }), 409);
  assert.equal(httpStatusForError({ code: 'review-id-exists', exitCode: 1 }), 409);
  assert.equal(httpStatusForError({ code: 'authorization-required', exitCode: 4 }), 403);
  assert.equal(httpStatusForError({ code: 'not-authorized', exitCode: 4 }), 403);
  assert.equal(httpStatusForError({ code: 'invalid-hash', exitCode: 2 }), 400);
  assert.equal(httpStatusForError({ code: 'cursor-stale', exitCode: 1 }), 409);
});

test('sanitizeBody strips identity and policy claims at every depth but keeps real input', () => {
  const clean = sanitizeBody({
    actor: 'person', decidedBy: 'person', via: 'host', policy: { mode: 'autopilot' }, projectId: 'other',
    goal: 'keep me', scope: { axis: 'timeline', range: [0, 1] },
    ops: [{ type: 'props', clip: 'door', actor: 'person', props: { volume: 0.5 } }],
    options: { decidedBy: 'person', range: [1, 2] },
  });
  assert.deepEqual(clean, {
    goal: 'keep me', scope: { axis: 'timeline', range: [0, 1] },
    ops: [{ type: 'props', clip: 'door', props: { volume: 0.5 } }],
    options: { range: [1, 2] },
  });
});

test('okResponse preserves service envelopes and wraps bare results', () => {
  const raw = okResponse('task create', { taskId: 't1' });
  assert.equal(raw.status, 200);
  assert.deepEqual(raw.body, { schema: 'openfilm.auto-edit/1', command: 'task create', ok: true, status: 'ok', data: { taskId: 't1' }, warnings: [], nextActions: [] });
  const wrapped = okResponse('context project', { schema: 'openfilm.context/1', command: 'context project', ok: true, status: 'partial', data: { a: 1 }, warnings: [{ code: 'x' }], nextActions: ['y'] });
  assert.equal(wrapped.body.status, 'partial');
  assert.deepEqual(wrapped.body.warnings, [{ code: 'x' }]);
  assert.deepEqual(wrapped.body.data, { a: 1 });
});

/* ── tasks ───────────────────────────────────────────────────────────────── */

test('task create/GET/PATCH/cancel: revisions, 409 conflict, actor from connection only', async (t) => {
  const root = makeProject(t);
  const created = await createTaskViaRoute(root);
  assert.match(created.taskId, /^t[0-9a-f]+$/);
  assert.equal(created.taskRev, 1);
  assert.equal(created.task.goal, TASK_INPUT.goal);
  assert.equal(created.authorization.authorized, true);
  assert.equal(created.authorization.decidedBy, 'person');
  assert.equal(created.authorization.via, 'host');
  assert.deepEqual(created.missingDecisions, []);
  assert.equal(existsSync(join(root, '.film/auto-edit/tasks', created.taskId, 'task.json')), true);

  const got = await call(root, `auto-edit/tasks/${created.taskId}`);
  assert.equal(got.status, 200);
  assert.equal(got.body.data.taskId, created.taskId);
  assert.equal(got.body.data.taskRev, 1);
  assert.equal(got.body.data.phase, 'ready');

  const amended = await call(root, `auto-edit/tasks/${created.taskId}`, {
    method: 'PATCH', body: { expectedTaskRev: 1, input: { goal: 'A narrower goal', preferences: ['shorter'] } },
  });
  assert.equal(amended.status, 200);
  assert.equal(amended.body.data.taskRev, 2);
  assert.equal(amended.body.data.task.goal, 'A narrower goal');

  const stale = await call(root, `auto-edit/tasks/${created.taskId}`, {
    method: 'PATCH', body: { expectedTaskRev: 1, input: { goal: 'Too late' } },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.ok, false);
  assert.equal(stale.body.error.code, 'task-stale');
  assert.equal(stale.body.error.expected, 1);
  assert.equal(stale.body.error.actual, 2);

  const missing = await call(root, 'auto-edit/tasks/t-missing');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'task-missing');

  // A body cannot claim to be the person: an agent connection stays an unauthorized draft.
  const agentDraft = await createTaskViaRoute(root, {
    ...TASK_INPUT,
    actor: 'person', decidedBy: 'person', via: 'host', authorized: true,
    policy: { mode: 'autopilot', settingsHash: 'whatever' }, projectId: 'some-other-project',
  }, { caller: 'agent' });
  assert.equal(agentDraft.authorization.authorized, false);
  assert.equal(agentDraft.authorization.decidedBy, 'agent:studio');
  assert.equal(agentDraft.authorization.via, 'agent');
  assert.equal(agentDraft.authorization.mode, 'copilot');
  assert.equal(agentDraft.authorization.reason, 'copilot-mode-human-required');
  assert.equal(agentDraft.missingDecisions.length, 1);
  assert.equal(agentDraft.task.authorization.trusted, false);
  assert.equal(agentDraft.task.authorization.decidedBy, 'agent:studio');

  // A person's task is controlled: an agent connection cannot amend or cancel it in copilot mode.
  const agentAmend = await call(root, `auto-edit/tasks/${created.taskId}`, {
    method: 'PATCH', caller: 'agent', body: { expectedTaskRev: 2, input: { goal: 'agent override' } },
  });
  assert.equal(agentAmend.status, 403);
  assert.equal(agentAmend.body.error.code, 'delegation-required');
  const agentCancel = await call(root, `auto-edit/tasks/${created.taskId}/cancel`, { method: 'POST', caller: 'agent' });
  assert.equal(agentCancel.status, 403);

  // The person can cancel; an in-flight intent refuses cancellation and is never dropped.
  const intentDir = join(root, '.film/auto-edit/operations/op-inflight');
  mkdirSync(intentDir, { recursive: true });
  writeFileSync(join(intentDir, 'intent.json'), JSON.stringify({
    schema: 'openfilm.op-intent/1', opId: 'op-inflight', taskId: created.taskId, candidateId: 'c1',
    baseHash: filmHashOf(readFileSync(join(root, 'film.html'), 'utf8')),
    afterHash: `sha256:${'ab'.repeat(32)}`, createdAt: new Date().toISOString(),
  }));
  const refused = await call(root, `auto-edit/tasks/${created.taskId}/cancel`, { method: 'POST' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, 'in-flight-commit');
  assert.equal(refused.body.data.cancelled, false);
  assert.equal(refused.body.data.pendingOperations.length, 1);
  assert.equal(refused.body.data.pendingOperations[0].opId, 'op-inflight');
  assert.equal(existsSync(join(intentDir, 'intent.json')), true, 'cancel must never drop an in-flight intent');

  rmSync(intentDir, { recursive: true, force: true });
  const cancelled = await call(root, `auto-edit/tasks/${created.taskId}/cancel`, { method: 'POST' });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.data.cancelled, true);
  assert.equal(cancelled.body.data.phase, 'cancelled');

  const afterCancel = await call(root, `auto-edit/tasks/${created.taskId}`);
  assert.equal(afterCancel.body.data.phase, 'cancelled');
  assert.equal(afterCancel.body.data.acceptsNewWork, false);
});

test('task create validates the draft and method mismatches are 405 envelopes', async (t) => {
  const root = makeProject(t);
  const bad = await call(root, 'auto-edit/tasks', { method: 'POST', body: { schema: 'openfilm.task-input/1', goal: 'x', scope: { axis: 'timeline', range: [5, 2] } } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.ok, false);
  assert.equal(bad.body.error.code, 'invalid-task-input');

  const created = await createTaskViaRoute(root);
  const wrongMethod = await call(root, `auto-edit/tasks/${created.taskId}`, { method: 'POST', body: {} });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.body.error.code, 'method-not-allowed');
  assert.deepEqual(wrongMethod.body.data.allowed, ['GET', 'PATCH']);
});

/* ── preview ─────────────────────────────────────────────────────────────── */

/** Write a candidate snapshot in the target layout used by trials and preview. */
function makeCandidate(root, { taskId = 't1', trialId = 'tr1', candidateId, film }) {
  const dir = join(root, '.film/auto-edit/tasks', taskId, 'trials', trialId, candidateId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'candidate.json'), JSON.stringify({ candidateId, taskId, trialId, state: 'proposed' }));
  writeFileSync(join(dir, 'film.html'), filmHtml(film));
  return dir;
}

test('candidate preview: capability + depsStatus, cache-only writes, unsupported never falls back to main', async (t) => {
  const root = makeProject(t, { 'assets/take.mp4': 'fake-media-bytes' });
  const mainBefore = readFileSync(join(root, 'film.html'), 'utf8');
  const mainHash = filmHashOf(mainBefore);
  const moved = {
    stage: { w: 320, h: 180 },
    tracks: [{ clips: [{ id: 'door', src: 'assets/take.mp4', at: 6, time: [10, 14], speed: 2 }] }],
  };
  const cADir = makeCandidate(root, { candidateId: 'cA', film: moved });
  const candidateHash = filmHashOf(readFileSync(join(cADir, 'film.html'), 'utf8'));
  assert.notEqual(candidateHash, mainHash);

  const res = await call(root, 'auto-edit/candidates/cA/preview', { method: 'POST', body: { timeline: '0:4', mode: 'sheet,mix' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(Array.isArray(res.body.warnings), true);
  const data = res.body.data;
  assert.ok(data.previewCapability, 'previewCapability is returned');
  assert.equal(data.previewCapability.dimensions.target.kind, 'candidate');
  assert.equal(data.previewCapability.dimensions.target.id, 'cA');
  assert.ok(['exact', 'partial', 'unsupported'].includes(data.previewCapability.overall));
  assert.ok(['complete', 'partial', 'unverified'].includes(data.depsStatus));
  assert.equal(data.depsStatus, data.previewCapability.depsStatus);
  assert.equal(data.target, 'candidate:cA');
  assert.equal(data.origin.kind, 'candidate');
  assert.equal(data.filmHash, candidateHash, 'preview reports the candidate content identity');
  assert.deepEqual(data.requestedRange, [0, 4]);
  assert.equal(readFileSync(join(root, 'film.html'), 'utf8'), mainBefore, 'preview never modifies the main film');
  assert.equal(filmHashOf(readFileSync(join(root, 'film.html'), 'utf8')), mainHash);
  assert.equal(typeof data.cacheDir, 'string');
  assert.match(data.cacheDir, /^\.film\/.*cache/);
  assert.equal(existsSync(join(root, data.cacheDir)), true, 'preview writes only its cache entry');
  assert.equal(readFileSync(join(cADir, 'film.html'), 'utf8'), filmHtml(moved), 'the candidate snapshot itself is immutable');

  // Missing required resource: capability unsupported, no rendering, and the target stays the candidate.
  const ghost = {
    stage: { w: 320, h: 180 },
    tracks: [{ clips: [{ id: 'ghost', src: 'assets/ghost.mp4', at: 0, time: [0, 2] }] }],
  };
  const ghostDir = makeCandidate(root, { candidateId: 'cMissing', film: ghost });
  const ghostHash = filmHashOf(readFileSync(join(ghostDir, 'film.html'), 'utf8'));
  const treeBeforeBad = treeOf(root);
  const bad = await call(root, 'auto-edit/candidates/cMissing/preview', { method: 'POST', body: { mode: 'sheet,mix' } });
  assert.equal(bad.status, 200, JSON.stringify(bad.body));
  assert.equal(bad.body.ok, true);
  assert.equal(bad.body.status, 'unsupported');
  assert.equal(bad.body.data.status, 'unsupported');
  assert.equal(bad.body.data.ok, false);
  assert.equal(bad.body.data.previewCapability.overall, 'unsupported');
  assert.equal(bad.body.data.previewCapability.dimensions.target.kind, 'candidate');
  assert.equal(bad.body.data.previewCapability.dimensions.target.id, 'cMissing');
  assert.equal(bad.body.data.previewCapability.reasons.some((r) => r.code === 'resource-missing'), true);
  assert.equal(bad.body.data.origin.kind, 'candidate');
  assert.equal(bad.body.data.origin.id, 'cMissing');
  assert.equal(bad.body.data.target, 'candidate:cMissing');
  assert.equal(bad.body.data.cacheKey, null);
  assert.deepEqual(bad.body.data.files, []);
  assert.equal(bad.body.data.filmHash, ghostHash, 'unsupported still names the candidate hash');
  assert.notEqual(bad.body.data.filmHash, mainHash, 'never silently reports or renders the main film');
  assert.equal(readFileSync(join(root, 'film.html'), 'utf8'), mainBefore);
  assert.deepEqual(treeOf(root), treeBeforeBad, 'an unsupported preview writes nothing at all');

  // A missing candidate is a 404 target-missing, never a fallback to main.
  const missing = await call(root, 'auto-edit/candidates/cNope/preview', { method: 'POST', body: {} });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'target-missing');
});

/* ── context ─────────────────────────────────────────────────────────────── */

test('context: project/material reads are read-only and report coverage, cursors and target', async (t) => {
  const root = makeProject(t);
  const before = treeOf(root);
  const mainHash = filmHashOf(readFileSync(join(root, 'film.html'), 'utf8'));

  const project = await call(root, 'context', { query: { view: 'project' } });
  assert.equal(project.status, 200, JSON.stringify(project.body));
  assert.equal(project.body.ok, true);
  assert.equal(project.body.command, 'context project');
  assert.equal(project.body.schema, 'openfilm.context/1');
  assert.equal(project.body.data.schema, 'openfilm.context/1');
  assert.equal(project.body.data.mode, 'project');
  assert.equal(project.body.data.project.filmHash, mainHash);
  assert.equal(project.body.data.task, null);
  assert.equal(typeof project.body.data.coverage, 'object');
  assert.equal(typeof project.body.data.page.omitted, 'number');
  assert.equal(typeof project.body.data.page.complete, 'boolean');
  assert.equal(typeof project.body.data.cursor, 'string');

  const alias = await call(root, 'auto-edit/context', { query: { view: 'project', fields: 'coverage,gaps', budget: 2048 } });
  assert.equal(alias.status, 200, JSON.stringify(alias.body));
  assert.equal(alias.body.command, 'context project');
  assert.equal(alias.body.data.coverage.queriedFields.includes('coverage'), true);
  assert.equal(alias.body.data.coverage.queriedFields.includes('gaps'), true);

  const material = await call(root, 'context', { query: { view: 'material', timeline: '8:11', target: 'main' } });
  assert.equal(material.status, 200, JSON.stringify(material.body));
  assert.equal(material.body.ok, true);
  assert.equal(material.body.command, 'context material');
  assert.equal(material.body.data.schema, 'openfilm.context/1');
  assert.equal(material.body.data.view, 'material');
  assert.equal(material.body.data.mode, 'timeline');
  assert.equal(typeof material.body.data.coverage, 'object');
  assert.equal(typeof material.body.data.page, 'object');
  assert.equal(material.body.data.target?.kind, 'main');

  const posted = await call(root, 'context/material', { method: 'POST', body: { query: 'door', limit: 4 } });
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  assert.equal(posted.body.command, 'context material');
  assert.equal(posted.body.data.view, 'material');
  assert.equal(posted.body.data.mode, 'query');
  assert.equal(existsSync(join(root, '.film/review.json')), false);

  const aliasMat = await call(root, 'auto-edit/context/material', { method: 'POST', body: { source: 'assets/take.mp4', range: '10:14', neighbors: 1 } });
  assert.equal(aliasMat.status, 200, JSON.stringify(aliasMat.body));
  assert.equal(aliasMat.body.command, 'context material');
  assert.equal(aliasMat.body.data.view, 'material');
  assert.equal(aliasMat.body.data.mode, 'source');

  const missingTarget = await call(root, 'auto-edit/context', { query: { view: 'material', task: 'tNope', timeline: '8:11', target: 'candidate:cNope' } });
  assert.equal(missingTarget.status, 404, JSON.stringify(missingTarget.body));
  assert.equal(missingTarget.body.ok, false);

  // Read-only: no analysis, uploads, logs or task files are produced by any context query.
  assert.deepEqual(treeOf(root), before, 'context queries must not write any project file');
});

/* ── task reviews ────────────────────────────────────────────────────────── */

const REVIEW_TASK_INPUT = {
  schema: 'openfilm.task-input/1',
  originRef: 'turn-17',
  goal: 'Keep the door moment and the last words',
  scope: { axis: 'project' },
  requirements: [],
  deliverables: [{ kind: 'project' }],
};

test('reviews: run/assess/read write only openfilm.task-review/1 records, actor comes from the connection', async (t) => {
  const root = makeProject(t);
  const filmBefore = readFileSync(join(root, 'film.html'), 'utf8');
  const mainHash = filmHashOf(filmBefore);
  const task = await createTaskViaRoute(root, REVIEW_TASK_INPUT);

  const ran = await call(root, `auto-edit/tasks/${task.taskId}/reviews`, {
    method: 'POST', body: { provided: [{ ref: 'sheet1', modality: 'image' }] },
  });
  assert.equal(ran.status, 200, JSON.stringify(ran.body));
  assert.equal(ran.body.ok, true);
  assert.equal(ran.body.command, 'task review run');
  const review = ran.body.data;
  assert.equal(review.schema, 'openfilm.task-review/1');
  assert.match(review.reviewId, /^rv/);
  assert.equal(review.taskId, task.taskId);
  assert.equal(review.taskRev, 1);
  assert.equal(review.target.kind, 'main');
  assert.equal(review.target.filmHash, mainHash);
  assert.equal(review.delivery, 'pending');
  assert.equal(review.actor, 'person');
  assert.equal(review.channels.image, true);
  assert.equal(review.channels.audio, false);
  assert.equal(review.provided.length, 1);
  const parseCheck = review.checks.find((/** @type {any} */ c) => c.id === 'film-parse');
  assert.equal(parseCheck.state, 'pass');
  const reviewFile = join(root, `.film/auto-edit/tasks/${task.taskId}/reviews/${review.reviewId}.json`);
  assert.equal(existsSync(reviewFile), true);
  assert.equal(JSON.parse(readFileSync(reviewFile, 'utf8')).schema, 'openfilm.task-review/1');

  // Assessments append immutable events; the person's connection is recorded as human even if the body claims otherwise.
  const assessed = await call(root, `auto-edit/reviews/${review.reviewId}/assessments`, {
    method: 'POST', body: { eventId: 'ev1', by: 'agent', question: 'Is the end of the line intact?', answer: 'yes', window: [8, 11] },
  });
  assert.equal(assessed.status, 200, JSON.stringify(assessed.body));
  assert.equal(assessed.body.command, 'task review assess');
  assert.equal(assessed.body.data.written, 1);
  assert.equal(assessed.body.data.assessment.schema, 'openfilm.task-assessment/1');
  assert.equal(assessed.body.data.assessment.by, 'human');
  assert.equal(assessed.body.data.assessment.actor, 'person');
  const eventFile = join(root, `.film/auto-edit/tasks/${task.taskId}/reviews/${review.reviewId}/assessments/ev1.json`);
  assert.equal(existsSync(eventFile), true);

  // Same eventId + same payload is idempotent; different content conflicts (409) and never overwrites.
  const again = await call(root, `auto-edit/reviews/${review.reviewId}/assessments`, {
    method: 'POST', body: { eventId: 'ev1', question: 'Is the end of the line intact?', answer: 'yes', window: [8, 11] },
  });
  assert.equal(again.status, 200);
  assert.equal(again.body.data.deduplicated, 1);
  assert.equal(again.body.data.written, 0);
  const conflict = await call(root, `auto-edit/reviews/${review.reviewId}/assessments`, {
    method: 'POST', body: { eventId: 'ev1', question: 'Is the end of the line intact?', answer: 'no', window: [8, 11] },
  });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal(conflict.body.error.code, 'assessment-id-conflict');

  // Reading the review merges assessments without modifying the stored record.
  const rawBefore = readFileSync(reviewFile, 'utf8');
  const got = await call(root, `auto-edit/reviews/${review.reviewId}`);
  assert.equal(got.status, 200, JSON.stringify(got.body));
  assert.equal(got.body.data.reviewId, review.reviewId);
  assert.equal(got.body.data.assessments.length, 1);
  assert.equal(readFileSync(reviewFile, 'utf8'), rawBefore);
  const missing = await call(root, 'auto-edit/reviews/rv-nope/assessments', { method: 'POST', body: { question: 'q', answer: 'a' } });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'review-missing');

  // An agent connection on the person's controlled task is refused before any review or assessment is written.
  const agentReview = await call(root, `auto-edit/tasks/${task.taskId}/reviews`, { method: 'POST', caller: 'agent', body: {} });
  assert.equal(agentReview.status, 403);
  assert.equal(agentReview.body.error.code, 'delegation-required');
  const agentAssess = await call(root, `auto-edit/reviews/${review.reviewId}/assessments`, {
    method: 'POST', caller: 'agent', body: { question: 'q', answer: 'a' },
  });
  assert.equal(agentAssess.status, 403);
  assert.equal(agentAssess.body.error.code, 'delegation-required');

  // Task review never writes the SPEC-027 metric review file and never edits the film.
  assert.equal(existsSync(join(root, '.film/review.json')), false);
  assert.equal(readFileSync(join(root, 'film.html'), 'utf8'), filmBefore);
});

test('review-status and deliver: ready/delivered derivation, idempotent receipt, stale 409 and missing-item 422 reasons', async (t) => {
  const root = makeProject(t);
  const filmBefore = readFileSync(join(root, 'film.html'), 'utf8');
  const mainHash = filmHashOf(filmBefore);
  const task = await createTaskViaRoute(root, REVIEW_TASK_INPUT);

  const before = await call(root, `auto-edit/tasks/${task.taskId}/review-status`);
  assert.equal(before.status, 200, JSON.stringify(before.body));
  assert.equal(before.body.command, 'task review status');
  assert.equal(before.body.data.schema, 'openfilm.task-review/1');
  assert.equal(before.body.data.kind, 'task-review-status');
  assert.equal(before.body.data.ready, false);
  assert.equal(before.body.data.delivered, false);
  assert.equal(before.body.data.status, 'pending', `unexpected pre-review status ${before.body.data.status}`);
  assert.ok(before.body.data.reasons.some((/** @type {any} */ r) => r.code === 'review-missing' && r.target === 'main'));

  const ran = await call(root, `auto-edit/tasks/${task.taskId}/reviews`, { method: 'POST', body: {} });
  const reviewId = ran.body.data.reviewId;
  const ready = await call(root, `auto-edit/tasks/${task.taskId}/review-status`);
  assert.equal(ready.status, 200);
  assert.equal(ready.body.data.status, 'ready');
  assert.equal(ready.body.data.ok, true);
  assert.equal(ready.body.data.ready, true);
  assert.equal(ready.body.data.delivered, false);
  assert.equal(ready.body.data.film.filmHash, mainHash);
  assert.equal(ready.body.data.reviews[0].reviewId, reviewId);
  assert.equal(ready.body.data.reviews[0].fresh, true);
  assert.deepEqual(ready.body.data.nextActions, ['task-deliver']);

  // Stale filmHash is a state conflict (409) with the exact film reason; nothing is written for a refused delivery.
  const staleFilm = await call(root, `auto-edit/tasks/${task.taskId}/deliver`, {
    method: 'POST',
    body: { taskRev: 1, filmHash: `sha256:${'00'.repeat(32)}`, artifactIds: [], reviewIds: [reviewId], deliveryId: 'd-stale' },
  });
  assert.equal(staleFilm.status, 409, JSON.stringify(staleFilm.body));
  assert.equal(staleFilm.body.ok, false);
  assert.equal(staleFilm.body.error.code, 'delivery-refused');
  const staleReasons = staleFilm.body.data.reasons;
  assert.ok(staleReasons.some((/** @type {any} */ r) => r.kind === 'film' && r.item === 'filmHash' && r.code === 'stale' && r.cause === 'film-changed'));
  assert.equal(existsSync(join(root, `.film/auto-edit/tasks/${task.taskId}/deliveries/d-stale.json`)), false);

  // Unknown review / missing artifact are per-item missing reasons (422), never a silent receipt.
  const missingReview = await call(root, `auto-edit/tasks/${task.taskId}/deliver`, {
    method: 'POST',
    body: { taskRev: 1, filmHash: mainHash, artifactIds: [], reviewIds: ['rv-unknown'], deliveryId: 'd-missing-review' },
  });
  assert.equal(missingReview.status, 422, JSON.stringify(missingReview.body));
  assert.equal(missingReview.body.error.code, 'delivery-refused');
  assert.ok(missingReview.body.data.reasons.some((/** @type {any} */ r) => r.kind === 'review' && r.item === 'rv-unknown' && r.code === 'missing' && r.cause === 'review-missing'));
  const missingArtifact = await call(root, `auto-edit/tasks/${task.taskId}/deliver`, {
    method: 'POST',
    body: { taskRev: 1, filmHash: mainHash, artifactIds: ['art-unknown'], reviewIds: [reviewId], deliveryId: 'd-missing-artifact' },
  });
  assert.equal(missingArtifact.status, 422, JSON.stringify(missingArtifact.body));
  assert.ok(missingArtifact.body.data.reasons.some((/** @type {any} */ r) => r.kind === 'artifact' && r.item === 'art-unknown' && r.code === 'missing'));
  assert.equal(existsSync(join(root, `.film/auto-edit/tasks/${task.taskId}/deliveries/d-missing-review.json`)), false);
  assert.equal(existsSync(join(root, `.film/auto-edit/tasks/${task.taskId}/deliveries/d-missing-artifact.json`)), false);

  // A successful managed delivery: host decision from the connection; body actor/decidedBy claims are ignored.
  const deliverBody = {
    taskRev: 1, filmHash: mainHash, artifactIds: [], reviewIds: [reviewId], deliveryId: 'd1',
    actor: 'agent:someone-else', decidedBy: 'agent:someone-else', via: 'agent', policy: { mode: 'autopilot' },
  };
  const delivered = await call(root, `auto-edit/tasks/${task.taskId}/deliver`, { method: 'POST', body: deliverBody });
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
  assert.equal(delivered.body.ok, true);
  assert.equal(delivered.body.command, 'task deliver');
  const receipt = delivered.body.data;
  assert.equal(receipt.schema, 'openfilm.task-delivery/1');
  assert.equal(receipt.deliveryId, 'd1');
  assert.equal(receipt.taskId, task.taskId);
  assert.equal(receipt.taskRev, 1);
  assert.equal(receipt.filmHash, mainHash);
  assert.equal(receipt.delivered, true);
  assert.equal(receipt.managed, true);
  assert.equal(receipt.actor, 'person');
  assert.equal(receipt.via, 'host');
  assert.deepEqual(receipt.reviewIds, [reviewId]);
  assert.ok(receipt.requestHash);
  const receiptFile = join(root, `.film/auto-edit/tasks/${task.taskId}/deliveries/d1.json`);
  assert.equal(existsSync(receiptFile), true);
  assert.equal(JSON.parse(readFileSync(receiptFile, 'utf8')).requestHash, receipt.requestHash);

  // Replaying the same deliveryId with the same request reads the stored receipt only (no rewrite).
  const rawReceipt = readFileSync(receiptFile, 'utf8');
  const replay = await call(root, `auto-edit/tasks/${task.taskId}/deliver`, { method: 'POST', body: deliverBody });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.data.deliveryId, 'd1');
  assert.equal(replay.body.data.idempotent, true);
  assert.equal(replay.body.data.requestHash, receipt.requestHash);
  assert.equal(readFileSync(receiptFile, 'utf8'), rawReceipt);

  // The same deliveryId with a different request is a conflict (409) and leaves the receipt untouched.
  const reused = await call(root, `auto-edit/tasks/${task.taskId}/deliver`, {
    method: 'POST', body: { ...deliverBody, reviewIds: [] },
  });
  assert.equal(reused.status, 409, JSON.stringify(reused.body));
  assert.equal(reused.body.error.code, 'delivery-id-conflict');
  assert.equal(readFileSync(receiptFile, 'utf8'), rawReceipt);

  // The derived status now reports delivered with the matching receipt.
  const after = await call(root, `auto-edit/tasks/${task.taskId}/review-status`);
  assert.equal(after.status, 200);
  assert.equal(after.body.data.status, 'delivered');
  assert.equal(after.body.data.delivered, true);
  assert.equal(after.body.data.delivery.deliveryId, 'd1');

  // An agent connection cannot sign off a person's controlled task; the person's film stays untouched.
  const agentDeliver = await call(root, `auto-edit/tasks/${task.taskId}/deliver`, {
    method: 'POST', caller: 'agent', body: { ...deliverBody, deliveryId: 'd-agent' },
  });
  assert.equal(agentDeliver.status, 403, JSON.stringify(agentDeliver.body));
  assert.equal(agentDeliver.body.error.code, 'delegation-required');
  assert.equal(existsSync(join(root, `.film/auto-edit/tasks/${task.taskId}/deliveries/d-agent.json`)), false);

  // Once the film changes, the review and any earlier artifact are stale (T12): the status says stale and a
  // delivery against the old hash is refused with the film reason; only a fresh review makes it ready again.
  const changedHtml = filmHtml({
    stage: { w: 320, h: 180 },
    tracks: [{ clips: [{ id: 'door', src: 'assets/take.mp4', at: 2, time: [10, 14], speed: 2 }] }],
  });
  writeFileSync(join(root, 'film.html'), changedHtml);
  const changedHash = filmHashOf(readFileSync(join(root, 'film.html'), 'utf8'));
  assert.notEqual(changedHash, mainHash);
  const staleStatus = await call(root, `auto-edit/tasks/${task.taskId}/review-status`);
  assert.equal(staleStatus.status, 200);
  assert.equal(staleStatus.body.data.status, 'stale');
  assert.equal(staleStatus.body.data.ready, false);
  const staleDelivery = await call(root, `auto-edit/tasks/${task.taskId}/deliver`, {
    method: 'POST', body: { taskRev: 1, filmHash: changedHash, artifactIds: [], reviewIds: [reviewId], deliveryId: 'd2' },
  });
  assert.equal(staleDelivery.status, 409, JSON.stringify(staleDelivery.body));
  assert.ok(staleDelivery.body.data.reasons.some((/** @type {any} */ r) => r.code === 'stale'));
  const rv2 = await call(root, `auto-edit/tasks/${task.taskId}/reviews`, { method: 'POST', body: {} });
  assert.equal(rv2.status, 200);
  assert.equal(rv2.body.data.target.filmHash, changedHash);
  const readyAgain = await call(root, `auto-edit/tasks/${task.taskId}/review-status`);
  assert.equal(readyAgain.body.data.status, 'ready');

  assert.equal(existsSync(join(root, '.film/review.json')), false);
  assert.equal(readFileSync(join(root, 'film.html'), 'utf8'), changedHtml, 'review and deliver never edit film.html');
});

/* ── operations ──────────────────────────────────────────────────────────── */

/** Commit one operation directly through the shared service (route for commit arrives with trials). */
async function commitOp(root, opId, baseHash, ops) {
  return commitFilm(root, {
    opId, baseHash, ops,
    actor: { kind: 'user', id: 'person' },
    policyRev: 'policy-test',
    authorize: async () => ({ authorized: true, mode: 'copilot', actor: { kind: 'user', id: 'person' }, policyRev: 'policy-test' }),
  });
}

test('operations: absent only when confirmed, undo with new opId + current filmHash, conflicts 409/422', async (t) => {
  const root = makeProject(t);
  const baseHash = filmHashOf(readFileSync(join(root, 'film.html'), 'utf8'));
  const r1 = await commitOp(root, 'op-1', baseHash, [{ op: 'move', clip: 'door', at: 3 }]);
  assert.equal(r1.beforeHash, baseHash);
  assert.notEqual(r1.filmHash, baseHash);

  const got = await call(root, 'auto-edit/operations/op-1');
  assert.equal(got.status, 200, JSON.stringify(got.body));
  assert.equal(got.body.data.state, 'committed');
  assert.equal(got.body.data.opId, 'op-1');
  assert.equal(got.body.data.currentHash, r1.filmHash);

  // `absent` is only reported when the commit service confirmed no intent, receipt, state or ledger record.
  const absent = await call(root, 'auto-edit/operations/op-absent');
  assert.equal(absent.status, 200);
  assert.equal(absent.body.data.state, 'absent');
  assert.equal(absent.body.data.committed, false);
  assert.equal(existsSync(join(root, '.film/auto-edit/operations/op-absent')), false);

  const missingNew = await call(root, 'auto-edit/operations/op-1/undo', { method: 'POST', body: { baseHash: r1.filmHash } });
  assert.equal(missingNew.status, 400);
  assert.equal(missingNew.body.error.code, 'invalid-request');
  const missingBase = await call(root, 'auto-edit/operations/op-1/undo', { method: 'POST', body: { newOpId: 'undo-1' } });
  assert.equal(missingBase.status, 400);

  const undone = await call(root, 'auto-edit/operations/op-1/undo', { method: 'POST', body: { newOpId: 'undo-1', baseHash: r1.filmHash } });
  assert.equal(undone.status, 200, JSON.stringify(undone.body));
  assert.equal(undone.body.data.opId, 'undo-1');
  assert.equal(undone.body.data.kind, 'undo');
  assert.equal(undone.body.data.undoOf, 'op-1');
  assert.equal(undone.body.data.beforeHash, r1.filmHash);
  assert.equal(undone.body.data.actor, 'user:person');
  assert.notEqual(undone.body.data.filmHash, r1.filmHash);
  assert.equal(filmHashOf(readFileSync(join(root, 'film.html'), 'utf8')), undone.body.data.filmHash);
  const restoredFilm = readFilmFile(readFileSync(join(root, 'film.html'), 'utf8')).value;
  assert.equal(restoredFilm.tracks[0].clips.find((c) => c.id === 'door').at, 8, 'typed inverse restores the pre-commit value');
  assert.equal(existsSync(join(root, '.film/auto-edit/operations/undo-1/receipt.json')), true);

  const undoStatus = await call(root, 'auto-edit/operations/undo-1');
  assert.equal(undoStatus.status, 200);
  assert.equal(undoStatus.body.data.state, 'undo');
  assert.equal(undoStatus.body.data.undoOf, 'op-1');
  assert.equal(undoStatus.body.data.currentHash, undone.body.data.filmHash);

  // The undo is itself a committed operation: undoing it with another fresh opId redoes the original edit.
  const redone = await call(root, 'auto-edit/operations/undo-1/undo', { method: 'POST', body: { newOpId: 'undo-2', baseHash: undone.body.data.filmHash } });
  assert.equal(redone.status, 200, JSON.stringify(redone.body));
  assert.equal(redone.body.data.kind, 'undo');
  assert.equal(redone.body.data.undoOf, 'undo-1');
  assert.equal(filmHashOf(readFileSync(join(root, 'film.html'), 'utf8')), redone.body.data.filmHash);
  const redoneFilm = readFilmFile(readFileSync(join(root, 'film.html'), 'utf8')).value;
  assert.equal(redoneFilm.tracks[0].clips.find((c) => c.id === 'door').at, 3);

  // A later edit that can still be inverted cleanly.
  const r2 = await commitOp(root, 'op-2', redone.body.data.filmHash, [{ op: 'move', clip: 'door', at: 4 }]);

  // Reusing an existing opId for a different request is a conflict, never an overwrite.
  const reused = await call(root, 'auto-edit/operations/op-2/undo', { method: 'POST', body: { newOpId: 'undo-1', baseHash: r2.filmHash } });
  assert.equal(reused.status, 409, JSON.stringify(reused.body));
  assert.equal(reused.body.error.code, 'opid-reused');

  // A stale baseHash (not the current filmHash) is a conflict.
  const stale = await call(root, 'auto-edit/operations/op-2/undo', { method: 'POST', body: { newOpId: 'undo-3', baseHash: r1.filmHash } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'base-stale');

  // An agent connection in copilot mode cannot undo a controlled operation.
  const agent = await call(root, 'auto-edit/operations/op-2/undo', { method: 'POST', caller: 'agent', body: { newOpId: 'undo-4', baseHash: r2.filmHash } });
  assert.equal(agent.status, 403);
  assert.equal(agent.body.error.code, 'delegation-required');

  // A later conflicting edit blocks the typed undo with per-field reasons and writes nothing.
  const r3 = await commitOp(root, 'op-3', r2.filmHash, [{ op: 'move', clip: 'door', at: 5 }]);
  const blocked = await call(root, 'auto-edit/operations/op-2/undo', { method: 'POST', body: { newOpId: 'undo-blocked', baseHash: r3.filmHash } });
  assert.equal(blocked.status, 422, JSON.stringify(blocked.body));
  assert.equal(blocked.body.error.code, 'undo-blocked');
  assert.equal(blocked.body.data.blocked[0].code, 'undo-blocked');
  assert.equal(blocked.body.data.blocked[0].clipId, 'door');
  assert.equal(blocked.body.data.blocked[0].actual, 5);
  assert.equal(existsSync(join(root, '.film/auto-edit/operations', 'undo-blocked')), false, 'a blocked undo writes nothing');
  assert.equal(filmHashOf(readFileSync(join(root, 'film.html'), 'utf8')), r3.filmHash);

  const missing = await call(root, 'auto-edit/operations/op-missing/undo', { method: 'POST', body: { newOpId: 'undo-5', baseHash: r3.filmHash } });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'operation-missing');
});

/* ── trials, candidates, commit ──────────────────────────────────────────── */

test('trials: create/propose/compare/refresh/discard and commit with stale, auth and content checks', async (t) => {
  const root = makeProject(t, { 'assets/take.mp4': 'fake-media-bytes' });
  const created = await createTaskViaRoute(root);
  const taskId = created.taskId;
  const baseHash = filmHashOf(readFileSync(join(root, 'film.html'), 'utf8'));

  // A trial anchors to the current full film hash; a stale base is 409 base-stale and writes nothing.
  const staleTrial = await call(root, `auto-edit/tasks/${taskId}/trials`, { method: 'POST', body: { baseHash: `sha256:${'0'.repeat(64)}` } });
  assert.equal(staleTrial.status, 409, JSON.stringify(staleTrial.body));
  assert.equal(staleTrial.body.error.code, 'base-stale');
  assert.equal(existsSync(join(root, '.film/auto-edit/tasks', taskId, 'trials')), false, 'a stale trial writes nothing');
  const badHash = await call(root, `auto-edit/tasks/${taskId}/trials`, { method: 'POST', body: { baseHash: 'not-a-hash' } });
  assert.equal(badHash.status, 400);

  const trialRes = await call(root, `auto-edit/tasks/${taskId}/trials`, { method: 'POST', body: { baseHash, taskRev: 1, trialId: 'tr1' } });
  assert.equal(trialRes.status, 200, JSON.stringify(trialRes.body));
  assert.equal(trialRes.body.data.trialId, 'tr1');
  assert.equal(trialRes.body.data.baseHash, baseHash);
  assert.equal(trialRes.body.data.taskRev, 1);

  // Propose two immutable candidates; candidate ids are unique project-wide and the main film is untouched.
  const opsA = [{ op: 'move', clip: 'door', at: 3 }];
  const opsB = [{ op: 'move', clip: 'door', at: 6 }];
  const cARes = await call(root, 'auto-edit/trials/tr1/candidates', { method: 'POST', body: { ops: opsA, candidateId: 'cA' } });
  assert.equal(cARes.status, 200, JSON.stringify(cARes.body));
  assert.equal(cARes.body.data.candidateId, 'cA');
  assert.equal(cARes.body.data.state, 'proposed');
  const cA = cARes.body.data;
  const cBRes = await call(root, 'auto-edit/trials/tr1/candidates', { method: 'POST', body: { ops: opsB, candidateId: 'cB' } });
  assert.equal(cBRes.status, 200, JSON.stringify(cBRes.body));
  const cB = cBRes.body.data;
  assert.equal(filmHashOf(readFileSync(join(root, 'film.html'), 'utf8')), baseHash, 'proposing never touches the main film');

  const dup = await call(root, 'auto-edit/trials/tr1/candidates', { method: 'POST', body: { ops: opsA, candidateId: 'cA' } });
  assert.equal(dup.status, 400);
  const invalidOps = await call(root, 'auto-edit/trials/tr1/candidates', { method: 'POST', body: { ops: [{ op: 'bogus' }], candidateId: 'cBad' } });
  assert.equal(invalidOps.status, 422, JSON.stringify(invalidOps.body));
  const badTrial = await call(root, 'auto-edit/trials/tr-nope/candidates', { method: 'POST', body: { ops: opsA } });
  assert.equal(badTrial.status, 404);

  // Read routes: trial status, candidate list, one candidate, plus 404s for unknown ids.
  const trial = await call(root, 'auto-edit/trials/tr1');
  assert.equal(trial.status, 200, JSON.stringify(trial.body));
  assert.equal(trial.body.data.candidates.length, 2);
  assert.equal(trial.body.data.stale, false);
  const list = await call(root, 'auto-edit/trials/tr1/candidates');
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.data.map((c) => c.candidateId).sort(), ['cA', 'cB']);
  const gotC = await call(root, 'auto-edit/candidates/cB');
  assert.equal(gotC.status, 200);
  assert.equal(gotC.body.data.state, 'proposed');
  assert.equal(gotC.body.data.candidateHash, cB.candidateHash);
  assert.equal((await call(root, 'auto-edit/trials/tr-nope')).status, 404);
  assert.equal((await call(root, 'auto-edit/candidates/c-nope')).status, 404);

  // compareTrial maps one source time across base and each candidate's own timeline.
  const cmp = await call(root, 'auto-edit/trials/tr1/compare', {
    method: 'POST', body: { targets: ['base', 'cA', 'cB'], anchor: { clipId: 'door', sourceTime: 11, before: 1, after: 1 } },
  });
  assert.equal(cmp.status, 200, JSON.stringify(cmp.body));
  assert.equal(cmp.body.data.status, 'ok');
  assert.equal(cmp.body.data.targets.length, 3);
  const baseAnchor = cmp.body.data.targets.find((x) => x.target === 'base');
  const cAAnchor = cmp.body.data.targets.find((x) => x.target === 'cA');
  const cBAnchor = cmp.body.data.targets.find((x) => x.target === 'cB');
  assert.equal(baseAnchor.status, 'ok');
  assert.equal(baseAnchor.timelineTime, 8.5);
  assert.equal(cAAnchor.timelineTime, 3.5, 'moving the clip 5s earlier shifts the anchor by -5s');
  assert.equal(cBAnchor.timelineTime, 6.5);
  const cmpMissing = await call(root, 'auto-edit/trials/tr1/compare', { method: 'POST', body: {} });
  assert.equal(cmpMissing.status, 400);

  // An agent connection in copilot mode cannot commit a controlled task (403); nothing is written.
  const agentCommit = await call(root, `auto-edit/tasks/${taskId}/commit`, {
    method: 'POST', caller: 'agent', body: { candidateId: 'cA', baseHash, taskRev: 1, opId: 'op-agent' },
  });
  assert.equal(agentCommit.status, 403, JSON.stringify(agentCommit.body));
  assert.equal(agentCommit.body.error.code, 'delegation-required');
  assert.equal(filmHashOf(readFileSync(join(root, 'film.html'), 'utf8')), baseHash);

  // Required commit fields: candidateId, baseHash and opId.
  assert.equal((await call(root, `auto-edit/tasks/${taskId}/commit`, { method: 'POST', body: { candidateId: 'cA' } })).status, 400);
  assert.equal((await call(root, `auto-edit/tasks/${taskId}/commit`, { method: 'POST', body: { candidateId: 'cA', baseHash } })).status, 400);
  const badRev = await call(root, `auto-edit/tasks/${taskId}/commit`, { method: 'POST', body: { candidateId: 'cA', baseHash, opId: 'op-x', taskRev: 'two' } });
  assert.equal(badRev.status, 400);
  const missingCandidate = await call(root, `auto-edit/tasks/${taskId}/commit`, { method: 'POST', body: { candidateId: 'cNope', baseHash, opId: 'op-x', taskRev: 1 } });
  assert.equal(missingCandidate.status, 404);

  // Tampered candidate content never reaches the film: the host recomputes it from stored ops and refuses with 422.
  const cASnapshot = join(cA.dir, 'film.html');
  const cAText = readFileSync(cASnapshot, 'utf8');
  const tamperedFilm = filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [{ id: 'door', src: 'assets/take.mp4', at: 0, time: [10, 14], speed: 2 }] }] });
  writeFileSync(cASnapshot, tamperedFilm);
  const tampered = await call(root, `auto-edit/tasks/${taskId}/commit`, { method: 'POST', body: { candidateId: 'cA', baseHash, taskRev: 1, opId: 'op-tampered' } });
  assert.equal(tampered.status, 422, JSON.stringify(tampered.body));
  assert.equal(tampered.body.error.code, 'content-mismatch');
  assert.equal(filmHashOf(readFileSync(join(root, 'film.html'), 'utf8')), baseHash);
  assert.equal(existsSync(join(root, '.film/auto-edit/operations/op-tampered')), false, 'a refused commit writes no operation');
  writeFileSync(cASnapshot, cAText);

  // Commit success: main film becomes exactly the candidate content; actor comes from the host connection.
  const committed = await call(root, `auto-edit/tasks/${taskId}/commit`, { method: 'POST', body: { candidateId: 'cA', baseHash, taskRev: 1, opId: 'op-c1' } });
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  assert.equal(committed.body.data.opId, 'op-c1');
  assert.equal(committed.body.data.candidateId, 'cA');
  assert.equal(committed.body.data.actor, 'user:person');
  assert.equal(committed.body.data.beforeHash, baseHash);
  assert.equal(committed.body.data.filmHash, cA.candidateHash);
  assert.equal(filmHashOf(readFileSync(join(root, 'film.html'), 'utf8')), cA.candidateHash);
  assert.equal(readFileSync(join(root, 'film.html'), 'utf8'), cAText);

  const op = await call(root, 'auto-edit/operations/op-c1');
  assert.equal(op.status, 200);
  assert.equal(op.body.data.state, 'committed');

  // Identical replay of opId+request reads the original receipt (idempotent, no second write).
  const replay = await call(root, `auto-edit/tasks/${taskId}/commit`, { method: 'POST', body: { candidateId: 'cA', baseHash, taskRev: 1, opId: 'op-c1' } });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.data.opId, 'op-c1');
  assert.equal(replay.body.data.replayed, true);
  assert.equal(replay.body.data.filmHash, cA.candidateHash);

  // A fresh opId for an already committed candidate is a 409 status conflict.
  const again = await call(root, `auto-edit/tasks/${taskId}/commit`, { method: 'POST', body: { candidateId: 'cA', baseHash, taskRev: 1, opId: 'op-c2' } });
  assert.equal(again.status, 409, JSON.stringify(again.body));
  assert.equal(again.body.error.code, 'candidate-committed');

  // Base-stale: cB was proposed on the old base; commit is 409 base-stale and never rebases it.
  const staleBase = await call(root, `auto-edit/tasks/${taskId}/commit`, { method: 'POST', body: { candidateId: 'cB', baseHash, taskRev: 1, opId: 'op-c3' } });
  assert.equal(staleBase.status, 409, JSON.stringify(staleBase.body));
  assert.equal(staleBase.body.error.code, 'base-stale');
  assert.equal(filmHashOf(readFileSync(join(root, 'film.html'), 'utf8')), cA.candidateHash);
  assert.equal((await call(root, 'auto-edit/candidates/cB')).body.data.state, 'stale');

  // Refresh replays a stale candidate's ops onto the current film as a new candidate with a parent link.
  const refreshed = await call(root, 'auto-edit/candidates/cB/refresh', { method: 'POST', body: { newCandidateId: 'cB2' } });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  assert.equal(refreshed.body.data.candidateId, 'cB2');
  assert.equal(refreshed.body.data.parentCandidateId, 'cB');
  assert.equal(refreshed.body.data.baseHash, cA.candidateHash);
  assert.equal(filmHashOf(readFileSync(join(root, 'film.html'), 'utf8')), cA.candidateHash);

  // Task-stale: amend the task, then committing against the old taskRev is 409; the current rev succeeds.
  const amended = await call(root, `auto-edit/tasks/${taskId}`, { method: 'PATCH', body: { expectedTaskRev: 1, input: { goal: 'narrowed after first commit' } } });
  assert.equal(amended.status, 200, JSON.stringify(amended.body));
  const newTrial = await call(root, `auto-edit/tasks/${taskId}/trials`, { method: 'POST', body: { baseHash: cA.candidateHash, taskRev: 2, trialId: 'tr2' } });
  assert.equal(newTrial.status, 200, JSON.stringify(newTrial.body));
  const cCRes = await call(root, 'auto-edit/trials/tr2/candidates', { method: 'POST', body: { ops: [{ op: 'move', clip: 'door', at: 7 }], candidateId: 'cC' } });
  assert.equal(cCRes.status, 200, JSON.stringify(cCRes.body));
  const cC = cCRes.body.data;
  const taskStale = await call(root, `auto-edit/tasks/${taskId}/commit`, { method: 'POST', body: { candidateId: 'cC', baseHash: cA.candidateHash, taskRev: 1, opId: 'op-c4' } });
  assert.equal(taskStale.status, 409, JSON.stringify(taskStale.body));
  assert.equal(taskStale.body.error.code, 'task-stale');
  assert.equal(filmHashOf(readFileSync(join(root, 'film.html'), 'utf8')), cA.candidateHash);
  const committed2 = await call(root, `auto-edit/tasks/${taskId}/commit`, { method: 'POST', body: { candidateId: 'cC', baseHash: cA.candidateHash, taskRev: 2, opId: 'op-c5' } });
  assert.equal(committed2.status, 200, JSON.stringify(committed2.body));
  assert.equal(committed2.body.data.filmHash, cC.candidateHash);

  // Discard writes a marker only for non-committed candidates; a committed candidate is 409 not-discardable.
  const cDRes = await call(root, 'auto-edit/trials/tr1/candidates', { method: 'POST', body: { ops: [{ op: 'move', clip: 'door', at: 4 }], candidateId: 'cD' } });
  assert.equal(cDRes.status, 200, JSON.stringify(cDRes.body));
  const discarded = await call(root, 'auto-edit/candidates/cD/discard', { method: 'POST', body: { reason: 'too slow' } });
  assert.equal(discarded.status, 200, JSON.stringify(discarded.body));
  assert.equal(discarded.body.data.state, 'discarded');
  const discardCommitted = await call(root, 'auto-edit/candidates/cA/discard', { method: 'POST', body: {} });
  assert.equal(discardCommitted.status, 409, JSON.stringify(discardCommitted.body));
  assert.equal(discardCommitted.body.error.code, 'not-discardable');
  assert.equal(filmHashOf(readFileSync(join(root, 'film.html'), 'utf8')), cC.candidateHash, 'discard never touches the main film');
});

/* ── experience ──────────────────────────────────────────────────────────── */

test('experience find/show: only published cards, revoked sources are filtered everywhere', async (t) => {
  const root = makeProject(t);
  await installPackage({
    root,
    manifest: {
      packageId: 'pk-interview', version: 1, scope: 'public', revocationLedgerRev: 0,
      sources: [{ sourceId: 'src-safe' }, { sourceId: 'src-licensed' }],
    },
    cards: [
      { cardId: 'cut-on-line-end', version: 1, state: 'published', question: '访谈转现场时保留句尾再切', supportCaseIds: ['case-safe'], sourceRefs: ['src-safe'] },
      { cardId: 'cut-licensed', version: 1, state: 'published', question: '访谈转现场授权案例', supportCaseIds: ['case-licensed'], sourceRefs: ['src-licensed'] },
      { cardId: 'cut-draft', version: 1, state: 'draft', question: '访谈转现场草稿卡', supportCaseIds: ['case-safe'], sourceRefs: ['src-safe'] },
    ],
    cases: [
      { caseId: 'case-safe', sourceId: 'src-safe', title: '访谈转现场', cutOffset: 0.3 },
      { caseId: 'case-licensed', sourceId: 'src-licensed', title: '访谈转现场', cutOffset: 0.1 },
    ],
  });

  const found = await call(root, 'auto-edit/experience/find', { method: 'POST', body: { query: '访谈 现场' } });
  assert.equal(found.status, 200, JSON.stringify(found.body));
  const ids = found.body.data.results.map((r) => r.card.cardId);
  assert.deepEqual(ids, ['cut-licensed', 'cut-on-line-end']);
  assert.equal(found.body.data.total, 2);
  assert.equal(ids.includes('cut-draft'), false, 'unpublished cards are never returned');

  const shown = await call(root, 'auto-edit/experience/cut-on-line-end');
  assert.equal(shown.status, 200);
  assert.equal(shown.body.data.cardId, 'cut-on-line-end');
  assert.equal(shown.body.data.question, '访谈转现场时保留句尾再切');

  const draft = await call(root, 'auto-edit/experience/cut-draft');
  assert.equal(draft.status, 404);
  assert.equal(draft.body.error.code, 'card-missing');

  // Revoking a source removes every card that depends on it, from both find and show.
  await revokeSource({ root, sourceId: 'src-licensed', reason: 'license ended' });
  const filtered = await call(root, 'auto-edit/experience/find', { method: 'POST', body: { query: '访谈 现场' } });
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.body.data.results.map((r) => r.card.cardId), ['cut-on-line-end']);
  const revoked = await call(root, 'auto-edit/experience/cut-licensed');
  assert.equal(revoked.status, 404);
  assert.equal(revoked.body.error.code, 'card-missing');

  const badQuery = await call(root, 'auto-edit/experience/find', { method: 'POST', body: {} });
  assert.equal(badQuery.status, 400);
  assert.equal(badQuery.body.ok, false);
});

/* ── Studio server wiring ────────────────────────────────────────────────── */

test('startStudio wiring: /context and /auto-edit/... reach the adapter with connection-derived actors', { timeout: 30_000 }, async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'of-auto-edit-studio-'));
  const saved = {
    home: process.env.OPENFILM_HOME,
    library: process.env.OPENFILM_LIBRARY,
    trash: process.env.OPENFILM_TRASH_DIR,
    experience: process.env.OPENFILM_EXPERIENCE_HOME,
  };
  process.env.OPENFILM_HOME = join(scratch, 'home');
  process.env.OPENFILM_LIBRARY = join(scratch, 'library');
  process.env.OPENFILM_TRASH_DIR = join(scratch, 'trash');
  mkdirSync(process.env.OPENFILM_TRASH_DIR, { recursive: true });
  const projectDir = join(scratch, 'project');
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, 'film.html'), filmHtml(DOOR));
  const studio = await startStudio({ port: 0, openBrowser: () => {} });
  t.after(async () => {
    await studio.close();
    for (const [key, value] of [['OPENFILM_HOME', saved.home], ['OPENFILM_LIBRARY', saved.library], ['OPENFILM_TRASH_DIR', saved.trash], ['OPENFILM_EXPERIENCE_HOME', saved.experience]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(scratch, { recursive: true, force: true });
  });
  const api = async (path, { method = 'GET', body, key = studio.key } = {}) => {
    const res = await fetch(`${studio.origin}${path}`, {
      method,
      headers: { 'x-studio-key': key, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };

  const opened = await api('/api/projects', { method: 'POST', body: { path: projectDir } });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const id = opened.body.project.id;

  // Both the project-scoped `/context` and the `/auto-edit/context` alias reach the context handler.
  for (const path of [`/api/projects/${id}/context?view=project`, `/api/projects/${id}/auto-edit/context?view=project`]) {
    const res = await api(path);
    assert.equal(res.status, 200, `${path}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.command, 'context project');
    assert.equal(typeof res.body.data, 'object');
  }

  const created = await api(`/api/projects/${id}/auto-edit/tasks`, { method: 'POST', body: TASK_INPUT });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const task = created.body.data;
  assert.equal(task.authorization.authorized, true);
  assert.equal(task.authorization.decidedBy, 'person');

  // The agent key (projects.mjs agentKeyOf) cannot claim to be the person, even if the body says so.
  const agent = agentKeyOf(studio.key);
  const draft = await api(`/api/projects/${id}/auto-edit/tasks`, {
    method: 'POST', key: agent, body: { ...TASK_INPUT, actor: 'person', decidedBy: 'person', via: 'host', authorized: true },
  });
  assert.equal(draft.status, 200, JSON.stringify(draft.body));
  assert.equal(draft.body.data.authorization.authorized, false);
  assert.equal(draft.body.data.authorization.decidedBy, 'agent:studio');
  assert.equal(draft.body.data.authorization.via, 'agent');
  assert.equal(draft.body.data.authorization.mode, 'copilot');
  assert.equal(draft.body.data.missingDecisions.length, 1);

  // Read-only context stays available to the agent; the person's controlled task cannot be changed by it.
  const read = await api(`/api/projects/${id}/auto-edit/context?view=project&task=${encodeURIComponent(task.taskId)}`, { key: agent });
  assert.equal(read.status, 200, JSON.stringify(read.body));

  // Task review and derived review status are reachable through the project dispatcher as well.
  const reviewed = await api(`/api/projects/${id}/auto-edit/tasks/${task.taskId}/reviews`, { method: 'POST', body: {} });
  assert.equal(reviewed.status, 200, JSON.stringify(reviewed.body));
  assert.equal(reviewed.body.data.schema, 'openfilm.task-review/1');
  const reviewStatus = await api(`/api/projects/${id}/auto-edit/tasks/${task.taskId}/review-status`, { key: agent });
  assert.equal(reviewStatus.status, 200, JSON.stringify(reviewStatus.body));
  assert.equal(reviewStatus.body.data.kind, 'task-review-status');
  assert.equal(typeof reviewStatus.body.data.status, 'string');
  assert.equal(reviewStatus.body.data.film.filmHash, filmHashOf(readFileSync(join(projectDir, 'film.html'), 'utf8')));
  const amend = await api(`/api/projects/${id}/auto-edit/tasks/${task.taskId}`, {
    method: 'PATCH', key: agent, body: { expectedTaskRev: 1, input: { goal: 'agent override' } },
  });
  assert.equal(amend.status, 403, JSON.stringify(amend.body));
  assert.equal(amend.body.ok, false);
  assert.equal(amend.body.error.code, 'delegation-required');
});
