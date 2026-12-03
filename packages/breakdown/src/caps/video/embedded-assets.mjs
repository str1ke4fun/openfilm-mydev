// `embeddedAssets`: large regions that behave like content inside the picture
// — a screenshot, a screen recording or a picture-in-picture window. It reads
// the overlay tracks and measures the region itself; it never judges where the
// content came from or whether it may be reused.
import { makeRecord } from '../record.mjs';

const MIN_AREA = 0.15;
const FRAMES = 6;
const SAMPLE_FPS = 4;
const ANALYSIS_WIDTH = 480;
const FREEZE_DIFF = 0.02;
const FREEZE_RATIO = 0.8;
const STRAIGHT_MIN = 0.5;
const PIP_STRAIGHT_MIN = 0.4;
const PROGRESS_RUN = 0.3;

const R2 = (x) => Math.round(x * 100) / 100;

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
 * @param {{ w:number, h:number }} frame
 * @param {number[]} box
 */
function pixelRect(frame, box) {
  const x0 = Math.max(0, Math.min(frame.w - 1, Math.round(box[0] * frame.w)));
  const y0 = Math.max(0, Math.min(frame.h - 1, Math.round(box[1] * frame.h)));
  const x1 = Math.max(x0 + 1, Math.min(frame.w, Math.round((box[0] + box[2]) * frame.w)));
  const y1 = Math.max(y0 + 1, Math.min(frame.h, Math.round((box[1] + box[3]) * frame.h)));
  return { x0, y0, x1, y1 };
}

/**
 * Luma crop of one frame.
 * @param {import('../../providers/types.mjs').Frame} frame
 * @param {number[]} box
 */
function cropOf(frame, box) {
  const { x0, y0, x1, y1 } = pixelRect(frame, box);
  const w = x1 - x0;
  const h = y1 - y0;
  const data = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = ((y0 + y) * frame.w + x0 + x) * 3;
      data[y * w + x] = (0.299 * frame.rgb[p] + 0.587 * frame.rgb[p + 1] + 0.114 * frame.rgb[p + 2]) / 255;
    }
  }
  return { data, w, h };
}

/**
 * Fraction of adjacent samples that do not change inside the box.
 * @param {{ data:Float32Array, w:number, h:number }[]} crops
 */
function freezeOf(crops) {
  if (crops.length < 2) return 0;
  let frozen = 0;
  for (let i = 1; i < crops.length; i++) {
    const a = crops[i - 1];
    const b = crops[i];
    if (a.w !== b.w || a.h !== b.h) continue;
    let diff = 0;
    for (let p = 0; p < a.data.length; p++) diff += Math.abs(a.data[p] - b.data[p]);
    if (diff / a.data.length <= FREEZE_DIFF) frozen++;
  }
  return frozen / (crops.length - 1);
}

/**
 * Mean crop across samples.
 * @param {{ data:Float32Array, w:number, h:number }[]} crops
 */
function meanCrop(crops) {
  const { w, h } = crops[0];
  const data = new Float32Array(w * h);
  let n = 0;
  for (const crop of crops) {
    if (crop.w !== w || crop.h !== h) continue;
    for (let p = 0; p < data.length; p++) data[p] += crop.data[p];
    n++;
  }
  if (n) for (let p = 0; p < data.length; p++) data[p] /= n;
  return { data, w, h };
}

/**
 * Share of edge energy held by the strongest four columns or rows. A drawn
 * border concentrates energy in a few lines; a photograph spreads it out.
 * @param {{ data:Float32Array, w:number, h:number }} crop
 * @param {'column'|'row'} axis
 */
function edgeShare(crop, axis) {
  const { data, w, h } = crop;
  const profile = new Float64Array(axis === 'column' ? w : h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      // Gradient across the axis: a vertical edge lives in a column profile.
      const neighbour = axis === 'column' ? data[p + (x + 1 < w ? 1 : 0)] - data[p - (x > 0 ? 1 : 0)] : 0;
      const vertical = axis === 'row' ? data[p + ((y + 1 < h ? 1 : 0) * w)] - data[p - ((y > 0 ? 1 : 0) * w)] : 0;
      profile[axis === 'column' ? x : y] += Math.abs(neighbour) + Math.abs(vertical);
    }
  }
  let total = 0;
  for (const value of profile) total += value;
  if (!total) return 0;
  const top = [...profile].sort((a, b) => b - a).slice(0, 4).reduce((sum, value) => sum + value, 0);
  return Math.min(1, top / total);
}

/**
 * @param {{ data:Float32Array, w:number, h:number }} crop
 */
function hasProgressBar(crop) {
  const { data, w, h } = crop;
  for (let y = Math.floor(h * 0.75); y < h; y++) {
    const row = data.subarray(y * w, (y + 1) * w);
    const med = median(Array.from(row));
    let count = 0;
    for (const value of row) if (Math.abs(value - med) > 0.2) count++;
    const run = count / w;
    if (run >= PROGRESS_RUN && run <= 0.95) return true;
  }
  return false;
}

