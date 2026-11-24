// Color regression: a synthetic clip with known content must fit to a compact,
// readable tree whose reconstruction is much better than the anchor baseline.
// The RES-008 numbers on real clips are the acceptance target; this file keeps
// the shape and the ordering of those numbers stable without shipping footage.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createBreakdown,
  createSyntheticFrameProvider,
  syntheticSource,
  referenceEvaluator,
} from '../src/index.mjs';
import { LookTreeSchema } from '../src/schema/look.mjs';
import { crossTransfer } from '../src/caps/color/evaluate.mjs';

const SR = 6;

function engine(width = 48, height = 27, frames = 8, transform = null) {
  return createBreakdown({
    providers: { frame: createSyntheticFrameProvider({ width, height, frames, transform }) },
  });
}

const source = syntheticSource({ id: 'color-a', duration: 4 });

test('fitTree produces a readable tree that beats the anchor baseline', async () => {
  const records = await engine().run('fitTree', { source });
  const rec = records[0];
  assert.equal(rec.confidence, 'model');
  assert.ok(rec.m.meanDE > 0 && rec.m.meanDE < 8, `meanDE ${rec.m.meanDE}`);
  assert.ok(rec.m.anchorMeanDE > rec.m.meanDE * 1.5, `anchor ${rec.m.anchorMeanDE} vs ${rec.m.meanDE}`);
  assert.ok(rec.m.improvement > 0.5, `improvement ${rec.m.improvement}`);

  const tree = LookTreeSchema.parse(rec.md.tree);
  assert.equal(tree.kind, 'openfilm.look');
  assert.equal(tree.anchor.id, 'canonical-neutral-v1');
  assert.ok(tree.anchor.params.luma.length >= 9);
  const ops = tree.ops.map((op) => op.op);
  assert.ok(ops.includes('channelMix'));
  assert.ok(ops.includes('saturation'));
  assert.ok(ops.includes('toneCurve'));
  assert.deepEqual(tree.untested, ['ACEScct', '10-bit', 'HDR']);
});

test('evaluate reports the same tree metrics in the delta-E shape', async () => {
  const [rec] = await engine().run('evaluate', { source });
  for (const key of ['mean', 'p50', 'p90', 'p99', 'max', 'over5', 'over10']) {
    assert.equal(typeof rec.m[key], 'number', key);
  }
  assert.ok(rec.m.p90 >= rec.m.p50);
});

test('annotate returns semantic readings and keeps them out of ops', async () => {
  const [rec] = await engine().run('annotate', { source });
  for (const key of ['blackPoint', 'midGrayL', 'whitePoint', 'bands', 'localChromaGains', 'mixLeak', 'saturation']) {
    assert.ok(key in rec.m, key);
  }
});

test('bakeLut produces a 17-cube whose interpolation error stays small', async () => {
  const [rec] = await engine().run('bakeLut', { source });
  assert.equal(rec.m.size, 17);
  assert.equal(rec.m.entries, 17 ** 3);
  assert.ok(rec.m.bytes > 10_000);
  assert.ok(rec.m.meanDE < 2, `lut meanDE ${rec.m.meanDE}`);
  assert.ok(rec.m.maxDE >= rec.m.meanDE);
});

test('coverage and stability report honest numbers', async () => {
  const [coverage] = await engine().run('coverage', { source });
  assert.ok(coverage.m.fill > 0 && coverage.m.fill <= 1);
  assert.ok(coverage.m.samples > 0);
  assert.equal(coverage.m.over5 > 0, true);

  const [stability] = await engine(48, 27, SR).run('stability', { source });
  assert.ok(Number.isFinite(stability.m.evenMeanDE));
  assert.ok(Number.isFinite(stability.m.oddMeanDE));
  assert.ok(stability.m.maxDiff >= 0);
});

test('a source tree transfers to another clip without refitting', async () => {
  const a = await engine().run('fitTree', { source });
  const tree = a[0].md.tree;

  const target = syntheticSource({ id: 'color-b', duration: 4 });
  const targetFrame = createSyntheticFrameProvider({
    width: 48,
    height: 27,
    frames: 4,
    transform: (r, g, b) => [Math.min(1, r * 1.08), g * 0.96, Math.max(0, b * 0.9)],
  });
  const frames = [];
  for await (const frame of targetFrame.frames(target)) frames.push(frame);

  const metrics = crossTransfer(frames, tree, referenceEvaluator);
  assert.ok(metrics.mean >= 0 && Number.isFinite(metrics.mean));
  assert.equal(metrics.perFrame.length, frames.length);
  assert.ok(metrics.p90 >= metrics.p50);
});
