// `beatGrid`: align a tempo-period grid to onset peaks and test the alignment
// against a permutation baseline. The grid reuses the same-pass `tempo` and
// `onset` measurements; a missing derived value is recomputed so a direct run
// still works. Significance is a property of the grid, not of the BPM.
import { estimateTempo } from './tempo.mjs';
import { onsetTimes } from './onset.mjs';
import { audioOf, round3 } from './audio-common.mjs';
import { spectralFlux, stft } from './spectrum.mjs';
import { makeRecord } from '../record.mjs';

const PHASE_STEP = 0.01;
const TOLERANCE = 0.07;
const PERMUTATIONS = 200;
const SEED = 0x2f6e2b1;

/** Deterministic RNG so the permutation p-value is reproducible. */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/**
 * @param {number} phase
 * @param {number} period
 * @param {number} duration
 */
function gridOf(phase, period, duration) {
  /** @type {number[]} */
  const beats = [];
  for (let t = phase; t <= duration + 1e-9; t += period) beats.push(round3(t));
  return beats;
}

/**
 * @param {number[]} beats
 * @param {number[]} onsets
 * @param {number} [tolerance]
 */
function f1Of(beats, onsets, tolerance = TOLERANCE) {
  let i = 0;
  let j = 0;
  let matches = 0;
  while (i < beats.length && j < onsets.length) {
    const d = beats[i] - onsets[j];
    if (Math.abs(d) <= tolerance) {
      matches++;
      i++;
      j++;
    } else if (d < 0) i++;
    else j++;
  }
  const precision = beats.length ? matches / beats.length : 0;
  const recall = onsets.length ? matches / onsets.length : 0;
  return precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
}

/**
 * Histogram of onset positions modulo the period: the best phase is the bin
 * covered by the most onsets. This keeps the 200-permutation test cheap on a
 * long track instead of rescanning every onset for every candidate.
 * @param {number} period
 * @param {number[]} onsets
 * @param {number} [tolerance]
 */
function bestPhase(period, onsets, tolerance = TOLERANCE) {
  const steps = Math.max(1, Math.round(period / PHASE_STEP));
  const step = period / steps;
  const reach = Math.ceil(tolerance / step);
  const score = new Float64Array(steps);
  for (const t of onsets) {
    const pos = ((t % period) + period) % period;
    const center = Math.round(pos / step) % steps;
    for (let k = -reach; k <= reach; k++) {
      if (Math.abs(k) * step <= tolerance + 1e-9) score[(center + k + steps) % steps] += 1;
    }
  }
  let best = 0;
  let bestScore = -1;
  for (let i = 0; i < steps; i++) {
    if (score[i] > bestScore) {
      bestScore = score[i];
      best = i;
    }
  }
  return best * step;
}

export const beatGridCapability = {
  id: 'beatGrid',
  version: 1,
  inputs: ['pcm'],
  outputs: ['beats'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('hypothesis'),
  failureModes: ['no-audio-provider', 'no-pulse', 'beat-not-significant'],
  deps: ['tempo', 'onset'],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    if (!ctx.providers.audio?.pcm) {
      return [
        makeRecord(ctx, {
          cap: beatGridCapability,
          confidence: 'unsupported',
          m: { bpm: null, beats: [], phase: null },
          warnings: ['no-audio-provider'],
        }),
      ];
    }

    const { mono, sr } = await audioOf(ctx);
    let tempoM = /** @type {any} */ (ctx.derived.get('audio.tempo'));
    let onsetM = /** @type {any} */ (ctx.derived.get('audio.onsets'));
    if (!tempoM) {
      const { mag, hop } = stft(mono, { frameSize: 1024, hop: 128 });
      tempoM = estimateTempo(spectralFlux(mag), {
        sr,
        hop,
        minBpm: Number(ctx.params.minBpm ?? 40),
        maxBpm: Number(ctx.params.maxBpm ?? 220),
      });
    }
    if (!onsetM) {
      onsetM = onsetTimes(mono, sr, {
        frameSize: Number(ctx.params.frameSize ?? 1024),
        hop: Number(ctx.params.hop ?? 256),
      });
    }

    const duration = mono.length / sr;
    const onsets = (onsetM.times ?? []).filter((/** @type {number} */ t) => Number.isFinite(t));
    const bpm = Number(tempoM.bpm);
    if (!(bpm > 0) || !onsets.length) {
      return [
        makeRecord(ctx, {
          cap: beatGridCapability,
          confidence: 'estimated',
          m: { bpm: null, beats: [], phase: null },
          warnings: ['no-pulse'],
        }),
      ];
    }

    const period = 60 / bpm;
    const phase = bestPhase(period, onsets);
    const beats = gridOf(phase, period, duration);
    const observed = f1Of(beats, onsets);

    const random = rng(SEED);
    let chanceSum = 0;
    let atLeast = 0;
    for (let i = 0; i < PERMUTATIONS; i++) {
      const shuffled = onsets.map(() => random() * duration).sort((a, b) => a - b);
      const chancePhase = bestPhase(period, shuffled);
      const score = f1Of(gridOf(chancePhase, period, duration), shuffled);
      chanceSum += score;
      if (score >= observed - 1e-9) atLeast++;
    }
    const p = (atLeast + 1) / (PERMUTATIONS + 1);
    const significant = p < 0.05;

    return [
      makeRecord(ctx, {
        cap: beatGridCapability,
        confidence: significant ? 'estimated' : 'hypothesis',
        m: {
          bpm: round3(bpm),
          beats,
          phase: round3(phase),
          chanceBaseline: { f1: round3(chanceSum / PERMUTATIONS) },
          significance: { p: round3(p), method: 'permutation', n: PERMUTATIONS },
        },
        warnings: significant ? undefined : ['beat-not-significant'],
      }),
    ];
  },
};
