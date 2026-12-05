// The audio map is a projection of audio evidence: boundaries are the union of
// the ranges each capability measured, labels hang off the base segments, and a
// range query returns the original segments so boundaries stay reversible.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAudioMap, joinAudioVisual, parseAudioMap, queryAudioMap, segmentAt } from '../src/audio-map.mjs';

const SHA = 'a'.repeat(64);
const source = { sha256: SHA, duration: 12 };

function records() {
  return [
    {
      evidenceId: 'src:silence:h',
      cap: 'silence',
      confidence: 'exact',
      m: { segments: [{ t0: 5, t1: 6 }], ratio: 0.083 },
    },
    {
      evidenceId: 'src:music_activity:h',
      cap: 'music_activity',
      confidence: 'estimated',
      m: {
        runs: [
          { t0: 0, t1: 5, value: 1, label: 'music' },
          { t0: 5, t1: 6, value: 0, label: 'silence-or-noise' },
          { t0: 6, t1: 10, value: 1, label: 'music' },
          { t0: 10, t1: 12, value: 0, label: 'silence-or-noise' },
        ],
      },
    },
    {
      evidenceId: 'src:vad:h',
      cap: 'vad',
      confidence: 'estimated',
      m: { segments: [{ t0: 2, t1: 4 }], ratio: 0.167 },
    },
    {
      evidenceId: 'src:sections:h',
      cap: 'sections',
      confidence: 'estimated',
      m: { boundaries: [4, 8], segments: [{ t0: 0, t1: 4 }, { t0: 4, t1: 8 }, { t0: 8, t1: 12 }] },
    },
    {
      evidenceId: 'src:chords:h',
      cap: 'chords',
      confidence: 'estimated',
      m: {
        segments: [
          { t0: 0, t1: 4, root: 'C', quality: 'major', score: 0.9 },
          { t0: 4, t1: 8, root: null, quality: 'none', score: 0 },
          { t0: 8, t1: 12, root: 'A', quality: 'minor', score: 0.8 },
        ],
      },
    },
    {
      evidenceId: 'src:onset:h',
      cap: 'onset',
      confidence: 'exact',
      m: { times: [1, 3, 9], count: 3, densityPerMin: 15 },
    },
    {
      evidenceId: 'src:beatGrid:h',
      cap: 'beatGrid',
      confidence: 'estimated',
      m: { bpm: 120, beats: [0, 0.5, 1, 1.5], phase: 0 },
    },
  ];
}

test('segments are the union of measured boundaries with labels on each base segment', () => {
  const map = buildAudioMap({ source, records: records() });
  assert.equal(map.schema, 'audio-map/0');
  assert.deepEqual(map.source, { sha256: SHA, duration: 12 });
  assert.deepEqual(
    map.segments.map((segment) => [segment.t0, segment.t1]),
    [[0, 2], [2, 4], [4, 5], [5, 6], [6, 8], [8, 10], [10, 12]],
  );

  const first = map.segments[0];
  assert.deepEqual(first.labels, { music: 1, 'chord:C:major': 1 });
  assert.deepEqual(first.evidenceIds, ['src:music_activity:h', 'src:chords:h']);

  const speech = map.segments[1];
  assert.deepEqual(speech.labels, { music: 1, speech: 1, 'chord:C:major': 1 });
  assert.ok(speech.evidenceIds.includes('src:vad:h'));

  const silent = map.segments[3];
  assert.deepEqual(silent.labels, { silence: 1 }, 'silence cannot coexist with audible labels');
  assert.deepEqual(silent.evidenceIds, ['src:silence:h']);

  assert.deepEqual(map.segments[4].labels, { music: 1 }, 'a "none" chord produces no label');
  assert.deepEqual(map.segments[5].labels, { music: 1, 'chord:A:minor': 1 });
  assert.deepEqual(map.segments[6].labels, { 'chord:A:minor': 1 });

  assert.equal(parseAudioMap(map).segments.length, 7, 'the output matches the frozen schema');
});

test('items carry onsets as events and the beat grid as beats', () => {
  const map = buildAudioMap({ source, records: records() });
  const events = map.items.filter((item) => item.kind === 'event');
  assert.deepEqual(events.map((item) => item.t0), [1, 3, 9]);
  const beats = map.items.filter((item) => item.kind === 'beat');
  assert.deepEqual(beats.map((item) => item.value), [0, 1, 2, 3]);
  assert.deepEqual(map.items, [...map.items].sort((a, b) => a.t0 - b.t0), 'items are ordered by time');
});

test('confidence projects each capability and coverage lists what did not run', () => {
  const map = buildAudioMap({ source, records: records() });
  assert.equal(map.confidence.silence, 'exact');
  assert.equal(map.confidence.vad, 'estimated');
  assert.deepEqual(map.coverage.ran, ['silence', 'music_activity', 'vad', 'sections', 'chords', 'onset', 'beatGrid']);
  assert.deepEqual(map.coverage.skipped, ['loudness']);
});

test('a map without evidence is one unlabeled segment, not an error', () => {
  const map = buildAudioMap({ source, records: [] });
  assert.deepEqual(map.segments, [{ t0: 0, t1: 12, labels: {}, evidenceIds: [] }]);
  assert.deepEqual(map.items, []);
  assert.deepEqual(map.coverage.ran, []);
  assert.ok(map.coverage.skipped.includes('vad'));
});

test('range queries return the original segments, so boundaries stay reversible', () => {
  const map = buildAudioMap({ source, records: records() });
  const hit = queryAudioMap(map, 3.5, 5.5);
  assert.deepEqual(hit.segments.map((segment) => [segment.t0, segment.t1]), [[2, 4], [4, 5], [5, 6]]);
  assert.equal(hit.segments[0], map.segments[1], 'the same segment objects come back');
  assert.deepEqual(queryAudioMap(map, 20, 30), { segments: [], items: [] });
  assert.equal(segmentAt(map, 5.5)?.labels.silence, 1);
  assert.equal(segmentAt(map, 12), null, 'the end of the file is not inside a segment');
});

test('audio and visual ranges join on identity without merging cards', () => {
  const map = buildAudioMap({ source, records: records() });
  const visual = {
    sha256: SHA,
    ranges: [
      { t0: 2, t1: 4, label: 'close' },
      { t0: 0, t1: 2, label: 'wide' },
    ],
  };
  const pairs = joinAudioVisual(map, visual);
  assert.equal(pairs.length, 2);
  assert.deepEqual(pairs.map((pair) => [pair.audio.t0, pair.audio.t1, pair.visual.label]), [
    [0, 2, 'wide'],
    [2, 4, 'close'],
  ]);
  for (const pair of pairs) assert.deepEqual(Object.keys(pair), ['audio', 'visual']);
  assert.deepEqual(joinAudioVisual(map, { ...visual, sha256: 'b'.repeat(64) }), [], 'a different asset does not join');
});
