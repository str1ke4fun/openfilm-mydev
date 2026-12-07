import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { parseColorTransform } from './ctf.mjs';
import { compile } from './ops.mjs';
import { lookOf, withLook, withChain, chainOf } from './chain.mjs';
import { lut3dXml } from './edit.mjs';
import { lookCtf, lookPath, readLook, screenOpsOf, strengthOf } from './look.mjs';

/* The SHA-256 of a compiled file, kept here: `look.mjs` is bundled for the browser too, where node:crypto is absent. */
const lookHash = (/** @type {Record<string, any>} */ look, /** @type {{ strength?: number, screen?: boolean }} */ how) =>
  createHash('sha256').update(lookCtf(look, how)).digest('hex');


/** A manifest of the shape SPEC-015 §5.1 gives, its tree mixing every node kind. */
const manifest = () => ({
  version: 1,
  slug: 'amber-night',
  name: { en: 'Amber night', 'zh-CN': '琥珀夜' },
  kind: 'layer',
  space: 'acescct',
  source: { type: 'clip', ref: 'film.html#s12', sha1: 'abc', input: 'rec709', seconds: [1.2], width: 960 },
  tree: [
    { type: 'matrix', name: 'look-matrix', matrix: [1.02, 0.01, 0, 0, 1, 0.005, 0, 0, 0.98], offset: [0.002, 0, -0.001] },
    { type: 'cdl', name: 'look-white', slope: [1.03, 1, 0.94], offset: [0.004, 0, -0.006], power: [1, 1, 1], saturation: 1.05 },
    { type: 'tone', name: 'look-tone', style: 'log', midtones: 0.12, highlights: 0.04, shadows: -0.03 },
    { type: 'rgbCurve', name: 'look-curve', red: { points: [[0, 0], [0.5, 0.54], [1, 1]] } },
    { type: 'hueCurve', name: 'look-hue', hueHue: { points: [[0, 0], [0.55, 0.58], [1, 1]] } },
    { type: 'lut1d', name: 'look-1d', size: 2, values: [0, 0.01, 0.02, 0.98, 1, 1] },
  ],
  strength: { default: 1, steps: [0.25, 0.5, 0.75, 1] },
  analysis: { confidence: 0.78, warnings: [], screen: { exact: false, skipped: ['GradingHueCurve'] } },
  created: '2026-11-23T12:00:00.000Z',
  tool: { name: 'openfilm', version: '0.4.0' },
});

const rejects = (change, pattern) => {
  const raw = manifest();
  change(raw);
  assert.throws(() => readLook(raw), pattern);
};

test('readLook keeps a manifest as it is, its tree the truth', () => {
  const look = readLook(manifest());
  assert.equal(look.slug, 'amber-night');
  assert.equal(look.kind, 'layer');
  assert.equal(look.tree.length, 6);
  assert.equal(look.tree[1].type, 'cdl');
  assert.deepEqual(look.tree[1].slope, [1.03, 1, 0.94]);
  assert.equal(look.name.en, 'Amber night');
  assert.equal(look.source.sha1, 'abc');
});

test('readLook accepts JSON text and fills what a tree node may leave out', () => {
  const raw = {
    version: 1,
    slug: 'plain',
    kind: 'layer',
    space: 'acescct',
    tree: [
      { type: 'cdl' },
      { type: 'tone' },
      { type: 'rgbCurve', master: { points: [[0, 0], [1, 1]] } },
      { type: 'matrix', matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1] },
    ],
  };
  const look = readLook(JSON.stringify(raw));
  assert.deepEqual(look.tree[0], { type: 'cdl', name: 'look-plain-0', slope: [1, 1, 1], offset: [0, 0, 0], power: [1, 1, 1], saturation: 1 });
  assert.equal(look.tree[1].name, 'look-plain-1');
  assert.deepEqual(look.tree[3].offset, [0, 0, 0]);
  assert.equal(look.name, undefined);
});

