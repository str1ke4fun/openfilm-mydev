import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { filmHtml } from '../film-doc.mjs';
import { AutoEditError, filmHashOf, sha256Hex } from './core.mjs';
import { createTask } from './tasks.mjs';
import { readSnapshot } from './observation.mjs';
import {
  DEFAULT_BUDGET, INCREMENTAL_BUDGET, FIELDS, formatContext, projectContext, materialContext, encodeCursor, decodeCursor, projectProjection,
} from './context.mjs';

const TAKE_SHA = 'a'.repeat(64);
const OTHER_SHA = 'b'.repeat(64);

const FILM_VALUE = {
  stage: { w: 320, h: 180 },
  tracks: [{
    clips: [
      { id: 'other', src: 'assets/other.mp4', at: 0, time: [0, 2] },
      { id: 'door', src: 'assets/take.mp4', at: 8, time: [10, 14], speed: 2 },
    ],
  }],
};
const FILM = filmHtml(FILM_VALUE);

const VTT = `WEBVTT

1
00:00:10.000 --> 00:00:12.000
open the door now

2
00:00:12.000 --> 00:00:13.000
step inside
`;

async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(join(abs, '..'), { recursive: true });
    await writeFile(abs, content);
  }
}

async function richProject(t, { withTask = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'openfilm-context-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFiles(root, {
    'film.html': FILM,
    'assets/take.mp4': 'take-bytes',
    'assets/other.mp4': 'other-bytes',
    'assets/still.png': 'still-bytes',
    'assets/extra.png': 'extra-bytes',
    'assets/take.vtt': VTT,
    '.film/assets.json': JSON.stringify({
      version: 1,
      assets: [
        { id: 'a-take', path: 'assets/take.mp4', sha256: TAKE_SHA, kind: 'video', duration: 14, width: 320, height: 180, fps: 30, role: 'reference', origin: 'user', rights: 'owned', description: 'A door opens slowly' },
        { id: 'a-other', path: 'assets/other.mp4', sha256: OTHER_SHA, kind: 'video', duration: 2, width: 320, height: 180, fps: 30 },
        { id: 'a-still', path: 'assets/still.png', sha256: 'c'.repeat(64), kind: 'image', role: 'reference', description: 'reference still' },
        { id: 'a-extra', path: 'assets/extra.png', sha256: 'd'.repeat(64), kind: 'image', description: 'extra still' },
      ],
    }),
    '.film/cards.json': JSON.stringify({
      schema: 'cards-index/0', version: 1,
      media: {
        'assets/take.mp4': { sha256: TAKE_SHA, state: 'done', duration: 14, tags: ['door'] },
        'assets/other.mp4': { sha256: OTHER_SHA, state: 'done', duration: 2 },
      },
    }),
    '.film/media-made.json': JSON.stringify({
      version: 1,
      made: {
        fp1: { path: 'assets/take.mp4', verb: 'generate', at: '2026-12-16T00:00:00.000Z', via: 'cli', by: 'agent', model: 'seedance-1', args: { prompt: 'warm sunset doorway' }, refs: [], ask: 'open the door' },
      },
    }),
    [` .film/analysis/${TAKE_SHA}/speech/asr.v1.json`.trim()]: JSON.stringify({
      schema: 'evidence/0', source: { sha256: TAKE_SHA, duration: 14 }, version: 1,
      records: [{ cap: 'asr', target: { type: 'range', t0: 10, t1: 12 }, text: 'open the door now', confidence: 'measured', method: { id: 'whisper', version: 1 } }],
    }),
    [` .film/analysis/${TAKE_SHA}/look/desc.v1.json`.trim()]: JSON.stringify({
      schema: 'evidence/0', source: { sha256: TAKE_SHA, duration: 14 }, version: 1,
      records: [{ cap: 'look', target: { type: 'frame', t: 5 }, description: 'rain on the window', method: { id: 'vlm', version: 1 } }],
    }),
  });
  let taskId = null;
  if (withTask) {
    const created = await createTask(root, {
      schema: 'openfilm.task-input/1',
      originRef: 'turn-7',
      goal: 'Tighten the doorway moment',
      scope: { axis: 'timeline', range: [8, 10] },
      requirements: [{ id: 'door-keep', kind: 'preserve-audio', clip: 'door', range: [8, 10] }],
      preferences: ['keep it warm'],
      deliverables: [{ kind: 'project' }],
    });
    taskId = created.taskId;
  }
  return { root, taskId };
}

async function tree(dir) {
  /** @type {Record<string, string>} */
  const out = {};
  const walk = async (d) => {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const abs = join(d, entry.name);
      const rel = relative(dir, abs).split('\\').join('/');
      if (entry.isDirectory()) { out[`${rel}/`] = 'dir'; await walk(abs); } else out[rel] = sha256Hex(await readFile(abs));
    }
  };
  await walk(dir);
  return out;
}

/* ── formatContext ────────────────────────────────────────────────────────── */

