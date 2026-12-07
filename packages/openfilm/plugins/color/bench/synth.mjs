// @ts-check
/**
 * The synthetic benchmark of SPEC-015 §6.3: truth looks drawn from the space of operations the fitter models, six
 * classes of material, and what the fitter gets back — which operators it chose (F1), how far its parameters are,
 * the fit in ΔE00's functional space, how it holds on another scene of the same class, and how far its confidence is
 * from being right. It is deterministic: a seed and a count name the same suite, and its results file is the number a
 * document quotes (RES-014 says where to look, never a copy of the digits).
 *
 *     node packages/openfilm/plugins/color/bench/synth.mjs --out bench/results/2026-12-05.json
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { intoWorking } from '../../../src/color/page-grade.mjs';
import { fitLook, measureFit, treeRun } from '../look.mjs';
import { quantile } from '../quality.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
/** The size a synthetic scene is drawn at: enough pixels for the hue bins, few enough to run the suite in seconds. */
const W = 64;
const H = 48;
/** The material classes of §6.3: six ways a film's picture is made. */
export const MATERIALS = /** @type {const} */ (['chart', 'skin', 'foliage', 'sky', 'night', 'highkey']);
/** A p95 of ΔE00 at or under this is the fit being right: the reference's look. */
export const ACCEPT = 2;
/** The zones a truth tone moves, and where a fitted one is read from. */
const ZONES = /** @type {const} */ (['shadows', 'midtones', 'highlights']);

const clamp = (/** @type {number} */ v, /** @type {number} */ lo, /** @type {number} */ hi) => Math.min(hi, Math.max(lo, v));
const clamp01 = (/** @type {number} */ v) => clamp(v, 0, 1);
const round2 = (/** @type {number} */ v) => Math.round(v * 100) / 100;
const medianOf = (/** @type {number[]} */ xs) => (xs.length ? quantile([...xs].sort((a, b) => a - b), 0.5) : NaN);

/** A deterministic PRNG (mulberry32): the same seed draws the same suite. @param {number} seed */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** HSV to sRGB, the hue around the wheel 0–1. @param {number} h @param {number} s @param {number} v */
function hsvToRgb(h, s, v) {
  const hp = (((h % 1) + 1) % 1) * 6, c = v * s, x = c * (1 - Math.abs((hp % 2) - 1)), m = v - c;
  let r = 0, g = 0, b = 0;
  if (hp < 1) [r, g, b] = [c, x, 0];
  else if (hp < 2) [r, g, b] = [x, c, 0];
  else if (hp < 3) [r, g, b] = [0, c, x];
  else if (hp < 4) [r, g, b] = [0, x, c];
  else if (hp < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [r + m, g + m, b + m];
}

/**
 * A scene from a per-pixel function that returns sRGB, in the working space, where a grade's tree works.
 * @param {(x: number, y: number) => number[]} pixel
 */
function sceneOf(pixel) {
  const rgb = new Float32Array(W * H * 3), o = [0, 0, 0];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const c = pixel(x, y);
      intoWorking(clamp01(c[0]), clamp01(c[1]), clamp01(c[2]), o);
      const i = (y * W + x) * 3;
      rgb[i] = o[0]; rgb[i + 1] = o[1]; rgb[i + 2] = o[2];
    }
  }
  return { w: W, h: H, rgb };
}

/**
 * One material class's scene, drawn from `rng`: the same class at another seed is another scene of the same kind.
 * @param {string} klass @param {() => number} rng
 */
