// Pure-JS DSP base: radix-2 FFT, STFT, flux, RMS, spectral flatness.
// No third-party DSP dependency, no Python.
import { R3 } from '../color/common.mjs';

/** @param {number} n */
export function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/**
 * In-place iterative radix-2 FFT. Length must be a power of two.
 * @param {Float64Array} re
 * @param {Float64Array} im
 */
export function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const vr = re[b] * cr - im[b] * ci;
        const vi = re[b] * ci + im[b] * cr;
        const ur = re[a];
        const ui = im[a];
        re[a] = ur + vr;
        im[a] = ui + vi;
        re[b] = ur - vr;
        im[b] = ui - vi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

/** @param {number} n */
function hann(n) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / Math.max(1, n - 1)));
  return w;
}

/**
 * Mix channels to mono.
 * @param {Float32Array[]} channels
 */
export function mono(channels) {
  if (channels.length === 1) return channels[0];
  const n = Math.max(...channels.map((c) => c.length));
  const out = new Float32Array(n);
  for (const c of channels) for (let i = 0; i < c.length; i++) out[i] += c[i] / channels.length;
  return out;
}

/**
 * Short-time Fourier transform. Returns magnitude frames (bins = size/2).
 * @param {Float32Array} samples
 * @param {{ frameSize?: number, hop?: number, maxFrames?: number }} [opts]
 */
export function stft(samples, { frameSize = 1024, hop = 256, maxFrames = 4096 } = {}) {
  const size = nextPow2(frameSize);
  const n = samples.length;
  if (n < size) {
    const padded = new Float32Array(size);
    padded.set(samples);
    samples = padded;
  }
  const maxHop = Math.max(hop, Math.ceil((samples.length - size) / Math.max(1, maxFrames)));
  const step = nextPow2(maxHop) / 2 >= hop ? maxHop : maxHop;
  const count = Math.max(1, Math.floor((samples.length - size) / step) + 1);
  const win = hann(size);
  const bins = size / 2;
  /** @type {Float32Array[]} */
  const mag = [];
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  for (let f = 0; f < count; f++) {
    const start = f * step;
    for (let i = 0; i < size; i++) {
      re[i] = (samples[start + i] ?? 0) * win[i];
      im[i] = 0;
    }
    fft(re, im);
    const m = new Float32Array(bins);
    for (let b = 0; b < bins; b++) m[b] = Math.hypot(re[b], im[b]) / size;
    mag.push(m);
  }
  return { mag, size, hop: step, frames: count, bins };
}

/** @param {Float32Array} samples */
export function rms(samples) {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / Math.max(1, samples.length));
}

/** @param {number} x */
export function db(x) {
  return x > 0 ? 20 * Math.log10(x) : -Infinity;
}

/**
 * Normalized spectral flux: positive magnitude change between frames.
 * @param {Float32Array[]} mag
 */
export function spectralFlux(mag) {
  const env = new Float32Array(mag.length);
  for (let t = 1; t < mag.length; t++) {
    let sum = 0;
    const a = mag[t];
    const b = mag[t - 1];
    for (let i = 0; i < a.length; i++) {
      const d = a[i] - b[i];
      if (d > 0) sum += d;
    }
    env[t] = sum;
  }
  let max = 0;
  for (const v of env) if (v > max) max = v;
  if (max > 0) for (let i = 0; i < env.length; i++) env[i] /= max;
  return env;
}

/**
 * Spectral flatness of one magnitude frame (0 = tonal, 1 = noise-like).
 * @param {Float32Array} m
 */
export function flatness(m) {
  let logSum = 0;
  let sum = 0;
  for (let i = 1; i < m.length; i++) {
    const v = m[i] + 1e-12;
    logSum += Math.log(v);
    sum += v;
  }
  const n = Math.max(1, m.length - 1);
  const geo = Math.exp(logSum / n);
  const arith = sum / n;
  return arith > 0 ? geo / arith : 0;
}

/**
 * Peak picking on a normalized envelope.
 * @param {Float32Array} env
 * @param {{ delta?: number, waitFrames?: number }} [opts]
 */
export function pickPeaks(env, { delta = 0.08, waitFrames = 3 } = {}) {
  let mean = 0;
  for (const v of env) mean += v;
  mean /= Math.max(1, env.length);
  let variance = 0;
  for (const v of env) variance += (v - mean) ** 2;
  const std = Math.sqrt(variance / Math.max(1, env.length));
  // The absolute floor ignores numerical noise on steady signals: without it a
  // pure tone yields dozens of "onsets" whose flux is only large relative to itself.
  const threshold = Math.max(mean + delta + std * 0.5, delta);
  /** @type {number[]} */
  const peaks = [];
  let last = -waitFrames;
  for (let i = 1; i < env.length - 1; i++) {
    if (env[i] < threshold) continue;
    if (env[i] < env[i - 1] || env[i] < env[i + 1]) continue;
    if (i - last < waitFrames) continue;
    peaks.push(i);
    last = i;
  }
  return peaks;
}

export { R3 };
