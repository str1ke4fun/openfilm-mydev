import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSetup, registerSetupIpc, setupRequest } from './setup-ipc.mjs';
import { readinessFile } from './setup-status.mjs';

const dataDir = () => mkdtempSync(join(tmpdir(), 'openfilm-setup-ipc-'));
const ready = {
  found: true, versionOk: true, signedIn: true,
  providers: [{ id: 'p', models: [{ id: 'm1' }] }], keySources: { p: 'openfilm' },
  defaultModel: { provider: 'p', model: 'm1' }, profile: { path: '/home/me/.dsh/profiles/acp/cordis.patch.yml' },
};
const detect = (answers) => async (id) => answers[id];

test('read aggregates every harness independently', async () => {
  const setup = createSetup({
    dataDir: dataDir(),
    harnesses: [{ id: 'deepseek', label: 'DSH' }, { id: 'claude', label: 'Claude Code' }],
    detect: detect({ deepseek: ready, claude: { found: false } }),
  });
  const read = await setup.read();
  assert.equal(read.ok, true);
  assert.deepEqual(read.rows.map((row) => [row.id, row.state]), [['deepseek', 'ready'], ['claude', 'absent']]);
  assert.equal(read.ready, true);
  assert.equal(read.defaultAgent, null);
});

test('check probes again and a harness that disappears moves to absent', async () => {
  let calls = 0;
  const setup = createSetup({
    dataDir: dataDir(),
    harnesses: [{ id: 'deepseek', label: 'DSH' }],
    detect: async () => (++calls === 1 ? ready : { found: false }),
  });
  assert.equal((await setup.check()).rows[0].state, 'ready');
  const again = await setup.check();
  assert.equal(again.checkedAt, 2);
  assert.equal(again.rows[0].state, 'absent');
});

test('dismissals and the default agent persist in readiness.json', async () => {
  const dir = dataDir();
  const options = { dataDir: dir, harnesses: [{ id: 'deepseek', label: 'DSH' }, { id: 'codex', label: 'Codex' }], detect: detect({ deepseek: ready, codex: { found: false } }) };
  const setup = createSetup(options);
  assert.equal((await setup.dismiss('codex')).ok, true);
  const set = await setup.setDefaultAgent('deepseek');
  assert.deepEqual(set, { ok: true, defaultAgent: 'deepseek' });
  const kept = JSON.parse(readFileSync(readinessFile(dir), 'utf8'));
  assert.deepEqual(kept.dismissed, ['codex']);
  assert.equal(kept.defaultAgent, 'deepseek');
  const read = await createSetup(options).read();
  assert.equal(read.rows.find((row) => row.id === 'codex').dismissed, true);
  assert.equal(read.defaultAgent, 'deepseek');
});

test('a detection that throws is a failed row, not a failed panel', async () => {
  const setup = createSetup({
    dataDir: dataDir(),
    harnesses: [{ id: 'deepseek', label: 'DSH' }, { id: 'claude', label: 'Claude Code' }],
    detect: async (id) => { if (id === 'claude') throw new Error('boom API_KEY=sk-secret'); return ready; },
  });
  const read = await setup.read();
  assert.equal(read.rows[0].state, 'ready');
  assert.equal(read.rows[1].state, 'failed');
  assert.match(read.rows[1].cause, /\[redacted\]/);
  assert.doesNotMatch(JSON.stringify(read), /sk-secret/);
});

test('listModels asks what was injected and is unsupported without it', async () => {
  const asked = [];
  const setup = createSetup({
    dataDir: dataDir(),
    modelList: { list: async (input) => { asked.push(input); return { ok: true, models: [{ id: 'm1' }] }; } },
  });
  const input = { baseURL: 'https://api.example.invalid/v1', api: 'openai-responses', key: 'sk-fake-models' };
  assert.deepEqual(await setup.listModels(input), { ok: true, models: [{ id: 'm1' }] });
  assert.deepEqual(asked, [input]);
  assert.equal((await createSetup({ dataDir: dataDir() }).listModels(input)).code, 'unsupported');
  const failing = createSetup({ dataDir: dataDir(), modelList: { list: async () => { throw new Error('bad gate KEY=sk-secret'); } } });
  const failed = await failing.listModels(input);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /\[redacted\]/);
  assert.doesNotMatch(JSON.stringify(failed), /sk-secret/);
});

