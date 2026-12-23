/**
 * Project and material context for auto-edit (SPEC-031 §5, R-532).
 *
 * Read-only: context reads the existing snapshot, task records, manifest, cards index, generation records,
 * analysis outputs and caption files. It never probes media, builds cards, indexes, enriches, uploads, samples
 * or writes anything to the project. Sampling and review are separate explicit actions.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import {
  AutoEditError, canonicalJson, hashCanonical, parseRange, roundSec, sha256Hex,
} from './core.mjs';
import {
  collectCandidateIds, lastValidReviewFor, nextActionsFor, readTask, scanOperations,
} from './tasks.mjs';
import { cuePlain, readVtt } from '../captions.mjs';
import { CARD_STATES } from '../cards-store.mjs';

export const CONTEXT_SCHEMA = 'openfilm.context/1';
export const CONTEXT_ENVELOPE_SCHEMA = CONTEXT_SCHEMA;
export const DEFAULT_BUDGET = 4096;
export const INCREMENTAL_BUDGET = 2048;
export const DEFAULT_MAX_IMAGES = 2;
export const DEFAULT_MATERIAL_LIMIT = 8;
export const WINDOW_FIELDS = Object.freeze(['frames', 'captions', 'audio', 'evidence', 'coverage', 'gaps', 'limitations', 'sources', 'uses']);
export const SEARCH_CATEGORIES = Object.freeze(['file-name', 'human-description', 'transcript', 'generation-prompt', 'model-description']);
/** Projection fields per resource (SPEC-032 §5.9). Unknown fields are invalid-arguments (exit 2). */
export const FIELDS = Object.freeze({
  project: Object.freeze(['clipCount', 'clips', 'materials', 'tracks', 'film', 'tasks', 'candidates', 'changes']),
  material: Object.freeze(['id', 'path', 'duration', 'streams', 'role', 'provenance', 'resolved', 'reason']),
  window: WINDOW_FIELDS,
});

/** Return a shallow copy holding only the requested fields that exist on `obj` (order follows fields). */
export function projectProjection(obj, fields) {
  if (!isRecord(obj)) return {};
  const list = fields == null || fields === ''
    ? []
    : (Array.isArray(fields) ? fields.map(String) : String(fields).split(',').map((f) => f.trim()).filter(Boolean));
  const out = {};
  for (const raw of list) {
    const field = String(raw).trim();
    if (!field) continue;
    if (Object.prototype.hasOwnProperty.call(obj, field)) out[field] = obj[field];
  }
  return out;
}
const DEFAULT_QUERIED_FIELDS = Object.freeze(['frames', 'captions', 'audio', 'evidence', 'coverage', 'gaps', 'sources', 'uses']);
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'bmp', 'tif', 'tiff', 'svg']);
const VIDEO_EXT = new Set(['mp4', 'mov', 'mkv', 'webm', 'm4v', 'avi', 'mpg', 'mpeg', 'ts']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'aiff', 'wma']);
const SUBTITLE_EXT = new Set(['vtt', 'srt', 'ass', 'ssa']);

/* ── small helpers ────────────────────────────────────────────────────────── */

/** @param {unknown} v @returns {v is Record<string, any>} */
const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** @param {unknown} e @returns {e is NodeJS.ErrnoException} */
const errno = (e) => Boolean(e) && typeof e === 'object';

function readJsonSync(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return isRecord(value) || Array.isArray(value) ? value : null;
  } catch { return null; }
}

function readTextSync(file) {
  try { return readFileSync(file, 'utf8'); } catch { return null; }
}

