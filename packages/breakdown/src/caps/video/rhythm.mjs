// `rhythm`: cuts per minute and shot-duration spread. A projection of `shots`;
// it adds no new measurement and therefore inherits `exact` only when shots did.
import { makeRecord } from '../record.mjs';

const R2 = (x) => Math.round(x * 100) / 100;
const R3 = (x) => Math.round(x * 1000) / 1000;

export const rhythmCapability = {
  id: 'rhythm',
  version: 1,
  inputs: ['frame'],
  outputs: ['rhythm'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('exact'),
  failureModes: ['too-few-shots', 'missing-shots'],
  deps: ['shots'],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const raw = ctx.derived.get('video.shots');
    const shots = Array.isArray(raw)
      ? raw.filter((shot) => Number.isFinite(shot?.start) && Number.isFinite(shot?.end) && shot.end > shot.start)
      : null;
    if (!shots || shots.length === 0) {
      return [
        makeRecord(ctx, {
          cap: rhythmCapability,
          target: { type: 'file' },
          confidence: 'unverified',
          warnings: ['missing-shots'],
        }),
      ];
    }

    const durations = shots.map((shot) => shot.end - shot.start).sort((a, b) => a - b);
    const total = shots[shots.length - 1].end - shots[0].start;
    const cuts = Math.max(0, shots.length - 1);
    const middle = Math.floor(durations.length / 2);
    const median =
      durations.length % 2 === 0 ? (durations[middle - 1] + durations[middle]) / 2 : durations[middle];
    /** @type {string[]} */
    const warnings = [];
    if (shots.length < 2) warnings.push('too-few-shots');

    return [
      makeRecord(ctx, {
        cap: rhythmCapability,
        target: { type: 'file' },
        confidence: 'exact',
        m: {
          shotCount: shots.length,
          cutsPerMinute: total > 0 ? R2((cuts / total) * 60) : 0,
          medianShotSeconds: R3(median),
          shortestShotSeconds: R3(durations[0]),
          longestShotSeconds: R3(durations[durations.length - 1]),
        },
        warnings,
      }),
    ];
  },
};
