// `motion`: how the camera (or the whole picture) moves inside each shot.
// Sparse optical flow between sampled frames gives one similarity transform per
// pair; the median of those transforms is the shot's motion. When tracking
// fails the shot is reported as unverified, never as a static one.
import { makeRecord } from '../record.mjs';
import { toGray, resizeBox } from '../../vision/gray.mjs';
import { cornerPoints, ransacSimilarity, trackLK } from '../../vision/flow.mjs';

const SAMPLE_MAX = 24;
const SAMPLE_FPS = 8;
const ANALYSIS_WIDTH = 480;
const MIN_POINTS = 8;
const MIN_TRACKED = 6;
const ZOOM_THRESHOLD = 2;
const PAN_THRESHOLD = 8;
const HANDHELD_INLIER = 0.5;
const HANDHELD_RESIDUAL = 2;
const LOST_INLIER = 0.2;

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
 * @param {import('../../providers/types.mjs').Frame} frame
 */
function grayOf(frame) {
  const gray = toGray(frame);
  if (frame.w <= ANALYSIS_WIDTH) return { gray, w: frame.w, h: frame.h };
  const w = ANALYSIS_WIDTH;
  const h = Math.max(2, Math.round((frame.h * w) / frame.w));
  return { gray: resizeBox(gray, frame.w, frame.h, w, h), w, h };
}

/**
 * One transform per adjacent frame pair.
 * @param {import('../../providers/types.mjs').Frame[]} frames
 * @param {{ index:number, start:number, end:number, duration:number }} shot
 */
function measureShot(frames, shot) {
  /** @type {{ t:number, dt:number, scale:number, rotation:number, vx:number, vy:number, inlierRatio:number, residualPx:number }[]} */
  const pairs = [];
  let analysisWidth = 0;
  for (let i = 1; i < frames.length; i++) {
    const a = frames[i - 1];
    const b = frames[i];
    if (a.w !== b.w || a.h !== b.h) continue;
    const dt = b.t - a.t;
    if (!(dt > 0)) continue;
    const ga = grayOf(a);
    const gb = grayOf(b);
    analysisWidth = ga.w;
    const points = cornerPoints(ga.gray, ga.w, ga.h);
    if (points.length < MIN_POINTS) continue;
    const tracks = trackLK(ga.gray, gb.gray, ga.w, ga.h, points);
    const src = [];
    const dst = [];
    tracks.forEach((track, index) => {
      if (!track.ok) return;
      src.push(points[index]);
      dst.push({ x: track.x, y: track.y });
    });
    if (src.length < MIN_TRACKED) continue;
    const model = ransacSimilarity(src, dst);
    if (!model) continue;
    // The picture centre moves with pan/tilt but stays put under a zoom about
    // the centre; measuring the centre removes zoom-induced translation.
    const cx = ga.w / 2;
    const cy = ga.h / 2;
    const cos = Math.cos(model.rotation) * model.scale;
    const sin = Math.sin(model.rotation) * model.scale;
    const mx = cos * cx - sin * cy + model.tx;
    const my = sin * cx + cos * cy + model.ty;
    pairs.push({
      t: R3((a.t + b.t) / 2),
      dt: R3(dt),
      scale: Math.round(model.scale * 10000) / 10000,
      rotation: R3(model.rotation),
      vx: R2((mx - cx) / dt),
      vy: R2((my - cy) / dt),
      inlierRatio: R2(model.inlierRatio),
      residualPx: R2(model.residualPx),
    });
  }
  const zoomPerSec = median(pairs.map((pair) => ((pair.scale - 1) / pair.dt) * 100));
  const rotationDegPerSec = median(pairs.map((pair) => (pair.rotation / pair.dt) * (180 / Math.PI)));
  const vx = median(pairs.map((pair) => pair.vx));
  const vy = median(pairs.map((pair) => pair.vy));
  const panPxPerSec = Math.hypot(vx, vy);
  const inlierRatio = median(pairs.map((pair) => pair.inlierRatio));
  const residualPx = median(pairs.map((pair) => pair.residualPx));
  return {
    shot,
    analysisWidth,
    pairs,
    zoomPerSec: R2(zoomPerSec),
    rotationDegPerSec: R2(rotationDegPerSec),
    panPxPerSec: R2(panPxPerSec),
    panDirDeg: pairs.length ? R2((Math.atan2(vy, vx) * 180) / Math.PI) : 0,
    inlierRatio: R2(inlierRatio),
    residualPx: R2(residualPx),
    intensity: R2(Math.min(1, Math.abs(zoomPerSec) / 4 + panPxPerSec / 40 + Math.abs(rotationDegPerSec) / 4)),
  };
}

