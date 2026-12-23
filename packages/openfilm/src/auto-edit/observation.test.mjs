import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { filmHtml } from '../film-doc.mjs';
import { sha256Hex, filmHashOf, filmRevOf } from './core.mjs';
import {
  readSnapshot, uses, sources, readWindow, sample, findSubtitles, evidenceList,
} from './observation.mjs';

const DOOR = { stage: { w: 320, h: 180 }, tracks: [{ clips: [{ id: 'door', src: 'assets/take.mp4', at: 8, time: [10, 14], speed: 2 }] }] };
const VTT = `WEBVTT

1
00:00:00.000 --> 00:00:01.000
one

2
00:00:02.000 --> 00:00:03.000
two

3
00:00:04.000 --> 00:00:05.000
three

4
00:00:06.000 --> 00:00:07.000
four
`;

async function project(t, files) {
  const dir = await mkdtemp(join(tmpdir(), 'af-obs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    await mkdir(join(abs, '..'), { recursive: true });
    await writeFile(abs, content);
  }
  return dir;
}

async function tree(dir) {
  const out = {};
  const walk = async (d) => {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const abs = join(d, entry.name);
      const rel = relative(dir, abs).split('\\').join('/');
      if (entry.isDirectory()) { out[`${rel}/`] = 'dir'; await walk(abs); } else out[rel] = sha256Hex(await readFile(abs));
    }
  };
  await walk(dir);
  return out;
}

test('uses: double-speed door example, adjacent endpoints, union, multiple uses and reconstruction', async (t) => {
  const dir = await project(t, { 'film.html': filmHtml(DOOR) });
  const first = await uses(dir, { sourceRef: 'assets/take.mp4', sourceRange: [12, 16] });
  assert.equal(first.axis, 'source');
  assert.deepEqual(first.query, [12, 16]);
  assert.equal(first.complete, true);
  assert.deepEqual(first.intersections, [{
    clipId: 'door', track: 0, source: [12, 14], timeline: [9, 10], speed: 2, visibility: 'unknown', match: 'direct',
  }]);
  assert.equal(first.coveredSec, 2);
  assert.deepEqual(first.uncovered, [[14, 16]]);

  const full = await uses(dir, { sourceRef: 'assets/take.mp4', sourceRange: [10, 14] });
  assert.deepEqual(full.intersections[0].source, [10, 14]);
  assert.deepEqual(full.intersections[0].timeline, [8, 10]);
  assert.equal(full.coveredSec, 4);
  assert.deepEqual(full.uncovered, []);

  const adjacent = await uses(dir, { sourceRef: 'assets/take.mp4', sourceRange: [14, 18] });
  assert.deepEqual(adjacent.intersections, []);
  assert.equal(adjacent.complete, true);
  assert.equal(adjacent.coveredSec, 0);
  assert.deepEqual(adjacent.uncovered, [[14, 18]]);

  const reconstruct = await uses(dir, { sourceRef: 'assets/take.mp4', sourceRange: [12, 14] });
  assert.deepEqual(reconstruct.intersections[0].timeline, [9, 10]);

  /* a second use and an adjacent use: each listed, union counted once */
  const multi = filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [
    { id: 'door', src: 'assets/take.mp4', at: 8, time: [10, 14], speed: 2 },
    { id: 'again', src: 'assets/take.mp4', at: 20, time: [13, 15] },
    { id: 'next', src: 'assets/take.mp4', at: 30, time: [15, 17] },
  ] }] });
  const dir2 = await project(t, { 'film.html': multi });
  const many = await uses(dir2, { sourceRef: 'assets/take.mp4', sourceRange: [12, 17] });
  assert.deepEqual(many.intersections.map((r) => [r.clipId, r.source, r.timeline]), [
    ['door', [12, 14], [9, 10]],
    ['again', [13, 15], [20, 22]],
    ['next', [15, 17], [30, 32]],
  ]);
  assert.equal(many.coveredSec, 5);
  assert.deepEqual(many.uncovered, []);
  const touch = await uses(dir2, { sourceRef: 'assets/take.mp4', sourceRange: [14, 15] });
  assert.deepEqual(touch.intersections.map((r) => r.clipId), ['again']);

  /* no timeline entries at all is a complete empty answer */
  const dir3 = await project(t, { 'film.html': filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [] }] }) });
  const none = await uses(dir3, { sourceRef: 'assets/take.mp4', sourceRange: [0, 2] });
  assert.equal(none.complete, true);
  assert.deepEqual(none.intersections, []);
  assert.deepEqual(none.uncovered, [[0, 2]]);
});

test('uses: incomplete when an unresolved clip could reference the source; invalid range throws exit 2', async (t) => {
  const dir = await project(t, { 'film.html': filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [{ id: 'long', src: 'assets/take.mp4', at: 0 }] }] }) });
  const res = await uses(dir, { sourceRef: 'assets/take.mp4', sourceRange: [0, 2] });
  assert.equal(res.complete, false);
  assert.equal(res.uncovered, null);
  assert.deepEqual(res.intersections, []);
  assert.match(res.limitations.join(','), /unresolved-clip:long/);
  await assert.rejects(() => uses(dir, { sourceRef: 'assets/take.mp4', sourceRange: [2, 2] }), (e) => e.code === 'invalid-range' && e.exitCode === 2);
  await assert.rejects(() => uses(dir, { sourceRef: '', sourceRange: [0, 1] }), (e) => e.code === 'invalid-source' && e.exitCode === 2);
  await assert.rejects(() => uses(dir, { sourceRef: 'assets/take.mp4', sourceRange: [0, 1], match: 'magic' }), (e) => e.code === 'invalid-args' && e.exitCode === 2);
  /* stills use display window only and never appear as source uses */
  const withStill = await project(t, { 'film.html': filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [{ id: 'p', src: 'assets/pic.png', at: 0, time: [0, 4] }] }] }) });
  const stillUse = await uses(withStill, { sourceRef: 'assets/pic.png', sourceRange: [0, 2] });
  assert.deepEqual(stillUse.intersections, []);
});

