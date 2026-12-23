import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutoEditError } from './core.mjs';
import {
  discoverHost, createHostClient, resolveProjectId, routeForAction, keysEqual, cliPackageVersion,
  HOST_PROTOCOL, HOST_UNAVAILABLE_NEXT_ACTIONS, HOST_ACTION_ROUTES,
} from './host-client.mjs';
import { prepareAuthorization, hostUnavailable as gateHostUnavailable } from '../../plugins/edit/gate.mjs';
import { agentKeyOf } from '../../studio/server/projects.mjs';

/* Distinct sentinel keys: none of these may ever appear in reports, results, errors, URLs or nextActions. */
const PERSON_KEY = '0f1e2d3c4b5a69788796a5b4c3d2e1f00112233445566778899aabbccddeeff0'.slice(0, 48);
const AGENT_KEY = 's3ntinelAgentKeyBoundary0123456789abcdef';
const DERIVED_AGENT_KEY = agentKeyOf(PERSON_KEY);
const SECRETS = [PERSON_KEY, AGENT_KEY, DERIVED_AGENT_KEY];

const ENV_KEYS = ['OPENFILM_HOME', 'OPENFILM_STUDIO_PORT', 'OPENFILM_AGENT', 'OPENFILM_AGENT_NAME'];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), `openfilm-host-client-${prefix}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function prepareHome(home, origin, {
  fileKey = PERSON_KEY, runKey = fileKey, keyKind = null, pid = process.pid,
  writeRun = true, runExtra = {},
} = {}) {
  mkdirSync(home, { recursive: true });
  if (fileKey) writeFileSync(join(home, 'key'), fileKey, { mode: 0o600 });
  if (writeRun) {
    const run = {
      ...(pid !== undefined ? { pid } : {}),
      origin,
      ...(runKey ? { key: runKey } : {}),
      ...(keyKind ? { keyKind } : {}),
      ...runExtra,
    };
    writeFileSync(join(home, 'run.json'), JSON.stringify(run));
  }
}

function writeRunRaw(home, text) {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'run.json'), text);
}

function tempProject(t, prefix = 'project') {
  const dir = tempDir(t, prefix);
  writeFileSync(join(dir, 'film.html'), '<!doctype html><html><body></body></html>');
  return dir;
}

/** Start a fake Studio HTTP server on an ephemeral loopback port. */
async function startStudio({ home = '', health = {}, projects = [], handler = null } = {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString('utf8');
      let body = null;
      if (text) { try { body = JSON.parse(text); } catch { body = text; } }
      const entry = { method: req.method, url: req.url, headers: { ...req.headers }, body, text };
      requests.push(entry);
      const send = (status, payload, extraHeaders = {}) => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...extraHeaders });
        res.end(JSON.stringify(payload));
      };
      if (req.url === '/api/health') {
        if (typeof health === 'function') { await health(req, res, entry, send); return; }
        return send(200, {
          product: 'openfilm-studio',
          protocol: HOST_PROTOCOL,
          version: cliPackageVersion(),
          home: sha256(home),
          filmOrigin: 'http://127.0.0.1:1',
          ...health,
        });
      }
      if (handler) {
        const handled = await handler({ req, res, entry, send });
        if (handled === true) return;
      }
      if (req.url === '/api/projects' && req.method === 'GET') {
        if (typeof projects === 'function') return projects(req, res, entry, send);
        return send(200, { projects: Array.isArray(projects) ? projects : [] });
      }
      return send(404, { error: { code: 'not-found', message: 'no route', exitCode: 4, retryable: false, where: 'host' } });
    } catch (error) {
      try {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'fake-server-error', message: String(error?.message ?? error) } }));
      } catch { /* socket already gone */ }
    }
  });
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    port,
    requests,
    close: async () => {
      const done = new Promise((resolveClose) => server.close(() => resolveClose()));
      server.closeAllConnections?.();
      await done;
    },
  };
}

/** Assert a sentinel key never appears in any JSON/string/error output. */
function assertNoSecret(value, label, secrets = SECRETS) {
  let text;
  if (value instanceof Error) {
    text = [value.name, value.message, value.stack, JSON.stringify(value), JSON.stringify(value.data ?? null)].join('\n');
  } else if (typeof value === 'string') {
    text = value;
  } else {
    text = JSON.stringify(value ?? null);
  }
  for (const secret of secrets) {
    assert.ok(!text.includes(secret), `${label} leaked a sentinel key`);
  }
  return text;
}

function assertNoKeysInUrls(studio) {
  for (const secret of SECRETS) {
    for (const request of studio.requests) {
      assert.ok(!request.url.includes(secret), `URL leaked key: ${request.url}`);
    }
  }
}

function assertHostUnavailable(error, reason, { discoveryNextActions = true } = {}) {
  assert.ok(error instanceof AutoEditError, `expected AutoEditError, got ${error}`);
  assert.equal(error.code, 'host-unavailable');
  assert.equal(error.exitCode, 1);
  assert.equal(error.retryable, true);
  assert.equal(error.where, 'host');
  assert.equal(error.data?.code, 'host-unavailable');
  assert.equal(error.data?.reason, reason);
  assert.equal(error.data?.details?.reason, reason);
  assert.ok(Array.isArray(error.data?.nextActions) && error.data.nextActions.length > 0);
  if (discoveryNextActions) {
    for (const action of ['start-studio', 'run-auto-edit-doctor', 'use-offline-candidate']) {
      assert.ok(error.data.nextActions.includes(action), `missing nextAction ${action}`);
    }
  }
  assertNoSecret(error, `host-unavailable error (${reason})`);
}

function envelope(data = {}, extra = {}) {
  return { schema: 'openfilm.auto-edit/1', command: 'test', ok: true, status: 'ok', data, warnings: [], nextActions: [], ...extra };
}

function failedEnvelope({ status = 400, error, data = null, nextActions = [] }) {
  return {
    schema: 'openfilm.auto-edit/1',
    command: 'test',
    ok: false,
    status: 'failed',
    data,
    error,
    warnings: [],
    nextActions,
  };
}

test('discoverHost reads run.json, validates health home/pid, and returns safe host info', async (t) => {
  const home = tempDir(t, 'home');
  const studio = await startStudio({ home });
  t.after(() => studio.close());
  prepareHome(home, studio.origin, { fileKey: PERSON_KEY, runKey: PERSON_KEY, pid: process.pid });

  let pidSeen = null;
  const host = await discoverHost({ home, env: {}, pidAlive: (pid) => { pidSeen = pid; return true; } });
  assert.equal(pidSeen, process.pid);
  assert.equal(host.origin, studio.origin);
  assert.equal(host.originSource, 'run-json');
  assert.equal(host.version, cliPackageVersion());
  assert.equal(host.pid, process.pid);
  assert.equal(host.homeTag, sha256(home));
  assert.equal(host.identity, 'person');
  assert.equal(host.identitySource, 'studio-key');
  assert.equal(host.key, PERSON_KEY);
  assertNoSecret(JSON.stringify(host), 'host JSON');
  assert.deepEqual(studio.requests.map((r) => `${r.method} ${r.url}`), ['GET /api/health']);
});

test('missing run.json falls back to an integer OPENFILM_STUDIO_PORT; invalid values never become a host', async (t) => {
  const home = tempDir(t, 'home');
  const studio = await startStudio({ home });
  t.after(() => studio.close());
  prepareHome(home, '', { fileKey: PERSON_KEY, writeRun: false });

  const host = await discoverHost({ home, env: { OPENFILM_STUDIO_PORT: String(studio.port) } });
  assert.equal(host.origin, studio.origin);
  assert.equal(host.originSource, 'fallback-port');
  assert.equal(host.identity, 'person');
  assert.equal(host.identitySource, 'studio-key');
  assert.deepEqual(studio.requests.map((r) => r.url), ['/api/health']);

  const badValues = ['127.0.0.1:4747', 'http://evil.example:4747', 'not-a-port', '99999', '0', '-1', '4747.5', 'localhost'];
  for (const bad of badValues) {
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({
        product: 'openfilm-studio', version: cliPackageVersion(), home: sha256(home), filmOrigin: 'http://127.0.0.1:1',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const h = await discoverHost({ home, env: { OPENFILM_STUDIO_PORT: bad }, fetchImpl });
    assert.equal(h.origin, 'http://127.0.0.1:4747', `bad port ${bad} must fall back to 4747`);
    assert.equal(h.originSource, 'fallback-port');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, 'http://127.0.0.1:4747/api/health');
  }
});

test('discovery rejects wrong home, non-loopback origins, and stale/corrupt run.json', async (t) => {
  const home = tempDir(t, 'home');

  // Wrong home tag.
  const wrongHomeStudio = await startStudio({ home, health: { home: sha256('another-home') } });
  t.after(() => wrongHomeStudio.close());
  prepareHome(home, wrongHomeStudio.origin);
  await assert.rejects(() => discoverHost({ home, env: {} }), (err) => {
    assertHostUnavailable(err, 'home-mismatch');
    assert.equal(err.expected, sha256(home));
    assert.equal(err.actual, sha256('another-home'));
    return true;
  });

  // Non-loopback / tricks must fail before any fetch call.
  const badOrigins = [
    'http://192.168.1.5:4747', 'https://example.com:4747', 'http://user:pass@127.0.0.1:4747',
    'http://127.0.0.1:4747/?x=1', 'http://127.0.0.1:4747/#frag', 'http://127.0.0.1:4747/path',
    'http://127.0.0.1:99999', 'ftp://127.0.0.1:4747', 'http://127.0.0.1.evil.example:4747',
    'not a url', 'http://localhost.evil.example:4747',
  ];
  for (const origin of badOrigins) {
    prepareHome(home, origin, { pid: undefined });
    let calls = 0;
    const fetchImpl = async () => { calls += 1; throw new Error('fetch must not run'); };
    await assert.rejects(() => discoverHost({ home, env: {}, fetchImpl, pidAlive: () => true }), (err) => {
      assertHostUnavailable(err, 'non-loopback');
      return true;
    });
    assert.equal(calls, 0, `non-loopback origin ${origin} must not call fetch`);
  }

  // Loopback variants that are valid (with a fake health response).
  for (const origin of [`http://127.0.0.1:${wrongHomeStudio.port}`, `http://localhost:${wrongHomeStudio.port}`, `http://[::1]:${wrongHomeStudio.port}`]) {
    prepareHome(home, origin, { pid: undefined });
    const seen = [];
    const fetchImpl = async (url) => {
      seen.push(url);
      return new Response(JSON.stringify({
        product: 'openfilm-studio', version: cliPackageVersion(), home: sha256(home), filmOrigin: 'http://127.0.0.1:1',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const host = await discoverHost({ home, env: {}, fetchImpl, pidAlive: () => true });
    assert.equal(seen[0], `${origin}/api/health`);
    assert.equal(host.origin, origin);
  }

  // Corrupt run.json, missing origin, stale pid.
  writeRunRaw(home, '{not json');
  await assert.rejects(() => discoverHost({ home, env: {} }), (err) => { assertHostUnavailable(err, 'no-host'); return true; });
  writeRunRaw(home, JSON.stringify({ pid: process.pid }));
  await assert.rejects(() => discoverHost({ home, env: {} }), (err) => { assertHostUnavailable(err, 'no-host'); return true; });
  prepareHome(home, wrongHomeStudio.origin, { pid: 424242 });
  let calls = 0;
  await assert.rejects(() => discoverHost({
    home, env: {}, pidAlive: () => false, fetchImpl: async () => { calls += 1; throw new Error('no fetch'); },
  }), (err) => {
    assertHostUnavailable(err, 'no-host');
    assert.equal(err.data.details.cause, 'stale-run-json');
    return true;
  });
  assert.equal(calls, 0, 'stale pid must be rejected before fetch');

  // Product version is descriptive only: a different major version is still compatible when the protocol matches.
  const major = Number(cliPackageVersion().split('.')[0]);
  const protocolStudio = await startStudio({ home, health: { version: `${major + 1}.0.0`, protocol: HOST_PROTOCOL } });
  t.after(() => protocolStudio.close());
  prepareHome(home, protocolStudio.origin);
  const viaProtocol = await discoverHost({ home, env: {} });
  assert.equal(viaProtocol.origin, protocolStudio.origin);
  assert.equal(viaProtocol.protocol, HOST_PROTOCOL);
  assert.equal(viaProtocol.protocolStatus, 'compatible');

  const compatibleStudio = await startStudio({ home, health: { version: `${major}.99.0` } });
  t.after(() => compatibleStudio.close());
  prepareHome(home, compatibleStudio.origin);
  const sameMajor = await discoverHost({ home, env: {} });
  assert.equal(sameMajor.version, `${major}.99.0`);
  assert.equal(sameMajor.protocolStatus, 'compatible');
});

test('health protocol negotiation: missing/invalid/incompatible are distinguishable, reads continue and writes fail closed', async (t) => {
  const home = tempDir(t, 'home');
  const project = tempProject(t, 'project');
  const major = Number(cliPackageVersion().split('.')[0]);

  for (const [label, health, expectedStatus, expectedReason] of [
    ['missing', { protocol: undefined, version: `${major}.0.0` }, 'missing', 'protocol-missing'],
    ['invalid', { protocol: 'not a protocol', version: cliPackageVersion() }, 'invalid', 'protocol-invalid'],
    ['incompatible', { protocol: 'openfilm.auto-edit/2', version: cliPackageVersion() }, 'incompatible', 'protocol-incompatible'],
  ]) {
    const studio = await startStudio({
      home,
      health: typeof health.protocol === 'undefined' ? { protocol: null, ...health } : health,
      projects: [{ id: 'p1', path: project }],
      handler: ({ req, send }) => {
        if (req.url === '/api/projects') { send(200, { ok: true, projects: [{ id: 'p1', path: project }] }); return true; }
        if (req.url.endsWith('/auto-edit/edit/apply')) { send(200, { ok: true, status: 'ok', data: { applied: true } }); return true; }
        if (req.url.endsWith('/auto-edit/edit/undo')) { send(200, { ok: true, status: 'ok', data: { undone: true } }); return true; }
        return false;
      },
    });
    t.after(() => studio.close());
    prepareHome(home, studio.origin);
    const client = await createHostClient({ home, projectRoot: project, env: {} });
    assert.ok(client.host, label);
    assert.equal(client.host.protocolStatus, expectedStatus, label);
    assert.equal(client.host.protocolReason, expectedReason, label);
    const report = await client.report();
    assert.equal(report.available, true, label);
    assert.equal(report.protocolSupported, false, label);
    assert.equal(report.protocolStatus, expectedStatus, label);
    assert.equal(report.protocolReason, expectedReason, label);
    assert.equal(report.protocolError.reason, expectedReason, label);
    assert.equal(report.projectBound, true, label);
    // Read-only GET continues.
    const read = await client.request('auto-edit/operations', undefined, { method: 'GET' }).catch((e) => e);
    assert.equal(read.code === 'host-protocol-incompatible', false, `${label} read must not be blocked: ${read.message}`);
    // Dry-run continues too.
    const dry = await client.request('auto-edit/edit/apply', { ops: [], dryRun: true }).catch((e) => e);
    assert.notEqual(dry.code, 'host-protocol-incompatible', label);
    // Writes fail closed before any HTTP request.
    const before = studio.requests.filter((r) => r.method !== 'GET').length;
    await assert.rejects(() => client.request('auto-edit/edit/apply', { ops: [{ op: 'volume', id: 'c1', value: 0.5 }] }), (err) => {
      assert.equal(err.code, 'host-protocol-incompatible', label);
      assert.equal(err.exitCode, 4, label);
      assert.equal(err.retryable, false, label);
      assert.equal(err.data.reason, expectedReason, label);
      assert.equal(err.data.protocolStatus, expectedStatus, label);
      assert.deepEqual(err.data.nextActions, ['upgrade-studio', 'upgrade-cli', 'run-auto-edit-doctor'], label);
      return true;
    });
    await assert.rejects(() => client.request('auto-edit/edit/undo', { undoOf: 'op1' }), (err) => err.code === 'host-protocol-incompatible');
    assert.equal(studio.requests.filter((r) => r.method !== 'GET').length, before, `${label} writes must not reach HTTP`);
  }
});

test('app:false is still a valid HTTP host; app is optional and descriptive', async (t) => {
  const home = tempDir(t, 'home');
  const project = tempProject(t, 'project');
  const studio = await startStudio({ home, health: { app: false }, projects: [{ id: 'p1', path: project }] });
  t.after(() => studio.close());
  prepareHome(home, studio.origin);
  const host = await discoverHost({ home, env: {} });
  assert.equal(host.protocolStatus, 'compatible');
  assert.equal(host.app, false);
  const client = await createHostClient({ home, projectRoot: project, env: {} });
  const report = await client.report();
  assert.equal(report.available, true);
  assert.equal(report.app, false);
  assert.equal(report.protocolSupported, true);
  assert.equal(report.projectId, 'p1');
});

test('readOnly discovery never creates <home>/key', async (t) => {
  const home = tempDir(t, 'home');
  const studio = await startStudio({ home });
  t.after(() => studio.close());
  prepareHome(home, studio.origin, { fileKey: null, runKey: null });
  const host = await discoverHost({ home, env: {}, readOnly: true });
  assert.equal(host.protocolStatus, 'compatible');
  assert.equal(existsSync(join(home, 'key')), false);
  const client = await createHostClient({ home, env: {}, readOnly: true });
  const report = await client.report();
  assert.equal(report.available, true);
  assert.equal(existsSync(join(home, 'key')), false);
});

test('health 502, timeout, wrong product, and unreachable fallback map to documented reasons', async (t) => {
  const home = tempDir(t, 'home');

  const studio502 = await startStudio({
    home,
    health: (req, res, entry, send) => send(502, { error: 'bad gateway' }),
  });
  t.after(() => studio502.close());
  prepareHome(home, studio502.origin);
  await assert.rejects(() => discoverHost({ home, env: {} }), (err) => {
    assertHostUnavailable(err, 'timeout');
    assert.equal(err.data.details.cause, 'http-502');
    return true;
  });

  // Timeout while run.json exists -> reason timeout.
  prepareHome(home, 'http://127.0.0.1:4747', { pid: undefined });
  const hangingFetch = (url, init) => new Promise((_, reject) => {
    init?.signal?.addEventListener?.('abort', () => {
      const abortError = new Error('aborted');
      abortError.name = 'AbortError';
      reject(abortError);
    });
  });
  await assert.rejects(() => discoverHost({ home, env: {}, fetchImpl: hangingFetch, timeoutMs: 25 }), (err) => {
    assertHostUnavailable(err, 'timeout');
    assert.equal(err.data.details.cause, 'timeout');
    return true;
  });

  // No run.json and fallback unreachable -> no-host.
  rmSync(join(home, 'run.json'), { force: true });
  const refused = async () => {
    const error = new Error('connect ECONNREFUSED 127.0.0.1:4747');
    error.code = 'ECONNREFUSED';
    throw error;
  };
  await assert.rejects(() => discoverHost({ home, env: {}, fetchImpl: refused }), (err) => {
    assertHostUnavailable(err, 'no-host');
    assert.equal(err.data.details.cause, 'unreachable-fallback');
    return true;
  });

  // Something else on the fallback port (wrong product) -> no-host.
  const wrongProduct = await startStudio({ home, health: { product: 'some-other-app' } });
  t.after(() => wrongProduct.close());
  prepareHome(home, '', { writeRun: false });
  await assert.rejects(() => discoverHost({ home, env: { OPENFILM_STUDIO_PORT: String(wrongProduct.port) } }), (err) => {
    assertHostUnavailable(err, 'no-host');
    assert.equal(err.data.details.cause, 'wrong-product');
    return true;
  });
});

test('identity selection sends only x-studio-key and never exposes the key', async (t) => {
  const home = tempDir(t, 'home');
  const project = tempProject(t);

  // Agent env without run.json agent key derives agentKeyOf(studioKey()).
  {
    const studio = await startStudio({ home, projects: [{ id: 'p1', path: project }] });
    t.after(() => studio.close());
    prepareHome(home, studio.origin, { fileKey: PERSON_KEY, runKey: PERSON_KEY });
    const client = await createHostClient({
      home, projectRoot: project, env: { OPENFILM_AGENT: '1' }, fetchImpl: fetch, timeoutMs: 2000, discoveryTimeoutMs: 500,
    });
    assert.equal(client.identity, 'agent');
    assert.equal(client.identitySource, 'studio-key');
    const report = await client.report();
    assert.equal(report.available, true);
    assert.equal(report.identity, 'agent');
    assert.equal(report.identitySource, 'studio-key');
    assert.equal(report.projectBound, true);
    const projectsRequest = studio.requests.find((r) => r.url === '/api/projects');
    assert.equal(projectsRequest.headers['x-studio-key'], DERIVED_AGENT_KEY);
    assert.notEqual(projectsRequest.headers['x-studio-key'], PERSON_KEY);
    assertNoSecret(report, 'agent-by-studio-key report');
    assertNoKeysInUrls(studio);
  }

  // Agent env prefers run.json key when keyKind === 'agent'.
  {
    const studio = await startStudio({ home, projects: [{ id: 'p1', path: project }] });
    t.after(() => studio.close());
    prepareHome(home, studio.origin, { fileKey: PERSON_KEY, runKey: AGENT_KEY, keyKind: 'agent' });
    const client = await createHostClient({
      home, projectRoot: project, env: { OPENFILM_AGENT: '1' }, fetchImpl: fetch, timeoutMs: 2000, discoveryTimeoutMs: 500,
    });
    assert.equal(client.identity, 'agent');
    assert.equal(client.identitySource, 'run-json');
    const report = await client.report();
    assert.equal(report.identity, 'agent');
    assert.equal(report.identitySource, 'run-json');
    const projectsRequest = studio.requests.find((r) => r.url === '/api/projects');
    assert.equal(projectsRequest.headers['x-studio-key'], AGENT_KEY);
    assertNoSecret(report, 'agent-by-run-json report');
    assertNoKeysInUrls(studio);
  }

  // No OPENFILM_AGENT -> person studio key.
  {
    const studio = await startStudio({ home, projects: [{ id: 'p1', path: project }] });
    t.after(() => studio.close());
    prepareHome(home, studio.origin, { fileKey: PERSON_KEY, runKey: PERSON_KEY });
    const client = await createHostClient({
      home, projectRoot: project, env: {}, fetchImpl: fetch, timeoutMs: 2000, discoveryTimeoutMs: 500,
    });
    assert.equal(client.identity, 'person');
    assert.equal(client.identitySource, 'studio-key');
    const report = await client.report();
    assert.equal(report.identity, 'person');
    const projectsRequest = studio.requests.find((r) => r.url === '/api/projects');
    assert.equal(projectsRequest.headers['x-studio-key'], PERSON_KEY);
    assertNoSecret(report, 'person report');
    assertNoKeysInUrls(studio);
  }
});

test('a 401 with run.json keyKind agent retries once with the agent key, same opId, and marks identity agent/run-json', async (t) => {
  const home = tempDir(t, 'home');
  const project = tempProject(t);
  const studio = await startStudio({
    home,
    projects: [{ id: 'p1', path: project }],
    handler: ({ entry, send }) => {
      if (entry.url === '/api/projects/p1/auto-edit/edit/apply') {
        const headerKey = entry.headers['x-studio-key'];
        if (headerKey !== AGENT_KEY) {
          send(401, failedEnvelope({
            status: 401,
            data: { code: 'bad-key', reason: 'person-key-not-allowed' },
            error: {
              code: 'key-rejected',
              message: `bad key ${headerKey}`,
              exitCode: 4,
              retryable: false,
              where: 'host',
            },
            nextActions: ['check-identity'],
          }));
          return true;
        }
        send(200, envelope({ opId: entry.body.opId, applied: true, replayed: false }));
        return true;
      }
      return false;
    },
  });
  t.after(() => studio.close());
  prepareHome(home, studio.origin, { fileKey: PERSON_KEY, runKey: AGENT_KEY, keyKind: 'agent' });

  const client = await createHostClient({
    home, projectRoot: project, env: {}, fetchImpl: fetch, timeoutMs: 2000, discoveryTimeoutMs: 500,
  });
  assert.equal(client.identity, 'person');
  assert.equal(client.identitySource, 'studio-key');

  const result = await client.request('auto-edit/edit/apply', { ops: [{ op: 'move' }], opId: 'op-401', baseHash: 'base' });
  assert.equal(result.ok, true);
  assert.equal(result.data.opId, 'op-401');
  assert.equal(result.data.host.identity, 'agent');
  assert.equal(result.data.host.identitySource, 'run-json');
  assert.equal(result.host.identity, 'agent');
  assert.equal(result.host.identitySource, 'run-json');
  assert.equal(client.identity, 'agent');
  assert.equal(client.identitySource, 'run-json');

  const targetRequests = studio.requests.filter((r) => r.url === '/api/projects/p1/auto-edit/edit/apply');
  assert.equal(targetRequests.length, 2, '401 must trigger exactly one retry');
  assert.equal(targetRequests[0].headers['x-studio-key'], PERSON_KEY);
  assert.equal(targetRequests[1].headers['x-studio-key'], AGENT_KEY);
  assert.equal(targetRequests[0].text, targetRequests[1].text, 'retry must send the exact same body');
  assert.equal(targetRequests[0].body.opId, 'op-401');
  assert.equal(targetRequests[1].body.opId, 'op-401');

  const report = await client.report();
  assert.equal(report.identity, 'agent');
  assert.equal(report.identitySource, 'run-json');
  assert.equal(report.projectBound, true);
  assertNoSecret(result, '401-retry result');
  assertNoSecret(report, '401-retry report');
  assertNoSecret(client.host, 'client host');
  assertNoKeysInUrls(studio);
});

test('project binding matches canonical realpath (not basename or order), detects mismatch and duplicates', async (t) => {
  const home = tempDir(t, 'home');
  const parent = tempDir(t, 'projects');
  const root = join(parent, 'cut', 'proj');
  const sameBasename = join(parent, 'other', 'proj');
  const other = join(parent, 'elsewhere');
  mkdirSync(root, { recursive: true });
  mkdirSync(sameBasename, { recursive: true });
  mkdirSync(other, { recursive: true });
  writeFileSync(join(root, 'film.html'), '<html></html>');

  // Matching entry by realpath, even with a different name and listed after a same-basename project.
  const studio = await startStudio({
    home,
    projects: [
      { id: 'same-basename', path: sameBasename, name: 'proj' },
      { id: 'chosen', path: root, name: 'Totally Different Display Name' },
    ],
  });
  t.after(() => studio.close());
  prepareHome(home, studio.origin);
  const host = await discoverHost({ home, env: {} });
  const binding = await resolveProjectId(host, join(root, '.', ''));
  assert.equal(binding.projectId, 'chosen');
  assert.equal(binding.root, realpathSync(root));
  assert.equal(binding.localRoot, realpathSync(root));
  assert.equal(binding.matchedBy, 'realpath');
  assert.deepEqual(binding.warnings, []);
  const projectsRequest = studio.requests.find((r) => r.url === '/api/projects');
  assert.equal(projectsRequest.headers['x-studio-key'], PERSON_KEY);
  assertNoSecret(binding, 'binding');

  // Mismatch: expected local root, actual Studio roots, exit 4, no key.
  const mismatchStudio = await startStudio({
    home,
    projects: [{ id: 'other', path: other }, { id: 'same-basename', path: sameBasename }],
  });
  t.after(() => mismatchStudio.close());
  prepareHome(home, mismatchStudio.origin);
  const mismatchHost = await discoverHost({ home, env: {} });
  await assert.rejects(() => resolveProjectId(mismatchHost, root), (err) => {
    assert.ok(err instanceof AutoEditError);
    assert.equal(err.code, 'host-project-mismatch');
    assert.equal(err.exitCode, 4);
    assert.equal(err.retryable, false);
    assert.equal(err.where, 'project');
    assert.equal(err.expected, realpathSync(root));
    assert.deepEqual(err.actual, [realpathSync(other), realpathSync(sameBasename)]);
    assert.deepEqual(err.data.actual, [realpathSync(other), realpathSync(sameBasename)]);
    assert.equal(err.data.code, 'host-project-mismatch');
    assert.ok(Array.isArray(err.data.nextActions) && err.data.nextActions.length > 0);
    assertNoSecret(err, 'project mismatch');
    return true;
  });

  // Duplicate matches: pick the first non-missing entry and warn instead of guessing.
  const dupStudio = await startStudio({
    home,
    projects: [
      { id: 'missing-first', path: root, missing: true },
      { id: 'good-first', path: root },
      { id: 'good-second', path: root },
    ],
  });
  t.after(() => dupStudio.close());
  prepareHome(home, dupStudio.origin);
  const dupClient = await createHostClient({
    home, projectRoot: root, env: {}, fetchImpl: fetch, timeoutMs: 2000, discoveryTimeoutMs: 500,
  });
  const dupBinding = await resolveProjectId(dupClient, root);
  assert.equal(dupBinding.projectId, 'good-first');
  assert.ok(dupBinding.warnings.includes('duplicate-project-matches'));
  const dupReport = await dupClient.report();
  assert.equal(dupReport.projectBound, true);
  assert.equal(dupReport.projectId, 'good-first');
  assert.ok(dupReport.warnings.includes('duplicate-project-matches'));
  assertNoSecret(dupReport, 'duplicate report');
});

test('projects list failures (403/401/invalid) map to authorization-required, host-auth-failed, host-error', async (t) => {
  const home = tempDir(t, 'home');
  const project = tempProject(t);
  let mode = 'forbidden';
  const studio = await startStudio({
    home,
    handler: ({ entry, send }) => {
      if (entry.url !== '/api/projects') return false;
      if (mode === 'forbidden') {
        send(403, failedEnvelope({
          status: 403,
          data: { code: 'delegation-required', reason: 'delegation-missing' },
          error: { code: 'delegation-required', message: 'delegation required', exitCode: 4, retryable: false, where: 'host' },
        }));
        return true;
      }
      if (mode === 'unauthorized') {
        send(401, failedEnvelope({
          status: 401,
          error: { code: 'unauthorized', message: 'bad key', exitCode: 4, retryable: false, where: 'host' },
        }));
        return true;
      }
      if (mode === 'invalid') {
        send(200, { projects: 'not-an-array' });
        return true;
      }
      send(200, { projects: [{ id: 'p1', path: project }] });
      return true;
    },
  });
  t.after(() => studio.close());
  prepareHome(home, studio.origin);
  const host = await discoverHost({ home, env: {} });

  await assert.rejects(() => resolveProjectId(host, project), (err) => {
    assert.equal(err.code, 'authorization-required');
    assert.equal(err.exitCode, 4);
    assert.equal(err.retryable, false);
    assert.equal(err.data.upstreamCode, 'delegation-required');
    assert.equal(err.data.reason, 'delegation-missing');
    assert.ok(err.data.nextActions.some((a) => String(a).includes('request-studio-approval')));
    assertNoSecret(err, 'projects 403');
    return true;
  });

  mode = 'unauthorized';
  await assert.rejects(() => resolveProjectId(host, project), (err) => {
    assert.equal(err.code, 'host-auth-failed');
    assert.equal(err.exitCode, 4);
    assert.equal(err.retryable, false);
    assert.equal(err.where, 'host');
    assert.ok(err.data.nextActions.length > 0);
    assertNoSecret(err, 'projects 401');
    return true;
  });

  mode = 'invalid';
  await assert.rejects(() => resolveProjectId(host, project), (err) => {
    assert.equal(err.code, 'host-error');
    assert.equal(err.exitCode, 1);
    assert.equal(err.data.reason, 'invalid-projects-list');
    assert.ok(err.data.nextActions.length > 0);
    assertNoSecret(err, 'invalid projects list');
    return true;
  });
});

test('request() posts complete bodies, attaches safe host info, normalizes routes, and rejects bad routes', async (t) => {
  const home = tempDir(t, 'home');
  const project = tempProject(t);
  const seen = [];
  const studio = await startStudio({
    home,
    projects: [{ id: 'p 1', path: project }],
    handler: ({ entry, send }) => {
      if (entry.url === `/api/projects/${encodeURIComponent('p 1')}/auto-edit/edit/apply`) {
        seen.push(entry);
        send(200, envelope({
          opId: entry.body.opId,
          replayed: false,
          host: { origin: 'http://attacker.invalid', identity: 'nope' },
          echo: 'ok',
        }, { warnings: ['note'], nextActions: ['next'] }));
        return true;
      }
      if (entry.url === `/api/projects/${encodeURIComponent('p 1')}/auto-edit/edit/undo`) {
        seen.push(entry);
        send(200, envelope({ opId: entry.body.opId, undone: true, replayed: true }));
        return true;
      }
      if (entry.url === `/api/projects/${encodeURIComponent('p 1')}/context` && entry.method === 'GET') {
        seen.push(entry);
        send(200, envelope({ project: { id: 'p 1' } }));
        return true;
      }
      return false;
    },
  });
  t.after(() => studio.close());
  prepareHome(home, studio.origin);
  const client = await createHostClient({
    home, projectRoot: project, env: {}, fetchImpl: fetch, timeoutMs: 2000, discoveryTimeoutMs: 500,
  });

  const body = { ops: [{ op: 'move', clip: 'a', at: 1 }], opId: 'op-success', baseHash: 'hash-1' };
  const result = await client.request('edit/apply', body);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'ok');
  assert.equal(result.data.opId, 'op-success');
  assert.equal(result.data.replayed, false);
  assert.equal(result.data.echo, 'ok');
  assert.equal(result.data.host.origin, studio.origin);
  assert.equal(result.data.host.identity, 'person');
  assert.equal(result.host.origin, studio.origin);
  assert.deepEqual(result.warnings, ['note']);
  assert.deepEqual(result.nextActions, ['next']);
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].headers['content-type'], 'application/json');
  assert.equal(seen[0].headers['x-studio-key'], PERSON_KEY);
  assert.deepEqual(seen[0].body, body);
  assertNoSecret(result, 'success result');
  assertNoKeysInUrls(studio);

  const undoResult = await client.request('auto-edit/edit/undo', { opId: 'undo-1', undoOf: 'op-success', newOpId: 'undo-1', baseHash: 'hash-1' });
  assert.equal(undoResult.data.replayed, true);
  assert.equal(seen[1].method, 'POST');
  assert.equal(seen[1].url, `/api/projects/${encodeURIComponent('p 1')}/auto-edit/edit/undo`);
  assertNoSecret(undoResult, 'undo result');

  const contextResult = await client.request('context', undefined, { method: 'GET' });
  assert.equal(contextResult.ok, true);
  assert.equal(seen[2].method, 'GET');
  assert.equal(seen[2].url, `/api/projects/${encodeURIComponent('p 1')}/context`);

  const beforeBad = studio.requests.length;
  const badRoutes = [
    '', 'http://evil.example/auto-edit/edit/apply', '/api/projects/x/auto-edit/edit/apply',
    'auto-edit/../edit/apply', 'auto-edit/%2e%2e/edit/apply', 'auto-edit/edit/apply?x=1',
    'auto-edit/edit/apply#frag', 'auto-edit/edit//apply', 'auto-edit\\edit\\apply',
    'auto-edit/edit/apply ', 'auto-edit/%2fapply',
  ];
  for (const route of badRoutes) {
    await assert.rejects(() => client.request(route, { opId: 'op-bad' }), (err) => {
      assert.ok(err instanceof AutoEditError);
      assert.equal(err.code, 'usage');
      assert.equal(err.exitCode, 2);
      assertNoSecret(err, `bad route ${route}`);
      return true;
    });
  }
  assert.equal(studio.requests.length, beforeBad, 'invalid routes must not make HTTP requests');
});

