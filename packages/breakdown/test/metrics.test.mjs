// Metrics test: known arrays, no media and no engine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { boundaryF1, charAccuracy, classAccuracy, iou, levenshtein, matchEvents, round } from '../bench/metrics.mjs';

test('boundary F1 counts a missing and a spurious boundary', () => {
  const r = boundaryF1([1, 2], [1.05, 3], 0.1);
  assert.equal(r.tp, 1);
  assert.equal(r.fp, 1);
  assert.equal(r.fn, 1);
  assert.equal(r.f1, 0.5);
});

test('boundary F1 is 1 for empty truth and empty prediction', () => {
  assert.equal(boundaryF1([], [], 0.1).f1, 1);
  assert.equal(boundaryF1([2], [], 0.1).f1, 0);
});

test('IoU is intersection over union', () => {
  assert.equal(iou([0, 2], [1, 3]), 0.333);
  assert.equal(iou([0, 2], [2, 2]), 0);
});

test('events match by overlap and report kind accuracy', () => {
  const r = matchEvents(
    [
      { t0: 3.9, t1: 4.4, kind: 'dissolve' },
      { t0: 9, t1: 9, kind: 'cut' },
    ],
    [
      { t0: 4, t1: 4.4, kind: 'dissolve' },
      { t0: 9, t1: 9, kind: 'cut' },
    ],
  );
  assert.equal(r.matched, 2);
  assert.deepEqual(r.missed, []);
  assert.deepEqual(r.extra, []);
  assert.equal(r.kindAccuracy, 1);
});

test('edit distance and character accuracy use code points', () => {
  assert.equal(levenshtein('kitten', 'sitting'), 3);
  assert.equal(charAccuracy('kitten', 'sitting'), 0.571);
  assert.equal(charAccuracy('字幕', '字幕'), 1);
});

test('class accuracy and rounding are plain ratios', () => {
  assert.equal(classAccuracy(['cut', 'fade', 'wipe'], ['cut', 'flash', 'wipe']), 0.667);
  assert.equal(round(1.23456, 2), 1.23);
});
