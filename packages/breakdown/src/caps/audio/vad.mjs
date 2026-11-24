// `vad`: voice activity. The model is not shipped in the package; a host injects
// `provider.vad`. Without it the record is `unsupported`, never an error.
import { audioOf, round3 } from './audio-common.mjs';
import { makeRecord } from '../record.mjs';

export const vadCapability = {
  id: 'vad',
  version: 1,
  inputs: ['pcm'],
  outputs: ['speech-runs'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('estimated'),
  failureModes: ['model-missing', 'overlap-music'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const provider = ctx.providers.audio;
    if (!provider?.vad) {
      ctx.derived.set('audio.vadSegments', []);
      return [
        makeRecord(ctx, {
          cap: vadCapability,
          confidence: 'unsupported',
          m: { segments: [], ratio: 0 },
          warnings: ['vad-model-missing'],
        }),
      ];
    }
    const { sr } = await audioOf(ctx);
    const segments = await provider.vad(ctx.source, { sr });
    const speech = segments.reduce((s, x) => s + Math.max(0, x.t1 - x.t0), 0);
    const ratio = ctx.source.duration > 0 ? speech / ctx.source.duration : 0;
    ctx.derived.set('audio.vadSegments', segments);
    return [makeRecord(ctx, { cap: vadCapability, confidence: 'estimated', m: { segments, ratio: round3(ratio) } })];
  },
};
