// @ts-check
/**
 * Studio auto-edit route tests (SPEC-031 §9.3). Direct handler tests use temp projects and call `autoEditRequest`
 * without opening a socket; one wiring test starts Studio on an ephemeral port to prove the project dispatcher
 * reaches the adapter for both `/context` and `/auto-edit/...` paths.
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filmHtml, readFilmFile } from '../../src/film-doc.mjs';
import { filmHashOf, sha256Hex } from '../../src/auto-edit/core.mjs';
import { commitFilm, durabilityInfo, readOpsLedger } from '../../src/auto-edit/commit.mjs';
import { installPackage, revokeSource } from '../../src/auto-edit/experience.mjs';
import { autonomySettingsHash, readAutonomy, writeAutonomy } from '../../src/auto-edit/autonomy.mjs';
import { delegationFilePath, readDelegationRecord } from '../../src/auto-edit/delegation.mjs';
import {
  autoEditRequest, hostContext, matchAutoEditRoute, sanitizeBody, httpStatusForError, okResponse,
} from './auto-edit.mjs';
import { startStudio } from './server.mjs';
import { agentKeyOf } from './projects.mjs';

const ORIGINAL_STUDIO_HOME = process.env.OPENFILM_HOME;
/** @type {string | null} */
let studioHomeDir = null;

// Host-owned delegation lives under Studio's home. Every test gets its own temp OPENFILM_HOME so nothing ever
// touches the real ~/.openfilm.
beforeEach(() => {
  studioHomeDir = mkdtempSync(join(tmpdir(), 'of-auto-edit-home-'));
  process.env.OPENFILM_HOME = studioHomeDir;
});

afterEach(() => {
  if (ORIGINAL_STUDIO_HOME === undefined) delete process.env.OPENFILM_HOME;
  else process.env.OPENFILM_HOME = ORIGINAL_STUDIO_HOME;
  if (studioHomeDir) rmSync(studioHomeDir, { recursive: true, force: true });
  studioHomeDir = null;
});

