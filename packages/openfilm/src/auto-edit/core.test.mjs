import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, symlink, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AutoEditError, envelope, errorEnvelope, partialEnvelope, filmHashOf, filmRevOf, normalizeHash, requireHash,
  canonicalJson, hashCanonical, parseRange, intersectRange, coveredSeconds, uncoveredRanges,
  writeAtomic, appendLineDurable, findProjectRoot, safeProjectPath, dependencySummary, depsKeyOf,
  normalizeOpsInput, normalizeTaskFlags,
} from './core.mjs';

test('envelope success, partial and typed error', () => {
  const ok = envelope({ schema: 'x/1', command: 'x', data: { a: 1 } });
  assert.deepEqual(ok, { schema: 'x/1', command: 'x', ok: true, status: 'ok', data: { a: 1 }, warnings: [], nextActions: [] });
  const part = partialEnvelope({ schema: 'x/1', command: 'x', data: { a: 1 }, missing: ['cards'] });
  assert.equal(part.status, 'partial');
  assert.equal(part.ok, true);
  assert.deepEqual(part.data.missing, ['cards']);
  const err = errorEnvelope({ command: 'x', error: new AutoEditError('base-stale', 'changed', { expected: 'a', actual: 'b' }) });
  assert.equal(err.ok, false);
  assert.equal(err.error.code, 'base-stale');
  assert.equal(err.error.expected, 'a');
  assert.equal(err.error.retryable, false);
});

test('film hash is full sha256, filmRev is its display prefix and never a CAS key', () => {
  const h = filmHashOf('<html>');
  assert.match(h, /^sha256:[0-9a-f]{64}$/);
  assert.equal(filmRevOf(h), h.slice(7, 23));
  assert.equal(normalizeHash(h), h);
  assert.equal(normalizeHash(filmRevOf(h)), null);
  assert.throws(() => requireHash(filmRevOf(h), 'baseHash'), (e) => e.code === 'invalid-hash' && e.exitCode === 2);
  assert.equal(requireHash(h.toUpperCase()), h);
});

test('canonical JSON sorts object keys, keeps array order and ignores undefined', () => {
  assert.equal(canonicalJson({ b: 1, a: [3, { z: 1, y: 2 }], c: undefined }), '{"a":[3,{"y":2,"z":1}],"b":1}');
  assert.equal(hashCanonical({ a: 1, b: 2 }), hashCanonical({ b: 2, a: 1 }));
  assert.notEqual(hashCanonical([1, 2]), hashCanonical([2, 1]));
});

test('parseRange rejects non-finite, negative and empty ranges; accepts half-open strings', () => {
  assert.deepEqual(parseRange('8:11'), [8, 11]);
  assert.deepEqual(parseRange([0, 0.5]), [0, 0.5]);
  for (const bad of ['11:8', '-1:2', 'a:b', '1:2:3', [0, 0], [NaN, 1], [0, Infinity], [-1, 5], null]) {
    assert.throws(() => parseRange(bad), (e) => e.code === 'invalid-range' && e.exitCode === 2, String(bad));
  }
});

test('half-open intersections, adjacent endpoints and covered seconds', () => {
  assert.deepEqual(intersectRange([10, 14], [12, 16]), [12, 14]);
  assert.equal(intersectRange([10, 14], [14, 18]), null);
  assert.equal(coveredSeconds([[0, 2], [2, 4], [1, 3]]), 4);
  assert.deepEqual(uncoveredRanges([[0, 2], [2, 4], [1, 3]], [0, 6]), [[4, 6]]);
  assert.equal(coveredSeconds([[0, 2], [5, 7]], [0, 6]), 3);
});

test('atomic writes are complete and append keeps prior lines', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'af-core-'));
  const file = join(dir, 'a', 'x.json');
  await writeAtomic(file, 'one');
  await writeAtomic(file, 'two');
  assert.equal(await readFile(file, 'utf8'), 'two');
  const log = join(dir, 'ops.jsonl');
  await appendLineDurable(log, '{"n":1}');
  await appendLineDurable(log, '{"n":2}\n');
  assert.equal(await readFile(log, 'utf8'), '{"n":1}\n{"n":2}\n');
});

