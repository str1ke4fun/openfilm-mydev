// `calibration`: declared confidence against observed accuracy, on a fixed bin
// grid. The id must move when the samples do, or a cache would keep evidence
// measured under a calibration it no longer has.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BIN_EDGES, bucketOf, calibrate, nominalScore } from '../src/calibration.mjs';
import { createBreakdown, createSyntheticFrameProvider, syntheticSource } from '../src/index.mjs';

const source = { corpus: 'synthetic-transitions', version: '2026-12-05' };

test('bins have fixed edges and include both ends', () => {
  assert.deepEqual([...BIN_EDGES], [0, 0.5, 0.6, 0.7, 0.8, 0.9, 1]);
  assert.equal(bucketOf(0).id, '0-0.5');
  assert.equal(bucketOf(0.5).id, '0.5-0.6');
  assert.equal(bucketOf(0.95).id, '0.9-1');
  assert.equal(bucketOf(1).id, '0.9-1');
  assert.throws(() => bucketOf(-0.1), /0, 1/);
  assert.throws(() => bucketOf(1.1), /0, 1/);
  assert.throws(() => bucketOf(Number.NaN), /0, 1/);
});

test('a state has a nominal score; an abstention does not', () => {
  assert.equal(nominalScore('exact'), 0.99);
  assert.equal(nominalScore('estimated'), 0.8);
  assert.equal(nominalScore('model'), 0.5);
  assert.equal(nominalScore('hypothesis'), 0.5);
  assert.equal(nominalScore('unverified'), 0.2);
  assert.throws(() => nominalScore('unsupported'), /abstention/);
  assert.throws(() => nominalScore('certain'), /unknown confidence/);
});

test('ECE is the weighted gap between declared and observed accuracy', () => {
  const artifact = calibrate({
    id: 'perfect-80',
    layer: 'T1',
    source,
    samples: Array.from({ length: 10 }, () => ({ score: 0.8, correct: true })),
  });
  assert.equal(artifact.schema, 'calibration/0');
  assert.equal(artifact.samples, 10);
  const bucket = artifact.buckets.find((entry) => entry.lo === 0.8);
  assert.deepEqual(bucket, { lo: 0.8, hi: 0.9, n: 10, meanScore: 0.8, accuracy: 1 });
  assert.equal(artifact.ece, 0.2);
  assert.match(artifact.calibrationId, /^cal_[0-9a-f]{16}$/);
});

test('empty bins do not contribute and a mixed corpus reports each bin', () => {
  const artifact = calibrate({
    id: 'mixed',
    layer: 'T0',
    source,
    samples: [
      { score: 0.95, correct: true },
      { score: 0.95, correct: true },
      { score: 0.55, correct: false },
      { score: 0.65, correct: true },
    ],
  });
  assert.equal(artifact.buckets.filter((entry) => entry.n > 0).length, 3);
  assert.equal(artifact.buckets.find((entry) => entry.lo === 0.9).accuracy, 1);
  assert.equal(artifact.buckets.find((entry) => entry.lo === 0.5).accuracy, 0);
  assert.equal(artifact.ece, 0.25);
});

test('the id is deterministic per content and moves with the samples', () => {
  const samples = [
    { score: 0.7, correct: true },
    { score: 0.8, correct: false },
  ];
  const a = calibrate({ id: 'same', layer: 'T0', source, samples });
  const b = calibrate({ id: 'same', layer: 'T0', source, samples: samples.map((sample) => ({ ...sample })) });
  assert.deepEqual(a, b, 'same content, same artifact');
  const c = calibrate({ id: 'same', layer: 'T0', source, samples: [{ score: 0.7, correct: true }] });
  assert.notEqual(c.calibrationId, a.calibrationId);
});

test('a calibration id changes the params hash and rides on every record', async () => {
  const source = syntheticSource({ id: 'cal-wire', duration: 3 });
  const provider = createSyntheticFrameProvider({ width: 24, height: 16, frames: 3 });
  const plain = createBreakdown({ providers: { frame: provider } });
  const calibrated = createBreakdown({ providers: { frame: provider }, calibrationId: 'cal_0123456789abcdef' });
  const [before] = await plain.run('stats', { source });
  const [after] = await calibrated.run('stats', { source });
  assert.equal(before.calibrationId, undefined);
  assert.equal(after.calibrationId, 'cal_0123456789abcdef');
  assert.notEqual(before.paramsHash, after.paramsHash, 'a different calibration is a different cache key');
  assert.throws(() => createBreakdown({ calibrationId: '' }), /non-empty/);
});

test('bad inputs fail at the builder instead of producing an artifact', () => {
  assert.throws(() => calibrate({ id: '', layer: 'T0', source, samples: [{ score: 0.5, correct: true }] }), /id/);
  assert.throws(() => calibrate({ id: 'x', layer: 'T9', source, samples: [{ score: 0.5, correct: true }] }), /layer/);
  assert.throws(() => calibrate({ id: 'x', layer: 'T0', source: {}, samples: [{ score: 0.5, correct: true }] }), /source/);
  assert.throws(() => calibrate({ id: 'x', layer: 'T0', source, samples: [] }), /at least one/);
  assert.throws(() => calibrate({ id: 'x', layer: 'T0', source, samples: [{ score: 2, correct: true }] }), /0, 1/);
  assert.throws(() => calibrate({ id: 'x', layer: 'T0', source, samples: [{ score: 0.5, correct: 'yes' }] }), /boolean/);
});
