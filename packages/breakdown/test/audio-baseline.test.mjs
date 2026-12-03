// Audio baseline: deterministic synthetic signals with known structure.
// Assertions are on structure (relative ordering, known BPM, silence interval),
// not on model-like accuracy the pure-DSP tier cannot promise.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createBreakdown,
  createSyntheticAudioProvider,
  syntheticSource,
  clickChannels,
  toneChannels,
  mixChannels,
  silenceChannels,
} from '../src/index.mjs';
import { estimateTempo } from '../src/caps/audio/tempo.mjs';
import { executeCaps } from '../src/execute.mjs';

const SR = 8000;

/** @param {Float32Array[]} build @param {number} seconds */
function audioEngine(build, seconds, ch = 1) {
  return createBreakdown({
    providers: { audio: createSyntheticAudioProvider({ sr: SR, seconds, ch, build: () => build }) },
  });
}

const source = syntheticSource({ id: 'audio-a', duration: 4 });

test('silence finds the inserted gap and ignores short gaps', async () => {
  const seconds = 3;
  const [tone] = toneChannels({ seconds, sr: SR });
  const gapped = new Float32Array(tone.length);
  gapped.set(tone.subarray(0, SR), 0);
  gapped.set(tone.subarray(2 * SR), 2 * SR);
  const b = audioEngine([gapped], seconds);
  const [rec] = await b.run('silence', { source });
  assert.equal(rec.confidence, 'exact');
  assert.equal(rec.m.segments.length, 1);
  const gap = rec.m.segments[0];
  assert.ok(Math.abs(gap.t0 - 1) < 0.1, `gap start ${gap.t0}`);
  assert.ok(Math.abs(gap.t1 - 2) < 0.1, `gap end ${gap.t1}`);
  assert.ok(rec.m.ratio > 0.25 && rec.m.ratio < 0.45, `ratio ${rec.m.ratio}`);
});

test('stereo width and correlation separate identical, inverted and independent channels', async () => {
  const [l] = toneChannels({ seconds: 2, sr: SR, freq: 300 });
  const [r] = toneChannels({ seconds: 2, sr: SR, freq: 500 });
  const source2 = syntheticSource({ id: 'audio-stereo', duration: 2 });

  const [same] = await audioEngine([l, l], 2, 2).run('stereo', { source: source2 });
  assert.equal(same.m.width, 0);
  assert.equal(same.m.correlation, 1);
  assert.equal(same.m.phaseInverted, false);

  const [inverted] = await audioEngine([l, l.map((v) => -v)], 2, 2).run('stereo', { source: source2 });
  assert.ok(inverted.m.correlation < -0.95);
  assert.equal(inverted.m.phaseInverted, true);

  const [different] = await audioEngine([l, r], 2, 2).run('stereo', { source: source2 });
  assert.ok(different.m.width > 0.5, `width ${different.m.width}`);
  assert.ok(Math.abs(different.m.correlation) < 0.2);
});

test('timings use the PCM rate, not the container rate', async () => {
  // A 48 kHz container decoded at 8 kHz: every time axis must stay in seconds.
  const seconds = 3;
  const [tone] = toneChannels({ seconds, sr: SR });
  const gapped = new Float32Array(tone.length);
  gapped.set(tone.subarray(0, SR), 0);
  gapped.set(tone.subarray(2 * SR), 2 * SR);
  const provider = {
    async pcm(_src, opts = {}) {
      const ch = opts.ch ?? 1;
      return Array.from({ length: ch }, () => gapped);
    },
    async probe() {
      return { audio: { sr: 48000, ch: 2, codec: 'aac' } };
    },
  };
  const b = createBreakdown({ providers: { audio: provider } });
  const [rec] = await b.run('silence', { source: syntheticSource({ id: 'audio-rate', duration: seconds }) });
  assert.equal(rec.m.total, seconds);
  assert.equal(rec.m.segments.length, 1);
  assert.ok(Math.abs(rec.m.segments[0].t0 - 1) < 0.1, `gap start ${rec.m.segments[0].t0}`);
  assert.ok(Math.abs(rec.m.segments[0].t1 - 2) < 0.1, `gap end ${rec.m.segments[0].t1}`);
});

