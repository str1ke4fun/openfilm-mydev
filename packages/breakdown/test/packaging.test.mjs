// `packaging`: style estimates for text tracks. White glyphs on a black box
// must read as white text with a black stroke, and the box position must map
// to the nine-grid. No pixels -> no estimate.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBreakdown } from '../src/index.mjs';
import { createBudget } from '../src/budget.mjs';
import { createSyntheticOcrProvider } from '../src/providers/synthetic.mjs';

const W = 160;
const H = 90;
const SUBTITLE = [0.3, 0.8, 0.4, 0.1];

/**
 * Black picture with white bars inside the subtitle box: text-like luma
 * separation without shipping a font renderer.
 * @param {{ colors?: [number, number, number][] }} [options]
 */
function makeProvider({ colors } = {}) {
  const frame = (t, index) => {
    const rgb = new Uint8Array(W * H * 3);
    const [r, g, b] = colors?.[index % colors.length] ?? [255, 255, 255];
    const x0 = Math.round(SUBTITLE[0] * W);
    const x1 = Math.round((SUBTITLE[0] + SUBTITLE[2]) * W);
    const y0 = Math.round(SUBTITLE[1] * H);
    const y1 = Math.round((SUBTITLE[1] + SUBTITLE[3]) * H);
    const band = Math.max(1, Math.round((y1 - y0) * 0.4));
    for (let y = y0 + Math.round((y1 - y0 - band) / 2); y < y0 + Math.round((y1 - y0 - band) / 2) + band; y++) {
      for (let x = x0 + 4; x < x1 - 4; x++) {
        const p = (y * W + x) * 3;
        rgb[p] = r;
        rgb[p + 1] = g;
        rgb[p + 2] = b;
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
      for (let i = 0; i < count; i++) yield frame(start + (span * i) / (count - 1), i);
    },
  };
}

const source = {
  schema: 'source-ref/0',
  id: 'clip.mp4',
  uri: 'file:///clip.mp4',
  sha256: 'a'.repeat(64),
  duration: 6,
  tech: { fps: 10, width: 1920, height: 1080 },
};

const budget = () => createBudget({ level: 'L' });

function captionProvider(options = {}) {
  return {
    ...makeProvider(options),
    ...createSyntheticOcrProvider({
      tracks: [{ t0: 0, t1: 1, text: 'Hello world', bbox: SUBTITLE, confidence: 0.95 }],
    }),
  };
}

test('white text on black yields colours, font size and position', async () => {
  const engine = createBreakdown({ providers: { frame: captionProvider() } });
  const { records } = await engine.probe('packaging', { source, budget: budget() });
  assert.equal(records.length, 1);
  const record = records[0];
  assert.equal(record.confidence, 'model');
  assert.equal(record.md.colorHex, '#FFFFFF');
  assert.equal(record.md.strokeColorHex, '#000000');
  assert.ok(Math.abs(record.md.fontPx - 0.1 * 1080 * 0.85) <= 0.2 * (0.1 * 1080 * 0.85), `fontPx ${record.md.fontPx}`);
  assert.equal(record.md.position, 'bottom-center');
  assert.equal(record.md.fadeInSec, 0);
  assert.equal(record.md.fadeOutSec, 0);
});

test('a colour change across the track is flagged as ambiguous', async () => {
  const engine = createBreakdown({
    providers: { frame: captionProvider({ colors: [[255, 255, 255], [255, 160, 0], [255, 40, 40]] }) },
  });
  const { records } = await engine.probe('packaging', { source, budget: budget() });
  assert.ok(records[0].warnings.includes('style-ambiguous'));
});

test('without OCR text the answer is unsupported', async () => {
  const engine = createBreakdown({ providers: { frame: makeProvider() } });
  const records = await engine.run('packaging', { source, budget: budget() });
  assert.equal(records[0].confidence, 'unsupported');
  assert.ok(records[0].warnings.includes('no-ocr-text'));
});

test('without frames the answer is unsupported', async () => {
  const frame = createSyntheticOcrProvider({
    tracks: [{ t0: 0, t1: 1, text: 'Hello', bbox: SUBTITLE }],
  });
  const engine = createBreakdown({ providers: { frame } });
  const records = await engine.run('packaging', { source, budget: budget() });
  assert.equal(records[0].confidence, 'unsupported');
  assert.ok(records[0].warnings.includes('no-frame-provider'));
});
