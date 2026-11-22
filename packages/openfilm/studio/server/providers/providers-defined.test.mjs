import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startStudio } from '../server.mjs';

/* OpenFilm's service is asked what it offers: nowhere here (a port that refuses at once) */
process.env.OPENFILM_API_URL ??= 'http://127.0.0.1:9';

let studio;
before(async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'of-defined-'));
  process.env.OPENFILM_HOME = join(scratch, 'home');
  process.env.OPENFILM_LIBRARY = join(scratch, 'library');
  process.env.OPENFILM_SAVED = join(scratch, 'saved');
  for (const name of ['OPENAI_API_KEY', 'ELEVENLABS_API_KEY', 'FAL_KEY', 'MY_TTS_API_KEY']) delete process.env[name];
  studio = await startStudio({ port: 0, openBrowser: () => {} });
});
after(() => studio.close());

const api = (path, { method = 'GET', body } = {}) => fetch(`${studio.origin}${path}`, {
  method, headers: { 'x-studio-key': studio.key, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
});

const definition = (patch = {}) => ({
  name: 'My TTS', api: 'openai-media', baseURL: 'http://127.0.0.1:9/v1', key: 'sk-my-tts-0123456789',
  models: [{
    id: 'voice-v1', name: 'Voice v1', capability: 'tts',
    voices: [{ id: 'alloy', name: 'Alloy', language: 'en-US', gender: 'n' }, { id: 'zh-female', name: '中文女声', language: 'zh-CN', gender: 'f' }],
  }],
  ...patch,
});

test('a defined media service: added, connected, chosen, edited, and removed with everything that named it', async () => {
  let res = await api('/api/providers/defined', { method: 'POST', body: definition() });
  let text = await res.text();
  assert.equal(res.status, 200, text);
  assert.ok(!text.includes('sk-my-tts-0123456789'), 'the key never comes back');
  let state = JSON.parse(text);
  let mine = state.providers.find((p) => p.id === 'my-tts');
  assert.deepEqual([mine.name, mine.api, mine.baseURL, mine.defined, mine.source, mine.last4], ['My TTS', 'openai-media', 'http://127.0.0.1:9/v1', true, 'file', '6789']);
  assert.deepEqual(mine.verbs, ['tts', 'voice']);
  assert.deepEqual(mine.models.tts, [{ id: 'voice-v1', name: 'Voice v1' }]);
  assert.deepEqual(mine.rawModels[0].voices.map((v) => v.id), ['alloy', 'zh-female']);

  /* its voices are in the library, reachable with its own key */
  const voices = await (await api('/api/library/voices')).json();
  const service = voices.providers.find((p) => p.id === 'my-tts');
  assert.deepEqual(service, { id: 'my-tts', name: 'My TTS', models: [{ id: 'voice-v1', name: 'Voice v1' }] });
  assert.deepEqual(voices.voices.filter((v) => v.provider === 'my-tts').map((v) => [v.id, v.name, v.language]), [['alloy', 'Alloy', 'en-US'], ['zh-female', '中文女声', 'zh-CN']]);

  /* it can be chosen for voice-over, and with its model */
  state = await (await api('/api/providers/use', { method: 'PUT', body: { verb: 'tts', provider: 'my-tts', model: 'voice-v1' } })).json();
  assert.deepEqual([state.use.tts, state.model.tts], ['my-tts', 'voice-v1']);

  /* an edit without a key keeps it; its models and voices change */
  res = await api('/api/providers/defined/my-tts', {
    method: 'PUT',
    body: definition({ name: 'My TTS 2', key: undefined, models: [{ id: 'voice-v2', name: 'Voice v2', capability: 'tts', voices: [{ id: 'nova', name: 'Nova' }] }] }),
  });
  text = await res.text();
  assert.equal(res.status, 200, text);
  state = JSON.parse(text);
  mine = state.providers.find((p) => p.id === 'my-tts');
  assert.deepEqual([mine.name, mine.last4, mine.models.tts[0].id], ['My TTS 2', '6789', 'voice-v2']);
  const after = await (await api('/api/library/voices')).json();
  assert.deepEqual(after.voices.filter((v) => v.provider === 'my-tts').map((v) => v.id), ['nova']);

  /* removed: the service, its key, its choice and its voices go */
  state = await (await api('/api/providers/defined/my-tts', { method: 'DELETE' })).json();
  assert.equal(state.providers.some((p) => p.id === 'my-tts'), false);
  assert.equal(state.use.tts, null);
  const gone = await (await api('/api/library/voices')).json();
  assert.equal(gone.providers.some((p) => p.id === 'my-tts'), false);
  assert.equal(gone.voices.some((v) => v.provider === 'my-tts'), false);
});

test('a defined service that names no key variable connects in one click, like a local one', async () => {
  let state = await (await api('/api/providers/defined', {
    method: 'POST',
    body: { name: 'Local TTS', api: 'openai-media', baseURL: 'http://127.0.0.1:9/v1', models: [{ id: 'local-voice', name: 'Local Voice', capability: 'tts' }] },
  })).json();
  let mine = state.providers.find((p) => p.id === 'local-tts');
  assert.deepEqual([mine.keyless, mine.source, mine.env], [true, null, '']);
  state = await (await api('/api/providers/local-tts/key', { method: 'PUT', body: { key: '' } })).json();
  mine = state.providers.find((p) => p.id === 'local-tts');
  assert.deepEqual([mine.source, mine.last4], ['file', null]);
  /* with no choice yet, connecting it lets it take voice-over (the header's rule) */
  assert.equal(state.use.tts, 'local-tts');
  state = await (await api('/api/providers/defined/local-tts', { method: 'DELETE' })).json();
  assert.equal(state.providers.some((p) => p.id === 'local-tts'), false);
});

test('what a page sends is refused with a sentence: a bad address, protocol, key or model list', async () => {
  const cases = [
    [{ baseURL: 'http://tts.example.com/v1' }, /https|localhost|127\.0\.0\.1/i],
    [{ api: 'vendor-private' }, /adapter|protocol/i],
    [{ key: 'short' }, /key/i],
    [{ models: [] }, /model/i],
    [{ models: [{ id: 'a', capability: 'tts' }, { id: 'a', capability: 'asr' }] }, /twice/i],
  ];
  for (const [patch, why] of cases) {
    const res = await api('/api/providers/defined', { method: 'POST', body: definition(patch) });
    assert.equal(res.status, 400, JSON.stringify(patch));
    assert.match((await res.json()).error, why);
  }
  /* a built-in id is not a person's to redefine */
  const taken = await api('/api/providers/defined', { method: 'POST', body: definition({ id: 'elevenlabs' }) });
  assert.equal(taken.status, 400);
  assert.match((await taken.json()).error, /already/);
  /* editing one that is not there is not a create */
  assert.equal((await api('/api/providers/defined/nope', { method: 'PUT', body: definition() })).status, 404);
});