test('content and lineage matching use recorded sha and provable trim recipes', async (t) => {
  const film = filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [
    { id: 'orig', src: 'assets/a.mp4', at: 0, time: [0, 2] },
    { id: 'copy', src: 'assets/copy.mp4', at: 10, time: [1, 3] },
    { id: 'derived', src: 'assets/derived/cut.mp4', at: 20, time: [0, 2] },
  ] }] });
  const sha = sha256Hex('same-bytes');
  const manifest = { version: 1, assets: [
    { id: 'a1', path: 'assets/a.mp4', sha256: sha, role: 'footage', duration: 4 },
    { id: 'a2', path: 'assets/copy.mp4', sha256: sha, role: 'footage', duration: 4 },
    { id: 'a3', path: 'assets/derived/cut.mp4', sha256: sha256Hex('derived'), role: 'footage', duration: 2 },
  ] };
  const derived = { schema: 'derived-index/0', version: 1, assets: {
    d1: { id: 'd1', path: 'assets/derived/cut.mp4', sha256: sha256Hex('derived'), derivedFrom: { path: 'assets/a.mp4', sha256: sha, range: { t0: 1, t1: 3 } }, recipe: { id: 'trim', version: 1, class: 'trim', params: {} } },
  } };
  const dir = await project(t, { 'film.html': film, '.film/assets.json': JSON.stringify(manifest), '.film/derived.json': JSON.stringify(derived) });
  const direct = await uses(dir, { sourceRef: 'assets/a.mp4', sourceRange: [1, 2] });
  assert.deepEqual(direct.intersections.map((r) => [r.clipId, r.match]), [['orig', 'direct']]);
  const content = await uses(dir, { sourceRef: 'assets/a.mp4', sourceRange: [1, 2], match: 'content' });
  assert.deepEqual(content.intersections.map((r) => [r.clipId, r.match]), [['orig', 'direct'], ['copy', 'content']]);
  assert.equal(content.intersections[1].basis.kind, 'content');
  assert.equal(content.intersections[1].basis.sha256, sha);
  const lineage = await uses(dir, { sourceRef: 'assets/a.mp4', sourceRange: [1, 3], match: 'lineage' });
  const der = lineage.intersections.find((r) => r.clipId === 'derived');
  assert.equal(der.match, 'lineage');
  assert.deepEqual(der.source, [1, 3]);
  assert.deepEqual(der.timeline, [20, 22]);
  assert.equal(der.basis.kind, 'lineage');
  assert.equal(der.basis.offset, 1);
});

test('readSnapshot is read-only, reproducible and reports missing pieces; no cards is normal', async (t) => {
  const film = filmHtml({ stage: { w: 320, h: 180 }, tracks: [
    { clips: [
      { id: 'take', src: 'assets/take.mp4', at: 0, time: [0, 2] },
      { id: 'still', src: 'assets/pic.png', at: 3, time: [0, 4] },
    ] },
    { clips: [], captions: { src: 'captions/film.vtt', kind: 'captions', srclang: 'zh' } },
  ] });
  const dir = await project(t, {
    'film.html': film, 'assets/take.mp4': 'video-bytes', 'assets/pic.png': 'png-bytes',
    'assets/take.vtt': VTT, 'captions/film.vtt': VTT,
  });
  const before = await tree(dir);
  const snap = await readSnapshot(dir);
  const after = await tree(dir);
  assert.deepEqual(after, before, 'readSnapshot must write nothing');

  assert.equal(snap.schema, 'openfilm.snapshot/1');
  assert.equal(snap.filmHash, filmHashOf(film));
  assert.equal(snap.filmRev, filmRevOf(snap.filmHash));
  assert.equal(snap.projectRoot, dir);
  assert.deepEqual(snap.target, { kind: 'main' });
  assert.equal(snap.film.status, 'ok');
  assert.equal(snap.film.stage.w, 320);
  assert.equal(snap.tracks.length, 2);
  assert.equal(snap.tracks[1].kind, 'captions');
  assert.equal(snap.tracks[1].captions.src, 'captions/film.vtt');
  assert.equal(snap.parts.cards.status, 'missing');
  assert.equal(snap.parts.manifest.status, 'missing');
  assert.equal(snap.parts.evidence.status, 'missing');
  assert.equal(snap.parts.film.status, 'ok');
  assert.equal(snap.coverage.cards.index, 'missing');
  assert.ok(snap.coverage.captions.files.includes('assets/take.vtt'));
  assert.ok(snap.coverage.captions.files.includes('captions/film.vtt'));
  assert.equal(snap.film.clips.find((c) => c.id === 'still').sourceRange, null);
  assert.deepEqual(snap.film.clips.find((c) => c.id === 'still').timeline, [3, 7]);
  assert.match(snap.snapshotId, /^[0-9a-f]{64}$/);

  /* snapshotId does not depend on file mtime or size: touch the media files only */
  await writeFile(join(dir, 'assets/take.mp4'), 'video-bytes');
  const again = await readSnapshot(dir);
  assert.equal(again.snapshotId, snap.snapshotId);
  /* a content change changes it */
  await writeFile(join(dir, 'film.html'), filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [{ id: 'x', src: 'assets/take.mp4', at: 0, time: [0, 1] }] }] }));
  const changed = await readSnapshot(dir);
  assert.notEqual(changed.snapshotId, snap.snapshotId);
});

test('findSubtitles discovers same-name VTT and translations for short clips and bound tracks without duration threshold', async (t) => {
  const dir = await project(t, {
    'film.html': filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [], captions: { src: 'captions/film.vtt', kind: 'captions', srclang: 'zh' } }] }),
    'assets/short.mp4': 'x',
    'assets/short.vtt': VTT,
    'assets/short.en.vtt': VTT,
    'captions/film.vtt': VTT,
  });
  const found = findSubtitles(dir, 'assets/short.mp4');
  const same = found.items.filter((i) => i.kind === 'same-name');
  assert.deepEqual(same.map((i) => [i.path, i.timeline, i.language, i.cueCount]).sort(), [
    ['assets/short.en.vtt', 'source', 'en', 4],
    ['assets/short.vtt', 'source', null, 4],
  ]);
  const bound = found.items.find((i) => i.kind === 'bound');
  assert.equal(bound.path, 'captions/film.vtt');
  assert.equal(bound.timeline, 'timeline');
  assert.equal(bound.track, 0);
  assert.equal(bound.cueCount, 4);
  assert.deepEqual(found.warnings, []);
  /* 2-second clip: discovered regardless of any duration threshold */
  assert.equal(findSubtitles(dir, 'assets/short.mp4').items.filter((i) => i.kind === 'same-name').length, 2);
  /* missing bound file is reported, not thrown */
  const dir2 = await project(t, { 'film.html': filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [], captions: { src: 'captions/gone.vtt' } }] }) });
  const gone = findSubtitles(dir2, null);
  assert.equal(gone.items[0].exists, false);
  assert.match(gone.warnings.join(' '), /missing/);
});

