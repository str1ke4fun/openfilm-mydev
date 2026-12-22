import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { doctorCli } from './doctor-cli.mjs';
import { autoEditCli } from './cli.mjs';
import { filmContentHashOf, contentRevOf, filmHashOf } from './core.mjs';
import { HOST_PROTOCOL, cliPackageVersion } from './host-client.mjs';
import { filmHtml, readFilmFile } from '../film-doc.mjs';

const PERSON_KEY = '0f1e2d3c4b5a69788796a5b4c3d2e1f00112233445566778899aabbccddeeff0'.slice(0, 48);
const AGENT_KEY = 's3ntinelAgentKeyBoundary0123456789abcdef';
const BIN = fileURLToPath(new URL('../../bin/openfilm.mjs', import.meta.url));

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), `openfilm-doctor-${prefix}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeProject(t, text = filmHtml({ stage: { w: 320, h: 180 }, tracks: [] })) {
  const dir = tempDir(t, 'project');
  writeFileSync(join(dir, 'film.html'), text);
  return dir;
}

function capture(io = {}) {
  const out = [];
  const err = [];
  return {
    out,
    err,
    io: { out: (line) => out.push(String(line)), err: (line) => err.push(String(line)), env: {}, tools: { ffmpeg: true, ffprobe: true }, ...io },
  };
}

function snapshotTree(root) {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else files.push([path.slice(root.length), readFileSync(path).toString('base64')]);
    }
  };
  walk(root);
  return files;
}

async function startStudio({ home, projects = [], health = {} }) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    requests.push({ method: req.method, url: req.url });
    const send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(payload));
    };
    if (req.url === '/api/health') {
      const base = {
        product: 'openfilm-studio',
        protocol: HOST_PROTOCOL,
        version: cliPackageVersion(),
        home: sha256(home),
        filmOrigin: 'http://127.0.0.1:1',
      };
      return send(200, { ...base, ...health });
    }
    if (req.url === '/api/projects' && req.method === 'GET') return send(200, { projects });
    return send(404, { error: { code: 'not-found', message: 'no route' } });
  });
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    requests,
    close: async () => {
      const done = new Promise((resolveClose) => server.close(() => resolveClose()));
      server.closeAllConnections?.();
      await done;
    },
  };
}

function oneJsonLine(out) {
  assert.equal(out.length, 1, `expected exactly one stdout line, got ${out.length}`);
  assert.equal(out[0].includes('\n'), false, 'JSON output must be one line');
  return JSON.parse(out[0]);
}

test('doctor: arguments and project path errors exit 2 with a single cli-result line', async (t) => {
  const missingArg = capture();
  assert.equal(await doctorCli([], missingArg.io), 2);
  assert.equal(missingArg.out.length, 0);
  assert.match(missingArg.err.join('\n'), /--project <path> is required/);

  const missingJson = capture();
  assert.equal(await doctorCli(['--json'], missingJson.io), 2);
  const body = oneJsonLine(missingJson.out);
  assert.equal(body.schema, 'openfilm.cli-result/2');
  assert.equal(body.command, 'auto-edit doctor');
  assert.equal(body.ok, false);
  assert.equal(body.status, 'error');
  assert.equal(body.error.code, 'invalid-arguments');
  assert.equal(body.error.exitCode, 2);
  assert.ok(Array.isArray(body.nextActions) && body.nextActions.length > 0);

  const unknown = capture();
  assert.equal(await doctorCli(['--bogus'], unknown.io), 2);
  assert.match(unknown.err.join('\n'), /unknown option --bogus/);

  const empty = tempDir(t, 'empty');
  const noFilm = capture();
  assert.equal(await doctorCli(['--project', empty, '--json'], noFilm.io), 2);
  const noFilmBody = oneJsonLine(noFilm.out);
  assert.equal(noFilmBody.error.code, 'project-not-found');
  assert.equal(noFilmBody.error.exitCode, 2);
  assert.deepEqual(noFilmBody.nextActions.map((a) => a.id), ['run-auto-edit-doctor']);

  const help = capture();
  assert.equal(await doctorCli(['--help'], help.io), 0);
  assert.match(help.out.join('\n'), /openfilm auto-edit doctor --project <path> \[--json\]/);
  assert.match(help.out.join('\n'), /read-only/i);
  assert.equal(await autoEditCli('auto-edit', ['--help'], { out: () => {}, err: () => {} }), 0);
});

test('doctor: without Studio reports partial exit 0, read-only, and never prints or creates keys', async (t) => {
  const root = makeProject(t);
  const home = tempDir(t, 'home-empty');
  writeFileSync(join(home, 'key'), PERSON_KEY);
  const before = snapshotTree(root);
  const homeBefore = snapshotTree(home);
  const filmText = readFileSync(join(root, 'film.html'), 'utf8');
  const out = [];
  const code = await doctorCli(['--project', root, '--json'], {
    out: (line) => out.push(line), env: { OPENFILM_HOME: home, OPENFILM_STUDIO_PORT: '1' }, tools: { ffmpeg: true, ffprobe: true },
  });
  assert.equal(code, 0);
  const body = oneJsonLine(out);
  assert.equal(body.schema, 'openfilm.cli-result/2');
  assert.equal(body.command, 'auto-edit doctor');
  assert.equal(body.ok, true);
  assert.equal(body.status, 'partial');
  assert.equal(body.error, undefined);
  assert.equal(body.data.project.filmHash, filmHashOf(filmText));
  assert.equal(body.data.project.contentRev, contentRevOf(filmContentHashOf(readFilmFile(filmText).value)));
  assert.equal(body.data.project.projectId, null);
  assert.equal(body.data.host.available, false);
  assert.equal(body.data.host.health, null);
  assert.equal(body.data.host.error.details.reason, 'no-host');
  assert.deepEqual(body.data.binding, { projectId: null, matchedBy: null });
  const caps = Object.fromEntries(body.data.capabilities.map((c) => [c.id, c]));
  assert.equal(caps.observe.available, true);
  assert.equal(caps.context.available, true);
  assert.equal(caps['edit.apply'].available, false);
  assert.equal(caps['edit.apply'].reason, 'no-host');
  assert.equal(caps['edit.undo'].available, false);
  assert.equal(caps.renderer.available, false);
  assert.equal(body.data.missing.includes('edit.apply'), true);
  assert.deepEqual(body.nextActions.map((a) => a.id), ['start-studio', 'run-auto-edit-doctor', 'use-offline-candidate']);
  assert.equal(JSON.stringify(body).includes(PERSON_KEY), false, 'key must never be printed');
  assert.deepEqual(snapshotTree(root), before, 'project files must be unchanged');
  assert.deepEqual(snapshotTree(home), homeBefore, 'home files must be unchanged');

  // Human output stays concise and says why the host is unavailable.
  const human = capture({ env: { OPENFILM_HOME: home, OPENFILM_STUDIO_PORT: '1' } });
  assert.equal(await doctorCli(['doctor', '--project', root], human.io), 0);
  const text = human.out.join('\n');
  assert.match(text, /host: unavailable \(no-host\)/);
  assert.match(text, /missing: .*edit\.apply/);
  assert.match(text, /^next: /m);
  assert.equal(text.includes(PERSON_KEY), false);
});

test('doctor: read-only discovery on a keyless home does not create <home>/key', async (t) => {
  const root = makeProject(t);
  const home = tempDir(t, 'home-keyless');
  const studio = await startStudio({ home, projects: [{ id: 'p1', path: root }] });
  t.after(() => studio.close());
  writeFileSync(join(home, 'run.json'), JSON.stringify({ pid: process.pid, origin: studio.origin }));
  const out = [];
  const code = await doctorCli(['--project', root, '--json'], {
    out: (line) => out.push(line),
    env: { OPENFILM_HOME: home },
    tools: { ffmpeg: true, ffprobe: true },
  });
  assert.equal(code, 0);
  const body = oneJsonLine(out);
  assert.equal(body.data.host.available, true);
  assert.equal(body.data.host.identity, null);
  assert.equal(existsSync(join(home, 'key')), false, 'readOnly discovery must not create key');
  // Without a key the projects list cannot be read, so the binding stays unverified instead of creating a key.
  assert.equal(body.data.binding.projectId, null);
  assert.equal(body.data.binding.matchedBy, null);
  assert.equal(body.status, 'partial', 'renderer is not injected in CLI');
  const caps = Object.fromEntries(body.data.capabilities.map((c) => [c.id, c]));
  assert.equal(caps['edit.apply'].available, false);
  assert.equal(caps.renderer.available, false);
  assert.equal(caps.renderer.reason, 'no-renderer-injected');
  assert.deepEqual(body.nextActions.map((a) => a.id), ['start-studio', 'run-auto-edit-doctor', 'use-offline-candidate']);
});

test('doctor: online Studio reports identity, binding and capabilities for person and agent; unlisted project is not bound', async (t) => {
  const root = makeProject(t);
  /* person: existing key + run.json without keyKind */
  const home = tempDir(t, 'home-person');
  writeFileSync(join(home, 'key'), PERSON_KEY);
  const server = await startStudio({ home, projects: [{ id: 'proj-1', path: root }] });
  t.after(() => server.close());
  writeFileSync(join(home, 'run.json'), JSON.stringify({ pid: process.pid, origin: server.origin, key: PERSON_KEY }));
  const before = snapshotTree(root);
  const homeBefore = snapshotTree(home);
  const person = capture({ env: { OPENFILM_HOME: home } });
  assert.equal(await doctorCli(['--project', root, '--json'], person.io), 0);
  const personBody = oneJsonLine(person.out);
  assert.equal(personBody.data.host.available, true);
  assert.equal(personBody.data.host.origin, server.origin);
  assert.equal(personBody.data.host.identity, 'person');
  assert.equal(personBody.data.host.identitySource, 'studio-key');
  assert.equal(personBody.data.host.protocol, HOST_PROTOCOL);
  assert.equal(personBody.data.host.protocolStatus, 'compatible');
  assert.equal(personBody.data.host.protocolSupported, true);
  assert.equal(personBody.data.host.protocolError, null);
  assert.equal(personBody.data.host.health.protocol, HOST_PROTOCOL);
  assert.equal(personBody.data.binding.projectId, 'proj-1');
  assert.equal(personBody.data.project.projectId, 'proj-1');
  const personCaps = Object.fromEntries(personBody.data.capabilities.map((c) => [c.id, c]));
  for (const id of ['observe', 'context', 'sample', 'edit.dry-run', 'trial.propose', 'preview', 'edit.apply', 'edit.undo', 'trial.commit', 'task.review', 'task.deliver', 'ffmpeg', 'ffprobe']) {
    assert.equal(personCaps[id].available, true, `${id} should be available`);
  }
  assert.equal(JSON.stringify(personBody).includes(PERSON_KEY), false);
  assert.deepEqual(snapshotTree(root), before);
  assert.deepEqual(snapshotTree(home), homeBefore);

  /* agent: OPENFILM_AGENT + agent run key */
  const agentHome = tempDir(t, 'home-agent');
  writeFileSync(join(agentHome, 'key'), PERSON_KEY);
  const agentServer = await startStudio({ home: agentHome, projects: [{ id: 'proj-1', path: root }] });
  t.after(() => agentServer.close());
  writeFileSync(join(agentHome, 'run.json'), JSON.stringify({ pid: process.pid, origin: agentServer.origin, key: AGENT_KEY, keyKind: 'agent' }));
  const agent = capture({ env: { OPENFILM_HOME: agentHome, OPENFILM_AGENT: 'claude' } });
  assert.equal(await doctorCli(['--project', root, '--json'], agent.io), 0);
  const agentBody = oneJsonLine(agent.out);
  assert.equal(agentBody.data.host.available, true);
  assert.equal(agentBody.data.host.identity, 'agent');
  assert.equal(agentBody.data.host.identitySource, 'run-json');
  assert.equal(agentBody.data.binding.projectId, 'proj-1');
  assert.equal(JSON.stringify(agentBody).includes(AGENT_KEY), false);

  /* project not opened in Studio: host is reachable but the project is not bound */
  const other = makeProject(t);
  const unlistedHome = tempDir(t, 'home-unlisted');
  writeFileSync(join(unlistedHome, 'key'), PERSON_KEY);
  const unlistedServer = await startStudio({ home: unlistedHome, projects: [{ id: 'proj-1', path: root }] });
  t.after(() => unlistedServer.close());
  writeFileSync(join(unlistedHome, 'run.json'), JSON.stringify({ pid: process.pid, origin: unlistedServer.origin, key: PERSON_KEY }));
  const unlisted = capture({ env: { OPENFILM_HOME: unlistedHome } });
  assert.equal(await doctorCli(['--project', other, '--json'], unlisted.io), 0);
  const unlistedBody = oneJsonLine(unlisted.out);
  assert.equal(unlistedBody.status, 'partial');
  assert.equal(unlistedBody.data.host.available, true);
  assert.equal(unlistedBody.data.binding.projectId, null);
  assert.equal(unlistedBody.data.binding.matchedBy, null);
  assert.equal(unlistedBody.data.host.error.code, 'host-project-mismatch');
  const unlistedCaps = Object.fromEntries(unlistedBody.data.capabilities.map((c) => [c.id, c]));
  assert.equal(unlistedCaps['edit.apply'].available, false);
  assert.deepEqual(unlistedBody.nextActions.map((a) => a.id), ['open-project-in-studio', 'run-auto-edit-doctor']);
});

test('doctor: protocol missing, invalid and incompatible are reported distinctly and block writes', async (t) => {
  const root = makeProject(t);
  for (const [label, health, status, reason] of [
    ['missing', { protocol: undefined }, 'missing', 'protocol-missing'],
    ['invalid', { protocol: 'not a protocol' }, 'invalid', 'protocol-invalid'],
    ['incompatible', { protocol: 'openfilm.auto-edit/99' }, 'incompatible', 'protocol-incompatible'],
  ]) {
    const home = tempDir(t, `home-${label}`);
    const studio = await startStudio({ home, projects: [{ id: 'proj-1', path: root }], health });
    t.after(() => studio.close());
    writeFileSync(join(home, 'run.json'), JSON.stringify({ pid: process.pid, origin: studio.origin, key: PERSON_KEY }));
    writeFileSync(join(home, 'key'), PERSON_KEY);
    const out = capture({ env: { OPENFILM_HOME: home } });
    assert.equal(await doctorCli(['--project', root, '--json'], out.io), 0, label);
    const body = oneJsonLine(out.out);
    assert.equal(body.status, 'partial', label);
    assert.equal(body.data.host.available, true, label);
    assert.equal(body.data.host.protocolStatus, status, label);
    assert.equal(body.data.host.protocolReason, reason, label);
    assert.equal(body.data.host.protocolSupported, false, label);
    assert.equal(body.data.host.protocolError.code, 'host-protocol-incompatible', label);
    assert.equal(body.data.host.protocolError.reason, reason, label);
    const caps = Object.fromEntries(body.data.capabilities.map((c) => [c.id, c]));
    assert.equal(caps['edit.apply'].available, false, label);
    assert.equal(caps['edit.dry-run'].available, true, `read-only dry-run stays available on ${label}`);
    assert.deepEqual(body.nextActions.map((a) => a.id), ['upgrade-studio', 'upgrade-cli', 'run-auto-edit-doctor'], label);
  }
});

test('doctor: bin routes auto-edit doctor before the fixed parser and --json skips notices', async (t) => {
  const root = makeProject(t);
  const home = tempDir(t, 'home-bin');
  const result = spawnSync(process.execPath, [BIN, 'auto-edit', 'doctor', '--project', root, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, OPENFILM_HOME: home, OPENFILM_STUDIO_PORT: '1', OPENFILM_AGENT: '' },
    timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr.trim(), '');
  const lines = result.stdout.trim().split('\n');
  assert.equal(lines.length, 1);
  const body = JSON.parse(lines[0]);
  assert.equal(body.schema, 'openfilm.cli-result/2');
  assert.equal(body.command, 'auto-edit doctor');
  assert.equal(body.data.host.available, false);
  assert.equal(body.data.capabilities.some((c) => c.id === 'edit.apply' && c.available === false), true);

  const help = spawnSync(process.execPath, [BIN, 'auto-edit', '--help'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /openfilm auto-edit doctor --project <path> \[--json\]/);
});
