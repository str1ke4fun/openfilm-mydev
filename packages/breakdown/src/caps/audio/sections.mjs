// `sections`: spectral novelty over 1 s windows finds where the sound changes.
// It reports boundaries and segments; it never names a section's role.
//
// SPEC-017 §3.3: a boundary is a model-selection result, not a single-threshold
// verdict. Three feature views (spectral bands, chroma, energy) each propose
// peaks; only a boundary at least two views agree on is published. One view
// alone is a hypothesis, and no view at all is an abstention about structure.
import { stft } from './spectrum.mjs';
import { audioOf, round3 } from './audio-common.mjs';
import { makeRecord } from '../record.mjs';

const FRAME_SIZE = 1024;
const HOP = 512;
const WINDOW = 1;
const BANDS = 8;
const CHROMA = 12;
const MIN_FREQ = 50;
const MAX_FREQ = 3800;
const KERNEL = 2;
const KERNEL_SIGMA = 1.33;
const MIN_SEGMENT = 2;
const MIN_DURATION = 4;
const NOVELTY_MIN = 0.2;
const ENERGY_NOVELTY_MIN = 0.15;
const PEAK_RATIO = 0.35;
const CONSENSUS_TOL = 1;

/** @param {Float32Array} mono @param {number} sr */
function windowEnergy(mono, sr) {
  const count = Math.max(1, Math.floor(mono.length / sr / WINDOW));
  const stride = Math.max(1, Math.round(sr * WINDOW));
  /** @type {number[]} */
  const out = [];
  for (let w = 0; w < count; w++) {
    const start = w * stride;
    const end = Math.min(mono.length, start + stride);
    let sum = 0;
    for (let i = start; i < end; i++) sum += mono[i] * mono[i];
    out.push(Math.sqrt(sum / Math.max(1, end - start)));
  }
  return out;
}

/**
 * Per-1 s-window feature vectors for the bands and chroma views, plus the
 * window energy series.
 * @param {Float32Array} mono
 * @param {number} sr
 */
function features(mono, sr) {
  const { mag, hop, size, bins } = stft(mono, { frameSize: FRAME_SIZE, hop: HOP });
  const binHz = sr / size;
  const lo = Math.max(1, Math.round(MIN_FREQ / binHz));
  const hi = Math.max(lo + BANDS, Math.min(bins - 1, Math.round(Math.min(MAX_FREQ, sr / 2) / binHz)));
  const edges = Array.from({ length: BANDS + 1 }, (_, i) => Math.round(lo * (hi / lo) ** (i / BANDS)));
  const duration = mono.length / sr;
  const count = Math.max(1, Math.floor(duration / WINDOW));
  /** @type {Float64Array[]} */
  const bandSums = Array.from({ length: count }, () => new Float64Array(BANDS));
  /** @type {Float64Array[]} */
  const chromaSums = Array.from({ length: count }, () => new Float64Array(CHROMA));
  const seen = new Uint32Array(count);
  for (let f = 0; f < mag.length; f++) {
    const t = (f * hop + size / 2) / sr;
    const w = Math.min(count - 1, Math.floor(t / WINDOW));
    seen[w]++;
    for (let b = 0; b < BANDS; b++) {
      let sum = 0;
      for (let k = edges[b]; k < edges[b + 1]; k++) sum += mag[f][k] ?? 0;
      bandSums[w][b] += sum / Math.max(1, edges[b + 1] - edges[b]);
    }
    for (let k = lo; k <= hi; k++) {
      const freq = k * binHz;
      if (freq <= 0) continue;
      const pc = ((Math.round(12 * Math.log2(freq / 440)) % CHROMA) + CHROMA) % CHROMA;
      chromaSums[w][pc] += mag[f][k] ?? 0;
    }
  }
  /** @param {Float64Array} row @param {number} w */
  const normalised = (row, w) => {
    const vec = new Float64Array(row.length);
    const n = Math.max(1, seen[w]);
    let norm = 0;
    for (let i = 0; i < row.length; i++) {
      vec[i] = Math.log1p(row[i] / n);
      norm += vec[i] * vec[i];
    }
    norm = Math.sqrt(norm);
    if (norm > 0) for (let i = 0; i < row.length; i++) vec[i] /= norm;
    return vec;
  };
  return {
    duration,
    bands: bandSums.map((row, w) => normalised(row, w)),
    chroma: chromaSums.map((row, w) => normalised(row, w)),
    energy: windowEnergy(mono, sr),
  };
}