test('request() maps 401/403/404/409/422/5xx errors with family exits, confirms, and redaction', async (t) => {
  const home = tempDir(t, 'home');
  const project = tempProject(t);
  let reply = { status: 200, payload: envelope({}) };
  let targetCount = 0;
  const studio = await startStudio({
    home,
    projects: [{ id: 'p1', path: project }],
    handler: ({ entry, send }) => {
      if (entry.url === '/api/projects/p1/auto-edit/edit/apply') {
        targetCount += 1;
        send(reply.status, reply.payload);
        return true;
      }
      return false;
    },
  });
  t.after(() => studio.close());
  prepareHome(home, studio.origin, { fileKey: PERSON_KEY, runKey: PERSON_KEY });
  const client = await createHostClient({
    home, projectRoot: project, env: {}, fetchImpl: fetch, timeoutMs: 2000, discoveryTimeoutMs: 500,
  });

  async function caseFor(name, status, payload, check) {
    reply = { status, payload };
    const before = targetCount;
    let caught = null;
    try {
      await client.request('auto-edit/edit/apply', { ops: [], opId: `op-${name}`, baseHash: 'base' });
    } catch (error) { caught = error; }
    assert.ok(caught instanceof AutoEditError, `${name}: expected AutoEditError, got ${caught}`);
    assert.equal(targetCount - before, 1, `${name}: HTTP errors must not be retried`);
    assertNoSecret(caught, `${name} error`);
    check(caught);
  }

  await caseFor('401', 401, failedEnvelope({
    status: 401,
    data: { code: 'key-rejected', reason: 'bad-key' },
    error: { code: 'key-rejected', message: `bad key: ${PERSON_KEY}`, exitCode: 4, retryable: false, where: 'host' },
    nextActions: ['check-identity'],
  }), (err) => {
    assert.equal(err.code, 'host-auth-failed');
    assert.equal(err.exitCode, 4);
    assert.equal(err.retryable, false);
    assert.equal(err.where, 'host');
    assert.equal(err.data.upstreamCode, 'key-rejected');
    assert.equal(err.data.reason, 'bad-key');
    assert.ok(!err.message.includes(PERSON_KEY));
    assert.ok(err.data.nextActions.length > 0);
  });

  await caseFor('403', 403, failedEnvelope({
    status: 403,
    data: { code: 'delegation-required', reason: 'delegation-missing' },
    error: { code: 'delegation-required', message: 'Agent delegation is required', exitCode: 4, retryable: false, where: 'host' },
  }), (err) => {
    assert.equal(err.code, 'authorization-required');
    assert.equal(err.exitCode, 4);
    assert.equal(err.retryable, false);
    assert.equal(err.where, 'host');
    assert.equal(err.message, 'Agent delegation is required');
    assert.equal(err.data.upstreamCode, 'delegation-required');
    assert.equal(err.data.reason, 'delegation-missing');
    assert.ok(err.data.nextActions.includes('request-studio-approval'));
  });

  await caseFor('base-stale', 409, failedEnvelope({
    status: 409,
    data: { currentHash: 'newer-hash' },
    error: { code: 'base-stale', message: 'base changed', exitCode: 3, retryable: true, where: 'base' },
  }), (err) => {
    assert.equal(err.code, 'base-stale');
    assert.equal(err.exitCode, 3);
    assert.equal(err.retryable, true);
    assert.equal(err.data.currentHash, 'newer-hash');
    assert.equal(err.data.upstreamCode, 'base-stale');
    assert.ok(err.data.nextActions.includes('re-observe'));
  });

  const confirm = { required: true, token: 'confirm-token-123', baseHash: 'base', opsHash: 'ops', summary: '2 destructive changes' };
  await caseFor('needs-confirm', 409, failedEnvelope({
    status: 409,
    data: { code: 'needs-confirm', confirm, destructive: ['muted'] },
    error: { code: 'needs-confirm', message: 'confirmation required', exitCode: 4, retryable: false, where: '--confirm' },
  }), (err) => {
    assert.equal(err.code, 'needs-confirm');
    assert.equal(err.exitCode, 4);
    assert.equal(err.retryable, false);
    assert.deepEqual(err.data.confirm, confirm);
    assert.equal(err.message, 'confirmation required');
    assert.ok(err.data.nextActions.includes('confirm-with-token'));
    assert.ok(err.data.nextActions.some((a) => String(a).includes('rerun')));
  });

  await caseFor('over-budget', 422, failedEnvelope({
    status: 422,
    data: { budget: { maxDestructiveOps: 2 }, usage: 2, needed: 1 },
    error: { code: 'over-budget', message: 'budget exceeded', exitCode: 4, retryable: false, where: 'budget.maxDestructiveOps' },
  }), (err) => {
    assert.equal(err.code, 'over-budget');
    assert.equal(err.exitCode, 4);
    assert.equal(err.data.upstreamCode, 'over-budget');
    assert.deepEqual(err.data.budget, { maxDestructiveOps: 2 });
    assert.ok(err.data.nextActions.includes('wait-for-budget-reset'));
  });

  await caseFor('preserve-hit', 409, failedEnvelope({
    status: 409,
    data: { preserveHits: [{ clipId: 'face', reason: 'removed' }] },
    error: { code: 'preserve-hit', message: 'preserved content would change', exitCode: 4, retryable: false, where: 'preserve' },
  }), (err) => {
    assert.equal(err.code, 'preserve-hit');
    assert.equal(err.exitCode, 4);
    assert.equal(err.retryable, false);
    assert.equal(err.data.preserveHits[0].clipId, 'face');
    assert.ok(err.data.nextActions.includes('adjust-edit'));
  });

  await caseFor('undo-blocked', 409, failedEnvelope({
    status: 409,
    data: { blockers: [{ field: 'title' }] },
    error: { code: 'undo-blocked', message: 'undo blocked by newer edits', exitCode: 4, retryable: false, where: 'undo' },
  }), (err) => {
    assert.equal(err.code, 'undo-blocked');
    assert.equal(err.exitCode, 4);
    assert.equal(err.data.upstreamCode, 'undo-blocked');
    assert.ok(err.data.nextActions.includes('resolve-conflicting-fields'));
  });

  await caseFor('plan-invalid', 409, failedEnvelope({
    status: 409,
    error: { code: 'plan-invalid', message: 'plan failed validation', exitCode: 1, retryable: false, where: 'plan' },
  }), (err) => {
    assert.equal(err.code, 'plan-invalid');
    assert.equal(err.exitCode, 1, 'plan-invalid must stay fail-closed exit 1');
    assert.equal(err.retryable, false);
    assert.equal(err.data.upstreamCode, 'plan-invalid');
  });

  await caseFor('404-project', 404, failedEnvelope({
    status: 404,
    data: { code: 'no-such-project' },
    error: { code: 'no-such-project', message: 'no such project', exitCode: 4, retryable: false, where: 'project' },
  }), (err) => {
    assert.equal(err.code, 'project-not-found');
    assert.equal(err.exitCode, 4);
    assert.equal(err.where, 'project');
    assert.equal(err.data.upstreamCode, 'no-such-project');
    assert.equal(err.message, 'no such project');
    assert.ok(err.data.nextActions.includes('open-project-in-studio'));
  });

  await caseFor('404-mismatch', 404, failedEnvelope({
    status: 404,
    error: { code: 'host-project-mismatch', message: 'project was moved', exitCode: 4, retryable: false, where: 'project' },
  }), (err) => {
    assert.equal(err.code, 'host-project-mismatch');
    assert.equal(err.exitCode, 4);
    assert.equal(err.where, 'project');
    assert.equal(err.data.upstreamCode, 'host-project-mismatch');
  });

  await caseFor('500', 500, failedEnvelope({
    status: 500,
    data: { trace: 'trace-1' },
    error: { code: 'internal-error', message: 'boom', exitCode: 1, retryable: false, where: 'host' },
  }), (err) => {
    assert.equal(err.code, 'host-error');
    assert.equal(err.exitCode, 1);
    assert.equal(err.retryable, true);
    assert.equal(err.message, 'boom');
    assert.equal(err.data.upstreamCode, 'internal-error');
    assert.equal(err.data.trace, 'trace-1');
    assert.ok(err.data.nextActions.includes('retry-with-same-op-id'));
  });

  await caseFor('400', 400, failedEnvelope({
    status: 400,
    error: { code: 'invalid-ops', message: 'ops is not an array', exitCode: 2, retryable: false, where: 'ops' },
  }), (err) => {
    assert.equal(err.code, 'invalid-ops');
    assert.equal(err.exitCode, 2);
    assert.equal(err.retryable, false);
    assert.equal(err.data.upstreamCode, 'invalid-ops');
  });
});

