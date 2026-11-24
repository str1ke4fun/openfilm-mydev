// `overlap`: how much music coincides with speech. Depends on music_activity and
// the (possibly unsupported) vad record; no new measurement of its own.
import { round3 } from './audio-common.mjs';
import { makeRecord } from '../record.mjs';

/**
 * Intersect two interval lists.
 * @param {{t0: number, t1: number}[]} a
 * @param {{t0: number, t1: number}[]} b
 */
export function intersect(a, b) {
  /** @type {{t0: number, t1: number}[]} */
  const out = [];
  for (const x of a) {
    for (const y of b) {
      const t0 = Math.max(x.t0, y.t0);
      const t1 = Math.min(x.t1, y.t1);
      if (t1 > t0) out.push({ t0: round3(t0), t1: round3(t1) });
    }
  }
  return out.sort((p, q) => p.t0 - q.t0);
}

export const overlapCapability = {
  id: 'overlap',
  version: 1,
  inputs: ['music-runs', 'speech-runs'],
  outputs: ['overlap'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('estimated'),
  failureModes: ['no-vad', 'label-boundary-error'],
  deps: ['music_activity', 'vad'],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const runs = /** @type {{t0: number, t1: number, value: number}[]} */ (ctx.derived.get('audio.musicRuns') ?? []);
    const speech = /** @type {{t0: number, t1: number}[]} */ (ctx.derived.get('audio.vadSegments') ?? []);
    const music = runs.filter((r) => r.value === 1).map((r) => ({ t0: r.t0, t1: r.t1 }));
    const overlaps = speech.length ? intersect(music, speech) : [];
    const musicSeconds = music.reduce((s, r) => s + (r.t1 - r.t0), 0);
    const overlapSeconds = overlaps.reduce((s, r) => s + (r.t1 - r.t0), 0);
    const ratio = musicSeconds > 0 ? overlapSeconds / musicSeconds : 0;
    return [
      makeRecord(ctx, {
        cap: overlapCapability,
        confidence: speech.length ? 'estimated' : 'unverified',
        m: { overlaps, ratio: round3(ratio), musicSeconds: round3(musicSeconds) },
        warnings: speech.length ? undefined : ['no-vad'],
      }),
    ];
  },
};