/**
 * Cosine self-similarity between the window features.
 * @param {Float64Array[]} vectors
 */
function similarity(vectors) {
  const n = vectors.length;
  const zero = vectors.map((vec) => !vec.some((v) => v !== 0));
  const S = Array.from({ length: n }, () => new Float64Array(n));
  for (let i = 0; i < n; i++) {
    for (let j = i; j < n; j++) {
      let value;
      if (zero[i] && zero[j]) value = 1; // silence is a steady texture
      else if (zero[i] || zero[j]) value = 0;
      else {
        value = 0;
        for (let b = 0; b < vectors[i].length; b++) value += vectors[i][b] * vectors[j][b];
      }
      S[i][j] = S[j][i] = value;
    }
  }
  return S;
}

/**
 * Gaussian checkerboard kernel: a boundary scores high when the two sides are
 * self-similar and dissimilar to each other.
 * @param {Float64Array[]} S
 * @param {number} i
 */
function noveltyAt(S, i) {
  const n = S.length;
  let score = 0;
  let weight = 0;
  for (let u = -KERNEL; u <= KERNEL; u++) {
    for (let v = -KERNEL; v <= KERNEL; v++) {
      const a = i + u;
      const b = i + v;
      if (a < 0 || b < 0 || a >= n || b >= n) continue;
      const g = Math.exp(-(u * u + v * v) / (2 * KERNEL_SIGMA * KERNEL_SIGMA));
      const sign = u * v > 0 ? 1 : u * v < 0 ? -1 : 0;
      score += sign * g * S[a][b];
      weight += g;
    }
  }
  return weight ? score / weight : 0;
}

/**
 * Local maxima above an absolute floor and a fraction of the view's own max.
 * @param {number[]} novelty
 * @param {number} min
 * @returns {{ index: number, value: number }[]}
 */
function peaksOf(novelty, min) {
  const max = Math.max(...novelty, 0);
  if (max < min) return [];
  /** @type {{ index: number, value: number }[]} */
  const peaks = [];
  for (let i = 1; i < novelty.length - 1; i++) {
    const value = novelty[i];
    if (value < min || value < PEAK_RATIO * max) continue;
    if (value >= novelty[i - 1] && value >= novelty[i + 1]) peaks.push({ index: i, value: max ? value / max : 0 });
  }
  return peaks;
}

/** @param {Float64Array[]} vectors */
function vectorPeaks(vectors) {
  const S = similarity(vectors);
  const novelty = S.map((_, i) => (i >= KERNEL && i < S.length - KERNEL ? noveltyAt(S, i) : 0));
  return peaksOf(novelty, NOVELTY_MIN);
}

/**
 * Energy is one scalar per window: compare the means on either side of i.
 * @param {number[]} energy
 */
function energyPeaks(energy) {
  const n = energy.length;
  if (n < 2 * KERNEL + 2) return [];
  const log = energy.map((value) => Math.log1p(value * 100));
  /** @type {number[]} */
  const novelty = new Array(n).fill(0);
  for (let i = KERNEL; i < n - KERNEL; i++) {
    let left = 0;
    let right = 0;
    for (let k = 1; k <= KERNEL; k++) {
      left += log[i - k];
      right += log[i + k];
    }
    novelty[i] = Math.abs(left - right) / KERNEL;
  }
  return peaksOf(novelty, ENERGY_NOVELTY_MIN);
}

/** @param {{ index: number, value: number }[]} peaks */
function timesOf(peaks) {
  return peaks.map((peak) => ({ t: peak.index * WINDOW, value: peak.value }));
}

/**
 * Cluster proposals from different views within ±1 s. A cluster is a boundary
 * only when at least two views support it; one view is a candidate.
 * @param {{ view: string, peaks: { t:number, value:number }[] }[]} proposals
 */
function consensus(proposals) {
  /** @type {{ t: number, support: string[], score: number, candidates: string[] }[]} */
  const clusters = [];
  const all = proposals
    .flatMap(({ view, peaks }) => peaks.map((peak) => ({ view, t: peak.t, value: peak.value })))
    .sort((a, b) => a.t - b.t || a.view.localeCompare(b.view));
  for (const peak of all) {
    let cluster = clusters.find((entry) => Math.abs(entry.t - peak.t) <= CONSENSUS_TOL);
    if (!cluster) {
      cluster = { t: peak.t, support: [], score: 0, candidates: [] };
      clusters.push(cluster);
    }
    cluster.candidates.push(peak.view);
    if (!cluster.support.includes(peak.view)) {
      cluster.support.push(peak.view);
      cluster.score = (cluster.score * (cluster.support.length - 1) + peak.value) / cluster.support.length;
    }
  }
  for (const cluster of clusters) cluster.support.sort();
  return clusters;
}