test('network retry sends the exact same serialized body/opId, and replay returns the original receipt', async (t) => {
  const home = tempDir(t, 'home');
  const project = tempProject(t);
  let applyAttempts = 0;
  let failAll = false;
  const receipts = new Map();
  const studio = await startStudio({
    home,
    projects: [{ id: 'p1', path: project }],
    handler: ({ entry, req, send }) => {
      if (entry.url === '/api/projects/p1/auto-edit/edit/apply') {
        applyAttempts += 1;
        if (failAll || applyAttempts === 1) {
          req.socket.destroy();
          return true;
        }
        const opId = entry.body?.opId;
        const replayed = receipts.has(opId);
        if (!replayed) receipts.set(opId, { receiptId: 'receipt-original', opId });
        send(200, envelope({ opId, receipt: receipts.get(opId), replayed }));
        return true;
      }
      return false;
    },
  });
  t.after(() => studio.close());
  prepareHome(home, studio.origin);
  const client = await createHostClient({
    home, projectRoot: project, env: {}, fetchImpl: fetch, timeoutMs: 2000, discoveryTimeoutMs: 500,
  });

  const body = { ops: [{ op: 'move', clip: 'a', at: 2 }], opId: 'op-retry-1', baseHash: 'base' };
  const first = await client.request('auto-edit/edit/apply', body, { retries: 1 });
  assert.equal(first.ok, true);
  assert.equal(first.data.opId, 'op-retry-1');
  assert.equal(first.data.receipt.receiptId, 'receipt-original');
  assert.equal(first.data.replayed, false);

  let targetEntries = studio.requests.filter((r) => r.url === '/api/projects/p1/auto-edit/edit/apply');
  assert.equal(targetEntries.length, 2, 'fake server sees both the dropped attempt and the retry');
  assert.equal(targetEntries[0].text, targetEntries[1].text, 'both attempts must serialize identically');
  assert.equal(targetEntries[0].body.opId, 'op-retry-1');
  assert.equal(targetEntries[1].body.opId, 'op-retry-1');
  assert.equal(targetEntries[0].headers['x-studio-key'], PERSON_KEY);
  assert.equal(targetEntries[1].headers['x-studio-key'], PERSON_KEY);

  // Calling again with the same opId replays the original receipt rather than creating a new operation.
  const replay = await client.request('auto-edit/edit/apply', body, { retries: 1 });
  targetEntries = studio.requests.filter((r) => r.url === '/api/projects/p1/auto-edit/edit/apply');
  assert.equal(targetEntries.length, 3);
  assert.equal(targetEntries[2].body.opId, 'op-retry-1');
  assert.equal(replay.data.replayed, true);
  assert.equal(replay.data.receipt.receiptId, 'receipt-original');
  assertNoSecret(first, 'retry result');
  assertNoSecret(replay, 'replay result');
  assertNoKeysInUrls(studio);

  // Exhausting the single retry yields host-unavailable with same-op-id receipt guidance.
  failAll = true;
  const beforeExhaust = studio.requests.filter((r) => r.url === '/api/projects/p1/auto-edit/edit/apply').length;
  await assert.rejects(() => client.request(
    'auto-edit/edit/apply', { ops: [], opId: 'op-exhaust', baseHash: 'base' }, { retries: 1 },
  ), (err) => {
    assertHostUnavailable(err, 'network', { discoveryNextActions: false });
    assert.equal(err.data.opId, 'op-exhaust');
    assert.ok(err.message.includes('retry with the same op-id'));
    assert.ok(err.message.includes('do not create a new op-id'));
    assertNoSecret(err, 'exhausted network error');
    return true;
  });
  const exhaustEntries = studio.requests.filter((r) => r.url === '/api/projects/p1/auto-edit/edit/apply').slice(beforeExhaust);
  assert.equal(exhaustEntries.length, 2);
  assert.equal(exhaustEntries[0].text, exhaustEntries[1].text);
  assert.equal(exhaustEntries[0].body.opId, 'op-exhaust');
  assert.equal(exhaustEntries[1].body.opId, 'op-exhaust');
});

