import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SCAN_VERSION, createDiscovery } from './harness-discovery.mjs';

const profile = (over = {}) => ({
  ok: true,
  overlayPath: null,
  profile: {
    path: 'C:\\Users\\user\\.dsh\\profiles\\acp\\cordis.patch.yml',
    providers: [
      { id: 'gateway', displayName: 'Gateway', api: 'openai-responses', models: [{ id: 'model-1' }], keyStatus: { status: 'openfilm', last4: '1234' } },
    ],
    defaultModel: { provider: 'gateway', model: 'model-1' },
    acpModel: { provider: 'gateway', model: 'model-1' },
  },
  ...over,
});

const dshInstalled = { installed: true, cli: { path: 'C:\\bin\\dsh.cmd' }, source: 'path' };

/** A discovery over an empty computer, with whatever the case needs. */
function discovery(over = {}) {
  return createDiscovery({
    home: 'C:\\Users\\user\\home',
    platform: 'win32',
    now: () => new Date('2026-12-03T10:00:00Z'),
    detect: () => ({ installed: false, cli: null }),
    harness: { read: async () => ({ ok: false, code: 'no-harness', error: 'not found' }) },
    workbuddy: () => ({ id: 'workbuddy', installed: false, app: null, cli: null, models: { present: false, providers: null } }),
    qoder: () => ({ id: 'qoder', installed: false, cli: null, configDir: 'C:\\Users\\user\\.qoder', install: 'https://qoder.com/' }),
    ...over,
  });
}

test('an empty computer reports every harness absent, and no keys anywhere', async () => {
  const report = await discovery().scan();
  assert.equal(report.version, SCAN_VERSION);
  assert.equal(report.platform, 'win32');
  assert.equal(report.askedAt, '2026-12-03T10:00:00.000Z');
  assert.deepEqual(report.harnesses.map((entry) => entry.id), ['deepseek', 'claude', 'codex', 'workbuddy', 'qoder']);
  assert.ok(report.harnesses.every((entry) => entry.state === 'absent'));
  assert.deepEqual(report.summary, { found: 0, ready: 0, recommendedAgent: null });
  assert.equal(JSON.stringify(report).includes('sk-'), false);
});

test('a ready DSH reports its providers by id and model, with key status only', async () => {
  const entry = (await discovery({
    detect: () => dshInstalled,
    harness: { read: async () => profile() },
  }).scan({ deep: true })).harnesses.find((item) => item.id === 'deepseek');
  assert.equal(entry.state, 'ready');
  assert.equal(entry.cli.path, 'C:\\bin\\dsh.cmd');
  assert.equal(entry.destinations[0].id, 'openfilm-overlay');
  assert.deepEqual(entry.config.providers, [{ id: 'gateway', displayName: 'Gateway', api: 'openai-responses', models: ['model-1'], hasKey: true }]);
  assert.equal(JSON.stringify(entry).includes('1234'), false);
});

test('a deep DSH scan lists every DSH profile, by provider and model, with no key suffix', async () => {
  const entry = (await discovery({
    detect: () => dshInstalled,
    harness: { read: async () => profile() },
    dshProfiles: () => [
      {
        id: 'acp', name: 'ACP (OpenFilm)', isCurrent: true, source: 'openfilm-overlay',
        providers: [{ id: 'gateway', name: 'Gateway', api: 'openai-responses', models: ['model-1'], keyStatus: 'openfilm', last4: null }],
        defaultModel: { provider: 'gateway', model: 'model-1' },
      },
      {
        id: 'desktop', name: 'Desktop (DSH NEXT)', isCurrent: false, source: 'dsh',
        providers: [
          { id: 'grok-lt', name: 'Grok LT', api: 'openai-completions', models: ['grok-1', 'grok-2'], keyStatus: 'dsh', last4: null },
          { id: 'sonnet2deep', name: 'Sonnet2Deep', api: 'anthropic-messages', models: ['sonnet-x'], keyStatus: 'env', last4: '4321' },
        ],
        defaultModel: { provider: 'grok-lt', model: 'grok-1' },
      },
    ],
  }).scan({ deep: true })).harnesses.find((item) => item.id === 'deepseek');
  assert.deepEqual(entry.config.profiles.map((item) => item.id), ['acp', 'desktop']);
  assert.equal(entry.config.profiles[0].providers[0].id, 'gateway');
  assert.equal(entry.config.profiles[1].providers[0].displayName, 'Grok LT');
  assert.deepEqual(entry.config.profiles[1].providers.map((item) => item.id), ['grok-lt', 'sonnet2deep']);
  assert.deepEqual(entry.config.profiles[1].providers[0].models, ['grok-1', 'grok-2']);
  assert.equal(entry.config.profiles[1].providers[0].hasKey, true);
  assert.deepEqual(entry.config.profiles[1].defaultModel, { provider: 'grok-lt', model: 'grok-1' });
  assert.equal(JSON.stringify(entry).includes('4321'), false);
  assert.equal(JSON.stringify(entry).includes('last4'), false);
});

