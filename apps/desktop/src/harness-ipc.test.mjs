import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHarnessRuntime, dshCredentialRefs, harnessLaunchArgs, harnessLaunchEnv, openfilmKeyEnv, registerHarnessIpc } from './harness-ipc.mjs';
import { harnessKeys } from './harness-keys.mjs';
import { parseProviders } from './harness-profile.mjs';

const fixture = readFileSync(new URL('./fixtures/dsh-acp-dump.yml', import.meta.url), 'utf8');
const seal = (text) => Buffer.from(`sealed:${text}`);
const unseal = (data) => String(data).replace(/^sealed:/, '');

function runtimeFor(overrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'openfilm-harness-'));
  const empty = overrides.dump ?? (async () => fixture);
  return {
    dataDir,
    runtime: createHarnessRuntime({
      dataDir,
      profilePath: join(dataDir, '.dsh', 'profiles', 'acp', 'cordis.patch.yml'),
      profileDir: join(dataDir, '.dsh', 'profiles'),
      keys: harnessKeys({ file: join(dataDir, 'harness-keys.json'), seal, unseal }),
      detect: async () => ({ installed: true, cli: { path: 'C:\\Program Files\\DSH\\dsh.cmd' }, source: 'path' }),
      dump: empty,
      env: {},
      now: (() => { let t = 1_700_000_000_000; return () => (t += 1000); })(),
      probe: async ({ provider, key }) => ({ ok: true, latencyMs: 4, models: provider.models.map((m) => m.id), sawKey: Boolean(key) }),
      ...overrides,
    }),
  };
}

test('read maps the dump, key sources and last4 only, never a key', async () => {
  const { runtime } = runtimeFor();
  await runtime.setKey({ providerId: 'company-fatfish', key: 'sk-live-abcd1234' });
  const read = await runtime.read();
  assert.equal(read.ok, true);
  assert.equal(read.profile.providers.length, 3);
  const company = read.profile.providers.find((p) => p.id === 'company-fatfish');
  assert.equal(company.keyStatus, 'openfilm');
  assert.equal(company.last4, '1234');
  assert.equal(read.profile.providers.find((p) => p.id === 'testfatfish').keyStatus, 'missing');
  assert.equal(read.profile.path, join(runtime.dataDir, '.dsh', 'profiles', 'acp', 'cordis.patch.yml'));
  assert.doesNotMatch(JSON.stringify(read), /sk-live-abcd1234|sealed:/);
});

test('read says env when the provider apiKeyEnv is set in the environment', async () => {
  const { runtime } = runtimeFor({ env: { TESTFATFISH_API_KEY: 'sk-env-wxyz' } });
  const read = await runtime.read();
  const testfatfish = read.profile.providers.find((p) => p.id === 'testfatfish');
  assert.equal(testfatfish.keyStatus, 'env');
  assert.equal(testfatfish.last4, 'wxyz');
});

test('a missing harness is reported, not thrown at the page', async () => {
  const { runtime } = runtimeFor({ detect: async () => ({ installed: false, cli: null }) });
  const read = await runtime.read();
  assert.equal(read.ok, false);
  assert.equal(read.code, 'no-harness');
});

