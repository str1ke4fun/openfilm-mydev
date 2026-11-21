import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filmHtml, readFilmFile } from './film-doc.mjs';
import { lookWarnings, structuredLook } from './look-json.mjs';
import { manifestFor } from './manifest.mjs';
import { look } from './look.mjs';

const tools = ['ffmpeg', 'ffprobe'].every((bin) => !spawnSync(bin, ['-version'], { stdio: 'ignore', windowsHide: true }).error);
const skip = tools ? false : 'ffmpeg and ffprobe are needed to generate and probe a clip';

let chromiumReady = false;
try {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch();
  await browser.close();
  chromiumReady = true;
} catch { /* no browser here: the look --json test says so */ }

function video(file, seconds = 2, size = '320x180', tone = 440) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc2=s=${size}:r=30:d=${seconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=${tone}:duration=${seconds}`,
    '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file], { windowsHide: true });
  assert.equal(r.status, 0, String(r.stderr));
  return file;
}

function sound(file, seconds = 2) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=220:duration=${seconds}`, '-c:a', 'aac', file], { windowsHide: true });
  assert.equal(r.status, 0, String(r.stderr));
  return file;
}

test('structuredLook has the contract shape and numbers null when the mix is unknown', () => {
  const out = structuredLook({
    ok: true, duration: 128, clips: [{ id: 'c1', src: 'a.mp4', at: 0, from: 0, to: 4, length: 4, muted: false, track: 0 }],
    mix: { lufs: -14.2, peak: -1.5 }, warnings: [{ code: 'overlap', clip: 'c1', t: 1, message: 'clips overlap' }], files: ['/tmp/a.png'],
  });
  assert.deepEqual(Object.keys(out), ['ok', 'version', 'duration', 'clips', 'mix', 'warnings', 'files']);
  assert.equal(out.ok, true);
  assert.equal(out.version, 1);
  assert.equal(out.duration, 128);
  assert.equal(out.clips.length, 1);
  assert.deepEqual(out.mix, { lufs: -14.2, dbtp: -1.5 });
  assert.deepEqual(out.warnings[0], { code: 'overlap', clip: 'c1', t: 1, message: 'clips overlap' });
  assert.deepEqual(out.files, ['/tmp/a.png']);
  const quiet = structuredLook({ ok: false });
  assert.deepEqual(quiet, { ok: false, version: 1, duration: null, clips: [], mix: { lufs: null, dbtp: null }, warnings: [], files: [] });
});

