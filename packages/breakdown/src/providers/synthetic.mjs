// Deterministic synthetic providers. They keep the package testable in an empty
// directory: no ffmpeg, no fixture files, no network.
import { sha256Hex, stableStringify } from '../hash.mjs';

const clampByte = (v) => (v < 0 ? 0 : v > 1 ? 255 : Math.round(v * 255));

/**
 * Default frame pattern: a two-axis gradient with two diagonal color bands.
 * Varied enough to exercise matrix, saturation and curve fitting.
 * @param {number} x
 * @param {number} y
 * @param {number} f
 * @param {number} w
 * @param {number} h
 * @returns {[number, number, number]}
 */
export function defaultPaint(x, y, f, w, h) {
  const u = w > 1 ? x / (w - 1) : 0;
  const v = h > 1 ? y / (h - 1) : 0;
  let r = 0.06 + 0.82 * u;
  let g = 0.07 + 0.78 * v;
  let b = 0.10 + 0.68 * (1 - u);
  if ((x + 2 * y + f) % 11 < 2) {
    r = 0.86;
    g = 0.18;
    b = 0.24;
  }
  if ((x - y + f + 100) % 17 < 2) {
    r = 0.14;
    g = 0.62;
    b = 0.28;
  }
  if ((2 * x + y + f) % 23 < 2) {
    r = 0.22;
    g = 0.30;
    b = 0.88;
  }
  return [r, g, b];
}

/**
 * Build a synthetic frame provider. `transform` lets a test apply a known color
 * treatment so the fitted tree can be checked against it.
 * @param {{
 *   width?: number, height?: number, frames?: number, fps?: number, t0?: number,
 *   paint?: (x: number, y: number, f: number, w: number, h: number) => [number, number, number],
 *   transform?: ((r: number, g: number, b: number) => [number, number, number]) | null,
 *   tech?: Record<string, unknown>
 * }} [options]
 */
export function createSyntheticFrameProvider({
  width = 32,
  height = 18,
  frames = 6,
  fps = 2,
  t0 = 0,
  paint = defaultPaint,
  transform = null,
  tech = {},
} = {}) {
  /** @type {{t: number, w: number, h: number, rgb: Uint8Array}[]} */
  const list = [];
  for (let f = 0; f < frames; f++) {
    const rgb = new Uint8Array(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const base = paint(x, y, f, width, height);
        const out = transform ? transform(base[0], base[1], base[2]) : base;
        const i = (y * width + x) * 3;
        rgb[i] = clampByte(out[0]);
        rgb[i + 1] = clampByte(out[1]);
        rgb[i + 2] = clampByte(out[2]);
      }
    }
    list.push({ t: t0 + f / fps, w: width, h: height, rgb });
  }
  return {
    kind: /** @type {const} */ ('frames'),
    /** @type {import('./types.mjs').FrameProvider['frames']} */
    async *frames(_src, opts = {}) {
      const from = opts.start == null ? 0 : Math.max(0, Math.floor(opts.start * fps));
      const to = opts.end == null ? list.length : Math.min(list.length, Math.ceil(opts.end * fps));
      let n = 0;
      for (let i = from; i < to; i++) {
        if (opts.max != null && n >= opts.max) return;
        yield list[i];
        n++;
      }
    },
    /** @returns {Promise<number[]>} */
    async scenes() {
      return [];
    },
    snapshot: list,
    tech,
  };
}

/**
 * A deterministic OCR provider: one detection per sample inside each labelled
 * track. Tests and benches use it instead of shipping OCR weights.
 * @param {{
 *   tracks?: { t0: number, t1: number, text: string, bbox: [number, number, number, number], confidence?: number }[],
 *   fps?: number, max?: number
 * }} [options]
 */
export function createSyntheticOcrProvider({ tracks = [], fps = 4, max = 240 } = {}) {
  return {
    kind: /** @type {const} */ ('ocr'),
    /** @type {import('./types.mjs').FrameProvider['ocr']} */
    async ocr(_src, opts = {}) {
      const start = opts.start ?? 0;
      const end = opts.end ?? Number.POSITIVE_INFINITY;
      const rate = Math.max(0.1, opts.fps ?? fps);
      const limit = Math.max(1, opts.max ?? max);
      /** @type {{ t:number, text:string, bbox:[number,number,number,number], confidence:number }[]} */
      const out = [];
      for (const track of tracks) {
        const from = Math.max(start, track.t0);
        const to = Math.min(end, track.t1);
        if (to < from) continue;
        const count = Math.floor((to - from) * rate + 1e-6) + 1;
        for (let i = 0; i < count; i++) {
          out.push({
            t: Math.round((from + i / rate) * 1000) / 1000,
            text: track.text,
            bbox: /** @type {[number, number, number, number]} */ ([...track.bbox]),
            confidence: track.confidence ?? 0.95,
          });
          if (out.length >= limit) break;
        }
        if (out.length >= limit) break;
      }
      return out.sort((a, b) => a.t - b.t);
    },
  };
}

/**
 * @param {{ sr?: number, seconds?: number, ch?: number, build?: (ctx: { sr: number, n: number, seconds: number }) => Float32Array[] }} [options]
 */
