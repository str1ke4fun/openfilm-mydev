// `shots` v2: intervals, minimum shot length, flash cuts and boundary refinement.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBreakdown } from '../src/index.mjs';
import { shotsCapability } from '../src/caps/video/shots.mjs';

const source = (duration = 6) => ({
  schema: 'source-ref/0',
  id: 'clip.mp4',
  sha256: 'a'.repeat(64),
  duration,
  tech: { width: 32, height: 18 },
});

/**
 * A context with the same frame sampling the engine provides.
 * @param {{ duration?: number, providers?: any, params?: Record<string, unknown> }} [options]
 */
function context({ duration = 6, providers = {}, params = {} } = {}) {
  const src = source(duration);
  const derived = new Map();
  return {
    source: src,
    target: { type: 'clip' },
    params,
    paramsHash: 'ph',
    providers,
    evaluator: {},
    store: {},
    budget: {},
    derived,
    async sampleFrames(opts = {}) {
      const merged = { max: 48, ...opts };
      const out = [];
      for await (const frame of providers.frame.frames(src, merged)) {
        out.push(frame);
        if (out.length >= merged.max) break;
      }
      return out;
    },
    async pcm() {
      throw new Error('unused');
    },
    async probe() {
      return {};
    },
  };
}

/** @param {number[]} times */
const scenesOnly = (times) => ({ frame: { async scenes() { return times; } } });

/** A frame source that jumps from black to white at `at`. */
function jumpFrames(at = 3, fps = 10) {
  return {
    async *frames(_src, opts = {}) {
      const start = opts.start ?? 0;
      const end = opts.end ?? at + 0.2;
      const rate = opts.fps ?? 2;
      const max = opts.max ?? 48;
      const n = Math.min(max, Math.max(0, Math.round((end - start) * rate)));
      for (let i = 0; i < n; i++) {
        const t = Math.round((start + i / rate) * 1000) / 1000;
        const rgb = new Uint8Array(8 * 8 * 3);
        rgb.fill(t < at ? 0 : 255);
        yield { t, w: 8, h: 8, rgb };
      }
    },
  };
}

test('cuts become non-overlapping intervals covering the clip', async () => {
  const ctx = context({ providers: scenesOnly([4, 2]) });
  const [record] = await shotsCapability.run(ctx);
  assert.equal(record.confidence, 'exact');
  assert.equal(record.method.version, 2);
  assert.deepEqual(record.m.times, [2, 4]);
  assert.equal(record.m.count, 2);
  assert.equal(record.m.threshold, 0.3);
  assert.equal(record.m.minShotSeconds, 0.35);
  assert.deepEqual(record.m.shots, [
    { index: 0, start: 0, end: 2, duration: 2 },
    { index: 1, start: 2, end: 4, duration: 2 },
    { index: 2, start: 4, end: 6, duration: 2 },
  ]);
  assert.deepEqual(record.m.cuts, [
    { t: 2, kind: 'cut', refined: false },
    { t: 4, kind: 'cut', refined: false },
  ]);
  assert.deepEqual(ctx.derived.get('video.cuts'), [2, 4]);
  assert.equal(/** @type {any[]} */ (ctx.derived.get('video.shots')).length, 3);
});

test('a provider without scenes is unverified, and derived stays empty', async () => {
  const ctx = context({ providers: {} });
  const [record] = await shotsCapability.run(ctx);
  assert.equal(record.confidence, 'unverified');
  assert.deepEqual(record.m?.times, []);
  assert.equal(record.m?.count, 0);
  assert.deepEqual(record.warnings, ['no-scene-provider']);
  assert.equal(ctx.derived.has('video.shots'), false);
  assert.equal(ctx.derived.has('video.cuts'), false);
});

test('a confirmed empty cut list is exact, not unverified', async () => {
  const ctx = context({ providers: scenesOnly([]) });
  const [record] = await shotsCapability.run(ctx);
  assert.equal(record.confidence, 'exact');
  assert.deepEqual(record.m?.shots, [{ index: 0, start: 0, end: 6, duration: 6 }]);
  assert.deepEqual(ctx.derived.get('video.cuts'), []);
  assert.equal(ctx.derived.has('video.shots'), true);
});

test('a short shot is merged into its neighbour', async () => {
  const ctx = context({ providers: scenesOnly([2, 2.2, 4]) });
  const [record] = await shotsCapability.run(ctx);
  assert.deepEqual(record.m?.times, [2.2, 4]);
  assert.deepEqual(
    /** @type {any[]} */ (record.m?.shots).map((s) => [s.start, s.end]),
    [[0, 2.2], [2.2, 4], [4, 6]],
  );
  assert.ok(record.warnings?.includes('short-shot-merged'));
});

test('a flash shot is kept and named', async () => {
  const ctx = context({ providers: scenesOnly([2, 4]) });
  const sceneCtx = { ...ctx, providers: scenesOnly([2, 2.05, 4]) };
  const [record] = await shotsCapability.run(sceneCtx);
  assert.deepEqual(
    /** @type {any[]} */ (record.m?.cuts).map((c) => [c.t, c.kind]),
    [[2, 'flash'], [2.05, 'flash'], [4, 'cut']],
  );
  assert.equal(/** @type {any[]} */ (record.m?.shots).length, 4);
  assert.ok(record.warnings?.includes('flash-cut'));
});

test('a cut is refined against nearby frames when a frame provider exists', async () => {
  const base = scenesOnly([3]);
  const ctx = context({ providers: { frame: { ...base.frame, ...jumpFrames(3) } } });
  const [record] = await shotsCapability.run(ctx);
  const cut = /** @type {any} */ (record.m?.cuts)[0];
  assert.equal(cut.refined, true);
  assert.ok(Math.abs(cut.t - 3) <= 0.25, `refined cut ${cut.t} should stay near 3`);
});

test('the engine registers shots v2 and the default color card still runs it', async () => {
  const engine = createBreakdown({ providers: scenesOnly([2, 4]) });
  const meta = engine.capabilities().find((c) => c.id === 'shots');
  assert.equal(meta?.version, 2);
  const { cards } = await engine.materialize(source(6), { kind: 'color', budget: undefined });
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].runs.map((/** @type {any} */ r) => [r.start, r.end]), [[0, 2], [2, 4], [4, 6]]);
});
