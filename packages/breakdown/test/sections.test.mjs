// `sections`: spectral novelty over 1 s windows finds segment boundaries.
// It reports where the sound changes, never what a section means.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createBreakdown,
  createSyntheticAudioProvider,
  syntheticSource,
  toneChannels,
} from '../src/index.mjs';

const SR = 8000;

/** @param {{ seconds:number, freq?:number, amp?:number }[]} parts */
function sequence(parts, sr = SR) {
  const total = parts.reduce((sum, part) => sum + Math.round(part.seconds * sr), 0);
  const data = new Float32Array(total);
  let offset = 0;
  for (const part of parts) {
    const n = Math.round(part.seconds * sr);
    if (part.freq != null) {
      const [tone] = toneChannels({ seconds: part.seconds, sr, freq: part.freq, amp: part.amp ?? 0.5 });
      data.set(tone.subarray(0, n), offset);
    }
    offset += n;
  }
  return data;
}

function noise(seconds, sr = SR, seed = 0x5eed) {
  let s = seed >>> 0;
  const data = new Float32Array(seconds * sr);
  for (let i = 0; i < data.length; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    data[i] = (s / 0x100000000) * 2 - 1;
  }
  return data;
}

/** @param {Float32Array} samples @param {string} id @param {number} duration */
function engine(samples, id, duration) {
  return createBreakdown({
    providers: {
      audio: createSyntheticAudioProvider({ sr: SR, seconds: duration, build: () => [samples] }),
    },
  });
}

test('a low-high-silence sequence gets boundaries at the changes', async () => {
  const seconds = 10;
  const samples = sequence([
    { seconds: 3, freq: 300 },
    { seconds: 3, freq: 3000 },
    { seconds: 4 },
  ]);
  const src = syntheticSource({ id: 'sections-three', duration: seconds });
  const b = engine(samples, 'sections-three', seconds);
  const [record] = await b.run('sections', { source: src });

  assert.equal(record.confidence, 'estimated');
  assert.equal(record.m.method, 'novelty');
  assert.ok(record.m.boundaries.length >= 2, `boundaries ${JSON.stringify(record.m.boundaries)}`);
  assert.ok(record.m.boundaries.some((t) => Math.abs(t - 3) <= 1), `near 3: ${record.m.boundaries}`);
  assert.ok(record.m.boundaries.some((t) => Math.abs(t - 6) <= 1), `near 6: ${record.m.boundaries}`);
  assert.equal(record.m.segments[0].t0, 0);
  assert.equal(record.m.segments.at(-1).t1, seconds);
  for (let i = 1; i < record.m.segments.length; i++) {
    assert.equal(record.m.segments[i].t0, record.m.segments[i - 1].t1);
  }
  assert.ok(!record.warnings?.includes('no-structure'));
});

test('steady noise has no structure, and says so without pretending', async () => {
  const seconds = 12;
  const src = syntheticSource({ id: 'sections-noise', duration: seconds });
  const b = engine(noise(seconds), 'sections-noise', seconds);
  const [record] = await b.run('sections', { source: src });

  assert.equal(record.confidence, 'hypothesis');
  assert.deepEqual(record.m.boundaries, []);
  assert.ok(record.warnings.includes('insufficient-structure'));
  assert.ok(record.warnings.includes('unstable-structure'));
  assert.deepEqual(record.m.segments, [{ t0: 0, t1: seconds }]);
});

test('a boundary is published only when at least two feature views agree', async () => {
  const seconds = 8;
  const samples = sequence([{ seconds: 4, freq: 300 }, { seconds: 4, freq: 3000 }]);
  const src = syntheticSource({ id: 'sections-consensus', duration: seconds });
  const b = engine(samples, 'sections-consensus', seconds);
  const [record] = await b.run('sections', { source: src });

  assert.equal(record.confidence, 'estimated');
  assert.ok(record.m.boundaries.some((t) => Math.abs(t - 4) <= 1), `near 4: ${record.m.boundaries}`);
  for (const detail of record.m.details) {
    assert.ok(detail.support.length >= 2, `one view is not a boundary: ${JSON.stringify(detail)}`);
    assert.ok(detail.support.every((view) => ['bands', 'chroma', 'energy'].includes(view)));
  }
  assert.deepEqual(Object.keys(record.m.subsets).sort(), ['bands', 'chroma', 'energy']);
  for (const segment of record.m.segments) assert.equal(typeof segment.energyP50, 'number');

  const [again] = await engine(samples, 'sections-consensus', seconds).run('sections', { source: src });
  assert.deepEqual(again.m, record.m, 'the same PCM gives the same sections');
});

test('a single view is a candidate, not a boundary', async () => {
  const seconds = 8;
  const mixed = new Float32Array(seconds * SR);
  mixed.set(sequence([{ seconds: 4, freq: 300 }], SR), 0);
  mixed.set(noise(4, SR, 0xabc), 4 * SR);
  const src = syntheticSource({ id: 'sections-one-view', duration: seconds });
  const [record] = await engine(mixed, 'sections-one-view', seconds).run('sections', { source: src });

  assert.equal(record.confidence, 'hypothesis');
  assert.deepEqual(record.m.boundaries, []);
  assert.ok(record.m.candidates.length >= 1, 'the view that saw it is kept as a candidate');
  assert.ok(record.m.candidates.every((entry) => entry.support.length === 1));
  assert.ok(record.warnings.includes('unstable-structure'));
});

test('too-short audio is reported, not segmented', async () => {
  const seconds = 2;
  const src = syntheticSource({ id: 'sections-short', duration: seconds });
  const b = engine(sequence([{ seconds, freq: 440 }]), 'sections-short', seconds);
  const [record] = await b.run('sections', { source: src });
  assert.equal(record.confidence, 'estimated');
  assert.ok(record.warnings.includes('too-short'));
  assert.deepEqual(record.m.boundaries, []);
});

test('without an audio provider sections is unsupported', async () => {
  const b = createBreakdown({ providers: {} });
  const records = await b.run('sections', { source: syntheticSource({ id: 'sections-none', duration: 10 }) });
  assert.equal(records[0].confidence, 'unsupported');
  assert.ok(records[0].warnings.includes('no-audio-provider'));
  assert.deepEqual(records[0].m.boundaries, []);
});
