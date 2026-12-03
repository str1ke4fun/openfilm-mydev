// `tempo`: autocorrelation of the onset envelope. Reports octave ambiguity.
import { spectralFlux, stft } from './spectrum.mjs';
import { audioOf, round3 } from './audio-common.mjs';
import { makeRecord } from '../record.mjs';

/**
 * @param {Float32Array} env
 * @param {{ sr: number, hop: number, minBpm?: number, maxBpm?: number }} opts
 */
export function estimateTempo(env, { sr, hop, minBpm = 40, maxBpm = 220 }) {
  const n = env.length;
  if (n < 8) return { bpm: null, candidates: [], ambiguous: true, reason: 'too-short' };
  let mean = 0;
  for (const v of env) mean += v;
  mean /= n;
  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) x[i] = env[i] - mean;
  // Lag rounding must not widen the BPM range: a floor on the shortest lag
  // reports values above `maxBpm` at coarse hops (e.g. 254 BPM on a 5 min file).
  const minLag = Math.max(1, Math.ceil((60 * sr) / (maxBpm * hop)));
  const maxLag = Math.min(n - 2, Math.floor((60 * sr) / (minBpm * hop)));
  if (maxLag <= minLag) return { bpm: null, candidates: [], ambiguous: true, reason: 'out-of-range' };

  /** @type {{lag: number, score: number}[]} */
  const scores = [];
  for (let lag = minLag; lag <= maxLag; lag++) {
    let dot = 0;
    let e1 = 0;
    let e2 = 0;
    for (let i = 0; i + lag < n; i++) {
      dot += x[i] * x[i + lag];
      e1 += x[i] * x[i];
      e2 += x[i + lag] * x[i + lag];
    }
    const denom = Math.sqrt(e1 * e2) || 1;
    scores.push({ lag, score: dot / denom });
  }
  // Prefer the shortest strong periodicity over a stronger multiple: a beat
  // envelope repeats at 2x/3x the beat lag, and picking the largest score alone
  // reports half or a third of the true tempo.
  const top = Math.max(...scores.map((s) => s.score));
  const byScore = [...scores].sort((a, b) => b.score - a.score);
  const candidates = byScore.slice(0, 3).map((s) => ({ bpm: round3((60 * sr) / (hop * s.lag)), score: round3(s.score) }));
  /** @type {{lag: number, score: number}[]} */
  const peaks = [];
  for (let i = 0; i < scores.length; i++) {
    const prev = scores[i - 1]?.score ?? -Infinity;
    const next = scores[i + 1]?.score ?? -Infinity;
    if (scores[i].score >= prev && scores[i].score > next) peaks.push(scores[i]);
  }
  // Silence and steady tones have a flat onset envelope: the normalized
  // autocorrelation is ~0 everywhere, and the old fallback picked the shortest
  // lag, i.e. exactly `maxBpm`. Report "no pulse" instead of a boundary value.
  const strong = peaks.filter((p) => p.score > 0.1);
  if (!strong.length) {
    return { bpm: null, candidates, ambiguous: true, reason: 'no-pulse', score: round3(top) };
  }
  const chosen = strong.find((p) => p.score >= 0.85 * top) ?? strong.reduce((a, b) => (b.score > a.score ? b : a));
  const bpm = round3((60 * sr) / (hop * chosen.lag));
  const ambiguous = byScore[1] != null && byScore[1].score > 0.9 * byScore[0].score && byScore[1].lag !== chosen.lag;
  return {
    bpm,
    candidates,
    ambiguous,
    lag: chosen.lag,
    score: round3(chosen.score),
    confidence: round3(chosen.score / (top || 1)),
  };
}

export const tempoCapability = {
  id: 'tempo',
  version: 2,
  inputs: ['pcm'],
  outputs: ['tempo'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('estimated'),
  failureModes: ['no-audio-provider', 'octave-ambiguity', 'no-pulse'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    if (!ctx.providers.audio?.pcm) {
      return [
        makeRecord(ctx, {
          cap: tempoCapability,
          confidence: 'unsupported',
          m: { bpm: null, candidates: [], ambiguous: true, reason: 'no-audio-provider' },
          warnings: ['no-audio-provider'],
        }),
      ];
    }
    const { mono, sr } = await audioOf(ctx);
    // A finer hop than the onset detector keeps BPM quantization under ~1 BPM.
    const { mag, hop } = stft(mono, { frameSize: Number(ctx.params.frameSize ?? 1024), hop: Number(ctx.params.hop ?? 128) });
    const env = spectralFlux(mag);
    const m = estimateTempo(env, { sr, hop, minBpm: Number(ctx.params.minBpm ?? 40), maxBpm: Number(ctx.params.maxBpm ?? 220) });
    // Same-pass consumers (beatGrid) read this; records stay unchanged.
    ctx.derived.set('audio.tempo', m);
    return [
      makeRecord(ctx, {
        cap: tempoCapability,
        confidence: 'estimated',
        m,
        warnings: m.reason === 'no-pulse' ? ['no-pulse'] : m.ambiguous ? ['tempo-ambiguous'] : undefined,
      }),
    ];
  },
};
