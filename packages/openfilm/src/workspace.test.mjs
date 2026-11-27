import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withAnalysisLock } from './breakdown-host.mjs';
import { filmHtml } from './film-doc.mjs';
import {
  openWorkspace,
  projectReport,
  projectUsage,
  readWorkspace,
  WORKSPACE_SCHEMA,
  WORKSPACE_VERSION,
  workspaceFile,
} from './workspace.mjs';

/** A project with no .film yet: the case a person meets on the first open. */
async function bareProject(t) {
  const root = await mkdtemp(join(tmpdir(), 'of-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** A project that has been opened before, without a breakdown workspace. */
async function openedProject(t) {
  const root = await bareProject(t);
  await mkdir(join(root, '.film'), { recursive: true });
  await writeFile(join(root, '.film', 'opened'), '');
  await writeFile(join(root, 'film.html'), filmHtml({ stage: { w: 320, h: 180 }, tracks: [] }));
  return root;
}

const twoMedia = [
  { path: 'assets/a.mp4', kind: 'video', size: 10, mtime: 100 },
  { path: 'assets/b.wav', kind: 'audio', size: 20, mtime: 200 },
];

/** The host `open` needs: a project and its media; analysis itself is never reached. */
const hostOf = (root, media = twoMedia) => ({
  project: root,
  media: async () => media,
  cardsOf: async () => { throw new Error('open must never analyze'); },
  probe: async () => { throw new Error('open must never probe'); },
});

const until = async (check, ms = 2000) => {
  const end = Date.now() + ms;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() > end) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
};

test('open makes the manifest under .film/analysis and writes nothing else', async (t) => {
  const root = await bareProject(t);
  const result = await openWorkspace(hostOf(root));

  assert.equal(result.created, true);
  assert.equal(result.workspace.schema, WORKSPACE_SCHEMA);
  assert.equal(result.workspace.version, WORKSPACE_VERSION);
  assert.match(result.workspace.createdAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(typeof result.workspace.openfilm, 'string');
  assert.equal(result.workspace.promptedAt, undefined, 'a CLI open is not a shown dialog');

  assert.deepEqual(await readdir(join(root, '.film', 'analysis')), ['workspace.json'], 'no lock, no evidence, no cards');
  assert.deepEqual(await readdir(join(root, '.film')), ['analysis'], 'open does not make a cards index');
  assert.deepEqual(result.coverage, { analyzed: 0, total: 2, unanalyzedUsed: 0 });
  assert.deepEqual(result.counts, { none: 2, running: 0, partial: 0, done: 0, stale: 0, failed: 0 });
  assert.equal(result.index.state, 'idle');
});

test('a project opened before breakdown is still a first open', async (t) => {
  const root = await openedProject(t);
  const result = await openWorkspace(hostOf(root));
  assert.equal(result.created, true, '.film/opened says nothing about the breakdown workspace');
  assert.equal((await readWorkspace(root)).state, 'ok');
});

test('the second open keeps what the first wrote, including a prompt', async (t) => {
  const root = await bareProject(t);
  const first = await openWorkspace(hostOf(root));
  const file = workspaceFile(root);
  const stored = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...stored, promptedAt: '2026-11-25T12:00:00.000Z' }, null, 2));

  const second = await openWorkspace(hostOf(root));
  assert.equal(second.created, false);
  assert.equal(second.workspace.createdAt, first.workspace.createdAt);
  assert.equal(second.workspace.promptedAt, '2026-11-25T12:00:00.000Z');
});

test('a corrupt manifest is rewritten and reported', async (t) => {
  const root = await bareProject(t);
  const file = workspaceFile(root);
  await mkdir(join(root, '.film', 'analysis'), { recursive: true });
  await writeFile(file, '{ not json');

  const result = await openWorkspace(hostOf(root));
  assert.equal(result.created, true);
  assert.deepEqual(result.warnings, ['workspace-corrupt']);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).schema, WORKSPACE_SCHEMA);
});

