// `transitions`: what happens at each cut. Fitting is attempted in a fixed
// order (fade, flash, dissolve, wipe, jump, cut); a poor fit never becomes a
// confident label. When shots could not be measured, this cap stays unverified.
import { makeRecord } from '../record.mjs';
import {
  R2,
  R3,
  blockDiff,
  frameDiff,
  histogram,
  histogramDistance,
  linearBlendResidual,
  lumaOf,
  wipeProgress,
} from './common.mjs';

const WINDOW = 0.8;
const SAMPLE_FPS = 12.5;
const SAMPLE_MAX = 20;
const INTERMEDIATE = 0.005;

/** @typedef {{t0:number,t1:number,kind:string,duration:number,confidence:number,params?:Record<string,unknown>,ambiguous?:boolean,state?:string}} Event */

/**
 * Frames around one cut.
 * @param {import('../../providers/types.mjs').CapabilityContext} ctx
 * @param {number} t
 * @param {number} duration
 */
async function windowAt(ctx, t, duration) {
  const start = Math.max(0, t - WINDOW);
  const end = duration > 0 ? Math.min(duration, t + WINDOW) : t + WINDOW;
  return ctx.sampleFrames({ start, end, fps: SAMPLE_FPS, max: SAMPLE_MAX, width: 320 });
}

/**
 * One event at `t` from the frames around it.
 * @param {import('../../providers/types.mjs').Frame[]} frames
 * @param {number} t
 * @returns {Event}
 */
function classify(frames, t) {
  if (frames.length < 4) {
    // Too few samples to compare models: abstain at the boundary layer.
    return { t0: t, t1: t, kind: 'unknown', duration: 0, confidence: 0, ambiguous: true, state: 'hypothesis' };
  }
  const first = frames[0];
  const last = frames[frames.length - 1];
  const lumas = frames.map((frame) => lumaOf(frame));
  const anchorLuma = (lumas[0] + lumas[lumas.length - 1]) / 2;
  const minLuma = Math.min(...lumas);
  const maxLuma = Math.max(...lumas);
  const minAt = lumas.indexOf(minLuma);
  const maxAt = lumas.indexOf(maxLuma);
  const middle = (index) => index > 0 && index < lumas.length - 1;

  // Frames that are neither the A anchor nor the B anchor.
  const between = frames
    .map((frame, index) => ({ frame, index }))
    .filter(({ frame, index }) => index > 0 && index < frames.length - 1)
    .filter(({ frame }) => blockDiff(first, frame) > INTERMEDIATE && blockDiff(last, frame) > INTERMEDIATE);
  const indexes = between.map((entry) => entry.index);

  // 1. fade: the picture reaches black (or white) and comes back, without a
  //    hard scene change at the darkest point.
  if (minLuma < 0.08 && anchorLuma > 0.12 && middle(minAt)) {
    return spanEvent(frames, indexes.length >= 2 ? indexes : [minAt], 'fade', 0.85, { to: 'black' });
  }

  // 2. flash: a short spike near white, not a sustained white shot.
  const bright = lumas.map((l, i) => (l > 0.9 ? i : -1)).filter((i) => i >= 0);
  if (bright.length > 0 && bright.length <= 3 && anchorLuma > 0.12) {
    const peakLuma = maxLuma;
    return spanEvent(frames, bright, 'flash', 0.9, { peakLuma: R2(peakLuma) });
  }

  // 3. dissolve: the intermediate frames sit on the A..B line.
  if (between.length >= 2) {
    const fits = between.map(({ frame }) => linearBlendResidual(first, last, frame));
    const meanResidual = fits.reduce((sum, fit) => sum + fit.residual, 0) / fits.length;
    const alphas = fits.map((fit) => fit.alpha);
    let inversions = 0;
    for (let i = 1; i < alphas.length; i++) if (alphas[i] < alphas[i - 1] - 0.05) inversions++;
    if (meanResidual < 0.05 && inversions <= 1 && alphas[0] < 0.35 && alphas[alphas.length - 1] > 0.7) {
      const confidence = Math.min(0.95, Math.max(0.5, 1 - meanResidual * 4));
      return spanEvent(frames, indexes, 'dissolve', confidence, { blend: 'linear' });
    }
  }

  // 4. wipe: a moving boundary; the switched-cell share rises from one edge.
  if (between.length >= 2) {
    const progress = between.map(({ frame }) => wipeProgress(first, last, frame));
    const firstP = progress[0].progress;
    const lastP = progress[progress.length - 1].progress;
    let decreasing = 0;
    for (let i = 1; i < progress.length; i++) if (progress[i].progress < progress[i - 1].progress - 0.2) decreasing++;
    if (firstP <= 0.45 && lastP >= 0.55 && lastP - firstP >= 0.3 && decreasing <= 1) {
      let closest = 0;
      for (let i = 1; i < progress.length; i++) {
        if (Math.abs(progress[i].progress - 0.5) < Math.abs(progress[closest].progress - 0.5)) closest = i;
      }
      const mid = progress[closest];
      let direction = 'left-right';
      if (mid.right > mid.left + 0.1) direction = 'right-left';
      else if (mid.bottom > mid.top + 0.1) direction = 'top-bottom';
      else if (mid.top > mid.bottom + 0.1) direction = 'bottom-top';
      const span = Math.min(0.9, Math.max(0.5, lastP - firstP));
      return spanEvent(frames, indexes, 'wipe', span, { direction });
    }
  }

  const histDistance = histogramDistance(histogram(first), histogram(last));
  const boundary = Math.max(...frames.slice(1).map((frame, index) => frameDiff(frames[index], frame)));

  // 5. jump: two looks of one scene; the histogram barely moves while the
  //    picture does. A histogram that also moves is a real cut.
  if (between.length <= 1 && histDistance < 0.1 && boundary > 0.05) {
    return { t0: t, t1: t, kind: 'jump', duration: 0, confidence: 0.7 };
  }

  // 6. cut: everything else. When the cut and jump models are too close to
  //    separate (their histogram margin is inside the calibration band), the
  //    honest answer is an abstention, not a label.
  const ambiguous = between.length <= 1 && histDistance >= 0.1 && histDistance < 0.18;
  if (ambiguous) {
    return { t0: t, t1: t, kind: 'unknown', duration: 0, confidence: 0, ambiguous: true, state: 'hypothesis' };
  }
  return { t0: t, t1: t, kind: 'cut', duration: 0, confidence: 0.95 };
}

