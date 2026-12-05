// Color-fidelity metrics: the Sharma et al. CIEDE2000 vectors, Lab round trips, identity cases, histogram
// intersection, 1D Wasserstein, global SSIM, quantiles, and temporal stability. Every fixture is synthetic so
// the expected numbers are computable by hand or come from the published table.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  deltaE00,
  histogram16,
  histogramIntersection,
  labToSrgb,
  pairMetrics,
  quantile,
  srgbToLab,
  ssim,
  temporal,
  unpairedMetrics,
  wasserstein1d,
} from './quality.mjs';

/** An 8-bit RGB image filled by one color, or by `fill(i)`. @param {number} width @param {number} height @param {[number, number, number] | ((i: number) => [number, number, number])} fill */
function image(width, height, fill) {
  const data = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    const [r, g, b] = typeof fill === 'function' ? fill(i) : fill;
    data[i * 3] = r;
    data[i * 3 + 1] = g;
    data[i * 3 + 2] = b;
  }
  return { width, height, data };
}

const approx = (actual, expected, tolerance, what = '') =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual} is not within ${tolerance} of ${expected}`);

test('deltaE00 reproduces the 34 Sharma et al. (2005) test vectors to 4 dp', () => {
  /** @type {[number, number, number, number, number, number, number][]} */
  const vectors = [
    [50.0, 2.6772, -79.7751, 50.0, 0.0, -82.7485, 2.0425],
    [50.0, 3.1571, -77.2803, 50.0, 0.0, -82.7485, 2.8615],
    [50.0, 2.8361, -74.02, 50.0, 0.0, -82.7485, 3.4412],
    [50.0, -1.3802, -84.2814, 50.0, 0.0, -82.7485, 1.0],
    [50.0, -1.1848, -84.8006, 50.0, 0.0, -82.7485, 1.0],
    [50.0, -0.9009, -85.5211, 50.0, 0.0, -82.7485, 1.0],
    [50.0, 0.0, 0.0, 50.0, -1.0, 2.0, 2.3669],
    [50.0, -1.0, 2.0, 50.0, 0.0, 0.0, 2.3669],
    [50.0, 2.49, -0.001, 50.0, -2.49, 0.0009, 7.1792],
    [50.0, 2.49, -0.001, 50.0, -2.49, 0.001, 7.1792],
    [50.0, 2.49, -0.001, 50.0, -2.49, 0.0011, 7.2195],
    [50.0, 2.49, -0.001, 50.0, -2.49, 0.0012, 7.2195],
    [50.0, -0.001, 2.49, 50.0, 0.0009, -2.49, 4.8045],
    [50.0, -0.001, 2.49, 50.0, 0.001, -2.49, 4.8045],
    [50.0, -0.001, 2.49, 50.0, 0.0011, -2.49, 4.7461],
    [50.0, 2.5, 0.0, 50.0, 0.0, -2.5, 4.3065],
    [50.0, 2.5, 0.0, 73.0, 25.0, -18.0, 27.1492],
    [50.0, 2.5, 0.0, 61.0, -5.0, 29.0, 22.8977],
    [50.0, 2.5, 0.0, 56.0, -27.0, -3.0, 31.903],
    [50.0, 2.5, 0.0, 58.0, 24.0, 15.0, 19.4535],
    [50.0, 2.5, 0.0, 50.0, 3.1736, 0.5854, 1.0],
    [50.0, 2.5, 0.0, 50.0, 3.2972, 0.0, 1.0],
    [50.0, 2.5, 0.0, 50.0, 1.8634, 0.5757, 1.0],
    [50.0, 2.5, 0.0, 50.0, 3.2592, 0.335, 1.0],
    [60.2574, -34.0099, 36.2677, 60.4626, -34.1751, 39.4387, 1.2644],
    [63.0109, -31.0961, -5.8663, 62.8187, -29.7946, -4.0864, 1.263],
    [61.2901, 3.7196, -5.3901, 61.4292, 2.248, -4.962, 1.8731],
    [35.0831, -44.1164, 3.7933, 35.0232, -40.0716, 1.5901, 1.8645],
    [22.7233, 20.0904, -46.694, 23.0331, 14.973, -42.5619, 2.0373],
    [36.4612, 47.858, 18.3852, 36.2715, 50.5065, 21.2231, 1.4146],
    [90.8027, -2.0831, 1.441, 91.1528, -1.6435, 0.0447, 1.4441],
    [90.9257, -0.5406, -0.9208, 88.6381, -0.8985, -0.7239, 1.5381],
    [6.7747, -0.2908, -2.4247, 5.8714, -0.0985, -2.2286, 0.6377],
    [2.0776, 0.0795, -1.135, 0.9033, -0.0636, -0.5514, 0.9082],
  ];
  for (const [L1, a1, b1, L2, a2, b2, expected] of vectors) {
    const actual = deltaE00({ L: L1, a: a1, b: b1 }, { L: L2, a: a2, b: b2 });
    assert.equal(Number(actual.toFixed(4)), expected, `${L1},${a1},${b1} vs ${L2},${a2},${b2}`);
  }
});

test('srgbToLab uses D65 and labToSrgb inverts it for in-gamut colors', () => {
  const black = srgbToLab(0, 0, 0);
  approx(black.L, 0, 1e-12, 'black L');
  approx(black.a, 0, 1e-12, 'black a');
  approx(black.b, 0, 1e-12, 'black b');

  const white = srgbToLab(1, 1, 1);
  approx(white.L, 100, 1e-3, 'white L');
  approx(white.a, 0, 1e-4, 'white a');
  approx(white.b, 0, 1e-4, 'white b');

  const red = srgbToLab(1, 0, 0);
  approx(red.L, 53.2408, 1e-3, 'red L');
  approx(red.a, 80.0925, 1e-3, 'red a');
  approx(red.b, 67.2032, 1e-3, 'red b');

  for (const rgb of [[0, 0, 0], [1, 1, 1], [0.2, 0.4, 0.6], [0.9, 0.1, 0.05], [0.5, 0.5, 0.5]]) {
    const back = labToSrgb(srgbToLab(rgb[0], rgb[1], rgb[2]));
    for (let c = 0; c < 3; c++) approx(back[c === 0 ? 'r' : c === 1 ? 'g' : 'b'], rgb[c], 1e-6, `round trip ${rgb}`);
  }
});

test('quantile interpolates sorted samples and is NaN for an empty list', () => {
  const sorted = [1, 2, 3, 4];
  assert.equal(quantile(sorted, 0), 1);
  assert.equal(quantile(sorted, 0.25), 1.75);
  assert.equal(quantile(sorted, 0.5), 2.5);
  assert.equal(quantile(sorted, 1), 4);
  assert.equal(quantile([7], 0.9), 7);
  assert.ok(Number.isNaN(quantile([], 0.5)));
  assert.equal(quantile(sorted, -1), 1);
  assert.equal(quantile(sorted, 2), 4);
});

test('pairMetrics is exactly identity on identical images', () => {
  const img = image(7, 5, (i) => [(i * 13) % 256, (i * 47) % 256, (i * 91) % 256]);
  const metrics = pairMetrics(img, img);
  for (const key of ['p50', 'p90', 'p95', 'p99', 'mean']) assert.equal(metrics.deltaE00[key], 0, key);
  assert.equal(metrics.deltaE00.over2, 0);
  assert.equal(metrics.deltaE00.over5, 0);
  assert.equal(metrics.ssim, 1);
  assert.deepEqual(metrics.lab.reference, metrics.lab.candidate);
});

test('pairMetrics predicts a small uniform darkening, and a bigger one is larger', () => {
  const mid = image(8, 8, [128, 128, 128]);
  const slightly = image(8, 8, [120, 120, 120]);
  const much = image(8, 8, [64, 64, 64]);

  const expected = deltaE00(srgbToLab(128 / 255, 128 / 255, 128 / 255), srgbToLab(120 / 255, 120 / 255, 120 / 255));
  assert.ok(expected > 2 && expected < 5, `a 8-code darkening is a visible but small Delta E (${expected})`);

  const small = pairMetrics(mid, slightly);
  approx(small.deltaE00.p50, expected, 1e-9, 'p50');
  approx(small.deltaE00.mean, expected, 1e-9, 'mean');
  assert.equal(small.deltaE00.over2, 1);
  assert.equal(small.deltaE00.over5, 0);
  assert.ok(small.ssim < 1 && small.ssim > 0.99, `SSIM ${small.ssim} for a small change`);

  const large = pairMetrics(mid, much);
  assert.ok(large.deltaE00.mean > small.deltaE00.mean);
  assert.equal(large.deltaE00.over5, 1);
  assert.ok(large.ssim < small.ssim);
});

test('pairMetrics exposes per-channel Lab quantiles and rejects a size mismatch', () => {
  const a = image(4, 4, (i) => [i * 15, 255 - i * 15, 128]);
  const b = image(4, 4, (i) => [255 - i * 15, i * 15, 128]);
  const m = pairMetrics(a, b);
  for (const side of ['reference', 'candidate']) {
    for (const channel of ['L', 'a', 'b']) {
      const q = m.lab[side][channel];
      assert.ok(q.p10 <= q.p50 && q.p50 <= q.p90, `${side}.${channel} is ordered`);
    }
  }
  assert.throws(() => pairMetrics(image(2, 2, [0, 0, 0]), image(3, 2, [0, 0, 0])), /same/i);
});

test('histogram16 normalizes to one and identical images intersect fully', () => {
  const img = image(6, 4, (i) => [(i * 11) % 256, (i * 37) % 256, (i * 71) % 256]);
  const h = histogram16(img);
  assert.ok(h instanceof Float64Array);
  assert.equal(h.length, 16 ** 3);
  approx([...h].reduce((sum, v) => sum + v, 0), 1, 1e-12, 'sum');

  const same = histogram16(img);
  approx(histogramIntersection(h, same), 1, 1e-12, 'self intersection');
  assert.throws(() => histogramIntersection(new Float64Array(8), new Float64Array(27)), /same/i);
});

test('a constant color lands in exactly one histogram bin', () => {
  const h = histogram16(image(3, 3, [200, 100, 50]));
  assert.equal([...h].filter((v) => v > 0).length, 1);
  assert.equal([...h].filter((v) => v > 0)[0], 1);
});

test('wasserstein1d is zero for identical samples and exact for simple steps', () => {
  assert.equal(wasserstein1d([1, 2, 3], [1, 2, 3]), 0);
  assert.equal(wasserstein1d([], []), 0);
  approx(wasserstein1d([0, 1], [0, 2]), 0.5, 1e-12, 'half a step');
  approx(wasserstein1d([0], [0, 2]), 1, 1e-12, 'unequal counts');
  approx(wasserstein1d([4, 1, 3], [0, 2, 5]), 1, 1e-12, 'sorted before integrating');
});

test('ssim is one for identity and near zero for opposite constants', () => {
  const img = image(9, 7, (i) => [(i * 29) % 256, (i * 53) % 256, (i * 17) % 256]);
  assert.equal(ssim(img, img), 1);
  const white = image(4, 4, [255, 255, 255]);
  const black = image(4, 4, [0, 0, 0]);
  const C1 = 0.01 ** 2;
  approx(ssim(white, black), C1 / (1 + C1), 1e-12, 'constant extremes');
});

test('unpairedMetrics reports distribution distance and is zero for identical images', () => {
  const red = image(4, 4, [255, 0, 0]);
  const blue = image(4, 4, [0, 0, 255]);

  const same = unpairedMetrics(red, red);
  approx(same.histogram.distance, 0, 1e-12, 'identity distance');
  for (const channel of ['L', 'a', 'b']) assert.equal(same.wasserstein[channel], 0, channel);
  assert.deepEqual(same.lab.reference, same.lab.candidate);

  const different = unpairedMetrics(red, blue);
  assert.ok(different.histogram.distance > 0 && different.histogram.distance <= 1);
  assert.ok(different.wasserstein.L > 0, 'red is lighter than blue');
  assert.ok(different.wasserstein.b > 0, 'red and blue are far apart in b*');
  approx(different.lab.reference.L.p50, srgbToLab(1, 0, 0).L, 1e-9, 'red L');
  approx(different.lab.candidate.L.p50, srgbToLab(0, 0, 1).L, 1e-9, 'blue L');
});

test('temporal summarizes a known series and returns nulls when empty', () => {
  const t = temporal([0, 2, 1]);
  assert.equal(t.mean, 1);
  approx(t.std, Math.sqrt(2 / 3), 1e-12, 'population std');
  assert.equal(t.maxJump, 2);
  assert.deepEqual(temporal([5]), { mean: 5, std: 0, maxJump: 0 });
  assert.deepEqual(temporal([]), { mean: null, std: null, maxJump: null });
});
