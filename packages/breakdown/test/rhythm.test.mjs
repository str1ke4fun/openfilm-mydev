// `rhythm` reads the shot list once and reports pace; it never re-detects cuts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBreakdown } from '../src/index.mjs';
import { rhythmCapability } from '../src/caps/video/rhythm.mjs';

const source = (duration = 12) => ({
  schema: 'source-ref/0',
  id: 'clip.mp4',
  sha256: 'b'.repeat(64),
  duration,
  tech: { width: 32, height: 18 },
});

const ctx = (derived = new Map()) => ({
  source: source(),
  target: { type: 'clip' },
  params: {},
  paramsHash: 'ph',
  providers: {},
  evaluator: {},
  store: {},
  budget: {},
  derived,
  async sampleFrames() {
    return [];
  },
  async pcm() {
    throw new Error('unused');
  },
  async probe() {
    return {};
  },
});

const shots = [
  { index: 0, start: 0, end: 4, duration: 4 },
  { index: 1, start: 4, end: 10, duration: 6 },
  { index: 2, start: 10, end: 12, duration: 2 },
];

test('pace follows the shot durations', async () => {
  const derived = new Map([['video.shots', shots]]);
  const [record] = await rhythmCapability.run(ctx(derived));
  assert.equal(record.confidence, 'exact');
  assert.equal(record.target.type, 'file');
  assert.equal(record.method.version, 1);
  assert.deepEqual(record.m, {
    shotCount: 3,
    cutsPerMinute: 10,
    medianShotSeconds: 4,
    shortestShotSeconds: 2,
    longestShotSeconds: 6,
  });
});

test('one shot is measured but warned, not discarded', async () => {
  const derived = new Map([['video.shots', [{ index: 0, start: 0, end: 12, duration: 12 }]]]);
  const [record] = await rhythmCapability.run(ctx(derived));
  assert.equal(record.confidence, 'exact');
  assert.equal(record.m?.shotCount, 1);
  assert.equal(record.m?.cutsPerMinute, 0);
  assert.ok(record.warnings?.includes('too-few-shots'));
});

test('missing shots is unverified, never a zero-pace claim', async () => {
  const [record] = await rhythmCapability.run(ctx(new Map()));
  assert.equal(record.confidence, 'unverified');
  assert.deepEqual(record.warnings, ['missing-shots']);
  assert.equal(record.m, undefined);
});

test('the engine runs shots first and hands rhythm the derived list', async () => {
  const engine = createBreakdown({
    providers: {
      frame: {
        async scenes() {
          return [4, 10];
        },
      },
    },
  });
  const records = await engine.run('rhythm', { source: source() });
  assert.equal(records.length, 1);
  assert.equal(records[0].cap, 'rhythm');
  assert.equal(records[0].m?.shotCount, 3);
  assert.equal(records[0].m?.cutsPerMinute, 10);
});
