// `cadence`: duplicate frames and the frame rate they imply (24 -> 30 pulldown).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBreakdown } from '../src/index.mjs';
import { cadenceCapability } from '../src/caps/video/cadence.mjs';

const W = 32;
const H = 18;

const source = (duration = 6, fps = 30) => ({
  schema: 'source-ref/0',
  id: 'clip.mp4',
  sha256: 'd'.repeat(64),
  duration,
  tech: { width: W, height: H, fps },
});

/**
 * A 30fps source. With `pulldown` the fifth frame of every group repeats the
 * fourth, which is what a 24fps master looks like after a 30fps conversion.
 * @param {{ pulldown?: boolean, fps?: number, seed?: number }} [options]
 */
function frameProvider({ pulldown = false, fps = 30, seed = 11 } = {}) {
  return {
    async *frames(_src, opts = {}) {
      const start = opts.start ?? 0;
      const end = opts.end ?? 6;
      const rate = opts.fps ?? fps;
      const max = opts.max ?? 120;
      const first = Math.round(start * fps);
      const last = Math.min(Math.round(end * fps), first + max);
      for (let i = first; i < last; i++) {
        const unique = pulldown ? i - Math.floor((i + 1) / 5) : i;
        const rgb = new Uint8Array(W * H * 3);
        for (let p = 0; p < W * H; p++) {
          const o = p * 3;
          rgb[o] = (unique * 37 + seed + p * 3) % 251;
          rgb[o + 1] = (unique * 59 + seed + p * 5) % 251;
          rgb[o + 2] = (unique * 83 + seed + p * 7) % 251;
        }
        yield { t: Math.round((i / fps) * 1000) / 1000, w: W, h: H, rgb };
      }
    },
  };
}

/**
 * @param {{ duration?: number, fps?: number, providers?: any }} [options]
 */
function context({ duration = 6, fps = 30, providers = { frame: frameProvider() } } = {}) {
  const src = source(duration, fps);
  return {
    source: src,
    target: { type: 'clip' },
    params: {},
    paramsHash: 'ph',
    providers,
    evaluator: {},
    store: {},
    budget: {},
    derived: new Map(),
    async sampleFrames(opts = {}) {
      const merged = { max: 120, ...opts };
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
      return src.tech;
    },
  };
}

test('a 24-to-30 pulldown is measured, not guessed', async () => {
  const [record] = await cadenceCapability.run(
    context({ providers: { frame: frameProvider({ pulldown: true }) } }),
  );
  assert.equal(record.confidence, 'estimated');
  assert.equal(record.target.type, 'file');
  assert.ok(Math.abs(Number(record.m?.duplicateRatio) - 0.2) <= 0.03, String(record.m?.duplicateRatio));
  assert.equal(record.m?.period, 5);
  assert.equal(record.m?.fpsHint, 24);
  assert.equal(record.m?.pulldown?.pattern, '24->30');
});

test('a pure 30fps source has no duplicate claim', async () => {
  const [record] = await cadenceCapability.run(context());
  assert.equal(record.confidence, 'estimated');
  assert.ok(Number(record.m?.duplicateRatio) <= 0.01);
  assert.equal(record.m?.pulldown, undefined);
});

test('a clip shorter than two seconds is warned', async () => {
  const [record] = await cadenceCapability.run(context({ duration: 1.5 }));
  assert.equal(record.confidence, 'unverified');
  assert.ok(record.warnings?.includes('too-short'));
});

test('without frames the answer is unsupported', async () => {
  const [record] = await cadenceCapability.run(context({ providers: {} }));
  assert.equal(record.confidence, 'unsupported');
  assert.deepEqual(record.warnings, ['no-frame-provider']);
});

test('the engine registers cadence', async () => {
  const engine = createBreakdown({ providers: { frame: frameProvider({ pulldown: true }) } });
  const records = await engine.run('cadence', { source: source() });
  assert.equal(records[0].cap, 'cadence');
  assert.equal(records[0].m?.period, 5);
});
