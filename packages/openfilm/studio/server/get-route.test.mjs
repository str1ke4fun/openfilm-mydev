import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changeSettings, providersFile } from './keys.mjs';
import { runGet } from './get.mjs';
import { freshProviders } from './providers/index.mjs';
import { filmHtml } from '../../src/film-doc.mjs';

/* One pixel, so a landed picture is a picture. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

let root;
const calls = [];
/** @type {import('node:http').Server[]} */
const servers = [];

const listen = async (handler) => {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    calls.push({ path: req.url, body });
    handler(req, res, body);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}/v1`;
};

before(async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'of-get-route-'));
  process.env.OPENFILM_HOME = join(scratch, 'home');
  process.env.OPENFILM_LIBRARY = join(scratch, 'library');
  process.env.OPENFILM_API_URL = 'http://127.0.0.1:9';
  for (const name of ['PRIMARY_KEY', 'BACKUP_KEY']) delete process.env[name];

  root = join(scratch, 'project');
  mkdirSync(join(root, 'assets'), { recursive: true });
  writeFileSync(join(root, 'film.html'), filmHtml({ stage: { w: 1920, h: 1080 }, tracks: [] }));
});

after(() => { for (const server of servers) server.close(); });

const flat = (id, baseURL, model, extra = {}) => ({
  name: id, api: 'media-json', baseURL, apiKeyEnv: `${id.toUpperCase()}_KEY`,
  models: [{ id: model, capability: 'image', io: { inputs: ['text'], outputs: ['image'] }, ...extra }],
});

test('a retryable primary failure falls back to the next route candidate, and the receipt says so', async () => {
  const primaryUrl = await listen((_req, res) => { res.writeHead(503, { 'content-type': 'text/plain' }).end('busy'); });
  const backupUrl = await listen((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      files: [{ path: 'assets/hero.png', b64: PNG }], receipt: { made: 'by the backup' },
    }));
  });
  calls.length = 0;
  await changeSettings((s) => {
    s.providers = {
      primary: flat('primary', primaryUrl, 'img-primary', { cost: { kind: 'metered' }, privacy: 'cloud' }),
      backup: flat('backup', backupUrl, 'img-backup', { cost: { kind: 'metered' }, privacy: 'cloud' }),
    };
    s.keys.primary = 'primary-key-12345678';
    s.keys.backup = 'backup-key-12345678';
    s.routes.image = [{ provider: 'primary', model: 'img-primary' }, { provider: 'backup', model: 'img-backup' }];
    s.fallback.image = 'retryable';
  });
  await freshProviders();
  calls.length = 0;

  const text = await runGet(root, 'image', { out: 'hero', prompt: 'a cat' });
  const receipt = JSON.parse(text);
  assert.equal(receipt.made, 'by the backup');
  assert.equal(receipt.fallbackUsed, true);
  assert.equal(receipt.attempts.length, 2);
  assert.deepEqual(receipt.attempts.map((a) => a.status), ['failed', 'ok']);
  assert.equal(receipt.attempts[0].provider, 'primary');
  assert.equal(receipt.attempts[1].provider, 'backup');
  assert.equal(receipt.attempts[0].code, 'server-error');
  assert.deepEqual(calls.map((c) => c.path), ['/v1/image', '/v1/image'], 'the primary was tried once, then the backup once');
});

test('a capability mismatch is decided before the first request, and the backup is used', async () => {
  const primaryUrl = await listen((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ files: [{ path: 'assets/two.png', b64: PNG }], receipt: { src: 'assets/two.png' } })); });
  const backupUrl = await listen((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ files: [{ path: 'assets/two.png', b64: PNG }], receipt: { src: 'assets/two.png' } }));
  });
  writeFileSync(join(root, 'assets/ref-a.png'), Buffer.from(PNG, 'base64'));
  writeFileSync(join(root, 'assets/ref-b.png'), Buffer.from(PNG, 'base64'));
  calls.length = 0;
  await changeSettings((s) => {
    s.providers = {
      primary: flat('primary', primaryUrl, 'img-primary', { limits: { maxRefs: 1 }, io: { inputs: ['text', 'image'], outputs: ['image'] }, cost: { kind: 'metered' }, privacy: 'cloud' }),
      backup: flat('backup', backupUrl, 'img-backup', { limits: { maxRefs: 4 }, io: { inputs: ['text', 'image'], outputs: ['image'] }, cost: { kind: 'metered' }, privacy: 'cloud' }),
    };
    s.keys.primary = 'primary-key-12345678';
    s.keys.backup = 'backup-key-12345678';
    s.routes.image = [{ provider: 'primary', model: 'img-primary' }, { provider: 'backup', model: 'img-backup' }];
    s.fallback.image = 'retryable';
  });
  await freshProviders();
  calls.length = 0;

  const text = await runGet(root, 'image', { out: 'two', prompt: 'two cats', ref: ['assets/ref-a.png', 'assets/ref-b.png'] });
  assert.match(text, /"src": "assets\/two.png"/);
  assert.deepEqual(calls.map((c) => c.path), ['/v1/image'], 'the primary never received the request');
  assert.equal(JSON.parse(calls[0].body).provider, 'backup');
});

test('a privacy-local request never falls back to a cloud candidate', async () => {
  const primaryUrl = await listen((_req, res) => { res.writeHead(503).end('down'); });
  const cloudUrl = await listen((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }).end('{}'); });
  calls.length = 0;
  await changeSettings((s) => {
    s.providers = {
      localish: flat('localish', primaryUrl, 'img-local', { cost: { kind: 'free' }, privacy: 'local' }),
      cloud: flat('cloud', cloudUrl, 'img-cloud', { cost: { kind: 'metered' }, privacy: 'cloud' }),
    };
    s.keys.localish = 'local-key-12345678';
    s.keys.cloud = 'cloud-key-12345678';
    s.routes.image = [{ provider: 'localish', model: 'img-local' }, { provider: 'cloud', model: 'img-cloud' }];
    s.fallback.image = 'always';
  });
  await freshProviders();
  calls.length = 0;

  await assert.rejects(() => runGet(root, 'image', { out: 'private', prompt: 'x' }, { privacy: 'local' }), (e) => {
    return /rate-limited|server-error|privacy|no usable/i.test(e.message);
  });
  assert.deepEqual(calls.map((c) => c.path), ['/v1/image'], 'only the local candidate was tried');
});

test('a project budget of zero keeps a media request on free models', async () => {
  const answer = (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ files: [{ path: 'assets/budget.png', b64: PNG }], receipt: { src: 'assets/budget.png' } })); };
  const paidUrl = await listen(answer);
  const freeUrl = await listen(answer);
  calls.length = 0;
  await changeSettings((s) => {
    s.providers = {
      paid: flat('paid', paidUrl, 'img-paid', { cost: { kind: 'metered' }, privacy: 'cloud' }),
      free: flat('free', freeUrl, 'img-free', { cost: { kind: 'free' }, privacy: 'cloud' }),
    };
    s.keys.paid = 'paid-key-12345678';
    s.keys.free = 'free-key-12345678';
    s.routes.image = [{ provider: 'paid', model: 'img-paid' }, { provider: 'free', model: 'img-free' }];
    s.fallback.image = 'always';
  });
  await freshProviders();
  const settingsDir = join(root, '.film');
  mkdirSync(settingsDir, { recursive: true });
  const settingsFile = join(settingsDir, 'settings.json');
  try {
    writeFileSync(settingsFile, JSON.stringify({ budget: { maxUsd: 0 } }));
    await runGet(root, 'image', { out: 'free', prompt: 'x' });
    assert.deepEqual(calls.filter((c) => c.body).map((c) => JSON.parse(c.body).provider), ['free'], 'the paid candidate is skipped, not tried');

    calls.length = 0;
    writeFileSync(settingsFile, JSON.stringify({ budget: { maxUsd: 5 } }));
    await runGet(root, 'image', { out: 'paid', prompt: 'x' });
    assert.deepEqual(calls.filter((c) => c.body).map((c) => JSON.parse(c.body).provider), ['paid'], 'a positive budget allows the paid candidate');
  } finally {
    rmSync(settingsFile, { force: true });
  }
});

test('a wrong command stays a usage error (exit 2), even when a route exists', async () => {
  await changeSettings((s) => { s.routes.image = [{ provider: 'localish', model: 'img-local' }]; });
  await assert.rejects(() => runGet(root, 'image', { out: 'a/b', prompt: 'x' }), (e) => e.code === 2 && /--out is a name/.test(e.message));
});
