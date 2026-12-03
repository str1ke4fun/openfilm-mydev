// Registry behaviour: validation, duplicates, topological order, cycles.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Registry } from '../src/registry.mjs';
import { createBreakdown, syntheticSource } from '../src/index.mjs';

/** @param {string} id @param {string[]} deps */
const cap = (id, deps = []) => ({
  id,
  version: 1,
  inputs: [],
  outputs: [],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('exact'),
  failureModes: [],
  deps,
  async run() {
    return [];
  },
});

test('register validates descriptors and rejects duplicates', () => {
  const registry = new Registry();
  registry.register(cap('a'));
  assert.equal(registry.has('a'), true);
  assert.equal(registry.list().length, 1);
  assert.throws(() => registry.register(cap('a')));
  assert.throws(() => registry.register({ ...cap('b'), cost: 'XXL' }));
  assert.throws(() => registry.register({ ...cap('c'), confidenceCap: 'certain' }));
  assert.throws(() => registry.register({ ...cap('d'), run: 42 }));
});

test('order resolves dependencies once and keeps requested order', () => {
  const registry = new Registry();
  registry.register(cap('base'));
  registry.register(cap('mid', ['base']));
  registry.register(cap('top', ['mid', 'base']));
  registry.register(cap('other'));
  assert.deepEqual(
    registry.order(['top', 'other']).map((c) => c.id),
    ['base', 'mid', 'top', 'other'],
  );
  assert.deepEqual(
    registry.order(['other', 'top']).map((c) => c.id),
    ['other', 'base', 'mid', 'top'],
  );
});

test('order rejects unknown ids and dependency cycles', () => {
  const registry = new Registry();
  registry.register(cap('a', ['b']));
  registry.register(cap('b', ['a']));
  assert.throws(() => registry.order(['a']), /cycle/);
  assert.throws(() => registry.order(['missing']), /unknown capability/);
});

test('createBreakdown lists the transfer caps and targets audio by file', async () => {
  const b = createBreakdown();
  const ids = b.capabilities().map((c) => c.id);
  for (const id of ['motion', 'kenburns', 'composition', 'ocr', 'packaging', 'beatGrid', 'sections']) {
    assert.ok(ids.includes(id), `missing ${id}`);
  }
  const [sections] = await b.run('sections', { source: syntheticSource({ id: 'kind-sections', duration: 4 }) });
  const [beats] = await b.run('beatGrid', { source: syntheticSource({ id: 'kind-beats', duration: 4 }) });
  assert.equal(sections.target.type, 'file');
  assert.equal(beats.target.type, 'file');
});
