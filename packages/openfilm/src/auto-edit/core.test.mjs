import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, symlink, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AutoEditError, envelope, errorEnvelope, partialEnvelope, filmHashOf, filmRevOf, normalizeHash, requireHash,
  canonicalJson, hashCanonical, parseRange, intersectRange, coveredSeconds, uncoveredRanges,
  writeAtomic, appendLineDurable, findProjectRoot, safeProjectPath, dependencySummary, depsKeyOf,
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
