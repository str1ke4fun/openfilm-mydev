// `stereo`: width and inter-channel correlation. Exact for PCM input.
import { rms } from './spectrum.mjs';
import { audioOf, round3 } from './audio-common.mjs';
import { makeRecord } from '../record.mjs';

/**
 * @param {Float32Array[]} channels
 */
export function stereoMetrics(channels) {
  if (channels.length < 2) return { channels: channels.length || 1, width: 0, correlation: 1, phaseInverted: false };
  const l = channels[0];
  const r = channels[1];
  const n = Math.min(l.length, r.length);
  const mid = new Float32Array(n);
  const side = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    mid[i] = (l[i] + r[i]) / 2;
    side[i] = (l[i] - r[i]) / 2;
  }
  let sl = 0;
  let sr = 0;
  let slr = 0;
  for (let i = 0; i < n; i++) {
    sl += l[i] * l[i];
    sr += r[i] * r[i];
    slr += l[i] * r[i];
  }
  const denom = Math.sqrt(sl * sr) || 1;
  const correlation = slr / denom;
  const width = rms(mid) > 1e-9 ? rms(side) / rms(mid) : 0;
  return {
    channels: channels.length,
    width: round3(width),
    correlation: round3(correlation),
    phaseInverted: correlation < -0.2,
  };
}

export const stereoCapability = {
  id: 'stereo',
  version: 1,
  inputs: ['pcm'],
  outputs: ['stereo'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('exact'),
  failureModes: ['mono-source'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    // Ask for both channels explicitly: `audioOf` defaults to mono for cost, and
    // a mono decode always reports correlation 1 / width 0.
    const { channels } = await audioOf(ctx, { ch: 2 });
    const m = stereoMetrics(channels);
    return [makeRecord(ctx, { cap: stereoCapability, confidence: 'exact', m })];
  },
};
