// `sections`: spectral novelty over 1 s windows finds where the sound changes.
// It reports boundaries and segments; it never names a section's role.
import { stft } from './spectrum.mjs';
import { audioOf, round3 } from './audio-common.mjs';
import { makeRecord } from '../record.mjs';

const FRAME_SIZE = 1024;
const HOP = 512;
const WINDOW = 1;
const BANDS = 8;
const MIN_FREQ = 50;
const MAX_FREQ = 3800;
const KERNEL = 2;
const KERNEL_SIGMA = 1.33;
const MIN_SEGMENT = 2;
const MIN_DURATION = 4;
const NOVELTY_MIN = 0.2;
const PEAK_RATIO = 0.35;

/**
 * Band-energy features per 1 s window.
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
  const sums = Array.from({ length: count }, () => new Float64Array(BANDS));
  const seen = new Uint32Array(count);
  for (let f = 0; f < mag.length; f++) {
    const t = (f * hop + size / 2) / sr;
    const w = Math.min(count - 1, Math.floor(t / WINDOW));
    seen[w]++;
    for (let b = 0; b < BANDS; b++) {
      let sum = 0;
      for (let k = edges[b]; k < edges[b + 1]; k++) sum += mag[f][k] ?? 0;
      sums[w][b] += sum / Math.max(1, edges[b + 1] - edges[b]);
    }
  }
  /** @type {Float64Array[]} */
  const vectors = sums.map((row, w) => {
    const vec = new Float64Array(BANDS);
    const n = Math.max(1, seen[w]);
    let norm = 0;
    for (let b = 0; b < BANDS; b++) {
      vec[b] = Math.log1p(row[b] / n);
      norm += vec[b] * vec[b];
    }
    norm = Math.sqrt(norm);
    if (norm > 0) for (let b = 0; b < BANDS; b++) vec[b] /= norm;
    return vec;
  });
  return { vectors, duration };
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
 * @param {Float64Array[]} vectors
 */
function boundaryPeaks(vectors) {
  const S = similarity(vectors);
  const novelty = S.map((_, i) => (i >= KERNEL && i < S.length - KERNEL ? noveltyAt(S, i) : 0));
  const max = Math.max(...novelty, 0);
  if (max < NOVELTY_MIN) return [];
  /** @type {{ index: number, value: number }[]} */
  const peaks = [];
  for (let i = 1; i < novelty.length - 1; i++) {
    const value = novelty[i];
    if (value < NOVELTY_MIN || value < PEAK_RATIO * max) continue;
    if (value >= novelty[i - 1] && value >= novelty[i + 1]) peaks.push({ index: i, value });
  }
  peaks.sort((a, b) => b.value - a.value);
  /** @type {number[]} */
  const accepted = [];
  for (const peak of peaks) {
    if (accepted.every((index) => Math.abs(index - peak.index) * WINDOW >= MIN_SEGMENT)) {
      accepted.push(peak.index);
    }
  }
  return accepted.sort((a, b) => a - b);
}

export const sectionsCapability = {
  id: 'sections',
  version: 1,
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

    const { vectors } = features(mono, sr);
    const peaks = boundaryPeaks(vectors);
    const boundaries = peaks
      .map((index) => round3(index * WINDOW))
      .filter((t) => t >= MIN_SEGMENT && t <= duration - MIN_SEGMENT);
    if (!boundaries.length) {
      // No peak cleared the novelty floor. That is an abstention about
      // structure, not a measurement that the file has no sections.
      return [
        makeRecord(ctx, {
          cap: sectionsCapability,
          confidence: 'hypothesis',
          m: { method: 'novelty', boundaries: [], segments: [{ t0: 0, t1: round3(duration) }] },
          warnings: ['insufficient-structure', 'unstable-structure'],
        }),
      ];
    }

    const bounds = [0, ...boundaries, round3(duration)];
    const segments = bounds.slice(0, -1).map((t0, i) => ({ t0, t1: bounds[i + 1] }));
    return [
      makeRecord(ctx, {
        cap: sectionsCapability,
        confidence: 'estimated',
        m: { method: 'novelty', boundaries, segments },
      }),
    ];
  },
};
