// `range.loudness`: integrated loudness and true peak of [t0, t1) only.
// Exact when the host exposes a range-aware loudness measurement; otherwise an
// RMS approximation of the decoded range, marked `estimated`.
import { approximateLoudness } from './loudness.mjs';
import { makeRecord } from '../record.mjs';
import { rangeOf } from '../range-common.mjs';

export const rangeLoudnessCapability = {
  id: 'range.loudness',
  version: 1,
  inputs: ['pcm'],
  outputs: ['range-loudness'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('estimated'),
  failureModes: ['no-audio-provider', 'range-loudness-unsupported'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const { t0, t1 } = rangeOf(ctx);
    const provider = ctx.providers.audio;
    if (!provider) {
      return [
        makeRecord(ctx, {
          cap: rangeLoudnessCapability,
          confidence: 'unsupported',
          m: { t0, t1 },
          warnings: ['audio-provider-missing'],
        }),
      ];
    }

    if (provider.loudnessRange) {
      const measured = await provider.loudnessRange(ctx.source, { start: t0, end: t1 });
      return [
        makeRecord(ctx, {
          cap: rangeLoudnessCapability,
          confidence: 'exact',
          m: { t0, t1, duration: t1 - t0, ...measured },
        }),
      ];
    }

    if (!provider.pcm) {
      return [
        makeRecord(ctx, {
          cap: rangeLoudnessCapability,
          confidence: 'unsupported',
          m: { t0, t1 },
          warnings: ['range-loudness-unsupported'],
        }),
      ];
    }

    const sr = Number(ctx.params.sr ?? 8000);
    const channels = await ctx.pcm({ sr, start: t0, end: t1, ch: Number(ctx.params.ch ?? 1) });
    const m = approximateLoudness(channels);
    return [
      makeRecord(ctx, {
        cap: rangeLoudnessCapability,
        confidence: 'estimated',
        m: { t0, t1, duration: t1 - t0, ...m },
        warnings: ['loudness-approximated'],
      }),
    ];
  },
};
