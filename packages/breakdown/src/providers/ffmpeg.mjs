// Reference providers backed by the system `ffmpeg`/`ffprobe`. They are optional:
// the package tests use the synthetic providers and never need a media binary.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * @param {string | undefined} uri
 * @returns {string}
 */
function toPath(uri) {
  if (!uri) throw new Error('source.uri is required for the ffmpeg providers');
  if (uri.startsWith('file:')) return fileURLToPath(uri);
  return uri;
}

/**
 * Run a binary, collect stdout/stderr, reject on a non-zero exit.
 * @param {string} bin
 * @param {string[]} args
 * @param {{ collectStdout?: boolean }} [opts]
 */
function run(bin, args, { collectStdout = true } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true });
    /** @type {Buffer[]} */
    const out = [];
    let err = '';
    child.stdout?.on('data', (chunk) => {
      if (collectStdout) out.push(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      err += chunk;
      if (err.length > 1_000_000) err = err.slice(-500_000);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout: Buffer.concat(out), stderr: err });
      else reject(new Error(`${bin} exited ${code}: ${err.slice(-2000)}`));
    });
  });
}

/** @param {string} bin @param {string[]} args */
async function runJson(bin, args) {
  const { stdout } = await run(bin, args);
  return JSON.parse(stdout.toString('utf8'));
}

/** @param {string} rate */
function fpsOf(rate) {
  const [num, den] = rate.split('/').map(Number);
  return num && den ? num / den : undefined;
}

/**
 * @param {any} info
 * @returns {import('../schema/source.mjs').Tech}
 */
export function techFromFfprobe(info) {
  const video = (info.streams ?? []).find((/** @type {any} */ s) => s.codec_type === 'video');
  const audio = (info.streams ?? []).find((/** @type {any} */ s) => s.codec_type === 'audio');
  /** @type {import('../schema/source.mjs').Tech} */
  const tech = {};
  if (video) {
    if (video.width) tech.width = video.width;
    if (video.height) tech.height = video.height;
    const fps = video.avg_frame_rate && video.avg_frame_rate !== '0/0' ? fpsOf(video.avg_frame_rate) : undefined;
    if (fps) tech.fps = Math.round(fps * 1000) / 1000;
    if (video.codec_name) tech.codec = video.codec_name;
    if (video.color_primaries) tech.primaries = video.color_primaries;
    if (video.color_transfer) tech.transfer = video.color_transfer;
    if (video.color_range) tech.range = video.color_range;
    const depth = Number(video.bits_per_raw_sample ?? video.pix_fmt?.match(/p(\d{2})/)?.[1]);
    if (depth) tech.bitDepth = depth;
  }
  if (audio) {
    tech.audio = {
      sr: Number(audio.sample_rate) || 48000,
      ch: Number(audio.channels) || 1,
      ...(audio.codec_name ? { codec: audio.codec_name } : {}),
    };
  }
  return tech;
}

/**
 * @param {{ ffprobe?: string }} [options]
 * @returns {import('../providers/types.mjs').MediaProbe & { full(src: any): Promise<any> }}
 */
export function createFfmpegMediaProbe({ ffprobe = 'ffprobe' } = {}) {
  /** @param {import('../schema/source.mjs').SourceRef} source */
  const full = (source) =>
    runJson(ffprobe, [
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      toPath(source.uri),
    ]);

  return {
    full,
    /** @param {import('../schema/source.mjs').SourceRef} source */
    async probe(source) {
      return techFromFfprobe(await full(source));
    },
  };
}

/**
 * Decode frames to raw RGB24 at a bounded size and rate.
 * @param {{ ffmpeg?: string, width?: number, height?: number, fps?: number }} [options]
 * @returns {import('../providers/types.mjs').FrameProvider}
 */