test('project root and path safety (escape, ADS, device, symlink)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'af-root-'));
  await writeFile(join(dir, 'film.html'), '<html></html>');
  await mkdir(join(dir, 'sub'));
  assert.equal(findProjectRoot(join(dir, 'sub')), dir);
  await assert.rejects(async () => findProjectRoot(tmpdir() + '/no-such-openfilm-dir'), (e) => e.code === 'not-a-project');
  assert.equal(await safeProjectPath(dir, 'assets/a.mp4'), join(dir, 'assets', 'a.mp4'));
  for (const bad of ['../x', 'a/../../x', '/etc/passwd', 'C:/x', '\\\\server\\share', 'a:b', 'CON', 'assets/file.txt:ads']) {
    await assert.rejects(() => safeProjectPath(dir, bad), (e) => e.code === 'path-denied', bad);
  }
  const outside = await mkdtemp(join(tmpdir(), 'af-out-'));
  await writeFile(join(outside, 'secret.txt'), 's');
  try {
    await symlink(outside, join(dir, 'link'), 'junction');
    await assert.rejects(() => safeProjectPath(dir, 'link/secret.txt'), (e) => e.code === 'path-denied');
  } catch (e) {
    if (e.code !== 'EPERM') throw e;
  }
});

test('dependency summary hashes sorted path+role and reports complete/partial/unverified', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'af-deps-'));
  await mkdir(join(dir, 'assets'));
  await writeFile(join(dir, 'assets', 'a.mp4'), 'a');
  await writeFile(join(dir, 'captions.vtt'), 'WEBVTT');
  const one = await dependencySummary(dir, [{ path: 'captions.vtt', role: 'captions' }, { path: 'assets/a.mp4', role: 'media' }]);
  const two = await dependencySummary(dir, [{ path: './assets/a.mp4', role: 'media' }, { path: 'captions.vtt', role: 'captions' }]);
  assert.equal(one.depsStatus, 'complete');
  assert.equal(one.depsHash, two.depsHash);
  assert.deepEqual(one.dependencies.map((d) => d.path), ['assets/a.mp4', 'captions.vtt']);
  await writeFile(join(dir, 'captions.vtt'), 'WEBVTT changed');
  const three = await dependencySummary(dir, [{ path: 'assets/a.mp4', role: 'media' }, { path: 'captions.vtt', role: 'captions' }]);
  assert.notEqual(three.depsHash, one.depsHash);
  const partial = await dependencySummary(dir, [{ path: 'assets/a.mp4', role: 'media' }, { path: 'gone.vtt', role: 'captions' }]);
  assert.equal(partial.depsStatus, 'partial');
  assert.equal((await dependencySummary(dir, null)).depsStatus, 'unverified');
  assert.equal(depsKeyOf(null), 'unverified');
});

test('cli-result/2 envelope: fixed keys, status only ok/partial/error, error exitCode and details', async () => {
  const { CLI_RESULT_SCHEMA, cliResult, cliError } = await import('./core.mjs');
  const ok = cliResult({ command: 'edit diff', data: { a: 1 }, nextActions: ['observe-project'] });
  assert.deepEqual(Object.keys(ok), ['schema', 'command', 'ok', 'status', 'data', 'warnings', 'nextActions']);
  assert.equal(ok.schema, CLI_RESULT_SCHEMA);
  assert.equal(CLI_RESULT_SCHEMA, 'openfilm.cli-result/2');
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.nextActions[0].id, 'observe-project');
  assert.equal(typeof ok.nextActions[0].summary, 'string');
  assert.equal(typeof ok.nextActions[0].command, 'string');
  const part = cliResult({ command: 'observe snapshot', status: 'partial', data: { x: 1 } });
  assert.equal(part.ok, true);
  assert.equal(part.status, 'partial');
  const err = new AutoEditError('base-stale', 'changed', { exitCode: 3, where: 'baseHash', expected: 'a', actual: 'b', data: { requestedBaseHash: 'a', currentBaseHash: 'b', contentMatch: false } });
  const bad = cliError({ command: 'edit apply', error: err });
  assert.deepEqual(Object.keys(bad), ['schema', 'command', 'ok', 'status', 'data', 'error', 'warnings', 'nextActions']);
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 'error');
  assert.equal(bad.error.exitCode, 3);
  assert.deepEqual(bad.error.details, { requestedBaseHash: 'a', currentBaseHash: 'b', contentMatch: false });
  assert.deepEqual(bad.nextActions.map((x) => x.id), ['observe-project', 'refresh-candidate']);
  assert.equal('error' in ok, false);
  const unknown = cliError({ command: 'x', error: new AutoEditError('mystery-code', 'nope') });
  assert.ok(unknown.nextActions.length > 0);
  assert.deepEqual(unknown.nextActions.map((x) => x.id), ['inspect-error', 'report-issue']);
  assert.ok(unknown.nextActions.every((x) => x.summary.includes('mystery-code')));
  const own = cliError({ command: 'x', error: new AutoEditError('host-unavailable', 'no', { data: { nextActions: ['start-studio'] } }) });
  assert.deepEqual(own.nextActions.map((x) => x.id), ['start-studio']);
});

