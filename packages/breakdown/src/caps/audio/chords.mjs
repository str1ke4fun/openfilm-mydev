// `chords`: chroma-template triad estimation over time. It is a named estimate
// over tonal material, not an analysis: no inversions, no tuning correction and
// no sevenths. Frames with no tonal energy are labelled `none`, never guessed.
import { audioOf, round3 } from './audio-common.mjs';
import { makeRecord } from '../record.mjs';
import { stft } from './spectrum.mjs';

const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const TRIADS = /** @type {const} */ ([['major', [0, 4, 7]], ['minor', [0, 3, 7]]]);
const FRAME_SIZE = 4096;
const HOP = 2048;
const SMOOTH = 5;
const SILENT_RMS = 1e-4;

/**
 * Fold a magnitude spectrum into 12 pitch classes between 65 and 2000 Hz.
 * @param {Float32Array} mag
 * @param {number} sr
 * @param {number} size
 */
export function chromaOf(mag, sr, size) {
  const chroma = new Float64Array(12);
  for (let b = 1; b < mag.length; b++) {
    const f = (b * sr) / size;
    if (f < 65 || f > 2000) continue;
    const midi = 69 + 12 * Math.log2(f / 440);
    const pc = ((Math.round(midi) % 12) + 12) % 12;
    chroma[pc] += mag[b];
  }
  return chroma;
}

/** @param {Float64Array} chroma */
function norm(chroma) {
  let sum = 0;
  for (const value of chroma) sum += value * value;
  return Math.sqrt(sum);
}

/**
 * Best triad for one chroma vector: cosine similarity against the 24 templates.
 * @param {Float64Array} chroma
 */
export function bestTriad(chroma) {
  const n = norm(chroma);
  if (n <= 0) return { root: null, quality: 'none', score: 0 };
  let best = { root: 0, quality: 'major', score: -1 };
  for (let root = 0; root < 12; root++) {
    for (const [quality, intervals] of TRIADS) {
      let dot = 0;
      for (const interval of intervals) dot += chroma[(root + interval) % 12];
      const score = dot / (Math.sqrt(intervals.length) * n);
      if (score > best.score) best = { root, quality, score };
    }
  }
  return { root: best.root, quality: best.quality, score: round3(best.score) };
}

/** @param {Float32Array} samples @param {number} start @param {number} size */
function rmsOf(samples, start, size) {
  let sum = 0;
  let count = 0;
  for (let i = start; i < Math.min(samples.length, start + size); i++) {
    sum += samples[i] * samples[i];
    count++;
  }
  return count ? Math.sqrt(sum / count) : 0;
}

/**
 * Majority label over a window, so one stray frame does not split a chord.
 * @param {{ root: number | null, quality: string }[]} labels
 * @param {number} index
 */
function smoothed(labels, index) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (let i = Math.max(0, index - Math.floor(SMOOTH / 2)); i <= Math.min(labels.length - 1, index + Math.floor(SMOOTH / 2)); i++) {
    const label = labels[i];
    const key = label.quality === 'none' ? 'none' : `${label.root}:${label.quality}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let winner = '';
  let best = -1;
  for (const [key, count] of counts) {
    if (count > best) {
      winner = key;
      best = count;
    }
  }
  if (winner === 'none') return { root: null, quality: 'none' };
  const [root, quality] = winner.split(':');
  return { root: Number(root), quality };
}

export const chordsCapability = {
  id: 'chords',
  version: 1,
  inputs: ['pcm'],
  outputs: ['chord-segments'],
  cost: /** @type {const} */ ('M'),
  confidenceCap: /** @type {const} */ ('estimated'),
  failureModes: ['no-tonal-content', 'tuning-drift'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const { mono, sr } = await audioOf(ctx);
    const { mag, hop, size } = stft(mono, { frameSize: FRAME_SIZE, hop: HOP });
    const frames = mag.map((m, index) => {
      if (rmsOf(mono, index * hop, size) < SILENT_RMS) return { root: null, quality: 'none', score: 0 };
      return bestTriad(chromaOf(m, sr, size));
    });

    /** @type {{ t0: number, t1: number, root: number | null, quality: string, score: number }[]} */
    const segments = [];
    for (let i = 0; i < frames.length; i++) {
      const label = smoothed(frames, i);
      const t0 = round3((i * hop) / sr);
      const t1 = round3(Math.min(ctx.source.duration, ((i + 1) * hop) / sr));
      const last = segments.at(-1);
      if (last && last.quality === label.quality && last.root === label.root) {
        last.t1 = t1;
        last.score = round3((last.score + frames[i].score) / 2);
        continue;
      }
      segments.push({ t0, t1, root: label.root, quality: label.quality, score: frames[i].score });
    }
    const lastSegment = segments.at(-1);
    if (lastSegment && ctx.source.duration > lastSegment.t1) lastSegment.t1 = round3(ctx.source.duration);

    const warning = segments.every((segment) => segment.quality === 'none') ? ['no-tonal-content'] : [];
    return [
      makeRecord(ctx, {
        cap: chordsCapability,
        confidence: 'estimated',
        m: {
          method: 'chroma-template',
          segments: segments.map((segment) => ({
            ...segment,
            ...(segment.root == null ? { root: null } : { root: NAMES[segment.root] }),
          })),
        },
        ...(warning.length ? { warnings: warning } : {}),
      }),
    ];
  },
};
