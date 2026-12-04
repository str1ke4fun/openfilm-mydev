import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProviderApply } from './provider-apply.mjs';

/** The router over fakes: each destination records what it was asked to write. */
function apply(over = {}) {
  const calls = { harness: [], roster: [], modelPlatform: [] };
  const app = createProviderApply({
    harness: { addProvider: async (options) => { calls.harness.push(options); return { ok: true, providerId: options.provider.id, overlayPath: 'C:\\data\\harness\\dsh-acp.patch.yml', sourceHash: 'saved-hash', probe: { ok: true } }; } },
    roster: { saveOwnModel: async (config) => { calls.roster.push(config); return { ok: true, id: 'own-1' }; } },
    modelPlatform: {
      saveProfile: (input) => { calls.modelPlatform.push(['save', input]); return { ok: true, profile: { id: 'of:claude:x' } }; },
      switchProfile: async (id, profileId) => { calls.modelPlatform.push(['switch', id, profileId]); return { ok: true, file: 'C:\\data\\platform\\settings.json', backup: 'C:\\data\\backups\\settings.json' }; },
      switchDshProvider: async (profileId, providerId, model) => { calls.modelPlatform.push(['use-dsh', profileId, providerId, model]); return { ok: true, list: { version: 1, harnesses: [] } }; },
    },
    ...over,
  });
  return { app, calls };
}

const draft = (over = {}) => ({
  harnessId: 'deepseek',
  destination: 'openfilm-overlay',
  provider: { id: 'newco', displayName: 'New Co', api: 'openai-responses', baseURL: 'https://api.example.invalid/v1', model: 'new-model' },
  key: 'sk-fake-apply-1234',
  sourceHash: 'read-hash',
  ...over,
});

test('the DSH overlay destination merges one provider and never echoes the key', async () => {
  const { app, calls } = apply();
  const result = await app.apply(draft());
  assert.equal(result.ok, true, result.error);
  assert.equal(result.providerId, 'newco');
  assert.equal(result.probe.ok, true);
  assert.equal(calls.harness.length, 1);
  assert.deepEqual(calls.harness[0].defaultModel, { provider: 'newco', model: 'new-model' });
  assert.deepEqual(calls.harness[0].provider.models, [{ id: 'new-model' }]);
  assert.equal(calls.harness[0].apiKey, 'sk-fake-apply-1234');
  assert.equal(calls.harness[0].sourceHash, 'read-hash');
  assert.doesNotMatch(JSON.stringify(result), /sk-fake-apply-1234/);
});

test('the DSH overlay records whether the model reads pictures', async () => {
  for (const [images, input] of [[true, ['text', 'image']], [false, ['text']]]) {
    const { app, calls } = apply();
    const result = await app.apply(draft({ provider: { ...draft().provider, images } }));
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(calls.harness[0].provider.models, [{ id: 'new-model', input }]);
  }
  const { app, calls } = apply();
  const bad = await app.apply(draft({ provider: { ...draft().provider, images: 'yes' } }));
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'invalid-provider');
  assert.equal(calls.harness.length, 0);
});

test('the BYOK destination maps the API format and probes through the roster', async () => {
  for (const [api, format] of [['anthropic-messages', 'anthropic'], ['openai-completions', 'chat'], ['openai-responses', 'responses']]) {
    const { app, calls } = apply();
    const result = await app.apply(draft({ harnessId: 'claude', destination: 'openfilm-byok', provider: { ...draft().provider, api } }));
    assert.equal(result.ok, true, result.error);
    assert.equal(calls.roster[0].format, format);
    assert.equal(calls.roster[0].baseUrl, 'https://api.example.invalid/v1');
    assert.equal(calls.roster[0].model, 'new-model');
    assert.equal(calls.roster[0].key, 'sk-fake-apply-1234');
    assert.equal(result.modelId, 'own-1');
    assert.equal(calls.harness.length + calls.modelPlatform.length, 0);
  }
});

test('the WorkBuddy built-in destination copies the stored model without asking for a key', async () => {
  const { app, calls } = apply({
    workbuddyModels: { read: (id) => (id === 'claude-opus-5-5'
      ? { ok: true, entry: { name: 'Claude Opus', baseURL: 'https://api.example.com', model: 'claude-opus-5-5', key: 'sk-workbuddy-stored' } }
      : { ok: false, code: 'model-gone', error: 'That WorkBuddy model does not exist any more.' }) },
  });
  const result = await app.apply({ harnessId: 'workbuddy', destination: 'workbuddy-builtin', provider: { id: 'claude-opus-5-5', api: 'anthropic-messages' }, key: '' });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(calls.roster[0], {
    name: 'Claude Opus', format: 'anthropic', baseUrl: 'https://api.example.com', model: 'claude-opus-5-5', key: 'sk-workbuddy-stored',
  });
  assert.equal(result.providerId, 'claude-opus-5-5');
  assert.equal(result.model, 'claude-opus-5-5');
  assert.equal(result.modelId, 'own-1');
  assert.doesNotMatch(JSON.stringify(result), /sk-workbuddy-stored/);
});

test('a WorkBuddy model that is gone or keyless is reported, and nothing is written', async () => {
  for (const [read, code] of [
    [() => ({ ok: false, code: 'model-gone', error: 'That WorkBuddy model does not exist any more.' }), 'model-gone'],
    [() => ({ ok: false, code: 'key-missing', error: 'That WorkBuddy model has no stored key.' }), 'key-missing'],
    [() => ({ ok: true, entry: { name: 'No address', baseURL: '', model: 'm', key: 'sk-x' } }), 'invalid-provider'],
  ]) {
    const { app, calls } = apply({ workbuddyModels: { read } });
    const result = await app.apply({ harnessId: 'workbuddy', destination: 'workbuddy-builtin', provider: { id: 'x' }, key: '' });
    assert.equal(result.ok, false);
    assert.equal(result.code, code);
    assert.equal(calls.roster.length, 0);
  }
});

