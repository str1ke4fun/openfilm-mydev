#!/usr/bin/env node
// Text bench: synthetic captions, stickers, PiP panels and screenshots with
// known boxes, plus an optional real corpus via --manifest. OCR quality is a
// property of the host provider; the synthetic run gates our grouping, box
// measurement and style estimation, and the corpus run gates a real provider.
//
//   node bench/text.mjs [--json out.json]
//   node bench/text.mjs --manifest bench/text-corpus.json --ocr path/to/provider.mjs
//
// An OCR provider module exports `createOcrProvider()` or `ocr` as a function
// `(src, opts) => Promise<{t, text, bbox, confidence}[]>`.
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createBreakdown, createBudget, createFfmpegProviders } from '../src/index.mjs';
import { createSyntheticOcrProvider } from '../src/providers/synthetic.mjs';
import { charAccuracy, round } from './metrics.mjs';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const W = 160;
const H = 90;
const DURATION = 6;
const MIN_CHAR_ACCURACY = 0.85;
const MIN_BBOX_IOU = 0.7;
const MIN_PURITY = 0.8;
const MAX_FONT_ERROR = 0.2;

function field(x, y) {
  return (
    0.5 +
    0.18 * Math.sin(x * 0.31 + y * 0.13) +
    0.12 * Math.sin(x * 0.11 - y * 0.27 + 1.3) +
    0.08 * Math.cos(x * 0.57 + y * 0.43)
  );
}

/**
 * @param {number[]} a
 * @param {number[]} b
 */
function boxIou(a, b) {
  const x0 = Math.max(a[0], b[0]);
  const y0 = Math.max(a[1], b[1]);
  const x1 = Math.min(a[0] + a[2], b[0] + b[2]);
  const y1 = Math.min(a[1] + a[3], b[1] + b[3]);
  const overlap = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  const union = a[2] * a[3] + b[2] * b[3] - overlap;
  return union > 0 ? overlap / union : 0;
}

/**
 * @param {{ t0:number, t1:number, text:string, bbox:number[] }[]} predicted
 * @param {{ t0:number, t1:number, text:string, bbox:number[] }[]} truth
 */
function scoreCaptions(predicted, truth) {
  const used = new Set();
  let accuracy = 0;
  let iou = 0;
  let matched = 0;
  for (const wanted of truth) {
    let best = -1;
    let bestOverlap = 0;
    for (let i = 0; i < predicted.length; i++) {
      if (used.has(i)) continue;
      const overlap = Math.max(0, Math.min(predicted[i].t1, wanted.t1) - Math.max(predicted[i].t0, wanted.t0));
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        best = i;
      }
    }
    if (best >= 0) {
      used.add(best);
      matched++;
      accuracy += charAccuracy(predicted[best].text, wanted.text);
      iou += boxIou(predicted[best].bbox ?? [0, 0, 0, 0], wanted.bbox);
    }
  }
  let pure = 0;
  for (const track of predicted) {
    const touching = truth.filter(
      (wanted) => Math.min(track.t1, wanted.t1) - Math.max(track.t0, wanted.t0) > 0.1,
    );
    if (touching.length === 1 && charAccuracy(track.text, touching[0].text) >= 0.8) pure++;
  }
  return {
    accuracy: truth.length ? accuracy / truth.length : 1,
    bboxIou: truth.length ? iou / truth.length : 1,
    purity: predicted.length ? pure / predicted.length : truth.length ? 0 : 1,
    matched,
  };
}

/**
 * A panning background with one static panel.
 * @param {number[]} bbox
 * @param {'text'|'plain'} [style]
 */
