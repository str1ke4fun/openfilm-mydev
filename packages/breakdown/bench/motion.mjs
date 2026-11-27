#!/usr/bin/env node
// Motion bench: synthetic camera classes by default, a hand-labelled corpus via
// --manifest. The synthetic run needs no media and gates the motion/kenburns/
// composition code itself; the corpus run gates the whole decode path.
//
//   node bench/motion.mjs [--json out.json]
//   node bench/motion.mjs --manifest bench/motion-corpus.json [--json out.json]
//
// A time overrun is answered by lowering the sample rate, never by changing
// the algorithm; the slower sampling is written into the report.
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createBreakdown, createBudget, createFfmpegProviders } from '../src/index.mjs';
import { round } from './metrics.mjs';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const MIN_CLASS_ACCURACY = 0.7;
const MAX_ZOOM_ERROR = 0.1;
const MAX_PAN_ERROR = 2;
const MIN_LETTERBOX = 1;
const MAX_COST_RATIO = 1;
const PERF_DURATION = 60;

/** Analytic texture, defined for any coordinate. */
function field(x, y, phase = 0) {
  return Math.min(
    1,
    Math.max(
      0,
      0.5 +
        0.2 * Math.sin(x * 0.31 + y * 0.13 + phase) +
        0.15 * Math.sin(x * 0.11 - y * 0.27 + 1.3) +
        0.1 * Math.cos(x * 0.57 + y * 0.43),
    ),
  );
}

/**
 * @param {(t:number, x:number, y:number) => number} render
 * @param {{ duration?: number, width?: number, height?: number, bars?: number, scenes?: number[] }} [options]
 */
function makeProvider(render, { duration = 6, width = 160, height = 90, bars = 0, scenes = [] } = {}) {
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
        const rgb = new Uint8Array(width * height * 3);
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const inBar = y < bars || y >= height - bars;
            const v = inBar ? 0 : render(t, x, y);
            const p = (y * width + x) * 3;
            rgb[p] = rgb[p + 1] = rgb[p + 2] = Math.round(Math.min(1, Math.max(0, v)) * 255);
          }
        }
        yield { t, w: width, h: height, rgb };
      }
    },
    async scenes() {
      return scenes;
    },
  };
}

/** @param {string} name @param {number} duration @param {number} width @param {number} height */
function sourceOf(name, duration, width = 160, height = 90) {
  return {
    schema: 'source-ref/0',
    id: name,
    uri: `file:///${name}`,
    sha256: '0'.repeat(64),
    duration,
    tech: { fps: 30, width, height },
  };
}

/**
 * Synthetic cases: five pans, five zooms, five stills, five Ken Burns moves.
 * @returns {{ name:string, kind:'class'|'kenburns', expected?:string, zoomPerSec:number, panPxPerSec:number, provider:any }[]}
 */
function syntheticCases() {
  const cases = [];
  const pans = [10, 14, 18, 24, 30];
  pans.forEach((speed, i) => {
    cases.push({
      name: `pan-${speed}`,
      kind: 'class',
      expected: 'pan',
      zoomPerSec: 0,
      panPxPerSec: speed,
      provider: makeProvider((t, x, y) => field(x - speed * t, y, i * 0.4)),
    });
  });
  const zooms = [2.5, 4, 6, -2.5, -4];
  zooms.forEach((rate, i) => {
    cases.push({
      name: `zoom-${rate}`,
      kind: 'class',
      expected: rate > 0 ? 'push-in' : 'pull-out',
      zoomPerSec: rate,
      panPxPerSec: 0,
      provider: makeProvider((t, x, y) => {
        const scale = 1 + (rate / 100) * t;
        return field((x - 80) / scale + 80, (y - 45) / scale + 45, i * 0.3);
      }),
    });
  });
  for (let i = 0; i < 5; i++) {
    cases.push({
      name: `static-${i}`,
      kind: 'class',
      expected: 'static',
      zoomPerSec: 0,
      panPxPerSec: 0,
      provider: makeProvider((t, x, y) => field(x, y, i * 0.7)),
    });
  }
  const kenburns = [
    { zoom: 0.02, pan: 3 },
    { zoom: 0.03, pan: 5 },
    { zoom: 0.04, pan: 6 },
    { zoom: 0.05, pan: 8 },
    { zoom: 0.025, pan: 4 },
  ];
  kenburns.forEach((spec, i) => {
    cases.push({
      name: `kenburns-${i + 1}`,
      kind: 'kenburns',
      zoomPerSec: spec.zoom,
      panPxPerSec: spec.pan,
      provider: makeProvider((t, x, y) => {
        const scale = 1 + spec.zoom * t;
        const sx = (x - spec.pan * t - 80) / scale + 80;
        const sy = (y - 45) / scale + 45;
        return field(sx, sy, i * 0.5);
      }),
    });
  });
  return cases;
}

