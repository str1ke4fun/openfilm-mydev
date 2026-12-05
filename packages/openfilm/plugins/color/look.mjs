// @ts-check
/**
 * A look template made from a reference (SPEC-015 §5.3): its pictures in the working space, the grade that takes them
 * from what their footage is to what they look like, fitted as the operations a look is made of — an ASC CDL (white
 * balance, exposure, contrast, saturation), a GradingTone (shadows, midtones, highlights) and a GradingHueCurve (hues
 * turned toward the reference's) — and measured: ΔE00 between the reference's picture and the same picture through the
 * fitted tree, at the percentiles a grader reads.
 *
 * The fit is the first version: robust statistics for the CDL, a tone basis probed through the evaluator for the tone,
 * histogram matching by hue for the hue curves. It is content-independent by construction (per-channel relations, a
 * tone curve against level, hue relations), so its parameters can go on other footage; residuals (a 3D LUT) are not
 * made yet. `fitLook` takes pictures already in the working space and pairs them; reading a reference of the film and
 * the CLI's commands are in grade.mjs.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseColorTransform } from '../../src/color/ctf.mjs';
import { compile } from '../../src/color/ops.mjs';
import { cdlXml, hueCurveXml, toneXml } from '../../src/color/edit.mjs';
import { intoWorking } from '../../src/color/page-grade.mjs';
import { screenOpsOf } from '../../src/color/look.mjs';
import { rgbToHsy } from '../../src/color/fixed-function.mjs';
import { deltaE00, quantile, srgbToLab, wasserstein1d } from './quality.mjs';

/** OpenFilm's own output, for measuring in the display's light what a tree leaves. */
const TRANSFORMS = fileURLToPath(new URL('../../src/color/transforms/', import.meta.url));
const OUT = compile(parseColorTransform(readFileSync(`${TRANSFORMS}out-rec709.ctf`, 'utf8'), 'out-rec709.ctf'));
/** ACEScct's step of a stop of light. */
const STOP = 1 / 17.52;
/** Pixels fitted and measured at most: enough for a template, and a bounded cost whatever the reference's size. */
const MAX_SAMPLES = 24000;
/** The tone zones, in the order OpenColorIO writes them. */
const TONE_ZONES = /** @type {const} */ (['blacks', 'shadows', 'midtones', 'highlights', 'whites']);
/** The zones a fit moves: the three a person balances, the ends left to a CDL's slope and the clamps. */
const FIT_ZONES = /** @type {const} */ (['shadows', 'midtones', 'highlights']);
/** Where the tone basis is probed: the working space's levels, head and tail left to their clamps. */
const GRID = Array.from({ length: 17 }, (_, i) => 0.05 + (0.9 * i) / 16);
/** How many hues the reference is compared by. */
const HUE_BINS = 12;

