/**
 * Preview capability, cache keys, leases and partial previews for targets (SPEC-031 §6.2).
 *
 * A preview never falls back to the main film: a candidate/artifact target that cannot be rendered as itself is
 * `unsupported`. The capability matrix is reported per dimension so callers never present a partial preview as equal
 * to an export. Cache output lives under `.film/cache/auto-edit/<cacheKey>/` and never touches the main film, the
 * ledger or baseline snapshots.
 */
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rm, rmdir, stat, unlink as fsUnlink, utimes, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { arch as osArch, platform as osPlatform } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  AutoEditError, AUTO_EDIT_DIR, canonicalJson, contentRevOf, dependencySummary, filmContentHashOf, isoNow, parseRange,
  roundSec, safeProjectPath, sha256Hex, writeJsonAtomic,
} from './core.mjs';
import { clipSpeed, kindOf, lutsOf, readFilmFile } from '../film-doc.mjs';
import { parseTarget, targetView } from './target.mjs';

const CACHE_ROOT = `${AUTO_EDIT_DIR}/cache/auto-edit`;
const LEASE_FILE = '.lease.json';
const TOMBSTONE_FILE = '.tombstone';
const PROTECTED_FILE = '.protected';
const RESERVED_WIN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const REMOTE_RE = /^(?:https?:)?\/\//i;

const str = (/** @type {unknown} */ v) => (typeof v === 'string' ? v : '');
const pidAlive = (/** @type {number} */ pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return /** @type {NodeJS.ErrnoException} */ (e).code === 'EPERM'; }
};

/** Absolute cache root for a project. */
export const previewCacheRoot = (/** @type {string} */ root) => join(resolve(root), CACHE_ROOT);

/** Absolute directory of one cache entry. */
export const previewCacheDir = (/** @type {string} */ root, /** @type {string} */ cacheKey) => {
  const clean = String(cacheKey).replace(/[^A-Za-z0-9._-]/g, '_');
  if (!clean || clean === '.' || clean === '..') throw new AutoEditError('invalid-cache-key', 'cache key must be a non-empty token', { exitCode: 2 });
  return join(previewCacheRoot(root), clean);
};

/** Basic syntactic path check that does not touch the disk. */
function localPathProblem(/** @type {string} */ rel) {
  const slashed = rel.replace(/\\/g, '/');
  if (!slashed || slashed.includes('\0')) return 'empty or invalid path';
  if (slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed) || slashed.startsWith('//')) return 'absolute, drive or UNC paths are not allowed';
  for (const seg of slashed.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') return '".." is not allowed in a project path';
    if (seg.includes(':')) return 'Windows ADS streams are not allowed';
    if (RESERVED_WIN.test(seg.replace(/[. ]+$/, ''))) return 'reserved device names are not allowed';
  }
  return null;
}

/** Collect url(...) references from the page text as local/remote refs with a role. */
function urlRefs(/** @type {string} */ text) {
  /** @type {{ path: string, role: string }[]} */
  const out = [];
  const re = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
  let m;
  while ((m = re.exec(text))) {
    const value = m[2].trim();
    if (!value || value.startsWith('#') || value.startsWith('data:')) continue;
    out.push({ path: value, role: /font/i.test(text.slice(Math.max(0, m.index - 120), m.index)) ? 'font' : 'asset' });
  }
  return out;
}

/**
 * Dependencies a target reads: clip sources, caption files, LUTs, page url() assets and fonts. Entries keep remote
 * and syntactically unsafe paths so callers can refuse them instead of silently ignoring them.
 * @param {string} root @param {{ filmText?: string, origin?: any }} view @param {any} [filmValue]
 * @returns {{ path: string, role: string, remote?: boolean, unsafe?: boolean, reason?: string }[]}
 */
