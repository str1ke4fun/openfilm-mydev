import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSetup, registerSetupIpc } from './setup-ipc.mjs';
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