const clamp = (/** @type {number} */ v, /** @type {number} */ lo, /** @type {number} */ hi) => Math.min(hi, Math.max(lo, v));
const clamp01 = (/** @type {number} */ v) => clamp(v, 0, 1);
const luma = (/** @type {number[]} */ c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
/** The median of numbers (copied and sorted; 0 of none). @param {number[]} values */
function median(values) {
  if (!values.length) return 0;
  const xs = [...values].sort((a, b) => a - b), mid = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
}
/** A channel's mean and spread, the extreme 5 % of each side left out. @param {number[][]} pixels @param {number} k */
function statsOf(pixels, k) {
  const xs = pixels.map((p) => p[k]).sort((a, b) => a - b);
  const from = Math.floor(xs.length * 0.05), to = Math.max(from + 1, Math.ceil(xs.length * 0.95));
  const cut = xs.slice(from, to);
  const mean = cut.reduce((a, b) => a + b, 0) / cut.length;
  return { mean, sd: Math.sqrt(cut.reduce((a, b) => a + (b - mean) ** 2, 0) / cut.length) };
}
/** A pixel's hue and saturation in the space the hue curve's evaluator works in: HSY, its log style. @param {number[]} c */
const HSY = new Float64Array(3);
function hsyOf(c) {
  HSY[0] = c[0]; HSY[1] = c[1]; HSY[2] = c[2];
  rgbToHsy(HSY, 'log');
  return { h: HSY[0], s: HSY[1] };
}

/**
 * Source and target pixels, sampled together: the pictures must pair (as many of each, the same sizes). A stride keeps
 * a big reference to `max` samples.
 * @param {{ rgb: Float32Array }[]} sources @param {{ rgb: Float32Array }[]} targets @param {number} [max]
 */
function pairsOf(sources, targets, max = MAX_SAMPLES) {
  if (!sources.length || sources.length !== targets.length) throw new Error('a look needs pictures that pair: as many sources as targets');
  let total = 0;
  for (let i = 0; i < sources.length; i++) {
    if (sources[i].rgb.length !== targets[i].rgb.length) throw new Error(`a look needs pictures that pair: picture ${i} has two sizes`);
    total += sources[i].rgb.length / 3;
  }
  const stride = Math.max(1, Math.floor(total / max));
  /** @type {number[][]} */ const source = [], /** @type {number[][]} */ target = [];
  for (let i = 0; i < sources.length; i++) {
    const s = sources[i].rgb, t = targets[i].rgb;
    for (let px = 0; px < s.length / 3; px += stride) {
      const j = px * 3;
      source.push([s[j], s[j + 1], s[j + 2]]);
      target.push([t[j], t[j + 1], t[j + 2]]);
    }
  }
  return { source, target };
}

/** One operation's XML as the evaluator's operation (the tree's nodes say what a CTF writer writes). */
const opOf = (/** @type {string} */ xml) => parseColorTransform(`<?xml version="1.0"?><ProcessList version="2.5" id="fit">${xml}</ProcessList>`, 'fit.ctf')[0];

/** A tree's nodes as one run, in order. @param {Record<string, any>[]} tree */
export function treeRun(tree) {
  return compile(tree.map((node) => opOf(xmlOf(node))));
}

/** A tree node as its CTF element. @param {Record<string, any>} node */
function xmlOf(node) {
  if (node.type === 'cdl') return cdlXml(node.name, node);
  if (node.type === 'tone') {
    /** @type {Record<string, any>} */
    const t = {};
    for (const zone of TONE_ZONES) {
      const z = node[zone];
      if (!z) continue;
      t[zone] = { r: 1 + z.r, g: 1 + z.g, b: 1 + z.b, m: 1 + z.m };
    }
    return toneXml(node.name, t);
  }
  if (node.type === 'hueCurve') return hueCurveXml(node.name, node);
  throw new Error(`a look is fitted from a cdl, a tone or a hue curve: not ${node.type}`);
}

/** A run through pixels. @param {(r: number, g: number, b: number, out: number[]) => void} run @param {number[][]} pixels */
function applied(run, pixels) {
  const out = [0, 0, 0];
  return pixels.map((p) => { run(p[0], p[1], p[2], out); return [out[0], out[1], out[2]]; });
}

/** The CDL that takes each channel's trimmed mean and spread to the reference's, saturation as it is. @param {number[][]} source @param {number[][]} target */
function cdlOf(source, target) {
  const slope = [], offset = [];
  for (let k = 0; k < 3; k++) {
    const s = statsOf(source, k), t = statsOf(target, k);
    const a = s.sd > 1e-4 ? clamp(t.sd / s.sd, 0.5, 2) : 1;
    slope.push(a);
    offset.push(t.mean - a * s.mean);
  }
  return { type: 'cdl', name: '', slope, offset, power: [1, 1, 1], saturation: 1 };
}

/** The saturation (a CDL's, about the luma) that brings the fitted picture's chroma to the reference's. @param {number[][]} fitted @param {number[][]} target */
function saturationOf(fitted, target) {
  const ratios = [];
  for (let i = 0; i < fitted.length; i++) {
    const a = Math.max(...fitted[i]) - Math.min(...fitted[i]);
    const t = Math.max(...target[i]) - Math.min(...target[i]);
    if (a > 0.02 && t > 0.005) ratios.push(t / a);
  }
  return clamp(ratios.length ? median(ratios) : 1, 0.6, 1.6);
}

/** The stops each grey level is off by in `fitted`'s luma against `target`'s, binned by level. @param {number[][]} fitted @param {number[][]} target */
function residualStops(fitted, target) {
  const bins = GRID.map(() => /** @type {number[]} */ ([]));
  for (let i = 0; i < fitted.length; i++) {
    const y = (luma(fitted[i]) - GRID[0]) / (GRID[GRID.length - 1] - GRID[0]);
    if (y < 0 || y > 1) continue;
    bins[Math.min(GRID.length - 1, Math.floor(y * (GRID.length - 1)))].push((luma(target[i]) - luma(fitted[i])) / STOP);
  }
  return bins.map((values) => ({ stops: median(values), weight: values.length }));
}

/** Each tone zone's effect on a grey level, in stops per unit of its amount. */
function toneBasis() {
  return FIT_ZONES.map((zone) => {
    const op = opOf(toneXml('probe', { [zone]: { r: 1.1, g: 1.1, b: 1.1, m: 1.1 } }));
    const run = compile([op]), out = [0, 0, 0];
    return GRID.map((x) => { run(x, x, x, out); return (out[0] - x) / 0.1 / STOP; });
  });
}
let basisCache = /** @type {number[][] | null} */ (null);

/** Solve a small linear system (Gauss-Jordan with partial pivoting); null when it has no answer. @param {number[][]} a @param {number[]} b */
function solve(a, b) {
  const n = b.length;
  const m = a.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r;
    if (Math.abs(m[p][c]) < 1e-12) return null;
    [m[c], m[p]] = [m[p], m[c]];
    const d = m[c][c];
    for (let j = c; j <= n; j++) m[c][j] /= d;
    for (let r = 0; r < n; r++) {
      if (r === c || !m[r][c]) continue;
      const f = m[r][c];
      for (let j = c; j <= n; j++) m[r][j] -= f * m[c][j];
    }
  }
  return m.map((row) => row[n]);
}

