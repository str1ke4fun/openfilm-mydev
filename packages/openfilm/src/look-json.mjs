// @ts-check
/**
 * `look --json`: the film's timeline as a value, and the warnings an agent must act on before it composes. The shape
 * is `look.mjs`'s findings, machine-readable (docs/openfilm-roadmap.zh-CN.md §3.3 M0-2/3):
 *
 *   { ok, version: 1, duration, clips, mix: { lufs, dbtp }, warnings: [{ code, asset?, clip?, t?, message }], files }
 *
 * The warning codes this batch knows are `overlap`, `out-of-range`, `missing-media`, `source-audio-dropped`,
 * `reference-used`, `music-not-analyzed` and `synthetic-disclosure`. Each is a rule over the film.html and the asset
 * manifest: no model is called and no new analysis is made. A disclosure is reported only when a transcript beside the
 * media (its `.vtt`) or the manifest already says one is there.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { clipSpan, kindOf } from './film-doc.mjs';
import { fingerprint } from './media-fingerprint.mjs';
import { fileOf } from './shared.mjs';

/** @typedef {{ code: 'overlap'|'out-of-range'|'missing-media'|'source-audio-dropped'|'reference-used'|'music-not-analyzed'|'synthetic-disclosure', asset?: string, clip?: string, t?: number, text?: string, message: string }} LookWarning */

/**
 * The manifest's assets, or none when the project has no manifest (or it does not read).
 * @param {string} project @returns {any[]}
 */
export function readAssets(project) {
  try {
    const value = JSON.parse(readFileSync(join(resolve(project), '.film', 'assets.json'), 'utf8'));
    return Array.isArray(value?.assets) ? value.assets : [];
  } catch { return []; }
}

/**
 * The `look --json` value, from what look already knows and what `lookWarnings` found.
 * @param {{ ok?: boolean, project?: string, film?: string, duration?: number|null, clips?: any[], mix?: { lufs?: number, peak?: number, dbtp?: number }|null, warnings?: LookWarning[], files?: string[] }} [look]
 */
export function structuredLook({ ok = true, duration = null, clips = [], mix = null, warnings = [], files = [] } = {}) {
  return {
    ok: ok !== false,
    version: 1,
    duration: Number.isFinite(duration) ? duration : null,
    clips: clips.map((clip) => ({
      id: clip.id,
      src: clip.src,
      kind: clip.kind,
      at: clip.at,
      from: clip.from,
      to: clip.to,
      length: clip.length,
      muted: clip.muted,
      track: clip.track,
    })),
    mix: {
      lufs: Number.isFinite(mix?.lufs) ? mix.lufs : null,
      dbtp: Number.isFinite(mix?.dbtp) ? mix.dbtp : Number.isFinite(mix?.peak) ? /** @type {number} */ (mix.peak) : null,
    },
    warnings: warnings.map((w) => {
      /** @type {any} */
      const out = { code: w.code };
      if (w.asset != null) out.asset = w.asset;
      if (w.clip != null) out.clip = w.clip;
      if (Number.isFinite(w.t)) out.t = w.t;
      if (w.text != null) out.text = w.text;
      out.message = w.message;
      return out;
    }),
    files: [...files],
  };
}

/**
 * The coded warnings of a project: clips as the film runs them, then the rules. `doc` is `readFilmFile(...).doc`;
 * `assets` the manifest's assets (readAssets). Nothing writes.
 *
 * @param {{ project: string, film?: string, doc: any, assets?: any[] }} what
 * @returns {Promise<{ clips: any[], warnings: LookWarning[], duration: number|null }>}
 */