export function targetDependencyRefs(root, view, filmValue) {
  const text = typeof view?.filmText === 'string' ? view.filmText : '';
  const parsed = filmValue && Array.isArray(filmValue.tracks) ? { value: filmValue } : readFilmFile(text);
  const value = parsed?.value ?? { tracks: [] };
  /** @type {Map<string, { path: string, role: string, remote?: boolean, unsafe?: boolean, reason?: string }>} */
  const map = new Map();
  /** @param {unknown} raw @param {string} role */
  const add = (raw, role) => {
    let path = str(raw).trim();
    if (!path) return;
    if (REMOTE_RE.test(path)) {
      map.set(`${path}\0${role}`, { path, role, remote: true });
      return;
    }
    if (path.startsWith('data:')) return;
    const hashIdx = path.indexOf('#');
    if (hashIdx >= 0) path = path.slice(0, hashIdx);
    const qIdx = path.indexOf('?');
    if (qIdx >= 0) path = path.slice(0, qIdx);
    try { path = decodeURIComponent(path); } catch { /* keep as written */ }
    path = path.replace(/\\/g, '/').replace(/^\.\//, '');
    const problem = localPathProblem(path);
    const entry = problem ? { path, role, unsafe: true, reason: problem } : { path, role };
    map.set(`${path}\0${role}`, entry);
  };
  for (const track of Array.isArray(value.tracks) ? value.tracks : []) {
    if (!track || typeof track !== 'object') continue;
    if (track.captions?.src) add(track.captions.src, 'captions');
    for (const clip of Array.isArray(track.clips) ? track.clips : []) {
      if (!clip || typeof clip !== 'object') continue;
      const kind = kindOf(clip);
      add(clip.src, kind);
      if (clip.poster) add(clip.poster, 'poster');
      try {
        for (const lut of lutsOf(clip) ?? []) add(typeof lut === 'string' ? lut : lut?.path ?? lut?.src, 'lut');
      } catch { /* a clip without readable LUT fields has none */ }
      if (clip.captions?.src) add(clip.captions.src, 'captions');
    }
  }
  for (const ref of urlRefs(text)) add(ref.path, ref.role);
  return [...map.values()].sort((a, b) => a.path.localeCompare(b.path) || a.role.localeCompare(b.role));
}

/** All clips of a film value (flat). */
function clipsOf(/** @type {any} */ value) {
  /** @type {any[]} */
  const out = [];
  for (const track of Array.isArray(value?.tracks) ? value.tracks : []) {
    for (const clip of Array.isArray(track?.clips) ? track.clips : []) out.push(clip);
  }
  return out;
}

/** Timeline length covered by clip spans, or null when no clip has a readable span. */
function durationOf(/** @type {any} */ value) {
  let end = null;
  for (const clip of clipsOf(value)) {
    const at = Number(clip?.at) || 0;
    const time = Array.isArray(clip?.time) ? clip.time : null;
    if (time && time.length >= 2 && Number.isFinite(Number(time[0])) && Number.isFinite(Number(time[1]))) {
      const speed = Math.abs(clipSpeed(clip) || 1);
      const length = (Number(time[1]) - Number(time[0])) / speed;
      if (length >= 0) end = Math.max(end ?? 0, at + length);
    } else if (time && time.length === 1 && Number.isFinite(Number(time[0])) && (kindOf(clip) === 'still' || kindOf(clip) === 'page')) {
      const speed = Math.abs(clipSpeed(clip) || 1);
      if (speed > 0) end = Math.max(end ?? 0, at);
    }
  }
  return end;
}

const normSubtitleMode = (/** @type {unknown} */ mode) => {
  const m = str(mode).toLowerCase();
  if (m === 'burn' || m === 'burned' || m === 'burn-in' || m === 'burnin') return 'burn';
  if (m === 'legacy' || m === 'legacy-burn' || m === 'legacy-burned') return 'legacy-burn';
  if (m === 'layer' || m === 'overlay' || m === 'project-layer') return 'layer';
  if (m === 'off' || m === 'none' || m === 'disabled') return 'off';
  return 'native';
};
const normMixMode = (/** @type {unknown} */ mixMode) => (str(mixMode) === 'full-mix' ? 'full-mix' : 'local-mix');

/**
 * Preview capability for a target × subtitle mode × dependency state (SPEC-031 §6.2).
 * @param {{ root: string, target?: unknown, view?: any, subtitleMode?: string, mixMode?: string, deps?: any, fonts?: any, page?: any }} args
 */
export async function previewCapability({ root, target = 'main', view = null, subtitleMode = 'native', mixMode = 'local-mix', deps = null, fonts = null, page = null, normalized: normalizedArg = false } = /** @type {any} */ ({})) {
  const project = resolve(root);
  const parsedTarget = view?.origin?.kind ? null : parseTarget(target);
  const kind = /** @type {'main'|'candidate'|'artifact'} */ (view?.origin?.kind ?? parsedTarget?.kind ?? 'main');
  const v = view ?? targetView(project, target);
  const parsedFilm = readFilmFile(v.filmText ?? '');
  const value = parsedFilm.value ?? { tracks: [] };
  const refs = targetDependencyRefs(project, v, value);
  const remoteRefs = refs.filter((r) => r.remote);
  const unsafeRefs = refs.filter((r) => r.unsafe);
  const localRefs = refs.filter((r) => !r.remote && !r.unsafe);

  /** @type {any} */
  let summary = null;
  if (deps && !Array.isArray(deps) && typeof deps === 'object' && ('depsStatus' in deps || 'dependencies' in deps || 'depsHash' in deps)) {
    summary = {
      depsHash: deps.depsHash ?? null,
      depsStatus: deps.depsStatus ?? 'unverified',
      dependencies: Array.isArray(deps.dependencies) ? deps.dependencies : [],
    };
  } else {
    summary = await dependencySummary(project, Array.isArray(deps) ? deps : localRefs);
  }

  /** @type {{ path: string, role: string, reason: string }[]} */
  const unresolved = [];
  for (const ref of unsafeRefs) unresolved.push({ path: ref.path, role: ref.role, reason: 'path-denied' });
  for (const dep of summary.dependencies) {
    if (dep.exists) continue;
    if (unresolved.some((u) => u.path === dep.path && u.role === dep.role)) continue;
    let reason = 'missing';
    try {
      await safeProjectPath(project, dep.path, { allowMissing: false });
    } catch (e) {
      if (/** @type {any} */ (e)?.code === 'path-denied' || /** @type {any} */ (e)?.code === 'path-missing') {
        reason = /** @type {any} */ (e).code === 'path-denied' ? 'path-denied' : 'missing';
      }
    }
    unresolved.push({ path: dep.path, role: dep.role, reason });
  }
  const targetKind = kind;
  const legacyTarget = targetKind === 'candidate' || targetKind === 'artifact';

  /** @type {{ dimension: string, code: string, message: string, severity: 'unsupported' | 'partial' }[]} */
  const reasons = [];
  const addReason = (/** @type {string} */ dimension, /** @type {string} */ code, /** @type {string} */ message, /** @type {'unsupported'|'partial'} */ severity = 'partial') => {
    reasons.push({ dimension, code, message, severity });
  };

  /* target falls back to main: never silently treat it as main */
  if (legacyTarget && v.origin?.fallback === 'main') {
    addReason('target', 'target-main-fallback', `the ${targetKind} target only resolves to the main film; it is not previewed as main`, 'unsupported');
  }

  /* subtitles */
  const subMode = normSubtitleMode(subtitleMode);
  const captionTracks = (Array.isArray(value.tracks) ? value.tracks : []).filter((t) => t?.captions?.src);
  const subtitleReason = (/** @type {string} */ code, /** @type {string} */ message) => addReason('subtitles', code, message, 'partial');
  /** @type {{ mode: string, status: 'exact'|'partial'|'unsupported', reason?: string }} */
  let subtitles = { mode: subMode, status: 'exact' };
  if (subMode === 'burn' || subMode === 'legacy-burn') {
    if (legacyTarget) {
      subtitles = { mode: subMode, status: 'unsupported', reason: 'legacy-burn-main' };
      addReason('subtitles', 'legacy-burn-main', 'burned subtitles on a candidate or artifact target depend on the main film and cannot stand in for it', 'unsupported');
    } else if (captionTracks.length) {
      subtitles = { mode: subMode, status: 'partial', reason: 'burn-path-differs' };
      addReason('subtitles', 'burn-path-differs', 'subtitles take a different burn/composite path than the native export path');
    }
  } else if (subMode === 'native' || subMode === 'layer') {
    const badCaption = captionTracks.find((t) => unresolved.some((u) => u.role === 'captions' && u.path === String(t.captions.src).replace(/\\/g, '/').replace(/^\.\//, '')));
    const remoteCaption = captionTracks.find((t) => REMOTE_RE.test(String(t.captions?.src ?? '')));
    if (badCaption) {
      subtitles = { mode: subMode, status: 'unsupported', reason: 'subtitle-resource' };
      addReason('subtitles', 'subtitle-resource', 'a caption file is missing or outside the allowed roots', 'unsupported');
    } else if (remoteCaption) {
      subtitles = { mode: subMode, status: 'partial', reason: 'remote-subtitles' };
      subtitleReason('remote-subtitles', 'caption files come from a remote resource whose content cannot be fixed');
    }
  }

  /* fonts */
  const chains = [];
  const fontRe = /font-family\s*:\s*([^;}]+)/gi;
  let fm;
  while ((fm = fontRe.exec(v.filmText ?? ''))) chains.push(fm[1].trim());
  const fontRefs = refs.filter((r) => r.role === 'font');
  const remoteFonts = fontRefs.filter((r) => r.remote);
  const badFonts = fontRefs.filter((r) => r.unsafe || unresolved.some((u) => u.path === r.path && u.role === r.role));
  const chain = Array.isArray(fonts?.chain) ? fonts.chain.map(String) : chains;
  const fontDiffers = Boolean(fonts?.differs) || (Array.isArray(fonts?.exportChain) && canonicalJson(fonts.exportChain.map(String)) !== canonicalJson(chain));
  /** @type {{ status: 'exact'|'partial'|'unsupported', chain?: string[] }} */
  let fontDim = { status: 'exact', ...(chain.length ? { chain } : {}) };
  if (badFonts.length) {
    fontDim = { status: 'unsupported', ...(chain.length ? { chain } : {}) };
    addReason('fonts', 'font-resource', 'a font resource is missing or outside the allowed roots', 'unsupported');
  } else if (remoteFonts.length || fontDiffers) {
    fontDim = { status: 'partial', ...(chain.length ? { chain } : {}) };
    addReason('fonts', 'font-fallback', 'the font fallback chain in this preview differs from the export environment', 'partial');
  }

  /* page */
  const pageClips = clipsOf(value).filter((c) => kindOf(c) === 'page');
  const explicitDynamic = page?.dynamic === true || Boolean(page?.dynamicClips?.length);
  const dynamic = pageClips.length > 0 || explicitDynamic || (legacyTarget && remoteRefs.length > 0);
  const staticPage = pageClips.length === 0 && !explicitDynamic && !(legacyTarget && remoteRefs.length > 0);
  /** @type {{ static: boolean, dynamic?: boolean }} */
  const pageDim = { static: staticPage, dynamic };
  if (legacyTarget && dynamic) {
    addReason('page', 'dynamic-or-remote', 'a dynamic page or remote resource cannot be fixed to the export content for a candidate or artifact', 'partial');
  } else if (!legacyTarget && (pageClips.length > 0 || explicitDynamic)) {
    addReason('page', 'dynamic-page', 'a dynamic page may render differently from the export', 'partial');
  }
  if (!legacyTarget && remoteRefs.length > 0) {
    addReason('deps', 'remote-deps', 'remote dependencies whose content cannot be fixed are present', 'partial');
  }

  /* mix: capability is structural, so no renderer has produced a normalized full-mix output yet */
  const mm = normMixMode(mixMode);
  const normalizedRequested = Boolean(normalizedArg);
  /** @type {{ mixMode: 'local-mix'|'full-mix', normalizedRequested: boolean, normalized: boolean, normalizedClaimed: boolean, comparableToExport: boolean }} */
  const mixDim = { mixMode: mm, normalizedRequested, normalized: false, normalizedClaimed: false, comparableToExport: false };

  /* missing/unsafe resources are unsupported regardless of target */
  if (unresolved.length) {
    addReason('deps', unresolved.some((u) => u.reason === 'path-denied') ? 'path-denied' : 'resource-missing',
      unresolved.some((u) => u.reason === 'path-denied') ? 'a required resource is outside the allowed roots or unsafe' : 'a required resource is missing', 'unsupported');
  }

  let depsStatus = /** @type {'complete'|'partial'|'unverified'} */ (summary.depsStatus ?? 'unverified');
  if (unresolved.length) depsStatus = summary.dependencies.length || localRefs.length ? 'partial' : 'unverified';
  /* remote or unverifiable content is never complete for candidate/artifact */
  if (legacyTarget && (remoteRefs.length > 0 || pageClips.length > 0 || explicitDynamic)) depsStatus = 'partial';
  if (!legacyTarget && remoteRefs.length > 0) depsStatus = 'partial';
  if (!localRefs.length && !remoteRefs.length && !unsafeRefs.length && depsStatus === 'complete') depsStatus = 'unverified';

  if (depsStatus === 'unverified') addReason('deps', 'deps-unverified', 'the dependency contents could not be verified; the preview cannot be exact', 'partial');
  else if (depsStatus === 'partial' && !unresolved.length && !(legacyTarget && dynamic) && !(!legacyTarget && remoteRefs.length)) {
    addReason('deps', 'deps-partial', 'some dependencies could not be verified', 'partial');
  }

  const unsupported = reasons.some((r) => r.severity === 'unsupported');
  const partial = reasons.some((r) => r.severity === 'partial');
  const overall = unsupported ? 'unsupported' : partial ? 'partial' : 'exact';
  /* Comparable export also needs a real normalized full-mix render, which is established by previewTarget. */
  mixDim.comparableToExport = false;

  return {
    overall,
    depsStatus,
    depsHash: summary.depsHash ?? null,
    dimensions: {
      target: { kind: targetKind, ...(v.origin?.id ? { id: v.origin.id } : {}), ...(v.origin?.trialId ? { trialId: v.origin.trialId } : {}) },
      subtitles,
      deps: { status: depsStatus, unresolved, remote: remoteRefs.map((r) => ({ path: r.path, role: r.role })) },
      fonts: fontDim,
      page: pageDim,
      mix: mixDim,
    },
    reasons,
  };
}

/** Normalize a renderer descriptor into a stable string key component. */
function rendererKeyOf(/** @type {unknown} */ r) {
  if (r && typeof r === 'object' && !Array.isArray(r)) {
    const o = /** @type {any} */ (r);
    return `${String(o.id ?? 'unknown')}@${String(o.version ?? 'unknown')}`;
  }
  return r == null ? 'openfilm-preview/1' : String(r);
}

/**
 * Stable cache key from the preview inputs (SPEC-031 §6.2, SPEC-032 §5.7). Environment fields default to the
 * running host so entries from different platforms/renderers never collide. The key binds the actual renderer
 * id/version, candidate/base hashes, semantic content revision, dependency hash, window and subtitle/mix modes.
 * @param {Record<string, any>} parts
 */
export function previewKey(parts = {}) {
  const p = parts && typeof parts === 'object' ? parts : {};
  const norm = {
    targetHash: p.targetHash ?? p.filmHash ?? null,
    candidateHash: p.candidateHash ?? null,
    baseHash: p.baseHash ?? null,
    contentRev: p.contentRev ?? null,
    depsHash: p.depsHash ?? p.depsKey ?? 'unverified',
    range: p.actualRange ?? p.range ?? p.timelineRange ?? null,
    requestedRange: p.requestedRange ?? null,
    window: p.window ?? p.actualRange ?? p.range ?? p.timelineRange ?? null,
    mode: Array.isArray(p.mode) ? p.mode.map(String).sort() : p.mode ?? 'sheet,mix',
    resolution: p.resolution ?? null,
    fps: p.fps ?? null,
    mixMode: normMixMode(p.mixMode),
    normalized: Boolean(p.normalized ?? p.normalizedRequested ?? false),
    loudness: p.loudness ?? null,
    lut: p.lut ?? null,
    subtitleMode: normSubtitleMode(p.subtitleMode),
    includeMuted: Boolean(p.includeMuted ?? false),
    fonts: p.fonts ?? p.fontChain ?? [],
    platform: p.platform ?? osPlatform(),
    arch: p.arch ?? osArch(),
    renderer: rendererKeyOf(p.renderer ?? 'openfilm-preview/1'),
    ffmpeg: p.ffmpeg ?? process.env.OPENFILM_FFMPEG_VERSION ?? 'unknown',
    ...(p.extra && typeof p.extra === 'object' ? { extra: p.extra } : {}),
  };
  return sha256Hex(canonicalJson(norm));
}

/** Read the active lease of a cache entry, or null. */
export async function readLease(/** @type {string} */ root, /** @type {string} */ cacheKey) {
  const file = join(previewCacheDir(root, cacheKey), LEASE_FILE);
  try {
    const value = JSON.parse(await readFile(file, 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch { return null; }
}

/** Whether a lease still holds a reference: refs > 0 and its owner process is alive. */
export function leaseActive(/** @type {any} */ lease) {
  if (!lease || typeof lease !== 'object') return false;
  const refs = Number(lease.refs ?? 0);
  if (!(refs > 0)) return false;
  if (!pidAlive(Number(lease.pid))) return false;
  return true;
}

/**
 * Acquire (or join) the lease for a cache entry. Throws `cache-busy` (exit 3, retryable) when another live process
 * holds it.
 * @param {string} root @param {string} cacheKey
 * @param {{ pid?: number, now?: number, refs?: number, token?: string }} [o]
 */
export async function acquireLease(root, cacheKey, { pid = process.pid, now = Date.now(), refs = 1, token } = {}) {
  const dir = previewCacheDir(root, cacheKey);
  await mkdir(dir, { recursive: true });
  const existing = await readLease(root, cacheKey);
  const mine = token ?? randomBytes(8).toString('hex');
  if (leaseActive(existing)) {
    if (existing.pid === pid && existing.token === mine) {
      const next = { ...existing, refs: Number(existing.refs) + refs, at: isoNow(now) };
      await writeJsonAtomic(join(dir, LEASE_FILE), next);
      return next;
    }
    throw new AutoEditError('cache-busy', `cache entry ${cacheKey} is leased by pid ${existing.pid}`, {
      retryable: true, exitCode: 3, data: { code: 'busy', owner: { pid: existing.pid, token: existing.token, at: existing.at } },
    });
  }
  const lease = { pid, token: mine, refs, at: isoNow(now) };
  await writeJsonAtomic(join(dir, LEASE_FILE), lease);
  return lease;
}

/** Release one reference of a lease; removes the lease file when its refs reach zero. */
export async function releaseLease(root, cacheKey, token) {
  const dir = previewCacheDir(root, cacheKey);
  const existing = await readLease(root, cacheKey);
  if (!existing || existing.token !== token) return false;
  const left = Number(existing.refs ?? 1) - 1;
  if (left > 0) await writeJsonAtomic(join(dir, LEASE_FILE), { ...existing, refs: left });
  else await fsUnlink(join(dir, LEASE_FILE)).catch(() => {});
  return true;
}

/** List files recursively under a directory (relative paths + sizes), without following symlinks. */
async function walkFiles(/** @type {string} */ dir, /** @type {string} */ base = dir) {
  /** @type {{ path: string, rel: string, size: number, mtimeMs: number, dir: string }[]} */
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) { out.push({ path: full, rel: relative(base, full).split(sep).join('/'), size: 0, mtimeMs: 0, dir }); continue; }
    if (entry.isDirectory()) { out.push(...await walkFiles(full, base)); continue; }
    const s = await stat(full).catch(() => null);
    out.push({ path: full, rel: relative(base, full).split(sep).join('/'), size: s?.size ?? 0, mtimeMs: s?.mtimeMs ?? 0, dir });
  }
  return out;
}

/** Delete a directory tree using the injected unlink; on EBUSY/EPERM leaves a tombstone and reports it. */
async function removeEntry(/** @type {string} */ dir, /** @type {string} */ key, { unlink = fsUnlink, now = Date.now(), depth = 0 } = {}) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries) return { removed: true, tombstone: false, freed: 0 };
  let freed = 0;
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (depth === 0 && entry.name === TOMBSTONE_FILE) {
      /* retry removing the tombstone left by an earlier EBUSY; drop it once it can go */
      try { await unlink(full); } catch { /* still busy: the directory stays tombstoned */ }
      continue;
    }
    if (entry.isDirectory()) {
      const sub = await removeEntry(full, key, { unlink, now, depth: depth + 1 });
      freed += sub.freed;
      if (sub.tombstone) return { removed: false, tombstone: true, freed };
      continue;
    }
    const s = await lstat(full).catch(() => null);
    const size = s?.size ?? 0;
    try {
      await unlink(full);
      freed += size;
    } catch (e) {
      const code = /** @type {any} */ (e)?.code ?? 'unknown';
      if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
        await writeFile(join(dir, TOMBSTONE_FILE), JSON.stringify({ key, at: isoNow(now), code, message: e instanceof Error ? e.message : String(e), path: relative(dir, full).split(sep).join('/') }) + '\n', 'utf8').catch(() => {});
        return { removed: false, tombstone: true, freed };
      }
      if (code === 'ENOENT') continue;
      throw e;
    }
  }
  await rmdir(dir).catch(() => {});
  return { removed: true, tombstone: false, freed };
}

