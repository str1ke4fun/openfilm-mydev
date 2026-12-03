// `range.boundary`: are the in/out points safe? Only the head and tail windows
// are decoded: frame alignment, black, frozen frames, fades and an audio cut
// check. Any missing input downgrades the answer, never guesses.
import { makeRecord } from '../record.mjs';
import { lumaOf, meanDiff, rangeOf, round3 } from '../range-common.mjs';
import { normalizeRange } from '../../schema/range.mjs';

const WINDOW_SECONDS = 0.5;
const BLACK_LUMA = 0.05;
const FROZEN_DIFF = 0.006;
const FADE_DELTA = 0.12;
const FADE_DARK = 0.35;
const CUT_SPAN_SECONDS = 0.02;

/**
 * @param {import('../../providers/types.mjs').CapabilityContext} ctx
 * @param {number} from
 * @param {number} to
 */
async function windowState(ctx, from, to) {
  const frames = await ctx.sampleFrames({ start: Math.max(0, from), end: Math.max(from, to), fps: 10, max: 8, width: 160 });
  if (frames.length < 2) return null;
  const sorted = [...frames].sort((a, b) => a.t - b.t);
  const lumas = sorted.map(lumaOf);
  let maxDiff = 0;
  for (let i = 1; i < sorted.length; i++) maxDiff = Math.max(maxDiff, meanDiff(sorted[i - 1], sorted[i]));
  return {
    frames: sorted.length,
    black: lumas.every((l) => l < BLACK_LUMA),
    frozen: maxDiff < FROZEN_DIFF,
    firstLuma: round3(lumas[0]),
    lastLuma: round3(lumas[lumas.length - 1]),
    rise: round3(lumas[lumas.length - 1] - lumas[0]),
  };
}

/**
 * Sample the waveform around a cut. A loud sample with no zero crossing in the
 * ±5 ms window is a click risk; no audio provider means no claim either way.
 * @param {import('../../providers/types.mjs').CapabilityContext} ctx
 * @param {number} t
 */
async function cutState(ctx, t) {
  if (!ctx.providers.audio?.pcm) return null;
  const sr = 8000;
  const start = Math.max(0, t - CUT_SPAN_SECONDS);
  const channels = await ctx.pcm({ sr, start, end: t + CUT_SPAN_SECONDS, ch: 1 });
  const samples = channels[0];
  if (!samples?.length) return null;
  const index = Math.min(samples.length - 1, Math.max(0, Math.round((t - start) * sr)));
  const from = Math.max(1, index - 40);
  const to = Math.min(samples.length, index + 40);
  let crossings = 0;
  for (let i = from; i < to; i++) {
    if ((samples[i - 1] <= 0 && samples[i] > 0) || (samples[i - 1] >= 0 && samples[i] < 0)) crossings++;
  }
  const amp = Math.abs(samples[index] ?? 0);
  return { amp: round3(amp), crossings, clickRisk: amp > 0.2 && crossings === 0 };
}

export const rangeBoundaryCapability = {
  id: 'range.boundary',
  version: 1,
  inputs: ['frame', 'pcm'],
  outputs: ['range-boundary'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('estimated'),
  failureModes: ['no-frame-provider', 'missing-fps', 'short-window'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const { t0, t1 } = rangeOf(ctx);
    const provider = ctx.providers.frame;
    if (!provider?.frames) {
      return [
        makeRecord(ctx, {
          cap: rangeBoundaryCapability,
          confidence: 'unsupported',
          m: { t0, t1 },
          warnings: ['frame-provider-missing'],
        }),
      ];
    }

    let fps = Number(ctx.params.fps ?? ctx.source.tech?.fps);
    if (!Number.isFinite(fps) || fps <= 0) {
      try {
        fps = Number((await ctx.probe()).fps);
      } catch {
        fps = 0;
      }
    }

    /** @type {string[]} */
    const warnings = [];
    /** @type {{ t0: number, t1: number } | null} */
    let frames = null;
    /** @type {number | null} */
    let deltaMs = null;
    if (Number.isFinite(fps) && fps > 0) {
      const normalized = normalizeRange({ t0, t1, duration: ctx.source.duration, fps });
      frames = normalized.frames ? { t0: normalized.frames.t0, t1: normalized.frames.t1 } : null;
      deltaMs = normalized.frames?.deltaMs ?? null;
      warnings.push(...normalized.boundary.warnings);
    } else {
      fps = 0;
      warnings.push('missing-fps');
    }

    let head = null;
    let tail = null;
    try {
      head = await windowState(ctx, t0 - WINDOW_SECONDS / 2, t0 + WINDOW_SECONDS);
      tail = await windowState(ctx, t1 - WINDOW_SECONDS, t1 + WINDOW_SECONDS / 2);
    } catch {
      warnings.push('frame-sampling-failed');
    }
    if (head) {
      if (head.black) warnings.push('black-start');
      if (head.frozen) warnings.push('frozen-start');
      if (head.rise > FADE_DELTA && head.firstLuma < FADE_DARK) warnings.push('starts-in-fade');
    }
    if (tail) {
      if (tail.black) warnings.push('black-end');
      if (tail.frozen) warnings.push('frozen-end');
      if (tail.rise < -FADE_DELTA && tail.lastLuma < FADE_DARK) warnings.push('ends-in-fade');
    }

    /** @type {{ start: Awaited<ReturnType<typeof cutState>>, end: Awaited<ReturnType<typeof cutState>> }} */
    let audio = { start: null, end: null };
    try {
      audio = { start: await cutState(ctx, t0), end: await cutState(ctx, t1) };
    } catch {
      warnings.push('audio-cut-unmeasured');
    }
    if (audio.start?.clickRisk) warnings.push('click-risk');
    if (audio.end?.clickRisk) warnings.push('click-risk');

    const exact = Boolean(fps) && Boolean(head) && Boolean(tail) && !warnings.includes('frame-sampling-failed');
    return [
      makeRecord(ctx, {
        cap: rangeBoundaryCapability,
        confidence: exact ? 'exact' : 'estimated',
        m: {
          t0,
          t1,
          fps: fps || null,
          frames,
          deltaMs,
          head,
          tail,
          audio,
          checks: ['frame-align', 'black', 'frozen', 'fade', ctx.providers.audio?.pcm ? 'audio-cut' : 'audio-unavailable'],
        },
        warnings: [...new Set(warnings)],
      }),
    ];
  },
};