export function materialOf(klass, rng) {
  const noise = () => rng() + rng() - 1;
  if (klass === 'chart') {
    /* every level and every hue, as the neutral chart a distribution fit is compared on */
    return sceneOf((x, y) => {
      const v = 0.04 + (x / (W - 1)) * 0.9, n = noise() * 0.01;
      const hp = (y / H) * 6, k = (/** @type {number} */ q) => (q + hp) % 6;
      const f = (/** @type {number} */ q) => v - (1 - Math.abs(2 * v - 1)) * 0.75 * Math.max(0, Math.min(k(q), 4 - k(q), 1));
      return [f(5) + n, f(3) + n, f(1) + n];
    });
  }
  if (klass === 'skin') {
    /* soft-lit skin on a dark warm backdrop: the hue a face is, under a key light */
    const blobs = Array.from({ length: 4 }, () => ({ x: 0.2 + 0.6 * rng(), y: 0.15 + 0.7 * rng(), r: 0.18 + 0.22 * rng() }));
    return sceneOf((x, y) => {
      const u = x / (W - 1), v = y / (H - 1), n = noise();
      let light = 0;
      for (const b of blobs) light = Math.max(light, 1 - Math.hypot(u - b.x, (v - b.y) * 1.35) / b.r);
      light = clamp01(light);
      return hsvToRgb(0.055 + 0.02 * n, clamp01(0.2 + 0.3 * light + 0.05 * n), clamp01(0.12 + 0.68 * light + 0.04 * n));
    });
  }
  if (klass === 'foliage') {
    /* greens over a range of light, a few twigs of brown */
    return sceneOf((x, y) => {
      const u = x / (W - 1), v = y / (H - 1), n = noise();
      if (Math.abs(Math.sin(u * 7 + v * 3)) < 0.06) return hsvToRgb(0.07 + 0.02 * n, 0.35, 0.18 + 0.1 * v);
      return hsvToRgb(0.24 + 0.13 * (0.5 + 0.5 * Math.sin(u * 5 + v * 4)) + 0.02 * n,
        clamp01(0.45 + 0.3 * (0.5 + 0.5 * Math.sin(v * 9))), clamp01(0.1 + 0.55 * v + 0.08 * n));
    });
  }
  if (klass === 'sky') {
    /* a blue gradient to a pale horizon over warm ground */
    return sceneOf((x, y) => {
      const v = y / (H - 1), n = noise();
      if (v < 0.62) {
        const t = v / 0.62;
        return hsvToRgb(0.6 - 0.05 * t + 0.01 * n, clamp01(0.72 - 0.45 * t), clamp01(0.24 + 0.55 * t + 0.02 * n));
      }
      const t = (v - 0.62) / 0.38;
      return hsvToRgb(0.09 + 0.02 * n, 0.35, clamp01(0.3 - 0.12 * t + 0.03 * n));
    });
  }
  if (klass === 'night') {
    /* a low-key scene with a few warm points of light against cool shadows */
    const lights = Array.from({ length: 4 }, () => ({ x: 0.1 + 0.8 * rng(), y: 0.15 + 0.7 * rng(), r: 0.04 + 0.05 * rng() }));
    return sceneOf((x, y) => {
      const u = x / (W - 1), v = y / (H - 1), n = noise();
      let glow = 0;
      for (const l of lights) glow = Math.max(glow, 1 - Math.hypot(u - l.x, v - l.y) / l.r);
      glow = clamp01(glow);
      if (glow > 0.15) return hsvToRgb(0.085 + 0.01 * n, 0.6, clamp01(0.55 + 0.4 * glow));
      return hsvToRgb(0.63 + 0.02 * n, clamp01(0.25 + 0.25 * rng()), clamp01(0.03 + 0.22 * rng()));
    });
  }
  if (klass === 'highkey') {
    /* a bright, low-contrast scene, pastels across the wheel */
    return sceneOf((x, y) => {
      const u = x / (W - 1), v = y / (H - 1), n = noise();
      return hsvToRgb(u + 0.05 * Math.sin(v * 6), clamp01(0.08 + 0.16 * (0.5 + 0.5 * Math.sin(u * 8 + v * 5)) + 0.03 * n),
        clamp01(0.6 + 0.3 * (0.5 + 0.5 * Math.sin(u * 3 - v * 4)) + 0.04 * n));
    });
  }
  throw new Error(`no such material: ${klass}`);
}

/** The four shapes a truth look takes: which of the fitter's three operations it is made of. */
const SHAPES = /** @type {const} */ (['cdl', 'tone', 'hue', 'all']);

/**
 * One truth look from the restricted space: a CDL always, a tone and a hue curve by its shape.
 * @param {() => number} rng @param {number} i
 */
