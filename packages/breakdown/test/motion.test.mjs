// `motion` reads the shot list, tracks points between sampled frames and names
// the dominant movement. A pan and a push-in are measured, not guessed; a shot
// without usable texture is unverified rather than static.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBreakdown } from '../src/index.mjs';
import { createBudget } from '../src/budget.mjs';

const W = 160;
const H = 90;

/** Analytic texture with features at every scale; defined for any coordinate. */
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
 * A provider that renders its content at the requested time, so a pan really
 * moves at a fixed number of pixels per second.
 * @param {(t:number, x:number, y:number) => number} render
 * @param {{ duration?: number, scenes?: number[], flat?: boolean }} [options]
 */
function makeProvider(render, { duration = 6, scenes = [3], flat = false } = {}) {
  const frame = (t) => {
    const rgb = new Uint8Array(W * H * 3);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const v = flat ? 0.5 : render(t, x, y);
        const i = (y * W + x) * 3;
        rgb[i] = rgb[i + 1] = rgb[i + 2] = Math.round(v * 255);
      }
    }
    return { t, w: W, h: H, rgb };
  };
  return {
    async *frames(src, opts = {}) {
      const start = opts.start ?? 0;
      const end = opts.end ?? src.duration ?? duration;
      const fps = opts.fps ?? 8;
      const max = opts.max ?? 48;
      const span = Math.max(1e-3, end - start);
      const count = Math.max(2, Math.min(max, Math.round(span * fps) + 1));
      for (let i = 0; i < count; i++) yield frame(start + (span * i) / (count - 1));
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
  sha256: 'a'.repeat(64),
  duration: 6,
  tech: { fps: 10, width: W, height: H },
};

/**
 * @param {ReturnType<typeof makeProvider>} provider
 */
async function probe(provider) {
  const engine = createBreakdown({ providers: { frame: provider } });
  const { records } = await engine.probe('motion', {
    source,
    budget: createBudget({ level: 'L' }),
  });
  assert.equal(records.length, 2, 'one record per shot');
  return records;
}

test('a camera pan right is measured at the rendered speed', async () => {
  // 20 px/s right: content at (x,y) shows field(x - 20t, y).
  const records = await probe(makeProvider((t, x, y) => field(x - 20 * t, y)));
  for (const record of records) {
    assert.equal(record.confidence, 'estimated');
    assert.equal(record.l.movement, 'pan');
    assert.equal(record.l.handheld, false);
    assert.ok(Math.abs(record.md.panPxPerSec - 20) < 4, `pan ${record.md.panPxPerSec}px/s`);
    assert.ok(Math.abs(record.md.zoomPerSec) < 1, `zoom ${record.md.zoomPerSec}%/s`);
    assert.ok(record.m.inlierRatio > 0.8);
  }
  assert.match(records[0].evidenceId, /:s0$/);
  assert.match(records[1].evidenceId, /:s1$/);
});

test('a 5% per second push-in is named and quantified', async () => {
  const cx = W / 2;
  const cy = H / 2;
  const records = await probe(
    makeProvider((t, x, y) => {
      const scale = 1 + 0.05 * t;
      return field((x - cx) / scale + cx, (y - cy) / scale + cy);
    }),
  );
  for (const record of records) {
    assert.equal(record.l.movement, 'push-in');
    assert.ok(Math.abs(record.md.zoomPerSec - 5) < 1.5, `zoom ${record.md.zoomPerSec}%/s`);
    assert.ok(record.md.panPxPerSec < 4, `pan ${record.md.panPxPerSec}px/s`);
  }
});

test('still frames are static, not handheld', async () => {
  const records = await probe(makeProvider((t, x, y) => field(x, y)));
  for (const record of records) {
    assert.equal(record.l.movement, 'static');
    assert.equal(record.l.handheld, false);
    assert.ok(record.m.intensity < 0.05);
  }
});

test('a featureless shot is unverified, never called static', async () => {
  const records = await probe(makeProvider((t, x, y) => field(x, y), { flat: true }));
  for (const record of records) {
    assert.equal(record.confidence, 'unverified');
    assert.ok(record.warnings.includes('tracking-lost'));
    assert.equal(record.md, undefined);
    assert.equal(record.l, undefined);
  }
});

test('without frames the answer is unsupported', async () => {
  const engine = createBreakdown({ providers: {} });
  const records = await engine.run('motion', {
    source,
    budget: createBudget({ level: 'L' }),
  });
  assert.equal(records[0].confidence, 'unsupported');
  assert.ok(records[0].warnings.includes('no-frame-provider'));
});

test('without a shot list the answer is unverified', async () => {
  // The provider renders frames but has no scene detector, so shots is unverified.
  const provider = makeProvider((t, x, y) => field(x, y));
  delete provider.scenes;
  const engine = createBreakdown({ providers: { frame: provider } });
  const records = await engine.run('motion', {
    source,
    budget: createBudget({ level: 'L' }),
  });
  assert.equal(records.length, 1);
  assert.equal(records[0].confidence, 'unverified');
  assert.ok(records[0].warnings.includes('missing-shots'));
});