export async function lookWarnings({ project, film = 'film.html', doc, assets = [] }) {
  if (!doc || !Array.isArray(doc.tracks)) return { clips: [], warnings: [], duration: null };
  const root = resolve(project);
  /** @type {Map<string, { duration: number|null, hasVideo: boolean, hasAudio: boolean }|null>} */
  const probes = new Map();
  /** @param {string} file */
  const probeOf = (file) => {
    if (probes.has(file)) return probes.get(file);
    const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', file], { encoding: 'utf8', windowsHide: true });
    let facts = null;
    try {
      const info = JSON.parse(r.stdout);
      facts = {
        duration: Number(info.format?.duration) || null,
        hasVideo: (info.streams ?? []).some((s) => s.codec_type === 'video'),
        hasAudio: (info.streams ?? []).some((s) => s.codec_type === 'audio'),
      };
    } catch { /* missing or unreadable: missing-media says so */ }
    probes.set(file, facts);
    return facts;
  };
  /** The file a clip's src names, or null for an address (which this disk cannot check). */
  const fileFor = (src) => {
    if (typeof src !== 'string' || !src) return null;
    if (/^[a-z][a-z0-9+.-]*:/i.test(src)) return null;
    try { return fileOf(root, film, src); } catch { return resolve(root, src.replace(/^[/\\]+/, '')); }
  };

  const clips = [];
  const warnings = [];
  /** @type {Map<string, { clips: any[], file: string }>} */
  const videos = new Map();
  let duration = 0;

  doc.tracks.forEach((track, ti) => {
    const list = [];
    for (const clip of track.clips ?? []) {
      const kind = kindOf(clip);
      const file = fileFor(clip.src);
      const facts = file && existsSync(file) ? probeOf(file) : null;
      const native = kind === 'video' || kind === 'sound' ? facts?.duration ?? null : null;
      const span = spanOf(clip, native);
      const at = Number.isFinite(clip.at) ? clip.at : 0;
      const muted = clip.volume === 0 || track.muted === true;
      const row = {
        id: clip.id, src: clip.src, kind, at, from: span.from, to: span.to, length: span.length,
        speed: span.speed, muted, track: ti,
      };
      clips.push(row);
      list.push({ clip: row, file, native });
      if (at + (span.length ?? 0) > duration) duration = at + (span.length ?? 0);
      if (file && !existsSync(file)) {
        warnings.push({ code: 'missing-media', clip: clip.id, t: at, message: `${clip.src} is not in the project` });
        continue;
      }
      if (native != null && (span.from < -1e-6 || span.from > native + 0.001 || (span.to != null && span.to > native + 0.001))) {
        warnings.push({ code: 'out-of-range', clip: clip.id, t: span.from, message: `${clip.src} is cut ${formatSpan(span.from, span.to)} but the file is ${native.toFixed(3)} s long` });
      }
      if (kind === 'video' && file) {
        const group = videos.get(file) ?? { clips: [], file };
        group.clips.push(row);
        videos.set(file, group);
      }
    }
    list.sort((a, b) => a.clip.at - b.clip.at);
    for (let i = 1; i < list.length; i += 1) {
      const before = list[i - 1].clip;
      const clip = list[i].clip;
      const end = before.at + (before.length ?? 0);
      if (clip.at < end - 0.001) {
        warnings.push({ code: 'overlap', clip: clip.id, t: clip.at, message: `${clip.id} starts at ${clip.at} s, before ${before.id} ends (${end} s) on track ${ti}` });
      }
    }
  });

  const assetsByFile = new Map(assets.map((asset) => [resolve(root, String(asset.path)), asset]));

  /* source-audio-dropped: a video's own sound exists, every clip of it is silent, and no <audio> of it is in the film */
  const audioUsed = new Set();
  for (const clip of clips) if (clip.kind === 'sound') {
    const file = fileFor(clip.src);
    if (file) audioUsed.add(file);
  }
  for (const [file, group] of videos) {
    const facts = probeOf(file);
    if (!facts?.hasVideo || !facts.hasAudio) continue;
    if (!group.clips.every((clip) => clip.muted)) continue;
    if (audioUsed.has(file)) continue;
    const first = group.clips[0];
    warnings.push({
      code: 'source-audio-dropped', asset: assetsByFile.get(file)?.id, clip: first?.id, t: first?.at,
      message: `${first?.src ?? file} has a sound track, but every clip of it is muted and no <audio> plays it`,
    });
  }

  /* reference-used: a reference/example asset is on the timeline */
  for (const asset of assets) {
    if (!['reference', 'example'].includes(asset.role)) continue;
    const file = resolve(root, String(asset.path));
    const used = clips.find((clip) => fileFor(clip.src) === file);
    if (used) warnings.push({ code: 'reference-used', asset: asset.id, clip: used.id, t: used.at, message: `${asset.path} is a ${asset.role}, not footage: promote it before using it` });
  }

  /* music-not-analyzed: a music asset has no beat map */
  for (const asset of assets) {
    if (asset.role !== 'music') continue;
    const file = resolve(root, String(asset.path));
    if (await hasBeats(root, asset, file)) continue;
    warnings.push({ code: 'music-not-analyzed', asset: asset.id, message: `${asset.path} has no beat map: no cut can claim to be on its beat` });
  }

  /* synthetic-disclosure: only what a transcript or the manifest already says */
  const seen = new Set();
  for (const asset of assets) {
    const assetFile = resolve(root, String(asset.path));
    for (const entry of asset.policy?.syntheticContentDisclosure ?? []) {
      const text = String(entry.text ?? '');
      if (!text || !DISCLOSURE.test(text) || seen.has(`${assetFile}\0${entry.in}\0${text}`)) continue;
      seen.add(`${assetFile}\0${entry.in}\0${text}`);
      warnings.push({ code: 'synthetic-disclosure', asset: asset.id, t: Number(entry.in) || 0, text, message: `synthetic content is declared in ${asset.path}` });
    }
  }
  const transcriptFiles = [...new Set([...clips.map((clip) => fileFor(clip.src)), ...assets.map((asset) => resolve(root, String(asset.path)))].filter(Boolean))];
  for (const file of transcriptFiles) {
    const vtt = `${file.slice(0, file.length - extname(file).length)}.vtt`;
    if (!existsSync(vtt)) continue;
    for (const cue of disclosuresInVtt(readFileSync(vtt, 'utf8'))) {
      const asset = assetsByFile.get(file);
      if (seen.has(`${file}\0${cue.t}\0${cue.text}`)) continue;
      seen.add(`${file}\0${cue.t}\0${cue.text}`);
      warnings.push({ code: 'synthetic-disclosure', asset: asset?.id, t: cue.t, text: cue.text, message: `synthetic content is declared in ${vtt.slice(root.length + 1)}` });
    }
  }

  return { clips, warnings, duration: duration || null };
}

