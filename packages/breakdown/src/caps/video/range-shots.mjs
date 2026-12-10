// `range.shots`: which shot boundaries fall inside [t0, t1), and whether either
// cut lands in the middle of a shot. Reuses the `shots` record from the same run
// instead of decoding scenes twice.
import { makeRecord } from '../record.mjs';
import { rangeOf } from '../range-common.mjs';

const EPS = 0.001;

export const rangeShotsCapability = {
  id: 'range.shots',
  version: 1,
  inputs: ['shots'],
  outputs: ['range-shots'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('exact'),
  failureModes: ['shots-unavailable'],
  deps: ['shots'],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const { t0, t1 } = rangeOf(ctx);
    const records = /** @type {import('../../schema/evidence.mjs').EvidenceRecord[] | undefined} */ (
      ctx.derived.get('records:shots')
    );
    const shotsRecord = records?.find((record) => record.confidence !== 'unsupported');
    if (!shotsRecord || shotsRecord.confidence === 'unverified') {
      return [
        makeRecord(ctx, {
          cap: rangeShotsCapability,
          confidence: 'unsupported',
          m: { t0, t1, cuts: [], shots: [] },
          warnings: ['shots-unavailable'],
        }),
      ];
    }

    const duration = Number(ctx.source?.duration);
    const endOf = (end) => (Number.isFinite(duration) && duration > 0 ? Math.min(end, duration) : end);
    const allShots = /** @type {{ start: number, end: number }[]} */ (shotsRecord.m?.shots ?? [])
      .map((shot) => ({ ...shot, end: endOf(shot.end) }));
    const shots = allShots.filter((shot) => shot.end > t0 + EPS && shot.start < t1 - EPS);
    const cuts = /** @type {number[]} */ (shotsRecord.m?.times ?? []).filter((t) => t > t0 + EPS && t < t1 - EPS);
    const startsMidShot = allShots.some((shot) => shot.start < t0 - EPS && shot.end > t0 + EPS);
    const endsMidShot = allShots.some((shot) => shot.start < t1 - EPS && shot.end > t1 + EPS);
    /** @type {string[]} */
    const warnings = [];
    if (startsMidShot || endsMidShot) warnings.push('cuts-shot');

    return [
      makeRecord(ctx, {
        cap: rangeShotsCapability,
        confidence: shotsRecord.confidence === 'exact' ? 'exact' : 'estimated',
        m: {
          t0,
          t1,
          cuts,
          count: cuts.length,
          shots,
          startsMidShot,
          endsMidShot,
        },
        warnings,
      }),
    ];
  },
};