export function createFfmpegFrameProvider({ ffmpeg = 'ffmpeg', width = 64, height = 36, fps = 2 } = {}) {
  return {
    /**
     * @param {import('../schema/source.mjs').SourceRef} source
     * @param {{ start?: number, end?: number, max?: number, width?: number, height?: number, fps?: number }} [opts]
     */
    async *frames(source, opts = {}) {
      const w = opts.width ?? width;
      const h = opts.height ?? height;
      const rate = opts.fps ?? fps;
      const start = opts.start ?? 0;
      const args = ['-v', 'error', '-nostdin'];
      if (start > 0) args.push('-ss', String(start));
      args.push('-i', toPath(source.uri));
      if (opts.end != null) args.push('-t', String(Math.max(0, opts.end - start)));
      args.push('-vf', `fps=${rate},scale=${w}:${h}:flags=bilinear`, '-pix_fmt', 'rgb24', '-f', 'rawvideo');
      if (opts.max != null) args.push('-frames:v', String(opts.max));
      args.push('-');

      const child = spawn(ffmpeg, args, { windowsHide: true });
      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
        if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
      });
      const frameBytes = w * h * 3;
      /** @type {Buffer} */
      let pending = Buffer.alloc(0);
      let index = 0;
      /** @type {((value?: void) => void) | null} */
      let notify = null;
      let ended = false;
      /** @type {Error | null} */
      let failure = null;

      child.stdout.on('data', (chunk) => {
        pending = Buffer.concat([pending, chunk]);
        if (notify) {
          const n = notify;
          notify = null;
          n();
        }
      });
      child.on('error', (error) => {
        failure = error;
        if (notify) {
          const n = notify;
          notify = null;
          n();
        }
      });
      child.on('close', (code) => {
        if (code !== 0) failure = new Error(`ffmpeg exited ${code}: ${stderr.slice(-2000)}`);
        ended = true;
        if (notify) {
          const n = notify;
          notify = null;
          n();
        }
      });

      try {
        for (;;) {
          while (pending.length < frameBytes) {
            if (failure) throw failure;
            if (ended) return;
            await new Promise((resolve) => {
              notify = () => resolve(undefined);
            });
          }
          const rgb = new Uint8Array(pending.subarray(0, frameBytes));
          pending = pending.subarray(frameBytes);
          yield { t: Math.round((start + index / rate) * 1000) / 1000, w, h, rgb };
          index++;
        }
      } finally {
        child.kill();
      }
    },

    /**
     * Scene cuts via the `scene` score; the first frame is always a cut at 0.
     * @param {import('../schema/source.mjs').SourceRef} source
     * @param {{ threshold?: number }} [opts]
     */
    async scenes(source, { threshold = 0.3 } = {}) {
      const { stderr } = await run(
        ffmpeg,
        [
          '-v',
          'info',
          '-nostdin',
          '-i',
          toPath(source.uri),
          '-filter:v',
          `select='gt(scene,${threshold})',showinfo`,
          '-an',
          '-f',
          'null',
          '-',
        ],
        { collectStdout: false },
      );
      const times = [...stderr.matchAll(/pts_time:\s*([0-9.]+)/g)]
        .map((m) => Math.round(Number(m[1]) * 1000) / 1000)
        .filter((t) => t > 0);
      return [0, ...new Set(times)];
    },
  };
}

/**
 * Decode PCM as Float32 arrays; optionally measure loudness with ebur128.
 * @param {{ ffmpeg?: string, ffprobe?: string }} [options]
 * @returns {import('../providers/types.mjs').AudioProvider}
 */
export function createFfmpegAudioProvider({ ffmpeg = 'ffmpeg', ffprobe = 'ffprobe' } = {}) {
  const probe = createFfmpegMediaProbe({ ffprobe });
  /**
   * Measure loudness with ebur128, optionally over `[start, end)`.
   * @param {import('../schema/source.mjs').SourceRef} source
   * @param {{ start?: number, end?: number }} [opts]
   */
  const measureLoudness = async (source, { start = 0, end } = {}) => {
    const args = ['-nostats', '-nostdin'];
    if (start > 0) args.push('-ss', String(start));
    args.push('-i', toPath(source.uri));
    if (end != null) args.push('-t', String(Math.max(0, end - start)));
    args.push('-af', 'ebur128=peak=true', '-f', 'null', '-');
    const { stderr } = await run(ffmpeg, args, { collectStdout: false });
    const integrated = [...stderr.matchAll(/I:\s*(-?[0-9.]+)\s*LUFS/g)].map((m) => Number(m[1]));
    const peaks = [...stderr.matchAll(/Peak:\s*(-?[0-9.]+)\s*dBFS/g)].map((m) => Number(m[1]));
    const lra = [...stderr.matchAll(/LRA:\s*(-?[0-9.]+)\s*LU/g)].map((m) => Number(m[1]));
    return {
      integratedLufs: integrated.at(-1) ?? Number.NaN,
      truePeakDbfs: peaks.at(-1) ?? Number.NaN,
      lra: lra.at(-1) ?? Number.NaN,
    };
  };
  return {
    /**
     * @param {import('../schema/source.mjs').SourceRef} source
     * @param {{ sr?: number, ch?: number, start?: number, end?: number }} [opts]
     */
    async pcm(source, opts = {}) {
      const sr = opts.sr ?? 48000;
      const ch = opts.ch ?? 1;
      const start = opts.start ?? 0;
      const args = ['-v', 'error', '-nostdin'];
      if (start > 0) args.push('-ss', String(start));
      args.push('-i', toPath(source.uri));
      if (opts.end != null) args.push('-t', String(Math.max(0, opts.end - start)));
      args.push('-vn', '-ac', String(ch), '-ar', String(sr), '-f', 'f32le', '-');
      const { stdout } = await run(ffmpeg, args);
      const samples = new Float32Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.byteLength / 4));
      const frames = Math.floor(samples.length / ch);
      return Array.from({ length: ch }, (_, c) => {
        const out = new Float32Array(frames);
        for (let i = 0; i < frames; i++) out[i] = samples[i * ch + c];
        return out;
      });
    },

    /** @param {import('../schema/source.mjs').SourceRef} source */
    async probe(source) {
      return probe.probe(source);
    },

    /** @param {import('../schema/source.mjs').SourceRef} source */
    async loudness(source) {
      return measureLoudness(source);
    },

    /** @param {import('../schema/source.mjs').SourceRef} source @param {{ start: number, end: number }} opts */
    async loudnessRange(source, opts) {
      return measureLoudness(source, opts);
    },
  };
}

/**
 * All three reference providers in one call.
 * @param {{ ffmpeg?: string, ffprobe?: string, width?: number, height?: number, fps?: number }} [options]
 * @returns {import('../providers/types.mjs').Providers}
 */
export function createFfmpegProviders(options = {}) {
  return {
    frame: createFfmpegFrameProvider(options),
    audio: createFfmpegAudioProvider(options),
    probe: createFfmpegMediaProbe(options),
  };
}
