import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inferRole, inspectFile, inspectPath } from './inspect.mjs';

const tools = ['ffmpeg', 'ffprobe'].every((bin) => !spawnSync(bin, ['-version'], { stdio: 'ignore', windowsHide: true }).error);
const skip = tools ? false : 'ffmpeg and ffprobe are needed to generate and probe a clip';

/** A 2 s 320×180 test pattern with a 440 Hz sound. */
function video(dir, name = 'take.mp4', seconds = 2) {
  const file = join(dir, name);
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc2=s=320x180:r=30:d=${seconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
    '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file], { windowsHide: true });
  assert.equal(r.status, 0, String(r.stderr));
  return file;
}

test('inspectFile reads L0 facts: sha256, duration, streams, fps, codecs, and the inferred role', { skip, timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'of-inspect-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = video(dir);
  const asset = await inspectFile(file, { audio: true });
  assert.match(asset.sha256, /^[0-9a-f]{64}$/);
  assert.equal(asset.role, 'primary');
  assert.equal(asset.hasAudio, true);
  assert.ok(asset.duration > 1.8 && asset.duration < 2.2, String(asset.duration));
  assert.equal(asset.width, 320);
  assert.equal(asset.height, 180);
  assert.ok(Math.abs(asset.fps - 30) < 0.01, String(asset.fps));
  assert.equal(asset.video.codec, 'h264');
  assert.equal(asset.audio.codec, 'aac');
  assert.equal(asset.audio.channels, 1, 'the sine is mono');
  assert.equal(asset.audio.sampleRate, 44100);
  assert.ok(Number.isFinite(asset.audio.loudness), String(asset.audio.loudness));
  assert.ok(Number.isFinite(asset.audio.peak), String(asset.audio.peak));
  assert.equal(asset.path, file, 'a file given as it is keeps the path it was given');
});

test('inferRole is the table: marker folders and names beat the file kind', () => {
  const role = (path, dir = undefined) => inferRole({ path, dir });
  assert.equal(role('reference/ref.mp4'), 'reference');
  assert.equal(role('参考/片.mp4'), 'reference');
  assert.equal(role('footage/References/ref.mp4'), 'reference');
  assert.equal(role('a.mp4', 'reference'), 'reference');
  assert.equal(role('example/demo.mp4'), 'example');
  assert.equal(role('samples/take.mov'), 'example');
  assert.equal(role('tutorial/lesson.mp4'), 'example');
  assert.equal(role('demo/run.mp4'), 'example');
  assert.equal(role('示例/演示.mp4'), 'example');
  assert.equal(role('music/bed.mp3'), 'music');
  assert.equal(role('bgm/theme.wav'), 'music');
  assert.equal(role('assets/audio/music/bed.mp3'), 'music');
  assert.equal(role('配乐/主题.wav'), 'music');
  assert.equal(role('sfx/hit.wav'), 'sfx');
  assert.equal(role('sound effects/boom.wav'), 'sfx');
  assert.equal(role('音效/碰撞.wav'), 'sfx');
  assert.equal(role('discard/test.mp4'), 'discard');
  assert.equal(role('弃用/test.mp4'), 'discard');
  assert.equal(role('reference/cover.png'), 'reference', 'a marker beats the graphic kind');
  assert.equal(role('assets/photo.jpg'), 'graphic');
  assert.equal(role('assets/logo.svg'), 'graphic');
  assert.equal(role('assets/take.mp4'), 'primary');
  assert.equal(role('assets/voice.m4a'), 'unknown', 'a sound with no marker says nothing');
  assert.equal(role('assets/notes.bin'), 'unknown');
  assert.equal(role(''), 'unknown');
});

test('inspectPath walks a folder, gives ids, and groups files with the same sha256', { skip, timeout: 90_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'of-inspect-path-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'assets'));
  mkdirSync(join(dir, 'reference'));
  video(join(dir, 'assets'));
  copyFileSync(join(dir, 'assets', 'take.mp4'), join(dir, 'reference', 'copy.mp4'));
  const { assets, duplicates, problems } = await inspectPath(dir);
  assert.deepEqual(problems, []);
  assert.equal(assets.length, 2);
  assert.deepEqual(assets.map((a) => a.id), ['a1', 'a2']);
  assert.deepEqual(assets.map((a) => a.path), ['assets/take.mp4', 'reference/copy.mp4'], 'paths are relative to the folder, with /');
  assert.deepEqual(assets.map((a) => a.role), ['primary', 'reference']);
  assert.equal(duplicates.length, 1);
  assert.equal(duplicates[0].sha256, assets[0].sha256);
  assert.deepEqual(duplicates[0].paths, ['assets/take.mp4', 'reference/copy.mp4']);
});

test('inspectPath names a target that is not there instead of throwing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-inspect-missing-'));
  try {
    const result = await inspectPath(join(dir, 'nope.mp4'));
    assert.deepEqual(result.assets, []);
    assert.equal(result.problems.length, 1);
    assert.match(result.problems[0], /no such file|does not exist/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inspectFile trusts the sha256 a caller already knows, and reads the bytes otherwise', { skip, timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'of-inspect-sha-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = video(dir);
  const known = 'f'.repeat(64);
  assert.equal((await inspectFile(file, { sha256: known })).sha256, known);
  const computed = await inspectFile(file, { sha256: 'not a digest' });
  assert.match(computed.sha256, /^[0-9a-f]{64}$/);
  assert.notEqual(computed.sha256, known);
});
