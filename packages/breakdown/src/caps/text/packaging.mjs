// `packaging`: what the text looks like — colour, stroke colour, size, position
// and how it fades. Everything is measured inside the OCR box; no font family
// is guessed and no subtitle file is generated.
import { makeRecord } from '../record.mjs';

const FRAMES = 3;
const SAMPLE_FPS = 2;
const ANALYSIS_WIDTH = 320;
const LUMINANCE = (r, g, b) => (0.299 * r + 0.587 * g + 0.114 * b) / 255;
const CONFLICT_CHANNEL = 48;
const FADE_RATIO = 0.8;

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
 * Split a luma population into bright and dark classes.
 * @param {number[]} values 0..1
 */
function otsu(values) {
  const bins = 64;
  const hist = new Array(bins).fill(0);
  let total = 0;
  let sum = 0;
  for (const value of values) {
    const bin = Math.min(bins - 1, Math.max(0, Math.floor(value * bins)));
    hist[bin]++;
    total++;
    sum += bin;
  }
  let weightDark = 0;
  let sumDark = 0;
  let best = -1;
  let threshold = 0.5;
  for (let i = 0; i < bins; i++) {
    weightDark += hist[i];
    if (!weightDark) continue;
    const weightBright = total - weightDark;
    if (!weightBright) break;
    sumDark += i * hist[i];
    const meanDark = sumDark / weightDark;
    const meanBright = (sum - sumDark) / weightBright;
    const between = weightDark * weightBright * (meanDark - meanBright) ** 2;
    if (between > best) {
      best = between;
      threshold = (i + 1) / bins;
    }
  }
  return threshold;
}

/**
 * @param {number[]} box normalized bbox
 * @param {{ w:number, h:number }} frame
 */
function pixelRect(box, frame) {
  const x0 = Math.max(0, Math.min(frame.w - 1, Math.round(box[0] * frame.w)));
  const y0 = Math.max(0, Math.min(frame.h - 1, Math.round(box[1] * frame.h)));
  const x1 = Math.max(x0 + 1, Math.min(frame.w, Math.round((box[0] + box[2]) * frame.w)));
  const y1 = Math.max(y0 + 1, Math.min(frame.h, Math.round((box[1] + box[3]) * frame.h)));
  return { x0, y0, x1, y1 };
}

/**
 * Text and background colours inside one box.
 * @param {import('../../providers/types.mjs').Frame} frame
 * @param {number[]} box
 */
function styleOfFrame(frame, box) {
  const { x0, y0, x1, y1 } = pixelRect(box, frame);
  const lumas = [];
  /** @type {{ r:number, g:number, b:number, l:number }[]} */
  const pixels = [];
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const p = (y * frame.w + x) * 3;
      const r = frame.rgb[p];
      const g = frame.rgb[p + 1];
      const b = frame.rgb[p + 2];
      const l = LUMINANCE(r, g, b);
      lumas.push(l);
      pixels.push({ r, g, b, l });
    }
  }
  if (!pixels.length) return null;
  const threshold = otsu(lumas);
  const bright = pixels.filter((pixel) => pixel.l >= threshold);
  const dark = pixels.filter((pixel) => pixel.l < threshold);
  // Text is the minority class: white glyphs on black, or black on white.
  const text = bright.length <= dark.length ? bright : dark;
  const background = text === bright ? dark : bright;
  const mean = (/** @type {{r:number,g:number,b:number}[]} */ list, key) =>
    list.length ? list.reduce((sum, pixel) => sum + pixel[key], 0) / list.length : 0;
  const meanLuma = text.reduce((sum, pixel) => sum + pixel.l, 0) / Math.max(1, text.length);
  const backLuma = background.reduce((sum, pixel) => sum + pixel.l, 0) / Math.max(1, background.length);
  return {
    color: [mean(text, 'r'), mean(text, 'g'), mean(text, 'b')],
    background: [mean(background, 'r'), mean(background, 'g'), mean(background, 'b')],
    contrast: Math.abs(meanLuma - backLuma),
    split: background.length > 0,
  };
}

/**
 * @param {number[]} rgb
 */
function hex(rgb) {
  return `#${rgb
    .map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase()}`;
}

/**
 * @param {number[]} box
 */
function positionOf(box) {
  const cx = box[0] + box[2] / 2;
  const cy = box[1] + box[3] / 2;
  const horizontal = cx < 1 / 3 ? 'left' : cx > 2 / 3 ? 'right' : 'center';
  const vertical = cy < 1 / 3 ? 'top' : cy > 2 / 3 ? 'bottom' : 'middle';
  return vertical === 'middle' && horizontal === 'center' ? 'center' : `${vertical}-${horizontal}`;
}

