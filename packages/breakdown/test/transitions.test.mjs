// `transitions`: classify what happens at each detected cut, using frames only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBreakdown } from '../src/index.mjs';
import { transitionsCapability } from '../src/caps/video/transitions.mjs';

const W = 64;
const H = 36;
const AT = 4;
const DURATION = 6;

const source = (duration = DURATION) => ({
  schema: 'source-ref/0',
  id: 'clip.mp4',
  sha256: 'c'.repeat(64),
  duration,
  tech: { width: W, height: H },
});

/** Red gradient, the "A" scene. */
function aAt(x) {
  return [0.1 + (0.75 * x) / (W - 1), 0.15, 0.15];
}

/** Blue gradient, the "B" scene. */
function bAt(x) {
  return [0.15, 0.15, 0.1 + (0.75 * x) / (W - 1)];
}

/** Same histogram, different layout: the "jump" scene pair. */
function jumpAt(x, second) {
  const left = x < W / 2;
  const red = [0.8, 0.2, 0.2];
  const green = [0.2, 0.7, 0.2];
  return (left !== second ? red : green);
}

const blend = (a, b, t) => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

/** @param {string} kind @param {number} t */
function colorAt(kind, t, x) {
  const a = aAt(x);
  const b = bAt(x);
  if (kind === 'cut') return t < AT ? a : b;
  if (kind === 'dissolve') {
    if (t < AT) return a;
    if (t > AT + 0.4) return b;
    return blend(a, b, (t - AT) / 0.4);
  }
  if (kind === 'fade') {
    if (t < AT) return a;
    if (t > AT + 0.5) return b;
    const u = (t - AT) / 0.5;
    return u < 0.5 ? blend(a, [0, 0, 0], u * 2) : blend([0, 0, 0], b, (u - 0.5) * 2);
  }
  if (kind === 'wipe') {
    if (t < AT) return a;
    if (t > AT + 0.4) return b;
    return x < ((t - AT) / 0.4) * W ? b : a;
  }
  if (kind === 'flash') {
    if (t < AT) return a;
    if (t < AT + 0.06) return [1, 1, 1];
    return b;
  }
  if (kind === 'jump') return jumpAt(x, t >= AT);
  throw new Error(`unknown kind ${kind}`);
}

/** @param {string} kind */
function frameProvider(kind) {
  return {
    async *frames(_src, opts = {}) {
      const start = opts.start ?? 0;
      const end = opts.end ?? DURATION;
      const rate = opts.fps ?? 12.5;
      const max = opts.max ?? 20;
      const n = Math.min(max, Math.max(0, Math.round((end - start) * rate)));
      for (let i = 0; i < n; i++) {
        const t = start + i / rate;
        const rgb = new Uint8Array(W * H * 3);
        for (let y = 0; y < H; y++) {
          for (let x = 0; x < W; x++) {
            const [r, g, b] = colorAt(kind, t, x);
            const o = (y * W + x) * 3;
            rgb[o] = Math.round(r * 255);
            rgb[o + 1] = Math.round(g * 255);
            rgb[o + 2] = Math.round(b * 255);
          }
        }
        yield { t: Math.round(t * 1000) / 1000, w: W, h: H, rgb };
      }
    },
  };
}

/**
 * @param {{ cuts?: number[] | null, kind?: string, frames?: boolean, duration?: number }} [options]
 */
