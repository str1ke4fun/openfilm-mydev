// The G10 real-corpus gate (SPEC-016 §10, §10.3): RES-019's fixed verdicts are the truth table, and
// a vetoed capability refuses to run with a readable reason instead of returning evidence that looks
// trustworthy. Caps outside the table (colour, audio atoms) are not the gate's business.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBreakdown } from '../src/index.mjs';
import { gateCaps, refusalFor } from '../src/eval-gate.mjs';
import { GATE_TABLE } from '../src/eval/truth-table.mjs';
import { runGateBench } from '../bench/gate.mjs';

test('the gate vetoes what RES-019 could not trust and exposes what it could', () => {
  const gate = gateCaps();
  assert.equal(gate.version, GATE_TABLE.version);
  assert.match(gate.corpus.id, /res-019/);
  assert.deepEqual(gate.vetoed.map((v) => v.cap).sort(), ['composition', 'embeddedAssets', 'ocr', 'packaging', 'sections']);
  const exposed = gate.exposed.map((v) => v.cap);
  for (const cap of ['shots', 'rhythm', 'cadence', 'motion', 'kenburns', 'beatGrid']) assert.ok(exposed.includes(cap), cap);
  assert.deepEqual(gate.candidates.map((v) => v.cap).sort(), ['overlays', 'transitions']);
  for (const row of gate.exposed) assert.equal(refusalFor(row.cap), null, row.cap);
  for (const row of gate.candidates) assert.equal(refusalFor(row.cap), null, `${row.cap} stays probeable`);
});

test('a refusal names the capability, the corpus and the measured reason', () => {
  const text = /** @type {string} */ (refusalFor('composition'));
  assert.match(text, /composition/);
  assert.match(text, /vetoed/i);
  assert.match(text, /RES-019/);
  assert.match(text, /letterbox|false|provider/i);
  assert.equal(refusalFor('stats'), null, 'caps outside the table pass');
  assert.equal(refusalFor('beatGrid'), null);
});

test('the fixed table covers every REA capability at the spec cost tier', () => {
  const registry = createBreakdown().registry;
  assert.equal(GATE_TABLE.rows.length, 13);
  const allowed = new Set(['expose', 'candidate', 'veto']);
  for (const row of GATE_TABLE.rows) {
    assert.ok(allowed.has(row.disposition), `${row.cap}: ${row.disposition}`);
    assert.equal(registry.get(row.cap).cost, row.cost, `${row.cap} cost`);
  }
  const ids = new Set(GATE_TABLE.rows.map((row) => row.cap));
  for (const cap of ['shots', 'rhythm', 'transitions', 'cadence', 'motion', 'kenburns', 'composition', 'overlays', 'embeddedAssets', 'ocr', 'packaging', 'sections', 'beatGrid']) {
    assert.ok(ids.has(cap), cap);
  }
});

test('the gate bench reports the same split the gate enforces', () => {
  const report = runGateBench();
  assert.deepEqual(report.counts, { exposed: 6, candidates: 2, vetoed: 5 });
  assert.deepEqual(report.vetoed.map((row) => row.cap), ['composition', 'embeddedAssets', 'ocr', 'packaging', 'sections']);
  assert.ok(report.rows.every((row) => row.reason.length > 20));
  assert.deepEqual(runGateBench(), report, 'same table, same report');
});

test('the gate is a pure function of the fixed table', () => {
  assert.deepEqual(gateCaps(), gateCaps());
  const copy = { ...GATE_TABLE, rows: GATE_TABLE.rows.map((row) => (row.cap === 'sections' ? { ...row, disposition: 'expose' } : row)) };
  assert.ok(gateCaps(copy).exposed.some((row) => row.cap === 'sections'));
  assert.equal(refusalFor('sections', copy), null, 'an edited table moves the gate with it');
});
