import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
  assert.equal(miss.precision, 'none');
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
  assert.equal(point.items.find((i) => i.kind === 'mix').actualTime, null);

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
