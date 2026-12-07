// `enrich`: a gap becomes an offer with three costs (time, money, effect) and
// one consent level. A plan binds to the card and source it was made for.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ENRICH_TOOLS, consentFor, toolsForField } from '../src/enrich/catalog.mjs';
import { buildPlan, planMatches } from '../src/enrich/plan.mjs';
import { parsePrices, quoteFor } from '../src/enrich/pricing.mjs';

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

test('the catalog prices local work at zero and leaves a provider price unknown', () => {
  const ids = ENRICH_TOOLS.map((tool) => tool.id);
  for (const id of ['ocr', 'face', 'vad', 'asr', 'vlm.describe', 'transition.classify', 'sections.model', 'motion.hires']) {
    assert.ok(ids.includes(id), id);
  }
  for (const tool of ENRICH_TOOLS) {
    assert.ok(tool.cost && tool.cost.effects, tool.id);
    if (tool.cost.effects.network || tool.costClass === 'provider') {
      assert.equal(tool.cost.money, null, `${tool.id}: a provider price is measured or unknown, never invented`);
    } else {
      assert.deepEqual(tool.cost.money, { amount: 0, currency: 'USD', source: 'local' }, tool.id);
    }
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

test('an unknown price is not free: it raises consent to confirm', () => {
  const face = ENRICH_TOOLS.find((tool) => tool.id === 'face');
  assert.equal(face.cost.effects.network, false, 'a face provider may run locally');
  assert.equal(face.cost.money, null, 'and its price is unknown');
  assert.equal(consentFor(face), 'confirm');
});

test('a price above the human limit needs a person, not a confirmation', () => {
  const ocr = ENRICH_TOOLS.find((tool) => tool.id === 'ocr');
  assert.equal(consentFor(ocr, { money: { amount: 0.2, currency: 'USD', source: 'vendor' }, humanLimit: 0.1 }), 'human');
  assert.equal(consentFor(ocr, { money: { amount: 0.05, currency: 'USD', source: 'vendor' }, humanLimit: 0.1 }), 'confirm');
  const vad = ENRICH_TOOLS.find((tool) => tool.id === 'vad');
  assert.equal(consentFor(vad, { money: { amount: 0, currency: 'USD', source: 'local' }, humanLimit: 0.1 }), 'auto');
});

test('a price table is the only place a dollar amount comes from', () => {
  const prices = parsePrices({
    schema: 'enrich-prices/0',
    currency: 'USD',
    humanLimit: 0.25,
    entries: [{ tool: 'ocr', perMinute: 0.05, source: 'vendor 2026-12', note: 'kept' }],
  });
  assert.equal(prices.currency, 'USD');
  assert.equal(prices.humanLimit, 0.25);
  assert.equal(prices.entries[0].note, 'kept', 'unknown fields survive parsing');

  const ocr = ENRICH_TOOLS.find((tool) => tool.id === 'ocr');
  assert.deepEqual(quoteFor(ocr, { durationSec: 12.5, prices }), {
    amount: 0.010417,
    currency: 'USD',
    source: 'vendor 2026-12',
  });
  const face = ENRICH_TOOLS.find((tool) => tool.id === 'face');
  assert.equal(quoteFor(face, { durationSec: 12.5, prices }), null, 'no entry means unknown, not zero');
  assert.equal(quoteFor(ocr, { durationSec: 0, prices }), null);
  assert.equal(quoteFor(ocr, { durationSec: 12.5 }), null);
});

test('a malformed price table is refused, not read as free', () => {
  const bad = [
    null,
    { schema: 'enrich-prices/1', currency: 'USD', entries: [] },
    { schema: 'enrich-prices/0', entries: [] },
    { schema: 'enrich-prices/0', currency: 'USD', entries: {} },
    { schema: 'enrich-prices/0', currency: 'USD', entries: [{ tool: 'ocr', source: 'x' }] },
    { schema: 'enrich-prices/0', currency: 'USD', entries: [{ tool: 'ocr', perMinute: -1, source: 'x' }] },
    { schema: 'enrich-prices/0', currency: 'USD', entries: [{ tool: 'ocr', perMinute: 1 }] },
  ];
  for (const raw of bad) assert.throws(() => parsePrices(raw), /price/i, JSON.stringify(raw));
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
    providerVersion: null,
    paramsHash: plan.binding.paramsHash,
  });
  assert.match(plan.binding.paramsHash, /^[0-9a-f]{64}$/);
});

test('a priced plan carries its money, its class and the provider it would use', () => {
  const prices = parsePrices({
    schema: 'enrich-prices/0',
    currency: 'USD',
    humanLimit: 0.005,
    entries: [{ tool: 'ocr', perMinute: 0.05, source: 'vendor 2026-12' }],
  });
  const tool = ENRICH_TOOLS.find((entry) => entry.id === 'ocr');
  const plan = buildPlan({
    tagCard: card(3),
    field: 'text',
    tool,
    source,
    durationSec: 12.5,
    prices,
    providerVersion: '2.1',
    now: new Date('2026-11-27T00:00:00Z'),
  });
  assert.deepEqual(plan.cost.money, { amount: 0.010417, currency: 'USD', source: 'vendor 2026-12' });
  assert.equal(plan.cost.class, 'provider');
  assert.equal(plan.cost.confidenceCap, 'estimated');
  assert.equal(plan.consent, 'human', 'above the declared human limit');
  assert.equal(plan.tool.provider, 'frame.ocr');
  assert.equal(plan.tool.providerVersion, '2.1');
  assert.deepEqual(plan.effects, { network: true, uploadsSource: false, writesEvidence: true });
  assert.equal(plan.binding.paramsHash, buildPlan({
    tagCard: card(3),
    field: 'text',
    tool,
    source,
    durationSec: 12.5,
    prices,
    providerVersion: '2.1',
    now: new Date('2026-11-27T00:00:00Z'),
  }).binding.paramsHash);
  assert.notEqual(plan.binding.paramsHash, buildPlan({
    tagCard: card(3),
    field: 'text',
    tool,
    source,
    durationSec: 12.5,
    prices,
    providerVersion: '2.2',
    now: new Date('2026-11-27T00:00:00Z'),
  }).binding.paramsHash, 'a different provider version is a different plan');
});

test('an unpriced provider plan says money is unknown and asks to confirm', () => {
  const tool = ENRICH_TOOLS.find((entry) => entry.id === 'asr');
  const plan = buildPlan({ tagCard: card(3), field: 'text', tool, source, durationSec: 60, now: new Date('2026-11-27T00:00:00Z') });
  assert.equal(plan.cost.money, null);
  assert.equal(plan.consent, 'confirm');
});

test('a plan made for one tool or provider version does not match another', () => {
  const tool = ENRICH_TOOLS.find((entry) => entry.id === 'ocr');
  const now = new Date('2026-11-27T00:00:00Z');
  const plan = buildPlan({ tagCard: card(3), field: 'text', tool, source, providerVersion: '2.1', now });
  assert.deepEqual(
    planMatches(plan, { tagCard: card(3), sourceSha: source.sha256, toolVersion: tool.version, providerVersion: '2.1', now }),
    { ok: true, reason: '' },
  );
  assert.equal(
    planMatches(plan, { tagCard: card(3), sourceSha: source.sha256, toolVersion: tool.version + 1, providerVersion: '2.1', now }).reason,
    'tool-changed',
  );
  assert.equal(
    planMatches(plan, { tagCard: card(3), sourceSha: source.sha256, toolVersion: tool.version, providerVersion: '2.2', now }).reason,
    'provider-changed',
  );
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
