// @ts-check
/**
 * `look --json`: the film's timeline as a value, and the warnings an agent must act on before it composes. The shape
 * is `look.mjs`'s findings, machine-readable (docs/openfilm-roadmap.zh-CN.md §3.3 M0-2/3):
 *
 *   { ok, version: 1, duration, clips, mix: { lufs, dbtp }, warnings: [{ code, asset?, clip?, t?, message }], files }
 *
 * The film-and-asset warning codes are `overlap`, `out-of-range`, `missing-media`, `source-audio-dropped`,
 * `reference-used`, `music-not-analyzed` and `synthetic-disclosure`. Each is a rule over the film.html and the asset
 * manifest: no model is called and no new analysis is made. A disclosure is reported only when a transcript beside the
 * media (its `.vtt`) or the manifest already says one is there.
 *
 * Six range codes read what is already stored instead of measuring again (SPEC-019 §5.6): a clip cut to a range that
 * `probe --range` examined is warned when its stored `range.boundary`/`range.speech` evidence flags an unsafe edge, a
 * cut inside speech or a frame misalignment. A clip that plays a derived asset is warned when the file is gone, when
 * its parent's sha no longer matches the one recorded at creation, or when its generation is 2 or more.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { extname, join, relative, resolve, sep } from 'node:path';
import { filmHashOf, filmRevOf } from './auto-edit/core.mjs';
import { evidenceIdOf, findSubtitles } from './auto-edit/observation.mjs';
import { openDerived } from './derived-store.mjs';
import { clipSpan, kindOf, readFilmFile } from './film-doc.mjs';
import { fingerprint } from './media-fingerprint.mjs';
import { fileOf } from './shared.mjs';

/** @typedef {{ code: 'overlap'|'out-of-range'|'missing-media'|'source-audio-dropped'|'reference-used'|'music-not-analyzed'|'synthetic-disclosure'|'range-boundary-unsafe'|'range-mid-speech'|'range-not-frame-aligned'|'derived-missing'|'derived-parent-changed'|'derived-generation-high', asset?: string, clip?: string, t?: number, text?: string, evidenceId?: string, target?: any, message: string }} LookWarning */

/** `range.boundary` warnings that make a cut unsafe: a mid-shot edge, a fade, a black or frozen frame, a click. */
const UNSAFE_EDGE = new Set(['cuts-shot', 'starts-in-fade', 'ends-in-fade', 'black-start', 'black-end', 'frozen-start', 'frozen-end', 'click-risk']);
const MID_SPEECH = new Set(['starts-mid-speech', 'ends-mid-speech']);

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
 * @param {{ ok?: boolean, project?: string, film?: string, duration?: number|null, clips?: any[], mix?: { lufs?: number, peak?: number, dbtp?: number }|null, warnings?: LookWarning[], files?: string[], filmHash?: string|null, filmRev?: string|null, subtitles?: any[]|null }} [look]
 */