test('sources maps timeline slices, stills, independent sound and captions; adjacent window edges do not overlap', async (t) => {
  const FILM_VTT = `WEBVTT

1
00:00:07.000 --> 00:00:08.000
prev

2
00:00:08.200 --> 00:00:09.000
a

3
00:00:09.000 --> 00:00:10.000
b

4
00:00:10.000 --> 00:00:11.000
c
`;
  const SRC_VTT = `WEBVTT

1
00:00:10.000 --> 00:00:11.000
ten

2
00:00:11.000 --> 00:00:12.000
eleven

3
00:00:12.000 --> 00:00:13.000
twelve

4
00:00:13.000 --> 00:00:14.000
thirteen
`;
  const film = filmHtml({ stage: { w: 320, h: 180 }, tracks: [
    { clips: [
      { id: 'door', src: 'assets/take.mp4', at: 8, time: [10, 14], speed: 2 },
      { id: 'still', src: 'assets/pic.png', at: 9, time: [0, 3] },
    ] },
    { clips: [{ id: 'music', src: 'assets/bgm.m4a', at: 0, time: [0, 20], volume: 0.5 }] },
    { clips: [], captions: { src: 'captions/film.vtt', kind: 'captions' } },
  ] });
  const dir = await project(t, { 'film.html': film, 'captions/film.vtt': FILM_VTT, 'assets/take.vtt': SRC_VTT });
  const res = await sources(dir, { timelineRange: [8.5, 10.5] });
  assert.equal(res.axis, 'timeline');
  assert.deepEqual(res.query, [8.5, 10.5]);
  assert.equal(res.complete, true);
  const door = res.slices.find((s) => s.clipId === 'door');
  assert.deepEqual(door.sourceRange, [11, 14]);
  assert.deepEqual(door.timeline, [8.5, 10]);
  assert.equal(door.speed, 2);
  assert.equal(door.visibility, 'unknown');
  const still = res.slices.find((s) => s.clipId === 'still');
  assert.equal(still.sourceRange, null);
  assert.deepEqual(still.timeline, [9, 10.5]);
  assert.deepEqual(still.clipTimeline, [9, 12]);
  const music = res.slices.find((s) => s.clipId === 'music');
  assert.equal(music.independent, true);
  assert.equal(music.kind, 'sound');
  assert.equal(music.muted, false);
  assert.deepEqual(music.sourceRange, [8.5, 10.5]);

  /* reverse mapping reconstructs: window starts at a later source offset */
  const later = await sources(dir, { timelineRange: [9, 10] });
  const door2 = later.slices.find((s) => s.clipId === 'door');
  assert.deepEqual(door2.sourceRange, [12, 14]);
  assert.deepEqual(door2.timeline, [9, 10]);

  const caps = res.captions.find((c) => c.timeline === 'timeline');
  assert.equal(caps.file, 'captions/film.vtt');
  assert.deepEqual(caps.cues.map((q) => q.index), [1, 2, 3]);
  const srcCaps = res.captions.find((c) => c.timeline === 'source');
  assert.equal(srcCaps.file, 'assets/take.vtt');
  assert.equal(srcCaps.media, 'assets/take.mp4');
  assert.deepEqual(srcCaps.cues.map((q) => q.index), [1, 2, 3]);

  /* adjacent window: clip ending at 10 does not overlap [10, 10.5), the still at 9 does */
  const edge = await sources(dir, { timelineRange: [10, 10.5] });
  assert.equal(edge.slices.find((s) => s.clipId === 'door'), undefined);
  assert.ok(edge.slices.find((s) => s.clipId === 'still'));

  await assert.rejects(() => sources(dir, { timelineRange: [2, 1] }), (e) => e.code === 'invalid-range' && e.exitCode === 2);
});

test('readWindow: timeline frames and captions with neighborCues before/after, fields limits, audio and mix honesty', async (t) => {
  const film = filmHtml({ stage: { w: 320, h: 180 }, tracks: [
    { clips: [
      { id: 'a', src: 'assets/a.mp4', at: 0, time: [0, 3] },
      { id: 'b', src: 'assets/b.mp4', at: 3, time: [0, 3], volume: 0.2 },
    ] },
    { clips: [], captions: { src: 'captions/film.vtt', kind: 'captions' } },
  ] });
  const dir = await project(t, { 'film.html': film, 'captions/film.vtt': VTT });
  const win = await readWindow(dir, { timelineRange: [2.5, 3.5], neighborCues: 1 });
  assert.equal(win.schema, 'openfilm.observation/1');
  assert.equal(win.axis, 'timeline');
  assert.deepEqual(win.query, [2.5, 3.5]);
  assert.equal(win.frames.length, 2);
  assert.deepEqual(win.frames.map((f) => [f.time, f.clipId]), [[2.5, 'a'], [3, 'b']]);
  assert.equal(win.frames[0].sourceTime, 2.5);
  assert.equal(win.frames[1].sourceTime, 0);
  const cap = win.captions[0];
  assert.equal(cap.timeline, 'timeline');
  assert.equal(cap.neighborCues, 1);
  /* hits are cues at 2-3 (index 1) only; neighbors pull in index 0 and 2 */
  assert.deepEqual(cap.cues.map((q) => [q.index, q.text, q.neighbor]), [[0, 'one', true], [1, 'two', false], [2, 'three', true]]);
  const audio = win.audio.filter((a) => a.kind !== 'mix');
  assert.deepEqual(audio.map((a) => a.clipId), ['a', 'b']);
  assert.equal(audio[1].volume, 0.2);
  const mix = win.audio.find((a) => a.kind === 'mix');
  assert.equal(mix.measured, false);
  assert.deepEqual(win.coverage, { complete: true, coveredSec: 1, uncovered: [] });

  const onlyCaps = await readWindow(dir, { timelineRange: [2.5, 3.5], fields: ['captions'] });
  assert.deepEqual(Object.keys(onlyCaps).sort(), ['axis', 'captions', 'query', 'schema', 'target']);
  await assert.rejects(() => readWindow(dir, { timelineRange: [0, 1], fields: ['bogus'] }), (e) => e.code === 'invalid-args' && e.exitCode === 2);
  await assert.rejects(() => readWindow(dir, { timelineRange: [1, 2], sourceRef: 'assets/a.mp4', sourceRange: [0, 1] }), (e) => e.code === 'invalid-args' && e.exitCode === 2);
  await assert.rejects(() => readWindow(dir, { timelineRange: [2, 1] }), (e) => e.code === 'invalid-range' && e.exitCode === 2);
});