function context({ cuts = [AT], kind = 'cut', frames = true, duration = DURATION } = {}) {
  const src = source(duration);
  const provider = frames ? { frame: frameProvider(kind) } : {};
  const derived = new Map();
  if (cuts !== null) derived.set('video.cuts', cuts);
  return {
    source: src,
    target: { type: 'clip' },
    params: {},
    paramsHash: 'ph',
    providers: provider,
    evaluator: {},
    store: {},
    budget: {},
    derived,
    async sampleFrames(opts = {}) {
      const merged = { max: 48, ...opts };
      const out = [];
      for await (const frame of provider.frame.frames(src, merged)) {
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

/** @param {string} kind */
async function eventOf(kind) {
  const ctx = context({ kind });
  const [record] = await transitionsCapability.run(ctx);
  assert.equal(record.confidence, 'estimated');
  assert.equal(record.m?.count, 1);
  return /** @type {any} */ (record.m?.events[0]);
}

test('a hard change of scene is a cut', async () => {
  const event = await eventOf('cut');
  assert.equal(event.kind, 'cut');
  assert.equal(event.duration, 0);
  assert.equal(event.t0, AT);
});

test('a 0.4s linear mix is a dissolve with its span', async () => {
  const event = await eventOf('dissolve');
  assert.equal(event.kind, 'dissolve');
  assert.deepEqual(event.params, { blend: 'linear' });
  assert.ok(Math.abs(event.duration - 0.4) <= 0.15, `duration ${event.duration}`);
});

test('a dip to black is a fade', async () => {
  const event = await eventOf('fade');
  assert.equal(event.kind, 'fade');
  assert.equal(event.params?.to, 'black');
});

test('a moving column boundary is a wipe', async () => {
  const event = await eventOf('wipe');
  assert.equal(event.kind, 'wipe');
  assert.equal(event.params?.direction, 'left-right');
});

test('a one-frame white spike is a flash', async () => {
  const event = await eventOf('flash');
  assert.equal(event.kind, 'flash');
  assert.ok(event.params?.peakLuma >= 0.9);
});

test('a spatial jump inside one scene is a jump', async () => {
  const event = await eventOf('jump');
  assert.equal(event.kind, 'jump');
});

/** A hard switch between black and a picture with `fraction` white pixels. */
function faintProvider(fraction) {
  return {
    async *frames(_src, opts = {}) {
      const start = opts.start ?? 0;
      const end = opts.end ?? DURATION;
      const rate = opts.fps ?? 12.5;
      const n = Math.min(opts.max ?? 20, Math.max(0, Math.round((end - start) * rate)));
      const white = Math.round(W * H * fraction);
      for (let i = 0; i < n; i++) {
        const t = start + i / rate;
        const rgb = new Uint8Array(W * H * 3);
        if (t >= AT) for (let p = 0; p < white; p++) rgb[p * 3] = rgb[p * 3 + 1] = rgb[p * 3 + 2] = 255;
        yield { t: Math.round(t * 1000) / 1000, w: W, h: H, rgb };
      }
    },
  };
}

test('a label the models cannot separate abstains with a margin warning', async () => {
  const ctx = context({ kind: 'cut' });
  const faint = faintProvider(0.12);
  ctx.sampleFrames = async (opts = {}) => {
    const out = [];
    for await (const frame of faint.frames(ctx.source, opts)) {
      out.push(frame);
      if (out.length >= (opts.max ?? 48)) break;
    }
    return out;
  };
  const [record] = await transitionsCapability.run(ctx);
  const event = /** @type {any} */ (record.m?.events[0]);
  assert.equal(event.kind, 'unknown');
  assert.equal(event.state, 'hypothesis');
  assert.equal(record.confidence, 'hypothesis');
  assert.deepEqual(record.warnings, ['model-margin-low']);
});

test('a window too short to compare abstains instead of calling a cut', async () => {
  const ctx = context({ kind: 'cut' });
  const frames = [];
  for await (const frame of ctx.providers.frame.frames(ctx.source, { start: AT - 0.1, end: AT, fps: 12.5, max: 3 })) frames.push(frame);
  ctx.sampleFrames = async () => frames.slice(0, 3);
  const [record] = await transitionsCapability.run(ctx);
  const event = /** @type {any} */ (record.m?.events[0]);
  assert.equal(event.kind, 'unknown');
  assert.equal(record.confidence, 'hypothesis');
  assert.deepEqual(record.warnings, ['model-margin-low']);
});

test('cuts without frames are unsupported, not guessed', async () => {
  const [record] = await transitionsCapability.run(context({ frames: false }));
  assert.equal(record.confidence, 'unsupported');
  assert.deepEqual(record.warnings, ['no-frame-provider']);
});

test('unmeasured shots stay unverified', async () => {
  const [record] = await transitionsCapability.run(context({ cuts: null }));
  assert.equal(record.confidence, 'unverified');
  assert.deepEqual(record.warnings, ['missing-shots']);
});

test('a measured empty cut list is an exact empty answer', async () => {
  const [record] = await transitionsCapability.run(context({ cuts: [], frames: false }));
  assert.equal(record.confidence, 'exact');
  assert.deepEqual(record.m?.events, []);
});

test('events are also published to the shared derived map', async () => {
  const ctx = context({ kind: 'dissolve' });
  await transitionsCapability.run(ctx);
  const events = /** @type {any[]} */ (ctx.derived.get('video.transitions'));
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'dissolve');
});

test('the engine runs transitions after shots', async () => {
  const engine = createBreakdown({
    providers: {
      frame: {
        async scenes() {
          return [AT];
        },
        ...frameProvider('cut'),
      },
    },
  });
  const records = await engine.run('transitions', { source: source() });
  assert.equal(records[0].cap, 'transitions');
  assert.equal(records[0].m?.count, 1);
});