export function structuredLook({ ok = true, project = '', film = 'film.html', duration = null, clips = [], mix = null, warnings = [], files = [], filmHash = null, filmRev = null, subtitles = null } = {}) {
  /* main film content identity: read here when a project is known, null when looking at loose media */
  let hash = filmHash;
  let rev = filmRev;
  /** @type {any[]|null} */
  let subtitleItems = subtitles;
  if (project) {
    if (hash == null) {
      try {
        hash = filmHashOf(readFileSync(join(resolve(project), film), 'utf8'));
        rev = filmRevOf(hash);
      } catch { /* unreadable film: identity stays null */ }
    } else if (rev == null) rev = filmRevOf(hash);
    if (subtitleItems == null) {
      /** @type {any[]} */
      const found = [];
      const seen = new Set();
      const add = (/** @type {any[]} */ items) => {
        for (const item of items) {
          const key = `${item.kind}\0${item.path}\0${item.timeline}`;
          if (seen.has(key)) continue;
          seen.add(key);
          found.push(item);
        }
      };
      add(findSubtitles(project, null).items);
      for (const src of new Set(clips.map((clip) => /** @type {any} */ (clip).src).filter((/** @type {any} */ s) => typeof s === 'string'))) {
        if (!/^[a-z][a-z0-9+.-]*:/i.test(src)) add(findSubtitles(project, src).items.filter((item) => item.kind === 'same-name'));
      }
      subtitleItems = found;
    }
  }
  return {
    ok: ok !== false,
    version: 1,
    duration: Number.isFinite(duration) ? duration : null,
    clips: clips.map((clip) => ({
      id: clip.id,
      explicitId: clip.explicitId === undefined ? true : Boolean(clip.explicitId),
      src: clip.src,
      kind: clip.kind,
      at: clip.at,
      from: clip.from,
      to: clip.to,
      length: clip.length,
      muted: clip.muted,
      track: clip.track,
      source: clip.source ?? clip.src,
      sourceRange: clip.sourceRange !== undefined ? clip.sourceRange : [clip.from ?? null, clip.to ?? null],
      timeline: clip.timeline !== undefined ? clip.timeline : Number.isFinite(clip.at) ? [clip.at, Number.isFinite(clip.length) ? clip.at + clip.length : null] : null,
      ...(clip.sourceTime !== undefined ? { sourceTime: clip.sourceTime } : {}),
    })),
    mix: {
      lufs: Number.isFinite(mix?.lufs) ? /** @type {number} */ (mix?.lufs) : null,
      dbtp: Number.isFinite(mix?.dbtp) ? /** @type {number} */ (mix?.dbtp) : Number.isFinite(mix?.peak) ? /** @type {number} */ (mix?.peak) : null,
    },
    warnings: warnings.map((w) => {
      /** @type {any} */
      const out = { code: w.code };
      if (w.asset != null) out.asset = w.asset;
      if (w.clip != null) out.clip = w.clip;
      if (Number.isFinite(w.t)) out.t = w.t;
      if (w.text != null) out.text = w.text;
      if (w.evidenceId != null) out.evidenceId = w.evidenceId;
      if (w.target != null) out.target = w.target;
      out.message = w.message;
      return out;
    }),
    files: [...files],
    filmHash: hash ?? null,
    filmRev: rev ?? null,
    rev: rev ?? null,
    subtitles: (subtitleItems ?? []).map((item) => ({
      path: item.path,
      kind: item.kind,
      timeline: item.timeline,
      language: item.language ?? null,
      track: item.track ?? null,
      cueCount: item.cueCount ?? 0,
      sample: Array.isArray(item.sample) ? item.sample : [],
      ...(item.media ? { media: item.media } : {}),
    })),
  };
}

/**
 * The coded warnings of a project: clips as the film runs them, then the rules. `doc` is `readFilmFile(...).doc`;
 * `assets` the manifest's assets (readAssets). Nothing writes.
 *
 * @param {{ project: string, film?: string, doc: any, assets?: any[], layout?: any }} what
 * @returns {Promise<{ clips: any[], warnings: LookWarning[], duration: number|null }>}
 */
