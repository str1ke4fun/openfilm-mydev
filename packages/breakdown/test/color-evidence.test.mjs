// The color evidence bench (SPEC-012 §8, plan M4): the controlled scenes recover the tags their
// paint declares, piecewise-constant scenes fit near-exactly, no nearly-empty cube is accepted —
// and the report is deterministic, because it is committed as the spec's quoted evidence.
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { runBench } from '../bench/color-evidence.mjs';

/** @type {Awaited<ReturnType<typeof runBench>>} */
let bench;
before(async () => {
  bench = await runBench();
});

test('every declared card cell is recovered on the controlled scenes', () => {
  assert.equal(bench.summary.agreement.matched, bench.summary.agreement.total);
  assert.equal(bench.summary.agreement.rate, 1);
  assert.equal(bench.summary.agreement.total, 44);
  const misses = bench.scenes.flatMap((s) => s.agreement.marks.filter((m) => !m.ok).map((m) => `${s.id}:${m.cell} ${m.expected}≠${m.actual}`));
  assert.deepEqual(misses, []);
});

test('a piecewise-constant colored scene fits near-exactly; the random cube does not', () => {
  assert.ok(bench.summary.p95MaxControlled <= 0.5, `controlled p95 ${bench.summary.p95MaxControlled}`);
  assert.ok(bench.summary.p95Cube > 5, `cube p95 ${bench.summary.p95Cube}`);
  /* The gray scene is the known limit of a tree fit on a chroma-less anchor; it is excluded from
     the controlled threshold on purpose. */
  const gray = /** @type {NonNullable<typeof bench.scenes[number]>} */ (bench.scenes.find((s) => s.id === 'gray'));
  assert.ok(gray.fit.p95 > 5, `gray p95 ${gray.fit.p95}`);
});

test('the refusal path holds: no acceptance while the sRGB cube is nearly empty', () => {
  assert.ok(bench.summary.fillMax < 0.95, `fill max ${bench.summary.fillMax}`);
  assert.equal(bench.summary.verdicts.accept, 0);
  assert.equal(bench.summary.verdicts.acceptTail, 0);
  assert.equal(bench.summary.verdicts.refuse, bench.scenes.length);
  for (const scene of bench.scenes) {
    assert.ok(scene.verdict.reasons.includes('coverage-low'), `${scene.id}: ${scene.verdict.reasons}`);
  }
});

test('palette distance places every colored scene away from the gray reference', () => {
  const gray = /** @type {NonNullable<typeof bench.scenes[number]>} */ (bench.scenes.find((s) => s.id === 'gray'));
  assert.equal(gray.paletteDistanceToGray, 0);
  for (const scene of bench.scenes) {
    if (scene.id === 'gray') continue;
    assert.ok(scene.paletteDistanceToGray > 5, `${scene.id}: ${scene.paletteDistanceToGray}`);
  }
});

test('the same paint produces the same report', async () => {
  const config = { width: 48, height: 36, frames: 2 };
  const first = await runBench(config);
  const second = await runBench(config);
  assert.deepEqual(first, second);
});
