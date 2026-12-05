// `tag-card`: the complete card is a projection of evidence, not a second
// truth. A field that was never measured says so; it never becomes zero.
import test from 'node:test';
import assert from 'node:assert/strict';
import { projectTagCard } from '../src/tag-card.mjs';
import { parseTagCard } from '../src/schema/tag-card.mjs';

const source = {
  schema: 'source-ref/0',
  id: 'clip.mp4',
  uri: 'file:///clip.mp4',
  sha256: 'a'.repeat(64),
  duration: 12,
  tech: { width: 1920, height: 1080, fps: 30 },
};

/** @param {{ confidence?: string, m?: Record<string, unknown>, warnings?: string[] }} [parts] */
function record(parts = {}) {
  return {
    evidenceId: 'clip.mp4:shots:ph',
    cap: 'shots',
    target: { type: 'clip' },
    paramsHash: 'ph',
    method: { id: 'shots', version: 1 },
    confidence: parts.confidence ?? 'exact',
    m: parts.m ?? { times: [2.5, 7.1], count: 2, cuts: [{ t: 2.5 }, { t: 7.1 }] },
    ...(parts.warnings ? { warnings: parts.warnings } : {}),
  };
}

const at = new Date('2026-11-27T00:00:00Z');

test('a card states what it knows and what it cannot measure', () => {
  const card = projectTagCard({ source, records: [record()], providers: { frame: {} }, now: at });
  parseTagCard(card);
  assert.equal(card.schema, 'tag-card/1');
  assert.equal(card.createdAt, '2026-11-27T00:00:00.000Z');
  assert.equal(card.facts.structure.state, 'known');
  assert.equal(card.facts.structure.confidence, 'exact');
  assert.deepEqual(card.facts.structure.value.times, [2.5, 7.1]);
  assert.deepEqual(card.facts.structure.evidence, ['clip.mp4:shots:ph']);
});

test('a missing provider is unsupported, with the reason that says why', () => {
  const card = projectTagCard({ source, records: [record()], providers: { frame: {} }, now: at });
  assert.equal(card.facts.text.state, 'unsupported');
  assert.equal(card.facts.text.reason, 'no-ocr-provider');
  assert.equal(card.facts.subject.state, 'unsupported');
  assert.equal(card.facts.subject.reason, 'no-face-provider');
  assert.equal('value' in card.facts.text, false, 'not measured must not become a value');
});

test('a provider that exists but never ran is unknown, not unsupported', () => {
  const card = projectTagCard({
    source,
    records: [record()],
    providers: { frame: {}, audio: { pcm() {} } },
    now: at,
  });
  assert.equal(card.facts.cadence.state, 'unsupported');
  assert.equal(card.facts.audio.state, 'unknown');
  assert.equal(card.facts.audio.reason, 'not-probed');
  const audio = card.unknowns.find((entry) => entry.field === 'audio');
  assert.ok(audio, 'an unknown field is listed as a gap');
  assert.deepEqual(audio.requiredFor, ['search', 'style-report']);
});

test('an unsupported record weakens the field to unsupported', () => {
  const ocr = {
    evidenceId: 'clip.mp4:ocr:ph',
    cap: 'ocr',
    target: { type: 'clip' },
    paramsHash: 'ph',
    method: { id: 'ocr', version: 1 },
    confidence: 'unsupported',
    warnings: ['no-ocr-provider'],
  };
  const card = projectTagCard({ source, records: [record(), ocr], providers: { frame: {} }, now: at });
  assert.equal(card.facts.text.state, 'unsupported');
  assert.equal(card.facts.text.reason, 'no-ocr-provider');
});