/** The tone amounts that take the grey levels' residuals out: a weighted least squares over the probed basis. @param {{ stops: number, weight: number }[]} residual */
function toneOf(residual) {
  basisCache ??= toneBasis();
  const n = FIT_ZONES.length;
  const a = Array.from({ length: n }, () => new Array(n).fill(0)), b = new Array(n).fill(0);
  let mass = 0;
  for (let i = 0; i < GRID.length; i++) {
    const w = residual[i]?.weight ?? 0;
    if (!w) continue;
    mass += w;
    for (let r = 0; r < n; r++) {
      b[r] += w * basisCache[r][i] * residual[i].stops;
      for (let c = 0; c < n; c++) a[r][c] += w * basisCache[r][i] * basisCache[c][i];
    }
  }
  /* a light ridge, scaled to the pixels: neighbouring zones overlap, and their amounts must not cancel each other */
  for (let r = 0; r < n; r++) a[r][r] += mass * 0.002;
  const solved = solve(a, b) ?? new Array(n).fill(0);
  /** @type {Record<string, any>} */
  const node = { type: 'tone', name: '' };
  FIT_ZONES.forEach((zone, i) => {
    const amount = clamp(solved[i] ?? 0, -0.4, 0.4);
    if (Math.abs(amount) >= 0.005) node[zone] = { r: amount, g: amount, b: amount, m: amount };
  });
  return node;
}