test('a built-in model destination on another harness is refused', async () => {
  const { app, calls } = apply();
  const result = await app.apply({ harnessId: 'deepseek', destination: 'workbuddy-builtin', provider: { id: 'x' }, key: '' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'unsupported');
  assert.equal(calls.harness.length + calls.roster.length, 0);
});

test('a DSH provider the person already configured is applied without a key', async () => {
  const { app, calls } = apply();
  const result = await app.apply({
    harnessId: 'deepseek', destination: 'dsh-existing',
    provider: { id: 'grok-lt', profileId: 'desktop', model: 'grok-4.7' }, key: '',
  });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(calls.modelPlatform, [['use-dsh', 'desktop', 'grok-lt', 'grok-4.7']]);
  assert.equal(result.profileId, 'desktop');
  assert.equal(result.providerId, 'grok-lt');
  assert.equal(result.model, 'grok-4.7');
  assert.equal(calls.harness.length + calls.roster.length, 0);
});

test('a DSH existing-provider request names a profile, a provider and a model', async () => {
  const { app, calls } = apply();
  for (const provider of [{}, { id: 'grok-lt', profileId: 'desktop' }, { id: 'grok-lt', model: 'grok-4.7' }]) {
    const result = await app.apply({ harnessId: 'deepseek', destination: 'dsh-existing', provider, key: '' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'invalid-provider');
  }
  const wrong = await app.apply({ harnessId: 'claude', destination: 'dsh-existing', provider: { id: 'x', profileId: 'p', model: 'm' }, key: '' });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.code, 'unsupported');
  assert.equal(calls.modelPlatform.length, 0);
});

test('the model-platform destination saves the profile and makes it current', async () => {
  const { app, calls } = apply();
  const result = await app.apply(draft({ harnessId: 'claude', destination: 'model-platform', provider: { ...draft().provider, api: 'anthropic-messages' } }));
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(calls.modelPlatform[0], ['save', {
    harness: 'claude', name: 'New Co', api: 'anthropic-messages',
    baseURL: 'https://api.example.invalid/v1', models: ['new-model'], defaultModel: 'new-model',
    key: 'sk-fake-apply-1234',
  }]);
  assert.deepEqual(calls.modelPlatform[1], ['switch', 'claude', 'of:claude:x']);
  assert.equal(result.file, 'C:\\data\\platform\\settings.json');
});

test('Claude Code and Codex get their own default API when the draft names none', async () => {
  for (const [harnessId, api] of [['claude', 'anthropic-messages'], ['codex', 'openai-responses']]) {
    const { app, calls } = apply();
    const result = await app.apply(draft({ harnessId, destination: 'model-platform', provider: { ...draft().provider, api: '' } }));
    assert.equal(result.ok, true, result.error);
    assert.equal(calls.modelPlatform[0][1].api, api);
  }
});

test('a destination OpenFilm does not write is refused, and nothing is called', async () => {
  for (const destination of ['model-platform-deepseek', 'workbuddy-config', 'qoder-config', 'somewhere']) {
    const { app, calls } = apply();
    const result = await app.apply(draft({ destination }));
    assert.equal(result.ok, false, destination);
    assert.equal(calls.harness.length + calls.roster.length + calls.modelPlatform.length, 0, destination);
  }
  const { app } = apply();
  const result = await app.apply(draft({ harnessId: 'deepseek', destination: 'model-platform' }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'unsupported');
});

test('the draft is checked before any write: address, model and key', async () => {
  const bad = [
    [{ provider: { ...draft().provider, baseURL: 'http://example.com/v1' } }, 'invalid-provider'],
    [{ provider: { ...draft().provider, baseURL: 'file:///etc/passwd' } }, 'invalid-provider'],
    [{ provider: { ...draft().provider, model: '' } }, 'invalid-provider'],
    [{ key: '' }, 'invalid-key'],
    [{ key: '   ' }, 'invalid-key'],
    [{ key: 'sk-\ngap' }, 'invalid-key'],
  ];
  for (const [over, code] of bad) {
    const { app, calls } = apply();
    const result = await app.apply(draft(over));
    assert.equal(result.ok, false, JSON.stringify(over));
    assert.equal(result.code, code, JSON.stringify(over));
    assert.equal(calls.harness.length + calls.roster.length + calls.modelPlatform.length, 0);
  }
  const { app } = apply();
  const loopback = await app.apply(draft({ provider: { ...draft().provider, baseURL: 'http://127.0.0.1:8787' } }));
  assert.equal(loopback.ok, true, loopback.error);
});

test('a destination failure comes back redacted and keeps its code', async () => {
  const { app } = apply({
    harness: { addProvider: async () => ({ ok: false, code: 'probe-failed', error: 'the provider said Bearer sk-abcdefghijkl was bad' }) },
  });
  const result = await app.apply(draft());
  assert.equal(result.ok, false);
  assert.equal(result.code, 'probe-failed');
  assert.match(result.error, /\[redacted\]/);
  assert.doesNotMatch(JSON.stringify(result), /sk-abcdefghijkl/);
});

test('a router with no DSH runtime reports the destination as unsupported', async () => {
  const { app } = apply({ harness: null });
  const result = await app.apply(draft());
  assert.equal(result.ok, false);
  assert.equal(result.code, 'unsupported');
});
