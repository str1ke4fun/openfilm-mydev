import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changeSettings, migrateSettings, readSettings } from './keys.mjs';

/* A settings file of its own per test: no Studio, no environment, no other test's keys. */
const scratch = () => join(mkdtempSync(join(tmpdir(), 'of-keys-v2-')), 'providers.json');
const kept = (file) => JSON.parse(readFileSync(file, 'utf8'));

test('a v1 file migrates to one route candidate per use/model, and leaves auto alone', async () => {
  const file = scratch();
  writeFileSync(file, JSON.stringify({
    keys: { fal: 'fal-key-01234567' },
    use: { image: 'fal', tts: 'auto', asr: 'openai' },
    model: { image: 'fal-ai/flux-2-pro', asr: 'whisper-1' },
  }));

  const settings = await readSettings(file);
  assert.equal(settings.version, 2);
  assert.deepEqual(settings.routes, {
    image: [{ provider: 'fal', model: 'fal-ai/flux-2-pro' }],
    asr: [{ provider: 'openai', model: 'whisper-1' }],
  });
  assert.deepEqual(settings.providers, {});
  assert.deepEqual(settings.fallback, {});
  /* reading does not rewrite the file */
  assert.equal(kept(file).version, undefined);
});

test('a v1 use with no model migrates without inventing one', () => {
  const { routes } = migrateSettings({ use: { music: 'elevenlabs' } });
  assert.deepEqual(routes.music, [{ provider: 'elevenlabs' }]);
});

test('a v2 file keeps its routes, providers and fallback, even when its routes are empty', async () => {
  const file = scratch();
  writeFileSync(file, JSON.stringify({
    version: 2,
    keys: {},
    use: { image: 'fal' },
    model: { image: 'old-model' },
    providers: { gateway: { api: 'openai-media', baseURL: 'https://media.example.com/v1', models: [] } },
    routes: {},
    fallback: { asr: 'retryable' },
  }));

  const settings = await readSettings(file);
  assert.deepEqual(settings.routes, {}, 'version 2 is trusted: an empty route is a choice, not a missing migration');
  assert.equal(settings.providers.gateway.baseURL, 'https://media.example.com/v1');
  assert.deepEqual(settings.fallback, { asr: 'retryable' });
});

test('writing v2 syncs the legacy use/model to the first candidate, and keeps unknown fields', async () => {
  const file = scratch();
  writeFileSync(file, JSON.stringify({
    version: 2,
    keys: { fal: 'fal-key-01234567' },
    use: {},
    model: {},
    providers: { gateway: { name: 'Gateway', api: 'openai-media', baseURL: 'https://media.example.com/v1', models: [{ id: 'img-1', capability: 'image' }] } },
    routes: { image: [{ provider: 'gateway', model: 'img-1' }] },
    futureField: { kept: true },
    off: [],
    custom: [],
    accounts: {},
    libraryOff: false,
  }));

  await changeSettings((s) => {
    s.routes.image = [{ provider: 'gateway', model: 'img-1' }, { provider: 'fal', model: 'flux-2-pro' }];
    s.routes.video = [{ provider: 'fal', model: 'seedance-2.0' }];
    s.libraryOff = true;
  }, file);

  const raw = kept(file);
  assert.equal(raw.version, 2);
  assert.deepEqual(raw.futureField, { kept: true });
  assert.deepEqual(raw.use, { image: 'gateway', video: 'fal' });
  assert.deepEqual(raw.model, { image: 'img-1', video: 'seedance-2.0' });
  assert.deepEqual(raw.routes.image.map((c) => c.provider), ['gateway', 'fal']);
  assert.deepEqual(raw.keys, { fal: 'fal-key-01234567' });
  assert.equal(raw.libraryOff, true);
});

test('a v1 file written back becomes v2 with legacy fields still readable by an older OpenFilm', async () => {
  const file = scratch();
  writeFileSync(file, JSON.stringify({ keys: {}, use: { image: 'fal' }, model: { image: 'flux-2-pro' } }));

  await changeSettings((s) => { s.fallback.asr = 'retryable'; }, file);
  const raw = kept(file);
  assert.equal(raw.version, 2);
  assert.deepEqual(raw.routes.image, [{ provider: 'fal', model: 'flux-2-pro' }]);
  assert.deepEqual(raw.use, { image: 'fal' }, 'an older OpenFilm still reads use');
  assert.deepEqual(raw.model, { image: 'flux-2-pro' });
  assert.deepEqual(raw.fallback, { asr: 'retryable' });
});

test('routes never carry a key, and a provider override keeps the person\'s other fields', async () => {
  const file = scratch();
  await changeSettings((s) => {
    s.providers.gateway = { name: 'Gateway', api: 'openai-media', baseURL: 'https://media.example.com/v1', apiKeyEnv: 'MEDIA_KEY', models: [], extra: 'kept' };
    s.routes.image = [{ provider: 'gateway', model: 'img-1' }];
  }, file);
  const raw = kept(file);
  assert.equal(JSON.stringify(raw.routes).includes('key'), false);
  assert.deepEqual(raw.providers.gateway, { name: 'Gateway', api: 'openai-media', baseURL: 'https://media.example.com/v1', apiKeyEnv: 'MEDIA_KEY', models: [], extra: 'kept' });
});