/** The hue curves that turn `fitted`'s hues and saturations toward `target`'s, by hue bin. @param {number[][]} fitted @param {number[][]} target */
function hueOf(fitted, target) {
  const bins = Array.from({ length: HUE_BINS }, () => /** @type {{ d: number[], r: number[] } } */ ({ d: [], r: [] }));
  for (let i = 0; i < fitted.length; i++) {
    const a = hsyOf(fitted[i]), t = hsyOf(target[i]);
    if (a.s < 0.05 || t.s < 0.02) continue;
    const bin = Math.min(HUE_BINS - 1, Math.floor(a.h * HUE_BINS));
    const delta = (((t.h - a.h + 0.5) % 1) + 1) % 1 - 0.5;
    bins[bin].d.push(delta);
    bins[bin].r.push(clamp(t.s / a.s, 0.5, 2));
  }
  const enough = Math.max(8, Math.floor(fitted.length / 400));
  /** @type {[number, number][]} */ const hues = [[0, 0], [1, 1]];
  /** @type {[number, number][]} */ const sats = [[0, 1], [1, 1]];
  let used = 0, moved = false;
  bins.forEach((bin, i) => {
    if (bin.d.length < enough) return;
    used++;
    const center = (i + 0.5) / HUE_BINS, delta = median(bin.d), ratio = median(bin.r);
    /* every bin with a say anchors the curve where it was measured: a dense stretch left without a point is dragged
     * by a far bin's shift it never needed (a saturated sky turned by a neighbour's hue) */
    hues.push([center, clamp01(center + delta)]);
    sats.push([center, clamp(ratio, 0.5, 2)]);
    if (Math.abs(delta) > 0.002 || Math.abs(ratio - 1) > 0.02) moved = true;
  });
  /* A hue-hue curve is a non-decreasing mapping: bins pulling opposite ways become a plateau, never a fold. */
  const points = hues.sort((x, y) => x[0] - y[0]);
  for (let i = 1; i < points.length; i++) points[i][1] = Math.max(points[i][1], points[i - 1][1]);
  /* A side left at its ends alone is not a curve: a two-point periodic curve wraps to one x, and a reader refuses it. */
  /** @type {Record<string, any>} */
  const node = { type: 'hueCurve', name: '' };
  if (points.length > 2) node.hueHue = { points };
  if (sats.length > 2) node.hueSat = { points: sats.sort((x, y) => x[0] - y[0]) };
  return { used, node: moved ? node : null };
}

/** ΔE00 between `target` and `source` through `tree`, both as a display shows them. @param {number[][]} source @param {number[][]} target @param {Record<string, any>[]} tree */
export function measureFit(source, target, tree) {
  const run = treeRun(tree), out = [0, 0, 0], disp = [0, 0, 0];
  /** @type {number[]} */ const ds = [];
  const shown = (/** @type {number[]} */ c) => {
    OUT(c[0], c[1], c[2], disp);
    return srgbToLab(clamp01(disp[0]), clamp01(disp[1]), clamp01(disp[2]));
  };
  for (let i = 0; i < source.length; i++) {
    run(source[i][0], source[i][1], source[i][2], out);
    const candidate = shown([out[0], out[1], out[2]]);
    const reference = shown(target[i]);
    ds.push(deltaE00(reference, candidate));
  }
  ds.sort((a, b) => a - b);
  const at = (/** @type {number} */ q) => quantile(ds, q);
  return {
    deltaE00_p50: at(0.5), deltaE00_p90: at(0.9), deltaE00_p95: at(0.95), deltaE00_p99: at(0.99),
    deltaE00_mean: ds.reduce((a, b) => a + b, 0) / ds.length,
    over2: ds.filter((d) => d > 2).length / ds.length,
    over5: ds.filter((d) => d > 5).length / ds.length,
  };
}

/** A neutral chart in the working space: every level and every hue, the content a distribution fit is compared on. */
export function chartOf(w = 72, h = 48) {
  const rgb = new Float32Array(w * h * 3), o = [0, 0, 0];
  for (let y = 0; y < h; y++) {
    const hue = y / h;
    for (let x = 0; x < w; x++) {
      const v = 0.04 + (x / (w - 1)) * 0.9;
      const c = (1 - Math.abs(2 * v - 1)) * 0.75;
      const hp = hue * 6, k = (/** @type {number} */ n) => (n + hp) % 6;
      const f = (/** @type {number} */ n) => v - c * Math.max(0, Math.min(k(n), 4 - k(n), 1));
      const srgb = [f(5), f(3), f(1)].map((u) => clamp01(u));
      intoWorking(srgb[0], srgb[1], srgb[2], o);
      const i = (y * w + x) * 3;
      rgb[i] = o[0]; rgb[i + 1] = o[1]; rgb[i + 2] = o[2];
    }
  }
  return { w, h, rgb };
}

