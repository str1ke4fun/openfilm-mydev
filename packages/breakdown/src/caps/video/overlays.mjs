// `overlays`: decorations that stay put while the picture around them moves.
// A block is a candidate when it is temporally stable and either carries
// detail (an edge or text-like contrast) or stands out from the picture's
// average luma. Candidates are grouped into tracks so one logo or subtitle
// block is one record, not one record per sample.
import { makeRecord } from '../record.mjs';
import { toGray } from '../../vision/gray.mjs';
import { clusterBoxes } from '../../vision/tracks.mjs';

const SAMPLE_FPS = 4;
const SAMPLE_INTERVAL = 1 / SAMPLE_FPS;
const ANALYSIS_WIDTH = 160;
const MAX_FRAMES = 120;
const BLOCK = 8;
const TEMPORAL_MAX = 0.0025;
const EDGE_MIN = 0.08;
const CONTRAST_MIN = 0.004;
const DISTINCT_MIN = 0.08;
const MIN_TRACK_FRAMES = 2;
const MIN_FRAME_BAND = 0.9;
const EDGE_TOUCH = 0.02;
const MIN_AREA = 0.001;
const MAX_AREA = 0.6;
const MIN_SHIFT = 0.01;
const MAX_SIZE_CHANGE = 0.15;
const SCALE_CHANGE = 0.25;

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
 * Per-pixel temporal mean and variance of a stack of equally sized grays.
 * @param {Float32Array[]} grays
 * @param {number} w
 * @param {number} h
 */
function temporalStats(grays, w, h) {
  const n = grays.length;
  const mean = new Float32Array(w * h);
  const variance = new Float32Array(w * h);
  for (let p = 0; p < w * h; p++) {
    let sum = 0;
    let sum2 = 0;
    for (let i = 0; i < n; i++) {
      const v = grays[i][p];
      sum += v;
      sum2 += v * v;
    }
    const m = sum / n;
    mean[p] = m;
    variance[p] = Math.max(0, sum2 / n - m * m);
  }
  return { mean, variance };
}

/**
 * Mean absolute gradient and spatial variance of one block.
 * @param {Float32Array} gray
 * @param {number} w
 * @param {number} h
 * @param {number} x0
 * @param {number} y0
 * @param {number} x1
 * @param {number} y1
 */
function blockStats(gray, w, h, x0, y0, x1, y1) {
  let sum = 0;
  let sum2 = 0;
  let edge = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const v = gray[y * w + x];
      sum += v;
      sum2 += v * v;
      const gx = gray[y * w + Math.min(w - 1, x + 1)] - gray[y * w + Math.max(0, x - 1)];
      const gy = gray[Math.min(h - 1, y + 1) * w + x] - gray[Math.max(0, y - 1) * w + x];
      edge += Math.abs(gx) + Math.abs(gy);
      n++;
    }
  }
  const mean = n ? sum / n : 0;
  return { mean, variance: n ? Math.max(0, sum2 / n - mean * mean) : 0, edge: n ? edge / n : 0 };
}

/**
 * 8-connected components of the candidate grid.
 * @param {boolean[]} mask
 * @param {number} bw
 * @param {number} bh
 */
function components(mask, bw, bh) {
  /** @type {{ x0:number, y0:number, x1:number, y1:number }[]} */
  const out = [];
  const seen = new Uint8Array(bw * bh);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const start = by * bw + bx;
      if (!mask[start] || seen[start]) continue;
      /** @type {number[]} */
      const stack = [start];
      seen[start] = 1;
      let x0 = bx;
      let y0 = by;
      let x1 = bx;
      let y1 = by;
      while (stack.length) {
        const index = /** @type {number} */ (stack.pop());
        const x = index % bw;
        const y = (index - x) / bw;
        x0 = Math.min(x0, x);
        y0 = Math.min(y0, y);
        x1 = Math.max(x1, x);
        y1 = Math.max(y1, y);
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= bw || ny >= bh) continue;
            const next = ny * bw + nx;
            if (mask[next] && !seen[next]) {
              seen[next] = 1;
              stack.push(next);
            }
          }
        }
      }
      out.push({ x0, y0, x1, y1 });
    }
  }
  return out;
}

/**
 * Candidate boxes for a range of frames.
 * @param {import('../../providers/types.mjs').Frame[]} frames
 */
