// `onset`: spectral-flux onset times and density.
import { pickPeaks, spectralFlux, stft } from './spectrum.mjs';
import { audioOf, round3 } from './audio-common.mjs';
import { makeRecord } from '../record.mjs';

/**
 * @param {Float32Array} samples
 * @param {number} sr
 * @param {{ frameSize?: number, hop?: number }} [opts]
 */
export function onsetTimes(samples, sr, { frameSize = 1024, hop = 256 } = {}) {
  const { mag, hop: step } = stft(samples, { frameSize, hop });
  const env = spectralFlux(mag);
  const peaks = pickPeaks(env);
  // A flux peak marks the frame whose window the transient entered; the
  // transient itself sits near that window's centre. Reporting the window
  // start biased every onset earlier by up to one frame (~128 ms at 8 kHz).
  const times = peaks.map((i) => round3((i * step + frameSize / 2) / sr));
  const duration = samples.length / sr;
  return {
    times,
    count: times.length,
    densityPerMin: round3(duration > 0 ? times.length / (duration / 60) : 0),
    frameSec: round3(step / sr),
  };
}

export const onsetCapability = {
  id: 'onset',
  version: 1,
  inputs: ['pcm'],
  outputs: ['onsets'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('exact'),
  failureModes: ['no-audio-provider', 'smeared-transients'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    if (!ctx.providers.audio?.pcm) {
      return [
        makeRecord(ctx, {
          cap: onsetCapability,
          confidence: 'unsupported',
          m: { times: [], count: 0, densityPerMin: 0 },
          warnings: ['no-audio-provider'],
        }),
      ];
    }
    const { mono, sr } = await audioOf(ctx);
    const m = onsetTimes(mono, sr, {
      frameSize: Number(ctx.params.frameSize ?? 1024),
      hop: Number(ctx.params.hop ?? 256),
    });
    ctx.derived.set('audio.onsets', m);
    return [makeRecord(ctx, { cap: onsetCapability, confidence: 'exact', m })];
  },
};
