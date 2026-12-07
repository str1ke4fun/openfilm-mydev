// The tree document (SPEC-012 §5.4): `annotate` reads the tree alone, and `colorTreeOf` wraps a fitted
// tree with its annotations, source stats and measured confidence — leaving gaps explicit, never invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { referenceEvaluator } from '../src/evaluator/reference.mjs';
import { colorTreeOf } from '../src/caps/color/tree.mjs';
import { parseLookTree } from '../src/schema/look.mjs';

/** A minimal valid tree; only what its ops do matters to the annotations. */
const tree = () => ({
  kind: 'openfilm.look',
  version: 1,
  id: 'tree-a',
  space: 'srgb',
  amount: 1,
  anchor: {
    id: 'canonical-neutral-v1',
    version: 1,
    params: { wb: [1.05, 1, 0.92], desat: 0.9, luma: [0, 0.05, 0.12, 0.22, 0.35, 0.5, 0.65, 0.8, 1] },
  },
  ops: [
    { op: 'channelMix', rows: [[1, 0.02, 0, 0], [0, 1, 0, 0], [0, 0, 0.98, 0]] },
    { op: 'saturation', value: 1.1 },
  ],
});

const signature = () => ({ Lp: [4.2, 46.1, 88.4], chromaP50: 12.5, contrast: 22 });

test('annotate reads the tree alone — no frames, no source', () => {
  const m = referenceEvaluator.annotate(parseLookTree(tree()));
  assert.equal(typeof m.midGrayL, 'number');
  assert.deepEqual(Object.keys(m.whitePoint).sort(), ['L', 'a', 'b']);
  assert.deepEqual(Object.keys(m.bands).sort(), ['high', 'mid', 'shadow']);
  assert.equal(m.mixLeak, 0.02);
  assert.equal(m.saturation, 1.1);
});

test('a tree document carries its annotations, source stats and measured confidence', () => {
  const t = parseLookTree(tree());
  const annotations = referenceEvaluator.annotate(t);
  const doc = parseLookTree(
    colorTreeOf({
      tree: t,
      annotations,
      evaluation: { mean: 2.602, p90: 5.84, over5: 0.131 },
      coverage: { fill: 0.974, samples: 720000, shots: 1 },
      signature: signature(),
      untested: ['ACEScct is not tested'],
    }),
  );
  assert.equal(doc.annotations.generator, 'tree-semantics/1');
  assert.equal(doc.annotations.midGrayL, annotations.midGrayL);
  assert.equal(doc.sourceStats.generator, 'signature/1');
  assert.equal(doc.sourceStats.Lp50, 46.1);
  assert.equal(doc.sourceStats.chromaP50, 12.5);
  assert.equal(doc.confidence.structure, 'canonical');
  assert.deepEqual(doc.confidence.fitResidual, { meanDE: 2.602, p90: 5.84, p95: null, over5: 0.131 });
  assert.deepEqual(doc.confidence.coverage, { lut17Fill: 0.974, samples: 720000, shots: 1 });
  assert.deepEqual(doc.untested, ['ACEScct is not tested']);
  assert.equal(doc.ops.length, 2);
});

test('a document built from a bare tree says what it does not know', () => {
  const doc = parseLookTree(colorTreeOf({ tree: parseLookTree(tree()) }));
  assert.equal(doc.annotations, undefined);
  assert.equal(doc.sourceStats, undefined);
  assert.equal(doc.confidence.fitResidual, null);
  assert.deepEqual(doc.confidence.coverage, { lut17Fill: null, samples: null, shots: null });
  assert.ok(doc.untested.includes('tree annotations not measured'));
  assert.ok(doc.untested.includes('fit residual not measured'));
  assert.ok(doc.untested.includes('cube coverage not measured'));
});

test('the schema still refuses a broken tree node with annotations present', () => {
  assert.throws(() => parseLookTree({ ...tree(), annotations: { generator: 'x' } }), /annotations/);
  assert.throws(() => parseLookTree({ ...tree(), ops: [{ op: 'blur' }] }), /ops|union|op/);
});