function boxesOf(frames) {
  const w = frames[0].w;
  const h = frames[0].h;
  const usable = frames.filter((frame) => frame.w === w && frame.h === h);
  if (usable.length < 2) return [];
  const grays = usable.map((frame) => toGray(frame));
  const { mean, variance } = temporalStats(grays, w, h);
  const bw = Math.ceil(w / BLOCK);
  const bh = Math.ceil(h / BLOCK);
  const pictureMedian = median(Array.from(mean));
  const stable = new Array(bw * bh).fill(false);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const x0 = bx * BLOCK;
      const y0 = by * BLOCK;
      const x1 = Math.min(w, x0 + BLOCK);
      const y1 = Math.min(h, y0 + BLOCK);
      let sum = 0;
      let n = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          sum += variance[y * w + x];
          n++;
        }
      }
      stable[by * bw + bx] = n > 0 && sum / n <= TEMPORAL_MAX;
    }
  }
  /** @type {{ t:number, x:number, y:number, w:number, h:number }[]} */
  const boxes = [];
  for (const frame of usable) {
    const gray = toGray(frame);
    const mask = new Array(bw * bh).fill(false);
    for (let by = 0; by < bh; by++) {
      for (let bx = 0; bx < bw; bx++) {
        const index = by * bw + bx;
        if (!stable[index]) continue;
        const x0 = bx * BLOCK;
        const y0 = by * BLOCK;
        const stats = blockStats(gray, w, h, x0, y0, Math.min(w, x0 + BLOCK), Math.min(h, y0 + BLOCK));
        mask[index] =
          stats.edge >= EDGE_MIN ||
          stats.variance >= CONTRAST_MIN ||
          Math.abs(stats.mean - pictureMedian) >= DISTINCT_MIN;
      }
    }
    for (const component of components(mask, bw, bh)) {
      const x = (component.x0 * BLOCK) / w;
      const y = (component.y0 * BLOCK) / h;
      const bwPx = Math.min(w, (component.x1 + 1) * BLOCK) - component.x0 * BLOCK;
      const bhPx = Math.min(h, (component.y1 + 1) * BLOCK) - component.y0 * BLOCK;
      boxes.push({ t: frame.t, x, y, w: bwPx / w, h: bhPx / h });
    }
  }
  return boxes;
}

/**
 * A band that touches both side edges and nearly spans the picture is layout
 * (a bar or a black border), not a decoration laid over it.
 * @param {{ x:number, y:number, w:number, h:number }} box
 */
function isFrameBand(box) {
  return box.x <= EDGE_TOUCH && box.x + box.w >= 1 - EDGE_TOUCH && box.w >= MIN_FRAME_BAND;
}

/**
 * @param {{ x:number, y:number, w:number, h:number }} box
 */
function kindOf(box) {
  const area = box.w * box.h;
  if (area > 0.15) return 'pip';
  if (box.h <= 0.12 && box.w >= 3 * box.h && box.y + box.h > 0.6) return 'subtitle';
  const corner = box.x < 0.25 || box.x + box.w > 0.75;
  const edge = box.y < 0.3 || box.y + box.h > 0.7;
  if (corner && edge && Math.max(box.w, box.h) <= 0.35) return 'logo';
  return 'sticker';
}

/**
 * @param {import('../../vision/tracks.mjs').Track} track
 */
function describe(track) {
  const { box } = track;
  let shift = 0;
  let sizeChange = 0;
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  for (const item of track.boxes) {
    shift = Math.max(shift, Math.hypot(item.x + item.w / 2 - cx, item.y + item.h / 2 - cy));
    sizeChange = Math.max(
      sizeChange,
      Math.abs(item.w - box.w) / Math.max(1e-6, box.w),
      Math.abs(item.h - box.h) / Math.max(1e-6, box.h),
    );
  }
  const still = shift <= MIN_SHIFT && sizeChange <= MAX_SIZE_CHANGE;
  const animation = still ? 'none' : sizeChange > SCALE_CHANGE ? 'scale' : 'slide';
  const bbox = [box.x, box.y, box.w, box.h].map((v) => R3(v));
  const kindHint = kindOf(box);
  return { static: still, animation, kindHint, bbox };
}

