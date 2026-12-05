// `melody`: YIN tracks the fundamental over time. The output is an estimated
// contour; unvoiced frames stay unvoiced and low voiced ratio is warned, never
// filled with a neighbouring pitch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBreakdown, createSyntheticAudioProvider, syntheticSource, toneChannels } from '../src/index.mjs';

const SR = 8000;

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

test('a 440 Hz tone is tracked as A, and silence stays unvoiced', async () => {
  const seconds = 4;
  const [tone] = toneChannels({ seconds: 2, sr: SR, freq: 440, amp: 0.5 });
  const samples = sequence([tone, new Float32Array(2 * SR)]);
  const src = syntheticSource({ id: 'melody-a4', duration: seconds });
  const b = engine(samples, 'melody-a4', seconds);
  const [record] = await b.run('melody', { source: src });

  assert.equal(record.confidence, 'estimated');
  assert.equal(record.m.method, 'yin');
  assert.ok(record.m.contour.length > 0, 'a contour was produced');
  assert.ok(record.m.voicedRatio > 0.3 && record.m.voicedRatio < 0.7, `voiced ratio ${record.m.voicedRatio}`);
  assert.ok(Math.abs(record.m.median - 440) <= 10, `median ${record.m.median}`);
  assert.equal(record.m.pitchClass, 'A');
  assert.ok(record.m.min <= record.m.median && record.m.median <= record.m.max);
  assert.ok(record.m.contour.some((point) => point.f0 === 0), 'silence is a zero, not a pitch');
});

test('a file with no voice says so instead of inventing a melody', async () => {
  const seconds = 2;
  const src = syntheticSource({ id: 'melody-silence', duration: seconds });
  const b = engine(new Float32Array(seconds * SR), 'melody-silence', seconds);
  const [record] = await b.run('melody', { source: src });

  assert.equal(record.confidence, 'estimated');
  assert.equal(record.m.voicedRatio, 0);
  assert.equal(record.m.median, null);
  assert.equal(record.m.pitchClass, null);
  assert.ok(record.warnings?.includes('mostly-unvoiced'));
});
