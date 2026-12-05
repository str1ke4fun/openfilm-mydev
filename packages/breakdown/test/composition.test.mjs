// `composition`: letterbox bars come from the pixels; shot scale comes from a
// host face box. Without a face provider the scale is omitted, not invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBreakdown } from '../src/index.mjs';
import { createBudget } from '../src/budget.mjs';

const W = 160;
const H = 90;
const BARS = 12;

function field(x, y) {
  return Math.min(
    1,
    Math.max(
      0,
      0.55 +
        0.2 * Math.sin(x * 0.31 + y * 0.13) +
        0.15 * Math.sin(x * 0.11 - y * 0.27 + 1.3) +
        0.1 * Math.cos(x * 0.57 + y * 0.43),
    ),
  );
}

/**
 * @param {{ bars?: number, faces?: (opts: object) => Promise<{t?:number,box:number[]}[]> }} [options]
 */
function makeProvider({ bars = 0, faces } = {}) {
  const frame = (t) => {
    const rgb = new Uint8Array(W * H * 3);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const inBar = y < bars || y >= H - bars;
        const v = inBar ? 0 : field(x, y);
        const p = (y * W + x) * 3;
        rgb[p] = rgb[p + 1] = rgb[p + 2] = Math.round(v * 255);
      }
    }
    return { t, w: W, h: H, rgb };
  };
  return {
    async *frames(src, opts = {}) {
      const start = opts.start ?? 0;
      const end = opts.end ?? src.duration ?? 6;
      const fps = opts.fps ?? 8;
      const max = opts.max ?? 48;
      const span = Math.max(1e-3, end - start);
      const count = Math.max(2, Math.min(max, Math.round(span * fps) + 1));
      for (let i = 0; i < count; i++) yield frame(start + (span * i) / (count - 1));
    },
    async scenes() {
      return [3];
    },
    ...(faces ? { faces: async (src, opts) => faces(opts ?? {}) } : {}),
  };
}

const source = {
  schema: 'source-ref/0',
  id: 'clip.mp4',
  uri: 'file:///clip.mp4',
  sha256: 'c'.repeat(64),
  duration: 6,
  tech: { fps: 10, width: W, height: H },
};

const budget = () => createBudget({ level: 'L' });

test('letterbox bars are measured as fractions of the frame', async () => {
  const engine = createBreakdown({ providers: { frame: makeProvider({ bars: BARS }) } });
  const { records } = await engine.probe('composition', { source, budget: budget() });
  assert.equal(records.length, 2);
  for (const record of records) {
    assert.equal(record.confidence, 'hypothesis');
    assert.ok(Math.abs(record.m.letterbox.top - BARS / H) < 0.02, `top ${record.m.letterbox.top}`);
    assert.ok(Math.abs(record.m.letterbox.bottom - BARS / H) < 0.02, `bottom ${record.m.letterbox.bottom}`);
    assert.equal(record.m.letterbox.left, 0);
    assert.equal(record.m.letterbox.right, 0);
  }
});

test('a face box turns into a shot scale', async () => {
  const engine = createBreakdown({
    providers: {
      frame: makeProvider({ faces: async () => [{ t: 1, box: [0.3, 0.2, 0.4, 0.6] }] }),
    },
  });
  const { records } = await engine.probe('composition', { source, budget: budget() });
  for (const record of records) {
    assert.equal(record.l.shotScale, 'ecu');
    assert.deepEqual(record.m.subjectBox, [0.3, 0.2, 0.4, 0.6]);
    assert.ok(Math.abs(record.m.faceAreaRatio - 0.24) < 0.01);
  }
});

test('a medium face box is a medium shot', async () => {
  const engine = createBreakdown({
    providers: { frame: makeProvider({ faces: async () => [{ box: [0.35, 0.3, 0.3, 0.12] }] }) },
  });
  const { records } = await engine.probe('composition', { source, budget: budget() });
  assert.equal(records[0].l.shotScale, 'ms');
});

test('without a face provider the scale is unsupported, not an empty value', async () => {
  const engine = createBreakdown({ providers: { frame: makeProvider() } });
  const { records } = await engine.probe('composition', { source, budget: budget() });
  for (const record of records) {
    assert.equal(record.l.shotScale, 'unsupported');
    assert.equal(record.m.subjectBox, undefined, 'no invented subject box');
    assert.ok(record.warnings.includes('no-face-provider'));
  }
});

test('without frames the answer is unsupported', async () => {
  const engine = createBreakdown({ providers: {} });
  const records = await engine.run('composition', { source, budget: budget() });
  assert.equal(records[0].confidence, 'unsupported');
  assert.ok(records[0].warnings.includes('no-frame-provider'));
});

test('without a shot list the answer is unverified', async () => {
  const provider = makeProvider();
  delete provider.scenes;
  const engine = createBreakdown({ providers: { frame: provider } });
  const records = await engine.run('composition', { source, budget: budget() });
  assert.equal(records[0].confidence, 'unverified');
  assert.ok(records[0].warnings.includes('missing-shots'));
});
