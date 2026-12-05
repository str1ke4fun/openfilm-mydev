// Contract tests: every schema accepts a realistic value, rejects unknown
// fields, and produces JSON Schema for other languages.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SCHEMAS,
  JSON_SCHEMAS,
  jsonSchema,
  SourceRefSchema,
  EvidenceSetSchema,
  MaterialCardSchema,
  LookTreeSchema,
  AudioMapSchema,
  IntentSchema,
} from '../src/schema/index.mjs';
import { syntheticSource } from '../src/providers/synthetic.mjs';

const sha = 'a'.repeat(64);

test('the v0 schemas, tag-card/1 and annotation/intent are exported', () => {
  assert.deepEqual(Object.keys(SCHEMAS), [
    'source-ref/0',
    'evidence/0',
    'material-card/0',
    'color-card/0',
    'tag-card/1',
    'openfilm.look/1',
    'audio-map/0',
    'annotation/0',
    'intent/0',
    'range-ref/0',
    'range-proposal/0',
    'range-proposal-index/0',
    'derived-asset/0',
    'derived-index/0',
  ]);
  for (const [name, schema] of Object.entries(SCHEMAS)) {
    const json = jsonSchema(schema);
    assert.equal(typeof json, 'object', name);
    assert.equal(JSON_SCHEMAS[name] !== undefined, true, name);
  }
});

test('source-ref accepts the contract shape and rejects unknown fields', () => {
  const source = syntheticSource({ id: 'clip-a', duration: 12.5 });
  assert.deepEqual(SourceRefSchema.parse(source), source);
  assert.throws(() => SourceRefSchema.parse({ ...source, extra: true }));
  assert.throws(() => SourceRefSchema.parse({ ...source, sha256: 'nope' }));
});

test('evidence set enforces confidence and payload types', () => {
  const set = {
    schema: 'evidence/0',
    source: { sha256: sha, duration: 10 },
    version: 1,
    records: [
      {
        evidenceId: 'e-1',
        cap: 'stats',
        target: { type: 'clip' },
        paramsHash: 'abc',
        method: { id: 'stats', version: 1 },
        confidence: 'exact',
        m: { Lp50: 0.2 },
      },
    ],
  };
  assert.equal(EvidenceSetSchema.parse(set).relations.length, 0);
  assert.throws(() => EvidenceSetSchema.parse({ ...set, records: [{ ...set.records[0], confidence: 'maybe' }] }));
});

test('material card accepts a card and rejects malformed runs', () => {
  const card = {
    schema: 'material-card/0',
    kind: 'audio',
    source: { sha256: sha, duration: 6 },
    shares: { music: 0.5 },
    runs: [{ start: 0, end: 3, labels: { music: 1 }, conf: 'estimated' }],
    signature: { lufs: -20 },
    coverage: { ran: ['loudness'], skipped: [] },
    costMs: 12,
  };
  assert.equal(MaterialCardSchema.parse(card).kind, 'audio');
  assert.throws(() => MaterialCardSchema.parse({ ...card, runs: [{ start: 'x' }] }));
});

test('look tree accepts the minimal tree and rejects a bad op', () => {
  const tree = {
    kind: 'openfilm.look',
    version: 1,
    id: 'clip-a/tree-1',
    space: 'srgb',
    amount: 1,
    anchor: {
      id: 'canonical-neutral-v1',
      version: 1,
      params: { wb: [1, 1, 1], desat: 1, luma: Array.from({ length: 9 }, (_, i) => i / 8) },
    },
    ops: [{ op: 'saturation', value: 1 }],
  };
  assert.equal(LookTreeSchema.parse(tree).ops[0].op, 'saturation');
  assert.throws(() => LookTreeSchema.parse({ ...tree, ops: [{ op: 'unknown' }] }));
});

test('audio map and intent accept their shapes', () => {
  const map = {
    schema: 'audio-map/0',
    source: { sha256: sha, duration: 6 },
    segments: [{ t0: 0, t1: 3, labels: { music: 1 } }],
    items: [{ kind: 'beat', t0: 0.5, t1: 0.6 }],
  };
  assert.equal(AudioMapSchema.parse(map).segments.length, 1);
  assert.equal(IntentSchema.parse({ schema: 'intent/0', task: 'breakdown', evidenceIds: ['e-1'] }).task, 'breakdown');
});