test('stereo asks the provider for both channels', async () => {
  const [tone] = toneChannels({ seconds: 2, sr: SR, freq: 300 });
  const provider = {
    async pcm(_src, opts = {}) {
      // Like ffmpeg: `-ac 1` really returns one channel.
      return (opts.ch ?? 1) >= 2 ? [tone, tone.map((v) => -v)] : [tone];
    },
    async probe() {
      return { audio: { sr: 48000, ch: 2, codec: 'aac' } };
    },
  };
  const b = createBreakdown({ providers: { audio: provider } });
  const [rec] = await b.run('stereo', { source: syntheticSource({ id: 'audio-ch', duration: 2 }) });
  assert.equal(rec.m.channels, 2);
  assert.ok(rec.m.correlation < -0.95, `correlation ${rec.m.correlation}`);
  assert.equal(rec.m.phaseInverted, true);
});

test('hpss separates a steady tone from a click train', async () => {
  const [tone] = toneChannels({ seconds: 3, sr: SR });
  const [clicks] = clickChannels({ seconds: 3, sr: SR, bpm: 120 });
  const src = syntheticSource({ id: 'audio-hpss', duration: 3 });
  const [t] = await audioEngine([tone], 3).run('hpss', { source: src });
  const [c] = await audioEngine([clicks], 3).run('hpss', { source: src });
  assert.ok(t.m.harmonicRatio > 0.8, `tone harmonic ${t.m.harmonicRatio}`);
  assert.ok(t.m.percussiveRatio < 0.2, `tone percussive ${t.m.percussiveRatio}`);
  assert.ok(c.m.percussiveRatio > 0.8, `click percussive ${c.m.percussiveRatio}`);
});

test('onset finds beats and ignores numerical noise on a steady tone', async () => {
  const [clicks] = clickChannels({ seconds: 4, sr: SR, bpm: 120 });
  const [tone] = toneChannels({ seconds: 4, sr: SR });
  const src = syntheticSource({ id: 'audio-onset', duration: 4 });
  const [c] = await audioEngine([clicks], 4).run('onset', { source: src });
  assert.ok(c.m.count >= 6 && c.m.count <= 9, `click onset count ${c.m.count}`);
  const [t] = await audioEngine([tone], 4).run('onset', { source: src });
  assert.ok(t.m.count <= 2, `tone onset count ${t.m.count}`);
});

test('tempo reads click trains within a few BPM', async () => {
  for (const bpm of [90, 120, 140]) {
    const [clicks] = clickChannels({ seconds: 8, sr: SR, bpm });
    const src = syntheticSource({ id: `audio-tempo-${bpm}`, duration: 8 });
    const [rec] = await audioEngine([clicks], 8).run('tempo', { source: src });
    assert.equal(rec.confidence, 'estimated');
    assert.ok(Math.abs(rec.m.bpm - bpm) <= 3, `${bpm} -> ${rec.m.bpm}`);
  }
});

test('tempo reports no pulse instead of a boundary BPM on silence', async () => {
  const [silent] = silenceChannels(4, SR);
  const src = syntheticSource({ id: 'audio-tempo-silence', duration: 4 });
  const [rec] = await audioEngine([silent], 4).run('tempo', { source: src });
  assert.equal(rec.m.bpm, null);
  assert.equal(rec.m.ambiguous, true);
  assert.equal(rec.m.reason, 'no-pulse');
  assert.deepEqual(rec.warnings, ['no-pulse']);
});

