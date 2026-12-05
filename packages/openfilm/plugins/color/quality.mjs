// @ts-check
/**
 * Color-fidelity metrics for a look (SPEC-015 §5.7): paired frames compared per pixel with CIEDE2000 in CIELAB
 * and global SSIM on luma, and unpaired material compared as Lab quantiles, a 16^3 Lab histogram, and per-channel
 * 1D Wasserstein distances. Temporal stability of any per-frame scalar is summarized separately.
 *
 * Limits on purpose:
 * - Images are 8-bit sRGB (`{width, height, data}`, three RGB bytes a pixel, row-major). Alpha, gamma metadata,
 *   and other input spaces are the caller's job: nothing here reads a file or a color-management chain.
 * - CIEDE2000 assumes large uniform patches; applied per pixel it over-penalizes spatial misalignment.
 * - SSIM is global (one window over the whole image), not the local windowed variant, and does not resize;
 *   callers compare at a common resolution (the spec's 480p).
 * - The Lab histogram uses fixed domains: L [0, 100], a/b [-128, 128). Wasserstein is per channel in Lab units.
 *
 * Lab conversion and CIEDE2000 reuse the vendored breakdown evaluator so this package shares the pipeline's
 * D65 white point (X=0.95047, Y=1, Z=1.08883) and sRGB primaries.
 */
import {
  deltaE00 as ciede2000,
  labToSrgb as labToSrgbChannels,
  rgbToLab,
} from '../../vendor/breakdown/src/evaluator/reference.mjs';

/** @typedef {{L: number, a: number, b: number}} Lab */
/**
 * An 8-bit RGB image: row-major, three bytes a pixel.
 * @typedef {{width: number, height: number, data: ArrayLike<number>}} Image
 */
/** @typedef {{p10: number, p50: number, p90: number}} ChannelQuantiles */
/** @typedef {{L: ChannelQuantiles, a: ChannelQuantiles, b: ChannelQuantiles}} LabSummary */
/** @typedef {{p50: number, p90: number, p95: number, p99: number, over2: number, over5: number, mean: number}} DeltaEStats */

// The histogram's fixed Lab domains, in the units rgbToLab returns.
const L_RANGE = [0, 100];
const AB_RANGE = [-128, 128];

/**
 * sRGB 0–1 to CIELAB (D65, standard sRGB primaries).
 * @param {number} r
 * @param {number} g
 * @param {number} b
 * @returns {Lab}
 */
export function srgbToLab(r, g, b) {
  return rgbToLab(r, g, b, { L: 0, a: 0, b: 0 });
}

/**
 * CIELAB (D65) back to sRGB 0–1. Channels are clamped to the displayable range, so a round trip through
 * `srgbToLab` is exact only for colors inside the sRGB gamut.
 * @param {Lab} lab
 * @returns {{r: number, g: number, b: number}}
 */
export function labToSrgb(lab) {
  const [r, g, b] = labToSrgbChannels(lab.L, lab.a, lab.b);
  return { r, g, b };
}

/**
 * CIEDE2000 with kL = kC = kH = 1 (Sharma et al. 2005).
 * @param {Lab} lab1
 * @param {Lab} lab2
 * @returns {number}
 */
export function deltaE00(lab1, lab2) {
  return ciede2000(lab1.L, lab1.a, lab1.b, lab2.L, lab2.a, lab2.b);
}

/**
 * A quantile of an ascending-sorted numeric sample, linearly interpolated between closest ranks. q is clamped
 * to [0, 1]; an empty sample gives NaN.
 * @param {ArrayLike<number>} sorted
 * @param {number} q
 * @returns {number}
 */
export function quantile(sorted, q) {
  const n = sorted.length;
  if (!n) return NaN;
  const p = Math.min(1, Math.max(0, q)) * (n - 1);
  const lo = Math.floor(p);
  const hi = Math.ceil(p);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (p - lo);
}

/** @param {Image} image @param {string} name */
function assertImage(image, name) {
  if (!image || typeof image !== 'object') throw new TypeError(`${name} must be an image object`);
  const { width, height, data } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`${name} needs positive integer width and height`);
  }
  if (!data || typeof data.length !== 'number' || data.length !== width * height * 3) {
    throw new Error(`${name}.data must hold width * height * 3 RGB bytes`);
  }
}

/** @param {Image} a @param {Image} b @param {string} what */
function assertSameSize(a, b, what) {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(`${what} must have the same width and height`);
  }
}