test('readLook rejects what is not a look', () => {
  rejects((l) => { l.version = 2; }, /version/);
  rejects((l) => { l.version = undefined; }, /version/);
  rejects((l) => { l.slug = '../escape'; }, /slug/);
  rejects((l) => { l.slug = 'Upper Case'; }, /slug/);
  rejects((l) => { l.kind = 'filter'; }, /kind/);
  rejects((l) => { l.space = 'srgb'; }, /space/);
  rejects((l) => { l.tree = []; }, /tree/);
  rejects((l) => { l.tree = [{ type: 'blur', name: 'x' }]; }, /unknown node type/);
  rejects((l) => { l.tree = [{ type: 'cdl', name: 'a' }, { type: 'cdl', name: 'a' }]; }, /duplicate/);
  rejects((l) => { l.tree = [{ type: 'cdl', slope: [1, 1] }]; }, /slope/);
  rejects((l) => { l.tree = [{ type: 'lut3d', size: 2, values: [0, 0, 0] }]; }, /values/);
  rejects((l) => { l.residual = '../elsewhere/residual.cube'; }, /residual/);
  rejects((l) => { l.residual = '/tmp/residual.cube'; }, /residual/);
  rejects((l) => { l.residual = 'residuals/other-33.cube'; }, /residual/);
  const withResidual = manifest();
  withResidual.residual = 'residuals/amber-night-33.cube';
  withResidual.analysis.residual = { strength: 0.4, shrink: 0.8 };
  assert.equal(readLook(withResidual).residual, 'residuals/amber-night-33.cube');
});

test('a screen look takes only nodes a page can draw', () => {
  const ok = manifest();
  ok.kind = 'screen';
  ok.tree = [
    { type: 'matrix', name: 'm', matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1] },
    { type: 'cdl', name: 'c', saturation: 1.1 },
    { type: 'lut1d', name: 'l', size: 2, values: [0, 0, 0, 1, 1, 1] },
    { type: 'rgbCurve', name: 'r', red: { points: [[0, 0], [1, 1.02]] } },
  ];
  assert.equal(readLook(ok).kind, 'screen');
  const tone = manifest();
  tone.kind = 'screen';
  assert.throws(() => readLook(tone), /screen/);
  const hue = manifest();
  hue.kind = 'screen';
  hue.tree = [{ type: 'hueCurve', name: 'h', hueSat: { points: [[0, 1], [1, 1]] } }];
  assert.throws(() => readLook(hue), /screen/);
});

test('strengthOf interpolates in parameter space, identity at 0 and untouched at 1', () => {
  const look = readLook(manifest());
  const full = strengthOf(look, 1);
  assert.deepEqual(full.tree[1].slope, [1.03, 1, 0.94]);
  assert.equal(full.tree[2].midtones.m, 0.12);

  const none = strengthOf(look, 0);
  const [m, cdl, tone, rgb] = none.tree;
  assert.deepEqual(m.matrix, [1, 0, 0, 0, 1, 0, 0, 0, 1]);
  assert.deepEqual(m.offset, [0, 0, 0]);
  assert.deepEqual(cdl.slope, [1, 1, 1]);
  assert.deepEqual(cdl.offset, [0, 0, 0]);
  assert.equal(cdl.saturation, 1);
  assert.deepEqual(tone.midtones, { r: 0, g: 0, b: 0, m: 0 });
  assert.equal(tone.highlights.m, 0);
  assert.deepEqual(rgb.red.points, [[0, 0], [0.5, 0.5], [1, 1]]);
  assert.deepEqual(none.tree[4].hueHue.points, [[0, 0], [0.55, 0.55], [1, 1]]);
  assert.deepEqual(none.tree[5].values, [0, 0, 0, 1, 1, 1]);

  const half = strengthOf(look, 0.5);
  assert.deepEqual(half.tree[1].slope.map((v) => +v.toFixed(6)), [1.015, 1, 0.97]);
  assert.equal(half.tree[1].offset[0], 0.002);
  assert.equal(half.tree[1].saturation, 1.025);
  assert.equal(half.tree[2].midtones.m, 0.06);
  assert.equal(half.tree[2].shadows.m, -0.015);
  assert.deepEqual(half.tree[3].red.points, [[0, 0], [0.5, 0.52], [1, 1]]);

  assert.equal(strengthOf(look, -1).tree[1].saturation, 1);
  assert.equal(strengthOf(look, 2).tree[1].saturation, 1.05);
});

test('lookCtf writes every node, and strength 0 changes nothing', () => {
  const look = readLook(manifest());
  const text = lookCtf(look, { strength: 1 });
  assert.match(text, /<ProcessList version="2.5" id="look-amber-night">/);
  for (const name of ['look-matrix', 'look-white', 'look-tone', 'look-curve', 'look-hue', 'look-1d']) {
    assert.ok(text.includes(`name="${name}"`), name);
  }
  const ops = parseColorTransform(text, 'looks/look-amber-night-100.ctf');
  assert.deepEqual(ops.map((op) => op.type), ['matrix', 'cdl', 'gradingTone', 'gradingRGBCurve', 'gradingHueCurve', 'lut1d']);

  const zero = lookCtf(look, { strength: 0 });
  const identity = compile(parseColorTransform(zero, 'looks/look-amber-night-0.ctf'));
  const out = [0, 0, 0];
  for (const v of [[0.1, 0.4, 0.7], [0.4, 0.4, 0.4], [0, 0.5, 1]]) {
    identity(...v, out);
    assert.ok(out.every((x, i) => Math.abs(x - v[i]) < 1e-9), `${v} → ${out}`);
  }
});