export const sectionsCapability = {
  id: 'sections',
  version: 2,
  inputs: ['pcm'],
  outputs: ['sections'],
  cost: /** @type {const} */ ('M'),
  confidenceCap: /** @type {const} */ ('hypothesis'),
  failureModes: ['no-audio-provider', 'no-structure', 'too-short'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    if (!ctx.providers.audio?.pcm) {
      return [
        makeRecord(ctx, {
          cap: sectionsCapability,
          confidence: 'unsupported',
          m: { method: 'novelty', boundaries: [], segments: [] },
          warnings: ['no-audio-provider'],
        }),
      ];
    }

    const { mono, sr } = await audioOf(ctx);
    const duration = mono.length / sr;
    if (duration < MIN_DURATION) {
      return [
        makeRecord(ctx, {
          cap: sectionsCapability,
          confidence: 'estimated',
          m: { method: 'novelty', boundaries: [], segments: [{ t0: 0, t1: round3(duration) }] },
          warnings: ['too-short'],
        }),
      ];
    }

    const { bands, chroma, energy } = features(mono, sr);
    const proposals = [
      { view: 'bands', peaks: timesOf(vectorPeaks(bands)) },
      { view: 'chroma', peaks: timesOf(vectorPeaks(chroma)) },
      { view: 'energy', peaks: timesOf(energyPeaks(energy)) },
    ];
    const clusters = consensus(proposals);
    const accepted = clusters
      .filter((cluster) => cluster.support.length >= 2)
      .map((cluster) => ({ t: round3(cluster.t), support: cluster.support, score: Math.round(cluster.score * 1000) / 1000 }))
      .filter((entry) => entry.t >= MIN_SEGMENT && entry.t <= duration - MIN_SEGMENT)
      .sort((a, b) => a.t - b.t);
    const single = clusters
      .filter((cluster) => cluster.support.length === 1)
      .map((cluster) => ({ t: round3(cluster.t), support: cluster.support, score: Math.round(cluster.score * 1000) / 1000 }))
      .filter((entry) => entry.t >= MIN_SEGMENT && entry.t <= duration - MIN_SEGMENT)
      .sort((a, b) => a.t - b.t);
    const boundaries = accepted.map((entry) => entry.t);
    const viewCounts = Object.fromEntries(proposals.map(({ view, peaks }) => [view, peaks.length]));

    if (!boundaries.length) {
      // No boundary cleared two views. That is an abstention about structure,
      // not a measurement that the file has no sections.
      return [
        makeRecord(ctx, {
          cap: sectionsCapability,
          confidence: 'hypothesis',
          m: {
            method: 'novelty',
            boundaries: [],
            candidates: single,
            segments: [{ t0: 0, t1: round3(duration) }],
            subsets: viewCounts,
          },
          warnings: ['insufficient-structure', 'unstable-structure'],
        }),
      ];
    }

    const bounds = [0, ...boundaries, round3(duration)];
    const segments = bounds.slice(0, -1).map((t0, i) => ({
      t0,
      t1: bounds[i + 1],
      energyP50: energyP50(energy, t0, bounds[i + 1]),
    }));
    return [
      makeRecord(ctx, {
        cap: sectionsCapability,
        confidence: 'estimated',
        m: { method: 'novelty', boundaries, details: accepted, candidates: single, segments, subsets: viewCounts },
        warnings: single.length ? ['unstable-structure'] : [],
      }),
    ];
  },
};

/**
 * Median window energy inside [t0, t1), rounded to 4 places.
 * @param {number[]} energy
 * @param {number} t0
 * @param {number} t1
 */
function energyP50(energy, t0, t1) {
  const inside = energy.slice(Math.max(0, Math.ceil(t0 / WINDOW)), Math.max(0, Math.ceil(t1 / WINDOW)));
  if (!inside.length) return 0;
  const sorted = [...inside].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.round(value * 10000) / 10000;
}