test('the setup IPC channels use the trusted-sender check', async () => {
  const setup = createSetup({ dataDir: dataDir(), harnesses: [{ id: 'deepseek', label: 'DSH' }], detect: async () => ready });
  const handlers = new Map();
  registerSetupIpc({ handle: (channel, fn) => handlers.set(channel, fn) }, { setup, trusted: (event) => event?.page === 'studio' });
  for (const channel of ['desktop:setup:read', 'desktop:setup:check', 'desktop:setup:dismiss', 'desktop:setup:default-agent']) {
    assert.equal(typeof handlers.get(channel), 'function', channel);
  }
  await assert.rejects(() => handlers.get('desktop:setup:read')({ page: 'other' }), /not the page/);
  const read = await handlers.get('desktop:setup:read')({ page: 'studio' });
  assert.equal(read.ok, true);
  const dismissed = await handlers.get('desktop:setup:dismiss')({ page: 'studio' }, { id: 'deepseek' });
  assert.equal(dismissed.ok, true);
  const chosen = await handlers.get('desktop:setup:default-agent')({ page: 'studio' }, { id: 'deepseek' });
  assert.deepEqual(chosen, { ok: true, defaultAgent: 'deepseek' });
});

test('scan returns the discovery report, deep by default', async () => {
  const calls = [];
  const setup = createSetup({
    dataDir: dataDir(),
    discovery: { scan: async (options) => { calls.push(options); return { version: 1, harnesses: [] }; } },
  });
  const scan = await setup.scan();
  assert.equal(scan.ok, true);
  assert.deepEqual(calls, [{ deep: true }]);
  assert.equal(scan.report.version, 1);
  assert.equal((await setup.scan({ deep: false })).ok, true);
  assert.deepEqual(calls.at(-1), { deep: false });
  assert.equal((await createSetup({ dataDir: dataDir() }).scan()).code, 'unsupported');
});

test('configure routes the draft to the apply router and start calls what was injected', async () => {
  const applied = [];
  const started = [];
  const setup = createSetup({
    dataDir: dataDir(),
    apply: { apply: async (draft) => { applied.push(draft); return { ok: true, providerId: 'p' }; } },
    startHarness: async (id) => { started.push(id); return id === 'bad' ? { ok: false, code: 'no-app', error: 'WorkBuddy is not installed KEY=sk-secret' } : { ok: true }; },
  });
  const draft = { harnessId: 'deepseek', destination: 'openfilm-overlay', provider: { id: 'p' }, key: 'sk-fake' };
  assert.deepEqual(await setup.configure(draft), { ok: true, providerId: 'p' });
  assert.deepEqual(applied, [draft]);
  assert.deepEqual(await setup.start('workbuddy'), { ok: true, started: true });
  const bad = await setup.start('bad');
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'no-app');
  assert.match(bad.error, /\[redacted\]/);
  assert.deepEqual(started, ['workbuddy', 'bad']);
  assert.equal((await createSetup({ dataDir: dataDir() }).configure(draft)).code, 'unsupported');
});

test('the wizard opens by itself once, again after a week, and on request with a preselection', async () => {
  const dir = dataDir();
  const now = () => new Date('2026-12-03T10:00:00Z');
  const setup = createSetup({ dataDir: dir, now });
  assert.equal((await setup.open()).open, true);
  await setup.dismissWizard();
  assert.equal((await setup.open()).open, false);
  const later = createSetup({ dataDir: dir, now: () => new Date('2026-12-11T10:00:00Z') });
  assert.equal((await later.open()).open, true);
  await later.complete();
  assert.equal((await later.open()).open, false);
  const asked = createSetup({ dataDir: dataDir(), now, request: { requested: true, id: 'workbuddy' } });
  const opened = await asked.open();
  assert.equal(opened.open, true);
  assert.equal(opened.preselect, 'workbuddy');
});

test('setupRequest reads the environment and both flag forms, and takes only a known harness', () => {
  assert.deepEqual(setupRequest([], {}), { requested: false, id: null });
  assert.deepEqual(setupRequest(['openfilm.exe', '--setup=workbuddy'], {}), { requested: true, id: 'workbuddy' });
  assert.deepEqual(setupRequest(['--setup', 'DeepSeek'], {}), { requested: true, id: 'deepseek' });
  assert.deepEqual(setupRequest([], { OPENFILM_SETUP: 'qoder' }), { requested: true, id: 'qoder' });
  assert.deepEqual(setupRequest(['--setup'], {}), { requested: true, id: null });
  assert.deepEqual(setupRequest(['--setup=bogus'], {}), { requested: true, id: null });
  assert.deepEqual(setupRequest([], { OPENFILM_SETUP: '' }), { requested: false, id: null });
});

test('the new setup channels are registered', async () => {
  const setup = createSetup({ dataDir: dataDir() });
  const handlers = new Map();
  registerSetupIpc({ handle: (channel, fn) => handlers.set(channel, fn) }, { setup, trusted: () => true });
  for (const channel of ['desktop:setup:scan', 'desktop:setup:start', 'desktop:setup:models', 'desktop:setup:configure', 'desktop:setup:complete', 'desktop:setup:dismiss-wizard', 'desktop:setup:open']) {
    assert.equal(typeof handlers.get(channel), 'function', channel);
  }
});
