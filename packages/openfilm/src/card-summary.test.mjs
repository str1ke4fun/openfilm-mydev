import test from 'node:test';
import assert from 'node:assert/strict';
import { SUMMARY_VERSION, facetConfidence, summarizeAudio, summarizeCard, summarizeColor } from './card-summary.mjs';

const colorCard = {
  schema: 'material-card/0',
  kind: 'color',
  source: { sha256: 'a'.repeat(64), duration: 214.6 },
  labels: {
    Lp: [2, 46.4, 90],
    chromaMean: 21.2,
    contrast: 12.44,
    clippedHiPct: 0.8,
    skinPct: 4.1,
    cast: { wb: [0.95, 1, 1.05], desat: 0.1 },
    palette: ['#1a1c22', '#5a4c3d', '#c8b79a', '#2f3a44', '#6b6f72', '#ffffff'],
  },
  runs: Array.from({ length: 7 }, (_, i) => ({ start: i, end: i + 1, labels: {}, conf: 'exact' })),
  signature: { Lp: [2, 46.4, 90], chromaMean: 21.2, contrast: 12.44, shotCount: 6 },
  coverage: { ran: ['shots', 'stats', 'palette', 'anchor'], skipped: [] },
  warnings: [],
  costMs: 10,
};

const audioCard = {
  schema: 'material-card/0',
  kind: 'audio',
  source: { sha256: 'b'.repeat(64), duration: 60 },
  shares: { speech: 0.62, music: 0.03, silence: 0.12 },
  labels: { tempoAmbiguous: 1 },
  runs: [
    { start: 0, end: 12.4, labels: { music: 1 }, conf: 'estimated' },
    { start: 12.4, end: 18, labels: {}, conf: 'estimated' },
    { start: 18, end: 44.2, labels: { music: 1 }, conf: 'estimated' },
  ],
  signature: { lufs: -17.34, truePeak: -1.2, onsetPerMin: 34.4, tempo: 91.6, tempoAmbiguous: true, musicRatio: 0.05 },
  coverage: { ran: ['probeAudio', 'loudness', 'silence', 'onset', 'tempo', 'music_activity'], skipped: ['vad'] },
  warnings: ['vad-model-missing'],
  costMs: 20,
};

test('a color card becomes one stable summary', () => {
  const summary = summarizeColor(colorCard);
  assert.equal(summary.brightness, 46);
  assert.equal(summary.saturation, 21);
  assert.equal(summary.contrast, 12.4);
  assert.equal(summary.highlightsClippedPct, 0.8);
  assert.equal(summary.skinPct, 4.1);
  assert.equal(summary.palette.length, 5, 'at most five swatches');
  assert.equal(summary.shots, 7, 'runs are shots');
  assert.equal(summary.warmth, Math.round(300 * Math.log2(1.05 / 0.95)));
  assert.equal(summary.confidence, 'unverified');
});

test('missing color evidence stays null, never zero', () => {
  const summary = summarizeColor({
    kind: 'color',
    labels: {},
    runs: [],
    signature: {},
    coverage: { ran: [], skipped: ['stats'], reasons: { stats: 'budget' } },
    warnings: [],
  });
  assert.equal(summary.brightness, null);
  assert.equal(summary.warmth, null);
  assert.equal(summary.saturation, null);
  assert.equal(summary.contrast, null);
  assert.equal(summary.shots, null);
  assert.deepEqual(summary.palette, []);
});

test('no scene provider means an unknown shot count, not one shot', () => {
  const summary = summarizeColor({
    kind: 'color',
    labels: {},
    runs: [{ start: 0, end: 4, labels: {}, conf: 'unverified' }],
    signature: { shotCount: 0 },
    coverage: { ran: [], skipped: ['shots'], reasons: { shots: 'unsupported' } },
    warnings: ['no-scene-provider'],
  });
  assert.equal(summary.shots, null);
});

test('an audio card becomes one stable summary', () => {
  const summary = summarizeAudio(audioCard);
  assert.equal(summary.speechPct, 62);
  assert.equal(summary.musicPct, 3);
  assert.equal(summary.silencePct, 12);
  assert.equal(summary.loudnessLufs, -17.3);
  assert.equal(summary.truePeakDbfs, -1.2);
  assert.equal(summary.onsetsPerMin, 34);
  assert.equal(summary.tempoBpm, 92);
  assert.equal(summary.tempoAmbiguous, true);
  assert.deepEqual(summary.musicRuns, [[0, 12.4], [18, 44.2]]);
});

test('a missing VAD is null speech, not silence', () => {
  const summary = summarizeAudio({ ...audioCard, shares: { music: 0.03 }, warnings: ['vad-model-missing'] });
  assert.equal(summary.speechPct, null);
  assert.equal(summary.musicPct, 3);
});

test('confidence takes the weakest record of the facet', () => {
  const records = [
    { cap: 'stats', confidence: 'exact' },
    { cap: 'palette', confidence: 'estimated' },
    { cap: 'anchor', confidence: 'model' },
    { cap: 'vad', confidence: 'hypothesis' },
  ];
  assert.equal(facetConfidence(records, ['stats', 'palette', 'anchor']), 'model');
  assert.equal(facetConfidence(records, ['stats', 'palette']), 'estimated');
  assert.equal(facetConfidence([], ['stats']), 'unverified');
  assert.equal(facetConfidence([{ cap: 'stats', confidence: 'unsupported' }], ['stats']), 'unsupported');
  assert.equal(
    facetConfidence([{ cap: 'stats', confidence: 'unsupported' }, { cap: 'palette', confidence: 'estimated' }], ['stats', 'palette']),
    'estimated',
  );
  assert.equal(facetConfidence([{ cap: 'stats', confidence: 'unverified' }], ['stats']), 'unverified');
});

test('summarizeCard dispatches by kind and leaves the card alone', () => {
  const before = JSON.stringify(colorCard);
  assert.equal(summarizeCard(colorCard)?.brightness, 46);
  assert.equal(summarizeCard(audioCard)?.speechPct, 62);
  assert.equal(summarizeCard({ kind: 'other' }), null);
  assert.equal(summarizeCard(null), null);
  assert.equal(JSON.stringify(colorCard), before);
});

test('the summary version is declared', () => {
  assert.equal(SUMMARY_VERSION, 1);
});
