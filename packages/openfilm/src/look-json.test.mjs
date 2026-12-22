import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  assert.deepEqual(Object.keys(out), ['ok', 'version', 'duration', 'clips', 'mix', 'warnings', 'files', 'filmHash', 'filmRev', 'rev', 'subtitles']);
  assert.equal(out.ok, true);
  assert.equal(out.version, 1);
  assert.equal(out.duration, 128);
  assert.equal(out.clips.length, 1);
  assert.equal(out.clips[0].id, 'c1');
  assert.equal(out.clips[0].explicitId, true);
  assert.deepEqual(out.clips[0].sourceRange, [0, 4]);
  assert.deepEqual(out.clips[0].timeline, [0, 4]);
  assert.deepEqual(out.mix, { lufs: -14.2, dbtp: -1.5 });
  assert.deepEqual(out.warnings[0], { code: 'overlap', clip: 'c1', t: 1, message: 'clips overlap' });
  assert.deepEqual(out.files, ['/tmp/a.png']);
  assert.equal(out.filmHash, null);
  assert.equal(out.filmRev, null);
  assert.equal(out.rev, null);
  assert.deepEqual(out.subtitles, []);
  const quiet = structuredLook({ ok: false });
  assert.deepEqual(quiet, { ok: false, version: 1, duration: null, clips: [], mix: { lufs: null, dbtp: null }, warnings: [], files: [], filmHash: null, filmRev: null, rev: null, subtitles: [] });
});

test('structuredLook adds main film identity and discovered subtitles without changing old fields', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'of-look-json-subs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'captions'));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'captions', 'film.vtt'), 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nhello there\n');
  writeFileSync(join(dir, 'assets', 'take.vtt'), 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nsame name\n');
  const text = filmHtml({ stage: { w: 320, h: 180 }, tracks: [
    { clips: [{ id: 'a', src: 'assets/take.mp4', at: 0, time: [0, 2] }] },
    { clips: [], captions: { src: 'captions/film.vtt' } },
  ] });
  writeFileSync(join(dir, 'film.html'), text);
  const out = structuredLook({
    ok: true, project: dir, duration: 2,
    clips: [{ id: 'a', src: 'assets/take.mp4', kind: 'video', at: 0, from: 0, to: 2, length: 2, muted: false, track: 0 }],
  });
  const expectedHash = 'sha256:' + createHash('sha256').update(text).digest('hex');
  assert.equal(out.filmHash, expectedHash);
  assert.equal(out.filmRev, expectedHash.slice('sha256:'.length, 'sha256:'.length + 16));
  assert.equal(out.rev, out.filmRev);
  assert.equal(out.clips[0].id, 'a');
  const timelines = new Set(out.subtitles.map((s) => s.timeline));
  assert.ok(timelines.has('timeline'), 'bound caption track is listed');
  assert.ok(timelines.has('source'), 'same-name VTT beside the media is listed with no duration threshold');
  const same = out.subtitles.find((s) => s.path === 'assets/take.vtt');
  assert.equal(same.kind, 'same-name');
  assert.equal(same.cueCount, 1);
  assert.deepEqual(same.sample.map((c) => c.text), ['same name']);
});

test('lookWarnings marks explicit and position-assigned clip ids and structuredLook carries them', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'of-look-json-named-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const written = filmHtml({ stage: { w: 320, h: 180 }, tracks: [
    { clips: [{ id: 'named', src: 'assets/a.mp4', at: 0, time: [0, 2] }, { id: 'auto', src: 'assets/b.mp4', at: 2, time: [0, 2] }] },
  ] });
  /* keep the id written for the first clip only: the second id is assigned by position */
  const text = written.replace(' id="auto"', '');
  assert.notEqual(text, written);
  writeFileSync(join(dir, 'film.html'), text);
  const { doc, layout } = readFilmFile(text);
  const found = await lookWarnings({ project: dir, film: 'film.html', doc, layout, assets: [] });
  assert.deepEqual(found.clips.map((c) => [c.id, c.explicitId]), [['named', true], ['b', false]]);
  const out = structuredLook({ ok: true, project: dir, duration: 4, clips: found.clips, warnings: found.warnings });
  assert.deepEqual(out.clips.map((c) => [c.id, c.explicitId]), [['named', true], ['b', false]]);
  assert.equal(out.rev, out.filmRev);
  /* without layout the reader takes the placement from film.html itself */
  const again = await lookWarnings({ project: dir, film: 'film.html', doc, assets: [] });
  assert.deepEqual(again.clips.map((c) => c.explicitId), [true, false]);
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