const DOOR = { stage: { w: 320, h: 180 }, tracks: [{ clips: [{ id: 'door', src: 'assets/take.mp4', at: 8, time: [10, 14], speed: 2 }] }] };
const TASK_INPUT = {
  schema: 'openfilm.task-input/1',
  originRef: 'turn-17',
  goal: 'Let the door moment come earlier and keep the last words and subtitles',
  scope: { axis: 'timeline', range: [0, 12], clips: ['face', 'door'] },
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

/** Person delegation through the host route; returns the response data. */
async function delegate(root, body, opts = {}) {
  const res = await call(root, 'auto-edit/delegation', { method: 'POST', body, ...opts });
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
  assert.equal(matchAutoEditRoute('auto-edit')?.name, 'index');
  assert.equal(matchAutoEditRoute('auto-edit/delegation')?.name, 'delegation');
  assert.equal(matchAutoEditRoute('auto-edit/delegation/')?.name, 'delegation');
  assert.equal(matchAutoEditRoute('auto-edit/delegation/extra'), null);
  assert.deepEqual(matchAutoEditRoute('auto-edit/edit/apply'), { name: 'edit-apply', params: {}, command: 'edit apply' });
  assert.deepEqual(matchAutoEditRoute('auto-edit/edit/undo/'), { name: 'edit-undo', params: {}, command: 'edit undo' });
  assert.equal(matchAutoEditRoute('auto-edit/edit/other'), null);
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
  assert.equal(httpStatusForError({ code: 'op-not-found', exitCode: 2 }), 404);
  assert.equal(httpStatusForError({ code: 'plan-invalid', exitCode: 1 }), 422);
  assert.equal(httpStatusForError({ code: 'needs-confirm', exitCode: 4 }), 409);
  assert.equal(httpStatusForError({ code: 'preserve-hit', exitCode: 4 }), 409);
  assert.equal(httpStatusForError({ code: 'locked-track', exitCode: 1 }), 409);
  assert.equal(httpStatusForError({ code: 'rebase-refused', exitCode: 1 }), 409);
  assert.equal(httpStatusForError({ code: 'invalid-action', exitCode: 2 }), 400);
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
  assert.equal(data.status, 'unavailable');
  assert.equal(data.capabilityOverall, 'unavailable');
  assert.equal(data.effectiveCapability.overall, 'unavailable');
  assert.equal(data.renderer.executed, false);
  assert.deepEqual(data.outputs, { files: 0, hashes: 0, verified: false });
  assert.ok(data.reasons.some((r) => r.code === 'render-unavailable'));
  assert.ok(data.nextActions.some((a) => a.action === 'provide-renderer'));
  assert.ok(data.nextActions.some((a) => a.action === 'inspect-structural-diff'));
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

  const alias = await call(root, 'auto-edit/context', { query: { view: 'project', fields: 'clipCount,materials', budget: 2048 } });
  assert.equal(alias.status, 200, JSON.stringify(alias.body));
  assert.equal(alias.body.command, 'context project');
  assert.deepEqual(alias.body.data.queriedFields, ['clipCount', 'materials']);
  assert.equal(Array.isArray(alias.body.data.materials), true);
  assert.equal(alias.body.data.coverage, undefined);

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
  // `managed` is honest: only a synced filesystem can write a managed delivery receipt. On a best-effort filesystem
  // (for example Windows, where directory fsync is unavailable) delivery returns a readiness report and writes nothing.
  const synced = (await durabilityInfo(root)).durability === 'synced';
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

  // Stale filmHash is refused with the exact film reason; nothing is written. A managed (synced) delivery is a state
  // conflict (409); a best-effort host returns a non-managed delivery report (200) that never pretends to have delivered.
  const staleFilm = await call(root, `auto-edit/tasks/${task.taskId}/deliver`, {
    method: 'POST',
    body: { taskRev: 1, filmHash: `sha256:${'00'.repeat(32)}`, artifactIds: [], reviewIds: [reviewId], deliveryId: 'd-stale' },
  });
  if (synced) {
    assert.equal(staleFilm.status, 409, JSON.stringify(staleFilm.body));
    assert.equal(staleFilm.body.ok, false);
    assert.equal(staleFilm.body.error.code, 'delivery-refused');
  } else {
    assert.equal(staleFilm.status, 200, JSON.stringify(staleFilm.body));
    assert.equal(staleFilm.body.data.kind, 'delivery-report');
    assert.equal(staleFilm.body.data.managed, false);
    assert.equal(staleFilm.body.data.delivered, false);
    assert.equal(staleFilm.body.data.status, 'stale');
  }
  const staleReasons = staleFilm.body.data.reasons;
  assert.ok(staleReasons.some((/** @type {any} */ r) => r.kind === 'film' && r.item === 'filmHash' && r.code === 'stale' && r.cause === 'film-changed'));
  assert.equal(existsSync(join(root, `.film/auto-edit/tasks/${task.taskId}/deliveries/d-stale.json`)), false);

  // Unknown review / missing artifact are per-item missing reasons (422 for a managed delivery, a pending report on a
  // best-effort host), never a silent receipt.
  const missingReview = await call(root, `auto-edit/tasks/${task.taskId}/deliver`, {
    method: 'POST',
    body: { taskRev: 1, filmHash: mainHash, artifactIds: [], reviewIds: ['rv-unknown'], deliveryId: 'd-missing-review' },
  });
  if (synced) {
    assert.equal(missingReview.status, 422, JSON.stringify(missingReview.body));
    assert.equal(missingReview.body.error.code, 'delivery-refused');
  } else {
    assert.equal(missingReview.status, 200, JSON.stringify(missingReview.body));
    assert.equal(missingReview.body.data.kind, 'delivery-report');
    assert.equal(missingReview.body.data.managed, false);
    assert.equal(missingReview.body.data.ready, false);
    assert.equal(missingReview.body.data.status, 'pending');
  }
  const missingReviewReasons = missingReview.body.data.reasons;
  assert.ok(missingReviewReasons.some((/** @type {any} */ r) => r.kind === 'review' && r.item === 'rv-unknown' && r.code === 'missing' && r.cause === 'review-missing'));
  const missingArtifact = await call(root, `auto-edit/tasks/${task.taskId}/deliver`, {
    method: 'POST',
    body: { taskRev: 1, filmHash: mainHash, artifactIds: ['art-unknown'], reviewIds: [reviewId], deliveryId: 'd-missing-artifact' },
  });
  if (synced) {
    assert.equal(missingArtifact.status, 422, JSON.stringify(missingArtifact.body));
    assert.equal(missingArtifact.body.error.code, 'delivery-refused');
  } else {
    assert.equal(missingArtifact.status, 200, JSON.stringify(missingArtifact.body));
    assert.equal(missingArtifact.body.data.kind, 'delivery-report');
    assert.equal(missingArtifact.body.data.managed, false);
  }
  const missingArtifactReasons = missingArtifact.body.data.reasons;
  assert.ok(missingArtifactReasons.some((/** @type {any} */ r) => r.kind === 'artifact' && r.item === 'art-unknown' && r.code === 'missing'));
  assert.equal(existsSync(join(root, `.film/auto-edit/tasks/${task.taskId}/deliveries/d-missing-review.json`)), false);
  assert.equal(existsSync(join(root, `.film/auto-edit/tasks/${task.taskId}/deliveries/d-missing-artifact.json`)), false);

  // A successful delivery: host decision from the connection; body actor/decidedBy claims are ignored.
  const deliverBody = {
    taskRev: 1, filmHash: mainHash, artifactIds: [], reviewIds: [reviewId], deliveryId: 'd1',
    actor: 'agent:someone-else', decidedBy: 'agent:someone-else', via: 'agent', policy: { mode: 'autopilot' },
  };
  const delivered = await call(root, `auto-edit/tasks/${task.taskId}/deliver`, { method: 'POST', body: deliverBody });
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
  assert.equal(delivered.body.ok, true);
  assert.equal(delivered.body.command, 'task deliver');
  const receiptFile = join(root, `.film/auto-edit/tasks/${task.taskId}/deliveries/d1.json`);
  if (synced) {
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
  } else {
    // Best-effort host: the delivery is only a readiness report. It says so honestly and writes nothing.
    const report = delivered.body.data;
    assert.equal(report.schema, 'openfilm.task-review/1');
    assert.equal(report.kind, 'delivery-report');
    assert.equal(report.deliveryId, 'd1');
    assert.equal(report.managed, false);
    assert.equal(report.delivered, false);
    assert.equal(report.ready, true);
    assert.equal(report.status, 'ready');
    assert.equal(report.filmHash, mainHash);
    assert.deepEqual(report.reviewIds, [reviewId]);
    assert.deepEqual(report.nextActions, ['deliver-managed']);
    assert.equal(existsSync(receiptFile), false, 'a best-effort host never writes a managed delivery receipt');
    const reportStatus = await call(root, `auto-edit/tasks/${task.taskId}/review-status`);
    assert.equal(reportStatus.status, 200);
    assert.equal(reportStatus.body.data.status, 'ready');
    assert.equal(reportStatus.body.data.delivered, false);
  }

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
  if (synced) {
    assert.equal(staleDelivery.status, 409, JSON.stringify(staleDelivery.body));
    assert.ok(staleDelivery.body.data.reasons.some((/** @type {any} */ r) => r.code === 'stale'));
  } else {
    assert.equal(staleDelivery.status, 200, JSON.stringify(staleDelivery.body));
    assert.equal(staleDelivery.body.data.kind, 'delivery-report');
    assert.equal(staleDelivery.body.data.managed, false);
    assert.equal(staleDelivery.body.data.status, 'stale');
    assert.ok(staleDelivery.body.data.reasons.some((/** @type {any} */ r) => r.code === 'stale'));
    assert.equal(existsSync(join(root, `.film/auto-edit/tasks/${task.taskId}/deliveries/d2.json`)), false);
  }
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
  assert.equal(agent.body.error.code, 'authorization-required');
  assert.equal(agent.body.data.reason, 'copilot-mode-human-required');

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

/* ── edit apply / undo routes ────────────────────────────────────────────── */

test('edit apply/undo routes: auth, pure dry-run, one host decision, confirm, replay and typed states', async (t) => {
  const root = makeProject(t);
  const originalHtml = readFileSync(join(root, 'film.html'), 'utf8');
  const baseHash = filmHashOf(originalHtml);
  const removeOps = [{ op: 'remove', clip: 'door' }];
  const moveOps = [{ op: 'move', clip: 'door', at: 3 }];
  const filmNow = () => readFilmFile(readFileSync(join(root, 'film.html'), 'utf8')).value;
  const hashNow = () => filmHashOf(readFileSync(join(root, 'film.html'), 'utf8'));
  const ledgerOf = async () => (await readOpsLedger(root)).events ?? [];

  // Both write routes need an authenticated Studio connection, even when the request is otherwise valid.
  for (const rest of ['auto-edit/edit/apply', 'auto-edit/edit/undo']) {
    const res = await call(root, rest, { method: 'POST', caller: null, body: { opId: 'anon', baseHash, ops: moveOps } });
    assert.equal(res.status, 401, `${rest}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.error.code, 'unauthenticated');
  }
  assert.equal(hashNow(), baseHash);
  assert.equal(existsSync(join(root, '.film')), false, 'unauthenticated calls write nothing');

  // Action domains and required fields are validated before any write.
  const wrongAction = await call(root, 'auto-edit/edit/apply', { method: 'POST', body: { action: 'trial.commit', opId: 'a1', baseHash, ops: moveOps } });
  assert.equal(wrongAction.status, 400, JSON.stringify(wrongAction.body));
  assert.equal(wrongAction.body.error.code, 'invalid-action');
  const missingOp = await call(root, 'auto-edit/edit/apply', { method: 'POST', body: { baseHash, ops: moveOps } });
  assert.equal(missingOp.status, 400);
  assert.equal(missingOp.body.error.code, 'invalid-request');
  const badUndoAction = await call(root, 'auto-edit/edit/undo', { method: 'POST', body: { undoOf: 'anything', action: 'edit.apply' } });
  assert.equal(badUndoAction.status, 400);
  assert.equal(badUndoAction.body.error.code, 'invalid-action');
  const noTarget = await call(root, 'auto-edit/edit/undo', { method: 'POST', body: { newOpId: 'u0' } });
  assert.equal(noTarget.status, 400);
  assert.equal(noTarget.body.error.code, 'invalid-request');
  const missingTarget = await call(root, 'auto-edit/edit/undo', { method: 'POST', body: { undoOf: 'op-not-there', newOpId: 'u-missing', baseHash } });
  assert.equal(missingTarget.status, 404, JSON.stringify(missingTarget.body));
  assert.equal(missingTarget.body.error.code, 'op-not-found');

  // Dry-run is a pure local preview: no host decision (an agent in copilot still gets the preview), no write.
  for (const caller of ['person', 'agent']) {
    const dry = await call(root, 'auto-edit/edit/apply', {
      method: 'POST', caller, body: { opId: 'op_remove', baseHash, ops: removeOps, dryRun: true },
    });
    assert.equal(dry.status, 200, `${caller}: ${JSON.stringify(dry.body)}`);
    assert.equal(dry.body.command, 'edit apply');
    assert.equal(dry.body.data.dryRun, true);
    assert.equal(dry.body.data.filmHash, baseHash);
    assert.equal(dry.body.data.destructive[0].id, 'door');
    assert.equal(dry.body.data.confirm.required, true);
  }
  const dry = await call(root, 'auto-edit/edit/apply', { method: 'POST', body: { opId: 'op_remove', baseHash, ops: removeOps, dryRun: true } });
  const token = dry.body.data.confirm.token;
  assert.equal(hashNow(), baseHash);
  assert.equal(existsSync(join(root, '.film/auto-edit/ops.jsonl')), false);
  assert.equal(existsSync(join(root, '.film')), false, 'dry-run creates no auto-edit state');

  // An agent in copilot mode reaches the unified host decision and is told authorization is required; the old
  // route-level delegation gate would have answered `delegation-required` instead.
  const agentApply = await call(root, 'auto-edit/edit/apply', { method: 'POST', caller: 'agent', body: { opId: 'op_agent', baseHash, ops: moveOps } });
  assert.equal(agentApply.status, 403, JSON.stringify(agentApply.body));
  assert.equal(agentApply.body.error.code, 'authorization-required');
  assert.equal(agentApply.body.data.reason, 'copilot-mode-human-required');
  assert.equal(hashNow(), baseHash);

  // A real destructive apply needs confirmation; neither refusal writes anything.
  const unconfirmed = await call(root, 'auto-edit/edit/apply', { method: 'POST', body: { opId: 'op_remove', baseHash, ops: removeOps } });
  assert.equal(unconfirmed.status, 409, JSON.stringify(unconfirmed.body));
  assert.equal(unconfirmed.body.error.code, 'needs-confirm');
  assert.equal(unconfirmed.body.data.confirm.token, token);
  const wrongConfirm = await call(root, 'auto-edit/edit/apply', {
    method: 'POST', body: { opId: 'op_remove', baseHash, ops: removeOps, confirm: '000000000000' },
  });
  assert.equal(wrongConfirm.status, 409);
  assert.equal(wrongConfirm.body.error.code, 'needs-confirm');
  assert.equal(hashNow(), baseHash);
  assert.deepEqual(await ledgerOf(root), []);

  const applied = await call(root, 'auto-edit/edit/apply', {
    method: 'POST', body: { opId: 'op_remove', baseHash, ops: removeOps, confirm: token, note: 'cut door' },
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  const applyData = applied.body.data;
  assert.equal(applyData.opId, 'op_remove');
  assert.equal(applyData.replayed, false);
  assert.equal(applyData.cas, 'hash');
  assert.equal(applyData.changed.some((/** @type {any} */ c) => c.id === 'door' && c.kind === 'removed'), true);
  assert.equal(applyData.decision.mode, 'copilot');
  assert.deepEqual(applyData.decision.reasons, ['confirmed']);
  assert.equal(applyData.actor, 'user:person');
  const afterHash = hashNow();
  assert.equal(applyData.filmHash, afterHash);
  assert.notEqual(afterHash, baseHash);
  assert.equal(applyData.managed, (await durabilityInfo(root)).managed, 'managed mirrors real durability');
  assert.equal(typeof applyData.durability, 'string');
  assert.equal(filmNow().tracks.flatMap((/** @type {any} */ t) => t.clips ?? []).some((/** @type {any} */ c) => c.id === 'door'), false);
  const ledger = await ledgerOf(root);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].opId, 'op_remove');
  assert.equal(ledger[0].note, 'cut door');
  assert.equal(ledger[0].actor, 'user:person');
  assert.equal(ledger[0].destructive.length, 1);

  // Same opId + same request replays before any gate (no second confirm, no second ledger event).
  const replay = await call(root, 'auto-edit/edit/apply', { method: 'POST', body: { opId: 'op_remove', baseHash, ops: removeOps } });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.data.replayed, true);
  assert.equal(replay.body.data.filmHash, afterHash);
  assert.equal((await ledgerOf(root)).length, 1);
  const reused = await call(root, 'auto-edit/edit/apply', { method: 'POST', body: { opId: 'op_remove', baseHash, ops: moveOps } });
  assert.equal(reused.status, 409, JSON.stringify(reused.body));
  assert.equal(reused.body.error.code, 'opid-reused');

  // A dry-run undo probe is a read-only preview: it never calls the host decision or writes the film.
  const dryUndo = await call(root, 'auto-edit/edit/undo', {
    method: 'POST', body: { dryRun: true, undoOf: 'op_remove', newOpId: 'undo-preview', baseHash: afterHash },
  });
  assert.equal(dryUndo.status, 200, JSON.stringify(dryUndo.body));
  assert.equal(dryUndo.body.data.dryRun, true);
  assert.equal(dryUndo.body.data.state, 'would-undo');
  assert.equal(dryUndo.body.data.planned.some((/** @type {any} */ op) => op.op === 'insert'), true);
  assert.equal(dryUndo.body.data.filmHash, afterHash);
  assert.equal(hashNow(), afterHash);
  assert.equal((await ledgerOf(root)).length, 1);
  const staleDryUndo = await call(root, 'auto-edit/edit/undo', {
    method: 'POST', body: { dryRun: true, undoOf: 'op_remove', newOpId: 'undo-preview', baseHash },
  });
  assert.equal(staleDryUndo.status, 409, JSON.stringify(staleDryUndo.body));
  assert.equal(staleDryUndo.body.error.code, 'base-stale');
  assert.equal(hashNow(), afterHash);

  // An agent in copilot mode cannot undo; the unified host decision answers authorization-required.
  const agentUndo = await call(root, 'auto-edit/edit/undo', {
    method: 'POST', caller: 'agent', body: { undoOf: 'op_remove', newOpId: 'undo-agent', baseHash: afterHash },
  });
  assert.equal(agentUndo.status, 403, JSON.stringify(agentUndo.body));
  assert.equal(agentUndo.body.error.code, 'authorization-required');
  assert.equal(agentUndo.body.data.reason, 'copilot-mode-human-required');
  assert.equal(hashNow(), afterHash);

  const undone = await call(root, 'auto-edit/edit/undo', {
    method: 'POST', body: { undoOf: 'op_remove', newOpId: 'undo-remove', baseHash: afterHash, note: 'restore door' },
  });
  assert.equal(undone.status, 200, JSON.stringify(undone.body));
  const undoData = undone.body.data;
  assert.equal(undoData.kind, 'undo');
  assert.equal(undoData.undoOf, 'op_remove');
  assert.equal(undoData.opId, 'undo-remove');
  assert.equal(undoData.replayed, false);
  assert.equal(undoData.cas, 'hash');
  assert.equal(undoData.actor, 'user:person');
  assert.equal(undoData.managed, (await durabilityInfo(root)).managed);
  assert.equal(typeof undoData.durability, 'string');
  assert.equal(undoData.filmHash, baseHash, 'typed inverse restores the original film');
  assert.equal(hashNow(), baseHash);
  assert.equal(filmNow().tracks[0].clips.find((/** @type {any} */ c) => c.id === 'door').at, 8);
  const ledger2 = await ledgerOf(root);
  assert.equal(ledger2.length, 2);
  assert.equal(ledger2[1].kind, 'undo');
  assert.equal(ledger2[1].undoOf, 'op_remove');

  // Replaying the same undo is idempotent, before the base-hash check and without a new ledger event.
  const undoReplay = await call(root, 'auto-edit/edit/undo', {
    method: 'POST', body: { undoOf: 'op_remove', newOpId: 'undo-remove', baseHash: afterHash },
  });
  assert.equal(undoReplay.status, 200, JSON.stringify(undoReplay.body));
  assert.equal(undoReplay.body.data.replayed, true);
  assert.equal(undoReplay.body.data.filmHash, baseHash);
  assert.equal((await ledgerOf(root)).length, 2);

  // Already-before is a clean 200 state, not committed again. A second removal (with an edit.* action name)
  // followed by restoring the film by hand leaves the commit's only change already present as it was before.
  const removedAgain = await call(root, 'auto-edit/edit/apply', {
    method: 'POST', body: { action: 'edit.remove', opId: 'op_remove2', baseHash, ops: removeOps, confirm: token },
  });
  assert.equal(removedAgain.status, 200, JSON.stringify(removedAgain.body));
  writeFileSync(join(root, 'film.html'), originalHtml);
  const beforeLedger = (await ledgerOf(root)).length;
  const already = await call(root, 'auto-edit/edit/undo', {
    method: 'POST', body: { undoOf: 'op_remove2', newOpId: 'undo-remove2', baseHash },
  });
  assert.equal(already.status, 200, JSON.stringify(already.body));
  assert.equal(already.body.data.state, 'already-before');
  assert.equal(already.body.data.undone, false);
  assert.equal(already.body.data.alreadyBefore, true);
  assert.equal(already.body.data.opId, 'undo-remove2');
  assert.equal(already.body.data.targetOpId, 'op_remove2');
  assert.equal(already.body.data.filmHash, baseHash);
  assert.equal(already.body.data.receipt, undefined);
  assert.equal(already.body.data.skipped.some((/** @type {any} */ s) => s.clipId === 'door' && s.reason === 'already-before'), true);
  assert.equal((await ledgerOf(root)).length, beforeLedger);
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

test('refreshed candidate commits through the route after semantic drift', async (t) => {
  const root = makeProject(t);
  const created = await createTaskViaRoute(root);
  const taskId = created.taskId;
  const baseHash = filmHashOf(readFileSync(join(root, 'film.html'), 'utf8'));
  const trialRes = await call(root, `auto-edit/tasks/${taskId}/trials`, { method: 'POST', body: { baseHash, taskRev: 1, trialId: 'trR' } });
  assert.equal(trialRes.status, 200, JSON.stringify(trialRes.body));
  const proposed = await call(root, 'auto-edit/trials/trR/candidates', { method: 'POST', body: { ops: [{ op: 'move', clip: 'door', at: 3 }], candidateId: 'cR0' } });
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  const drifted = structuredClone(DOOR);
  drifted.tracks[0].clips[0].at = 9;
  const driftedText = filmHtml(drifted);
  writeFileSync(join(root, 'film.html'), driftedText);
  const refreshed = await call(root, 'auto-edit/candidates/cR0/refresh', { method: 'POST', body: {} });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  const cR = refreshed.body.data;
  assert.equal(cR.parentCandidateId, 'cR0');
  assert.equal(cR.baseHash, filmHashOf(driftedText));
  const committed = await call(root, `auto-edit/tasks/${taskId}/commit`, {
    method: 'POST', body: { candidateId: cR.candidateId, baseHash: cR.baseHash, taskRev: 1, opId: 'op-refresh-c' },
  });
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  assert.equal(committed.body.data.opId, 'op-refresh-c');
  assert.equal(committed.body.data.filmHash, cR.candidateHash);
  assert.equal(committed.body.data.actor, 'user:person');
  assert.equal(readFileSync(join(root, 'film.html'), 'utf8'), readFileSync(join(cR.dir, 'film.html'), 'utf8'));
  const read = readFilmFile(readFileSync(join(root, 'film.html'), 'utf8')).value;
  assert.equal(read.tracks[0].clips[0].at, 3, 'the refreshed candidate op is applied on top of the semantic drift');
});

test('trial commit route enforces destructive confirmation and autopilot budget, then replays', async (t) => {
  const root = makeProject(t);
  const created = await createTaskViaRoute(root);
  const taskId = created.taskId;
  const baseHash = filmHashOf(readFileSync(join(root, 'film.html'), 'utf8'));
  const ledgerOf = async () => (await readOpsLedger(root)).events ?? [];
  const trialRes = await call(root, `auto-edit/tasks/${taskId}/trials`, { method: 'POST', body: { baseHash, taskRev: 1, trialId: 'trD' } });
  assert.equal(trialRes.status, 200, JSON.stringify(trialRes.body));
  const removeOps = [{ op: 'remove', clip: 'door' }];
  const cRes = await call(root, 'auto-edit/trials/trD/candidates', { method: 'POST', body: { ops: removeOps, candidateId: 'cD' } });
  assert.equal(cRes.status, 200, JSON.stringify(cRes.body));
  const cD = cRes.body.data;
  assert.equal(cD.state, 'proposed');

  // A destructive candidate needs confirmation; refusal writes neither the film nor the ledger.
  const need = await call(root, `auto-edit/tasks/${taskId}/commit`, {
    method: 'POST', body: { candidateId: 'cD', baseHash, taskRev: 1, opId: 'op-d1' },
  });
  assert.equal(need.status, 409, JSON.stringify(need.body));
  assert.equal(need.body.error.code, 'needs-confirm');
  const token = need.body.data.confirm.token;
  assert.equal(typeof token, 'string');
  assert.equal(need.body.data.confirm.baseHash, baseHash);
  assert.equal(filmHashOf(readFileSync(join(root, 'film.html'), 'utf8')), baseHash);
  assert.deepEqual(await ledgerOf(root), []);

  const wrong = await call(root, `auto-edit/tasks/${taskId}/commit`, {
    method: 'POST', body: { candidateId: 'cD', baseHash, taskRev: 1, opId: 'op-d1', confirm: '000000000000' },
  });
  assert.equal(wrong.status, 409, JSON.stringify(wrong.body));
  assert.equal(wrong.body.error.code, 'needs-confirm');
  assert.equal(filmHashOf(readFileSync(join(root, 'film.html'), 'utf8')), baseHash);
  assert.deepEqual(await ledgerOf(root), []);

  // Matching token commits, records the confirmed decision and mirrors the candidate content.
  const done = await call(root, `auto-edit/tasks/${taskId}/commit`, {
    method: 'POST', body: { candidateId: 'cD', baseHash, taskRev: 1, opId: 'op-d1', confirm: token },
  });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.data.opId, 'op-d1');
  assert.equal(done.body.data.replayed, false);
  assert.equal(done.body.data.decision.mode, 'copilot');
  assert.deepEqual(done.body.data.decision.reasons, ['confirmed']);
  assert.equal(done.body.data.actor, 'user:person');
  assert.equal(done.body.data.filmHash, cD.candidateHash);
  assert.equal(filmHashOf(readFileSync(join(root, 'film.html'), 'utf8')), cD.candidateHash);
  const ledger = await ledgerOf(root);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].opId, 'op-d1');
  assert.ok(Array.isArray(ledger[0].destructive) && ledger[0].destructive.length > 0);
  assert.equal(ledger[0].decision.mode, 'copilot');

  // Replaying the same opId without a token returns the original receipt and writes nothing new.
  const replay = await call(root, `auto-edit/tasks/${taskId}/commit`, {
    method: 'POST', body: { candidateId: 'cD', baseHash, taskRev: 1, opId: 'op-d1' },
  });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.data.replayed, true);
  assert.equal(replay.body.data.opId, 'op-d1');
  assert.equal(replay.body.data.filmHash, cD.candidateHash);
  assert.equal((await ledgerOf(root)).length, 1);

  // A fresh opId after the candidate committed is a status conflict.
  const again = await call(root, `auto-edit/tasks/${taskId}/commit`, {
    method: 'POST', body: { candidateId: 'cD', baseHash, taskRev: 1, opId: 'op-d2', confirm: token },
  });
  assert.equal(again.status, 409, JSON.stringify(again.body));
  assert.equal(again.body.error.code, 'candidate-committed');

  // Autopilot destructive commits still obey the host destructive budget (maxDestructiveOps: 0 refuses).
  const budgetRoot = makeProject(t);
  await writeAutonomy(budgetRoot, { mode: 'autopilot', budget: { maxDestructiveOps: 0 }, setAt: new Date().toISOString() });
  const budgetCreated = await createTaskViaRoute(budgetRoot);
  const budgetBase = filmHashOf(readFileSync(join(budgetRoot, 'film.html'), 'utf8'));
  const budgetTrial = await call(budgetRoot, `auto-edit/tasks/${budgetCreated.taskId}/trials`, {
    method: 'POST', body: { baseHash: budgetBase, taskRev: 1, trialId: 'trB' },
  });
  assert.equal(budgetTrial.status, 200, JSON.stringify(budgetTrial.body));
  const budgetCand = await call(budgetRoot, 'auto-edit/trials/trB/candidates', {
    method: 'POST', body: { ops: removeOps, candidateId: 'cB' },
  });
  assert.equal(budgetCand.status, 200, JSON.stringify(budgetCand.body));
  const over = await call(budgetRoot, `auto-edit/tasks/${budgetCreated.taskId}/commit`, {
    method: 'POST', body: { candidateId: 'cB', baseHash: budgetBase, taskRev: 1, opId: 'op-b1' },
  });
  assert.equal(over.status, 422, JSON.stringify(over.body));
  assert.equal(over.body.error.code, 'over-budget');
  assert.equal(filmHashOf(readFileSync(join(budgetRoot, 'film.html'), 'utf8')), budgetBase);
  assert.equal(((await readOpsLedger(budgetRoot)).events ?? []).length, 0);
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

/* ── host delegation (R-531) ─────────────────────────────────────────────── */

test('delegation gate (a): an agent that edits .film/settings.json to autopilot is not authorized', async (t) => {
  const root = makeProject(t);
  const filmBefore = readFileSync(join(root, 'film.html'), 'utf8');
  const baseHash = filmHashOf(filmBefore);
  // An agent with filesystem access can write the project preference; it does not own the host store.
  await writeAutonomy(root, { mode: 'autopilot', budget: { maxUsd: 5 }, setAt: new Date().toISOString() });
  const settingsText = readFileSync(join(root, '.film/settings.json'), 'utf8');
  assert.equal(readDelegationRecord('p1'), null);

  const ctx = await hostContext(root, { caller: 'agent', projectId: 'p1' });
  assert.equal(ctx.policy.mode, 'copilot');
  assert.equal(ctx.trusted, false);
  assert.equal(ctx.budget.trusted, false);
  assert.equal(ctx.delegation.configured, false);
  assert.equal(ctx.delegation.valid, false);
  assert.equal(ctx.delegation.reason, 'delegation-missing');
  const dec = await ctx.decide({ action: 'trial-commit', policy: ctx.policy });
  assert.equal(dec.counts, false);
  assert.equal(dec.hostAuthorized, false);
  assert.equal(dec.mode, 'copilot');
  assert.equal(dec.reason, 'delegation-missing');
  assert.notEqual(dec.budget.trusted, true);
  assert.equal(dec.authorizationRef, null);

  // Agent task creation is only a downgraded draft, even with self-claimed authorization fields.
  const draft = await createTaskViaRoute(root, {
    ...TASK_INPUT, actor: 'person', decidedBy: 'person', via: 'host', authorized: true,
    policy: { mode: 'autopilot', settingsHash: ctx.autonomy.settingsHash, policyRev: ctx.policyRev },
  }, { caller: 'agent' });
  assert.equal(draft.authorization.authorized, false);
  assert.equal(draft.authorization.mode, 'copilot');
  assert.equal(draft.authorization.reason, 'delegation-missing');
  assert.equal(draft.authorization.authorizationRef, null);
  assert.equal(draft.task.authorization.trusted, false);
  assert.equal(draft.missingDecisions.length, 1);

  // A person's controlled task cannot be advanced, reviewed or committed by the agent.
  const personTask = await createTaskViaRoute(root);
  const agentTrial = await call(root, `auto-edit/tasks/${personTask.taskId}/trials`, {
    method: 'POST', caller: 'agent', body: { baseHash, taskRev: 1, trialId: 'tr1' },
  });
  assert.equal(agentTrial.status, 403, JSON.stringify(agentTrial.body));
  assert.equal(agentTrial.body.error.code, 'delegation-required');
  assert.equal(agentTrial.body.data.reason, 'delegation-missing');
  assert.equal((await call(root, `auto-edit/tasks/${personTask.taskId}/trials`, { method: 'POST', body: { baseHash, taskRev: 1, trialId: 'tr1' } })).status, 200);
  assert.equal((await call(root, 'auto-edit/trials/tr1/candidates', { method: 'POST', body: { ops: [{ op: 'move', clip: 'door', at: 3 }], candidateId: 'cA' } })).status, 200);
  const treeBeforeCommit = treeOf(root);
  const agentCommit = await call(root, `auto-edit/tasks/${personTask.taskId}/commit`, {
    method: 'POST', caller: 'agent', body: { candidateId: 'cA', baseHash, taskRev: 1, opId: 'op-agent' },
  });
  assert.equal(agentCommit.status, 403, JSON.stringify(agentCommit.body));
  assert.equal(agentCommit.body.error.code, 'delegation-required');
  assert.equal(agentCommit.body.data.reason, 'delegation-missing');
  assert.deepEqual(treeOf(root), treeBeforeCommit, 'a refused agent action writes nothing');
  assert.equal(readFileSync(join(root, 'film.html'), 'utf8'), filmBefore);
  assert.equal(readFileSync(join(root, '.film/settings.json'), 'utf8'), settingsText, 'the project preference is unchanged by the refusal');
});

test('delegation gate (b): an agent raising the settings budget invalidates the delegation and never gets a trusted budget', async (t) => {
  const root = makeProject(t);
  const filmBefore = readFileSync(join(root, 'film.html'), 'utf8');
  const baseHash = filmHashOf(filmBefore);
  const granted = await delegate(root, { mode: 'autopilot', budget: { maxUsd: 1 } });
  assert.equal(granted.budget.maxUsd, 1);
  assert.equal(granted.delegation.valid, true);
  const before = await hostContext(root, { caller: 'agent', projectId: 'p1' });
  assert.equal(before.trusted, true);
  assert.equal(before.budget.trusted, true);
  assert.equal(before.budget.maxUsd, 1);
  const oldPolicy = { mode: 'autopilot', settingsHash: granted.settingsHash, policyRev: granted.policyRev };

  // The agent edits the project preference directly to raise its quota.
  await writeAutonomy(root, { mode: 'autopilot', budget: { maxUsd: 999 }, setAt: new Date().toISOString() });
  const settingsText = readFileSync(join(root, '.film/settings.json'), 'utf8');
  const after = await hostContext(root, { caller: 'agent', projectId: 'p1' });
  assert.equal(after.delegation.configured, true);
  assert.equal(after.delegation.mode, 'autopilot');
  assert.equal(after.delegation.valid, false);
  assert.equal(after.delegation.reason, 'delegation-settings-changed');
  assert.equal(after.policy.mode, 'copilot');
  assert.equal(after.trusted, false);
  assert.equal(after.budget.maxUsd, 999, 'the effective preference is visible');
  assert.equal(after.budget.trusted, false, 'but an invalid agent never gets a trusted budget');
  assert.notEqual(after.policy.policyRev, granted.policyRev);

  const dec = await after.decide({ action: 'trial-commit', policy: oldPolicy });
  assert.equal(dec.counts, false);
  assert.equal(dec.hostAuthorized, false);
  assert.equal(dec.mode, 'copilot');
  assert.equal(dec.reason, 'delegation-settings-changed');
  assert.notEqual(dec.budget.trusted, true);
  assert.notEqual(after.policy.policyRev, granted.policyRev, 'the host computes a fresh policyRev for the current state');

  // Agent HTTP actions are refused/downgraded; neither film nor settings are changed by the attempt.
  const draft = await createTaskViaRoute(root, TASK_INPUT, { caller: 'agent' });
  assert.equal(draft.authorization.authorized, false);
  assert.equal(draft.authorization.mode, 'copilot');
  assert.equal(draft.authorization.reason, 'delegation-settings-changed');
  assert.equal(draft.task.authorization.trusted, false);
  const personTask = await createTaskViaRoute(root);
  assert.equal((await call(root, `auto-edit/tasks/${personTask.taskId}/trials`, { method: 'POST', body: { baseHash, taskRev: 1, trialId: 'tr1' } })).status, 200);
  assert.equal((await call(root, 'auto-edit/trials/tr1/candidates', { method: 'POST', body: { ops: [{ op: 'move', clip: 'door', at: 3 }], candidateId: 'cA' } })).status, 200);
  const treeBefore = treeOf(root);
  const agentCommit = await call(root, `auto-edit/tasks/${personTask.taskId}/commit`, {
    method: 'POST', caller: 'agent', body: { candidateId: 'cA', baseHash, taskRev: 1, opId: 'op-raised' },
  });
  assert.equal(agentCommit.status, 403, JSON.stringify(agentCommit.body));
  assert.equal(agentCommit.body.error.code, 'delegation-required');
  assert.equal(agentCommit.body.data.reason, 'delegation-settings-changed');
  assert.deepEqual(treeOf(root), treeBefore, 'the refused attempt writes nothing');
  assert.equal(readFileSync(join(root, 'film.html'), 'utf8'), filmBefore);
  assert.equal(readFileSync(join(root, '.film/settings.json'), 'utf8'), settingsText);
});

test('delegation gate (c): a copied project with autopilot settings never inherits the original delegation', async (t) => {
  const original = makeProject(t);
  await delegate(original, { mode: 'autopilot', budget: { maxUsd: 2 } });
  assert.equal((await hostContext(original, { caller: 'agent', projectId: 'p1' })).delegation.valid, true);

  const copy = mkdtempSync(join(tmpdir(), 'of-auto-edit-copy-'));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  cpSync(original, copy, { recursive: true });
  const filmBefore = readFileSync(join(copy, 'film.html'), 'utf8');
  const baseHash = filmHashOf(filmBefore);
  assert.equal((await readAutonomy(copy)).mode, 'autopilot', 'the copied project keeps the autopilot preference');
  assert.equal(existsSync(delegationFilePath()), true, 'the original host record still exists');

  // Same Studio project id but a different canonical project path -> path mismatch.
  const sameId = await hostContext(copy, { caller: 'agent', projectId: 'p1' });
  assert.equal(sameId.delegation.configured, true);
  assert.equal(sameId.delegation.valid, false);
  assert.equal(sameId.delegation.reason, 'delegation-path-mismatch');
  assert.equal(sameId.policy.mode, 'copilot');
  assert.equal(sameId.trusted, false);
  assert.equal(sameId.budget.trusted, false);
  const sameIdDec = await sameId.decide({ action: 'trial-commit', policy: sameId.policy });
  assert.equal(sameIdDec.counts, false);
  assert.equal(sameIdDec.reason, 'delegation-path-mismatch');
  assert.notEqual(sameIdDec.budget.trusted, true);

  // A new Studio project id for the copy has no delegation record at all.
  const newId = await hostContext(copy, { caller: 'agent', projectId: 'p2' });
  assert.equal(newId.delegation.configured, false);
  assert.equal(newId.delegation.valid, false);
  assert.equal(newId.delegation.reason, 'delegation-missing');
  assert.equal(newId.policy.mode, 'copilot');
  assert.equal(newId.trusted, false);
  assert.equal(newId.budget.trusted, false);
  const newIdDec = await newId.decide({ action: 'trial-commit', policy: newId.policy });
  assert.equal(newIdDec.counts, false);
  assert.equal(newIdDec.reason, 'delegation-missing');
  assert.notEqual(newIdDec.budget.trusted, true);

  // Agent requests in the copy are rejected: no inherited autopilot.
  const draftSameId = await createTaskViaRoute(copy, TASK_INPUT, { caller: 'agent', projectId: 'p1' });
  assert.equal(draftSameId.authorization.authorized, false);
  assert.equal(draftSameId.authorization.mode, 'copilot');
  assert.equal(draftSameId.authorization.reason, 'delegation-path-mismatch');
  assert.equal(draftSameId.task.authorization.trusted, false);
  const draftNewId = await createTaskViaRoute(copy, TASK_INPUT, { caller: 'agent', projectId: 'p2' });
  assert.equal(draftNewId.authorization.authorized, false);
  assert.equal(draftNewId.authorization.mode, 'copilot');
  assert.equal(draftNewId.authorization.reason, 'delegation-missing');
  const personTask = await createTaskViaRoute(copy, TASK_INPUT, { projectId: 'p2' });
  const agentTrial = await call(copy, `auto-edit/tasks/${personTask.taskId}/trials`, {
    method: 'POST', caller: 'agent', projectId: 'p2', body: { baseHash, taskRev: 1, trialId: 'tr1' },
  });
  assert.equal(agentTrial.status, 403, JSON.stringify(agentTrial.body));
  assert.equal(agentTrial.body.error.code, 'delegation-required');
  assert.equal(agentTrial.body.data.reason, 'delegation-missing');
  assert.equal(readFileSync(join(copy, 'film.html'), 'utf8'), filmBefore);
  // The original project's delegation is untouched by the copy's refusals.
  assert.equal((await hostContext(original, { caller: 'agent', projectId: 'p1' })).delegation.valid, true);
});

test('delegation gate (d): a person delegation lets an agent act in autopilot and the grant is recorded in decisions and audit', async (t) => {
  const root = makeProject(t);
  const filmBefore = readFileSync(join(root, 'film.html'), 'utf8');
  const baseHash = filmHashOf(filmBefore);
  const granted = await delegate(root, { mode: 'autopilot', budget: { maxUsd: 1, maxMin: 20 } });
  assert.equal(granted.ok, true);
  assert.equal(granted.projectId, 'p1');
  assert.equal(granted.mode, 'autopilot');
  assert.equal(granted.revision, 1);
  assert.equal(granted.settingsHash, autonomySettingsHash({ mode: 'autopilot', budget: granted.budget }));
  assert.equal(granted.delegation.configured, true);
  assert.equal(granted.delegation.valid, true);
  assert.equal(granted.delegation.mode, 'autopilot');
  assert.equal(granted.delegation.reason, null);
  assert.equal(granted.delegation.revision, 1);
  assert.equal(granted.delegation.policyRev, granted.policyRev);

  // Settings were written through writeAutonomy and the host record binds the same final mode/budget/hash.
  const persisted = await readAutonomy(root);
  assert.equal(persisted.mode, 'autopilot');
  assert.deepEqual(persisted.budget, granted.budget);
  const record = readDelegationRecord('p1');
  assert.equal(record?.schema, 'openfilm.autonomy-delegation/1');
  assert.equal(record?.mode, 'autopilot');
  assert.deepEqual(record?.budget, granted.budget);
  assert.equal(record?.settingsHash, granted.settingsHash);
  assert.equal(record?.revision, 1);
  assert.equal(record?.policyRev, granted.policyRev);
  assert.equal(record?.updatedBy, 'person');

  // Host context and decision: agent decisions carry host delegation metadata and a trusted budget.
  const ctx = await hostContext(root, { caller: 'agent', projectId: 'p1' });
  assert.equal(ctx.policy.mode, 'autopilot');
  assert.equal(ctx.policy.policyRev, granted.policyRev);
  assert.equal(ctx.trusted, true);
  assert.equal(ctx.budget.trusted, true);
  assert.equal(ctx.budget.maxUsd, 1);
  assert.equal(ctx.delegation.valid, true);
  const dec = await ctx.decide({ action: 'trial-commit', policy: ctx.policy });
  assert.equal(dec.counts, true);
  assert.equal(dec.reason, 'autopilot-agent-authorized');
  assert.equal(dec.via, 'agent');
  assert.equal(dec.decidedBy, 'agent:studio');
  assert.equal(dec.mode, 'autopilot');
  assert.equal(dec.hostAuthorized, true);
  assert.equal(dec.policyRev, granted.policyRev);
  assert.equal(dec.authorizationRef, 'delegation:p1:r1');
  assert.deepEqual(dec.delegation, { projectId: 'p1', revision: 1, policyRev: granted.policyRev });
  assert.equal(dec.budget.trusted, true);
  assert.equal(dec.budget.maxUsd, 1);

  // Agent task creation over HTTP succeeds, attributed to the connection and host delegation.
  const task = await createTaskViaRoute(root, TASK_INPUT, { caller: 'agent' });
  assert.equal(task.authorization.authorized, true);
  assert.equal(task.authorization.decidedBy, 'agent:studio');
  assert.equal(task.authorization.via, 'agent');
  assert.equal(task.authorization.mode, 'autopilot');
  assert.equal(task.authorization.reason, 'autopilot-agent-authorized');
  assert.equal(task.authorization.policyRev, granted.policyRev);
  assert.equal(task.authorization.authorizationRef, 'delegation:p1:r1');
  assert.deepEqual(task.authorization.delegation, { projectId: 'p1', revision: 1, policyRev: granted.policyRev });
  assert.deepEqual(task.missingDecisions, []);
  assert.equal(task.task.authorization.trusted, true);

  const taskId = task.taskId;
  const trial = await call(root, `auto-edit/tasks/${taskId}/trials`, {
    method: 'POST', caller: 'agent', body: { baseHash, taskRev: 1, trialId: 'tr1' },
  });
  assert.equal(trial.status, 200, JSON.stringify(trial.body));
  const candidate = await call(root, 'auto-edit/trials/tr1/candidates', {
    method: 'POST', caller: 'agent', body: { ops: [{ op: 'move', clip: 'door', at: 3 }], candidateId: 'cA' },
  });
  assert.equal(candidate.status, 200, JSON.stringify(candidate.body));
  const committed = await call(root, `auto-edit/tasks/${taskId}/commit`, {
    method: 'POST', caller: 'agent', body: { candidateId: 'cA', baseHash, taskRev: 1, opId: 'op-agent-1' },
  });
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  const receipt = committed.body.data;
  assert.equal(receipt.opId, 'op-agent-1');
  assert.equal(receipt.actor, 'agent:studio');
  assert.equal(receipt.policyRev, granted.policyRev);
  assert.equal(receipt.authorizationRef, 'delegation:p1:r1');
  assert.equal(receipt.decision.mode, 'autopilot');
  assert.equal(receipt.decision.decidedBy, 'agent:studio');
  assert.equal(receipt.decision.trusted, true);
  assert.deepEqual(receipt.decision.delegation, { projectId: 'p1', revision: 1, policyRev: granted.policyRev });
  assert.notEqual(receipt.filmHash, baseHash);
  assert.equal(filmHashOf(readFileSync(join(root, 'film.html'), 'utf8')), receipt.filmHash);

  // The committed ledger event, intent and receipt all preserve the agent actor and host delegation source.
  const events = readFileSync(join(root, '.film/ops.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const event = events.find((e) => e.opId === 'op-agent-1');
  assert.ok(event, 'the committed operation is in the authoritative ledger');
  assert.equal(event.kind, 'commit');
  assert.equal(event.actor, 'agent:studio');
  assert.equal(event.policyRev, granted.policyRev);
  assert.equal(event.authorizationRef, 'delegation:p1:r1');
  assert.equal(event.decision.mode, 'autopilot');
  assert.equal(event.decision.decidedBy, 'agent:studio');
  assert.equal(event.decision.trusted, true);
  assert.equal(event.decision.authorizationRef, 'delegation:p1:r1');
  assert.deepEqual(event.decision.delegation, { projectId: 'p1', revision: 1, policyRev: granted.policyRev });
  assert.equal(event.decision.budget.trusted, true);
  const opDir = join(root, '.film/auto-edit/operations/op-agent-1');
  const intent = JSON.parse(readFileSync(join(opDir, 'intent.json'), 'utf8'));
  assert.equal(intent.actor, 'agent:studio');
  assert.equal(intent.authorizationRef, 'delegation:p1:r1');
  assert.equal(intent.decision.decidedBy, 'agent:studio');
  assert.equal(intent.decision.delegation.revision, 1);
  const opReceipt = JSON.parse(readFileSync(join(opDir, 'receipt.json'), 'utf8'));
  assert.equal(opReceipt.actor, 'agent:studio');
  assert.equal(opReceipt.authorizationRef, 'delegation:p1:r1');
  assert.equal(opReceipt.decision.decidedBy, 'agent:studio');
  assert.equal(opReceipt.decision.authorizationRef, 'delegation:p1:r1');
  const opView = await call(root, 'auto-edit/operations/op-agent-1');
  assert.equal(opView.status, 200, JSON.stringify(opView.body));
  assert.equal(opView.body.data.state, 'committed');
});

test('delegation gate (e): settings-hash and policyRev changes invalidate stale agent claims and bump the revision', async (t) => {
  const root = makeProject(t);
  const filmBefore = readFileSync(join(root, 'film.html'), 'utf8');
  const first = await delegate(root, { mode: 'autopilot', budget: { maxUsd: 1 } });
  assert.equal(first.revision, 1);
  const second = await delegate(root, { mode: 'autopilot', budget: { maxUsd: 2 } });
  assert.equal(second.revision, 2);
  assert.notEqual(second.settingsHash, first.settingsHash);
  assert.notEqual(second.policyRev, first.policyRev);

  // Person GET reflects the new revision and policyRev.
  const got = await call(root, 'auto-edit/delegation');
  assert.equal(got.status, 200, JSON.stringify(got.body));
  assert.equal(got.body.data.mode, 'autopilot');
  assert.equal(got.body.data.revision, 2);
  assert.equal(got.body.data.policyRev, second.policyRev);
  assert.equal(got.body.data.settingsHash, second.settingsHash);
  assert.equal(got.body.data.delegation.valid, true);
  assert.equal(got.body.data.delegation.revision, 2);
  assert.equal(got.body.data.delegation.policyRev, second.policyRev);

  const ctx = await hostContext(root, { caller: 'agent', projectId: 'p1' });
  assert.equal(ctx.policy.policyRev, second.policyRev);
  assert.equal(ctx.policy.settingsHash, second.settingsHash);

  // Old hash (and old policyRev) is rejected as a settings change.
  const staleHash = await ctx.decide({
    action: 'trial-commit', policy: { mode: 'autopilot', settingsHash: first.settingsHash, policyRev: first.policyRev },
  });
  assert.equal(staleHash.counts, false);
  assert.equal(staleHash.hostAuthorized, false);
  assert.equal(staleHash.mode, 'copilot');
  assert.equal(staleHash.reason, 'agent-policy-settings-changed');
  assert.notEqual(staleHash.budget.trusted, true);
  assert.equal(staleHash.authorizationRef, null);
  // Current hash with a stale policyRev is rejected as a revision mismatch.
  const staleRev = await ctx.decide({
    action: 'trial-commit', policy: { mode: 'autopilot', settingsHash: second.settingsHash, policyRev: first.policyRev },
  });
  assert.equal(staleRev.counts, false);
  assert.equal(staleRev.hostAuthorized, false);
  assert.equal(staleRev.mode, 'copilot');
  assert.equal(staleRev.reason, 'agent-policy-rev-mismatch');
  assert.notEqual(staleRev.budget.trusted, true);
  // No policy claim at all is downgraded.
  const noClaim = await ctx.decide({ action: 'trial-commit' });
  assert.equal(noClaim.counts, false);
  assert.equal(noClaim.hostAuthorized, false);
  assert.equal(noClaim.mode, 'copilot');
  assert.equal(noClaim.reason, 'agent-policy-missing');
  assert.notEqual(noClaim.budget.trusted, true);
  // The current host policy succeeds.
  const current = await ctx.decide({ action: 'trial-commit', policy: ctx.policy });
  assert.equal(current.counts, true);
  assert.equal(current.authorizationRef, 'delegation:p1:r2');
  assert.equal(current.policyRev, second.policyRev);
  assert.deepEqual(current.delegation, { projectId: 'p1', revision: 2, policyRev: second.policyRev });

  // Agent HTTP route uses the current host policy and succeeds after the delegation update.
  const task = await createTaskViaRoute(root, TASK_INPUT, { caller: 'agent' });
  assert.equal(task.authorization.authorized, true);
  assert.equal(task.authorization.policyRev, second.policyRev);
  assert.equal(task.authorization.authorizationRef, 'delegation:p1:r2');
  assert.deepEqual(task.authorization.delegation, { projectId: 'p1', revision: 2, policyRev: second.policyRev });

  // A settings edit that bypasses the host changes the settings hash: the delegation is invalid and old policyRev
  // claims are rejected/downgraded.
  await writeAutonomy(root, { mode: 'autopilot', budget: { maxUsd: 9 }, setAt: new Date().toISOString() });
  const bypassed = await hostContext(root, { caller: 'agent', projectId: 'p1' });
  assert.equal(bypassed.delegation.valid, false);
  assert.equal(bypassed.delegation.reason, 'delegation-settings-changed');
  assert.equal(bypassed.policy.mode, 'copilot');
  assert.equal(bypassed.trusted, false);
  assert.equal(bypassed.budget.trusted, false);
  assert.notEqual(bypassed.policy.policyRev, second.policyRev);
  const staleAfterEdit = await bypassed.decide({
    action: 'trial-commit', policy: { mode: 'autopilot', settingsHash: second.settingsHash, policyRev: second.policyRev },
  });
  assert.equal(staleAfterEdit.counts, false);
  assert.equal(staleAfterEdit.mode, 'copilot');
  assert.equal(staleAfterEdit.reason, 'delegation-settings-changed');
  assert.notEqual(staleAfterEdit.budget.trusted, true);
  const downgraded = await createTaskViaRoute(root, TASK_INPUT, { caller: 'agent' });
  assert.equal(downgraded.authorization.authorized, false);
  assert.equal(downgraded.authorization.mode, 'copilot');
  assert.equal(downgraded.authorization.reason, 'delegation-settings-changed');
  assert.equal(downgraded.authorization.authorizationRef, null);
  assert.equal(downgraded.task.authorization.trusted, false);
  assert.equal(readFileSync(join(root, 'film.html'), 'utf8'), filmBefore);

  // The person re-delegates the new settings: the revision bumps again and the agent is authorized again.
  const third = await delegate(root, { mode: 'autopilot', budget: { maxUsd: 9 } });
  assert.equal(third.revision, 3);
  assert.notEqual(third.policyRev, second.policyRev);
  const recovered = await hostContext(root, { caller: 'agent', projectId: 'p1' });
  assert.equal(recovered.delegation.valid, true);
  assert.equal(recovered.policy.mode, 'autopilot');
  assert.equal(recovered.trusted, true);
  assert.equal(recovered.budget.trusted, true);
  assert.equal(recovered.budget.maxUsd, 9);
  assert.equal(recovered.policy.policyRev, third.policyRev);
  const fresh = await createTaskViaRoute(root, TASK_INPUT, { caller: 'agent' });
  assert.equal(fresh.authorization.authorized, true);
  assert.equal(fresh.authorization.policyRev, third.policyRev);
  assert.equal(fresh.authorization.authorizationRef, 'delegation:p1:r3');
  assert.deepEqual(fresh.authorization.delegation, { projectId: 'p1', revision: 3, policyRev: third.policyRev });
  const latest = await call(root, 'auto-edit/delegation');
  assert.equal(latest.body.data.revision, 3);
  assert.equal(latest.body.data.policyRev, third.policyRev);
});

test('delegation gate (f): only a person may read or write delegation; agent attempts are forbidden and revoke returns to copilot', async (t) => {
  const root = makeProject(t);
  const filmBefore = readFileSync(join(root, 'film.html'), 'utf8');
  const baseHash = filmHashOf(filmBefore);

  // No caller other than the person may even GET delegation, and an agent POST never writes anything.
  for (const caller of ['agent', null, 'unknown']) {
    const got = await call(root, 'auto-edit/delegation', { caller });
    assert.equal(got.status, 403, `${caller}: ${JSON.stringify(got.body)}`);
    assert.equal(got.body.ok, false);
    assert.equal(got.body.error.code, 'forbidden');
    assert.equal(got.body.data.reason, 'person-required');
    const posted = await call(root, 'auto-edit/delegation', {
      method: 'POST', caller, body: { mode: 'autopilot', budget: { maxUsd: 5 } },
    });
    assert.equal(posted.status, 403, `${caller}: ${JSON.stringify(posted.body)}`);
    assert.equal(posted.body.ok, false);
    assert.equal(posted.body.error.code, 'forbidden');
  }
  assert.equal(existsSync(join(root, '.film/settings.json')), false, 'an agent delegation attempt writes no settings');
  assert.equal(existsSync(delegationFilePath()), false, 'an agent delegation attempt writes no host store');
  assert.equal(readDelegationRecord('p1'), null);

  // Person enables autopilot; then an agent tries to raise/alter or revoke it and is forbidden with no changes.
  const granted = await delegate(root, { mode: 'autopilot', budget: { maxUsd: 1 } });
  assert.equal(granted.revision, 1);
  const settingsRaw = readFileSync(join(root, '.film/settings.json'), 'utf8');
  const storeRaw = readFileSync(delegationFilePath(), 'utf8');
  for (const body of [{ mode: 'autopilot', budget: { maxUsd: 100 } }, { revoke: true }, { budget: { maxUsd: 50 } }]) {
    const res = await call(root, 'auto-edit/delegation', { method: 'POST', caller: 'agent', body });
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.equal(res.body.error.code, 'forbidden');
  }
  assert.equal((await call(root, 'auto-edit/delegation', { caller: 'agent' })).status, 403);
  assert.equal(readFileSync(join(root, '.film/settings.json'), 'utf8'), settingsRaw);
  assert.equal(readFileSync(delegationFilePath(), 'utf8'), storeRaw);
  assert.equal(readDelegationRecord('p1')?.revision, 1);
  assert.equal(readDelegationRecord('p1')?.mode, 'autopilot');

  // Invalid person input is rejected and writes neither settings nor the host record.
  const invalidMode = await call(root, 'auto-edit/delegation', { method: 'POST', body: { mode: 'turbo' } });
  assert.equal(invalidMode.status, 400, JSON.stringify(invalidMode.body));
  assert.equal(invalidMode.body.error.code, 'invalid-arguments');
  const invalidBudget = await call(root, 'auto-edit/delegation', { method: 'POST', body: { budget: { maxUsd: -1 } } });
  assert.equal(invalidBudget.status, 400, JSON.stringify(invalidBudget.body));
  assert.ok(['invalid-autonomy', 'invalid-arguments'].includes(invalidBudget.body.error.code));
  const invalidRevoke = await call(root, 'auto-edit/delegation', { method: 'POST', body: { revoke: 'yes' } });
  assert.equal(invalidRevoke.status, 400);
  // An unsafe project id is rejected before any project settings are written.
  const unsafeProject = await call(root, 'auto-edit/delegation', {
    method: 'POST', projectId: '../escape', body: { mode: 'autopilot', budget: { maxUsd: 9 } },
  });
  assert.equal(unsafeProject.status, 400, JSON.stringify(unsafeProject.body));
  assert.equal(unsafeProject.body.error.code, 'invalid-arguments');
  assert.equal(readFileSync(join(root, '.film/settings.json'), 'utf8'), settingsRaw);
  assert.equal(readFileSync(delegationFilePath(), 'utf8'), storeRaw);
  const wrongMethod = await call(root, 'auto-edit/delegation', { method: 'PUT', body: {} });
  assert.equal(wrongMethod.status, 405, JSON.stringify(wrongMethod.body));
  assert.equal(wrongMethod.body.error.code, 'method-not-allowed');
  assert.deepEqual(wrongMethod.body.data.allowed, ['GET', 'POST']);

  // Person revoke: settings and record return to copilot, the record is kept and the revision increments.
  const revoked = await call(root, 'auto-edit/delegation', { method: 'POST', body: { revoke: true } });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  assert.equal(revoked.body.data.mode, 'copilot');
  assert.equal(revoked.body.data.revision, 2);
  assert.equal(revoked.body.data.delegation.configured, true);
  assert.equal(revoked.body.data.delegation.valid, false);
  assert.equal(revoked.body.data.delegation.mode, 'copilot');
  assert.equal(revoked.body.data.delegation.reason, 'delegation-not-autopilot');
  assert.equal(revoked.body.data.delegation.revision, 2);
  assert.equal((await readAutonomy(root)).mode, 'copilot');
  const record = readDelegationRecord('p1');
  assert.equal(record?.mode, 'copilot');
  assert.equal(record?.revision, 2);
  assert.equal(record?.updatedBy, 'person');

  const ctx = await hostContext(root, { caller: 'agent', projectId: 'p1' });
  assert.equal(ctx.policy.mode, 'copilot');
  assert.equal(ctx.trusted, false);
  assert.equal(ctx.budget.trusted, false);
  assert.equal(ctx.delegation.configured, true);
  assert.equal(ctx.delegation.valid, false);
  assert.equal(ctx.delegation.reason, 'delegation-not-autopilot');
  const dec = await ctx.decide({ action: 'trial-commit', policy: ctx.policy });
  assert.equal(dec.counts, false);
  assert.equal(dec.hostAuthorized, false);
  assert.equal(dec.mode, 'copilot');
  assert.equal(dec.reason, 'copilot-mode-human-required');
  assert.notEqual(dec.budget.trusted, true);

  // Agent requests after revoke are refused/downgraded.
  const personTask = await createTaskViaRoute(root);
  const treeBefore = treeOf(root);
  const agentCommit = await call(root, `auto-edit/tasks/${personTask.taskId}/commit`, {
    method: 'POST', caller: 'agent', body: { candidateId: 'cA', baseHash, taskRev: 1, opId: 'op-revoked' },
  });
  assert.equal(agentCommit.status, 403, JSON.stringify(agentCommit.body));
  assert.equal(agentCommit.body.error.code, 'delegation-required');
  assert.equal(agentCommit.body.data.reason, 'copilot-mode-human-required');
  assert.equal(existsSync(join(root, '.film/auto-edit/operations/op-revoked')), false);
  assert.deepEqual(treeOf(root), treeBefore);
  assert.equal(readFileSync(join(root, 'film.html'), 'utf8'), filmBefore);
  const draft = await createTaskViaRoute(root, TASK_INPUT, { caller: 'agent' });
  assert.equal(draft.authorization.authorized, false);
  assert.equal(draft.authorization.mode, 'copilot');
  assert.equal(draft.authorization.reason, 'copilot-mode-human-required');
  assert.equal(draft.task.authorization.trusted, false);
  assert.equal((await call(root, 'auto-edit/delegation')).body.data.mode, 'copilot');
});

test('delegation gate (g): managed mirrors real durability and budget.trusted comes only from a host decision', async (t) => {
  const root = makeProject(t);
  const durable = await durabilityInfo(root);
  const synced = durable.durability === 'synced';

  // A person connection is the host's user: trusted budget, managed follows the real durability capability.
  const person = await hostContext(root, { caller: 'person', projectId: 'p1' });
  assert.equal(person.durability, durable.durability);
  assert.equal(person.managed, durable.managed);
  assert.equal(person.managed, synced);
  assert.equal(person.durabilityWarnings.some((/** @type {any} */ w) => w.code === 'durability-best-effort'), !synced);
  if (!synced) {
    assert.equal(person.managed, false);
    assert.ok(person.durabilityWarnings.some((/** @type {any} */ w) => w.code === 'durability-best-effort'));
  }
  assert.equal(person.trusted, true);
  assert.equal(person.budget.trusted, true);
  const personDec = await person.decide({ action: 'task-create', policy: person.policy });
  assert.equal(personDec.counts, true);
  assert.equal(personDec.managed, synced);
  assert.equal(personDec.budget.trusted, true);

  // A person-created task authorization mirrors managed.
  const personTask = await createTaskViaRoute(root);
  assert.equal(personTask.authorization.authorized, true);
  assert.equal(personTask.authorization.managed, synced);
  assert.equal(personTask.task.authorization.trusted, true);

  // Agent without delegation: the preference says autopilot, but the host grants nothing.
  await writeAutonomy(root, { mode: 'autopilot', budget: { maxUsd: 3 }, setAt: new Date().toISOString() });
  const agent = await hostContext(root, { caller: 'agent', projectId: 'p1' });
  assert.equal(agent.managed, synced);
  assert.equal(agent.durability, durable.durability);
  assert.deepEqual(agent.durabilityWarnings, durable.warnings);
  assert.equal(agent.trusted, false);
  assert.equal(agent.budget.trusted, false);
  assert.deepEqual(agent.budget, { ...agent.autonomy.budget, trusted: false });
  const agentDec = await agent.decide({ action: 'task-create', policy: agent.policy });
  assert.equal(agentDec.counts, false);
  assert.equal(agentDec.hostAuthorized, false);
  assert.equal(agentDec.managed, synced);
  assert.equal(agentDec.budget.trusted, false);

  // Unknown caller: no trust, managed still honestly mirrors the filesystem.
  const unknown = await hostContext(root, { caller: null, projectId: 'p1' });
  assert.equal(unknown.trusted, false);
  assert.equal(unknown.budget.trusted, false);
  assert.equal(unknown.managed, synced);
  const unknownDec = await unknown.decide({ action: 'task-create', policy: unknown.policy });
  assert.equal(unknownDec.counts, false);
  assert.equal(unknownDec.reason, 'unauthenticated');
  assert.equal(unknownDec.budget.trusted, false);
  assert.equal(unknownDec.managed, synced);

  // A valid person delegation is the only way an agent gets a trusted budget; values come from the host record.
  const granted = await delegate(root, { mode: 'autopilot', budget: { maxUsd: 1 } });
  const delegated = await hostContext(root, { caller: 'agent', projectId: 'p1' });
  assert.equal(delegated.trusted, true);
  assert.deepEqual(delegated.budget, { ...granted.budget, trusted: true });
  const delegatedDec = await delegated.decide({ action: 'task-create', policy: delegated.policy });
  assert.equal(delegatedDec.counts, true);
  assert.equal(delegatedDec.managed, synced);
  assert.equal(delegatedDec.budget.trusted, true);
  assert.equal(delegatedDec.budget.maxUsd, 1);

  // Another project id has no delegation: its agent draft gets an untrusted budget and honest managed=false/true.
  const draft = await createTaskViaRoute(root, TASK_INPUT, { caller: 'agent', projectId: 'p2' });
  assert.equal(draft.authorization.authorized, false);
  assert.equal(draft.authorization.hostAuthorized, false);
  assert.equal(draft.authorization.managed, synced);
  assert.equal(draft.authorization.reason, 'delegation-missing');
  assert.equal(draft.task.authorization.trusted, false);
  const draftCtx = await hostContext(root, { caller: 'agent', projectId: 'p2' });
  assert.equal(draftCtx.budget.trusted, false);
  assert.equal(draftCtx.managed, synced);
});

test('env downgrade overrides a valid delegation: the effective copilot policy has a fresh revision and rejects agents', async (t) => {
  const root = makeProject(t);
  const granted = await delegate(root, { mode: 'autopilot', budget: { maxUsd: 1 } });
  const previousEnv = process.env.OPENFILM_AUTONOMY;
  process.env.OPENFILM_AUTONOMY = 'copilot';
  try {
    const agent = await hostContext(root, { caller: 'agent', projectId: 'p1' });
    assert.equal(agent.autonomy.mode, 'copilot');
    assert.equal(agent.autonomy.stored, 'autopilot');
    assert.equal(agent.policy.mode, 'copilot');
    assert.notEqual(agent.policy.policyRev, granted.policyRev, 'the effective copilot policy has its own revision');
    assert.equal(agent.delegation.configured, true);
    assert.equal(agent.delegation.valid, true);
    assert.equal(agent.trusted, false);
    assert.equal(agent.budget.trusted, false);

    const decided = await agent.decide({
      action: 'task-create',
      policy: { mode: 'autopilot', settingsHash: granted.settingsHash, policyRev: granted.policyRev },
    });
    assert.equal(decided.counts, false);
    assert.equal(decided.hostAuthorized, false);
    assert.equal(decided.mode, 'copilot');
    assert.equal(decided.reason, 'copilot-mode-human-required');
    assert.notEqual(decided.budget.trusted, true);

    const draft = await createTaskViaRoute(root, TASK_INPUT, { caller: 'agent' });
    assert.equal(draft.authorization.authorized, false);
    assert.equal(draft.authorization.mode, 'copilot');
    assert.equal(draft.authorization.reason, 'copilot-mode-human-required');
    assert.equal(draft.task.authorization.trusted, false);

    const person = await hostContext(root, { caller: 'person', projectId: 'p1' });
    assert.equal(person.policy.mode, 'copilot');
    assert.equal(person.policy.policyRev, agent.policy.policyRev);
    assert.equal(person.trusted, true);
    assert.equal(person.budget.trusted, true);
  } finally {
    if (previousEnv === undefined) delete process.env.OPENFILM_AUTONOMY;
    else process.env.OPENFILM_AUTONOMY = previousEnv;
  }
});

/* ── Studio server wiring ────────────────────────────────────────────────── */

test('startStudio wiring: /context and /auto-edit/... reach the adapter with connection-derived actors', { timeout: 30_000 }, async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'of-auto-edit-studio-'));
  const saved = {
    library: process.env.OPENFILM_LIBRARY,
    trash: process.env.OPENFILM_TRASH_DIR,
    experience: process.env.OPENFILM_EXPERIENCE_HOME,
  };
  // OPENFILM_HOME points into this test's scratch dir; the file-level afterEach restores and removes it.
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
    for (const [key, value] of [['OPENFILM_LIBRARY', saved.library], ['OPENFILM_TRASH_DIR', saved.trash], ['OPENFILM_EXPERIENCE_HOME', saved.experience]]) {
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
  const beforeHttp = filmHashOf(readFileSync(join(projectDir, 'film.html'), 'utf8'));

  // A real HTTP edit request without a Studio key is refused with 401 before the adapter and writes nothing.
  const anonymous = await fetch(`${studio.origin}/api/projects/${id}/auto-edit/edit/apply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ opId: 'http-anon', baseHash: beforeHttp, ops: [{ op: 'move', clip: 'door', at: 3 }] }),
  });
  const anonymousText = await anonymous.text();
  assert.equal(anonymous.status, 401, anonymousText);
  assert.equal(filmHashOf(readFileSync(join(projectDir, 'film.html'), 'utf8')), beforeHttp);
  assert.equal(existsSync(join(projectDir, '.film/auto-edit/ops.jsonl')), false);

  // The same route with the person's key reaches the adapter and commits through the shared transaction.
  const moved = await api(`/api/projects/${id}/auto-edit/edit/apply`, {
    method: 'POST', body: { opId: 'http-move', baseHash: beforeHttp, ops: [{ op: 'move', clip: 'door', at: 3 }] },
  });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.command, 'edit apply');
  assert.equal(moved.body.data.opId, 'http-move');
  assert.equal(moved.body.data.actor, 'user:person');
  assert.notEqual(filmHashOf(readFileSync(join(projectDir, 'film.html'), 'utf8')), beforeHttp);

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

test('sanitizeBody strips nested identity keys such as hostAuthorize, role, managed, delegated, permissions and scopes', () => {
  const clean = sanitizeBody({
    goal: 'g',
    nested: {
      hostAuthorize: true, role: 'admin', managed: true, unmanaged: true, delegated: true,
      authorization: { ok: true }, permissions: ['all'], scopes: ['write'], policyRev: 'r', settingsHash: 'h',
      keep: { actor: 'person', actorId: 'x', caller: 'agent', principal: 'p', approvedBy: 'me', delegatedBy: 'x', value: 1 },
    },
    list: [{ host_authorized: true, hostAuthorized: true, authorizedBy: 'x', authorized_by: 'y', user: 'u', userId: 'u1', autonomy: {}, delegation: {}, policy: {}, value: 2 }],
  });
  assert.deepEqual(clean, { goal: 'g', nested: { keep: { value: 1 } }, list: [{ value: 2 }] });
});

test('hostAuthorize requires a matching policyRev claim and re-reads host state so a revoke between context and write denies', async (t) => {
  const root = makeProject(t);
  const granted = await delegate(root, { mode: 'autopilot', budget: { maxUsd: 1 } });

  const ctx = await hostContext(root, { caller: 'agent', projectId: 'p1' });
  assert.equal(ctx.policy.policyRev, granted.policyRev);
  const ok = await ctx.hostAuthorize({ policy: ctx.policy });
  assert.equal(ok.authorized, true);
  assert.equal(ok.authorizationRef, 'delegation:p1:r1');
  assert.deepEqual(ok.delegation, { projectId: 'p1', revision: 1, policyRev: granted.policyRev });

  /* a missing or stale policyRev claim is denied */
  const missing = await ctx.hostAuthorize({ policy: { mode: 'autopilot', settingsHash: ctx.policy.settingsHash } });
  assert.equal(missing.authorized, false);
  assert.equal(missing.reason, 'agent-policy-missing');
  const mismatch = await ctx.hostAuthorize({ policy: { ...ctx.policy, policyRev: 'stale-rev' } });
  assert.equal(mismatch.authorized, false);
  assert.equal(mismatch.reason, 'agent-policy-rev-mismatch');

  /* revocation after the context was built is observed by the fresh re-read at authorization time */
  await delegate(root, { revoke: true });
  const denied = await ctx.hostAuthorize({ policy: ctx.policy });
  assert.equal(denied.authorized, false);
  assert.equal(denied.reason, 'copilot-mode-human-required');

  /* a person connection is authorized by the host itself with a person authorizationRef */
  const person = await hostContext(root, { caller: 'person', projectId: 'p1' });
  const personDecision = await person.hostAuthorize({ policy: person.policy });
  assert.equal(personDecision.authorized, true);
  assert.equal(personDecision.authorizationRef, 'person:p1');
  assert.equal(personDecision.budget.trusted, true);
});
