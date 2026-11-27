// `ocr`: turns a provider's per-frame text detections into caption tracks.
// The capability measures nothing itself — it groups what the provider saw.
// Without a provider the answer is unsupported and no frames are decoded.
import { makeRecord } from '../record.mjs';

const SAMPLE_FPS = 4;
const MAX_FRAMES = 240;
const ANALYSIS_WIDTH = 1280;
const MIN_IOU = 0.5;
const MAX_GAP = 0.5;
const TEXT_CHANGE = 0.3;
const LOW_CONFIDENCE = 0.6;

const HAN = /\p{Script=Han}/u;
const LATIN = /\p{Script=Latin}/u;

const R3 = (x) => Math.round(x * 1000) / 1000;

/**
 * @typedef {{ t:number, text:string, bbox:number[], confidence:number }} Detection
 */

/**
 * @param {number[]} a
 * @param {number[]} b
 */
function iou(a, b) {
  const x0 = Math.max(a[0], b[0]);
  const y0 = Math.max(a[1], b[1]);
  const x1 = Math.min(a[0] + a[2], b[0] + b[2]);
  const y1 = Math.min(a[1] + a[3], b[1] + b[3]);
  const overlap = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  const union = a[2] * a[3] + b[2] * b[3] - overlap;
  return union > 0 ? overlap / union : 0;
}

/**
 * Levenshtein distance, two rolling rows.
 * @param {string} a
 * @param {string} b
 */
function editDistance(a, b) {
  const left = Array.from(a);
  const right = Array.from(b);
  if (!left.length) return right.length;
  if (!right.length) return left.length;
  let previous = new Array(right.length + 1);
  for (let j = 0; j <= right.length; j++) previous[j] = j;
  for (let i = 1; i <= left.length; i++) {
    const current = new Array(right.length + 1);
    current[0] = i;
    for (let j = 1; j <= right.length; j++) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
    }
    previous = current;
  }
  return previous[right.length];
}

/**
 * How far one caption is from another, normalized to 0..1.
 * @param {string} a
 * @param {string} b
 */
function textChange(a, b) {
  const length = Math.max(Array.from(a).length, Array.from(b).length);
  return length ? editDistance(a, b) / length : 0;
}

/**
 * @param {string} text
 */
function scriptOf(text) {
  let han = 0;
  let latin = 0;
  for (const char of text) {
    if (HAN.test(char)) han++;
    else if (LATIN.test(char)) latin++;
  }
  if (han && latin) return 'mixed';
  if (han) return 'han';
  if (latin) return 'latin';
  return 'unknown';
}

/**
 * @param {Detection[]} detections
 */
function groupInto(detections) {
  /** @type {Detection[][]} */
  const groups = [];
  for (const detection of detections) {
    let best = -1;
    let bestScore = -1;
    for (let i = 0; i < groups.length; i++) {
      const last = groups[i][groups[i].length - 1];
      if (detection.t - last.t > MAX_GAP) continue;
      const overlap = iou(last.bbox, detection.bbox);
      if (overlap < MIN_IOU) continue;
      if (textChange(last.text, detection.text) > TEXT_CHANGE) continue;
      if (overlap > bestScore) {
        best = i;
        bestScore = overlap;
      }
    }
    if (best >= 0) groups[best].push(detection);
    else groups.push([detection]);
  }
  return groups;
}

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
 * @param {import('../../providers/types.mjs').CapabilityContext} ctx
 * @param {number} start
 * @param {number} end
 */
async function detect(ctx, start, end) {
  const ocr = ctx.providers.frame?.ocr;
  if (!ocr) return [];
  const span = Math.max(0, end - start);
  const fps = Math.min(SAMPLE_FPS, MAX_FRAMES / Math.max(1e-3, span));
  const found = await ocr(ctx.source, { start, end, fps, max: MAX_FRAMES, width: ANALYSIS_WIDTH });
  return Array.isArray(found) ? found : [];
}

export const ocrCapability = {
  id: 'ocr',
  version: 1,
  inputs: ['frame'],
  outputs: ['ocr'],
  cost: /** @type {const} */ ('L'),
  confidenceCap: /** @type {const} */ ('estimated'),
  failureModes: ['no-ocr-provider', 'low-confidence', 'ocr-failed'],
  deps: [],
  /** @param {import('../../providers/types.mjs').CapabilityContext} ctx */
  async run(ctx) {
    if (typeof ctx.providers.frame?.ocr !== 'function') {
      return [
        makeRecord(ctx, {
          cap: ocrCapability,
          confidence: 'unsupported',
          m: { tracks: [], count: 0 },
          warnings: ['no-ocr-provider'],
        }),
      ];
    }

    const shots = ctx.derived.get('video.shots');
    const ranges = Array.isArray(shots)
      ? shots.map((shot) => ({ index: shot.index, start: shot.start, end: shot.end }))
      : [{ index: 0, start: 0, end: ctx.source.duration }];

    /** @type {Detection[]} */
    const detections = [];
    let failed = 0;
    for (const range of ranges) {
      if (!(range.end > range.start)) continue;
      try {
        detections.push(...(await detect(ctx, range.start, range.end)));
      } catch {
        failed++;
      }
    }

    /** @type {Detection[]} */
    const valid = detections
      .filter(
        (item) =>
          typeof item?.text === 'string' &&
          item.text.trim().length > 0 &&
          Array.isArray(item.bbox) &&
          item.bbox.length === 4 &&
          item.bbox.every((v) => Number.isFinite(v)) &&
          Number.isFinite(item.t),
      )
      .sort((a, b) => a.t - b.t);

    /** @type {{ t0:number, t1:number, text:string, bbox:number[], frames:number, perFrameConfidence:number, script:string }[]} */
    const tracks = [];
    /** @type {import('../../schema/evidence.mjs').EvidenceRecord[]} */
    const records = [];

    for (const group of groupInto(valid)) {
      const text = group[group.length - 1].text.trim();
      const bbox = [0, 1, 2, 3].map((i) => R3(median(group.map((item) => item.bbox[i]))));
      const confidence = R3(median(group.map((item) => item.confidence)));
      const script = scriptOf(text);
      const t0 = R3(Math.min(...group.map((item) => item.t)));
      const t1 = R3(Math.max(...group.map((item) => item.t)));
      tracks.push({ t0, t1, text, bbox, frames: group.length, perFrameConfidence: confidence, script });
      records.push(
        makeRecord(ctx, {
          cap: ocrCapability,
          confidence: 'estimated',
          target: { type: /** @type {const} */ ('range'), t0, t1 },
          key: `tr${tracks.length - 1}`,
          m: { text, bbox, frames: group.length, perFrameConfidence: confidence },
          l: { script },
          warnings: confidence < LOW_CONFIDENCE ? ['low-confidence'] : [],
        }),
      );
    }

    ctx.derived.set('text.tracks', tracks);
    if (records.length) return records;
    if (failed && !valid.length) {
      return [
        makeRecord(ctx, {
          cap: ocrCapability,
          confidence: 'unverified',
          m: { tracks: [], count: 0 },
          warnings: ['ocr-failed'],
        }),
      ];
    }
    return [
      makeRecord(ctx, {
        cap: ocrCapability,
        confidence: 'estimated',
        m: { tracks: [], count: 0 },
      }),
    ];
  },
};
