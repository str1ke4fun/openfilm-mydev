#!/usr/bin/env node
// Transition bench: synthetic cases by default, a real corpus via --manifest.
// The synthetic run needs no media and gates the classifier itself; the corpus
// run gates the system (decoder + provider + classifier) on annotated clips.
//
//   node bench/transitions.mjs [--json out.json]
//   node bench/transitions.mjs --manifest bench/corpus.json [--json out.json]
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createBreakdown, createBudget, createFfmpegProviders } from '../src/index.mjs';
import { boundaryF1, matchEvents, round } from './metrics.mjs';
import { allCases } from './synthetic/cases.mjs';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const BOUNDARY_TOL = 0.12;
const EVENT_TOL = 0.2;
const MIN_BOUNDARY_F1 = 0.98;
const MIN_KIND_ACCURACY = 0.7;

/** @param {string} manifestPath */
async function loadManifest(manifestPath) {
  const abs = path.resolve(manifestPath);
  const dir = path.dirname(abs);
  const manifest = JSON.parse(await fs.readFile(abs, 'utf8'));
  const clips = Array.isArray(manifest.clips) ? manifest.clips : [];
  if (!clips.length) throw new Error(`${manifestPath} lists no clips`);
  /** @type {{name:string,source:any,truth:any}[]} */
  const out = [];
  for (const clip of clips) {
    if (!clip?.path) throw new Error('every manifest clip needs a path');
    const media = path.resolve(dir, clip.path);
    const truthFile = clip.truthPath ? path.resolve(dir, clip.truthPath) : null;
    const truth = truthFile ? JSON.parse(await fs.readFile(truthFile, 'utf8')) : clip.truth;
    if (!truth?.transitions) throw new Error(`${clip.path} has no transition truth`);
    out.push({
      name: clip.name ?? clip.path,
      source: {
        schema: 'source-ref/0',
        id: clip.path,
        uri: pathToFileURL(media).href,
        sha256: String(clip.sha256 ?? '').toLowerCase(),
        duration: Number(clip.duration) || 0,
        tech: clip.tech ?? {},
      },
      truth,
    });
  }
  return out;
}

/** @param {string} jsonPath @param {any} value */
async function save(jsonPath, value) {
  await fs.mkdir(path.dirname(path.resolve(jsonPath)), { recursive: true });
  await fs.writeFile(jsonPath, `${JSON.stringify(value, null, 2)}\n`);
}

const main = async () => {
  const manifestPath = arg('manifest');
  const jsonPath = arg('json');
  const budget = createBudget({ level: 'M' });
  /** @type {{name:string,kind?:string,events:any[],truth:any,boundary:any,match:any}[]} */
  const cases = [];

  if (manifestPath) {
    const clips = await loadManifest(manifestPath);
    const engine = createBreakdown({ providers: createFfmpegProviders() });
    for (const clip of clips) {
      const { records } = await engine.probe('transitions', { source: clip.source, budget });
      const events = Array.isArray(records[0]?.m?.events) ? records[0].m.events : [];
      const truth = clip.truth.transitions;
      cases.push({
        name: clip.name,
        events,
        truth: clip.truth,
        boundary: boundaryF1(events.map((event) => event.t0), truth.map((event) => event.t0), BOUNDARY_TOL),
        match: matchEvents(events, truth, { tol: EVENT_TOL }),
      });
    }
  } else {
    for (const item of allCases()) {
      const engine = createBreakdown({ providers: { frame: item.provider } });
      const { records } = await engine.probe('transitions', { source: item.source, budget });
      const events = Array.isArray(records[0]?.m?.events) ? records[0].m.events : [];
      cases.push({
        name: item.name,
        kind: item.kind,
        events,
        truth: item.truth,
        boundary: boundaryF1(events.map((event) => event.t0), item.truth.transitions.map((event) => event.t0), BOUNDARY_TOL),
        match: matchEvents(events, item.truth.transitions, { tol: EVENT_TOL }),
      });
    }
  }

  const tp = cases.reduce((sum, item) => sum + item.boundary.tp, 0);
  const fp = cases.reduce((sum, item) => sum + item.boundary.fp, 0);
  const fn = cases.reduce((sum, item) => sum + item.boundary.fn, 0);
  const precision = tp + fp ? tp / (tp + fp) : tp + fn ? 0 : 1;
  const recall = tp + fn ? tp / (tp + fn) : tp + fp ? 0 : 1;
  const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
  const matchedEvents = cases.reduce((sum, item) => sum + item.match.matched, 0);
  const correctKinds = cases.reduce(
    (sum, item) => sum + item.match.pairs.filter((pair) => pair.predicted.kind === pair.truth.kind).length,
    0,
  );
  const summary = {
    cases: cases.length,
    boundary: { tp, fp, fn, precision: round(precision), recall: round(recall), f1: round(f1) },
    events: { matched: matchedEvents, kindAccuracy: matchedEvents ? round(correctKinds / matchedEvents) : 0 },
    gates: {
      boundaryF1: MIN_BOUNDARY_F1,
      kindAccuracy: MIN_KIND_ACCURACY,
      passed: f1 >= MIN_BOUNDARY_F1 && (matchedEvents === 0 || correctKinds / matchedEvents >= MIN_KIND_ACCURACY),
    },
  };
  const report = { mode: manifestPath ? 'manifest' : 'synthetic', cases, summary };

  for (const item of cases) {
    const kinds = item.events.map((event) => event.kind).join(',') || '-';
    console.log(
      `${item.name.padEnd(24)} f1=${item.boundary.f1.toFixed(2)} kinds=${kinds.padEnd(18)} truth=${item.truth.transitions
        .map((event) => event.kind)
        .join(',')}`,
    );
  }
  console.log(
    `boundary F1 ${summary.boundary.f1.toFixed(3)} (P ${summary.boundary.precision.toFixed(3)} R ${summary.boundary.recall.toFixed(3)}) ` +
      `kind accuracy ${summary.events.kindAccuracy.toFixed(3)} -> ${summary.gates.passed ? 'PASS' : 'FAIL'}`,
  );
  if (jsonPath) await save(jsonPath, report);
  if (!summary.gates.passed) process.exitCode = 1;
};

await main();