test('readWindow: source axis, captions on source timeline, uses summary and no-picture/no-audio gaps', async (t) => {
  const film = filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [
    { id: 'door', src: 'assets/take.mp4', at: 8, time: [10, 14], speed: 2 },
  ] }] });
  const VTT_SRC = `WEBVTT

1
00:00:11.000 --> 00:00:12.000
one

2
00:00:12.000 --> 00:00:13.000
two

3
00:00:13.000 --> 00:00:14.000
three

4
00:00:14.000 --> 00:00:15.000
four
`;
  const dir = await project(t, { 'film.html': film, 'assets/take.vtt': VTT_SRC });
  const win = await readWindow(dir, { sourceRef: 'assets/take.mp4', sourceRange: [12, 16], neighborCues: 0 });
  assert.equal(win.axis, 'source');
  assert.deepEqual(win.uses.intersections.map((r) => [r.clipId, r.timeline]), [['door', [9, 10]]]);
  assert.equal(win.frames.length, 1);
  assert.equal(win.frames[0].time, 9);
  assert.equal(win.frames[0].sourceTime, 12);
  const cap = win.captions.find((c) => c.timeline === 'source');
  assert.equal(cap.file, 'assets/take.vtt');
  assert.deepEqual(cap.cues.map((q) => q.text), ['two', 'three', 'four']);
  assert.equal(win.audio.find((a) => a.kind !== 'mix').kind, 'source-track');
  const silent = await readWindow(dir, { sourceRef: 'assets/take.mp4', sourceRange: [14, 18] });
  assert.deepEqual(silent.frames, []);
  assert.ok(silent.gaps.some((g) => g.code === 'no-picture'));
  assert.ok(silent.gaps.some((g) => g.code === 'no-audio'));
});

test('target isolation: candidate reads its own snapshot and never main', async (t) => {
  const dir = await project(t, {
    'film.html': filmHtml(DOOR),
    '.film/auto-edit/tasks/t1/trials/tr1/c1/candidate.json': JSON.stringify({ id: 'c1' }),
    '.film/auto-edit/tasks/t1/trials/tr1/c1/film.html': filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [{ id: 'door', src: 'assets/take.mp4', at: 8, time: [10, 12], speed: 2 }] }] }),
  });
  const main = await uses(dir, { sourceRef: 'assets/take.mp4', sourceRange: [10, 14] });
  const cand = await uses(dir, { sourceRef: 'assets/take.mp4', sourceRange: [10, 14], target: 'candidate:c1', taskId: 't1' });
  assert.deepEqual(main.intersections[0].source, [10, 14]);
  assert.deepEqual(cand.intersections[0].source, [10, 12]);
  assert.deepEqual(cand.intersections[0].timeline, [8, 9]);
  assert.deepEqual(cand.target, { kind: 'candidate', id: 'c1', taskId: 't1' });
  const snap = await readSnapshot(dir, { target: 'candidate:c1', taskId: 't1' });
  assert.deepEqual(snap.target, { kind: 'candidate', id: 'c1' });
  assert.equal(snap.filmHash, filmHashOf(readFileSync(join(dir, '.film/auto-edit/tasks/t1/trials/tr1/c1/film.html'), 'utf8')));
  await assert.rejects(() => readSnapshot(dir, { target: 'candidate:nope' }), (e) => e.code === 'target-missing' && e.exitCode === 2);
  await assert.rejects(() => readSnapshot(dir, { target: 'artifact:nope' }), (e) => e.code === 'target-missing' && e.exitCode === 2);
});
test('evidenceList reads stored records by sha without cards index and distinguishes statuses', async (t) => {
  const sha = sha256Hex('video-bytes');
  const set = (records, duration = 10) => JSON.stringify({ schema: 'evidence/0', source: { sha256: sha, duration }, version: 1, records });
  const dir = await project(t, {
    'film.html': filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [{ id: 'a', src: 'assets/a.mp4', at: 0, time: [0, 2] }] }] }),
    '.film/assets.json': JSON.stringify({ version: 1, assets: [{ id: 'a1', path: 'assets/a.mp4', sha256: sha, role: 'footage', duration: 10 }] }),
    [` .film/analysis/${sha}/shots/k1.v1.json`.trim()]: set([
      { evidenceId: 'ev_old', cap: 'shots', target: { type: 'range', t0: 0, t1: 2 }, confidence: 'exact', method: { id: 'shots', version: 1 }, m: { shots: 1 } },
    ]),
    [` .film/analysis/${sha}/shots/k1.v2.json`.trim()]: set([
      { evidenceId: 'ev_new', cap: 'shots', target: { type: 'range', t0: 0, t1: 2 }, confidence: 'estimated', method: { id: 'shots', version: 2 }, m: { shots: 1 } },
      { evidenceId: 'ev_mix', cap: 'audio.loudness', target: { type: 'file' }, confidence: 'model', method: { id: 'loudness', version: 1 }, m: { lufs: -20 }, warnings: ['conflict:peak'] },
      { evidenceId: 'ev_unsup', cap: 'speech.vad', target: { type: 'file' }, confidence: 'unsupported', method: { id: 'vad', version: 1 } },
    ], 10),
    [` .film/analysis/${sha}/range.boundary/r1.v1.json`.trim()]: set([
      { evidenceId: 'ev_stale', cap: 'range.boundary', target: { type: 'range', t0: 0, t1: 2 }, confidence: 'exact', method: { id: 'range.boundary', version: 1 } },
    ], 20),
  });
  const all = await evidenceList(dir);
  assert.deepEqual(all.sources.map((s) => [s.path, s.index, s.status, s.records]), [['assets/a.mp4', 'missing', 'conflict', 4]]);
  const ids = all.items.map((i) => i.evidenceId);
  assert.ok(ids.includes('ev_new'));
  assert.ok(!ids.includes('ev_old'), 'newest version per key wins numerically');
  assert.equal(all.items.find((i) => i.evidenceId === 'ev_new').cap, 'shots');
  assert.equal(all.items.find((i) => i.evidenceId === 'ev_new').status, 'measured');
  assert.equal(all.items.find((i) => i.evidenceId === 'ev_mix').status, 'conflict');
  assert.equal(all.items.find((i) => i.evidenceId === 'ev_unsup').status, 'unsupported-environment');
  assert.equal(all.items.find((i) => i.evidenceId === 'ev_stale').status, 'stale');
  assert.equal(all.items.find((i) => i.evidenceId === 'ev_new').methodVersion, 2);
  const ranged = await evidenceList(dir, { range: [0.5, 1] });
  assert.ok(ranged.items.some((i) => i.evidenceId === 'ev_new'));
  assert.ok(!ranged.items.some((i) => i.evidenceId === 'ev_mix'));
  /* cards index present and source unmeasured */
  const dir2 = await project(t, {
    'film.html': filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [{ id: 'a', src: 'assets/a.mp4', at: 0, time: [0, 2] }] }] }),
    '.film/cards.json': JSON.stringify({ schema: 'cards-index/0', version: 1, media: { 'assets/a.mp4': { sha256: sha, duration: 10, state: 'done' } } }),
  });
  const un = await evidenceList(dir2);
  assert.deepEqual(un.sources.map((s) => [s.index, s.status]), [['ok', 'not-measured']]);
});

