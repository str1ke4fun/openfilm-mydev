// `cadence`: duplicate-frame ratio, repetition period and the frame rate those
// duplicates imply. A repeated frame is pixel evidence, not an inference from
// container metadata; the metadata only names the playback rate.
import { makeRecord } from '../record.mjs';
import { R2, R3, frameDiff } from './common.mjs';

const WINDOW_SECONDS = 4;
const MAX_WINDOWS = 3;
const MAX_FRAMES = 120;
const MIN_SECONDS = 2;

/**
 * @param {number} duration
 * @returns {{ start: number, end: number }[]}
 */
function windowsOf(duration) {
  const out = [];
  for (let start = 0; start < duration && out.length < MAX_WINDOWS; start += WINDOW_SECONDS) {
    const end = Math.min(duration, start + WINDOW_SECONDS);
    if (end - start >= 0.5) out.push({ start, end });
  }
  return out;
}

/**
 * Most common gap between repeated frames.
 * @param {number[]} gaps
 * @returns {{ period: number | null, support: number }}
 */
function modalPeriod(gaps) {
  if (!gaps.length) return { period: null, support: 0 };
  /** @type {Map<number, number>} */
  const counts = new Map();
  for (const gap of gaps) counts.set(gap, (counts.get(gap) ?? 0) + 1);
  let period = null;
  let support = 0;
  for (const [gap, count] of counts) {
    if (count > support || (count === support && period != null && gap < period)) {
      period = gap;
      support = count;
    }
  }
  return { period, support };
}

/**
 * @param {import('../../providers/types.mjs').CapabilityContext} ctx
 */
async function playbackRate(ctx) {
  const candidate = Number(ctx.source.tech?.fps);
  if (Number.isFinite(candidate) && candidate > 0) return candidate;
  try {
    const tech = await ctx.probe();
    const probed = Number(tech?.fps);
    if (Number.isFinite(probed) && probed > 0) return probed;
  } catch {
    // no probe: the sampler's default rate is still a documented assumption
  }
  return 30;
}

export const cadenceCapability = {
  id: 'cadence',
  version: 1,
  inputs: ['frame'],
  outputs: ['cadence'],
  cost: /** @type {const} */ ('M'),
  confidenceCap: /** @type {const} */ ('estimated'),
  failureModes: ['no-frame-provider', 'too-short', 'vfr'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const duration = Number(ctx.source.duration) || 0;
    if (duration < MIN_SECONDS) {
      return [
        makeRecord(ctx, {
          cap: cadenceCapability,
          target: { type: 'file' },
          confidence: 'unverified',
          warnings: ['too-short'],
        }),
      ];
    }
    if (!ctx.providers.frame?.frames) {
      return [
        makeRecord(ctx, {
          cap: cadenceCapability,
          target: { type: 'file' },
          confidence: 'unsupported',
          warnings: ['no-frame-provider'],
        }),
      ];
    }

    const rate = Math.min(30, await playbackRate(ctx));
    const threshold = Number(ctx.params.duplicateThreshold ?? 0.002);
    /** @type {number[][]} */
    const shifts = [];
    /** @type {number[]} */
    const gaps = [];
    let duplicates = 0;
    let transitions = 0;
    let irregular = 0;

    for (const window of windowsOf(duration)) {
      const frames = await ctx.sampleFrames({
        start: window.start,
        end: window.end,
        fps: rate,
        max: MAX_FRAMES,
        width: 96,
        height: 54,
      });
      if (frames.length < 2) continue;
      const duplicateIndexes = [];
      for (let i = 1; i < frames.length; i++) {
        transitions++;
        const expected = frames[i].t - frames[0].t;
        if (Math.abs(expected - i / rate) > Math.max(0.02, 0.25 / rate)) irregular++;
        if (frameDiff(frames[i - 1], frames[i]) < threshold) {
          duplicates++;
          duplicateIndexes.push(i);
        }
      }
      for (let i = 1; i < duplicateIndexes.length; i++) {
        gaps.push(duplicateIndexes[i] - duplicateIndexes[i - 1]);
      }
      shifts.push([R3(window.start), R3(window.end)]);
    }

    if (transitions < 10) {
      return [
        makeRecord(ctx, {
          cap: cadenceCapability,
          target: { type: 'file' },
          confidence: 'unverified',
          warnings: ['too-short'],
        }),
      ];
    }

    const duplicateRatio = duplicates / transitions;
    const { period, support } = modalPeriod(gaps);
    const rawHint = duplicateRatio > 0 ? rate * (1 - duplicateRatio) : rate;
    const snapped = Math.round(rawHint);
    const fpsHint = Math.abs(rawHint - snapped) < 0.5 ? snapped : R2(rawHint);
    /** @type {string[]} */
    const warnings = [];
    if (transitions > 0 && irregular / transitions > 0.2) warnings.push('vfr');

    /** @type {Record<string, unknown>} */
    const m = {
      windows: shifts,
      duplicateRatio: R3(duplicateRatio),
      period: period ?? null,
      fpsHint,
    };
    if (period != null && duplicateRatio >= 0.05 && support >= 2) {
      const from = Math.round(rawHint);
      const to = Math.round(rate);
      if (Math.abs(rawHint - from) < 0.75 && Math.abs(from - to) >= 1) {
        m.pulldown = {
          pattern: `${from}->${to}`,
          confidence: R2(Math.min(0.99, support / Math.max(1, duplicates))),
        };
      }
    }

    return [
      makeRecord(ctx, {
        cap: cadenceCapability,
        target: { type: 'file' },
        confidence: 'estimated',
        m,
        warnings,
      }),
    ];
  },
};
