// `range.speech`: does [t0, t1) contain speech, and does either cut land inside
// a speech run? Needs a host-provided VAD; without one the record is
// `unsupported`, because silence is not the same as "not measured".
import { makeRecord } from '../record.mjs';
import { rangeOf, round3 } from '../range-common.mjs';

const EPS = 0.001;

export const rangeSpeechCapability = {
  id: 'range.speech',
  version: 1,
  inputs: ['pcm'],
  outputs: ['range-speech'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('estimated'),
  failureModes: ['model-missing'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const { t0, t1 } = rangeOf(ctx);
    const provider = ctx.providers.audio;
    if (!provider?.vad) {
      return [
        makeRecord(ctx, {
          cap: rangeSpeechCapability,
          confidence: 'unsupported',
          m: { t0, t1, segments: [], speechPct: 0 },
          warnings: ['vad-model-missing'],
        }),
      ];
    }

    const sr = Number(ctx.params.sr ?? 8000);
    const all = await provider.vad(ctx.source, { sr });
    const inside = all.filter((segment) => segment.t1 > t0 + EPS && segment.t0 < t1 - EPS);
    const speech = inside.reduce(
      (sum, segment) => sum + Math.max(0, Math.min(segment.t1, t1) - Math.max(segment.t0, t0)),
      0,
    );
    const startsMidSpeech = all.some((segment) => segment.t0 < t0 - EPS && segment.t1 > t0 + EPS);
    const endsMidSpeech = all.some((segment) => segment.t0 < t1 - EPS && segment.t1 > t1 + EPS);
    /** @type {string[]} */
    const warnings = [];
    if (startsMidSpeech) warnings.push('starts-mid-speech');
    if (endsMidSpeech) warnings.push('ends-mid-speech');

    return [
      makeRecord(ctx, {
        cap: rangeSpeechCapability,
        confidence: 'estimated',
        m: {
          t0,
          t1,
          segments: inside,
          speechPct: round3(t1 > t0 ? speech / (t1 - t0) : 0),
          startsMidSpeech,
          endsMidSpeech,
        },
        warnings,
      }),
    ];
  },
};
