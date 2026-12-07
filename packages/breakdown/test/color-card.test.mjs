// The color card (SPEC-012 §3.3, §5.5): stats grow the three-zone cast and hue shares it classifies, and a
// `material-card/0` projects to a `color-card/0` with the coarse vocabulary — measurements, never style words.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBreakdown, createSyntheticFrameProvider, syntheticSource } from '../src/index.mjs';
import { colorCardOf } from '../src/caps/color/card.mjs';
import { parseColorCard } from '../src/schema/color-card.mjs';

/** 20% dark blue, 60% gray, 20% bright warm across the width, so p25/p75 both land inside the gray band. */
function painted() {
  const w = 40, h = 24;
  return (x) => {
    if (x < w * 0.2) return [0.02, 0.02, 0.10];
    if (x < w * 0.8) return [0.5, 0.5, 0.5];
    return [0.95, 0.75, 0.5];
  };
}

const source = syntheticSource({ id: 'card-a', duration: 4 });

test('stats measures the zones and hue shares a card classifies', async () => {
  const engine = createBreakdown({ providers: { frame: createSyntheticFrameProvider({ width: 40, height: 24, frames: 4, paint: painted() }) } });
  const [stats] = await engine.run('stats', { source });
  const m = stats.m;
  assert.equal(typeof m.chromaP50, 'number', 'median chroma');
  assert.ok(m.chromaP50 < 2, `median chroma ${m.chromaP50}`);
  assert.ok(m.shadowAB[1] < -1, `shadow b ${m.shadowAB}`);
  assert.ok(Math.abs(m.midAB[1]) < 2, `mid b ${m.midAB}`);
  assert.ok(m.highAB[1] > 1, `high b ${m.highAB}`);
  const shares = m.hueShares;
  assert.ok(shares.cool > 0.3 && shares.cool < 0.6, `cool ${shares.cool}`);
  assert.ok(shares.warm > 0.3 && shares.warm < 0.6, `warm ${shares.warm}`);
  assert.ok(shares.green < 0.05 && shares.magenta < 0.05, JSON.stringify(shares));
  assert.ok(Math.abs(shares.warm + shares.green + shares.cool + shares.magenta - 1) < 1e-6);
});

/** A `material-card/0` of the shape materialize writes, with the measurements already in its labels. */
function materialCard(labels = {}, { shots = 2, tech = { width: 1920, height: 1080 } } = {}) {
  const runs = Array.from({ length: shots }, (_, i) => ({ start: i, end: i + 1, labels: {}, conf: 'exact' }));
  return {
    schema: 'material-card/0', kind: 'color',
    source: { sha256: 'a'.repeat(64), duration: shots },
    tech,
    labels: {
      Lp: [10, 45, 80], chromaMean: 12, chromaP50: 10, chromaP95: 20, contrast: 20, dynamicRange: 70,
      shadowAB: [1, -2], midAB: [0, 0], highAB: [3, 1], hueShares: { warm: 0.2, green: 0.1, cool: 0.5, magenta: 0.2 },
      ...labels,
    },
    runs,
    signature: { Lp: [10, 45, 80], shotCount: shots, palette: [] },
    coverage: { ran: ['shots', 'stats', 'palette', 'anchor'], skipped: [] },
    warnings: [],
    costMs: 12,
  };
}

test('a color card names key, contrast and saturation in the v0 vocabulary', () => {
  const card = parseColorCard(colorCardOf(materialCard()));
  assert.equal(card.schema, 'color-card/0');
  assert.equal(card.tags.key, 'mid');
  assert.equal(card.tags.contrast, 'high');
  assert.equal(card.tags.saturation, 'mid');
  assert.deepEqual(card.tags.hue, { warm: 0.2, green: 0.1, cool: 0.5, magenta: 0.2 });
  assert.equal(card.warnings.length, 0, card.warnings.join(' '));
  assert.deepEqual(card.coverage.ran, ['shots', 'stats', 'palette', 'anchor']);
});

test('thresholds are the spec’s: 30/60 for key, 40/70 for contrast, 8/15 for saturation', () => {
  const key = (Lp50) => colorCardOf(materialCard({ Lp: [0, Lp50, 100] })).tags.key;
  assert.deepEqual([key(29.9), key(30), key(59.9), key(60)], ['low', 'mid', 'mid', 'high']);
  const contrast = (dynamicRange) => colorCardOf(materialCard({ dynamicRange })).tags.contrast;
  assert.deepEqual([contrast(39.9), contrast(40), contrast(69.9), contrast(70)], ['low', 'mid', 'mid', 'high']);
  const saturation = (chromaP50) => colorCardOf(materialCard({ chromaP50 })).tags.saturation;
  assert.deepEqual([saturation(7.9), saturation(8), saturation(14.9), saturation(15)], ['low', 'mid', 'mid', 'high']);
});

test('a cast is named only past three ΔE from neutral, in the spec’s families', () => {
  const tags = colorCardOf(materialCard({ shadowAB: [5, -1], midAB: [-1, 5], highAB: [2, -5] })).tags;
  assert.equal(tags.cast.shadow, 'magenta');
  assert.equal(tags.cast.mid, 'green');
  assert.equal(tags.cast.high, 'magenta');
  assert.equal(colorCardOf(materialCard({ shadowAB: [2.9, 0] })).tags.cast.shadow, 'neutral');
  assert.equal(colorCardOf(materialCard({ shadowAB: [-4, -1] })).tags.cast.shadow, 'cool');
  assert.equal(colorCardOf(materialCard({ shadowAB: [4, 3] })).tags.cast.shadow, 'warm');
});

test('warnings say when a measurement cannot be trusted, and never on a healthy card', () => {
  assert.ok(colorCardOf(materialCard({ Lp: [0, 45, 55] })).warnings.includes('sparse-highlights'));
  assert.ok(colorCardOf(materialCard({ chromaP50: 3 })).warnings.includes('near-neutral'));
  assert.ok(colorCardOf(materialCard({}, { shots: 1 })).warnings.includes('single-shot'));
  assert.ok(colorCardOf(materialCard({ hueShares: { warm: 0.1, green: 0.05, cool: 0.2, magenta: 0.65 } })).warnings.includes('magenta-dominant'));
  assert.deepEqual(colorCardOf(materialCard()).warnings, []);
});
