// `shots` v2: cut times, non-overlapping intervals and minimum shot length.
// Provider cuts are the trunk; frames only refine where a boundary sits. A
// provider without a scene detector yields `unverified`, never a guessed list.
import { makeRecord } from '../record.mjs';

const R3 = (x) => Math.round(x * 1000) / 1000;
const DEFAULT_MIN_SHOT = 0.35;
const FLASH_SECONDS = 0.1;
const REFINE_RADIUS = 0.2;
const REFINE_FPS = 10;
const REFINE_MAX = 6;
const EPS = 0.001;

/** @param {unknown} value */
const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/**
 * Mean absolute luma difference between two same-sized RGB frames, 0..1.
 * @param {import('../../providers/types.mjs').Frame} a
 * @param {import('../../providers/types.mjs').Frame} b
 */
function frameDiff(a, b) {
  if (a.w !== b.w || a.h !== b.h) return 0;
  const n = a.w * a.h;
  const step = n > 4096 ? 4 : 1;
  let sum = 0;
  let count = 0;
  for (let p = 0; p < n; p += step) {
    const i = p * 3;
    const la = 0.299 * a.rgb[i] + 0.587 * a.rgb[i + 1] + 0.114 * a.rgb[i + 2];
    const lb = 0.299 * b.rgb[i] + 0.587 * b.rgb[i + 1] + 0.114 * b.rgb[i + 2];
    sum += Math.abs(la - lb);
    count++;
  }
  return count ? sum / count / 255 : 0;
}

/**
 * Move a candidate cut to the largest frame difference within ±0.2s. Only a
 * provider that can deliver frames takes part; otherwise the value is left
 * alone and `refined` stays false.
 * @param {import('../../providers/types.mjs').CapabilityContext} ctx
 * @param {number} t
 * @param {number} duration
 */
async function refineCut(ctx, t, duration) {
  if (!ctx.providers.frame?.frames) return { t, refined: false };
  const start = Math.max(0, t - REFINE_RADIUS);
  const end = duration > 0 ? Math.min(duration, t + REFINE_RADIUS) : t + REFINE_RADIUS;
  /** @type {import('../../providers/types.mjs').Frame[]} */
  let frames;
  try {
    frames = await ctx.sampleFrames({ start, end, fps: REFINE_FPS, max: REFINE_MAX, width: 320 });
  } catch {
    return { t, refined: false };
  }
  if (frames.length < 2) return { t, refined: false };
  let best = 0;
  let at = -1;
  for (let i = 1; i < frames.length; i++) {
    const diff = frameDiff(frames[i - 1], frames[i]);
    if (diff > best) {
      best = diff;
      at = i;
    }
  }
  if (at < 0 || best <= 0) return { t, refined: false };
  const boundary = (frames[at - 1].t + frames[at].t) / 2;
  if (!Number.isFinite(boundary) || Math.abs(boundary - t) > REFINE_RADIUS + 0.05) {
    return { t, refined: false };
  }
  return { t: R3(boundary), refined: true };
}

/**
 * @param {number[]} cuts
 * @param {number} duration
 */
function intervalsOf(cuts, duration) {
  const bounds = [0, ...cuts, duration];
  return bounds.slice(0, -1).map((start, index) => ({
    index,
    start: R3(start),
    end: R3(bounds[index + 1]),
    duration: R3(bounds[index + 1] - start),
  }));
}

/**
 * Merge shots shorter than the minimum into their neighbour. Flash shots keep
 * their own interval: they are a visual decision, not detector noise.
 * @param {number[]} cuts
 * @param {number} duration
 * @param {number} minShot
 */
function mergeShortShots(cuts, duration, minShot) {
  let list = [...cuts];
  let merged = false;
  /** @type {{ index: number, start: number, end: number, duration: number }[]} */
  let intervals = intervalsOf(list, duration);
  for (;;) {
    const index = intervals.findIndex((s) => s.duration < minShot && s.duration >= FLASH_SECONDS);
    if (index < 0 || list.length === 0) break;
    // Drop the boundary at this shot's start; for the first shot, its end.
    const drop = index > 0 ? index - 1 : 0;
    list = list.filter((_, i) => i !== drop);
    merged = true;
    intervals = intervalsOf(list, duration);
  }
  return { cuts: list, intervals, merged };
}

export const shotsCapability = {
  id: 'shots',
  version: 2,
  inputs: ['frame'],
  outputs: ['shots'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('exact'),
  failureModes: ['no-scene-provider', 'flash-cut'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const provider = ctx.providers.frame;
    const threshold = Number(ctx.params.threshold ?? 0.3);
    if (!provider?.scenes) {
      return [
        makeRecord(ctx, {
          cap: shotsCapability,
          confidence: 'unverified',
          m: { times: [], count: 0, threshold, minShotSeconds: Number(ctx.params.minShotSeconds ?? DEFAULT_MIN_SHOT) },
          warnings: ['no-scene-provider'],
        }),
      ];
    }

    const duration = finite(ctx.source.duration) ?? 0;
    const minShot = Math.max(FLASH_SECONDS, Number(ctx.params.minShotSeconds ?? DEFAULT_MIN_SHOT));
    const reported = await provider.scenes(ctx.source, { threshold });

    /** @type {number[]} */
    const candidates = [];
    for (const raw of reported) {
      const t = finite(raw);
      if (t == null || t <= EPS) continue;
      if (duration > 0 && t >= duration - EPS) continue;
      candidates.push(t);
    }
    candidates.sort((a, b) => a - b);

    /** @type {{ t: number, kind: 'cut'|'flash', refined: boolean }[]} */
    const cuts = [];
    for (const candidate of candidates) {
      const { t, refined } = await refineCut(ctx, candidate, duration);
      const last = cuts[cuts.length - 1];
      if (last && Math.abs(last.t - t) <= EPS) continue;
      cuts.push({ t: R3(t), kind: 'cut', refined });
    }

    /** @type {string[]} */
    const warnings = [];
    /** @type {{ index: number, start: number, end: number, duration: number }[]} */
    let shots = [];
    if (duration > 0) {
      const merged = mergeShortShots(
        cuts.map((cut) => cut.t),
        duration,
        minShot,
      );
      if (merged.merged) warnings.push('short-shot-merged');
      const kept = new Set(merged.cuts.map((t) => R3(t)));
      for (let i = cuts.length - 1; i >= 0; i--) {
        if (!kept.has(cuts[i].t)) cuts.splice(i, 1);
      }
      shots = merged.intervals;
      for (const shot of shots) {
        if (shot.duration < FLASH_SECONDS) {
          warnings.push('flash-cut');
          for (const cut of cuts) {
            if (Math.abs(cut.t - shot.start) <= EPS || Math.abs(cut.t - shot.end) <= EPS) cut.kind = 'flash';
          }
        }
      }
    } else {
      warnings.push('missing-duration');
    }

    for (const shot of shots) {
      if (!Number.isFinite(shot.start) || !Number.isFinite(shot.end) || shot.end <= shot.start) {
        warnings.push('invalid-interval');
      }
    }

    const times = cuts.map((cut) => cut.t);
    // Downstream caps distinguish "measured, none" from "not measured" by the
    // presence of these keys, so only a verified provider writes them.
    ctx.derived.set('video.cuts', times);
    ctx.derived.set('video.shots', shots);

    return [
      makeRecord(ctx, {
        cap: shotsCapability,
        confidence: 'exact',
        m: {
          times,
          count: times.length,
          threshold,
          minShotSeconds: minShot,
          shots,
          cuts,
        },
        warnings: [...new Set(warnings)],
      }),
    ];
  },
};