test('a hypothesis is partial and never backs an irreversible action', () => {
  const card = projectTagCard({
    source,
    records: [record({ confidence: 'hypothesis' })],
    providers: { frame: {} },
    now: at,
  });
  assert.equal(card.facts.structure.state, 'partial');
  assert.equal(card.facts.structure.confidence, 'hypothesis');
  const cut = card.affordances.find((entry) => entry.id === 'cut-by-shot');
  assert.equal(cut.status, 'blocked');
  assert.match(cut.reason, /hypothesis/);
});

test('affordances are computed from the gate, not from hope', () => {
  const exact = projectTagCard({ source, records: [record()], providers: { frame: {} }, now: at });
  const estimated = projectTagCard({
    source,
    records: [record({ confidence: 'estimated' })],
    providers: { frame: {} },
    now: at,
  });
  const status = (card, id) => card.affordances.find((entry) => entry.id === id)?.status;
  assert.equal(status(exact, 'cut-by-shot'), 'allowed');
  assert.equal(status(estimated, 'cut-by-shot'), 'blocked');
  assert.equal(status(exact, 'clean-reuse'), 'blocked');
  assert.equal(status(exact, 'delete-source'), 'limited');
  assert.equal(status(exact, 'display'), 'allowed');
});

test('the revision depends on the evidence, not on when the card was read', () => {
  const first = projectTagCard({ source, records: [record()], providers: { frame: {} }, now: at });
  const second = projectTagCard({ source, records: [record()], providers: { frame: {} }, now: new Date('2026-11-28T00:00:00Z') });
  assert.equal(first.revision, 2);
  assert.equal(second.revision, 2);
  assert.deepEqual(first.facts, second.facts);
  const more = projectTagCard({
    source,
    records: [record(), { ...record(), evidenceId: 'clip.mp4:cadence:ph', cap: 'cadence', confidence: 'estimated', m: { duplicateRatio: 0.1 } }],
    providers: { frame: { frames() {} } },
    now: at,
  });
  assert.equal(more.revision, first.revision + 1);
  assert.equal(more.facts.cadence.state, 'known');
});

test('a repeated-frame cadence weakens motion on the card', () => {
  const motion = { ...record({ confidence: 'exact', m: { dx: 3.5 } }), cap: 'motion', evidenceId: 'clip.mp4:motion:ph' };
  const cadence = {
    ...record({ confidence: 'estimated', m: { duplicateRatio: 0.5, fpsHint: 12 } }),
    cap: 'cadence',
    evidenceId: 'clip.mp4:cadence:ph',
  };
  const card = projectTagCard({ source, records: [record(), motion, cadence], providers: { frame: {} }, now: at });

  assert.equal(card.facts.motion.confidence, 'hypothesis');
  assert.equal(card.facts.motion.state, 'partial');
  assert.equal(card.facts.cadence.confidence, 'estimated');
  assert.ok(card.warnings.includes('low-effective-fps'));
});

test('a refusal names the evidence behind it', () => {
  const card = projectTagCard({ source, records: [record({ confidence: 'estimated' })], providers: { frame: {} }, now: at });
  const cut = card.affordances.find((entry) => entry.id === 'cut-by-shot');
  assert.equal(cut.status, 'blocked');
  assert.match(cut.reason, /^evidence clip\.mp4:shots:ph: /);
  assert.equal(card.affordances.find((entry) => entry.id === 'reframe').status, 'blocked');
  assert.equal(card.affordances.find((entry) => entry.id === 'clean-reuse').status, 'blocked');
});

test('field order is stable across projections', () => {
  const card = projectTagCard({ source, records: [record()], providers: { frame: {} }, now: at });
  assert.deepEqual(Object.keys(card.facts), [
    'structure',
    'cadence',
    'motion',
    'overlays',
    'text',
    'subject',
    'audio',
    'beat',
    'sections',
    'color',
  ]);
  assert.deepEqual(
    card.affordances.map((entry) => entry.id),
    ['display', 'search', 'cut-by-shot', 'speed-change', 'reframe', 'clean-reuse', 'delete-source', 'style-report', 'music-structure-edit'],
  );
});
