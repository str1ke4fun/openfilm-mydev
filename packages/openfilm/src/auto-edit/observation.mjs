/**
 * Mechanical observation for auto-edit (SPEC-031 §4, SPEC-029): read-only snapshot, bidirectional range queries,
 * window reads, subtitle discovery, evidence listing and on-demand sampling.
 *
 * Nothing here runs analysis, probes media, opens cards or calls `look`; missing pieces are reported as status,
 * gaps and limitations. Only `sample` may write its cache under `.film/cache/auto-edit/` and decode with ffmpeg
 * when an explicit time or range is requested.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  AutoEditError, FILM_FILE, canonicalJson, coveredSeconds, filmRevOf, hashCanonical, parseRange, roundSec, sha256Hex, uncoveredRanges,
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

/** Paths and hashes the project already recorded: cards index plus manifest. Never hashes files. */
function projectFacts(root) {
  const cards = readJsonRaw(join(root, '.film', 'cards.json'));
  const manifest = readManifest(root);
  const manifestRaw = readJsonRaw(join(root, '.film', 'assets.json'));
  const manifestStatus = manifestRaw.status === 'missing' ? 'missing'
    : manifestRaw.status === 'corrupt' || !manifest || !Array.isArray(manifest.assets) ? 'corrupt' : 'ok';
  const assets = manifestStatus === 'ok' ? manifest.assets.filter((a) => a && typeof a.path === 'string' && typeof a.id === 'string') : [];
  /** @type {Map<string, { duration: number | null, sha256: string | null, assetId: string | null, role: string | null }>} */
  const byPath = new Map();
  /** @type {Map<string, string>} */
  const ids = new Map();
  /** @type {Map<string, string[]>} */
  const bySha = new Map();
  const add = (path, entry) => {
    const key = posix(String(path)).replace(/^\.\//, '');
    const had = byPath.get(key) ?? { duration: null, sha256: null, assetId: null, role: null };
    const sha = entry.sha256 ? String(entry.sha256).toLowerCase() : null;
    const duration = Number.isFinite(entry.duration) && entry.duration > 0 ? Number(entry.duration) : null;
    const next = {
      duration: had.duration ?? duration,
      sha256: had.sha256 ?? (sha && /^[0-9a-f]{64}$/.test(sha) ? sha : null),
      assetId: had.assetId ?? entry.assetId ?? null,
      role: had.role ?? entry.role ?? null,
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
    add(path, { sha256: c?.sha256, duration: c?.duration });
  }
  for (const asset of assets) {
    ids.set(asset.id, posix(asset.path));
    add(asset.path, { sha256: asset.sha256, duration: asset.duration, assetId: asset.id, role: asset.role ?? null });
  }
  return { cards, manifest, manifestRaw, manifestStatus, assets, byPath, ids, bySha };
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
  const clean = ref.trim().replace(/^\.\//, '').split(/[?#]/, 1)[0];
  if (/^[a-z][a-z0-9+.-]*:/i.test(clean)) {
    throw new AutoEditError('invalid-source', `sourceRef must name a project file or asset id, not an address: ${ref}`, { where: 'sourceRef', actual: ref, exitCode: 2 });
  }
  const raw = clean.replace(/\\/g, '/');
  if (raw.startsWith('/') || /^[A-Za-z]:\//.test(raw)) {
    const rel = refPath(root, raw);
    if (!rel) throw new AutoEditError('invalid-source', `sourceRef is outside the project: ${ref}`, { where: 'sourceRef', actual: ref, exitCode: 2 });
    return rel;
  }
  if (raw.split('/').some((part) => part === '..' || part === '')) {
    throw new AutoEditError('invalid-source', `sourceRef is not a safe project path: ${ref}`, { where: 'sourceRef', actual: ref, exitCode: 2 });
  }
  return raw;
}

/**
 * Expand the film into tracks and clips with raw-precision spans. Unresolved clips (unknown duration, impossible
 * trim, external address) are kept separately with a reason; no media is probed.
 */
function buildModel(root, target = 'main', taskId = null) {
  const view = targetView(root, target, { taskId });
  const baseRoot = view.root;
  const facts = projectFacts(baseRoot);
  const parsed = readFilmFile(view.filmText);
  const doc = parsed.doc;
  const tracks = Array.isArray(doc?.tracks) ? doc.tracks : [];
  /** @type {{ clipId: string, track: number, trackIndex: number, kind: string | null, src: any, path: string | null, sha256: string | null, at: number, from: number, to: number, speed: number, length: number, end: number, native: number | null, disabled: boolean, muted: boolean, volume: number, trackHidden: boolean, trackMuted: boolean, visibility: string, fade: [number, number] | null, independent: boolean, hasOwnAudio: boolean, audible: boolean, raw: any, nativeSpan: any }[]} */
  const clips = [];
  /** @type {{ clipId: string, track: number, kind: string | null, src: any, path: string | null, at: number, reason: string, message: string }[]} */
  const unresolved = [];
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
      const path = refPath(baseRoot, src);
      const info = path ? facts.byPath.get(path) : null;
      const sha256 = info?.sha256 ?? null;
      const at = Number.isFinite(clip.at) ? clip.at : 0;
      const disabled = clip.disabled === true;
      const volume = Number.isFinite(clip.volume) ? Number(clip.volume) : 1;
      const isSound = kind === 'sound';
      const hasOwnAudio = isSound || kind === 'video';
      if (kind === 'sound') hasSound = true; else if (kind) hasPicture = true;
      if (kind && !['video', 'sound', 'still', 'page'].includes(kind)) {
        unresolved.push({ clipId, track: ti, kind, src, path, at, reason: 'unknown-kind', message: `${clipId}: ${String(src)} is not a video, sound, still or page` });
        continue;
      }
      const native = path && facts.byPath.get(path)?.duration != null ? Number(facts.byPath.get(path)?.duration) : null;
      let span;
      try {
        span = clipSpan(clip, native, `clip ${clipId}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const reason = /no length to trim against|has no duration/.test(message) ? 'unknown-duration' : /past the file|starts past|starts below|end after it starts|still has no length/.test(message) ? 'invalid-span' : 'unresolved';
        unresolved.push({ clipId, track: ti, kind, src, path, at, reason, message });
        continue;
      }
      const muted = volume === 0 || track.muted === true || disabled;
      const visibility = track.hidden || disabled ? 'hidden' : 'unknown';
      const independent = isSound && clip.sound !== true;
      const audible = hasOwnAudio && !disabled && !(track.muted === true) && volume > 0;
      clips.push({
        clipId, track: ti, trackIndex: ti, kind, src, path, sha256, at,
        from: span.from, to: span.to, speed: span.speed, length: span.length, end: at + span.length, native,
        disabled, muted, volume, trackHidden: hidden, trackMuted: muted, visibility,
        fade: fittedFade(clipFade(clip), span.length), independent, hasOwnAudio, audible, raw: clip, nativeSpan: span,
      });
    }
    const kind = track.captions ? 'captions' : hasPicture ? 'picture' : hasSound ? 'sound' : 'empty';
    trackRows.push({
      index: ti, kind, locked: track.locked === true, hidden, muted,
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
    let abs;
    try { abs = fileOf(project, FILM_FILE, cap.src); } catch { abs = join(project, cap.src.split(/[?#]/, 1)[0].replace(/^[/\\]+/, '')); }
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
export async function readSnapshot(root, { taskId = null, target = 'main' } = {}) {
  const model = buildModel(root, target, taskId);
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
      try { subtitleFiles.add(posix(refPath(projectRoot, fileOf(projectRoot, FILM_FILE, cap.src)) ?? cap.src)); } catch { subtitleFiles.add(posix(cap.src)); }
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

  const filmClips = model.clips.map((c) => ({
    id: c.clipId, track: c.track, kind: c.kind, src: c.src, path: c.path,
    sourceRange: c.kind === 'still' ? null : [roundSec(c.from), roundSec(c.to)],
    timeline: [roundSec(c.at), roundSec(c.end)], speed: c.speed, disabled: c.disabled,
    visibility: c.visibility, muted: c.muted,
  }));
  const tracks = model.trackRows.map((track) => ({
    index: track.index, kind: track.kind, locked: track.locked, hidden: track.hidden, muted: track.muted,
    ...(track.captions ? { captions: track.captions } : {}),
    clips: model.clips.filter((c) => c.track === track.index).map((c) => ({
      id: c.clipId, kind: c.kind, src: c.src, path: c.path,
      sourceRange: c.kind === 'still' ? null : [roundSec(c.from), roundSec(c.to)],
      timeline: [roundSec(c.at), roundSec(c.end)], speed: c.speed, disabled: c.disabled,
      visibility: c.visibility, muted: c.muted, volume: c.volume,
    })),
  }));
  const warnings = [];
  if (filmProblems.length) warnings.push({ code: 'film-invalid', message: `${filmProblems.length} film.html problem(s)` });
  for (const u of model.unresolved) warnings.push({ code: 'clip-unresolved', clip: u.clipId, message: u.message });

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
      stage: docStage(model.doc), trackCount: tracks.length, clipCount: model.clips.length,
      clips: filmClips,
      ...(model.unresolved.length ? { unresolved: model.unresolved } : {}),
    },
    tracks,
    manifest: {
      status: facts.manifestStatus, path: '.film/assets.json', assetCount: facts.assets.length,
      ...(facts.manifestStatus === 'ok' ? { assets: facts.assets } : {}),
    },
    coverage: {
      duration: duration ? roundSec(duration) : 0,
      clips: { total: model.clips.length + model.unresolved.length, resolved: model.clips.length, unresolved: model.unresolved.length },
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
  let abs;
  try { abs = fileOf(root, FILM_FILE, cap.src); } catch { abs = join(root, String(cap.src).split(/[?#]/, 1)[0].replace(/^[/\\]+/, '')); }
  const rel = refPath(root, abs) ?? posix(String(cap.src));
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
        const read = readVttFile(join(model.root, item.path));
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

function runFfmpeg(args) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { encoding: 'utf8', windowsHide: true });
  return { ok: !r.error && r.status === 0, error: r.error ? r.error.message : r.stderr ? String(r.stderr).trim() : null };
}

/** The displayed pts a decoder lands on near `sourceTime`, when ffprobe can tell us. */
function probePts(file, sourceTime) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', `${Math.max(0, sourceTime)}%+#1`,
    '-show_entries', 'frame=pts_time,best_effort_timestamp_time,time_base', '-of', 'json', file], { encoding: 'utf8', windowsHide: true });
  if (r.error || r.status !== 0) return null;
  try {
    const frame = JSON.parse(r.stdout)?.frames?.[0];
    if (!frame) return null;
    const pts = Number(frame.pts_time ?? frame.best_effort_timestamp_time);
    if (!Number.isFinite(pts)) return null;
    return { pts, timeBase: frame.time_base ?? null };
  } catch { return null; }
}

/**
 * Decode frames or audio at explicitly requested times/range from the target's source clips. Real ffmpeg work,
 * cached under `.film/cache/auto-edit/<cacheKey>/`; when ffmpeg or a clip is unavailable it returns structured gaps
 * with `precision: 'unavailable'` rather than throwing or pretending. Frames are source-clip samples, not a
 * composited film render (no captions, overlays or fades are burned in).
 *
 * @param {string} root
 * @param {{ target?: any, taskId?: string | null, times?: number[] | string, range?: any, stream?: 'video' | 'audio', width?: number }} [opts]
 */
export async function sample(root, { target = 'main', taskId = null, times = null, range = null, stream = 'video', width = null } = {}) {
  const started = Date.now();
  if (!['video', 'audio'].includes(stream)) {
    throw new AutoEditError('invalid-args', `stream must be video or audio, not ${JSON.stringify(stream)}`, { where: 'stream', expected: 'video|audio', actual: stream, exitCode: 2 });
  }
  if (times != null && range != null) throw new AutoEditError('invalid-args', 'pass either times or range, not both', { where: 'times', exitCode: 2 });
  if (times == null && range == null) throw new AutoEditError('invalid-args', 'sample needs times or range', { where: 'times', exitCode: 2 });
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
  const model = buildModel(root, target, taskId);
  const rootDir = model.root;
  const cacheKey = sha256Hex(canonicalJson({
    version: 1, filmHash: model.view.filmHash, target: targetIdentity(model.view), stream,
    times: requested, range: query, width: width ?? null, mode: 'source-clip',
  })).slice(0, 16);
  const cacheDir = join(rootDir, CACHE_DIR, cacheKey);
  const cacheRel = `${CACHE_DIR}/${cacheKey}`;
  const hasFfmpeg = ffmpegAvailable();
  /** @type {any[]} */
  const items = [];
  /** @type {any[]} */
  const gaps = [];
  /** @type {string[]} */
  const limitations = [
    'frames and audio are sampled from individual source clips, not composited from the film: captions, overlays, boxes, fades and crossfades are not applied',
    'timeline time is computed from the clip span; actualTime is the nearest decoded frame when pts is available, otherwise an estimate at the requested position',
  ];
  let wrote = false;
  const ensureDir = () => { if (!existsSync(cacheDir)) { mkdirSync(cacheDir, { recursive: true }); wrote = true; } };
  const outRel = (name) => `${cacheRel}/${name}`;
  const finishOutput = (tmp, final) => {
    try { renameSync(tmp, final); return true; } catch { try { rmSync(tmp, { force: true }); } catch { /* ignore */ } return false; }
  };

  if (stream === 'video') {
    if (!hasFfmpeg) gaps.push({ code: 'sampler-unavailable', message: 'ffmpeg is not available in this environment; no frames were decoded' });
    for (const t of requested) {
      const clip = pictureAt(model, t);
      if (!clip) {
        items.push({ requestedTime: roundSec(t), actualTime: null, precision: 'none', output: null, clipId: null, track: null, source: null, sourceTime: null, pts: null, timeBase: null });
        gaps.push({ code: 'no-clip-at-time', time: roundSec(t), message: `no picture clip covers timeline time ${roundSec(t)} s` });
        continue;
      }
      const sourceTime = sourceAt(clip.nativeSpan, Math.max(0, Math.min(clip.length, t - clip.at)), clip.raw, clip.native);
      if (clip.kind === 'still') {
        const abs = clip.path ? join(rootDir, clip.path) : null;
        if (abs && existsSync(abs)) {
          items.push({
            requestedTime: roundSec(t), actualTime: roundSec(t), precision: 'still-file',
            output: { kind: 'file', path: clip.path, cached: true }, clipId: clip.clipId, track: clip.track, source: clip.path, sourceTime: null, pts: null, timeBase: null,
            target: targetIdentity(model.view),
          });
        } else {
          items.push({ requestedTime: roundSec(t), actualTime: null, precision: 'unavailable', output: null, clipId: clip.clipId, track: clip.track, source: clip.path ?? clip.src, sourceTime: null, pts: null, timeBase: null });
          gaps.push({ code: 'source-missing', clipId: clip.clipId, message: `still file is missing: ${clip.path ?? clip.src}` });
        }
        continue;
      }
      if (clip.kind !== 'video') {
        items.push({ requestedTime: roundSec(t), actualTime: null, precision: 'unavailable', output: null, clipId: clip.clipId, track: clip.track, source: clip.path ?? clip.src, sourceTime: roundSec(sourceTime), pts: null, timeBase: null });
        gaps.push({ code: 'unsupported-clip-kind', clipId: clip.clipId, kind: clip.kind, message: `${clip.kind} clips are not rasterized by sample; open the page or export the film` });
        continue;
      }
      const abs = clip.path ? join(rootDir, clip.path) : null;
      if (!abs || !existsSync(abs)) {
        items.push({ requestedTime: roundSec(t), actualTime: null, precision: 'unavailable', output: null, clipId: clip.clipId, track: clip.track, source: clip.path ?? clip.src, sourceTime: roundSec(sourceTime), pts: null, timeBase: null });
        gaps.push({ code: 'source-missing', clipId: clip.clipId, message: `media file is missing: ${clip.path ?? clip.src}` });
        continue;
      }
      const name = `t${Math.round(t * 1000)}-${clip.clipId}.png`.replace(/[^A-Za-z0-9._-]/g, '_');
      const final = join(cacheDir, name);
      const found = probePts(abs, sourceTime);
      let pts = found?.pts ?? null;
      let timeBase = found?.timeBase ?? null;
      let precision = 'seek-estimate';
      let actualTime = t;
      let actualSource = sourceTime;
      const fps = Number(model.facts.byPath.get(clip.path ?? '')?.fps);
      if (pts != null) {
        precision = 'pts';
        actualSource = pts;
        actualTime = clip.at + (pts - clip.from) / clip.speed;
      } else if (Number.isFinite(fps) && fps > 0) {
        precision = 'frame-estimate';
        actualSource = Math.floor(sourceTime * fps + 1e-6) / fps;
        actualTime = clip.at + (actualSource - clip.from) / clip.speed;
      }
      const pre = existsSync(final) && readFileSync(final).length > 0;
      let cached = pre;
      if (!hasFfmpeg) {
        items.push({ requestedTime: roundSec(t), actualTime: null, precision: 'unavailable', output: pre ? { kind: 'png', path: outRel(name), cached: true } : null, clipId: clip.clipId, track: clip.track, source: clip.path, sourceTime: roundSec(sourceTime), pts: null, timeBase: null });
        continue;
      }
      if (!cached) {
        ensureDir();
        const tmp = `${final}.tmp-${process.pid}.png`;
        const args = ['-ss', String(Math.max(0, sourceTime)), '-i', abs, '-frames:v', '1', '-an',
          ...(Number.isFinite(Number(width)) && Number(width) > 0 ? ['-vf', `scale=${Math.floor(Number(width))}:-2`] : []), tmp];
        const run = runFfmpeg(args);
        if (!run.ok || !existsSync(tmp)) {
          try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
          gaps.push({ code: 'sampler-failed', clipId: clip.clipId, time: roundSec(t), message: run.error ?? 'ffmpeg produced no frame' });
          items.push({ requestedTime: roundSec(t), actualTime: null, precision: 'unavailable', output: null, clipId: clip.clipId, track: clip.track, source: clip.path, sourceTime: roundSec(sourceTime), pts: null, timeBase: null });
          continue;
        }
        cached = finishOutput(tmp, final);
        if (cached) wrote = true;
      }
      items.push({
        requestedTime: roundSec(t), actualTime: roundSec(actualTime), precision,
        output: cached ? { kind: 'png', path: outRel(name), cached: pre } : null,
        clipId: clip.clipId, track: clip.track, source: clip.path, sourceTime: roundSec(actualSource),
        pts, timeBase, ...(precision === 'frame-estimate' ? { estimate: 'snapped to the file fps recorded in the project' } : {}),
        target: targetIdentity(model.view),
      });
    }
  } else {
    /* audio: extract a segment per intersecting sound-bearing clip */
    if (!hasFfmpeg) gaps.push({ code: 'sampler-unavailable', message: 'ffmpeg is not available in this environment; no audio was decoded' });
    const window = query ?? [requested[0], requested[0] + 0.25];
    const isRange = query != null;
    /** @type {any[]} */
    const targets = [];
    for (const clip of model.clips) {
      if (clip.disabled || !clip.hasOwnAudio) continue;
      const lo = Math.max(window[0], clip.at);
      const hi = Math.min(isRange ? window[1] : window[0] + 0.25, clip.end);
      if (!(lo < hi)) continue;
      const sLo = sourceAt(clip.nativeSpan, lo - clip.at, clip.raw, clip.native);
      const sHi = sourceAt(clip.nativeSpan, hi - clip.at, clip.raw, clip.native);
      targets.push({ clip, lo, hi, sLo, sHi });
    }
    if (!targets.length) gaps.push({ code: 'no-audio', message: 'no sound-bearing clip covers the requested window' });
    for (const { clip, lo, hi, sLo, sHi } of targets) {
      const abs = clip.path ? join(rootDir, clip.path) : null;
      const base = {
        requestedTime: isRange ? null : roundSec(requested[0]), requestedRange: isRange ? [roundSec(window[0]), roundSec(window[1])] : null,
        clipId: clip.clipId, track: clip.track, source: clip.path ?? clip.src, kind: clip.independent ? 'independent' : 'source-track',
        volume: clip.volume, muted: clip.muted, audible: clip.audible, fade: clip.fade,
        sourceRange: [sLo, sHi].map((v) => roundSec(v)), timeline: [roundSec(lo), roundSec(hi)],
        target: targetIdentity(model.view),
      };
      if (!abs || !existsSync(abs)) {
        items.push({ ...base, actualTime: null, precision: 'unavailable', output: null, pts: null, timeBase: null });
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
        const run = runFfmpeg(['-ss', String(Math.max(0, sLo)), '-t', String(Math.max(0.01, sHi - sLo)), '-i', abs, '-vn', '-c:a', 'aac', '-b:a', '128k', tmp]);
        if (!run.ok || !existsSync(tmp)) {
          try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
          gaps.push({ code: 'sampler-failed', clipId: clip.clipId, range: base.timeline, message: run.error ?? 'ffmpeg produced no audio' });
          items.push({ ...base, actualTime: null, precision: 'unavailable', output: null, pts: null, timeBase: null });
          continue;
        }
        cached = finishOutput(tmp, final);
        if (cached) wrote = true;
      }
      /* No audio packet timestamp is decoded: a range has no single actualTime, and a point request keeps the
       * clip-span estimate at the requested position rather than claiming the segment's end time. */
      items.push({
        ...base,
        requestedTime: isRange ? null : roundSec(requested[0]),
        actualTime: cached && !isRange ? roundSec(lo) : null,
        requestedRange: isRange ? [roundSec(window[0]), roundSec(window[1])] : null,
        actualRange: cached ? [roundSec(sLo), roundSec(sHi)] : null,
        precision: cached ? 'source-audio-segment' : 'unavailable',
        ...(cached ? { estimate: isRange ? 'range result: actualTime is null, see actualRange' : 'estimated from the clip timeline span; audio packet timestamps are not decoded' } : {}),
        output: cached ? { kind: 'audio', path: outRel(name), cached: preAudio } : null,
        pts: null, timeBase: null,
        ...(hasFfmpeg ? {} : { output: null }),
      });
    }
    items.push({
      clipId: null, track: null, kind: 'mix', actualTime: null, precision: 'unavailable', output: null,
      note: 'no composited mix is produced by sample; the per-clip audio segments above are the raw contributions',
      target: targetIdentity(model.view),
    });
  }

  const precisions = items.map((i) => i.precision).filter((p) => p && p !== 'none');
  const overall = !precisions.length ? 'unavailable'
    : precisions.includes('pts') && precisions.every((p) => p === 'pts' || p === 'still-file') ? 'pts'
      : precisions.includes('frame-estimate') ? 'frame-estimate'
        : precisions.includes('source-audio-segment') ? 'source-audio-segment'
          : precisions.includes('still-file') ? 'still-file'
            : precisions.every((p) => p === 'unavailable') ? 'unavailable' : 'seek-estimate';
  return {
    schema: SAMPLE_SCHEMA,
    target: targetIdentity(model.view),
    filmHash: model.view.filmHash,
    stream,
    requested: { times: requested, range: query },
    mode: 'source-clip',
    precision: overall,
    items,
    cache: { dir: cacheRel, written: wrote },
    gaps,
    limitations,
    durationMs: Date.now() - started,
  };
}
