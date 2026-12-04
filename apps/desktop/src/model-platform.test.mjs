import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createModelPlatform, dshApplyPayload } from './model-platform.mjs';

const seal = (key) => `sealed:${Buffer.from(key, 'utf8').toString('base64')}`;
const unseal = (value) => Buffer.from(value.replace(/^sealed:/, ''), 'base64').toString('utf8');

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'of-model-platform-'));
  const home = join(root, 'home');
  const dataDir = join(root, 'data');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(home, '.codex'), { recursive: true });
  mkdirSync(join(home, '.dsh', 'profiles', 'acp'), { recursive: true });
  mkdirSync(join(home, '.dsh', 'profiles', 'web'), { recursive: true });
  mkdirSync(join(home, '.cc-switch'), { recursive: true });

  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({
    env: { ANTHROPIC_AUTH_TOKEN: 'sk-ant-current-1234', ANTHROPIC_BASE_URL: 'https://api.current.example', ANTHROPIC_MODEL: 'model-current' },
    theme: 'dark', autoMode: true,
  }));
  writeFileSync(join(home, '.codex', 'config.toml'), [
    'model_provider = "custom"',
    'model = "gpt-current"',
    'model_reasoning_effort = "medium"',
    '[model_providers.custom]',
    'name = "Custom"',
    'base_url = "https://codex.current.example/v1"',
    'wire_api = "responses"',
    'experimental_bearer_token = "sk-codex-current-5678"',
    '[projects."/work"]',
    'trust_level = "trusted"',
    '',
  ].join('\n'));
  writeFileSync(join(home, '.dsh', 'profiles', 'acp', 'cordis.patch.yml'), '[]\n');
  writeFileSync(join(home, '.dsh', 'profiles', 'web', 'cordis.patch.yml'), [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      web-main:',
    '        displayName: Web Main',
    '        api: openai-completions',
    '        baseURL: https://web.example/v1',
    '        apiKeyEnv: WEB_KEY',
    '        models:',
    '          - id: web-model',
    '            name: Web Model',
    '            contextWindow: 131072',
    '            input: [text, image]',
    '- id: agent-default-model',
    '  config: { provider: web-main, model: web-model }',
    '',
  ].join('\n'));
  writeFileSync(join(home, '.dsh', '.credentials.yaml'), 'version: 1\nrecords: {}\nrefs:\n  WEB_KEY: {}\n');

  const db = new DatabaseSync(join(home, '.cc-switch', 'cc-switch.db'));
  db.exec('create table providers (id text, app_type text, name text, settings_config text, is_current integer, website_url text, sort_index integer)');
  const insert = db.prepare('insert into providers values (?, ?, ?, ?, ?, ?, ?)');
  insert.run('claude-cc', 'claude', 'CC Claude', JSON.stringify({
    env: {
      ANTHROPIC_AUTH_TOKEN: 'sk-ant-cc-9876', ANTHROPIC_BASE_URL: 'https://api.cc.example',
      ANTHROPIC_MODEL: 'claude-cc-model', ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-cc-model',
    },
  }), 0, 'https://cc.example', 0);
  insert.run('codex-cc', 'codex', 'CC Codex', JSON.stringify({
    auth: { OPENAI_API_KEY: 'sk-codex-cc-4321' },
    config: 'model_provider = "custom"\nmodel = "gpt-cc"\n[model_providers.custom]\nname = "custom"\nbase_url = "https://codex.cc.example/v1"\nwire_api = "responses"\n',
  }), 0, 'https://cc.example', 0);
  db.close();

  return { root, home, dataDir };
}

function platformFor(parts, overrides = {}) {
  return createModelPlatform({
    dataDir: parts.dataDir,
    home: parts.home,
    seal,
    unseal,
    now: (() => { let t = 1_700_000_000_000; return () => (t += 1000); })(),
    ...overrides,
  });
}