/** One stored range record in the evidence store's layout, under `<project>/.film/analysis/<sha>/<cap>/`. */
function putEvidence(project, sha, cap, records, version = 1) {
  const dir = join(project, '.film', 'analysis', sha, cap);
  mkdirSync(dir, { recursive: true });
  const set = { schema: 'evidence/0', source: { sha256: sha, duration: 2 }, version, records, relations: [] };
  const key = String(records[0]?.target?.t0 ?? 'x').replace('.', '_');
  writeFileSync(join(dir, `${key}.v${version}.json`), JSON.stringify(set));
}

function rangeRecord({ cap, t0, t1, warnings = [], m = {} }) {
  return {
    evidenceId: `ev_${cap}_${t0}_${t1}`, cap, target: { type: 'range', t0, t1 },
    paramsHash: 'a'.repeat(64), method: { id: cap, version: 1 }, confidence: 'exact', m, warnings,
  };
}

function derivedAsset(id, path, { generation, parentSha, sha256 }) {
  return {
    schema: 'derived-asset/0', id, path, sha256, bytes: 1,
    derivedFrom: { sha256: parentSha, path: 'assets/take.mp4', range: { t0: 0, t1: 1 } },
    recipe: { id: 'trim', version: 1, class: 'A', params: {}, paramsHash: 'b'.repeat(64) },
    generation, createdBy: { kind: 'tool', id: 'test' }, synthetic: false, createdAt: '2026-12-10T00:00:00.000Z',
  };
}