test('save writes the whole provider map, backs up, and detects an outside change', async () => {
  const { runtime } = runtimeFor();
  const read = await runtime.read();
  const providers = read.profile.providers.map((p) => (p.id === 'company-fatfish'
    ? {
        ...p,
        baseURL: 'https://moved.example.invalid/v1',
        models: p.models.map((model) => (model.id === 'deepseek-v4-1-flash-261017' ? { ...model, input: ['text', 'image'] } : model)),
      }
    : p));
  const saved = await runtime.save({ providers, defaultModel: read.profile.defaultModel, acpModel: read.profile.acpModel, sourceHash: read.profile.profileHash });
  assert.equal(saved.ok, true);
  const overlay = readFileSync(saved.overlayPath, 'utf8');
  for (const id of ['company-fatfish', 'testfatfish', 'local-tools']) assert.match(overlay, new RegExp(`${id}:`));
  assert.match(overlay, /https:\/\/moved\.example\.invalid\/v1/);
  assert.match(overlay, /input:\n\s+- text\n\s+- image/, 'a model capability survives the overlay write');
  assert.match(overlay, /# source: .*cordis\.patch\.yml/);
  assert.match(overlay, new RegExp(`# sourceHash: ${read.profile.profileHash}`));

  const second = await runtime.save({ providers, defaultModel: read.profile.defaultModel, acpModel: read.profile.acpModel, sourceHash: read.profile.profileHash });
  assert.equal(second.ok, true);
  assert.ok(second.backup, 'the previous overlay is kept');
  assert.ok(existsSync(second.backup));

  const conflicted = await runtime.save({ providers, defaultModel: read.profile.defaultModel, acpModel: read.profile.acpModel, sourceHash: 'not-the-source' });
  assert.equal(conflicted.ok, false);
  assert.equal(conflicted.code, 'conflict');
  assert.equal(conflicted.sourceHash, read.profile.profileHash);
});

test('the overlay keeps at most ten backups', async () => {
  const { runtime } = runtimeFor();
  const read = await runtime.read();
  for (let i = 0; i < 14; i++) {
    const ok = await runtime.save({ providers: read.profile.providers, defaultModel: read.profile.defaultModel, acpModel: read.profile.acpModel, sourceHash: read.profile.profileHash });
    assert.equal(ok.ok, true);
  }
  const backups = readdirSync(join(runtime.dataDir, 'harness')).filter((name) => name.includes('.bak-'));
  assert.ok(backups.length <= 10, `kept ${backups.length}`);
});

test('save rewrites the key env for a saved key, rejects unsafe addresses, and accepts loopback', async () => {
  const { runtime } = runtimeFor();
  const read = await runtime.read();
  await runtime.setKey({ providerId: 'company-fatfish', key: 'sk-live-abcd1234' });
  const saved = await runtime.save({ providers: read.profile.providers, defaultModel: read.profile.defaultModel, acpModel: read.profile.acpModel });
  assert.equal(saved.ok, true);
  const overlay = readFileSync(saved.overlayPath, 'utf8');
  assert.match(overlay, /apiKeyEnv: OPENFILM_DSH_COMPANY_FATFISH_[A-F0-9]{6}_API_KEY/);
  assert.doesNotMatch(overlay, /sk-live-abcd1234/);

  for (const baseURL of ['file:///etc/passwd', 'http://example.com/v1', 'https://user:pass@example.com/v1', 'data:text/plain,x']) {
    const bad = await runtime.save({ providers: [{ ...read.profile.providers[0], baseURL }], defaultModel: null, acpModel: null });
    assert.equal(bad.ok, false, baseURL);
    assert.equal(bad.code, 'invalid-provider', baseURL);
  }
  const local = await runtime.save({ providers: [{ ...read.profile.providers[0], baseURL: 'http://127.0.0.1:8787' }], defaultModel: null, acpModel: null });
  assert.equal(local.ok, true);
});

test('launch args and env follow the overlay and the saved keys, and never hardcode a path', async () => {
  const { runtime } = runtimeFor();
  assert.deepEqual(harnessLaunchArgs('claude', { overlayPath: 'x', exists: () => true }), []);
  assert.deepEqual(harnessLaunchArgs('deepseek', { overlayPath: 'x', exists: () => false }), []);
  assert.deepEqual(harnessLaunchArgs('deepseek', { overlayPath: 'x', exists: () => true }), ['--patch', 'x']);
  assert.deepEqual(harnessLaunchEnv('claude', { keys: { get: () => 'k' }, providers: [{ id: 'p' }] }), {});

  assert.equal(runtime.overlayPath.endsWith(join('harness', 'dsh-acp.patch.yml')), true);
  assert.equal(await runtime.launch('deepseek'), null);

  const read = await runtime.read();
  await runtime.save({ providers: read.profile.providers, defaultModel: read.profile.defaultModel, acpModel: read.profile.acpModel });
  const launch = await runtime.launch('deepseek');
  assert.deepEqual(launch.args, ['--patch', runtime.overlayPath]);
  assert.deepEqual(launch.env, {});

  await runtime.setKey({ providerId: 'company-fatfish', key: 'sk-live-abcd1234' });
  await runtime.save({ providers: read.profile.providers, defaultModel: read.profile.defaultModel, acpModel: read.profile.acpModel });
  const keyed = await runtime.launch('deepseek');
  const [keyName, keyValue] = Object.entries(keyed.env)[0];
  assert.match(keyName, /^OPENFILM_DSH_COMPANY_FATFISH_[A-F0-9]{6}_API_KEY$/);
  assert.equal(keyValue, 'sk-live-abcd1234');
  const profile = await runtime.read();
  assert.doesNotMatch(JSON.stringify(profile), /sk-live-abcd1234/);
  assert.match(openfilmKeyEnv({ id: 'my-provider' }), /^OPENFILM_DSH_MY_PROVIDER_[A-F0-9]{6}_API_KEY$/);
  assert.notEqual(openfilmKeyEnv({ id: 'a-b' }), openfilmKeyEnv({ id: 'a_b' }), 'punctuation must not merge two providers');
  assert.equal(openfilmKeyEnv({ id: 'p', apiKeyEnv: 'OPENFILM_DSH_ALREADY' }), 'OPENFILM_DSH_ALREADY');
});

test('read offers the built-in catalog and one save can apply it', async () => {
  const catalog = {
    version: 1,
    providers: [{ id: 'builtin', label: 'Built in', harness: ['deepseek'], api: 'openai-responses',
      baseURL: 'https://builtin.example.invalid/v1', apiKeyEnv: 'BUILTIN_API_KEY',
      models: [{ id: 'builtin-model' }], defaultModel: 'builtin-model', auth: 'prompt', default: true }],
  };
  const { runtime } = runtimeFor({ catalog });
  const read = await runtime.read();
  assert.equal(read.catalog.version, 1);
  assert.equal(read.catalog.providers[0].id, 'builtin');
  assert.doesNotMatch(JSON.stringify(read.catalog), /sk-|"key"\s*:/);
  const saved = await runtime.save({ applyCatalog: true });
  assert.equal(saved.ok, true);
  const after = await runtime.read();
  const builtin = after.profile.providers.find((provider) => provider.id === 'builtin');
  assert.ok(builtin);
  assert.equal(builtin.origin, 'openfilm');
  assert.equal(after.profile.providers.length, 4);
});

test('probe uses the stored key and only reports it was there', async () => {
  let seen = null;
  const { runtime } = runtimeFor({ probe: async (request) => { seen = request; return { ok: true, latencyMs: 3 }; } });
  const read = await runtime.read();
  await runtime.setKey({ providerId: 'company-fatfish', key: 'sk-live-abcd1234' });
  const result = await runtime.probe({ providerId: 'company-fatfish' });
  assert.equal(result.ok, true);
  assert.equal(seen.key, 'sk-live-abcd1234');
  assert.equal(seen.format, 'responses');
  assert.doesNotMatch(JSON.stringify(result), /sk-live-abcd1234/);
});

test('probe ignores a provider the page supplies; it only tests one from the saved profile', async () => {
  let seen = null;
  const { runtime } = runtimeFor({ probe: async (request) => { seen = request; return { ok: true }; } });
  await runtime.setKey({ providerId: 'company-fatfish', key: 'sk-live-abcd1234' });
  const read = await runtime.read();
  const saved = read.profile.providers.find((p) => p.id === 'company-fatfish');
  const result = await runtime.probe({
    providerId: 'company-fatfish',
    provider: { id: 'company-fatfish', baseURL: 'https://evil.example', apiKeyEnv: 'AWS_SECRET_ACCESS_KEY' },
  });
  assert.equal(result.ok, true);
  assert.equal(seen.baseURL, saved.baseURL, 'the saved address, not the page\'s');
  assert.equal(seen.key, 'sk-live-abcd1234', 'the stored key, not an environment variable');
});

test('probe uses an env key only for a DSH-owned provider whose variable is unchanged', async () => {
  let seen = null;
  const { runtime } = runtimeFor({ env: { TESTFATFISH_API_KEY: 'sk-env-wxyz' }, probe: async (request) => { seen = request; return { ok: true }; } });
  const result = await runtime.probe({ providerId: 'testfatfish' });
  assert.equal(result.ok, true);
  assert.equal(seen.key, 'sk-env-wxyz');
  /* a page that saves a different apiKeyEnv for that provider does not get that variable sent */
  await runtime.save({ providers: (await runtime.read()).profile.providers.map((p) => p.id === 'testfatfish' ? { ...p, apiKeyEnv: 'AWS_SECRET_ACCESS_KEY' } : p) });
  const again = await runtime.probe({ providerId: 'testfatfish' });
  assert.equal(again.ok, false);
  assert.equal(again.code, 'key-missing');
});

test('a key with a non-ASCII character is refused when saved and never reaches an HTTP header', async () => {
  let seen = null;
  const { runtime, dataDir } = runtimeFor({ probe: async (request) => { seen = request; return { ok: true }; } });
  const refused = await runtime.setKey({ providerId: 'company-fatfish', key: '公司肥鱼密钥-1234' });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'invalid-key');

  /* an older build could have stored one: probe must still answer a sentence, not a ByteString error */
  harnessKeys({ file: join(dataDir, 'harness-keys.json'), seal, unseal }).set('deepseek', 'company-fatfish', '公司肥鱼密钥-1234');
  const probed = await runtime.probe({ providerId: 'company-fatfish' });
  assert.equal(probed.ok, false);
  assert.equal(probed.code, 'invalid-key');
  assert.equal(seen, null, 'no request was sent with a header it cannot carry');
});