/** Normalize a project-relative media reference; reject URLs, traversal and empty strings. */
function cleanRef(value) {
  if (typeof value !== 'string') return null;
  let s = value.trim();
  if (!s) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(s) && !/^[A-Za-z]:[\\/]/.test(s)) return null;
  s = s.split(/[?#]/, 1)[0].replace(/\\/g, '/');
  s = s.replace(/^\.\//, '').replace(/^\/+/, '');
  if (!s) return null;
  const parts = s.split('/');
  if (parts.some((p) => p === '..')) return null;
  return parts.filter((p) => p && p !== '.').join('/');
}

function extOf(ref) {
  const clean = cleanRef(ref);
  if (!clean) return '';
  const base = clean.slice(clean.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

function mediaKindOf(ref, hint) {
  const h = typeof hint === 'string' ? hint.trim().toLowerCase() : '';
  if (h === 'video' || h === 'audio' || h === 'image' || h === 'subtitle') return h;
  if (h === 'still' || h === 'picture' || h === 'photo' || h === 'image-search' || h === 'cutout') return 'image';
  if (h === 'sound' || h === 'music' || h === 'sfx' || h === 'tts') return 'audio';
  if (h === 'page') return 'page';
  if (h === 'caption' || h === 'captions' || h === 'vtt' || h === 'asr') return 'subtitle';
  if (h === 'film' || h === 'other') return 'other';
  const ext = extOf(ref);
  if (IMAGE_EXT.has(ext)) return 'image';
  if (AUDIO_EXT.has(ext)) return 'audio';
  if (SUBTITLE_EXT.has(ext)) return 'subtitle';
  if (VIDEO_EXT.has(ext)) return 'video';
  return 'other';
}

/** Collapse media kinds into the inventory media types. */
function mediaTypeOf(kind) {
  const k = String(kind ?? '').toLowerCase();
  if (['video', 'audio', 'image', 'subtitle'].includes(k)) return k;
  if (['still', 'picture', 'photo'].includes(k)) return 'image';
  if (['sound', 'music', 'sfx', 'tts'].includes(k)) return 'audio';
  if (['caption', 'captions', 'vtt'].includes(k)) return 'subtitle';
  return 'other';
}

function resolveProjectFile(root, ref) {
  const clean = cleanRef(ref);
  if (!clean || clean.includes('\0')) return null;
  const project = resolve(root);
  const abs = resolve(project, clean);
  if (abs !== project && !abs.startsWith(project + sep)) return null;
  return abs;
}

function isFile(abs) {
  try { return statSync(abs).isFile(); } catch { return false; }
}

function existingImageFile(root, ref, hint) {
  if (!root || typeof root !== 'string') return null;
  const clean = cleanRef(ref);
  if (!clean) return null;
  if (mediaTypeOf(mediaKindOf(clean, hint)) !== 'image' && !IMAGE_EXT.has(extOf(clean))) return null;
  const abs = resolveProjectFile(root, clean);
  if (!abs || !isFile(abs)) return null;
  return clean;
}

function fmtNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? String(roundSec(n)) : String(v);
}

function rangeText(range) {
  if (range == null) return '';
  if (Array.isArray(range) && range.length === 2) return `${fmtNum(range[0])}:${fmtNum(range[1])}`;
  if (typeof range === 'string') return range;
  if (isRecord(range)) {
    const a = range.from ?? range.start ?? range.t0 ?? range.timeline?.[0] ?? range.source?.[0];
    const b = range.to ?? range.end ?? range.t1 ?? range.timeline?.[1] ?? range.source?.[1];
    if (a != null && b != null) return `${fmtNum(a)}:${fmtNum(b)}`;
  }
  return String(range);
}

function oneLine(value, max = 160) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

function sliceUtf8(text, maxBytes) {
  const s = String(text ?? '');
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let out = '';
  let used = 0;
  for (const ch of s) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out;
}

function ellipsizeToBytes(text, maxBytes) {
  const s = String(text ?? '');
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  const dots = '…';
  const room = maxBytes - Buffer.byteLength(dots, 'utf8');
  if (room <= 0) return sliceUtf8(s, maxBytes);
  return `${sliceUtf8(s, room)}${dots}`;
}

function mergeRanges(ranges) {
  const list = [];
  for (const r of Array.isArray(ranges) ? ranges : []) {
    if (Array.isArray(r) && r.length === 2 && Number.isFinite(Number(r[0])) && Number.isFinite(Number(r[1])) && Number(r[1]) > Number(r[0])) {
      list.push([Number(r[0]), Number(r[1])]);
    }
  }
  list.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const r of list) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + 1e-9) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}

function hullRange(ranges) {
  const merged = mergeRanges(ranges);
  if (!merged.length) return null;
  return [roundSec(merged[0][0]), roundSec(merged[merged.length - 1][1])];
}

/* ── cursors ──────────────────────────────────────────────────────────────── */

export function encodeCursor(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

export function decodeCursor(token) {
  if (typeof token !== 'string' || !token) return null;
  try {
    const raw = Buffer.from(token, 'base64url').toString('utf8');
    const value = JSON.parse(raw);
    return isRecord(value) ? value : null;
  } catch { return null; }
}

/* ── formatContext: prioritized, byte-budgeted summary ────────────────────── */

const PROTECT_RE = /(protect|preserve|keep|lock|retain|pin|must[-_ ]?preserve|do[-_ ]?not|don['’]?t)/i;

function isProtectedRequirement(req) {
  if (!isRecord(req)) return false;
  if (req.protected === true || req.preserve === true || req.locked === true) return true;
  return PROTECT_RE.test(String(req.kind ?? req.type ?? ''));
}

function requirementText(req) {
  const parts = [String(req.kind ?? req.type ?? 'require')];
  if (req.clip != null) parts.push(`clip=${req.clip}`);
  else if (req.object != null) parts.push(`object=${req.object}`);
  if (req.range != null) parts.push(`range=${rangeText(req.range)}`);
  if (req.path != null) parts.push(`path=${cleanRef(req.path) ?? req.path}`);
  if (req.note != null) parts.push(`note=${oneLine(req.note, 120)}`);
  if (req.reason != null) parts.push(`reason=${oneLine(req.reason, 120)}`);
  if (req.at != null) parts.push(`at=${req.at}`);
  return parts.join(' ');
}

function protectedText(req) {
  const target = req.clip ?? req.path ?? req.object ?? req.asset ?? req.name ?? req.id ?? req.kind ?? 'object';
  const parts = [String(target)];
  if (req.range != null) parts.push(rangeText(req.range));
  if (req.kind != null || req.id != null) {
    const tag = [req.kind, req.id].filter((v) => v != null).join(' ');
    if (tag) parts.push(`[${tag}]`);
  }
  if (req.note != null) parts.push(`note=${oneLine(req.note, 120)}`);
  return parts.join(' ');
}

function formatValue(v) {
  if (v === undefined) return '(none)';
  if (v === null) return 'null';
  if (typeof v === 'string') return JSON.stringify(v.length > 80 ? `${v.slice(0, 77)}…` : v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    const s = canonicalJson(v);
    return s.length > 100 ? `${s.slice(0, 97)}…` : s;
  } catch { return String(v); }
}

function changeItemLine(item, sourceDefault) {
  if (!isRecord(item)) return `change: ${oneLine(String(item), 200)}`;
  const itemSource = typeof item.source === 'string' && item.source !== 'unknown' ? item.source : null;
  const fallbackSource = typeof sourceDefault === 'string' && sourceDefault !== 'unknown' ? sourceDefault : 'none';
  const source = itemSource ?? fallbackSource;
  const objectName = item.object ?? item.target ?? item.ref ?? item.clipId ?? item.path ?? 'film';
  const fields = Array.isArray(item.fields) ? item.fields.map(String) : [];
  const oldV = isRecord(item.old) ? item.old : {};
  const newV = isRecord(item.new) ? item.new : {};
  let detail;
  if (fields.length) {
    detail = fields.map((f) => {
      const o = oldV[f];
      const n = newV[f];
      if (o === undefined && n !== undefined) return `${f} +(added) ${formatValue(n)}`;
      if (n === undefined && o !== undefined) return `${f} ${formatValue(o)} -(removed)`;
      return `${f} ${formatValue(o)} -> ${formatValue(n)}`;
    }).join('; ');
  } else if ('field' in item) {
    detail = `${item.field} ${formatValue(item.old)} -> ${formatValue(item.new)}`;
  } else if ('old' in item || 'new' in item) {
    detail = `${formatValue(item.old)} -> ${formatValue(item.new)}`;
  } else {
    detail = canonicalJson(item).slice(0, 160);
  }
  return `change [${source}] ${objectName}: ${detail}`;
}

function hitReasonText(m) {
  const hr = m?.hitReason;
  if (Array.isArray(hr)) {
    const labels = hr.map((entry) => (typeof entry === 'string' ? entry : isRecord(entry) ? String(entry.category ?? entry.kind ?? entry.field ?? '') : '')).filter(Boolean);
    return labels.length ? labels.join(',') : '-';
  }
  if (typeof hr === 'string' && hr) return hr;
  if (isRecord(hr)) {
    const keys = Object.keys(hr).filter((k) => hr[k]);
    return keys.length ? keys.join(',') : '-';
  }
  return '-';
}

function usageText(u) {
  if (!u) return 'none';
  if (typeof u === 'string') return u;
  if (!isRecord(u)) return 'none';
  if (u.complete === false) return `partial(${u.coveredSec ?? '?'}s)`;
  if (typeof u.coveredSec === 'number') return `used(${fmtNum(u.coveredSec)}s)`;
  if (Array.isArray(u.intersections)) return `used(${u.intersections.length})`;
  return 'used';
}

function materialLine(m) {
  if (!isRecord(m)) return null;
  const ref = m.ref ?? m.source ?? '?';
  const win = m.sourceWindow ? ` [${rangeText(m.sourceWindow)}]` : '';
  const frames = Array.isArray(m.frames) ? m.frames.length : 0;
  const lines = Array.isArray(m.neighborLines) ? m.neighborLines.length : 0;
  const evidence = Array.isArray(m.evidenceIds) ? m.evidenceIds.length : 0;
  const gaps = Array.isArray(m.gaps) ? m.gaps.length : 0;
  const hits = Array.isArray(m.hits) ? ` hits=${m.hits.length}` : '';
  return `material: ${ref}${win} hit=${hitReasonText(m)}${hits} frames=${frames} lines=${lines} evidence=${evidence} gaps=${gaps} usage=${usageText(m.usage)}`;
}

function versionLines(data) {
  const p = isRecord(data?.project) ? data.project : {};
  const projectId = p.projectId ?? data?.projectId ?? null;
  const filmRev = p.filmRev ?? data?.filmRev ?? null;
  const snapshotId = p.snapshotId ?? data?.snapshotId ?? null;
  const filmHash = p.filmHash ?? data?.filmHash ?? null;
  if (projectId == null && filmRev == null && snapshotId == null) return [];
  const parts = ['versions:'];
  if (projectId != null) parts.push(`project=${projectId}`);
  if (filmRev != null) parts.push(`film=${filmRev}`);
  if (snapshotId != null) parts.push(`snapshot=${snapshotId}`);
  if (filmHash != null) parts.push(`hash=${filmHash}`);
  return [{ text: parts.join(' '), kind: 'versions' }];
}

function selectionLines(data) {
  const sel = isRecord(data?.project?.selection) ? data.project.selection : isRecord(data?.selection) ? data.selection : null;
  if (!sel) return [];
  const axis = sel.axis ?? 'timeline';
  const parts = [`selection: ${axis}`];
  if (sel.range != null) parts.push(rangeText(sel.range));
  if (Array.isArray(sel.clips) && sel.clips.length) parts.push(`clips=${sel.clips.join(',')}`);
  if (sel.source != null) parts.push(`source=${sel.source}`);
  if (sel.target != null) parts.push(`target=${typeof sel.target === 'string' ? sel.target : targetLabelOf(sel.target)}`);
  return [{ text: parts.join(' '), kind: 'selection' }];
}

function targetLabelOf(target) {
  if (target == null || target === 'main') return 'main';
  if (typeof target === 'string') return target;
  if (isRecord(target)) {
    const kind = target.kind ?? target.type ?? 'main';
    if (kind === 'main') return 'main';
    const id = target.id ?? target.candidateId ?? target.artifactId ?? '';
    const extra = target.taskId ?? target.trialId ?? null;
    return `${kind}:${id}${extra ? `@${extra}` : ''}`;
  }
  return String(target);
}

function collectAttachmentRefs(data, maxImages, rootDir) {
  const rawMax = Number(maxImages);
  const cap = Number.isInteger(rawMax) && rawMax >= 0 ? rawMax : DEFAULT_MAX_IMAGES;
  if (cap === 0) return [];
  /** @type {{ ref: string | null, kind: string | null }[]} */
  const candidates = [];
  const add = (value, hint) => {
    if (value == null) return;
    if (typeof value === 'string') {
      candidates.push({ ref: cleanRef(value), kind: hint ?? null });
      return;
    }
    if (!isRecord(value)) return;
    const ref = cleanRef(value.ref ?? value.path ?? value.src ?? value.file ?? null);
    const kind = value.kind ?? value.type ?? value.mediaType ?? hint ?? null;
    candidates.push({ ref, kind: typeof kind === 'string' ? kind : null });
  };
  if (Array.isArray(data?.attachments)) {
    for (const item of data.attachments) add(item, 'image');
  } else if (Array.isArray(data?.attachmentRefs)) {
    for (const item of data.attachmentRefs) add(item, 'image');
  } else {
    for (const m of Array.isArray(data?.materials) ? data.materials : []) add(m, m?.kind ?? null);
    const inv = data?.inventory;
    for (const r of Array.isArray(inv?.references) ? inv.references : []) add(r, isRecord(r) ? r.mediaType ?? r.kind ?? null : null);
    for (const s of Array.isArray(inv?.stills?.items) ? inv.stills.items : []) add(s, 'image');
    for (const r of Array.isArray(inv?.stills?.refs) ? inv.stills.refs : []) add(r, 'image');
  }
  const out = [];
  const seen = new Set();
  for (const c of candidates) {
    if (!c.ref || seen.has(c.ref)) continue;
    const isImage = mediaTypeOf(mediaKindOf(c.ref, c.kind)) === 'image' || IMAGE_EXT.has(extOf(c.ref));
    if (!isImage) continue;
    if (rootDir) {
      const abs = resolveProjectFile(rootDir, c.ref);
      if (!abs || !isFile(abs)) continue;
    }
    seen.add(c.ref);
    out.push(c.ref);
    if (out.length >= cap) break;
  }
  return out;
}

function buildContextLines(data) {
  /** @type {{ text: string, kind: string }[]} */
  const originLines = [];
  /** @type {{ text: string, kind: string }[]} */
  const constraintLines = [];
  /** @type {{ text: string, kind: string }[]} */
  const protectedLines = [];
  /** @type {{ text: string, kind: string }[]} */
  const changeLines = [];
  /** @type {{ text: string, kind: string }[]} */
  const selectionGroup = [];
  /** @type {{ text: string, kind: string, material?: boolean, ref?: string }[]} */
  const materialLines = [];
  /** @type {{ text: string, kind: string }[]} */
  const referenceLines = [];
  /** @type {{ text: string, kind: string }[]} */
  const remainingLines = [];

  const task = isRecord(data?.task) ? data.task : null;

  /* origin: the person's own words, origin reference and goal */
  const words = data?.ownWords ?? data?.words ?? data?.userWords ?? task?.ownWords ?? null;
  if (typeof words === 'string' && words.trim()) originLines.push({ text: `words: ${oneLine(words, 2000)}`, kind: 'origin' });
  const originRef = data?.originRef ?? task?.originRef ?? null;
  if (originRef != null && String(originRef).trim()) originLines.push({ text: `origin: ${oneLine(originRef, 160)}`, kind: 'origin' });
  const goal = data?.goal ?? task?.goal ?? null;
  if (typeof goal === 'string' && goal.trim()) originLines.push({ text: `goal: ${oneLine(goal, 400)}`, kind: 'origin' });

  /* explicit constraints */
  const scope = isRecord(data?.scope) ? data.scope : isRecord(task?.scope) ? task.scope : null;
  if (scope) {
    const axis = scope.axis ?? 'timeline';
    const parts = [`scope: ${axis}`];
    if (scope.range != null) parts.push(rangeText(scope.range));
    if (Array.isArray(scope.clips) && scope.clips.length) parts.push(`clips=${scope.clips.join(',')}`);
    if (scope.path != null) parts.push(`path=${cleanRef(scope.path) ?? scope.path}`);
    constraintLines.push({ text: parts.join(' '), kind: 'constraint' });
  }
  const requirements = Array.isArray(data?.requirements)
    ? data.requirements
    : Array.isArray(task?.requirements) ? task.requirements : [];
  requirements.filter(isRecord).forEach((req, i) => {
    const id = req.id ?? String(i + 1);
    if (isProtectedRequirement(req)) protectedLines.push({ text: `protect: ${protectedText(req)}`, kind: 'protect' });
    else constraintLines.push({ text: `require[${id}]: ${requirementText(req)}`, kind: 'constraint' });
  });
  if (Array.isArray(data?.constraints)) {
    data.constraints.filter((c) => c != null).forEach((c, i) => {
      if (isRecord(c)) constraintLines.push({ text: `constraint[${c.id ?? i + 1}]: ${requirementText(c)}`, kind: 'constraint' });
      else if (String(c).trim()) constraintLines.push({ text: `constraint: ${oneLine(c, 300)}`, kind: 'constraint' });
    });
  }
  const protectedList = Array.isArray(data?.protected) ? data.protected : [];
  for (const p of protectedList) {
    if (p == null) continue;
    if (isRecord(p)) protectedLines.push({ text: `protect: ${protectedText(p)}`, kind: 'protect' });
    else if (String(p).trim()) protectedLines.push({ text: `protect: ${oneLine(p, 200)}`, kind: 'protect' });
  }

  /* preferences and deliverables are soft constraints */
  const preferences = Array.isArray(data?.preferences) ? data.preferences : Array.isArray(task?.preferences) ? task.preferences : [];
  const deliverables = Array.isArray(data?.deliverables) ? data.deliverables : Array.isArray(task?.deliverables) ? task.deliverables : [];
  const softConstraintLines = [];
  for (const pref of preferences) {
    if (pref == null) continue;
    const text = typeof pref === 'string' ? pref : isRecord(pref) ? pref.text ?? pref.note ?? pref.kind ?? '' : String(pref);
    if (String(text).trim()) softConstraintLines.push({ text: `prefer: ${oneLine(text, 200)}`, kind: 'prefer' });
  }
  for (const del of deliverables) {
    if (del == null) continue;
    if (isRecord(del)) {
      const parts = [`deliver: ${del.kind ?? del.type ?? 'output'}`];
      if (del.path != null) parts.push(`path=${cleanRef(del.path) ?? del.path}`);
      if (del.note != null) parts.push(`note=${oneLine(del.note, 120)}`);
      softConstraintLines.push({ text: parts.join(' '), kind: 'deliver' });
    } else if (String(del).trim()) {
      softConstraintLines.push({ text: `deliver: ${oneLine(del, 200)}`, kind: 'deliver' });
    }
  }

  /* changes */
  const changes = data?.changes;
  if (changes != null) {
    if (Array.isArray(changes)) {
      for (const item of changes) changeLines.push({ text: changeItemLine(item, 'none'), kind: 'change' });
    } else if (isRecord(changes)) {
      const from = isRecord(changes.from) ? changes.from : {};
      const to = isRecord(changes.to) ? changes.to : {};
      const changeSource = typeof changes.source === 'string' && changes.source && changes.source !== 'unknown'
        ? changes.source
        : 'none';
      const keptNote = changes.keptNote ?? changes.note ?? null;
      const items = Array.isArray(changes.items) ? changes.items : [];
      if (items.length > 0) {
        if (from.filmRev != null || to.filmRev != null || from.filmHash != null || to.filmHash != null) {
          let line = `change: film ${from.filmRev ?? from.filmHash ?? '?'} -> ${to.filmRev ?? to.filmHash ?? '?'}`;
          if (from.taskRev != null || to.taskRev != null) line += `; task ${from.taskRev ?? '?'} -> ${to.taskRev ?? '?'}`;
          line += ` [${changeSource}]`;
          changeLines.push({ text: line, kind: 'change' });
        } else if (from.taskRev != null || to.taskRev != null) {
          changeLines.push({ text: `change: task ${from.taskRev ?? '?'} -> ${to.taskRev ?? '?'} [${changeSource}]`, kind: 'change' });
        } else {
          changeLines.push({ text: `change: ${items.length} item(s) [${changeSource}]`, kind: 'change' });
        }
      }
      if (typeof keptNote === 'string' && keptNote.trim()) changeLines.push({ text: `human-note: ${oneLine(keptNote, 240)}`, kind: 'change' });
      for (const item of items) changeLines.push({ text: changeItemLine(item, changeSource), kind: 'change' });
    }
  }

  selectionGroup.push(...selectionLines(data));

  /* materials: selection neighborhood / query results */
  const materials = Array.isArray(data?.materials) ? data.materials : [];
  for (const m of materials) {
    const text = materialLine(m);
    if (!text) continue;
    materialLines.push({ text, kind: 'material', material: true, ref: String(m?.ref ?? m?.source ?? '?') });
  }

  /* references and gaps */
  if (data?.resetReason) referenceLines.push({ text: `reset: ${oneLine(data.resetReason, 120)}`, kind: 'reset' });
  const inv = data?.inventory;
  if (isRecord(inv)) {
    for (const r of Array.isArray(inv.references) ? inv.references : []) {
      if (typeof r === 'string') {
        referenceLines.push({ text: `reference: ${r}`, kind: 'reference' });
        continue;
      }
      if (!isRecord(r)) continue;
      const parts = [`reference: ${r.ref ?? '?'} role=${r.role ?? '-'}`];
      if (r.origin != null) parts.push(`origin=${r.origin}`);
      if (r.declaredBy != null) parts.push(`declaredBy=${r.declaredBy}`);
      if (r.limits != null) parts.push(`limits=${formatValue(r.limits)}`);
      if (r.used != null) parts.push(`used=${Boolean(r.used)}`);
      referenceLines.push({ text: parts.join(' '), kind: 'reference' });
    }
    const usedNotAnalyzed = Array.isArray(inv.usedNotAnalyzed) ? inv.usedNotAnalyzed : [];
    if (usedNotAnalyzed.length) {
      const refs = usedNotAnalyzed.map((entry) => (isRecord(entry) ? entry.ref : entry)).filter(Boolean);
      if (refs.length) referenceLines.push({ text: `used-not-analyzed: ${refs.join(', ')}`, kind: 'reference' });
    }
    const missing = Array.isArray(inv.cards?.missing) ? inv.cards.missing : [];
    if (missing.length) {
      const refs = missing.map((entry) => (isRecord(entry) ? entry.ref : entry)).filter(Boolean);
      referenceLines.push({ text: `cards-missing: ${refs.join(', ')}`, kind: 'reference' });
    }
  }
  const unresolved = Array.isArray(data?.coverage?.unresolved) ? data.coverage.unresolved : Array.isArray(data?.unresolved) ? data.unresolved : [];
  for (const u of unresolved) {
    if (typeof u === 'string') { referenceLines.push({ text: `unresolved: ${u}`, kind: 'gap' }); continue; }
    if (!isRecord(u)) continue;
    const parts = ['unresolved:', String(u.ref ?? u.clipId ?? u.src ?? u.id ?? '?')];
    if (u.code ?? u.reason) parts.push(String(u.code ?? u.reason));
    if (u.message) parts.push(oneLine(u.message, 120));
    referenceLines.push({ text: parts.join(' '), kind: 'gap' });
  }
  const uncovered = data?.coverage?.timeCoverage?.uncovered;
  if (Array.isArray(uncovered) && uncovered.length) {
    referenceLines.push({ text: `uncovered: ${uncovered.map(rangeText).join(', ')}`, kind: 'gap' });
  }
  for (const m of materials) {
    if (!isRecord(m) || !Array.isArray(m.gaps)) continue;
    for (const g of m.gaps) {
      if (g == null) continue;
      if (typeof g === 'string') referenceLines.push({ text: `gap: ${m.ref ?? '?'}: ${g}`, kind: 'gap' });
      else if (isRecord(g)) {
        const parts = [`gap: ${m.ref ?? '?'}: ${g.code ?? g.reason ?? 'gap'}`];
        if (g.message) parts.push(oneLine(g.message, 120));
        referenceLines.push({ text: parts.join(' '), kind: 'gap' });
      }
    }
  }
  for (const w of Array.isArray(data?.warnings) ? data.warnings : []) {
    if (w == null) continue;
    if (typeof w === 'string') referenceLines.push({ text: `warning: ${oneLine(w, 160)}`, kind: 'warning' });
    else if (isRecord(w)) {
      const parts = ['warning:'];
      if (w.code) parts.push(String(w.code));
      if (w.message) parts.push(oneLine(w.message, 160));
      else if (w.clip) parts.push(String(w.clip));
      referenceLines.push({ text: parts.join(' '), kind: 'warning' });
    }
  }

  /* remaining summary: inventory counts, tracks, coverage and next actions */
  if (isRecord(inv)) {
    const bt = isRecord(inv.byType) ? inv.byType : {};
    const files = Array.isArray(inv.assets) ? inv.assets.length
      : Object.values(bt).reduce((sum, n) => sum + (Number(n) || 0), 0);
    remainingLines.push({
      text: `inventory: files=${files} video=${bt.video ?? 0} audio=${bt.audio ?? 0} image=${bt.image ?? 0} subtitle=${bt.subtitle ?? 0} other=${bt.other ?? 0}`,
      kind: 'remaining',
    });
    if (isRecord(inv.byRole) && Object.keys(inv.byRole).length) {
      remainingLines.push({
        text: `roles: ${Object.entries(inv.byRole).map(([k, v]) => `${k}=${v}`).join(' ')}`,
        kind: 'remaining',
      });
    }
    if (isRecord(inv.cards)) {
      const missing = Array.isArray(inv.cards.missing) ? inv.cards.missing.length : 0;
      remainingLines.push({
        text: `cards: ${inv.cards.analyzed ?? 0}/${inv.cards.total ?? 0} analyzed${missing ? `; missing=${missing}` : ''}`,
        kind: 'remaining',
      });
    }
    if (isRecord(inv.stills)) {
      remainingLines.push({
        text: `stills: ${inv.stills.count ?? 0} (used ${inv.stills.used ?? 0})`,
        kind: 'remaining',
      });
    }
  }
  const trackSummary = Array.isArray(data?.project?.trackSummary) ? data.project.trackSummary : [];
  if (trackSummary.length) {
    const kinds = trackSummary.map((t) => {
      const flags = [t.kind ?? 'video', t.locked ? 'locked' : '', t.hidden ? 'hidden' : '', t.muted ? 'muted' : ''].filter(Boolean);
      return `${flags.join(' ')} (${t.clips ?? 0})`;
    });
    remainingLines.push({ text: `tracks: ${trackSummary.length} (${kinds.join(', ')})`, kind: 'remaining' });
  }
  if (data?.mode && data.mode !== 'project') {
    remainingLines.push({ text: `mode: ${data.mode}`, kind: 'remaining' });
  }
  if (isRecord(data?.coverage)) {
    const cov = data.coverage;
    const qf = Array.isArray(cov.queriedFields) ? cov.queriedFields.join(',') || '-' : '-';
    const parts = [`coverage: fields=${qf}`, `files=${cov.fileCount ?? 0}`, `complete=${Boolean(cov.complete)}`];
    if (Array.isArray(cov.unresolved) && cov.unresolved.length) parts.push(`unresolved=${cov.unresolved.length}`);
    remainingLines.push({ text: parts.join(' '), kind: 'remaining' });
  }
  const nextActions = Array.isArray(data?.nextActions) ? data.nextActions.filter(Boolean) : [];
  if (nextActions.length) remainingLines.push({ text: `next: ${nextActions.join(', ')}`, kind: 'remaining' });

  const hard = [...originLines, ...constraintLines, ...protectedLines];
  const soft = [
    ...changeLines,
    ...softConstraintLines,
    ...versionLines(data),
    ...selectionGroup,
    ...materialLines,
    ...referenceLines,
    ...remainingLines,
  ];
  return { hard, soft };
}

/**
 * Assemble a prioritized text summary under a UTF-8 byte budget. Pure: no file access except checking that
 * attachment candidates exist under an explicit project root; no cursor mutation or writes.
 *
 * Priority: the person's own words and origin, explicit constraints, protected objects, latest human changes and
 * versions, selection neighborhood (materials), references and gaps, then the remaining inventory/coverage summary.
 * Hard conditions that do not fit set `constraintsTruncated` and leave a pointer to the full record.
 *
 * @param {any} data
 * @param {{ budget?: number, maxImages?: number }} [options]
 */
export function formatContext(data, { budget = DEFAULT_BUDGET, maxImages = DEFAULT_MAX_IMAGES } = {}) {
  const packed = packContext(data, { budget, maxImages });
  const rawLimit = Number(budget);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : DEFAULT_BUDGET;
  return {
    summary: packed.summary,
    bytes: packed.bytes,
    truncated: packed.truncated,
    constraintsTruncated: packed.constraintsTruncated,
    omitted: packed.omitted,
    attachmentRefs: packed.attachmentRefs,
    budget: { bytes: limit, unit: 'utf8-bytes', used: packed.bytes },
    budgetUnit: 'utf8-bytes',
    ...(packed.cursor !== undefined ? { cursor: packed.cursor } : {}),
  };
}

function packContext(data, { budget = DEFAULT_BUDGET, maxImages = DEFAULT_MAX_IMAGES } = {}) {
  const rawBudget = Number(budget);
  const limit = Number.isFinite(rawBudget) && rawBudget > 0 ? Math.floor(rawBudget) : DEFAULT_BUDGET;
  const { hard, soft } = buildContextLines(data ?? {});
  /** @type {string[]} */
  const lines = [];
  let used = 0;
  let constraintsTruncated = false;
  let omitted = 0;
  const upstreamOmitted = Number.isFinite(Number(data?.page?.omitted)) && Number(data.page.omitted) > 0 ? Number(data.page.omitted) : 0;
  const pageCursor = data?.page?.nextCursor ?? data?.coverage?.nextCursor ?? null;
  const hasMoreCursor = upstreamOmitted > 0 && typeof pageCursor === 'string' && pageCursor.length > 0;
  /* reserve room for the `more:` recovery line so omitted items always point at a cursor */
  const moreReserveRaw = hasMoreCursor
    ? 1 + Buffer.byteLength(`more: ${upstreamOmitted + soft.length} omitted; cursor: ${pageCursor}`, 'utf8')
    : 0;
  const contentLimit = hasMoreCursor && limit - moreReserveRaw >= 64 ? limit - moreReserveRaw : limit;

  const addCost = (text) => (lines.length ? 1 : 0) + Buffer.byteLength(text, 'utf8');
  const fitsIn = (text, cap) => used + addCost(text) <= cap;
  const canFit = (text) => fitsIn(text, contentLimit);
  const append = (text) => {
    used += addCost(text);
    lines.push(text);
  };

  /* hard lines: all fit together, or stop at the first that does not fit while keeping room for the pointer */
  const taskIdForPointer = data?.taskId ?? data?.task?.taskId ?? null;
  const pointerText = taskIdForPointer
    ? `constraints-truncated: full record: .film/auto-edit/tasks/${taskIdForPointer}/task.json`
    : 'constraints-truncated: full record: openfilm context project --json';
  const hardAllBytes = hard.reduce((sum, l, i) => sum + (i ? 1 : 0) + Buffer.byteLength(l.text, 'utf8'), 0);
  if (hardAllBytes <= contentLimit) {
    for (const line of hard) append(line.text);
  } else {
    constraintsTruncated = true;
    const pointerCost = 1 + Buffer.byteLength(pointerText, 'utf8');
    const hardBudget = contentLimit - pointerCost;
    let hardStopped = false;
    for (const line of hard) {
      if (hardStopped) { omitted += 1; continue; }
      if (fitsIn(line.text, hardBudget)) append(line.text);
      else { hardStopped = true; omitted += 1; }
    }
    if (fitsIn(pointerText, contentLimit)) append(pointerText);
    else {
      const room = contentLimit - used - (lines.length ? 1 : 0);
      if (room >= 16) append(ellipsizeToBytes(pointerText, room));
    }
  }

  /* soft lines: materials stop at the first that does not fit; others are skipped individually */
  const includedMaterials = [];
  const materialsTotal = soft.filter((l) => l.material).length;
  let materialStopped = false;
  for (const line of soft) {
    if (line.material) {
      if (materialStopped) { omitted += 1; continue; }
      if (canFit(line.text)) {
        append(line.text);
        includedMaterials.push(line.ref);
      } else {
        materialStopped = true;
        omitted += 1;
      }
      continue;
    }
    if (canFit(line.text)) append(line.text);
    else omitted += 1;
  }
  const totalOmitted = upstreamOmitted + omitted;

  if (totalOmitted > 0 && hasMoreCursor) {
    const more = `more: ${totalOmitted} omitted; cursor: ${pageCursor}`;
    if (fitsIn(more, limit)) append(more);
  }

  const summary = lines.join('\n');
  const bytes = Buffer.byteLength(summary, 'utf8');
  const rootDir = data?.projectRoot ?? data?.project?.projectRoot ?? data?.root ?? null;
  const attachmentRefs = collectAttachmentRefs(data, maxImages, typeof rootDir === 'string' ? rootDir : null);
  const cursor = typeof data?.cursor === 'string' && data.cursor ? data.cursor : typeof pageCursor === 'string' && pageCursor ? pageCursor : undefined;

  return {
    summary,
    bytes,
    truncated: constraintsTruncated || totalOmitted > 0,
    constraintsTruncated,
    omitted: totalOmitted,
    attachmentRefs,
    ...(cursor !== undefined ? { cursor } : {}),
    // Internal packing details used by projectContext pagination; not part of the public summary contract.
    _includedMaterials: includedMaterials,
    _materialsTotal: materialsTotal,
  };
}

/* ── snapshot, task and inventory reads ───────────────────────────────────── */

function isTargetError(error) {
  return error instanceof AutoEditError
    && (error.exitCode === 2 || error.code === 'target-missing')
    && ['target-missing', 'target-corrupt', 'target-ambiguous', 'invalid-target'].includes(error.code);
}

async function resolveObservation(override) {
  if (override !== undefined) return override;
  try { return await import('./observation.mjs'); }
  catch { return null; }
}

function projectIdOf(dir, taskId) {
  const meta = readJsonSync(join(dir, '.film', 'project.json'));
  const id = meta?.projectId ?? meta?.id;
  if (typeof id === 'string' && id) return id;
  if (taskId) {
    const task = readJsonSync(join(dir, '.film', 'auto-edit', 'tasks', taskId, 'task.json'));
    if (typeof task?.projectId === 'string' && task.projectId) return task.projectId;
  }
  return `local-${sha256Hex(dir).slice(0, 12)}`;
}

async function fallbackSnapshot(dir, taskId, target) {
  const { targetView } = await import('./target.mjs');
  const view = targetView(dir, target, { taskId });
  const manifestRaw = readJsonSync(join(dir, '.film', 'assets.json'));
  const manifestOk = isRecord(manifestRaw) && Array.isArray(manifestRaw.assets);
  const identity = { kind: view.origin.kind, ...(view.origin.kind !== 'main' ? { id: view.origin.id } : {}) };
  return {
    schema: 'openfilm.snapshot/1',
    snapshotId: sha256Hex(canonicalJson({ schema: 'openfilm.snapshot/1', query: 1, target: identity, filmHash: view.filmHash })),
    projectId: projectIdOf(dir, taskId),
    projectRoot: dir,
    filmHash: view.filmHash,
    filmRev: view.filmRev,
    target: identity,
    film: { status: 'ok', hash: view.filmHash, rev: view.filmRev, duration: 0, stage: null, trackCount: 0, clipCount: 0, clips: [] },
    tracks: [],
    manifest: {
      status: manifestOk ? 'ok' : 'missing', path: '.film/assets.json',
      assetCount: manifestOk ? manifestRaw.assets.length : 0,
      ...(manifestOk ? { assets: manifestRaw.assets } : {}),
    },
    coverage: {
      duration: 0,
      clips: { total: 0, resolved: 0, unresolved: 0 },
      sources: { used: 0, withSha: 0, withoutSha: 0 },
      cards: { analyzed: 0, total: 0, unanalyzedUsed: 0, counts: {}, index: 'missing' },
      evidence: { sources: 0, measured: 0, notMeasured: 0, records: 0 },
      captions: { tracks: 0, files: [] },
    },
    parts: {
      film: { status: 'ok' }, manifest: { status: manifestOk ? 'ok' : 'missing' },
      cards: { status: 'missing' }, index: { status: 'missing' }, evidence: { status: 'missing' },
    },
    warnings: [{ code: 'observation-unavailable', message: 'observation module is not available; context used a reduced snapshot' }],
  };
}

function phaseFromPending(progressPhase, pending) {
  if (!pending.length) return progressPhase;
  if (pending.some((p) => p.filmState !== 'base')) return 'reconcile-required';
  if (progressPhase === 'ready' || progressPhase === 'paused' || progressPhase === 'reconcile-required') return 'working';
  return progressPhase === 'cancelled' || progressPhase === 'completed' ? 'reconcile-required' : progressPhase;
}

async function readTaskInfo(dir, taskId, filmHash) {
  if (taskId == null) return null;
  const { task, progress } = await readTask(dir, taskId);
  const candidateIds = collectCandidateIds(task, progress);
  const scan = await scanOperations(dir, { taskId, candidateIds });
  const pending = scan.pending;
  const phase = phaseFromPending(progress.phase, pending);
  const lastValidReview = await lastValidReviewFor(dir, taskId, filmHash);
  return { task, progress, phase, pending, lastValidReview };
}

function stabilityKeyOf(snap, taskInfo) {
  return canonicalJson({
    snapshotId: snap?.snapshotId ?? null,
    filmHash: snap?.filmHash ?? snap?.film?.hash ?? null,
    task: taskInfo ? {
      taskRev: taskInfo.task.taskRev,
      seq: taskInfo.progress.seq,
      phase: taskInfo.progress.phase,
      pending: taskInfo.pending.map((p) => `${p.opId}:${p.filmState}:${Boolean(p.resolved)}`).sort(),
      lastReview: taskInfo.lastValidReview?.reviewId ?? null,
    } : null,
  });
}

const firstString = (...values) => {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
};

function declaredByOf(asset, card, madeSet, captionSet, ref) {
  const fromAsset = firstString(
    asset?.declaredBy, asset?.declared_by, asset?.source, asset?.declarationSource,
    isRecord(asset?.declared) ? asset.declared.by ?? asset.declared.source ?? asset.declared.kind : null,
  );
  if (fromAsset) return fromAsset;
  const fromCard = firstString(
    card?.declaredBy, card?.declared_by, card?.source,
    isRecord(card?.declared) ? card.declared.by ?? card.declared.source ?? card.declared.kind : null,
  );
  if (fromCard) return fromCard;
  if (madeSet.has(ref)) return 'media-made';
  if (captionSet.has(ref)) return 'film-captions';
  if (asset) return 'manifest';
  if (card) return 'cards';
  return 'film';
}

function limitsOf(asset, card) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const key of ['rights', 'policy', 'quality', 'limits', 'license', 'restrictions', 'expiresAt']) {
    const value = asset?.[key] ?? card?.[key];
    if (value !== undefined && value !== null && value !== '') out[key] = value;
  }
  return Object.keys(out).length ? out : null;
}

const REFERENCE_ROLE_RE = /(^|[-_\s])(ref|reference|example|inspo|inspiration)([-_\s]|$)/i;

function isReferenceEntry(role, asset, card) {
  if (typeof role === 'string' && REFERENCE_ROLE_RE.test(role)) return true;
  if (asset?.reference === true || card?.reference === true) return true;
  if (typeof asset?.kind === 'string' && asset.kind.toLowerCase() === 'reference') return true;
  return false;
}

function buildInventory({ dir, snap }) {
  const manifest = readJsonSync(join(dir, '.film', 'assets.json'));
  const cardsRaw = readJsonSync(join(dir, '.film', 'cards.json'));
  const madeRaw = readJsonSync(join(dir, '.film', 'media-made.json'));
  const cardsMedia = isRecord(cardsRaw?.media) ? cardsRaw.media : {};
  const rawAssets = Array.isArray(manifest?.assets) ? manifest.assets : (Array.isArray(snap.manifest?.assets) ? snap.manifest.assets : []);
  const assetByRef = new Map();
  for (const a of rawAssets) {
    if (!isRecord(a)) continue;
    const ref = cleanRef(a.path);
    if (ref) assetByRef.set(ref, a);
  }
  const madeSet = new Set();
  if (isRecord(madeRaw?.made)) {
    for (const m of Object.values(madeRaw.made)) {
      if (isRecord(m) && typeof m.path === 'string') {
        const ref = cleanRef(m.path);
        if (ref) madeSet.add(ref);
      }
    }
  }
  const captionSet = new Set();
  for (const track of Array.isArray(snap.tracks) ? snap.tracks : []) {
    const src = track?.captions?.src;
    if (typeof src === 'string') {
      const ref = cleanRef(src);
      if (ref) captionSet.add(ref);
    }
  }
  const usedRefs = new Set();
  const clipKindHint = new Map();
  for (const clip of Array.isArray(snap.film?.clips) ? snap.film.clips : []) {
    if (clip?.disabled) continue;
    const ref = cleanRef(clip?.path ?? clip?.src);
    if (!ref) continue;
    usedRefs.add(ref);
    if (!clipKindHint.has(ref)) clipKindHint.set(ref, clip.kind ?? null);
  }

  const order = [];
  const seen = new Set();
  const addKey = (ref) => {
    if (!ref || seen.has(ref)) return;
    seen.add(ref);
    order.push(ref);
  };
  for (const ref of assetByRef.keys()) addKey(ref);
  for (const path of Object.keys(cardsMedia)) addKey(cleanRef(path));
  for (const ref of usedRefs) addKey(ref);
  for (const ref of captionSet) addKey(ref);

  /** @type {any[]} */
  const assets = [];
  const byType = { video: 0, audio: 0, image: 0, subtitle: 0, other: 0 };
  /** @type {Record<string, number>} */
  const byRole = {};
  /** @type {any[]} */
  const references = [];
  const stillItems = [];

  for (const ref of order) {
    const asset = assetByRef.get(ref) ?? null;
    const card = isRecord(cardsMedia[ref]) ? cardsMedia[ref] : null;
    const kind = mediaTypeOf(mediaKindOf(ref, asset?.kind ?? card?.kind ?? clipKindHint.get(ref) ?? null));
    const role = firstString(asset?.role, card?.role, card?.purpose);
    const origin = firstString(asset?.origin, card?.origin);
    const declaredBy = declaredByOf(asset, card, madeSet, captionSet, ref);
    const limits = limitsOf(asset, card);
    const cardState = String(card?.state ?? 'none');
    const used = usedRefs.has(ref);
    const entry = {
      ref, kind, role, origin, declaredBy, limits, used,
      cardState, analyzed: cardState === 'done',
      sha256: firstString(asset?.sha256, card?.sha256),
    };
    assets.push(entry);
    byType[kind] += 1;
    const roleKey = role ?? 'unassigned';
    byRole[roleKey] = (byRole[roleKey] ?? 0) + 1;
    if (isReferenceEntry(role, asset, card)) {
      references.push({ ref, kind, role, origin, declaredBy, limits, used });
    }
    if (kind === 'image') {
      stillItems.push({ ref, role, origin, declaredBy, limits, used, cardState });
    }
  }

  const cardEligible = assets.filter((a) => ['video', 'audio', 'image'].includes(a.kind));
  const analyzed = cardEligible.filter((a) => a.analyzed);
  const missing = cardEligible.filter((a) => !a.analyzed);
  /* every known card state appears in canonical order; unknown states are still counted after them */
  /** @type {Record<string, number>} */
  const byState = Object.fromEntries(CARD_STATES.map((state) => [state, 0]));
  for (const a of assets) byState[a.cardState] = (byState[a.cardState] ?? 0) + 1;
  const usedNotAnalyzed = cardEligible
    .filter((a) => a.used && !a.analyzed)
    .map((a) => ({ ref: a.ref, kind: a.kind, cardState: a.cardState }));

  return {
    assets,
    byType,
    byRole,
    references,
    usedNotAnalyzed,
    cards: {
      total: cardEligible.length,
      denominator: cardEligible.length,
      analyzed: analyzed.length,
      missing: missing.map((a) => ({ ref: a.ref, kind: a.kind, cardState: a.cardState })),
      byState,
    },
    stills: {
      count: stillItems.length,
      used: stillItems.filter((s) => s.used).length,
      refs: stillItems.map((s) => s.ref),
      items: stillItems,
    },
  };
}

function metadataFor(entry) {
  if (!isRecord(entry)) return {};
  /** @type {Record<string, any>} */
  const out = {};
  if (entry.role != null) out.role = entry.role;
  if (entry.origin != null) out.origin = entry.origin;
  if (entry.declaredBy != null) out.declaredBy = entry.declaredBy;
  if (entry.limits != null) out.limits = entry.limits;
  return out;
}

/* ── material builders shared by project and material context ─────────────── */

function rangesTouch(range, query) {
  if (!Array.isArray(range) || range.length < 2) return true;
  const [i0, i1] = [Number(range[0]), Number(range[1])];
  const [q0, q1] = query;
  if (!Number.isFinite(i0) || !Number.isFinite(i1)) return true;
  if (i0 === i1) return i0 >= q0 && i0 <= q1;
  return i0 < q1 && q0 < i1;
}

function evidenceIdsFor(items, ref, sha, range = null) {
  const out = [];
  const seen = new Set();
  const target = cleanRef(ref);
  const shaNorm = typeof sha === 'string' ? sha.replace(/^sha256:/, '').toLowerCase() : null;
  for (const item of Array.isArray(items) ? items : []) {
    if (!isRecord(item)) continue;
    if (range && !rangesTouch(item.range, range)) continue;
    const source = isRecord(item.source) ? item.source : {};
    const sourceRef = cleanRef(source.ref ?? source.path ?? null);
    const sourceSha = typeof source.sha256 === 'string' ? source.sha256.replace(/^sha256:/, '').toLowerCase() : null;
    const matches = (target && sourceRef === target) || (shaNorm && sourceSha && sourceSha === shaNorm);
    if (!matches) continue;
    const id = item.evidenceId ?? item.id ?? null;
    if (id == null || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function compactUses(uploaded) {
  const u = uploaded;
  if (!isRecord(u)) return null;
  return {
    sourcePath: u.sourcePath ?? u.sourceRef ?? null,
    sha256: u.sha256 ?? null,
    query: u.query ?? null,
    match: u.match ?? 'direct',
    complete: u.complete !== false,
    coveredSec: u.coveredSec ?? null,
    uncovered: u.uncovered ?? null,
    intersections: Array.isArray(u.intersections) ? u.intersections : [],
    ...(Array.isArray(u.limitations) && u.limitations.length ? { limitations: u.limitations } : {}),
  };
}

function neighborLinesFrom(rows, ref, { sourceMode = false, includeUnbound = false } = {}) {
  const out = [];
  const target = cleanRef(ref);
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isRecord(row)) continue;
    let matches = false;
    if (sourceMode) matches = true;
    else if (row.media != null) matches = cleanRef(row.media) === target;
    else matches = includeUnbound && row.timeline === 'timeline';
    if (!matches) continue;
    for (const cue of Array.isArray(row.cues) ? row.cues : []) {
      if (!isRecord(cue)) continue;
      out.push({
        file: row.file ?? null,
        track: row.track ?? null,
        timeline: row.timeline ?? null,
        kind: row.kind ?? null,
        language: row.language ?? null,
        label: row.label ?? null,
        ...(row.media != null ? { media: cleanRef(row.media) ?? row.media } : {}),
        index: cue.index ?? null,
        id: cue.id ?? null,
        start: cue.start != null ? roundSec(Number(cue.start)) : null,
        end: cue.end != null ? roundSec(Number(cue.end)) : null,
        text: cue.text ?? '',
        neighbor: Boolean(cue.neighbor),
      });
    }
  }
  return out;
}

function possibleActionsFor({ kind, explicit, frames, sound, gaps, sourceWindow }) {
  const actions = [];
  const pictureKinds = new Set(['video', 'still', 'page', 'image']);
  if ((Array.isArray(frames) ? frames : []).some((f) => pictureKinds.has(String(f?.kind ?? kind ?? '')))) actions.push('sample');
  if ((sound?.clips?.length ?? 0) > 0 || (Array.isArray(gaps) && gaps.some((g) => g?.code === 'no-audio'))) actions.push('measure-audio');
  if (!sourceWindow && kind && kind !== 'subtitle') actions.push('read-window');
  if (explicit) actions.push('use-in-film');
  if (Array.isArray(gaps) && gaps.length) actions.push('review-gaps');
  return [...new Set(actions)];
}

function normalizeHitReason(hitReason) {
  if (Array.isArray(hitReason)) {
    const out = hitReason.map((x) => (typeof x === 'string' ? x : isRecord(x) ? x.category ?? x.kind ?? x.field ?? null : null)).filter(Boolean);
    return out.length ? [...new Set(out)] : ['unspecified'];
  }
  if (typeof hitReason === 'string' && hitReason) return [hitReason];
  return ['unspecified'];
}

async function safeUses(obs, { root, sourceRef, sourceRange, target, taskId, match = 'direct' }) {
  if (!obs || typeof obs.uses !== 'function' || !sourceRange) return { usage: null, gap: null };
  try {
    const u = await obs.uses(root, { sourceRef, sourceRange, target, taskId, match });
    return { usage: compactUses(u), gap: null, raw: u };
  } catch (error) {
    if (isTargetError(error)) throw error;
    return { usage: null, gap: { code: 'uses-error', message: error instanceof Error ? error.message : String(error) } };
  }
}

async function buildSourceMaterial({
  obs, root, sourceRef, sourceWindow, target, taskId, neighbors = 0, windowFields = null,
  hitReason = ['source-window'], hits = null, explicit = false, meta = null, includeUses = true,
}) {
  const initialRef = cleanRef(sourceRef) ?? String(sourceRef ?? '');
  const range = parseRange(sourceWindow, 'sourceRange');
  const gaps = [];
  const baseMeta = metadataFor(meta);
  const kindHint = meta?.kind ?? mediaKindOf(initialRef, null);

  if (!obs || typeof obs.readWindow !== 'function') {
    const material = {
      ref: initialRef, sourceWindow: range, hitReason: normalizeHitReason(hitReason),
      ...(Array.isArray(hits) && hits.length ? { hits } : {}),
      frames: [], neighborLines: [], sound: { clips: [], mix: null }, usage: null, evidenceIds: [],
      gaps: [{ code: 'observation-unavailable', message: 'observation module is not available' }],
      ...(explicit ? { explicit: true } : {}), ...baseMeta,
    };
    material.possibleActions = possibleActionsFor({ kind: kindHint, explicit, frames: material.frames, sound: material.sound, gaps: material.gaps, sourceWindow: range });
    return material;
  }

  let win = null;
  let readRange = windowFields;
  if (windowFields === null || windowFields.length > 0) {
    try {
      win = await obs.readWindow(root, {
        target, taskId, sourceRef, sourceRange: range, fields: readRange, neighborCues: neighbors,
      });
    } catch (error) {
      if (isTargetError(error)) throw error;
      gaps.push({ code: 'window-error', message: error instanceof Error ? error.message : String(error) });
    }
  }

  let uses = win?.uses ?? null;
  const usesWanted = includeUses && (windowFields === null || windowFields.includes('uses') || windowFields.includes('coverage'));
  if (!uses && usesWanted && typeof obs.uses === 'function') {
    try {
      uses = await obs.uses(root, { sourceRef, sourceRange: range, target, taskId, match: 'direct' });
    } catch (error) {
      if (isTargetError(error)) throw error;
      gaps.push({ code: 'uses-error', message: error instanceof Error ? error.message : String(error) });
    }
  }
  const resolvedRef = cleanRef(uses?.sourcePath ?? null) ?? initialRef;
  const frames = Array.isArray(win?.frames) ? win.frames : [];
  const audio = Array.isArray(win?.audio) ? win.audio : [];
  const mix = audio.find((a) => isRecord(a) && a.kind === 'mix') ?? null;
  const clips = audio.filter((a) => isRecord(a) && a.kind !== 'mix');
  const neighborLines = neighborLinesFrom(win?.captions, resolvedRef, { sourceMode: true, includeUnbound: true });
  if (Array.isArray(win?.gaps)) for (const g of win.gaps) gaps.push(g);
  const evidenceIds = evidenceIdsFor(win?.evidence, resolvedRef, uses?.sha256 ?? null, range);
  const hit = normalizeHitReason(hitReason);
  const material = {
    ref: resolvedRef,
    sourceWindow: range,
    hitReason: hit,
    ...(Array.isArray(hits) && hits.length ? { hits } : {}),
    frames,
    neighborLines,
    sound: { clips, mix },
    usage: compactUses(uses),
    evidenceIds,
    gaps,
    ...(explicit ? { explicit: true } : {}),
    ...baseMeta,
  };
  material.possibleActions = possibleActionsFor({
    kind: kindHint, explicit, frames, sound: material.sound, gaps, sourceWindow: range,
  });
  return material;
}

async function collectTimeline({ obs, root, timelineRange, target, taskId, neighbors = 0, windowFields = null, usageMatch = 'direct', hitReason = ['timeline-window'], metaByRef = new Map() }) {
  if (!obs || typeof obs.sources !== 'function') {
    return {
      materials: [],
      info: {
        complete: false, coveredSec: null, uncovered: null, unmapped: [],
        gaps: [{ code: 'observation-unavailable', message: 'observation module is not available' }],
        captions: [], limitations: [],
      },
    };
  }
  let mapped;
  let win = null;
  try {
    mapped = await obs.sources(root, { target, timelineRange, taskId, neighborCues: neighbors });
    if (typeof obs.readWindow === 'function' && (windowFields === null || windowFields.length > 0)) {
      win = await obs.readWindow(root, { target, timelineRange, taskId, fields: windowFields, neighborCues: neighbors });
    }
  } catch (error) {
    if (isTargetError(error)) throw error;
    return {
      materials: [],
      info: {
        complete: false, coveredSec: null, uncovered: null, unmapped: [],
        gaps: [{ code: 'window-error', message: error instanceof Error ? error.message : String(error) }],
        captions: [], limitations: [],
      },
    };
  }

  const slices = Array.isArray(mapped?.slices) ? mapped.slices : [];
  /** @type {Map<string, { ref: string, slices: any[], keys: Set<string>, ids: Set<string>, timelineWindows: any[], sourceRanges: any[] }>} */
  const groups = new Map();
  for (const s of slices) {
    if (!isRecord(s)) continue;
    const ref = cleanRef(s.path ?? s.source) ?? String(s.path ?? s.source ?? '');
    if (!ref) continue;
    if (!groups.has(ref)) groups.set(ref, { ref, slices: [], keys: new Set(), ids: new Set(), timelineWindows: [], sourceRanges: [] });
    const g = groups.get(ref);
    g.slices.push(s);
    if (s.clipId != null) g.ids.add(String(s.clipId));
    if (s.clipId != null && s.track != null) g.keys.add(`${s.track}:${s.clipId}`);
    if (Array.isArray(s.timeline)) g.timelineWindows.push(s.timeline);
    if (Array.isArray(s.sourceRange)) g.sourceRanges.push(s.sourceRange);
  }

  const framesAll = Array.isArray(win?.frames) ? win.frames : [];
  const audioAll = Array.isArray(win?.audio) ? win.audio : [];
  const mixRow = audioAll.find((a) => isRecord(a) && a.kind === 'mix') ?? null;
  const audioClipsAll = audioAll.filter((a) => isRecord(a) && a.kind !== 'mix');
  const captionsAll = Array.isArray(win?.captions) ? win.captions : Array.isArray(mapped?.captions) ? mapped.captions : [];
  const gapsAll = Array.isArray(win?.gaps) ? win.gaps : Array.isArray(mapped?.gaps) ? mapped.gaps : [];
  const evidenceAll = Array.isArray(win?.evidence) ? win.evidence : [];
  const refs = [...groups.keys()];
  const refSet = new Set(refs);

  const materials = [];
  let first = true;
  for (const ref of refs) {
    const g = groups.get(ref);
    const sourceWindow = hullRange(g.sourceRanges);
    const timelineWindows = mergeRanges(g.timelineWindows);
    const metaEntry = metaByRef.get(ref) ?? null;
    const kindHint = metaEntry?.kind ?? mediaKindOf(ref, g.slices[0]?.kind ?? null);
    const clipMatches = (row) => {
      if (!isRecord(row)) return false;
      if (row.clipId != null && g.ids.has(String(row.clipId))) {
        if (row.track == null || g.keys.has(`${row.track}:${row.clipId}`)) return true;
      }
      if (row.source != null && cleanRef(row.source) === ref) return true;
      return false;
    };
    const frames = framesAll.filter((f) => clipMatches(f) || (f?.source != null && cleanRef(f.source) === ref));
    const soundClips = audioClipsAll.filter((a) => clipMatches(a) || (a?.source != null && cleanRef(a.source) === ref));
    const sound = { clips: soundClips, mix: first ? mixRow : null };
    const neighborLines = neighborLinesFrom(captionsAll, ref, { includeUnbound: first });

    const gaps = [];
    for (const gap of gapsAll) {
      if (!isRecord(gap)) continue;
      if (gap.clipId != null) {
        const keyOk = gap.track != null ? g.keys.has(`${gap.track}:${gap.clipId}`) : g.ids.has(String(gap.clipId));
        if (keyOk) gaps.push(gap);
        continue;
      }
      if (gap.track != null) {
        if (first && g.slices.some((s) => s.track === gap.track || s.trackIndex === gap.track)) gaps.push(gap);
        continue;
      }
      if (gap.file != null) {
        const fref = cleanRef(gap.file);
        if (fref && fref === ref) gaps.push(gap);
        else if (!fref || !refSet.has(fref)) {
          const base = basename(String(fref ?? gap.file));
          if (base && base === basename(ref) && first) gaps.push(gap);
          else if (!fref && first) gaps.push(gap);
        }
        continue;
      }
      if (first) gaps.push(gap);
    }

    let usage = null;
    if (sourceWindow) {
      const result = await safeUses(obs, { root, sourceRef: ref, sourceRange: sourceWindow, target, taskId, match: usageMatch });
      usage = result.usage;
      if (result.gap) gaps.push(result.gap);
    }
    const evidenceIds = evidenceIdsFor(evidenceAll, ref, usage?.sha256 ?? null, null);
    const meta = metadataFor(metaEntry);
    const material = {
      ref,
      sourceWindow,
      timelineWindows,
      hitReason: normalizeHitReason(hitReason),
      frames,
      neighborLines,
      sound,
      usage,
      evidenceIds,
      gaps,
      ...meta,
    };
    material.possibleActions = possibleActionsFor({
      kind: kindHint, explicit: false, frames, sound, gaps, sourceWindow,
    });
    materials.push(material);
    first = false;
  }

  return {
    materials,
    info: {
      complete: mapped?.complete !== false,
      coveredSec: mapped?.coveredSec ?? null,
      uncovered: mapped?.uncovered ?? null,
      unmapped: Array.isArray(mapped?.unmapped) ? mapped.unmapped : [],
      gaps: Array.isArray(mapped?.gaps) ? mapped.gaps : [],
      captions: captionsAll,
      limitations: Array.isArray(mapped?.limitations) ? mapped.limitations : [],
    },
  };
}

/* ── state snapshots for change delivery ──────────────────────────────────── */

function compactState(snap, taskInfo) {
  const clips = (Array.isArray(snap?.film?.clips) ? snap.film.clips : []).map((c) => ({
    id: c.id, track: c.track, kind: c.kind, src: c.src, path: c.path ?? null,
    sourceRange: c.sourceRange ?? null, timeline: c.timeline ?? null,
    speed: c.speed ?? 1, disabled: Boolean(c.disabled), visibility: c.visibility ?? null, muted: Boolean(c.muted),
    volume: c.volume ?? null, audible: Boolean(c.audible), fade: c.fade ?? null,
    style: c.style ?? null, class: c.class ?? null, attrs: c.attrs ?? null,
    overrides: c.overrides ?? null, box: c.box ?? null, size: c.size ?? null,
  }));
  const tracks = (Array.isArray(snap?.tracks) ? snap.tracks : []).map((t) => ({
    index: t.index, kind: t.kind ?? 'video', locked: Boolean(t.locked), hidden: Boolean(t.hidden), muted: Boolean(t.muted),
    captions: t.captions ? { src: t.captions.src, kind: t.captions.kind ?? 'captions', srclang: t.captions.srclang ?? null, label: t.captions.label ?? null } : null,
  }));
  const assets = (Array.isArray(snap?.manifest?.assets) ? snap.manifest.assets : []).map((a) => ({
    path: cleanRef(a.path) ?? a.path, sha256: a.sha256 ?? null, role: a.role ?? null, origin: a.origin ?? null, rights: a.rights ?? null,
  }));
  const task = taskInfo ? {
    taskRev: taskInfo.task.taskRev,
    goal: taskInfo.task.goal ?? '',
    originRef: taskInfo.task.originRef ?? null,
    requirements: taskInfo.task.requirements ?? [],
    preferences: taskInfo.task.preferences ?? [],
    deliverables: taskInfo.task.deliverables ?? [],
    scope: taskInfo.task.scope ?? null,
  } : null;
  return {
    filmHash: snap?.filmHash ?? snap?.film?.hash ?? null,
    filmRev: snap?.filmRev ?? snap?.film?.rev ?? null,
    duration: snap?.film?.duration ?? 0,
    stage: snap?.film?.stage ?? null,
    tracks,
    clips,
    assets,
    task,
  };
}

function diffState(prev, cur, options = {}) {
  const keptNote = options?.keptNote ?? null;
  const source = options?.source === 'human' ? 'human' : 'none';
  const items = [];
  if (!isRecord(prev) || !isRecord(cur)) {
    return {
      from: { filmHash: prev?.filmHash ?? null, filmRev: prev?.filmRev ?? null, taskRev: prev?.task?.taskRev ?? null },
      to: { filmHash: cur?.filmHash ?? null, filmRev: cur?.filmRev ?? null, taskRev: cur?.task?.taskRev ?? null },
      source,
      keptNote: keptNote ?? null,
      items,
    };
  }

  /* film-level scalars */
  if (Number(prev.duration ?? 0) !== Number(cur.duration ?? 0)) {
    items.push({ object: 'film', kind: 'film', fields: ['duration'], old: { duration: prev.duration ?? null }, new: { duration: cur.duration ?? null }, source });
  }
  if (canonicalJson(prev.stage ?? null) !== canonicalJson(cur.stage ?? null)) {
    items.push({ object: 'film', kind: 'film', fields: ['stage'], old: { stage: prev.stage ?? null }, new: { stage: cur.stage ?? null }, source });
  }

  /* tracks keyed by index */
  const prevTracks = new Map((Array.isArray(prev.tracks) ? prev.tracks : []).map((t) => [Number(t.index), t]));
  const curTracks = new Map((Array.isArray(cur.tracks) ? cur.tracks : []).map((t) => [Number(t.index), t]));
  const trackKeys = [...new Set([...prevTracks.keys(), ...curTracks.keys()])].sort((a, b) => a - b);
  for (const index of trackKeys) {
    const a = prevTracks.get(index);
    const b = curTracks.get(index);
    if (a && !b) items.push({ object: `track:${index}`, kind: 'track', fields: ['removed'], old: { track: a }, new: {}, source });
    else if (!a && b) items.push({ object: `track:${index}`, kind: 'track', fields: ['added'], old: {}, new: { track: b }, source });
    else if (a && b) {
      const fields = [];
      const oldV = {};
      const newV = {};
      for (const f of ['kind', 'locked', 'hidden', 'muted']) {
        if (canonicalJson(a[f]) !== canonicalJson(b[f])) { fields.push(f); oldV[f] = a[f] ?? null; newV[f] = b[f] ?? null; }
      }
      if (canonicalJson(a.captions ?? null) !== canonicalJson(b.captions ?? null)) {
        fields.push('captions'); oldV.captions = a.captions ?? null; newV.captions = b.captions ?? null;
      }
      if (fields.length) items.push({ object: `track:${index}`, kind: 'track', fields, old: oldV, new: newV, source });
    }
  }

  /* clips keyed by track:id */
  const keyOfClip = (c) => `${c.track}:${c.id}`;
  const prevClips = new Map((Array.isArray(prev.clips) ? prev.clips : []).map((c) => [keyOfClip(c), c]));
  const curClips = new Map((Array.isArray(cur.clips) ? cur.clips : []).map((c) => [keyOfClip(c), c]));
  const clipKeys = [...new Set([...prevClips.keys(), ...curClips.keys()])].sort();
  const clipFields = ['kind', 'src', 'path', 'sourceRange', 'timeline', 'speed', 'disabled', 'visibility', 'muted',
    'volume', 'audible', 'fade', 'style', 'class', 'attrs', 'overrides', 'box', 'size'];
  for (const key of clipKeys) {
    const a = prevClips.get(key);
    const b = curClips.get(key);
    if (a && !b) items.push({ object: `clip:${key}`, kind: 'clip', fields: ['removed'], old: { clip: a }, new: {}, source });
    else if (!a && b) items.push({ object: `clip:${key}`, kind: 'clip', fields: ['added'], old: {}, new: { clip: b }, source });
    else if (a && b) {
      const fields = [];
      const oldV = {};
      const newV = {};
      for (const f of clipFields) {
        if (canonicalJson(a[f] ?? null) !== canonicalJson(b[f] ?? null)) { fields.push(f); oldV[f] = a[f] ?? null; newV[f] = b[f] ?? null; }
      }
      if (fields.length) items.push({ object: `clip:${key}`, kind: 'clip', fields, old: oldV, new: newV, source });
    }
  }

  /* assets keyed by path */
  const prevAssets = new Map((Array.isArray(prev.assets) ? prev.assets : []).map((a) => [a.path, a]));
  const curAssets = new Map((Array.isArray(cur.assets) ? cur.assets : []).map((a) => [a.path, a]));
  const assetKeys = [...new Set([...prevAssets.keys(), ...curAssets.keys()])].sort();
  for (const key of assetKeys) {
    const a = prevAssets.get(key);
    const b = curAssets.get(key);
    if (a && !b) items.push({ object: `asset:${key}`, kind: 'asset', fields: ['removed'], old: { asset: a }, new: {}, source });
    else if (!a && b) items.push({ object: `asset:${key}`, kind: 'asset', fields: ['added'], old: {}, new: { asset: b }, source });
    else if (a && b) {
      const fields = [];
      const oldV = {};
      const newV = {};
      for (const f of ['sha256', 'role', 'origin', 'rights']) {
        if (canonicalJson(a[f] ?? null) !== canonicalJson(b[f] ?? null)) { fields.push(f); oldV[f] = a[f] ?? null; newV[f] = b[f] ?? null; }
      }
      if (fields.length) items.push({ object: `asset:${key}`, kind: 'asset', fields, old: oldV, new: newV, source });
    }
  }

  /* task fields */
  const prevTask = prev.task ?? null;
  const curTask = cur.task ?? null;
  if (prevTask && !curTask) items.push({ object: 'task', kind: 'task', fields: ['removed'], old: { task: prevTask }, new: {}, source });
  else if (!prevTask && curTask) items.push({ object: 'task', kind: 'task', fields: ['added'], old: {}, new: { task: curTask }, source });
  else if (prevTask && curTask) {
    const fields = [];
    const oldV = {};
    const newV = {};
    for (const f of ['goal', 'originRef', 'requirements', 'preferences', 'deliverables', 'scope']) {
      if (canonicalJson(prevTask[f] ?? null) !== canonicalJson(curTask[f] ?? null)) { fields.push(f); oldV[f] = prevTask[f] ?? null; newV[f] = curTask[f] ?? null; }
    }
    if (fields.length) items.push({ object: 'task', kind: 'task', fields, old: oldV, new: newV, source });
    else if (canonicalJson(prevTask.taskRev ?? null) !== canonicalJson(curTask.taskRev ?? null)) {
      items.push({ object: 'task', kind: 'task', fields: ['taskRev'], old: { taskRev: prevTask.taskRev ?? null }, new: { taskRev: curTask.taskRev ?? null }, source });
    }
  }

  return {
    from: { filmHash: prev.filmHash ?? null, filmRev: prev.filmRev ?? null, taskRev: prevTask?.taskRev ?? null },
    to: { filmHash: cur.filmHash ?? null, filmRev: cur.filmRev ?? null, taskRev: curTask?.taskRev ?? null },
    source,
    keptNote: keptNote ?? null,
    items,
  };
}

async function readKeptNote(root, { keptNote, _lastMerge } = {}) {
  if (typeof keptNote === 'string') {
    const trimmed = keptNote.trim();
    return { keptNote: trimmed || null, source: trimmed ? 'human' : 'none' };
  }
  if (keptNote === null) return { keptNote: null, source: 'none' };
  try {
    /** @type {any} */
    let merge = null;
    if (typeof _lastMerge === 'function') merge = await _lastMerge(root);
    else {
      const mod = await import('../../studio/server/person-edits.mjs');
      if (typeof mod?.lastMerge === 'function') merge = mod.lastMerge(root);
    }
    const note = merge && typeof merge === 'object' ? (merge.keptNote ?? merge.note ?? merge.agent ?? null) : typeof merge === 'string' ? merge : null;
    const trimmed = typeof note === 'string' && note.trim() ? note.trim() : null;
    return { keptNote: trimmed, source: trimmed ? 'human' : 'none' };
  } catch {
    return { keptNote: null, source: 'none' };
  }
}

/* ── option parsing shared by both reads ──────────────────────────────────── */

function invalidFieldsError(raw, allowed, where) {
  return new AutoEditError('invalid-arguments', `unknown field ${JSON.stringify(raw)}; allowed values: ${allowed.join(', ')}`, {
    where, expected: allowed.join('|'), actual: raw, exitCode: 2,
    data: { code: 'invalid-arguments', allowed: [...allowed], actual: raw },
  });
}

function parseFieldList(fields, allowed, where = 'fields') {
  if (fields == null || fields === '') return null;
  const list = Array.isArray(fields) ? fields.map(String) : String(fields).split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length) return null;
  const out = [];
  for (const raw of list) {
    const token = String(raw).trim();
    if (!token) continue;
    const match = allowed.find((a) => a === token || a.toLowerCase() === token.toLowerCase());
    if (!match) throw invalidFieldsError(raw, allowed, where);
    if (!out.includes(match)) out.push(match);
  }
  return out.length ? out : null;
}

function parseWindowFields(fields, where = 'fields') {
  return parseFieldList(fields, WINDOW_FIELDS, where);
}

function normalizeSelection(options, task) {
  let sel = options?.selection;
  if (sel === undefined) {
    const scope = task && isRecord(task.scope) ? task.scope : null;
    const hasScope = scope && (scope.range != null || (Array.isArray(scope.clips) && scope.clips.length > 0) || scope.source != null);
    if (hasScope) {
      sel = {
        axis: scope.axis ?? 'timeline',
        ...(scope.range != null ? { range: scope.range } : {}),
        ...(Array.isArray(scope.clips) ? { clips: scope.clips } : {}),
        ...(scope.source != null ? { source: scope.source } : {}),
      };
    } else sel = null;
  }
  if (!isRecord(sel)) return null;
  const axis = typeof sel.axis === 'string' && sel.axis.trim()
    ? sel.axis.trim()
    : sel.source != null ? 'source' : 'timeline';
  /** @type {Record<string, any>} */
  const out = { axis };
  if (sel.range != null) out.range = parseRange(sel.range, 'selection.range');
  if (Array.isArray(sel.clips) && sel.clips.length) out.clips = sel.clips.map(String);
  if (sel.source != null) out.source = String(sel.source);
  if (sel.target != null) out.target = sel.target;
  if (out.axis === 'project' && out.range == null && !out.clips && out.source == null) return null;
  return out;
}

function normalizeWarnings(list) {
  /** @type {any[]} */
  const out = [];
  const seen = new Set();
  for (const w of Array.isArray(list) ? list : []) {
    if (w == null) continue;
    const record = typeof w === 'string' ? { code: 'warning', message: w } : isRecord(w) ? { ...w } : { code: 'warning', message: String(w) };
    const key = `${record.code ?? ''}\0${record.message ?? ''}\0${record.clip ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(record);
  }
  return out;
}

function targetLabelFrom(target) {
  return targetLabelOf(target);
}

/** Coverage is complete only when the mapping is complete and no requested range is left uncovered. */
function coverageCompleteOf(complete, uncovered) {
  if (complete !== true) return false;
  if (uncovered == null) return true;
  return Array.isArray(uncovered) ? uncovered.length === 0 : false;
}

function depsHashOf(snap) {
  return hashCanonical({
    snapshotId: snap?.snapshotId ?? null,
    filmHash: snap?.filmHash ?? snap?.film?.hash ?? null,
    parts: snap?.parts ?? null,
    manifestStatus: snap?.manifest?.status ?? null,
    assetCount: snap?.manifest?.assetCount ?? 0,
    cards: snap?.coverage?.cards ?? null,
    captions: snap?.coverage?.captions ?? null,
  });
}

function validateSince(rawSince, expect) {
  if (rawSince == null) return { used: false, resetReason: null, state: null };
  const dec = decodeCursor(String(rawSince));
  if (!dec || dec.v !== 1 || dec.kind !== 'project') return { used: false, resetReason: 'cursor-invalid', state: null };
  if (dec.projectId !== expect.projectId) return { used: false, resetReason: 'project-changed', state: null };
  if ((dec.taskId ?? null) !== (expect.taskId ?? null)) return { used: false, resetReason: 'task-changed', state: null };
  if ((dec.target ?? 'main') !== expect.targetLabel) return { used: false, resetReason: 'target-changed', state: null };
  if (expect.sessionId != null && dec.sessionId !== expect.sessionId) return { used: false, resetReason: 'session-changed', state: null };
  if (expect.filterHash != null && dec.filterHash !== expect.filterHash) return { used: false, resetReason: 'filter-changed', state: null };
  if (!isRecord(dec.state)) return { used: false, resetReason: 'state-missing', state: null };
  /* A film change is delivered as a diff of the compact state. Dependency changes with an unchanged film (assets,
     cards, caption files) are not all represented there, so they reset instead of reporting an empty diff. */
  if ((dec.filmHash ?? null) === (expect.filmHash ?? null)) {
    if ((dec.depsHash ?? null) !== (expect.depsHash ?? null) || (dec.snapshotId ?? null) !== (expect.snapshotId ?? null)) {
      return { used: false, resetReason: 'deps-changed', state: null };
    }
  }
  return { used: true, resetReason: null, state: dec.state };
}

function pagingKeysOf({ snapshotId, filmHash, depsHash, stateDigest, filterHash }) {
  return {
    stateKey: sha256Hex(canonicalJson({ snapshotId: snapshotId ?? null, filmHash: filmHash ?? null, depsHash: depsHash ?? null, stateDigest: stateDigest ?? null })).slice(0, 24),
    filterKey: sha256Hex(canonicalJson({ filterHash: filterHash ?? null })).slice(0, 16),
  };
}

function validatePagingCursor(rawCursor, expect) {
  if (rawCursor == null) return { offset: 0, resetReason: null };
  const dec = decodeCursor(String(rawCursor));
  if (!dec || dec.v !== 1 || dec.k !== 'c') return { offset: 0, resetReason: 'cursor-invalid' };
  if (dec.p !== expect.projectId) return { offset: 0, resetReason: 'project-changed' };
  if ((dec.t ?? null) !== (expect.taskId ?? null)) return { offset: 0, resetReason: 'task-changed' };
  if ((dec.g ?? 'main') !== expect.targetLabel) return { offset: 0, resetReason: 'target-changed' };
  if ((dec.w ?? 'project') !== expect.view) return { offset: 0, resetReason: 'mode-changed' };
  if (expect.mode && (dec.m ?? null) !== expect.mode) return { offset: 0, resetReason: 'mode-changed' };
  if (dec.f !== expect.filterKey) return { offset: 0, resetReason: 'filter-changed' };
  if (dec.s !== expect.stateKey) {
    throw new AutoEditError('cursor-stale', 'the cursor was issued for an older snapshot; re-query from the current snapshot', {
      where: 'cursor', expected: dec.s ?? null, actual: expect.stateKey ?? null, exitCode: 3,
      retryable: false, data: { code: 'cursor-stale', expected: dec.s ?? null, actual: expect.stateKey ?? null, nextActions: ['reopen-first-page'] },
    });
  }
  const offset = Number(dec.o);
  return { offset: Number.isInteger(offset) && offset >= 0 ? offset : 0, resetReason: null };
}

/* ── projectContext ───────────────────────────────────────────────────────── */

/**
 * Context for a whole project or one task (SPEC-031 §5.1-5.2). Read-only.
 *
 * Reads the snapshot at the start and end of the query; if it changed in between it re-reads once and, if still
 * unstable, returns `status: 'partial'` with `snapshot-unstable` while keeping usable fields. `--since` produces an
 * incremental change summary; incompatible cursors reset to a full short summary with `resetReason`. A paging
 * cursor over changed data throws `cursor-stale` (exit 3).
 *
 * @param {string} root
 * @param {any} [options]
 */
export async function projectContext(root, options = {}) {
  const dir = resolve(root);
  const opts = isRecord(options) ? options : {};
  const taskId = opts.taskId == null || opts.taskId === '' ? null : String(opts.taskId);
  const target = opts.target ?? 'main';
  const targetLabel = targetLabelFrom(target);
  const sinceRaw = opts.since ?? null;
  const cursorRaw = opts.cursor ?? null;
  const sessionId = opts.sessionId ?? opts.session ?? null;
  const projectFields = parseFieldList(opts.fields ?? null, FIELDS.project, 'fields');
  const windowFields = null;
  const wantsMaterials = !projectFields || projectFields.includes('materials');
  const queriedFields = projectFields ? [...new Set(projectFields)].sort() : [...DEFAULT_QUERIED_FIELDS];
  const rawBudget = Number(opts.budget);
  const budget = Number.isFinite(rawBudget) && rawBudget > 0 ? Math.floor(rawBudget) : DEFAULT_BUDGET;
  const rawSinceBudget = Number(opts.sinceBudget);
  const sinceBudget = Number.isFinite(rawSinceBudget) && rawSinceBudget > 0 ? Math.floor(rawSinceBudget) : INCREMENTAL_BUDGET;
  const maxImages = opts.maxImages ?? DEFAULT_MAX_IMAGES;
  const neighbors = Number.isInteger(Number(opts.neighbors)) && Number(opts.neighbors) >= 0 ? Number(opts.neighbors) : 1;
  const obs = await resolveObservation(opts._observation);

  const readBundle = async () => {
    let snap;
    if (typeof opts._readSnapshot === 'function') snap = await opts._readSnapshot(dir, { taskId, target });
    else if (obs && typeof obs.readSnapshot === 'function') snap = await obs.readSnapshot(dir, { taskId, target });
    else snap = await fallbackSnapshot(dir, taskId, target);
    const taskInfo = await readTaskInfo(dir, taskId, snap?.filmHash ?? snap?.film?.hash ?? null);
    return { snap, taskInfo };
  };

  const first = await readBundle();
  const firstKey = stabilityKeyOf(first.snap, first.taskInfo);
  const second = await readBundle();
  const secondKey = stabilityKeyOf(second.snap, second.taskInfo);
  let current;
  let stable = true;
  if (firstKey === secondKey) {
    current = second;
  } else {
    const third = await readBundle();
    const thirdKey = stabilityKeyOf(third.snap, third.taskInfo);
    current = third;
    stable = secondKey === thirdKey;
  }
  const snap = current.snap;
  const taskInfo = current.taskInfo;
  const snapWarnings = normalizeWarnings(snap?.warnings);
  const warnings = normalizeWarnings([
    ...(stable ? [] : [{ code: 'snapshot-unstable', message: 'the project changed while context was being read; fields may come from different moments' }]),
    ...snapWarnings,
  ]);

  const projectId = snap?.projectId ?? projectIdOf(dir, taskId);
  const snapshotId = snap?.snapshotId ?? null;
  const filmHash = snap?.filmHash ?? snap?.film?.hash ?? null;
  const filmRev = snap?.filmRev ?? snap?.film?.rev ?? (filmHash ? sha256Hex(filmHash).slice(0, 16) : null);
  const duration = Number.isFinite(Number(snap?.film?.duration)) ? Number(snap.film.duration) : 0;
  const depsHash = depsHashOf(snap);
  const state = compactState(snap, taskInfo);
  const stateDigest = hashCanonical(state);

  const inventory = buildInventory({ dir, snap });
  const metaByRef = new Map(inventory.assets.map((a) => [a.ref, a]));
  const selection = normalizeSelection(opts, taskInfo?.task ?? null);

  /* selection neighborhood materials */
  /** @type {any[]} */
  let materialsFull = [];
  /** @type {any} */
  let selInfo = null;
  let selectionMode = null;
  let selectionSourceUsage = null;
  if (selection && wantsMaterials) {
    if (selection.source != null) {
      selectionMode = 'source';
      if (selection.range != null) {
        const material = await buildSourceMaterial({
          obs, root: dir, sourceRef: selection.source, sourceWindow: selection.range, target, taskId,
          neighbors, windowFields, hitReason: ['selection-source'], meta: metaByRef.get(cleanRef(selection.source) ?? '') ?? null,
          explicit: true,
        });
        materialsFull = [material];
        selectionSourceUsage = material.usage ?? null;
      } else {
        warnings.push({ code: 'selection-incomplete', message: 'source selection needs a range; materials are omitted' });
      }
    } else {
      selectionMode = 'timeline';
      let timelineRange = selection.range ?? null;
      if (!timelineRange && Array.isArray(selection.clips) && selection.clips.length) {
        const wanted = new Set(selection.clips);
        const clipRanges = [];
        for (const c of Array.isArray(snap?.film?.clips) ? snap.film.clips : []) {
          if (wanted.has(String(c.id)) && Array.isArray(c.timeline)) clipRanges.push(c.timeline);
        }
        timelineRange = hullRange(clipRanges);
      }
      if (timelineRange) {
        const collected = await collectTimeline({
          obs, root: dir, timelineRange, target, taskId, neighbors, windowFields,
          hitReason: ['selection-timeline'], metaByRef,
        });
        materialsFull = collected.materials;
        selInfo = collected.info;
      } else {
        warnings.push({ code: 'selection-incomplete', message: 'selection clips did not resolve to a timeline range; materials are omitted' });
      }
    }
  }

  /* since (incremental) cursor */
  const fieldsKey = projectFields ? [...new Set(projectFields)].sort() : 'all';
  const filterHash = hashCanonical({ view: 'project', taskId, target: targetLabel, fields: fieldsKey, selection });
  const sinceCheck = validateSince(sinceRaw, { projectId, taskId, targetLabel, sessionId, filterHash, snapshotId, filmHash, depsHash });
  let resetReason = sinceCheck.resetReason;
  let sinceUsed = sinceCheck.used;
  let changes = null;
  const stateCursor = encodeCursor({
    v: 1, kind: 'project', projectId, taskId, target: targetLabel, snapshotId, filmHash, depsHash,
    offset: 0, filterHash,
    ...(sessionId != null ? { sessionId: String(sessionId) } : {}),
    state,
  });
  if (sinceUsed) {
    const kept = await readKeptNote(dir, { keptNote: opts.keptNote, _lastMerge: opts._lastMerge });
    changes = diffState(sinceCheck.state, state, { source: kept.source, keptNote: kept.keptNote });
  }
  if (resetReason) {
    sinceUsed = false;
    warnings.push({ code: 'cursor-reset', resetReason, message: `since cursor was incompatible (${resetReason}); returning a full short summary` });
  }

  /* paging cursor */
  const pagingKeys = pagingKeysOf({ snapshotId, filmHash, depsHash, stateDigest, filterHash });
  const pagingCheck = validatePagingCursor(cursorRaw, {
    projectId, taskId, targetLabel, view: 'project', mode: null, filterKey: pagingKeys.filterKey, stateKey: pagingKeys.stateKey,
  });
  if (pagingCheck.resetReason) {
    resetReason = pagingCheck.resetReason;
    warnings.push({ code: 'cursor-reset', resetReason, message: `cursor was incompatible (${resetReason}); returning a full short summary` });
  }
  const offset = Math.min(Math.max(0, pagingCheck.offset), materialsFull.length);
  const effectiveBudget = sinceUsed ? sinceBudget : budget;

  const projectGroup = {
    projectId,
    snapshotId,
    filmRev,
    filmHash,
    stage: snap?.film?.stage ?? null,
    duration,
    trackSummary: (Array.isArray(snap?.tracks) ? snap.tracks : []).map((t) => ({
      index: t.index,
      kind: t.kind ?? 'video',
      locked: Boolean(t.locked),
      hidden: Boolean(t.hidden),
      muted: Boolean(t.muted),
      clips: Array.isArray(t.clips) ? t.clips.length : 0,
      ...(t.captions ? {
        captions: {
          src: t.captions.src, kind: t.captions.kind ?? 'captions',
          language: t.captions.srclang ?? null, label: t.captions.label ?? null,
        },
      } : {}),
    })),
    selection,
    target: snap?.target ?? { kind: targetLabel === 'main' ? 'main' : String(target).split(':')[0] || 'main' },
    projectRoot: snap?.projectRoot ?? dir,
  };

  const taskGroup = taskInfo ? {
    taskId: taskInfo.task.taskId,
    taskRev: taskInfo.task.taskRev,
    goal: taskInfo.task.goal ?? '',
    originRef: taskInfo.task.originRef ?? null,
    requirements: taskInfo.task.requirements ?? [],
    preferences: taskInfo.task.preferences ?? [],
    deliverables: taskInfo.task.deliverables ?? [],
    scope: taskInfo.task.scope ?? { axis: 'project' },
    authorization: taskInfo.task.authorization ?? null,
    activeCandidates: Array.isArray(taskInfo.progress.activeCandidates) ? taskInfo.progress.activeCandidates : [],
    pendingOperations: taskInfo.pending.map((p) => ({
      opId: p.opId, name: p.name, candidateId: p.candidateId ?? null, filmState: p.filmState,
      intentAt: p.intentAt ?? null, baseHash: p.baseHash ?? null, afterHash: p.afterHash ?? null,
    })),
    lastValidReview: taskInfo.lastValidReview ?? null,
    phase: taskInfo.phase,
    storedPhase: taskInfo.progress.phase,
    seq: taskInfo.progress.seq,
    nextActions: nextActionsFor(taskInfo.phase, taskInfo.pending),
    updatedAt: taskInfo.task.updatedAt ?? null,
  } : null;

  /* page materials under the budget: pass A finds the prefix that fits */
  const remainingMaterials = materialsFull.slice(offset);
  const cursorBase = {
    v: 1, k: 'c', w: 'project', p: projectId, t: taskId, g: targetLabel,
    f: pagingKeys.filterKey, s: pagingKeys.stateKey,
    ...(sessionId != null ? { x: String(sessionId) } : {}),
  };
  const draftBase = {
    schema: CONTEXT_SCHEMA, mode: 'project', view: 'project', status: stable ? 'ok' : 'partial',
    projectRoot: dir, project: projectGroup, task: taskGroup, inventory,
    changes, materials: remainingMaterials, page: { omitted: 0, nextCursor: null, complete: false },
    nextActions: [], warnings, cursor: stateCursor,
    ...(resetReason ? { resetReason } : {}),
  };
  const passA = packContext(draftBase, { budget: effectiveBudget, maxImages });
  const included = passA._includedMaterials.length;
  const nextOffset = offset + included;
  const remainingCount = materialsFull.length - nextOffset;
  const nextCursor = remainingCount > 0 && included > 0
    ? encodeCursor({ ...cursorBase, o: nextOffset })
    : null;
  const budgetExhausted = remainingCount > 0 && included === 0;
  if (budgetExhausted) {
    warnings.push({ code: 'page-budget-exhausted', message: 'the budget is too small to include the next material entry; raise the budget or reduce --fields' });
  }
  const page = {
    limit: included, offset, total: materialsFull.length, omitted: remainingCount,
    nextCursor, complete: remainingCount === 0, resumable: nextCursor != null,
  };
  const materialsPage = materialsFull.slice(offset, nextOffset);

  /* time coverage and unresolved items */
  const unresolved = [];
  const seenUnresolved = new Set();
  const addUnresolved = (entry) => {
    if (!isRecord(entry)) return;
    const item = {
      clipId: entry.clipId ?? null, track: entry.track ?? null, kind: entry.kind ?? null,
      src: entry.src ?? entry.path ?? null, reason: entry.reason ?? entry.code ?? 'unresolved',
      message: entry.message ?? null,
    };
    const key = `${item.clipId ?? ''}|${item.track ?? ''}|${item.reason}`;
    if (seenUnresolved.has(key)) return;
    seenUnresolved.add(key);
    unresolved.push(item);
  };
  for (const u of Array.isArray(snap?.film?.unresolved) ? snap.film.unresolved : []) addUnresolved(u);
  for (const u of Array.isArray(selInfo?.unmapped) ? selInfo.unmapped : []) addUnresolved(u);

  let timeCoverage;
  if (selectionMode === 'timeline' && selInfo) {
    timeCoverage = {
      axis: 'timeline',
      range: selection?.range ?? null,
      coveredSec: selInfo.coveredSec ?? null,
      uncovered: selInfo.uncovered ?? null,
      complete: coverageCompleteOf(selInfo.complete, selInfo.uncovered),
    };
  } else if (selectionMode === 'source') {
    timeCoverage = {
      axis: 'source',
      range: selection?.range ?? null,
      coveredSec: selectionSourceUsage?.coveredSec ?? null,
      uncovered: selectionSourceUsage?.uncovered ?? null,
      complete: coverageCompleteOf(selectionSourceUsage?.complete, selectionSourceUsage?.uncovered),
    };
  } else {
    const unresolvedClips = Array.isArray(snap?.film?.unresolved) ? snap.film.unresolved.length : 0;
    timeCoverage = {
      axis: 'timeline',
      range: duration > 0 ? [0, roundSec(duration)] : null,
      duration: roundSec(duration),
      coveredSec: unresolvedClips ? null : roundSec(duration),
      uncovered: unresolvedClips ? null : [],
      complete: unresolvedClips === 0,
    };
  }
  const status = stable ? 'ok' : 'partial';
  const coverageComplete = status === 'ok'
    && unresolved.length === 0
    && timeCoverage.complete === true
    && !(selInfo && selInfo.complete === false)
    && !(selectionMode === 'source' && selection?.range != null && selectionSourceUsage?.complete !== true);
  const coverage = {
    queriedFields,
    fileCount: inventory.assets.length,
    timeCoverage,
    unresolved,
    unresolvedCount: unresolved.length,
    omitted: page.omitted,
    nextCursor: page.nextCursor,
    complete: coverageComplete,
    negativeInference: false,
    ...(selInfo?.limitations?.length ? { limitations: selInfo.limitations } : {}),
  };

  /* next actions */
  const actions = [];
  if (!stable) actions.push('retry-context');
  if (page.nextCursor) actions.push('page-context');
  if (budgetExhausted) actions.push('reduce-fields-or-raise-budget');
  if (taskInfo) for (const a of nextActionsFor(taskInfo.phase, taskInfo.pending)) actions.push(a);
  if (!taskInfo) actions.push('bind-task');
  const nextActions = [...new Set(actions)];

  const resultCore = {
    schema: CONTEXT_SCHEMA,
    mode: 'project',
    view: 'project',
    status,
    projectRoot: dir,
    project: projectGroup,
    task: taskGroup,
    inventory,
    changes,
    materials: materialsPage,
    coverage,
    queriedFields,
    page,
    nextActions,
    warnings,
    cursor: stateCursor,
    budgetUnit: 'utf8-bytes',
    resumable: page.resumable,
    ...(resetReason ? { resetReason } : {}),
  };
  const packed = packContext(resultCore, { budget: effectiveBudget, maxImages });
  if (packed.constraintsTruncated && taskId) {
    resultCore.nextActions = [...new Set([...resultCore.nextActions, 'read-full-task'])];
  }
  let publicCore = resultCore;
  if (projectFields) {
    const projectionSource = {
      clipCount: state.clips.length,
      clips: state.clips,
      materials: materialsPage,
      tracks: projectGroup.trackSummary,
      film: { filmHash, filmRev, stage: projectGroup.stage, duration },
      tasks: taskGroup ? [taskGroup] : [],
      candidates: taskGroup?.activeCandidates ?? [],
      changes,
    };
    const projected = projectProjection(projectionSource, projectFields);
    publicCore = {
      schema: CONTEXT_SCHEMA,
      mode: 'project',
      view: 'project',
      status,
      projectRoot: dir,
      ...projected,
      queriedFields: [...new Set(projectFields)].sort(),
      page,
      nextActions: resultCore.nextActions,
      warnings,
      cursor: stateCursor,
      budgetUnit: 'utf8-bytes',
      resumable: page.resumable,
      ...(resetReason ? { resetReason } : {}),
    };
  }
  const finalPacked = projectFields
    ? packContext(publicCore, { budget: effectiveBudget, maxImages })
    : packed;
  const result = {
    ...publicCore,
    summary: finalPacked.summary,
    bytes: finalPacked.bytes,
    truncated: finalPacked.truncated,
    constraintsTruncated: finalPacked.constraintsTruncated,
    omitted: finalPacked.omitted,
    attachmentRefs: finalPacked.attachmentRefs,
    budget: { bytes: effectiveBudget, unit: 'utf8-bytes', used: finalPacked.bytes },
    budgetUnit: 'utf8-bytes',
  };
  return result;
}

/* ── content search over registered fields (material query mode) ──────────── */

const SEARCH_ALIASES = new Map([
  ['file-name', 'file-name'], ['filename', 'file-name'], ['file', 'file-name'], ['name', 'file-name'], ['path', 'file-name'],
  ['human-description', 'human-description'], ['description', 'human-description'], ['human', 'human-description'], ['human-desc', 'human-description'], ['desc', 'human-description'],
  ['transcript', 'transcript'], ['transcripts', 'transcript'], ['speech', 'transcript'], ['subtitle', 'transcript'], ['subtitles', 'transcript'], ['vtt', 'transcript'], ['asr', 'transcript'],
  ['generation-prompt', 'generation-prompt'], ['prompt', 'generation-prompt'], ['generation', 'generation-prompt'], ['made', 'generation-prompt'], ['gen', 'generation-prompt'],
  ['model-description', 'model-description'], ['model', 'model-description'], ['model-desc', 'model-description'], ['vision', 'model-description'], ['vlm', 'model-description'],
]);
const HUMAN_DESC_KEYS = ['description', 'desc', 'about', 'note', 'notes', 'title', 'name', 'summary', 'tags', 'tag', 'label', 'labels', 'remark', 'remarks', 'humanDescription', 'human_description', 'alias', 'aliases'];
// Wingman library entries use `note`, `role` and `beat` as human-authored descriptions/tags (SPEC-032 §5.13).
const LIBRARY_DESC_KEYS = ['note', 'role', 'beat', 'description', 'title', 'name', 'summary', 'tags', 'tag', 'label', 'labels', 'remark', 'remarks'];
const LIBRARY_NAME_KEYS = ['path', 'source', 'origin', 'duplicates', 'id'];
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const SPEECH_KEYS = ['text', 'transcript', 'speech', 'sentence', 'line', 'utterance', 'caption', 'captions', 'words'];
const MODEL_KEYS = ['description', 'desc', 'summary', 'about', 'scene', 'scenes', 'content', 'caption', 'captions', 'tags', 'objects', 'subjects', 'actions', 'mood', 'style', 'visual', 'appearance', 'keywords', 'labels', 'details', 'notes', 'text', 'title', 'name'];

function parseMaterialFields(fields, queryMode) {
  if (fields == null || fields === '') {
    return { searchCategories: queryMode ? [...SEARCH_CATEGORIES] : [], windowFields: null, materialFields: [] };
  }
  const list = Array.isArray(fields) ? fields.map(String) : String(fields).split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length) {
    return { searchCategories: queryMode ? [...SEARCH_CATEGORIES] : [], windowFields: null, materialFields: [] };
  }
  const allowed = queryMode
    ? [...FIELDS.material, ...WINDOW_FIELDS, ...SEARCH_CATEGORIES]
    : [...FIELDS.material, ...WINDOW_FIELDS];
  const search = [];
  const win = [];
  const mat = [];
  for (const raw of list) {
    const token = String(raw).trim();
    if (!token) continue;
    const lower = token.toLowerCase();
    const matMatch = FIELDS.material.find((f) => f === token || f.toLowerCase() === lower);
    if (matMatch) {
      if (!mat.includes(matMatch)) mat.push(matMatch);
      continue;
    }
    const winMatch = WINDOW_FIELDS.find((f) => f === token || f.toLowerCase() === lower);
    if (winMatch) {
      if (!win.includes(winMatch)) win.push(winMatch);
      continue;
    }
    if (!queryMode) throw invalidFieldsError(raw, allowed, 'fields');
    const cat = SEARCH_ALIASES.get(lower) ?? (SEARCH_CATEGORIES.includes(lower) ? lower : null);
    if (!cat) throw invalidFieldsError(raw, allowed, 'fields');
    if (!search.includes(cat)) search.push(cat);
  }
  if (!queryMode) {
    return { searchCategories: [], windowFields: win.length ? win : null, materialFields: mat };
  }
  if (!search.length) {
    // window-only / material-only projection: the query still matches across every registered category
    return { searchCategories: [...SEARCH_CATEGORIES], windowFields: win.length ? win : null, materialFields: mat };
  }
  return { searchCategories: SEARCH_CATEGORIES.filter((c) => search.includes(c)), windowFields: win, materialFields: mat };
}

function collectSearchStrings(value, depth = 0) {
  if (typeof value === 'string') {
    const t = value.trim();
    return t ? [t] : [];
  }
  if (Array.isArray(value)) return value.flatMap((v) => collectSearchStrings(v, depth + 1));
  if (isRecord(value) && depth < 3) return Object.values(value).flatMap((v) => collectSearchStrings(v, depth + 1));
  return [];
}

function pickKeyStrings(record, keys) {
  const out = [];
  if (!isRecord(record)) return out;
  for (const key of keys) {
    if (!(key in record)) continue;
    for (const s of collectSearchStrings(record[key])) if (!out.includes(s)) out.push(s);
  }
  return out;
}

function timecodesOfTarget(target) {
  if (!isRecord(target)) return undefined;
  if (target.type === 'range') {
    const a = Number(target.t0);
    const b = Number(target.t1);
    if (Number.isFinite(a) && Number.isFinite(b)) return [{ start: roundSec(a), end: roundSec(b) }];
  }
  if (target.type === 'frame') {
    const t = Number(target.t);
    if (Number.isFinite(t)) return [{ start: roundSec(t), end: roundSec(t) }];
  }
  return undefined;
}

function parseVttText(text) {
  try {
    const parsed = readVtt(text);
    return Array.isArray(parsed?.cues) ? parsed.cues : [];
  } catch {
    return null;
  }
}

function buildSearchRegistry({ dir, snap, inventory, taskInfo, options, obs }) {
  /** @type {Map<string, any>} */
  const entries = new Map();
  const issues = [];
  /** @type {{ source: string, ref: string|null, field: string|null, reason: string }[]} */
  const skips = [];
  const skipSeen = new Set();
  const addSkip = (skip) => {
    const key = `${skip.source}|${skip.ref ?? ''}|${skip.field ?? ''}|${skip.reason}`;
    if (skipSeen.has(key)) return;
    skipSeen.add(key);
    skips.push(skip);
  };
  const invByRef = new Map(inventory.assets.map((a) => [a.ref, a]));

  const ensure = (rawRef, hints = {}) => {
    const ref = cleanRef(rawRef);
    if (!ref) return null;
    let entry = entries.get(ref);
    if (!entry) {
      const inv = invByRef.get(ref) ?? null;
      entry = {
        ref,
        kind: mediaKindOf(ref, hints.kind ?? inv?.kind ?? null),
        explicit: false,
        role: inv?.role ?? hints.role ?? null,
        origin: inv?.origin ?? hints.origin ?? null,
        declaredBy: inv?.declaredBy ?? null,
        limits: inv?.limits ?? null,
        used: inv?.used ?? false,
        sha256: typeof hints.sha256 === 'string' ? hints.sha256.toLowerCase() : (inv?.sha256 ?? null),
        analyzed: inv?.analyzed ?? false,
        texts: [],
      };
      Object.defineProperty(entry, '_textSet', { value: new Set(), enumerable: false });
      entries.set(ref, entry);
    } else {
      if (entry.sha256 == null && typeof hints.sha256 === 'string') entry.sha256 = hints.sha256.toLowerCase();
      if (entry.origin == null && hints.origin != null) entry.origin = hints.origin;
      if (entry.role == null && hints.role != null) entry.role = hints.role;
      if (!entry.analyzed && hints.analyzed === true) entry.analyzed = true;
      if (!entry.used && hints.used === true) entry.used = true;
    }
    return entry;
  };

  const addText = (entry, item) => {
    if (!entry || !item || typeof item.text !== 'string' || !item.text.trim()) return;
    const text = item.text.trim();
    const key = `${item.category}|${item.field}|${text}|${item.axis ?? ''}|${JSON.stringify(item.timecodes ?? null)}|${item.file ?? ''}`;
    if (entry._seen == null) Object.defineProperty(entry, '_seen', { value: new Set(), enumerable: false });
    if (entry._seen.has(key)) return;
    entry._seen.add(key);
    if (entry._textSet) entry._textSet.add(text);
    const out = { category: item.category, field: item.field, text };
    if (Array.isArray(item.timecodes) && item.timecodes.length) out.timecodes = item.timecodes;
    if (item.axis) out.axis = item.axis;
    if (item.file) out.file = item.file;
    if (item.model) out.model = item.model;
    entry.texts.push(out);
  };

  // Any CJK string in a source record that no registered field indexed is reported as an explicit skip
  // (SPEC-032 §5.13): zero hits must never be presented as full coverage of unsupported fields.
  const scanUnindexed = (entry, source, value, field = '') => {
    if (entry == null) return;
    if (typeof value === 'string') {
      const text = value.trim();
      if (!text || !CJK_RE.test(text)) return;
      if (!entry._textSet || !entry._textSet.has(text)) addSkip({ source, ref: entry.ref, field: field || source, reason: 'unsupported-field' });
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, i) => scanUnindexed(entry, source, item, `${field}[${i}]`));
      return;
    }
    if (isRecord(value)) {
      for (const [k, v] of Object.entries(value)) {
        if (k.startsWith('_')) continue;
        scanUnindexed(entry, source, v, field ? `${field}.${k}` : `${source}.${k}`);
      }
    }
  };

  /* manifest assets and film clips */
  const manifestRaw = readJsonSync(join(dir, '.film', 'assets.json'));
  const manifestAssets = Array.isArray(manifestRaw?.assets) ? manifestRaw.assets : [];
  const snapAssets = Array.isArray(snap?.manifest?.assets) ? snap.manifest.assets : [];
  for (const asset of [...manifestAssets, ...snapAssets]) {
    if (!isRecord(asset)) continue;
    const entry = ensure(asset.path, { kind: asset.kind, sha256: asset.sha256, role: asset.role, origin: asset.origin, used: true });
    if (!entry) continue;
    for (const k of HUMAN_DESC_KEYS) for (const s of collectSearchStrings(asset[k])) addText(entry, { category: 'human-description', field: `asset.${k}`, text: s });
    for (const k of ['prompt', 'generationPrompt']) for (const s of collectSearchStrings(asset[k])) addText(entry, { category: 'generation-prompt', field: `asset.${k}`, text: s });
    for (const k of ['transcript', 'speech']) for (const s of collectSearchStrings(asset[k])) addText(entry, { category: 'transcript', field: `asset.${k}`, text: s });
    scanUnindexed(entry, 'assets.json', asset);
  }
  const filmClips = Array.isArray(snap?.film?.clips) ? snap.film.clips : [];
  for (const clip of filmClips) {
    if (!isRecord(clip) || clip.kind === 'page') continue;
    const ref = cleanRef(clip.path ?? clip.src);
    if (!ref) continue;
    const entry = ensure(ref, { kind: clip.kind, used: true });
    if (!entry) continue;
    entry.used = true;
    if (clip.id != null) addText(entry, { category: 'file-name', field: 'clipId', text: String(clip.id) });
  }
  for (const entry of entries.values()) addText(entry, { category: 'file-name', field: 'path', text: entry.ref });

  /* cards index entries */
  const cardsRaw = readJsonSync(join(dir, '.film', 'cards.json'));
  for (const [rawPath, card] of Object.entries(isRecord(cardsRaw?.media) ? cardsRaw.media : {})) {
    if (!isRecord(card)) continue;
    const entry = ensure(rawPath, { kind: card.kind, sha256: card.sha256 });
    if (!entry) continue;
    for (const k of HUMAN_DESC_KEYS) for (const s of collectSearchStrings(card[k])) addText(entry, { category: 'human-description', field: `card.${k}`, text: s });
    if (isRecord(card.summary)) {
      for (const k of HUMAN_DESC_KEYS) for (const s of collectSearchStrings(card.summary[k])) addText(entry, { category: 'human-description', field: `card.summary.${k}`, text: s });
    }
    for (const k of ['transcript', 'speech']) for (const s of collectSearchStrings(card[k])) addText(entry, { category: 'transcript', field: `card.${k}`, text: s });
    scanUnindexed(entry, 'cards.json', card);
  }

  /* media-made records: generation prompts and human notes */
  const madeRaw = readJsonSync(join(dir, '.film', 'media-made.json'));
  for (const record of Object.values(isRecord(madeRaw?.made) ? madeRaw.made : {})) {
    if (!isRecord(record)) continue;
    const entry = ensure(record.path ?? record.assetPath ?? null, { kind: record.kind });
    if (!entry) continue;
    const args = isRecord(record.args) ? record.args : {};
    const model = typeof record.model === 'string' && record.model ? record.model : null;
    for (const k of ['prompt', 'text', 'instruction', 'ask']) {
      for (const s of collectSearchStrings(args[k] ?? (k === 'ask' ? record.ask : undefined))) {
        addText(entry, { category: 'generation-prompt', field: `made.${k}`, text: s, model });
      }
    }
    for (const s of collectSearchStrings(record.ask)) addText(entry, { category: 'generation-prompt', field: 'made.ask', text: s, model });
    for (const k of HUMAN_DESC_KEYS) for (const s of collectSearchStrings(args[k])) addText(entry, { category: 'human-description', field: `made.${k}`, text: s });
    scanUnindexed(entry, 'media-made.json', record);
  }

  /* asset library entries (Wingman uses assets/library.json: note/role/beat and Chinese origin paths) */
  const libraryRaw = readJsonSync(join(dir, 'assets', 'library.json'));
  if (isRecord(libraryRaw) && Array.isArray(libraryRaw.entries)) {
    for (const item of libraryRaw.entries) {
      if (!isRecord(item)) continue;
      const ref = cleanRef(item.path ?? item.file ?? item.source ?? null);
      if (!ref) continue;
      const entry = ensure(ref, { kind: item.kind, sha256: item.sha256 });
      if (!entry) continue;
      for (const k of LIBRARY_NAME_KEYS) for (const s of collectSearchStrings(item[k])) addText(entry, { category: 'file-name', field: `library.${k}`, text: s });
      for (const k of LIBRARY_DESC_KEYS) for (const s of collectSearchStrings(item[k])) addText(entry, { category: 'human-description', field: `library.${k}`, text: s });
      scanUnindexed(entry, 'assets/library.json', item);
    }
  }

  /* captions: bound tracks and same-name sidecars */
  if (obs && typeof obs.findSubtitles === 'function') {
    const readCues = (fileRef, entry, axis) => {
      const abs = resolveProjectFile(dir, fileRef);
      const text = abs ? readTextSync(abs) : null;
      if (text == null) { issues.push(`caption file is unreadable: ${fileRef}`); addSkip({ source: 'captions', ref: fileRef, field: 'captions', reason: 'unreadable-caption' }); return; }
      const cues = parseVttText(text);
      if (!cues) { issues.push(`caption file could not be parsed: ${fileRef}`); addSkip({ source: 'captions', ref: fileRef, field: 'captions', reason: 'unparsable-caption' }); return; }
      for (const cue of cues) {
        const plain = cuePlain(cue.text ?? '');
        if (!plain || !plain.trim()) continue;
        const tc = (Number.isFinite(cue.start) && Number.isFinite(cue.end)) ? [{ start: roundSec(cue.start), end: roundSec(cue.end) }] : undefined;
        addText(entry, { category: 'transcript', field: 'caption', text: plain, timecodes: tc, axis, file: fileRef });
      }
    };
    let bound = [];
    try { bound = Array.isArray(obs.findSubtitles(dir, null)?.items) ? obs.findSubtitles(dir, null).items : []; }
    catch (e) { issues.push(`captions could not be listed: ${e instanceof Error ? e.message : String(e)}`); addSkip({ source: 'captions', ref: null, field: 'captions', reason: 'captions-unavailable' }); }
    for (const row of bound) {
      if (!isRecord(row) || row.kind !== 'bound') continue;
      const fileRef = cleanRef(row.path);
      if (!fileRef) continue;
      const axis = row.timeline === 'timeline' ? 'timeline' : 'source';
      if (row.media != null) {
        const entry = ensure(row.media, { kind: row.mediaKind ?? null });
        if (entry) readCues(fileRef, entry, axis);
      } else {
        const entry = ensure(fileRef, { kind: 'subtitle' });
        if (entry) readCues(fileRef, entry, axis);
      }
    }
    for (const entry of [...entries.values()]) {
      if (entry.kind !== 'video' && entry.kind !== 'audio') continue;
      let found = [];
      try { found = Array.isArray(obs.findSubtitles(dir, entry.ref)?.items) ? obs.findSubtitles(dir, entry.ref).items : []; }
      catch { continue; }
      for (const row of found) {
        if (!isRecord(row) || row.kind !== 'same-name') continue;
        const fileRef = cleanRef(row.path);
        if (!fileRef) continue;
        readCues(fileRef, entry, row.timeline === 'timeline' ? 'timeline' : 'source');
      }
    }
  }

  /* analysis evidence sets: transcripts and model descriptions with timecodes */
  const shaToRefs = new Map();
  for (const entry of entries.values()) {
    if (!entry.sha256) continue;
    const list = shaToRefs.get(entry.sha256) ?? [];
    if (!list.includes(entry.ref)) list.push(entry.ref);
    shaToRefs.set(entry.sha256, list);
  }
  const analysisRoot = join(dir, '.film', 'analysis');
  let shas = [];
  try {
    shas = readdirSync(analysisRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^[0-9a-f]{64}$/.test(e.name)).map((e) => e.name).sort();
  } catch { shas = []; }
  for (const sha of shas) {
    const refs = shaToRefs.get(sha.toLowerCase()) ?? [];
    if (!refs.length) continue; // evidence for a source that is not registered is not searchable
    let caps = [];
    try {
      caps = readdirSync(join(analysisRoot, sha), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    } catch { continue; }
    for (const cap of caps) {
      let files = [];
      try { files = readdirSync(join(analysisRoot, sha, cap)); } catch { continue; }
      const newest = new Map();
      for (const name of files) {
        if (!name.endsWith('.json')) continue;
        const m = /^(.*)\.v(\d+)\.json$/.exec(name);
        const key = m ? m[1] : name;
        const version = m ? Number(m[2]) : 0;
        const had = newest.get(key);
        if (!had || version > had.version) newest.set(key, { name, version });
      }
      for (const { name } of newest.values()) {
        const rel = `.film/analysis/${sha}/${cap}/${name}`;
        const set = readJsonSync(join(analysisRoot, sha, cap, name));
        if (!set) { issues.push(`analysis set is unreadable: ${rel}`); addSkip({ source: 'analysis', ref: refs[0] ?? null, field: rel, reason: 'unreadable-analysis' }); continue; }
        const capName = cap.toLowerCase();
        const speechCap = /(asr|speech|transcript|whisper|dialogue|vad|subtitle)/.test(capName);
        for (const record of Array.isArray(set.records) ? set.records : []) {
          if (!isRecord(record)) continue;
          const timecodes = timecodesOfTarget(record.target ?? record.range);
          const model = isRecord(record.method) ? (record.method.id ?? record.method.model ?? null) : (typeof record.method === 'string' ? record.method : null);
          /** @type {string[]} */
          let texts = [];
          let category = speechCap ? 'transcript' : 'model-description';
          if (speechCap) {
            texts = pickKeyStrings(record, SPEECH_KEYS);
            for (const k of ['m', 'md', 'l', 'r']) if (isRecord(record[k])) texts.push(...pickKeyStrings(record[k], SPEECH_KEYS));
          }
          if (!texts.length && !speechCap) {
            texts = pickKeyStrings(record, MODEL_KEYS);
            for (const k of ['m', 'md', 'l', 'r']) {
              const v = record[k];
              if (isRecord(v)) texts.push(...pickKeyStrings(v, MODEL_KEYS));
              else if (Array.isArray(v)) texts.push(...collectSearchStrings(v));
            }
          } else if (!texts.length && speechCap) {
            // a speech capability can still carry a description record; try the generic keys
            texts = pickKeyStrings(record, MODEL_KEYS);
            if (texts.length) category = 'model-description';
          }
          if (!texts.length) continue;
          const unique = [...new Set(texts)];
          for (const ref of refs) {
            const entry = entries.get(ref);
            if (!entry) continue;
            for (const t of unique) addText(entry, { category, field: `analysis.${capName}`, text: t, timecodes, axis: 'source', file: rel, model });
          }
        }
      }
    }
  }

  /* explicit references from options, task scope and task requirements */
  const explicitRefs = [];
  const clipById = new Map();
  for (const clip of filmClips) {
    if (isRecord(clip) && clip.id != null) clipById.set(String(clip.id), cleanRef(clip.path ?? clip.src) ?? null);
  }
  const resolveExplicit = (raw) => {
    if (raw == null) return null;
    const text = String(raw).trim();
    if (!text) return null;
    const direct = cleanRef(text);
    if (direct && entries.has(direct)) return direct;
    if (clipById.has(text)) return clipById.get(text);
    return direct;
  };
  for (const raw of Array.isArray(options.explicitRefs) ? options.explicitRefs : []) explicitRefs.push(raw);
  const task = taskInfo?.task ?? null;
  if (task) {
    for (const req of Array.isArray(task.requirements) ? task.requirements : []) {
      if (!isRecord(req)) continue;
      if (req.path != null) explicitRefs.push(req.path);
      if (req.clip != null) explicitRefs.push(req.clip);
      if (isRecord(req.source) && req.source.ref != null) explicitRefs.push(req.source.ref);
      if (isRecord(req.target) && req.target.ref != null) explicitRefs.push(req.target.ref);
    }
    const scope = isRecord(task.scope) ? task.scope : null;
    if (scope) {
      for (const clip of Array.isArray(scope.clips) ? scope.clips : []) explicitRefs.push(clip);
      if (scope.source != null) explicitRefs.push(scope.source);
    }
  }
  for (const raw of explicitRefs) {
    const ref = resolveExplicit(raw);
    if (!ref) continue;
    const entry = ensure(ref, {});
    if (entry) entry.explicit = true;
  }

  return { entries, issues, skips };
}

function countSearchableFields(entries, categories) {
  const want = new Set(categories);
  let count = 0;
  for (const entry of entries.values()) for (const item of entry.texts) if (want.has(item.category)) count += 1;
  return count;
}

function matchQueryText(text, query) {
  const hay = text.toLowerCase();
  const needle = query.toLowerCase();
  const direct = hay.indexOf(needle);
  if (direct >= 0) return { index: direct, length: needle.length };
  const tokens = needle.split(/\s+/).filter(Boolean);
  if (tokens.length <= 1) return null;
  let first = -1;
  for (const token of tokens) {
    const at = hay.indexOf(token);
    if (at < 0) return null;
    if (first < 0 || at < first) first = at;
  }
  return { index: first, length: tokens[0].length };
}

function snippetAround(text, index, length, max = 240) {
  if (text.length <= max) return text;
  const radius = 100;
  let start = Math.max(0, index - radius);
  let end = Math.min(text.length, index + Math.max(length, 1) + radius);
  if (end - start > max) end = start + max;
  let out = text.slice(start, end);
  if (start > 0) out = `…${out}`;
  if (end < text.length) out = `${out}…`;
  return out;
}

function searchRegistry(entries, query, categories) {
  const want = new Set(categories);
  const matches = [];
  for (const entry of entries.values()) {
    const hits = [];
    const seen = new Set();
    for (const item of entry.texts) {
      if (!want.has(item.category)) continue;
      const m = matchQueryText(item.text, query);
      if (!m) continue;
      const matchedText = snippetAround(item.text, m.index, m.length);
      const hit = {
        category: item.category, field: item.field, matchedText,
        ...(item.timecodes?.length ? { timecodes: item.timecodes } : {}),
        ...(item.axis ? { axis: item.axis } : {}),
        ...(item.file ? { file: item.file } : {}),
        ...(item.model ? { model: item.model } : {}),
      };
      const key = `${hit.category}|${hit.field}|${hit.matchedText}|${hit.axis ?? ''}|${JSON.stringify(hit.timecodes ?? null)}|${hit.file ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push(hit);
    }
    if (!hits.length && !entry.explicit) continue;
    const present = new Set(hits.map((h) => h.category));
    const hitReason = hits.length ? SEARCH_CATEGORIES.filter((c) => present.has(c)) : ['explicit'];
    const sourceRanges = [];
    for (const h of hits) {
      if (h.axis !== 'source' || !Array.isArray(h.timecodes)) continue;
      for (const tc of h.timecodes) {
        if (Number.isFinite(Number(tc.start)) && Number.isFinite(Number(tc.end))) sourceRanges.push([Number(tc.start), Number(tc.end)]);
      }
    }
    const sourceWindow = sourceRanges.length ? hullRange(sourceRanges) : null;
    let best = 99;
    for (const c of hitReason) {
      const at = SEARCH_CATEGORIES.indexOf(c);
      if (at >= 0) best = Math.min(best, at);
    }
    matches.push({ entry, hits, hitReason, sourceWindow, best });
  }
  matches.sort((a, b) => {
    const ga = a.entry.explicit ? 0 : 1;
    const gb = b.entry.explicit ? 0 : 1;
    if (ga !== gb) return ga - gb;
    if (a.best !== b.best) return a.best - b.best;
    return a.entry.ref < b.entry.ref ? -1 : a.entry.ref > b.entry.ref ? 1 : 0;
  });
  return matches;
}

/* ── materialContext ──────────────────────────────────────────────────────── */

/**
 * Material context for one source window, one timeline window, or a content query (SPEC-031 §5.1). Read-only.
 *
 * Entry modes are mutually exclusive: `{source, range}`, `{timeline}`, or `{query}`. Query mode matches registered
 * fields only (file name, human description, transcript, generation prompt, model description), keeps matched text
 * and timecodes, returns explicit references first, and never invents a source window from a path-only hit.
 *
 * @param {string} root
 * @param {any} [options]
 */
export async function materialContext(root, options = {}) {
  const dir = resolve(root);
  const opts = isRecord(options) ? options : {};
  const taskId = opts.taskId == null || opts.taskId === '' ? null : String(opts.taskId);
  const target = opts.target ?? 'main';
  const targetLabel = targetLabelFrom(target);
  const sourceRaw = opts.source == null ? null : String(opts.source).trim();
  const source = sourceRaw ? sourceRaw : null;
  const rawRange = opts.range ?? null;
  const rawTimeline = opts.timeline ?? null;
  const queryRaw = typeof opts.query === 'string' ? opts.query.trim() : '';
  const hasSource = source != null || rawRange != null;
  const hasTimeline = rawTimeline != null;
  const hasQuery = queryRaw !== '';
  const modeCount = Number(hasSource) + Number(hasTimeline) + Number(hasQuery);
  if (modeCount === 0) {
    throw new AutoEditError('invalid-query', 'material context needs exactly one of: --source <ref> --range <a:b>, --timeline <a:b>, or --query <text>', {
      where: 'mode', expected: 'source|timeline|query', exitCode: 2,
    });
  }
  if (modeCount > 1) {
    throw new AutoEditError('invalid-query', 'material context entry modes are mutually exclusive: use source/range, timeline, or query', {
      where: 'mode', expected: 'source|timeline|query', exitCode: 2,
    });
  }
  if (hasSource && (source == null || rawRange == null)) {
    throw new AutoEditError('invalid-query', 'source material mode needs both --source <ref> and --range <a:b>', {
      where: 'mode', expected: '--source and --range', actual: source == null ? 'missing --source' : 'missing --range', exitCode: 2,
    });
  }
  const mode = hasSource ? 'source' : hasTimeline ? 'timeline' : 'query';
  const range = hasSource ? parseRange(rawRange, 'range') : null;
  const timelineRange = hasTimeline ? parseRange(rawTimeline, 'timeline') : null;

  const rawNeighbors = opts.neighbors ?? 0;
  const neighborsNum = typeof rawNeighbors === 'number' ? rawNeighbors : (/^\d+$/.test(String(rawNeighbors).trim()) ? Number(String(rawNeighbors).trim()) : NaN);
  if (!Number.isInteger(neighborsNum) || neighborsNum < 0) {
    throw new AutoEditError('invalid-arguments', 'neighbors must be a non-negative integer', { where: 'neighbors', actual: rawNeighbors, exitCode: 2, data: { code: 'invalid-arguments', actual: rawNeighbors } });
  }
  const neighbors = neighborsNum;
  const rawLimit = opts.limit ?? DEFAULT_MATERIAL_LIMIT;
  const limitNum = typeof rawLimit === 'number' ? rawLimit : (/^\d+$/.test(String(rawLimit).trim()) ? Number(String(rawLimit).trim()) : NaN);
  if (!Number.isInteger(limitNum) || limitNum < 1) {
    throw new AutoEditError('invalid-arguments', 'limit must be a positive integer', { where: 'limit', actual: rawLimit, exitCode: 2, data: { code: 'invalid-arguments', actual: rawLimit } });
  }
  const limit = limitNum;
  const rawBudget = Number(opts.budget);
  const budget = Number.isFinite(rawBudget) && rawBudget > 0 ? Math.floor(rawBudget) : null;
  const maxImages = opts.maxImages ?? DEFAULT_MAX_IMAGES;
  const parsedFields = parseMaterialFields(opts.fields ?? null, mode === 'query');
  const searchCategories = parsedFields.searchCategories;
  const windowFields = parsedFields.windowFields;
  const materialFields = Array.isArray(parsedFields.materialFields) ? parsedFields.materialFields : [];
  const queriedFields = materialFields.length
    ? [...new Set(materialFields)].sort()
    : (windowFields ?? [...DEFAULT_QUERIED_FIELDS]);
  const obs = await resolveObservation(opts._observation);

  const readBundle = async () => {
    let snap;
    if (typeof opts._readSnapshot === 'function') snap = await opts._readSnapshot(dir, { taskId, target });
    else if (obs && typeof obs.readSnapshot === 'function') snap = await obs.readSnapshot(dir, { taskId, target });
    else snap = await fallbackSnapshot(dir, taskId, target);
    const taskInfo = await readTaskInfo(dir, taskId, snap?.filmHash ?? snap?.film?.hash ?? null);
    return { snap, taskInfo };
  };

  const first = await readBundle();
  const firstKey = stabilityKeyOf(first.snap, first.taskInfo);
  const second = await readBundle();
  const secondKey = stabilityKeyOf(second.snap, second.taskInfo);
  let current;
  let stable = true;
  if (firstKey === secondKey) current = second;
  else {
    const third = await readBundle();
    current = third;
    stable = stabilityKeyOf(third.snap, third.taskInfo) === secondKey;
  }
  const snap = current.snap;
  const taskInfo = current.taskInfo;
  const warnings = normalizeWarnings([
    ...(stable ? [] : [{ code: 'snapshot-unstable', message: 'the project changed while context was being read; fields may come from different moments' }]),
    ...normalizeWarnings(snap?.warnings),
  ]);

  const projectId = snap?.projectId ?? projectIdOf(dir, taskId);
  const snapshotId = snap?.snapshotId ?? null;
  const filmHash = snap?.filmHash ?? snap?.film?.hash ?? null;
  const depsHash = depsHashOf(snap);
  const stateDigest = hashCanonical(compactState(snap, taskInfo));
  const inventory = buildInventory({ dir, snap });
  const metaByRef = new Map(inventory.assets.map((a) => [a.ref, a]));

  /* paging cursor validation before doing the expensive work */
  const filterHash = hashCanonical({
    view: 'material', mode, taskId, target: targetLabel,
    source: mode === 'source' ? (cleanRef(source) ?? source) : null,
    range: mode === 'source' ? range : null,
    timeline: mode === 'timeline' ? timelineRange : null,
    query: mode === 'query' ? queryRaw : null,
    searchCategories: mode === 'query' ? searchCategories : null,
    windowFields: windowFields ?? 'all',
    materialFields: materialFields.length ? [...new Set(materialFields)].sort() : null,
    neighbors, limit,
  });
  const pagingKeys = pagingKeysOf({ snapshotId, filmHash, depsHash, stateDigest, filterHash });
  const pagingCheck = validatePagingCursor(opts.cursor ?? null, {
    projectId, taskId, targetLabel, view: 'material', mode, filterKey: pagingKeys.filterKey, stateKey: pagingKeys.stateKey,
  });
  let resetReason = pagingCheck.resetReason;
  if (resetReason) {
    warnings.push({ code: 'cursor-reset', resetReason, message: `cursor was incompatible (${resetReason}); returning the first screen of the current snapshot` });
  }

  /** @type {any[]} */
  let materialsFull = [];
  /** @type {any} */
  let queryInfo = null;
  let selInfo = null;
  /** @type {any[]} */
  let unresolved = [];
  const limitations = [];
  let registry = null;

  if (mode === 'source') {
    const material = await buildSourceMaterial({
      obs, root: dir, sourceRef: source, sourceWindow: range, target, taskId,
      neighbors, windowFields, hitReason: ['source'],
      meta: metaByRef.get(cleanRef(source) ?? '') ?? null, explicit: true,
    });
    materialsFull = [material];
    queryInfo = { axis: 'source', sourceRef: cleanRef(source) ?? source, sourceRange: range, neighbors };
    if (material.gaps.some((g) => g.code === 'observation-unavailable')) warnings.push({ code: 'observation-unavailable', message: 'observation module is not available; material lists no frames or usage' });
    if (material.gaps.some((g) => g.code === 'uses-error' || g.code === 'window-error')) {
      for (const g of material.gaps) if (g.code === 'uses-error' || g.code === 'window-error') warnings.push(g);
    }
  } else if (mode === 'timeline') {
    const collected = await collectTimeline({
      obs, root: dir, timelineRange, target, taskId, neighbors, windowFields,
      hitReason: ['timeline'], metaByRef,
    });
    materialsFull = collected.materials;
    selInfo = collected.info;
    queryInfo = { axis: 'timeline', range: timelineRange, neighbors };
    unresolved = Array.isArray(selInfo.unmapped) ? selInfo.unmapped : [];
    for (const g of Array.isArray(selInfo.gaps) ? selInfo.gaps : []) {
      if (g?.code === 'observation-unavailable' || g?.code === 'window-error') warnings.push({ code: g.code, message: g.message ?? 'observation is unavailable' });
    }
    if (Array.isArray(selInfo.limitations)) for (const l of selInfo.limitations) limitations.push(String(l));
  } else {
    registry = buildSearchRegistry({ dir, snap, inventory, taskInfo, options: opts, obs });
    for (const issue of registry.issues) limitations.push(issue);
    if (!obs) {
      warnings.push({ code: 'observation-unavailable', message: 'observation module is not available; captions were not inspected' });
      registry.skips.push({ source: 'captions', ref: null, field: 'captions', reason: 'observation-unavailable' });
    }
    const matched = searchRegistry(registry.entries, queryRaw, searchCategories);
    for (const match of matched) {
      const { entry, hits, hitReason, sourceWindow } = match;
      const meta = { role: entry.role, origin: entry.origin, declaredBy: entry.declaredBy, limits: entry.limits };
      const enrichable = sourceWindow != null
        && obs != null
        && (entry.kind === 'video' || entry.kind === 'audio')
        && !(windowFields !== null && windowFields.length === 0);
      let material;
      if (enrichable) {
        material = await buildSourceMaterial({
          obs, root: dir, sourceRef: entry.ref, sourceWindow, target, taskId, neighbors, windowFields,
          hitReason, hits: hits.length ? hits : null, explicit: entry.explicit, meta,
        });
      } else {
        material = {
          ref: entry.ref,
          sourceWindow,
          hitReason: normalizeHitReason(hitReason),
          ...(hits.length ? { hits: hits.slice() } : {}),
          frames: [],
          neighborLines: [],
          sound: { clips: [], mix: null },
          usage: null,
          evidenceIds: [],
          gaps: [],
          ...(entry.explicit ? { explicit: true } : {}),
          ...metadataFor(meta),
        };
        if (sourceWindow != null && !obs) material.gaps.push({ code: 'observation-unavailable', message: 'observation module is not available' });
        material.possibleActions = possibleActionsFor({
          kind: entry.kind, explicit: entry.explicit, frames: material.frames, sound: material.sound, gaps: material.gaps, sourceWindow,
        });
      }
      if (entry.used && material.possibleActions && !material.possibleActions.includes('use-in-film')) material.possibleActions.push('use-in-film');
      materialsFull.push(material);
    }
    const searchableFields = countSearchableFields(registry.entries, searchCategories);
    const skipped = registry.skips.map((skip) => ({ ...skip }));
    queryInfo = {
      text: queryRaw,
      categories: searchCategories.slice(),
      scope: 'registered-fields',
      matched: materialsFull.length,
      zeroHits: materialsFull.length === 0,
      totalFiles: registry.entries.size,
      searchableFields,
      skipped,
      skippedCount: skipped.length,
      // 'ok' means every registered source could be read; 'partial' means at least one index/field was unreadable,
      // so zero hits must not be read as full coverage.
      indexStatus: registry.issues.length ? 'partial' : 'ok',
      indexComplete: registry.issues.length === 0,
      limitation: 'only registered fields are searched; unsupported fields, media binaries and unindexed sources are not',
    };
  }

  const total = materialsFull.length;
  const offset = Math.min(Math.max(0, pagingCheck.offset), total);
  const pageMaterials = materialsFull.slice(offset, offset + limit);
  const nextOffset = offset + pageMaterials.length;
  const remainingCount = total - nextOffset;
  const cursorBase = {
    v: 1, k: 'c', w: 'material', m: mode, p: projectId, t: taskId, g: targetLabel,
    f: pagingKeys.filterKey, s: pagingKeys.stateKey,
  };
  const nextCursor = remainingCount > 0 && pageMaterials.length > 0
    ? encodeCursor({ ...cursorBase, o: nextOffset })
    : null;
  let page = { limit, offset, total, omitted: remainingCount, nextCursor, complete: remainingCount === 0, resumable: nextCursor != null };

  const readFailed = materialsFull.some((m) => Array.isArray(m.gaps) && m.gaps.some((g) => g?.code === 'window-error' || g?.code === 'uses-error'));
  const indexFailed = mode === 'query' && registry != null && registry.issues.length > 0;
  const status = !stable || readFailed || indexFailed ? 'partial' : 'ok';

  let timeCoverage;
  if (mode === 'source') {
    const usage = materialsFull[0]?.usage ?? null;
    timeCoverage = {
      axis: 'source',
      range,
      coveredSec: usage?.coveredSec ?? null,
      uncovered: usage?.uncovered ?? null,
      complete: coverageCompleteOf(usage?.complete, usage?.uncovered),
    };
  } else if (mode === 'timeline') {
    timeCoverage = {
      axis: 'timeline',
      range: timelineRange,
      coveredSec: selInfo?.coveredSec ?? null,
      uncovered: selInfo?.uncovered ?? null,
      complete: coverageCompleteOf(selInfo?.complete, selInfo?.uncovered),
    };
  } else {
    timeCoverage = { axis: null, range: null, coveredSec: null, uncovered: null, complete: false };
  }

  const unresolvedOut = unresolved.map((u) => ({
    clipId: u?.clipId ?? null, track: u?.track ?? null, kind: u?.kind ?? null,
    src: u?.src ?? u?.path ?? null, reason: u?.reason ?? 'unresolved', message: u?.message ?? null,
  }));
  const coverageComplete = status === 'ok'
    && unresolvedOut.length === 0
    && timeCoverage.complete === true
    && !(selInfo && selInfo.complete === false);
  let coverage = {
    queriedFields,
    ...(mode === 'query' ? {
      searchCategories: searchCategories.slice(), scope: 'registered-fields',
      searchableFields: queryInfo.searchableFields, skippedCount: queryInfo.skippedCount,
      indexStatus: queryInfo.indexStatus,
    } : {}),
    fileCount: mode === 'query' ? (registry?.entries.size ?? 0) : inventory.assets.length,
    timeCoverage,
    unresolved: unresolvedOut,
    unresolvedCount: unresolvedOut.length,
    omitted: page.omitted,
    nextCursor: page.nextCursor,
    complete: coverageComplete,
    negativeInference: false,
    ...(limitations.length ? { limitations } : {}),
  };

  const actions = [];
  if (status === 'partial') actions.push('retry-context');
  if (page.nextCursor) actions.push('page-materials');
  if (mode === 'query' && total === 0) actions.push('widen-query');
  if (pageMaterials.some((m) => Array.isArray(m.frames) && m.frames.length)) actions.push('sample');
  if (mode === 'source') {
    const usage = materialsFull[0]?.usage ?? null;
    if (usage && (usage.complete === false || (Array.isArray(usage.uncovered) && usage.uncovered.length > 0))) actions.push('widen-window');
  }
  if (mode === 'timeline' && selInfo && (selInfo.complete === false || (Array.isArray(selInfo.uncovered) && selInfo.uncovered.length > 0))) actions.push('widen-window');
  let nextActions = [...new Set(actions)];

  const projectMaterial = (m) => {
    const flat = { ...m, ...metadataFor(m), ...(isRecord(m?.meta) ? m.meta : {}) };
    const fields = {
      id: flat.id ?? flat.ref ?? null,
      path: flat.path ?? flat.ref ?? null,
      duration: flat.duration ?? flat.stream?.duration ?? null,
      streams: flat.streams ?? null,
      role: flat.role ?? null,
      provenance: flat.provenance ?? ((flat.declaredBy || flat.origin)
        ? { declaredBy: flat.declaredBy ?? null, origin: flat.origin ?? null }
        : null),
      resolved: flat.resolved !== undefined
        ? Boolean(flat.resolved)
        : !(Array.isArray(flat.gaps) && flat.gaps.some((g) => g?.code === 'clip-unresolved')),
      reason: flat.reason ?? flat.hitReason ?? null,
    };
    const projected = projectProjection({ ...flat, ...fields }, materialFields);
    /* keep the source ref available to the summary packer without making it part of the projection */
    if (flat.ref != null) Object.defineProperty(projected, 'ref', { value: flat.ref, enumerable: false });
    return projected;
  };
  const projectMaterials = (list) => (materialFields.length ? list.map(projectMaterial) : list);
  const buildCore = (materialsOut, pageObj, coverageObj, actionsArr) => ({
    schema: CONTEXT_SCHEMA,
    mode,
    view: 'material',
    status,
    target: snap?.target ?? (targetLabel === 'main' ? { kind: 'main' } : null),
    query: queryInfo,
    materials: projectMaterials(materialsOut),
    coverage: coverageObj,
    queriedFields,
    page: pageObj,
    nextActions: actionsArr,
    warnings,
    budgetUnit: 'utf8-bytes',
    resumable: pageObj.resumable,
    ...(resetReason ? { resetReason } : {}),
  });
  let coreResult = buildCore(pageMaterials, page, coverage, nextActions);
  /** @type {any} */
  let packed = null;
  if (budget != null) {
    let pass = packContext(coreResult, { budget, maxImages });
    const includedMats = pass._includedMaterials.length;
    if (includedMats < pageMaterials.length) {
      const nextOff = offset + includedMats;
      const rem = total - nextOff;
      let newCursor = null;
      let newActions = [...nextActions];
      if (includedMats > 0) {
        newCursor = encodeCursor({ ...cursorBase, o: nextOff });
        newActions = [...new Set([...newActions, 'page-materials'])];
      } else {
        newActions = [...new Set([...newActions, 'reduce-fields-or-raise-budget'])];
        if (!warnings.some((w) => w.code === 'page-budget-exhausted')) {
          warnings.push({ code: 'page-budget-exhausted', message: 'the budget is too small to include the next material entry; raise the budget or reduce --fields' });
        }
      }
      page = {
        limit, offset, total, omitted: rem, nextCursor: newCursor,
        complete: rem === 0, resumable: newCursor != null,
      };
      coverage = { ...coverage, omitted: page.omitted, nextCursor: page.nextCursor };
      nextActions = newActions;
      coreResult = buildCore(pageMaterials.slice(0, includedMats), page, coverage, nextActions);
      pass = packContext(coreResult, { budget, maxImages });
    }
    packed = pass;
  }
  const publicCore = coreResult;
  if (packed) {
    return {
      ...publicCore,
      summary: packed.summary,
      bytes: packed.bytes,
      truncated: packed.truncated,
      constraintsTruncated: packed.constraintsTruncated,
      omitted: packed.omitted,
      attachmentRefs: packed.attachmentRefs,
      budget: { bytes: budget, unit: 'utf8-bytes', used: packed.bytes },
      budgetUnit: 'utf8-bytes',
      resumable: publicCore.page.resumable,
    };
  }
  return {
    ...publicCore,
    budget: { bytes: null, unit: 'utf8-bytes', used: null },
    budgetUnit: 'utf8-bytes',
    resumable: publicCore.page.resumable,
  };
}

export default { formatContext, projectContext, materialContext, encodeCursor, decodeCursor, FIELDS, projectProjection };