test('target timeout retries once with the same opId and maps to host-unavailable reason timeout', async (t) => {
  const home = tempDir(t, 'home');
  const project = tempProject(t);
  const studio = await startStudio({ home, projects: [{ id: 'p1', path: project }] });
  t.after(() => studio.close());
  prepareHome(home, studio.origin);
  let targetCalls = 0;
  const seenBodies = [];
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/api/projects/p1/auto-edit/edit/apply')) {
      targetCalls += 1;
      seenBodies.push(init?.body ?? null);
      return new Promise(() => {}); // never settles; the client deadline must win and retry
    }
    return fetch(url, init);
  };
  const client = await createHostClient({
    home, projectRoot: project, env: {}, fetchImpl, timeoutMs: 25, discoveryTimeoutMs: 500,
  });
  await assert.rejects(() => client.request(
    'auto-edit/edit/apply', { ops: [], opId: 'op-timeout', baseHash: 'base' }, { retries: 1 },
  ), (err) => {
    assertHostUnavailable(err, 'timeout', { discoveryNextActions: false });
    assert.equal(err.data.reason, 'timeout');
    assert.equal(err.data.opId, 'op-timeout');
    assert.ok(err.message.includes('retry with the same op-id'));
    assertNoSecret(err, 'timeout error');
    return true;
  });
  assert.equal(targetCalls, 2, 'timeout must be retried once');
  assert.equal(seenBodies[0], seenBodies[1], 'timeout retry must send the exact same body');
  assert.equal(JSON.parse(seenBodies[0]).opId, 'op-timeout');
});