/**
 * Bound an event by the frames on either side of its intermediate frames.
 * @param {import('../../providers/types.mjs').Frame[]} frames
 * @param {number[]} indexes
 * @param {string} kind
 * @param {number} confidence
 * @param {Record<string, unknown>} params
 * @returns {Event}
 */
function spanEvent(frames, indexes, kind, confidence, params) {
  const first = Math.max(0, indexes[0] - 1);
  const last = Math.min(frames.length - 1, indexes[indexes.length - 1] + 1);
  const t0 = frames[first].t;
  const t1 = frames[last].t;
  return {
    t0: R3(t0),
    t1: R3(t1),
    kind,
    duration: R3(Math.max(0, t1 - t0)),
    confidence: R2(confidence),
    params,
  };
}

export const transitionsCapability = {
  id: 'transitions',
  version: 1,
  inputs: ['frame'],
  outputs: ['transitions'],
  cost: /** @type {const} */ ('M'),
  confidenceCap: /** @type {const} */ ('hypothesis'),
  failureModes: ['no-frame-provider', 'ambiguous-transition', 'missing-shots'],
  deps: ['shots'],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const cuts = ctx.derived.get('video.cuts');
    if (!Array.isArray(cuts)) {
      return [
        makeRecord(ctx, {
          cap: transitionsCapability,
          confidence: 'unverified',
          warnings: ['missing-shots'],
        }),
      ];
    }
    if (cuts.length === 0) {
      ctx.derived.set('video.transitions', []);
      return [
        makeRecord(ctx, {
          cap: transitionsCapability,
          confidence: 'exact',
          m: { events: [], count: 0 },
        }),
      ];
    }
    if (!ctx.providers.frame?.frames) {
      return [
        makeRecord(ctx, {
          cap: transitionsCapability,
          confidence: 'unsupported',
          m: { events: [], count: 0 },
          warnings: ['no-frame-provider'],
        }),
      ];
    }

    const duration = Number(ctx.source.duration) || 0;
    /** @type {Event[]} */
    const events = [];
    for (const cut of cuts) {
      const frames = await windowAt(ctx, cut, duration);
      events.push(classify(frames, cut));
    }
    const ambiguous = events.some((event) => event.ambiguous);
    const allUnknown = events.length > 0 && events.every((event) => event.kind === 'unknown');
    ctx.derived.set('video.transitions', events);
    return [
      makeRecord(ctx, {
        cap: transitionsCapability,
        confidence: allUnknown ? 'hypothesis' : 'estimated',
        m: { events, count: events.length },
        warnings: ambiguous ? ['model-margin-low'] : [],
      }),
    ];
  },
};
