// `openfilm color look make`: a look fitted from a reference, and the tree it writes, tested on synthetic pictures
// whose grade is known (a CDL, a tone and a hue curve), in the working space the operations run in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseColorTransform } from '../../../src/color/ctf.mjs';
import { compile } from '../../../src/color/ops.mjs';
import { intoWorking } from '../../../src/color/page-grade.mjs';
import { lookCtf, readLook } from '../../../src/color/look.mjs';
import { fitLook, lookSummary, chartOf, treeRun } from '../look.mjs';
import { materialOf, mulberry32, truthLooks } from '../bench/synth.mjs';

const TRANSFORMS = fileURLToPath(new URL('../../../src/color/transforms/', import.meta.url));
const OUT = compile(parseColorTransform(readFileSync(`${TRANSFORMS}out-rec709.ctf`, 'utf8'), 'out-rec709.ctf'));

/** A picture of every hue at every level, made in sRGB and taken into ACEScct: 72 × 48. */
function picture(w = 72, h = 48) {
  const rgb = new Float32Array(w * h * 3), o = [0, 0, 0];
  for (let y = 0; y < h; y++) {
    const hue = y / h;
    for (let x = 0; x < w; x++) {
      const v = 0.04 + (x / (w - 1)) * 0.9;
      const c = (1 - Math.abs(2 * v - 1)) * 0.75;
      const hp = hue * 6, k = (n) => (n + hp) % 6;
      const f = (n) => v - c * Math.max(0, Math.min(k(n), 4 - k(n), 1));
      const srgb = [f(5), f(3), f(1)].map((u) => Math.min(1, Math.max(0, u)));
      intoWorking(srgb[0], srgb[1], srgb[2], o);
      const i = (y * w + x) * 3;
      rgb[i] = o[0]; rgb[i + 1] = o[1]; rgb[i + 2] = o[2];
    }
  }
  return { w, h, rgb };
}

/** `pics` through `ops`, pixel by pixel. */
function through(pics, ops) {
  const run = compile(ops), o = [0, 0, 0];
  return pics.map(({ w, h, rgb }) => {
    const out = new Float32Array(rgb.length);
    for (let i = 0; i < rgb.length; i += 3) {
      run(rgb[i], rgb[i + 1], rgb[i + 2], o);
      out[i] = o[0]; out[i + 1] = o[1]; out[i + 2] = o[2];
    }
    return { w, h, rgb: out };
  });
}

/** The reference's picture after a known grade: what a look is fitted to. */
function graded(pic) {
  const manifest = {
    version: 1, slug: 'known', kind: 'layer', space: 'acescct',
    tree: [
      { type: 'cdl', name: 'known-white', slope: [1.06, 1, 0.94], offset: [0.008, 0, -0.006], saturation: 1.1 },
      { type: 'tone', name: 'known-tone', midtones: 0.05, highlights: 0.035, shadows: -0.02 },
      { type: 'hueCurve', name: 'known-hue', hueHue: { points: [[0, 0], [0.25, 0.27], [0.55, 0.57], [0.8, 0.81], [1, 1]] } },
    ],
  };
  return through([pic], parseColorTransform(lookCtf(readLook(manifest)), 'looks/look-known-100.ctf'))[0];
}

test('fitLook recovers a known grade from its reference and writes a readable manifest', () => {
  const source = picture(), target = graded(source);
  const made = fitLook([source], [target], { slug: 'known-back', name: { en: 'Known back' }, created: '2026-12-05T00:00:00.000Z' });
  const look = readLook(made);
  assert.equal(look.slug, 'known-back');
  assert.equal(look.kind, 'layer');
  const types = look.tree.map((n) => n.type);
  assert.ok(types.includes('cdl'), types.join(' '));
  assert.ok(types.includes('tone'), types.join(' '));
  assert.ok(made.analysis.fit.deltaE00_p50 < 2, String(made.analysis.fit.deltaE00_p50));
  assert.ok(made.analysis.fit.deltaE00_p95 < 5, String(made.analysis.fit.deltaE00_p95));
  /* confidence is calibrated against the p95 (SPEC-015 §6.3): this fit's tail is near the residual warning, so it is low */
  assert.ok(made.analysis.confidence >= 0.2 && made.analysis.confidence <= 0.95, String(made.analysis.confidence));
  assert.equal(made.analysis.fit.residual, false);
  assert.equal(made.created, '2026-12-05T00:00:00.000Z');
});