test('normalizeOpsInput accepts bare arrays and {ops:[]} and rejects other structures as invalid-input', () => {
  const ops = [{ op: 'volume', id: 'a', value: 0.5 }];
  assert.deepEqual(normalizeOpsInput(ops, { what: 'ops' }), ops);
  assert.deepEqual(normalizeOpsInput({ ops }, { what: 'ops' }), ops);
  for (const [bad, actual] of [[42, 'number'], [{ ops: 1 }, 'object'], [{ foo: 1 }, 'object'], [null, 'null'], ['x', 'string'], [[], 'array']]) {
    assert.throws(() => normalizeOpsInput(bad, { what: 'ops' }), (e) => e.code === 'invalid-input' && e.exitCode === 2 && e.where === 'ops'
      && e.expected === 'ops[] | {ops:[]}' && e.data?.expected === 'ops[] | {ops:[]}'
      && (actual === 'array' ? e.data?.reason === 'empty-ops' : e.data?.actual === actual && e.data?.reason === 'invalid-structure'), JSON.stringify(bad));
  }
  assert.throws(() => normalizeOpsInput([1], { what: 'ops' }), (e) => e.code === 'invalid-input' && e.data?.reason === 'invalid-op');
});

test('normalizeTaskFlags: --task canonical, --task-id alias, conflict is exit 2', () => {
  assert.equal(normalizeTaskFlags({ task: 't1' }), 't1');
  assert.equal(normalizeTaskFlags({ 'task-id': 't1' }), 't1');
  assert.equal(normalizeTaskFlags({ task: 't1', 'task-id': 't1' }), 't1');
  assert.equal(normalizeTaskFlags({}), null);
  assert.throws(() => normalizeTaskFlags({ task: 't1', 'task-id': 't2' }), (e) => e.code === 'conflicting-options' && e.exitCode === 2 && e.data?.options.includes('--task'));
});

test('semantic film value and content hash ignore formatting, filmHashOf does not', async () => {
  const { readFilmFile } = await import('../film-doc.mjs');
  const { filmContentHashOf, semanticFilmValue, contentRevOf } = await import('./core.mjs');
  const a = '<html><head><meta name="viewport" content="width=1280, height=720"></head><body>\n<section><img id="c1" src="a.png" at="0" style="left: 0px; top: 0px">\n</section>\n</body></html>';
  const b = '<html><head><meta name="viewport" content="width=1280, height=720"></head><body>\n<section>\n  <img id="c1" src="a.png" at="0.000" style="left:0px;top:0px">\n</section>\n</body></html>';
  const ra = readFilmFile(a);
  const rb = readFilmFile(b);
  assert.equal(ra.problems.length, 0);
  assert.equal(rb.problems.length, 0);
  assert.notEqual(filmHashOf(a), filmHashOf(b));
  assert.equal(filmContentHashOf(ra.value), filmContentHashOf(rb.value));
  const ch = filmContentHashOf(ra.value);
  assert.match(ch, /^sha256:[0-9a-f]{64}$/);
  assert.equal(contentRevOf(ch), `rev:${ch.slice(7, 23)}`);
  const changed = JSON.parse(JSON.stringify(ra.value));
  changed.tracks[0].clips[0].volume = 0.5;
  assert.notEqual(filmContentHashOf(changed), ch);
  assert.equal(semanticFilmValue(ra.value).tracks[0].clips[0].volume, 1);
});