test('report() returns unavailable/bound/mismatch shapes and never throws or leaks keys', async (t) => {
  const home = tempDir(t, 'home');
  const project = tempProject(t);

  // Unavailable discovery (no run.json, fallback unreachable).
  const refused = async () => {
    const error = new Error('connect ECONNREFUSED');
    error.code = 'ECONNREFUSED';
    throw error;
  };
  const offline = await createHostClient({
    home, projectRoot: project, env: {}, fetchImpl: refused, timeoutMs: 500, discoveryTimeoutMs: 100,
  });
  const unavailable = await offline.report();
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.identity, null);
  assert.equal(unavailable.identitySource, null);
  assert.equal(unavailable.projectBound, false);
  assert.equal(unavailable.projectId, null);
  assert.equal(unavailable.error.code, 'host-unavailable');
  assert.equal(unavailable.error.reason, 'no-host');
  assert.equal(unavailable.error.details.reason, 'no-host');
  assert.deepEqual(unavailable.error.nextActions, [...HOST_UNAVAILABLE_NEXT_ACTIONS]);
  assertNoSecret(unavailable, 'unavailable report');

  // Available + bound.
  const studio = await startStudio({ home, projects: [{ id: 'p1', path: project }] });
  t.after(() => studio.close());
  prepareHome(home, studio.origin);
  const online = await createHostClient({
    home, projectRoot: project, env: {}, fetchImpl: fetch, timeoutMs: 2000, discoveryTimeoutMs: 500,
  });
  const bound = await online.report();
  assert.equal(bound.available, true);
  assert.equal(bound.origin, studio.origin);
  assert.equal(bound.version, cliPackageVersion());
  assert.equal(bound.pid, process.pid);
  assert.equal(bound.originSource, 'run-json');
  assert.equal(bound.identity, 'person');
  assert.equal(bound.identitySource, 'studio-key');
  assert.equal(bound.projectBound, true);
  assert.equal(bound.projectId, 'p1');
  assert.equal(bound.projectRoot, realpathSync(project));
  assert.equal(bound.error, undefined);
  assertNoSecret(bound, 'bound report');
  assertNoKeysInUrls(studio);

  // Available + project mismatch.
  const mismatchStudio = await startStudio({ home, projects: [{ id: 'other', path: tempProject(t, 'other') }] });
  t.after(() => mismatchStudio.close());
  prepareHome(home, mismatchStudio.origin);
  const mismatched = await createHostClient({
    home, projectRoot: project, env: {}, fetchImpl: fetch, timeoutMs: 2000, discoveryTimeoutMs: 500,
  });
  const mismatchReport = await mismatched.report();
  assert.equal(mismatchReport.available, true);
  assert.equal(mismatchReport.projectBound, false);
  assert.equal(mismatchReport.projectId, null);
  assert.equal(mismatchReport.error.code, 'host-project-mismatch');
  assert.equal(mismatchReport.error.exitCode, 4);
  assert.equal(mismatchReport.error.expected, realpathSync(project));
  assert.ok(Array.isArray(mismatchReport.error.actual));
  assert.ok(mismatchReport.error.details.reason);
  assert.ok(mismatchReport.error.nextActions.length > 0);
  assertNoSecret(mismatchReport, 'mismatch report');
});

