// `ocr`: a provider reports text per frame; the cap turns those detections into
// tracks. The same text in the same box is one track; a text change splits it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBreakdown } from '../src/index.mjs';
import { createBudget } from '../src/budget.mjs';
import { makeRecord } from '../src/caps/record.mjs';
import { createSyntheticOcrProvider } from '../src/providers/synthetic.mjs';

const source = {
  schema: 'source-ref/0',
  id: 'clip.mp4',
  uri: 'file:///clip.mp4',
  sha256: 'f'.repeat(64),
  duration: 6,
  tech: { fps: 10, width: 1920, height: 1080 },
};

const budget = () => createBudget({ level: 'L' });

const subtitle = [0.3, 0.8, 0.4, 0.1];

test('one stable caption is one track', async () => {
  const frame = createSyntheticOcrProvider({
    tracks: [{ t0: 0, t1: 0.5, text: 'Hello world', bbox: subtitle, confidence: 0.92 }],
  });
  const engine = createBreakdown({ providers: { frame } });
  const { records } = await engine.probe('ocr', { source, budget: budget() });
  assert.equal(records.length, 1);
  const record = records[0];
  assert.equal(record.confidence, 'estimated');
  assert.equal(record.target.type, 'range');
  assert.ok(record.target.t0 <= 0 && record.target.t1 >= 0.5);
  assert.equal(record.m.text, 'Hello world');
  assert.deepEqual(record.m.bbox, subtitle);
  assert.equal(record.m.frames, 3);
  assert.ok(Math.abs(record.m.perFrameConfidence - 0.92) < 1e-9);
  assert.equal(record.l.script, 'latin');
});

test('a text change splits the track', async () => {
  const detections = [
    { t: 0, text: 'Hello', bbox: subtitle, confidence: 0.9 },
    { t: 0.25, text: 'Hello', bbox: subtitle, confidence: 0.9 },
    { t: 0.5, text: 'Goodbye', bbox: subtitle, confidence: 0.9 },
    { t: 0.75, text: 'Goodbye', bbox: subtitle, confidence: 0.9 },
  ];
  const engine = createBreakdown({ providers: { frame: { ocr: async () => detections } } });
  const { records } = await engine.probe('ocr', { source, budget: budget() });
  assert.equal(records.length, 2);
  assert.deepEqual(
    records.map((record) => record.m.text),
    ['Hello', 'Goodbye'],
  );
  assert.deepEqual(
    records.map((record) => record.key ?? record.evidenceId.split(':').pop()),
    ['tr0', 'tr1'],
  );
});

test('Han text is labelled by script', async () => {
  const frame = createSyntheticOcrProvider({
    tracks: [{ t0: 0, t1: 0.25, text: '示例字幕', bbox: subtitle }],
  });
  const engine = createBreakdown({ providers: { frame } });
  const { records } = await engine.probe('ocr', { source, budget: budget() });
  assert.equal(records[0].l.script, 'han');
});

test('low provider confidence is named', async () => {
  const frame = createSyntheticOcrProvider({
    tracks: [{ t0: 0, t1: 0.25, text: 'maybe', bbox: subtitle, confidence: 0.3 }],
  });
  const engine = createBreakdown({ providers: { frame } });
  const { records } = await engine.probe('ocr', { source, budget: budget() });
  assert.ok(records[0].warnings.includes('low-confidence'));
});

test('the tracks are shared for dependent capabilities', async () => {
  let seen = null;
  const spy = {
    id: 'ocr-spy',
    version: 1,
    inputs: [],
    outputs: [],
    cost: /** @type {const} */ ('S'),
    confidenceCap: /** @type {const} */ ('exact'),
    failureModes: [],
    deps: ['ocr'],
    /** @param {import('../src/providers/types.mjs').CapabilityContext} ctx */
    async run(ctx) {
      seen = ctx.derived.get('text.tracks');
      return [makeRecord(ctx, { cap: spy, confidence: 'exact' })];
    },
  };
  const frame = createSyntheticOcrProvider({ tracks: [{ t0: 0, t1: 0.5, text: 'Hi', bbox: subtitle }] });
  const engine = createBreakdown({ providers: { frame }, capabilities: [spy] });
  await engine.probe('ocr-spy', { source, budget: budget() });
  assert.ok(Array.isArray(seen));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].text, 'Hi');
  assert.equal(seen[0].script, 'latin');
});

test('without an OCR provider the answer is unsupported and frames are not sampled', async () => {
  const frame = {
    async *frames() {
      throw new Error('frames must not be sampled');
    },
  };
  const engine = createBreakdown({ providers: { frame } });
  const records = await engine.run('ocr', { source, budget: budget() });
  assert.equal(records[0].confidence, 'unsupported');
  assert.ok(records[0].warnings.includes('no-ocr-provider'));
});
