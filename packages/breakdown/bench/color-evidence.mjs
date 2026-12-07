#!/usr/bin/env node
// Color evidence bench (SPEC-012 §8): controlled synthetic scenes whose card tags are known by
// construction, then the fit, coverage and acceptance verdict those same scenes produce. The
// scenes occupy three bands, not the sRGB cube, so every row refuses on coverage — the acceptance
// branch is exercised with measured RES-008 numbers in test/color-tasks.test.mjs. The `cube` row
// is a 3-D random scene: it is the control that a per-channel tree cannot reproduce everywhere.
//
//   node bench/color-evidence.mjs [--json packages/breakdown/bench/results/2026-12-05.json]
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBreakdown, createSyntheticFrameProvider, syntheticSource } from '../src/index.mjs';
import { colorCardOf } from '../src/caps/color/card.mjs';
import { paletteDistance } from '../src/caps/color/palette.mjs';
import { verdictOf } from '../src/color-tasks.mjs';

export const DEFAULT_JSON = 'packages/breakdown/bench/results/2026-12-05.json';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

/** Deterministic PRNG (mulberry32), so the cube scene is a fixed 3-D sample. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 20 % dark band, 60 % middle band, 20 % bright band across the width, so p25/p75 sit in the middle. */
const bands = ([lo, mid, hi]) => (x, _y, _f, w) => (x / w < 0.2 ? lo : x / w < 0.8 ? mid : hi);

const cube = (x, y, f) => {
  const r = mulberry32(x * 7919 + y * 104729 + f * 15485863);
  return [r(), r(), r()];
};

/**
 * `truth` is what the paint guarantees: a scene where every band is dark names key `low`; a scene
 * where every band carries one cast names that cast in all three zones. Cube zones average many
 * hues, so its cast is not declared. Gray has chroma below the hue-share cut, so its hue is not
 * declared either.
 */
export const SCENES = [
  {
    id: 'low-magenta',
    paint: bands([
      [0.12, 0.02, 0.1],
      [0.25, 0.04, 0.21],
      [0.45, 0.08, 0.38],
    ]),
    truth: { key: 'low', contrast: 'low', saturation: 'high', cast: ['magenta', 'magenta', 'magenta'], hue: 'magenta' },
    warnings: ['sparse-highlights', 'magenta-dominant'],
  },
  {
    id: 'high-warm',
    paint: bands([
      [0.88, 0.82, 0.72],
      [0.93, 0.87, 0.78],
      [0.98, 0.92, 0.85],
    ]),
    truth: { key: 'high', contrast: 'low', saturation: 'mid', cast: ['warm', 'warm', 'warm'], hue: 'warm' },
    warnings: [],
  },
  {
    id: 'cool-contrast',
    paint: bands([
      [0.02, 0.03, 0.1],
      [0.1, 0.18, 0.35],
      [0.6, 0.8, 1.0],
    ]),
    truth: { key: 'low', contrast: 'high', saturation: 'high', cast: ['cool', 'cool', 'cool'], hue: 'cool' },
    warnings: [],
  },
  {
    id: 'mid-green',
    paint: bands([
      [0.24, 0.42, 0.2],
      [0.3, 0.52, 0.26],
      [0.38, 0.62, 0.32],
    ]),
    truth: { key: 'mid', contrast: 'low', saturation: 'high', cast: ['green', 'green', 'green'], hue: 'green' },
    warnings: ['sparse-highlights'],
  },
  {
    id: 'gray',
    paint: bands([
      [0.15, 0.15, 0.15],
      [0.5, 0.5, 0.5],
      [0.8, 0.8, 0.8],
    ]),
    truth: { key: 'mid', contrast: 'mid', saturation: 'low', cast: ['neutral', 'neutral', 'neutral'], hue: null },
    warnings: ['near-neutral'],
  },
  {
    id: 'flat-warm',
    paint: bands([
      [0.55, 0.4, 0.26],
      [0.62, 0.45, 0.3],
      [0.68, 0.5, 0.34],
    ]),
    truth: { key: 'mid', contrast: 'low', saturation: 'high', cast: ['warm', 'warm', 'warm'], hue: 'warm' },
    warnings: ['sparse-highlights'],
  },
  {
    id: 'cube',
    paint: cube,
    truth: { key: 'mid', contrast: 'mid', saturation: 'high', cast: null, hue: null },
    warnings: [],
  },
];

/**
 * Every declared cell is one comparison; an undeclared cell is not scored. A declared hue means
 * "this bucket holds the majority of chromatic pixels", not one exact share.
 * @param {{ truth: { key: string, contrast: string, saturation: string, cast: string[] | null, hue: string | null } }} scene
 * @param {import('../src/schema/color-card.mjs').ColorCard} card
 */