/**
 * Prune preview cache entries by least-recently-used order until the cache fits `maxBytes`. Entries with an active
 * lease and protected entries are never removed. Deletion failures on Windows (EBUSY/EPERM) are recorded as
 * `.tombstone` files and retried on the next prune. The main film, ledger and baseline snapshots are outside the
 * cache root and are never touched.
 * @param {string} root @param {{ maxBytes?: number, now?: number, unlink?: (p: string) => Promise<unknown> }} [o]
 */
export async function pruneCache(root, { maxBytes = Infinity, now = Date.now(), unlink = fsUnlink } = {}) {
  const project = resolve(root);
  const base = previewCacheRoot(project);
  const entries = await readdir(base, { withFileTypes: true }).catch(() => []);
  /** @type {{ key: string, dir: string, size: number, mtimeMs: number, lease: any, protected: boolean, tombstone: boolean }[]} */
  const items = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(base, entry.name);
    const files = await walkFiles(dir);
    const size = files.reduce((n, f) => n + f.size, 0);
    const touch = files.filter((f) => f.rel === 'result.json' || f.rel.endsWith('/result.json') || f.rel === `${TOMBSTONE_FILE}`).map((f) => f.mtimeMs);
    const dirStat = await stat(dir).catch(() => null);
    const mtimeMs = Math.max(dirStat?.mtimeMs ?? 0, ...touch, ...files.map((f) => f.mtimeMs));
    const lease = await readLease(project, entry.name);
    const protectedEntry = files.some((f) => f.rel === PROTECTED_FILE);
    const tombstone = files.some((f) => f.rel === TOMBSTONE_FILE);
    items.push({ key: entry.name, dir, size, mtimeMs, lease, protected: protectedEntry, tombstone });
  }
  /** @type {string[]} */
  const skipped = [];
  /** @type {string[]} */
  const kept = [];
  /** @type {string[]} */
  const removed = [];
  /** @type {string[]} */
  const tombstones = [];
  let freed = 0;
  /** @type {typeof items} */
  const removable = [];
  for (const item of items) {
    if (item.protected) { skipped.push(item.key); continue; }
    if (leaseActive(item.lease)) { skipped.push(item.key); continue; }
    removable.push(item);
  }
  let remaining = removable.reduce((n, i) => n + i.size, 0);
  const byAge = [...removable].sort((a, b) => Number(b.tombstone) - Number(a.tombstone) || a.mtimeMs - b.mtimeMs || a.key.localeCompare(b.key));
  for (const item of byAge) {
    if (remaining <= maxBytes && !item.tombstone) { kept.push(item.key); continue; }
    const result = await removeEntry(item.dir, item.key, { unlink, now });
    freed += result.freed;
    remaining -= result.freed;
    if (result.tombstone) { tombstones.push(item.key); skipped.push(item.key); }
    else removed.push(item.key);
  }
  /* recompute used bytes after prune for reporting */
  const leftItems = await readdir(base, { withFileTypes: true }).catch(() => []);
  let usedBytes = 0;
  for (const entry of leftItems) {
    if (!entry.isDirectory()) continue;
    const files = await walkFiles(join(base, entry.name));
    usedBytes += files.reduce((n, f) => n + f.size, 0);
  }
  return { removed, freed, kept, skipped, tombstones, remainingBytes: usedBytes, totalBytes: usedBytes };
}

