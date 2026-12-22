// @ts-check
/**
 * L0 inspection: what a media file is, without watching or listening to it. One file becomes an asset record (the
 * shape `.film/assets.json` keeps, docs/superpowers/specs/2026-11-20-clip-perception-design.zh-CN.md §4); a folder becomes every media file it
 * holds, with duplicates found by sha256 and a role inferred from its path.
 *
 * Read only: nothing here writes into a project. `manifest.mjs` is the one that writes the manifest.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { loudnessOf } from './loudness.mjs';

/** The media a project may hold: footage, sounds and pictures. */
export const MEDIA_EXT = new Set([
  'mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'ogv',
  'mp3', 'm4a', 'wav', 'aac', 'ogg', 'oga', 'opus', 'flac', 'aif', 'aiff', 'weba',
  'png', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'bmp', 'svg',
]);
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'bmp', 'svg']);
const VIDEO_EXT = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'ogv']);
const AUDIO_EXT = new Set(['mp3', 'm4a', 'wav', 'aac', 'ogg', 'oga', 'opus', 'flac', 'aif', 'aiff', 'weba']);

/** A file's extension, folded, without its dot. */
const extOf = (/** @type {string} */ file) => extname(String(file)).slice(1).toLowerCase();
/** A path as a manifest writes it: `/` everywhere. */
const posix = (/** @type {string} */ path) => String(path).split(sep).join('/');
const isFile = (/** @type {string} */ path) => { try { return statSync(path).isFile(); } catch { return false; } };

/**
 * The role a path suggests, from the folders above it and its own name. Folding case and Unicode first means
 * `Reference/`, `reference/` and `参考/` are the same word. Table order is precedence: a clip in `discard/reference/`
 * is discarded, not a reference.
 *
 * @param {{ path?: string, dir?: string }} [what]
 * @returns {'primary'|'reference'|'example'|'music'|'sfx'|'graphic'|'discard'|'unknown'}
 */
export function inferRole({ path = '', dir } = {}) {
  const text = `${dir ?? ''}/${path}`.normalize('NFKC').toLowerCase().replace(/\\/g, '/');
  for (const row of ROLE_TABLE) {
    if (row.markers.some((re) => re.test(text))) return row.role;
  }
  const ext = extOf(path);
  if (IMAGE_EXT.has(ext)) return 'graphic';
  if (VIDEO_EXT.has(ext)) return 'primary';
  return 'unknown';
}

/** A word a role is named by, with a boundary where its language has spaces (a path is words, not substrings). */
const word = (/** @type {string} */ w) => new RegExp(`(?:^|[^a-z0-9])${w}(?:[^a-z0-9]|$)`);
/** @type {{ role: import('./inspect.mjs').Role, markers: RegExp[] }[]} */
const ROLE_TABLE = [
  { role: 'discard', markers: [word('discards?'), word('discarded'), word('trash'), word('rejects?'), /弃用/, /废弃/, /废片/] },
  { role: 'reference', markers: [word('references?'), /参考/] },
  { role: 'example', markers: [word('examples?'), word('samples?'), word('tutorials?'), word('demos?'), /示例/, /教程/, /演示/, /范例/] },
  { role: 'music', markers: [word('music'), word('bgm'), word('soundtrack'), word('score'), /音乐/, /配乐/] },
  { role: 'sfx', markers: [word('sfx'), word('fx'), word('sound[- ]?effects?'), /音效/] },
];

/** @typedef {'primary'|'reference'|'example'|'music'|'sfx'|'graphic'|'discard'|'unknown'} Role */

/**
 * @typedef {object} AssetRecord The manifest's one asset (docs/superpowers/specs/2026-11-20-clip-perception-design.zh-CN.md §4)
 * @property {string} id
 * @property {string} path relative to the project, `/` separated (a single file keeps the path it was given)
 * @property {string} sha256
 * @property {Role} role
 * @property {'unknown'|'camera'|'screen'|'generated'} origin
 * @property {'unknown'|'owned'|'licensed'|'public-domain'|'restricted'} rights
 * @property {number|null} duration seconds; 0 for a still
 * @property {number} width
 * @property {number} height
 * @property {number|null} fps
 * @property {{ codec: string, bitrate: number|null }} [video]
 * @property {{ codec: string, channels: number|null, sampleRate: number|null, loudness?: number, peak?: number }} [audio]
 * @property {boolean} hasAudio
 * @property {Array<{ in: number, out: number, keyframe?: string, score?: number }>} [shots]
 * @property {{ hasSpeech: boolean, language?: string, musicRatio?: number }} [speech]
 * @property {{ syntheticContentDisclosure?: { in: number, out: number, text: string }[], watermark?: boolean, copyrightRisk?: string }} [policy]
 * @property {{ blur?: number, exposure?: number, shake?: number }} [quality]
 */

/**
 * A media file's L0 facts, by ffprobe and a sha256 of its bytes. `audio: true` also measures loudness and true peak
 * with ffmpeg. `sha256`: the digest the caller already knows (a card was stored for this file), so the bytes are not
 * read again. `shots` and `quality` are accepted for the CLI's contract but are L2/P1 work: they are not guessed here.
 * @param {string} file
 * @param {{ shots?: boolean, audio?: boolean, quality?: boolean, id?: string, sha256?: string }} [opts]
 * @returns {Promise<AssetRecord>}
 */