test('formatContext keeps words, constraints and protected objects before soft material, and stays pure', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'openfilm-context-fmt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFiles(root, { 'assets/a.png': 'a', 'assets/b.png': 'b', 'assets/c.png': 'c', 'assets/x.mp4': 'x' });
  const data = {
    projectRoot: root,
    task: {
      taskId: 't1', goal: 'Keep the warm opening', originRef: 'turn-1',
      requirements: [
        { id: 'voice', kind: 'preserve-audio', text: 'keep the original voice' },
        { id: 'protect', kind: 'protect', path: 'assets/still.png', text: 'do not remove the still' },
      ],
    },
    materials: [
      { ref: 'assets/a.mp4', sourceWindow: [0, 4], hitReason: ['timeline'], frames: [{ time: 1 }], neighborLines: ['hi'], evidenceIds: ['ev1'], gaps: [{ code: 'no-audio' }], usage: { coveredSec: 2, complete: true }, possibleActions: ['sample'] },
      { ref: 'assets/b.mp4', sourceWindow: [4, 8], hitReason: ['timeline'], frames: [], neighborLines: [], evidenceIds: [], gaps: [], usage: null, possibleActions: [] },
      { ref: 'assets/c.mp4', sourceWindow: [8, 12], hitReason: ['timeline'], frames: [], neighborLines: [], evidenceIds: [], gaps: [], usage: null, possibleActions: [] },
    ],
    inventory: { stills: { count: 2, used: 1, refs: ['assets/a.png', 'assets/b.png', 'assets/c.png', 'assets/x.mp4'] } },
  };
  const snapshot = JSON.stringify(data);
  const full = formatContext(data, { budget: 4096, maxImages: 2 });
  assert.equal(JSON.stringify(data), snapshot, 'formatContext does not mutate its input');
  assert.ok(full.bytes <= 4096);
  assert.equal(full.bytes, Buffer.byteLength(full.summary, 'utf8'));
  assert.equal(full.truncated, false);
  assert.equal(full.constraintsTruncated, false);
  assert.equal(full.omitted, 0);
  assert.deepEqual(full.attachmentRefs, ['assets/a.png', 'assets/b.png']);

  const goalAt = full.summary.indexOf('Keep the warm opening');
  const protectAt = full.summary.indexOf('protect:');
  const firstMaterialAt = full.summary.indexOf('material:');
  assert.ok(goalAt >= 0 && protectAt >= 0 && firstMaterialAt >= 0);
  assert.ok(goalAt < firstMaterialAt && protectAt < firstMaterialAt, 'hard groups come before soft material');
  assert.match(full.summary, /constraint\[|protect:/i);

  /* hard lines that do not fit set constraintsTruncated and always leave a full-record pointer */
  const tiny = formatContext(data, { budget: 80, maxImages: 2 });
  assert.ok(tiny.bytes <= 80);
  assert.equal(tiny.constraintsTruncated, true);
  assert.ok(tiny.omitted > 0);
  assert.match(tiny.summary, /constraints-truncated: full record: \.film\/auto-edit\/tasks\/t1\/task\.json/);
  assert.ok(!('_includedMaterials' in tiny) && !('_materialsTotal' in tiny));
});

/* ── projectContext ───────────────────────────────────────────────────────── */

test('projectContext returns a bounded, read-only summary bound to a task', async (t) => {
  const { root, taskId } = await richProject(t, { withTask: true });
  const before = await tree(root);
  const result = await projectContext(root, { taskId });
  assert.equal(result.schema, 'openfilm.context/1');
  assert.equal(result.mode, 'project');
  assert.equal(result.status, 'ok');
  assert.equal(result.project.filmHash, filmHashOf(FILM));
  assert.ok(result.project.filmRev);
  assert.equal(result.task.taskId, taskId);
  assert.equal(result.task.goal, 'Tighten the doorway moment');
  assert.equal(result.task.phase, 'ready');
  assert.deepEqual(result.task.nextActions, ['begin-work']);
  assert.equal(result.task.originRef, 'turn-7');
  assert.equal(result.project.selection.axis, 'timeline');
  assert.deepEqual(result.project.selection.range, [8, 10]);

  /* inventory: manifest assets, cards, references and stills */
  const inv = result.inventory;
  assert.equal(inv.assets.length, 4);
  assert.equal(inv.byType.video, 2);
  assert.equal(inv.byType.image, 2);
  assert.ok(inv.references.some((r) => r.ref === 'assets/take.mp4' && r.role === 'reference'));
  assert.ok(inv.references.some((r) => r.ref === 'assets/still.png'));
  assert.equal(inv.stills.count, 2);
  assert.equal(inv.usedNotAnalyzed.length, 0);
  assert.equal(inv.cards.analyzed, 2);
  assert.deepEqual(Object.keys(inv.cards.byState), ['none', 'running', 'partial', 'done', 'stale', 'failed']);
  assert.deepEqual(inv.cards.byState, { none: 2, running: 0, partial: 0, done: 2, stale: 0, failed: 0 });

  /* summary is bounded and carries the task words */
  assert.ok(result.bytes <= DEFAULT_BUDGET);
  assert.equal(result.bytes, Buffer.byteLength(result.summary, 'utf8'));
  assert.ok(result.summary.includes('Tighten the doorway moment'));
  assert.ok(result.summary.includes('turn-7'));
  assert.equal(result.summary.includes('_includedMaterials'), false);

  /* selection materials: the door clip in [8,10] is expanded */
  const material = result.materials.find((m) => m.ref === 'assets/take.mp4');
  assert.ok(material, `expected take material in ${result.materials.map((m) => m.ref)}`);
  assert.deepEqual(material.sourceWindow, [10, 14]);
  assert.deepEqual(material.timelineWindows, [[8, 10]]);
  assert.ok(material.usage.intersections.some((i) => i.clipId === 'door'));
  assert.equal(result.coverage.queriedFields.length, 8);
  assert.equal(result.coverage.negativeInference, false);
  assert.ok(result.cursor);
  assert.equal(result.changes, null);

  /* unbound read has task null */
  const unbound = await projectContext(root, {});
  assert.equal(unbound.task, null);
  assert.equal(unbound.changes, null);
  assert.deepEqual(await tree(root), before, 'context reads write nothing');
});

test('projectContext pages materials by cursor and rejects a stale paging cursor', async (t) => {
  const { root } = await richProject(t);
  const before = await tree(root);
  const big = await projectContext(root, { selection: { axis: 'timeline', range: [0, 10] }, budget: 100000 });
  assert.equal(big.materials.length, 2);
  assert.equal(big.page.complete, true);
  assert.equal(big.page.nextCursor, null);

  let first = null;
  for (const budget of [250, 300, 350, 400, 450, 500, 600, 700, 800, 900, 1000]) {
    const attempt = await projectContext(root, { selection: { axis: 'timeline', range: [0, 10] }, budget });
    if (attempt.materials.length === 1 && attempt.page.nextCursor) { first = attempt; break; }
  }
  assert.ok(first, 'expected a budget that fits one material and omits the other');
  assert.equal(first.page.complete, false);
  assert.ok(first.page.omitted >= 1);
  assert.equal(first.coverage.omitted, first.page.omitted);
  assert.ok(first.summary.includes(first.page.nextCursor));
  assert.equal(first.nextActions.includes('page-context'), true);

  const second = await projectContext(root, { selection: { axis: 'timeline', range: [0, 10] }, budget: 100000, cursor: first.page.nextCursor });
  assert.equal(second.resetReason, undefined);
  const refs = new Set([...first.materials, ...second.materials].map((m) => m.ref));
  assert.deepEqual([...refs].sort(), ['assets/other.mp4', 'assets/take.mp4']);
  assert.equal(second.page.complete, true);

  /* changed data under a paging cursor is cursor-stale */
  await writeFile(join(root, 'film.html'), filmHtml({ ...FILM_VALUE, stage: { w: 640, h: 360 } }));
  await assert.rejects(
    () => projectContext(root, { selection: { axis: 'timeline', range: [0, 10] }, cursor: first.page.nextCursor }),
    (e) => e instanceof AutoEditError && e.code === 'cursor-stale' && e.exitCode === 3,
  );
  /* an incompatible cursor resets to a full short summary */
  const foreign = encodeCursor({ v: 1, k: 'c', w: 'project', p: 'other-project', t: null, g: 'main', f: 'f', s: 's', o: 1 });
  const reset = await projectContext(root, { cursor: foreign, budget: 4096 });
  assert.equal(reset.resetReason, 'project-changed');
  assert.equal(reset.resetReason !== undefined, true);
  assert.ok(reset.warnings.some((w) => w.code === 'cursor-reset' && w.resetReason === 'project-changed'));
  assert.equal(reset.page.complete, true);
  assert.ok(before);
});