test('authorize() supports dry-run probes only and refuses real writes without any HTTP request', async (t) => {
  const home = tempDir(t, 'home');
  const project = tempProject(t);
  const dryBodies = [];
  const studio = await startStudio({
    home,
    projects: [{ id: 'p1', path: project }],
    handler: ({ entry, send }) => {
      if (entry.url === '/api/projects/p1/auto-edit/edit/apply') {
        dryBodies.push({ route: 'apply', entry });
        send(200, envelope({
          dryRun: true,
          mode: 'autopilot',
          policyRev: 'rev-7',
          actor: { kind: 'agent', id: 'host-actor' },
          budget: { maxDestructiveOps: 4 },
          preview: { changes: [{ op: 'move' }] },
          applied: false,
        }));
        return true;
      }
      if (entry.url === '/api/projects/p1/auto-edit/edit/undo') {
        dryBodies.push({ route: 'undo', entry });
        send(200, envelope({ dryRun: true, mode: 'copilot', preview: { restored: true } }));
        return true;
      }
      return false;
    },
  });
  t.after(() => studio.close());
  prepareHome(home, studio.origin);
  const client = await createHostClient({
    home, projectRoot: project, env: {}, fetchImpl: fetch, timeoutMs: 2000, discoveryTimeoutMs: 500,
  });

  const applyVerdict = await client.authorize({
    action: 'edit.apply',
    dryRun: true,
    opId: 'op-dry',
    baseHash: 'base',
    ops: [{ op: 'move', clip: 'a' }],
    mode: 'copilot',
    taskId: 'task-1',
    candidateId: 'cand-1',
    actor: { kind: 'agent', id: 'cli' },
    budget: { maxDestructiveOps: 2 },
    confirm: { required: true, token: 'generated-token', supplied: null },
  });
  assert.equal(applyVerdict.allowed, true);
  assert.equal(applyVerdict.authorized, true);
  assert.equal(applyVerdict.dryRun, true);
  assert.equal(applyVerdict.mode, 'autopilot');
  assert.equal(applyVerdict.policyRev, 'rev-7');
  assert.deepEqual(applyVerdict.actor, { kind: 'agent', id: 'host-actor' });
  assert.deepEqual(applyVerdict.budget, { maxDestructiveOps: 4 });
  assert.deepEqual(applyVerdict.preview.changes, [{ op: 'move' }]);
  assert.equal(dryBodies[0].route, 'apply');
  assert.equal(dryBodies[0].entry.method, 'POST');
  assert.equal(dryBodies[0].entry.body.dryRun, true);
  assert.equal(dryBodies[0].entry.body.opId, 'op-dry');
  assert.equal(dryBodies[0].entry.body.baseHash, 'base');
  assert.equal(dryBodies[0].entry.body.taskId, 'task-1');
  assert.equal(dryBodies[0].entry.body.candidateId, 'cand-1');
  assert.equal('confirm' in dryBodies[0].entry.body, false, 'a generated confirm token must not be sent on a probe');
  assertNoSecret(applyVerdict, 'apply dry-run verdict');

  const undoVerdict = await client.authorize({
    action: 'edit.undo',
    dryRun: true,
    opId: 'new-op',
    undoOf: 'old-op',
    baseHash: 'base',
  });
  assert.equal(undoVerdict.allowed, true);
  assert.equal(dryBodies[1].route, 'undo');
  assert.equal(dryBodies[1].entry.url, '/api/projects/p1/auto-edit/edit/undo');
  assert.deepEqual(dryBodies[1].entry.body, { dryRun: true, undoOf: 'old-op', newOpId: 'new-op', baseHash: 'base' });
  assertNoSecret(undoVerdict, 'undo dry-run verdict');

  // edit.dryRun is the same probe action.
  dryBodies.length = 0;
  const probe = await client.authorize({ action: 'edit.dryRun', opId: 'op-probe', baseHash: 'base', ops: [] });
  assert.equal(probe.allowed, true);
  assert.equal(dryBodies.length, 1);
  assert.equal(dryBodies[0].entry.body.dryRun, true);

  // Real-write actions are refused locally, with zero new HTTP requests.
  const before = studio.requests.length;
  const realRequests = [
    { action: 'edit.apply', opId: 'real-1', baseHash: 'base', ops: [{ op: 'move' }] },
    { action: 'edit.undo', dryRun: false, opId: 'real-2', baseHash: 'base' },
    { action: 'trial.commit', dryRun: true, taskId: 't1', baseHash: 'base', ops: [] },
    { action: 'task.amend', dryRun: true, taskId: 't1', body: {} },
    { action: 'task.cancel', taskId: 't1' },
    { action: 'task.deliver', taskId: 't1' },
    { action: 'operation.undo', dryRun: true, opId: 'op-1' },
    { action: 'trial.propose', dryRun: true, trialId: 'tr-1' },
    { action: 'task.review', dryRun: true, taskId: 't1' },
  ];
  for (const request of realRequests) {
    await assert.rejects(() => client.authorize(request), (err) => {
      assert.ok(err instanceof AutoEditError);
      assert.equal(err.code, 'host-request-required');
      assert.equal(err.exitCode, 4);
      assert.equal(err.retryable, false);
      assert.equal(err.where, 'host');
      assert.equal(err.data.code, 'host-request-required');
      assert.equal(err.data.action, request.action);
      assert.ok(Array.isArray(err.data.nextActions) && err.data.nextActions.length > 0);
      assertNoSecret(err, `authorize refusal ${request.action}`);
      return true;
    });
  }
  assert.equal(studio.requests.length, before, 'real-write refusal must not make any HTTP request');
  assertNoKeysInUrls(studio);
});

