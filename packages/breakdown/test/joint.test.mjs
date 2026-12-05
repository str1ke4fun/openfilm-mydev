// `joint`: cadence is a quality covariate. Repeated frames make motion numbers
// look exact while measuring the repetition; the projection weakens them and
// leaves the producer's records untouched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DUPLICATE_LIMIT, FPS_FLOOR, jointOf } from '../src/joint.mjs';

const cadence = (m) => ({
  evidenceId: 'clip.mp4:cadence:ph',
  cap: 'cadence',
  target: { type: 'file' },
  paramsHash: 'ph',
  method: { id: 'cadence', version: 1 },
  confidence: 'estimated',
  m,
});

const motion = (confidence) => ({
  evidenceId: 'clip.mp4:motion:ph',
  cap: 'motion',
  target: { type: 'file' },
  paramsHash: 'ph',
  method: { id: 'motion', version: 1 },
  confidence,
  m: { dx: 3.5 },
});

test('the thresholds are the measured ones, not tuned per source', () => {
  assert.equal(DUPLICATE_LIMIT, 0.46);
  assert.equal(FPS_FLOOR, 16);
});

test('no cadence evidence leaves the records untouched', () => {
  const records = [motion('exact')];
  assert.equal(jointOf(records), records);
});

test('a repeated-frame cadence downgrades motion and kenburns only', () => {
  const original = motion('exact');
  const kenburns = { ...motion('estimated'), evidenceId: 'clip.mp4:kenburns:ph', cap: 'kenburns' };
  const shots = { ...motion('exact'), evidenceId: 'clip.mp4:shots:ph', cap: 'shots' };
  const records = [cadence({ duplicateRatio: 0.5, fpsHint: 12 }), original, kenburns, shots];
  const adjusted = jointOf(records);

  const motionOut = adjusted.find((record) => record.cap === 'motion');
  const kenburnsOut = adjusted.find((record) => record.cap === 'kenburns');
  assert.equal(motionOut.confidence, 'hypothesis');
  assert.equal(kenburnsOut.confidence, 'hypothesis');
  assert.deepEqual(motionOut.warnings, ['low-effective-fps']);
  assert.equal(adjusted.find((record) => record.cap === 'shots').confidence, 'exact');
  assert.equal(adjusted.find((record) => record.cap === 'cadence').confidence, 'estimated');
  assert.equal(motionOut.evidenceId, 'clip.mp4:motion:ph', 'identity survives the projection');
  assert.deepEqual(motionOut.m, { dx: 3.5 });

  assert.equal(original.confidence, 'exact', 'the input record is not rewritten');
  assert.equal(original.warnings, undefined);
});

test('a low fps hint alone is enough, and the boundary is inclusive', () => {
  const atLimit = jointOf([cadence({ duplicateRatio: 0.1, fpsHint: FPS_FLOOR }), motion('exact')]);
  assert.equal(atLimit.find((record) => record.cap === 'motion').confidence, 'hypothesis');
  const below = jointOf([cadence({ duplicateRatio: 0.1, fpsHint: 24 }), motion('exact')]);
  assert.equal(below.find((record) => record.cap === 'motion').confidence, 'exact');
});

test('a hypothesis keeps its state but gains the reason', () => {
  const adjusted = jointOf([cadence({ duplicateRatio: 0.6 }), motion('hypothesis')]);
  const out = adjusted.find((record) => record.cap === 'motion');
  assert.equal(out.confidence, 'hypothesis');
  assert.deepEqual(out.warnings, ['low-effective-fps']);
});
