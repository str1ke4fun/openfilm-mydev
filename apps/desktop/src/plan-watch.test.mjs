import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPlanWatcher } from './plan-watch.mjs';

const now = () => new Date().toISOString();
const plan = (over = {}) => ({
  schema: 'openfilm.plan/0', revision: 1, status: 'pending', createdAt: now(), updatedAt: now(),
  brief: { goal: 'cut a trailer' }, ...over,
});

function project(t, { film = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'openfilm-plan-watch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (film) mkdirSync(join(dir, '.film'), { recursive: true });
  return dir;
}

const put = (dir, value) => {
  mkdirSync(join(dir, '.film'), { recursive: true });
  writeFileSync(join(dir, '.film', 'plan.json'), typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);
};

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function waitFor(check, timeout = 3000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail('the watcher did not send what was expected');
}

function watching(t, dir) {
  const events = [];
  const watcher = createPlanWatcher(dir, (event) => events.push(event), { pollMs: 40 });
  t.after(() => watcher.stop());
  return { events, watcher };
}

test('start: absent is read, not sent; a plan written after it is sent once', async (t) => {
  const dir = project(t);
  const { events, watcher } = watching(t, dir);
  const first = await watcher.start();
  assert.equal(first.status, 'absent');
  assert.deepEqual(events, []);

  const body = `${JSON.stringify(plan(), null, 2)}\n`;
  put(dir, body);
  await waitFor(() => events.length === 1);
  assert.equal(events[0].project, dir);
  assert.equal(events[0].view.status, 'pending');
  assert.equal(events[0].view.revision, 1);

  /* the same bytes again: the hash did not change, so the card is not told twice */
  put(dir, body);
  await sleep(200);
  assert.equal(events.length, 1);
});

test('a changed plan is sent with its new revision; deleting it is sent as absent', async (t) => {
  const dir = project(t);
  put(dir, plan());
  const { events, watcher } = watching(t, dir);
  assert.equal((await watcher.start()).status, 'pending');

  put(dir, plan({ revision: 2, brief: { goal: 'cut a 45s trailer' } }));
  await waitFor(() => events.length === 1);
  assert.equal(events[0].view.revision, 2);

  rmSync(join(dir, '.film', 'plan.json'));
  await waitFor(() => events.length === 2);
  assert.equal(events[1].view.status, 'absent');
  assert.equal(events[1].view.planHash, null);
});

test('a plan that does not read is sent as invalid, not as a crash', async (t) => {
  const dir = project(t);
  put(dir, '{ not json');
  const { events, watcher } = watching(t, dir);
  assert.equal((await watcher.start()).status, 'invalid');
  assert.equal(events.length, 0);

  put(dir, plan());
  await waitFor(() => events.length === 1);
  assert.equal(events[0].view.status, 'pending');

  put(dir, '{ broken again');
  await waitFor(() => events.length === 2);
  assert.equal(events[1].view.status, 'invalid');
  assert.equal(events[1].view.problems[0].code, 'bad-json');
});

test('a .film folder made after start is watched once it appears', async (t) => {
  const dir = project(t, { film: false });
  const { events, watcher } = watching(t, dir);
  assert.equal((await watcher.start()).status, 'absent');

  put(dir, plan());
  await waitFor(() => events.length === 1);
  assert.equal(events[0].view.status, 'pending');
});

test('stop ends both the watch and the poll', async (t) => {
  const dir = project(t);
  const { events, watcher } = watching(t, dir);
  await watcher.start();
  watcher.stop();
  put(dir, plan());
  await sleep(250);
  assert.deepEqual(events, []);
});