test('projectContext since delivers bounded changes and resets incompatible cursors', async (t) => {
  const { root, taskId } = await richProject(t, { withTask: true });
  const first = await projectContext(root, { taskId });
  const previous = await tree(root);

  /* change the film and the task */
  await writeFile(join(root, 'film.html'), filmHtml({ ...FILM_VALUE, stage: { w: 640, h: 360 }, tracks: [{ clips: [...FILM_VALUE.tracks[0].clips, { id: 'extra', src: 'assets/extra.png', at: 2, time: [0, 1] }] }] }));
  const taskFile = join(root, '.film', 'auto-edit', 'tasks', taskId, 'task.json');
  const task = JSON.parse(await readFile(taskFile, 'utf8'));
  task.goal = 'Keep the doorway and add the still';
  task.taskRev = Number(task.taskRev) + 1;
  await writeFile(taskFile, JSON.stringify(task));

  const delta = await projectContext(root, { taskId, since: first.cursor, keptNote: 'human trimmed the opening' });
  assert.ok(delta.changes, 'expected a change report');
  assert.equal(delta.changes.source, 'human');
  assert.equal(delta.changes.keptNote, 'human trimmed the opening');
  assert.equal(delta.changes.from.filmHash, filmHashOf(FILM));
  assert.notEqual(delta.changes.to.filmHash, delta.changes.from.filmHash);
  const objects = delta.changes.items.map((i) => i.object);
  assert.ok(objects.includes('film'));
  assert.ok(objects.some((o) => o.startsWith('clip:0:extra')), `expected added extra clip in ${objects}`);
  assert.ok(objects.includes('task'));
  const stageChange = delta.changes.items.find((i) => i.object === 'film' && i.fields.includes('stage'));
  assert.deepEqual(stageChange.old.stage, { w: 320, h: 180 });
  assert.deepEqual(stageChange.new.stage, { w: 640, h: 360 });
  const goalChange = delta.changes.items.find((i) => i.object === 'task');
  assert.deepEqual(goalChange.fields, ['goal']);
  assert.equal(goalChange.new.goal, 'Keep the doorway and add the still');
  assert.equal(goalChange.source, 'human');
  assert.ok(delta.bytes <= INCREMENTAL_BUDGET, `incremental bytes ${delta.bytes}`);
  assert.ok(delta.summary.includes('human-note: human trimmed the opening'));
  assert.ok(delta.summary.includes('change [human] clip:0:extra'));
  assert.equal(previous !== null, true);

  /* an incompatible since cursor resets with resetReason */
  const foreign = encodeCursor({ v: 1, kind: 'project', projectId: 'other-project', taskId, target: 'main', snapshotId: 'x', filmHash: 'y', depsHash: 'z', state: { filmHash: 'y' } });
  const reset = await projectContext(root, { taskId, since: foreign });
  assert.equal(reset.changes, null);
  assert.equal(reset.resetReason, 'project-changed');
  assert.ok(reset.warnings.some((w) => w.code === 'cursor-reset' && w.resetReason === 'project-changed'));
  assert.ok(reset.summary.length > 0);
  assert.ok(reset.bytes <= DEFAULT_BUDGET);
});

test('projectContext re-reads once when the snapshot changed and reports snapshot-unstable when it keeps changing', async (t) => {
  const { root } = await richProject(t);
  const base = await readSnapshot(root, {});
  let calls = 0;
  const unstable = await projectContext(root, {
    _readSnapshot: async () => {
      calls += 1;
      return { ...base, snapshotId: `snap-${calls}`, filmHash: `${'0'.repeat(63)}${calls}` };
    },
  });
  assert.equal(calls, 3, 'reads at start, end, and one re-read');
  assert.equal(unstable.status, 'partial');
  assert.ok(unstable.warnings.some((w) => w.code === 'snapshot-unstable'));
  assert.equal(unstable.nextActions.includes('retry-context'), true);
  assert.equal(unstable.project.filmHash, `${'0'.repeat(63)}3`);
  assert.ok(unstable.project && unstable.coverage, 'usable parts are still returned');

  let stableCalls = 0;
  const stable = await projectContext(root, {
    _readSnapshot: async () => { stableCalls += 1; return base; },
  });
  assert.equal(stableCalls, 2, 'a stable read stops after the end check');
  assert.equal(stable.status, 'ok');
  assert.equal(stable.warnings.some((w) => w.code === 'snapshot-unstable'), false);
});

test('projectContext surfaces task and target errors with exit code 2', async (t) => {
  const { root } = await richProject(t);
  await assert.rejects(() => projectContext(root, { taskId: 'tmissing' }), (e) => e instanceof AutoEditError && e.code === 'task-missing' && e.exitCode === 2);
  await assert.rejects(() => projectContext(root, { target: 'candidate:missing' }), (e) => e instanceof AutoEditError && e.exitCode === 2 && /target|invalid/.test(e.code));
  await assert.rejects(() => projectContext(root, { fields: 'bogus' }), (e) => e instanceof AutoEditError && e.code === 'invalid-arguments' && e.exitCode === 2 && /clipCount/.test(e.message));
});

/* ── materialContext ──────────────────────────────────────────────────────── */

