import test from 'node:test';
import assert from 'node:assert/strict';
import { createBreakdown } from '../src/index.mjs';
import {
  createSyntheticAudioProvider,
  createSyntheticFrameProvider,
  defaultPaint,
  syntheticSource,
  toneChannels,
} from '../src/providers/synthetic.mjs';

const range = { type: /** @type {const} */ ('range'), t0: 3.2, t1: 6.8 };

/** @param {Record<string, unknown>} [providers] */
function engineWith(providers = {}) {
  return createBreakdown({ providers: /** @type {any} */ (providers) });
}

test('range.boundary is exact when fps and both windows are readable', async () => {
  const engine = engineWith({ frame: createSyntheticFrameProvider({ fps: 30, frames: 360 }) });
  const [record] = await engine.run('range.boundary', {
    source: syntheticSource({ duration: 12, tech: { fps: 30 } }),
    target: range,
  });
  assert.equal(record.confidence, 'exact');
  assert.deepEqual(record.m.frames, { t0: 96, t1: 204 });
  assert.equal(record.m.deltaMs, 0);
  assert.deepEqual(record.m.checks.slice(0, 4), ['frame-align', 'black', 'frozen', 'fade']);
  assert.ok(!record.warnings?.includes('black-start'));
  assert.ok(!record.warnings?.includes('range-not-frame-aligned'));
});

test('range.boundary reports a black head and a missing frame provider', async () => {
  const blackHead = createSyntheticFrameProvider({
    fps: 30,
    frames: 360,
    paint: (x, y, f, w, h) => (f < 100 ? [0, 0, 0] : defaultPaint(x, y, f, w, h)),
  });
  const engine = engineWith({ frame: blackHead });
  const [black] = await engine.run('range.boundary', {
    source: syntheticSource({ duration: 12, tech: { fps: 30 } }),
    target: range,
  });
  assert.equal(black.confidence, 'exact');
  assert.ok(black.warnings.includes('black-start'));
  assert.ok(black.warnings.includes('frozen-start'));

  const bare = engineWith({});
  const [unsupported] = await bare.run('range.boundary', {
    source: syntheticSource({ duration: 12 }),
    target: range,
  });
  assert.equal(unsupported.confidence, 'unsupported');
  assert.deepEqual(unsupported.warnings, ['frame-provider-missing']);
});

test('range.boundary flags a start inside a fade-in', async () => {
  const fading = createSyntheticFrameProvider({
    fps: 30,
    frames: 360,
    paint: (x, y, f, w, h) => {
      const base = defaultPaint(x, y, f, w, h);
      const k = Math.min(1, f / 15);
      return [base[0] * k, base[1] * k, base[2] * k];
    },
  });
  const engine = engineWith({ frame: fading });
  const [record] = await engine.run('range.boundary', {
    source: syntheticSource({ duration: 12, tech: { fps: 30 } }),
    target: { type: 'range', t0: 0.2, t1: 6.8 },
  });
  assert.ok(record.warnings.includes('starts-in-fade'));
});

test('range.boundary downgrades to estimated without fps', async () => {
  const engine = engineWith({ frame: createSyntheticFrameProvider({ fps: 30, frames: 360 }) });
  const [record] = await engine.run('range.boundary', {
    source: syntheticSource({ duration: 12 }),
    target: range,
  });
  assert.equal(record.confidence, 'estimated');
  assert.equal(record.m.frames, null);
  assert.ok(record.warnings.includes('missing-fps'));
});