/** Parse `sheet,mix` (or an array) into known preview modes. */
function parseModes(/** @type {unknown} */ mode) {
  const list = Array.isArray(mode) ? mode : String(mode ?? 'sheet,mix').split(',');
  const out = [];
  for (const raw of list) {
    const m = String(raw).trim().toLowerCase();
    if (m === 'sheet' || m === 'mix' || m === 'video') { if (!out.includes(m)) out.push(m); }
  }
  return out.length ? out : ['sheet', 'mix'];
}

/** Normalize one preview mode result entry. */
function entryOf(/** @type {string} */ mode, /** @type {any} */ raw, requestedRange, actualRange) {
  const e = raw && typeof raw === 'object' ? raw : {};
  const files = Array.isArray(e.files)
    ? e.files.map((/** @type {any} */ f) => (typeof f === 'string' ? f : f && typeof f === 'object' ? String(f.path ?? f.file ?? '') : '')).filter(Boolean)
    : [];
  return {
    mode,
    requestedRange: Array.isArray(e.requestedRange) ? e.requestedRange : requestedRange,
    actualRange: Array.isArray(e.actualRange) ? e.actualRange : actualRange,
    files,
    precision: typeof e.precision === 'string' ? e.precision : 'none',
    ...(e.error ? { error: String(e.error) } : {}),
  };
}