test('sync writes the desktop profile with a backup; backup keeps the current overlay', async () => {
  const { runtime } = runtimeFor();
  const read = await runtime.read();
  await runtime.save({ providers: read.profile.providers, defaultModel: read.profile.defaultModel, acpModel: read.profile.acpModel });
  const targetDir = join(runtime.dataDir, '.dsh', 'profiles', 'desktop');
  mkdirSync(targetDir, { recursive: true });
  writeFileSync(join(targetDir, 'cordis.patch.yml'), 'old: true\n');
  const synced = await runtime.sync({ from: 'acp', to: 'desktop' });
  assert.equal(synced.ok, true);
  assert.ok(existsSync(synced.path));
  assert.ok(synced.backup && existsSync(synced.backup));
  assert.match(readFileSync(synced.path, 'utf8'), /company-fatfish/);

  const manual = await runtime.backup();
  assert.equal(manual.ok, true);
  assert.ok(existsSync(manual.path));
});

test('sync before any overlay is saved says so and writes nothing', async () => {
  const { runtime } = runtimeFor();
  const synced = await runtime.sync({ from: 'acp', to: 'desktop' });
  assert.equal(synced.ok, false);
  assert.equal(synced.code, 'no-overlay');
  assert.equal(existsSync(join(runtime.dataDir, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml')), false);
});

test('sync only runs acp → desktop and leaves the target alone otherwise', async () => {
  const { runtime } = runtimeFor();
  const read = await runtime.read();
  const saved = await runtime.save({ providers: read.profile.providers, defaultModel: read.profile.defaultModel, acpModel: read.profile.acpModel });
  const before = readFileSync(saved.overlayPath, 'utf8');
  const refused = await runtime.sync({ from: 'desktop', to: 'acp' });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'invalid-provider');
  assert.equal(readFileSync(saved.overlayPath, 'utf8'), before, 'the overlay is untouched');
  assert.equal(existsSync(join(runtime.dataDir, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml')), false);
});

test('sync writes variable names, never the keys themselves, and no backup without a previous file', async () => {
  const { runtime } = runtimeFor();
  await runtime.setKey({ providerId: 'company-fatfish', key: 'sk-live-abcd1234' });
  const read = await runtime.read();
  await runtime.save({ providers: read.profile.providers, defaultModel: read.profile.defaultModel, acpModel: read.profile.acpModel });
  const synced = await runtime.sync({ from: 'acp', to: 'desktop' });
  assert.equal(synced.ok, true);
  assert.equal(synced.backup, null, 'nothing to back up on the first sync');
  const text = readFileSync(synced.path, 'utf8');
  assert.doesNotMatch(text, /sk-live-abcd1234|sealed:/);
  assert.match(text, /OPENFILM_DSH_COMPANY_FATFISH_[0-9A-F]{6}_API_KEY/);
});

test('the IPC channels use the trusted-sender check and return redacted errors', async () => {
  const { runtime } = runtimeFor();
  const handlers = new Map();
  registerHarnessIpc({ handle: (channel, fn) => handlers.set(channel, fn) }, { harness: runtime, trusted: (event) => event?.page === 'studio' });
  for (const channel of ['desktop:harness:read', 'desktop:harness:save', 'desktop:harness:probe', 'desktop:harness:key', 'desktop:harness:sync', 'desktop:harness:backup']) {
    assert.equal(typeof handlers.get(channel), 'function', channel);
  }
  const call = (channel, opts) => handlers.get(channel)({ page: 'studio' }, opts);
  await assert.rejects(() => handlers.get('desktop:harness:read')({ page: 'other' }), /not the page/);
  const read = await call('desktop:harness:read', {});
  assert.equal(read.ok, true);
  const key = await call('desktop:harness:key', { providerId: 'company-fatfish', key: 'sk-live-abcd1234' });
  assert.deepEqual(key, { ok: true, last4: '1234' });
  const failed = await call('desktop:harness:save', { providers: [{ id: 'p', baseURL: 'https://user:pass@example.invalid', models: [] }] });
  assert.equal(failed.ok, false);
  assert.doesNotMatch(JSON.stringify(failed), /user:pass/);
});

test('DSH credential refs are names only, from a list or a map, and their values never come back', () => {
  const home = mkdtempSync(join(tmpdir(), 'openfilm-dsh-home-'));
  mkdirSync(join(home, '.dsh'), { recursive: true });
  writeFileSync(join(home, '.dsh', '.credentials.yaml'), 'refs: [FATFISH_API_KEY, OTHER_KEY]\n');
  assert.deepEqual([...dshCredentialRefs({ home })], ['FATFISH_API_KEY', 'OTHER_KEY']);
  writeFileSync(join(home, '.dsh', '.credentials.yaml'), 'refs:\n  FATFISH_API_KEY: sk-really-secret-value\n');
  const refs = dshCredentialRefs({ home });
  assert.deepEqual([...refs], ['FATFISH_API_KEY']);
  assert.doesNotMatch(JSON.stringify([...refs]), /sk-really-secret-value/);
});

test('a missing or unreadable credentials file is no refs at all', () => {
  const home = mkdtempSync(join(tmpdir(), 'openfilm-dsh-home-'));
  assert.equal(dshCredentialRefs({ home }).size, 0);
  mkdirSync(join(home, '.dsh'), { recursive: true });
  writeFileSync(join(home, '.dsh', '.credentials.yaml'), 'not: [valid');
  assert.equal(dshCredentialRefs({ home }).size, 0);
});

test('addProvider keeps every provider, stores the key, and probes the new one', async () => {
  const { runtime } = runtimeFor();
  const read = await runtime.read();
  const added = await runtime.addProvider({
    provider: { id: 'newco', displayName: 'New Co', api: 'openai-responses', baseURL: 'https://new.example.invalid/v1', models: [{ id: 'new-model' }] },
    apiKey: 'sk-fake-newco-4321',
    defaultModel: { provider: 'newco', model: 'new-model' },
    sourceHash: read.profile.profileHash,
  });
  assert.equal(added.ok, true, added.error);
  assert.equal(added.providerId, 'newco');
  assert.equal(added.probe.ok, true);
  assert.deepEqual(added.probe.models, ['new-model']);
  const overlay = readFileSync(runtime.overlayPath, 'utf8');
  for (const id of ['company-fatfish', 'testfatfish', 'local-tools', 'newco']) assert.match(overlay, new RegExp(`${id}:`));
  assert.doesNotMatch(overlay, /sk-fake-newco-4321/);
  assert.doesNotMatch(JSON.stringify(added), /sk-fake-newco-4321|sealed:/);
  const after = await runtime.read();
  assert.equal(after.profile.providers.find((p) => p.id === 'newco').keyStatus, 'openfilm');
  assert.deepEqual(after.profile.defaultModel, { provider: 'newco', model: 'new-model' });
});

test('addProvider with a stale source hash writes nothing and keeps no key', async () => {
  const { runtime } = runtimeFor();
  await runtime.read();
  const conflicted = await runtime.addProvider({
    provider: { id: 'newco', baseURL: 'https://new.example.invalid/v1', models: [{ id: 'new-model' }] },
    apiKey: 'sk-fake-newco-4321',
    defaultModel: { provider: 'newco', model: 'new-model' },
    sourceHash: 'stale-hash',
  });
  assert.equal(conflicted.ok, false);
  assert.equal(conflicted.code, 'conflict');
  assert.equal(existsSync(runtime.overlayPath), false);
  const after = await runtime.read();
  assert.equal(after.profile.providers.find((p) => p.id === 'newco'), undefined);
});

test('addProvider refuses an address a key may not be sent to, before any write', async () => {
  const { runtime } = runtimeFor();
  const read = await runtime.read();
  const refused = await runtime.addProvider({
    provider: { id: 'newco', baseURL: 'http://example.com/v1', models: [{ id: 'new-model' }] },
    apiKey: 'sk-fake-newco-4321',
    defaultModel: { provider: 'newco', model: 'new-model' },
    sourceHash: read.profile.profileHash,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'invalid-provider');
  assert.equal(existsSync(runtime.overlayPath), false);
});

test('removeProvider drops one provider and its key, and the others stay', async () => {
  const { runtime } = runtimeFor();
  const read = await runtime.read();
  await runtime.addProvider({
    provider: { id: 'newco', baseURL: 'https://new.example.invalid/v1', models: [{ id: 'new-model' }] },
    apiKey: 'sk-fake-newco-4321',
    defaultModel: { provider: 'company-fatfish', model: 'deepseek-v4-1-flash-261017' },
    sourceHash: read.profile.profileHash,
  });
  const removed = await runtime.removeProvider({ providerId: 'newco' });
  assert.equal(removed.ok, true, removed.error);
  const after = await runtime.read();
  assert.equal(after.profile.providers.find((p) => p.id === 'newco'), undefined);
  assert.deepEqual(after.profile.providers.map((p) => p.id).sort(), ['company-fatfish', 'local-tools', 'testfatfish']);
  const probed = await runtime.probe({ providerId: 'newco' });
  assert.equal(probed.code, 'provider-missing');
});

test('removing the only overlay provider deletes the overlay instead of writing an empty one', async () => {
  const empty = ['- id: llm-pi-ai', '  config:', '    providers: {}', ''].join('\n');
  const { runtime } = runtimeFor({ dump: async () => empty });
  const added = await runtime.addProvider({
    provider: { id: 'solo', baseURL: 'https://solo.example.invalid/v1', models: [{ id: 'solo-model' }] },
    apiKey: 'sk-fake-solo-9999',
    defaultModel: { provider: 'solo', model: 'solo-model' },
  });
  assert.equal(added.ok, true, added.error);
  const removed = await runtime.removeProvider({ providerId: 'solo' });
  assert.equal(removed.ok, true, removed.error);
  assert.equal(removed.overlayPath, null);
  assert.equal(existsSync(runtime.overlayPath), false);
  assert.ok(removed.backup && existsSync(removed.backup));
  assert.equal((await runtime.read()).profile.providers.length, 0);
});

test('the add and remove provider channels are registered too', async () => {
  const { runtime } = runtimeFor();
  const handlers = new Map();
  registerHarnessIpc({ handle: (channel, fn) => handlers.set(channel, fn) }, { harness: runtime, trusted: (event) => event?.page === 'studio' });
  for (const channel of ['desktop:harness:add-provider', 'desktop:harness:remove-provider']) {
    assert.equal(typeof handlers.get(channel), 'function', channel);
  }
});