function marksOf(scene, card) {
  /** @type {{ cell: string, expected: string, actual: string | null, ok: boolean }[]} */
  const marks = [];
  const mark = (cell, expected, actual) => marks.push({ cell, expected, actual, ok: expected === actual });
  mark('key', scene.truth.key, card.tags.key);
  mark('contrast', scene.truth.contrast, card.tags.contrast);
  mark('saturation', scene.truth.saturation, card.tags.saturation);
  if (scene.truth.cast) {
    for (const [i, zone] of /** @type {const} */ (['shadow', 'mid', 'high']).entries()) {
      mark(`cast.${zone}`, /** @type {string[]} */ (scene.truth.cast)[i], card.tags.cast[zone]);
    }
  }
  if (scene.truth.hue) {
    const shares = card.tags.hue;
    let best = /** @type {[string, number]} */ (['', -1]);
    for (const [name, value] of Object.entries(shares ?? {})) if (value > best[1]) best = [name, value];
    mark('hue', scene.truth.hue, best[1] >= 0.5 ? best[0] : null);
  }
  return marks;
}

/**
 * Run every scene once and return the report written to disk.
 * @param {{ width?: number, height?: number, frames?: number }} [options]
 */
export async function runBench({ width = 160, height = 160, frames = 3 } = {}) {
  /** @type {any[]} */
  const rows = [];
  for (const scene of SCENES) {
    const engine = createBreakdown({
      providers: { frame: createSyntheticFrameProvider({ width, height, frames, paint: scene.paint }) },
    });
    const source = syntheticSource({ id: scene.id, duration: frames });
    const card = colorCardOf(await engine.card(source));
    const fit = /** @type {any} */ ((await engine.run('fitTree', { source })).find((r) => r.cap === 'fitTree'));
    const coverage = /** @type {any} */ (
      (await engine.run('coverage', { source, params: { tree: fit.md.tree } })).find((r) => r.cap === 'coverage')
    );
    /* The card keeps only hex/share; the palette record carries the Lab the distance is measured in. */
    const palette = /** @type {any} */ ((await engine.run('palette', { source })).find((r) => r.cap === 'palette')).m.palette;
    const verdict = verdictOf({ fit: fit.m, coverage: coverage.m });
    const marks = marksOf(scene, card);
    rows.push({
      id: scene.id,
      tags: card.tags,
      warnings: card.warnings,
      expected: { tags: scene.truth, warnings: scene.warnings },
      agreement: { matched: marks.filter((m) => m.ok).length, total: marks.length, marks },
      fit: {
        meanDE: fit.m.meanDE,
        p50: fit.m.p50,
        p90: fit.m.p90,
        p95: fit.m.p95,
        over5: fit.m.over5,
        improvement: fit.m.improvement,
      },
      coverage: { fill: coverage.m.fill, cells: coverage.m.cells, samples: coverage.m.samples },
      verdict: { verdict: verdict.verdict, reasons: verdict.reasons, next: verdict.next },
      palette,
    });
  }

  const gray = /** @type {any} */ (rows.find((r) => r.id === 'gray'));
  for (const row of rows) {
    row.paletteDistanceToGray = paletteDistance(gray.palette, row.palette);
  }

  const matched = rows.reduce((n, r) => n + r.agreement.matched, 0);
  const total = rows.reduce((n, r) => n + r.agreement.total, 0);
  const controlled = rows.filter((r) => r.id !== 'gray' && r.id !== 'cube');
  return {
    schema: 'bench/color-evidence/0',
    date: '2026-12-05',
    config: { width, height, frames },
    scenes: rows,
    summary: {
      agreement: { matched, total, rate: total ? matched / total : null },
      p95MaxControlled: Math.max(...controlled.map((r) => r.fit.p95)),
      p95Cube: /** @type {any} */ (rows.find((r) => r.id === 'cube')).fit.p95,
      fillMax: Math.max(...rows.map((r) => r.coverage.fill)),
      verdicts: {
        accept: rows.filter((r) => r.verdict.verdict === 'accept').length,
        acceptTail: rows.filter((r) => r.verdict.verdict === 'accept-tail').length,
        refuse: rows.filter((r) => r.verdict.verdict === 'refuse').length,
      },
    },
  };
}

async function main() {
  const report = await runBench();
  const jsonPath = arg('json', DEFAULT_JSON);
  const abs = path.resolve(jsonPath);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, `${JSON.stringify(report, null, 2)}\n`);
  const s = report.summary;
  console.log(
    `card agreement ${s.agreement.matched}/${s.agreement.total} (${(100 * (s.agreement.rate ?? 0)).toFixed(1)}%) ` +
      `p95 controlled ${s.p95MaxControlled.toFixed(3)} cube ${s.p95Cube.toFixed(3)} ` +
      `fill max ${s.fillMax.toFixed(3)} -> accept ${s.verdicts.accept} tail ${s.verdicts.acceptTail} refuse ${s.verdicts.refuse}`,
  );
  console.log(`written ${jsonPath}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