function truthOf(rng, i) {
  const range = (/** @type {number} */ lo, /** @type {number} */ hi) => lo + (hi - lo) * rng();
  const shape = SHAPES[i % SHAPES.length];
  const warm = range(-0.18, 0.18);
  const slope = [
    clamp(1 + warm + range(-0.1, 0.1), 0.72, 1.35),
    clamp(1 + range(-0.1, 0.1), 0.72, 1.35),
    clamp(1 - warm + range(-0.1, 0.1), 0.72, 1.35),
  ];
  /** @type {Record<string, any>[]} */
  const tree = [{
    type: 'cdl', name: '', slope, offset: [range(-0.02, 0.02), range(-0.02, 0.02), range(-0.02, 0.02)], power: [1, 1, 1],
    saturation: clamp(range(0.85, 1.2), 0.7, 1.4),
  }];
  if (shape === 'tone' || shape === 'all') {
    /** @type {Record<string, any>} */
    const tone = { type: 'tone', name: '' };
    const dir = rng() < 0.5 ? -1 : 1, zones = rng() < 0.5 ? 1 : 2, start = Math.floor(rng() * ZONES.length);
    for (let k = 0; k < zones; k++) {
      const a = dir * range(0.04, 0.12);
      tone[ZONES[(start + k) % ZONES.length]] = { r: a, g: a, b: a, m: a };
    }
    tree.push(tone);
  }
  if (shape === 'hue' || shape === 'all') {
    const d = range(0.02, 0.045) * (rng() < 0.5 ? -1 : 1), ratio = range(0.85, 1.18);
    tree.push({
      type: 'hueCurve', name: '',
      hueHue: { points: [[0, 0], [0.5, clamp01(0.5 + d)], [1, 1]] },
      hueSat: { points: [[0, 1], [0.5, ratio], [1, 1]] },
    });
  }
  return { slug: `truth-${String(i + 1).padStart(2, '0')}`, shape, tree };
}

/**
 * The suite's truth looks: as many as asked, in the four shapes by turn, the same for a seed.
 * @param {number} [count] @param {number} [seed]
 */
export function truthLooks(count = 24, seed = 20261205) {
  const rng = mulberry32(seed);
  return Array.from({ length: count }, (_, i) => truthOf(rng, i));
}

/** A scene drawn through a tree. @param {(r: number, g: number, b: number, out: number[]) => void} run @param {{ w: number, h: number, rgb: Float32Array }} scene */
function drawnBy(run, scene) {
  const rgb = new Float32Array(scene.rgb.length), out = [0, 0, 0];
  for (let i = 0; i < scene.rgb.length; i += 3) {
    run(scene.rgb[i], scene.rgb[i + 1], scene.rgb[i + 2], out);
    rgb[i] = out[0]; rgb[i + 1] = out[1]; rgb[i + 2] = out[2];
  }
  return { w: scene.w, h: scene.h, rgb };
}

/** A scene's pixels as triples. @param {{ rgb: Float32Array }} scene */
function triplesOf(scene) {
  /** @type {number[][]} */ const out = [];
  for (let i = 0; i < scene.rgb.length; i += 3) out.push([scene.rgb[i], scene.rgb[i + 1], scene.rgb[i + 2]]);
  return out;
}

/** F1 of one fit's operator set against its truth's: the types chosen right over what was chosen and what was there. @param {string[]} truth @param {string[]} fit */
function f1Of(truth, fit) {
  const t = new Set(truth), p = new Set(fit);
  const hit = [...t].filter((x) => p.has(x)).length;
  const precision = p.size ? hit / p.size : 0, recall = t.size ? hit / t.size : 0;
  return precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
}

/** A CDL's parameter error against the truth's: the mean absolute difference of slope, offset and saturation. @param {Record<string, any>} truth @param {Record<string, any> | undefined} fit */
function cdlError(truth, fit) {
  if (!fit) return null;
  const diff = (/** @type {number[]} */ a, /** @type {number[]} */ b) => a.reduce((s, v, i) => s + Math.abs(v - (b[i] ?? 0)), 0) / a.length;
  return {
    slope: diff(truth.slope, fit.slope ?? [1, 1, 1]),
    offset: diff(truth.offset, fit.offset ?? [0, 0, 0]),
    saturation: Math.abs(truth.saturation - (fit.saturation ?? 1)),
  };
}

/** A tone's amount error against the truth's, zone by zone (a zone a tree does not move is 0). @param {Record<string, any>} truth @param {Record<string, any> | undefined} fit */
function toneError(truth, fit) {
  const amount = (/** @type {Record<string, any> | undefined} */ node, /** @type {string} */ zone) => {
    const z = node?.[zone];
    return z ? (z.r + z.g + z.b + z.m) / 4 : 0;
  };
  return ZONES.reduce((s, zone) => s + Math.abs(amount(truth, zone) - amount(fit, zone)), 0) / ZONES.length;
}

/**
 * The suite: each truth look fitted from every material class's first scene, its own fit measured on it and on the
 * class's second scene. Returns the report a results file keeps and a document quotes.
 * @param {{ looks?: number, seed?: number, materials?: readonly string[], date?: string }} [opts]
 */