test('gate hostUnavailable carries nextActions and interpretVerdict maps policy/human denials to authorization-required', async (t) => {
  const unavailable = gateHostUnavailable();
  assert.equal(unavailable.code, 'host-unavailable');
  assert.equal(unavailable.exitCode, 1);
  assert.equal(unavailable.retryable, true);
  assert.equal(unavailable.where, 'host');
  assert.equal(unavailable.data.code, 'host-unavailable');
  assert.equal(unavailable.data.reason, 'host-unavailable');
  assert.deepEqual(unavailable.data.nextActions, ['start-studio', 'run-auto-edit-doctor', 'use-offline-candidate']);

  const root = tempDir(t, 'gate-project');
  mkdirSync(join(root, '.film'), { recursive: true });
  writeFileSync(join(root, 'film.html'), readFileSync(join(tempProject(t), 'film.html')));

  async function expectDenial(verdict, check) {
    await assert.rejects(() => prepareAuthorization({
      root,
      io: { authorize: async () => verdict, env: {} },
      action: 'edit.apply', opId: 'op-gate', baseHash: 'base', ops: [], destructive: [],
    }), (err) => {
      assert.ok(err instanceof AutoEditError);
      assert.equal(err.where, 'authorize');
      check(err);
      return true;
    });
  }

  for (const reason of ['copilot-mode-human-required', 'agent-policy-missing', 'agent-policy-settings-changed', 'agent-policy-rev-mismatch', 'unauthenticated']) {
    await expectDenial({ allowed: false, reason, message: `denied: ${reason}` }, (err) => {
      assert.equal(err.code, 'authorization-required');
      assert.equal(err.exitCode, 4);
      assert.equal(err.message, `denied: ${reason}`);
      assert.equal(err.data.code, 'authorization-required');
      assert.equal(err.data.reason, reason);
    });
  }
  // Existing delegation-* and legacy unauthorized behavior stays intact.
  await expectDenial({ allowed: false, reason: 'delegation-required' }, (err) => {
    assert.equal(err.code, 'delegation-required');
    assert.equal(err.exitCode, 4);
  });
  await expectDenial({ allowed: false, code: 'unauthorized', message: 'not allowed' }, (err) => {
    assert.equal(err.code, 'unauthorized');
    assert.equal(err.exitCode, 1);
  });
});