test('materialContext validates its mutually exclusive entry modes and arguments', async (t) => {
  const { root } = await richProject(t);
  const call = (opts) => materialContext(root, opts);
  for (const opts of [
    {},
    { query: '   ' },
    { source: 'assets/take.mp4' },
    { range: [0, 2] },
    { source: 'assets/take.mp4', range: '10:14', query: 'door' },
    { timeline: [0, 2], query: 'door' },
  ]) {
    await assert.rejects(() => call(opts), (e) => e instanceof AutoEditError && e.code === 'invalid-query' && e.exitCode === 2, JSON.stringify(opts));
  }
  await assert.rejects(() => call({ timeline: '9:2' }), (e) => e instanceof AutoEditError && e.exitCode === 2 && /range/.test(e.code));
  await assert.rejects(() => call({ source: 'assets/take.mp4', range: 'bad' }), (e) => e instanceof AutoEditError && e.exitCode === 2 && /range/.test(e.code));
  await assert.rejects(() => call({ timeline: [0, 2], neighbors: -1 }), (e) => e instanceof AutoEditError && e.code === 'invalid-arguments' && e.exitCode === 2);
  await assert.rejects(() => call({ query: 'door', limit: 0 }), (e) => e instanceof AutoEditError && e.code === 'invalid-arguments' && e.exitCode === 2);
  await assert.rejects(() => call({ query: 'door', fields: 'nonsense' }), (e) => e instanceof AutoEditError && e.code === 'invalid-arguments' && e.exitCode === 2);
  await assert.rejects(() => call({ timeline: [0, 2], fields: 'transcript' }), (e) => e instanceof AutoEditError && e.code === 'invalid-arguments' && e.exitCode === 2);
});

test('materialContext source and timeline modes return usage, frames, captions and coverage', async (t) => {
  const { root } = await richProject(t);
  const before = await tree(root);

  const source = await materialContext(root, { source: 'assets/take.mp4', range: '12:16', neighbors: 1 });
  assert.equal(source.schema, 'openfilm.context/1');
  assert.equal(source.mode, 'source');
  assert.equal(source.view, 'material');
  assert.equal(source.status, 'ok');
  assert.equal(source.materials.length, 1);
  const material = source.materials[0];
  assert.equal(material.ref, 'assets/take.mp4');
  assert.deepEqual(material.sourceWindow, [12, 16]);
  assert.equal(material.explicit, true);
  assert.deepEqual(material.hitReason, ['source']);
  assert.equal(material.usage.complete, true);
  assert.deepEqual(material.usage.intersections.map((i) => i.clipId), ['door']);
  assert.equal(material.usage.coveredSec, 2);
  assert.deepEqual(material.usage.uncovered, [[14, 16]]);
  assert.equal(material.role, 'reference');
  assert.ok(Array.isArray(material.frames));
  assert.ok(material.neighborLines.length > 0, 'captions in the window are attached');
  assert.equal(source.query.axis, 'source');
  assert.deepEqual(source.query.sourceRange, [12, 16]);
  assert.equal(source.coverage.timeCoverage.axis, 'source');
  assert.equal(source.coverage.timeCoverage.complete, false, 'the usage does not cover the whole window');
  assert.equal(source.coverage.complete, false);
  assert.equal(source.coverage.negativeInference, false);
  assert.equal(source.nextActions.includes('widen-window'), true);

  const timeline = await materialContext(root, { timeline: '8:10', target: 'main' });
  assert.equal(timeline.mode, 'timeline');
  assert.equal(timeline.status, 'ok');
  assert.equal(timeline.materials.length, 1);
  const tm = timeline.materials[0];
  assert.equal(tm.ref, 'assets/take.mp4');
  assert.deepEqual(tm.timelineWindows, [[8, 10]]);
  assert.deepEqual(tm.sourceWindow, [10, 14]);
  assert.equal(tm.usage.coveredSec, 4);
  assert.equal(timeline.coverage.timeCoverage.axis, 'timeline');
  assert.equal(timeline.coverage.timeCoverage.complete, true);
  assert.deepEqual(timeline.query, { axis: 'timeline', range: [8, 10], neighbors: 0 });

  const still = await materialContext(root, { source: 'assets/still.png', range: [0, 1], fields: 'frames' });
  assert.equal(still.materials.length, 1);
  assert.equal(still.materials[0].ref, 'assets/still.png');

  assert.deepEqual(await tree(root), before, 'material reads write nothing');
});

test('materialContext query searches registered fields only, separates categories and keeps explicit refs first', async (t) => {
  const { root } = await richProject(t);
  const before = await tree(root);

  const door = await materialContext(root, { query: 'door', explicitRefs: ['assets/other.mp4'] });
  assert.equal(door.mode, 'query');
  assert.equal(door.status, 'ok');
  assert.equal(door.query.scope, 'registered-fields');
  assert.equal(door.coverage.negativeInference, false);
  assert.equal(door.coverage.scope, 'registered-fields');

  /* explicit reference comes first even without a text hit */
  assert.equal(door.materials[0].ref, 'assets/other.mp4');
  assert.equal(door.materials[0].explicit, true);
  assert.deepEqual(door.materials[0].hitReason, ['explicit']);
  assert.equal(door.materials[0].sourceWindow, null);

  const take = door.materials.find((m) => m.ref === 'assets/take.mp4');
  assert.ok(take, 'expected take material');
  const categories = new Set(take.hits.map((h) => h.category));
  assert.ok(categories.has('file-name'));
  assert.ok(categories.has('human-description'));
  assert.ok(categories.has('transcript'));
  assert.ok(categories.has('generation-prompt'));
  const transcriptHit = take.hits.find((h) => h.category === 'transcript');
  assert.match(transcriptHit.matchedText, /open the door now/);
  assert.deepEqual(transcriptHit.timecodes, [{ start: 10, end: 12 }]);
  assert.equal(transcriptHit.axis, 'source');
  const promptHit = take.hits.find((h) => h.category === 'generation-prompt');
  assert.match(promptHit.matchedText, /warm sunset doorway/);
  assert.equal(promptHit.model, 'seedance-1');
  assert.deepEqual(take.sourceWindow, [10, 12], 'source window is the hull of source-axis hit timecodes');
  assert.ok(take.hitReason.includes('file-name'), 'clip id and path are file-name hits');
  assert.deepEqual(take.hitReason, ['file-name', 'human-description', 'transcript', 'generation-prompt'].filter((c) => take.hitReason.includes(c)));

  /* a path-only hit returns a file candidate without inventing a window */
  const pathOnly = await materialContext(root, { query: 'other.mp4' });
  const other = pathOnly.materials.find((m) => m.ref === 'assets/other.mp4');
  assert.ok(other);
  assert.equal(other.sourceWindow, null);
  assert.deepEqual([...new Set(other.hits.map((h) => h.category))], ['file-name']);
  assert.deepEqual(other.frames, []);
  assert.equal(other.possibleActions.includes('read-window'), true);
  assert.equal(other.hits.every((h) => h.timecodes === undefined), true);

  /* model description hits carry frame timecodes */
  const rain = await materialContext(root, { query: 'rain' });
  assert.equal(rain.materials.length, 1);
  const modelHit = rain.materials[0].hits.find((h) => h.category === 'model-description');
  assert.ok(modelHit);
  assert.match(modelHit.matchedText, /rain on the window/);
  assert.deepEqual(modelHit.timecodes, [{ start: 5, end: 5 }]);

  /* categories can be restricted */
  const onlyTranscript = await materialContext(root, { query: 'door', fields: 'transcript' });
  const onlyTake = onlyTranscript.materials.find((m) => m.ref === 'assets/take.mp4');
  assert.ok(onlyTake);
  assert.deepEqual([...new Set(onlyTake.hits.map((h) => h.category))], ['transcript']);

  /* no match => widen-query, still no negative inference */
  const none = await materialContext(root, { query: 'zzzznotfound' });
  assert.equal(none.materials.length, 0);
  assert.equal(none.nextActions.includes('widen-query'), true);
  assert.equal(none.coverage.negativeInference, false);

  assert.deepEqual(await tree(root), before);
});