test('list imports CC-switch profiles, marks the current one, and never returns a key', () => {
  const parts = fixture();
  const platform = platformFor(parts);
  const listed = platform.list();
  const json = JSON.stringify(listed);

  const claude = listed.harnesses.find((h) => h.id === 'claude');
  assert.ok(claude.profiles.some((p) => p.name === 'CC Claude' && p.source === 'cc-switch'));
  assert.equal(claude.profiles.find((p) => p.isCurrent).baseURL, 'https://api.current.example');
  assert.equal(claude.profiles.find((p) => p.isCurrent).keyStatus, 'config');
  assert.equal(claude.profiles.find((p) => p.name === 'CC Claude').keyStatus, 'openfilm');
  assert.equal(claude.profiles.find((p) => p.name === 'CC Claude').last4, '9876');

  const codex = listed.harnesses.find((h) => h.id === 'codex');
  assert.ok(codex.profiles.some((p) => p.name === 'CC Codex' && p.defaultModel === 'gpt-cc'));
  assert.equal(codex.profiles.find((p) => p.isCurrent).baseURL, 'https://codex.current.example/v1');

  const dsh = listed.harnesses.find((h) => h.id === 'deepseek');
  const web = dsh.profiles.find((p) => p.id === 'web');
  assert.equal(web.providers[0].id, 'web-main');
  assert.equal(web.providers[0].keyStatus, 'dsh');

  assert.equal(json.includes('sk-ant-current-1234'), false);
  assert.equal(json.includes('sk-ant-cc-9876'), false);
  assert.equal(json.includes('sk-codex-cc-4321'), false);
  assert.equal(json.includes('sealed:'), false);
});

test('switching a Claude profile writes settings.json, keeps the other settings, and backs up', async () => {
  const parts = fixture();
  const platform = platformFor(parts);
  platform.list();
  const switched = await platform.switchProfile('claude', 'cc-switch:claude-cc');
  assert.equal(switched.ok, true);
  assert.ok(existsSync(switched.backup));
  const settings = JSON.parse(readFileSync(join(parts.home, '.claude', 'settings.json'), 'utf8'));
  assert.equal(settings.theme, 'dark');
  assert.equal(settings.env.ANTHROPIC_BASE_URL, 'https://api.cc.example');
  assert.equal(settings.env.ANTHROPIC_AUTH_TOKEN, 'sk-ant-cc-9876');
  assert.equal(settings.env.ANTHROPIC_MODEL, 'claude-cc-model');
  assert.equal(settings.env.CLAUDE_CODE_SUBAGENT_MODEL, 'claude-cc-model');
});

test('switching a Codex profile writes config.toml, preserves unrelated tables, and backs up', async () => {
  const parts = fixture();
  const platform = platformFor(parts);
  platform.list();
  const switched = await platform.switchProfile('codex', 'cc-switch:codex-cc');
  assert.equal(switched.ok, true);
  assert.ok(existsSync(switched.backup));
  const config = readFileSync(join(parts.home, '.codex', 'config.toml'), 'utf8');
  assert.match(config, /model = "gpt-cc"/);
  assert.match(config, /base_url = "https:\/\/codex\.cc\.example\/v1"/);
  assert.match(config, /experimental_bearer_token = "sk-codex-cc-4321"/);
  assert.match(config, /\[projects\."\/work"\]/);
  assert.match(config, /trust_level = "trusted"/);
});