test('fitLook on a picture with nothing done to it makes a look that changes nothing', () => {
  const source = picture();
  const made = fitLook([source], [source], { slug: 'nothing', created: '2026-12-05T00:00:00.000Z' });
  assert.ok(made.analysis.fit.deltaE00_p95 < 0.5, String(made.analysis.fit.deltaE00_p95));
  assert.ok(made.analysis.confidence > 0.8, String(made.analysis.confidence));
  const ops = parseColorTransform(lookCtf(readLook(made)), 'looks/look-nothing-100.ctf');
  const run = compile(ops), o = [0, 0, 0];
  run(0.4, 0.3, 0.7, o);
  assert.ok(Math.abs(o[0] - 0.4) < 0.01 && Math.abs(o[1] - 0.3) < 0.01 && Math.abs(o[2] - 0.7) < 0.01, String(o));
});

test('lookSummary says what a template is, for a list', () => {
  const made = fitLook([picture()], [graded(picture())], { slug: 'summary', created: '2026-12-05T00:00:00.000Z' });
  const line = lookSummary(readLook(made));
  assert.match(line, /^summary {2}summary/);
  assert.match(line, /layer/);
  assert.match(line, /confidence 0\.\d+/);
  assert.match(line, /ΔE00 p95 [\d.]+/);
});

/* A periodic curve's two ends wrap to the same x, and a two-point curve does not read: a fit that moves one side of
 * the hue curve must anchor the other side where it measured it, not leave its untouched ends behind. */
test('a fitted tree writes a hue curve that reads even when only one side of it moved', () => {
  // the synthetic suite's CDL-only fifth look on its chart: hues come back turned, saturation as it was
  const truth = truthLooks(24, 20261205)[4];
  const scene = materialOf('chart', mulberry32(20261205 ^ 0x85ebca6b));
  const run = treeRun(truth.tree), out = [0, 0, 0];
  const target = { w: scene.w, h: scene.h, rgb: new Float32Array(scene.rgb.length) };
  for (let i = 0; i < scene.rgb.length; i += 3) {
    run(scene.rgb[i], scene.rgb[i + 1], scene.rgb[i + 2], out);
    target.rgb[i] = out[0]; target.rgb[i + 1] = out[1]; target.rgb[i + 2] = out[2];
  }
  const made = fitLook([scene], [target], { slug: truth.slug, created: '2026-12-05T00:00:00.000Z' });
  const hue = made.tree.find((n) => n.type === 'hueCurve');
  assert.ok(hue?.hueHue, 'the hue side moved');
  assert.ok(hue.hueSat && hue.hueSat.points.length > 2, 'the saturation side is anchored where measured, not left at its ends');
  assert.doesNotThrow(() => treeRun(made.tree));
});

test('fitLook refuses pictures that do not pair', () => {  assert.throws(() => fitLook([picture()], [picture(36, 24)], { slug: 'bad' }), /pair/);
  assert.throws(() => fitLook([], [], { slug: 'bad' }), /pair/);
});

test('fitLook unpaired fits a neutral chart to an external reference and says the fit is not paired', () => {
  const made = fitLook([chartOf()], [graded(picture())], { slug: 'from-picture', paired: false, created: '2026-12-05T00:00:00.000Z' });
  assert.equal(made.analysis.reference.paired, false);
  assert.equal(made.analysis.fit.paired, false);
  assert.ok(made.analysis.fit.quantileDelta.L >= 0);
  assert.ok(made.analysis.fit.wasserstein.L >= 0);
  assert.ok(made.tree.some((n) => n.type === 'cdl'), made.tree.map((n) => n.type).join(' '));
  assert.match(lookSummary(readLook(made)), /Lab Δ q /);
});
