import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadCatalog, loadUserCatalog, mergeCatalogs, mergeProviders, validateBaseURL } from './catalog.mjs';
import { adapterFor, mediaAdapters } from './adapters/index.mjs';

test('the packaged catalog parses and has the four adapters and expected capabilities', async () => {
  const catalog = await loadCatalog();
  assert.equal(catalog.version, 2);
  const ids = catalog.providers.map((p) => p.id);
  for (const id of ['openai-media', 'fal-queue', 'media-json', 'local']) assert.ok(ids.includes(id), `${id} is in the catalog`);
  const capabilities = new Set(catalog.providers.flatMap((p) => p.models.map((m) => m.capability)));
  for (const capability of ['image', 'video', 'tts', 'asr']) assert.ok(capabilities.has(capability), `${capability} model`);
  for (const provider of catalog.providers) {
    assert.equal(typeof provider.api, 'string');
    assert.equal(typeof provider.baseURL, 'string');
    for (const model of provider.models) {
      assert.equal(typeof model.id, 'string');
      assert.equal(typeof model.capability, 'string');
      assert.ok(model.io || model.spec || model.limits, `${provider.id}/${model.id} describes its inputs`);
      assert.ok(model.cost && ['free', 'metered', 'unknown'].includes(model.cost.kind), `${provider.id}/${model.id} has a cost`);
      assert.ok(['local', 'cloud', 'either', 'unknown'].includes(model.privacy), `${provider.id}/${model.id} has a privacy`);
    }
  }
  assert.ok(Array.isArray(catalog.routes.image) && catalog.routes.image.length > 0);
  assert.equal(typeof catalog.fallback.asr, 'string');
});

test('loadCatalog reads a file and rejects malformed JSON or a wrong shape', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openfilm-catalog-'));
  try {
    const file = join(dir, 'media.catalog.json');
    await writeFile(file, '{ not json');
    await assert.rejects(loadCatalog(file), /JSON/);
    await writeFile(file, JSON.stringify({ version: 2, providers: [{ id: 'x' }] }));
    await assert.rejects(loadCatalog(file), /api/);
    await writeFile(file, JSON.stringify({ version: 2, providers: [], routes: {}, fallback: {} }));
    const empty = await loadCatalog(file);
    assert.deepEqual(empty.providers, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a user catalog is read when it exists; a missing one is null and a broken one says why', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openfilm-user-catalog-'));
  try {
    const file = join(dir, 'media.catalog.json');
    assert.equal(await loadUserCatalog(file), null, 'missing file means no user catalog');
    await writeFile(file, JSON.stringify({ version: 2, providers: [{ id: 'mine', api: 'media-json', baseURL: 'https://mine.example', models: [{ id: 'm', capability: 'image' }] }] }));
    const user = await loadUserCatalog(file);
    assert.equal(user.providers[0].id, 'mine');
    await writeFile(file, '{ not json');
    await assert.rejects(loadUserCatalog(file), /user media catalog/);
    await writeFile(file, JSON.stringify({ version: 9, providers: [] }));
    await assert.rejects(loadUserCatalog(file), /version 9/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('mergeCatalogs: user providers, routes and fallback win; the packaged version stays; unknown fields survive', async () => {
  const packaged = await loadCatalog();
  const user = {
    version: 2,
    providers: [{ id: 'openai-media', name: 'Mine', futureField: 42, models: [{ id: 'mine-model', capability: 'image' }] }],
    routes: { image: [{ provider: 'openai-media', model: 'mine-model' }] },
    fallback: { image: 'manual' },
  };
  const merged = mergeCatalogs(packaged, user);
  assert.equal(merged.version, 2);
  assert.equal(merged.userVersion, 2);
  const provider = merged.providers.find((p) => p.id === 'openai-media');
  assert.equal(provider.name, 'Mine');
  assert.equal(provider.futureField, 42);
  assert.ok(provider.models.some((m) => m.id === 'mine-model'));
  assert.deepEqual(merged.routes.image, [{ provider: 'openai-media', model: 'mine-model' }]);
  assert.equal(merged.fallback.image, 'manual');
  assert.equal(mergeCatalogs(packaged, null), packaged, 'no user catalog leaves the packaged one alone');
});

test('validateBaseURL allows https and loopback http only', () => {
  assert.doesNotThrow(() => validateBaseURL('https://api.example.com/v1'));
  assert.doesNotThrow(() => validateBaseURL('http://localhost:11434/v1'));
  assert.doesNotThrow(() => validateBaseURL('http://127.0.0.1:8080'));
  assert.doesNotThrow(() => validateBaseURL('http://[::1]:8080/api'));
});

test('validateBaseURL rejects plain http elsewhere, credentials, file: and data:', () => {
  for (const bad of [
    'http://api.example.com/v1',
    'ftp://example.com',
    'file:///etc/passwd',
    'data:text/plain,hi',
    'https://user:pass@example.com/v1',
    'https://user@example.com/v1',
    '',
    'not a url',
  ]) {
    assert.throws(() => validateBaseURL(bad), undefined, bad);
  }
});

test('mergeProviders: user fields override, models merge by id, unknown fields are kept', () => {
  const catalog = {
    providers: [
      { id: 'a', name: 'A', api: 'media-json', baseURL: 'https://a.example', models: [{ id: 'm1', capability: 'image' }, { id: 'm2', capability: 'video' }] },
      { id: 'b', name: 'B', api: 'media-json', baseURL: 'https://b.example', models: [] },
    ],
  };
  const merged = mergeProviders(catalog, {
    a: { name: 'A changed', baseURL: 'https://a2.example', futureField: 42, models: [{ id: 'm1', capability: 'image', name: 'Mine' }, { id: 'm3', capability: 'tts' }] },
    c: { name: 'C', api: 'local', baseURL: 'http://127.0.0.1:1', models: [] },
  });
  assert.deepEqual(merged.map((p) => p.id), ['a', 'b', 'c']);
  const a = merged.find((p) => p.id === 'a');
  assert.equal(a.name, 'A changed');
  assert.equal(a.baseURL, 'https://a2.example');
  assert.equal(a.futureField, 42);
  assert.equal(a.origin, 'user');
  assert.deepEqual(a.models.map((m) => m.id), ['m1', 'm2', 'm3']);
  assert.equal(a.models.find((m) => m.id === 'm1').name, 'Mine');
  assert.equal(a.models.find((m) => m.id === 'm2').capability, 'video');
  assert.deepEqual(merged.find((p) => p.id === 'b').models, []);
});

test('mergeProviders accepts an array of user providers too', () => {
  const merged = mergeProviders([{ id: 'a', models: [{ id: 'm1', capability: 'image' }] }], [{ id: 'a', name: 'changed' }]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].name, 'changed');
  assert.equal(merged[0].models[0].id, 'm1');
});

test('adapterFor knows the packaged apis and rejects an unknown one with unsupported-api', () => {
  assert.deepEqual(Object.keys(mediaAdapters).sort(), ['fal-queue', 'local', 'media-json', 'openai-media']);
  assert.equal(adapterFor('openai-media').api, 'openai-media');
  assert.throws(() => adapterFor('no-such-api'), (e) => e.code === 'unsupported-api');
});
