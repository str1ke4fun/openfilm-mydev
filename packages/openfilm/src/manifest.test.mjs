import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { manifestFor } from './manifest.mjs';
import { filmHtml } from './film-doc.mjs';

const tools = ['ffmpeg', 'ffprobe'].every((bin) => !spawnSync(bin, ['-version'], { stdio: 'ignore', windowsHide: true }).error);
const skip = tools ? false : 'ffmpeg and ffprobe are needed to generate and probe a clip';

function video(file, seconds = 2, size = '320x180') {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc2=s=${size}:r=30:d=${seconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=330:duration=${seconds}`,
    '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file], { windowsHide: true });
  assert.equal(r.status, 0, String(r.stderr));
  return file;
}

function sound(file, seconds = 2) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=220:duration=${seconds}`, '-c:a', 'aac', file], { windowsHide: true });
  assert.equal(r.status, 0, String(r.stderr));
  return file;
}

/** A project with a primary take, a reference and a music bed. */
function project() {
  const dir = mkdtempSync(join(tmpdir(), 'of-manifest-'));
  mkdirSync(join(dir, 'assets'));
  mkdirSync(join(dir, 'reference'));
  mkdirSync(join(dir, 'music'));
  video(join(dir, 'assets', 'take.mp4'));
  video(join(dir, 'reference', 'ref.mp4'), 1, '160x120');
  sound(join(dir, 'music', 'bgm.m4a'));
  return dir;
}

test('manifestFor --write writes .film/assets.json version 1 with roles, ids, generatedAt and coverage', { skip, timeout: 90_000 }, async (t) => {
  const dir = project();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { manifest, problems, wrote } = await manifestFor(dir, { write: true });
  assert.deepEqual(problems, []);
  assert.equal(wrote, true);
  const file = join(dir, '.film', 'assets.json');
  assert.ok(existsSync(file));
  const onDisk = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(onDisk, manifest);
  assert.equal(onDisk.version, 1);
  assert.match(onDisk.generatedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(onDisk.assets.map((a) => a.id), ['a1', 'a2', 'a3']);
  assert.deepEqual(onDisk.assets.map((a) => a.path), ['assets/take.mp4', 'music/bgm.m4a', 'reference/ref.mp4']);
  assert.deepEqual(onDisk.assets.map((a) => a.role), ['primary', 'music', 'reference']);
  for (const asset of onDisk.assets) assert.match(asset.sha256, /^[0-9a-f]{64}$/);
  assert.ok(onDisk.coverage);
  assert.equal(onDisk.coverage.sources.length, 3);
  assert.deepEqual(onDisk.coverage.sources[0], { assetId: 'a1', used: [], observed: [] });
});

test('manifestFor re-scans and keeps a role the person set', { skip, timeout: 90_000 }, async (t) => {
  const dir = project();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, '.film', 'assets.json');
  await manifestFor(dir, { write: true });
  const before = JSON.parse(readFileSync(file, 'utf8'));
  const take = before.assets.find((a) => a.path === 'assets/take.mp4');
  take.role = 'discard';
  take.origin = 'camera';
  take.rights = 'owned';
  writeFileSync(file, `${JSON.stringify(before, null, 2)}\n`);
  const { manifest } = await manifestFor(dir, { write: true });
  const after = manifest.assets.find((a) => a.path === 'assets/take.mp4');
  assert.equal(after.id, take.id, 'the id stays');
  assert.equal(after.role, 'discard', 'a person\'s role is not overwritten by a rescan');
  assert.equal(after.origin, 'camera');
  assert.equal(after.rights, 'owned');
});

test('manifestFor --check reports missing files and a changed sha256, and writes nothing', { skip, timeout: 90_000 }, async (t) => {
  const dir = project();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await manifestFor(dir, { write: true });
  const file = join(dir, '.film', 'assets.json');
  const before = readFileSync(file, 'utf8');
  rmSync(join(dir, 'assets', 'take.mp4'));
  const missing = await manifestFor(dir, { check: true });
  assert.equal(missing.wrote, false);
  assert.ok(missing.problems.some((p) => p.code === 'missing-file' && p.asset === 'a1'), JSON.stringify(missing.problems));
  assert.equal(readFileSync(file, 'utf8'), before, '--check does not write');
  /* the same bytes again, changed: its sha256 is no longer the manifest's */
  video(join(dir, 'assets', 'take.mp4'), 1, '200x120');
  const changed = await manifestFor(dir, { check: true });
  assert.ok(changed.problems.some((p) => p.code === 'sha-mismatch' && p.asset === 'a1'), JSON.stringify(changed.problems));
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('manifestFor --check reports a reference or example clip used in the film', { skip, timeout: 90_000 }, async (t) => {
  const dir = project();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await manifestFor(dir, { write: true });
  writeFileSync(join(dir, 'film.html'), filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [{ id: 'ref', src: 'reference/ref.mp4' }] }] }));
  const { problems, wrote } = await manifestFor(dir, { check: true });
  assert.equal(wrote, false);
  const used = problems.find((p) => p.code === 'reference-used');
  assert.ok(used, JSON.stringify(problems));
  assert.equal(used.asset, 'a3');
  assert.match(used.message, /reference/);
});

test('manifestFor without a manifest to check says so, and does not make one', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'of-manifest-none-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { manifest, problems, wrote } = await manifestFor(dir, { check: true });
  assert.equal(manifest, null);
  assert.equal(wrote, false);
  assert.ok(problems.some((p) => p.code === 'missing-manifest'));
  assert.equal(existsSync(join(dir, '.film', 'assets.json')), false);
});