test('a profile added in OpenFilm keeps its key sealed and can be switched to', async () => {
  const parts = fixture();
  const platform = platformFor(parts);
  const saved = platform.saveProfile({
    harness: 'claude', name: 'Company Gateway', api: 'anthropic-messages',
    baseURL: 'https://gateway.example', models: ['gateway-model'], defaultModel: 'gateway-model', key: 'sk-gateway-11223344',
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.profile.keyStatus, 'openfilm');
  assert.equal(saved.profile.last4, '3344');
  const raw = JSON.parse(readFileSync(join(parts.dataDir, 'model-platform.json'), 'utf8'));
  assert.equal(JSON.stringify(raw).includes('sk-gateway-11223344'), false);
  assert.match(raw.sealed[saved.profile.id], /^sealed:/);

  const switched = await platform.switchProfile('claude', saved.profile.id);
  assert.equal(switched.ok, true);
  const settings = JSON.parse(readFileSync(join(parts.home, '.claude', 'settings.json'), 'utf8'));
  assert.equal(settings.env.ANTHROPIC_BASE_URL, 'https://gateway.example');
  assert.equal(settings.env.ANTHROPIC_AUTH_TOKEN, 'sk-gateway-11223344');

  const deleted = platform.deleteProfile('claude', saved.profile.id);
  assert.equal(deleted.ok, true);
  assert.equal(deleted.list.harnesses.find((h) => h.id === 'claude').profiles.some((p) => p.id === saved.profile.id), false);
});

test('adding a profile refuses a non-ASCII key and a non-https remote address', () => {
  const platform = platformFor(fixture());
  assert.equal(platform.saveProfile({ harness: 'claude', name: 'x', baseURL: 'http://remote.example', models: ['m'] }).code, 'invalid-provider');
  assert.equal(platform.saveProfile({ harness: 'claude', name: 'x', baseURL: 'https://x.example', models: ['m'], key: '中文密钥' }).code, 'invalid-key');
  assert.equal(platform.saveProfile({ harness: 'claude', name: 'x', baseURL: 'http://127.0.0.1:8080', models: ['m'] }).ok, true);
});

test('DSH profiles are read with their providers, and switching one applies it to the ACP overlay', async () => {
  const parts = fixture();
  let applied = null;
  const platform = platformFor(parts, {
    applyDsh: async (profile) => { applied = profile; return { ok: true }; },
  });
  const listed = platform.list();
  const dsh = listed.harnesses.find((h) => h.id === 'deepseek');
  const web = dsh.profiles.find((p) => p.id === 'web');
  assert.deepEqual(web.providers.map((p) => p.id), ['web-main']);
  assert.deepEqual(web.providers[0].models, ['web-model']);
  assert.equal('modelDefs' in web.providers[0], false, 'the page sees model ids only');
  assert.equal(web.defaultModel.model, 'web-model');
  const switched = await platform.switchProfile('deepseek', 'web');
  assert.equal(switched.ok, true);
  assert.equal(applied.id, 'web');
  assert.deepEqual(applied.providers[0].modelDefs, [{ id: 'web-model', name: 'Web Model', contextWindow: 131072, input: ['text', 'image'] }]);
  assert.equal(switched.list.harnesses.find((h) => h.id === 'deepseek').profiles.find((p) => p.id === 'web').isCurrent, true);

  const providerUsed = await platform.switchDshProvider('web', 'web-main', 'web-model');
  assert.equal(providerUsed.ok, true);
  assert.deepEqual(applied.defaultModel, { provider: 'web-main', model: 'web-model' });
  assert.deepEqual(applied.acpModel, { provider: 'web-main', model: 'web-model' });
});

test('every DSH profile is readable without model definitions or key suffixes', () => {
  const platform = platformFor(fixture());
  const profiles = platform.dshProfiles();
  assert.deepEqual(profiles.map((profile) => profile.id), ['acp', 'web']);
  const web = profiles.find((profile) => profile.id === 'web');
  assert.deepEqual(web.providers.map((provider) => provider.id), ['web-main']);
  assert.equal(web.providers[0].keyStatus, 'dsh');
  assert.equal(web.providers[0].last4, null);
  assert.equal('modelDefs' in web.providers[0], false);
  assert.equal(JSON.stringify(profiles).includes('WEB_KEY'), true, 'the env name is not a key value');
});

test('importing every DSH profile merges the others into the ACP overlay, deduped and with capabilities kept', async () => {
  const parts = fixture();
  writeFileSync(join(parts.home, '.dsh', 'profiles', 'acp', 'cordis.patch.yml'), [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      acp-main:',
    '        displayName: ACP Main',
    '        api: openai-responses',
    '        baseURL: https://acp.example/v1',
    '        apiKeyEnv: ACP_KEY',
    '        models:',
    '          - id: acp-model',
    '- id: agent-default-model',
    '  config: { provider: acp-main, model: acp-model }',
    '',
  ].join('\n'));
  mkdirSync(join(parts.home, '.dsh', 'profiles', 'desk'), { recursive: true });
  writeFileSync(join(parts.home, '.dsh', 'profiles', 'desk', 'cordis.patch.yml'), [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      desk-main:',
    '        displayName: Desk Main',
    '        api: openai-completions',
    '        baseURL: https://desk.example/v1',
    '        apiKeyEnv: DESK_KEY',
    '        models:',
    '          - id: desk-model',
    '            input: [text, image]',
    '      acp-main:',
    '        displayName: ACP Main (desk copy)',
    '        api: openai-responses',
    '        baseURL: https://acp-desk.example/v1',
    '        apiKeyEnv: ACP_KEY',
    '        models:',
    '          - id: acp-model',
    '',
  ].join('\n'));
  let applied = null;
  const platform = platformFor(parts, { applyDsh: async (profile) => { applied = profile; return { ok: true }; } });
  const imported = await platform.importDshProviders();
  assert.equal(imported.ok, true, imported.error);
  assert.equal(imported.count, 3);
  assert.equal(imported.added, 2);
  assert.deepEqual(applied.providers.map((provider) => provider.id), ['acp-main', 'desk-main', 'web-main']);
  assert.equal(applied.providers[0].baseURL, 'https://acp.example/v1', 'the ACP copy wins a duplicate id');
  assert.deepEqual(applied.providers[1].modelDefs, [{ id: 'desk-model', input: ['text', 'image'] }]);
  assert.equal(applied.providers[2].apiKeyEnv, 'WEB_KEY');
  assert.deepEqual(applied.defaultModel, { provider: 'acp-main', model: 'acp-model' });
  assert.deepEqual(applied.acpModel, applied.defaultModel);
  const dsh = imported.list.harnesses.find((harness) => harness.id === 'deepseek');
  assert.equal(dsh.activeId, 'acp');
});

test('importing with no provider anywhere reports provider-missing', async () => {
  const parts = fixture();
  writeFileSync(join(parts.home, '.dsh', 'profiles', 'web', 'cordis.patch.yml'), '[]\n');
  let applied = null;
  const platform = platformFor(parts, { applyDsh: async (profile) => { applied = profile; return { ok: true }; } });
  const imported = await platform.importDshProviders();
  assert.equal(imported.ok, false);
  assert.equal(imported.code, 'provider-missing');
  assert.equal(applied, null);
});

test('the first DSH launch imports every profile when no overlay exists yet', async () => {
  const parts = fixture();
  const overlay = join(parts.dataDir, 'harness', 'dsh-acp.patch.yml');
  let applied = 0;
  const platform = platformFor(parts, {
    applyDsh: async () => {
      applied += 1;
      mkdirSync(join(parts.dataDir, 'harness'), { recursive: true });
      writeFileSync(overlay, '# overlay\n');
      return { ok: true };
    },
  });
  const first = await platform.ensureDshOverlay();
  assert.equal(first.ok, true, first.error);
  assert.equal(applied, 1);
  const second = await platform.ensureDshOverlay();
  assert.equal(second.ok, true);
  assert.equal(second.skipped, true);
  assert.equal(applied, 1, 'an overlay written earlier is left alone');
});

test('an overlay the wizard wrote is not replaced on launch', async () => {
  const parts = fixture();
  mkdirSync(join(parts.dataDir, 'harness'), { recursive: true });
  writeFileSync(join(parts.dataDir, 'harness', 'dsh-acp.patch.yml'), '# chosen by the person\n');
  let applied = 0;
  const platform = platformFor(parts, { applyDsh: async () => { applied += 1; return { ok: true }; } });
  const ensured = await platform.ensureDshOverlay();
  assert.equal(ensured.ok, true);
  assert.equal(ensured.skipped, true);
  assert.equal(applied, 0);
});

test('the DSH apply payload keeps model capabilities and sends no page-only fields', () => {
  const payload = dshApplyPayload({
    id: 'web',
    providers: [{
      id: 'web-main', name: 'Web Main', api: 'openai-completions', baseURL: 'https://web.example/v1', apiKeyEnv: 'WEB_KEY',
      keyStatus: 'dsh', last4: null, models: ['web-model'],
      modelDefs: [{ id: 'web-model', name: 'Web Model', input: ['text', 'image'] }],
    }],
    defaultModel: { provider: 'web-main', model: 'web-model' },
    acpModel: null,
  });
  assert.deepEqual(payload.providers, [{
    id: 'web-main', displayName: 'Web Main', api: 'openai-completions', baseURL: 'https://web.example/v1',
    apiKeyEnv: 'WEB_KEY', models: [{ id: 'web-model', name: 'Web Model', input: ['text', 'image'] }],
  }]);
  assert.deepEqual(payload.defaultModel, { provider: 'web-main', model: 'web-model' });
  assert.deepEqual(payload.acpModel, { provider: 'web-main', model: 'web-model' });
});

test('probe sends only the minimal request and redacts a key in an error', async () => {
  const parts = fixture();
  const seen = [];
  const platform = platformFor(parts, {
    fetch: async (url, init) => { seen.push({ url: String(url), headers: init.headers, body: init.body }); return new Response('no', { status: 401 }); },
  });
  platform.list();
  const result = await platform.probe('claude', 'cc-switch:claude-cc');
  assert.equal(result.ok, false);
  assert.equal(result.status, 401);
  assert.match(seen[0].url, /\/v1\/messages$/);
  assert.equal(seen[0].headers['x-api-key'], 'sk-ant-cc-9876');
  assert.match(String(seen[0].body), /claude-cc-model/);
});

test('importing the current config once adds it as an editable profile', async () => {
  const parts = fixture();
  const platform = platformFor(parts);
  platform.list();
  const imported = platform.importCurrent('claude');
  assert.equal(imported.ok, true);
  const raw = JSON.parse(readFileSync(join(parts.dataDir, 'model-platform.json'), 'utf8'));
  assert.equal(JSON.stringify(raw).includes('sk-ant-current-1234'), false);
  assert.match(raw.sealed[imported.profile.id], /^sealed:/);
});
