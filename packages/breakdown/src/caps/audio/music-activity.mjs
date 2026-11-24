// `music_activity`: tonal-energy heuristic for music intervals. The card uses it
// to summarize shares; it is deliberately cheap and marks itself `estimated`.
import { db, flatness, rms, stft } from './spectrum.mjs';
import { audioOf, runsOf } from './audio-common.mjs';
import { makeRecord } from '../record.mjs';

/**
 * @param {Float32Array} samples
 * @param {number} sr
 * @param {{ frameSize?: number, hop?: number, thresholdDb?: number, flatnessMax?: number }} [opts]
 */
export function musicActivity(samples, sr, { frameSize = 2048, hop = 1024, thresholdDb = -45, flatnessMax = 0.5 } = {}) {
  const { mag, hop: step } = stft(samples, { frameSize, hop });
  const labels = new Float32Array(mag.length);
  let music = 0;
  for (let t = 0; t < mag.length; t++) {
    const start = t * step;
    const level = db(rms(samples.subarray(start, Math.min(samples.length, start + frameSize))));
    const tonal = flatness(mag[t]) < flatnessMax;
    if (level > thresholdDb && tonal) {
      labels[t] = 1;
      music++;
    }
  }
  const frameSec = step / sr;
  return {
    musicRatio: mag.length ? Math.round((music / mag.length) * 1000) / 1000 : 0,
    runs: runsOf(labels, frameSec).map((r) => ({ ...r, label: r.value ? 'music' : 'silence-or-noise' })),
    frameSec: Math.round(frameSec * 1000) / 1000,
    method: 'tonal-heuristic',
  };
}

export const musicActivityCapability = {
  id: 'music_activity',
  version: 1,
  inputs: ['pcm'],
  outputs: ['music-runs'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('estimated'),
  failureModes: ['tonal-noise', 'speech-as-music'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const { mono, sr } = await audioOf(ctx);
    const m = musicActivity(mono, sr, {
      frameSize: Number(ctx.params.frameSize ?? 2048),
      hop: Number(ctx.params.hop ?? 1024),
      thresholdDb: Number(ctx.params.thresholdDb ?? -45),
      flatnessMax: Number(ctx.params.flatnessMax ?? 0.5),
    });
    ctx.derived.set('audio.musicRuns', m.runs);
    return [makeRecord(ctx, { cap: musicActivityCapability, confidence: 'estimated', m })];
  },
};
