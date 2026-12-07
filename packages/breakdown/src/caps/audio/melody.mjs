// `melody`: YIN fundamental-frequency tracking. The output is an estimated
// contour, not notes: unvoiced frames are zero, and a mostly-unvoiced file says
// so instead of borrowing a neighbouring pitch.
import { audioOf, round3 } from './audio-common.mjs';
import { makeRecord } from '../record.mjs';

const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FRAME = 1024;
const HOP = 256;
const THRESHOLD = 0.15;
const MIN_RMS = 1e-4;

/**
 * YIN pitch for one frame. Returns 0 when the frame has no periodic structure.
 * @param {Float32Array} frame
 * @param {number} sr
 * @param {{ minF0?: number, maxF0?: number, threshold?: number }} [opts]
 */
export function yinFrame(frame, sr, { minF0 = 80, maxF0 = 1000, threshold = THRESHOLD } = {}) {
  const n = frame.length;
  const maxTau = Math.min(Math.floor(n / 2), Math.ceil(sr / minF0));
  const minTau = Math.max(2, Math.floor(sr / maxF0));
  if (maxTau <= minTau) return 0;
  /** @type {Float64Array} */
  const d = new Float64Array(maxTau + 1);
  for (let tau = 1; tau <= maxTau; tau++) {
    let sum = 0;
    for (let i = 0; i < n - tau; i++) {
      const delta = frame[i] - frame[i + tau];
      sum += delta * delta;
    }
    d[tau] = sum;
  }
  /** @type {Float64Array} */
  const cmnd = new Float64Array(maxTau + 1);
  cmnd[0] = 1;
  let running = 0;
  for (let tau = 1; tau <= maxTau; tau++) {
    running += d[tau];
    cmnd[tau] = running > 0 ? (d[tau] * tau) / running : 1;
  }
  let tau = minTau;
  while (tau <= maxTau) {
    if (cmnd[tau] < threshold) {
      while (tau + 1 <= maxTau && cmnd[tau + 1] < cmnd[tau]) tau++;
      const a = cmnd[tau - 1];
      const b = cmnd[tau];
      const c = cmnd[tau + 1] ?? b;
      const shift = (a - c) / (2 * (a - 2 * b + c) || 1);
      return sr / (tau + Math.max(-0.5, Math.min(0.5, shift)));
    }
    tau++;
  }
  return 0;
}

export const melodyCapability = {
  id: 'melody',
  version: 1,
  inputs: ['pcm'],
  outputs: ['pitch-contour'],
  cost: /** @type {const} */ ('M'),
  confidenceCap: /** @type {const} */ ('estimated'),
  failureModes: ['mostly-unvoiced', 'pitch-octave-error'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const { mono, sr } = await audioOf(ctx);
    /** @type {{ t: number, f0: number }[]} */
    const contour = [];
    for (let start = 0; start + FRAME <= mono.length; start += HOP) {
      let energy = 0;
      for (let i = start; i < start + FRAME; i++) energy += mono[i] * mono[i];
      const rms = Math.sqrt(energy / FRAME);
      const f0 = rms < MIN_RMS ? 0 : yinFrame(mono.subarray(start, start + FRAME), sr);
      contour.push({ t: round3(start / sr), f0: f0 > 0 ? Math.round(f0 * 10) / 10 : 0 });
    }

    const voiced = contour.filter((point) => point.f0 > 0);
    const voicedRatio = contour.length ? round3(voiced.length / contour.length) : 0;
    let median = null;
    let min = null;
    let max = null;
    let pitchClass = null;
    if (voiced.length) {
      const sorted = voiced.map((point) => point.f0).sort((a, b) => a - b);
      median = sorted[Math.floor(sorted.length / 2)];
      min = sorted[0];
      max = sorted[sorted.length - 1];
      const midi = 69 + 12 * Math.log2(median / 440);
      pitchClass = NAMES[((Math.round(midi) % 12) + 12) % 12];
    }

    const warning = voicedRatio < 0.2 ? ['mostly-unvoiced'] : [];
    return [
      makeRecord(ctx, {
        cap: melodyCapability,
        confidence: 'estimated',
        m: { method: 'yin', contour, voicedRatio, median, min, max, pitchClass },
        ...(warning.length ? { warnings: warning } : {}),
      }),
    ];
  },
};