/** Rec.709 luma of one 8-bit RGB pixel, 0–1. @param {ArrayLike<number>} data @param {number} i */
const lumaAt = (data, i) => (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255;

/**
 * Every pixel of `image` as Lab, one array per channel.
 * @param {Image} image
 * @returns {{L: number[], a: number[], b: number[]}}
 */
function labChannels(image) {
  const { width, height, data } = image;
  const n = width * height;
  const L = new Array(n);
  const a = new Array(n);
  const b = new Array(n);
  const lab = { L: 0, a: 0, b: 0 };
  for (let i = 0; i < n; i++) {
    rgbToLab(data[i * 3] / 255, data[i * 3 + 1] / 255, data[i * 3 + 2] / 255, lab);
    L[i] = lab.L;
    a[i] = lab.a;
    b[i] = lab.b;
  }
  return { L, a, b };
}

/**
 * p10/p50/p90 of each Lab channel. This is an unpaired reading: the distribution of one image on its own.
 * @param {{L: number[], a: number[], b: number[]}} channels
 * @returns {LabSummary}
 */
function summarize(channels) {
  const of = (values) => {
    const sorted = Float64Array.from(values).sort();
    return { p10: quantile(sorted, 0.1), p50: quantile(sorted, 0.5), p90: quantile(sorted, 0.9) };
  };
  return { L: of(channels.L), a: of(channels.a), b: of(channels.b) };
}

/**
 * Paired comparison of two same-sized frames.
 * @param {Image} reference
 * @param {Image} candidate
 * @returns {{deltaE00: DeltaEStats, ssim: number, lab: {reference: LabSummary, candidate: LabSummary}}}
 */
export function pairMetrics(reference, candidate) {
  assertImage(reference, 'reference');
  assertImage(candidate, 'candidate');
  assertSameSize(reference, candidate, 'paired images');

  const n = reference.width * reference.height;
  const ref = labChannels(reference);
  const cand = labChannels(candidate);
  // CIEDE2000 over the same pixel indices; both channel sets were built row-major.
  const deltas = new Float64Array(n);
  let sum = 0;
  let over2 = 0;
  let over5 = 0;
  for (let i = 0; i < n; i++) {
    const d = ciede2000(ref.L[i], ref.a[i], ref.b[i], cand.L[i], cand.a[i], cand.b[i]);
    deltas[i] = d;
    sum += d;
    if (d > 2) over2++;
    if (d > 5) over5++;
  }
  const sorted = deltas.sort();
  return {
    deltaE00: {
      p50: quantile(sorted, 0.5),
      p90: quantile(sorted, 0.9),
      p95: quantile(sorted, 0.95),
      p99: quantile(sorted, 0.99),
      over2: over2 / n,
      over5: over5 / n,
      mean: sum / n,
    },
    ssim: ssim(reference, candidate),
    lab: { reference: summarize(ref), candidate: summarize(cand) },
  };
}

/** @param {number} value @param {number} min @param {number} max @param {number} bins */
function binOf(value, min, max, bins) {
  const i = Math.floor(((value - min) / (max - min)) * bins);
  return i < 0 ? 0 : i >= bins ? bins - 1 : i;
}

/**
 * A normalized 3D color histogram, L-major: index `(l * bins + a) * bins + b`. Each bin is a fraction of the
 * pixels, so the bins sum to 1.
 * - `space: 'lab'`: fixed domains L [0, 100] and a/b [-128, 128).
 * - `space: 'rgb'`: raw code values [0, 256) per channel.
 * @param {Image} image
 * @param {{bins?: number, space?: 'lab' | 'rgb'}} [options]
 * @returns {Float64Array}
 */
export function histogram16(image, { bins = 16, space = 'lab' } = {}) {
  assertImage(image, 'image');
  if (!Number.isInteger(bins) || bins < 1) throw new Error('bins must be a positive integer');
  const size = bins * bins * bins;
  const hist = new Float64Array(size);
  const n = image.width * image.height;
  const { data } = image;
  if (space === 'lab') {
    const lab = { L: 0, a: 0, b: 0 };
    for (let i = 0; i < n; i++) {
      rgbToLab(data[i * 3] / 255, data[i * 3 + 1] / 255, data[i * 3 + 2] / 255, lab);
      const l = binOf(lab.L, L_RANGE[0], L_RANGE[1], bins);
      const a = binOf(lab.a, AB_RANGE[0], AB_RANGE[1], bins);
      const b = binOf(lab.b, AB_RANGE[0], AB_RANGE[1], bins);
      hist[(l * bins + a) * bins + b]++;
    }
  } else if (space === 'rgb') {
    for (let i = 0; i < n; i++) {
      const r = binOf(data[i * 3], 0, 256, bins);
      const g = binOf(data[i * 3 + 1], 0, 256, bins);
      const b = binOf(data[i * 3 + 2], 0, 256, bins);
      hist[(r * bins + g) * bins + b]++;
    }
  } else {
    throw new Error(`unknown histogram space: ${space}`);
  }
  for (let i = 0; i < size; i++) hist[i] /= n;
  return hist;
}

/**
 * Histogram intersection: the sum of the per-bin minima, 0–1 for normalized histograms.
 * @param {ArrayLike<number>} a
 * @param {ArrayLike<number>} b
 * @returns {number}
 */
export function histogramIntersection(a, b) {
  if (a.length !== b.length) throw new Error('histograms must have the same number of bins');
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.min(a[i], b[i]);
  return sum;
}

/**
 * 1D Wasserstein-1 (earth mover's distance) between two numeric samples, exact for equal counts. It is the
 * integral of the absolute CDF difference; samples are sorted first and no binning is involved. Two empty
 * samples are 0; one empty sample has no defined distance and gives NaN.
 * @param {ArrayLike<number>} a
 * @param {ArrayLike<number>} b
 * @returns {number}
 */
export function wasserstein1d(a, b) {
  if (!a.length && !b.length) return 0;
  if (!a.length || !b.length) return NaN;
  const left = Float64Array.from(a).sort();
  const right = Float64Array.from(b).sort();
  let i = 0;
  let j = 0;
  let distance = 0;
  let previous = Math.min(left[0], right[0]);
  while (i < left.length || j < right.length) {
    const next = Math.min(i < left.length ? left[i] : Infinity, j < right.length ? right[j] : Infinity);
    // Between two neighbouring sample values both CDFs are flat, so the integral is a rectangle.
    distance += Math.abs(i / left.length - j / right.length) * (next - previous);
    previous = next;
    while (i < left.length && left[i] === next) i++;
    while (j < right.length && right[j] === next) j++;
  }
  return distance;
}

/**
 * Global SSIM on luma (Rec.709 weights on gamma-encoded 0–1 values), C1 = (0.01)^2 and C2 = (0.03)^2.
 * Moment estimates use the population divisor, and identity images score exactly 1.
 * @param {Image} a
 * @param {Image} b
 * @returns {number}
 */
export function ssim(a, b) {
  assertImage(a, 'a');
  assertImage(b, 'b');
  assertSameSize(a, b, 'SSIM images');
  const n = a.width * a.height;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (let i = 0, p = 0; i < n; i++, p += 3) {
    const x = lumaAt(a.data, p);
    const y = lumaAt(b.data, p);
    sx += x;
    sy += y;
    sxx += x * x;
    syy += y * y;
    sxy += x * y;
  }
  const mx = sx / n;
  const my = sy / n;
  const vx = Math.max(0, sxx / n - mx * mx);
  const vy = Math.max(0, syy / n - my * my);
  const cxy = sxy / n - mx * my;
  const C1 = 0.01 ** 2;
  const C2 = 0.03 ** 2;
  return ((2 * mx * my + C1) * (2 * cxy + C2)) / ((mx * mx + my * my + C1) * (vx + vy + C2));
}

/**
 * Unpaired comparison: each image's Lab quantiles, the distance between their 16^3 Lab histograms
 * (1 - intersection), and per-channel 1D Wasserstein distances in Lab units.
 * @param {Image} reference
 * @param {Image} candidate
 * @returns {{lab: {reference: LabSummary, candidate: LabSummary}, histogram: {distance: number}, wasserstein: {L: number, a: number, b: number}}}
 */
export function unpairedMetrics(reference, candidate) {
  assertImage(reference, 'reference');
  assertImage(candidate, 'candidate');
  const ref = labChannels(reference);
  const cand = labChannels(candidate);
  const distance = 1 - histogramIntersection(histogram16(reference), histogram16(candidate));
  return {
    lab: { reference: summarize(ref), candidate: summarize(cand) },
    histogram: { distance: Math.max(0, distance) },
    wasserstein: {
      L: wasserstein1d(ref.L, cand.L),
      a: wasserstein1d(ref.a, cand.a),
      b: wasserstein1d(ref.b, cand.b),
    },
  };
}

/**
 * Temporal stability of a per-frame scalar (for example ΔE00 p50 or SSIM): its mean, population standard
 * deviation, and the largest absolute frame-to-frame jump. An empty series has no numbers, so all are null.
 * @param {number[]} series
 * @returns {{mean: number | null, std: number | null, maxJump: number | null}}
 */
export function temporal(series) {
  const n = series.length;
  if (!n) return { mean: null, std: null, maxJump: null };
  let sum = 0;
  let maxJump = 0;
  for (let i = 0; i < n; i++) {
    sum += series[i];
    if (i) maxJump = Math.max(maxJump, Math.abs(series[i] - series[i - 1]));
  }
  const mean = sum / n;
  let variance = 0;
  for (const value of series) variance += (value - mean) ** 2;
  return { mean, std: Math.sqrt(variance / n), maxJump };
}