test('sample returns structure for stills and gaps for missing clips without crashing', async (t) => {
  const film = filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [
    { id: 'still', src: 'assets/pic.png', at: 0, time: [0, 4] },
  ] }] });
  const dir = await project(t, { 'film.html': film, 'assets/pic.png': 'png' });
  const out = await sample(dir, { target: 'main', times: [1, 5] });
  assert.equal(out.schema, 'openfilm.sample/1');
  assert.equal(out.stream, 'video');
  assert.deepEqual(out.requested.times, [1, 5]);
  const still = out.items.find((i) => i.requestedTime === 1);
  assert.equal(still.precision, 'still-file');
  assert.equal(still.output.path, 'assets/pic.png');
  assert.equal(still.actualTime, 1);
  assert.equal(still.sourceTime, null);
  const miss = out.items.find((i) => i.requestedTime === 5);
  assert.equal(miss.precision, 'unavailable');
  assert.equal(miss.output, null);
  assert.ok(out.gaps.some((g) => g.code === 'no-clip-at-time'));
  assert.ok(out.cache.dir.startsWith('.film/cache/auto-edit/'));
  await assert.rejects(() => sample(dir, { times: [-1] }), (e) => e.code === 'invalid-range' && e.exitCode === 2);
  await assert.rejects(() => sample(dir, {}), (e) => e.code === 'invalid-args' && e.exitCode === 2);
  await assert.rejects(() => sample(dir, { times: [1], stream: 'both' }), (e) => e.code === 'invalid-args' && e.exitCode === 2);
});

test('neighborCues rejects negative and non-integer values without clamping', async (t) => {
  const film = filmHtml({ stage: { w: 320, h: 180 }, tracks: [
    { clips: [{ id: 'a', src: 'assets/a.mp4', at: 0, time: [0, 2] }] },
    { clips: [], captions: { src: 'captions/film.vtt' } },
  ] });
  const dir = await project(t, { 'film.html': film, 'assets/a.mp4': 'a', 'captions/film.vtt': VTT });
  for (const bad of [-1, -0.5, 1.5, Number.NaN, '1']) {
    await assert.rejects(() => sources(dir, { timelineRange: [0, 1], neighborCues: bad }), (e) => e.code === 'invalid-args' && e.exitCode === 2 && e.where === 'neighborCues');
    await assert.rejects(() => readWindow(dir, { timelineRange: [0, 1], neighborCues: bad }), (e) => e.code === 'invalid-args' && e.exitCode === 2 && e.where === 'neighborCues');
  }
  const ok = await sources(dir, { timelineRange: [0, 1], neighborCues: 2 });
  assert.equal(ok.captions[0].neighborCues, 2);
});

test('sample audio reports range actualTime as null and labels the segment precision honestly', async (t) => {
  const film = filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [
    { id: 'a', src: 'assets/take.mp4', at: 1, time: [0, 4] },
  ] }] });
  const dir = await project(t, { 'film.html': film, 'assets/take.mp4': 'take' });

  /* Seed the cache entries directly so the assertions do not depend on ffmpeg being installed. */
  const pointFirst = await sample(dir, { stream: 'audio', times: [2] });
  const pointName = 'a2000-2250-a.m4a';
  await mkdir(join(dir, pointFirst.cache.dir), { recursive: true });
  await writeFile(join(dir, pointFirst.cache.dir, pointName), 'audio');
  const point = await sample(dir, { stream: 'audio', times: [2] });
  assert.equal(point.precision, 'source-audio-segment');
  const pointItem = point.items.find((i) => i.clipId === 'a');
  assert.equal(pointItem.requestedTime, 2);
  assert.equal(pointItem.actualTime, 2, 'point audio sample estimates the requested position, never the segment end');
  assert.deepEqual(pointItem.actualRange, [1, 1.25]);
  assert.equal(pointItem.precision, 'source-audio-segment');
  assert.equal(pointItem.output.cached, true);
  assert.match(pointItem.estimate, /estimated/);
  assert.ok(!point.items.some((i) => i.kind === 'mix'), 'no mix placeholder item is emitted');
  assert.equal(point.mixAvailable, false);
  assert.ok(point.gaps.some((g) => g.code === 'mix-unavailable' && g.stream === 'mix'));

  const rangeFirst = await sample(dir, { stream: 'audio', range: [2, 2.5] });
  const rangeName = 'a2000-2500-a.m4a';
  await mkdir(join(dir, rangeFirst.cache.dir), { recursive: true });
  await writeFile(join(dir, rangeFirst.cache.dir, rangeName), 'audio');
  const range = await sample(dir, { stream: 'audio', range: [2, 2.5] });
  assert.equal(range.precision, 'source-audio-segment');
  const rangeItem = range.items.find((i) => i.clipId === 'a');
  assert.equal(rangeItem.requestedTime, null);
  assert.deepEqual(rangeItem.requestedRange, [2, 2.5]);
  assert.deepEqual(rangeItem.actualRange, [1, 1.5]);
  assert.equal(rangeItem.actualTime, null, 'a range result has no single exact actualTime without decoded timestamps');
  assert.equal(rangeItem.precision, 'source-audio-segment');
  assert.match(rangeItem.estimate, /actualRange/);
});


