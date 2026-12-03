// `beatGrid` aligns a tempo grid to onset peaks and tests it against a
// permutation baseline. A grid that beats chance is still only `estimated`;
// a grid that does not is a `hypothesis` and must carry `beat-not-significant`.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createBreakdown,
  createSyntheticAudioProvider,
  syntheticSource,
  clickChannels,
  silenceChannels,
} from '../src/index.mjs';

const SR = 8000;

/** @param {{ seconds:number, sr:number, bpm?:number, amp?:number, lengthMs?:number }} opts */
function clickTrain({ seconds, sr, bpm = 120, amp = 0.8, lengthMs = 6 }) {
  const [data] = clickChannels({ seconds, sr, bpm, amp, lengthMs });
  return data;
}

/**
 * White noise: the tempo detector may find a weak, ambiguous lag, but no
 * onset grid is real, so the permutation test must reject it.
 */
function noiseSignal(seconds, sr, seed = 0x5eed) {
  let s = seed >>> 0;
  const data = new Float32Array(seconds * sr);
  for (let i = 0; i < data.length; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    data[i] = (s / 0x100000000) * 2 - 1;
  }
  return data;
}

/** @param {number[]} beats @param {number[]} truth @param {number} [tolerance] */
function beatF1(beats, truth, tolerance = 0.07) {
  let i = 0;
  let j = 0;
  let matches = 0;
  while (i < beats.length && j < truth.length) {
    const d = beats[i] - truth[j];
    if (Math.abs(d) <= tolerance) {
      matches++;
      i++;
      j++;
    } else if (d < 0) i++;
    else j++;
  }
  const precision = beats.length ? matches / beats.length : 0;
  const recall = truth.length ? matches / truth.length : 0;
  return precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
}

/** @param {Float32Array} samples @param {string} id @param {number} duration */
function engine(samples, id, duration) {
  return createBreakdown({
    providers: {
      audio: createSyntheticAudioProvider({ sr: SR, seconds: duration, build: () => [samples] }),
    },
  });
}

test('a 120 BPM click train gets a significant grid', async () => {
  const seconds = 8;
  const src = syntheticSource({ id: 'beat-click', duration: seconds });
  const b = engine(clickTrain({ seconds, sr: SR }), 'beat-click', seconds);
  const [record] = await b.run('beatGrid', { source: src });

  assert.equal(record.confidence, 'estimated');
  assert.ok(Math.abs(record.m.bpm - 120) <= 3, `bpm ${record.m.bpm}`);
  assert.ok(record.m.beats.length >= 15 && record.m.beats.length <= 17, `beats ${record.m.beats.length}`);
  assert.ok(record.m.phase >= 0 && record.m.phase < 60 / record.m.bpm);
  assert.equal(record.m.significance.method, 'permutation');
  assert.equal(record.m.significance.n, 200);
  assert.ok(record.m.significance.p < 0.05, `p ${record.m.significance.p}`);

  const truth = Array.from({ length: 16 }, (_, i) => i * 0.5);
  const f1 = beatF1(record.m.beats, truth);
  assert.ok(f1 > 0.8, `f1 ${f1}`);
  assert.ok(record.m.chanceBaseline.f1 < f1, `chance ${record.m.chanceBaseline.f1} vs ${f1}`);
  assert.ok(!record.warnings?.includes('beat-not-significant'));
});

test('a grid that does not beat chance stays a hypothesis', async () => {
  const seconds = 8;
  const src = syntheticSource({ id: 'beat-noise', duration: seconds });
  const b = engine(noiseSignal(seconds, SR), 'beat-noise', seconds);
  const [record] = await b.run('beatGrid', { source: src });

  assert.equal(record.confidence, 'hypothesis');
  assert.ok(record.warnings.includes('beat-not-significant'));
  assert.ok(record.m.significance.p >= 0.05, `p ${record.m.significance.p}`);
});

test('silence has no pulse and no beat list', async () => {
  const seconds = 6;
  const [silent] = silenceChannels(seconds, SR);
  const src = syntheticSource({ id: 'beat-silence', duration: seconds });
  const b = engine(silent, 'beat-silence', seconds);
  const [record] = await b.run('beatGrid', { source: src });

  assert.equal(record.confidence, 'estimated');
  assert.ok(record.warnings.includes('no-pulse'));
  assert.equal(record.m.bpm, null);
  assert.deepEqual(record.m.beats, []);
  assert.ok(!record.warnings.includes('beat-not-significant'));
});

test('without an audio provider beatGrid is unsupported', async () => {
  const b = createBreakdown({ providers: {} });
  const records = await b.run('beatGrid', { source: syntheticSource({ id: 'beat-none', duration: 6 }) });
  assert.equal(records[0].confidence, 'unsupported');
  assert.ok(records[0].warnings.includes('no-audio-provider'));
  assert.deepEqual(records[0].m.beats, []);
});

test('beatGrid decodes the audio once across tempo, onset and itself', async () => {
  const seconds = 8;
  const samples = clickTrain({ seconds, sr: SR });
  let calls = 0;
  const provider = {
    async pcm(_src, opts = {}) {
      calls++;
      return [samples.slice(0, Math.round((opts.end ?? seconds) * SR))];
    },
  };
  const b = createBreakdown({ providers: { audio: provider } });
  const [record] = await b.run('beatGrid', { source: syntheticSource({ id: 'beat-memo', duration: seconds }) });
  assert.equal(record.confidence, 'estimated');
  assert.equal(calls, 1);
});
