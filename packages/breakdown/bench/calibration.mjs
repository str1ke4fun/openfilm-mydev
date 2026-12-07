#!/usr/bin/env node
// Calibration bench (SPEC-017 §5.3): run the six synthetic transition cases,
// compare each predicted event with its exact truth, and report how well the
// declared event confidence matches observed accuracy. T0 only: the number
// says the confidence is calibrated on synthetic cases, not on a real corpus.
//
//   node bench/calibration.mjs [--json packages/breakdown/bench/results/2026-12-05-calibration.json]
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBreakdown } from '../src/index.mjs';
import { calibrate } from '../src/calibration.mjs';
import { allCases } from './synthetic/cases.mjs';
import { round } from './metrics.mjs';

export const DEFAULT_JSON = 'packages/breakdown/bench/results/2026-12-05-calibration.json';
const TOL = 0.1;

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

/**
 * @param {{ name: string, kind: string, provider: any, source: any, truth: { transitions: { t0:number, t1:number, kind:string }[] } }} testCase
 */
async function runCase(testCase) {
  const engine = createBreakdown({ providers: { frame: testCase.provider } });
  const [record] = await engine.run('transitions', { source: testCase.source });
  const events = Array.isArray(record?.m?.events) ? record.m.events : [];
  const truth = testCase.truth.transitions;
  const used = new Set();
  /** @type {{ score: number, correct: boolean }[] } */
  const samples = [];
  /** @type {any[] } */
  const rows = [];
  for (const event of events) {
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < truth.length; i++) {
      if (used.has(i)) continue;
      const d = Math.abs(truth[i].t0 - event.t0);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    const matched = best >= 0 && bestD <= TOL;
    if (matched) used.add(best);
    const correct = matched && truth[best].kind === event.kind;
    samples.push({ score: event.confidence, correct });
    rows.push({
      predicted: { t0: event.t0, t1: event.t1, kind: event.kind, confidence: event.confidence },
      truth: matched ? { t0: truth[best].t0, t1: truth[best].t1, kind: truth[best].kind } : null,
      matched,
      correct,
    });
  }
  const missed = truth.filter((_, i) => !used.has(i)).map(({ t0, t1, kind }) => ({ t0, t1, kind }));
  return { name: testCase.name, record: record?.confidence ?? null, events: rows, missed, samples };
}

/** @param {Awaited<ReturnType<typeof runCase>>[]} results */
export function runCalibrationBench(results) {
  const samples = results.flatMap((result) => result.samples);
  const artifact = calibrate({
    id: 'synthetic-transitions-6',
    layer: 'T0',
    source: {
      corpus: 'packages/breakdown/bench/synthetic/cases.mjs',
      version: '2026-12-05',
      note: 'six synthetic transitions with exact truth; one event each',
    },
    samples,
  });
  return {
    schema: 'bench/calibration/0',
    date: '2026-12-05',
    artifact,
    cases: results.map((result) => ({
      name: result.name,
      record: result.record,
      events: result.events,
      missed: result.missed,
    })),
    totals: {
      cases: results.length,
      events: samples.length,
      matched: results.reduce((sum, result) => sum + result.events.filter((row) => row.matched).length, 0),
      correct: results.reduce((sum, result) => sum + result.events.filter((row) => row.correct).length, 0),
      missed: results.reduce((sum, result) => sum + result.missed.length, 0),
      meanScore: samples.length ? round(samples.reduce((sum, sample) => sum + sample.score, 0) / samples.length) : null,
    },
  };
}

async function main() {
  const results = [];
  for (const testCase of allCases()) results.push(await runCase(testCase));
  const report = runCalibrationBench(results);
  const jsonPath = arg('json', DEFAULT_JSON);
  const abs = path.resolve(jsonPath);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, `${JSON.stringify(report, null, 2)}\n`);
  const { totals, artifact } = report;
  console.log(
    `calibration ${artifact.layer} ${artifact.id}: ${artifact.calibrationId} ece ${artifact.ece} ` +
      `events ${totals.events} matched ${totals.matched} correct ${totals.correct} missed ${totals.missed}`,
  );
  console.log(`written ${jsonPath}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
