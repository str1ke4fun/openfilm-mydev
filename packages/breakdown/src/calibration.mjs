// `calibration/0`: how often a declared confidence was right.
//
// SPEC-017 §5.3 asks one question of a corpus: when an algorithm says 0.8, is
// it right about 80% of the time? The artifact keeps the buckets, the expected
// calibration error and the corpus it was measured on. The id travels in
// `paramsHash`, so a cache entry made under one calibration cannot be read as
// if it were made under another.
import { sha256Hex, stableStringify } from './hash.mjs';

/** Right edges of the fixed bins; `score === 1` belongs to the last bin. */
export const BIN_EDGES = Object.freeze([0, 0.5, 0.6, 0.7, 0.8, 0.9, 1]);

/** Corpus layers from SPEC-017 §5.1. */
export const CORPUS_LAYERS = Object.freeze(['T0', 'T1', 'T2', 'T3']);

/** What a declared state claims, used when a producer has no numeric score. */
const NOMINAL = Object.freeze({
  exact: 0.99,
  estimated: 0.8,
  model: 0.5,
  hypothesis: 0.5,
  unverified: 0.2,
});

/** @param {number} x @param {number} [digits] */
const round = (x, digits = 4) => {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
};

/**
 * @param {string} state
 * @returns {number}
 */
export function nominalScore(state) {
  if (state === 'unsupported') throw new Error('unsupported is an abstention, not a confidence');
  const score = NOMINAL[state];
  if (score == null) throw new Error(`unknown confidence: ${String(state)}`);
  return score;
}

/**
 * @param {number} score
 * @param {readonly number[]} [edges]
 * @returns {{ lo: number, hi: number, id: string }}
 */
export function bucketOf(score, edges = BIN_EDGES) {
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1) {
    throw new Error(`calibration score must be a number in [0, 1], got ${String(score)}`);
  }
  for (let i = 0; i < edges.length - 1; i++) {
    if (score >= edges[i] && (score < edges[i + 1] || i === edges.length - 2)) {
      return { lo: edges[i], hi: edges[i + 1], id: `${edges[i]}-${edges[i + 1]}` };
    }
  }
  throw new Error(`score ${score} is outside the bins`);
}

/**
 * @param {{ score: number, correct: boolean }[]} samples
 * @returns {{ lo: number, hi: number, n: number, meanScore: number | null, accuracy: number | null }[]}
 */
function bucketise(samples) {
  return BIN_EDGES.slice(0, -1).map((lo, i) => {
    const hi = BIN_EDGES[i + 1];
    const inside = samples.filter((sample) => bucketOf(sample.score).lo === lo && (sample.score < hi || hi === 1));
    if (!inside.length) return { lo, hi, n: 0, meanScore: null, accuracy: null };
    const meanScore = inside.reduce((sum, sample) => sum + sample.score, 0) / inside.length;
    const accuracy = inside.filter((sample) => sample.correct).length / inside.length;
    return { lo, hi, n: inside.length, meanScore: round(meanScore), accuracy: round(accuracy) };
  });
}

/**
 * A deterministic calibration artifact. ECE is the sample-weighted mean gap
 * between declared and observed accuracy; empty bins do not contribute.
 *
 * @param {{
 *   id: string,
 *   layer: 'T0' | 'T1' | 'T2' | 'T3',
 *   source: { corpus: string, version: string, note?: string },
 *   samples: { score: number, correct: boolean }[]
 * }} parts
 * @returns {Record<string, any>}
 */
export function calibrate({ id, layer, source, samples }) {
  if (typeof id !== 'string' || !id.trim()) throw new Error('calibration needs an id');
  if (!CORPUS_LAYERS.includes(layer)) throw new Error(`unknown corpus layer: ${String(layer)}`);
  if (!source || typeof source.corpus !== 'string' || !source.corpus || typeof source.version !== 'string' || !source.version) {
    throw new Error('calibration needs source.corpus and source.version');
  }
  if (!Array.isArray(samples) || samples.length === 0) throw new Error('calibration needs at least one sample');
  for (const sample of samples) {
    if (!sample || typeof sample !== 'object') throw new Error('a calibration sample must be an object');
    bucketOf(sample.score);
    if (typeof sample.correct !== 'boolean') throw new Error('a calibration sample needs a boolean correct');
  }

  const buckets = bucketise(samples);
  const total = samples.length;
  const ece = buckets.reduce((sum, bucket) => {
    if (!bucket.n || bucket.accuracy == null || bucket.meanScore == null) return sum;
    return sum + (bucket.n / total) * Math.abs(bucket.accuracy - bucket.meanScore);
  }, 0);

  const body = {
    schema: 'calibration/0',
    id,
    layer,
    source: { corpus: source.corpus, version: source.version, ...(source.note ? { note: source.note } : {}) },
    version: 1,
    samples: total,
    buckets,
    ece: round(ece),
  };
  const calibrationId = `cal_${sha256Hex(stableStringify(body)).slice(0, 16)}`;
  return { ...body, calibrationId };
}
