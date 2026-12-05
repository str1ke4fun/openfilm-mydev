// `chords`: chroma templates name triads over time. It is an estimate over
// synthetic material, not an analysis: no inversions, no tuning correction,
// no sevenths, and silence is labelled none.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBreakdown, createSyntheticAudioProvider, syntheticSource, toneChannels } from '../src/index.mjs';

const SR = 8000;

/** @param {number[]} freqs @param {number} seconds */
function triad(freqs, seconds, sr = SR, amp = 0.3) {
  const total = Math.round(seconds * sr);
  const out = new Float32Array(total);
  for (const freq of freqs) {
    const [tone] = toneChannels({ seconds, sr, freq, amp });
    for (let i = 0; i < total; i++) out[i] += tone[i] / freqs.length;
  }
  return out;
}

/** @param {Float32Array[]} parts */
function sequence(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const data = new Float32Array(total);
  let offset = 0;
  for (const part of parts) {
    data.set(part, offset);
    offset += part.length;
  }
  return data;
}

/** @param {Float32Array} samples @param {string} id @param {number} duration */
function engine(samples, id, duration) {
  return createBreakdown({
    providers: {
      audio: createSyntheticAudioProvider({ sr: SR, seconds: duration, build: () => [samples] }),
    },
  });
}

test('a C major triad then an A minor triad is named, in order', async () => {
  const seconds = 4;
  const C = [261.63, 329.63, 392.0];
  const Am = [220.0, 261.63, 329.63];
  const samples = sequence([triad(C, 2), triad(Am, 2)]);
  const src = syntheticSource({ id: 'chords-c-am', duration: seconds });
  const b = engine(samples, 'chords-c-am', seconds);
  const [record] = await b.run('chords', { source: src });

  assert.equal(record.confidence, 'estimated');
  assert.equal(record.m.method, 'chroma-template');
  assert.ok(record.m.segments.length >= 2, `segments ${JSON.stringify(record.m.segments)}`);

  const c = record.m.segments.find((s) => s.root === 'C' && s.quality === 'major');
  assert.ok(c, `C major not named: ${JSON.stringify(record.m.segments)}`);
  assert.ok(c.t0 < 1 && c.t1 > 1, 'C major covers the first half');
  const am = record.m.segments.find((s) => s.root === 'A' && s.quality === 'minor');
  assert.ok(am, `A minor not named: ${JSON.stringify(record.m.segments)}`);
  assert.ok(am.t0 >= 1.5, 'A minor covers the second half');

  for (let i = 1; i < record.m.segments.length; i++) {
    assert.equal(record.m.segments[i].t0, record.m.segments[i - 1].t1, 'segments tile the file');
  }
});

test('silence is none, never an invented chord', async () => {
  const seconds = 3;
  const samples = sequence([triad([261.63, 329.63, 392.0], 1.5), new Float32Array(1.5 * SR)]);
  const src = syntheticSource({ id: 'chords-silence', duration: seconds });
  const b = engine(samples, 'chords-silence', seconds);
  const [record] = await b.run('chords', { source: src });

  assert.equal(record.confidence, 'estimated');
  assert.ok(record.m.segments.some((s) => s.quality === 'none'), JSON.stringify(record.m.segments));
  const trailing = record.m.segments.at(-1);
  assert.equal(trailing.quality, 'none');
  assert.equal(trailing.root, null);
});