export const overlaysCapability = {
  id: 'overlays',
  version: 1,
  inputs: ['frame'],
  outputs: ['overlays'],
  cost: /** @type {const} */ ('S'),
  confidenceCap: /** @type {const} */ ('estimated'),
  failureModes: ['no-frame-provider', 'no-frames'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    if (!ctx.providers.frame?.frames) {
      return [
        makeRecord(ctx, {
          cap: overlaysCapability,
          confidence: 'unsupported',
          m: { tracks: [], count: 0 },
          warnings: ['no-frame-provider'],
        }),
      ];
    }

    const shots = ctx.derived.get('video.shots');
    const ranges = Array.isArray(shots)
      ? shots.map((shot) => ({
          index: shot.index,
          start: shot.start,
          end: shot.end,
          duration: shot.duration,
        }))
      : [{ index: 0, start: 0, end: ctx.source.duration, duration: ctx.source.duration }];

    /** @type {{ t0:number, t1:number, frames:number, bbox:number[], static:boolean, kindHint:string, animation:string }[]} */
    const tracks = [];
    /** @type {import('../../schema/evidence.mjs').EvidenceRecord[]} */
    const records = [];
    /** @type {Record<string, unknown>[]} */
    const emptyRanges = [];

    for (const range of ranges) {
      const span = Math.max(0, range.end - range.start);
      if (span <= 0) continue;
      // Keep the whole range covered inside the frame cap; a long clip is
      // sampled more coarsely rather than measured only at its start.
      const fps = Math.min(SAMPLE_FPS, MAX_FRAMES / span);
      /** @type {import('../../providers/types.mjs').Frame[]} */
      let frames = [];
      try {
        frames = await ctx.sampleFrames({
          start: range.start,
          end: range.end,
          fps,
          max: MAX_FRAMES,
          width: ANALYSIS_WIDTH,
        });
      } catch {
        frames = [];
      }
      if (frames.length < 2) {
        records.push(
          makeRecord(ctx, {
            cap: overlaysCapability,
            confidence: 'unverified',
            target: { type: /** @type {const} */ ('shot'), shot: range.index, t0: range.start, t1: range.end },
            key: `r${range.index}`,
            m: { frames: frames.length },
            warnings: ['no-frames'],
          }),
        );
        continue;
      }
      const boxes = boxesOf(frames);
      if (!boxes.length) {
        emptyRanges.push(range);
        continue;
      }
      const candidates = clusterBoxes(boxes, { iou: 0.5, gap: 0.5 })
        .filter((track) => track.box.w * track.box.h >= MIN_AREA && track.box.w * track.box.h <= MAX_AREA)
        .filter((track) => track.frames >= MIN_TRACK_FRAMES || frames.length < 2);
      const measured = candidates.filter((track) => !isFrameBand(track.box));
      if (!measured.length && candidates.length) {
        // Only layout-shaped candidates: say the band was seen and rejected.
        records.push(
          makeRecord(ctx, {
            cap: overlaysCapability,
            confidence: 'estimated',
            target: { type: /** @type {const} */ ('shot'), shot: range.index, t0: range.start, t1: range.end },
            key: `band${range.index}`,
            m: { tracks: [], count: 0, rejectedBands: candidates.length },
            warnings: ['full-frame-band'],
          }),
        );
        continue;
      }
      for (const track of measured) {
        const info = describe(track);
        const t0 = Math.max(0, R3(track.t0 - SAMPLE_INTERVAL / 2));
        const t1 = Math.min(ctx.source.duration, R3(track.t1 + SAMPLE_INTERVAL / 2));
        tracks.push({ t0, t1, frames: track.frames, ...info });
        records.push(
          makeRecord(ctx, {
            cap: overlaysCapability,
            confidence: 'estimated',
            target: { type: /** @type {const} */ ('range'), t0, t1 },
            key: `tr${tracks.length - 1}`,
            m: {
              bbox: info.bbox,
              static: info.static,
              kindHint: info.kindHint,
              animation: info.animation,
              frames: track.frames,
            },
            l: { overlay: info.kindHint },
          }),
        );
      }
    }

    if (!tracks.length) {
      ctx.derived.set('video.overlays', []);
      if (!records.length) {
        records.push(
          makeRecord(ctx, {
            cap: overlaysCapability,
            confidence: 'estimated',
            m: { tracks: [], count: 0 },
          }),
        );
      }
      return records;
    }

    ctx.derived.set('video.overlays', tracks);
    return records;
  },
};