test('routeForAction maps actions to Studio methods/routes and validates required params', () => {
  assert.equal(Object.keys(HOST_ACTION_ROUTES).length > 10, true);
  assert.deepEqual(routeForAction('edit.apply'), { action: 'edit.apply', method: 'POST', route: 'auto-edit/edit/apply' });
  assert.deepEqual(routeForAction('edit.dryRun'), { action: 'edit.dryRun', method: 'POST', route: 'auto-edit/edit/apply' });
  assert.deepEqual(routeForAction('edit.undo'), { action: 'edit.undo', method: 'POST', route: 'auto-edit/edit/undo' });
  assert.deepEqual(routeForAction('trial.undo'), { action: 'trial.undo', method: 'POST', route: 'auto-edit/edit/undo' });
  assert.deepEqual(routeForAction('trial.commit', { taskId: 'task-9' }), { action: 'trial.commit', method: 'POST', route: 'auto-edit/tasks/task-9/commit' });
  assert.deepEqual(routeForAction('task.review', { taskId: 'task-9' }), { action: 'task.review', method: 'POST', route: 'auto-edit/tasks/task-9/reviews' });
  assert.deepEqual(routeForAction('task.deliver', { taskId: 'task-9' }), { action: 'task.deliver', method: 'POST', route: 'auto-edit/tasks/task-9/deliver' });
  assert.deepEqual(routeForAction('task.amend', { taskId: 'task-9' }), { action: 'task.amend', method: 'PATCH', route: 'auto-edit/tasks/task-9' });
  assert.deepEqual(routeForAction('task.cancel', { taskId: 'task-9' }), { action: 'task.cancel', method: 'POST', route: 'auto-edit/tasks/task-9/cancel' });
  assert.deepEqual(routeForAction('task.resume', { taskId: 'task-9' }), { action: 'task.resume', method: 'POST', route: 'auto-edit/tasks/task-9/resume' });
  assert.deepEqual(routeForAction('operation.undo', { opId: 'op-1' }), { action: 'operation.undo', method: 'POST', route: 'auto-edit/operations/op-1/undo' });
  assert.deepEqual(routeForAction('trial.propose', { trialId: 'tr-1' }), { action: 'trial.propose', method: 'POST', route: 'auto-edit/trials/tr-1/candidates' });
  assert.equal(routeForAction('unknown.action'), null);

  assert.throws(() => routeForAction('trial.commit'), (err) => {
    assert.ok(err instanceof AutoEditError);
    assert.equal(err.code, 'usage');
    assert.equal(err.exitCode, 2);
    assert.deepEqual(err.data.missing, ['taskId']);
    return true;
  });
  assert.throws(() => routeForAction('task.review', { taskId: '' }), (err) => {
    assert.equal(err.code, 'usage');
    assert.equal(err.exitCode, 2);
    return true;
  });
});

test('keysEqual compares keys without exposing equality by length or content', () => {
  assert.equal(keysEqual(PERSON_KEY, PERSON_KEY), true);
  assert.equal(keysEqual(PERSON_KEY, AGENT_KEY), false);
  assert.equal(keysEqual(PERSON_KEY, PERSON_KEY.slice(0, 10)), false);
  assert.equal(keysEqual(null, PERSON_KEY), false);
});

test('request() refuses redirected Studio responses and maps them to a non-retryable host-error', async (t) => {
  const home = tempDir(t, 'home');
  const project = tempProject(t);
  const studio = await startStudio({
    home,
    projects: [{ id: 'p1', path: project }],
    handler: ({ req, res }) => {
      if (req.url.endsWith('/auto-edit/edit/apply')) {
        res.writeHead(302, { location: 'http://127.0.0.1:9/steal' });
        res.end();
        return true;
      }
      return false;
    },
  });
  t.after(() => studio.close());
  prepareHome(home, studio.origin);
  const client = await createHostClient({
    home, projectRoot: project, env: {}, fetchImpl: fetch, timeoutMs: 2000, discoveryTimeoutMs: 500,
  });
  await assert.rejects(() => client.request('auto-edit/edit/apply', { opId: 'op-redirect', ops: [] }), (err) => {
    assert.ok(err instanceof AutoEditError);
    assert.equal(err.code, 'host-error');
    assert.equal(err.exitCode, 1);
    assert.equal(err.retryable, false);
    assert.equal(err.where, 'host');
    assert.equal(err.data.code, 'host-error');
    assert.equal(err.data.reason, 'redirect-blocked');
    assert.equal(err.data.opId, 'op-redirect');
    assert.deepEqual(err.data.nextActions, ['run-auto-edit-doctor']);
    assertNoSecret(err, 'redirect error');
    return true;
  });
  assertNoSecret(await client.report(), 'report after redirect');
});

test('dryRun only bypasses protocol gating on the edit apply/undo routes and only when it is boolean true', async (t) => {
  const home = tempDir(t, 'home');
  const project = tempProject(t);
  const seen = [];
  const studio = await startStudio({
    home,
    health: { protocol: 'openfilm.auto-edit/2', version: cliPackageVersion() },
    projects: [{ id: 'p1', path: project }],
    handler: ({ entry, send }) => {
      if (entry.url.endsWith('/auto-edit/edit/apply')) {
        seen.push(entry);
        send(200, envelope({ dryRun: true, mode: 'copilot', policyRev: 'rev-1', actor: { kind: 'agent', id: 'cli' }, budget: { maxDestructiveOps: 0 } }));
        return true;
      }
      if (entry.url.endsWith('/auto-edit/tasks')) {
        seen.push(entry);
        send(200, envelope({ taskId: 't1' }));
        return true;
      }
      return false;
    },
  });
  t.after(() => studio.close());
  prepareHome(home, studio.origin);
  const client = await createHostClient({
    home, projectRoot: project, env: {}, fetchImpl: fetch, timeoutMs: 2000, discoveryTimeoutMs: 500,
  });
  /* apply dryRun:true reaches HTTP on a protocol mismatch */
  const dry = await client.request('auto-edit/edit/apply', { ops: [], dryRun: true }).catch((e) => e);
  assert.notEqual(dry.code, 'host-protocol-incompatible');
  assert.equal(seen.some((e) => e.url.endsWith('/auto-edit/edit/apply')), true);

  /* non-edit routes cannot opt out with dryRun, and a truthy non-boolean dryRun does not count */
  const before = seen.length;
  await assert.rejects(() => client.request('auto-edit/tasks', { dryRun: true, goal: 'x' }), (err) => {
    assert.equal(err.code, 'host-protocol-incompatible');
    return true;
  });
  await assert.rejects(() => client.request('auto-edit/edit/apply', { ops: [], dryRun: 'true' }), (err) => {
    assert.equal(err.code, 'host-protocol-incompatible');
    return true;
  });
  await assert.rejects(() => client.request('auto-edit/edit/undo', { dryRun: 1, undoOf: 'op1' }), (err) => {
    assert.equal(err.code, 'host-protocol-incompatible');
    return true;
  });
  assert.equal(seen.length, before, 'blocked requests must not reach HTTP');
});
