// `composition`: the frame's shape and how tightly the subject is held.
// Letterbox bars are measured from the picture itself; shot scale needs a face
// box from the host, and without one it is omitted rather than guessed.
import { makeRecord } from '../record.mjs';

const FRAMES_PER_SHOT = 3;
const ANALYSIS_WIDTH = 320;
const DARK = 0.12;
const FLAT = 0.01;
const MAX_BAR = 0.25;
const MIN_BAR = 0.015;

const R2 = (x) => Math.round(x * 100) / 100;
const R3 = (x) => Math.round(x * 1000) / 1000;

/**
 * @param {number[]} values
 */
function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Mean and variance of a row or a column, in 0..1 luma.
 * @param {import('../../providers/types.mjs').Frame} frame
 * @param {'row'|'col'} axis
 * @param {number} index
 */
function lineStats(frame, axis, index) {
  const n = axis === 'row' ? frame.w : frame.h;
  let sum = 0;
  let sum2 = 0;
  for (let i = 0; i < n; i++) {
    const x = axis === 'row' ? i : index;
    const y = axis === 'row' ? index : i;
    const p = (y * frame.w + x) * 3;
    const luma = (0.299 * frame.rgb[p] + 0.587 * frame.rgb[p + 1] + 0.114 * frame.rgb[p + 2]) / 255;
    sum += luma;
    sum2 += luma * luma;
  }
  const mean = sum / n;
  return { mean, variance: sum2 / n - mean * mean };
}

/**
 * Length of the dark, flat band from one edge, as a fraction of the dimension.
 * @param {import('../../providers/types.mjs').Frame} frame
 * @param {'row'|'col'} axis
 * @param {'start'|'end'} edge
 */
function barLength(frame, axis, edge) {
  const count = axis === 'row' ? frame.h : frame.w;
  const limit = Math.floor(count * MAX_BAR);
  let length = 0;
  for (let i = 0; i < limit; i++) {
    const index = edge === 'start' ? i : count - 1 - i;
    const stats = lineStats(frame, axis, index);
    if (stats.mean >= DARK || stats.variance >= FLAT) break;
    length++;
  }
  return length / count;
}

/**
 * Bars from all sampled frames, medianed across them.
 * @param {import('../../providers/types.mjs').Frame[]} frames
 */
function letterboxOf(frames) {
  const usable = frames.filter((frame) => frame.w > 8 && frame.h > 8);
  if (!usable.length) return { top: 0, bottom: 0, left: 0, right: 0 };
  const parts = usable.map((frame) => ({
    top: barLength(frame, 'row', 'start'),
    bottom: barLength(frame, 'row', 'end'),
    left: barLength(frame, 'col', 'start'),
    right: barLength(frame, 'col', 'end'),
  }));
  /** @param {'top'|'bottom'|'left'|'right'} key */
  const value = (key) => {
    const v = median(parts.map((part) => part[key]));
    return v >= MIN_BAR ? R3(v) : 0;
  };
  let top = value('top');
  let bottom = value('bottom');
  let left = value('left');
  let right = value('right');
  // A fully black picture would otherwise look like a giant letterbox.
  if (top + bottom > 0.5) top = bottom = 0;
  if (left + right > 0.5) left = right = 0;
  return { top, bottom, left, right };
}

/**
 * @param {number} height
 */
function shotScaleOf(height) {
  if (height > 0.5) return 'ecu';
  if (height > 0.3) return 'cu';
  if (height > 0.18) return 'mcu';
  if (height > 0.08) return 'ms';
  if (height > 0.02) return 'fs';
  return 'ls';
}

/**
 * @param {import('../../providers/types.mjs').CapabilityContext} ctx
 * @param {{ start:number, end:number }} shot
 */
async function facesForShot(ctx, shot) {
  const faces = ctx.providers.frame?.faces;
  if (!faces) return null;
  try {
    const found = await faces(ctx.source, { start: shot.start, end: shot.end, max: 32 });
    return Array.isArray(found) ? found : [];
  } catch {
    return [];
  }
}

export const compositionCapability = {
  id: 'composition',
  version: 1,
  inputs: ['frame'],
  outputs: ['composition'],
  cost: /** @type {const} */ ('M'),
  confidenceCap: /** @type {const} */ ('hypothesis'),
  failureModes: ['no-frame-provider', 'missing-shots', 'no-face-provider', 'no-faces', 'no-frames'],
  deps: ['shots'],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    if (!ctx.providers.frame?.frames) {
      return [
        makeRecord(ctx, {
          cap: compositionCapability,
          confidence: 'unsupported',
          m: { shots: [], count: 0 },
          warnings: ['no-frame-provider'],
        }),
      ];
    }
    const shots = ctx.derived.get('video.shots');
    if (!Array.isArray(shots)) {
      return [
        makeRecord(ctx, {
          cap: compositionCapability,
          confidence: 'unverified',
          warnings: ['missing-shots'],
        }),
      ];
    }

    /** @type {import('../../schema/evidence.mjs').EvidenceRecord[]} */
    const records = [];
    for (const raw of shots) {
      const shot = /** @type {{ index:number, start:number, end:number, duration:number }} */ (raw);
      const target = { type: /** @type {const} */ ('shot'), shot: shot.index, t0: shot.start, t1: shot.end };
      /** @type {import('../../providers/types.mjs').Frame[]} */
      let frames = [];
      try {
        frames = await ctx.sampleFrames({
          start: shot.start,
          end: shot.end,
          fps: 2,
          max: FRAMES_PER_SHOT,
          width: ANALYSIS_WIDTH,
        });
      } catch {
        frames = [];
      }
      if (!frames.length) {
        records.push(
          makeRecord(ctx, {
            cap: compositionCapability,
            confidence: 'unverified',
            target,
            key: `s${shot.index}`,
            warnings: ['no-frames'],
          }),
        );
        continue;
      }
      const letterbox = letterboxOf(frames);
      const faces = await facesForShot(ctx, shot);
      /** @type {Record<string, unknown>} */
      const m = { letterbox, frames: frames.length };
      /** @type {Record<string, unknown>} */
      const l = {};
      /** @type {string[]} */
      const warnings = [];
      if (faces === null) {
        // SPEC-017 §4: the scale is a semantic dimension. Without a face
        // provider it is unsupported, not an empty value that reads as measured.
        l.shotScale = 'unsupported';
        warnings.push('no-face-provider');
      } else if (faces.length === 0) {
        warnings.push('no-faces');
      } else {
        const boxes = faces
          .map((face) => face?.box)
          .filter((box) => Array.isArray(box) && box.length === 4 && box.every((v) => Number.isFinite(v)));
        if (boxes.length) {
          const subjectBox = [0, 1, 2, 3].map((i) => R3(median(boxes.map((box) => box[i]))));
          const height = subjectBox[3];
          m.subjectBox = subjectBox;
          m.faceAreaRatio = R3(median(boxes.map((box) => box[2] * box[3])));
          l.shotScale = shotScaleOf(height);
        } else {
          warnings.push('no-faces');
        }
      }
      records.push(
        makeRecord(ctx, {
          cap: compositionCapability,
          confidence: 'hypothesis',
          target,
          key: `s${shot.index}`,
          m,
          l,
          warnings,
        }),
      );
    }
    return records;
  },
};
