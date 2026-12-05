import { test } from 'node:test';
import assert from 'node:assert/strict';
import { modelCard } from './model-cards.ts';

test('a model card reads the picture, sound and text a model takes or makes', () => {
  const card = modelCard({
    io: { inputs: ['text', 'image'], outputs: ['video'] },
    cost: { kind: 'metered' },
    privacy: 'cloud',
  });
  assert.deepEqual(card?.badges, ['text', 'image', 'video']);
  assert.equal(card?.cost, 'metered');
  assert.equal(card?.privacy, 'cloud');
});

test('tools and a long context are badges too, and the order is fixed', () => {
  const card = modelCard({
    io: { inputs: ['text'], outputs: ['text', 'audio'] },
    features: { tools: true },
    limits: { maxContext: 1_000_000 },
    cost: { kind: 'free' },
    privacy: 'local',
  });
  assert.deepEqual(card?.badges, ['text', 'audio', 'tools', 'context']);
  assert.equal(card?.cost, 'free');
  assert.equal(card?.privacy, 'local');
});

test('a model that says nothing gets no card, and an unknown word is not a badge', () => {
  assert.equal(modelCard(null), null);
  assert.equal(modelCard({}), null);
  assert.equal(modelCard({ io: { inputs: ['prompt'], outputs: ['thing'] } }), null);
  assert.deepEqual(modelCard({ io: { outputs: ['image'] } })?.badges, ['image']);
  assert.deepEqual(modelCard({ limits: { maxContext: 4_096 } })?.badges, []);
});

test('only a known cost or privacy is said; the rest stays unknown rather than guessed', () => {
  const odd = modelCard({ io: { outputs: ['image'] }, cost: { kind: 'cheap' }, privacy: 'somewhere' });
  assert.equal(odd?.cost, null);
  assert.equal(odd?.privacy, null);
  assert.equal(modelCard({ cost: { kind: 'unknown' } })?.cost, 'unknown');
  assert.equal(modelCard({ privacy: 'either' })?.privacy, 'either');
});
