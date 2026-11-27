// Bench metrics. Small, dependency-free, and testable on their own: a bench
// that scores itself wrongly is worse than no bench.

/** @param {number} x @param {number} [digits] */
export const round = (x, digits = 3) => {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
};

/**
 * Greedy one-to-one boundary match within `tol` seconds.
 * @param {number[]} predicted
 * @param {number[]} truth
 * @param {number} [tol]
 * @returns {{ tp: number, fp: number, fn: number, precision: number, recall: number, f1: number }}
 */
export function boundaryF1(predicted, truth, tol = 0.1) {
  const pred = [...predicted].filter(Number.isFinite).sort((a, b) => a - b);
  const want = [...truth].filter(Number.isFinite).sort((a, b) => a - b);
  const used = new Set();
  let tp = 0;
  for (const t of pred) {
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < want.length; i++) {
      if (used.has(i)) continue;
      const d = Math.abs(want[i] - t);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    if (best >= 0 && bestD <= tol) {
      used.add(best);
      tp++;
    }
  }
  const fp = pred.length - tp;
  const fn = want.length - tp;
  const precision = pred.length ? tp / pred.length : want.length ? 0 : 1;
  const recall = want.length ? tp / want.length : pred.length ? 0 : 1;
  const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
  return { tp, fp, fn, precision: round(precision), recall: round(recall), f1: round(f1) };
}

/**
 * Interval intersection over union; 0 when either is empty.
 * @param {[number, number]} a
 * @param {[number, number]} b
 */
export function iou(a, b) {
  const lo = Math.max(a[0], b[0]);
  const hi = Math.min(a[1], b[1]);
  const inter = Math.max(0, hi - lo);
  const union = Math.max(a[1], b[1]) - Math.min(a[0], b[0]);
  return union > 0 ? round(inter / union) : 0;
}

/**
 * Greedy event match by time overlap (or by centre distance when both are
 * zero-length). Matching a kind is reported separately.
 * @param {{t0:number,t1:number,kind?:string}[]} predicted
 * @param {{t0:number,t1:number,kind?:string}[]} truth
 * @param {{ tol?: number }} [options]
 * @returns {{
 *   pairs: {predicted: any, truth: any, overlap: number}[],
 *   missed: any[], extra: any[],
 *   kindAccuracy: number, matched: number
 * }}
 */
export function matchEvents(predicted, truth, { tol = 0.2 } = {}) {
  const used = new Set();
  /** @type {{predicted: any, truth: any, overlap: number}[]} */
  const pairs = [];
  for (const p of predicted) {
    let best = -1;
    let bestScore = -Infinity;
    for (let i = 0; i < truth.length; i++) {
      if (used.has(i)) continue;
      const q = truth[i];
      const overlap = Math.max(0, Math.min(p.t1, q.t1) - Math.max(p.t0, q.t0));
      const centre = Math.abs((p.t0 + p.t1) / 2 - (q.t0 + q.t1) / 2);
      const score = overlap > 0 ? overlap * 10 : -centre;
      if (score > bestScore && (overlap > 0 || centre <= tol)) {
        bestScore = score;
        best = i;
      }
    }
    if (best >= 0) {
      used.add(best);
      pairs.push({ predicted: p, truth: truth[best], overlap: round(Math.min(p.t1, truth[best].t1) - Math.max(p.t0, truth[best].t0)) });
    }
  }
  const matchedKinds = pairs.filter((pair) => pair.predicted.kind === pair.truth.kind).length;
  return {
    pairs,
    missed: truth.filter((_, i) => !used.has(i)),
    extra: predicted.filter((p) => !pairs.some((pair) => pair.predicted === p)),
    kindAccuracy: pairs.length ? round(matchedKinds / pairs.length) : 0,
    matched: pairs.length,
  };
}

/**
 * Levenshtein distance between two strings, by code point.
 * @param {string} a
 * @param {string} b
 */
export function levenshtein(a, b) {
  const left = Array.from(a);
  const right = Array.from(b);
  const prev = new Array(right.length + 1);
  for (let j = 0; j <= right.length; j++) prev[j] = j;
  for (let i = 1; i <= left.length; i++) {
    let diagonal = prev[0];
    prev[0] = i;
    for (let j = 1; j <= right.length; j++) {
      const above = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diagonal + (left[i - 1] === right[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return prev[right.length];
}

/**
 * Character accuracy: 1 - edit distance / longer length.
 * @param {string} predicted
 * @param {string} truth
 */
export function charAccuracy(predicted, truth) {
  const a = Array.from(predicted ?? '');
  const b = Array.from(truth ?? '');
  const length = Math.max(a.length, b.length);
  if (!length) return 1;
  return round(1 - levenshtein(String(predicted ?? ''), String(truth ?? '')) / length);
}

/**
 * How often a predicted class lands in the truth class across cases.
 * @param {string[]} predicted
 * @param {string[]} truth
 */
export function classAccuracy(predicted, truth) {
  const n = Math.min(predicted.length, truth.length);
  if (!n) return 0;
  let ok = 0;
  for (let i = 0; i < n; i++) if (predicted[i] === truth[i]) ok++;
  return round(ok / n);
}
