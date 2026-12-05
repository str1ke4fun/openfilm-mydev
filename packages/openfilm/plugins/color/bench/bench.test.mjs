// The synthetic bench (SPEC-015 §6.3): a seeded suite of truth looks over six materials, and the numbers the fitter
// keeps — operators, parameters, functional ΔE00, another scene, confidence and cost — where the fitter is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MATERIALS, materialOf, mulberry32, runSuite, truthLooks } from './synth.mjs';

test('the suite is deterministic, and its truth looks cover the four operator shapes', () => {
  assert.deepEqual(truthLooks(8, 7), truthLooks(8, 7));
  const shapes = [...new Set(truthLooks(24, 20261205).map((l) => l.shape))].sort();
  assert.deepEqual(shapes, ['all', 'cdl', 'hue', 'tone']);
  assert.deepEqual(materialOf('chart', mulberry32(3)), materialOf('chart', mulberry32(3)));
});

test('the synthetic suite: 20+ truth looks × 6 materials, and the fitter holds where it promises', () => {
  const report = runSuite({ looks: 24, seed: 20261205 });
  assert.equal(report.looks, 24);
  assert.deepEqual(report.materials, [...MATERIALS]);
  assert.equal(report.rows.length, 24 * MATERIALS.length);
  const m = report.metrics;
  /* the operators: a CDL is always there, so a miss is a tone or a hue curve named wrongly */
  assert.ok(m.operator.microF1 >= 0.7, `micro F1 ${m.operator.microF1}`);
  assert.ok(m.operator.recall >= 0.9, `recall ${m.operator.recall}`);
  /* the parameters, on the looks that are one operation */
  assert.ok(m.parameter.cdl && m.parameter.cdl.slope <= 0.1, `CDL slope ${m.parameter.cdl?.slope}`);
  assert.ok(m.parameter.tone && m.parameter.tone.amount <= 0.15, `tone ${m.parameter.tone?.amount}`);
  /* the fit in functional space: the median fit is close, and most fits are */
  assert.ok(m.functional.p50 <= 1, `p50 ${m.functional.p50}`);
  assert.ok(m.functional.p95 <= 2.5, `p95 ${m.functional.p95}`);
  assert.ok(m.functional.p95p90 <= 4.5, `p90 of p95 ${m.functional.p95p90}`);
  assert.ok(m.functional.residual3 <= 30, `rows over 3: ${m.functional.residual3}`);
  /* another scene of the class: the fit's parameters carry, within twice the same-scene error */
  assert.ok(m.generalization.within2x >= 0.9, `within 2× ${m.generalization.within2x}`);
  /* confidence is calibrated: ECE and the share of fits it accepts */
  assert.ok(m.calibration.ece <= 0.3, `ECE ${m.calibration.ece}`);
  assert.ok(m.calibration.accuracy >= 0.6, `accuracy ${m.calibration.accuracy}`);
  /* cost: a fit is tens of milliseconds on these scenes, not seconds */
  assert.ok(m.cost.fitMsWall <= 100, `fit ${m.cost.fitMsWall} ms`);
});
