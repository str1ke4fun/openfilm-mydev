/**
 * Mechanical observation for auto-edit (SPEC-031 §4, SPEC-029): read-only snapshot, bidirectional range queries,
 * window reads, subtitle discovery, evidence listing and on-demand sampling.
 *
 * Nothing here runs analysis, probes media, opens cards or calls `look`; missing pieces are reported as status,
 * gaps and limitations. Only `sample` may write its cache under `.film/cache/auto-edit/` and decode with ffmpeg
 * when an explicit time or range is requested.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  AutoEditError, FILM_FILE, canonicalJson, contentRevOf, coveredSeconds, filmContentHashOf, filmRevOf, hashCanonical, parseRange, roundSec, sha256Hex, uncoveredRanges,
} from './core.mjs';
import { targetView } from './target.mjs';
import { clipFade, clipKind, clipSpan, fittedFade, kindOf, readFilmFile, sourceAt } from '../film-doc.mjs';
import { cuePlain, readVtt } from '../captions.mjs';
import { readManifest } from '../manifest.mjs';
import { fileOf } from '../shared.mjs';

export const SNAPSHOT_SCHEMA = 'openfilm.snapshot/1';
export const OBSERVATION_SCHEMA = 'openfilm.observation/1';
export const SAMPLE_SCHEMA = 'openfilm.sample/1';
export const EVIDENCE_SCHEMA = 'evidence/0';
const CACHE_DIR = '.film/cache/auto-edit';
const posix = (p) => String(p).split(sep).join('/');
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

/* ── project facts (read-only) ─────────────────────────────────────────────── */