test('a manifest from a newer version is left exactly as it is', async (t) => {
  const root = await bareProject(t);
  const file = workspaceFile(root);
  await mkdir(join(root, '.film', 'analysis'), { recursive: true });
  const future = JSON.stringify({
    schema: WORKSPACE_SCHEMA, version: WORKSPACE_VERSION + 1, createdAt: '2030-01-01T00:00:00.000Z',
    openfilm: '9.9.9', keep: 'this',
  }, null, 2);
  await writeFile(file, future);

  const result = await openWorkspace(hostOf(root));
  assert.equal(result.created, false);
  assert.deepEqual(result.warnings, ['workspace-newer']);
  assert.equal(await readFile(file, 'utf8'), future, 'an older openfilm does not overwrite a newer workspace');
});

test('two opens at once leave one readable manifest', async (t) => {
  const root = await bareProject(t);
  await Promise.all([openWorkspace(hostOf(root)), openWorkspace(hostOf(root))]);
  const read = await readWorkspace(root);
  assert.equal(read.state, 'ok');
  assert.equal(read.workspace.schema, WORKSPACE_SCHEMA);
});

test('the report counts what status counts, from the same index and film', async (t) => {
  const root = await openedProject(t);
  await writeFile(join(root, 'film.html'), filmHtml({
    stage: { w: 320, h: 180 },
    tracks: [{ clips: [{ src: 'assets/a.mp4' }, { src: 'assets/b.wav' }] }],
  }));
  await writeFile(join(root, '.film', 'cards.json'), JSON.stringify({
    schema: 'cards-index/0',
    version: 1,
    index: { state: 'paused', done: 1, total: 3, by: 'cli' },
    media: {
      'assets/a.mp4': { state: 'done', size: 10, mtime: 100 },
      'assets/b.wav': { state: 'done', size: 20, mtime: 999 },
    },
  }));
  const media = [...twoMedia, { path: 'assets/c.mp4', kind: 'video', size: 30, mtime: 300 }];

  const report = await projectReport({ project: root, media: async () => media });
  assert.deepEqual(report.coverage, { analyzed: 1, total: 3, unanalyzedUsed: 1 });
  assert.deepEqual(report.counts, { none: 1, running: 0, partial: 0, done: 1, stale: 1, failed: 0 });
  assert.deepEqual(report.unanalyzedUsed, ['assets/b.wav']);
  assert.equal(report.index.state, 'paused');
  assert.equal(report.used.clips, 2);
  assert.deepEqual(report.warnings, []);
});

test('usage counts a clip at its #t= range, and a whole clip at the file length', async (t) => {
  const root = await openedProject(t);
  await writeFile(join(root, 'film.html'), filmHtml({
    stage: { w: 320, h: 180 },
    tracks: [{
      clips: [
        { src: 'assets/a.mp4', time: [3.2, 6.8] },
        { src: 'assets/a.mp4' },
        { src: 'assets/c.mp4' },
      ],
    }],
  }));
  await writeFile(join(root, '.film', 'cards.json'), JSON.stringify({
    schema: 'cards-index/0',
    version: 1,
    media: { 'assets/a.mp4': { duration: 12.5, state: 'done' } },
  }));

  const usage = projectUsage(root);
  assert.deepEqual(usage.clips.map((clip) => clip.t0 ?? null), [3.2, 0, 0]);
  assert.deepEqual(usage.clips.map((clip) => clip.t1 ?? null), [6.8, 12.5, null]);
  assert.equal(usage.byRange.get('assets/a.mp4#3200-6800'), 1);
  assert.equal(usage.byRange.get('assets/a.mp4#0-12500'), 1);
  assert.equal(usage.byRange.get('assets/c.mp4#full'), 1, 'a length the cards do not know is full');
  assert.equal(usage.byPath.get('assets/a.mp4'), 2, 'byPath counts the file, wherever the parts were cut');
  assert.equal(usage.byRange.get('assets/c.mp4#0-full'), undefined);
});

test('a running analysis does not hold the workspace open', async (t) => {
  const root = await bareProject(t);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const writer = withAnalysisLock(root, async () => { await held; });
  await until(() => stat(join(root, '.film', 'analysis', '.lock')));

  const result = await openWorkspace(hostOf(root));
  assert.equal(result.created, true, 'open does not wait for the lock and does not take it');
  release();
  await writer;
});