export function runSuite({ looks = 24, seed = 20261205, materials = MATERIALS, date = '2026-12-05' } = {}) {
  const started = performance.now();
  const truths = truthLooks(looks, seed);
  const scenes = new Map(materials.map((klass, k) => [klass, {
    a: materialOf(klass, mulberry32(seed ^ (k * 0x9e3779b1) ^ 0x85ebca6b)),
    b: materialOf(klass, mulberry32(seed ^ (k * 0x9e3779b1) ^ 0xc2b2ae35)),
  }]));

  /** @type {Record<string, any>[]} */ const rows = [];
  for (const truth of truths) {
    const truthRun = treeRun(truth.tree);
    const types = truth.tree.map((n) => n.type);
    for (const [klass, pair] of scenes) {
      const target = drawnBy(truthRun, pair.a);
      const t0 = performance.now();
      const fit = fitLook([pair.a], [target], { slug: `bench-${truth.slug}`, paired: true, created: '2026-12-05T00:00:00.000Z' });
      const fitMs = performance.now() - t0;
      const fitTypes = fit.tree.map((n) => n.type);
      const same = fit.analysis.fit;
      const cross = measureFit(triplesOf(pair.b), triplesOf(drawnBy(truthRun, pair.b)), fit.tree);
      const truthCdl = truth.tree.find((n) => n.type === 'cdl') ?? null;
      const fitCdl = fit.tree.find((n) => n.type === 'cdl');
      const truthTone = truth.tree.find((n) => n.type === 'tone');
      const fitTone = fit.tree.find((n) => n.type === 'tone');
      rows.push({
        look: truth.slug, shape: truth.shape, material: klass,
        truthTypes: types, fitTypes,
        f1: f1Of(types, fitTypes),
        sameP50: same.deltaE00_p50, sameP95: same.deltaE00_p95, over2: same.over2,
        crossP95: cross.deltaE00_p95,
        ratio: cross.deltaE00_p95 / Math.max(same.deltaE00_p95, 0.5),
        confidence: fit.analysis.confidence,
        accurate: same.deltaE00_p95 <= ACCEPT,
        cdl: truth.shape === 'cdl' && truthCdl ? cdlError(truthCdl, fitCdl) : null,
        tone: truthTone ? toneError(truthTone, fitTone) : null,
        fitMs: round2(fitMs),
      });
    }
  }

  /* operators: micro F1 over the rows' labels, and the macro mean */
  let tp = 0, fp = 0, fn = 0;
  for (const r of rows) {
    const t = new Set(r.truthTypes), p = new Set(r.fitTypes);
    const hit = [...t].filter((x) => p.has(x)).length;
    tp += hit; fp += p.size - hit; fn += t.size - hit;
  }
  const precision = tp + fp ? tp / (tp + fp) : 0, recall = tp + fn ? tp / (tp + fn) : 0;
  const microF1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;

  /* parameters: CDL on the looks that are only a CDL; tone on those that move a zone */
  const cdlRows = rows.map((r) => r.cdl).filter((c) => c);
  const toneRows = rows.map((r) => r.tone).filter((v) => typeof v === 'number');
  const avg = (/** @type {Record<string, number>[]} */ xs, /** @type {string} */ k) => medianOf(xs.map((x) => x[k]));

  /* the fit in ΔE00's functional space */
  const p95s = rows.map((r) => r.sameP95).sort((a, b) => a - b);
  const functional = {
    p50: medianOf(rows.map((r) => r.sameP50)),
    p95: quantile(p95s, 0.5),
    p95p90: quantile(p95s, 0.9),
    /* the share of pixels a median fit leaves over ΔE00 2, averaged over the rows */
    over2: rows.reduce((s, r) => s + r.over2, 0) / rows.length,
    residual3: rows.filter((r) => r.sameP95 > 3).length,
    worst: p95s[p95s.length - 1],
  };

  /* another scene: the fit on the second scene of the class against the same error on the first */
  const ratios = rows.map((r) => r.ratio).sort((a, b) => a - b);
  const generalization = {
    ratio: quantile(ratios, 0.5),
    ratioP90: quantile(ratios, 0.9),
    within2x: rows.filter((r) => r.ratio <= 2).length / rows.length,
    delta: medianOf(rows.map((r) => r.crossP95 - r.sameP95)),
  };

  /* confidence against being right, in five bins over the confidence's range */
  const edges = [0.2, 0.4, 0.6, 0.8, 1.01];
  const bins = edges.slice(0, -1).map((from, i) => {
    const inBin = rows.filter((r) => r.confidence >= from && r.confidence < edges[i + 1]);
    return {
      from, to: edges[i + 1],
      n: inBin.length,
      confidence: inBin.length ? inBin.reduce((s, r) => s + r.confidence, 0) / inBin.length : 0,
      accuracy: inBin.length ? inBin.filter((r) => r.accurate).length / inBin.length : 0,
    };
  });
  const ece = bins.reduce((s, b) => s + (b.n / rows.length) * Math.abs(b.accuracy - b.confidence), 0);

  /* cost */
  const fitMs = rows.map((r) => r.fitMs).sort((a, b) => a - b);

  const report = {
    suite: 'synth',
    date,
    seed,
    looks: truths.length,
    materials: [...materials],
    truth: truths.map((t) => ({ slug: t.slug, shape: t.shape, tree: t.tree.map((n) => n.type) })),
    metrics: {
      operator: { microF1, precision, recall, macroF1: rows.reduce((s, r) => s + r.f1, 0) / rows.length },
      parameter: {
        cdl: cdlRows.length ? { n: cdlRows.length, slope: avg(cdlRows, 'slope'), offset: avg(cdlRows, 'offset'), saturation: avg(cdlRows, 'saturation') } : null,
        tone: toneRows.length ? { n: toneRows.length, amount: medianOf(toneRows) } : null,
      },
      functional,
      generalization,
      calibration: { ece, accept: ACCEPT, accuracy: rows.filter((r) => r.accurate).length / rows.length, bins },
      cost: { fitMsWall: quantile(fitMs, 0.5), fitMsP95: quantile(fitMs, 0.95), suiteMs: performance.now() - started },
    },
    rows,
  };
  return report;
}