/** @param {string} file @returns {{ status: 'missing' | 'corrupt' | 'ok', value: any }} */
function readJsonRaw(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (error) {
    return { status: /** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT' ? 'missing' : 'corrupt', value: null };
  }
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { status: 'corrupt', value: null };
    return { status: 'ok', value };
  } catch { return { status: 'corrupt', value: null }; }
}

/** Paths and hashes the project already recorded: cards index plus manifest, media.json and library aliases. Never hashes files. */
function projectFacts(root) {
  const cards = readJsonRaw(join(root, '.film', 'cards.json'));
  const manifest = readManifest(root);
  const manifestRaw = readJsonRaw(join(root, '.film', 'assets.json'));
  const manifestStatus = manifestRaw.status === 'missing' ? 'missing'
    : manifestRaw.status === 'corrupt' || !manifest || !Array.isArray(manifest.assets) ? 'corrupt' : 'ok';
  const assets = manifestStatus === 'ok' ? manifest.assets.filter((a) => a && typeof a.path === 'string' && typeof a.id === 'string') : [];
  const mediaRaw = readJsonRaw(join(root, '.film', 'media.json'));
  const libraryRaw = readJsonRaw(join(root, 'assets', 'library.json'));
  /** @type {Map<string, { duration: number | null, sha256: string | null, assetId: string | null, role: string | null, durationSource: string | null }>} */
  const byPath = new Map();
  /** @type {Map<string, string>} */
  const ids = new Map();
  /** @type {Map<string, string[]>} */
  const bySha = new Map();
  /** @type {Map<string, { duration: number | null, sha256: string | null }>} */
  const mediaFiles = new Map();
  /** @type {Map<string, Set<string>>} */
  const libraryAliases = new Map();
  /** @type {Map<string, Set<string>>} */
  const libraryPaths = new Map();
  const normKey = (path) => posix(String(path).trim()).replace(/\\/g, '/').replace(/^\.\//, '');
  const safeRel = (path) => {
    if (typeof path !== 'string' || !path.trim()) return null;
    const clean = normKey(path).split(/[?#]/, 1)[0];
    if (!clean || clean.startsWith('/') || /^[A-Za-z]:\//.test(clean)) return null;
    if (clean.split('/').some((part) => part === '' || part === '.' || part === '..')) return null;
    return clean;
  };
  const add = (/** @type {string} */ path, /** @type {any} */ entry) => {
    const key = normKey(path);
    const had = byPath.get(key) ?? { duration: null, sha256: null, assetId: null, role: null, durationSource: null, fps: null };
    const sha = entry.sha256 ? String(entry.sha256).toLowerCase() : null;
    const duration = Number.isFinite(entry.duration) && entry.duration > 0 ? Number(entry.duration) : null;
    const fps = Number.isFinite(entry.fps) && entry.fps > 0 ? Number(entry.fps) : null;
    const next = {
      duration: had.duration ?? duration,
      sha256: had.sha256 ?? (sha && /^[0-9a-f]{64}$/.test(sha) ? sha : null),
      assetId: had.assetId ?? entry.assetId ?? null,
      role: had.role ?? entry.role ?? null,
      durationSource: had.duration != null ? had.durationSource : (duration != null ? (entry.durationSource ?? 'cards') : null),
      fps: had.fps ?? fps,
    };
    byPath.set(key, next);
    if (next.sha256) {
      const list = bySha.get(next.sha256) ?? [];
      if (!list.includes(key)) list.push(key);
      bySha.set(next.sha256, list);
    }
  };
  for (const [path, card] of Object.entries(cards.value?.media ?? {})) {
    const c = /** @type {any} */ (card);
    add(path, { sha256: c?.sha256, duration: c?.duration, fps: c?.fps, durationSource: 'cards' });
  }
  for (const asset of assets) {
    ids.set(asset.id, posix(asset.path));
    add(asset.path, { sha256: asset.sha256, duration: asset.duration, fps: asset.fps, assetId: asset.id, role: asset.role ?? null, durationSource: 'cards' });
  }
  /* .film/media.json: files maps old/new relative paths to known media facts. */
  const mediaFilesRaw = mediaRaw.value?.files && typeof mediaRaw.value.files === 'object' && !Array.isArray(mediaRaw.value.files)
    ? mediaRaw.value.files : {};
  for (const [path, rawEntry] of Object.entries(mediaFilesRaw)) {
    const key = safeRel(path);
    if (!key || !rawEntry || typeof rawEntry !== 'object') continue;
    const e = /** @type {any} */ (rawEntry);
    const duration = Number.isFinite(e.duration) && e.duration > 0 ? Number(e.duration) : null;
    const sha = typeof e.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(e.sha256) ? e.sha256.toLowerCase() : null;
    mediaFiles.set(key, { duration, sha256: sha });
    add(key, { duration, sha256: sha, durationSource: 'media' });
  }
  /* assets/library.json: entries[] path <-> source aliases (only safe project paths become resolvable). */
  const libraryEntries = libraryRaw.status === 'ok' && libraryRaw.value?.schema === 'openfilm.library/1' && Array.isArray(libraryRaw.value.entries)
    ? libraryRaw.value.entries : [];
  for (const rawEntry of libraryEntries) {
    if (!rawEntry || typeof rawEntry !== 'object') continue;
    const e = /** @type {any} */ (rawEntry);
    const path = safeRel(e.path);
    const source = typeof e.source === 'string' && e.source.trim() ? e.source.trim() : null;
    if (!path || !source) continue;
    const list = libraryAliases.get(source) ?? new Set();
    list.add(path);
    libraryAliases.set(source, list);
    const reverse = libraryPaths.get(path) ?? new Set();
    reverse.add(source);
    libraryPaths.set(path, reverse);
    add(path, { duration: e.duration, sha256: e.sha256, durationSource: 'media' });
  }
  return {
    cards, manifest, manifestRaw, manifestStatus, assets, byPath, ids, bySha,
    mediaRaw, mediaFiles, libraryRaw, libraryEntries, libraryAliases, libraryPaths,
  };
}

/** Run ffprobe for one project file. Injectable runner returns `{status, stdout, stderr, error?}`. */
export function probeMedia(/** @type {string} */ file, { timeoutMs = 5000, runner = null } = {}) {
  const args = ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height,r_frame_rate,duration', '-of', 'json', file];
  let r;
  try {
    r = typeof runner === 'function'
      ? runner(args, { timeoutMs, command: 'ffprobe', file })
      : spawnSync('ffprobe', args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  } catch (error) {
    return { ok: false, error: 'ffprobe-error', message: error instanceof Error ? error.message : String(error), duration: null, streams: [] };
  }
  if (!r || r.error || (typeof r.status === 'number' && r.status !== 0)) {
    const message = r?.error ? (r.error.message ?? String(r.error)) : String(r?.stderr ?? '').trim();
    return { ok: false, error: 'ffprobe-error', message: message || 'ffprobe failed', duration: null, streams: [] };
  }
  try {
    const parsed = JSON.parse(String(r.stdout ?? '{}'));
    const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
    const durations = [Number(parsed?.format?.duration), ...streams.map((/** @type {any} */ st) => Number(st?.duration))].filter((n) => Number.isFinite(n) && n > 0);
    const duration = durations.length ? Math.max(...durations) : null;
    const codec = streams.map((/** @type {any} */ st) => String(st?.codec_type ?? '')).filter(Boolean);
    return { ok: true, duration, streams: codec, video: codec.includes('video'), audio: codec.includes('audio') };
  } catch (error) {
    return { ok: false, error: 'ffprobe-error', message: error instanceof Error ? error.message : String(error), duration: null, streams: [] };
  }
}

/**
 * Resolve a source reference to a canonical project-relative path using SPEC-032 §5.5 order: recorded facts,
 * media.json, library aliases, then ffprobe for an existing safe file. No basename guessing.
 */
export function resolveSourcePath(root, facts, ref, { usageKind = null, requireDuration = false, probe = null } = {}) {
  /** @type {string[]} */
  const attempted = [];
  if (typeof ref !== 'string' || !ref.trim()) return { ok: false, reason: 'invalid-source', attempted };
  const trimmed = ref.trim();
  const cleanQuery = trimmed.split(/[?#]/, 1)[0];
  const cleanRaw = posix(cleanQuery).replace(/\\/g, '/').replace(/^\.\//, '');
  const relSafe = (/** @type {string} */ p) => p && !p.startsWith('/') && !/^[A-Za-z]:\//.test(p) && !p.split('/').some((part) => part === '' || part === '.' || part === '..');
  let clean = cleanRaw;
  const aliasTargets = facts.libraryAliases.get(trimmed) ?? facts.libraryAliases.get(clean) ?? null;
  const hasAlias = Boolean(aliasTargets && aliasTargets.size);
  if (!hasAlias) {
    if (cleanRaw.startsWith('/') || /^[A-Za-z]:\//.test(cleanRaw)) {
      const rel = refPath(root, cleanRaw);
      if (!rel) return { ok: false, reason: 'path-outside-project', attempted: [trimmed] };
      clean = rel;
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(cleanRaw)) {
      return { ok: false, reason: 'external-path', attempted: [trimmed] };
    }
    if (!relSafe(clean)) return { ok: false, reason: 'invalid-path', attempted: [trimmed] };
    attempted.push(clean);
  }
  const factsInfo = facts.byPath.get(clean) ?? null;
  const mediaInfo = facts.mediaFiles.get(clean) ?? null;
  const probeOnce = (/** @type {string} */ abs) => (typeof probe === 'function' ? probe(abs) : probeMedia(abs));
  const durationOf = (/** @type {any} */ info) => (Number.isFinite(info?.duration) && info.duration > 0 ? Number(info.duration) : null);
  const ok = (/** @type {string} */ path, /** @type {string | null} */ durationSource, /** @type {any} */ extra = {}) => ({
    ok: true,
    path,
    sourcePath: path,
    duration: extra.duration ?? facts.byPath.get(path)?.duration ?? facts.mediaFiles.get(path)?.duration ?? null,
    sha256: extra.sha256 ?? facts.byPath.get(path)?.sha256 ?? facts.mediaFiles.get(path)?.sha256 ?? null,
    provenance: {
      duration: durationSource,
      sha256: extra.sha256 ?? facts.byPath.get(path)?.sha256 ?? facts.mediaFiles.get(path)?.sha256 ?? null,
      path,
      ...(extra.aliasOf ? { aliasOf: extra.aliasOf } : {}),
      ...(extra.attempted ? { attempted: extra.attempted } : {}),
    },
    attempted,
  });
  const knownOnline = (/** @type {string} */ path) => facts.byPath.has(path) || facts.mediaFiles.has(path);
  /* (a) cards.json / manifest / assets.json exact key */
  if (factsInfo) {
    const dur = durationOf(factsInfo);
    if (dur != null) return ok(clean, factsInfo.durationSource ?? 'cards');
    if (!requireDuration) return ok(clean, null);
  }
  /* (b) .film/media.json files exact key */
  if (mediaInfo) {
    const dur = durationOf(mediaInfo);
    if (dur != null) return ok(clean, 'media');
    if (!requireDuration) return ok(clean, null);
  }
  /* (c) library.json source alias -> canonical path, then (a)/(b) lookup */
  if (aliasTargets && aliasTargets.size) {
    const compatible = [...aliasTargets].filter((path) => {
      if (!usageKind) return true;
      const entry = facts.libraryEntries.find((/** @type {any} */ e) => e && typeof e.path === 'string' && (posix(e.path) === path || posix(e.path).replace(/^\.\//, '') === path));
      const kind = String(entry?.kind ?? entry?.type ?? entry?.mediaKind ?? '').toLowerCase();
      if (!kind) return true;
      if (usageKind === 'sound') return ['audio', 'sound', 'music', 'voice'].some((k) => kind.includes(k));
      if (usageKind === 'still') return ['image', 'photo', 'picture', 'still'].some((k) => kind.includes(k));
      return ['video', 'movie', 'footage', 'page'].some((k) => kind.includes(k));
    });
    const targets = compatible.length ? compatible : [...aliasTargets];
    if (targets.length > 1) return { ok: false, reason: 'ambiguous-path', attempted: [...attempted, ...targets], candidates: targets };
    const canonical = targets[0];
    attempted.push(canonical);
    const info = facts.byPath.get(canonical) ?? null;
    const media = facts.mediaFiles.get(canonical) ?? null;
    const dur = durationOf(info) ?? durationOf(media);
    const sha = info?.sha256 ?? media?.sha256 ?? null;
    if (dur != null || knownOnline(canonical)) {
      const needsProbe = dur == null && requireDuration && existsSync(join(root, canonical));
      if (needsProbe) {
        const probed = probeOnce(join(root, canonical));
        if (probed.ok && probed.duration != null) return ok(canonical, 'ffprobe', { duration: probed.duration, sha256: sha, aliasOf: trimmed });
        return { ok: false, reason: 'ffprobe-error', attempted, message: probed.message ?? 'ffprobe failed', path: canonical };
      }
      return ok(canonical, dur != null ? 'library-alias' : null, { sha256: sha, aliasOf: trimmed });
    }
    const abs = join(root, canonical);
    if (existsSync(abs)) {
      const probed = probeOnce(abs);
      if (probed.ok && probed.duration != null) return ok(canonical, 'ffprobe', { duration: probed.duration, sha256: sha, aliasOf: trimmed });
      if (requireDuration) return { ok: false, reason: 'ffprobe-error', attempted, message: probed.message ?? 'ffprobe failed', path: canonical };
      return ok(canonical, null, { sha256: sha, aliasOf: trimmed });
    }
    if (!requireDuration) return ok(canonical, null, { sha256: sha, aliasOf: trimmed });
    return { ok: false, reason: 'unresolved-path', attempted, message: `source alias ${trimmed} maps to ${canonical}, which is missing` };
  }
  if (!relSafe(clean)) return { ok: false, reason: 'unresolved-path', attempted, message: `no recorded fact or file for ${trimmed}` };
  /* physical file: stills/pages do not need ffprobe; ordinary media probes for duration when missing. */
  const abs = join(root, clean);
  if (existsSync(abs)) {
    if (usageKind === 'still' || usageKind === 'page') {
      let size = null;
      try { size = statSync(abs).size; } catch { size = null; }
      return ok(clean, null, { sha256: facts.byPath.get(clean)?.sha256 ?? null, ...(size != null ? { size } : {}) });
    }
    const probed = probeOnce(abs);
    if (probed.ok && (probed.duration != null || !requireDuration)) return ok(clean, probed.duration != null ? 'ffprobe' : null, { duration: probed.duration ?? null });
    if (requireDuration) return { ok: false, reason: 'ffprobe-error', attempted, message: probed.message ?? 'ffprobe failed' };
    return ok(clean, null);
  }
  /* unknown direct path: keep historical path resolution when an explicit clip span makes duration unnecessary. */
  if (!requireDuration) return ok(clean, null);
  return { ok: false, reason: 'unresolved-path', attempted, message: `no recorded fact or file for ${trimmed}` };
}

/** All evidence sets of one source sha, newest version per capability key. */
function evidenceSets(root, sha) {
  const base = join(root, '.film', 'analysis', sha);
  /** @type {{ cap: string, key: string, version: number, file: string, source: any, records: any[], relations?: any }[]} */
  const out = [];
  let caps;
  try { caps = readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return out; }
  for (const cap of caps) {
    let files;
    try { files = readdirSync(join(base, cap)); } catch { continue; }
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
        const set = JSON.parse(readFileSync(join(base, cap, name), 'utf8'));
        if (!set || typeof set !== 'object') continue;
        out.push({ cap, key: name.replace(/\.v\d+\.json$|\.json$/, ''), version, file: `${sha}/${cap}/${name}`, source: set.source ?? null, records: Array.isArray(set.records) ? set.records : [], relations: set.relations });
      } catch { /* an unreadable set is reported as missing evidence, not thrown */ }
    }
  }
  return out;
}

function analysisShas(root) {
  try {
    return readdirSync(join(root, '.film', 'analysis'), { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^[0-9a-f]{64}$/.test(e.name)).map((e) => e.name).sort();
  } catch { return []; }
}

/** Stable id for a stored record: its own evidenceId, or a content hash when an old/mock record has none. */
export function evidenceIdOf(record) {
  if (record && typeof record.evidenceId === 'string' && record.evidenceId) return record.evidenceId;
  const { evidenceId: _drop, ...content } = record ?? {};
  return `ev_${sha256Hex(canonicalJson(content)).slice(0, 16)}`;
}

/* ── film model ────────────────────────────────────────────────────────────── */

/** Resolve a clip src or media ref to a project-relative posix path, or null for an address / outside path. */
function refPath(root, ref) {
  if (typeof ref !== 'string' || !ref) return null;
  const clean = ref.split(/[?#]/, 1)[0];
  if (/^[a-z][a-z0-9+.-]*:/i.test(clean)) return null;
  const abs = resolve(root, clean.replace(/^[/\\]+/, ''));
  const rel = posix(resolve(root) === abs ? '' : abs.startsWith(resolve(root) + sep) ? abs.slice(resolve(root).length + 1) : '');
  if (!rel || rel.startsWith('..')) return null;
  return rel;
}

/**
 * Accepts a source reference: asset id, project path, or absolute path inside the project. Throws `invalid-source`
 * (exit 2) when it names nothing.
 */
function sourcePathOf(root, facts, ref) {
  if (typeof ref !== 'string' || !ref.trim()) {
    throw new AutoEditError('invalid-source', 'sourceRef is required', { where: 'sourceRef', expected: 'asset id or project path', actual: ref ?? null, exitCode: 2 });
  }
  const id = facts.ids.get(ref.trim());
  if (id) return id;
  const resolved = resolveSourcePath(root, facts, ref, { requireDuration: false });
  if (resolved.ok) return resolved.path;
  const message = resolved.reason === 'external-path'
    ? `sourceRef must name a project file or asset id, not an address: ${ref}`
    : resolved.reason === 'path-outside-project'
      ? `sourceRef is outside the project: ${ref}`
      : resolved.reason === 'invalid-path'
        ? `sourceRef is not a safe project path: ${ref}`
        : resolved.reason === 'ambiguous-path'
          ? `sourceRef is ambiguous: ${ref} maps to ${(resolved.candidates ?? []).join(', ')}`
          : `sourceRef cannot be resolved: ${ref}`;
  throw new AutoEditError('invalid-source', message, { where: 'sourceRef', actual: ref, exitCode: 2 });
}

/**
 * Expand the film into tracks and clips with raw-precision spans. Unresolved clips (unknown duration, impossible
 * trim, external address) are kept separately with a reason and deduplicated; media is only probed with ffprobe
 * when a recorded fact lacks a duration and the clip needs one.
 */
function buildModel(root, target = 'main', taskId = null, opts = {}) {
  const view = targetView(root, target, { taskId });
  const baseRoot = view.root;
  const facts = projectFacts(baseRoot);
  const parsed = readFilmFile(view.filmText);
  const doc = parsed.doc;
  const tracks = Array.isArray(doc?.tracks) ? doc.tracks : [];
  const probeRaw = typeof opts.probeMedia === 'function' ? opts.probeMedia : null;
  const probeRunner = opts.probeRunner ?? opts.ffprobeRunner ?? null;
  const probeTimeout = Number.isFinite(opts.probeTimeout) ? Number(opts.probeTimeout) : 5000;
  /** @type {Map<string, any>} */
  const probeCache = new Map();
  const probe = (/** @type {string} */ abs) => {
    if (probeCache.has(abs)) return probeCache.get(abs);
    const result = probeRaw
      ? probeRaw(abs)
      : probeMedia(abs, { timeoutMs: probeTimeout, runner: probeRunner });
    probeCache.set(abs, result);
    return result;
  };
  /** @type {{ clipId: string, track: number, trackIndex: number, kind: string | null, src: any, path: string | null, sourcePath: string | null, provenance: any, resolved: boolean, sha256: string | null, at: number, from: number, to: number, speed: number, length: number, end: number, native: number | null, disabled: boolean, muted: boolean, volume: number, trackHidden: boolean, trackMuted: boolean, visibility: string, fade: [number, number] | null, independent: boolean, hasOwnAudio: boolean, audible: boolean, stream: string | null, raw: any, nativeSpan: any }[]} */
  const clips = [];
  /** @type {{ clipId: string, track: number, kind: string | null, src: any, path: string | null, attempted?: string[], at: number, reason: string, message: string, resolved: false, provenance?: any }[]} */
  const unresolved = [];
  /** @type {Set<string>} */
  const unresolvedSeen = new Set();
  const addUnresolved = (/** @type {any} */ item) => {
    const key = `${item.clipId}\0${item.path ?? ''}\0${item.reason}`;
    if (unresolvedSeen.has(key)) return;
    unresolvedSeen.add(key);
    unresolved.push({ ...item, resolved: false });
  };
  const trackRows = [];
  for (let ti = 0; ti < tracks.length; ti += 1) {
    const track = tracks[ti] ?? {};
    const hidden = track.hidden === true;
    const muted = track.muted === true;
    const list = Array.isArray(track.clips) ? track.clips : [];
    let hasPicture = false;
    let hasSound = false;
    for (let ci = 0; ci < list.length; ci += 1) {
      const clip = list[ci] ?? {};
      const kind = kindOf(clip);
      const clipId = typeof clip.id === 'string' && clip.id ? clip.id : `t${ti}c${ci}`;
      const src = clip.src;
      const at = Number.isFinite(clip.at) ? clip.at : 0;
      const disabled = clip.disabled === true;
      const volume = Number.isFinite(clip.volume) ? Number(clip.volume) : 1;
      const isSound = kind === 'sound';
      const hasOwnAudio = isSound || kind === 'video';
      if (kind === 'sound') hasSound = true; else if (kind) hasPicture = true;
      if (kind && !['video', 'sound', 'still', 'page'].includes(kind)) {
        addUnresolved({ clipId, track: ti, kind, src, path: null, at, reason: 'unknown-kind', message: `${clipId}: ${String(src)} is not a video, sound, still or page` });
        continue;
      }
      const hasExplicitSpan = Array.isArray(clip.time) && clip.time.length === 2;
      const requireDuration = kind !== 'still' && kind !== 'page' && !hasExplicitSpan;
      const resolved = resolveSourcePath(baseRoot, facts, src, { usageKind: kind, requireDuration, probe });
      if (!resolved.ok) {
        const where = resolved.attempted?.length ? ` (tried: ${resolved.attempted.join(', ')})` : '';
        addUnresolved({
          clipId, track: ti, kind, src, path: resolved.path ?? (resolved.attempted?.[resolved.attempted.length - 1] ?? null),
          attempted: resolved.attempted ?? [], at, reason: resolved.reason,
          message: `${clipId}: ${resolved.message ?? `source ${String(src)} is unresolved`}${where}`,
          provenance: resolved.path ? { duration: null, path: resolved.path } : null,
        });
        continue;
      }
      const path = resolved.path;
      const info = facts.byPath.get(path);
      const native = info?.duration != null ? Number(info.duration)
        : resolved.duration != null ? Number(resolved.duration) : null;
      const sha256 = resolved.sha256 ?? info?.sha256 ?? null;
      let span;
      try {
        span = clipSpan(clip, native, `clip ${clipId}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const reason = /no length to trim against|has no duration/.test(message) ? 'unknown-duration' : /past the file|starts past|starts below|end after it starts|still has no length/.test(message) ? 'invalid-span' : 'unresolved';
        addUnresolved({ clipId, track: ti, kind, src, path, attempted: resolved.attempted, at, reason, message, provenance: resolved.provenance });
        continue;
      }
      const clipMuted = volume === 0 || track.muted === true || disabled;
      const visibility = track.hidden || disabled ? 'hidden' : 'unknown';
      const independent = isSound && clip.sound !== true;
      const audible = hasOwnAudio && !disabled && !(track.muted === true) && volume > 0;
      clips.push({
        clipId, track: ti, trackIndex: ti, kind, src, path, sourcePath: path, provenance: resolved.provenance,
        resolved: true, sha256, at,
        from: span.from, to: span.to, speed: span.speed, length: span.length, end: at + span.length, native,
        disabled, muted: clipMuted, volume, trackHidden: hidden, trackMuted: muted, visibility,
        fade: fittedFade(clipFade(clip), span.length), independent, hasOwnAudio, audible,
        stream: hasOwnAudio ? 'audio' : (kind === 'video' ? 'video' : null), raw: clip, nativeSpan: span,
      });
    }
    const kind = track.captions ? 'captions' : hasPicture ? 'picture' : hasSound ? 'sound' : 'empty';
    const trackClips = clips.filter((c) => c.track === ti);
    const trackUnresolved = unresolved.filter((u) => u.track === ti);
    trackRows.push({
      index: ti, kind, locked: track.locked === true, hidden, muted,
      stream: kind === 'captions' ? null : hasSound && !hasPicture ? 'audio' : 'video',
      audible: trackClips.some((c) => c.audible) || trackUnresolved.some((u) => ['video', 'sound'].includes(String(u.kind))),
      resolved: trackUnresolved.length === 0,
      counts: { clips: trackClips.length + trackUnresolved.length, resolved: trackClips.length, unresolved: trackUnresolved.length },
      ...(track.captions ? { captions: { src: track.captions.src, kind: track.captions.kind ?? 'captions', srclang: track.captions.srclang ?? null, label: track.captions.label ?? null } } : {}),
      clips: list,
    });
  }
  return { view, root: view.root, facts, parsed, doc, tracks, clips, unresolved, trackRows };
}

/** The row for a at-a-time lookup: topmost active picture clip (highest track index wins). */
function pictureAt(model, t) {
  const active = model.clips.filter((c) => !c.disabled && ['video', 'still', 'page'].includes(String(c.kind))
    && t >= c.at - 1e-9 && t < c.end - 1e-9);
  return active.length ? active[active.length - 1] : null;
}

function frameFor(model, clip, t) {
  const local = Math.max(0, Math.min(clip.length, t - clip.at));
  return {
    time: roundSec(t), clipId: clip.clipId, track: clip.track,
    source: clip.path ?? clip.src, sourceTime: roundSec(sourceAt(clip.nativeSpan, local, clip.raw, clip.native)),
    kind: clip.kind, visibility: clip.visibility,
  };
}

function audioRows(clip, timelineRange, sourceRange) {
  return {
    clipId: clip.clipId, track: clip.track, source: clip.path ?? clip.src,
    sourceRange: sourceRange ? sourceRange.map((v) => roundSec(v)) : null,
    timeline: timelineRange.map((v) => roundSec(v)),
    volume: clip.volume, muted: clip.muted, audible: clip.audible, fade: clip.fade,
    kind: clip.independent ? 'independent' : 'source-track',
  };
}

/** Validate the requested number of neighboring cues; negative and non-integer counts are errors, never clamped. */
function neighborCount(/** @type {unknown} */ value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new AutoEditError('invalid-args', 'neighborCues must be a non-negative integer', { where: 'neighborCues', expected: 'integer >= 0', actual: value, exitCode: 2 });
  }
  return value;
}

/** Filter caption cues by an interval and keep `neighborCues` on each side by original index. */
function sliceCues(vtt, range, neighborCues) {
  const keep = neighborCount(neighborCues);
  const cues = vtt.cues ?? [];
  /** @type {number[]} */
  const hits = [];
  cues.forEach((cue, i) => {
    if (cue.start < range[1] - 1e-9 && cue.end > range[0] + 1e-9) hits.push(i);
  });
  const lo = hits.length ? Math.max(0, hits[0] - keep) : 0;
  const hi = hits.length ? Math.min(cues.length - 1, hits[hits.length - 1] + keep) : -1;
  const out = [];
  for (let i = lo; hi >= 0 && i <= hi; i += 1) {
    const cue = cues[i];
    out.push({ index: i, id: cue.id || null, start: roundSec(cue.start), end: roundSec(cue.end), text: cuePlain(cue.text), neighbor: !hits.includes(i) });
  }
  return out;
}

function readVttFile(file) {
  try {
    const vtt = readVtt(readFileSync(file, 'utf8'));
    return { vtt, error: null };
  } catch (error) {
    return { vtt: null, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Caption paths come from film.html and may point anywhere: only files inside the project are ever read. */
function captionFileOf(root, src) {
  try { return fileOf(root, FILM_FILE, src); } catch { return null; }
}

/* ── subtitles ─────────────────────────────────────────────────────────────── */

/**
 * Discover subtitles for a media file (or the whole film when `mediaRef` is null): explicit caption-track bindings
 * in film.html plus same-name `.vtt` beside the media (`<stem>.vtt`, `<stem>.<lang>.vtt`). No duration threshold
 * and no dependency on look text hints. Synchronous so `look --json` can share it.
 *
 * @param {string} root
 * @param {string | null | undefined} mediaRef project-relative path, absolute path inside the project, or asset id
 * @returns {{ items: { path: string, kind: 'same-name' | 'bound', timeline: 'timeline' | 'source', media?: string | null, language?: string | null, track?: number | null, captionKind?: string, label?: string | null, exists: boolean, cueCount: number, sample: { index: number, id: string | null, start: number, end: number, text: string }[] }[], warnings: string[] }}
 */
export function findSubtitles(root, mediaRef = null) {
  const project = resolve(root);
  const facts = projectFacts(project);
  /** @type {{ path: string, kind: 'same-name' | 'bound', timeline: 'timeline' | 'source', media?: string | null, language?: string | null, track?: number | null, captionKind?: string, label?: string | null, exists: boolean, cueCount: number, sample: any[] }[]} */
  const items = [];
  /** @type {string[]} */
  const warnings = [];
  const seen = new Set();
  const addFile = (item) => {
    const key = `${item.kind}\0${item.path}\0${item.timeline}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push(item);
  };
  const describe = (abs) => {
    if (!existsSync(abs)) return { exists: false, cueCount: 0, sample: [] };
    const read = readVttFile(abs);
    if (!read.vtt) return { exists: true, cueCount: 0, sample: [], error: read.error };
    return {
      exists: true, cueCount: read.vtt.cues.length,
      sample: read.vtt.cues.slice(0, 3).map((cue, i) => ({ index: i, id: cue.id || null, start: roundSec(cue.start), end: roundSec(cue.end), text: cuePlain(cue.text) })),
    };
  };

  /* explicit bindings: caption tracks in the film */
  let doc = null;
  try { doc = readFilmFile(readFileSync(join(project, FILM_FILE), 'utf8')).doc; } catch { /* no film: no bound tracks */ }
  const tracks = Array.isArray(doc?.tracks) ? doc.tracks : [];
  tracks.forEach((track, ti) => {
    const cap = track?.captions;
    if (!cap || typeof cap.src !== 'string') return;
    const abs = captionFileOf(project, cap.src);
    if (!abs) {
      const rel = posix(cap.src.split(/[?#]/, 1)[0]).replace(/^\.\//, '');
      warnings.push(`subtitle file of track ${ti} is outside the project: ${rel}`);
      addFile({
        path: rel, kind: 'bound', timeline: 'timeline', media: null, language: cap.srclang ?? null,
        track: ti, captionKind: cap.kind ?? 'captions', label: cap.label ?? null,
        exists: false, cueCount: 0, sample: [],
      });
      return;
    }
    const rel = refPath(project, abs) ?? posix(cap.src.split(/[?#]/, 1)[0]).replace(/^\.\//, '');
    const factsFile = describe(abs);
    if (!factsFile.exists) warnings.push(`subtitle file of track ${ti} is missing: ${rel}`);
    addFile({
      path: rel, kind: 'bound', timeline: 'timeline', media: null, language: cap.srclang ?? null,
      track: ti, captionKind: cap.kind ?? 'captions', label: cap.label ?? null,
      exists: factsFile.exists, cueCount: factsFile.cueCount, sample: factsFile.sample,
    });
  });

  /* same-name VTT beside the media */
  let mediaPath = null;
  if (mediaRef != null && mediaRef !== '') {
    const id = facts.ids.get(String(mediaRef).trim());
    mediaPath = id ?? refPath(project, String(mediaRef).trim());
    if (!mediaPath) warnings.push(`media ref is not a project path: ${String(mediaRef)}`);
  }
  if (mediaPath) {
    const abs = join(project, mediaPath);
    const absDir = dirname(abs);
    const dirRel = posix(relative(project, absDir));
    const base = posix(abs).slice(posix(abs).lastIndexOf('/') + 1);
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
    if (['vtt'].includes(ext)) warnings.push(`media ref is itself a subtitle: ${mediaPath}`);
    let names = [];
    try { names = readdirSync(absDir); } catch { names = []; }
    const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const exact = new RegExp(`^${escape(stem)}\\.([A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)\\.vtt$`, 'i');
    for (const name of names.sort()) {
      if (name.toLowerCase() === `${stem}.vtt`) {
        const rel = dirRel && dirRel !== '.' ? `${dirRel}/${name}` : name;
        const info = describe(join(project, rel));
        addFile({ path: rel, kind: 'same-name', timeline: 'source', media: mediaPath, language: null, track: null, exists: true, cueCount: info.cueCount, sample: info.sample });
      } else {
        const m = exact.exec(name);
        if (!m) continue;
        const rel = dirRel && dirRel !== '.' ? `${dirRel}/${name}` : name;
        const info = describe(join(project, rel));
        addFile({ path: rel, kind: 'same-name', timeline: 'source', media: mediaPath, language: m[1].toLowerCase(), track: null, exists: true, cueCount: info.cueCount, sample: info.sample });
      }
    }
  }
  return { items, warnings };
}

/* ── snapshot ──────────────────────────────────────────────────────────────── */

function projectIdOf(root, taskId) {
  const meta = readJsonRaw(join(root, '.film', 'project.json'));
  const id = meta.value?.projectId ?? meta.value?.id;
  if (typeof id === 'string' && id) return id;
  if (taskId) {
    const task = readJsonRaw(join(root, '.film', 'auto-edit', 'tasks', String(taskId), 'task.json'));
    if (typeof task.value?.projectId === 'string' && task.value.projectId) return task.value.projectId;
  }
  return `local-${sha256Hex(root).slice(0, 12)}`;
}

function fileDigest(file) {
  try { return `sha256:${sha256Hex(readFileSync(file))}`; } catch { return null; }
}

/**
 * One read-only view of the project at a target: identity, film, tracks, manifest, coverage and per-part statuses.
 * `snapshotId` is derived only from content digests and the query version, so it reproduces across machines; size,
 * mtime and inode never enter it. Nothing is written or analyzed.
 *
 * @param {string} root
 * @param {{ taskId?: string | null, target?: any }} [opts]
 */
export async function readSnapshot(root, { taskId = null, target = 'main', probeMedia: probeMediaFn = null, probeRunner = null, probeTimeout = 5000 } = {}) {
  const model = buildModel(root, target, taskId, { probeMedia: probeMediaFn, probeRunner, probeTimeout });
  const { view, facts } = model;
  const projectRoot = model.root;
  const filmProblems = model.parsed.problems ?? [];
  const duration = model.clips.length ? Math.max(...model.clips.map((c) => c.end)) : 0;
  const usedPaths = [...new Set(model.clips.filter((c) => c.path && !c.disabled).map((c) => /** @type {string} */ (c.path)))];
  const usedClips = model.clips.filter((c) => c.path && !c.disabled);
  const shas = analysisShas(projectRoot);
  const analyzedBySha = new Map(shas.map((sha) => [sha, evidenceSets(projectRoot, sha).length]));
  const usedShas = [...new Set(usedClips.map((c) => c.sha256).filter(Boolean))];
  const measured = usedShas.filter((sha) => (analyzedBySha.get(String(sha)) ?? 0) > 0);
  const media = facts.assets.filter((a) => ['video', 'audio'].includes(String(a.kind ?? (a.hasAudio && !a.video ? 'audio' : 'video')))).map((a) => ({ path: posix(a.path), kind: String(a.kind ?? 'video') }));
  /** @type {Record<string, number>} */
  const counts = { none: 0, running: 0, partial: 0, done: 0, stale: 0, failed: 0 };
  for (const asset of facts.assets) {
    const state = String(facts.cards.value?.media?.[posix(asset.path)]?.state ?? 'none');
    if (state in counts) counts[state] += 1;
  }
  const analyzedCount = media.filter((m) => counts.done > 0 && facts.cards.value?.media?.[m.path]?.state === 'done').length;
  const unanalyzedUsed = usedPaths.filter((path) => {
    const state = String(facts.cards.value?.media?.[path]?.state ?? 'none');
    return state === 'none' || state === 'failed' || state === 'stale';
  }).length;

  /* caption discovery for snapshot coverage */
  const subtitleFiles = new Set();
  for (const track of model.tracks) {
    const cap = track?.captions;
    if (cap && typeof cap.src === 'string') {
      const abs = captionFileOf(projectRoot, cap.src);
      if (abs) subtitleFiles.add(posix(refPath(projectRoot, abs) ?? cap.src));
    }
  }
  for (const path of usedPaths) {
    for (const item of findSubtitles(projectRoot, path).items) if (item.kind === 'same-name') subtitleFiles.add(item.path);
  }

  const evidencePart = {
    status: shas.length ? 'ok' : existsSync(join(projectRoot, '.film', 'analysis')) ? 'empty' : 'missing',
    path: '.film/analysis', sources: shas.length,
    records: shas.reduce((n, sha) => n + (analyzedBySha.get(sha) ?? 0), 0),
  };
  const cardsPart = {
    status: facts.cards.status, path: '.film/cards.json',
    ...(facts.cards.status === 'ok' ? { mediaCount: Object.keys(facts.cards.value?.media ?? {}).length } : {}),
  };
  const indexPath = '.film/analysis/index.json';
  const indexRaw = readJsonRaw(join(projectRoot, indexPath));
  const indexPart = { status: indexRaw.status === 'missing' && evidencePart.status !== 'missing' ? 'missing' : indexRaw.status, path: indexPath };
  const filmPart = { status: filmProblems.length ? 'invalid' : 'ok', path: FILM_FILE, problems: filmProblems };
  const manifestPart = { status: facts.manifestStatus, path: '.film/assets.json', assetCount: facts.assets.length };

  /* content digests only: no size/mtime/inode */
  const manifestDigest = facts.manifestStatus === 'ok'
    ? hashCanonical({ assets: facts.assets.map((a) => ({ id: a.id, path: a.path, sha256: a.sha256 ?? null, role: a.role ?? null, origin: a.origin ?? null, rights: a.rights ?? null, duration: a.duration ?? null, width: a.width ?? null, height: a.height ?? null, fps: a.fps ?? null, hasAudio: a.hasAudio ?? null })) })
    : null;
  const cardsDigest = facts.cards.status === 'ok'
    ? hashCanonical({ media: Object.entries(facts.cards.value?.media ?? {}).map(([path, card]) => ({ path, sha256: /** @type {any} */ (card)?.sha256 ?? null, duration: /** @type {any} */ (card)?.duration ?? null })) })
    : null;
  const evidenceDigest = hashCanonical(shas.map((sha) => ({ sha, sets: evidenceSets(projectRoot, sha).map((s) => ({ cap: s.cap, key: s.key, version: s.version, digest: fileDigest(join(projectRoot, '.film', 'analysis', s.file)) })) })));
  const captionsDigest = hashCanonical([...subtitleFiles].sort().map((file) => [file, fileDigest(join(projectRoot, file))]));
  const targetIdentity = { kind: view.origin.kind, ...(view.origin.kind === 'candidate' ? { id: view.origin.id, taskId: view.origin.taskId ?? null, trialId: view.origin.trialId ?? null } : {}), ...(view.origin.kind === 'artifact' ? { id: view.origin.id, taskId: view.origin.taskId ?? null } : {}) };
  const snapshotId = sha256Hex(canonicalJson({
    schema: SNAPSHOT_SCHEMA, query: 1, target: targetIdentity, filmHash: view.filmHash,
    manifest: manifestDigest, cards: cardsDigest, evidence: evidenceDigest, captions: captionsDigest,
  }));

  const clipView = (/** @type {any} */ c) => ({
    id: c.clipId, track: c.track, kind: c.kind, src: c.src, path: c.path,
    sourcePath: c.sourcePath ?? c.path ?? null,
    provenance: c.provenance ?? null,
    resolved: true,
    stream: c.stream ?? null,
    sourceRange: c.kind === 'still' ? null : [roundSec(c.from), roundSec(c.to)],
    timeline: [roundSec(c.at), roundSec(c.end)], speed: c.speed, disabled: c.disabled,
    visibility: c.visibility, muted: c.muted, audible: c.audible, volume: c.volume,
    fade: c.fade ?? null,
    style: c.raw?.style ?? null, class: c.raw?.class ?? null, attrs: c.raw?.attrs ?? null,
    overrides: c.raw?.overrides ?? null, box: c.raw?.box ?? null, size: c.raw?.size ?? null,
  });
  const unresolvedView = (/** @type {any} */ u) => ({
    id: u.clipId, clipId: u.clipId, track: u.track, kind: u.kind, src: u.src, path: u.path ?? null,
    sourcePath: null, provenance: u.provenance ?? null, resolved: false,
    stream: u.kind === 'sound' ? 'audio' : (u.kind === 'video' ? 'video' : null),
    sourceRange: null, timeline: null, speed: null, disabled: false,
    visibility: 'unknown', muted: false, audible: false, volume: null,
    reason: u.reason, message: u.message, ...(u.attempted?.length ? { attempted: u.attempted } : {}),
  });
  const filmClips = [
    ...model.clips.map(clipView),
    ...model.unresolved.map(unresolvedView),
  ];
  const totalClips = filmClips.length;
  const resolvedCount = model.clips.length;
  const unresolvedCount = model.unresolved.length;
  const tracks = model.trackRows.map((track) => {
    const own = model.clips.filter((c) => c.track === track.index).map(clipView);
    const missing = model.unresolved.filter((u) => u.track === track.index).map(unresolvedView);
    return {
      index: track.index, kind: track.kind, stream: track.stream ?? null,
      locked: track.locked, hidden: track.hidden, muted: track.muted,
      audible: track.audible === true, resolved: missing.length === 0,
      counts: { clips: own.length + missing.length, resolved: own.length, unresolved: missing.length },
      ...(track.captions ? { captions: track.captions } : {}),
      clips: [...own, ...missing],
    };
  });
  const warnings = [];
  if (filmProblems.length) warnings.push({ code: 'film-invalid', message: `${filmProblems.length} film.html problem(s)` });
  if (unresolvedCount) {
    /** @type {Record<string, number>} */
    const reasons = {};
    for (const u of model.unresolved) reasons[u.reason] = (reasons[u.reason] ?? 0) + 1;
    const reasonText = Object.entries(reasons).map(([reason, n]) => `${reason}=${n}`).join(', ');
    warnings.push({ code: 'clip-unresolved', count: unresolvedCount, reasons, message: `${unresolvedCount} clip(s) unresolved (${reasonText})` });
  }

  return {
    schema: SNAPSHOT_SCHEMA,
    snapshotId,
    projectId: projectIdOf(projectRoot, taskId),
    projectRoot,
    filmHash: view.filmHash,
    filmRev: filmRevOf(view.filmHash),
    target: { kind: view.origin.kind, ...(view.origin.kind !== 'main' ? { id: view.origin.id } : {}) },
    film: {
      status: filmProblems.length ? 'invalid' : 'ok',
      hash: view.filmHash, rev: filmRevOf(view.filmHash),
      duration: duration ? roundSec(duration) : 0,
      stage: docStage(model.doc), trackCount: tracks.length, clipCount: totalClips,
      resolvedCount, unresolvedCount,
      clips: filmClips,
      ...(unresolvedCount ? { unresolved: model.unresolved } : {}),
    },
    tracks,
    manifest: {
      status: facts.manifestStatus, path: '.film/assets.json', assetCount: facts.assets.length,
      ...(facts.manifestStatus === 'ok' ? { assets: facts.assets } : {}),
    },
    coverage: {
      duration: duration ? roundSec(duration) : 0,
      clips: { total: totalClips, resolved: resolvedCount, unresolved: unresolvedCount },
      sources: { used: usedPaths.length, withSha: usedShas.length, withoutSha: usedPaths.length - usedShas.length },
      cards: { analyzed: analyzedCount, total: media.length, unanalyzedUsed, counts, index: facts.cards.status },
      evidence: { sources: usedShas.length, measured: measured.length, notMeasured: usedShas.length - measured.length, records: evidencePart.records },
      captions: { tracks: model.tracks.filter((tr) => tr?.captions).length, files: [...subtitleFiles].sort() },
    },
    parts: { film: filmPart, manifest: manifestPart, cards: cardsPart, index: indexPart, evidence: evidencePart },
    ...(warnings.length ? { warnings } : {}),
  };
}

function docStage(doc) {
  const stage = doc?.stage;
  return stage && Number.isFinite(stage.w) && Number.isFinite(stage.h) ? { w: stage.w, h: stage.h } : null;
}

/* ── evidence list ─────────────────────────────────────────────────────────── */

function recordValue(record) {
  const out = {};
  if (record?.m !== undefined) out.m = record.m;
  if (record?.md !== undefined) out.md = record.md;
  if (record?.l !== undefined) out.l = record.l;
  if (record?.r !== undefined) out.r = record.r;
  return out;
}

function targetRangeOf(record) {
  const t = record?.target;
  if (!t || typeof t !== 'object') return null;
  if (t.type === 'range' && Number.isFinite(t.t0) && Number.isFinite(t.t1)) return [t.t0, t.t1];
  if (Number.isFinite(t.t0) && Number.isFinite(t.t1)) return [t.t0, t.t1];
  if (t.type === 'frame' && Number.isFinite(t.t)) return [t.t, t.t];
  return null;
}

function recordStatus(record, set, currentDuration) {
  const warnings = Array.isArray(record?.warnings) ? record.warnings.map(String) : [];
  if (record?.confidence === 'unsupported') return 'unsupported-environment';
  if (warnings.some((w) => /conflict/i.test(w))) return 'conflict';
  if (warnings.some((w) => /stale|expired/i.test(w))) return 'stale';
  const recorded = Number(set?.source?.duration);
  if (Number.isFinite(recorded) && currentDuration != null && Number.isFinite(currentDuration) && Math.abs(recorded - currentDuration) > 0.05) return 'stale';
  return 'measured';
}

/**
 * Existing evidence records for a target (optionally constrained to a timeline range), read from disk only.
 * Works by verified source sha256 even when the cards index is missing; statuses distinguish `index-missing`,
 * `not-measured`, `unsupported-environment`, `conflict`, `stale` and `measured`.
 *
 * @param {string} root
 * @param {{ target?: any, range?: any, taskId?: string | null }} [opts]
 */
export async function evidenceList(root, { target = 'main', range = null, taskId = null } = {}) {
  const model = buildModel(root, target, taskId);
  const { view, facts } = model;
  const projectRoot = model.root;
  const query = range == null ? null : parseRange(range, 'range');
  const [r0, r1] = query ?? [0, Number.POSITIVE_INFINITY];
  /** @type {Map<string, number>} */
  const durations = new Map();
  for (const [path, info] of facts.byPath) if (info.duration != null) durations.set(path, info.duration);
  const usedPaths = [...new Set(model.clips.filter((c) => c.path && !c.disabled).map((c) => /** @type {string} */ (c.path)))];
  /** @type {string[]} */
  const warnings = [];
  if (facts.cards.status !== 'ok') warnings.push(`cards-index-${facts.cards.status}`);
  const items = [];
  const sources = [];
  for (const path of usedPaths) {
    const info = facts.byPath.get(path);
    const sha = info?.sha256 ?? null;
    if (!sha) {
      sources.push({ ref: path, path, sha256: null, index: facts.cards.status, status: 'index-missing', records: 0 });
      continue;
    }
    const sets = evidenceSets(projectRoot, sha);
    let count = 0;
    const statuses = [];
    const currentDuration = info?.duration ?? durations.get(path) ?? null;
    for (const set of sets) {
      for (const record of set.records) {
        const status = recordStatus(record, set, currentDuration);
        const rr = targetRangeOf(record);
        if (query) {
          if (!rr) continue;
          const lo = Math.max(rr[0], r0);
          const hi = Math.min(rr[1], r1);
          if (!(lo < hi || (rr[0] === rr[1] && rr[0] >= r0 && rr[0] < r1))) continue;
        }
        count += 1;
        statuses.push(status);
        items.push({
          evidenceId: evidenceIdOf(record),
          cap: record.cap ?? set.cap,
          source: { ref: path, path, sha256: sha },
          target: record.target ?? null,
          ...(rr ? { range: [roundSec(rr[0]), roundSec(rr[1])] } : {}),
          status,
          confidence: record.confidence ?? 'unverified',
          method: { id: record?.method?.id ?? record?.cap ?? set.cap, version: record?.method?.version ?? null },
          methodVersion: record?.method?.version ?? null,
          ...recordValue(record),
          ...(Array.isArray(record?.warnings) && record.warnings.length ? { warnings: record.warnings } : {}),
          ...(record?.calibrationId ? { calibrationId: record.calibrationId } : {}),
          paramsHash: record?.paramsHash ?? null,
        });
      }
    }
    let status = count ? 'measured' : 'not-measured';
    if (count) {
      if (statuses.includes('conflict')) status = 'conflict';
      else if (statuses.includes('stale')) status = 'stale';
      else if (statuses.every((s) => s === 'unsupported-environment')) status = 'unsupported-environment';
    }
    sources.push({
      ref: path, path, sha256: sha,
      index: facts.cards.status === 'ok' ? 'ok' : facts.cards.status,
      status, records: count,
    });
  }
  items.sort((a, b) => (a.source.path < b.source.path ? -1 : a.source.path > b.source.path ? 1 : 0) || String(a.cap).localeCompare(String(b.cap)));
  if (query && sources.some((s) => s.status === 'measured')) items.sort((a, b) => ((a.range?.[0] ?? 0) - (b.range?.[0] ?? 0)) || String(a.cap).localeCompare(String(b.cap)));
  return { schema: 'openfilm.evidence/1', target: targetIdentity(view), range: query, items, sources, warnings };
}

function targetIdentity(view) {
  return { kind: view.origin.kind, ...(view.origin.kind !== 'main' ? { id: view.origin.id } : {}), ...(view.origin.taskId ? { taskId: view.origin.taskId } : {}) };
}

/* ── uses (source → timeline) ──────────────────────────────────────────────── */

/**
 * Which clips of a target play a source range. Direct path references are always checked; `match='content'` extends
 * to verified same-sha copies from the manifest/cards index; `match='lineage'` adds derivations whose trim recipe
 * gives a provable time mapping (a parent trim `derivedFrom.range.t0` offset). Half-open intervals; adjacent
 * endpoints never overlap. When an unresolved clip may reference the source, `complete=false` and `uncovered=null`.
 *
 * @param {string} root
 * @param {{ sourceRef: string, sourceRange: any, target?: any, taskId?: string | null, match?: 'direct' | 'content' | 'lineage' }} opts
 */
export async function uses(root, { sourceRef, sourceRange, target = 'main', taskId = null, match = 'direct' } = /** @type {any} */ ({})) {
  if (!['direct', 'content', 'lineage'].includes(match)) {
    throw new AutoEditError('invalid-args', `match must be direct, content or lineage, not ${JSON.stringify(match)}`, { where: 'match', expected: 'direct|content|lineage', actual: match, exitCode: 2 });
  }
  const query = parseRange(sourceRange, 'sourceRange');
  const model = buildModel(root, target, taskId);
  const sourcePath = sourcePathOf(model.root, model.facts, sourceRef);
  const info = model.facts.byPath.get(sourcePath);
  const sha = info?.sha256 ?? null;
  let complete = true;
  /** @type {string[]} */
  const limitations = [];
  /** @type {Set<string>} */
  const directPaths = new Set([sourcePath]);
  /** @type {{ path: string, offset: number, derivedId: string }[]} */
  const lineagePaths = [];
  if (match === 'content' || match === 'lineage') {
    if (sha) for (const p of model.facts.bySha.get(sha) ?? []) directPaths.add(p);
    else if (match === 'content') {
      complete = false;
      limitations.push('source-content-sha-unknown');
    }
  }
  if (match === 'lineage') {
    const derivedRaw = readJsonRaw(join(model.root, '.film', 'derived.json'));
    const derivedAssets = derivedRaw.status === 'ok' && derivedRaw.value?.assets && typeof derivedRaw.value.assets === 'object'
      ? Object.values(derivedRaw.value.assets) : [];
    if (derivedRaw.status === 'corrupt') {
      complete = false;
      limitations.push('derived-index-corrupt');
    } else if (derivedRaw.status === 'missing') {
      limitations.push('derived-index-missing');
    }
    for (const asset of derivedAssets) {
      const from = asset?.derivedFrom;
      if (!asset || !from) continue;
      const fromPath = typeof from.path === 'string' ? posix(from.path).replace(/^\.\//, '') : null;
      const fromSha = from.sha256 ? String(from.sha256).toLowerCase() : null;
      const matchesParent = fromPath === sourcePath || (sha && fromSha === sha);
      const cls = String(asset?.recipe?.class ?? '');
      const t0 = Number(from?.range?.t0);
      const t1 = Number(from?.range?.t1);
      const provable = ['trim', 'trim-audio'].includes(cls) && Number.isFinite(t0) && t0 >= 0 && Number.isFinite(t1) && t1 > t0;
      if (!matchesParent) continue;
      if (!provable) {
        limitations.push(`lineage-unprovable:${asset.id ?? asset.path ?? '?'}`);
        continue;
      }
      if (asset.path) lineagePaths.push({ path: posix(String(asset.path)).replace(/^\.\//, ''), offset: t0, derivedId: String(asset.id ?? asset.path) });
      else limitations.push(`lineage-missing-path:${asset.id ?? '?'}`);
    }
  }
  const lineageByPath = new Map(lineagePaths.map((l) => [l.path, l]));
  const matchPaths = new Set([...directPaths, ...lineageByPath.keys()]);

  const rows = [];
  for (const clip of model.clips) {
    if (clip.disabled || !clip.path || clip.kind === 'still' || clip.kind === 'page') continue;
    if (!matchPaths.has(clip.path)) continue;
    let s0 = clip.from;
    let s1 = clip.to;
    let toParent = null;
    let lineage = null;
    if (directPaths.has(clip.path)) {
      /* direct: [s0, s1) in the source's own coordinates */
    } else {
      lineage = lineageByPath.get(clip.path) ?? null;
      if (!lineage) continue;
      /* a trimmed derivative: [s0, s1) in derived coordinates maps to parent [t0 + s0, t0 + s1) */
      toParent = lineage.offset;
      if (!(clip.from < query[1] - toParent - 1e-9 && query[0] - toParent < clip.to - 1e-9)) {
        /* still need normal intersection below for completeness */
      }
    }
    const parentStart = toParent != null ? s0 + toParent : s0;
    const parentEnd = toParent != null ? s1 + toParent : s1;
    const lo = Math.max(query[0], parentStart);
    const hi = Math.min(query[1], parentEnd);
    if (!(lo < hi)) continue;
    const timelineLo = clip.at + (lo - parentStart) / clip.speed;
    const timelineHi = clip.at + (hi - parentStart) / clip.speed;
    const reportedSource = toParent != null ? [lo, hi] : [lo, hi];
    const row = {
      clipId: clip.clipId, track: clip.track,
      source: [roundSec(reportedSource[0]), roundSec(reportedSource[1])],
      timeline: [roundSec(timelineLo), roundSec(timelineHi)],
      speed: clip.speed, visibility: clip.visibility,
      match: toParent != null ? 'lineage' : 'direct',
    };
    if (directPaths.has(clip.path) && clip.path !== sourcePath) {
      row.match = 'content';
      row.basis = { kind: 'content', path: clip.path, sha256: sha };
    } else if (toParent != null && lineage) {
      row.match = 'lineage';
      row.basis = { kind: 'lineage', path: clip.path, derivedId: lineage.derivedId, offset: toParent, sha256: sha };
    } else if (toParent != null) {
      row.match = 'direct';
    }
    if (toParent == null && clip.path === sourcePath) delete row.basis;
    rows.push({ ...row, _sort: [timelineLo, clip.track, clip.clipId] });
  }

  /* unresolved clips that could touch the source or match a verified copy make the query incomplete */
  for (const u of model.unresolved) {
    const p = u.path;
    const relates = !p || directPaths.has(p) || lineageByPath.has(p);
    if (relates) {
      complete = false;
      limitations.push(`unresolved-clip:${u.clipId}:${u.reason}`);
    }
  }
  rows.sort((a, b) => a._sort[0] - b._sort[0] || a._sort[1] - b._sort[1] || (a._sort[2] < b._sort[2] ? -1 : a._sort[2] > b._sort[2] ? 1 : 0));
  const intersections = rows.map(({ _sort, ...row }) => row);
  const sourceRanges = intersections.map((row) => /** @type {[number, number]} */ ([row.source[0], row.source[1]]));
  const covered = coveredSeconds(sourceRanges, query);
  return {
    axis: 'source',
    sourceRef,
    sourcePath,
    sha256: sha,
    query,
    target: targetIdentity(model.view),
    match,
    complete,
    intersections,
    coveredSec: roundSec(covered),
    uncovered: complete ? uncoveredRanges(sourceRanges, query).map((r) => [roundSec(r[0]), roundSec(r[1])]) : null,
    ...(limitations.length ? { limitations: [...new Set(limitations)] } : {}),
  };
}

/* ── sources (timeline → source slices) ────────────────────────────────────── */

/** Source-axis captions discovered beside a media file. */
function sourceCaptions(root, mediaPath) {
  return findSubtitles(root, mediaPath).items.filter((item) => item.kind === 'same-name');
}

function readCaptionTrack(root, cap, trackIndex, range, neighborCues = 0) {
  const rawRel = posix(String(cap.src));
  const abs = captionFileOf(root, cap.src);
  if (!abs) {
    const rel = refPath(root, resolve(root, String(cap.src).split(/[?#]/, 1)[0].replace(/^[/\\]+/, ''))) ?? rawRel;
    return { row: { track: trackIndex, file: rel, timeline: 'timeline', kind: cap.kind ?? 'captions', language: cap.srclang ?? null, label: cap.label ?? null, cues: [], neighborCues, cueCount: 0, error: rel }, missing: null, error: rel };
  }
  const rel = refPath(root, abs) ?? rawRel;
  if (!existsSync(abs)) return { row: { track: trackIndex, file: rel, timeline: 'timeline', kind: cap.kind ?? 'captions', language: cap.srclang ?? null, label: cap.label ?? null, cues: [], neighborCues, cueCount: 0 }, missing: rel };
  const read = readVttFile(abs);
  if (!read.vtt) return { row: { track: trackIndex, file: rel, timeline: 'timeline', kind: cap.kind ?? 'captions', language: cap.srclang ?? null, label: cap.label ?? null, cues: [], neighborCues, cueCount: 0, error: read.error }, missing: null, error: rel };
  return {
    row: {
      track: trackIndex, file: rel, timeline: 'timeline', kind: cap.kind ?? 'captions', language: cap.srclang ?? null, label: cap.label ?? null,
      cueCount: read.vtt.cues.length, neighborCues, cues: sliceCues(read.vtt, range, neighborCues),
    },
    missing: null,
  };
}

/**
 * What a target plays inside a timeline window: picture, independent sound, music, stills, pages and captions,
 * each with source slices reverse-mapped through clip spans (`sourceAt`). Stills report only their display window
 * (`sourceRange: null`); pages keep the same math (last-frame hold included). Read-only.
 *
 * @param {string} root
 * @param {{ target?: any, timelineRange: any, taskId?: string | null, neighborCues?: number }} opts
 */
export async function sources(root, { target = 'main', timelineRange, taskId = null, neighborCues = 0 } = /** @type {any} */ ({})) {
  const n = neighborCount(neighborCues);
  const query = parseRange(timelineRange, 'timelineRange');
  const model = buildModel(root, target, taskId);
  const rootDir = model.root;
  const slices = [];
  /** @type {string[]} */
  const unmapped = [];
  let complete = true;
  /** @type {string[]} */
  const limitations = [];
  for (const clip of model.clips) {
    if (clip.disabled) continue;
    const lo = Math.max(query[0], clip.at);
    const hi = Math.min(query[1], clip.end);
    if (!(lo < hi)) continue;
    const isStill = clip.kind === 'still';
    const sourceRange = isStill ? null : [sourceAt(clip.nativeSpan, lo - clip.at, clip.raw, clip.native), sourceAt(clip.nativeSpan, hi - clip.at, clip.raw, clip.native)];
    const row = {
      track: clip.track, trackIndex: clip.track, clipId: clip.clipId, kind: clip.kind,
      source: clip.path ?? clip.src, sourceRange: sourceRange ? sourceRange.map((v) => roundSec(v)) : null,
      timeline: [roundSec(lo), roundSec(hi)],
      ...(clip.kind !== 'still' ? { speed: clip.speed } : {}),
      visibility: clip.visibility,
      ...(clip.hasOwnAudio ? { muted: clip.muted } : {}),
      independent: clip.independent,
      clipTimeline: [roundSec(clip.at), roundSec(clip.end)],
      ...(clip.kind === 'page' ? { holdsLastFrame: true } : {}),
      ...(clip.path ? { path: clip.path } : {}),
    };
    slices.push({ ...row, _sort: [lo, clip.track, clip.clipId] });
  }
  /* unresolved clips whose start is before the window's end may cover part of it */
  for (const u of model.unresolved) {
    const tone = u.at < query[1] ? 'in-window' : 'later';
    if (tone === 'in-window') {
      complete = false;
      unmapped.push({ reason: u.reason, clipId: u.clipId, track: u.track, kind: u.kind, src: u.src, at: roundSec(u.at), message: u.message });
    }
  }
  slices.sort((a, b) => a._sort[0] - b._sort[0] || a._sort[1] - b._sort[1] || (a._sort[2] < b._sort[2] ? -1 : a._sort[2] > b._sort[2] ? 1 : 0));
  const clean = slices.map(({ _sort, ...row }) => row);

  /* captions: bound timeline tracks, plus same-name source VTT for every media in the window */
  /** @type {any[]} */
  const captions = [];
  /** @type {any[]} */
  const gaps = [];
  model.tracks.forEach((track, ti) => {
    if (!track?.captions) return;
    const read = readCaptionTrack(rootDir, track.captions, ti, query, n);
    if (read.missing) gaps.push({ code: 'subtitles-missing', track: ti, file: read.missing, message: `caption track ${ti} file is missing: ${read.missing}` });
    if (read.error) gaps.push({ code: 'subtitles-unreadable', track: ti, file: read.error, message: 'caption track file does not parse as WebVTT' });
    captions.push(read.row);
  });
  const mediaPaths = [...new Set(clean.map((s) => s.path).filter(Boolean))];
  for (const mediaPath of mediaPaths) {
    for (const item of sourceCaptions(rootDir, mediaPath)) {
      const abs = join(rootDir, item.path);
      const read = readVttFile(abs);
      if (!read.vtt) continue;
      let range = [0, Number.POSITIVE_INFINITY];
      const slice = clean.find((s) => s.path === mediaPath && s.sourceRange);
      if (slice?.sourceRange) range = slice.sourceRange;
      const cues = sliceCues(read.vtt, range, n);
      captions.push({
        track: null, file: item.path, timeline: 'source', kind: 'subtitles', language: item.language ?? null, label: null,
        media: mediaPath, cueCount: read.vtt.cues.length, neighborCues: n, cues,
      });
    }
  }

  const timelineRanges = clean.filter((s) => s.visibility !== 'hidden').map((s) => [s.timeline[0], s.timeline[1]]);
  const covered = coveredSeconds(timelineRanges, query);
  const output = {
    axis: 'timeline',
    timelineQuery: query,
    query,
    target: targetIdentity(model.view),
    complete,
    slices: clean,
    captions,
    unmapped,
    coveredSec: roundSec(covered),
    uncovered: complete ? uncoveredRanges(timelineRanges, query).map((r) => [roundSec(r[0]), roundSec(r[1])]) : null,
    ...(gaps.length ? { gaps } : {}),
    ...(limitations.length ? { limitations } : {}),
  };
  return output;
}

/* ── readWindow ────────────────────────────────────────────────────────────── */

const WINDOW_FIELDS = ['frames', 'captions', 'audio', 'evidence', 'coverage', 'gaps', 'limitations', 'sources', 'uses'];

function parseFields(fields) {
  if (fields == null || fields === '') return null;
  const list = Array.isArray(fields) ? fields : String(fields).split(',').map((s) => s.trim()).filter(Boolean);
  for (const f of list) {
    if (!WINDOW_FIELDS.includes(f)) throw new AutoEditError('invalid-args', `unknown field ${JSON.stringify(f)}; expected ${WINDOW_FIELDS.join(', ')}`, { where: 'fields', expected: WINDOW_FIELDS.join('|'), actual: f, exitCode: 2 });
  }
  return new Set(list);
}

/**
 * One observation window on either axis: frame references, captions with neighbor cues, audio contributions and
 * existing evidence. Read-only; it never probes, runs cards, enriches or decodes. `fields` limits expanded sections.
 *
 * @param {string} root
 * @param {{ target?: any, timelineRange?: any, taskId?: string | null, fields?: string | string[] | null, neighborCues?: number, sourceRef?: string, sourceRange?: any }} [opts]
 */
export async function readWindow(root, { target = 'main', timelineRange = null, taskId = null, fields = null, neighborCues = 0, sourceRef = null, sourceRange = null } = {}) {
  const wanted = parseFields(fields);
  const want = (name) => !wanted || wanted.has(name);
  const n = neighborCount(neighborCues);
  const hasTimeline = timelineRange != null;
  const hasSource = sourceRef != null || sourceRange != null;
  if (hasTimeline && hasSource) throw new AutoEditError('invalid-args', 'pass either timelineRange or sourceRef+sourceRange, not both', { where: 'range', exitCode: 2 });
  if (!hasTimeline && !hasSource) throw new AutoEditError('invalid-args', 'a window needs timelineRange or sourceRef with sourceRange', { where: 'range', exitCode: 2 });
  if (hasSource && (sourceRef == null || sourceRange == null)) throw new AutoEditError('invalid-args', 'source axis needs both sourceRef and sourceRange', { where: 'sourceRange', exitCode: 2 });
  const axis = hasTimeline ? 'timeline' : 'source';
  const query = parseRange(axis === 'timeline' ? timelineRange : sourceRange, axis === 'timeline' ? 'timelineRange' : 'sourceRange');

  if (axis === 'timeline') {
    const model = buildModel(root, target, taskId);
    const mapped = await sources(root, { target, timelineRange: query, taskId, neighborCues: n });
    const frames = [];
    if (want('frames')) {
      /** @type {number[]} */
      const points = [query[0]];
      for (const s of mapped.slices) if (s.timeline[0] > query[0] + 1e-9 && s.timeline[0] < query[1] - 1e-9) points.push(s.timeline[0]);
      const sorted = [...new Set(points.map((p) => roundSec(p)))].sort((a, b) => a - b);
      for (const t of sorted) {
        const clip = pictureAt(model, t);
        if (clip && clip.visibility !== 'hidden') frames.push(frameFor(model, clip, t));
      }
    }
    const audio = [];
    if (want('audio')) {
      for (const s of mapped.slices) {
        const clip = model.clips.find((c) => c.clipId === s.clipId && c.track === s.track);
        if (!clip || !clip.hasOwnAudio) continue;
        audio.push(audioRows(clip, s.timeline, s.sourceRange));
      }
      if (audio.length) {
        audio.push({
          clipId: null, track: null, kind: 'mix', source: null, sourceRange: null, timeline: [roundSec(query[0]), roundSec(query[1])],
          volume: null, muted: false, fade: null, measured: false, mode: 'local-mix',
          note: 'the mix is not computed by a window read; volume, mute and fades of contributing clips are listed above',
        });
      }
    }
    const evidence = want('evidence') ? (await evidenceList(root, { target, range: query, taskId })).items : undefined;
    const gaps = want('gaps') || want('coverage') ? [...(mapped.gaps ?? [])] : [];
    if (want('gaps')) {
      if (!mapped.slices.some((s) => ['video', 'still', 'page'].includes(String(s.kind)) && s.visibility !== 'hidden')) gaps.push({ code: 'no-picture', message: 'no visible picture clip covers this window' });
      if (!audio.some((a) => a.kind !== 'mix' && a.audible)) gaps.push({ code: 'no-audio', message: 'no audible sound-bearing clip covers this window' });
      for (const u of mapped.unmapped) gaps.push({ code: 'unmapped-clip', clipId: u.clipId, reason: u.reason, message: u.message });
    }
    const limitations = want('limitations') ? [
      'frames are references (time, clip, source time); call sample to decode pixels',
      'visibility is unknown for picture clips: occlusion is not inferred',
      'mix loudness is not computed by a read',
    ] : undefined;
    /** @type {any} */
    const out = {
      schema: OBSERVATION_SCHEMA, axis, query, target: targetIdentity(model.view),
      ...(want('frames') ? { frames } : {}),
      ...(want('captions') ? { captions: mapped.captions } : {}),
      ...(want('sources') ? { sources: { complete: mapped.complete, coveredSec: mapped.coveredSec, uncovered: mapped.uncovered, slices: mapped.slices, unmapped: mapped.unmapped } } : {}),
      ...(want('audio') ? { audio } : {}),
      ...(want('evidence') ? { evidence } : {}),
      ...(want('coverage') ? { coverage: { complete: mapped.complete, coveredSec: mapped.coveredSec, uncovered: mapped.uncovered } } : {}),
      ...(want('gaps') ? { gaps } : {}),
      ...(limitations ? { limitations } : {}),
    };
    return out;
  }

  /* source axis */
  const model = buildModel(root, target, taskId);
  const mapped = await uses(root, { sourceRef: /** @type {string} */ (sourceRef), sourceRange: query, target, taskId });
  const frames = [];
  if (want('frames')) {
    for (const row of mapped.intersections) {
      const clip = model.clips.find((c) => c.clipId === row.clipId && c.track === row.track);
      if (!clip || clip.visibility === 'hidden') continue;
      frames.push({
        time: row.timeline[0], clipId: clip.clipId, track: clip.track, source: clip.path ?? clip.src,
        sourceTime: row.source[0], kind: clip.kind, visibility: clip.visibility,
      });
    }
  }
  const audio = [];
  if (want('audio')) {
    for (const row of mapped.intersections) {
      const clip = model.clips.find((c) => c.clipId === row.clipId && c.track === row.track);
      if (!clip || !clip.hasOwnAudio) continue;
      audio.push(audioRows(clip, row.timeline, row.source));
    }
    if (audio.length) {
      audio.push({
        clipId: null, track: null, kind: 'mix', source: null, sourceRange: null, timeline: [roundSec(query[0]), roundSec(query[1])],
        volume: null, muted: false, fade: null, measured: false, mode: 'local-mix',
        note: 'the mix is not computed by a window read; volume, mute and fades of contributing clips are listed above',
      });
    }
  }
  /** @type {any[]} */
  const captions = [];
  const gaps = [];
  if (want('captions')) {
    let mediaPath = null;
    try { mediaPath = sourcePathOf(model.root, model.facts, /** @type {string} */ (sourceRef)); } catch { mediaPath = null; }
    if (mediaPath) {
      for (const item of findSubtitles(model.root, mediaPath).items) {
        if (item.kind !== 'same-name' && item.track != null) continue;
        const abs = captionFileOf(model.root, item.path);
        if (!abs) continue;
        const read = readVttFile(abs);
        if (!read.vtt) {
          if (item.kind === 'bound') gaps.push({ code: 'subtitles-missing', file: item.path, message: `subtitle file is missing or unreadable: ${item.path}` });
          continue;
        }
        captions.push({
          track: item.track ?? null, file: item.path, timeline: item.kind === 'bound' ? 'timeline' : 'source',
          kind: item.captionKind ?? 'subtitles', language: item.language ?? null, label: item.label ?? null,
          cueCount: read.vtt.cues.length, neighborCues: n, cues: sliceCues(read.vtt, query, n),
        });
      }
    }
  }
  const evidence = want('evidence') ? (await evidenceList(root, { target, taskId })).items : undefined;
  if (want('gaps')) {
    if (!mapped.intersections.some((r) => ['video', 'still', 'page'].includes(String(model.clips.find((c) => c.clipId === r.clipId)?.kind)))) gaps.push({ code: 'no-picture', message: 'no visible picture clip uses this source range' });
    if (!audio.some((a) => a.kind !== 'mix' && a.audible)) gaps.push({ code: 'no-audio', message: 'no audible sound-bearing clip uses this source range' });
    for (const l of mapped.limitations ?? []) gaps.push({ code: 'unresolved', message: l });
  }
  const limitations = want('limitations') ? [
    'frames are references (timeline time, clip, source time); call sample to decode pixels',
    'visibility is unknown for picture clips: occlusion is not inferred',
    'mix loudness is not computed by a read',
  ] : undefined;
  return {
    schema: OBSERVATION_SCHEMA, axis, query, target: targetIdentity(model.view),
    ...(want('frames') ? { frames } : {}),
    ...(want('captions') ? { captions } : {}),
    ...(want('uses') ? { uses: { complete: mapped.complete, coveredSec: mapped.coveredSec, uncovered: mapped.uncovered, intersections: mapped.intersections, sourcePath: mapped.sourcePath, sha256: mapped.sha256, match: mapped.match } } : {}),
    ...(want('audio') ? { audio } : {}),
    ...(want('evidence') ? { evidence } : {}),
    ...(want('coverage') ? { coverage: { complete: mapped.complete, coveredSec: mapped.coveredSec, uncovered: mapped.uncovered } } : {}),
    ...(want('gaps') ? { gaps } : {}),
    ...(limitations ? { limitations } : {}),
  };
}

/* ── sample ────────────────────────────────────────────────────────────────── */

function ffmpegAvailable() {
  const r = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8', windowsHide: true });
  return !r.error && r.status === 0;
}

function normalizeRun(r) {
  if (!r) return { ok: false, error: 'runner returned nothing', stdout: '', stderr: '' };
  const error = r.error ? (r.error.message ?? String(r.error)) : null;
  const status = typeof r.status === 'number' ? r.status : 0;
  const ok = !error && status === 0;
  const stderr = String(r.stderr ?? '');
  const stdout = String(r.stdout ?? '');
  return { ok, error: error ?? (ok ? null : (stderr.trim() || `exit ${status}`)), stdout, stderr };
}

function runFfmpeg(args, runner = null, timeoutMs = 60000) {
  if (typeof runner === 'function') {
    try { return normalizeRun(runner(args, { command: 'ffmpeg', timeoutMs })); }
    catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error), stdout: '', stderr: '' }; }
  }
  const r = spawnSync('ffmpeg', args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  return normalizeRun(r);
}

/** Parse `showinfo` output from the same decode that wrote the PNG: last `pts_time` wins. */
export function parseShowinfo(stderr) {
  const text = String(stderr ?? '');
  const re = /pts_time:\s*(-?[0-9]+(?:\.[0-9]+)?)/g;
  let last = null;
  let m;
  while ((m = re.exec(text)) !== null) last = m[1];
  let timeBase = null;
  const tb = text.match(/(?:time_base|tb):\s*([0-9]+\/[0-9]+)/);
  if (tb) timeBase = tb[1];
  const pts = last != null ? Number(last) : null;
  return { pts: pts != null && Number.isFinite(pts) ? pts : null, timeBase };
}

function fileHashOf(file) {
  try { return sha256Hex(readFileSync(file)); } catch { return null; }
}

/**
 * Decode frames or audio at explicitly requested times/range from the target's source clips. Real ffmpeg work,
 * cached under `.film/cache/auto-edit/<cacheKey>/`; when ffmpeg or a clip is unavailable it returns structured gaps
 * with `precision: 'unavailable'` rather than throwing or pretending. Frames are source-clip samples, not a
 * composited film render (no captions, overlays or fades are burned in). Video samples use a single ffmpeg decode
 * whose `showinfo` stderr yields the decoded PTS; audio skips muted/disabled clips unless `includeMuted` is set and
 * reports a `mix-unavailable` gap when no mix renderer runs.
 *
 * @param {string} root
 * @param {{ target?: any, taskId?: string | null, times?: number[] | string, range?: any, stream?: 'video' | 'audio', width?: number, includeMuted?: boolean, probeMedia?: ((abs: string) => any) | null, probeRunner?: any, probeTimeout?: number, ffmpegRunner?: ((args: string[], meta: any) => any) | null, ffmpeg?: boolean | null, mixRenderer?: ((ctx: any) => any) | null }} [opts]
 */
export async function sample(root, {
  target = 'main', taskId = null, times = null, range = null, stream = 'video', width = null,
  includeMuted = false, probeMedia = null, probeRunner = null, probeTimeout = 5000,
  ffmpegRunner = null, ffmpeg = null, mixRenderer = null,
} = {}) {
  const started = Date.now();
  if (!['video', 'audio'].includes(stream)) {
    throw new AutoEditError('invalid-args', `stream must be video or audio, not ${JSON.stringify(stream)}`, { where: 'stream', expected: 'video|audio', actual: stream, exitCode: 2 });
  }
  if (times != null && range != null) throw new AutoEditError('invalid-args', 'pass either times or range, not both', { where: 'times', exitCode: 2 });
  if (times == null && range == null) throw new AutoEditError('invalid-args', 'sample needs times or range', { where: 'times', exitCode: 2 });
  if (width != null && (!Number.isFinite(Number(width)) || Number(width) <= 0)) {
    throw new AutoEditError('invalid-args', 'width must be a positive number', { where: 'width', expected: 'positive number', actual: width, exitCode: 2 });
  }
  const query = range != null ? parseRange(range, 'range') : null;
  let requested;
  if (times != null) {
    const list = Array.isArray(times) ? times : String(times).split(',').filter((s) => s.trim() !== '').map((s) => Number(s.trim()));
    if (!list.length || list.some((t) => !Number.isFinite(t) || t < 0)) {
      throw new AutoEditError('invalid-range', 'times must be finite non-negative seconds', { where: 'times', actual: times, exitCode: 2 });
    }
    requested = [...new Set(list)].sort((a, b) => a - b);
  } else {
    const [t0, t1] = /** @type {[number, number]} */ (query);
    requested = t1 - t0 <= 1e-9 ? [t0] : [t0, (t0 + t1) / 2];
  }
  const model = buildModel(root, target, taskId, { probeMedia, probeRunner, probeTimeout });
  const rootDir = model.root;
  const filmContentHash = filmContentHashOf(model.parsed.value);
  const contentRev = contentRevOf(filmContentHash);
  const cacheKey = sha256Hex(canonicalJson({
    version: 2, filmHash: model.view.filmHash, contentRev, target: targetIdentity(model.view), stream,
    times: requested, range: query, width: width != null ? Number(width) : null, mode: 'source-clip',
    includeMuted: includeMuted === true, sampler: 'sample/2',
  })).slice(0, 16);
  const cacheDir = join(rootDir, CACHE_DIR, cacheKey);
  const cacheRel = `${CACHE_DIR}/${cacheKey}`;
  const hasFfmpeg = ffmpeg === false ? false : (typeof ffmpegRunner === 'function' ? true : (ffmpeg === true ? true : ffmpegAvailable()));
  /** @type {any[]} */
  const items = [];
  /** @type {any[]} */
  const gaps = [];
  let wrote = false;
  const ensureDir = () => { if (!existsSync(cacheDir)) { mkdirSync(cacheDir, { recursive: true }); wrote = true; } };
  const outRel = (name) => `${cacheRel}/${name}`;
  const finishOutput = (tmp, final) => {
    try { renameSync(tmp, final); return true; } catch {
      try { rmSync(final, { force: true }); renameSync(tmp, final); return true; } catch {
        try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
        return false;
      }
    }
  };
  const targetId = targetIdentity(model.view);
  const skipped = { muted: 0, disabled: 0 };

  if (stream === 'video') {
    let samplerUnavailablePushed = false;
    for (const t of requested) {
      const requestedTimelineTime = roundSec(t);
      const clip = pictureAt(model, t);
      if (!clip) {
        items.push({
          requestedTimelineTime, actualTimelineTime: null, sourceTargetTime: null, decodedPts: null, timeBase: null,
          seekMethod: 'none', precision: 'unavailable', output: null, clipId: null, track: null, source: null,
          sourceTime: null, actualRange: null,
          requestedTime: requestedTimelineTime, actualTime: null, target: targetId,
        });
        gaps.push({ code: 'no-clip-at-time', time: requestedTimelineTime, message: `no picture clip covers timeline time ${requestedTimelineTime} s` });
        continue;
      }
      const sourceTarget = sourceAt(clip.nativeSpan, Math.max(0, Math.min(clip.length, t - clip.at)), clip.raw, clip.native);
      const sourceTargetTime = roundSec(Math.max(0, sourceTarget));
      if (clip.kind === 'still') {
        const abs = clip.path ? join(rootDir, clip.path) : null;
        const sha256 = abs && existsSync(abs) ? fileHashOf(abs) : null;
        if (abs && existsSync(abs)) {
          items.push({
            requestedTimelineTime, actualTimelineTime: requestedTimelineTime, sourceTargetTime: null, decodedPts: null, timeBase: null,
            seekMethod: 'none', precision: 'still-file',
            output: { kind: 'file', path: clip.path, cached: true, sha256 },
            clipId: clip.clipId, track: clip.track, source: clip.path, sourceTime: null,
            requestedTime: requestedTimelineTime, actualTime: requestedTimelineTime, target: targetId,
          });
        } else {
          items.push({
            requestedTimelineTime, actualTimelineTime: null, sourceTargetTime: null, decodedPts: null, timeBase: null,
            seekMethod: 'none', precision: 'unavailable', output: null,
            clipId: clip.clipId, track: clip.track, source: clip.path ?? clip.src, sourceTime: null,
            requestedTime: requestedTimelineTime, actualTime: null, target: targetId,
          });
          gaps.push({ code: 'source-missing', clipId: clip.clipId, message: `still file is missing: ${clip.path ?? clip.src}` });
        }
        continue;
      }
      if (clip.kind !== 'video') {
        items.push({
          requestedTimelineTime, actualTimelineTime: null, sourceTargetTime, decodedPts: null, timeBase: null,
          seekMethod: 'none', precision: 'unavailable', output: null,
          clipId: clip.clipId, track: clip.track, source: clip.path ?? clip.src, sourceTime: sourceTargetTime,
          requestedTime: requestedTimelineTime, actualTime: null, target: targetId,
        });
        gaps.push({ code: 'unsupported-clip-kind', clipId: clip.clipId, kind: clip.kind, message: `${clip.kind} clips are not rasterized by sample; open the page or export the film` });
        continue;
      }
      const abs = clip.path ? join(rootDir, clip.path) : null;
      if (!abs || !existsSync(abs)) {
        items.push({
          requestedTimelineTime, actualTimelineTime: null, sourceTargetTime, decodedPts: null, timeBase: null,
          seekMethod: 'none', precision: 'unavailable', output: null,
          clipId: clip.clipId, track: clip.track, source: clip.path ?? clip.src, sourceTime: sourceTargetTime,
          requestedTime: requestedTimelineTime, actualTime: null, target: targetId,
        });
        gaps.push({ code: 'source-missing', clipId: clip.clipId, message: `media file is missing: ${clip.path ?? clip.src}` });
        continue;
      }
      const name = `t${Math.round(t * 1000)}-${clip.clipId}.png`.replace(/[^A-Za-z0-9._-]/g, '_');
      const final = join(cacheDir, name);
      const metaPath = `${final}.meta.json`;
      /** @type {any} */
      let cachedMeta = null;
      if (existsSync(final) && readFileSync(final).length > 0) {
        const raw = readJsonRaw(metaPath);
        if (raw.status === 'ok' && raw.value && raw.value.sha256 === fileHashOf(final) && raw.value.sampler === 'sample/2') cachedMeta = raw.value;
      }
      const fps = Number(model.facts.byPath.get(clip.path ?? '')?.fps ?? clip.raw?.fps);
      if (cachedMeta) {
        items.push({
          requestedTimelineTime, actualTimelineTime: cachedMeta.actualTimelineTime, sourceTargetTime: cachedMeta.sourceTargetTime,
          decodedPts: cachedMeta.decodedPts ?? null, timeBase: cachedMeta.timeBase ?? null,
          seekMethod: cachedMeta.seekMethod ?? 'input-seek', precision: cachedMeta.precision,
          ...(cachedMeta.estimate ? { estimate: cachedMeta.estimate } : {}),
          output: { kind: 'png', path: outRel(name), cached: true, sha256: cachedMeta.sha256 },
          clipId: clip.clipId, track: clip.track, source: clip.path, sourceTime: cachedMeta.sourceTime,
          requestedTime: requestedTimelineTime, actualTime: cachedMeta.actualTimelineTime, target: targetId,
        });
        continue;
      }
      if (!hasFfmpeg) {
        if (!samplerUnavailablePushed) {
          gaps.push({ code: 'sampler-unavailable', message: 'ffmpeg is not available in this environment; no frames were decoded' });
          samplerUnavailablePushed = true;
        }
        items.push({
          requestedTimelineTime, actualTimelineTime: null, sourceTargetTime, decodedPts: null, timeBase: null,
          seekMethod: 'none', precision: 'unavailable', output: null,
          clipId: clip.clipId, track: clip.track, source: clip.path, sourceTime: sourceTargetTime,
          requestedTime: requestedTimelineTime, actualTime: null, target: targetId,
        });
        continue;
      }
      ensureDir();
      const tmp = `${final}.tmp-${process.pid}.png`;
      const scale = width != null && Number.isFinite(Number(width)) && Number(width) > 0 ? `,scale=${Math.floor(Number(width))}:-2` : '';
      const vf = `showinfo${scale}`;
      const args = ['-hide_banner', '-nostats', '-y', '-ss', String(Math.max(0, sourceTarget)), '-i', abs,
        '-frames:v', '1', '-an', '-vf', vf, '-f', 'image2', tmp];
      const run = runFfmpeg(args, ffmpegRunner);
      if (!run.ok || !existsSync(tmp)) {
        try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
        gaps.push({ code: 'sampler-failed', clipId: clip.clipId, time: requestedTimelineTime, message: run.error ?? 'ffmpeg produced no frame' });
        items.push({
          requestedTimelineTime, actualTimelineTime: null, sourceTargetTime, decodedPts: null, timeBase: null,
          seekMethod: 'none', precision: 'unavailable', output: null,
          clipId: clip.clipId, track: clip.track, source: clip.path, sourceTime: sourceTargetTime,
          requestedTime: requestedTimelineTime, actualTime: null, target: targetId,
        });
        continue;
      }
      const parsed = parseShowinfo(run.stderr);
      const decodedPts = parsed.pts;
      const timeBase = parsed.timeBase;
      const speed = Number.isFinite(clip.speed) && clip.speed !== 0 ? clip.speed : 1;
      let precision;
      let actualTimelineTime = null;
      let effectiveSource = sourceTarget;
      /** @type {any} */
      let estimate;
      if (decodedPts != null) {
        const mapped = clip.at + (decodedPts - clip.from) / speed;
        if (Number.isFinite(mapped)) {
          precision = 'decoded-pts';
          actualTimelineTime = roundSec(mapped);
          effectiveSource = decodedPts;
        }
      }
      if (!precision) {
        if (Number.isFinite(fps) && fps > 0) {
          const snapped = Math.floor(sourceTarget * fps + 1e-6) / fps;
          precision = 'frame-estimate';
          effectiveSource = snapped;
          actualTimelineTime = roundSec(clip.at + (snapped - clip.from) / speed);
          estimate = { fps, errorBound: roundSec(1 / fps) };
        } else {
          precision = 'seek-estimate';
          effectiveSource = sourceTarget;
          actualTimelineTime = roundSec(clip.at + (sourceTarget - clip.from) / speed);
          estimate = { sourceTargetTime };
        }
      }
      const renamed = finishOutput(tmp, final);
      if (!renamed) {
        gaps.push({ code: 'sampler-failed', clipId: clip.clipId, time: requestedTimelineTime, message: 'could not move the decoded frame into the cache' });
        items.push({
          requestedTimelineTime, actualTimelineTime: null, sourceTargetTime, decodedPts: null, timeBase: null,
          seekMethod: 'none', precision: 'unavailable', output: null,
          clipId: clip.clipId, track: clip.track, source: clip.path, sourceTime: sourceTargetTime,
          requestedTime: requestedTimelineTime, actualTime: null, target: targetId,
        });
        continue;
      }
      wrote = true;
      const sha256 = fileHashOf(final);
      const meta = {
        sampler: 'sample/2', precision, sourceTargetTime, sourceTime: roundSec(effectiveSource),
        decodedPts, timeBase, actualTimelineTime, seekMethod: 'input-seek', sha256,
        ...(estimate ? { estimate } : {}),
      };
      try { writeFileSync(metaPath, JSON.stringify(meta)); } catch { /* cache metadata is best-effort */ }
      items.push({
        requestedTimelineTime, actualTimelineTime, sourceTargetTime, decodedPts, timeBase,
        seekMethod: 'input-seek', precision, ...(estimate ? { estimate } : {}),
        output: { kind: 'png', path: outRel(name), cached: false, sha256 },
        clipId: clip.clipId, track: clip.track, source: clip.path, sourceTime: roundSec(effectiveSource),
        requestedTime: requestedTimelineTime, actualTime: actualTimelineTime, target: targetId,
      });
    }
  } else {
    /* audio: extract a segment per intersecting sound-bearing clip; muted/disabled clips are filtered unless included */
    let samplerUnavailablePushed = false;
    if (!hasFfmpeg) {
      gaps.push({ code: 'sampler-unavailable', message: 'ffmpeg is not available in this environment; no audio was decoded' });
      samplerUnavailablePushed = true;
    }
    const window = query ?? [requested[0], requested[0] + 0.25];
    const isRange = query != null;
    /** @type {{ clip: any, lo: number, hi: number, sLo: number, sHi: number, muteReason: string | null }[]} */
    const targets = [];
    for (const clip of model.clips) {
      const lo = Math.max(window[0], clip.at);
      const hi = Math.min(isRange ? window[1] : window[0] + 0.25, clip.end);
      if (!(lo < hi)) continue;
      if (clip.disabled || !clip.hasOwnAudio) { skipped.disabled += 1; continue; }
      let muteReason = null;
      if (clip.trackHidden) muteReason = 'track-hidden';
      else if (clip.trackMuted) muteReason = 'track-muted';
      else if (clip.muted || clip.audible === false) muteReason = 'muted';
      if (muteReason && !includeMuted) { skipped.muted += 1; continue; }
      const sLo = sourceAt(clip.nativeSpan, lo - clip.at, clip.raw, clip.native);
      const sHi = sourceAt(clip.nativeSpan, hi - clip.at, clip.raw, clip.native);
      targets.push({ clip, lo, hi, sLo, sHi, muteReason });
    }
    if (!targets.length) gaps.push({ code: 'no-audio', message: 'no sound-bearing clip covers the requested window' });
    for (const { clip, lo, hi, sLo, sHi, muteReason } of targets) {
      const abs = clip.path ? join(rootDir, clip.path) : null;
      const requestedTimelineTime = isRange ? null : roundSec(requested[0]);
      const base = {
        requestedTimelineTime, requestedRange: isRange ? [roundSec(window[0]), roundSec(window[1])] : null,
        sourceTargetTime: roundSec(sLo), decodedPts: null, timeBase: null,
        clipId: clip.clipId, track: clip.track, source: clip.path ?? clip.src, kind: clip.independent ? 'independent' : 'source-track',
        volume: clip.volume, muted: muteReason ? true : clip.muted === true, audible: muteReason ? false : clip.audible === true,
        ...(muteReason ? { reason: muteReason } : {}),
        fade: clip.fade,
        sourceRange: [sLo, sHi].map((v) => roundSec(v)), timeline: [roundSec(lo), roundSec(hi)],
        target: targetId,
      };
      if (!abs || !existsSync(abs)) {
        items.push({
          ...base, requestedTime: requestedTimelineTime, actualTime: null, actualTimelineTime: null,
          precision: 'unavailable', seekMethod: 'none', output: null,
        });
        gaps.push({ code: 'source-missing', clipId: clip.clipId, message: `media file is missing: ${clip.path ?? clip.src}` });
        continue;
      }
      const name = `a${Math.round(lo * 1000)}-${Math.round(hi * 1000)}-${clip.clipId}.m4a`.replace(/[^A-Za-z0-9._-]/g, '_');
      const final = join(cacheDir, name);
      const preAudio = existsSync(final) && readFileSync(final).length > 0;
      let cached = preAudio;
      if (hasFfmpeg && !cached) {
        ensureDir();
        const tmp = `${final}.tmp-${process.pid}.m4a`;
        const run = runFfmpeg(['-hide_banner', '-nostats', '-y', '-ss', String(Math.max(0, sLo)), '-t', String(Math.max(0.01, sHi - sLo)), '-i', abs, '-vn', '-c:a', 'aac', '-b:a', '128k', tmp], ffmpegRunner);
        if (!run.ok || !existsSync(tmp)) {
          try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
          gaps.push({ code: 'sampler-failed', clipId: clip.clipId, range: base.timeline, message: run.error ?? 'ffmpeg produced no audio' });
          items.push({
            ...base, requestedTime: requestedTimelineTime, actualTime: null, actualTimelineTime: null,
            precision: 'unavailable', seekMethod: 'none', output: null,
          });
          continue;
        }
        cached = finishOutput(tmp, final);
        if (cached) wrote = true;
      }
      if (!cached && !hasFfmpeg && !samplerUnavailablePushed) {
        gaps.push({ code: 'sampler-unavailable', message: 'ffmpeg is not available in this environment; no audio was decoded' });
        samplerUnavailablePushed = true;
      }
      /* No audio packet timestamp is decoded: a range has no single actualTime, and a point request keeps the
       * clip-span estimate at the requested position rather than claiming the segment's end time. */
      const actualTimelineTime = cached && !isRange ? roundSec(lo) : null;
      const sha256 = cached ? fileHashOf(final) : null;
      items.push({
        ...base,
        requestedTime: requestedTimelineTime,
        actualTime: actualTimelineTime,
        actualTimelineTime,
        requestedRange: isRange ? [roundSec(window[0]), roundSec(window[1])] : null,
        actualRange: cached ? [roundSec(sLo), roundSec(sHi)] : null,
        precision: cached ? 'source-audio-segment' : 'unavailable',
        seekMethod: cached ? 'input-seek' : 'none',
        ...(cached ? { estimate: isRange ? 'range result: actualTime is null, see actualRange' : 'estimated from the clip timeline span; audio packet timestamps are not decoded' } : {}),
        output: cached ? { kind: 'audio', path: outRel(name), cached: preAudio, sha256 } : null,
      });
    }
    let mixAvailable = false;
    if (typeof mixRenderer === 'function') {
      try {
        const mix = await mixRenderer({ root: rootDir, model, window, requested, isRange, includeMuted: includeMuted === true, cacheDir, cacheRel, stream: 'mix', runFfmpeg: (args) => runFfmpeg(args, ffmpegRunner), hasFfmpeg });
        if (mix && mix.ok !== false && (mix.path || mix.output?.path)) {
          const mixPath = String(mix.path ?? mix.output.path);
          const abs = /^[A-Za-z]:[\\/]|^\//.test(mixPath) ? mixPath : join(rootDir, mixPath);
          const existing = existsSync(abs);
          const sha = existing ? fileHashOf(abs) : (typeof (mix.sha256 ?? mix.output?.sha256) === 'string' ? (mix.sha256 ?? mix.output?.sha256) : null);
          if (sha) {
            const mixActual = mix.actualTime != null ? roundSec(Number(mix.actualTime)) : (isRange ? null : roundSec(requested[0]));
            items.push({
              kind: 'mix', clipId: null, track: null, source: mixPath,
              requestedTimelineTime: isRange ? null : roundSec(requested[0]), actualTimelineTime: mixActual,
              sourceTargetTime: null, decodedPts: null, timeBase: null,
              seekMethod: mix.seekMethod ?? 'input-seek', precision: mix.precision ?? 'mix-render',
              requestedRange: isRange ? [roundSec(window[0]), roundSec(window[1])] : null,
              actualRange: Array.isArray(mix.actualRange) ? mix.actualRange : (isRange ? [roundSec(window[0]), roundSec(window[1])] : null),
              muted: false, audible: true,
              requestedTime: isRange ? null : roundSec(requested[0]), actualTime: mixActual,
              output: { kind: 'mix', path: mixPath, cached: mix.cached === true, sha256: sha },
              target: targetId,
            });
            mixAvailable = true;
          }
        }
      } catch (error) {
        gaps.push({ code: 'mix-unavailable', stream: 'mix', message: `mix renderer failed: ${error instanceof Error ? error.message : String(error)}` });
      }
    }
    if (!mixAvailable) {
      if (!gaps.some((g) => g.code === 'mix-unavailable')) {
        gaps.push({ code: 'mix-unavailable', stream: 'mix', message: 'no composited mix was rendered; per-clip audio segments are the raw contributions' });
      }
    }
  }

  const precisions = items.map((i) => i.precision).filter((p) => p && p !== 'none');
  const exact = stream === 'video'
    ? items.length > 0 && gaps.length === 0 && items.every((i) => i.precision === 'decoded-pts')
    : false;
  const overall = exact ? 'exact'
    : items.some((i) => i.output != null) ? 'partial'
      : 'unavailable';
  /* Compatibility mapping for the pre-T8 overall `precision` vocabulary. */
  let precision;
  if (stream === 'video') {
    const meaningful = precisions.filter((p) => p !== 'unavailable');
    if (!meaningful.length) precision = 'unavailable';
    else if (meaningful.every((p) => p === 'still-file')) precision = 'still-file';
    else if (meaningful.every((p) => p === 'decoded-pts' || p === 'still-file')) precision = 'pts';
    else if (meaningful.includes('frame-estimate')) precision = 'frame-estimate';
    else if (meaningful.includes('seek-estimate')) precision = 'seek-estimate';
    else precision = meaningful.includes('decoded-pts') ? 'pts' : 'unavailable';
  } else {
    if (items.some((i) => i.kind === 'mix' && i.output)) {
      const onlyMix = items.every((i) => i.kind === 'mix');
      precision = onlyMix ? (items.find((i) => i.kind === 'mix')?.precision ?? 'mix-render') : 'source-audio-segment';
    } else if (items.some((i) => i.precision === 'source-audio-segment')) precision = 'source-audio-segment';
    else precision = 'unavailable';
  }
  return {
    schema: SAMPLE_SCHEMA,
    target: targetId,
    filmHash: model.view.filmHash,
    contentRev,
    stream,
    requested: { times: requested, range: query },
    mode: 'source-clip',
    overall,
    precision,
    items,
    cache: { dir: cacheRel, written: wrote, key: cacheKey },
    gaps,
    ...(stream === 'audio' ? { skipped, mixAvailable: items.some((i) => i.kind === 'mix' && i.output != null) } : {}),
    limitations: [
      'frames and audio are sampled from individual source clips, not composited from the film: captions, overlays, boxes, fades and crossfades are not applied',
      'timeline time is computed from the clip span; actualTimelineTime is mapped from the decoded PTS when showinfo reports one, otherwise an estimate',
    ],
    durationMs: Date.now() - started,
  };
}