/** One picture's pixels as triples. @param {{ rgb: Float32Array }[]} pictures */
const pixelsOf = (pictures) => pictures.flatMap(({ rgb }) => {
  const out = [];
  for (let i = 0; i < rgb.length; i += 3) out.push([rgb[i], rgb[i + 1], rgb[i + 2]]);
  return out;
});

/**
 * For material that is not the same scene: the mean absolute Lab quantile difference (5, 25, 50, 75, 95 %) and the
 * per-channel Wasserstein distance between what the tree draws and what the reference shows. `paired: false`, so the
 * numbers are never read as a ΔE00 of corresponding pixels.
 * @param {number[][]} source @param {number[][]} target @param {Record<string, any>[]} tree
 */
function measureDistribution(source, target, tree) {
  const run = treeRun(tree), out = [0, 0, 0], disp = [0, 0, 0];
  const channel = () => ({ L: /** @type {number[]} */ ([]), a: /** @type {number[]} */ ([]), b: /** @type {number[]} */ ([]) });
  const cand = channel(), ref = channel();
  const labOf = (/** @type {number[]} */ c) => {
    OUT(c[0], c[1], c[2], disp);
    return srgbToLab(clamp01(disp[0]), clamp01(disp[1]), clamp01(disp[2]));
  };
  for (let i = 0; i < source.length; i++) {
    run(source[i][0], source[i][1], source[i][2], out);
    const a = labOf([out[0], out[1], out[2]]), b = labOf(target[i]);
    cand.L.push(a.L); cand.a.push(a.a); cand.b.push(a.b);
    ref.L.push(b.L); ref.a.push(b.a); ref.b.push(b.b);
  }
  const qs = [0.05, 0.25, 0.5, 0.75, 0.95];
  /** @type {Record<string, number>} */ const quantileDelta = {};
  /** @type {Record<string, number>} */ const wasserstein = {};
  for (const k of /** @type {const} */ (['L', 'a', 'b'])) {
    const cs = Float64Array.from(cand[k]).sort(), rs = Float64Array.from(ref[k]).sort();
    quantileDelta[k] = qs.reduce((sum, q) => sum + Math.abs(quantile(cs, q) - quantile(rs, q)), 0) / qs.length;
    wasserstein[k] = wasserstein1d(rs, cs);
  }
  return { paired: false, quantileDelta, wasserstein };
}

/**
 * The pixels of `sources` and `targets` when they are not the same scene (an external reference): the chart's pixels
 * against as many of the reference's, by stride, to a common length. The fit uses their distributions, not their order.
 * @param {{ rgb: Float32Array }[]} sources @param {{ rgb: Float32Array }[]} targets @param {number} [max]
 */
function spreadOf(sources, targets, max = MAX_SAMPLES) {
  const src = pixelsOf(sources), all = pixelsOf(targets);
  if (!src.length || !all.length) throw new Error('a look needs pictures that pair: a chart and a reference');
  const n = Math.min(src.length, max);
  const stride = (/** @type {unknown[]} */ xs) => Math.max(1, Math.floor(xs.length / n));
  const pick = (/** @type {number[][]} */ xs) => xs.filter((_, i) => i % stride(xs) === 0);
  const s = pick(src), t = pick(all), len = Math.min(s.length, t.length);
  return { source: s.slice(0, len), target: t.slice(0, len) };
}

/**
 * A look fitted from pictures that pair (each source in the working space, its target the same picture after the
 * reference's grade): the CDL, the tone and the hue curves, their fit measured in ΔE00, and the manifest SPEC-015
 * §5.1 defines. With `paired: false`, `sources` is the neutral chart and `targets` the reference's pictures: the same
 * statistics are fitted, but the fit is reported as Lab quantiles and Wasserstein distances, not as paired ΔE00.
 * @param {{ w: number, h: number, rgb: Float32Array }[]} sources @param {{ w: number, h: number, rgb: Float32Array }[]} targets
 * @param {{ slug: string, name?: Record<string, string>, kind?: 'layer' | 'screen', source?: Record<string, any>, created?: string, tool?: Record<string, string>, paired?: boolean }} opts
 */
