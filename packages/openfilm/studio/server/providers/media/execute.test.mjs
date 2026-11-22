import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runRoute, canFallback } from './execute.mjs';
import { planRoute } from './route.mjs';

const KEY = 'sk-test-abcdef0123456789';

/** A usable evaluated candidate. */
const candidate = (provider, model, extra = {}) => ({
  candidate: { provider, model },
  status: 'usable',
  reasons: [],
  model: { id: model, capability: 'asr', cost: { kind: 'metered' }, privacy: 'cloud', ...extra },
});

const imageCandidate = (provider, model, extra = {}) => ({
  candidate: { provider, model },
  status: 'usable',
  reasons: [],
  model: { id: model, capability: 'image', cost: { kind: 'metered' }, privacy: 'cloud', ...extra },
});

const planOf = (candidates, extra = {}) => ({
  capability: 'asr',
  candidates,
  fallback: 'retryable',
  maxAttempts: candidates.length,
  source: 'global',
  diagnostics: [],
  req: { capability: 'asr', inputs: ['audio'], output: 'timed-words' },
  ...extra,
});

const failed = (status, message = 'failed') => Object.assign(new Error(message), { status });

test('primary 503 falls back to the backup and reports both attempts', async () => {
  let calls = 0;
  const result = await runRoute({
    verb: 'asr', args: { src: 'a.wav' }, plan: planOf([candidate('a', 'm1'), candidate('b', 'm2')]), registry: {},
    run: async ({ index }) => { calls++; if (index === 0) throw failed(503); return { ok: true }; },
  });
  assert.equal(calls, 2);
  assert.equal(result.fallbackUsed, true);
  assert.equal(result.provider, 'b');
  assert.equal(result.model, 'm2');
  assert.equal(result.attempts.length, 2);
  assert.equal(result.attempts[0].status, 'failed');
  assert.equal(result.attempts[0].code, 'server-error');
  assert.equal(result.attempts[0].retryable, true);
  assert.equal(result.attempts[1].status, 'ok');
});

test('429 then 401 exhausts the route with both reasons visible', async () => {
  await assert.rejects(
    runRoute({
      verb: 'asr', args: {}, plan: planOf([candidate('a', 'm1'), candidate('b', 'm2')]), registry: {},
      run: async ({ index }) => { throw failed(index === 0 ? 429 : 401); },
    }),
    (e) => {
      assert.equal(e.code, 'fallback-exhausted');
      assert.deepEqual(e.attempts.map((a) => a.code), ['rate-limited', 'auth']);
      assert.match(e.message, /rate-limited/);
      assert.match(e.message, /auth/);
      return true;
    },
  );
});

test('a job accepted by the service is never resubmitted to the backup', async () => {
  let calls = 0;
  await assert.rejects(
    runRoute({
      verb: 'video', args: {}, plan: planOf([candidate('a', 'm1'), candidate('b', 'm2')], { capability: 'video', fallback: 'always' }), registry: {},
      run: async ({ ctx, index }) => {
        calls += 1;
        assert.equal(index, 0);
        await ctx.checkpoint?.({ request_id: 'job-1' });
        throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
      },
    }),
    (e) => {
      assert.equal(e.code, 'job-in-flight');
      assert.equal(e.accepted, true);
      assert.equal(e.attempt.accepted, true);
      return true;
    },
  );
  assert.equal(calls, 1);
});

test('a privacy: local route never falls through to a cloud candidate', async () => {
  let calls = 0;
  const plan = planOf([candidate('local-p', 'm1', { privacy: 'local' }), candidate('cloud-p', 'm2', { privacy: 'cloud' })], {
    fallback: 'retryable',
    req: { capability: 'asr', inputs: ['audio'], output: 'timed-words', privacy: 'local' },
  });
  await assert.rejects(
    runRoute({ verb: 'asr', args: {}, plan, registry: {}, run: async () => { calls += 1; throw failed(503); } }),
    (e) => e.code === 'fallback-exhausted',
  );
  assert.equal(calls, 1);
});

test('manual fallback never moves to another candidate', async () => {
  let calls = 0;
  const plan = planOf([imageCandidate('a', 'm1'), imageCandidate('b', 'm2')], { fallback: 'manual', capability: 'image' });
  await assert.rejects(
    runRoute({ verb: 'image', args: {}, plan, registry: {}, run: async () => { calls += 1; throw failed(503); } }),
    (e) => e.code === 'fallback-exhausted' && e.attempts.length === 1,
  );
  assert.equal(calls, 1);
  assert.equal(canFallback(plan, { retryable: true, code: 'server-error' }, 0), false);
});

