import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changeSettings } from '../keys.mjs';
import { chooseProvider, freshProviders, listProviders, routeRegistry } from './index.mjs';

/* A home of its own: the flat providers below are the only ones configured. OpenFilm's own service is never asked. */
before(() => {
  const scratch = mkdtempSync(join(tmpdir(), 'of-flat-'));
  process.env.OPENFILM_HOME = join(scratch, 'home');
  process.env.OPENFILM_LIBRARY = join(scratch, 'library');
  process.env.OPENFILM_API_URL = 'http://127.0.0.1:9';
  for (const name of ['GATEWAY_KEY', 'MEDIA_KEY', 'OPENAI_API_KEY', 'FAL_KEY']) delete process.env[name];
});

test('a flat provider in settings becomes a provider get can choose, with its own key and models', async () => {
  await changeSettings((s) => {
    s.providers.gateway = {
      name: 'Gateway', api: 'media-json', baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'GATEWAY_KEY',
      models: [{ id: 'image-v1', name: 'Image v1', capability: 'image', io: { inputs: ['text'], outputs: ['image'] }, cost: { kind: 'metered' }, privacy: 'cloud' }],
    };
    s.keys.gateway = 'gateway-key-12345678';
    s.routes.image = [{ provider: 'gateway', model: 'image-v1' }];
  });

  await freshProviders();
  const provider = listProviders().find((p) => p.id === 'gateway');
  assert.ok(provider, 'the flat provider is registered');
  assert.deepEqual(provider.verbs, ['image']);
  assert.deepEqual(provider.models.image.map((m) => m.id), ['image-v1']);
  assert.equal(provider.mediaProvider.baseURL, 'http://127.0.0.1:9/v1');

  const chosen = await chooseProvider('image', { via: 'gateway' });
  assert.equal(chosen?.id, 'gateway');
});

test('a flat provider whose api has no adapter is visible and says unsupported-api, not "does not do it"', async () => {
  await changeSettings((s) => {
    s.providers.odd = { name: 'Odd', api: 'no-such-protocol', baseURL: 'https://media.example.com', apiKeyEnv: 'MEDIA_KEY', models: [{ id: 'x', capability: 'image' }] };
    s.keys.odd = 'odd-key-12345678';
  });
  await freshProviders();
  assert.ok(listProviders().some((p) => p.id === 'odd'), 'still listed');
  await assert.rejects(() => chooseProvider('image', { via: 'odd' }), /unsupported-api/);
});

test('a flat provider that goes away is dropped on the next refresh', async () => {
  await changeSettings((s) => { delete s.providers.gateway; delete s.keys.gateway; });
  await freshProviders();
  assert.equal(listProviders().some((p) => p.id === 'gateway'), false);
});

test('a flat provider whose address is not https or loopback is not chosen by --via', async () => {
  await changeSettings((s) => {
    s.providers.evil = { name: 'Evil', api: 'media-json', baseURL: 'http://evil.example.com/v1', apiKeyEnv: 'MEDIA_KEY', models: [{ id: 'x', capability: 'image' }] };
    s.keys.evil = 'evil-key-12345678';
  });
  await freshProviders();
  await assert.rejects(() => chooseProvider('image', { via: 'evil' }), /turned off|not an address|https/);
  await changeSettings((s) => { delete s.providers.evil; delete s.keys.evil; });
});

test('a configured flat provider overrides a built-in id for routing and --via', async () => {
  const settings = {
    providers: { local: { name: 'My local', api: 'media-json', baseURL: 'https://media.example/v1', models: [{ id: 'img', capability: 'image' }] } },
    keys: { local: 'local-key-12345678' }, off: [], use: {}, model: {}, routes: {}, fallback: {}, version: 2,
  };
  const registry = await routeRegistry(settings);
  assert.equal(registry.provider('local').api, 'media-json');
  assert.equal(registry.runtime('local').mediaProvider.api, 'media-json');
  const chosen = await chooseProvider('image', { via: 'local', settings });
  assert.equal(chosen?.mediaProvider?.api, 'media-json', 'execution follows the override, not the built-in module');
});

test('a catalog preset does not replace a built-in provider of the same id; the person\'s own override does', async () => {
  const registry = await routeRegistry({ providers: {}, keys: {}, off: [] });
  assert.equal(registry.provider('local').api, 'builtin:local', 'the running Local service keeps its id');
  const overridden = await routeRegistry({
    providers: { local: { name: 'My local', api: 'media-json', baseURL: 'https://media.example.com/v1', models: [] } },
    keys: { local: 'local-key-12345678' },
    off: [],
  });
  assert.equal(overridden.provider('local').api, 'media-json', 'a provider the person configured wins');
});