/**
 * @param {string} manifestPath
 */
async function loadManifest(manifestPath) {
  const abs = path.resolve(manifestPath);
  const dir = path.dirname(abs);
  const manifest = JSON.parse(await fs.readFile(abs, 'utf8'));
  const clips = Array.isArray(manifest.clips) ? manifest.clips : [];
  if (!clips.length) throw new Error(`${manifestPath} lists no clips`);
  return clips.map((clip) => {
    if (!clip?.path) throw new Error('every manifest clip needs a path');
    if (!clip?.truth?.camera) throw new Error(`${clip.path} has no camera truth`);
    return {
      name: clip.name ?? clip.path,
      source: {
        schema: 'source-ref/0',
        id: clip.path,
        uri: pathToFileURL(path.resolve(dir, clip.path)).href,
        sha256: String(clip.sha256 ?? '').toLowerCase(),
        duration: Number(clip.duration) || 0,
        tech: clip.tech ?? {},
      },
      truth: clip.truth,
    };
  });
}

/**
 * The class a case was measured as.
 * @param {{ records: any[], kenburns: any[] }} result
 * @param {any} truth
 */
function classify(result, truth) {
  const motion = result.records[0];
  if (truth.camera === 'ken-burns') return result.kenburns[0]?.l?.motion ?? 'unsupported';
  if (truth.camera === 'pan' || truth.camera === 'tilt' || truth.camera === 'static') return motion?.l?.movement ?? 'unsupported';
  if (truth.camera === 'push-in' || truth.camera === 'pull-out') return motion?.l?.movement ?? 'unsupported';
  return motion?.l?.movement ?? 'unsupported';
}

