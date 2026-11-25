// `silence`: energy-gated silence intervals. Exact and cheap.
import { db, rms } from './spectrum.mjs';
import { audioOf, round3 } from './audio-common.mjs';
import { makeRecord } from '../record.mjs';

/**
 * @param {Float32Array} samples
 * @param {number} sr
 * @param {{ thresholdDb?: number, minDuration?: number, frameMs?: number }} [opts]
 */
export function detectSilence(samples, sr, { thresholdDb = -60, minDuration = 0.3, frameMs = 20 } = {}) {
  const frameLen = Math.max(1, Math.round((frameMs / 1000) * sr));
  const frameSec = frameLen / sr;
  /** @type {{t0: number, t1: number}[]} */
  const segments = [];
  let start = -1;
  const frames = Math.ceil(samples.length / frameLen);
  for (let f = 0; f <= frames; f++) {
    const begin = f * frameLen;
    const end = Math.min(samples.length, begin + frameLen);
    const level = f < frames ? db(rms(samples.subarray(begin, end))) : -Infinity;
    const silent = f < frames && level < thresholdDb;
    if (silent && start < 0) start = f;
    if (!silent && start >= 0) {
      const t0 = start * frameSec;
      const t1 = (f * frameLen) / sr;
      if (t1 - t0 >= minDuration) segments.push({ t0: round3(t0), t1: round3(t1) });
      start = -1;
    }
  }
  const total = samples.length / sr;
  const silentSeconds = segments.reduce((s, x) => s + (x.t1 - x.t0), 0);
  return { segments, ratio: round3(total > 0 ? silentSeconds / total : 0), thresholdDb, total: round3(total) };
}

export const silenceCapability = {
  id: 'silence',
  version: 1,
  inputs: ['pcm'],
  outputs: ['silence'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('exact'),
  failureModes: ['noise-floor-above-threshold'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const { mono, sr } = await audioOf(ctx);
    const m = detectSilence(mono, sr, {
      thresholdDb: Number(ctx.params.thresholdDb ?? -60),
      minDuration: Number(ctx.params.minDuration ?? 0.3),
    });
    return [makeRecord(ctx, { cap: silenceCapability, confidence: 'exact', m })];
  },
};
