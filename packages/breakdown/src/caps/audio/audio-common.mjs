// Shared helpers for audio capabilities: fetch PCM plus the provider's real
// sample rate, and merge frame-level labels into time runs.
import { mono } from './spectrum.mjs';

/**
 * Fetch PCM and return the rate the samples are actually at.
 *
 * The container rate from `probe()` is not that rate: ffmpeg resamples to the
 * `sr` we request. Using the container rate here made every time axis six times
 * too short on a 48 kHz source decoded at 8 kHz (silence durations, onset times,
 * music runs, BPM). The provider contract is: `pcm` returns channels sampled at
 * `opts.sr`.
 * @param {import('../../providers/types.mjs').CapabilityContext} ctx
 * @param {object} [opts]
 */
export async function audioOf(ctx, opts = {}) {
  const sr = Number(ctx.params.sr ?? 8000);
  const channels = await ctx.pcm({ sr, ...opts });
  return { channels, sr, mono: mono(channels) };
}

/**
 * Merge frame labels into runs. `labels[t]` is 0/1; runs are [startFrame, endFrame).
 * @param {ArrayLike<number>} labels
 * @param {number} hopSeconds
 */
export function runsOf(labels, hopSeconds) {
  /** @type {{t0: number, t1: number, value: number}[]} */
  const runs = [];
  let start = -1;
  let value = 0;
  for (let i = 0; i < labels.length; i++) {
    const v = labels[i] ? 1 : 0;
    if (start < 0) {
      start = i;
      value = v;
      continue;
    }
    if (v !== value) {
      runs.push({ t0: round3(start * hopSeconds), t1: round3(i * hopSeconds), value });
      start = i;
      value = v;
    }
  }
  if (start >= 0) runs.push({ t0: round3(start * hopSeconds), t1: round3(labels.length * hopSeconds), value });
  return runs;
}

/** @param {number} x */
export const round3 = (x) => Math.round(x * 1000) / 1000;
