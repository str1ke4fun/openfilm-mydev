import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flatFromProvider, flatFromProviders, isBuiltIn } from './builtin.mjs';
import openai from '../openai.mjs';
import local from '../local.mjs';

test('a built-in provider becomes a flat entry with one model per capability', () => {
  const flat = flatFromProvider(openai);
  assert.equal(flat.id, 'openai');
  assert.equal(flat.api, 'builtin:openai');
  assert.equal(flat.origin, 'built-in');
  assert.ok(isBuiltIn(flat));
  assert.ok(flat.models.some((m) => m.capability === 'image'));
  assert.ok(flat.models.some((m) => m.capability === 'asr'));
  for (const model of flat.models) {
    assert.equal(model.cost.kind, 'metered');
    assert.equal(model.privacy, 'cloud');
  }
});

test('Local services are free and local, so a local-only request can match them', () => {
  const flat = flatFromProvider(local);
  assert.equal(flat.id, 'local');
  for (const model of flat.models) {
    assert.equal(model.cost.kind, 'free');
    assert.equal(model.privacy, 'local');
  }
});

test('a dialogue model keeps the flag the old TTS path reads, and the flat list keeps its order', () => {
  const flat = flatFromProvider({ id: 'x', models: { tts: [{ id: 'dialogue-1', dialogue: true }, { id: 'single-1' }] } });
  assert.deepEqual(flat.models.map((m) => m.id), ['dialogue-1', 'single-1']);
  assert.equal(flat.models[0].features.dialogue, true);
  assert.equal(flat.models[1].features, undefined);
});

test('many providers keep their order', () => {
  assert.deepEqual(flatFromProviders([openai, local]).map((p) => p.id), ['openai', 'local']);
});

test('a provider that serves a verb without naming a model gets one default candidate', () => {
  const flat = flatFromProvider({ id: 'azure', name: 'Azure', verbs: ['voice', 'tts'], models: {} });
  assert.deepEqual(flat.models.map((m) => m.capability), ['tts']);
  assert.equal(flat.models[0].id, '');
  assert.equal(flat.models[0].cost.kind, 'metered');
});
