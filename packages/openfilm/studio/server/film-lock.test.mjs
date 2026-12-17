import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withFilmLock, LOCK_FILE, AutoEditError } from './film.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMMIT_URL = pathToFileURL(join(HERE, '../../src/auto-edit/commit.mjs')).href;
const folder = () => mkdtempSync(join(tmpdir(), 'of-lock-'));
const lockPath = (root) => join(root, LOCK_FILE);
const lockInfo = (root) => JSON.parse(readFileSync(lockPath(root), 'utf8'));
const ensureDir = (dir) => mkdirSync(dir, { recursive: true });

function lockFixture(root, over = {}) {
  const info = { pid: process.pid, hostname: hostname(), token: 'holder-token', createdAt: Date.now(), ...over };
  ensureDir(dirname(lockPath(root)));
  writeFileSync(lockPath(root), JSON.stringify(info));
  return info;
}

async function expectLocked(promise, ownerPid) {
  await assert.rejects(promise, (e) => {
    assert.equal(e.name, 'AutoEditError');
    assert.equal(e.code, 'film-locked');
    assert.equal(e.exitCode, 3);
    assert.equal(e.retryable, true);
    assert.equal(e.data.code, 'busy');
    if (ownerPid !== undefined) assert.equal(e.data.owner.pid, ownerPid);
    return true;
  });
}

test('withFilmLock creates .film/film.lock with {pid, hostname, token, createdAt}, runs work and releases it', async () => {
  const root = folder();
  let seen = null;
  const result = await withFilmLock(root, async () => {
    assert.ok(existsSync(lockPath(root)));
    seen = lockInfo(root);
    return 'done';
  });
  assert.equal(result, 'done');
  assert.equal(seen.pid, process.pid);
  assert.equal(seen.hostname, hostname());
  assert.equal(typeof seen.token, 'string');
  assert.ok(seen.token.length >= 16);
  assert.equal(typeof seen.createdAt, 'number');
  assert.equal(existsSync(lockPath(root)), false);
});

test('the lock is released even when work throws, and work receives nothing new', async () => {
  const root = folder();
  await assert.rejects(withFilmLock(root, async () => { throw new Error('boom'); }), /boom/);
  assert.equal(existsSync(lockPath(root)), false);
  await assert.rejects(withFilmLock(root, 42), (e) => e.code === 'invalid-request' && e.exitCode === 2);
});

test('a live same-host owner is never stolen, even with an old createdAt; busy waits then reports film-locked/busy', async () => {
  const root = folder();
  const old = lockFixture(root, { createdAt: Date.now() - 10 * 60 * 1000 });
  const started = Date.now();
  await expectLocked(withFilmLock(root, async () => 'never', { waitMs: 80, staleMs: 1000 }), old.pid);
  assert.ok(Date.now() - started >= 60, 'waited before failing');
  assert.equal(lockInfo(root).token, old.token);
  assert.equal(existsSync(lockPath(root)), true);
});

