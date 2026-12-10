import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filmHtml } from 'openfilm/film-doc';
import { planView } from 'openfilm/plan';
import { registerPlanIpc } from './plan-ipc.mjs';

const now = () => new Date().toISOString();
const plan = (over = {}) => ({
  schema: 'openfilm.plan/0', revision: 1, status: 'pending', createdAt: now(), updatedAt: now(),
  brief: { goal: 'cut a trailer' }, ...over,
});

function project(t) {
  const dir = mkdtempSync(join(tmpdir(), 'openfilm-plan-ipc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.film'), { recursive: true });
  writeFileSync(join(dir, 'film.html'), filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [] }] }));
  return dir;
}

const put = (dir, value) => writeFileSync(join(dir, '.film', 'plan.json'), `${JSON.stringify(value, null, 2)}\n`);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function waitFor(check, timeout = 3000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail('the page was not told what was expected');
}

function webContents() {
  const listeners = new Map();
  const sent = [];
  const wc = {
    mainFrame: {}, dead: false, sent,
    send: (channel, value) => sent.push({ channel, value }),
    isDestroyed: () => wc.dead,
    once(name, fn) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(fn); },
    removeListener(name, fn) { const list = listeners.get(name) ?? []; const at = list.indexOf(fn); if (at >= 0) list.splice(at, 1); },
    destroy() { wc.dead = true; for (const fn of [...(listeners.get('destroyed') ?? [])]) fn(); },
  };
  return wc;
}

function harness(t, dir, { working = () => false, trusted = () => true } = {}) {
  const handlers = new Map();
  const ipcMain = { handle: (channel, fn) => handlers.set(channel, fn) };
  const page = webContents();
  const call = (channel, opts, sender = page) => handlers.get(channel)({ sender, senderFrame: sender.mainFrame }, opts);
  const ipc = registerPlanIpc(ipcMain, { trusted, projects: async () => [dir], isAgentWorking: working, pollMs: 30 });
  t.after(() => ipc.stop());
  return { page, call, ipc };
}

test('read: only a project Studio has, and only with a film.html; no watch needed', async (t) => {
  const dir = project(t);
  const { call } = harness(t, dir);

  const read = await call('desktop:plan:read', { project: dir });
  assert.equal(read.ok, true);
  assert.equal(read.view.status, 'absent');

  await assert.rejects(call('desktop:plan:read', { project: join(dir, 'elsewhere') }), /not a project/);

  put(dir, plan());
  const pending = await call('desktop:plan:read', { project: dir });
  assert.equal(pending.view.status, 'pending');
});

test('a page that does not come from the window is refused', async (t) => {
  const dir = project(t);
  const { call } = harness(t, dir, { trusted: () => false });
  await assert.rejects(call('desktop:plan:read', { project: dir }), /not the window/);
});

test('watch returns the view at once; a changed plan is sent to the pages watching it', async (t) => {
  const dir = project(t);
  put(dir, plan());
  const { page, call } = harness(t, dir);
  const watched = await call('desktop:plan:watch', { project: dir });
  assert.equal(watched.ok, true);
  assert.equal(watched.view.status, 'pending');

  put(dir, plan({ revision: 2 }));
  await waitFor(() => page.sent.length === 1);
  assert.equal(page.sent[0].channel, 'desktop:plan:event');
  assert.equal(page.sent[0].value.project, dir);
  assert.equal(page.sent[0].value.view.revision, 2);
});

test('the event goes only to the pages watching; unwatch and a page closing both stop it', async (t) => {
  const dir = project(t);
  put(dir, plan());
  const { page, call } = harness(t, dir);
  const other = webContents();
  await call('desktop:plan:watch', { project: dir });

  put(dir, plan({ revision: 2 }));
  await waitFor(() => page.sent.length === 1);
  assert.equal(other.sent.length, 0);

  await call('desktop:plan:unwatch', { project: dir });
  put(dir, plan({ revision: 3 }));
  await sleep(200);
  assert.equal(page.sent.length, 1);

  /* the last page closing ends its watcher too: a later write reaches nobody */
  await call('desktop:plan:watch', { project: dir });
  page.destroy();
  put(dir, plan({ revision: 4 }));
  await sleep(200);
  assert.equal(page.sent.filter((entry) => entry.value.view.revision === 4).length, 0);
});

test('answer and decide write through; a revision the page did not read refuses as plan-changed', async (t) => {
  const dir = project(t);
  put(dir, plan({ questions: [{ id: 'q1', header: 'ratio', question: '16:9 or 9:16?', blocking: true }] }));
  const { call } = harness(t, dir);
  await call('desktop:plan:watch', { project: dir });

  const changed = await call('desktop:plan:decide', { project: dir, action: 'approve', expectedRevision: 0 });
  assert.equal(changed.ok, false);
  assert.equal(changed.code, 'plan-changed');

  const blocked = await call('desktop:plan:decide', { project: dir, action: 'approve', expectedRevision: 1 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'blocking-questions');

  const answered = await call('desktop:plan:answer', { project: dir, questionId: 'q1', answer: '16:9', expectedRevision: 1 });
  assert.equal(answered.ok, true);
  assert.equal(answered.view.status, 'pending');
  assert.equal(answered.view.plan.decisions[0].via, 'host');

  const approved = await call('desktop:plan:decide', { project: dir, action: 'approve', expectedRevision: 2 });
  assert.equal(approved.ok, true);
  assert.equal(approved.view.status, 'approved');
});

test('with the agent still working in the project, a decision is refused as agent-busy', async (t) => {
  const dir = project(t);
  put(dir, plan());
  const { call } = harness(t, dir, { working: () => true });
  const refused = await call('desktop:plan:decide', { project: dir, action: 'approve', expectedRevision: 1 });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'agent-busy');
  assert.equal((await planView(dir)).status, 'pending', 'nothing was written');
});