test('lookWarnings reads stored range evidence and derived lineage instead of measuring again', { skip, timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'of-look-range-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'assets', 'derived'), { recursive: true });
  const take = video(join(dir, 'assets', 'take.mp4'));
  const sha = createHash('sha256').update(readFileSync(take)).digest('hex');
  mkdirSync(join(dir, '.film'), { recursive: true });
  writeFileSync(join(dir, '.film', 'cards.json'), JSON.stringify({ schema: 'cards-index/0', version: 1, media: { 'assets/take.mp4': { sha256: sha } } }));

  putEvidence(dir, sha, 'range.boundary', [rangeRecord({
    cap: 'range.boundary', t0: 0.5, t1: 1.5, warnings: ['cuts-shot', 'starts-in-fade'],
    m: { t0: 0.5, t1: 1.5, deltaMs: 0, frames: { t0: 15, t1: 45, fps: 30, deltaMs: 0 } },
  })]);
  putEvidence(dir, sha, 'range.boundary', [rangeRecord({
    cap: 'range.boundary', t0: 0.1, t1: 1.9, warnings: ['range-not-frame-aligned'],
    m: { t0: 0.1, t1: 1.9, deltaMs: 33, frames: { t0: 3, t1: 57, fps: 30, deltaMs: 33 } },
  })]);
  putEvidence(dir, sha, 'range.speech', [rangeRecord({
    cap: 'range.speech', t0: 0.5, t1: 1.5, warnings: ['starts-mid-speech'], m: { t0: 0.5, t1: 1.5, startsMidSpeech: true, endsMidSpeech: false },
  })]);
  putEvidence(dir, sha, 'range.shots', [rangeRecord({
    cap: 'range.shots', t0: 0.9, t1: 1.4, warnings: ['cuts-shot'],
    m: { t0: 0.9, t1: 1.4, cuts: [], count: 0, shots: [], startsMidShot: true, endsMidShot: false },
  })]);

  writeFileSync(join(dir, 'assets', 'derived', 'one.mp4'), 'not a video');
  writeFileSync(join(dir, '.film', 'derived.json'), JSON.stringify({
    schema: 'derived-index/0', version: 1, assets: {
      drv_0000000000000001: derivedAsset('drv_0000000000000001', 'assets/derived/one.mp4', { generation: 1, parentSha: 'c'.repeat(64), sha256: 'd'.repeat(64) }),
      drv_0000000000000002: derivedAsset('drv_0000000000000002', 'assets/derived/two.mp4', { generation: 2, parentSha: sha, sha256: 'e'.repeat(64) }),
    },
  }));

  writeFileSync(join(dir, 'film.html'), filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [
    { id: 'unsafe', src: 'assets/take.mp4', at: 0, time: [0.5, 1.5] },
    { id: 'off', src: 'assets/take.mp4', at: 2, time: [0.1, 1.9] },
    { id: 'mid', src: 'assets/take.mp4', at: 8, time: [0.9, 1.4] },
    { id: 'one', src: 'assets/derived/one.mp4', at: 4 },
    { id: 'two', src: 'assets/derived/two.mp4', at: 6 },
  ] }] }));
  const { doc } = readFilmFile(readFileSync(join(dir, 'film.html'), 'utf8'));
  const { warnings } = await lookWarnings({ project: dir, film: 'film.html', doc, assets: [] });
  const one = (code) => warnings.filter((w) => w.code === code);
  for (const code of ['range-boundary-unsafe', 'range-mid-speech', 'range-not-frame-aligned', 'derived-missing', 'derived-parent-changed', 'derived-generation-high']) {
    assert.ok(one(code).length > 0, `${code}: ${JSON.stringify(warnings, null, 2)}`);
  }
  assert.deepEqual(one('range-boundary-unsafe').map((w) => w.clip).sort(), ['mid', 'unsafe'], 'a shot boundary inside the span is unsafe too');
  assert.deepEqual(one('range-mid-speech').map((w) => w.clip), ['unsafe']);
  assert.deepEqual(one('range-not-frame-aligned').map((w) => w.clip), ['off']);
  assert.match(one('range-not-frame-aligned')[0].message, /is not on the frame grid/, 'the message does not claim the start edge moved');
  assert.deepEqual(one('derived-missing').map((w) => w.clip), ['two'], 'a missing derived file is not also missing-media');
  assert.deepEqual(one('derived-parent-changed').map((w) => w.clip), ['one']);
  assert.deepEqual(one('derived-generation-high').map((w) => w.clip), ['two']);
  assert.equal(one('missing-media').length, 0);
});

test('look reports the newest version of a span\'s evidence, not whichever file sorts first', { skip, timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'of-look-range-newest-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'assets'), { recursive: true });
  const take = video(join(dir, 'assets', 'take.mp4'));
  const sha = createHash('sha256').update(readFileSync(take)).digest('hex');
  mkdirSync(join(dir, '.film'), { recursive: true });
  writeFileSync(join(dir, '.film', 'cards.json'), JSON.stringify({ schema: 'cards-index/0', version: 1, media: { 'assets/take.mp4': { sha256: sha } } }));

  /* v2 supersedes v1: the cut that v1 saw is gone. Lexicographically v1 sorts before v2, so the file order must
     not decide; the version number does. */
  const edge = (t0, t1, warnings) => rangeRecord({
    cap: 'range.boundary', t0, t1, warnings, m: { t0, t1, deltaMs: 0, frames: { t0: Math.round(t0 * 30), t1: Math.round(t1 * 30) } },
  });
  putEvidence(dir, sha, 'range.boundary', [edge(0.5, 1.5, ['cuts-shot'])], 1);
  putEvidence(dir, sha, 'range.boundary', [edge(0.5, 1.5, [])], 2);
  /* and the other direction: a re-probe found the unsafe edge, so the newer warning is the one to report */
  putEvidence(dir, sha, 'range.boundary', [edge(0.2, 0.8, [])], 1);
  putEvidence(dir, sha, 'range.boundary', [edge(0.2, 0.8, ['cuts-shot'])], 2);

  writeFileSync(join(dir, 'film.html'), filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [
    { id: 'old', src: 'assets/take.mp4', at: 0, time: [0.5, 1.5] },
    { id: 'new', src: 'assets/take.mp4', at: 2, time: [0.2, 0.8] },
  ] }] }));
  const { doc } = readFilmFile(readFileSync(join(dir, 'film.html'), 'utf8'));
  const { warnings } = await lookWarnings({ project: dir, film: 'film.html', doc, assets: [] });
  assert.deepEqual(warnings.filter((w) => w.code === 'range-boundary-unsafe').map((w) => w.clip), ['new'],
    JSON.stringify(warnings, null, 2));
});