test('range.loudness is exact with a range-aware measurement, estimated otherwise', async () => {
  const ranged = engineWith({
    audio: {
      loudnessRange: async (_src, opts) => ({ integratedLufs: -18, truePeakDbfs: -1, lra: 3, measured: opts }),
    },
  });
  const [exact] = await ranged.run('range.loudness', {
    source: syntheticSource({ duration: 6 }),
    target: { type: 'range', t0: 1, t1: 3 },
  });
  assert.equal(exact.confidence, 'exact');
  assert.equal(exact.m.integratedLufs, -18);
  assert.equal(exact.m.duration, 2);

  const pcmOnly = engineWith({
    audio: createSyntheticAudioProvider({ sr: 8000, seconds: 6, build: ({ sr, seconds }) => toneChannels({ seconds, sr }) }),
  });
  const [estimated] = await pcmOnly.run('range.loudness', {
    source: syntheticSource({ duration: 6 }),
    target: { type: 'range', t0: 1, t1: 3 },
  });
  assert.equal(estimated.confidence, 'estimated');
  assert.ok(estimated.warnings.includes('loudness-approximated'));
  assert.equal(estimated.m.method, 'rms-approximation');
});

test('range.speech intersects VAD segments and flags a cut inside speech', async () => {
  const engine = engineWith({
    audio: {
      vad: async () => [
        { t0: 0.5, t1: 2.5, probability: 0.9 },
        { t0: 3.5, t1: 4.5, probability: 0.8 },
      ],
    },
  });
  const [record] = await engine.run('range.speech', {
    source: syntheticSource({ duration: 6 }),
    target: { type: 'range', t0: 1, t1: 5 },
  });
  assert.equal(record.confidence, 'estimated');
  assert.equal(record.m.speechPct, 0.625);
  assert.equal(record.m.startsMidSpeech, true);
  assert.equal(record.m.endsMidSpeech, false);
  assert.deepEqual(record.warnings, ['starts-mid-speech']);

  const bare = engineWith({ audio: { pcm: async () => [new Float32Array(10)] } });
  const [unsupported] = await bare.run('range.speech', {
    source: syntheticSource({ duration: 6 }),
    target: { type: 'range', t0: 1, t1: 5 },
  });
  assert.equal(unsupported.confidence, 'unsupported');
  assert.deepEqual(unsupported.warnings, ['vad-model-missing']);
});

test('range.shots reuses the shots record and filters cuts into the range', async () => {
  const engine = engineWith({
    frame: {
      scenes: async () => [0, 2, 5],
    },
  });
  const [record] = await engine.run('range.shots', {
    source: syntheticSource({ duration: 10 }),
    target: { type: 'range', t0: 1, t1: 6 },
  });
  assert.deepEqual(record.m.cuts, [2, 5]);
  assert.equal(record.m.count, 2);
  assert.equal(record.m.startsMidShot, true);
  assert.equal(record.m.endsMidShot, true);
  assert.ok(record.warnings.includes('cuts-shot'));

  const bare = engineWith({ frame: { frames: async function* () {} } });
  const [unsupported] = await bare.run('range.shots', {
    source: syntheticSource({ duration: 10 }),
    target: { type: 'range', t0: 1, t1: 6 },
  });
  assert.equal(unsupported.confidence, 'unsupported');
  assert.deepEqual(unsupported.warnings, ['shots-unavailable']);
});

test('a range probe hits the store on the same range and misses on a new one', async () => {
  let calls = 0;
  const engine = engineWith({
    audio: {
      loudnessRange: async (_src, { start, end }) => {
        calls++;
        return { integratedLufs: -20, measured: start + end };
      },
    },
  });
  const source = syntheticSource({ duration: 6 });
  const first = await engine.probe('range.loudness', { source, target: { type: 'range', t0: 1, t1: 3 } });
  assert.equal(first.cached, false);
  const second = await engine.probe('range.loudness', { source, target: { type: 'range', t0: 1, t1: 3 } });
  assert.equal(second.cached, true);
  assert.equal(calls, 1);
  assert.deepEqual(second.records, first.records);

  const moved = await engine.probe('range.loudness', { source, target: { type: 'range', t0: 1, t1: 4 } });
  assert.equal(moved.cached, false);
  assert.equal(calls, 2);

  const otherSource = syntheticSource({ duration: 6, seed: 'other' });
  const changed = await engine.probe('range.loudness', { source: otherSource, target: { type: 'range', t0: 1, t1: 3 } });
  assert.equal(changed.cached, false);
  assert.equal(calls, 3);
});