function makeFrameProvider(bbox, style = 'plain') {
  const frame = (t) => {
    const rgb = new Uint8Array(W * H * 3);
    const x0 = Math.round(bbox[0] * W);
    const y0 = Math.round(bbox[1] * H);
    const x1 = Math.round((bbox[0] + bbox[2]) * W);
    const y1 = Math.round((bbox[1] + bbox[3]) * H);
    const barY = Math.round((y0 + y1) / 2);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const p = (y * W + x) * 3;
        let v = field(x - 20 * t, y);
        if (x >= x0 && x < x1 && y >= y0 && y < y1) {
          const border = x < x0 + 2 || x >= x1 - 2 || y < y0 + 2 || y >= y1 - 2;
          const glyph = style === 'text' && Math.abs(y - barY) <= 1 && x > x0 + 3 && x < x1 - 3;
          v = border ? 0.06 : glyph ? 0.95 : 0.72;
        }
        const byte = Math.round(Math.min(1, Math.max(0, v)) * 255);
        rgb[p] = rgb[p + 1] = rgb[p + 2] = byte;
      }
    }
    return { t, w: W, h: H, rgb };
  };
  return {
    async *frames(src, opts = {}) {
      const start = opts.start ?? 0;
      const end = opts.end ?? src.duration ?? DURATION;
      const fps = opts.fps ?? 8;
      const max = opts.max ?? 48;
      const span = Math.max(1e-3, end - start);
      const count = Math.max(2, Math.min(max, Math.round(span * fps) + 1));
      for (let i = 0; i < count; i++) yield frame(start + (span * i) / (count - 1));
    },
  };
}

/** @param {string} name */
function sourceOf(name) {
  return {
    schema: 'source-ref/0',
    id: name,
    uri: `file:///${name}`,
    sha256: '0'.repeat(64),
    duration: DURATION,
    tech: { fps: 30, width: W, height: H },
  };
}

/**
 * Five captions, one of them deliberately degraded (one dropped character and
 * a 1% box shift) so the metrics are exercised rather than assumed.
 */
function subtitleCases() {
  const base = [
    { text: '字幕示例文字', bbox: [0.3, 0.78, 0.4, 0.12] },
    { text: '第二句字幕', bbox: [0.25, 0.78, 0.5, 0.12] },
    { text: 'Third caption here', bbox: [0.2, 0.78, 0.6, 0.12] },
    { text: '字幕示例文字', bbox: [0.3, 0.78, 0.4, 0.12] },
    { text: '第五行字幕内容', bbox: [0.28, 0.78, 0.44, 0.12] },
  ];
  return base.map((item, index) => {
    const degraded = index === 3;
    const predicted = degraded
      ? '字幕示例文'
      : item.text;
    const bbox = degraded ? [item.bbox[0] + 0.01, item.bbox[1] - 0.01, item.bbox[2], item.bbox[3]] : item.bbox;
    return {
      name: `sub-${index + 1}`,
      kind: 'subtitle',
      truth: { text: item.text, bbox: item.bbox, t0: 0.5, t1: 5.5 },
      ocr: { text: predicted, bbox, t0: 0.5, t1: 5.5 },
      providers: {
        ...makeFrameProvider(item.bbox, 'text'),
        ...createSyntheticOcrProvider({
          tracks: [{ t0: 0.5, t1: 5.5, text: predicted, bbox, confidence: 0.94 }],
        }),
      },
    };
  });
}

/**
 * @param {'sticker'|'pip'|'screenshot'} kind
 */
function overlayCases(kind) {
  const boxes = {
    sticker: [
      [0.72, 0.08, 0.2, 0.2],
      [0.06, 0.08, 0.22, 0.18],
      [0.7, 0.64, 0.22, 0.22],
      [0.06, 0.66, 0.18, 0.2],
      [0.38, 0.06, 0.24, 0.18],
    ],
    pip: [
      [0.06, 0.08, 0.4, 0.4],
      [0.54, 0.08, 0.4, 0.4],
      [0.06, 0.5, 0.36, 0.4],
      [0.58, 0.52, 0.36, 0.38],
      [0.3, 0.3, 0.4, 0.4],
    ],
    screenshot: [
      [0.08, 0.08, 0.5, 0.45],
      [0.4, 0.1, 0.52, 0.45],
      [0.1, 0.5, 0.5, 0.42],
      [0.45, 0.48, 0.48, 0.42],
      [0.2, 0.2, 0.56, 0.44],
    ],
  }[kind];
  return boxes.map((bbox, index) => ({
    name: `${kind}-${index + 1}`,
    kind,
    truth: { bbox, t0: 0.5, t1: 5.5 },
    providers: { ...makeFrameProvider(bbox, 'plain') },
  }));
}

/**
 * @param {string} modulePath
 */
async function loadOcrProvider(modulePath) {
  const mod = await import(pathToFileURL(path.resolve(modulePath)).href);
  const factory = mod.createOcrProvider ?? mod.default;
  const value = typeof factory === 'function' ? await factory() : factory;
  if (typeof value === 'function') return value;
  if (typeof value?.ocr === 'function') return value.ocr;
  throw new Error(`${modulePath} does not export an OCR function`);
}