export async function inspectFile(file, { shots: _shots = false, audio: measure = false, quality: _quality = false, id = 'a1', sha256 } = {}) {
  if (!existsSync(file) || !isFile(file)) throw new Error(`${file}: no such file`);
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries',
    'format=duration,bit_rate:stream=index,codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,channels,sample_rate,bit_rate',
    '-of', 'json', file], { encoding: 'utf8', windowsHide: true, maxBuffer: 16 << 20 });
  let info;
  try { info = JSON.parse(probe.stdout); } catch { throw new Error(`ffprobe cannot read ${file}: ${String(probe.stderr ?? '').trim()}`); }
  /** @type {any[]} */
  const streams = Array.isArray(info.streams) ? info.streams : [];
  if (!streams.length && !Number.isFinite(Number(info.format?.duration))) throw new Error(`ffprobe finds no stream in ${file}`);
  const video = streams.find((s) => s.codec_type === 'video');
  const sound = streams.find((s) => s.codec_type === 'audio');
  const still = IMAGE_EXT.has(extOf(file));
  const seconds = Number(info.format?.duration) || Number(video?.duration) || Number(sound?.duration) || 0;
  const [w, h] = video ? [Number(video.width) || 0, Number(video.height) || 0] : [0, 0];
  const fps = video && !still ? rateOf(video.avg_frame_rate) ?? rateOf(video.r_frame_rate) : null;
  const digest = typeof sha256 === 'string' && /^[0-9a-fA-F]{64}$/.test(sha256) ? sha256.toLowerCase() : await sha256Of(file);

  /** @type {AssetRecord} */
  const asset = {
    id,
    path: file,
    sha256: digest,
    role: inferRole({ path: file, dir: dirname(file) }),
    origin: 'unknown',
    rights: 'unknown',
    duration: still ? 0 : seconds || null,
    width: w,
    height: h,
    fps,
    ...(video && !still ? { video: { codec: String(video.codec_name ?? 'unknown'), bitrate: numberOrNull(video.bit_rate) ?? numberOrNull(info.format?.bit_rate) } } : {}),
    ...(sound ? { audio: { codec: String(sound.codec_name ?? 'unknown'), channels: numberOrNull(sound.channels), sampleRate: numberOrNull(sound.sample_rate) } } : {}),
    hasAudio: Boolean(sound),
  };
  if (measure && sound && !still) {
    try {
      const loud = await loudnessOf(file);
      if (asset.audio) {
        asset.audio.loudness = loud.lufs;
        asset.audio.peak = loud.peak;
      }
    } catch { /* ffmpeg could not measure it: the record simply has no loudness */ }
  }
  return asset;
}

/** A frame rate as ffprobe writes it (`30000/1001`), when it is a plausible rate. */
function rateOf(/** @type {unknown} */ value) {
  const [a, b] = String(value ?? '').split('/').map(Number);
  const r = b ? a / b : a;
  return r > 0 && r <= 240 ? r : null;
}
const numberOrNull = (/** @type {unknown} */ v) => (Number.isFinite(Number(v)) ? Number(v) : null);

/**
 * A file's sha256, streaming: footage of any size is read once, in pieces.
 * @param {string} file @returns {Promise<string>}
 */
async function sha256Of(file) {
  const hash = createHash('sha256');
  for await (const piece of createReadStream(file)) hash.update(piece);
  return hash.digest('hex');
}

/**
 * @typedef {object} InspectResult
 * @property {AssetRecord[]} assets
 * @property {{ sha256: string, paths: string[] }[]} duplicates
 * @property {string[]} problems files that could not be inspected, each with why
 */

/**
 * A file or a folder, inspected: every media file under a folder, its path relative to that folder (or to `root`),
 * ids `a1`, `a2`…, and the files that share a sha256. Never writes.
 * @param {string} target
 * @param {{ root?: string, exclude?: string[] }} [opts]
 * @returns {Promise<InspectResult>}
 */
export async function inspectPath(target, { root, exclude = [] } = {}) {
  const abs = resolve(target);
  if (!existsSync(abs)) return { assets: [], duplicates: [], problems: [`${target}: no such file or folder`] };
  if (isFile(abs)) {
    try { return { assets: [await inspectFile(abs)], duplicates: [], problems: [] }; }
    catch (e) { return { assets: [], duplicates: [], problems: [`${target}: ${e instanceof Error ? e.message : String(e)}`] }; }
  }
  const base = resolve(root ?? abs);
  const skip = new Set(['.film', ...exclude]);
  const files = walk(abs, skip).sort();
  /** @type {AssetRecord[]} */
  const assets = [];
  const problems = [];
  for (const file of files) {
    const path = posix(relative(base, file));
    try {
      const asset = await inspectFile(file, { id: `a${assets.length + 1}` });
      asset.path = path;
      assets.push(asset);
    } catch (e) {
      problems.push(`${path}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const bySha = new Map();
  for (const asset of assets) bySha.set(asset.sha256, [...(bySha.get(asset.sha256) ?? []), asset.path]);
  const duplicates = [...bySha].filter(([, paths]) => paths.length > 1).map(([sha256, paths]) => ({ sha256, paths }));
  return { assets, duplicates, problems };
}

/**
 * Every media file under `dir`, in no order, folders named in `skip` left out whole.
 * @param {string} dir @param {Set<string>} skip @returns {string[]}
 */
function walk(/** @type {string} */ dir, /** @type {Set<string>} */ skip) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || skip.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path, skip));
    else if (entry.isFile() && MEDIA_EXT.has(extOf(entry.name))) out.push(path);
  }
  return out;
}