/** The report as the lines a person reads it by. @param {ReturnType<typeof runSuite>} report */
export function summaryOf(report) {
  const m = report.metrics;
  const pct = (/** @type {number} */ v) => `${(v * 100).toFixed(0)}%`;
  const num = (/** @type {number} */ v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '—');
  return [
    `synth: ${report.looks} truth looks × ${report.materials.length} materials = ${report.rows.length} fits (seed ${report.seed})`,
    `operators  micro F1 ${num(m.operator.microF1, 3)} (P ${num(m.operator.precision, 3)}, R ${num(m.operator.recall, 3)}) · macro ${num(m.operator.macroF1, 3)}`,
    m.parameter.cdl
      ? `parameters CDL slope ${num(m.parameter.cdl.slope)} offset ${num(m.parameter.cdl.offset)} saturation ${num(m.parameter.cdl.saturation)}${m.parameter.tone ? ` · tone ${num(m.parameter.tone.amount)}` : ''}`
      : 'parameters —',
    `functional ΔE00 p50 ${num(m.functional.p50)} · p95 ${num(m.functional.p95)} (p90 of p95 ${num(m.functional.p95p90)}, worst ${num(m.functional.worst)}) · over 3: ${m.functional.residual3} rows`,
    `another scene ratio ${num(m.generalization.ratio)} · p90 ${num(m.generalization.ratioP90)} · within 2× ${pct(m.generalization.within2x)}`,
    `confidence ECE ${num(m.calibration.ece, 3)} · accepted ${pct(m.calibration.accuracy)} at p95 ≤ ${m.calibration.accept}`,
    `cost ${num(m.cost.fitMsWall, 1)} ms a fit (p95 ${num(m.cost.fitMsP95, 1)}) · ${num(m.cost.suiteMs / 1000, 1)} s`,
  ].join('\n');
}

/** Run the suite from the command line and write its report. @param {string[]} argv */
function main(argv) {
  const arg = (/** @type {string} */ name, /** @type {string} */ fallback) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
  };
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('usage: node packages/openfilm/plugins/color/bench/synth.mjs [--looks 24] [--seed 20261205] [--suite synth] [--out <file>]');
    return;
  }
  const suite = arg('--suite', 'synth');
  if (suite !== 'synth') throw new Error(`no such suite: ${suite}`);
  const date = new Date().toISOString().slice(0, 10);
  const out = argv.includes('--out')
    ? resolve(process.cwd(), arg('--out', ''))
    : join(HERE, 'results', `${date}.json`);
  const report = runSuite({ looks: Number(arg('--looks', '24')), seed: Number(arg('--seed', '20261205')), date });
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
  console.log(summaryOf(report));
  console.log(`written: ${out}`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main(process.argv.slice(2));