test('materialContext query pages with cursor, resets incompatible cursors and rejects stale ones', async (t) => {
  const { root } = await richProject(t);
  const full = await materialContext(root, { query: 'door', explicitRefs: ['assets/other.mp4'], limit: 10 });
  assert.equal(full.materials.length, 2);
  assert.equal(full.page.complete, true);
  assert.equal(full.page.total, 2);

  const first = await materialContext(root, { query: 'door', explicitRefs: ['assets/other.mp4'], limit: 1 });
  assert.equal(first.materials.length, 1);
  assert.equal(first.page.omitted, 1);
  assert.equal(first.page.complete, false);
  assert.ok(first.page.nextCursor);
  assert.equal(first.nextActions.includes('page-materials'), true);

  const second = await materialContext(root, { query: 'door', explicitRefs: ['assets/other.mp4'], limit: 1, cursor: first.page.nextCursor });
  assert.equal(second.materials.length, 1);
  assert.equal(second.materials[0].ref, first.materials[0].ref === 'assets/other.mp4' ? 'assets/take.mp4' : 'assets/other.mp4');
  assert.equal(second.page.complete, true);
  assert.equal(second.page.nextCursor, null);

  /* incompatible filter resets */
  const reset = await materialContext(root, { query: 'rain', limit: 1, cursor: first.page.nextCursor });
  assert.equal(reset.resetReason, 'filter-changed');
  assert.ok(reset.warnings.some((w) => w.code === 'cursor-reset' && w.resetReason === 'filter-changed'));

  /* changed data under a paging cursor is cursor-stale */
  await writeFile(join(root, 'film.html'), filmHtml({ ...FILM_VALUE, stage: { w: 640, h: 360 } }));
  await assert.rejects(
    () => materialContext(root, { query: 'door', explicitRefs: ['assets/other.mp4'], limit: 1, cursor: first.page.nextCursor }),
    (e) => e instanceof AutoEditError && e.code === 'cursor-stale' && e.exitCode === 3,
  );
});

test('materialContext re-reads once when the snapshot changed and reports snapshot-unstable', async (t) => {
  const { root } = await richProject(t);
  const base = await readSnapshot(root, {});
  let calls = 0;
  const result = await materialContext(root, {
    timeline: [8, 10],
    _readSnapshot: async () => {
      calls += 1;
      return { ...base, snapshotId: `snap-${calls}`, filmHash: `${'0'.repeat(63)}${calls}` };
    },
  });
  assert.equal(calls, 3);
  assert.equal(result.status, 'partial');
  assert.ok(result.warnings.some((w) => w.code === 'snapshot-unstable'));
  assert.equal(result.nextActions.includes('retry-context'), true);
  assert.equal(result.materials.length, 1);
});

test('material query: Chinese names and descriptions hit; zero hits vs unsupported fields and unreadable indexes are distinguished (44-file Wingman fixture)', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'openfilm-context-wingman-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entries = Array.from({ length: 44 }, (_, i) => ({
    id: `e${i}`,
    path: i === 0 ? 'assets/library/01_takeoff/起飞甲板.mp4' : `assets/library/01_takeoff/shot-${String(i).padStart(2, '0')}.mp4`,
    kind: 'video',
    role: i === 0 ? '甲板待发' : '画面',
    beat: i === 0 ? '起飞' : '飞行',
    note: i === 0 ? '航母甲板晨光' : '普通素材描述',
    ...(i === 0 ? { internalMemo: '只存在于未注册字段的暗号' } : {}),
  }));
  await writeFiles(root, {
    'film.html': filmHtml({ stage: { w: 320, h: 180 }, tracks: [] }),
    'assets/library.json': JSON.stringify({ schema: 'openfilm.library/1', entries }),
  });

  // Chinese filename hits through the registered file-name category (library.path).
  const byName = await materialContext(root, { query: '起飞甲板' });
  assert.equal(byName.status, 'ok');
  assert.equal(byName.materials.length, 1);
  assert.equal(byName.materials[0].ref, 'assets/library/01_takeoff/起飞甲板.mp4');
  assert.ok(byName.materials[0].hits.some((h) => h.category === 'file-name' && h.field === 'library.path' && /起飞甲板/.test(h.matchedText)));
  assert.equal(byName.query.totalFiles, 44);
  assert.deepEqual(byName.query.categories, ['file-name', 'human-description', 'transcript', 'generation-prompt', 'model-description']);
  assert.ok(byName.query.searchableFields > 0);
  assert.equal(byName.query.zeroHits, false);
  assert.equal(byName.query.indexStatus, 'ok');
  assert.equal(byName.query.indexComplete, true);
  assert.equal(byName.query.skipped.some((s) => s.reason === 'unsupported-field' && s.field === 'assets/library.json.internalMemo'), true);

  // Chinese human description hits through Wingman's registered note/role/beat keys.
  const byNote = await materialContext(root, { query: '晨光' });
  assert.equal(byNote.materials.length, 1);
  assert.ok(byNote.materials[0].hits.some((h) => h.category === 'human-description' && h.field === 'library.note'));
  const byRole = await materialContext(root, { query: '甲板待发' });
  assert.ok(byRole.materials[0].hits.some((h) => h.category === 'human-description' && h.field === 'library.role'));

  // Chinese text only in an unsupported field does not match; the skip is explicit with a reason.
  const hidden = await materialContext(root, { query: '暗号' });
  assert.equal(hidden.status, 'ok');
  assert.equal(hidden.materials.length, 0);
  assert.equal(hidden.query.zeroHits, true);
  assert.equal(hidden.query.indexStatus, 'ok');
  assert.equal(hidden.query.totalFiles, 44);
  assert.ok(hidden.query.skipped.length >= 1);
  assert.deepEqual(
    hidden.query.skipped.find((s) => s.field === 'assets/library.json.internalMemo'),
    { source: 'assets/library.json', ref: 'assets/library/01_takeoff/起飞甲板.mp4', field: 'assets/library.json.internalMemo', reason: 'unsupported-field' },
  );
  assert.equal(hidden.coverage.complete, false, 'zero hits never claim full coverage');
  assert.equal(hidden.coverage.negativeInference, false);
  assert.ok(hidden.nextActions.includes('widen-query'));

  // A plain zero-hit query still reports searched categories, registered and searchable counts and skip reasons.
  const none = await materialContext(root, { query: '没有这个词' });
  assert.equal(none.status, 'ok');
  assert.equal(none.materials.length, 0);
  assert.equal(none.query.zeroHits, true);
  assert.equal(none.query.totalFiles, 44);
  assert.equal(none.query.searchableFields, hidden.query.searchableFields);
  assert.equal(none.query.indexStatus, 'ok');
  assert.ok(none.query.skipped.some((s) => s.reason === 'unsupported-field'));

  // Restricting fields narrows the reported categories but keeps the same diagnostics shape.
  const onlyName = await materialContext(root, { query: '晨光', fields: 'file-name' });
  assert.equal(onlyName.materials.length, 0);
  assert.deepEqual(onlyName.query.categories, ['file-name']);
  assert.equal(onlyName.query.zeroHits, true);
  assert.ok(onlyName.query.skipped.some((s) => s.reason === 'unsupported-field' && s.field === 'assets/library.json.internalMemo'));

  assert.equal(byName.coverage.searchableFields, byName.query.searchableFields);
  assert.equal(byName.coverage.indexStatus, 'ok');
});

