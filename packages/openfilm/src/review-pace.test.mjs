import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFilmFile } from './film-doc.mjs';
import { lookWarnings } from './look-json.mjs';
import {
  primaryPictureTrack, cutsOfDoc, shotQuantiles, cutsPerMinute, paceCurve, curveDistance,
  referenceCutsFromShots, tempoBaseline, mapBeats, beatAlignment, quantile, shotLengths, beatAlignment as align,
} from './review-pace.mjs';

const FILM = [
  '<meta name="viewport" content="width=1920, height=1080">',
  '<section>',
  '  <video id="ov" src="ov.mp4#t=0,1" at="3"></video>',
  '</section>',
  '<section hidden>',
  '  <video id="hid" src="hid.mp4#t=0,10"></video>',
  '</section>',
  '<section>',
  '  <video id="a" src="a.mp4#t=0,2" at="0"></video>',
  '  <video id="b" src="b.mp4#t=0,2" at="2" overrides=\'[{"fade":[1,0]}]\'></video>',
  '  <video id="c" src="c.mp4#t=0,2" at="4"></video>',
  '  <video id="d" src="d.mp4#t=0,2" at="6" overrides=\'[{"fade":[0,1]}]\'></video>',
  '  <img id="e" src="e.png#t=0,2" at="8">',
  '</section>',
].join('\n');

async function paceFixture() {
  const root = await mkdtemp(join(tmpdir(), 'of-pace-'));
  const { doc, problems } = readFilmFile(FILM);
  assert.equal(problems.length, 0);
  const found = await lookWarnings({ project: root, doc, assets: [] });
  return { doc, ...found };
}

test('primary picture track ignores overlay and hidden tracks and picks the largest unhidden coverage', async () => {
  const { doc, clips, duration } = await paceFixture();
  const primary = primaryPictureTrack(doc, { clips, duration });
  assert.equal(primary.track, 2, 'overlay covers 1s, hidden is excluded, main covers 10s');
  assert.equal(primary.coverage, 10);
});

test('cuts come only from primary picture track, inside the film, with fade boundaries soft', async () => {
  const { doc, clips, duration } = await paceFixture();
  const { cuts, primaryTrack, duration: d } = cutsOfDoc(doc, { clips, duration });
  assert.equal(primaryTrack, 2);
  assert.equal(d, 10);
  assert.deepEqual(cuts.map((c) => c.t), [2, 4, 6, 8]);
  assert.deepEqual(cuts.map((c) => c.soft), [true, false, false, true]);
  assert.ok(!cuts.some((c) => c.t === 3), 'overlay boundary is not a cut');
  assert.ok(!cuts.some((c) => c.t === 0 || c.t === 10), 'film start and end are not cuts');
});

