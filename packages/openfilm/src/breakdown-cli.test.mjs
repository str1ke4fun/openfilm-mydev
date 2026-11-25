import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { breakdownCommand, ENVELOPE_SCHEMA } from './breakdown-cli.mjs';
import { filmHtml } from './film-doc.mjs';

async function project(t, { tracks = [], files = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'of-breakdown-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.film'), { recursive: true });
  for (const file of files) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), '');
  }
  await writeFile(join(root, 'film.html'), filmHtml({ stage: { w: 320, h: 180 }, tracks }));
  return root;
}

/** A host whose media listing is given, so the command can be tested without ffmpeg or the package. */
const hostOf = (media) => async ({ project }) => ({ project, media: async () => media });

async function cards(root, value) {
  await writeFile(join(root, '.film', 'cards.json'), JSON.stringify(value));
}

const usedTracks = [{ clips: [{ id: 'a', src: 'assets/a.mp4', at: 0 }, { id: 'b', src: 'assets/b.wav', at: 2 }] }];
const twoMedia = [
  { path: 'assets/a.mp4', kind: 'video', size: 10, mtime: 100 },
  { path: 'assets/b.wav', kind: 'audio', size: 20, mtime: 200 },
];

test('breakdown alone prints its help, and --help is a finished command', async () => {
  const none = await breakdownCommand([], { cwd: process.cwd() });
  assert.equal(none.code, 2);
  assert.match(none.lines.join('\n'), /openfilm breakdown status\|find\|card\|probe\|index/);
  assert.match(none.lines.join('\n'), /status\s+how much/);

  const help = await breakdownCommand(['status', '--help'], { cwd: process.cwd() });
  assert.equal(help.code, 0);
  assert.match(help.lines.join('\n'), /openfilm breakdown/);
});

test('an unknown command is a usage error that names it', async () => {
  const plain = await breakdownCommand(['nope'], { run: 'npx openfilm@latest' });
  assert.equal(plain.code, 2);
  assert.match((plain.stderr ?? []).join('\n'), /npx openfilm@latest breakdown: unknown command `nope`/);

  const json = await breakdownCommand(['nope', '--json'], {});
  assert.equal(json.code, 2);
  const value = JSON.parse(json.lines.join('\n'));
  assert.equal(value.ok, false);
  assert.equal(value.error.code, 'usage');
});

test('status counts the cards the project has, and the files the film uses without one', async (t) => {
  const root = await project(t, { tracks: usedTracks, files: ['assets/a.mp4', 'assets/b.wav'] });
  await cards(root, {
    schema: 'cards-index/0',
    version: 1,
    index: { state: 'paused', done: 1, total: 2, by: 'cli' },
    media: {
      'assets/a.mp4': { state: 'done', size: 10, mtime: 100, sha256: 'a'.repeat(64) },
      'assets/b.wav': { state: 'done', size: 20, mtime: 999 },
    },
  });
  const before = await readFile(join(root, '.film', 'cards.json'), 'utf8');

  const result = await breakdownCommand(['status', '--json'], { cwd: root, makeHost: hostOf(twoMedia) });
  assert.equal(result.code, 0);
  const value = JSON.parse(result.lines.join('\n'));
  assert.equal(value.schema, ENVELOPE_SCHEMA);
  assert.equal(value.ok, true);
  assert.equal(value.command, 'status');
  assert.equal(value.cached, true);
  assert.equal(value.project, root);
  assert.deepEqual(value.coverage, { analyzed: 1, total: 2, unanalyzedUsed: 1 });
  assert.deepEqual(value.counts, { none: 0, running: 0, partial: 0, done: 1, stale: 1, failed: 0 });
  assert.equal(value.index.state, 'paused');
  assert.deepEqual(value.unanalyzedUsed, ['assets/b.wav']);
  assert.deepEqual(value.warnings, []);
  assert.equal(value.next[0], 'openfilm breakdown card assets/b.wav --json');
  assert.equal(value.used.clips, 2);

  assert.equal(await readFile(join(root, '.film', 'cards.json'), 'utf8'), before, 'status reads, and writes nothing');
});

test('status says the same things in human lines', async (t) => {
  const root = await project(t, { tracks: usedTracks, files: ['assets/a.mp4', 'assets/b.wav'] });
  await cards(root, {
    schema: 'cards-index/0',
    version: 1,
    index: { state: 'idle', done: 0, total: 0 },
    media: { 'assets/a.mp4': { state: 'done', size: 10, mtime: 100 } },
  });
  const result = await breakdownCommand(['status'], { cwd: root, makeHost: hostOf(twoMedia) });
  assert.equal(result.code, 0);
  const text = result.lines.join('\n');
  assert.match(text, /cards {4}1\/2 analyzed · 0 stale · 0 failed · index idle/);
  assert.match(text, /used without a card {2}1/);
  assert.match(text, /assets\/b\.wav/);
  assert.match(text, /next {2}openfilm breakdown card assets\/b\.wav --json/);
});

test('a folder that is not a project is no-project, with the command that starts one', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'of-not-a-project-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const makeHost = async () => { throw new Error('a host must not be built'); };

  const result = await breakdownCommand(['status', '--json'], { cwd: root, makeHost });
  assert.equal(result.code, 2);
  const value = JSON.parse(result.lines.join('\n'));
  assert.equal(value.ok, false);
  assert.equal(value.error.code, 'no-project');
  assert.equal(value.next[0], `openfilm open ${root}`);

  const plain = await breakdownCommand(['status'], { cwd: root, makeHost });
  assert.equal(plain.code, 2);
  assert.match((plain.stderr ?? []).join('\n'), /is not in a project/);
  assert.match((plain.stderr ?? []).join('\n'), /next {2}openfilm open/);
});

test('a corrupt cards index reads as empty and says so', async (t) => {
  const root = await project(t, { tracks: usedTracks, files: ['assets/a.mp4', 'assets/b.wav'] });
  await writeFile(join(root, '.film', 'cards.json'), '{ not json');
  const result = await breakdownCommand(['status', '--json'], { cwd: root, makeHost: hostOf(twoMedia) });
  const value = JSON.parse(result.lines.join('\n'));
  assert.equal(value.ok, true);
  assert.deepEqual(value.warnings, ['cards-index-corrupt']);
  assert.deepEqual(value.coverage, { analyzed: 0, total: 2, unanalyzedUsed: 2 });
});

test('status takes no positional words', async (t) => {
  const root = await project(t, {});
  const result = await breakdownCommand(['status', 'extra'], { cwd: root });
  assert.equal(result.code, 2);
  assert.match((result.stderr ?? []).join('\n'), /does not take positional arguments/);
});
