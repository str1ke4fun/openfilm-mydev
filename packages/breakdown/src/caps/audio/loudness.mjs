// `loudness`: integrated LUFS and true peak. Exact when the provider measures it
// (ffmpeg ebur128); otherwise an RMS approximation marked `estimated`.
import { db, rms } from './spectrum.mjs';
import { audioOf, round3 } from './audio-common.mjs';
import { makeRecord } from '../record.mjs';

/**
 * @param {Float32Array[]} channels
 */
export function approximateLoudness(channels) {
  let sum = 0;
  let n = 0;
  let peak = 0;
  for (const c of channels) {
    for (let i = 0; i < c.length; i++) {
      sum += c[i] * c[i];
      const a = Math.abs(c[i]);
      if (a > peak) peak = a;
      n++;
    }
  }
  const meanSquare = n ? sum / n : 0;
  return {
    integratedLufs: meanSquare > 0 ? round3(-0.691 + 10 * Math.log10(meanSquare)) : -Infinity,
    truePeakDbfs: peak > 0 ? round3(db(peak)) : -Infinity,
    method: 'rms-approximation',
  };
}

export const loudnessCapability = {
  id: 'loudness',
  version: 1,
  inputs: ['pcm'],
  outputs: ['loudness'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('exact'),
  failureModes: ['no-ebur128-provider'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const provider = ctx.providers.audio;
    if (provider?.loudness) {
      const measured = await provider.loudness(ctx.source);
      return [makeRecord(ctx, { cap: loudnessCapability, confidence: 'exact', m: { ...measured } })];
    }
    const { channels } = await audioOf(ctx);
    const m = approximateLoudness(channels);
    return [
      makeRecord(ctx, {
        cap: loudnessCapability,
        confidence: 'estimated',
        m,
        warnings: ['loudness-approximated'],
      }),
    ];
  },
};