export function fitLook(sources, targets, { slug, name, kind = 'layer', source, created = new Date().toISOString(), tool = { name: 'openfilm', version: '0.4.0' }, paired = true }) {
  const { source: src, target: dst } = paired ? pairsOf(sources, targets) : spreadOf(sources, targets);
  const cdl = { ...cdlOf(src, dst), name: `${slug}-white` };
  cdl.saturation = saturationOf(applied(treeRun([cdl]), src), dst);

  const tone = { ...toneOf(residualStops(applied(treeRun([cdl]), src), dst)), name: `${slug}-tone` };
  const tree = [cdl, ...(Object.keys(tone).length > 2 ? [tone] : [])];

  const hue = hueOf(applied(treeRun(tree), src), dst);
  if (hue.node) tree.push({ ...hue.node, name: `${slug}-hue` });

  const fit = paired ? measureFit(src, dst, tree) : measureDistribution(src, dst, tree);
  const warnings = [];
  const error = paired
    ? fit.deltaE00_p95
    : ((fit.quantileDelta?.L ?? 0) + (fit.quantileDelta?.a ?? 0) + (fit.quantileDelta?.b ?? 0)) / 3;
  if (paired && error > 3) warnings.push(`the parameters leave a residual (p95 ${error.toFixed(2)}): this version makes no LUT for it`);
  if (!paired) warnings.push('fitted by distribution against a neutral chart: there is no counterpart pixel, so the numbers are Lab quantiles, not ΔE00');
  if (hue.used < 4) warnings.push('too little colour in the reference to fit hue curves: hues are left as they are');
  /* confidence as the share of looks a p95 this size turns out right: a steep line, calibrated on the synthetic bench
   * (bench/results), 0 at p95 ≈ 4 and 1 under 0.3, less when the reference had too little colour for hue curves */
  const confidence = Math.round(clamp((paired ? 0.98 - error * 0.24 : 0.95 - error * 0.2) - (hue.used < 4 ? 0.1 : 0), 0.2, 0.95) * 100) / 100;
  const manifest = {
    version: 1,
    slug,
    ...(name ? { name } : {}),
    kind,
    space: 'acescct',
    source: source ?? { type: 'pictures', frames: sources.length },
    tree,
    strength: { default: 1, steps: [0.25, 0.5, 0.75, 1] },
    analysis: {
      reference: {
        paired,
        luma: { median: median(dst.map(luma)) },
        saturation: { mean: dst.reduce((a, p) => a + (Math.max(...p) - Math.min(...p)), 0) / dst.length },
      },
      fit: paired ? { ...fit, residual: false } : fit,
      confidence,
      warnings,
      screen: { exact: true, skipped: [] },
    },
    created,
    tool,
  };
  manifest.analysis.screen = screenOpsOf(manifest);
  return manifest;
}

/** A template's line in a list: slug, name, kind, confidence and the fit's p95 (a distribution's Lab delta when unpaired). @param {Record<string, any>} look */
export function lookSummary(look) {
  const fit = look.analysis?.fit ?? {};
  const paired = fit.paired !== false;
  const confidence = typeof look.analysis?.confidence === 'number' ? look.analysis.confidence.toFixed(2) : '—';
  const q = fit.quantileDelta;
  const metric = paired
    ? `ΔE00 p95 ${typeof fit.deltaE00_p95 === 'number' ? fit.deltaE00_p95.toFixed(1) : '—'}`
    : `Lab Δ q ${q ? (((q.L ?? 0) + (q.a ?? 0) + (q.b ?? 0)) / 3).toFixed(1) : '—'}`;
  const screen = look.analysis?.screen;
  const note = screen && !screen.exact ? `  · screen: ${screen.skipped.join(', ')} left out` : '';
  return `${look.slug}  ${look.name?.en ?? look.slug}  ${look.kind}  confidence ${confidence}  ${metric}${note}`;
}