test('material query: an unreadable index is partial and distinguishable from a clean zero-hit search', async (t) => {
  const { root } = await richProject(t);
  const corrupt = `.film/analysis/${TAKE_SHA}/look/desc.v1.json`;
  await writeFile(join(root, corrupt), '{not json');

  // Existing hits are still returned, but the search reports that part of the index was unreadable.
  const hit = await materialContext(root, { query: 'door' });
  assert.equal(hit.status, 'partial');
  assert.equal(hit.query.indexStatus, 'partial');
  assert.equal(hit.query.indexComplete, false);
  assert.ok(hit.query.skipped.some((s) => s.reason === 'unreadable-analysis' && s.field === corrupt));
  assert.ok(hit.coverage.limitations.some((l) => l.includes('unreadable')));
  assert.ok(hit.materials.some((m) => m.ref === 'assets/take.mp4'));

  // Zero hits on a broken index is not the same as a clean zero-hit search.
  const zero = await materialContext(root, { query: 'zzzznotfound' });
  assert.equal(zero.status, 'partial');
  assert.equal(zero.query.zeroHits, true);
  assert.equal(zero.query.indexStatus, 'partial');
  assert.ok(zero.query.skipped.some((s) => s.reason === 'unreadable-analysis'));
  assert.ok(zero.nextActions.includes('retry-context'));
});


/* ── T16 context contracts ────────────────────────────────────────────────── */

test('projectContext since returns an empty change report with source none/human and no unknown lines', async (t) => {
  const { root, taskId } = await richProject(t, { withTask: true });
  const first = await projectContext(root, { taskId });

  const same = await projectContext(root, { taskId, since: first.cursor });
  assert.ok(same.changes, 'same-snapshot since keeps a change report object');
  assert.deepEqual(same.changes.items, []);
  assert.equal(same.changes.source, 'none');
  assert.equal(same.changes.keptNote, null);
  assert.equal(same.changes.from.filmHash, same.changes.to.filmHash);
  assert.equal(same.summary.includes('[unknown]'), false);
  assert.equal(same.summary.includes('change:'), false);

  const human = await projectContext(root, { taskId, since: first.cursor, keptNote: 'kept the opening shot' });
  assert.deepEqual(human.changes.items, []);
  assert.equal(human.changes.source, 'human');
  assert.equal(human.changes.keptNote, 'kept the opening shot');
  assert.ok(human.summary.includes('human-note: kept the opening shot'));
  assert.equal(human.summary.includes('[unknown]'), false);
  assert.equal(human.summary.includes('change:'), false);

  /* filterHash covers fields and selection: both reset an otherwise compatible since cursor */
  const fieldsReset = await projectContext(root, { taskId, since: first.cursor, fields: 'clipCount,tracks' });
  assert.equal(fieldsReset.resetReason, 'filter-changed');
  assert.equal(fieldsReset.changes ?? null, null);
  assert.ok(fieldsReset.warnings.some((w) => w.code === 'cursor-reset' && w.resetReason === 'filter-changed'));

  const { root: r2 } = await richProject(t);
  const base = await projectContext(r2);
  const selectionReset = await projectContext(r2, { since: base.cursor, selection: { axis: 'timeline', range: [0, 10] } });
  assert.equal(selectionReset.resetReason, 'filter-changed');
  assert.equal(selectionReset.changes ?? null, null);

  /* canonical field order does not change filterHash */
  const orderedA = await projectContext(r2, { fields: 'clipCount,changes' });
  const orderedB = await projectContext(r2, { fields: 'changes,clipCount', since: orderedA.cursor });
  assert.equal(orderedB.resetReason, undefined);
  assert.ok(orderedB.changes && Array.isArray(orderedB.changes.items));
});