test('lookWarnings reads verified range evidence from the manifest when the cards index is missing, and names the evidence it used', { skip, timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'of-look-nocards-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'assets'), { recursive: true });
  const take = video(join(dir, 'assets', 'take.mp4'));
  const sha = createHash('sha256').update(readFileSync(take)).digest('hex');
  mkdirSync(join(dir, '.film'), { recursive: true });
  writeFileSync(join(dir, '.film', 'assets.json'), JSON.stringify({
    schema: 'assets-manifest/0', version: 1,
    assets: [{ id: 'a_take', path: 'assets/take.mp4', sha256: sha, role: 'material' }],
  }));
  putEvidence(dir, sha, 'range.boundary', [rangeRecord({
    cap: 'range.boundary', t0: 0.5, t1: 1.5, warnings: ['cuts-shot'],
    m: { t0: 0.5, t1: 1.5, deltaMs: 0, frames: { t0: 15, t1: 45, fps: 30, deltaMs: 0 } },
  })]);
  writeFileSync(join(dir, 'film.html'), filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [
    { id: 'cut', src: 'assets/take.mp4', at: 0, time: [0.5, 1.5] },
  ] }] }));
  const { doc } = readFilmFile(readFileSync(join(dir, 'film.html'), 'utf8'));
  const { warnings } = await lookWarnings({
    project: dir, film: 'film.html', doc,
    assets: [{ id: 'a_take', path: 'assets/take.mp4', sha256: sha, role: 'material' }],
  });
  const unsafe = warnings.filter((w) => w.code === 'range-boundary-unsafe');
  assert.equal(unsafe.length, 1, JSON.stringify(warnings, null, 2));
  assert.equal(unsafe[0].clip, 'cut');
  assert.ok(unsafe[0].evidenceId, 'the warning names its evidence');
  assert.deepEqual(unsafe[0].target, { type: 'range', t0: 0.5, t1: 1.5 });
});

test('look --json still reads the film and its indexes when the picture will not open', { skip: !chromiumReady && 'no Chromium to draw the film with', timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'of-look-json-closed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.film'), { recursive: true });
  writeFileSync(join(dir, '.film', 'derived.json'), JSON.stringify({
    schema: 'derived-index/0', version: 1, assets: {
      drv_0000000000000001: derivedAsset('drv_0000000000000001', 'assets/derived/gone.mp4', { generation: 1, parentSha: 'c'.repeat(64), sha256: 'd'.repeat(64) }),
    },
  }));
  /* the clip names a derived file that is not there: the film cannot load, but the edit still reads */
  writeFileSync(join(dir, 'film.html'), filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [
    { id: 'gone', src: 'assets/derived/gone.mp4', at: 0, time: [0, 1] },
  ] }] }));
  const r = await look([dir], { json: true });
  assert.equal(r.lines.length, 1, r.lines.join('\n'));
  const out = JSON.parse(r.lines[0]);
  assert.equal(out.ok, false);
  assert.equal(out.clips.length, 1, 'the clip is reported even though the picture failed');
  assert.ok(out.warnings.some((w) => w.code === 'derived-missing' && w.clip === 'gone'), JSON.stringify(out.warnings));
  assert.ok(!out.warnings.some((w) => w.code === 'missing-media'), 'a missing derived file is not also missing-media');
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
