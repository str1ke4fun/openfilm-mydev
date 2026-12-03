// The motion core: corners survive a translation and a zoom, and RANSAC keeps
// the rigid majority when a fifth of the pairs are garbage.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resizeBox } from '../src/vision/gray.mjs';
import { cornerPoints, fitSimilarity, ransacSimilarity, trackLK } from '../src/vision/flow.mjs';
import { clusterBoxes } from '../src/vision/tracks.mjs';

const W = 160;
const H = 90;

/** A deterministic textured image: corners everywhere, no flat regions. */
function texture(w = W, h = H) {
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const value =
        0.5 +
        0.2 * Math.sin(x * 0.37 + y * 0.11) +
        0.15 * Math.sin(x * 0.13 - y * 0.29 + 1.7) +
        0.1 * Math.cos(x * 0.71 + y * 0.53);
      out[y * w + x] = Math.min(1, Math.max(0, value));
    }
  }
  return out;
}

/** Shift a texture right by `dx` and down by `dy`, wrapping around. */
function shifted(src, dx, dy, w = W, h = H) {
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      out[y * w + x] = src[((y - dy + h) % h) * w + ((x - dx + w) % w)];
    }
  }
  return out;
}

/** Zoom a texture about its centre by `scale`, sampling bilinearly. */
function zoomed(src, scale, w = W, h = H) {
  const out = new Float32Array(w * h);
  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const sx = (x - cx) / scale + cx;
      const sy = (y - cy) / scale + cy;
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      const at = (px, py) => src[Math.min(h - 1, Math.max(0, py)) * w + Math.min(w - 1, Math.max(0, px))];
      out[y * w + x] =
        at(x0, y0) * (1 - fx) * (1 - fy) +
        at(x0 + 1, y0) * fx * (1 - fy) +
        at(x0, y0 + 1) * (1 - fx) * fy +
        at(x0 + 1, y0 + 1) * fx * fy;
    }
  }
  return out;
}

test('a 3px translation is tracked to better than half a pixel', () => {
  const prev = texture();
  const next = shifted(prev, 3, 0);
  const points = cornerPoints(prev, W, H);
  assert.ok(points.length > 30, `expected corners, got ${points.length}`);
  const tracks = trackLK(prev, next, W, H, points);
  const src = [];
  const dst = [];
  tracks.forEach((track, index) => {
    if (!track.ok) return;
    src.push(points[index]);
    dst.push({ x: track.x, y: track.y });
  });
  const model = ransacSimilarity(src, dst);
  assert.ok(model, 'RANSAC should find a transform');
  const errors = src.map((point) =>
    Math.hypot(model.scale * point.x + model.tx - (point.x + 3), model.scale * point.y + model.ty - point.y),
  ).sort((a, b) => a - b);
  const median = errors[Math.floor(errors.length / 2)];
  assert.ok(median < 0.5, `median displacement error ${median.toFixed(2)}px`);
});

test('a 1.05x zoom is recovered within 2%', () => {
  const prev = texture();
  const next = zoomed(prev, 1.05);
  const points = cornerPoints(prev, W, H).filter((point) => Math.hypot(point.x - W / 2, point.y - H / 2) < 45);
  const tracks = trackLK(prev, next, W, H, points);
  const src = [];
  const dst = [];
  tracks.forEach((track, index) => {
    if (!track.ok) return;
    src.push(points[index]);
    dst.push({ x: track.x, y: track.y });
  });
  const model = ransacSimilarity(src, dst);
  assert.ok(model, 'RANSAC should find a transform');
  assert.ok(Math.abs(model.scale - 1.05) < 1.05 * 0.02, `scale ${model.scale.toFixed(3)}`);
});

test('RANSAC keeps the rigid majority with 20% outliers', () => {
  const src = [];
  const dst = [];
  let seed = 3;
  const random = () => {
    seed = (1664525 * seed + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  for (let i = 0; i < 50; i++) {
    const point = { x: random() * 100, y: random() * 80 };
    src.push(point);
    if (i < 10) dst.push({ x: random() * 100, y: random() * 80 });
    else dst.push({ x: point.x + 2, y: point.y - 1 });
  }
  const model = ransacSimilarity(src, dst);
  assert.ok(model);
  assert.ok(model.inlierRatio > 0.7, `inlier ratio ${model.inlierRatio.toFixed(2)}`);
  assert.ok(Math.abs(model.tx - 2) < 0.2, `tx ${model.tx.toFixed(2)}`);
  assert.ok(Math.abs(model.ty + 1) < 0.2, `ty ${model.ty.toFixed(2)}`);
});

test('fitSimilarity composes scale, rotation and translation', () => {
  const src = [
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 0, y: 10 },
  ];
  const model = fitSimilarity(src, src.map((point) => ({ x: 2 * point.y + 5, y: -2 * point.x + 3 })));
  assert.ok(model);
  assert.ok(Math.abs(model.scale - 2) < 1e-9);
  assert.ok(Math.abs(model.rotation + Math.PI / 2) < 1e-9);
  assert.ok(Math.abs(model.tx - 5) < 1e-9);
  assert.ok(Math.abs(model.ty - 3) < 1e-9);
});

test('clusterBoxes joins overlapping boxes and splits a long gap', () => {
  const tracks = clusterBoxes(
    [
      { t: 0, x: 10, y: 10, w: 20, h: 20 },
      { t: 0.1, x: 11, y: 10, w: 20, h: 20 },
      { t: 0.2, x: 12, y: 11, w: 20, h: 20 },
      { t: 2, x: 60, y: 40, w: 10, h: 10 },
    ],
    { iou: 0.5, gap: 0.5 },
  );
  assert.equal(tracks.length, 2);
  assert.equal(tracks[0].frames, 3);
  assert.ok(Math.abs(tracks[0].t0 - 0) < 1e-9);
  assert.ok(Math.abs(tracks[0].t1 - 0.2) < 1e-9);
  assert.equal(tracks[1].frames, 1);
});

test('resizeBox averages an exact 2x reduction', () => {
  const src = Float32Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  const out = resizeBox(src, 4, 4, 2, 2);
  assert.deepEqual([...out], [2.5, 4.5, 10.5, 12.5]);
});