/** Extract renderer id/version returned by one renderer result. */
function rendererMetaOf(/** @type {any} */ raw, fallback = null) {
  if (!raw || typeof raw !== 'object') return fallback ? { id: String(fallback.id), version: String(fallback.version) } : null;
  const rr = raw.renderer && typeof raw.renderer === 'object' && !Array.isArray(raw.renderer) ? raw.renderer : null;
  const id = rr?.id ?? raw.rendererId ?? null;
  const version = rr?.version ?? raw.rendererVersion ?? null;
  if (id == null && version == null) return fallback ? { id: String(fallback.id), version: String(fallback.version) } : null;
  return { id: String(id ?? fallback?.id ?? 'unknown'), version: String(version ?? fallback?.version ?? 'unknown') };
}

/** Resolve an output path returned by a renderer against the project and its cache dirs. */
function resolveOutputPath(/** @type {string} */ filePath, project, modeDir, cacheDir) {
  if (isAbsolute(filePath)) return existsSync(filePath) ? filePath : null;
  for (const base of [project, modeDir, cacheDir]) {
    const candidate = join(base, filePath);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Validate one mode's renderer outputs: files exist and are readable, hashes are computed (and checked when the
 * renderer supplied expected hashes), and optional mime/dimension/frame/audio metadata is structurally valid.
 */
async function inspectModeOutputs({ project, cacheDir, modeDir, mode, raw, entry, requestedRange }) {
  /** @type {{ dimension: string, code: string, message: string, severity: 'partial', mode?: string }[]} */
  const reasons = [];
  /** @type {any[]} */
  const details = [];
  const rawFiles = raw && typeof raw === 'object' && Array.isArray(raw.files) ? raw.files : [];
  /** @type {Map<string, any>} */
  const rawByPath = new Map();
  for (const f of rawFiles) {
    if (typeof f === 'string') rawByPath.set(f, {});
    else if (f && typeof f === 'object') {
      const fp = String(f.path ?? f.file ?? '');
      if (fp) rawByPath.set(fp, f);
    }
  }
  const meta = raw && typeof raw === 'object' ? raw : {};
  if (meta.mime !== undefined && meta.mime !== null && (typeof meta.mime !== 'string' || !/^[\w.+-]+\/[\w.+-]+$/.test(meta.mime.trim()))) {
    reasons.push({ dimension: 'outputs', code: 'invalid-mime', message: `renderer reported an invalid mime type for ${mode}`, severity: 'partial' });
  }
  for (const k of ['width', 'height']) {
    if (meta[k] !== undefined && meta[k] !== null && (!Number.isInteger(Number(meta[k])) || Number(meta[k]) <= 0)) {
      reasons.push({ dimension: 'outputs', code: 'invalid-dimensions', message: `renderer reported invalid ${k} for ${mode}`, severity: 'partial' });
    }
  }
  if (meta.frames !== undefined && meta.frames !== null && (!Number.isInteger(Number(meta.frames)) || Number(meta.frames) <= 0)) {
    reasons.push({ dimension: 'outputs', code: 'no-output-frames', message: `renderer reported no frames for ${mode}`, severity: 'partial' });
  }
  if (meta.audioSeconds !== undefined && meta.audioSeconds !== null) {
    const audioSeconds = Number(meta.audioSeconds);
    const windowSec = Array.isArray(requestedRange) ? Math.max(0, Number(requestedRange[1]) - Number(requestedRange[0])) : 0;
    if (!Number.isFinite(audioSeconds) || audioSeconds < 0) {
      reasons.push({ dimension: 'outputs', code: 'invalid-audio-duration', message: `renderer reported an invalid audio duration for ${mode}`, severity: 'partial' });
    } else if (mode === 'mix' || mode === 'video') {
      if (windowSec > 0 && audioSeconds === 0) {
        reasons.push({ dimension: 'outputs', code: 'output-duration-mismatch', message: `renderer reported zero audio for a ${roundSec(windowSec, 6)} s window in ${mode}`, severity: 'partial' });
      }
    }
  }
  for (const [filePath] of rawByPath) {
    const fmeta = rawByPath.get(filePath) ?? {};
    const abs = resolveOutputPath(filePath, project, modeDir, cacheDir);
    if (!abs) {
      reasons.push({ dimension: 'outputs', code: 'output-missing', message: `renderer output file is missing: ${filePath}`, severity: 'partial' });
      details.push({ mode, path: filePath, sha256: null, bytes: null, verified: false, error: 'missing' });
      continue;
    }
    try {
      const data = await readFile(abs);
      const sha = sha256Hex(data);
      const expected = typeof fmeta.sha256 === 'string' ? fmeta.sha256 : null;
      if (expected && expected !== sha) {
        reasons.push({ dimension: 'outputs', code: 'output-hash-mismatch', message: `renderer output hash does not match for ${filePath}`, severity: 'partial' });
      }
      /** @type {any} */
      const detail = { mode, path: filePath, sha256: sha, bytes: data.length, verified: !(expected && expected !== sha) };
      if (typeof fmeta.mime === 'string' && fmeta.mime.trim()) detail.mime = fmeta.mime.trim();
      for (const k of ['width', 'height', 'frames']) {
        if (fmeta[k] !== undefined && fmeta[k] !== null && Number.isFinite(Number(fmeta[k]))) detail[k] = Number(fmeta[k]);
      }
      details.push(detail);
    } catch (e) {
      reasons.push({ dimension: 'outputs', code: 'output-unreadable', message: `renderer output file is unreadable: ${filePath}`, severity: 'partial' });
      details.push({ mode, path: filePath, sha256: null, bytes: null, verified: false, error: 'unreadable' });
    }
  }
  if (entry.files.length === 0 && raw && typeof raw === 'object' && Array.isArray(raw.files) && raw.files.length > 0) {
    /* paths were normalized away as empty */
    reasons.push({ dimension: 'outputs', code: 'output-missing', message: `renderer returned ${raw.files.length} output(s) without a path for ${mode}`, severity: 'partial' });
  }
  return { files: details, reasons };
}

/**
 * Preview any target (main, candidate or artifact). Never modifies the main film; writes only cache entries under
 * `.film/cache/auto-edit/<cacheKey>/`. Base capability comes from `previewCapability`; after rendering the
 * effective capability is re-derived from the renderer, verified outputs and dependency state (SPEC-032 §5.7).
 * A target with no renderer or no outputs is never exact.
 * @param {string} root
 * @param {{ target?: unknown, timelineRange?: string | [number, number] | null, mode?: string | string[], resolution?: any, fps?: any, mixMode?: string, normalized?: boolean, subtitleMode?: string, now?: number, render?: Function, renderer?: { id?: string, version?: string }, includeMuted?: boolean, candidateHash?: string | null, baseHash?: string | null, fonts?: any, page?: any, deps?: any, taskId?: string | null, trialId?: string | null }} [opts]
 */
export async function previewTarget(root, opts = {}) {
  const project = resolve(root);
  const {
    target = 'main', timelineRange = null, mode = 'sheet,mix', resolution = null, fps = null,
    mixMode = 'local-mix', normalized = false, subtitleMode = 'native', now = Date.now(),
    render = null, fonts = null, page = null, deps = null, includeMuted = false,
  } = opts;
  const view = targetView(project, target, { taskId: opts.taskId ?? null });
  const subMode = normSubtitleMode(subtitleMode);
  const mm = normMixMode(mixMode);
  const normalizedRequested = Boolean(normalized);
  const cap = await previewCapability({
    root: project, target, view, subtitleMode: subMode, mixMode: mm, deps, fonts, page,
    normalized: normalizedRequested,
  });
  let requestedRange = null;
  if (timelineRange != null) requestedRange = parseRange(timelineRange, 'timeline');
  const parsed = readFilmFile(view.filmText);
  const filmValue = parsed.value ?? { tracks: [] };
  const duration = durationOf(filmValue);
  if (!requestedRange) requestedRange = [0, roundSec(duration ?? 0, 6)];
  let actualRange = [...requestedRange];
  if (duration != null) actualRange = [Math.max(0, Math.min(requestedRange[0], duration)), Math.max(0, Math.min(requestedRange[1], duration))];
  const modes = parseModes(mode);
  const contentRev = contentRevOf(filmContentHashOf(filmValue));
  const candidateHash = opts.candidateHash ?? (view.origin?.kind === 'candidate' ? view.filmHash : null);
  let baseHash = opts.baseHash ?? null;
  if (baseHash == null && view.origin?.kind === 'candidate' && typeof view.origin.path === 'string') {
    try {
      const candDir = join(project, ...view.origin.path.split('/').slice(0, -1));
      const meta = JSON.parse(await readFile(join(candDir, 'candidate.json'), 'utf8'));
      if (typeof meta?.baseHash === 'string') baseHash = meta.baseHash;
    } catch { /* candidate metadata is optional for the cache key */ }
  }

  /** @type {Record<string, any>} */
  const previews = {};
  const warnings = [];
  const nextActions = [];
  if (cap.overall === 'unsupported') {
    return {
      ok: false,
      status: 'unsupported',
      capabilityOverall: 'unsupported',
      target: typeof target === 'string' ? target : (target?.kind ?? 'main'),
      origin: view.origin,
      targetHash: view.filmHash,
      filmHash: view.filmHash,
      filmRev: view.filmRev,
      contentRev,
      candidateHash,
      baseHash,
      capability: cap,
      effectiveCapability: { overall: 'unsupported', baseOverall: 'unsupported', renderer: null, outputs: { files: 0, hashes: 0, verified: false }, reasons: cap.reasons },
      depsStatus: cap.depsStatus,
      requestedRange,
      actualRange: null,
      cacheKey: null,
      cacheDir: null,
      previews,
      files: [],
      renderer: null,
      outputs: { files: 0, hashes: 0, verified: false },
      reasons: cap.reasons,
      warnings: cap.reasons.map((r) => ({ code: r.code, message: r.message, dimension: r.dimension })),
      nextActions: [{ action: 'use-supported-target-or-mode', reason: 'unsupported preview; no fallback to main' }],
    };
  }

  const renderFn = typeof render === 'function' ? render : null;
  const declaredRenderer = renderFn
    ? (opts.renderer && typeof opts.renderer === 'object' ? opts.renderer
      : (/** @type {any} */ (renderFn).renderer && typeof /** @type {any} */ (renderFn).renderer === 'object' ? /** @type {any} */ (renderFn).renderer : null))
    : null;
  /* A stable declared renderer identity lets a verified cache entry be served again; anonymous renderers always render. */
  const cacheAllowed = Boolean(renderFn && declaredRenderer);
  /** @type {{ id: string, version: string }} */
  let rendererMeta = renderFn
    ? (declaredRenderer
      ? { id: String(declaredRenderer.id ?? 'injected'), version: String(declaredRenderer.version ?? '1') }
      : { id: 'injected', version: '1' })
    : { id: 'openfilm-preview/1', version: '0' };

  /** @param {{ id: string, version: string }} rm */
  const keyFor = (rm) => previewKey({
    targetHash: view.filmHash,
    candidateHash,
    baseHash,
    contentRev,
    depsHash: cap.depsHash ?? 'unverified',
    requestedRange,
    actualRange,
    window: actualRange,
    mode: modes,
    resolution, fps, mixMode: mm, normalized: normalizedRequested, subtitleMode: subMode,
    includeMuted: Boolean(includeMuted),
    fonts: cap.dimensions.fonts.chain ?? [],
    renderer: rm,
  });

  /** One render pass for a fixed cache key: reuse verified cached entries, render the rest, write result.json. */
  const renderPass = async (/** @type {string} */ key, /** @type {string} */ dir, /** @type {{ id: string, version: string }} */ rm) => {
    const passPreviews = {};
    /** @type {Map<string, any>} */
    const rawByMode = new Map();
    /** @type {Map<string, string|null>} */
    const errorsByMode = new Map();
    /** @type {Map<string, any[]>} */
    const detailsByMode = new Map();
    /** @type {Map<string, any[]>} */
    const outputReasonsByMode = new Map();
    let cacheHits = 0;
    await mkdir(dir, { recursive: true });
    const lease = await acquireLease(project, key, { now });
    try {
      for (const m of modes) {
        const modeDir = join(dir, m);
        const resultPath = join(modeDir, 'result.json');
        /* cache hit only when the entry's renderer/target/range metadata matches and files still hash equal */
        let cached = null;
        if (cacheAllowed) try {
          const stored = JSON.parse(await readFile(resultPath, 'utf8'));
          const cm = stored?.cacheMeta;
          if (!stored.error && cm && cm.version === 1
            && cm.renderer?.id === rm.id && cm.renderer?.version === rm.version
            && cm.targetHash === view.filmHash
            && (cm.candidateHash ?? null) === (candidateHash ?? null)
            && (cm.baseHash ?? null) === (baseHash ?? null)
            && cm.contentRev === contentRev
            && cm.mode === m
            && canonicalJson(cm.requestedRange ?? null) === canonicalJson(requestedRange)
            && canonicalJson(cm.actualRange ?? null) === canonicalJson(actualRange)
            && Boolean(cm.includeMuted) === Boolean(includeMuted)
            && Array.isArray(stored.files) && stored.files.length > 0 && Array.isArray(stored.fileDetails)
            && stored.fileDetails.every((/** @type {any} */ d) => d && d.verified === true && typeof d.sha256 === 'string' && d.sha256)) {
            const details = [];
            let ok = true;
            for (const f of stored.files) {
              const d = stored.fileDetails.find((/** @type {any} */ x) => x && x.path === f);
              if (!d || d.verified !== true || typeof d.sha256 !== 'string' || !d.sha256) { ok = false; break; }
              const abs = isAbsolute(f) ? f : join(project, f);
              try {
                const bytes = await readFile(abs);
                if (sha256Hex(bytes) !== d.sha256) { ok = false; break; }
                details.push({ ...d, verified: true, bytes: bytes.length });
              } catch { ok = false; break; }
            }
            if (ok) cached = { stored, details };
          }
        } catch { cached = null; }
        if (cached) {
          cacheHits += 1;
          const { stored, details } = cached;
          passPreviews[m] = { ...stored, fileDetails: details, cached: true, resultFile: relative(project, resultPath).split(sep).join('/') };
          rawByMode.set(m, {
            __cached: true, renderer: stored.renderer ?? { id: rm.id, version: rm.version, executed: true },
            targetHash: stored.cacheMeta.targetHash, actualRange: stored.actualRange,
            ...(typeof stored.rawNormalized === 'boolean' ? { normalized: stored.rawNormalized } : {}),
          });
          errorsByMode.set(m, stored.error ?? null);
          detailsByMode.set(m, details);
          outputReasonsByMode.set(m, []);
          continue;
        }
        let raw = null;
        let error = null;
        if (renderFn) {
          try {
            raw = await renderFn({
              root: project, target, view, capability: cap, cacheDir: dir, key, mode: m,
              requestedRange, actualRange, timelineRange: timelineRange ?? null,
              resolution, fps, mixMode: mm, normalized: normalizedRequested, subtitleMode: subMode, now,
              includeMuted: Boolean(includeMuted), renderer: { ...rm },
            });
          } catch (e) {
            error = e instanceof Error ? e.message : String(e);
          }
        } else {
          error = 'render-unavailable';
        }
        rawByMode.set(m, raw);
        errorsByMode.set(m, error);
        const entry = entryOf(m, raw, requestedRange, actualRange);
        if (error && !entry.error) entry.error = error;
        const inspected = await inspectModeOutputs({ project, cacheDir: dir, modeDir, mode: m, raw, entry, requestedRange });
        const returnedRenderer = rendererMetaOf(raw, null);
        const storedEntry = {
          schema: 'openfilm.preview-entry/1',
          ...entry,
          renderer: { id: rm.id, version: rm.version, executed: !error && raw != null, ...(returnedRenderer ? { returned: returnedRenderer } : {}), ...(error ? { error } : {}) },
          fileDetails: inspected.files,
          ...(raw && typeof raw === 'object' && typeof raw.normalized === 'boolean' ? { rawNormalized: raw.normalized } : {}),
          cacheMeta: {
            version: 1, renderer: { id: rm.id, version: rm.version }, targetHash: view.filmHash,
            candidateHash: candidateHash ?? null, baseHash: baseHash ?? null, contentRev, mode: m,
            requestedRange, actualRange, includeMuted: Boolean(includeMuted),
          },
        };
        await mkdir(modeDir, { recursive: true });
        await writeJsonAtomic(resultPath, storedEntry);
        await utimes(modeDir, new Date(now), new Date(now)).catch(() => {});
        detailsByMode.set(m, inspected.files);
        outputReasonsByMode.set(m, inspected.reasons);
        passPreviews[m] = { ...storedEntry, resultFile: relative(project, resultPath).split(sep).join('/') };
      }
    } finally {
      await releaseLease(project, key, lease.token);
    }
    return { previews: passPreviews, rawByMode, errorsByMode, detailsByMode, outputReasonsByMode, cacheHits };
  };

  let key = keyFor(rendererMeta);
  let dir = previewCacheDir(project, key);
  let pass = await renderPass(key, dir, rendererMeta);
  /* If the renderer identified itself with a different id/version at runtime, bind the real identity into the key. */
  if (renderFn) {
    let actualMeta = null;
    for (const m of modes) {
      const raw = pass.rawByMode.get(m);
      if (!raw || raw.__cached) continue;
      const rm = rendererMetaOf(raw, null);
      if (rm) { actualMeta = rm; break; }
    }
    if (actualMeta && (actualMeta.id !== rendererMeta.id || actualMeta.version !== rendererMeta.version)) {
      const finalKey = keyFor(actualMeta);
      if (finalKey !== key) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
        rendererMeta = actualMeta;
        key = finalKey;
        dir = previewCacheDir(project, key);
        pass = await renderPass(key, dir, rendererMeta);
      }
    }
  }
  const { rawByMode, errorsByMode, detailsByMode, outputReasonsByMode } = pass;
  for (const [m, p] of Object.entries(pass.previews)) previews[m] = p;

  const rendererMissing = !renderFn;
  const baseReasons = cap.reasons.map((r) => ({ ...r }));
  /** @type {any[]} */
  const effReasons = [...baseReasons];
  /** @param {any} r */
  const pushReason = (r) => {
    if (effReasons.some((x) => x.dimension === r.dimension && x.code === r.code && (x.mode ?? null) === (r.mode ?? null))) return;
    effReasons.push({ severity: 'partial', ...r });
  };
  if (rendererMissing) {
    pushReason({ dimension: 'renderer', code: 'render-unavailable', message: 'no preview renderer was available; no frame or audio output was produced' });
  }
  let executedAny = false;
  let rendererFailed = false;
  /** @type {string|null} */
  let firstRendererError = null;
  let outputProblems = 0;
  /** @type {any[]} */
  const allFileDetails = [];
  for (const m of modes) {
    const raw = rawByMode.get(m);
    const err = errorsByMode.get(m);
    const details = detailsByMode.get(m) ?? [];
    for (const d of details) allFileDetails.push({ ...d, mode: m });
    if (raw && raw.__cached) { executedAny = true; continue; }
    if (err) {
      rendererFailed = true;
      firstRendererError = firstRendererError ?? err;
      pushReason({ dimension: 'renderer', code: 'render-failed', message: `the preview renderer failed for ${m}: ${err}`, mode: m });
      continue;
    }
    if (raw == null) continue;
    executedAny = true;
    if (typeof raw === 'object' && raw.error) {
      rendererFailed = true;
      firstRendererError = firstRendererError ?? String(raw.error);
      pushReason({ dimension: 'renderer', code: 'render-failed', message: `the preview renderer failed for ${m}: ${String(raw.error)}`, mode: m });
      continue;
    }
    if (typeof raw === 'object') {
      const th = raw.targetHash ?? raw.filmHash ?? raw.candidateHash ?? null;
      if (th != null && String(th) !== view.filmHash) {
        pushReason({ dimension: 'target', code: 'target-hash-mismatch', message: `renderer target hash ${String(th)} does not match requested target ${view.filmHash}`, mode: m });
      }
      if (Array.isArray(raw.actualRange)) {
        const same = raw.actualRange.length === 2
          && Math.abs(Number(raw.actualRange[0]) - requestedRange[0]) < 1e-6
          && Math.abs(Number(raw.actualRange[1]) - requestedRange[1]) < 1e-6;
        if (!same && raw.rangeOverride !== true) {
          pushReason({ dimension: 'range', code: 'range-mismatch', message: `renderer window [${raw.actualRange.join(', ')}] does not match requested [${requestedRange.join(', ')}]`, mode: m });
        }
      }
    }
    for (const r of outputReasonsByMode.get(m) ?? []) {
      outputProblems += 1;
      pushReason({ ...r, mode: m });
    }
  }
  const totalFiles = allFileDetails.length;
  if (!rendererMissing && totalFiles === 0) {
    pushReason({ dimension: 'outputs', code: 'no-output-files', message: 'the preview renderer produced no output files' });
  }
  const hashes = allFileDetails.filter((d) => typeof d.sha256 === 'string' && d.sha256.length > 0).length;
  const outputsVerified = totalFiles > 0 && outputProblems === 0 && allFileDetails.every((d) => d.verified === true && typeof d.sha256 === 'string');
  const outputs = { files: totalFiles, hashes, verified: outputsVerified };
  const rendererInfo = {
    id: rendererMeta.id,
    version: rendererMeta.version,
    executed: rendererMissing ? false : executedAny,
    ...(firstRendererError ? { error: firstRendererError } : {}),
  };
  const extraReasons = effReasons.length - baseReasons.length;
  let effectiveOverall;
  if (rendererMissing) effectiveOverall = 'unavailable';
  else if (totalFiles === 0) effectiveOverall = 'partial';
  else if (cap.overall === 'exact' && extraReasons === 0) effectiveOverall = 'exact';
  else effectiveOverall = 'partial';
  const status = effectiveOverall === 'exact' ? 'exact' : effectiveOverall === 'unavailable' ? 'unavailable' : 'partial';

  if (rendererMissing || rendererFailed || totalFiles === 0) {
    warnings.push({ code: 'render-unavailable', message: 'no frame/audio renderer output was available for this preview; the cache records the attempt only' });
  }
  for (const r of effReasons) {
    if (warnings.some((w) => w.code === r.code)) continue;
    warnings.push({ code: r.code, message: r.message, dimension: r.dimension });
  }
  if (effectiveOverall !== 'exact') {
    if (rendererMissing || rendererFailed || totalFiles === 0 || outputProblems > 0) {
      nextActions.push({ action: 'provide-renderer', reason: 'a renderer with verified outputs is required for an exact preview' });
    }
    nextActions.push({ action: 'inspect-structural-diff', reason: 'inspect the structural capability and output verification details before relying on this preview' });
  }
  /* Only a real renderer output for a full-mix mode can back a normalized / export-comparable claim. */
  const fullMixModes = modes.filter((m) => (m === 'mix' || m === 'video') && previews[m]?.files?.length && !previews[m]?.error
    && (detailsByMode.get(m) ?? []).every((d) => d.verified === true && typeof d.sha256 === 'string'));
  const rawClaimOf = (m) => {
    const raw = rawByMode.get(m);
    return raw && typeof raw === 'object' && typeof raw.normalized === 'boolean' ? raw.normalized : undefined;
  };
  const normalizedClaimed = !rendererMissing && normalizedRequested && mm === 'full-mix'
    && fullMixModes.length > 0
    && fullMixModes.every((m) => rawClaimOf(m) !== false)
    && fullMixModes.some((m) => rawClaimOf(m) === true || rawClaimOf(m) === undefined);
  const comparableToExport = normalizedClaimed && mm === 'full-mix' && normalizedRequested === true
    && cap.depsStatus === 'complete' && cap.overall === 'exact' && effectiveOverall === 'exact' && status === 'exact';
  cap.dimensions.mix = {
    ...cap.dimensions.mix,
    normalizedRequested,
    normalized: normalizedClaimed,
    normalizedClaimed,
    comparableToExport,
  };
  const effectiveCapability = {
    overall: effectiveOverall,
    baseOverall: cap.overall,
    renderer: rendererInfo,
    outputs,
    reasons: effReasons,
    dimensions: cap.dimensions,
  };
  const files = allFileDetails.map((d) => ({
    mode: d.mode,
    path: d.path,
    sha256: d.sha256,
    bytes: d.bytes,
    ...(d.mime ? { mime: d.mime } : {}),
    ...(d.width !== undefined ? { width: d.width } : {}),
    ...(d.height !== undefined ? { height: d.height } : {}),
    ...(d.verified !== true ? { verified: false } : {}),
  }));
  return {
    ok: true,
    status,
    capabilityOverall: effectiveOverall,
    effectiveCapability,
    target: typeof target === 'string' ? target : target?.id ?? target?.kind ?? 'main',
    origin: view.origin,
    targetHash: view.filmHash,
    filmHash: view.filmHash,
    filmRev: view.filmRev,
    contentRev,
    candidateHash,
    baseHash,
    capability: cap,
    depsStatus: cap.depsStatus,
    requestedRange,
    actualRange,
    cacheKey: key,
    cacheDir: relative(project, dir).split(sep).join('/'),
    previews,
    files,
    renderer: rendererInfo,
    outputs,
    reasons: effReasons,
    warnings,
    nextActions,
  };
}

/**
 * Preview a candidate by id. Never falls back to the main film and never writes the main film.
 * @param {string} root
 * @param {{ candidateId: string, taskId?: string | null, trialId?: string | null } & Record<string, any>} opts
 */
export async function previewCandidate(root, opts = /** @type {any} */ ({})) {
  const { candidateId, taskId = null, trialId = null, ...rest } = opts;
  if (!candidateId) throw new AutoEditError('invalid-arguments', 'candidateId is required', { where: 'candidateId', exitCode: 2 });
  return previewTarget(root, { ...rest, target: `candidate:${candidateId}`, taskId, trialId });
}

/** Generic preview alias accepted by SPEC-031 §2.1: candidate when `candidateId` is given, else a target. */
export async function preview(root, opts = {}) {
  if (opts?.candidateId && !opts.target) return previewCandidate(root, /** @type {any} */ (opts));
  return previewTarget(root, opts);
}
