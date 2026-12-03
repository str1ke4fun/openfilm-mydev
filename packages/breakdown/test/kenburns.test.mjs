// `kenburns` reads the motion series and asks whether the movement is one
// linear, rigid gesture. A real zoom qualifies; a writhing frame does not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBreakdown } from '../src/index.mjs';
import { createBudget } from '../src/budget.mjs';

const W = 160;
const H = 90;

function field(x, y) {
  return Math.min(
    1,
    Math.max(
      0,
      0.5 +
        0.2 * Math.sin(x * 0.31 + y * 0.13) +
        0.15 * Math.sin(x * 0.11 - y * 0.27 + 1.3) +
        0.1 * Math.cos(x * 0.57 + y * 0.43),
    ),
  );
}

/**
 * @param {(t:number, x:number, y:number) => number} render
 */
function makeProvider(render, { duration = 6, scenes = [3] } = {}) {
  return {
    async *frames(src, opts = {}) {
      const start = opts.start ?? 0;
      const end = opts.end ?? src.duration ?? duration;
      const fps = opts.fps ?? 8;
      const max = opts.max ?? 48;
      const span = Math.max(1e-3, end - start);
      const count = Math.max(2, Math.min(max, Math.round(span * fps) + 1));
      for (let i = 0; i < count; i++) {
        const t = start + (span * i) / (count - 1);
        const rgb = new Uint8Array(W * H * 3);
        for (let y = 0; y < H; y++) {
          for (let x = 0; x < W; x++) {
            const v = render(t, x, y);
            const p = (y * W + x) * 3;
            rgb[p] = rgb[p + 1] = rgb[p + 2] = Math.round(Math.min(1, Math.max(0, v)) * 255);
          }
        }
        yield { t, w: W, h: H, rgb };
      }
    },
    async scenes() {
      return scenes;
    },
  };
}

const source = {
  schema: 'source-ref/0',
  id: 'clip.mp4',
  uri: 'file:///clip.mp4',
  sha256: 'b'.repeat(64),
  duration: 6,
  tech: { fps: 10, width: W, height: H },
};

const budget = () => createBudget({ level: 'L' });

test('a 1.0 to 1.2 zoom over four seconds is a Ken Burns move', async () => {
  const cx = W / 2;
  const cy = H / 2;
  const engine = createBreakdown({
    providers: {
      frame: makeProvider((t, x, y) => {
        const scale = 1 + 0.05 * t;
        return field((x - cx) / scale + cx, (y - cy) / scale + cy);
      }),
    },
  });
  const { records } = await engine.probe('kenburns', { source, budget: budget() });
  assert.equal(records.length, 2);
  for (const record of records) {
    assert.equal(record.confidence, 'model');
    assert.equal(record.l.motion, 'ken-burns');
    assert.ok(Math.abs(record.md.zoomPerSec - 0.05) < 0.01, `zoom ${record.md.zoomPerSec}/s`);
    assert.ok(record.md.panPxPerSec < 4, `pan ${record.md.panPxPerSec}px/s`);
    assert.ok(record.md.coverage >= 0.8, `coverage ${record.md.coverage}`);
    assert.ok(record.md.residualPx <= 0.6, `residual ${record.md.residualPx}px`);
  }
});

test('a moving, non-rigid frame is not a Ken Burns move', async () => {
  const engine = createBreakdown({
    providers: {
      frame: makeProvider((t, x, y) =>
        field(x + 9 * Math.sin(y * 0.15 + t * 2.1), y + 9 * Math.sin(x * 0.12 - t * 1.7)),
      ),
    },
  });
  const { records } = await engine.probe('kenburns', { source, budget: budget() });
  for (const record of records) {
    assert.notEqual(record.l.motion, 'ken-burns');
    assert.notEqual(record.confidence, 'model');
  }
});

test('a still shot is named static, not Ken Burns', async () => {
  const engine = createBreakdown({ providers: { frame: makeProvider((t, x, y) => field(x, y)) } });
  const { records } = await engine.probe('kenburns', { source, budget: budget() });
  for (const record of records) {
    assert.equal(record.l.motion, 'static');
    assert.equal(record.confidence, 'estimated');
  }
});

test('without a motion series the answer is unsupported', async () => {
  const engine = createBreakdown({ providers: {} });
  const records = await engine.run('kenburns', { source, budget: budget() });
  assert.equal(records.length, 1);
  assert.equal(records[0].confidence, 'unsupported');
  assert.ok(records[0].warnings.includes('missing-motion'));
});
