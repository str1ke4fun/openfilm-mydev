// `enrich`: a gap becomes an offer with three costs (time, money, effect) and
// one consent level. A plan binds to the card and source it was made for.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ENRICH_TOOLS, consentFor, toolsForField } from '../src/enrich/catalog.mjs';
import { buildPlan, planMatches } from '../src/enrich/plan.mjs';

const source = {
  schema: 'source-ref/0',
  id: 'clip.mp4',
  uri: 'file:///clip.mp4',
  sha256: 'b'.repeat(64),
  duration: 60,
  tech: { width: 1920, height: 1080, fps: 30 },
};

const card = (revision = 3) => ({
  schema: 'tag-card/1',
  source: { sha256: source.sha256, duration: source.duration },
  revision,
  createdAt: '2026-11-27T00:00:00.000Z',
  layers: { base: { caps: ['shots'] }, enrichments: [] },
  facts: {},
  unknowns: [],
  affordances: [],
  warnings: [],
  provenance: { engine: 'breakdown' },
});

const ocrProviders = { frame: { ocr() {} } };

test('the catalog names the tools and never a "free" unknown price', () => {
  const ids = ENRICH_TOOLS.map((tool) => tool.id);
  for (const id of ['ocr', 'face', 'vad', 'asr', 'vlm.describe', 'transition.classify', 'sections.model', 'motion.hires']) {
    assert.ok(ids.includes(id), id);
  }
  for (const tool of ENRICH_TOOLS) {
    assert.ok(tool.cost && tool.cost.effects, tool.id);
    assert.equal(tool.cost.money, null, `${tool.id}: a price is either measured or unknown`);
  }
});

test('a tool is offered only when its provider is there', () => {
  const available = toolsForField('text', { providers: ocrProviders });
  assert.deepEqual(available.map((tool) => tool.id), ['ocr']);
  assert.deepEqual(toolsForField('text', { providers: { frame: {} } }), []);
  assert.deepEqual(toolsForField('nonsense', { providers: ocrProviders }), []);
});

test('consent follows the effect, not the wall time', () => {
  const vad = ENRICH_TOOLS.find((tool) => tool.id === 'vad');
  const ocr = ENRICH_TOOLS.find((tool) => tool.id === 'ocr');
  const vlm = ENRICH_TOOLS.find((tool) => tool.id === 'vlm.describe');
  assert.equal(consentFor(vad), 'auto');
  assert.equal(consentFor(ocr), 'confirm');
  assert.equal(consentFor(vlm), 'human');
});

test('a plan carries three costs and binds to source, card, tool and params', () => {
  const tool = ENRICH_TOOLS.find((entry) => entry.id === 'ocr');
  const plan = buildPlan({ tagCard: card(3), field: 'text', tool, source, now: new Date('2026-11-27T00:00:00Z') });
  assert.equal(plan.schema, 'enrich-plan/0');
  assert.match(plan.planId, /^ep_[0-9a-f]{16}$/);
  assert.equal(plan.field, 'text');
  assert.equal(plan.tool.id, 'ocr');
  assert.equal(plan.tool.version, tool.version);
  assert.equal(plan.consent, 'confirm');
  assert.ok(plan.cost.wallMs.p50 > 0);
  assert.ok(plan.cost.wallMs.p95 >= plan.cost.wallMs.p50);
  assert.equal(plan.cost.money, null);
  assert.deepEqual(plan.binding, {
    sourceSha: source.sha256,
    revision: 3,
    toolVersion: tool.version,
    paramsHash: plan.binding.paramsHash,
  });
  assert.match(plan.binding.paramsHash, /^[0-9a-f]{64}$/);
});

test('the same inputs make the same plan; a moved card or source does not match', () => {
  const tool = ENRICH_TOOLS.find((entry) => entry.id === 'ocr');
  const now = new Date('2026-11-27T00:00:00Z');
  const first = buildPlan({ tagCard: card(3), field: 'text', tool, source, now });
  const second = buildPlan({ tagCard: card(3), field: 'text', tool, source, now });
  assert.equal(first.planId, second.planId);
  assert.deepEqual(planMatches(first, { tagCard: card(3), sourceSha: source.sha256, now }), { ok: true, reason: '' });
  assert.equal(planMatches(first, { tagCard: card(4), sourceSha: source.sha256, now }).reason, 'card-changed');
  assert.equal(planMatches(first, { tagCard: card(3), sourceSha: 'c'.repeat(64), now }).reason, 'source-changed');
  const later = new Date('2026-12-27T00:00:00Z');
  assert.equal(planMatches(first, { tagCard: card(3), sourceSha: source.sha256, now: later }).reason, 'plan-expired');
});
