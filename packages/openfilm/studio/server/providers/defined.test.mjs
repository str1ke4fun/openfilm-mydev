import { test } from 'node:test';
import assert from 'node:assert/strict';
import { definedFrom, removeDefined, slugOf, withDefinedVoices } from './defined.mjs';

/** @param {Record<string, unknown>} [patch] */
const input = (patch = {}) => ({
  name: 'My TTS', api: 'openai-media', baseURL: 'https://tts.example.com/v1',
  models: [{ id: 'voice-v1', name: 'Voice v1', capability: 'tts' }],
  ...patch,
});

test('a defined provider becomes a flat provider: a slug id, a normalized address, models and voices', () => {
  const { id, provider } = definedFrom(input({
    id: '',
    baseURL: ' https://tts.example.com/v1/ ',
    apiKeyEnv: 'MY_TTS_KEY',
    keysUrl: 'https://tts.example.com/keys',
    models: [{
      id: 'voice-v1', name: ' Voice v1 ', capability: 'tts',
      voices: [{ id: 'alloy', name: 'Alloy', language: 'en-US', gender: 'n' }, { id: 'zh-female', name: '中文女声', language: 'zh-CN', gender: 'f' }],
      limits: { maxChars: 4096 },
    }],
  }));
  assert.equal(id, 'my-tts');
  assert.deepEqual(provider, {
    name: 'My TTS', api: 'openai-media', baseURL: 'https://tts.example.com/v1',
    apiKeyEnv: 'MY_TTS_KEY', keysUrl: 'https://tts.example.com/keys',
    models: [{
      id: 'voice-v1', name: 'Voice v1', capability: 'tts', limits: { maxChars: 4096 },
      voices: [
        { id: 'alloy', name: 'Alloy', language: 'en-US', gender: 'n' },
        { id: 'zh-female', name: '中文女声', language: 'zh-CN', gender: 'f' },
      ],
    }],
  });
});

test('a local address may be plain http; another computer may not', () => {
  assert.equal(definedFrom(input({ baseURL: 'http://127.0.0.1:8880/v1' })).provider.baseURL, 'http://127.0.0.1:8880/v1');
  for (const baseURL of ['http://tts.example.com/v1', 'file:///tmp/tts', 'tts.example.com', 'https://user:pw@tts.example.com']) {
    assert.throws(() => definedFrom(input({ baseURL })), /baseURL|https|username|address/i, baseURL);
  }
});

test('the id is unique: a taken slug gets a number, an explicit id collision is refused', () => {
  assert.equal(slugOf('My TTS'), 'my-tts');
  assert.equal(definedFrom(input(), { taken: new Set(['my-tts']) }).id, 'my-tts-2');
  assert.equal(definedFrom(input(), { taken: new Set(['my-tts', 'my-tts-2']) }).id, 'my-tts-3');
  assert.throws(() => definedFrom(input({ id: 'my-tts' }), { taken: new Set(['my-tts']), fixed: true }), /already/);
  assert.throws(() => definedFrom(input({ id: 'Bad Id' })), /id/);
});

test('a protocol this build has no adapter for is refused, and so is an unknown capability', () => {
  assert.throws(() => definedFrom(input({ api: 'vendor-private' })), /adapter|protocol/i);
  assert.throws(() => definedFrom(input({ api: 'openai-media', models: [{ id: 'x', capability: 'hologram' }] })), /capability/i);
});

test('a service needs a name, at least one model, and no duplicate model or voice ids', () => {
  assert.throws(() => definedFrom(input({ name: '  ' })), /name/i);
  assert.throws(() => definedFrom(input({ models: [] })), /model/i);
  assert.throws(() => definedFrom(input({ models: [{ id: 'a', capability: 'tts' }, { id: 'a', capability: 'asr' }] })), /twice/i);
  assert.throws(() => definedFrom(input({ models: [{ id: 'a', capability: 'tts', voices: [{ id: 'v' }, { id: 'v' }] }] })), /voice/i);
  assert.throws(() => definedFrom(input({ apiKeyEnv: 'not an env' })), /environment|variable/i);
});

test('a TTS voice without a name keeps its id; an unknown gender is left out', () => {
  const { provider } = definedFrom(input({ models: [{ id: 'm', capability: 'tts', voices: [{ id: 'v', gender: 'x' }] }] }));
  assert.deepEqual(provider.models[0].voices, [{ id: 'v', name: 'v' }]);
});

test('removing a defined provider forgets its key, its choice, and every route that named it', () => {
  const settings = {
    keys: { mine: 'k-0123456789', other: 'k-9876543210' },
    use: { tts: 'mine', image: 'other' },
    model: { tts: 'm', image: 'i' },
    providers: { mine: { name: 'Mine' }, other: { name: 'Other' } },
    routes: {
      tts: [{ provider: 'mine', model: 'm' }, { provider: 'other', model: 'm2' }],
      image: [{ provider: 'mine' }],
      asr: [{ provider: 'other' }],
    },
    fallback: {},
    off: ['mine'],
    version: 2,
  };
  removeDefined(settings, 'mine');
  assert.deepEqual(settings.providers, { other: { name: 'Other' } });
  assert.deepEqual(settings.keys, { other: 'k-9876543210' });
  assert.deepEqual(settings.routes, { tts: [{ provider: 'other', model: 'm2' }], asr: [{ provider: 'other' }] });
  assert.deepEqual(settings.use, { tts: 'other', image: 'other' });
  assert.deepEqual(settings.model, { tts: 'm2', image: 'i' });
  assert.deepEqual(settings.off, []);
  assert.throws(() => removeDefined(settings, 'mine'), /no such/i);
});

test('the library gains a defined TTS service and its voices, and nothing when none are declared', () => {
  const library = { version: 1, providers: [{ id: 'elevenlabs', name: 'ElevenLabs', models: [] }], voices: [{ provider: 'elevenlabs', id: 'v1', name: 'One' }] };
  const settings = {
    providers: {
      'my-tts': {
        name: 'My TTS', models: [
          { id: 'voice-v1', name: 'Voice v1', capability: 'tts', voices: [{ id: 'alloy', name: 'Alloy', language: 'en-US' }] },
          { id: 'ears-v1', name: 'Ears v1', capability: 'asr' },
        ],
      },
      silent: { name: 'Silent', models: [{ id: 's', capability: 'tts' }] },
      ears: { name: 'Ears only', models: [{ id: 'e', capability: 'asr' }] },
    },
  };
  const merged = withDefinedVoices(library, settings);
  assert.deepEqual(merged.providers.find((p) => p.id === 'my-tts'), { id: 'my-tts', name: 'My TTS', models: [{ id: 'voice-v1', name: 'Voice v1' }] });
  /* a TTS model that declares no voices still names its service, so the picker can offer a voice id by hand */
  assert.deepEqual(merged.providers.find((p) => p.id === 'silent'), { id: 'silent', name: 'Silent', models: [{ id: 's', name: 's' }] });
  assert.deepEqual(merged.voices.at(-1), {
    provider: 'my-tts', id: 'alloy', name: 'Alloy', description: null, gender: null, age: null,
    language: 'en-US', accent: null, tags: [], sample: null, featured: true, uses: null,
  });
  assert.equal(merged.voices.filter((v) => v.provider === 'silent').length, 0);
  assert.equal(merged.providers.some((p) => p.id === 'ears'), false);
});