/**
 * @param {string} manifestPath
 */
async function loadManifest(manifestPath) {
  const abs = path.resolve(manifestPath);
  const dir = path.dirname(abs);
  const manifest = JSON.parse(await fs.readFile(abs, 'utf8'));
  const clips = Array.isArray(manifest.clips) ? manifest.clips : [];
  return Promise.all(
    clips.map(async (clip) => {
      const media = path.resolve(dir, clip.path);
      let present = true;
      try {
        await fs.access(media);
      } catch {
        present = false;
      }
      return {
        name: clip.name ?? clip.path,
        media,
        present,
        duration: Number(clip.duration) || 0,
        captions: Array.isArray(clip.truth?.captions) ? clip.truth.captions : [],
        source: {
          schema: 'source-ref/0',
          id: clip.path,
          uri: pathToFileURL(media).href,
          sha256: String(clip.sha256 ?? '0'.repeat(64)).toLowerCase(),
          duration: Number(clip.duration) || 0,
          tech: clip.tech ?? {},
        },
      };
    }),
  );
}

const main = async () => {
  const jsonPath = arg('json');
  const manifestPath = arg('manifest');
  const ocrModule = arg('ocr');
  const budget = createBudget({ level: 'L' });

  /** @type {any[]} */
  const cases = [];
  let accuracySum = 0;
  let iouSum = 0;
  let puritySum = 0;
  let captionClips = 0;
  let uniqueIds = true;
  let fontErrorMax = 0;

  for (const item of subtitleCases()) {
    const engine = createBreakdown({ providers: { frame: item.providers } });
    const source = sourceOf(item.name);
    const { records } = await engine.probe('ocr', { source, budget });
    const predicted = records
      .filter((record) => record.target?.type === 'range')
      .map((record) => ({ t0: record.target.t0 ?? 0, t1: record.target.t1 ?? 0, text: record.m.text, bbox: record.m.bbox }));
    if (new Set(records.map((record) => record.evidenceId)).size !== records.length) uniqueIds = false;
    const score = scoreCaptions(predicted, [item.truth]);
    accuracySum += score.accuracy;
    iouSum += score.bboxIou;
    puritySum += score.purity;
    captionClips++;

    const packaged = await engine.probe('packaging', { source, budget });
    const fontPx = packaged.records[0]?.md?.fontPx ?? 0;
    const expected = item.truth.bbox[3] * H * 0.85;
    const fontError = expected ? Math.abs(fontPx - expected) / expected : 0;
    fontErrorMax = Math.max(fontErrorMax, fontError);

    cases.push({
      name: item.name,
      kind: 'ocr',
      accuracy: round(score.accuracy),
      bboxIou: round(score.bboxIou),
      purity: round(score.purity),
      fontError: round(fontError),
      position: packaged.records[0]?.md?.position ?? null,
    });
  }

  for (const kind of ['sticker', 'pip', 'screenshot']) {
    for (const item of overlayCases(kind)) {
      const engine = createBreakdown({ providers: { frame: item.providers } });
      const { records } = await engine.probe('overlays', { source: sourceOf(item.name), budget });
      const tracks = records.filter((record) => record.target?.type === 'range');
      let best = 0;
      for (const track of tracks) best = Math.max(best, boxIou(track.m.bbox, item.truth.bbox));
      cases.push({ name: item.name, kind: 'overlay', type: kind, detected: tracks.length > 0, bboxIou: round(best) });
    }
  }

  const overlayCasesRun = cases.filter((item) => item.kind === 'overlay');
  const overlayDetection = overlayCasesRun.length
    ? overlayCasesRun.filter((item) => item.detected).length / overlayCasesRun.length
    : 1;
  const overlayIou = overlayCasesRun.length
    ? overlayCasesRun.reduce((sum, item) => sum + item.bboxIou, 0) / overlayCasesRun.length
    : 0;

  const charAccuracy = round(captionClips ? accuracySum / captionClips : 0);
  const bboxIou = round(captionClips ? iouSum / captionClips : 0);
  const purity = round(captionClips ? puritySum / captionClips : 0);

  let real = null;
  if (manifestPath) {
    const clips = await loadManifest(manifestPath);
    if (!ocrModule) {
      real = { status: 'skipped', reason: 'no-ocr-provider', clips: clips.length };
    } else {
      const ocr = await loadOcrProvider(ocrModule);
      const ffmpeg = createFfmpegProviders();
      const engine = createBreakdown({ providers: { ...ffmpeg, frame: { ...ffmpeg.frame, ocr } } });
      let realAccuracy = 0;
      let realIou = 0;
      let realPurity = 0;
      let measured = 0;
      let missing = 0;
      for (const clip of clips) {
        if (!clip.present) {
          missing++;
          continue;
        }
        const { records } = await engine.probe('ocr', { source: clip.source, budget });
        const predicted = records
          .filter((record) => record.target?.type === 'range')
          .map((record) => ({ t0: record.target.t0 ?? 0, t1: record.target.t1 ?? 0, text: record.m.text, bbox: record.m.bbox }));
        const score = scoreCaptions(predicted, clip.captions);
        realAccuracy += score.accuracy;
        realIou += score.bboxIou;
        realPurity += score.purity;
        measured++;
      }
      real = {
        status: 'measured',
        clips: clips.length,
        measured,
        missing,
        charAccuracy: measured ? round(realAccuracy / measured) : 0,
        bboxIou: measured ? round(realIou / measured) : 0,
        purity: measured ? round(realPurity / measured) : 0,
      };
      real.passed =
        measured > 0 &&
        real.charAccuracy >= MIN_CHAR_ACCURACY &&
        real.bboxIou >= MIN_BBOX_IOU &&
        real.purity >= MIN_PURITY;
    }
  }

  const gates = {
    charAccuracy: MIN_CHAR_ACCURACY,
    bboxIou: MIN_BBOX_IOU,
    purity: MIN_PURITY,
    fontError: MAX_FONT_ERROR,
  };
  const passed =
    charAccuracy >= MIN_CHAR_ACCURACY &&
    bboxIou >= MIN_BBOX_IOU &&
    purity >= MIN_PURITY &&
    fontErrorMax <= MAX_FONT_ERROR &&
    uniqueIds &&
    (real?.status === 'measured' ? real.passed : true);

  const report = {
    mode: manifestPath ? 'manifest' : 'synthetic',
    cases,
    summary: {
      charAccuracy,
      bboxIou,
      purity,
      uniqueIds,
      fontErrorMax: round(fontErrorMax),
      overlay: { detection: round(overlayDetection), bboxIou: round(overlayIou) },
      real,
      gates,
      passed,
    },
  };

  for (const item of cases) {
    if (item.kind === 'ocr') {
      console.log(
        `${item.name.padEnd(12)} accuracy=${item.accuracy.toFixed(3)} iou=${item.bboxIou.toFixed(3)} ` +
          `purity=${item.purity.toFixed(3)} fontErr=${(item.fontError * 100).toFixed(1)}% position=${item.position}`,
      );
    } else {
      console.log(`${item.name.padEnd(12)} ${item.type.padEnd(10)} detected=${item.detected} iou=${item.bboxIou.toFixed(3)}`);
    }
  }
  console.log(
    `char accuracy ${charAccuracy.toFixed(3)} (min ${MIN_CHAR_ACCURACY}) ` +
      `bbox IoU ${bboxIou.toFixed(3)} (min ${MIN_BBOX_IOU}) ` +
      `purity ${purity.toFixed(3)} (min ${MIN_PURITY}) ` +
      `fontErr ${(fontErrorMax * 100).toFixed(1)}% ` +
      `uniqueIds ${uniqueIds} ` +
      `overlay ${(overlayDetection * 100).toFixed(0)}% iou ${overlayIou.toFixed(3)} -> ${passed ? 'PASS' : 'FAIL'}`,
  );
  if (real?.status === 'measured') {
    console.log(
      `real: ${real.measured}/${real.clips} clips (${real.missing} missing), ` +
        `accuracy ${real.charAccuracy.toFixed(3)} iou ${real.bboxIou.toFixed(3)} purity ${real.purity.toFixed(3)} ` +
        `-> ${real.passed ? 'PASS' : 'FAIL'}`,
    );
  } else if (real) {
    console.log(`real: skipped (${real.reason}); pass --ocr <module> to measure a provider`);
  }

  if (jsonPath) {
    const abs = path.resolve(jsonPath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (!passed) process.exitCode = 1;
};

await main();
