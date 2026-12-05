import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRuntimeProvider } from './runtime.mjs';

const flat = {
  id: 'media-one',
  name: 'Media One',
  api: 'openai-media',
  baseURL: 'https://media.example/v1',
  apiKeyEnv: 'MEDIA_ONE_KEY',
  keysUrl: 'https://media.example/keys',
  billingUrl: 'https://media.example/billing',
  pricingUrl: 'https://media.example/pricing',
  models: [
    { id: 'img-1', name: 'Image One', capability: 'image', spec: { ratios: ['1:1'] } },
    { id: 'tts-1', name: 'Speech One', capability: 'tts', features: { dialogue: true } },
    { id: 'search-1', name: 'Search One', capability: 'web-search' },
    { id: 'vid-1', name: 'Video One', capability: 'video' },
  ],
};

const adapter = (overrides = {}) => ({
  api: 'openai-media',
  capabilities: ['image', 'tts', 'web-search', 'video'],
  run: async () => ({ files: [], index: [], receipt: {} }),
  ...overrides,
});

test('a runtime provider keeps the flat identity and links fields', () => {
  const runtime = createRuntimeProvider(flat, adapter(), { show: true }, { MEDIA_ONE_KEY: 'env-key' });
  assert.equal(runtime.id, 'media-one');
  assert.equal(runtime.name, 'Media One');
  assert.equal(runtime.env, 'MEDIA_ONE_KEY');
  assert.equal(runtime.keysUrl, 'https://media.example/keys');
  assert.equal(runtime.billingUrl, 'https://media.example/billing');
  assert.equal(runtime.pricingUrl, 'https://media.example/pricing');
  assert.equal(runtime.mediaProvider, flat);
  assert.equal(runtime.adapter.api, 'openai-media');
});

test('verbs come from the models: tts adds voice and web-search adds web-fetch, once each', () => {
  const runtime = createRuntimeProvider(flat, adapter(), {}, {});
  assert.deepEqual([...runtime.verbs].sort(), ['image', 'tts', 'video', 'voice', 'web-fetch', 'web-search'].sort());
});

test('models are grouped by capability, with the spec and dialogue the old UI reads', () => {
  const runtime = createRuntimeProvider(flat, adapter(), {}, {});
  assert.equal(runtime.models.image[0].id, 'img-1');
  assert.deepEqual(runtime.models.image[0].spec, { ratios: ['1:1'] });
  assert.equal(runtime.models.tts[0].dialogue, true);
  assert.equal(runtime.models['web-search'][0].id, 'search-1');
  assert.equal(runtime.models.asr, undefined);
});

test('a grouped model carries the card fields Settings shows, and never a key', () => {
  const described = {
    ...flat,
    models: [{
      id: 'img-1', name: 'Image One', capability: 'image', io: { inputs: ['text', 'image'], outputs: ['image'] },
      limits: { maxRefs: 4 }, cost: { kind: 'metered' }, privacy: 'cloud', apiKey: 'sk-hidden',
    }],
  };
  const runtime = createRuntimeProvider(described, adapter(), {}, {});
  const model = runtime.models.image[0];
  assert.deepEqual(model.io, { inputs: ['text', 'image'], outputs: ['image'] });
  assert.deepEqual(model.limits, { maxRefs: 4 });
  assert.deepEqual(model.cost, { kind: 'metered' });
  assert.equal(model.privacy, 'cloud');
  assert.equal(JSON.stringify(model).includes('sk-hidden'), false, 'a key on a model is not sent to the page');
});

test('modelFor picks the requested model or the first for the capability', () => {
  const runtime = createRuntimeProvider(flat, adapter(), {}, {});
  assert.equal(runtime.modelFor('image').id, 'img-1');
  assert.equal(runtime.modelFor('image', 'nope').id, 'img-1');
  assert.equal(runtime.modelFor('asr'), null);
});

test('run delegates to the adapter with the provider in the context', async () => {
  let seen = null;
  const runtime = createRuntimeProvider(flat, adapter({ run: async (provider, verb, args, ctx) => { seen = { provider, verb, args, ctx }; return { files: [], index: [], receipt: {} }; } }), {}, {});
  const ctx = { key: 'k', root: '/p', signal: new AbortController().signal, say() {}, read: async () => new Uint8Array() };
  await runtime.run('image', { prompt: 'x' }, ctx);
  assert.equal(seen.provider, flat);
  assert.equal(seen.verb, 'image');
  assert.deepEqual(seen.args, { prompt: 'x' });
  assert.equal(seen.ctx.key, 'k');
  assert.equal(seen.ctx.provider, flat);
});

test('refresh merges the discovered models by id and keeps the declared ones', async () => {
  let answer = async () => [{ id: 'img-2', name: 'Image Two', capability: 'image' }];
  const runtime = createRuntimeProvider(flat, adapter({ refresh: async () => answer() }), {}, {});
  await runtime.refresh();
  assert.deepEqual(runtime.models.image.map((m) => m.id).sort(), ['img-1', 'img-2']);
  assert.equal(runtime.degraded, false);

  answer = async () => { throw new Error('offline'); };
  await runtime.refresh();
  assert.deepEqual(runtime.models.image.map((m) => m.id).sort(), ['img-1', 'img-2']);
  assert.equal(runtime.degraded, true);
});

test('probe delegates, and says unknown when the adapter cannot probe', async () => {
  const probed = createRuntimeProvider(flat, adapter({ probe: async () => ({ status: 'ready', checkedAt: 1 }) }), {}, {});
  assert.deepEqual(await probed.probe(), { status: 'ready', checkedAt: 1 });
  const unknown = createRuntimeProvider(flat, adapter(), {}, {});
  assert.equal((await unknown.probe()).status, 'unknown');
});

test('a refresh or probe that never answers is given a deadline, so Settings is not held open', async () => {
  const hang = (/** @type {any} */ _url, /** @type {RequestInit} */ init) => new Promise((_, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
  });
  const runtime = createRuntimeProvider(flat, adapter({
    refresh: async (_provider, ctx) => { await /** @type {any} */ (ctx).fetch('https://media.example/models', {}); return []; },
    probe: async (_provider, ctx) => { await /** @type {any} */ (ctx).fetch('https://media.example/models', {}); return {}; },
  }), {}, {});
  /* Node 22's AbortSignal.timeout timer is unref'd, so an empty loop ends the test with the deadline still
     pending; a ref'd interval holds the loop open until the deadline answers */
  const held = setInterval(() => {}, 1_000);
  try {
    await runtime.refresh({ fetch: /** @type {any} */ (hang), timeoutMs: 20 });
    assert.equal(runtime.degraded, true);
    assert.equal((await runtime.probe({ fetch: /** @type {any} */ (hang), timeoutMs: 20 })).status, 'unreachable');
  } finally {
    clearInterval(held);
  }
});