test('T7 legacy projects: media.json and library aliases resolve with provenance and stable counts', async (t) => {
  const stage = { w: 320, h: 180 };
  const videos = Array.from({ length: 25 }, (_, i) => ({
    id: `v${String(i).padStart(2, '0')}`,
    src: `assets/video/v${String(i).padStart(2, '0')}.mp4`,
    at: i * 2,
    time: [0, 2],
  }));
  const voLib = Array.from({ length: 5 }, (_, i) => ({ id: `vo${i}`, src: `lib:vo-${i}.wav`, at: i * 3 }));
  const voMedia = Array.from({ length: 4 }, (_, j) => ({ id: `vo${5 + j}`, src: `assets/vo/legacy/vo${5 + j}.wav`, at: 15 + j * 4 }));
  const bgm = [{ id: 'bgm', src: 'assets/music/bed.mp3', at: 0 }];
  const film = filmHtml({ stage, tracks: [
    { clips: videos },
    { clips: [...voLib, ...voMedia] },
    { clips: bgm },
  ] });
  const cards = {
    schema: 'cards-index/0', version: 1,
    media: Object.fromEntries(videos.map((v) => [v.src, { sha256: sha256Hex(v.src), duration: 10, state: 'done' }])),
  };
  const mediaJson = {
    files: {
      'assets/music/bed.mp3': { duration: 30, sha256: sha256Hex('bed') },
      'assets/vo/legacy/vo5.wav': { duration: 4, sha256: sha256Hex('vo5') },
      'assets/vo/legacy/vo6.wav': { duration: 4, sha256: sha256Hex('vo6') },
      'assets/vo/legacy/vo7.wav': { duration: 4, sha256: sha256Hex('vo7') },
      'assets/vo/legacy/vo8.wav': { duration: 4, sha256: sha256Hex('vo8') },
    },
  };
  const library = {
    schema: 'openfilm.library/1',
    entries: Array.from({ length: 5 }, (_, i) => ({
      path: `assets/vo/vo${i}.wav`, source: `lib:vo-${i}.wav`, duration: 3, kind: 'audio', sha256: sha256Hex(`vo${i}`),
    })),
  };
  const dir = await project(t, {
    'film.html': film,
    '.film/cards.json': JSON.stringify(cards),
    '.film/media.json': JSON.stringify(mediaJson),
    'assets/library.json': JSON.stringify(library),
  });
  const snap = await readSnapshot(dir);
  assert.equal(snap.film.clipCount, 35);
  assert.equal(snap.film.clipCount, 25 + 9 + 1);
  assert.equal(snap.coverage.clips.total, snap.film.clipCount);
  assert.equal(snap.coverage.clips.resolved, 35);
  assert.equal(snap.coverage.clips.unresolved, 0);
  assert.equal(snap.tracks.reduce((n, tr) => n + tr.counts.clips, 0), snap.film.clipCount);
  assert.deepEqual(snap.tracks.map((tr) => tr.counts.clips), [25, 9, 1]);
  assert.equal(snap.tracks[0].stream, 'video');
  assert.equal(snap.tracks[1].stream, 'audio');
  assert.equal(snap.tracks[1].kind, 'sound');

  const clip = (id) => snap.film.clips.find((c) => c.id === id);
  const v0 = clip('v00');
  assert.equal(v0.resolved, true);
  assert.equal(v0.sourcePath, 'assets/video/v00.mp4');
  assert.equal(v0.provenance.duration, 'cards');
  const vo0 = clip('vo0');
  assert.equal(vo0.resolved, true);
  assert.equal(vo0.sourcePath, 'assets/vo/vo0.wav');
  assert.equal(vo0.provenance.duration, 'library-alias');
  assert.equal(vo0.stream, 'audio');
  assert.deepEqual(vo0.sourceRange, [0, 3]);
  const vo5 = clip('vo5');
  assert.equal(vo5.resolved, true);
  assert.equal(vo5.sourcePath, 'assets/vo/legacy/vo5.wav');
  assert.equal(vo5.provenance.duration, 'media');
  assert.equal(clip('bgm').provenance.duration, 'media');
  assert.deepEqual(clip('bgm').sourceRange, [0, 30]);

  const audioTrack = snap.tracks[1];
  assert.equal(audioTrack.clips.length, 9);
  for (const c of audioTrack.clips) {
    assert.equal(typeof c.muted, 'boolean');
    assert.equal(typeof c.audible, 'boolean');
    assert.equal(c.stream, 'audio');
    assert.equal(c.resolved, true);
  }
});

test('T7 unresolved clips keep attempted paths, reject escapes, stay deduplicated, and summarize warnings', async (t) => {
  const stage = { w: 320, h: 180 };
  const film = filmHtml({ stage, tracks: [
    { clips: [
      { id: 'amb', src: 'alias:amb.mp4', at: 0 },
      { id: 'escape', src: '../outside.mp4', at: 0 },
      { id: 'external', src: 'https://example.com/a.mp4', at: 0 },
      { id: 'outside', src: 'C:/outside/a.mp4', at: 0 },
      { id: 'missing', src: 'assets/none/x.mp3', at: 0 },
      { id: 'dup2', src: 'assets/none/dup.mp3', at: 0 },
    ] },
  ] });
  const library = {
    schema: 'openfilm.library/1',
    entries: [
      { path: 'assets/a.mp4', source: 'alias:amb.mp4', duration: 5, kind: 'video' },
      { path: 'assets/b.mp4', source: 'alias:amb.mp4', duration: 5, kind: 'video' },
    ],
  };
  const dir = await project(t, { 'film.html': film, 'assets/library.json': JSON.stringify(library) });
  const snap = await readSnapshot(dir);
  const byId = new Map(snap.film.unresolved.map((u) => [u.clipId, u]));
  assert.equal(byId.get('amb').reason, 'ambiguous-path');
  assert.equal(byId.get('escape').reason, 'invalid-path');
  assert.equal(byId.get('external').reason, 'external-path');
  assert.equal(byId.get('outside').reason, 'path-outside-project');
  assert.equal(byId.get('missing').reason, 'unresolved-path');
  assert.ok(byId.get('missing').attempted.includes('assets/none/x.mp3'));
  const keys = snap.film.unresolved.map((u) => [u.clipId, u.path, u.reason].join('|'));
  assert.equal(new Set(keys).size, keys.length, 'unresolved detail is unique by clipId, path and reason');
  assert.equal(snap.film.unresolved.filter((u) => u.reason === 'unresolved-path').length, 2);
  assert.equal(snap.film.clipCount, snap.film.clips.length);
  assert.equal(snap.film.clipCount, snap.coverage.clips.total);
  assert.equal(snap.film.clipCount, snap.coverage.clips.resolved + snap.coverage.clips.unresolved);
  assert.equal(snap.tracks.reduce((n, tr) => n + tr.counts.clips, 0), snap.film.clipCount);
  assert.equal(snap.tracks[0].counts.unresolved, snap.film.unresolved.length);
  assert.equal(snap.film.unresolved[0].resolved, false);
  const missingRow = snap.tracks[0].clips.find((c) => c.id === 'missing');
  assert.equal(missingRow.resolved, false);
  assert.equal(missingRow.stream, 'audio');
  assert.equal(snap.warnings.filter((w) => w.code === 'clip-unresolved').length, 1);
  const warning = snap.warnings.find((w) => w.code === 'clip-unresolved');
  assert.equal(warning.count, snap.film.unresolved.length);
  assert.equal(warning.reasons['ambiguous-path'], 1);
});