/**
 * @param {ReturnType<typeof measureShot>} measured
 */
function movementOf(measured) {
  if (measured.inlierRatio < HANDHELD_INLIER || measured.residualPx > HANDHELD_RESIDUAL) return 'handheld';
  if (measured.zoomPerSec > ZOOM_THRESHOLD) return 'push-in';
  if (measured.zoomPerSec < -ZOOM_THRESHOLD) return 'pull-out';
  if (measured.panPxPerSec > PAN_THRESHOLD) {
    return Math.abs(measured.vy) > Math.abs(measured.vx) * 2 ? 'tilt' : 'pan';
  }
  return 'static';
}

/**
 * @param {import('../../providers/types.mjs').CapabilityContext} ctx
 * @param {{ index:number, start:number, end:number, duration:number }} shot
 */
async function framesForShot(ctx, shot) {
  const sampleFps = Math.max(0.5, Number(ctx.params.sampleFps) || SAMPLE_FPS);
  const sampleMax = Math.max(2, Math.floor(Number(ctx.params.sampleMax) || SAMPLE_MAX));
  const fps = Math.min(sampleFps, Math.max(0.5, sampleMax / Math.max(0.5, shot.duration)));
  return ctx.sampleFrames({
    start: shot.start,
    end: shot.end,
    fps,
    max: sampleMax,
    width: ANALYSIS_WIDTH,
  });
}

export const motionCapability = {
  id: 'motion',
  version: 1,
  inputs: ['frame'],
  outputs: ['motion'],
  cost: /** @type {const} */ ('M'),
  confidenceCap: /** @type {const} */ ('estimated'),
  failureModes: ['no-frame-provider', 'missing-shots', 'tracking-lost'],
  deps: ['shots'],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    if (!ctx.providers.frame?.frames) {
      return [
        makeRecord(ctx, {
          cap: motionCapability,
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
          cap: motionCapability,
          confidence: 'unverified',
          warnings: ['missing-shots'],
        }),
      ];
    }

    /** @type {Record<string, unknown>[]} */
    const series = [];
    /** @type {import('../../schema/evidence.mjs').EvidenceRecord[]} */
    const records = [];

    for (const raw of shots) {
      const shot = /** @type {{ index:number, start:number, end:number, duration:number }} */ (raw);
      /** @type {import('../../providers/types.mjs').Frame[]} */
      let frames = [];
      try {
        frames = await framesForShot(ctx, shot);
      } catch {
        frames = [];
      }
      const measured = frames.length >= 2 ? measureShot(frames, shot) : null;
      const target = { type: /** @type {const} */ ('shot'), shot: shot.index, t0: shot.start, t1: shot.end };
      if (!measured || measured.pairs.length === 0 || measured.inlierRatio < LOST_INLIER) {
        series.push({
          index: shot.index,
          t0: shot.start,
          t1: shot.end,
          frames: frames.length,
          analysisWidth: 0,
          pairs: [],
          tracked: false,
        });
        records.push(
          makeRecord(ctx, {
            cap: motionCapability,
            confidence: 'unverified',
            target,
            key: `s${shot.index}`,
            m: { frames: frames.length, pairs: measured?.pairs.length ?? 0 },
            warnings: ['tracking-lost'],
          }),
        );
        continue;
      }
      const movement = movementOf(measured);
      series.push({
        index: shot.index,
        t0: shot.start,
        t1: shot.end,
        frames: frames.length,
        analysisWidth: measured.analysisWidth,
        pairs: measured.pairs,
        tracked: true,
      });
      records.push(
        makeRecord(ctx, {
          cap: motionCapability,
          confidence: 'estimated',
          target,
          key: `s${shot.index}`,
          m: {
            frames: frames.length,
            pairs: measured.pairs.length,
            analysisWidth: measured.analysisWidth,
            inlierRatio: measured.inlierRatio,
            residualPx: measured.residualPx,
            intensity: measured.intensity,
          },
          md: {
            model: 'similarity',
            zoomPerSec: measured.zoomPerSec,
            panPxPerSec: measured.panPxPerSec,
            panDirDeg: measured.panDirDeg,
            rotationDegPerSec: measured.rotationDegPerSec,
          },
          l: { movement, handheld: movement === 'handheld' },
        }),
      );
    }

    ctx.derived.set('video.motion.series', series);
    return records;
  },
};