export async function lookWarnings({ project, film = 'film.html', doc, assets = [], layout = null }) {
  if (!doc || !Array.isArray(doc.tracks)) return { clips: [], warnings: [], duration: null };
  const root = resolve(project);
  /* where each clip's element is in film.html: an id written in the file (explicit) or one assigned by position */
  if (!layout) {
    try { layout = readFilmFile(readFileSync(join(root, film), 'utf8')).layout; } catch { layout = null; }
  }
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
        hasVideo: /** @type {any[]} */ (info.streams ?? []).some((s) => s.codec_type === 'video'),
        hasAudio: /** @type {any[]} */ (info.streams ?? []).some((s) => s.codec_type === 'audio'),
      };
    } catch { /* missing or unreadable: missing-media says so */ }
    probes.set(file, facts);
    return facts;
  };
  /** The file a clip's src names, or null for an address (which this disk cannot check). */
  const fileFor = (/** @type {any} */ src) => {
    if (typeof src !== 'string' || !src) return null;
    if (/^[a-z][a-z0-9+.-]*:/i.test(src)) return null;
    try { return fileOf(root, film, src); } catch { return resolve(root, src.replace(/^[/\\]+/, '')); }
  };

  /** @type {any[]} */
  const clips = [];
  /** @type {LookWarning[]} */
  const warnings = [];
  /** @type {Map<string, { clips: any[], file: string }>} */
  const videos = new Map();
  let duration = 0;

  /* What the cards index and the derivation index already know; both are optional. */
  const known = await knownShas(root);
  /** @type {Map<string, any>} */
  const derivedByPath = new Map();
  try {
    const index = await openDerived(root);
    for (const asset of index.list()) {
      if (asset && typeof asset.path === 'string') derivedByPath.set(resolve(root, asset.path), asset);
    }
  } catch { /* no readable index: no derived warnings */ }

  doc.tracks.forEach((/** @type {any} */ track, /** @type {number} */ ti) => {
    const list = [];
    const places = track.clips ?? [];
    for (let ci = 0; ci < places.length; ci++) {
      const clip = places[ci];
      const kind = kindOf(clip);
      const file = fileFor(clip.src);
      const facts = file && existsSync(file) ? probeOf(file) : null;
      const native = kind === 'video' || kind === 'sound' ? facts?.duration ?? null : null;
      const span = spanOf(clip, native);
      const at = Number.isFinite(clip.at) ? clip.at : 0;
      const muted = clip.volume === 0 || track.muted === true;
      const row = {
        id: clip.id, explicitId: layout?.tracks?.[ti]?.clips?.[ci]?.named ?? true, src: clip.src, kind, at, from: span.from, to: span.to, length: span.length,
        speed: span.speed, muted, track: ti,
      };
      clips.push(row);
      list.push({ clip: row, file, native });
      if (at + (span.length ?? 0) > duration) duration = at + (span.length ?? 0);
      if (file && !existsSync(file)) {
        const derived = derivedByPath.get(file);
        warnings.push(derived
          ? { code: 'derived-missing', asset: derived.id, clip: clip.id, t: at, message: `${derived.path} is a derived asset, but its file is not in the project` }
          : { code: 'missing-media', clip: clip.id, t: at, message: `${clip.src} is not in the project` });
        if (derived) warnings.push(...derivedWarnings(row, derived, known));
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

  /* range warnings: the stored evidence of the span a clip uses, read once per source */
  /** @type {Map<string, any[]>} */
  const evidence = new Map();
  for (const row of clips) {
    if (row.kind !== 'video' && row.kind !== 'sound') continue;
    const file = fileFor(row.src);
    if (!file) continue;
    const sha = known.get(posix(relative(root, file)));
    if (!sha) continue;
    if (!evidence.has(sha)) evidence.set(sha, await rangeRecords(root, sha));
    for (const warning of rangeWarnings(row, /** @type {any[]} */ (evidence.get(sha)))) warnings.push(warning);
  }

  /* derived warnings for a file that is still there; a missing one was reported above */
  for (const row of clips) {
    const file = fileFor(row.src);
    if (!file) continue;
    const derived = derivedByPath.get(file);
    if (!derived || !existsSync(file)) continue;
    for (const warning of derivedWarnings(row, derived, known)) warnings.push(warning);
  }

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
  /** @type {string[]} */
  const transcriptFiles = /** @type {string[]} */ ([...new Set([...clips.map((clip) => fileFor(clip.src)), ...assets.map((asset) => resolve(root, String(asset.path)))].filter(Boolean))]);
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
function spanOf(/** @type {any} */ clip, /** @type {any} */ native) {
  try { return clipSpan(clip, native); }
  catch {
    const time = Array.isArray(clip.time) ? clip.time : [];
    const from = Number.isFinite(time[0]) ? time[0] : 0;
    const to = Number.isFinite(time[1]) ? time[1] : native;
    const speed = Number.isFinite(clip.speed) && clip.speed > 0 ? clip.speed : 1;
    return { from, to, speed, length: to == null ? null : Math.max(0, (to - from) / speed) };
  }
}

function formatSpan(/** @type {number} */ from, /** @type {number|null} */ to) {
  return to == null ? `from ${from} s` : `${from}–${to} s`;
}

/** A project path as the cards index spells it. */
const posix = (/** @type {string} */ path) => path.split(sep).join('/');

/** path → sha256 from `.film/cards.json` and the manifest; either may be absent, and a verified manifest sha works without a cards index. */
async function knownShas(/** @type {string} */ project) {
  /** @type {Map<string, string>} */
  const shas = new Map();
  try {
    const raw = JSON.parse(await readFile(join(project, '.film', 'cards.json'), 'utf8'));
    for (const [path, card] of Object.entries(raw?.media ?? {})) {
      const sha = /** @type {any} */ (card)?.sha256;
      if (typeof sha === 'string') shas.set(posix(path), sha.toLowerCase());
    }
  } catch { /* no cards index: the manifest still carries verified source identity */ }
  try {
    const manifest = JSON.parse(await readFile(join(project, '.film', 'assets.json'), 'utf8'));
    for (const asset of Array.isArray(manifest?.assets) ? manifest.assets : []) {
      const path = asset?.path;
      const sha = asset?.sha256;
      if (typeof path === 'string' && typeof sha === 'string' && !shas.has(posix(path))) shas.set(posix(path), sha.toLowerCase());
    }
  } catch { /* no manifest: only cards identity is available */ }
  return shas;
}

/** Every stored range record of one source; the evidence store's layout is `<sha>/<cap>/<key>.v<n>.json`. */
async function rangeRecords(/** @type {string} */ project, /** @type {string} */ sha) {
  const base = join(project, '.film', 'analysis', sha);
  /** @type {{ record: any, version: number }[]} */
  const found = [];
  let caps;
  try { caps = await readdir(base); } catch { return []; }
  for (const cap of caps) {
    let files;
    try { files = await readdir(join(base, cap)); } catch { continue; }
    /* A set is `<key>.v<n>.json`, and the newest version of a key replaces the older ones. Compare versions as
       numbers: a lexicographic sort puts v10 before v2, and superseded evidence would win. */
    /** @type {Map<string, { name: string, version: number }>} */
    const newest = new Map();
    for (const name of files) {
      if (!name.endsWith('.json')) continue;
      const match = /^(.*)\.v(\d+)\.json$/.exec(name);
      const key = match ? match[1] : name;
      const version = match ? Number(match[2]) : 0;
      const had = newest.get(key);
      if (!had || version > had.version) newest.set(key, { name, version });
    }
    for (const { name, version } of newest.values()) {
      try {
        const set = JSON.parse(await readFile(join(base, cap, name), 'utf8'));
        for (const record of Array.isArray(set?.records) ? set.records : []) {
          if (record?.target?.type === 'range') found.push({ record, version });
        }
      } catch { /* an unreadable set is not a warning */ }
    }
  }
  found.sort((a, b) => b.version - a.version);
  return found.map((entry) => entry.record);
}

/**
 * What stored evidence says about one clip's span: an unsafe edge, a cut inside speech, or a span off the frame grid.
 * A record is matched to the clip by its exact millisecond span; a clip without evidence has no range warning.
 * @param {any} row @param {any[]} records @returns {LookWarning[]}
 */
function rangeWarnings(row, records) {
  const t0 = Number(row.from);
  const t1 = row.to == null ? null : Number(row.to);
  if (!Number.isFinite(t0) || (t1 != null && !Number.isFinite(t1))) return [];
  const matches = (/** @type {any} */ record) => record?.target?.type === 'range'
    && Math.abs(Number(record.target.t0) - t0) <= 0.002
    && (t1 == null || Math.abs(Number(record.target.t1) - t1) <= 0.002);
  /** @type {LookWarning[]} */
  const out = [];

  const boundary = records.find((record) => record.cap === 'range.boundary' && matches(record));
  /* A shot boundary inside the span is not re-measured here: `range.shots` stores it, and `range.boundary` cannot
     claim it without decoding the whole clip (§6.4). Both records describe the same edge. */
  const shots = records.find((record) => record.cap === 'range.shots' && matches(record));
  const edgeWarnings = (/** @type {any} */ record) => (Array.isArray(record?.warnings) ? record.warnings : []);
  const flags = [
    ...edgeWarnings(boundary),
    ...edgeWarnings(shots),
  ].filter((/** @type {string} */ w) => UNSAFE_EDGE.has(w));
  if (shots?.m?.startsMidShot === true || shots?.m?.endsMidShot === true) flags.push('cuts-shot');
  /** The stored evidence that caused a warning, named so it can be looked up and compared. */
  const traced = (/** @type {any} */ record) => {
    const out = {};
    if (record) {
      try { out.evidenceId = evidenceIdOf(record); } catch { /* a record without identity keeps its warning */ }
      if (record.target != null) out.target = record.target;
    }
    return out;
  };
  if (flags.length) {
    out.push({
      code: 'range-boundary-unsafe', clip: row.id, t: t0,
      ...traced(shots?.m?.startsMidShot === true || shots?.m?.endsMidShot === true ? shots : (boundary ?? shots)),
      message: `${row.src} ${formatSpan(t0, t1)} has an unsafe edge (${[...new Set(flags)].join(', ')})`,
    });
  }
  if (boundary) {
    const delta = Number(boundary.m?.deltaMs);
    const offGrid = (Array.isArray(boundary.warnings) ? boundary.warnings : []).includes('range-not-frame-aligned')
      || (Number.isFinite(delta) && delta !== 0);
    if (offGrid) {
      out.push({
        code: 'range-not-frame-aligned', clip: row.id, t: t0, ...traced(boundary),
        message: `${row.src} ${formatSpan(t0, t1)} is not on the frame grid; a render may be off by one frame`,
      });
    }
  }

  const speech = records.find((record) => record.cap === 'range.speech' && matches(record));
  if (speech) {
    const speechFlags = (Array.isArray(speech.warnings) ? speech.warnings : []).filter((/** @type {string} */ w) => MID_SPEECH.has(w));
    const mid = speech.m?.startsMidSpeech === true || speech.m?.endsMidSpeech === true;
    if (speechFlags.length || mid) {
      out.push({
        code: 'range-mid-speech', clip: row.id, t: t0, ...traced(speech),
        message: `${row.src} ${formatSpan(t0, t1)} is cut inside speech; the word may be clipped`,
      });
    }
  }
  return out;
}

/**
 * What the derivation index says about a clip that plays a derived asset: generation 2 or more, or a parent whose sha
 * changed since the file was made.
 * @param {any} row @param {any} asset @param {Map<string, string>} known @returns {LookWarning[]}
 */
function derivedWarnings(row, asset, known) {
  /** @type {LookWarning[]} */
  const out = [];
  if (Number(asset.generation) >= 2) {
    out.push({
      code: 'derived-generation-high', asset: asset.id, clip: row.id, t: row.at,
      message: `${asset.path} is generation ${asset.generation}; the picture has been encoded more than once`,
    });
  }
  const parentSha = known.get(posix(String(asset.derivedFrom?.path ?? '')));
  const creationSha = String(asset.derivedFrom?.sha256 ?? '').toLowerCase();
  if (parentSha && creationSha && parentSha !== creationSha) {
    out.push({
      code: 'derived-parent-changed', asset: asset.id, clip: row.id, t: row.at,
      message: `${asset.derivedFrom.path} changed after ${asset.path} was derived; the file no longer matches its source`,
    });
  }
  return out;
}

/** Whether a music asset has a beat map: in the manifest, beside its file, or in the analysis cache by fingerprint. */
async function hasBeats(/** @type {string} */ project, /** @type {any} */ asset, /** @type {string} */ file) {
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
