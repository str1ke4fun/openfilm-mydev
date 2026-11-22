import { test } from 'node:test';
import assert from 'node:assert/strict';
import { draftFromProvider, draftToFields, emptyDraft, modelsToDraft, voicesFromText, voicesToText } from './defined-providers.ts';

test('voices are written one per line, with an optional name, language and gender', () => {
  const voices = [
    { id: 'alloy' },
    { id: 'nova', name: 'Nova', language: 'en-US', gender: 'f' as const },
  ];
  const text = voicesToText(voices);
  assert.equal(text, 'alloy\nnova = Nova | en-US | f');
  assert.deepEqual(voicesFromText(text), [
    { id: 'alloy' },
    { id: 'nova', name: 'Nova', language: 'en-US', gender: 'f' },
  ]);
});

test('a voice line without a name keeps its id; blanks, comments and an unknown gender are left out', () => {
  assert.deepEqual(voicesFromText('\nalloy\n# a note\nzh = 中文女声 | zh-CN | x\n  = nameless\n'), [
    { id: 'alloy' },
    { id: 'zh', name: '中文女声', language: 'zh-CN' },
  ]);
});

test('models become form rows and back: empty rows go, and only TTS keeps voices', () => {
  const rows = modelsToDraft([
    { id: 'voice-v1', name: 'Voice v1', capability: 'tts', voices: [{ id: 'alloy', name: 'Alloy' }], limits: { maxChars: 10 } },
    { id: 'ears-v1', name: 'Ears v1', capability: 'asr' },
  ]);
  assert.deepEqual(rows.map((r) => [r.capability, r.id, r.voices]), [
    ['tts', 'voice-v1', 'alloy = Alloy'],
    ['asr', 'ears-v1', ''],
  ]);
  rows.push({ capability: 'tts', id: '  ', name: 'ignored', voices: '' });
  const fields = draftToFields({ ...emptyDraft(), name: 'My TTS', api: 'openai-media', baseURL: 'https://x/v1', models: rows });
  assert.deepEqual(fields.models, [
    { id: 'voice-v1', name: 'Voice v1', capability: 'tts', voices: [{ id: 'alloy', name: 'Alloy' }] },
    { id: 'ears-v1', name: 'Ears v1', capability: 'asr' },
  ]);
});

test('an edit leaves the key alone when none is typed, and takes it away when asked', () => {
  const base = { ...emptyDraft(), name: 'A', api: 'openai-media', baseURL: 'https://x/v1', models: [] };
  assert.equal('key' in draftToFields({ ...base, key: '' }, 'a'), false);
  assert.equal(draftToFields({ ...base, key: 'sk-0123456789' }, 'a').key, 'sk-0123456789');
  assert.equal(draftToFields({ ...base, key: '', removeKey: true }, 'a').key, '');
  /* a new service with no key is a keyless one: no key field is sent */
  assert.equal('key' in draftToFields({ ...base, key: '' }, null), false);
});

test('a defined provider fills the form with what it declared', () => {
  const draft = draftFromProvider({
    id: 'my-tts', name: 'My TTS', defined: true, api: 'openai-media', baseURL: 'https://x/v1', env: 'MY_KEY', keysUrl: 'https://x/keys', last4: '6789',
    rawModels: [{ id: 'voice-v1', name: 'Voice v1', capability: 'tts', voices: [{ id: 'alloy', name: 'Alloy' }] }],
  });
  assert.deepEqual(draft, {
    name: 'My TTS', api: 'openai-media', baseURL: 'https://x/v1', apiKeyEnv: 'MY_KEY', keysUrl: 'https://x/keys', key: '', removeKey: false,
    models: [{ capability: 'tts', id: 'voice-v1', name: 'Voice v1', voices: 'alloy = Alloy' }],
  });
  /* a new service starts with one TTS row */
  assert.deepEqual(emptyDraft().models, [{ capability: 'tts', id: '', name: '', voices: '' }]);
});
