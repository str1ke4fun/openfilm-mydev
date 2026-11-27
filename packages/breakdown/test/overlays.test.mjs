// `overlays`: a static patch over a moving picture is an overlay; a picture
// where everything moves has no overlay claim at all.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBreakdown } from '../src/index.mjs';
import { createBudget } from '../src/budget.mjs';
import { makeRecord } from '../src/caps/record.mjs';

const W = 160;
const H = 90;

function field(x, y) {
  return (
    0.5 +
    0.18 * Math.sin(x * 0.31 + y * 0.13) +
    0.12 * Math.sin(x * 0.11 - y * 0.27 + 1.3) +
    0.08 * Math.cos(x * 0.57 + y * 0.43)
  );
}

/**
 * A panning textured background with an optional static red block painted on
 * top of it.
 * @param {{ block?: { x:number, y:number, w:number, h:number } }} [options]
 */
function makeProvider({ block } = {}) {
  const speed = 20;
  const frame = (t) => {
    const rgb = new Uint8Array(W * H * 3);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const inBlock =
          block && x >= block.x && x < block.x + block.w && y >= block.y && y < block.y + block.h;
        const p = (y * W + x) * 3;
        if (inBlock) {
          rgb[p] = 200;
          rgb[p + 1] = 0;
          rgb[p + 2] = 0;
        } else {
          const v = Math.round(field(x - speed * t, y) * 255);
          rgb[p] = rgb[p + 1] = rgb[p + 2] = v;
        }
      }
    }
    return { t, w: W, h: H, rgb };
  };
  return {
    async *frames(src, opts = {}) {
      const start = opts.start ?? 0;
      const end = opts.end ?? src.duration ?? 6;
      const fps = opts.fps ?? 4;
      const max = opts.max ?? 120;
      const span = Math.max(1e-3, end - start);
      const count = Math.max(2, Math.min(max, Math.round(span * fps) + 1));
      for (let i = 0; i < count; i++) yield frame(start + (span * i) / (count - 1));
    },
    async scenes() {
      return [3];
    },
  };
}

const source = {
  schema: 'source-ref/0',
  id: 'clip.mp4',
  uri: 'file:///clip.mp4',
  sha256: 'e'.repeat(64),
  duration: 6,
  tech: { fps: 10, width: W, height: H },
};

const budget = () => createBudget({ level: 'L' });

test('a static block over a moving picture becomes one static track', async () => {
  const engine = createBreakdown({ providers: { frame: makeProvider({ block: { x: 128, y: 8, w: 24, h: 16 } }) } });
  const { records } = await engine.probe('overlays', { source, budget: budget() });
  assert.equal(records.length, 1);
  const record = records[0];
  assert.equal(record.confidence, 'estimated');
  assert.equal(record.target.type, 'range');
  assert.ok(record.target.t1 > record.target.t0);
  const [x, y, w, h] = record.m.bbox;
  assert.ok(Math.abs(x - 128 / W) < 0.03, `x ${x}`);
  assert.ok(Math.abs(y - 8 / H) < 0.03, `y ${y}`);
  assert.ok(Math.abs(w - 24 / W) < 0.03, `w ${w}`);
  assert.ok(Math.abs(h - 16 / H) < 0.03, `h ${h}`);
  assert.equal(record.m.static, true);
  assert.equal(record.m.animation, 'none');
  assert.equal(record.m.kindHint, 'logo');
  assert.equal(record.l.overlay, 'logo');
});

test('a picture where everything moves has no overlay claim', async () => {
  const engine = createBreakdown({ providers: { frame: makeProvider() } });
  const { records } = await engine.probe('overlays', { source, budget: budget() });
  assert.equal(records.length, 1);
  assert.equal(records[0].confidence, 'estimated');
  assert.deepEqual(records[0].m, { tracks: [], count: 0 });
});

test('a full-width stable band is a layout bar, not an overlay', async () => {
  const engine = createBreakdown({ providers: { frame: makeProvider({ block: { x: 0, y: 0, w: W, h: 12 } }) } });
  const { records } = await engine.probe('overlays', { source, budget: budget() });
  for (const record of records) {
    if (record.m?.bbox) assert.ok(record.m.bbox[2] < 0.9, `band leaked as overlay: ${record.m.bbox}`);
  }
  assert.ok(
    records.some((record) => record.warnings?.includes('full-frame-band')),
    `warnings: ${JSON.stringify(records.map((record) => record.warnings))}`,
  );
});

test('the tracks are shared for dependent capabilities', async () => {
  let seen = null;
  const spy = {
    id: 'overlay-spy',
    version: 1,
    inputs: [],
    outputs: [],
    cost: /** @type {const} */ ('S'),
    confidenceCap: /** @type {const} */ ('exact'),
    failureModes: [],
    deps: ['overlays'],
    /** @param {import('../src/providers/types.mjs').CapabilityContext} ctx */
    async run(ctx) {
      seen = ctx.derived.get('video.overlays');
      return [makeRecord(ctx, { cap: spy, confidence: 'exact' })];
    },
  };
  const engine = createBreakdown({
    providers: { frame: makeProvider({ block: { x: 128, y: 8, w: 24, h: 16 } }) },
    capabilities: [spy],
  });
  await engine.probe('overlay-spy', { source, budget: budget() });
  assert.ok(Array.isArray(seen));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].kindHint, 'logo');
  assert.equal(seen[0].frames, 25);
});

test('without a frame provider the answer is unsupported', async () => {
  const engine = createBreakdown({ providers: {} });
  const records = await engine.run('overlays', { source, budget: budget() });
  assert.equal(records[0].confidence, 'unsupported');
  assert.ok(records[0].warnings.includes('no-frame-provider'));
});
