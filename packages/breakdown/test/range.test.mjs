import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DerivedAssetSchema,
  RangeProposalSchema,
  derivationKey,
  derivedId,
  normalizeRange,
} from '../src/schema/range.mjs';

const sha = 'a'.repeat(64);

test('normalizeRange aligns to frames and keeps the millisecond value', () => {
  const range = normalizeRange({ t0: 3.201, t1: 6.799, duration: 12.5, fps: 30 });
  assert.equal(range.t0, 3.2);
  assert.equal(range.t1, 6.8);
  assert.deepEqual(range.frames, { t0: 96, t1: 204, fps: 30, deltaMs: -1 });
  assert.equal(range.boundary.mode, 'frame');
  assert.deepEqual(range.boundary.warnings, []);
});

test('normalizeRange warns when the boundary is more than half a frame off', () => {
  const range = normalizeRange({ t0: 3.2 + 0.5 / 30 + 0.001, t1: 6.8, duration: 12.5, fps: 30 });
  assert.ok(range.boundary.warnings.includes('range-not-frame-aligned'));
});

test('normalizeRange rejects out-of-range, inverted and too-short spans', () => {
  assert.throws(() => normalizeRange({ t0: 5, t1: 4, duration: 12.5 }), (error) => error.code === 'invalid-range');
  assert.throws(() => normalizeRange({ t0: 3, t1: 9, duration: 6 }), (error) => error.code === 'invalid-range');
  assert.throws(() => normalizeRange({ t0: 3, t1: 3.05, duration: 6 }), (error) => error.code === 'range-too-short');
});

test('derivationKey is stable across parameter order and changes with the recipe', () => {
  const recipe = { id: 'trim', version: 1, class: 'A', params: { mode: 'visually-lossless', audio: 'aac-192k' } };
  const one = derivationKey({ parentSha256: sha, t0: 3.2, t1: 6.8, recipe });
  const two = derivationKey({ parentSha256: sha, t0: 3.2004, t1: 6.7998, recipe: { ...recipe, params: { audio: 'aac-192k', mode: 'visually-lossless' } } });
  assert.equal(one, two);
  assert.match(derivedId(one), /^drv_[0-9a-f]{16}$/);
  assert.notEqual(one, derivationKey({ parentSha256: sha, t0: 3.2, t1: 6.8, recipe: { ...recipe, version: 2 } }));
  assert.notEqual(one, derivationKey({ parentSha256: sha, t0: 3.2, t1: 6.8, recipe: { ...recipe, params: { audio: 'pcm' } } }));
});

test('a derived asset without lineage is not valid', () => {
  const asset = {
    schema: 'derived-asset/0',
    id: derivedId(sha),
    path: 'assets/derived/a-3.200-6.800-trim-aaaaaaaa.mp4',
    sha256: sha,
    bytes: 10,
    derivedFrom: { sha256: sha, path: 'media/a.mp4', range: { t0: 3.2, t1: 6.8 } },
    recipe: { id: 'trim', version: 1, class: 'A', params: {}, paramsHash: '0'.repeat(16) },
    generation: 1,
    createdBy: { kind: 'tool', id: 'derive' },
    evidenceIds: [],
    synthetic: false,
    createdAt: '2026-11-27T12:00:00.000Z',
  };
  assert.equal(DerivedAssetSchema.parse(asset).generation, 1);
  const { derivedFrom: _drop, ...noLineage } = asset;
  assert.throws(() => DerivedAssetSchema.parse(noLineage));
});

test('a proposal keeps its competing explanations', () => {
  const proposal = {
    schema: 'range-proposal/0',
    id: 'prop_1',
    source: { sha256: sha, path: 'media/a.mp4' },
    range: { t0: 3.2, t1: 6.8 },
    claim: 'usable',
    confidence: 'estimated',
    because: 'product visible throughout',
    evidenceIds: [],
    competing: ['has-watermark at 5.1–5.4'],
    createdBy: 'llm',
    createdAt: '2026-11-27T12:00:00.000Z',
  };
  assert.deepEqual(RangeProposalSchema.parse(proposal).competing, ['has-watermark at 5.1–5.4']);
});
