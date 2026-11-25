// `hpss`: harmonic/percussive energy split via median filtering of the magnitude
// spectrogram (the librosa method, in plain JS).
import { stft } from './spectrum.mjs';
import { audioOf, round3 } from './audio-common.mjs';
import { makeRecord } from '../record.mjs';

/**
 * @param {Float32Array} samples
 * @param {{ frameSize?: number, hop?: number }} [opts]
 */
export function hpss(samples, { frameSize = 1024, hop = 256 } = {}) {
  const { mag, frames, bins } = stft(samples, { frameSize, hop });
  if (frames < 3) return { harmonicRatio: 1, percussiveRatio: 0, frames };
  /** @type {number[]} */
  const harmonic = new Array(bins).fill(0);
  const col = new Array(frames);
  for (let b = 0; b < bins; b++) {
    for (let t = 0; t < frames; t++) col[t] = mag[t][b];
    col.sort((p, q) => p - q);
    harmonic[b] = col[frames >> 1];
  }
  let hEnergy = 0;
  let pEnergy = 0;
  let total = 0;
  const row = new Array(bins);
  for (let t = 0; t < frames; t++) {
    for (let b = 0; b < bins; b++) row[b] = mag[t][b];
    row.sort((p, q) => p - q);
    const percussive = row[bins >> 1];
    for (let b = 0; b < bins; b++) {
      const m2 = mag[t][b] ** 2;
      const h2 = harmonic[b] ** 2;
      const p2 = percussive ** 2;
      const denom = h2 + p2 + 1e-18;
      hEnergy += (m2 * h2) / denom;
      pEnergy += (m2 * p2) / denom;
      total += m2;
    }
  }
  return {
    harmonicRatio: round3(total > 0 ? hEnergy / total : 0),
    percussiveRatio: round3(total > 0 ? pEnergy / total : 0),
    frames,
  };
}

export const hpssCapability = {
  id: 'hpss',
  version: 1,
  inputs: ['pcm'],
  outputs: ['hpss'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('exact'),
  failureModes: ['very-short-audio'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const { mono } = await audioOf(ctx);
    const m = hpss(mono, { frameSize: Number(ctx.params.frameSize ?? 1024), hop: Number(ctx.params.hop ?? 256) });
    return [makeRecord(ctx, { cap: hpssCapability, confidence: 'exact', m })];
  },
};
