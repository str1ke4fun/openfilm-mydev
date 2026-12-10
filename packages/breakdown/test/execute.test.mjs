import test from 'node:test';
import assert from 'node:assert/strict';
import { validateCapabilityRecords } from '../src/execute.mjs';

const record = (confidence) => ({
  evidenceId: 'ev_test',
  cap: 'demo',
  target: { type: 'file' },
  paramsHash: 'a'.repeat(64),
  method: { id: 'demo', version: 1 },
  confidence,
  m: {},
});

const cap = (confidenceCap) => ({ id: 'demo', confidenceCap });

test('a capability may not claim a confidence stronger than its cap', () => {
  assert.throws(() => validateCapabilityRecords(cap('estimated'), [record('exact')]), /stronger than its cap/);
  assert.doesNotThrow(() => validateCapabilityRecords(cap('estimated'), [record('estimated')]));
  assert.doesNotThrow(() => validateCapabilityRecords(cap('estimated'), [record('model')]));
  assert.doesNotThrow(() => validateCapabilityRecords(cap('estimated'), [record('hypothesis')]));
  assert.doesNotThrow(() => validateCapabilityRecords(cap('exact'), [record('exact')]));
  assert.throws(() => validateCapabilityRecords(cap('model'), [record('estimated')]), /stronger than its cap/);
  assert.doesNotThrow(() => validateCapabilityRecords(cap('exact'), [record('unsupported')]), 'unsupported is not a strength');
  assert.doesNotThrow(() => validateCapabilityRecords(cap('exact'), [record('unverified')]), 'unverified is not a strength');
});
