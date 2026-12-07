// Optional audio models (ASR, stems, diarization) are host-owned. The package
// must carry their results unchanged when a provider supplies them, and a
// capability that needs one must degrade to `unsupported` when it is absent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBreakdown, projectTagCard, syntheticSource } from '../src/index.mjs';
import { makeRecord } from '../src/caps/record.mjs';

const SECOND = 8000;

/** A capability that exercises every optional model in one run. */
const audioModels = {
  id: 'audioModels',
  version: 1,
  inputs: ['audio'],
  outputs: ['speech', 'stems', 'speakers'],
  cost: /** @type {const} */ ('L'),
  confidenceCap: /** @type {const} */ ('model'),
  failureModes: ['no-transcribe-provider', 'no-stems-provider', 'no-diarize-provider'],
  deps: [],
  /** @param {import('../src/providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const audio = ctx.providers.audio;
    const records = [];
    if (audio?.transcribe) {
      const segments = await audio.transcribe(ctx.source, { language: 'zh' });
      records.push(makeRecord(ctx, { cap: audioModels, confidence: 'model', m: { segments }, key: 'speech' }));
    } else {
      records.push(makeRecord(ctx, { cap: audioModels, confidence: 'unsupported', m: { segments: [] }, warnings: ['no-transcribe-provider'], key: 'speech' }));
    }
    if (audio?.stems) {
      const { sr, stems } = await audio.stems(ctx.source, { model: 'host' });
      records.push(makeRecord(ctx, { cap: audioModels, confidence: 'model', m: { sr, names: Object.keys(stems) }, key: 'stems' }));
    } else {
      records.push(makeRecord(ctx, { cap: audioModels, confidence: 'unsupported', m: { sr: null, names: [] }, warnings: ['no-stems-provider'], key: 'stems' }));
    }
    if (audio?.diarize) {
      const segments = await audio.diarize(ctx.source, { maxSpeakers: 2 });
      records.push(makeRecord(ctx, { cap: audioModels, confidence: 'model', m: { segments }, key: 'speakers' }));
    } else {
      records.push(makeRecord(ctx, { cap: audioModels, confidence: 'unsupported', m: { segments: [] }, warnings: ['no-diarize-provider'], key: 'speakers' }));
    }
    return records;
  },
};

/** @param {Record<string, unknown>} [extra] */
function provider(extra = {}) {
  return {
    async pcm() {
      return [new Float32Array(SECOND)];
    },
    async probe() {
      return { duration: 1 };
    },
    ...extra,
  };
}

test('transcribe, stems and diarize results pass through unchanged', async () => {
  const calls = [];
  const audio = provider({
    async transcribe(src, opts) {
      calls.push(['transcribe', src.id, opts.language]);
      return [{ text: '你好', t0: 0, t1: 1, words: [{ t0: 0, t1: 0.5, text: '你', confidence: 0.9 }] }];
    },
    async stems(src, opts) {
      calls.push(['stems', src.id, opts.model]);
      return { sr: 8000, stems: { vocals: [new Float32Array(4)], drums: [new Float32Array(4)] } };
    },
    async diarize(src, opts) {
      calls.push(['diarize', src.id, opts.maxSpeakers]);
      return [{ t0: 0, t1: 1, speaker: 'A' }];
    },
  });
  const b = createBreakdown({ providers: { audio }, capabilities: [audioModels] });
  const records = await b.run('audioModels', { source: syntheticSource({ id: 'models-all', duration: 1 }) });

  assert.deepEqual(calls, [
    ['transcribe', 'models-all', 'zh'],
    ['stems', 'models-all', 'host'],
    ['diarize', 'models-all', 2],
  ]);
  assert.deepEqual(records.map((r) => r.confidence), ['model', 'model', 'model']);
  assert.equal(records[0].m.segments[0].text, '你好');
  assert.equal(records[0].m.segments[0].words[0].text, '你');
  assert.equal(records[1].m.sr, 8000);
  assert.deepEqual(records[1].m.names.sort(), ['drums', 'vocals']);
  assert.equal(records[2].m.segments[0].speaker, 'A');
});

test('without those models every optional capability reports unsupported', async () => {
  const b = createBreakdown({ providers: { audio: provider() }, capabilities: [audioModels] });
  const records = await b.run('audioModels', { source: syntheticSource({ id: 'models-none', duration: 1 }) });

  assert.deepEqual(records.map((r) => r.confidence), ['unsupported', 'unsupported', 'unsupported']);
  assert.deepEqual(records.map((r) => r.warnings), [
    ['no-transcribe-provider'],
    ['no-stems-provider'],
    ['no-diarize-provider'],
  ]);
  assert.deepEqual(records.map((r) => r.m), [
    { segments: [] },
    { sr: null, names: [] },
    { segments: [] },
  ]);
});

test('a provider that finds nothing is measured, not a clean verdict', async () => {
  const frame = { ocr: async () => [] };
  const src = syntheticSource({ id: 'ocr-empty', duration: 6 });
  const b = createBreakdown({ providers: { frame } });
  const [record] = await b.run('ocr', { source: src });

  assert.equal(record.confidence, 'estimated');
  assert.deepEqual(record.m, { tracks: [], count: 0 });
  assert.ok(!record.warnings?.includes('negative-unverified'), 'an empty sample does not license "no text"');
  assert.ok(!record.warnings?.includes('no-ocr-provider'), 'a provider was present');

  const card = projectTagCard({ source: src, records: [record], providers: { frame } });
  assert.equal(card.facts.text.confidence, 'estimated');
  const clean = card.affordances.find((affordance) => affordance.id === 'clean-reuse');
  assert.equal(clean.status, 'blocked', 'an empty detection never unlocks a destructive action');
});