test('T7 resolution does not guess by basename; ffprobe is injectable and failures stay unresolved', async (t) => {
  const stage = { w: 320, h: 180 };
  const film = filmHtml({ stage, tracks: [{ clips: [
    { id: 'b', src: 'assets/b/vo.mp3', at: 0 },
    { id: 'bare', src: 'vo.mp3', at: 0 },
  ] }] });
  const mediaJson = { files: {
    'assets/a/vo.mp3': { duration: 3, sha256: sha256Hex('a') },
    'assets/b/vo.mp3': { duration: 8, sha256: sha256Hex('b') },
  } };
  const dir = await project(t, { 'film.html': film, '.film/media.json': JSON.stringify(mediaJson) });
  const snap = await readSnapshot(dir);
  const b = snap.film.clips.find((c) => c.id === 'b');
  assert.equal(b.sourcePath, 'assets/b/vo.mp3');
  assert.equal(b.provenance.duration, 'media');
  assert.deepEqual(b.sourceRange, [0, 8]);
  assert.equal(snap.film.unresolved.find((u) => u.clipId === 'bare').reason, 'unresolved-path');

  const rawFilm = filmHtml({ stage, tracks: [{ clips: [{ id: 'probe', src: 'assets/raw/voice.wav', at: 0 }] }] });
  const rawDir = await project(t, { 'film.html': rawFilm, 'assets/raw/voice.wav': 'wav-bytes' });
  let seenMeta = null;
  let seenArgs = null;
  const okRunner = (args, meta) => {
    seenArgs = args;
    seenMeta = meta;
    return { status: 0, stdout: JSON.stringify({ format: { duration: '7.5' }, streams: [{ codec_type: 'audio' }] }) };
  };
  const probed = await readSnapshot(rawDir, { probeRunner: okRunner });
  assert.equal(seenMeta.command, 'ffprobe');
  assert.ok(seenArgs.includes('-show_entries'));
  const p = probed.film.clips.find((c) => c.id === 'probe');
  assert.equal(p.resolved, true);
  assert.equal(p.provenance.duration, 'ffprobe');
  assert.deepEqual(p.sourceRange, [0, 7.5]);

  const failed = await readSnapshot(rawDir, { probeRunner: () => ({ status: 1, stderr: 'probe exploded' }) });
  const failedRow = failed.film.clips.find((c) => c.id === 'probe');
  assert.equal(failedRow.resolved, false);
  const u = failed.film.unresolved.find((item) => item.clipId === 'probe');
  assert.equal(u.reason, 'ffprobe-error');
  assert.equal(failed.coverage.clips.resolved, 0);
  assert.equal(failed.coverage.clips.unresolved, 1);
  assert.equal(failed.coverage.clips.total, 1);
});

test('T8 video sample decodes once, reads showinfo pts, maps speed, caches with sha and keeps aliases', async (t) => {
  const stage = { w: 320, h: 180 };
  const film = filmHtml({ stage, tracks: [{ clips: [{ id: 'take', src: 'assets/take.mp4', at: 5, time: [2, 6], speed: 2 }] }] });
  const cards = { schema: 'cards-index/0', version: 1, media: { 'assets/take.mp4': { duration: 10, fps: 25, state: 'done', sha256: sha256Hex('take') } } };
  const dir = await project(t, { 'film.html': film, 'assets/take.mp4': 'video-bytes', '.film/cards.json': JSON.stringify(cards) });
  const calls = [];
  const runner = (args, meta) => {
    calls.push({ args, meta });
    const tmp = args[args.length - 1];
    writeFileSync(tmp, 'PNG-BYTES');
    return {
      status: 0,
      stderr: '[Parsed_showinfo_0 @ 0x1] n: 0 pts: 3504 pts_time:3.504\n[Parsed_showinfo_0 @ 0x1] config in time_base: 1/1000, codec: h264\n',
    };
  };
  const out = await sample(dir, { target: 'main', times: [5.5], ffmpegRunner: runner });
  assert.equal(calls.length, 1, 'one ffmpeg decode per requested frame');
  const call = calls[0];
  assert.equal(call.meta.command, 'ffmpeg');
  assert.ok(call.args.includes('-hide_banner'));
  assert.ok(call.args.includes('-nostats'));
  assert.equal(call.args[call.args.indexOf('-frames:v') + 1], '1');
  assert.ok(call.args.includes('-vf'));
  assert.match(call.args[call.args.indexOf('-vf') + 1], /showinfo/);
  assert.equal(call.args[call.args.indexOf('-f') + 1], 'image2');
  const item = out.items.find((i) => i.clipId === 'take');
  assert.equal(item.decodedPts, 3.504);
  assert.equal(item.precision, 'decoded-pts');
  assert.equal(item.timeBase, '1/1000');
  assert.equal(item.seekMethod, 'input-seek');
  assert.equal(item.requestedTimelineTime, 5.5);
  assert.equal(item.sourceTargetTime, 3);
  assert.equal(item.actualTimelineTime, 5.752);
  assert.equal(item.requestedTime, item.requestedTimelineTime);
  assert.equal(item.actualTime, item.actualTimelineTime);
  assert.equal(item.output.kind, 'png');
  assert.equal(item.output.cached, false);
  assert.equal(item.output.sha256, sha256Hex('PNG-BYTES'));
  assert.equal(out.overall, 'exact');
  assert.equal(out.precision, 'pts');
  assert.deepEqual(out.gaps, []);

  const again = await sample(dir, { target: 'main', times: [5.5], ffmpegRunner: runner });
  assert.equal(calls.length, 1, 'second call serves the verified cache');
  const cached = again.items.find((i) => i.clipId === 'take');
  assert.equal(cached.output.cached, true);
  assert.equal(cached.decodedPts, 3.504);
  assert.equal(cached.precision, 'decoded-pts');
  assert.equal(cached.output.sha256, sha256Hex('PNG-BYTES'));

  const scaled = await sample(dir, { target: 'main', times: [5.5], width: 160, ffmpegRunner: runner });
  const scaledCall = calls[calls.length - 1];
  assert.equal(scaledCall.args[scaledCall.args.indexOf('-vf') + 1], 'showinfo,scale=160:-2');
  assert.equal(scaled.items[0].precision, 'decoded-pts');
});

test('T8 video sample without showinfo pts never claims decoded-pts (fps frame-estimate, then seek-estimate)', async (t) => {
  const stage = { w: 320, h: 180 };
  const film = filmHtml({ stage, tracks: [{ clips: [{ id: 'take', src: 'assets/take.mp4', at: 5, time: [2, 6], speed: 2 }] }] });
  const makeRunner = () => (args) => {
    writeFileSync(args[args.length - 1], 'PNG-BYTES');
    return { status: 0, stderr: 'no frame info here\n' };
  };
  const withFps = await project(t, {
    'film.html': film,
    'assets/take.mp4': 'video-bytes',
    '.film/cards.json': JSON.stringify({ schema: 'cards-index/0', version: 1, media: { 'assets/take.mp4': { duration: 10, fps: 25, state: 'done' } } }),
  });
  const frame = await sample(withFps, { times: [5.5], ffmpegRunner: makeRunner() });
  const fItem = frame.items.find((i) => i.clipId === 'take');
  assert.equal(fItem.decodedPts, null);
  assert.equal(fItem.precision, 'frame-estimate');
  assert.deepEqual(fItem.estimate, { fps: 25, errorBound: 0.04 });
  assert.notEqual(fItem.precision, 'decoded-pts');
  assert.equal(frame.overall, 'partial');
  assert.equal(frame.precision, 'frame-estimate');

  const noFps = await project(t, {
    'film.html': film,
    'assets/take.mp4': 'video-bytes',
    '.film/cards.json': JSON.stringify({ schema: 'cards-index/0', version: 1, media: { 'assets/take.mp4': { duration: 10, state: 'done' } } }),
  });
  const seek = await sample(noFps, { times: [5.5], ffmpegRunner: makeRunner() });
  const sItem = seek.items.find((i) => i.clipId === 'take');
  assert.equal(sItem.decodedPts, null);
  assert.equal(sItem.precision, 'seek-estimate');
  assert.deepEqual(sItem.estimate, { sourceTargetTime: 3 });
  assert.equal(seek.overall, 'partial');
  assert.equal(seek.precision, 'seek-estimate');

  const broken = await sample(noFps, { times: [5.6], ffmpegRunner: () => ({ status: 1, stderr: 'decode failed' }) });
  assert.ok(broken.gaps.some((g) => g.code === 'sampler-failed'));
  assert.equal(broken.items[0].precision, 'unavailable');
  assert.equal(broken.items[0].output, null);
  assert.equal(broken.overall, 'unavailable');
});