export function createSyntheticAudioProvider({ sr = 8000, seconds = 6, ch = 1, build } = {}) {
  const n = Math.round(sr * seconds);
  const channels = build ? build({ sr, n, seconds }) : [new Float32Array(n)];
  while (channels.length < ch) channels.push(new Float32Array(channels[0].length));
  const duration = seconds;
  return {
    kind: /** @type {const} */ ('audio'),
    /** @type {import('./types.mjs').AudioProvider['pcm']} */
    async pcm(_src, opts = {}) {
      const start = Math.max(0, Math.round((opts.start ?? 0) * sr));
      const end = Math.min(n, opts.end == null ? n : Math.round(opts.end * sr));
      return channels.map((c) => c.slice(start, end));
    },
    /** @type {import('./types.mjs').AudioProvider['probe']} */
    async probe() {
      return { audio: { sr, ch: channels.length, codec: 'pcm_s16le' } };
    },
    /** @type {import('./types.mjs').AudioProvider['loudness']} */
    async loudness() {
      return loudnessOf(channels, sr);
    },
    channels,
    duration,
  };
}

/**
 * @param {Float32Array[]} channels
 * @param {number} sr
 */
export function loudnessOf(channels, sr) {
  let sum = 0;
  let n = 0;
  let peak = 0;
  for (const c of channels) {
    for (let i = 0; i < c.length; i++) {
      const v = c[i];
      sum += v * v;
      n++;
      const a = Math.abs(v);
      if (a > peak) peak = a;
    }
  }
  const meanSquare = n ? sum / n : 0;
  return {
    integratedLufs: meanSquare > 0 ? -0.691 + 10 * Math.log10(meanSquare) : -Infinity,
    truePeakDbfs: peak > 0 ? 20 * Math.log10(peak) : -Infinity,
    sr,
  };
}

/**
 * @param {number} seconds
 * @param {number} sr
 * @param {number} [ch]
 * @returns {Float32Array[]}
 */
export function silenceChannels(seconds, sr, ch = 1) {
  const n = Math.round(seconds * sr);
  return Array.from({ length: ch }, () => new Float32Array(n));
}

/**
 * @param {{ seconds: number, sr: number, freq?: number, amp?: number, ch?: number, phase?: number }} opts
 * @returns {Float32Array[]}
 */
export function toneChannels({ seconds, sr, freq = 440, amp = 0.5, ch = 1, phase = 0 }) {
  const n = Math.round(seconds * sr);
  const data = new Float32Array(n);
  const fade = Math.max(1, Math.round(sr * 0.005));
  for (let i = 0; i < n; i++) {
    const env = Math.min(1, i / fade, (n - i) / fade);
    data[i] = amp * env * Math.sin((2 * Math.PI * freq * i) / sr + phase);
  }
  return Array.from({ length: ch }, () => data.slice());
}

/**
 * A click train: short decaying bursts on the beat.
 * @param {{ seconds: number, sr: number, bpm?: number, amp?: number, ch?: number, lengthMs?: number }} opts
 * @returns {Float32Array[]}
 */
export function clickChannels({ seconds, sr, bpm = 120, amp = 0.8, ch = 1, lengthMs = 6 }) {
  const n = Math.round(seconds * sr);
  const data = new Float32Array(n);
  const interval = 60 / bpm;
  const len = Math.max(1, Math.round((lengthMs / 1000) * sr));
  for (let beat = 0; ; beat++) {
    const start = Math.round(beat * interval * sr);
    if (start >= n) break;
    for (let i = 0; i < len && start + i < n; i++) {
      data[start + i] += amp * Math.exp(-i / (len / 4)) * Math.sin((2 * Math.PI * 2000 * i) / sr);
    }
  }
  return Array.from({ length: ch }, () => data.slice());
}

/**
 * Mix channel sets by summing and clipping.
 * @param {...Float32Array[]} sets
 * @returns {Float32Array[]}
 */
export function mixChannels(...sets) {
  const length = Math.max(...sets.map((s) => s[0]?.length ?? 0));
  const ch = Math.max(...sets.map((s) => s.length));
  /** @type {Float32Array[]} */
  const out = Array.from({ length: ch }, () => new Float32Array(length));
  for (const set of sets) {
    for (let c = 0; c < set.length; c++) {
      const src = set[c];
      for (let i = 0; i < src.length; i++) {
        const v = out[c][i] + src[i];
        out[c][i] = v > 1 ? 1 : v < -1 ? -1 : v;
      }
    }
  }
  return out;
}

/**
 * Build a valid SourceRef for synthetic material.
 * @param {{ id?: string, duration?: number, seed?: string, tech?: Record<string, unknown> }} [options]
 * @returns {import('../schema/source.mjs').SourceRef}
 */
export function syntheticSource({ id = 'synthetic', duration = 6, seed = id, tech = {} } = {}) {
  return {
    schema: 'source-ref/0',
    id,
    sha256: sha256Hex(stableStringify({ seed })),
    duration,
    tech: /** @type {import('../schema/source.mjs').Tech} */ ({ ...tech }),
  };
}