test('always does not fall back on a request error', async () => {
  let calls = 0;
  const plan = planOf([imageCandidate('a', 'm1'), imageCandidate('b', 'm2')], { fallback: 'always', capability: 'image' });
  await assert.rejects(
    runRoute({ verb: 'image', args: {}, plan, registry: {}, run: async () => { calls += 1; throw failed(400); } }),
    (e) => e.code === 'fallback-exhausted',
  );
  assert.equal(calls, 1);
  assert.equal(canFallback(plan, { retryable: false, code: 'invalid-request' }, 0), false);
  assert.equal(canFallback(plan, { retryable: true, code: 'server-error' }, 0), true);
});

test('a retryable policy needs err.retryable and another candidate', () => {
  const plan = planOf([candidate('a', 'm1'), candidate('b', 'm2')]);
  assert.equal(canFallback(plan, { retryable: true, code: 'server-error' }, 0), true);
  assert.equal(canFallback(plan, { retryable: false, code: 'auth' }, 0), false);
  assert.equal(canFallback(plan, { retryable: true, code: 'server-error' }, 1), false);
  assert.equal(canFallback(plan, { retryable: true, code: 'job-in-flight', accepted: true }, 0), false);
});

test('six references against a model that takes four never sends a request', async () => {
  const providers = [{
    id: 'p', api: 'media-json', baseURL: 'https://p.example', apiKeyEnv: 'P_KEY',
    models: [{ id: 'm1', capability: 'image', limits: { maxRefs: 4 }, cost: { kind: 'metered' }, privacy: 'cloud' }],
  }];
  const registry = {
    provider: (id) => providers.find((p) => p.id === id) ?? null,
    model: (p, id) => (typeof p === 'string' ? providers.find((x) => x.id === p) : p)?.models.find((m) => m.id === id) ?? null,
    key: () => 'k',
    adapterFor: () => ({ api: 'media-json' }),
    unsupported: () => false,
    runtime: () => { throw new Error('must not run'); },
  };
  const { plan } = planRoute({
    verb: 'image',
    args: { prompt: 'x', ref: ['1', '2', '3', '4', '5', '6'] },
    settings: { routes: { image: [{ provider: 'p', model: 'm1' }] } },
    registry,
  });
  let calls = 0;
  await assert.rejects(
    runRoute({ verb: 'image', args: { prompt: 'x' }, plan, registry, run: async () => { calls += 1; } }),
    (e) => e.code === 'no-route' && e.diagnostics.some((d) => d.code === 'capability-mismatch'),
  );
  assert.equal(calls, 0);
});

test('attempt messages are redacted, including keys and bearer tokens', async () => {
  let message;
  await assert.rejects(
    runRoute({
      verb: 'asr', args: {}, plan: planOf([candidate('a', 'm1')]), registry: {},
      run: async () => { throw Object.assign(new Error(`upstream said ${KEY} (Authorization: Bearer ${KEY})`), { status: 500 }); },
    }),
    (e) => {
      message = e.message;
      assert.ok(!e.message.includes(KEY));
      assert.ok(!e.attempts[0].message.includes(KEY));
      assert.match(e.attempts[0].message, /\[redacted\]/);
      return true;
    },
  );
  assert.ok(!message.includes(KEY));
});

test('a route with no candidates throws no-route without running anything', async () => {
  await assert.rejects(
    runRoute({ verb: 'image', args: {}, plan: planOf([]), registry: {}, run: async () => { throw new Error('must not run'); } }),
    (e) => e.code === 'no-route',
  );
});

test('the first candidate runs with route/attempt context and the idempotency key', async () => {
  let seen;
  await runRoute({
    verb: 'image', args: { prompt: 'x' }, plan: planOf([imageCandidate('a', 'm1')], { capability: 'image' }), registry: {},
    ctx: { key: 'k', root: '/p' },
    run: async (call) => { seen = call; return { ok: true }; },
  });
  assert.equal(seen.ctx.key, 'k');
  assert.deepEqual(seen.ctx.route, { capability: 'image', candidateIndex: 0, candidateCount: 1 });
  assert.equal(seen.ctx.provider, undefined);
  assert.match(seen.ctx.idempotencyKey, /^[a-f0-9]{64}$/);
  assert.ok(seen.ctx.attempt.id);
});