const main = async () => {
  const manifestPath = arg('manifest');
  const jsonPath = arg('json');
  const budget = createBudget({ level: 'L' });
  /** @type {any[]} */
  const cases = [];
  let classHits = 0;
  let classTotal = 0;
  let zoomErrorMax = 0;
  let panErrorMax = 0;

  for (const item of syntheticCases()) {
    const engine = createBreakdown({ providers: { frame: item.provider } });
    const source = sourceOf(item.name, 6);
    const motion = await engine.probe('motion', { source, budget });
    const kenburns = await engine.probe('kenburns', { source, budget });
    const result = { records: motion.records, kenburns: kenburns.records };
    const actual = item.kind === 'class' ? motion.records[0]?.l?.movement ?? 'unsupported' : kenburns.records[0]?.l?.motion ?? 'unsupported';
    let zoomError = null;
    let panError = null;
    if (item.kind === 'class') {
      classTotal++;
      if (actual === item.expected) classHits++;
    } else {
      const kb = kenburns.records[0];
      const zoom = Math.abs(kb?.md?.zoomPerSec ?? 0);
      zoomError = Math.abs(zoom - item.zoomPerSec) / item.zoomPerSec;
      panError = Math.abs((kb?.md?.panPxPerSec ?? 0) - item.panPxPerSec);
      zoomErrorMax = Math.max(zoomErrorMax, zoomError);
      panErrorMax = Math.max(panErrorMax, panError);
    }
    cases.push({ name: item.name, kind: item.kind, expected: item.expected ?? 'ken-burns', actual, zoomError, panError });
  }

  // Composition: three letterbox shapes must be measured exactly.
  let letterboxHits = 0;
  const letterboxCases = [0, 10, 16];
  for (const bars of letterboxCases) {
    const engine = createBreakdown({ providers: { frame: makeProvider((t, x, y) => field(x, y), { bars }) } });
    const { records } = await engine.probe('composition', { source: sourceOf(`bars-${bars}`, 6), budget });
    const box = records[0]?.m?.letterbox;
    const ok = box && Math.abs(box.top - bars / 90) <= 0.02 && Math.abs(box.bottom - bars / 90) <= 0.02;
    if (ok) letterboxHits++;
    cases.push({ name: `bars-${bars}`, kind: 'letterbox', expected: bars / 90, actual: box });
  }

  // Performance: 60s of 480x270 content, 24 samples, then a degraded pass.
  const perfProvider = () =>
    makeProvider((t, x, y) => field(x - 10 * t, y), { duration: PERF_DURATION, width: 480, height: 270 });
  const perfSource = sourceOf('perf-60s', PERF_DURATION, 480, 270);
  const perf = async (/** @type {Record<string, unknown>} */ params) => {
    const engine = createBreakdown({ providers: { frame: perfProvider() } });
    const started = Date.now();
    await engine.probe('motion', { source: perfSource, params, budget });
    const costMs = Date.now() - started;
    return { params, costMs, ratio: costMs / (PERF_DURATION * 1000) };
  };
  const full = await perf({ sampleMax: 24, sampleFps: 8 });
  const degraded = await perf({ sampleMax: 12, sampleFps: 4 });

  let real = null;
  if (manifestPath) {
    const clips = await loadManifest(manifestPath);
    const engine = createBreakdown({ providers: createFfmpegProviders() });
    /** @type {Record<string, Record<string, number>>} */
    const confusion = {};
    let hits = 0;
    for (const clip of clips) {
      const motion = await engine.probe('motion', { source: clip.source, budget });
      const kenburns = await engine.probe('kenburns', { source: clip.source, budget });
      const actual = classify({ records: motion.records, kenburns: kenburns.records }, clip.truth);
      const expected = clip.truth.camera;
      confusion[actual] ??= {};
      confusion[actual][expected] = (confusion[actual][expected] ?? 0) + 1;
      if (actual === expected) hits++;
      cases.push({ name: clip.name, kind: 'real', expected, actual });
    }
    real = {
      clips: clips.length,
      accuracy: round(hits / clips.length),
      confusion,
      passed: hits / clips.length >= MIN_CLASS_ACCURACY,
    };
  }

  const classAccuracy = classTotal ? round(classHits / classTotal) : 0;
  const letterboxAccuracy = round(letterboxHits / letterboxCases.length);
  const gates = {
    classAccuracy: MIN_CLASS_ACCURACY,
    zoomError: MAX_ZOOM_ERROR,
    panError: MAX_PAN_ERROR,
    letterbox: MIN_LETTERBOX,
    costRatio: MAX_COST_RATIO,
  };
  const passed =
    classAccuracy >= MIN_CLASS_ACCURACY &&
    zoomErrorMax <= MAX_ZOOM_ERROR &&
    panErrorMax <= MAX_PAN_ERROR &&
    letterboxAccuracy >= MIN_LETTERBOX &&
    degraded.ratio <= MAX_COST_RATIO &&
    (real ? real.passed : true);

  const report = {
    mode: manifestPath ? 'manifest' : 'synthetic',
    cases,
    summary: {
      classAccuracy,
      kenburns: { zoomErrorMax: round(zoomErrorMax), panErrorMax: round(panErrorMax) },
      letterboxAccuracy,
      performance: {
        full: { ...full, ratio: round(full.ratio) },
        degraded: { ...degraded, ratio: round(degraded.ratio) },
      },
      real,
      gates,
      passed,
    },
  };

  for (const item of cases) {
    if (item.kind === 'letterbox') {
      console.log(`${item.name.padEnd(16)} top=${item.actual?.top ?? '-'} expected=${item.expected.toFixed(3)}`);
    } else {
      const errors = item.zoomError != null ? ` zoomErr=${(item.zoomError * 100).toFixed(1)}% panErr=${item.panError.toFixed(2)}px/s` : '';
      console.log(`${item.name.padEnd(16)} ${String(item.actual).padEnd(12)} expected=${item.expected}${errors}`);
    }
  }
  console.log(
    `class accuracy ${classAccuracy.toFixed(3)} (target ${MIN_CLASS_ACCURACY}) ` +
      `kenburns zoomErr ${(zoomErrorMax * 100).toFixed(1)}% panErr ${panErrorMax.toFixed(2)}px/s ` +
      `letterbox ${letterboxHits}/${letterboxCases.length} ` +
      `perf ${full.ratio.toFixed(3)}x (degraded ${degraded.ratio.toFixed(3)}x) -> ${passed ? 'PASS' : 'FAIL'}`,
  );
  if (real) console.log(`real: ${real.clips} clips, accuracy ${real.accuracy.toFixed(3)} -> ${real.passed ? 'PASS' : 'FAIL'}`);
  if (jsonPath) {
    const abs = path.resolve(jsonPath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (!passed) process.exitCode = 1;
};

await main();