test('lookWarnings finds overlaps, out-of-range cuts, missing media, dropped source audio, reference use, an unanalyzed beat and a disclosure', { skip, timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'of-look-json-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'assets'));
  mkdirSync(join(dir, 'reference'));
  mkdirSync(join(dir, 'music'));
  video(join(dir, 'assets', 'take.mp4'));
  video(join(dir, 'assets', 'muted.mp4'), 2, '320x180', 550);
  video(join(dir, 'reference', 'ref.mp4'), 2, '160x120', 660);
  sound(join(dir, 'music', 'bgm.m4a'));
  const text = filmHtml({ stage: { w: 320, h: 180 }, tracks: [
    { clips: [
      { id: 'over', src: 'assets/take.mp4', at: 0, time: [0, 1.5] },
      { id: 'under', src: 'assets/take.mp4', at: 1, time: [0, 1] },
    ] },
    { clips: [{ id: 'past', src: 'assets/take.mp4', at: 3, time: [0, 5] }] },
    { clips: [{ id: 'mute', src: 'assets/muted.mp4', at: 10, volume: 0 }] },
    { clips: [{ id: 'ref', src: 'reference/ref.mp4', at: 12 }] },
    { clips: [{ id: 'gone', src: 'assets/missing.mp4', at: 14 }] },
    { clips: [{ id: 'bgm', src: 'music/bgm.m4a', at: 0 }] },
  ] });
  writeFileSync(join(dir, 'film.html'), text);
  writeFileSync(join(dir, 'assets', 'take.vtt'), 'WEBVTT\n\n00:00:00.500 --> 00:00:01.500\n本音频由AI生成\n');
  const { manifest } = await manifestFor(dir, { write: true });
  const { doc } = readFilmFile(text);
  const { clips, warnings, duration } = await lookWarnings({ project: dir, film: 'film.html', doc, assets: manifest.assets });
  assert.ok(duration > 0);
  assert.equal(clips.length, 7);
  const codes = new Set(warnings.map((w) => w.code));
  for (const code of ['overlap', 'out-of-range', 'missing-media', 'source-audio-dropped', 'reference-used', 'music-not-analyzed', 'synthetic-disclosure']) {
    assert.ok(codes.has(code), `${code}: ${JSON.stringify(warnings, null, 2)}`);
  }
  const one = (code) => warnings.filter((w) => w.code === code);
  assert.deepEqual(one('overlap').map((w) => w.clip), ['under']);
  assert.ok(one('out-of-range').some((w) => w.clip === 'past'));
  assert.ok(one('missing-media').some((w) => w.clip === 'gone'));
  assert.deepEqual(one('source-audio-dropped').map((w) => w.clip), ['mute'], 'take.mp4 is heard through other clips, so it is not warned');
  assert.ok(one('reference-used').some((w) => w.clip === 'ref' && w.asset === 'a4'));
  assert.ok(one('music-not-analyzed').some((w) => w.asset === 'a3'));
  const disclosure = one('synthetic-disclosure')[0];
  assert.equal(disclosure.asset, 'a2');
  assert.ok(Math.abs(disclosure.t - 0.5) < 0.01, String(disclosure.t));
  assert.match(disclosure.text, /本音频由AI生成/);
  /* with a beat map beside the music and no disclosure left, those two warnings go */
  writeFileSync(join(dir, 'music', 'bgm.beats.json'), '{"bpm":120,"beats":[0,0.5]}');
  rmSync(join(dir, 'assets', 'take.vtt'));
  const again = await lookWarnings({ project: dir, film: 'film.html', doc, assets: manifest.assets });
  assert.ok(!again.warnings.some((w) => w.code === 'music-not-analyzed'));
  assert.ok(!again.warnings.some((w) => w.code === 'synthetic-disclosure'));
});

test('look --json of a film that does not read is one JSON object, ok false: no human line escapes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'of-look-json-bad-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'film.html'), '<!doctype html><body>this is not a film</body>');
  const r = await look([dir], { json: true, count: 2 });
  assert.equal(r.lines.length, 1, r.lines.join('\n'));
  const out = JSON.parse(r.lines[0]);
  assert.equal(out.ok, false);
  assert.equal(out.version, 1);
  assert.deepEqual(out.clips, []);
  assert.deepEqual(out.files, []);
});

test('look --json prints one JSON object and no human lines, and still writes its frames', { skip: !chromiumReady && 'no Chromium to draw the film with', timeout: 90_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'of-look-json-out-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'a.html'), '<!doctype html><body style="margin:0;background:#123"><script>window.film = { duration: 2, width: 320, height: 180, frame(t) { document.body.style.opacity = String(0.5 + t / 4); } };</script>');
  writeFileSync(join(dir, 'film.html'), filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [
    { id: 'one', src: 'a.html', at: 0, time: [0, 2] },
    { id: 'two', src: 'a.html', at: 1.5, time: [0, 2] },
  ] }] }));
  const r = await look([dir], { json: true, count: 2 });
  assert.equal(r.lines.length, 1, r.lines.join('\n'));
  assert.ok(!r.lines[0].startsWith('film '), 'no human head');
  const out = JSON.parse(r.lines[0]);
  assert.equal(out.ok, true);
  assert.equal(out.version, 1);
  assert.ok(out.duration > 0);
  assert.equal(out.clips.length, 2);
  assert.deepEqual(out.mix, { lufs: null, dbtp: null });
  assert.ok(out.warnings.some((w) => w.code === 'overlap' && w.clip === 'two'), JSON.stringify(out.warnings));
  assert.equal(out.files.length, r.files.length);
  assert.ok(out.files.length > 0);
  for (const file of out.files) assert.ok(existsSync(file), file);
});
