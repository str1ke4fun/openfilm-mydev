// Two task views over one evidence set (SPEC-012 §7): the breakdown/acceptance verdict, the initial
// probe plan a card implies, and the apply plan whose report must carry both joint and palette distance.
import test from 'node:test';
import assert from 'node:assert/strict';
import { verdictOf, planBreakdown, planApply } from '../src/color-tasks.mjs';
import { paletteDistance } from '../src/caps/color/palette.mjs';

const fit = (meanDE, over5, p90 = 5.84) => ({ meanDE, over5, p90 });
const coverage = (fill) => ({ fill, samples: 720000, shots: 1 });

test('the acceptance table is the spec’s two rows and its floor', () => {
  /* B: mean 1.39, over5 1.4 %, fill 1.0 */
  const b = verdictOf({ fit: fit(1.39, 0.014), coverage: coverage(1) });
  assert.equal(b.verdict, 'accept');

  /* A: mean 2.60, over5 13.1 %, fill 0.974 — accepted with the tail named, not hidden */
  const a = verdictOf({ fit: fit(2.60, 0.131), coverage: coverage(0.974) });
  assert.equal(a.verdict, 'accept-tail');
  assert.ok(a.reasons.includes('tail-high'), String(a.reasons));

  /* §0.13: the ≤1.5 row needs ≥0.98 fill; 0.96 reaches the tail row, not plain acceptance */
  const thin = verdictOf({ fit: fit(1.39, 0.014), coverage: coverage(0.96) });
  assert.equal(thin.verdict, 'accept-tail');
  assert.ok(thin.reasons.includes('coverage-tail'), String(thin.reasons));

  /* the same good mean cannot be accepted when the cube was not covered */
  const uncovered = verdictOf({ fit: fit(1.39, 0.014), coverage: coverage(0.9) });
  assert.equal(uncovered.verdict, 'refuse');
  assert.ok(uncovered.reasons.includes('coverage-low'), String(uncovered.reasons));
  assert.deepEqual(uncovered.next, ['more-samples', 'per-shot']);

  /* past 3 ΔE with full coverage, a baked leaf is the allowed next step */
  const high = verdictOf({ fit: fit(3.5, 0.05), coverage: coverage(0.99) });
  assert.equal(high.verdict, 'refuse');
  assert.ok(high.next.includes('bake-lut'), String(high.next));
});

test('an unmeasured fit is refused, never rounded into acceptance', () => {
  const missing = verdictOf({ fit: null, coverage: coverage(1) });
  assert.equal(missing.verdict, 'refuse');
  assert.ok(missing.reasons.includes('residual-unknown'));
  const unknownFill = verdictOf({ fit: fit(1.39, 0.014), coverage: null });
  assert.equal(unknownFill.verdict, 'refuse');
  assert.ok(unknownFill.reasons.includes('coverage-unknown'));
});

test('a breakdown plan starts global and asks per-shot only when the card saw mixed shots', () => {
  const plain = planBreakdown({ warnings: ['single-shot'] });
  assert.equal(plain.mode, 'fitTree');
  assert.deepEqual(plain.caps, ['fitTree', 'evaluate', 'annotate', 'coverage']);

  const mixed = planBreakdown({ warnings: ['mixed-shots', 'sparse-highlights'] });
  assert.equal(mixed.mode, 'fitPerShot');
  assert.deepEqual(mixed.caps, ['fitTree', 'evaluate', 'annotate', 'coverage']);
  assert.deepEqual(mixed.deferred, ['fitPerShot']);
  assert.ok(mixed.reasons.includes('mixed-shots'));
});

test('an apply plan uses amount 0.75 and requires both distances', () => {
  const plan = planApply({
    sourceTree: { id: 'led-visualizer' },
    targetCard: { source: { sha256: 'b'.repeat(64) } },
  });
  assert.equal(plan.amount, 0.75);
  assert.ok(plan.caps.includes('anchor'));
  assert.deepEqual(plan.compare, ['joint', 'palette']);
  assert.equal(plan.amount, planApply({ sourceTree: { id: 'x' }, targetCard: {}, amount: 1 }).amount - 0.25);
});

test('palette distance is the symmetric nearest-neighbour mean, zero for the same palette', () => {
  const a = [{ lab: [50, 10, 0], share: 0.5 }, { lab: [70, 0, 20], share: 0.5 }];
  const b = [{ lab: [50, 10, 0], share: 0.5 }, { lab: [70, 0, 24], share: 0.5 }];
  assert.equal(paletteDistance(a, a), 0);
  const d = paletteDistance(a, b);
  assert.ok(d > 0 && d < 5, String(d));
  assert.equal(paletteDistance(a, b), paletteDistance(b, a));
  assert.ok(paletteDistance(a, [{ lab: [20, 0, 0] }]) > 10);
});
