// Host seams: a default card must carry the anchor (warmth), a cache decision
// must be observable, capability metadata must explain failures, and a probe
// must persist evidence under the same key the card path reads.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cacheKey,
  createBreakdown,
  createMemoryStore,
  createSyntheticAudioProvider,
  createSyntheticFrameProvider,
  inputFingerprint,
  paramsHash,
  syntheticSource,
} from '../src/index.mjs';

function engine(store = createMemoryStore()) {
  return createBreakdown({
    providers: {
      frame: createSyntheticFrameProvider({ width: 48, height: 27, frames: 8 }),
      audio: createSyntheticAudioProvider({ seconds: 4 }),
    },
    store,
  });
}

const source = syntheticSource({ id: 'seam-a', duration: 4 });

test('the default color card carries the anchor, so cast and warmth exist', async () => {
  const { cards } = await engine().materialize(source, { kind: 'color' });
  const card = cards[0];
  assert.ok(card.coverage.ran.includes('anchor'), card.coverage.ran.join(','));
  assert.ok(card.labels.cast, 'labels.cast');
  assert.equal(card.labels.cast.wb.length, 3);
});

test('materialize says whether every produced card was a full cache hit', async () => {
  const store = createMemoryStore();
  const first = await engine(store).materialize(source, { kind: 'color' });
  assert.equal(first.cached, false);
  const second = await engine(store).materialize(source, { kind: 'color' });
  assert.equal(second.cached, true);
  assert.deepEqual(second.cards[0].signature, first.cards[0].signature);
  assert.deepEqual(second.cards[0].labels, first.cards[0].labels);
  assert.ok(second.cards[0].costMs <= first.cards[0].costMs, 'cache hit is not more expensive');
});

test('capability metadata includes failure modes', () => {
  const caps = engine().capabilities();
  const shots = caps.find((cap) => cap.id === 'shots');
  assert.deepEqual(shots.failureModes, ['no-scene-provider', 'flash-cut']);
  for (const cap of caps) assert.ok(Array.isArray(cap.failureModes), cap.id);
});

test('probe persists evidence that the card path then reads', async () => {
  const store = createMemoryStore();
  const bd = engine(store);
  const { cards } = await bd.materialize(source, { kind: 'color' });
  const cold = cards[0];

  const probed = await bd.probe('stats', { source });
  assert.equal(probed.id, 'stats');
  assert.ok(probed.records.length > 0);
  assert.ok(probed.costMs >= 0);

  const again = await bd.materialize(source, { kind: 'color', caps: ['stats'] });
  assert.equal(again.cached, true, 'probe wrote the card-path cache key');

  const stored = await bd.card(source);
  assert.equal(stored.costMs, cold.costMs, 'a probe does not rewrite the stored card');
});

test('each probe adds an evidence version instead of replacing it', async () => {
  const store = createMemoryStore();
  const bd = engine(store);
  const key = cacheKey({
    source: source.sha256,
    cap: 'shots',
    paramsHash: paramsHash('shots', 1, {}),
    fingerprint: inputFingerprint({ target: { type: 'clip' }, tech: source.tech, duration: source.duration }),
  });
  await bd.probe('shots', { source });
  assert.deepEqual(await store.versions(key), [1]);
  await bd.probe('shots', { source });
  assert.deepEqual(await store.versions(key), [1, 2]);
  const latest = await store.get(key);
  assert.equal(latest.records[0].cap, 'shots');
});

test('probe rejects an unknown capability', async () => {
  await assert.rejects(() => engine().probe('nope', { source }), /unknown capability/);
});