test('shot lengths, quantiles, cuts per minute and normalized 10-window curve', async () => {
  const { doc, clips, duration } = await paceFixture();
  const { cuts } = cutsOfDoc(doc, { clips, duration });
  assert.deepEqual(shotLengths(cuts, 10), [2, 2, 2, 2, 2]);
  const q = shotQuantiles(cuts, 10);
  assert.deepEqual([q.p25, q.p50, q.p75], [2, 2, 2]);
  assert.equal(cutsPerMinute(cuts, 10), 24);
  const curve = paceCurve(cuts, 10);
  assert.deepEqual(curve, [0, 0, 0.25, 0, 0.25, 0, 0.25, 0, 0.25, 0]);
  assert.equal(curveDistance(curve, curve), 0);
  const shifted = paceCurve([{ t: 1, soft: false, clipIds: [] }, { t: 3, soft: false, clipIds: [] }, { t: 5, soft: false, clipIds: [] }, { t: 7, soft: false, clipIds: [] }], 10);
  assert.ok(Math.abs(curveDistance(curve, shifted) - 1) < 1e-9, 'disjoint windows: L1/2 = 1');
  assert.deepEqual(paceCurve([], 10), [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(quantile([5], 0.25), 5);
});

test('reference cuts from shots drop flash transitions and are always estimated', () => {
  const r = referenceCutsFromShots({
    confidence: 'exact',
    cuts: [{ t: 1, kind: 'cut' }, { t: 2, kind: 'flash' }, { t: 3.5, kind: 'cut' }, { t: 12, kind: 'cut' }],
  }, 10);
  assert.equal(r.confidence, 'estimated');
  assert.equal(r.cutsFrom, 'probe:shots');
  assert.deepEqual(r.cuts.map((c) => c.t), [1, 3.5]);
  assert.deepEqual(r.cuts.map((c) => c.soft), [false, false]);
});

test('beat baselines: 120 BPM 0.28, 170 BPM ~0.397 for full; half doubles', () => {
  const b120 = tempoBaseline(120, 1);
  assert.ok(Math.abs(b120.chanceFull - 0.28) < 1e-9);
  assert.ok(Math.abs(b120.chanceHalf - 0.56) < 1e-9);
  assert.equal(b120.target, 0.6);
  const b170 = tempoBaseline(170, 1);
  assert.ok(Math.abs(b170.chanceFull - 0.3966667) < 1e-5);
  assert.ok(Math.abs(b170.target - (0.3966667 + 0.25)) < 1e-5);
  assert.ok(Math.abs(b170.chanceHalf - 2 * b170.chanceFull) < 1e-9);
});

test('mapBeats maps source beats through trim, at and speed and ignores beats outside the clip', () => {
  const beats = [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4];
  const mapped = mapBeats({ beats, from: 1, to: 3, at: 5, speed: 2, bpm: 120 });
  assert.deepEqual(mapped, [5, 5.25, 5.5, 5.75]);
  const half = mapBeats({ beats: [0, 0.5, 1], from: 0, to: 2, at: 0, speed: 1, bpm: 120, half: true });
  assert.deepEqual(half, [0, 0.25, 0.5, 0.75, 1, 1.25]);
});

test('beat alignment counts only cuts inside music clips; speed and half grid handled', () => {
  const cuts = [1, 2, 3].map((t) => ({ t, soft: false, clipIds: [] }));
  const music = [{ at: 0, length: 4, from: 0, to: 8, speed: 2, bpm: 120, beats: Array.from({ length: 16 }, (_, i) => i * 0.5), confidence: 'estimated' }];
  const a = beatAlignment(cuts, music);
  assert.equal(a.counted, 3, 'cut at 3 lies inside 4s music clip; nothing else excluded');
  assert.equal(a.full, 1);
  assert.ok(Math.abs(a.chance - 0.56) < 1e-9, 'film beat period 0.25s at 2x');
  // Outside music range is excluded: music at 0..2s, cuts at 1 and 7
  const b = beatAlignment([{ t: 1, soft: false, clipIds: [] }, { t: 7, soft: false, clipIds: [] }], [{ at: 0, length: 2, from: 0, to: 2, speed: 1, bpm: 120, beats: [0, 0.5, 1, 1.5, 2], confidence: 'estimated' }]);
  assert.equal(b.counted, 1);
  assert.equal(b.full, 1);
});

test('half-beat metric and hypothesis confidence', () => {
  const cuts = [{ t: 0.25, soft: false, clipIds: [] }, { t: 0.75, soft: false, clipIds: [] }];
  const music = [{ at: 0, length: 2, from: 0, to: 2, speed: 1, bpm: 120, beats: [0, 0.5, 1, 1.5], confidence: 'hypothesis' }];
  const a = align(cuts, music);
  assert.equal(a.full, 0);
  assert.equal(a.half, 1);
  assert.equal(a.confidence, 'hypothesis');
  assert.equal(a.target, 0.6);
});

test('ambiguous tempo reports both octaves', () => {
  const cuts = [{ t: 1, soft: false, clipIds: [] }];
  const music = [{ at: 0, length: 4, from: 0, to: 4, speed: 1, bpm: 120, beats: [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5], ambiguousBpm: [120, 240], confidence: 'estimated' }];
  const a = beatAlignment(cuts, music);
  assert.equal(a.octaves.length, 2);
  assert.deepEqual(a.octaves.map((o) => o.bpm), [120, 240]);
  for (const o of a.octaves) assert.ok(o.full === 0 || o.full === 1);
});
