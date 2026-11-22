import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeMediaError, redact, MediaError, exhausted, recoverable, noRoute } from './errors.mjs';

test('401 and 403 are auth, not retryable', () => {
  for (const status of [401, 403]) {
    const err = normalizeMediaError(Object.assign(new Error('nope'), { status }));
    assert.equal(err.code, 'auth');
    assert.equal(err.retryable, false);
  }
});

test('429 is rate-limited and retryable', () => {
  const err = normalizeMediaError(Object.assign(new Error('slow down'), { status: 429 }));
  assert.equal(err.code, 'rate-limited');
  assert.equal(err.retryable, true);
});

test('5xx is a retryable server error', () => {
  for (const status of [500, 502, 503, 504]) {
    const err = normalizeMediaError(Object.assign(new Error('broken'), { status }));
    assert.equal(err.code, 'server-error');
    assert.equal(err.retryable, true);
  }
});

test('400 and 422 are invalid requests', () => {
  for (const status of [400, 422]) {
    const err = normalizeMediaError(Object.assign(new Error('bad prompt'), { status }));
    assert.equal(err.code, 'invalid-request');
    assert.equal(err.retryable, false);
  }
});

test('a moderation refusal is not retried', () => {
  const err = normalizeMediaError(Object.assign(new Error('The content policy blocked this prompt.'), { status: 400 }));
  assert.equal(err.code, 'moderation');
  assert.equal(err.retryable, false);
});

test('balance and quota are told apart and are not retried', () => {
  const balance = normalizeMediaError(Object.assign(new Error('insufficient balance'), { status: 402 }));
  assert.equal(balance.code, 'balance');
  assert.equal(balance.retryable, false);
  const quota = normalizeMediaError(Object.assign(new Error('insufficient_quota'), { status: 429 }));
  assert.equal(quota.code, 'quota');
  assert.equal(quota.retryable, false);
});

test('network failures are unreachable and retryable, an abort is not', () => {
  const refused = normalizeMediaError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
  assert.equal(refused.code, 'unreachable');
  assert.equal(refused.retryable, true);
  const aborted = normalizeMediaError(Object.assign(new Error('stopped'), { name: 'AbortError' }));
  assert.equal(aborted.code, 'cancelled');
  assert.equal(aborted.retryable, false);
});

test('an accepted media error stays accepted', () => {
  const err = normalizeMediaError(Object.assign(new Error('connection ended'), { mediaUncertain: true }));
  assert.equal(err.accepted, true);
  const checkpointed = normalizeMediaError(new MediaError('server-error', 'lost', { accepted: true }));
  assert.equal(checkpointed.accepted, true);
});

test('redact removes key-shaped values, bearers, authorizations and signed URL queries', () => {
  const key = 'sk-proj-abcdef0123456789';
  const text = `key ${key}; Authorization: Bearer abc.def.ghi; api_key=${key}; `
    + 'https://bucket.example/out.mp4?X-Amz-Signature=deadbeef&X-Amz-Credential=AKIA123&Expires=1';
  const safe = redact(text);
  assert.ok(!safe.includes(key));
  assert.ok(!safe.includes('abc.def.ghi'));
  assert.ok(!safe.includes('deadbeef'));
  assert.ok(!safe.includes('AKIA123'));
  assert.match(safe, /Bearer \[redacted\]/);
  assert.match(safe, /X-Amz-Signature=\[redacted\]/);
});

test('an error message never carries a key', () => {
  const key = 'gsk_test_0123456789abcdef';
  const err = normalizeMediaError(Object.assign(new Error(`upstream said bad key ${key} (Bearer ${key})`), { status: 401 }));
  assert.ok(!err.message.includes(key));
  assert.match(err.message, /\[redacted\]/);
  assert.equal(err.code, 'auth');
});

test('exhausted and recoverable keep the attempts and the accepted guard', () => {
  const attempts = [
    { provider: 'a', model: 'm1', status: 'failed', code: 'rate-limited' },
    { provider: 'b', model: 'm2', status: 'failed', code: 'auth' },
  ];
  const err = exhausted(null, attempts, { capability: 'image' });
  assert.equal(err.code, 'fallback-exhausted');
  assert.equal(err.attempts.length, 2);
  assert.match(err.message, /rate-limited/);
  assert.match(err.message, /auth/);

  const recovered = recoverable({ provider: 'a', model: 'm' }, { accepted: true }, { code: 'unreachable' });
  assert.equal(recovered.code, 'job-in-flight');
  assert.equal(recovered.accepted, true);
  assert.equal(recovered.retryable, false);
});

test('noRoute carries the diagnostics', () => {
  const err = noRoute('image', [{ code: 'costUnknown', detail: 'unknown' }]);
  assert.equal(err.code, 'no-route');
  assert.equal(err.diagnostics.length, 1);
});