test('projectContext reports UTF-8 byte budgets and resumable or non-resumable truncation', async (t) => {
  const { root, taskId } = await richProject(t, { withTask: true });
  const result = await projectContext(root, { taskId, budget: 1200 });
  assert.deepEqual(result.budget, { bytes: 1200, unit: 'utf8-bytes', used: result.bytes });
  assert.equal(result.budgetUnit, 'utf8-bytes');
  assert.ok(result.bytes <= 1200);
  assert.equal(result.bytes, Buffer.byteLength(result.summary, 'utf8'));

  const formatted = formatContext({ task: { taskId: 't1', goal: 'g' } }, { budget: 200 });
  assert.deepEqual(formatted.budget, { bytes: 200, unit: 'utf8-bytes', used: formatted.bytes });
  assert.equal(formatted.budgetUnit, 'utf8-bytes');

  const { root: r2 } = await richProject(t);
  let firstBudget = null;
  let first = null;
  for (const budget of [250, 300, 350, 400, 450, 500, 600, 700, 800, 900, 1000, 1200]) {
    const attempt = await projectContext(r2, { selection: { axis: 'timeline', range: [0, 10] }, budget });
    if (attempt.materials.length === 1 && attempt.page.nextCursor && attempt.resumable) {
      first = attempt;
      firstBudget = budget;
      break;
    }
  }
  assert.ok(first, 'expected a budget that includes one material and offers a next cursor');
  assert.equal(first.truncated, true);
  assert.equal(first.resumable, true);
  assert.equal(first.page.resumable, true);
  assert.equal(first.page.complete, false);
  assert.ok(first.page.omitted >= 1);
  assert.ok(first.nextActions.includes('page-context'));

  const refs = [];
  const offsets = [];
  let current = first;
  for (let i = 0; i < 8; i += 1) {
    offsets.push(current.page.offset);
    refs.push(...current.materials.map((m) => m.ref));
    if (!current.page.nextCursor) break;
    current = await projectContext(r2, { selection: { axis: 'timeline', range: [0, 10] }, budget: firstBudget, cursor: current.page.nextCursor });
  }
  assert.deepEqual(refs.sort(), ['assets/other.mp4', 'assets/take.mp4']);
  assert.equal(offsets[0], 0);
  assert.ok(offsets.length >= 2 && offsets[1] > offsets[0], `offsets advance: ${offsets}`);
  assert.equal(current.page.complete, true);
  assert.equal(current.page.resumable, false);
  assert.equal(current.resumable, false);

  /* a single material larger than the budget cannot resume and offers the recovery action */
  const tiny = await projectContext(r2, { selection: { axis: 'timeline', range: [0, 10] }, budget: 120 });
  assert.equal(tiny.materials.length, 0);
  assert.equal(tiny.truncated, true);
  assert.equal(tiny.resumable, false);
  assert.equal(tiny.page.resumable, false);
  assert.equal(tiny.page.nextCursor, null);
  assert.equal(tiny.page.complete, false);
  assert.ok(tiny.page.omitted > 0);
  assert.ok(tiny.nextActions.includes('reduce-fields-or-raise-budget'), `nextActions: ${tiny.nextActions}`);
  assert.ok(tiny.bytes <= 120);
});

test('projectContext validates --fields per resource and returns only the requested projection', async (t) => {
  const { root, taskId } = await richProject(t, { withTask: true });
  assert.ok(FIELDS.project.includes('clipCount') && FIELDS.project.includes('tracks'));
  assert.ok(FIELDS.material.includes('provenance'));
  assert.deepEqual(projectProjection({ a: 1, b: 2, c: 3 }, ['c', 'a', 'missing']), { c: 3, a: 1 });

  const projected = await projectContext(root, { fields: 'clipCount,tracks' });
  assert.equal(projected.clipCount, 2);
  assert.ok(Array.isArray(projected.tracks) && projected.tracks.length === 1);
  assert.equal('project' in projected, false);
  assert.equal('inventory' in projected, false);
  assert.equal('clips' in projected, false);
  assert.equal('materials' in projected, false);
  assert.deepEqual(projected.queriedFields, ['clipCount', 'tracks']);
  const present = Object.keys(projected).filter((k) => FIELDS.project.includes(k)).sort();
  assert.deepEqual(present, projected.queriedFields);

  /* changes can be projected without losing it */
  const first = await projectContext(root, { taskId, fields: 'changes' });
  const taskFile = join(root, '.film', 'auto-edit', 'tasks', taskId, 'task.json');
  const task = JSON.parse(await readFile(taskFile, 'utf8'));
  task.goal = 'Projected goal';
  task.taskRev = Number(task.taskRev) + 1;
  await writeFile(taskFile, JSON.stringify(task));
  const delta = await projectContext(root, { taskId, fields: 'changes', since: first.cursor });
  assert.ok(delta.changes && delta.changes.items.some((i) => i.object === 'task' && i.fields.includes('goal')));
  assert.equal('project' in delta, false);
  assert.equal('inventory' in delta, false);

  await assert.rejects(
    () => projectContext(root, { fields: 'clipCount,bogus' }),
    (err) => err instanceof AutoEditError && err.code === 'invalid-arguments' && err.exitCode === 2
      && /clipCount/.test(err.message) && /changes/.test(err.message)
      && Array.isArray(err.data?.allowed) && err.data.allowed.includes('tracks'),
  );
});

