import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRegistry } from './registry.mjs';

const catalog = {
  version: 2,
  providers: [
    { id: 'p1', name: 'Catalog One', api: 'openai-media', baseURL: 'https://one.example/v1', apiKeyEnv: 'ONE_KEY',
      models: [{ id: 'img-1', name: 'Image One', capability: 'image', cost: { kind: 'metered' }, privacy: 'cloud' }] },
    { id: 'p2', name: 'Catalog Two', api: 'fal-queue', baseURL: 'https://two.example', apiKeyEnv: 'TWO_KEY',
      models: [{ id: 'vid-1', name: 'Video One', capability: 'video', cost: { kind: 'metered' }, privacy: 'cloud' }] },
  ],
  routes: {},
  fallback: {},
};

test('createRegistry merges catalog and settings providers and looks them up', () => {
  const registry = createRegistry({ catalog, settings: { providers: { p1: { name: 'Mine' } }, keys: {}, off: [] }, env: {} });
  assert.equal(registry.provider('p1').name, 'Mine');
  assert.equal(registry.provider('p2').name, 'Catalog Two');
  assert.equal(registry.provider('nope'), null);
  assert.equal(registry.model('p1', 'img-1').name, 'Image One');
  assert.equal(registry.model(registry.provider('p1'), 'img-1').capability, 'image');
  assert.equal(registry.model('p1', 'nope'), null);
  assert.equal(registry.provider('p1').models[0].id, 'img-1');
});

test('keys come from the file first, then the environment; a provider with no apiKeyEnv needs none', () => {
  const c = structuredClone(catalog);
  c.providers.push({ id: 'local', name: 'Local', api: 'local', baseURL: 'http://127.0.0.1:1', models: [] });
  const registry = createRegistry({
    catalog: c,
    settings: { providers: {}, keys: { p1: 'from-file' }, off: [] },
    env: { ONE_KEY: 'from-env', TWO_KEY: 'two-env' },
  });
  assert.equal(registry.key(registry.provider('p1')), 'from-file');
  assert.equal(registry.key(registry.provider('p2')), 'two-env');
  assert.equal(registry.key(registry.provider('local')), '');
});

test('a missing key is null, and settings.off disables a provider', () => {
  const registry = createRegistry({ catalog, settings: { providers: {}, keys: {}, off: ['p2'] }, env: {} });
  assert.equal(registry.key(registry.provider('p1')), null);
  assert.equal(registry.provider('p2').enabled, false);
});

test('a provider with an unsafe baseURL is disabled with the reason', () => {
  const unsafe = { providers: [{ id: 'bad', name: 'Bad', api: 'media-json', baseURL: 'file:///etc/passwd', models: [] }] };
  const registry = createRegistry({ catalog: unsafe, settings: { providers: {}, keys: { bad: 'k' }, off: [] }, env: {} });
  const provider = registry.provider('bad');
  assert.equal(provider.enabled, false);
  assert.match(provider.invalidBaseURL, /baseURL/);
});

test('runtime providers are cached and use the adapter for their api', () => {
  const registry = createRegistry({ catalog, settings: { providers: {}, keys: { p1: 'k' }, off: [] }, env: {} });
  const runtime = registry.runtime('p1');
  assert.equal(runtime, registry.runtime('p1'));
  assert.equal(runtime.id, 'p1');
  assert.equal(runtime.mediaProvider, registry.provider('p1'));
  assert.equal(runtime.adapter.api, 'openai-media');
  assert.deepEqual(Object.keys(runtime.models), ['image']);
  assert.equal(registry.runtime('nope'), null);
});

test('a provider whose api has no adapter says unsupported-api instead of crashing', () => {
  const c = structuredClone(catalog);
  c.providers.push({ id: 'odd', name: 'Odd', api: 'no-such-api', baseURL: 'https://odd.example', models: [] });
  const registry = createRegistry({ catalog: c, settings: { providers: {}, keys: { odd: 'k' }, off: [] }, env: {} });
  assert.equal(registry.adapterFor('odd'), null);
  assert.equal(registry.unsupported(registry.provider('odd')), true);
  assert.throws(() => registry.runtime('odd'), (e) => e.code === 'unsupported-api');
});

test('settings can add a model to a catalog provider without dropping catalog models', () => {
  const registry = createRegistry({
    catalog,
    settings: { providers: { p1: { models: [{ id: 'img-2', name: 'New', capability: 'image', cost: { kind: 'free' }, privacy: 'local' }] } }, keys: {}, off: [] },
    env: {},
  });
  assert.deepEqual(registry.provider('p1').models.map((m) => m.id), ['img-1', 'img-2']);
});