test('lookCtf is deterministic, and its hash is the golden', () => {
  const look = readLook(manifest());
  assert.equal(lookCtf(look, { strength: 0.75 }), lookCtf(look, { strength: 0.75 }));
  /* the same manifest and strength must compile to the same bytes: these are the goldens a compiler change moves */
  const golden = {
    0: '23183029ea077eab6bf9da47fb79ee1fada2247a8ffa52e51a00044f9e61edcd',
    0.25: 'c82dae84d53d89f294086a459a128cdb3099e9fb921b952308abe6600b1e1aef',
    0.5: '52d18baede52bcbbd5351be6c00ef6c26e409be03e997aab7089a0d617edb946',
    0.75: '40f9a1ff103d0e56af95770a413ce73e8846e0b20a71333cebdc07ecff12d915',
    1: '786f30777d23bf615d36fd6e0c39bfb2bb4ab729761a5449d40596c5012fc359',
  };
  for (const [t, digest] of Object.entries(golden)) assert.equal(lookHash(look, { strength: Number(t) }), digest, `strength ${t}`);
  assert.equal(lookHash(look, { strength: 0.75 }), createHash('sha256').update(lookCtf(look, { strength: 0.75 })).digest('hex'));
});

test('screenOpsOf says what a page can draw', () => {
  const look = readLook(manifest());
  const graded = screenOpsOf(look);
  assert.equal(graded.exact, false);
  assert.ok(graded.skipped.includes('GradingHueCurve'), String(graded.skipped));

  const drawable = manifest();
  drawable.tree = [
    { type: 'matrix', name: 'm', matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1] },
    { type: 'cdl', name: 'c', saturation: 1.2 },
  ];
  const plain = screenOpsOf(readLook(drawable));
  assert.deepEqual(plain, { exact: true, skipped: [] });
});

test('lookPath names the compiled file by slug and strength', () => {
  const look = readLook(manifest());
  assert.equal(lookPath(look, { strength: 0.75 }), 'looks/look-amber-night-75.ctf');
  const screen = manifest();
  screen.kind = 'screen';
  screen.tree = [{ type: 'cdl', name: 'c', saturation: 1.2 }];
  assert.equal(lookPath(readLook(screen), { strength: 1 }), 'looks/filter-look-amber-night-100.ctf');
});

test('lookOf reads a compiled look file back, and withLook replaces the same slug', () => {
  assert.deepEqual(lookOf('looks/look-amber-night-75.ctf'), { slug: 'amber-night', strength: 0.75, screen: false });
  assert.deepEqual(lookOf('looks/filter-look-amber-night-100.ctf'), { slug: 'amber-night', strength: 1, screen: true });
  assert.equal(lookOf('looks/shot-s12.ctf'), null);
  assert.equal(lookOf('looks/look-amber-night.ctf'), null);

  const chain = ['looks/in-rec709.ctf', 'looks/look-amber-night-25.ctf', 'looks/shot-s12.ctf', 'looks/out-rec709.ctf'];
  assert.deepEqual(withLook(chain, 'looks/look-amber-night-75.ctf'), [
    'looks/in-rec709.ctf', 'looks/shot-s12.ctf', 'looks/look-amber-night-75.ctf', 'looks/out-rec709.ctf',
  ]);
  const screen = withLook(['looks/in-rec709.ctf', 'looks/look-amber-night-25.ctf', 'looks/shot-s12.ctf', 'looks/out-rec709.ctf'],
    'looks/filter-look-amber-night-100.ctf');
  assert.deepEqual(screen, ['looks/in-rec709.ctf', 'looks/shot-s12.ctf', 'looks/out-rec709.ctf', 'looks/filter-look-amber-night-100.ctf']);
  assert.equal(withChain(null, ['looks/look-x-50.ctf']), '--of-lut: url(looks/look-x-50.ctf)');
});

test('lut3dXml writes a LUT3D a reader takes back', () => {
  const values = [0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1, 1, 1, 0, 0, 1, 0, 1, 1, 1, 0, 1, 1, 1];
  const text = `<?xml version="1.0"?>\n<ProcessList version="2.5" id="t">\n${lut3dXml('residual', { size: 2, values })}\n</ProcessList>\n`;
  const [op] = parseColorTransform(text, 'looks/t.ctf');
  assert.equal(op.type, 'lut3d');
  assert.equal(op.size, 2);
  assert.deepEqual([...op.values], values);
});