test('a waiting withFilmLock acquires the lock after the live owner releases it', async () => {
  const root = folder();
  let acquired;
  const ready = new Promise((resolve) => { acquired = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let order = [];
  const first = withFilmLock(root, async () => {
    order.push('first-in');
    acquired();
    await gate;
    order.push('first-out');
  });
  await ready;
  const second = withFilmLock(root, async () => {
    order.push('second-in');
    return 'second';
  }, { waitMs: 4000, staleMs: 60000 });
  await new Promise((done) => setTimeout(done, 60));
  assert.deepEqual(order, ['first-in']);
  release();
  await first;
  assert.equal(await second, 'second');
  assert.deepEqual(order, ['first-in', 'first-out', 'second-in']);
  assert.equal(existsSync(lockPath(root)), false);
});

test('a nested withFilmLock in the same process times out as film-locked instead of deadlocking', async () => {
  const root = folder();
  const outer = await withFilmLock(root, async () => {
    await expectLocked(withFilmLock(root, async () => 'inner', { waitMs: 60 }));
    return 'outer';
  });
  assert.equal(outer, 'outer');
  assert.equal(existsSync(lockPath(root)), false);
});

test('a stale lock whose same-host owner pid is dead is taken over atomically', async () => {
  const root = folder();
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  await new Promise((done) => setTimeout(done, 50));
  const stale = lockFixture(root, { pid: dead.pid, token: 'dead-token', createdAt: Date.now() });
  let inside = null;
  const result = await withFilmLock(root, async () => {
    inside = lockInfo(root);
    return 'taken';
  }, { waitMs: 500, staleMs: 60000 });
  assert.equal(result, 'taken');
  assert.notEqual(inside.token, 'dead-token');
  assert.equal(inside.pid, process.pid);
  assert.equal(existsSync(lockPath(root)), false);
});

test('a lock from another host expires only past staleMs; a recent foreign lock stays busy', async () => {
  const root = folder();
  const recent = lockFixture(root, { hostname: 'some-other-host', pid: 999999, createdAt: Date.now(), token: 'foreign-new' });
  await expectLocked(withFilmLock(root, async () => 'never', { waitMs: 60, staleMs: 60000 }), recent.pid);
  assert.equal(lockInfo(root).token, 'foreign-new');
  /* age it past staleMs by moving the lock file mtime/createdAt */
  ensureDir(dirname(lockPath(root)));
  writeFileSync(lockPath(root), JSON.stringify({ ...recent, createdAt: Date.now() - 10 * 60000 }));
  const old = new Date(Date.now() - 10 * 60000);
  utimesSync(lockPath(root), old, old);
  let inside = null;
  assert.equal(await withFilmLock(root, async () => { inside = lockInfo(root); return 'foreign-stolen'; }, { waitMs: 500, staleMs: 1000 }), 'foreign-stolen');
  assert.notEqual(inside.token, 'foreign-new');
  assert.equal(existsSync(lockPath(root)), false);
});

test('a malformed lock is not stolen before staleMs and is taken over once older than staleMs', async () => {
  const root = folder();
  ensureDir(dirname(lockPath(root)));
  writeFileSync(lockPath(root), 'not-json-at-all');
  await expectLocked(withFilmLock(root, async () => 'never', { waitMs: 60, staleMs: 60000 }));
  assert.equal(readFileSync(lockPath(root), 'utf8'), 'not-json-at-all');
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(lockPath(root), old, old);
  const got = await withFilmLock(root, async () => 'corrupt-stolen', { waitMs: 500, staleMs: 1000 });
  assert.equal(got, 'corrupt-stolen');
  assert.equal(existsSync(lockPath(root)), false);
});

test('release only removes the lock when our token still matches', async () => {
  const root = folder();
  let kept = null;
  const result = await withFilmLock(root, async () => {
    const mine = lockInfo(root);
    /* someone else replaced the lock while we worked */
    ensureDir(dirname(lockPath(root)));
    writeFileSync(lockPath(root), JSON.stringify({ ...mine, token: 'other-owner', pid: 1 }));
    kept = lockInfo(root);
    return 'ok';
  });
  assert.equal(result, 'ok');
  assert.equal(existsSync(lockPath(root)), true);
  assert.equal(lockInfo(root).token, 'other-owner');
});

test('lock operations work across separate Node processes', async () => {
  const root = folder();
  const child = `
import { withFilmLock } from ${JSON.stringify(COMMIT_URL)};
const [root, holdMs, waitMs] = process.argv.slice(1);
try {
  const out = await withFilmLock(root, async () => { await new Promise((r) => setTimeout(r, Number(holdMs))); return 'held'; }, { waitMs: Number(waitMs) });
  console.log(JSON.stringify({ ok: true, out }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, code: e.code, exitCode: e.exitCode, data: e.data ?? null }));
  process.exit(typeof e.exitCode === 'number' ? e.exitCode : 1);
}
`;
  const run = (holdMs, waitMs) => new Promise((resolve) => {
    const child_ = spawn(process.execPath, ['--input-type=module', '-e', child, root, String(holdMs), String(waitMs)]);
    let out = '';
    child_.stdout.on('data', (d) => { out += d; });
    child_.on('close', (code) => {
      let parsed = null;
      try { parsed = JSON.parse(out.trim().split(/\r?\n/).pop()); } catch {}
      resolve({ code, parsed });
    });
  });
  const holder = run(350, 2000);
  await new Promise((done) => setTimeout(done, 100));
  /* waits and succeeds once the holder releases */
  const waiter = run(0, 3000);
  /* gives up quickly while the holder still owns the lock */
  const impatient = run(0, 40);
  const [h, w, i] = await Promise.all([holder, waiter, impatient]);
  assert.equal(h.parsed.ok, true);
  assert.equal(w.parsed.ok, true);
  assert.equal(i.parsed.ok, false);
  assert.equal(i.parsed.code, 'film-locked');
  assert.equal(i.code, 3);
  assert.equal(i.parsed.data.code, 'busy');
  assert.equal(existsSync(lockPath(root)), false);
});

test('the lock owner crashes: the lock file stays behind, and the next process takes it over because the pid is dead', async () => {
  const root = folder();
  const childScript = `
import { withFilmLock } from ${JSON.stringify(COMMIT_URL)};
const [root] = process.argv.slice(1);
await withFilmLock(root, async () => { console.log('HOLDING'); process.exit(17); }, { waitMs: 1000 });
`;
  const res = await new Promise((resolve) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', childScript, root]);
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.on('close', (code) => resolve({ code, out }));
  });
  assert.equal(res.code, 17);
  assert.match(res.out, /HOLDING/);
  assert.ok(existsSync(lockPath(root)), 'crashed owner leaves the lock behind');
  const dead = lockInfo(root);
  assert.equal(typeof dead.token, 'string');
  let inside = null;
  const got = await withFilmLock(root, async () => { inside = lockInfo(root); return 'recovered'; }, { waitMs: 1000, staleMs: 60000 });
  assert.equal(got, 'recovered');
  assert.notEqual(inside.token, dead.token);
  assert.equal(existsSync(lockPath(root)), false);
});

test('AutoEditError is re-exported from film.mjs with film-locked shape', () => {
  const e = new AutoEditError('film-locked', 'x', { exitCode: 3, retryable: true, data: { code: 'busy' } });
  assert.equal(e.code, 'film-locked');
  assert.equal(e.exitCode, 3);
  assert.equal(e.retryable, true);
  assert.equal(e.data.code, 'busy');
});