test('a DSH whose provider has no key is needs-key, not ready', async () => {
  const entry = (await discovery({
    detect: () => dshInstalled,
    harness: { read: async () => profile({ profile: { ...profile().profile, providers: [{ ...profile().profile.providers[0], keyStatus: { status: 'missing' } }] } }) },
  }).scan({ deep: true })).harnesses.find((item) => item.id === 'deepseek');
  assert.equal(entry.state, 'key-missing');
  assert.equal(entry.config.providers[0].hasKey, false);
});

test('a DSH that will not dump its configuration is cli-broken with a problem, never a throw', async () => {
  const report = await discovery({
    detect: () => dshInstalled,
    harness: { read: async () => ({ ok: false, code: 'dump-failed', error: 'dsh exited 1' }) },
  }).scan({ deep: true });
  const entry = report.harnesses.find((item) => item.id === 'deepseek');
  assert.equal(entry.state, 'cli-broken');
  assert.match(entry.problems.join(' '), /dsh exited 1/);
});

test('a DSH with no provider at all is provider-missing and keeps the overlay destination', async () => {
  const entry = (await discovery({
    detect: () => dshInstalled,
    harness: { read: async () => profile({ profile: { ...profile().profile, providers: [] } }) },
  }).scan({ deep: true })).harnesses.find((item) => item.id === 'deepseek');
  assert.equal(entry.state, 'provider-missing');
  assert.equal(entry.destinations[0].id, 'openfilm-overlay');
});

test('without --deep the scan touches nothing and says only that DSH is there', async () => {
  let read = 0;
  const entry = (await discovery({
    detect: () => dshInstalled,
    harness: { read: async () => { read += 1; return profile(); } },
  }).scan()).harnesses.find((item) => item.id === 'deepseek');
  assert.equal(read, 0);
  assert.equal(entry.state, 'found');
});

test('Claude Code and Codex are found as they are, with the key destination available', async () => {
  const report = await discovery({ detect: (id) => (id === 'claude' ? { installed: true, cli: { path: '/usr/bin/claude' } } : { installed: false, cli: null }) }).scan();
  const claude = report.harnesses.find((item) => item.id === 'claude');
  assert.equal(claude.state, 'found');
  assert.deepEqual(claude.destinations.map((d) => d.id), ['openfilm-byok', 'model-platform']);
  assert.equal(report.summary.found, 1);
});

test('WorkBuddy without its own models offers only the OpenFilm key destination', async () => {
  const entry = (await discovery({
    workbuddy: () => ({ id: 'workbuddy', installed: true, app: 'C:\\WB\\WorkBuddy.exe', cli: 'C:\\WB\\cli\\codebuddy', models: { present: true, providers: 2, entries: [] } }),
  }).scan()).harnesses.find((item) => item.id === 'workbuddy');
  assert.equal(entry.state, 'found');
  assert.deepEqual(entry.destinations.map((d) => d.id), ['openfilm-byok']);
  assert.equal(entry.config.models.providers, 2);
  assert.equal(entry.acp.available, false);
});

test('WorkBuddy with its own models offers them first, by name and never by key', async () => {
  const entry = (await discovery({
    workbuddy: () => ({ id: 'workbuddy', installed: true, models: {
      present: true, providers: 1,
      entries: [{ id: 'claude-opus-5-5', name: 'claude-opus-5-5', baseURL: 'https://api.example.com', models: ['claude-opus-5-5'], hasKey: true }],
    } }),
  }).scan()).harnesses.find((item) => item.id === 'workbuddy');
  assert.deepEqual(entry.destinations.map((d) => d.id), ['workbuddy-builtin', 'openfilm-byok']);
  assert.equal(entry.config.models.entries[0].id, 'claude-opus-5-5');
  assert.equal(JSON.stringify(entry).includes('sk-'), false);
});

test('Qoder is found but marks its ACP support unverified', async () => {
  const entry = (await discovery({
    qoder: () => ({ id: 'qoder', installed: true, cli: 'C:\\Qoder\\qodercli.cmd', configDir: 'C:\\Users\\user\\.qoder', install: 'https://qoder.com/' }),
  }).scan()).harnesses.find((item) => item.id === 'qoder');
  assert.equal(entry.state, 'found');
  assert.equal(entry.acp.verified, false);
  assert.match(entry.warnings.join(' '), /unverified/i);
});

test('the recommended agent is the first ready one, then a found one', async () => {
  const ready = await discovery({
    detect: () => dshInstalled,
    harness: { read: async () => profile() },
  }).scan({ deep: true });
  assert.equal(ready.summary.recommendedAgent, 'deepseek');
  assert.equal(ready.summary.ready, 1);
  const foundOnly = await discovery({ detect: (id) => (id === 'codex' ? { installed: true, cli: { path: 'C:\\bin\\codex.cmd' } } : { installed: false, cli: null }) }).scan();
  assert.equal(foundOnly.summary.recommendedAgent, 'codex');
});