test('T8 audio sample filters muted and disabled clips, reports skipped, mix gap and optional mix item', async (t) => {
  const stage = { w: 320, h: 180 };
  const film = filmHtml({ stage, tracks: [
    { clips: [{ id: 'a', src: 'assets/take.mp4', at: 0, time: [0, 4] }] },
    { clips: [
      { id: 'vo', src: 'assets/vo.mp3', at: 0, time: [0, 4] },
      { id: 'mutevol', src: 'assets/m1.mp3', at: 0, time: [0, 4], volume: 0 },
      { id: 'dev', src: 'assets/dev.mp3', at: 0, time: [0, 4], disabled: true },
    ] },
    { muted: true, clips: [{ id: 'tm', src: 'assets/m2.mp3', at: 0, time: [0, 4] }] },
    { hidden: true, clips: [{ id: 'th', src: 'assets/m3.mp3', at: 0, time: [0, 4] }] },
    { clips: [{ id: 'still', src: 'assets/pic.png', at: 0, time: [0, 4] }] },
  ] });
  const media = {};
  for (const name of ['take.mp4', 'vo.mp3', 'm1.mp3', 'm2.mp3', 'm3.mp3', 'dev.mp3']) {
    media[`assets/${name}`] = { duration: 4, state: 'done' };
  }
  const files = {
    'film.html': film,
    'assets/take.mp4': 'a', 'assets/vo.mp3': 'vo', 'assets/m1.mp3': 'm1', 'assets/m2.mp3': 'm2',
    'assets/m3.mp3': 'm3', 'assets/dev.mp3': 'dev', 'assets/pic.png': 'png', 'assets/mix.m4a': 'MIXDATA',
    '.film/cards.json': JSON.stringify({ schema: 'cards-index/0', version: 1, media }),
  };
  const dir = await project(t, files);
  const audioRunner = (args) => {
    const tmp = args[args.length - 1];
    writeFileSync(tmp, `AUDIO:${args[args.indexOf('-i') + 1]}`);
    return { status: 0, stderr: '' };
  };
  const out = await sample(dir, { stream: 'audio', times: [1], ffmpegRunner: audioRunner });
  assert.deepEqual(out.items.map((i) => i.clipId).sort(), ['a', 'vo']);
  assert.deepEqual(out.skipped, { muted: 3, disabled: 2 });
  assert.equal(out.mixAvailable, false);
  assert.ok(!out.items.some((i) => i.kind === 'mix'));
  const mixGap = out.gaps.find((g) => g.code === 'mix-unavailable');
  assert.ok(mixGap);
  assert.equal(mixGap.stream, 'mix');
  assert.equal(out.precision, 'source-audio-segment');
  assert.equal(out.overall, 'partial');
  const vo = out.items.find((i) => i.clipId === 'vo');
  assert.equal(vo.muted, false);
  assert.equal(vo.audible, true);
  assert.match(vo.output.sha256, /^[0-9a-f]{64}$/);
  const saved = readFileSync(join(dir, vo.output.path));
  assert.equal(vo.output.sha256, sha256Hex(saved));
  assert.equal(vo.requestedTimelineTime, 1);
  assert.equal(vo.requestedTime, 1);

  const included = await sample(dir, { stream: 'audio', times: [1], includeMuted: true, ffmpegRunner: audioRunner });
  assert.deepEqual(included.items.map((i) => i.clipId).sort(), ['a', 'mutevol', 'th', 'tm', 'vo']);
  assert.deepEqual(included.skipped, { muted: 0, disabled: 2 });
  const byId = (id) => included.items.find((i) => i.clipId === id);
  assert.equal(byId('mutevol').muted, true);
  assert.equal(byId('mutevol').audible, false);
  assert.equal(byId('mutevol').reason, 'muted');
  assert.equal(byId('tm').reason, 'track-muted');
  assert.equal(byId('tm').muted, true);
  assert.equal(byId('th').reason, 'track-hidden');
  assert.equal(byId('th').audible, false);

  const mixed = await sample(dir, {
    stream: 'audio', times: [1], ffmpegRunner: audioRunner,
    mixRenderer: () => ({ ok: true, path: 'assets/mix.m4a', actualTime: 1, precision: 'mix-render' }),
  });
  assert.equal(mixed.mixAvailable, true);
  assert.ok(!mixed.gaps.some((g) => g.code === 'mix-unavailable'));
  const mixItem = mixed.items.find((i) => i.kind === 'mix');
  assert.ok(mixItem);
  assert.equal(mixItem.output.sha256, sha256Hex('MIXDATA'));
  assert.equal(mixItem.output.kind, 'mix');
  assert.equal(mixItem.actualTimelineTime, 1);
});

test('caption tracks pointing outside the project warn and never read external files', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'af-obs-cap-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dir = join(base, 'project');
  await mkdir(join(dir, 'assets'), { recursive: true });
  await writeFile(join(base, 'secret.vtt'), VTT);
  await writeFile(join(dir, 'assets/take.mp4'), 'take');
  const html = filmHtml({
    stage: { w: 320, h: 180 },
    tracks: [
      { clips: [{ id: 'door', src: 'assets/take.mp4', at: 0, time: [0, 4] }] },
      { clips: [], captions: { src: 'captions/zh.vtt' } },
    ],
  }).replace('captions/zh.vtt', '..%2Fsecret.vtt');
  await writeFile(join(dir, 'film.html'), html);
  const found = findSubtitles(dir, null);
  assert.ok(found.warnings.some((w) => w.includes('outside the project')), JSON.stringify(found.warnings));
  const item = found.items.find((i) => i.kind === 'bound');
  assert.ok(item);
  assert.equal(item.exists, false);
  assert.equal(item.cueCount, 0);
  assert.deepEqual(item.sample, []);
  assert.equal(found.items.some((i) => i.cueCount > 0), false, 'external caption cues must not be read');
  const snap = await readSnapshot(dir, {});
  assert.equal(snap.film.status, 'ok');
  const listed = await sources(dir, { timelineRange: [0, 2] });
  assert.equal(JSON.stringify(listed).includes('one'), false, 'caption text from outside the project must not leak');
});