test('tempo stays inside the configured BPM range at coarse hops', () => {
  // A long file raises the STFT hop; lag quantization used to push the result
  // above maxBpm (254 BPM on a 5 min track).
  const hop = 627;
  const env = new Float32Array(256);
  for (let i = 0; i < env.length; i += 3) env[i] = 1;
  const m = estimateTempo(env, { sr: SR, hop, minBpm: 40, maxBpm: 220 });
  assert.ok(m.bpm == null || (m.bpm >= 40 && m.bpm <= 220), `bpm ${m.bpm}`);
});

test('music_activity and energy_curve follow the signal', async () => {
  const [tone] = toneChannels({ seconds: 3, sr: SR });
  const src = syntheticSource({ id: 'audio-shape', duration: 3 });
  const [music] = await audioEngine([tone], 3).run('music_activity', { source: src });
  assert.ok(music.m.musicRatio > 0.8, `musicRatio ${music.m.musicRatio}`);
  assert.ok(music.m.runs.some((run) => run.value === 1));

  const [energy] = await audioEngine([tone], 3).run('energy_curve', { source: src });
  assert.equal(energy.m.points.length, 12);
  assert.ok(energy.m.peakDb >= energy.m.meanDb);
  assert.ok(energy.m.dynamicRangeDb >= 0);
});

test('loudness uses the provider measurement when available', async () => {
  const [tone] = toneChannels({ seconds: 2, sr: SR, amp: 0.5 });
  const [rec] = await audioEngine([tone], 2).run('loudness', { source });
  assert.equal(rec.confidence, 'exact');
  assert.ok(Number.isFinite(rec.m.integratedLufs));
  assert.ok(rec.m.integratedLufs < 0);
});

test('vad without a model is unsupported, not a failure, and overlap degrades honestly', async () => {
  const [mix] = mixChannels(
    toneChannels({ seconds: 3, sr: SR, amp: 0.2 }),
    clickChannels({ seconds: 3, sr: SR, bpm: 120 }),
  );
  const src = syntheticSource({ id: 'audio-vad', duration: 3 });
  const [vad] = await audioEngine([mix], 3).run('vad', { source: src });
  assert.equal(vad.confidence, 'unsupported');
  assert.deepEqual(vad.warnings, ['vad-model-missing']);

  const [overlap] = await audioEngine([mix], 3).run('overlap', { source: src });
  assert.equal(overlap.confidence, 'unverified');
  assert.deepEqual(overlap.m.overlaps, []);
  assert.ok(overlap.warnings.includes('no-vad'));
});

test('tempo and onset publish their measurements to derived for later caps', async () => {
  const seconds = 8;
  const [clicks] = clickChannels({ seconds, sr: SR, bpm: 120 });
  const provider = createSyntheticAudioProvider({ sr: SR, seconds, build: () => [clicks] });
  const b = createBreakdown({ providers: { audio: provider } });
  const { state } = await executeCaps({
    registry: b.registry,
    ids: ['tempo', 'onset'],
    source: syntheticSource({ id: 'audio-derived', duration: seconds }),
    target: { type: 'clip' },
    providers: b.providers,
    evaluator: b.evaluator,
    store: b.store,
  });
  const tempo = /** @type {any} */ (state.derived.get('audio.tempo'));
  const onsets = /** @type {any} */ (state.derived.get('audio.onsets'));
  assert.ok(tempo, 'audio.tempo');
  assert.ok(Math.abs(tempo.bpm - 120) < 2, `bpm ${tempo.bpm}`);
  assert.ok(onsets, 'audio.onsets');
  assert.ok(onsets.times.length >= 15, `onsets ${onsets.times.length}`);
});

test('an unsupported probe is answered but not stored as evidence', async () => {
  const b = createBreakdown({ providers: {} });
  const result = await b.probe('sections', { source: syntheticSource({ id: 'audio-probe-none', duration: 10 }) });
  assert.equal(result.records[0].confidence, 'unsupported');
  assert.deepEqual(await b.store.list(), []);
});
