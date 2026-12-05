#!/usr/bin/env node
// G10 gate bench (SPEC-016 §10.3): split the fixed real-corpus truth table into what is exposed,
// probe-only and vetoed, and write the list the host and CLI enforce. No media is read — the
// measured values are RES-019's frozen verdicts, so this file is a deterministic projection.
//
//   node bench/gate.mjs [--json packages/breakdown/bench/results/2026-12-05-gate.json]
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gateCaps } from '../src/eval-gate.mjs';
import { GATE_TABLE } from '../src/eval/truth-table.mjs';

export const DEFAULT_JSON = 'packages/breakdown/bench/results/2026-12-05-gate.json';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

/** @param {typeof GATE_TABLE} [table] */
export function runGateBench(table = GATE_TABLE) {
  const gate = gateCaps(table);
  return {
    schema: 'bench/gate/0',
    date: '2026-12-05',
    version: gate.version,
    corpus: gate.corpus,
    counts: {
      exposed: gate.exposed.length,
      candidates: gate.candidates.length,
      vetoed: gate.vetoed.length,
    },
    rows: table.rows.map((row) => ({
      cap: row.cap,
      cost: row.cost,
      disposition: row.disposition,
      ...(row.criteria ? { criteria: row.criteria } : {}),
      observed: row.observed,
      reason: row.reason,
    })),
    vetoed: gate.vetoed.map((row) => ({ cap: row.cap, reason: row.reason })),
  };
}

async function main() {
  const report = runGateBench();
  const jsonPath = arg('json', DEFAULT_JSON);
  const abs = path.resolve(jsonPath);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, `${JSON.stringify(report, null, 2)}\n`);
  const { counts } = report;
  console.log(`gate ${report.corpus.source}: exposed ${counts.exposed} candidate ${counts.candidates} vetoed ${counts.vetoed} -> ${report.vetoed.map((row) => row.cap).join(', ')}`);
  console.log(`written ${jsonPath}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
