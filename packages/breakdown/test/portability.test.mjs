// Portability: the same capabilities run against synthetic providers, with a
// memory store, a directory store, a swapped store, and an added capability.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createBreakdown,
  createMemoryStore,
  createDirectoryStore,
  createSyntheticFrameProvider,
  createSyntheticAudioProvider,
  syntheticSource,
  clickChannels,
  parseMaterialCard,
} from '../src/index.mjs';
import { makeRecord } from '../src/caps/record.mjs';

const SR = 8000;

function providers() {
  return {
    frame: createSyntheticFrameProvider({ width: 48, height: 27, frames: 8 }),
    audio: createSyntheticAudioProvider({
      sr: SR,
      seconds: 4,
      ch: 1,
      build: () => clickChannels({ seconds: 4, sr: SR, bpm: 120 }),
    }),
  };
}

const colorSource = syntheticSource({ id: 'portable-color', duration: 4 });
const audioSource = syntheticSource({ id: 'portable-audio', duration: 4 });

test('one card per kind from synthetic providers, with honest coverage', async () => {
  const b = createBreakdown({ providers: providers() });
  const { cards, skipped, costMs } = await b.materialize(colorSource);
  assert.equal(cards.length, 2);
  assert.equal(skipped.length, 0);
  assert.ok(costMs >= 0);

  const color = cards.find((c) => c.kind === 'color');
  const audio = cards.find((c) => c.kind === 'audio');
  assert.deepEqual(color.coverage.ran, ['shots', 'stats', 'palette', 'anchor']);
  assert.deepEqual(audio.coverage.ran, [
    'probeAudio',
    'loudness',
    'silence',
    'stereo',
    'hpss',
    'onset',
    'tempo',
    'music_activity',
  ]);
  for (const card of cards) assert.equal(parseMaterialCard(card).schema, 'material-card/0');
  assert.ok(audio.signature.tempo > 110 && audio.signature.tempo < 130, `tempo ${audio.signature.tempo}`);
  assert.ok(audio.signature.onsetCount >= 6);
});

test('materialize is idempotent: the second pass reads the store', async () => {
  const store = createMemoryStore();
  const b = createBreakdown({ providers: providers(), store });
  const first = await b.materialize(colorSource, { kind: 'color' });
  const before = await store.list();
  const second = await b.materialize(colorSource, { kind: 'color' });
  const after = await store.list();
  assert.equal(after.length, before.length);
  assert.deepEqual(after[0].records, before[0].records);
  assert.deepEqual(second.cards[0].signature, first.cards[0].signature);
  assert.deepEqual(second.cards[0].coverage, first.cards[0].coverage);
  assert.equal((await store.versions([...store.snapshot().sets][0].key)).length, 1);
});

test('swapping the store does not change the result', async () => {
  const p = providers();
  const a = createBreakdown({ providers: p, store: createMemoryStore() });
  const b = createBreakdown({ providers: p, store: createMemoryStore() });
  const ca = (await a.materialize(colorSource, { kind: 'color' })).cards[0];
  const cb = (await b.materialize(colorSource, { kind: 'color' })).cards[0];
  assert.deepEqual(cb.signature, ca.signature);
  assert.deepEqual(cb.labels, ca.labels);
  assert.deepEqual(cb.runs, ca.runs);
});

test('a new S capability needs only registration, not core changes', async () => {
  const store = createMemoryStore();
  const b = createBreakdown({ providers: providers(), store });
  b.register({
    id: 'hueShare',
    version: 1,
    inputs: ['frame'],
    outputs: ['hue-share'],
    cost: 'S',
    confidenceCap: 'exact',
    failureModes: [],
    deps: [],
    async run(ctx) {
      const frames = await ctx.sampleFrames();
      return [makeRecord(ctx, { cap: { id: 'hueShare', version: 1 }, confidence: 'exact', m: { frames: frames.length } })];
    },
  });
  const { cards, skipped } = await b.materialize(colorSource, { kind: 'color', caps: ['stats', 'hueShare'] });
  assert.equal(skipped.length, 0);
  assert.deepEqual(cards[0].coverage.ran, ['stats', 'hueShare']);
  const sets = await store.list({ cap: 'hueShare' });
  assert.equal(sets.length, 1);
});

test('budget refusal is recorded as skipped, never silently dropped', async () => {
  const b = createBreakdown({
    providers: providers(),
    store: createMemoryStore(),
    budget: {
      level: 'S',
      allows: () => false,
      elapsed: () => 0,
      exceeded: () => true,
    },
  });
  const { cards, skipped } = await b.materialize(colorSource, { kind: 'color' });
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].coverage.ran, []);
  assert.deepEqual(cards[0].coverage.skipped, ['shots', 'stats', 'palette', 'anchor']);
  assert.equal(cards[0].coverage.reasons.stats, 'budget');
  assert.ok(skipped.every((s) => s.endsWith(':budget')));
});

test('a directory store persists cards across engine instances', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'breakdown-'));
  try {
    const first = createBreakdown({ providers: providers(), store: createDirectoryStore({ dir }) });
    const written = (await first.materialize(audioSource, { kind: 'audio' })).cards[0];
    const second = createBreakdown({ providers: providers(), store: createDirectoryStore({ dir }) });
    const read = await second.card(audioSource, { kind: 'audio' });
    assert.deepEqual(read.signature, written.signature);
    assert.deepEqual(read.coverage, written.coverage);

    const sets = await second.store.list({ cap: 'tempo' });
    assert.equal(sets.length, 1);
    assert.equal(sets[0].records[0].cap, 'tempo');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a fully cached pass keeps the stored card and its cold cost', async () => {
  const base = createMemoryStore();
  let puts = 0;
  const store = {
    ...base,
    async putCard(key, card) {
      puts += 1;
      return base.putCard(key, card);
    },
  };
  const b = createBreakdown({ providers: providers(), store });
  const first = (await b.materialize(audioSource, { kind: 'audio' })).cards[0];
  await b.materialize(audioSource, { kind: 'audio' });
  assert.equal(puts, 1, 'the warm pass must not rewrite the card');
  const stored = await store.getCard(`${audioSource.sha256}:audio`);
  assert.equal(stored.costMs, first.costMs);
});

test('missing providers yield skipped reasons instead of fabricated cards', async () => {
  const b = createBreakdown({ providers: {} });
  const { cards, skipped } = await b.materialize(colorSource);
  assert.equal(cards.length, 0);
  assert.ok(skipped.some((s) => s.endsWith(':no-provider')));
});