/**
 * Characters per second from OCR tracks that fall inside the box.
 * @param {unknown} tracks
 * @param {number[]} box
 * @param {number} t0
 * @param {number} t1
 */
function textDensityOf(tracks, box, t0, t1) {
  if (!Array.isArray(tracks)) return 0;
  const duration = Math.max(1e-3, t1 - t0);
  let total = 0;
  for (const raw of tracks) {
    const track = /** @type {{ t0?:number, t1?:number, text?:string, bbox?:number[] }} */ (raw);
    if (!track?.bbox || !Array.isArray(track.bbox) || track.bbox.length < 4) continue;
    const cx = track.bbox[0] + track.bbox[2] / 2;
    const cy = track.bbox[1] + track.bbox[3] / 2;
    if (cx < box[0] || cx > box[0] + box[2] || cy < box[1] || cy > box[1] + box[3]) continue;
    const overlap = Math.max(0, Math.min(t1, track.t1 ?? t1) - Math.max(t0, track.t0 ?? t0));
    total += (track.text ?? '').length * overlap;
  }
  return Math.min(1, total / (duration * 20));
}

/**
 * @param {{ freeze:number, straight:number, progress:boolean, textDensity:number }} parts
 */
function kindOf({ freeze, straight, progress, textDensity }) {
  if (freeze >= FREEZE_RATIO && straight >= STRAIGHT_MIN) return 'screenshot';
  if (straight >= STRAIGHT_MIN && (progress || textDensity > 0)) return 'screen-recording';
  if (straight >= PIP_STRAIGHT_MIN) return 'pip';
  return 'photo';
}

export const embeddedAssetsCapability = {
  id: 'embeddedAssets',
  version: 1,
  inputs: ['frame'],
  outputs: ['embeddedAssets'],
  cost: /** @type {const} */ ('M'),
  confidenceCap: /** @type {const} */ ('estimated'),
  failureModes: ['missing-overlays', 'no-frame-provider', 'no-frames', 'no-ocr-provider'],
  deps: ['overlays'],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    const overlays = ctx.derived.get('video.overlays');
    if (!Array.isArray(overlays)) {
      return [
        makeRecord(ctx, {
          cap: embeddedAssetsCapability,
          confidence: 'unsupported',
          m: { assets: [], count: 0 },
          warnings: ['missing-overlays'],
        }),
      ];
    }
    if (!ctx.providers.frame?.frames) {
      return [
        makeRecord(ctx, {
          cap: embeddedAssetsCapability,
          confidence: 'unsupported',
          m: { assets: [], count: 0 },
          warnings: ['no-frame-provider'],
        }),
      ];
    }

    const candidates = overlays.filter((track) => track.bbox[2] * track.bbox[3] > MIN_AREA);
    if (!candidates.length) {
      return [
        makeRecord(ctx, {
          cap: embeddedAssetsCapability,
          confidence: 'estimated',
          m: { assets: [], count: 0 },
        }),
      ];
    }

    const textTracks = ctx.derived.get('text.tracks');
    const missingOcr = typeof ctx.providers.frame?.ocr !== 'function';
    /** @type {import('../../schema/evidence.mjs').EvidenceRecord[]} */
    const records = [];
    for (let index = 0; index < candidates.length; index++) {
      const track = /** @type {{ t0:number, t1:number, bbox:number[] }} */ (candidates[index]);
      const target = { type: /** @type {const} */ ('range'), t0: track.t0, t1: track.t1 };
      /** @type {import('../../providers/types.mjs').Frame[]} */
      let frames = [];
      try {
        frames = await ctx.sampleFrames({
          start: track.t0,
          end: track.t1,
          fps: SAMPLE_FPS,
          max: FRAMES,
          width: ANALYSIS_WIDTH,
        });
      } catch {
        frames = [];
      }
      const crops = frames.map((frame) => cropOf(frame, track.bbox));
      if (crops.length < 2) {
        records.push(
          makeRecord(ctx, {
            cap: embeddedAssetsCapability,
            confidence: 'unverified',
            target,
            key: `a${index}`,
            m: { bbox: track.bbox, frames: crops.length },
            warnings: ['no-frames'],
          }),
        );
        continue;
      }
      const freeze = freezeOf(crops);
      const mean = meanCrop(crops);
      const straight = Math.max(edgeShare(mean, 'column'), edgeShare(mean, 'row'));
      const progress = hasProgressBar(mean);
      const textDensity = textDensityOf(textTracks, track.bbox, track.t0, track.t1);
      const kind = kindOf({ freeze, straight, progress, textDensity });
      const uiChromeScore = Math.min(
        1,
        Math.max(0, 0.5 * straight + 0.3 * textDensity + 0.2 * (progress ? 1 : 0)),
      );
      const warnings = missingOcr ? ['no-ocr-provider'] : [];
      records.push(
        makeRecord(ctx, {
          cap: embeddedAssetsCapability,
          confidence: 'estimated',
          target,
          key: `a${index}`,
          m: { bbox: track.bbox, freezeRatio: R2(freeze), uiChromeScore: R2(uiChromeScore) },
          l: { kind },
          warnings,
        }),
      );
    }
    return records;
  },
};