/**
 * @param {import('../../providers/types.mjs').CapabilityContext} ctx
 * @param {{ t0:number, t1:number, bbox:number[] }} track
 */
async function framesOf(ctx, track) {
  try {
    return await ctx.sampleFrames({
      start: track.t0,
      end: track.t1,
      fps: SAMPLE_FPS,
      max: FRAMES,
      width: ANALYSIS_WIDTH,
    });
  } catch {
    return [];
  }
}

export const packagingCapability = {
  id: 'packaging',
  version: 1,
  inputs: ['frame'],
  outputs: ['packaging'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('model'),
  failureModes: ['no-frame-provider', 'no-ocr-text', 'no-frames', 'style-ambiguous'],
  deps: ['ocr'],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    if (!ctx.providers.frame?.frames) {
      return [
        makeRecord(ctx, {
          cap: packagingCapability,
          confidence: 'unsupported',
          warnings: ['no-frame-provider'],
        }),
      ];
    }
    const tracks = ctx.derived.get('text.tracks');
    if (!Array.isArray(tracks) || !tracks.length) {
      return [
        makeRecord(ctx, {
          cap: packagingCapability,
          confidence: 'unsupported',
          m: { tracks: 0 },
          warnings: ['no-ocr-text'],
        }),
      ];
    }

    const canvasHeight = Number(ctx.source.tech?.height) || 1080;
    /** @type {import('../../schema/evidence.mjs').EvidenceRecord[]} */
    const records = [];
    for (let index = 0; index < tracks.length; index++) {
      const track = /** @type {{ t0:number, t1:number, bbox:number[] }} */ (tracks[index]);
      const target = { type: /** @type {const} */ ('range'), t0: track.t0, t1: track.t1 };
      const frames = await framesOf(ctx, track);
      if (!frames.length) {
        records.push(
          makeRecord(ctx, {
            cap: packagingCapability,
            confidence: 'unverified',
            target,
            key: `tr${index}`,
            warnings: ['no-frames'],
          }),
        );
        continue;
      }
      const styles = frames
        .map((frame) => styleOfFrame(frame, track.bbox))
        .filter((style) => style !== null);
      if (!styles.length) {
        records.push(
          makeRecord(ctx, {
            cap: packagingCapability,
            confidence: 'unverified',
            target,
            key: `tr${index}`,
            warnings: ['no-frames'],
          }),
        );
        continue;
      }
      const color = [0, 1, 2].map((channel) => median(styles.map((style) => style.color[channel])));
      const background = [0, 1, 2].map((channel) => median(styles.map((style) => style.background[channel])));
      let ambiguous = styles.some((style) => !style.split);
      for (const channel of [0, 1, 2]) {
        const textSpread = Math.max(...styles.map((style) => style.color[channel])) - Math.min(...styles.map((style) => style.color[channel]));
        const backSpread =
          Math.max(...styles.map((style) => style.background[channel])) -
          Math.min(...styles.map((style) => style.background[channel]));
        if (textSpread > CONFLICT_CHANNEL || backSpread > CONFLICT_CHANNEL) ambiguous = true;
      }

      const duration = Math.max(0, track.t1 - track.t0);
      const maxContrast = Math.max(...styles.map((style) => style.contrast));
      let fadeInSec = 0;
      let fadeOutSec = 0;
      if (maxContrast > 0) {
        const firstStrong = styles.findIndex((style) => style.contrast >= maxContrast * FADE_RATIO);
        const lastStrong = styles.map((style) => style.contrast >= maxContrast * FADE_RATIO).lastIndexOf(true);
        if (firstStrong > 0) fadeInSec = R2((duration * firstStrong) / Math.max(1, styles.length - 1));
        if (lastStrong >= 0 && lastStrong < styles.length - 1) {
          fadeOutSec = R2((duration * (styles.length - 1 - lastStrong)) / Math.max(1, styles.length - 1));
        }
      }

      records.push(
        makeRecord(ctx, {
          cap: packagingCapability,
          confidence: 'model',
          target,
          key: `tr${index}`,
          md: {
            fontPx: Math.round(track.bbox[3] * canvasHeight * 0.85),
            colorHex: hex(color),
            strokeColorHex: hex(background),
            position: positionOf(track.bbox),
            fadeInSec,
            fadeOutSec,
          },
          warnings: ambiguous ? ['style-ambiguous'] : [],
        }),
      );
    }
    return records;
  },
};
