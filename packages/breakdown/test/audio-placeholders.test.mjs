// Model-backed capabilities that ship no model: without one they answer
// `unsupported` with the reason, rather than an empty result that reads as
// "measured, and there is nothing there".
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBreakdown, syntheticSource } from '../src/index.mjs';

test('stems and events are unsupported without a model, with their reason', async () => {
  const b = createBreakdown();
  const ids = b.capabilities().map((cap) => cap.id);
  assert.ok(ids.includes('stems'), 'stems is a declared capability');
  assert.ok(ids.includes('events'), 'events is a declared capability');

  const source = syntheticSource({ id: 'placeholder-audio', duration: 2 });
  const [stems] = await b.run('stems', { source });
  assert.equal(stems.confidence, 'unsupported');
  assert.deepEqual(stems.warnings, ['stems-model-missing']);

  const [events] = await b.run('events', { source });
  assert.equal(events.confidence, 'unsupported');
  assert.deepEqual(events.warnings, ['events-model-missing']);
});