/** A clip's source seconds and film length; a page or a file whose length is unknown still has what it says. */
function spanOf(clip, native) {
  try { return clipSpan(clip, native); }
  catch {
    const time = Array.isArray(clip.time) ? clip.time : [];
    const from = Number.isFinite(time[0]) ? time[0] : 0;
    const to = Number.isFinite(time[1]) ? time[1] : native;
    const speed = Number.isFinite(clip.speed) && clip.speed > 0 ? clip.speed : 1;
    return { from, to, speed, length: to == null ? null : Math.max(0, (to - from) / speed) };
  }
}

function formatSpan(from, to) {
  return to == null ? `from ${from} s` : `${from}–${to} s`;
}

/** Whether a music asset has a beat map: in the manifest, beside its file, or in the analysis cache by fingerprint. */
async function hasBeats(project, asset, file) {
  if (asset.beats || asset.beatMap) return true;
  const stem = file.slice(0, file.length - extname(file).length);
  if (existsSync(`${stem}.beats.json`)) return true;
  const key = await fingerprint(file).catch(() => null);
  return Boolean(key && existsSync(join(project, '.film', 'cache', 'analysis', key, 'beats.json')));
}

/** Text that declares synthetic content. It is read, never inferred: a model is not asked whether audio is synthetic. */
export const DISCLOSURE = /本(?:音频|视频|内容)[^。\n]{0,16}由\s*AI\s*生成|AI[- ]generated|generated by (?:an?\s+)?AI|synthetic(?:ally)?[- ]generated/i;

/**
 * The cues of a WebVTT transcript that declare synthetic content, each with its start in seconds.
 * @param {string} text @returns {{ t: number, text: string }[]}
 */
export function disclosuresInVtt(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const found = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(\d{1,2}):(\d{2}):(\d{2})[.,](\d{1,3})\s+-->\s+/.exec(lines[i].trim());
    if (!m) continue;
    const t = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, '0')) / 1000;
    const said = [];
    for (let j = i + 1; j < lines.length && lines[j].trim() !== ''; j += 1) said.push(lines[j].trim());
    const body = said.join(' ').replace(/<[^>]+>/g, '').trim();
    if (body && DISCLOSURE.test(body)) found.push({ t, text: body });
  }
  return found;
}
