// `embeddedAssets`: a large, frozen, straight-edged region is a screenshot.
// The classification never claims provenance or rights, only a candidate kind.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBreakdown } from '../src/index.mjs';
import { createBudget } from '../src/budget.mjs';
import { createSyntheticOcrProvider } from '../src/providers/synthetic.mjs';

const W = 160;
const H = 90;
const RECT = { x0: 16, y0: 8, x1: 144, y1: 72 };

function field(x, y) {
  return (
    0.5 +
    0.18 * Math.sin(x * 0.31 + y * 0.13) +
    0.12 * Math.sin(x * 0.11 - y * 0.27 + 1.3) +
    0.08 * Math.cos(x * 0.57 + y * 0.43)
  );
}

/**
 * A panning background with an optional frozen UI panel: light fill, dark
 * border, two white bars. The panel is block-aligned so it becomes one
 * overlay candidate without edge insets.
 * @param {{ panel?: boolean, ocr?: boolean }} [options]
 */
function makeProvider({ panel = false, ocr = false } = {}) {
  const frame = (t) => {
    const rgb = new Uint8Array(W * H * 3);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const p = (y * W + x) * 3;
        let v = field(x - 20 * t, y);
        if (panel && x >= RECT.x0 && x < RECT.x1 && y >= RECT.y0 && y < RECT.y1) {
          const border = x < RECT.x0 + 2 || x >= RECT.x1 - 2 || y < RECT.y0 + 2 || y >= RECT.y1 - 2;
          const bar = (y === RECT.y0 + 14 || y === RECT.y0 + 26) && x > RECT.x0 + 8 && x < RECT.x1 - 8;
          v = border ? 0.06 : bar ? 0.95 : 0.72;
        }
        const byte = Math.round(Math.min(1, Math.max(0, v)) * 255);
        rgb[p] = rgb[p + 1] = rgb[p + 2] = byte;
      }
    }
    return { t, w: W, h: H, rgb };
  };
  const provider = {
    async *frames(src, opts = {}) {
      const start = opts.start ?? 0;
      const end = opts.end ?? src.duration ?? 6;
      const fps = opts.fps ?? 8;
      const max = opts.max ?? 48;
      const span = Math.max(1e-3, end - start);
      const count = Math.max(2, Math.min(max, Math.round(span * fps) + 1));
      for (let i = 0; i < count; i++) yield frame(start + (span * i) / (count - 1));
    },
  };
  if (ocr) {
    Object.assign(
      provider,
      createSyntheticOcrProvider({
        tracks: [{ t0: 0, t1: 6, text: 'Settings Playlist View', bbox: [0.2, 0.2, 0.5, 0.08] }],
      }),
    );
  }
  return provider;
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

test('a frozen UI panel is a screenshot candidate', async () => {
  const engine = createBreakdown({ providers: { frame: makeProvider({ panel: true }) } });
  const { records } = await engine.probe('embeddedAssets', { source, budget: budget() });
  assert.equal(records.length, 1);
  const record = records[0];
  assert.equal(record.confidence, 'estimated');
  assert.equal(record.l.kind, 'screenshot');
  assert.equal(record.target.type, 'range');
  assert.ok(record.m.freezeRatio >= 0.8);
  assert.ok(record.m.uiChromeScore >= 0.4, `uiChromeScore ${record.m.uiChromeScore}`);
  assert.ok(record.m.bbox[2] * record.m.bbox[3] > 0.15);
});

test('an OCR provider suppresses the missing-OCR warning', async () => {
  const engine = createBreakdown({ providers: { frame: makeProvider({ panel: true, ocr: true }) } });
  const { records } = await engine.probe('embeddedAssets', { source, budget: budget() });
  assert.equal(records[0].l.kind, 'screenshot');
  assert.ok(!records[0].warnings?.includes('no-ocr-provider'));
});

test('without OCR the screenshot is still recognised, with a warning', async () => {
  const engine = createBreakdown({ providers: { frame: makeProvider({ panel: true }) } });
  const { records } = await engine.probe('embeddedAssets', { source, budget: budget() });
  assert.equal(records[0].l.kind, 'screenshot');
  assert.ok(records[0].warnings.includes('no-ocr-provider'));
});

test('no large overlay means an empty summary', async () => {
  const engine = createBreakdown({ providers: { frame: makeProvider() } });
  const { records } = await engine.probe('embeddedAssets', { source, budget: budget() });
  assert.equal(records.length, 1);
  assert.equal(records[0].confidence, 'estimated');
  assert.deepEqual(records[0].m, { assets: [], count: 0 });
});

test('missing overlays mean the upstream was not measured', async () => {
  const engine = createBreakdown({ providers: {} });
  const records = await engine.run('embeddedAssets', { source, budget: budget() });
  assert.equal(records[0].confidence, 'unsupported');
  assert.ok(records[0].warnings.includes('missing-overlays'));
});
