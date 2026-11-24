// `energy_curve`: short-term RMS envelope at a fixed window, for pacing readouts.
import { db, rms } from './spectrum.mjs';
import { audioOf, round3 } from './audio-common.mjs';
import { makeRecord } from '../record.mjs';

/**
 * @param {Float32Array} samples
 * @param {number} sr
 * @param {number} windowSec
 */
export function energyCurve(samples, sr, windowSec = 0.25) {
  const win = Math.max(1, Math.round(windowSec * sr));
  /** @type {{t: number, dbfs: number}[]} */
  const points = [];
  for (let start = 0; start < samples.length; start += win) {
    const level = db(rms(samples.subarray(start, Math.min(samples.length, start + win))));
    points.push({ t: round3(start / sr), dbfs: Number.isFinite(level) ? round3(level) : -120 });
  }
  const vals = points.map((p) => p.dbfs);
  return {
    windowSec,
    points,
    peakDb: vals.length ? Math.max(...vals) : -120,
    meanDb: vals.length ? round3(vals.reduce((s, v) => s + v, 0) / vals.length) : -120,
    dynamicRangeDb: vals.length ? round3(Math.max(...vals) - Math.min(...vals)) : 0,
  };
}

export const energyCurveCapability = {
  id: 'energy_curve',
  version: 1,
  inputs: ['pcm'],
  outputs: ['energy-curve'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('exact'),
  failureModes: ['too-short-audio'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const { mono, sr } = await audioOf(ctx);
    const m = energyCurve(mono, sr, Number(ctx.params.windowSec ?? 0.25));
    return [makeRecord(ctx, { cap: energyCurveCapability, confidence: 'exact', m })];
  },
};