test('materialContext projects FIELDS.material, unifies page metadata and honours budget resumability', async (t) => {
  const { root } = await richProject(t);
  const projected = await materialContext(root, { source: 'assets/take.mp4', range: [0, 2], fields: 'id,path,role' });
  assert.deepEqual(projected.queriedFields, ['id', 'path', 'role']);
  assert.equal(projected.materials.length, 1);
  assert.deepEqual(Object.keys(projected.materials[0]).sort(), ['id', 'path', 'role']);
  assert.equal(projected.materials[0].id, 'assets/take.mp4');
  assert.equal(projected.materials[0].path, 'assets/take.mp4');
  assert.equal(projected.materials[0].role, 'reference');

  const projectedQuery = await materialContext(root, { query: 'door', fields: 'id,path,transcript' });
  assert.deepEqual(projectedQuery.query.categories, ['transcript']);
  assert.deepEqual(projectedQuery.queriedFields, ['id', 'path']);
  for (const m of projectedQuery.materials) assert.deepEqual(Object.keys(m).sort(), ['id', 'path']);

  await assert.rejects(
    () => materialContext(root, { timeline: [0, 2], fields: 'id,nonsense' }),
    (err) => err instanceof AutoEditError && err.code === 'invalid-arguments' && err.exitCode === 2
      && /id, path/.test(err.message) && Array.isArray(err.data?.allowed),
  );

  const paged = await materialContext(root, { query: 'door', explicitRefs: ['assets/other.mp4'], limit: 1 });
  assert.deepEqual(
    Object.keys(paged.page).sort(),
    ['complete', 'limit', 'nextCursor', 'offset', 'omitted', 'resumable', 'total'],
  );
  assert.equal(paged.page.limit, 1);
  assert.equal(paged.page.offset, 0);
  assert.equal(paged.page.total, 2);
  assert.equal(paged.page.omitted, 1);
  assert.equal(paged.page.resumable, true);
  assert.equal(paged.resumable, true);
  assert.ok(paged.page.nextCursor);

  /* fields are part of filterHash: changing them resets an old paging cursor */
  const fieldsReset = await materialContext(root, { query: 'door', explicitRefs: ['assets/other.mp4'], limit: 1, fields: 'id,path', cursor: paged.page.nextCursor });
  assert.equal(fieldsReset.resetReason, 'filter-changed');
  assert.ok(fieldsReset.warnings.some((w) => w.code === 'cursor-reset' && w.resetReason === 'filter-changed'));

  /* budget truncation yields a resumable cursor that advances offset to complete */
  let first = null;
  let firstBudget = null;
  for (const budget of [80, 100, 120, 140, 160, 180, 200, 220, 250, 300, 350, 400, 500, 600, 800, 1000, 1500, 2000]) {
    const attempt = await materialContext(root, { query: 'door', explicitRefs: ['assets/other.mp4'], limit: 10, fields: 'id,path', budget });
    if (attempt.materials.length === 1 && attempt.page.nextCursor && attempt.resumable) {
      first = attempt;
      firstBudget = budget;
      break;
    }
  }
  assert.ok(first, 'expected a material budget that includes one item and offers a next cursor');
  assert.equal(first.truncated, true);
  assert.deepEqual(first.budget, { bytes: firstBudget, unit: 'utf8-bytes', used: first.bytes });
  assert.equal(first.budgetUnit, 'utf8-bytes');
  assert.equal(first.page.complete, false);
  assert.equal(first.page.offset, 0);

  const second = await materialContext(root, { query: 'door', explicitRefs: ['assets/other.mp4'], limit: 10, fields: 'id,path', budget: firstBudget, cursor: first.page.nextCursor });
  assert.equal(second.resetReason, undefined);
  assert.equal(second.page.offset, 1);
  assert.equal(second.page.complete, true, JSON.stringify({ page: second.page, mats: second.materials.map((m) => m.ref), truncated: second.truncated, resumable: second.resumable, nextActions: second.nextActions, budget: second.budget, bytes: second.bytes }));
  assert.equal(second.page.resumable, false);
  assert.deepEqual([...new Set([...first.materials, ...second.materials].map((m) => m.ref))].sort(), ['assets/other.mp4', 'assets/take.mp4']);

  /* a single material over budget cannot resume and asks to reduce fields or raise the budget */
  const tiny = await materialContext(root, { query: 'door', explicitRefs: ['assets/other.mp4'], limit: 10, budget: 80 });
  assert.equal(tiny.materials.length, 0);
  assert.equal(tiny.truncated, true);
  assert.equal(tiny.resumable, false);
  assert.equal(tiny.page.resumable, false);
  assert.equal(tiny.page.nextCursor, null);
  assert.equal(tiny.page.complete, false);
  assert.equal(tiny.page.omitted, 2);
  assert.ok(tiny.nextActions.includes('reduce-fields-or-raise-budget'), `nextActions: ${tiny.nextActions}`);
  assert.ok(tiny.bytes <= 80);
});

test('projectContext since reports clip volume/style changes and taskRev-only changes, and resets on deps changes', async (t) => {
  const { root, taskId } = await richProject(t, { withTask: true });
  const first = await projectContext(root, { taskId });

  /* a clip volume/style-only change must yield diff items instead of an empty report */
  const changed = structuredClone(FILM_VALUE);
  changed.tracks[0].clips[0].volume = 0.4;
  changed.tracks[0].clips[0].style = 'opacity: 0.5';
  await writeFile(join(root, 'film.html'), filmHtml(changed));
  const delta = await projectContext(root, { taskId, since: first.cursor });
  assert.ok(delta.changes, 'expected a change report for a clip volume/style edit');
  const clipItem = delta.changes.items.find((i) => i.object === 'clip:0:other');
  assert.ok(clipItem, `expected clip:0:other in ${JSON.stringify(delta.changes.items.map((i) => i.object))}`);
  assert.ok(clipItem.fields.includes('volume'), JSON.stringify(clipItem.fields));
  assert.ok(clipItem.fields.includes('style'), JSON.stringify(clipItem.fields));
  assert.notEqual(clipItem.old.volume, 0.4);
  assert.equal(clipItem.new.volume, 0.4);

  /* a taskRev-only change yields a task item */
  const second = await projectContext(root, { taskId });
  const taskFile = join(root, '.film', 'auto-edit', 'tasks', taskId, 'task.json');
  const task = JSON.parse(await readFile(taskFile, 'utf8'));
  const oldRev = task.taskRev;
  task.taskRev = Number(task.taskRev) + 1;
  await writeFile(taskFile, JSON.stringify(task));
  const taskDelta = await projectContext(root, { taskId, since: second.cursor });
  assert.ok(taskDelta.changes, 'expected a change report for a taskRev-only edit');
  const taskItem = taskDelta.changes.items.find((i) => i.object === 'task');
  assert.ok(taskItem, JSON.stringify(taskDelta.changes.items));
  assert.deepEqual(taskItem.fields, ['taskRev']);
  assert.equal(taskItem.old.taskRev, oldRev);
  assert.equal(taskItem.new.taskRev, Number(oldRev) + 1);

  /* a depsHash or snapshotId change with an unchanged film resets with deps-changed instead of an empty diff */
  const third = await projectContext(root, { taskId });
  const dec = decodeCursor(third.cursor);
  assert.ok(dec && typeof dec === 'object');
  const depsReset = await projectContext(root, { taskId, since: encodeCursor({ ...dec, depsHash: 'changed-deps-hash' }) });
  assert.equal(depsReset.changes, null);
  assert.equal(depsReset.resetReason, 'deps-changed');
  assert.ok(depsReset.warnings.some((w) => w.code === 'cursor-reset' && w.resetReason === 'deps-changed'));
  const snapReset = await projectContext(root, { taskId, since: encodeCursor({ ...dec, snapshotId: 'other-snapshot' }) });
  assert.equal(snapReset.changes, null);
  assert.equal(snapReset.resetReason, 'deps-changed');
});
