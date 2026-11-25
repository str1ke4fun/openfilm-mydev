import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CARDS_SCHEMA, cardsFile, emptyCards, libraryCoverage, openCards, stateOf } from './cards-store.mjs';

async function project() {
  const root = await mkdtemp(join(tmpdir(), 'cards-store-'));
  await mkdir(join(root, '.film'), { recursive: true });
  return root;
}

test('a project without cards.json opens as an empty index', async () => {
  const root = await project();
  try {
    const cards = await openCards(root);
    assert.equal(cards.corrupt, false);
    assert.equal(cards.raw.schema, CARDS_SCHEMA);
    assert.deepEqual(cards.raw.media, {});
    assert.equal(cards.get('assets/a.mp4'), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('entries round-trip and merge without losing unknown fields', async () => {
  const root = await project();
  try {
    const first = await openCards(root);
    first.set('assets/a.mp4', { sha256: 'a'.repeat(64), state: 'done', color: { brightness: 46 }, mystery: 1 });
    await first.flush();

    const second = await openCards(root);
    assert.equal(second.get('assets/a.mp4')?.mystery, 1);
    second.set('assets/a.mp4', { state: 'partial', audio: { speechPct: null } });
    await second.flush();

    const raw = JSON.parse(await readFile(cardsFile(root), 'utf8'));
    assert.equal(raw.media['assets/a.mp4'].mystery, 1, 'unknown entry field kept');
    assert.equal(raw.media['assets/a.mp4'].state, 'partial');
    assert.equal(raw.media['assets/a.mp4'].color.brightness, 46, 'fields not written this time kept');
    assert.equal(raw.media['assets/a.mp4'].audio.speechPct, null);
    assert.equal(raw.summaryVersion, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('unknown top-level fields survive a write', async () => {
  const root = await project();
  try {
    await writeFile(cardsFile(root), JSON.stringify({ ...emptyCards(), future: { a: 1 }, media: {} }));
    const cards = await openCards(root);
    cards.patch({ index: { state: 'running', done: 1, total: 2 } });
    await cards.flush();
    const raw = JSON.parse(await readFile(cardsFile(root), 'utf8'));
    assert.deepEqual(raw.future, { a: 1 });
    assert.equal(raw.index.state, 'running');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a corrupt file reads as empty and is reported', async () => {
  const root = await project();
  try {
    await writeFile(cardsFile(root), '{ not json');
    const cards = await openCards(root);
    assert.equal(cards.corrupt, true);
    assert.deepEqual(cards.raw.media, {});
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('stateOf compares the file identity and keeps the stored state', () => {
  assert.equal(stateOf(undefined), 'none');
  assert.equal(stateOf({ state: 'done', size: 10, mtime: 100 }, { size: 10, mtime: 100 }), 'done');
  assert.equal(stateOf({ state: 'done', size: 10, mtime: 100 }, { size: 11, mtime: 100 }), 'stale');
  assert.equal(stateOf({ state: 'done', size: 10, mtime: 100 }, { size: 10, mtime: 101 }), 'stale');
  assert.equal(stateOf({ state: 'failed' }), 'failed');
  assert.equal(stateOf({ state: 'nonsense' }), 'none');
});

test('coverage counts video and sound, not pictures', () => {
  const index = {
    media: {
      'assets/a.mp4': { state: 'done', kind: 'video' },
      'assets/b.wav': { state: 'partial', kind: 'audio' },
      'assets/c.png': { state: 'done', kind: 'image' },
      'assets/old.mp4': { state: 'done', kind: 'video', size: 1, mtime: 1 },
    },
  };
  const media = [
    { path: 'assets/a.mp4', kind: 'video' },
    { path: 'assets/b.wav', kind: 'audio' },
    { path: 'assets/c.png', kind: 'image' },
    { path: 'assets/old.mp4', kind: 'video', size: 2, mtime: 1 },
    { path: 'assets/new.mp4', kind: 'video' },
  ];
  assert.deepEqual(libraryCoverage(index, media, ['assets/b.wav', 'assets/new.mp4', 'assets/a.mp4', 'assets/old.mp4']), {
    analyzed: 1,
    total: 4,
    unanalyzedUsed: 2,
  }, 'a used file whose card is stale is not analyzed now');
});
