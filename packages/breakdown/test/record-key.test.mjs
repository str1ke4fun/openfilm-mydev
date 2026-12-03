// Evidence identity: one cap can emit many records only when each record names its key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeRecord } from '../src/caps/record.mjs';

const ctx = {
  source: { id: 'clip.mp4' },
  target: { type: /** @type {const} */ ('clip') },
  paramsHash: 'abc123',
};
const cap = { id: 'shots', version: 2 };

test('a record without a key keeps the old identity', () => {
  const record = makeRecord(ctx, { cap, confidence: 'exact', m: { count: 0 } });
  assert.equal(record.evidenceId, 'clip.mp4:shots:abc123');
});

test('a record key is appended to the identity', () => {
  const first = makeRecord(ctx, { cap, confidence: 'exact', key: 's1' });
  const second = makeRecord(ctx, { cap, confidence: 'exact', key: 's2' });
  assert.equal(first.evidenceId, 'clip.mp4:shots:abc123:s1');
  assert.equal(second.evidenceId, 'clip.mp4:shots:abc123:s2');
  assert.notEqual(first.evidenceId, second.evidenceId);
});

test('an empty key is not part of the identity', () => {
  const record = makeRecord(ctx, { cap, confidence: 'exact', key: '' });
  assert.equal(record.evidenceId, 'clip.mp4:shots:abc123');
});
