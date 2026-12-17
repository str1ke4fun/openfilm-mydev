/**
 * Project review and done status (SPEC-027 §5).
 *
 * `openfilm review` measures a project's film.html and its render against the targets a person, the plan, a
 * reference or the defaults set, writes `.film/review.json` (`openfilm.review/0`), and derives `done.status`.
 * The review never writes film.html. A review that cannot read its inputs (missing film.html, broken film,
 * ffprobe absent) fails without touching the previous review.json.
 *
 * Targets (`--target item=value`, `--loudness`) and waivers are recorded in the review; `status` re-derives
 * done from the current disk state, so a film edited after the review reads as `stale`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AutoEditError, isoNow, safeProjectPath, writeJsonAtomic } from './auto-edit/core.mjs';
import { effectiveAutonomy } from './auto-edit/autonomy.mjs';
import { clipFade, fittedFade, readFilmFile } from './film-doc.mjs';
import { readAssets, lookWarnings } from './look-json.mjs';
import { watch } from './watch.mjs';
import { TRUE_PEAK, LOUDNESS_SLACK, isLoudness, loudnessOf } from './loudness.mjs';
import { fileOf } from './shared.mjs';
import { deriveStatus, filmRevision as planFilmRevision, readPlan } from './plan.mjs';
import {
  CURVE_LIMIT, CUTS_PER_MINUTE_SLACK, SHOT_RATIO_MIN, SHOT_RATIO_MAX, BEAT_TOLERANCE,
  beatAlignment, curveDistance, cutsOfDoc, cutsPerMinute, paceCurve, referenceCutsFromShots, shotQuantiles,
} from './review-pace.mjs';
import { fingerprint } from './media-fingerprint.mjs';
import { createBreakdownHost, withAnalysisLock } from './breakdown-host.mjs';

export const REVIEW_SCHEMA = 'openfilm.review/0';
export const REVIEW_FILE = '.film/review.json';

/** Items a target may set from the CLI (`--target item=value`) or from the plan brief. */
export const TARGET_IDS = Object.freeze([
  'duration.total', 'format.ratio', 'sound.loudness',
  'pace.cutsPerMinute', 'pace.shotLength', 'beat.alignment',
]);

/** Items that no one can waive (technical defects and render problems). */
export const NEVER_WAIVABLE = Object.freeze([
  'tech.missing-media', 'tech.out-of-range', 'tech.overlap', 'tech.reference-used', 'render.exists',
  'render.fresh', 'render.duration', 'render.watch',
]);

/** Items only a person may waive, through the host (`confirmedBy` with `via: 'host'`). */
export const HUMAN_ONLY_PREFIXES = Object.freeze(['plan.preserve.', 'signoff.']);

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.mkv', '.m4v', '.avi', '.mpg', '.mpeg', '.wmv', '.flv']);
const RENDER_EXTS = ['.mp4', '.mov', '.webm'];
const DARK_FADE_SLACK = 0.12;
const COLOR_P50_MAX = 2.0;
const COLOR_P95_MAX = 5.0;
const DEFAULT_LOUDNESS = -14;

/** @param {unknown} v */
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** @param {unknown} v @returns {v is number} */
const num = (v) => typeof v === 'number' && Number.isFinite(v);
/** @param {unknown} v @returns {string} */
const msg = (v) => (v instanceof Error ? v.message : String(v));
/** @param {number} t @param {number} [digits] */
const rnd = (t, digits = 3) => Math.round(t * 10 ** digits) / 10 ** digits;
/** @param {number} t */
const pct = (t) => `${rnd(t * 100, 1)}%`;
/** @param {number} t */
const round = (t) => Math.round(t * 1e6) / 1e6;
/** @param {unknown} now */
const toMs = (now) => (now == null ? Date.now() : now instanceof Date ? now.getTime() : Number(now));
/** @param {string} root @param {string} abs */
const relPosix = (root, abs) => relative(root, abs).split(sep).join('/');
/** @param {string} p */
const normalizeRel = (p) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
/** @param {string | null | undefined} file */
function statMs(file) {
  if (!file) return null;
  try { return statSync(file).mtimeMs; } catch { return null; }
}
/** @param {number[]} values */
const meanOf = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : NaN);

/* ── items ───────────────────────────────────────────────────────────────── */

/**
 * Build a review item, dropping undefined fields so the persisted JSON stays stable.
 * @param {Record<string, any>} fields
 */
function itemOf(fields) {
  /** @type {Record<string, any>} */
  const out = { id: fields.id, status: fields.status };
  for (const key of ['blocking', 'level', 'confidence', 'targetFrom', 'value', 'target', 'tolerance', 'reason', 'next', 'details']) {
    if (fields[key] !== undefined) out[key] = fields[key];
  }
  return out;
}

/** @param {string} id @param {string} reason @param {Record<string, any>} [extra] */
function skipItem(id, reason, extra = {}) {
  return itemOf({ id, status: 'skip', ...extra, reason });
}

/* ── targets ─────────────────────────────────────────────────────────────── */

/**
 * A ratio as a number: `16:9`, `1920x1080`, or a plain number. Null when it cannot be read.
 * @param {unknown} value @returns {number | null}
 */
export function parseRatio(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value !== 'string') return null;
  const s = value.trim().toLowerCase().replace(/×/g, 'x');
  if (!s) return null;
  let m = /^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/.exec(s);
  if (m) { const a = Number(m[1]), b = Number(m[2]); return a > 0 && b > 0 ? a / b : null; }
  m = /^(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)$/.exec(s);
  if (m) { const w = Number(m[1]), h = Number(m[2]); return w > 0 && h > 0 ? w / h : null; }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Coerce a target value for one item. Throws `invalid-target` (exit 2) when the value cannot be read.
 * @param {string} item @param {unknown} raw @param {string} [where] @returns {any}
 */
export function coerceTarget(item, raw, where = 'target') {
  const bad = (expected) => new AutoEditError('invalid-target', `${item} expects ${expected}, not ${JSON.stringify(raw)}`, { exitCode: 2, where });
  if (item === 'format.ratio') {
    if (isRecord(raw) && 'value' in raw) raw = raw.value;
    if (typeof raw !== 'string' || parseRatio(raw) === null) throw bad('a ratio such as "16:9", "1920x1080" or a number');
    return raw.trim();
  }
  if (item === 'duration.total' || item === 'pace.cutsPerMinute' || item === 'pace.shotLength' || item === 'beat.alignment' || item === 'sound.loudness') {
    if (isRecord(raw) && 'value' in raw && item !== 'pace.shotLength') raw = raw.value;
    if (isRecord(raw) && item === 'pace.shotLength') {
      const p25 = num(raw.p25) ? raw.p25 : undefined;
      const p50 = num(raw.p50) ? raw.p50 : undefined;
      const p75 = num(raw.p75) ? raw.p75 : undefined;
      if (p25 === undefined && p50 === undefined && p75 === undefined) throw bad('a positive median seconds value or {p25, p50, p75}');
      for (const v of [p25, p50, p75]) if (v !== undefined && !(v > 0)) throw bad('positive quantile seconds');
      return { ...(p25 !== undefined ? { p25 } : {}), ...(p50 !== undefined ? { p50 } : {}), ...(p75 !== undefined ? { p75 } : {}) };
    }
    if (item === 'pace.shotLength') {
      if (typeof raw === 'string' && raw.includes(':')) {
        const parts = raw.split(':').map((s) => Number(s.trim()));
        if (parts.length !== 3 || parts.some((v) => !Number.isFinite(v) || !(v > 0))) throw bad('three positive quantile seconds "p25:p50:p75"');
        return { p25: parts[0], p50: parts[1], p75: parts[2] };
      }
      const n = Number(raw);
      if (!Number.isFinite(n) || !(n > 0)) throw bad('a positive number of seconds or "p25:p50:p75"');
      return { p50: n };
    }
    const n = Number(raw);
    if (!Number.isFinite(n)) throw bad('a number');
    if (item === 'sound.loudness' && !isLoudness(n)) throw bad('a loudness between -70 and -5 LUFS');
    if (item === 'beat.alignment' && !(n >= 0 && n <= 1)) throw bad('a rate between 0 and 1');
    if ((item === 'duration.total' || item === 'pace.cutsPerMinute') && !(n > 0)) throw bad('a number greater than 0');
    return n;
  }
  throw new AutoEditError('unknown-target', `unknown target "${item}" (known: ${TARGET_IDS.join(', ')})`, { exitCode: 2, where });
}

/**
 * Parse `--target item=value`. An empty value (`item=`) deletes a stored target.
 * @param {string} spec @param {{ from?: string }} [options]
 * @returns {{ item: string, value: any, delete: boolean, from: string }}
 */
export function parseTargetSpec(spec, options = {}) {
  const from = options.from === 'person' ? 'person' : 'cli';
  const text = String(spec ?? '').trim();
  const eq = text.indexOf('=');
  if (eq < 1) throw new AutoEditError('invalid-target', `--target expects item=value, not "${spec}"`, { exitCode: 2, where: 'target' });
  const item = text.slice(0, eq).trim();
  if (!TARGET_IDS.includes(item)) throw new AutoEditError('unknown-target', `unknown target "${item}" (known: ${TARGET_IDS.join(', ')})`, { exitCode: 2, where: 'target' });
  const raw = text.slice(eq + 1).trim();
  if (raw === '') return { item, value: null, delete: true, from };
  return { item, value: coerceTarget(item, raw, 'target'), delete: false, from };
}

/**
 * Targets the plan brief sets: `brief.duration`, `brief.ratio`, a loudness in `brief.delivery`, and optional
 * `brief.cutsPerMinute` / `brief.shotLength` / `brief.beatAlignment` / `targets`.
 * @param {any} plan @returns {Record<string, any>}
 */
export function targetsFromPlan(plan) {
  /** @type {Record<string, any>} */
  const out = {};
  if (!isRecord(plan)) return out;
  const brief = isRecord(plan.brief) ? plan.brief : {};
  const put = (/** @type {string} */ item, /** @type {unknown} */ value) => {
    try { out[item] = coerceTarget(item, value, 'plan'); } catch { /* an unreadable plan value is not a target */ }
  };
  if (num(brief.duration) && brief.duration > 0) put('duration.total', brief.duration);
  if (typeof brief.ratio === 'string' && brief.ratio.trim()) put('format.ratio', brief.ratio);
  const loudness = loudnessFromPlan(plan, brief);
  if (loudness !== null) put('sound.loudness', loudness);
  if (isRecord(plan.targets)) for (const item of ['pace.cutsPerMinute', 'pace.shotLength', 'beat.alignment', 'duration.total', 'format.ratio', 'sound.loudness']) if (plan.targets[item] !== undefined) put(item, plan.targets[item]);
  for (const [key, item] of [['cutsPerMinute', 'pace.cutsPerMinute'], ['shotLength', 'pace.shotLength'], ['beatAlignment', 'beat.alignment'], ['loudness', 'sound.loudness']]) if (brief[key] !== undefined) put(item, brief[key]);
  return out;
}

/** @param {any} plan @param {any} brief @returns {number | null} */
function loudnessFromPlan(plan, brief) {
  if (num(brief.loudness) && isLoudness(brief.loudness)) return brief.loudness;
  const text = [brief.delivery, plan?.delivery, brief.loudness].find((v) => typeof v === 'string');
  if (typeof text !== 'string' || !text) return null;
  const m = /(-?\d+(?:\.\d+)?)\s*LUFS/i.exec(text) ?? /(?:loudness|integrated)\s*[:=]?\s*(-?\d+(?:\.\d+)?)/i.exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  return isLoudness(n) ? n : null;
}

/**
 * Normalize the `targets` option and `loudness` option into explicit target changes.
 * @param {unknown} targets @param {unknown} loudness @param {string} [from]
 * @returns {{ item: string, value: any, delete: boolean, from: string }[]}
 */
export function normalizeExplicitTargets(targets, loudness, from = 'cli') {
  const who = from === 'person' ? 'person' : 'cli';
  /** @type {{ item: string, value: any, delete: boolean, from: string }[]} */
  const out = [];
  if (loudness !== undefined && loudness !== null && loudness !== '') {
    const n = Number(loudness);
    if (!Number.isFinite(n) || !isLoudness(n)) throw new AutoEditError('invalid-target', `--loudness expects a number between -70 and -5 LUFS, not ${JSON.stringify(loudness)}`, { exitCode: 2, where: 'loudness' });
    out.push({ item: 'sound.loudness', value: n, delete: false, from: who });
  }
  if (Array.isArray(targets)) {
    for (const entry of targets) {
      if (typeof entry === 'string') out.push(parseTargetSpec(entry, { from: who }));
      else if (isRecord(entry) && typeof entry.item === 'string') {
        out.push({ item: entry.item, value: entry.delete ? null : coerceTarget(entry.item, entry.value, 'target'), delete: Boolean(entry.delete), from: entry.from === 'person' ? 'person' : who });
      } else throw new AutoEditError('invalid-target', `target entries must be "item=value" strings or {item, value}, not ${JSON.stringify(entry)}`, { exitCode: 2, where: 'target' });
    }
  } else if (isRecord(targets)) {
    for (const [item, raw] of Object.entries(targets)) {
      if (raw === null || raw === undefined || raw === '') { out.push({ item, value: null, delete: true, from: who }); continue; }
      if (isRecord(raw) && (raw.delete === true || (raw.value === null && !('p25' in raw)))) { out.push({ item, value: null, delete: true, from: who }); continue; }
      const value = coerceTarget(item, raw, 'target');
      out.push({ item, value, delete: false, from: isRecord(raw) && raw.from === 'person' ? 'person' : who });
    }
  } else if (targets !== undefined && targets !== null) {
    throw new AutoEditError('invalid-target', 'targets must be a list of "item=value" strings or an object', { exitCode: 2, where: 'target' });
  }
  return out;
}

/**
 * Merge targets: plan targets < carried targets < explicit changes. A person target overrides CLI/plan and only a
 * person may replace or delete it. `--loudness` is an explicit `sound.loudness` target from the CLI.
 * @param {unknown} prev carried `review.targets`
 * @param {Record<string, any> | null | undefined} planTargets from {@link targetsFromPlan}
 * @param {{ item: string, value: any, delete: boolean, from: string }[]} explicit
 * @returns {Record<string, { value: any, from: string }>}
 */
export function applyTargets(prev, planTargets, explicit = []) {
  /** @type {Record<string, { value: any, from: string }>} */
  const out = {};
  for (const [item, value] of Object.entries(isRecord(planTargets) ? planTargets : {})) out[item] = { value, from: 'plan' };
  if (isRecord(prev)) {
    for (const [item, entry] of Object.entries(prev)) {
      if (!TARGET_IDS.includes(item) || !isRecord(entry) || !('value' in entry)) continue;
      if (entry.from === 'plan') continue;
      out[item] = { value: entry.value, from: entry.from === 'person' ? 'person' : 'cli' };
    }
  }
  for (const ex of explicit) {
    if (!TARGET_IDS.includes(ex.item)) throw new AutoEditError('unknown-target', `unknown target "${ex.item}" (known: ${TARGET_IDS.join(', ')})`, { exitCode: 2, where: 'target' });
    const cur = out[ex.item];
    if (ex.delete) {
      if (cur?.from === 'person' && ex.from !== 'person') throw new AutoEditError('target-locked', `${ex.item} was set by a person and can only be removed by a person`, { exitCode: 2, where: 'target' });
      delete out[ex.item];
      continue;
    }
    if (cur?.from === 'person' && ex.from !== 'person') continue;
    out[ex.item] = { value: ex.value, from: ex.from === 'person' ? 'person' : 'cli' };
  }
  return out;
}

/* ── waivers and signoff ─────────────────────────────────────────────────── */

/** @param {string} id */
export function isNeverWaivable(id) {
  if (typeof id !== 'string' || !id) return false;
  if (NEVER_WAIVABLE.includes(id)) return true;
  return id.startsWith('tech.') && ['tech.missing-media', 'tech.out-of-range', 'tech.overlap', 'tech.reference-used'].includes(id);
}

/** @param {string} id */
export function isHumanOnly(id) {
  if (typeof id !== 'string' || !id) return false;
  return HUMAN_ONLY_PREFIXES.some((prefix) => id.startsWith(prefix));
}

/** @param {string} id */
export function isNonWaivable(id) {
  return isNeverWaivable(id) || isHumanOnly(id);
}

/** @param {unknown} who */
function isHumanWho(who) {
  if (typeof who !== 'string') return false;
  const w = who.trim().toLowerCase();
  return w === 'human' || w === 'person' || w === 'user' || w.startsWith('person:') || w.startsWith('user:');
}

/**
 * A confirmation written by the host on behalf of a person: `{ via: 'host', by: 'person' | 'human' }` or the strings
 * `'human'` / `'person'`. An agent-written marker never counts.
 * @param {unknown} confirmedBy
 */
export function isHostHuman(confirmedBy) {
  if (confirmedBy === 'human' || confirmedBy === 'person' || confirmedBy === 'user') return true;
  if (!isRecord(confirmedBy)) return false;
  if (confirmedBy.via !== 'host') return false;
  const who = confirmedBy.by ?? confirmedBy.decidedBy ?? confirmedBy.who ?? 'person';
  return isHumanWho(who);
}

/**
 * A signoff the host recorded for a person: `via: 'host'`, a human `by`, and a decision. Agent-written signoffs
 * are never trusted.
 * @param {unknown} signoff
 */
function isHostSignoff(signoff) {
  if (!isRecord(signoff)) return false;
  if (signoff.via !== 'host') return false;
  if (signoff.decision !== 'accept' && signoff.decision !== 'revise') return false;
  return isHumanWho(signoff.by ?? 'person');
}

/**
 * Whether a stored waiver takes effect in a mode (SPEC-027 §5.5-5.6):
 * - never-waivable items never take effect;
 * - a host-confirmed person waiver always takes effect (and is the only way for human-only items);
 * - an agent waiver takes effect only in autopilot, and never for human-only items;
 * - copilot agent waivers are proposals (`confirmedBy: null`) until a person confirms them.
 * @param {any} waiver @param {'copilot' | 'autopilot'} mode
 */
export function waiverEffective(waiver, mode) {
  if (!isRecord(waiver) || typeof waiver.item !== 'string') return false;
  if (isNeverWaivable(waiver.item)) return false;
  if (isHostHuman(waiver.confirmedBy)) return true;
  if (isHumanOnly(waiver.item)) return false;
  const by = waiver.by === 'person' ? 'human' : waiver.by;
  if (by === 'human') return waiver.via === 'host';
  if (by === 'agent') return mode === 'autopilot';
  return false;
}

/**
 * Derive `done` from a review and the project state (pure; SPEC-027 §5.5 order):
 * 1. no review -> `not-reviewed`; 2. no render -> `no-render`; 3. film changed or render older than film.html ->
 * `stale`; 4. a blocking fail without an effective waiver (or a host `revise` signoff on an old film) -> `failing`;
 * 5. copilot without a host `accept` signoff on the current film -> `needs-signoff`;
 * 6. an effective waiver exists -> `done-with-waivers`; else `done`.
 * Agent-written signoff and agent-written done snapshots are ignored: only `signoff.via === 'host'` on the current
 * `filmRev` counts.
 * @param {any} review
 * @param {{ reviewExists?: boolean, renderExists?: boolean, renderMtimeMs?: number | null, filmMtimeMs?: number | null, filmRev?: string | null, mode?: 'copilot' | 'autopilot' }} [project]
 * @returns {{ status: string, blocking: string[], warnings: string[], waived: string[] }}
 */
export function deriveDone(review, project = {}) {
  const p = isRecord(project) ? project : {};
  if (p.reviewExists === false || !isRecord(review)) return { status: 'not-reviewed', blocking: [], warnings: [], waived: [] };
  const mode = p.mode === 'autopilot' || p.mode === 'copilot' ? p.mode : review.mode === 'autopilot' ? 'autopilot' : 'copilot';
  const items = Array.isArray(review.items) ? review.items.filter(isRecord) : [];
  /** @type {string[]} */
  const warnings = [];
  for (const it of items) {
    if (typeof it.id !== 'string') continue;
    if (it.status === 'warn' && it.level !== 'info') warnings.push(it.id);
    else if (it.status === 'fail' && it.blocking !== true) warnings.push(it.id);
  }
  const hasRender = p.renderExists !== undefined ? Boolean(p.renderExists) : Boolean(review.render?.path);
  if (!hasRender) return { status: 'no-render', blocking: [], warnings, waived: [] };
  const filmRev = typeof p.filmRev === 'string' && p.filmRev ? p.filmRev : null;
  const staleByRev = Boolean(filmRev && typeof review.filmRev === 'string' && review.filmRev && filmRev !== review.filmRev);
  const staleByTime = num(p.renderMtimeMs) && num(p.filmMtimeMs) && p.renderMtimeMs < p.filmMtimeMs;
  if (staleByRev || staleByTime) return { status: 'stale', blocking: [], warnings, waived: [] };

  const waivers = Array.isArray(review.waivers) ? review.waivers.filter(isRecord) : [];
  /** @type {Map<string, any>} */
  const waiverByItem = new Map();
  for (const w of waivers) if (typeof w.item === 'string') waiverByItem.set(w.item, w);

  const currentRev = filmRev ?? (typeof review.filmRev === 'string' ? review.filmRev : null);
  const signoff = isRecord(review.signoff) ? review.signoff : null;
  const trustedSignoff = signoff && isHostSignoff(signoff) && Boolean(currentRev) && signoff.filmRev === currentRev ? signoff : null;

  /** @type {string[]} */
  const blocking = [];
  /** @type {string[]} */
  const waived = [];
  for (const it of items) {
    if (it.status !== 'fail' || it.blocking !== true || typeof it.id !== 'string') continue;
    if (it.id === 'signoff.revise') continue; // handled from the signoff below so a stale item cannot linger
    const w = waiverByItem.get(it.id);
    if (w && waiverEffective(w, mode)) { waived.push(it.id); continue; }
    blocking.push(it.id);
  }
  if (trustedSignoff && trustedSignoff.decision === 'revise') {
    const w = waiverByItem.get('signoff.revise');
    if (w && waiverEffective(w, mode)) waived.push('signoff.revise');
    else blocking.push('signoff.revise');
  }
  if (blocking.length) return { status: 'failing', blocking, warnings, waived };
  const accepted = Boolean(trustedSignoff && trustedSignoff.decision === 'accept');
  if (mode === 'copilot' && !accepted) return { status: 'needs-signoff', blocking: [], warnings, waived };
  return { status: waived.length ? 'done-with-waivers' : 'done', blocking: [], warnings, waived };
}

/* ── review file and disk state ──────────────────────────────────────────── */

/** @param {string} root */
export function reviewPath(root) {
  return join(resolve(String(root ?? '.')), ...REVIEW_FILE.split('/'));
}

/**
 * Read `.film/review.json`. Missing -> null. Unreadable or not JSON -> `review-unreadable` / `review-corrupt`
 * (exit 1), so callers never mistake a damaged review for "not reviewed".
 * @param {string} root @returns {any}
 */
export function readReview(root) {
  const file = reviewPath(root);
  if (!existsSync(file)) return null;
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (e) {
    throw new AutoEditError('review-unreadable', `.film/review.json could not be read: ${msg(e)}`, { exitCode: 1, where: REVIEW_FILE });
  }
  let value;
  try { value = JSON.parse(text); } catch (e) {
    throw new AutoEditError('review-corrupt', `.film/review.json is not valid JSON: ${msg(e)}`, { exitCode: 1, where: REVIEW_FILE });
  }
  if (!isRecord(value)) throw new AutoEditError('review-corrupt', '.film/review.json does not hold a review object', { exitCode: 1, where: REVIEW_FILE });
  return value;
}

/** @param {string} root @param {any} plan @returns {string | null} */
export function filmRevisionOf(root, plan) {
  try { return planFilmRevision(root, plan); } catch { return null; }
}

/**
 * The project mode recorded in `.film/settings.json` (with `OPENFILM_AUTONOMY` able to downgrade to copilot).
 * An unreadable or missing settings file means copilot.
 * @param {string} root @param {{ env?: Record<string, string | undefined> }} [options]
 * @returns {Promise<'copilot' | 'autopilot'>}
 */
export async function readReviewMode(root, options = {}) {
  try {
    const a = await effectiveAutonomy(root, { env: options.env ?? process.env });
    return a.mode === 'autopilot' ? 'autopilot' : 'copilot';
  } catch { return 'copilot'; }
}

/**
 * The film's render file: `<projectDirName>.mp4`, `.mov` or `.webm` beside film.html, the newest when several exist
 * (the look rule). Never a scan for an arbitrary mp4 in the folder.
 * @param {string} root
 * @returns {{ abs: string, rel: string, mtimeMs: number, size: number } | null}
 */
export function renderFileOf(root) {
  const home = resolve(String(root ?? '.'));
  if (!existsSync(join(home, 'film.html'))) return null;
  const name = basename(home);
  /** @type {{ abs: string, rel: string, mtimeMs: number, size: number, order: number }[]} */
  const found = [];
  RENDER_EXTS.forEach((ext, order) => {
    const abs = join(home, `${name}${ext}`);
    if (!existsSync(abs)) return;
    try {
      const st = statSync(abs);
      if (st.isFile()) found.push({ abs, rel: relPosix(home, abs), mtimeMs: st.mtimeMs, size: st.size, order });
    } catch { /* not a readable file */ }
  });
  found.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.order - b.order));
  if (!found.length) return null;
  const hit = found[0];
  return { abs: hit.abs, rel: hit.rel, mtimeMs: hit.mtimeMs, size: hit.size };
}

/** @param {string} value @returns {number | null} */
function parseFps(value) {
  if (typeof value !== 'string') return null;
  const m = /^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(value.trim());
  if (m) { const a = Number(m[1]), b = Number(m[2]); return a > 0 && b > 0 ? a / b : null; }
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Probe a media file with ffprobe (duration, picture size, frame rate, stream kinds). Throws `ffprobe-missing`
 * (exit 1) when ffprobe cannot be started; other failures come back as `{ error }`.
 * @param {string} file
 * @returns {{ duration: number | null, width: number | null, height: number | null, fps: number | null, hasVideo: boolean, hasAudio: boolean } | { error: string }}
 */
export function probeMedia(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height,r_frame_rate,avg_frame_rate', '-of', 'json', file], { encoding: 'utf8', windowsHide: true });
  if (r.error) {
    if (/** @type {any} */ (r.error).code === 'ENOENT') throw new AutoEditError('ffprobe-missing', 'ffprobe is not installed or not on PATH', { exitCode: 1, where: file });
    return { error: msg(r.error) };
  }
  if (r.status !== 0) {
    const line = String(r.stderr || '').trim().split('\n').filter(Boolean).at(-1);
    return { error: line || `ffprobe exit ${r.status}` };
  }
  /** @type {any} */
  let info;
  try { info = JSON.parse(r.stdout || '{}'); } catch (e) { return { error: `ffprobe returned unreadable JSON: ${msg(e)}` }; }
  const streams = Array.isArray(info.streams) ? info.streams : [];
  const v = streams.find((s) => s?.codec_type === 'video');
  const duration = Number(info.format?.duration);
  const fps = v ? parseFps(v.avg_frame_rate) ?? parseFps(v.r_frame_rate) : null;
  return {
    duration: Number.isFinite(duration) && duration > 0 ? duration : null,
    width: v && Number(v.width) > 0 ? Number(v.width) : null,
    height: v && Number(v.height) > 0 ? Number(v.height) : null,
    fps,
    hasVideo: Boolean(v),
    hasAudio: streams.some((s) => s?.codec_type === 'audio'),
  };
}

/** @param {any} doc @param {any[]} clips */
function clipAbsOf(root, src) {
  if (typeof src !== 'string' || !src) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(src)) return null;
  try { return fileOf(root, 'film.html', src); } catch { return null; }
}

/**
 * Source ranges on the film where a visible picture clip declares a fade (from `clipFade`, fitted to its length).
 * Dark watch findings inside these are expected fades, not defects.
 * @param {any} doc @param {any[]} clips
 */
function fadeIntervals(doc, clips) {
  /** @type {{ from: number, to: number, clip: string }[]} */
  const out = [];
  /** @type {Map<string, any>} */
  const rawById = new Map();
  for (const track of doc?.tracks ?? []) for (const clip of track?.clips ?? []) if (clip && typeof clip.id === 'string') rawById.set(clip.id, clip);
  for (const row of clips ?? []) {
    if (!row || row.kind === 'sound') continue;
    const track = doc?.tracks?.[row.track];
    if (track?.hidden) continue;
    const raw = rawById.get(row.id);
    if (!raw || raw.disabled) continue;
    const fade = clipFade(raw);
    if (!fade) continue;
    const fit = fittedFade(fade, row.length);
    if (!fit) continue;
    const at = num(row.at) ? row.at : 0;
    const length = num(row.length) ? row.length : 0;
    if (fit[0] > 0) out.push({ from: at, to: at + fit[0], clip: row.id });
    if (fit[1] > 0) out.push({ from: at + length - fit[1], to: at + length, clip: row.id });
  }
  return out;
}

/** @param {{from:number,to:number}[]} fades @param {number} from @param {number} to */
function inDeclaredFade(fades, from, to, slack = DARK_FADE_SLACK) {
  return fades.some((f) => from >= f.from - slack - 1e-6 && to <= f.to + slack + 1e-6);
}

/* ── beat evidence ───────────────────────────────────────────────────────── */

/**
 * @typedef {{ beats: number[], bpm: number | null, confidence: 'estimated' | 'hypothesis', ambiguousBpm?: number[] }} BeatEvidence
 */

/**
 * Read beat evidence from an asset manifest entry, a sibling `<file>.beats.json` or the analysis cache.
 * @param {unknown} raw @param {{ bpm?: number | null, confidence?: string, ambiguousBpm?: number[] }} [fallback]
 * @returns {BeatEvidence | null}
 */
function normalizeBeatEvidence(raw, fallback = {}) {
  /** @type {any} */
  let beats = null;
  /** @type {any} */ let bpm = null;
  /** @type {any} */ let confidence = null;
  /** @type {any} */ let ambiguousBpm = null;
  if (Array.isArray(raw)) {
    beats = raw;
    bpm = fallback.bpm ?? null;
    confidence = fallback.confidence ?? null;
    ambiguousBpm = fallback.ambiguousBpm ?? null;
  } else if (isRecord(raw)) {
    const grid = isRecord(raw.beatGrid) ? raw.beatGrid : raw;
    beats = Array.isArray(grid.beats) ? grid.beats : Array.isArray(grid.times) ? grid.times : null;
    bpm = num(grid.bpm) ? grid.bpm : (num(fallback.bpm) ? fallback.bpm : null);
    confidence = grid.confidence ?? fallback.confidence ?? null;
    ambiguousBpm = Array.isArray(grid.ambiguousBpm) ? grid.ambiguousBpm : (fallback.ambiguousBpm ?? null);
  }
  if (!Array.isArray(beats)) return null;
  const clean = beats.filter(num).slice().sort((a, b) => a - b);
  if (!clean.length) return null;
  const c = confidence === 'estimated' || confidence === 'exact' ? 'estimated' : 'hypothesis';
  const amb = Array.isArray(ambiguousBpm) ? [...new Set(ambiguousBpm.filter((b) => num(b) && b > 0))].sort((a, b) => a - b) : [];
  return { beats: clean, bpm: bpm ?? null, confidence: c, ...(amb.length > 1 ? { ambiguousBpm: amb } : {}) };
}

/**
 * Local beat evidence for one music clip: manifest asset (`beatGrid` / `beatMap` / `beats`), sibling
 * `<stem>.beats.json`, or `.film/cache/analysis/<fingerprint>/beats.json`. Reads only; never probes.
 * @param {string} root @param {any} row @param {any[]} assets @returns {Promise<BeatEvidence | null>}
 */
async function localBeatEvidence(root, row, assets) {
  const abs = clipAbsOf(root, row.src);
  if (!abs) return null;
  const asset = assets.find((a) => a && typeof a.path === 'string' && resolve(root, a.path) === abs);
  if (asset) {
    const raw = asset.beatGrid ?? asset.beatMap ?? asset.beats;
    const ev = normalizeBeatEvidence(raw, {
      bpm: asset.bpm ?? null,
      confidence: asset.beatConfidence ?? 'estimated',
      ambiguousBpm: asset.ambiguousBpm ?? (isRecord(asset.beatGrid) ? asset.beatGrid.ambiguousBpm : undefined),
    });
    if (ev) return ev;
  }
  const stem = abs.slice(0, abs.length - extname(abs).length);
  for (const file of [`${stem}.beats.json`, `${abs}.beats.json`]) {
    if (!existsSync(file)) continue;
    try {
      const v = JSON.parse(readFileSync(file, 'utf8'));
      const ev = normalizeBeatEvidence(v, { confidence: isRecord(v) ? v.confidence : undefined, bpm: isRecord(v) ? v.bpm : undefined });
      if (ev) return ev;
    } catch { /* unreadable beat file: no evidence */ }
  }
  let fp = null;
  try { fp = await fingerprint(abs); } catch { /* no fingerprint */ }
  if (fp) {
    const file = join(root, '.film', 'cache', 'analysis', fp, 'beats.json');
    if (existsSync(file)) {
      try {
        const v = JSON.parse(readFileSync(file, 'utf8'));
        const ev = normalizeBeatEvidence(v, { confidence: isRecord(v) ? v.confidence : undefined, bpm: isRecord(v) ? v.bpm : undefined });
        if (ev) return ev;
      } catch { /* unreadable cache entry: no evidence */ }
    }
  }
  return null;
}

/**
 * Probe beat evidence for a music clip with the breakdown host: `beatGrid` (and `tempo` for octave ambiguity).
 * Probes write the analysis cache like `openfilm breakdown probe`. Null when no beat grid is available.
 * @param {string} root @param {string} rel @returns {Promise<BeatEvidence | null>}
 */
async function defaultProbeBeats(root, rel) {
  /** @type {any} */
  let host = null;
  try {
    host = await createBreakdownHost({ project: root });
    const file = await host.lookup(rel);
    const source = await host.sourceOf(file);
    const res = await withAnalysisLock(root, () => host.probe('beatGrid', { source, level: 'S' }));
    /** @type {any} */
    const rec = (res.records ?? []).find((/** @type {any} */ r) => r?.cap === 'beatGrid');
    if (!rec || !isRecord(rec.m) || !Array.isArray(rec.m.beats) || !rec.m.beats.length) return null;
    if (rec.confidence === 'unsupported' || rec.confidence === 'unverified') return null;
    /** @type {number[] | null} */
    let ambiguousBpm = null;
    try {
      const t = await withAnalysisLock(root, () => host.probe('tempo', { source, level: 'S' }));
      /** @type {any} */
      const trec = (t.records ?? []).find((/** @type {any} */ r) => r?.cap === 'tempo');
      const tm = trec?.m;
      const ambiguous = tm && (tm.ambiguous === true || (Array.isArray(trec.warnings) && trec.warnings.includes('tempo-ambiguous')));
      if (ambiguous) {
        const cands = Array.isArray(tm.candidates) ? tm.candidates.map((/** @type {any} */ c) => Number(c?.bpm)).filter((n) => Number.isFinite(n) && n > 0) : [];
        if (cands.length > 1) ambiguousBpm = [...new Set(cands)].sort((a, b) => a - b).slice(0, 3);
        else if (num(rec.m.bpm)) ambiguousBpm = [rec.m.bpm, rec.m.bpm * 2];
      }
    } catch { /* tempo is optional for reporting both octaves */ }
    return {
      beats: rec.m.beats,
      bpm: num(rec.m.bpm) ? rec.m.bpm : null,
      confidence: rec.confidence === 'hypothesis' ? 'hypothesis' : 'estimated',
      ...(ambiguousBpm && ambiguousBpm.length > 1 ? { ambiguousBpm } : {}),
    };
  } finally {
    try { await host?.close?.(); } catch { /* nothing to close */ }
  }
}

/**
 * Probe a reference video's cuts with the breakdown host (`shots`, always consumed as estimated).
 * @param {string} root @param {string} rel
 */
async function defaultProbeShots(root, rel) {
  /** @type {any} */
  let host = null;
  try {
    host = await createBreakdownHost({ project: root });
    const file = await host.lookup(rel);
    const source = await host.sourceOf(file);
    const res = await withAnalysisLock(root, () => host.probe('shots', { source, level: 'S' }));
    /** @type {any} */
    const rec = (res.records ?? []).find((/** @type {any} */ r) => r?.cap === 'shots');
    if (!rec) return { unavailable: 'shots-probe-returned-no-record' };
    if (rec.confidence === 'unsupported' || rec.confidence === 'unverified') return { unavailable: `shots-${rec.confidence}` };
    const duration = num(source.duration) ? source.duration : num(file.duration) ? file.duration : null;
    return { shots: rec.m, duration };
  } finally {
    try { await host?.close?.(); } catch { /* nothing to close */ }
  }
}

/* ── reference ───────────────────────────────────────────────────────────── */

/** @param {string} root @param {string} spec @returns {Promise<string>} */
async function explicitRefPath(root, spec) {
  const slashed = spec.replace(/\\/g, '/');
  if (isAbsolute(spec) || /^[A-Za-z]:/.test(spec) || slashed.startsWith('//')) {
    const abs = resolve(spec);
    const rel = relative(root, abs);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new AutoEditError('path-denied', `--ref ${spec}: outside the project`, { exitCode: 2, where: 'ref' });
    return safeProjectPath(root, rel.split(sep).join('/'), { allowMissing: true });
  }
  return safeProjectPath(root, slashed, { allowMissing: true });
}

/**
 * Reference film.html: cuts come from the same primary-picture-track rule as ours and are exact.
 * @param {string} home @param {string} rel @param {string | null} assetId @param {any[]} assets
 */
async function filmRefProbe(home, rel, assetId, assets) {
  let text;
  try { text = readFileSync(join(home, rel), 'utf8'); } catch (e) {
    throw new AutoEditError('ref-unreadable', `${rel} could not be read: ${msg(e)}`, { exitCode: 1, where: 'ref' });
  }
  let parsed;
  try { parsed = readFilmFile(text); } catch (e) {
    throw new AutoEditError('ref-unreadable', `${rel} could not be parsed: ${msg(e)}`, { exitCode: 1, where: 'ref' });
  }
  if (!parsed.doc || !Array.isArray(parsed.doc.tracks) || parsed.problems?.length) {
    throw new AutoEditError('ref-unreadable', `${rel} is not a valid film: ${parsed.problems?.[0] ?? 'no tracks'}`, { exitCode: 1, where: 'ref' });
  }
  const found = await lookWarnings({ project: home, film: rel, doc: parsed.doc, layout: parsed.layout, assets });
  const duration = num(found.duration) ? found.duration : 0;
  const { cuts } = cutsOfDoc(parsed.doc, { clips: found.clips, duration });
  return {
    kind: 'film', ...(assetId ? { asset: assetId } : {}), path: rel,
    cutsFrom: 'film.html', confidence: 'exact', duration, cuts,
  };
}

/**
 * Reference video: cuts from the `shots` probe, flash transitions dropped and always consumed as estimated.
 * Null when the probe is unavailable (unsupported/unverified/no record).
 * @param {string} home @param {string} rel @param {string | null} assetId @param {(root: string, rel: string, opts?: any) => Promise<any>} probeShots
 */
async function videoRefProbe(home, rel, assetId, probeShots) {
  const out = await probeShots(home, rel, { asset: assetId });
  if (!out || out.unavailable) return null;
  const dur = num(out.duration) ? out.duration : num(out.durationSec) ? out.durationSec : null;
  const shotsInput = out.shots ?? out.cuts ?? out;
  const rc = referenceCutsFromShots(shotsInput, dur);
  return {
    kind: 'video', ...(assetId ? { asset: assetId } : {}), path: rel,
    cutsFrom: 'probe:shots', confidence: 'estimated', duration: dur, cuts: rc.cuts,
  };
}

/**
 * Resolve the reference: explicit `--ref` (asset id, project path, or another film.html) or implicit (plan
 * `reference.path`, else the unique manifest asset with role `reference`). Explicit bad paths throw
 * `path-denied`/`ref-missing`/`ref-unsupported` (exit 2) or `ref-unreadable`/`ref-failed` (exit 1); an implicit
 * reference that is absent or unusable only makes reference items skip.
 * @param {string} home
 * @param {{ ref?: string | null, plan?: any, assets?: any[], noProbe?: boolean, probeShots?: any }} options
 * @returns {Promise<{ ref: any | null, reason: string | null }>}
 */
async function resolveRef(home, { ref, plan, assets = [], noProbe = false, probeShots }) {
  const explicit = ref !== undefined && ref !== null && ref !== '';
  if (explicit) {
    if (typeof ref !== 'string') throw new AutoEditError('invalid-arguments', '--ref expects an asset id or a path', { exitCode: 2, where: 'ref' });
    const spec = ref.trim();
    if (!spec) throw new AutoEditError('invalid-arguments', '--ref expects an asset id or a path', { exitCode: 2, where: 'ref' });
    const asset = assets.find((a) => a && a.id === spec);
    let rel; let assetId = null;
    if (asset) {
      assetId = typeof asset.id === 'string' ? asset.id : null;
      let abs;
      try { abs = await safeProjectPath(home, normalizeRel(String(asset.path ?? '')), { allowMissing: true }); } catch (e) {
        if (e instanceof AutoEditError && e.code === 'path-denied') throw e;
        throw new AutoEditError('ref-missing', `--ref ${spec}: the asset has no usable path`, { exitCode: 2, where: 'ref' });
      }
      if (!existsSync(abs)) throw new AutoEditError('ref-missing', `--ref ${spec}: ${asset.path} does not exist`, { exitCode: 2, where: 'ref' });
      rel = relPosix(home, abs);
    } else {
      let abs;
      try { abs = await explicitRefPath(home, spec); } catch (e) {
        if (e instanceof AutoEditError) throw e;
        throw new AutoEditError('path-denied', `--ref ${spec}: not a usable project path`, { exitCode: 2, where: 'ref' });
      }
      if (!existsSync(abs)) throw new AutoEditError('ref-missing', `--ref ${spec}: not an asset id and no such file in the project`, { exitCode: 2, where: 'ref' });
      rel = relPosix(home, abs);
    }
    const ext = extname(rel).toLowerCase();
    if (ext === '.html' || ext === '.htm') {
      try { return { ref: await filmRefProbe(home, rel, assetId, assets), reason: null }; } catch (e) {
        if (e instanceof AutoEditError) throw e;
        throw new AutoEditError('ref-unreadable', `--ref ${spec}: ${msg(e)}`, { exitCode: 1, where: 'ref' });
      }
    }
    if (VIDEO_EXTS.has(ext)) {
      if (noProbe) return { ref: null, reason: 'no-probe' };
      try {
        const r = await videoRefProbe(home, rel, assetId, probeShots);
        return r ? { ref: r, reason: null } : { ref: null, reason: 'reference-unavailable' };
      } catch (e) {
        if (e instanceof AutoEditError) throw e;
        throw new AutoEditError('ref-failed', `--ref ${spec}: probing failed: ${msg(e)}`, { exitCode: 1, where: 'ref' });
      }
    }
    throw new AutoEditError('ref-unsupported', `--ref ${spec}: a reference must be a film.html or a video (${[...VIDEO_EXTS].join(', ')})`, { exitCode: 2, where: 'ref' });
  }
  let rel = null; let assetId = null;
  const refPath = isRecord(plan?.reference) && typeof plan.reference.path === 'string' ? plan.reference.path.trim() : '';
  if (refPath) rel = normalizeRel(refPath);
  else {
    const refs = assets.filter((a) => a && a.role === 'reference' && typeof a.path === 'string' && a.path.trim());
    if (refs.length === 1) { rel = normalizeRel(refs[0].path); assetId = typeof refs[0].id === 'string' ? refs[0].id : null; }
    else if (refs.length > 1) return { ref: null, reason: 'ambiguous-reference-assets' };
  }
  if (!rel) return { ref: null, reason: 'no-reference' };
  let abs;
  try { abs = await safeProjectPath(home, rel, { allowMissing: true }); } catch { return { ref: null, reason: `reference-outside-project: ${rel}` }; }
  if (!existsSync(abs)) return { ref: null, reason: `reference-missing: ${rel}` };
  const ext = extname(rel).toLowerCase();
  if (ext === '.html' || ext === '.htm') {
    try { return { ref: await filmRefProbe(home, rel, assetId, assets), reason: null }; } catch (e) { return { ref: null, reason: `reference-unreadable: ${msg(e)}` }; }
  }
  if (VIDEO_EXTS.has(ext)) {
    if (noProbe) return { ref: null, reason: 'no-probe' };
    try {
      const r = await videoRefProbe(home, rel, assetId, probeShots);
      return r ? { ref: r, reason: null } : { ref: null, reason: 'reference-unavailable' };
    } catch (e) { return { ref: null, reason: `reference-failed: ${msg(e)}` }; }
  }
  return { ref: null, reason: `reference-unsupported: ${rel}` };
}

/** The persisted ref descriptor (cuts stay in memory). @param {any} ref */
function refDescriptor(ref) {
  if (!isRecord(ref)) return null;
  /** @type {Record<string, any>} */
  const out = { kind: ref.kind, ...(ref.asset ? { asset: ref.asset } : {}), path: ref.path, cutsFrom: ref.cutsFrom, confidence: ref.confidence };
  if (num(ref.duration)) out.duration = rnd(ref.duration, 3);
  return out;
}

/* ── item builders ───────────────────────────────────────────────────────── */

const TECH_FAIL = new Set(['overlap', 'out-of-range', 'missing-media', 'reference-used', 'source-audio-dropped']);
/** @type {Record<string, string>} */
const TECH_NEXT = {
  overlap: 'move one of the overlapping clips so they do not share timeline time',
  'out-of-range': 'trim the clip range to fit the source file',
  'missing-media': 'restore the missing file or remove the clip',
  'reference-used': 'promote the reference to usable footage or remove it from the timeline',
  'source-audio-dropped': 'add an <audio> clip for the source or accept the silence',
  'music-not-analyzed': 'run openfilm breakdown probe beatGrid on the music file',
  'synthetic-disclosure': 'keep the disclosure in the film or captions',
};

/**
 * `tech.<code>` items from lookWarnings: overlap, out-of-range, missing-media, reference-used and
 * source-audio-dropped fail and block; music-not-analyzed and other warnings warn; synthetic-disclosure is info.
 * @param {any[]} warnings
 */
function techItems(warnings) {
  /** @type {Map<string, any[]>} */
  const groups = new Map();
  for (const w of Array.isArray(warnings) ? warnings : []) {
    if (!isRecord(w) || typeof w.code !== 'string' || !w.code) continue;
    const list = groups.get(w.code) ?? [];
    list.push(w);
    groups.set(w.code, list);
  }
  /** @type {any[]} */
  const items = [];
  for (const [code, list] of groups) {
    const failing = TECH_FAIL.has(code);
    const info = code === 'synthetic-disclosure';
    const first = list[0];
    const base = first.message ?? code;
    items.push(itemOf({
      id: `tech.${code}`,
      status: failing ? 'fail' : 'warn',
      ...(failing ? { blocking: true } : {}),
      ...(info ? { level: 'info' } : {}),
      confidence: 'exact',
      value: list.length,
      target: 0,
      tolerance: 0,
      reason: list.length > 1 ? `${base} (+${list.length - 1} more)` : base,
      next: TECH_NEXT[code],
      details: list.map((w) => ({ ...(w.clip !== undefined ? { clip: w.clip } : {}), ...(w.asset !== undefined ? { asset: w.asset } : {}), ...(num(w.t) ? { t: w.t } : {}), message: w.message ?? code })),
    }));
  }
  return items;
}

/**
 * `render.exists`, `render.fresh`, `render.duration` (±1 frame against film.html) and `render.watch`
 * (flash/jump fail; still and undeclared dark warn; dark inside a declared fade interval passes).
 * @param {{ root: string, renderInfo: any, probeInfo: any, probeError: string | null, noProbe: boolean, filmMtimeMs: number | null, assetsMtimeMs: number | null, filmDuration: number, fps: number, watchRender: (file: string, opts: any) => Promise<any[]>, fades: {from:number,to:number,clip:string}[] }} args
 */
async function renderItems(args) {
  const { root, renderInfo, probeInfo, probeError, noProbe, filmMtimeMs, assetsMtimeMs, filmDuration, fps, watchRender, fades } = args;
  /** @type {any[]} */
  const items = [];
  const exists = Boolean(renderInfo);
  if (!exists) {
    items.push(itemOf({
      id: 'render.exists', status: 'fail', blocking: true, confidence: 'exact', value: false, target: true, tolerance: 0,
      reason: `no render file found (${basename(root)}.mp4/.mov/.webm beside film.html)`, next: 'run openfilm render',
    }));
  } else {
    items.push(itemOf({
      id: 'render.exists', status: 'pass', confidence: 'exact', value: true, target: true, tolerance: 0,
      reason: `render is ${renderInfo.rel}`,
    }));
  }

  if (!exists) {
    items.push(skipItem('render.fresh', 'no render file'));
  } else {
    const base = Math.max(filmMtimeMs ?? 0, assetsMtimeMs ?? 0);
    const fresh = renderInfo.mtimeMs >= base;
    items.push(itemOf({
      id: 'render.fresh', status: fresh ? 'pass' : 'fail', ...(fresh ? {} : { blocking: true }), confidence: 'exact',
      value: {
        renderMtime: new Date(renderInfo.mtimeMs).toISOString(),
        filmMtime: num(filmMtimeMs) ? new Date(/** @type {number} */ (filmMtimeMs)).toISOString() : null,
        assetsMtime: num(assetsMtimeMs) ? new Date(/** @type {number} */ (assetsMtimeMs)).toISOString() : null,
      },
      target: 'render newer than film.html and assets.json', tolerance: 0,
      reason: fresh ? 'render is newer than film.html and assets.json' : 'render is older than film.html or assets.json',
      next: fresh ? undefined : 'run openfilm render again',
    }));
  }

  if (!exists) items.push(skipItem('render.duration', 'no render file'));
  else if (noProbe) items.push(skipItem('render.duration', 'no-probe'));
  else if (probeError) items.push(skipItem('render.duration', `probe-failed: ${probeError}`));
  else if (!probeInfo || !num(probeInfo.duration)) items.push(skipItem('render.duration', 'render duration could not be measured'));
  else if (!(filmDuration > 0)) items.push(skipItem('render.duration', 'film duration is unknown'));
  else {
    const rate = fps > 0 ? fps : 30;
    const tol = round(1 / rate);
    const diff = Math.abs(probeInfo.duration - filmDuration);
    const ok = diff <= tol + 1e-6;
    items.push(itemOf({
      id: 'render.duration', status: ok ? 'pass' : 'fail', ...(ok ? {} : { blocking: true }), confidence: 'exact',
      value: rnd(probeInfo.duration, 3), target: rnd(filmDuration, 3), tolerance: tol,
      reason: ok
        ? `render is ${rnd(probeInfo.duration, 3)} s, film is ${rnd(filmDuration, 3)} s (within one frame ±${tol} s)`
        : `render is ${rnd(probeInfo.duration, 3)} s, film is ${rnd(filmDuration, 3)} s (${rnd(diff, 3)} s off; ±${tol} s = one frame)`,
      next: ok ? undefined : 'run openfilm render again so the render matches film.html',
    }));
  }

  if (!exists) {
    items.push(skipItem('render.watch', 'no render file'));
  } else if (noProbe) {
    items.push(skipItem('render.watch', 'no-probe'));
  } else if (probeError) {
    items.push(skipItem('render.watch', `probe-failed: ${probeError}`));
  } else if (probeInfo && probeInfo.hasVideo === false) {
    items.push(skipItem('render.watch', 'render has no video stream'));
  } else {
    /** @type {any[] | null} */
    let findings = null;
    try {
      findings = await watchRender(renderInfo.abs, { fps: fps > 0 ? fps : 30, ...(num(probeInfo?.duration) && probeInfo.duration > 0 ? { length: probeInfo.duration } : {}) });
    } catch (e) {
      items.push(skipItem('render.watch', `watch-failed: ${msg(e)}`));
    }
    if (findings !== null) {
      /** @type {any[]} */ const bad = [];
      /** @type {any[]} */ const warns = [];
      /** @type {any[]} */ const accepted = [];
      for (const f of Array.isArray(findings) ? findings : []) {
        if (!isRecord(f) || !num(f.from)) continue;
        const from = f.from; const to = num(f.to) ? f.to : f.from;
        if (f.kind === 'dark' && inDeclaredFade(fades, from, to)) { accepted.push(f); continue; }
        if (f.kind === 'flash' || f.kind === 'jump') bad.push(f);
        else warns.push(f);
      }
      /** @param {any} f */
      const brief = (f) => ({ kind: f.kind, from: rnd(f.from, 2), to: rnd(num(f.to) ? f.to : f.from, 2), ...(typeof f.detail === 'string' && f.detail ? { detail: f.detail } : {}) });
      const value = {
        flash: bad.filter((f) => f.kind === 'flash').map(brief),
        jump: bad.filter((f) => f.kind === 'jump').map(brief),
        dark: warns.filter((f) => f.kind === 'dark').map(brief),
        still: warns.filter((f) => f.kind === 'still').map(brief),
        acceptedDark: accepted.map(brief),
      };
      if (bad.length) {
        items.push(itemOf({
          id: 'render.watch', status: 'fail', blocking: true, confidence: 'exact', value,
          target: { flash: 0, jump: 0 }, tolerance: 0,
          reason: `render has ${bad.length} flash/jump finding(s): ${bad.slice(0, 3).map((f) => `${f.kind} at ${rnd(f.from, 2)}-${rnd(num(f.to) ? f.to : f.from, 2)} s`).join('; ')}`,
          next: 'fix the flash or jump in film.html and render again',
        }));
      } else if (warns.length) {
        items.push(itemOf({
          id: 'render.watch', status: 'warn', confidence: 'exact', value,
          target: { flash: 0, jump: 0 }, tolerance: 0,
          reason: `render has ${warns.length} dark/still finding(s): ${warns.slice(0, 3).map((f) => `${f.kind} at ${rnd(f.from, 2)}-${rnd(num(f.to) ? f.to : f.from, 2)} s`).join('; ')}`,
          next: 'check the dark or still stretch; declare a fade or keep it intentionally',
        }));
      } else {
        items.push(itemOf({
          id: 'render.watch', status: 'pass', confidence: 'exact', value, target: { flash: 0, jump: 0 }, tolerance: 0,
          reason: accepted.length ? `render watched: ${accepted.length} dark stretch(es) inside declared fades` : 'render watched: no flash, jump, dark or still finding',
        }));
      }
    }
  }
  return items;
}

/** @param {string} a @param {string} b */
function confidenceRank(c) {
  if (c === 'exact') return 3;
  if (c === 'estimated' || c === 'hypothesis' || c === 'partial') return 2;
  return 0;
}

/**
 * Confidence ceiling (SPEC-027 §5.3 #1): both sides exact may fail; a weaker side caps the item at warn; an
 * unsupported/unverified side skips. Returns whether failing is allowed for a comparison of `a` and `b`.
 * @param {string} a @param {string} b @returns {'fail' | 'warn' | 'skip'}
 */
function combinedLevel(a, b) {
  if (confidenceRank(a) === 0 || confidenceRank(b) === 0) return 'skip';
  return confidenceRank(a) === 3 && confidenceRank(b) === 3 ? 'fail' : 'warn';
}

/** @param {string} a @param {string} b @returns {string} */
function combinedConfidence(a, b) {
  if (confidenceRank(a) === 0) return a;
  if (confidenceRank(b) === 0) return b;
  if (confidenceRank(a) === 3 && confidenceRank(b) === 3) return 'exact';
  if (confidenceRank(a) < confidenceRank(b)) return a;
  if (confidenceRank(b) < confidenceRank(a)) return b;
  return a === 'hypothesis' || b === 'hypothesis' ? 'hypothesis' : 'estimated';
}

/**
 * `duration.total` (±max(0.5 s, 2%)), `format.ratio` (exact) and `sound.loudness` (target ±0.5 LU, true peak ≤ -1).
 * @param {{ look: any, doc: any, targets: Record<string, {value: any, from: string}>, renderInfo: any, probeInfo: any, probeError: string | null, noProbe: boolean, measure: (file: string) => Promise<any> }} args
 */
async function targetItems(args) {
  const { look, doc, targets, renderInfo, probeInfo, probeError, noProbe, measure } = args;
  /** @type {any[]} */
  const items = [];

  const duration = num(look.duration) ? look.duration : 0;
  const durEntry = targets['duration.total'];
  if (!durEntry) items.push(skipItem('duration.total', 'no duration target (set brief.duration or --target duration.total=<seconds>)'));
  else {
    const target = Number(durEntry.value);
    const tol = round(Math.max(0.5, 0.02 * target));
    const diff = duration - target;
    const ok = Math.abs(diff) <= tol + 1e-9;
    items.push(itemOf({
      id: 'duration.total', status: ok ? 'pass' : 'fail', ...(ok ? {} : { blocking: true }), confidence: 'exact', targetFrom: durEntry.from,
      value: rnd(duration, 3), target, tolerance: tol,
      reason: ok ? `duration ${rnd(duration, 3)} s is within ±${tol} s of ${target} s` : `duration ${rnd(duration, 3)} s is ${rnd(Math.abs(diff), 2)} s ${diff > 0 ? 'over' : 'under'} ${target} s (±${tol} s)`,
      next: ok ? undefined : diff > 0 ? 'trim or retime clips toward the target duration' : 'add or extend clips toward the target duration',
    }));
  }

  const ratioEntry = targets['format.ratio'];
  const stage = isRecord(doc.stage) && num(doc.stage.w) && num(doc.stage.h) ? doc.stage : { w: 1920, h: 1080 };
  const actual = stage.w / stage.h;
  if (!ratioEntry) items.push(skipItem('format.ratio', 'no aspect ratio target (set brief.ratio or --target format.ratio=<w:h>)'));
  else {
    const targetRatio = parseRatio(ratioEntry.value);
    if (targetRatio === null) items.push(skipItem('format.ratio', `target ${JSON.stringify(ratioEntry.value)} is not a readable ratio`));
    else {
      const ok = Math.abs(actual - targetRatio) / targetRatio <= 1e-6;
      items.push(itemOf({
        id: 'format.ratio', status: ok ? 'pass' : 'fail', ...(ok ? {} : { blocking: true }), confidence: 'exact', targetFrom: ratioEntry.from,
        value: { width: stage.w, height: stage.h, ratio: rnd(actual, 6) }, target: ratioEntry.value, tolerance: 0,
        reason: ok ? `stage ${stage.w}x${stage.h} matches ${ratioEntry.value}` : `stage ${stage.w}x${stage.h} (${rnd(actual, 4)}) does not match ${ratioEntry.value} (${rnd(targetRatio, 4)})`,
        next: ok ? undefined : `set the film stage (meta viewport width/height) to the ${ratioEntry.value} ratio`,
      }));
    }
  }

  const lEntry = targets['sound.loudness'];
  const target = lEntry ? Number(lEntry.value) : DEFAULT_LOUDNESS;
  const targetFrom = lEntry ? lEntry.from : 'default';
  if (!renderInfo) items.push(skipItem('sound.loudness', 'no render file', { targetFrom }));
  else if (noProbe) items.push(skipItem('sound.loudness', 'no-probe', { targetFrom }));
  else if (probeError) items.push(skipItem('sound.loudness', `probe-failed: ${probeError}`, { targetFrom }));
  else if (probeInfo && probeInfo.hasAudio === false) items.push(skipItem('sound.loudness', 'render has no audio stream', { targetFrom }));
  else {
    /** @type {any} */ let loud = null;
    /** @type {string | null} */ let err = null;
    try { loud = await measure(renderInfo.abs); } catch (e) { err = msg(e); }
    if (err || !isRecord(loud)) items.push(skipItem('sound.loudness', `loudness-failed: ${err ?? 'no measurement'}`, { targetFrom }));
    else {
      const lufs = num(loud.lufs) ? loud.lufs : null;
      const peak = num(loud.peak) ? loud.peak : null;
      const silent = lufs === null;
      const ok = !silent && Math.abs(/** @type {number} */ (lufs) - target) <= LOUDNESS_SLACK + 1e-9 && peak !== null && peak <= TRUE_PEAK + 1e-9;
      const parts = [
        silent ? 'render is silent' : `${rnd(/** @type {number} */ (lufs), 2)} LUFS (target ${target} ±${LOUDNESS_SLACK} LU)`,
        peak === null ? 'true peak not measured' : `true peak ${rnd(peak, 2)} dBTP (max ${TRUE_PEAK})`,
      ];
      items.push(itemOf({
        id: 'sound.loudness', status: ok ? 'pass' : 'fail', ...(ok ? {} : { blocking: true }), confidence: 'exact', targetFrom,
        value: { lufs: lufs === null ? null : rnd(lufs, 2), peak: peak === null ? null : rnd(peak, 2), silent },
        target: { lufs: target, peak: TRUE_PEAK }, tolerance: { lufs: LOUDNESS_SLACK, peak: 0 },
        reason: parts.join('; '), next: ok ? undefined : `run openfilm render --loudness=${target}`,
      }));
    }
  }
  return items;
}

/** @param {any} value @returns {{ p25?: number, p50?: number, p75?: number } | null} */
function shotTargetOf(value) {
  if (num(value)) return value > 0 ? { p50: value } : null;
  if (Array.isArray(value) && value.length === 3 && value.every((v) => num(v) && v > 0)) return { p25: value[0], p50: value[1], p75: value[2] };
  if (isRecord(value)) {
    /** @type {{ p25?: number, p50?: number, p75?: number }} */
    const out = {};
    for (const k of /** @type {const} */ (['p25', 'p50', 'p75'])) if (num(value[k]) && value[k] > 0) out[k] = value[k];
    return out.p25 !== undefined || out.p50 !== undefined || out.p75 !== undefined ? out : null;
  }
  return null;
}

/**
 * `pace.cutsPerMinute`, `pace.shotLength` and `pace.curve`. Ours is exact; a reference film is exact, a reference
 * video estimated (warn at most). `pace.*` fails only when the comparison is exact and the target is from a person,
 * the plan, the CLI or an exact reference; it blocks only when the target is from a person or the plan.
 * @param {{ look: any, doc: any, ref: any, refReason: string | null, targets: Record<string, {value: any, from: string}> }} args
 */
function paceItems(args) {
  const { look, doc, ref, refReason, targets } = args;
  /** @type {any[]} */
  const items = [];
  const clips = Array.isArray(look.clips) ? look.clips : [];
  const ourDuration = num(look.duration) ? look.duration : 0;
  const hasPicture = clips.some((c) => c && c.kind !== 'sound');
  if (!(ourDuration > 0) || !hasPicture) {
    items.push(skipItem('pace.cutsPerMinute', 'film has no timed picture clips'));
    items.push(skipItem('pace.shotLength', 'film has no timed picture clips'));
    items.push(skipItem('pace.curve', 'film has no timed picture clips'));
    return items;
  }
  const our = cutsOfDoc(doc, { clips, duration: ourDuration });
  const refCuts = ref && Array.isArray(ref.cuts) ? ref.cuts : null;
  const refDur = ref && num(ref.duration) && ref.duration > 0 ? ref.duration : null;
  const refConf = ref ? (ref.confidence === 'exact' ? 'exact' : 'estimated') : null;
  const refWhy = ref ? `reference unavailable (${refReason ?? 'unusable'})` : refReason ? `reference unavailable (${refReason})` : 'no reference';

  // pace.cutsPerMinute
  const cpmEntry = targets['pace.cutsPerMinute'];
  /** @type {number | null} */ let cpmTarget = null;
  /** @type {string | null} */ let cpmFrom = null;
  let cpmConf = 'exact';
  /** @type {string | null} */ let cpmWhy = null;
  if (cpmEntry) { cpmTarget = Number(cpmEntry.value); cpmFrom = cpmEntry.from; }
  else if (refCuts && refDur && refConf) {
    const rc = cutsPerMinute(refCuts, refDur);
    if (num(rc) && rc > 0) { cpmTarget = rc; cpmFrom = 'reference'; cpmConf = refConf; }
    else cpmWhy = 'reference has no cuts to compare';
  } else cpmWhy = refCuts ? 'reference duration is unknown' : refWhy;
  if (cpmTarget === null || cpmFrom === null) items.push(skipItem('pace.cutsPerMinute', cpmWhy ?? 'no pace target and no reference'));
  else {
    const level = combinedLevel('exact', cpmConf);
    if (level === 'skip') items.push(skipItem('pace.cutsPerMinute', 'confidence too low to compare', { confidence: combinedConfidence('exact', cpmConf), targetFrom: cpmFrom }));
    else {
      const ours = /** @type {number} */ (cutsPerMinute(our.cuts, ourDuration));
      const rel = Math.abs(ours - cpmTarget) / cpmTarget;
      const within = rel <= CUTS_PER_MINUTE_SLACK + 1e-9;
      const blocking = !within && level === 'fail' && (cpmFrom === 'person' || cpmFrom === 'plan');
      const status = within ? 'pass' : level === 'fail' ? 'fail' : 'warn';
      items.push(itemOf({
        id: 'pace.cutsPerMinute', status, ...(blocking ? { blocking: true } : {}), confidence: combinedConfidence('exact', cpmConf), targetFrom: cpmFrom,
        value: rnd(ours, 2), target: rnd(cpmTarget, 2), tolerance: { relative: CUTS_PER_MINUTE_SLACK },
        reason: within
          ? `${rnd(ours, 2)} cuts/min is within ±25% of ${rnd(cpmTarget, 2)} cuts/min (${our.cuts.length} cuts over ${rnd(ourDuration, 2)} s)`
          : `${rnd(ours, 2)} cuts/min is outside ±25% of ${rnd(cpmTarget, 2)} cuts/min (${our.cuts.length} cuts over ${rnd(ourDuration, 2)} s)`,
        next: within ? undefined : 'adjust cut density toward the target pace',
      }));
    }
  }

  // pace.shotLength
  const slEntry = targets['pace.shotLength'];
  const oursQ = shotQuantiles(our.cuts, ourDuration);
  /** @type {{ p25?: number, p50?: number, p75?: number } | null} */ let slTarget = null;
  /** @type {string | null} */ let slFrom = null;
  let slConf = 'exact';
  /** @type {string | null} */ let slWhy = null;
  if (slEntry) { slTarget = shotTargetOf(slEntry.value); slFrom = slEntry.from; if (!slTarget) slWhy = 'shot length target is unreadable'; }
  else if (refCuts && refDur && refConf) {
    const rq = shotQuantiles(refCuts, refDur);
    if ([rq.p25, rq.p50, rq.p75].every((v) => num(v) && v > 0)) { slTarget = { p25: rq.p25, p50: rq.p50, p75: rq.p75 }; slFrom = 'reference'; slConf = refConf; }
    else slWhy = 'reference has no shot quantiles to compare';
  } else slWhy = refCuts ? 'reference duration is unknown' : refWhy;
  if (!slTarget || slFrom === null) items.push(skipItem('pace.shotLength', slWhy ?? 'no shot length target and no reference'));
  else {
    const keys = /** @type {const} */ (['p25', 'p50', 'p75']).filter((k) => num(oursQ[k]) && num(slTarget[k]) && /** @type {number} */ (slTarget[k]) > 0);
    if (!keys.length) items.push(skipItem('pace.shotLength', 'no comparable shot quantiles'));
    else {
      const level = combinedLevel('exact', slConf);
      if (level === 'skip') items.push(skipItem('pace.shotLength', 'confidence too low to compare', { confidence: combinedConfidence('exact', slConf), targetFrom: slFrom }));
      else {
        /** @type {Record<string, number>} */
        const ratios = {};
        let allOk = true;
        for (const k of keys) {
          const ratio = /** @type {number} */ (oursQ[k]) / /** @type {number} */ (slTarget[k]);
          ratios[k] = rnd(ratio, 3);
          if (!(ratio >= SHOT_RATIO_MIN - 1e-9 && ratio <= SHOT_RATIO_MAX + 1e-9)) allOk = false;
        }
        const blocking = !allOk && level === 'fail' && (slFrom === 'person' || slFrom === 'plan');
        const status = allOk ? 'pass' : level === 'fail' ? 'fail' : 'warn';
        /** @param {any} q */
        const fmtQ = (q) => ['p25', 'p50', 'p75'].filter((k) => num(q[k])).map((k) => `${k} ${rnd(q[k], 2)} s`).join(', ');
        items.push(itemOf({
          id: 'pace.shotLength', status, ...(blocking ? { blocking: true } : {}), confidence: combinedConfidence('exact', slConf), targetFrom: slFrom,
          value: { p25: num(oursQ.p25) ? rnd(/** @type {number} */ (oursQ.p25), 3) : null, p50: num(oursQ.p50) ? rnd(/** @type {number} */ (oursQ.p50), 3) : null, p75: num(oursQ.p75) ? rnd(/** @type {number} */ (oursQ.p75), 3) : null, ratios },
          target: { ...(num(slTarget.p25) ? { p25: rnd(/** @type {number} */ (slTarget.p25), 3) } : {}), ...(num(slTarget.p50) ? { p50: rnd(/** @type {number} */ (slTarget.p50), 3) } : {}), ...(num(slTarget.p75) ? { p75: rnd(/** @type {number} */ (slTarget.p75), 3) } : {}) },
          tolerance: { min: SHOT_RATIO_MIN, max: SHOT_RATIO_MAX },
          reason: allOk
            ? `shot quantiles (${fmtQ(oursQ)}) stay within ${SHOT_RATIO_MIN}-${SHOT_RATIO_MAX} of the target (${fmtQ(slTarget)})`
            : `shot quantiles (${fmtQ(oursQ)}) fall outside ${SHOT_RATIO_MIN}-${SHOT_RATIO_MAX} of the target (${fmtQ(slTarget)})`,
          next: allOk ? undefined : 'adjust shot lengths toward the target quantiles',
        }));
      }
    }
  }

  // pace.curve
  if (!refCuts || !refDur || !refConf) items.push(skipItem('pace.curve', refCuts ? 'reference duration is unknown' : refWhy));
  else {
    const hi = Math.max(ourDuration, refDur);
    const lo = Math.min(ourDuration, refDur);
    if (!(lo > 0) || hi / lo > 3 + 1e-9) items.push(skipItem('pace.curve', `reference/film duration ratio ${rnd(hi / lo, 2)} exceeds 3:1`));
    else {
      const d = curveDistance(paceCurve(our.cuts, ourDuration), paceCurve(refCuts, refDur));
      const ok = d <= CURVE_LIMIT + 1e-9;
      items.push(itemOf({
        id: 'pace.curve', status: ok ? 'pass' : 'warn', confidence: combinedConfidence('exact', refConf), targetFrom: 'reference',
        value: rnd(d, 4), target: CURVE_LIMIT, tolerance: CURVE_LIMIT,
        reason: ok ? `pace curve distance ${rnd(d, 3)} is within ${CURVE_LIMIT} of the reference` : `pace curve distance ${rnd(d, 3)} exceeds ${CURVE_LIMIT} against the reference`,
        next: ok ? undefined : 'compare the 10-window cut distribution and shift cuts toward the reference rhythm',
      }));
    }
  }
  return items;
}

/**
 * `beat.alignment`: fraction of cuts inside music ranges within ±70 ms of the mapped beat grid, with chance and
 * target baselines. Never fails (warn at most); a hypothesis beat grid stays a warning; an ambiguous tempo reports
 * both octaves.
 * @param {{ root: string, look: any, ourCuts: any[], targets: Record<string, {value: any, from: string}>, assets: any[], noProbe: boolean, probeBeats: (root: string, rel: string, row?: any) => Promise<any> }} args
 */
async function beatItem(args) {
  const { root, look, ourCuts, targets, assets, noProbe, probeBeats } = args;
  const rows = (Array.isArray(look.clips) ? look.clips : []).filter((c) => c && c.kind === 'sound' && num(c.length) && c.length > 0);
  if (!rows.length) return skipItem('beat.alignment', 'no music clips on the timeline');
  /** @type {any[]} */
  const entries = [];
  let noProbeMissed = false;
  let hadLocal = false;
  /** @type {string | null} */
  let probeErr = null;
  for (const row of rows) {
    let ev = await localBeatEvidence(root, row, assets);
    if (ev) hadLocal = true;
    if (!ev && !noProbe) {
      try {
        const probed = await probeBeats(root, row.src, row);
        if (probed && !probed.unavailable) ev = normalizeBeatEvidence(probed, { bpm: num(probed.bpm) ? probed.bpm : null, confidence: probed.confidence, ambiguousBpm: probed.ambiguousBpm });
      } catch (e) { probeErr = msg(e); }
    }
    if (!ev) { if (noProbe) noProbeMissed = true; continue; }
    entries.push({
      at: row.at, length: row.length, from: row.from, to: row.to, speed: row.speed, bpm: ev.bpm, beats: ev.beats,
      confidence: ev.confidence, ...(ev.ambiguousBpm ? { ambiguousBpm: ev.ambiguousBpm } : {}),
    });
  }
  if (!entries.length) {
    const why = noProbe && noProbeMissed ? 'no-probe: no local beat evidence' : probeErr ? `beat-probe-failed: ${probeErr}` : 'no beat evidence for music clips';
    return skipItem('beat.alignment', why);
  }
  const align = beatAlignment(ourCuts, entries);
  if (!(align.counted > 0)) return skipItem('beat.alignment', 'no cuts inside music clip ranges');
  const entry = targets['beat.alignment'];
  const target = entry ? Number(entry.value) : align.target;
  const targetFrom = entry ? entry.from : 'default';
  const confidence = align.confidence === 'hypothesis' ? 'hypothesis' : 'estimated';
  const full = num(align.full) ? align.full : null;
  const half = num(align.half) ? align.half : null;
  const chance = num(align.chance) ? align.chance : null;
  const chanceHalf = num(align.chanceHalf) ? align.chanceHalf : null;
  const ok = full !== null && full >= target - 1e-9;
  /** @type {Record<string, any>} */
  const value = {
    full: full === null ? null : rnd(full, 3), half: half === null ? null : rnd(half, 3),
    chance: chance === null ? null : rnd(chance, 3), chanceHalf: chanceHalf === null ? null : rnd(chanceHalf, 3),
    counted: align.counted, bpm: align.bpm, tolerance: BEAT_TOLERANCE,
  };
  if (Array.isArray(align.octaves) && align.octaves.length > 1) {
    value.octaves = align.octaves.map((o) => ({
      bpm: rnd(o.bpm, 2), full: o.full === null ? null : rnd(o.full, 3), half: o.half === null ? null : rnd(o.half, 3),
      chance: o.chance === null ? null : rnd(o.chance, 3), target: rnd(o.target, 3),
    }));
  }
  /** @param {number | null} v */
  const rate = (v) => (v === null ? 'n/a' : pct(v));
  const base = `full-beat alignment ${rate(full)} vs target ${pct(target)} across ${align.counted} cuts inside music (chance ${rate(chance)}; half-beat ${rate(half)})`;
  const oct = value.octaves ? `; ambiguous tempo, octaves: ${value.octaves.map((/** @type {any} */ o) => `${rnd(o.bpm, 1)} BPM full ${rate(o.full)} target ${pct(o.target)}`).join(', ')}` : '';
  return itemOf({
    id: 'beat.alignment', status: ok ? 'pass' : 'warn', confidence, targetFrom, value, target: rnd(target, 3), tolerance: { seconds: BEAT_TOLERANCE },
    reason: `${ok ? '' : 'below target: '}${base}${oct}${confidence === 'hypothesis' ? ' (beat grid is a hypothesis; warning only)' : ''}`,
    next: ok ? undefined : 'move cuts onto the beat grid or accept the deviation',
  });
}

/**
 * `color.look`: the latest `looks/templates/<slug>/check-*.json` report. Paired reports average their clips'
 * ΔE00 p50/p95 and fail when p50 > 2.0 or p95 > 5.0; the item never blocks. Unpaired reports skip.
 * @param {string} home
 */
function colorItem(home) {
  const dir = join(home, 'looks', 'templates');
  /** @type {string[]} */
  let looks = [];
  try { looks = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { looks = []; }
  /** @type {{ rel: string, createdMs: number | null, mtimeMs: number, value: any }[]} */
  const reports = [];
  for (const slug of looks) {
    let files = [];
    try { files = readdirSync(join(dir, slug)); } catch { continue; }
    for (const name of files) {
      if (!/^check-.*\.json$/.test(name)) continue;
      const abs = join(dir, slug, name);
      try {
        const stat = statSync(abs);
        const value = JSON.parse(readFileSync(abs, 'utf8'));
        if (!isRecord(value)) continue;
        const created = Date.parse(String(value.created ?? value.createdAt ?? ''));
        reports.push({ rel: relPosix(home, abs), createdMs: Number.isFinite(created) ? created : null, mtimeMs: stat.mtimeMs, value });
      } catch { /* unreadable report: ignore it */ }
    }
  }
  const stamp = (/** @type {{ createdMs: number | null, mtimeMs: number }} */ r) => r.createdMs ?? r.mtimeMs;
  reports.sort((a, b) => stamp(b) - stamp(a) || b.mtimeMs - a.mtimeMs || b.rel.localeCompare(a.rel));
  if (!reports.length) return skipItem('color.look', 'no color check report under looks/templates/*/check-*.json');
  const latest = reports[0];
  const report = latest.value;
  const details = { report: latest.rel, look: report.look ?? null };
  if (report.paired !== true) return skipItem('color.look', `latest color report ${latest.rel} is not paired (no reference comparison)`, { details });
  const clips = Array.isArray(report.clips) ? report.clips : [];
  /** @type {number[]} */ const p50s = [];
  /** @type {number[]} */ const p95s = [];
  for (const entry of clips) {
    const d = entry?.metrics?.deltaE00;
    if (isRecord(d)) {
      if (num(d.p50)) p50s.push(d.p50);
      if (num(d.p95)) p95s.push(d.p95);
    }
  }
  if (!p50s.length && !p95s.length) return skipItem('color.look', `latest color report ${latest.rel} has no deltaE00 metrics`, { details });
  const p50 = meanOf(p50s);
  const p95 = meanOf(p95s);
  const ok = (p50s.length ? p50 <= COLOR_P50_MAX + 1e-9 : true) && (p95s.length ? p95 <= COLOR_P95_MAX + 1e-9 : true);
  return itemOf({
    id: 'color.look', status: ok ? 'pass' : 'fail', confidence: 'exact', targetFrom: 'default',
    value: { p50: p50s.length ? rnd(p50, 3) : null, p95: p95s.length ? rnd(p95, 3) : null, clips: clips.length },
    target: { p50: COLOR_P50_MAX, p95: COLOR_P95_MAX }, tolerance: 0, details,
    reason: ok
      ? `paired color check ${latest.rel}: ΔE00 p50 ${rnd(p50, 2)}, p95 ${rnd(p95, 2)} within ${COLOR_P50_MAX}/${COLOR_P95_MAX}`
      : `paired color check ${latest.rel}: ΔE00 p50 ${rnd(p50, 2)}, p95 ${rnd(p95, 2)} exceeds ${COLOR_P50_MAX}/${COLOR_P95_MAX}`,
    next: ok ? undefined : `regrade the look and rerun the color check (openfilm look check <clips> --look ${report.look ?? '<slug>'} --to ${report.reference ?? '<ref>'})`,
  });
}

/** @param {any} doc @param {any[]} clips @returns {Map<string, any>} raw clip by id */
function rawClipsById(doc) {
  /** @type {Map<string, any>} */
  const map = new Map();
  for (const track of doc?.tracks ?? []) for (const clip of track?.clips ?? []) if (clip && typeof clip.id === 'string') map.set(clip.id, clip);
  return map;
}

/** @param {any} doc @param {number} ti @returns {any} */
function trackOf(doc, ti) {
  const list = Array.isArray(doc?.tracks) ? doc.tracks : [];
  return list[ti] ?? null;
}

/** @param {string} home @param {string} src @returns {string | null} */
function clipSourceRel(home, src) {
  if (typeof src !== 'string' || !src) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(src)) return null;
  try { return normalizeRel(relPosix(home, fileOf(home, 'film.html', src))); } catch { return null; }
}

/**
 * Plan-backed items: `plan.status`, `plan.questions`, `plan.shots.<id>` and `plan.preserve.<i>`.
 * `plan.status` is blocking (copilot) or a warning (autopilot) when the plan is not approved.
 * @param {{ home: string, plan: any, planError: any, planStatus: string | null, look: any, doc: any, mode: string }} args
 */
function planItems(args) {
  const { home, plan, planError, planStatus, look, doc, mode } = args;
  /** @type {any[]} */
  const items = [];
  const copilot = mode !== 'autopilot';
  if (!plan) {
    if (planError) {
      const why = `${planError.code ?? 'unreadable'}: ${planError.message ?? 'plan could not be read'}`;
      items.push(itemOf({
        id: 'plan.status', status: copilot ? 'fail' : 'warn', ...(copilot ? { blocking: true } : {}), confidence: 'exact', targetFrom: 'plan',
        value: 'invalid', target: 'approved', tolerance: 0, reason: `plan is invalid (${why})`,
        next: copilot ? 'fix .film/plan.json so the plan parses and can be approved' : undefined,
      }));
    } else {
      items.push(skipItem('plan.status', 'no plan (.film/plan.json)'));
    }
    return items;
  }
  const status = planStatus ?? 'invalid';
  if (status === 'approved') {
    items.push(itemOf({ id: 'plan.status', status: 'pass', confidence: 'exact', targetFrom: 'plan', value: status, target: 'approved', tolerance: 0, reason: 'plan status is approved' }));
  } else {
    items.push(itemOf({
      id: 'plan.status', status: copilot ? 'fail' : 'warn', ...(copilot ? { blocking: true } : {}), confidence: 'exact', targetFrom: 'plan',
      value: status, target: 'approved', tolerance: 0,
      reason: status === 'invalid' ? 'plan is invalid (validation errors)' : `plan status is ${status}`,
      next: copilot ? 'ask the person to approve the plan (openfilm plan show) or revise it' : 'the plan is not approved; autopilot records a warning and continues',
    }));
  }

  const decisions = Array.isArray(plan.decisions) ? plan.decisions : [];
  const decided = new Set(decisions.filter((d) => isRecord(d) && typeof d.questionId === 'string' && d.via !== 'timeout').map((d) => d.questionId));
  const questions = Array.isArray(plan.questions) ? plan.questions : [];
  const blockingQs = questions.filter((q) => isRecord(q) && q.blocking === true && typeof q.id === 'string');
  const pendingQs = blockingQs.filter((q) => !decided.has(q.id)).map((q) => q.id);
  if (!pendingQs.length) {
    items.push(itemOf({
      id: 'plan.questions', status: 'pass', confidence: 'exact', targetFrom: 'plan',
      value: { blocking: blockingQs.length, pending: [] }, target: { pending: 0 }, tolerance: 0,
      reason: blockingQs.length ? `all ${blockingQs.length} blocking question(s) are decided` : 'the plan has no blocking questions',
    }));
  } else {
    items.push(itemOf({
      id: 'plan.questions', status: 'fail', blocking: true, confidence: 'exact', targetFrom: 'plan',
      value: { blocking: blockingQs.length, pending: pendingQs }, target: { pending: 0 }, tolerance: 0,
      reason: `blocking question(s) not decided: ${pendingQs.join(', ')}`,
      next: 'answer the blocking questions (openfilm plan answer <id> ...) or revise the plan',
    }));
  }

  const rawById = rawClipsById(doc);
  const visible = (Array.isArray(look.clips) ? look.clips : []).filter((row) => {
    if (!row || row.kind === 'sound') return false;
    const track = trackOf(doc, row.track);
    if (track && track.hidden === true) return false;
    if (track && track.muted === true && false) return false;
    const raw = rawById.get(row.id);
    if (raw && raw.disabled === true) return false;
    return true;
  });

  const shots = Array.isArray(plan.shots) ? plan.shots : [];
  shots.forEach((shot, index) => {
    if (!isRecord(shot)) return;
    const shotId = typeof shot.id === 'string' && shot.id.trim() ? shot.id : `s${index + 1}`;
    const itemId = `plan.shots.${shotId}`;
    if (shot.skip !== undefined) {
      items.push(skipItem(itemId, `plan shot skipped: ${isRecord(shot.skip) && typeof shot.skip.why === 'string' ? shot.skip.why : 'no reason given'}`, { targetFrom: 'plan' }));
      return;
    }
    const source = typeof shot.source === 'string' ? normalizeRel(shot.source) : null;
    const range = Array.isArray(shot.range) && shot.range.length === 2 && num(shot.range[0]) && num(shot.range[1]) && shot.range[1] > shot.range[0] ? shot.range : null;
    const guess = shot.confidence === 'guess';
    if (!source || !range) {
      const why = !source ? 'plan shot has no source' : 'plan shot has no valid source range';
      items.push(itemOf({
        id: itemId, status: guess ? 'warn' : 'fail', ...(guess ? {} : { blocking: true }), confidence: 'exact', targetFrom: 'plan',
        value: { source: source ?? null, range: range ?? null, coverage: 0, clips: [] }, target: { coverage: 1 }, tolerance: { min: 0.5 },
        reason: why, next: guess ? 'fill the guess shot if it still matters' : 'fill the shot with a source and range, or skip it in the plan',
      }));
      return;
    }
    const [t0, t1] = range;
    const span = t1 - t0;
    let best = 0;
    /** @type {string[]} */
    const clipIds = [];
    for (const row of visible) {
      if (clipSourceRel(home, row.src) !== source) continue;
      const from = num(row.from) ? row.from : 0;
      const to = num(row.to) ? row.to : from + (num(row.length) ? row.length : 0) * (num(row.speed) && row.speed > 0 ? row.speed : 1);
      const overlap = Math.max(0, Math.min(to, t1) - Math.max(from, t0));
      const coverage = span > 0 ? overlap / span : 0;
      if (coverage > best) best = coverage;
      if (coverage >= 0.5 - 1e-9) clipIds.push(row.id);
    }
    const fulfilled = best >= 0.5 - 1e-9;
    const value = { source, range, coverage: rnd(best, 3), clips: clipIds };
    if (fulfilled) {
      items.push(itemOf({
        id: itemId, status: 'pass', confidence: 'exact', targetFrom: 'plan', value, target: { coverage: 1 }, tolerance: { min: 0.5 },
        reason: `plan shot ${shotId} is covered ${pct(best)} by ${clipIds.join(', ')}`,
      }));
    } else if (guess) {
      items.push(itemOf({
        id: itemId, status: 'warn', confidence: 'exact', targetFrom: 'plan', value, target: { coverage: 1 }, tolerance: { min: 0.5 },
        reason: `guess shot ${shotId} is only ${pct(best)} covered (needs 50%)`,
        next: 'fill the guess shot or drop it from the plan; a guess only warns',
      }));
    } else {
      items.push(itemOf({
        id: itemId, status: 'fail', blocking: true, confidence: 'exact', targetFrom: 'plan', value, target: { coverage: 1 }, tolerance: { min: 0.5 },
        reason: `plan shot ${shotId} from ${source} [${t0}, ${t1}] is only ${pct(best)} covered (needs 50%)`,
        next: `place a visible clip of ${source} covering the plan range, or waive it: openfilm review waive ${itemId} --reason "<why>"`,
      }));
    }
  });

  const preserve = Array.isArray(plan.preserve) ? plan.preserve : [];
  preserve.forEach((entry, index) => {
    const itemId = `plan.preserve.${index}`;
    if (!isRecord(entry)) {
      items.push(itemOf({ id: itemId, status: 'fail', blocking: true, confidence: 'exact', targetFrom: 'plan', value: null, reason: 'preserve entry is not an object', next: 'fix the plan preserve entry or ask the person waive it: openfilm review waive ' + itemId + ' --reason "<why>"' }));
      return;
    }
    const clipId = typeof entry.clipId === 'string' ? entry.clipId : null;
    const sr = Array.isArray(entry.sourceRange) && entry.sourceRange.length === 2 && num(entry.sourceRange[0]) && num(entry.sourceRange[1]) && entry.sourceRange[1] > entry.sourceRange[0] ? entry.sourceRange : null;
    const row = clipId ? (Array.isArray(look.clips) ? look.clips : []).find((c) => c && c.id === clipId) : null;
    const raw = clipId ? rawById.get(clipId) : null;
    const track = row ? trackOf(doc, row.track) : null;
    /** @type {string[]} */
    const problems = [];
    if (!clipId) problems.push('no clipId');
    else if (!row) problems.push(`clip ${clipId} is not in film.html`);
    else {
      if (track && track.hidden === true) problems.push(`track ${row.track} is hidden`);
      if (raw && raw.disabled === true) problems.push(`clip ${clipId} is disabled`);
      if (!sr) problems.push('no valid sourceRange');
      else {
        const from = num(row.from) ? row.from : 0;
        const to = num(row.to) ? row.to : from + (num(row.length) ? row.length : 0) * (num(row.speed) && row.speed > 0 ? row.speed : 1);
        if (!(from <= sr[0] + 1e-6 && to >= sr[1] - 1e-6)) problems.push(`clip ${clipId} cuts [${rnd(from, 3)}, ${rnd(to, 3)}] and does not contain sourceRange [${sr[0]}, ${sr[1]}]`);
      }
      const isSound = row.kind === 'sound' || raw?.sound === true;
      if (isSound && (row.muted === true || track?.muted === true || raw?.volume === 0)) problems.push(`sound clip ${clipId} is muted`);
    }
    const value = { clipId, sourceRange: sr, sound: row ? row.kind === 'sound' || raw?.sound === true : null, exists: Boolean(row) };
    const target = { clipId, sourceRange: sr };
    if (!problems.length) {
      items.push(itemOf({ id: itemId, status: 'pass', confidence: 'exact', targetFrom: 'plan', value, target, reason: `preserved clip ${clipId} is present with source range [${sr?.[0]}, ${sr?.[1]}]` }));
    } else {
      items.push(itemOf({
        id: itemId, status: 'fail', blocking: true, confidence: 'exact', targetFrom: 'plan', value, target,
        reason: `preserved clip ${clipId ?? '(none)'}: ${problems.join('; ')}`,
        next: `restore the preserved clip; only a person can waive it: openfilm review waive ${itemId} --reason "<why>" (requires host confirmation)`,
      }));
    }
  });
  return items;
}

/** @param {any} signoff */
function signoffReviseItem(signoff) {
  const note = typeof signoff?.note === 'string' && signoff.note.trim() ? signoff.note.trim() : null;
  return itemOf({
    id: 'signoff.revise', status: 'fail', blocking: true, confidence: 'exact', targetFrom: 'person',
    value: 'revise', target: 'accept', tolerance: 0,
    reason: note ? `signoff asked for changes: ${note}` : 'signoff asked for changes',
    next: 'make the requested changes, render, and run openfilm review again for a new signoff',
  });
}

/* ── run, status, waivers, signoff ───────────────────────────────────────── */

/**
 * Run a review of the project at `root`: read film.html and its assets, resolve the reference and the targets,
 * build the items, derive `done`, and write `.film/review.json` (never film.html, never `.film/review.json` from
 * anywhere else). Returns the persisted review. Review failures (unreadable film, ffprobe missing) throw
 * `AutoEditError` with exitCode 1 and leave an older review.json untouched; bad arguments exit 2.
 * @param {string} root
 * @param {{ ref?: string | null, loudness?: number | string | null, targets?: any, targetFrom?: 'cli' | 'person', noProbe?: boolean, now?: number | Date, env?: Record<string, string | undefined>, mode?: 'copilot' | 'autopilot', fps?: number, probeMedia?: (file: string) => any, watchFile?: (file: string, opts?: any) => Promise<any[]>, loudnessOf?: (file: string) => any, probeShots?: (root: string, rel: string, opts?: any) => Promise<any>, probeBeats?: (root: string, rel: string, row?: any) => Promise<any>, deps?: Record<string, any> }} [options]
 * @returns {Promise<any>}
 */
export async function runReview(root, options = {}) {
  const o = isRecord(options) ? options : {};
  const home = resolve(String(root ?? '.'));
  if (!existsSync(join(home, 'film.html'))) throw new AutoEditError('not-a-project', `no film.html in ${home}`, { exitCode: 2 });
  const nowMs = toMs(o.now);
  const env = o.env ?? process.env;
  const noProbe = o.noProbe === true;
  const deps = isRecord(o.deps) ? o.deps : {};
  const probe = o.probeMedia ?? deps.probeMedia ?? probeMedia;
  const watchFile = o.watchFile ?? deps.watchFile ?? ((file, opts) => watch(file, opts));
  const measure = o.loudnessOf ?? deps.loudnessOf ?? ((file) => loudnessOf(file));
  const probeShots = o.probeShots ?? deps.probeShots ?? defaultProbeShots;
  const probeBeats = o.probeBeats ?? deps.probeBeats ?? defaultProbeBeats;

  let filmText;
  try { filmText = readFileSync(join(home, 'film.html'), 'utf8'); } catch (e) {
    throw new AutoEditError('film-unreadable', `film.html could not be read: ${msg(e)}`, { exitCode: 1, where: 'film.html' });
  }
  let parsed;
  try { parsed = readFilmFile(filmText); } catch (e) {
    throw new AutoEditError('film-unreadable', `film.html could not be parsed: ${msg(e)}`, { exitCode: 1, where: 'film.html' });
  }
  if (!parsed.doc || !Array.isArray(parsed.doc.tracks) || (Array.isArray(parsed.problems) && parsed.problems.length)) {
    throw new AutoEditError('film-unreadable', `film.html is not a valid film: ${parsed.problems?.[0] ?? 'no tracks'}`, { exitCode: 1, where: 'film.html' });
  }
  const doc = parsed.doc;
  const assets = readAssets(home);

  let prev = null;
  try { prev = readReview(home); } catch { prev = null; }
  const mode = o.mode === 'autopilot' || o.mode === 'copilot' ? o.mode : await readReviewMode(home, { env });
  const { plan, error: planError } = readPlan(home);
  let planStatus = null;
  if (plan) {
    try { planStatus = deriveStatus(plan, { project: home, env }); } catch { planStatus = 'invalid'; }
  }
  const filmRev = filmRevisionOf(home, plan);
  const planTargets = targetsFromPlan(plan);
  const explicit = normalizeExplicitTargets(o.targets, o.loudness, o.targetFrom === 'person' ? 'person' : 'cli');
  const targets = applyTargets(isRecord(prev?.targets) ? prev.targets : {}, planTargets, explicit);

  let look;
  try {
    look = await lookWarnings({ project: home, film: 'film.html', doc, layout: parsed.layout ?? null, assets });
  } catch (e) {
    throw new AutoEditError('film-unreadable', `film.html could not be inspected: ${msg(e)}`, { exitCode: 1, where: 'film.html' });
  }
  const filmDuration = num(look.duration) ? look.duration : 0;

  const { ref: refInfo, reason: refReason } = await resolveRef(home, { ref: o.ref, plan, assets, noProbe, probeShots });

  const renderInfo = renderFileOf(home);
  const filmMtimeMs = statMs(join(home, 'film.html'));
  const assetsMtimeMs = statMs(join(home, '.film', 'assets.json'));

  /** @type {any} */ let probeInfo = null;
  /** @type {string | null} */ let probeError = null;
  if (renderInfo && !noProbe) {
    /** @type {any} */ let raw;
    let failed = false;
    try { raw = probe(renderInfo.abs); } catch (e) {
      const code = /** @type {any} */ (e)?.code ?? (e instanceof AutoEditError ? e.code : null);
      if (code === 'ENOENT' || code === 'ffprobe-missing' || code === 'ffmpeg-missing') {
        throw new AutoEditError('ffprobe-missing', `ffprobe could not be run: ${msg(e)}`, { exitCode: 1, where: renderInfo.rel });
      }
      probeError = msg(e);
      failed = true;
    }
    if (!failed && raw !== undefined) {
      if (raw && typeof raw.then === 'function') raw = await raw;
      if (raw && typeof raw.error === 'string' && raw.error) probeError = raw.error;
      else if (raw && isRecord(raw)) probeInfo = raw;
      else probeError = 'probe returned no information';
    }
  }
  const fps = probeInfo && num(probeInfo.fps) && probeInfo.fps > 0 ? probeInfo.fps : num(o.fps) && /** @type {number} */ (o.fps) > 0 ? /** @type {number} */ (o.fps) : 30;
  const fades = fadeIntervals(doc, look.clips);

  /** @type {any[]} */
  const items = [];
  items.push(...techItems(look.warnings));
  items.push(...await renderItems({ root: home, renderInfo, probeInfo, probeError, noProbe, filmMtimeMs, assetsMtimeMs, filmDuration, fps, watchRender: watchFile, fades }));
  items.push(...await targetItems({ look, doc, targets, renderInfo, probeInfo, probeError, noProbe, measure }));
  items.push(...paceItems({ look, doc, ref: refInfo, refReason, targets }));
  const ourCuts = filmDuration > 0 ? cutsOfDoc(doc, { clips: look.clips, duration: filmDuration }).cuts : [];
  items.push(await beatItem({ root: home, look, ourCuts, targets, assets, noProbe, probeBeats }));
  items.push(colorItem(home));
  items.push(...planItems({ home, plan, planError, planStatus, look, doc, mode }));

  const rawSignoff = isRecord(prev) && isRecord(prev.signoff) ? prev.signoff : null;
  const prevSignoff = rawSignoff && isHostSignoff(rawSignoff) && filmRev && rawSignoff.filmRev === filmRev ? rawSignoff : null;
  if (prevSignoff && prevSignoff.decision === 'revise') items.push(signoffReviseItem(prevSignoff));

  const failIds = new Set(items.filter((it) => it.status === 'fail').map((it) => it.id));
  /** @type {any[]} */
  const waivers = [];
  for (const w of Array.isArray(prev?.waivers) ? prev.waivers : []) {
    if (!isRecord(w) || typeof w.item !== 'string' || !w.item) continue;
    if (isNeverWaivable(w.item) || !failIds.has(w.item)) continue;
    const by = w.by === 'person' || w.by === 'human' ? 'human' : 'agent';
    waivers.push({
      item: w.item,
      reason: typeof w.reason === 'string' ? w.reason : '',
      by,
      at: typeof w.at === 'string' ? w.at : isoNow(nowMs),
      confirmedBy: w.confirmedBy ?? null,
      ...(w.via ? { via: w.via } : {}),
    });
  }

  /** @type {any} */
  const review = {
    schema: REVIEW_SCHEMA,
    createdAt: isoNow(nowMs),
    filmRev,
    render: renderInfo
      ? { path: renderInfo.rel, mtime: new Date(renderInfo.mtimeMs).toISOString(), duration: probeInfo && num(probeInfo.duration) ? rnd(probeInfo.duration, 3) : null }
      : { path: null, mtime: null, duration: null },
    ref: refDescriptor(refInfo),
    mode,
    targets,
    items,
    waivers,
    signoff: prevSignoff,
    done: null,
  };
  review.done = deriveDone(review, {
    reviewExists: true, renderExists: Boolean(renderInfo), renderMtimeMs: renderInfo?.mtimeMs ?? null, filmMtimeMs, filmRev, mode,
  });
  await writeJsonAtomic(reviewPath(home), review);
  return review;
}

/** @param {string} home @param {{ env?: Record<string, string | undefined> }} [options] */
async function diskState(home, options = {}) {
  const { plan } = readPlan(home);
  const filmRev = filmRevisionOf(home, plan);
  const mode = await readReviewMode(home, { env: options.env ?? process.env });
  const renderInfo = renderFileOf(home);
  return { filmRev, mode, renderInfo, filmMtimeMs: statMs(join(home, 'film.html')), assetsMtimeMs: statMs(join(home, '.film', 'assets.json')) };
}

/** @param {any} review @param {any} state */
function recomputeDone(review, state) {
  review.done = deriveDone(review, {
    reviewExists: true, renderExists: Boolean(state.renderInfo), renderMtimeMs: state.renderInfo?.mtimeMs ?? null,
    filmMtimeMs: state.filmMtimeMs, filmRev: state.filmRev, mode: state.mode,
  });
  return review.done;
}

/**
 * The project's review state, re-derived from disk: `done` is always recomputed (a stored `done` or agent-written
 * `signoff` is never trusted), so edits to film.html or a missing render show up as `stale`/`no-render`.
 * @param {string} root
 * @param {{ env?: Record<string, string | undefined> }} [options]
 */
export async function reviewStatus(root, options = {}) {
  const o = isRecord(options) ? options : {};
  const home = resolve(String(root ?? '.'));
  if (!existsSync(join(home, 'film.html'))) throw new AutoEditError('not-a-project', `no film.html in ${home}`, { exitCode: 2 });
  const state = await diskState(home, { env: o.env ?? process.env });
  const review = readReview(home);
  const base = {
    schema: REVIEW_SCHEMA,
    ok: true,
    filmRev: state.filmRev,
    mode: state.mode,
    render: state.renderInfo ? { path: state.renderInfo.rel, mtime: new Date(state.renderInfo.mtimeMs).toISOString() } : { path: null, mtime: null },
  };
  if (!review) {
    const done = deriveDone(null, { reviewExists: false });
    return { ...base, status: done.status, done, reviewedFilmRev: null, targets: null, waivers: [], signoff: null, review: null };
  }
  const done = deriveDone(review, {
    reviewExists: true, renderExists: Boolean(state.renderInfo), renderMtimeMs: state.renderInfo?.mtimeMs ?? null,
    filmMtimeMs: state.filmMtimeMs, filmRev: state.filmRev, mode: state.mode,
  });
  return {
    ...base,
    status: done.status,
    done,
    reviewedFilmRev: typeof review.filmRev === 'string' ? review.filmRev : null,
    targets: isRecord(review.targets) ? review.targets : {},
    waivers: Array.isArray(review.waivers) ? review.waivers : [],
    signoff: isRecord(review.signoff) ? review.signoff : null,
    review,
  };
}

/**
 * Record a waiver for a failing item. Never-waivable items throw `not-waivable` (exit 1); an agent on a human-only
 * item throws `not-waivable`; a person waiver needs host confirmation (`confirmation-required`). An agent waiver in
 * copilot is stored as a proposal (`confirmedBy: null`) and only takes effect after {@link confirmWaiver}.
 * @param {string} root
 * @param {{ item: string, reason: string, by?: 'agent' | 'human' | 'person', confirmedBy?: any, now?: number | Date, env?: Record<string, string | undefined> }} options
 */
export async function waiveItem(root, options = {}) {
  const o = isRecord(options) ? options : {};
  const home = resolve(String(root ?? '.'));
  const item = typeof o.item === 'string' ? o.item.trim() : '';
  const reason = typeof o.reason === 'string' ? o.reason.trim() : '';
  if (!item) throw new AutoEditError('invalid-arguments', 'waive needs an item id', { exitCode: 2, where: 'item' });
  if (!reason) throw new AutoEditError('invalid-arguments', 'waive needs a reason (--reason "<why>")', { exitCode: 2, where: 'reason' });
  const by = o.by === 'person' || o.by === 'human' ? 'human' : o.by === undefined || o.by === 'agent' ? 'agent' : null;
  if (!by) throw new AutoEditError('invalid-arguments', `waive by must be agent or a person, not ${JSON.stringify(o.by)}`, { exitCode: 2, where: 'by' });
  const nowMs = toMs(o.now);
  const review = readReview(home);
  if (!review) throw new AutoEditError('not-reviewed', 'no review yet (.film/review.json is missing); run openfilm review first', { exitCode: 1 });
  if (isNeverWaivable(item)) throw new AutoEditError('not-waivable', `${item} can never be waived`, { exitCode: 1, where: item });
  if (by === 'agent' && isHumanOnly(item)) throw new AutoEditError('not-waivable', `${item} can only be waived by a person`, { exitCode: 1, where: item });
  const confirmedBy = o.confirmedBy ?? null;
  if (by === 'human' && !isHostHuman(confirmedBy)) throw new AutoEditError('confirmation-required', `waiving ${item} as a person needs host confirmation`, { exitCode: 1, where: item });
  const target = (Array.isArray(review.items) ? review.items : []).find((it) => isRecord(it) && it.id === item);
  if (!target) throw new AutoEditError('item-not-found', `review has no item ${item}`, { exitCode: 1, where: item });
  if (target.status !== 'fail') throw new AutoEditError('not-failing', `${item} is ${target.status}, not failing; nothing to waive`, { exitCode: 1, where: item });
  const waiver = { item, reason, by, at: isoNow(nowMs), confirmedBy };
  const waivers = (Array.isArray(review.waivers) ? review.waivers : []).filter((w) => isRecord(w) && w.item !== item);
  waivers.push(waiver);
  review.waivers = waivers;
  const state = await diskState(home, { env: o.env ?? process.env });
  const done = recomputeDone(review, state);
  await writeJsonAtomic(reviewPath(home), review);
  return { review, waiver, done };
}

/**
 * Remove a waiver from a review. Throws `not-waived` when the item has none.
 * @param {string} root @param {{ item: string, now?: number | Date, env?: Record<string, string | undefined> }} options
 */
export async function unwaiveItem(root, options = {}) {
  const o = isRecord(options) ? options : {};
  const home = resolve(String(root ?? '.'));
  const item = typeof o.item === 'string' ? o.item.trim() : '';
  if (!item) throw new AutoEditError('invalid-arguments', 'unwaive needs an item id', { exitCode: 2, where: 'item' });
  const review = readReview(home);
  if (!review) throw new AutoEditError('not-reviewed', 'no review yet (.film/review.json is missing)', { exitCode: 1 });
  const waivers = Array.isArray(review.waivers) ? review.waivers : [];
  const next = waivers.filter((w) => !(isRecord(w) && w.item === item));
  if (next.length === waivers.length) throw new AutoEditError('not-waived', `${item} is not waived`, { exitCode: 1, where: item });
  review.waivers = next;
  const state = await diskState(home, { env: o.env ?? process.env });
  const done = recomputeDone(review, state);
  await writeJsonAtomic(reviewPath(home), review);
  return { review, removed: true, item, done };
}

/**
 * Host-side confirmation of a proposed (agent) waiver, on behalf of a person. Only `via: 'host'` with a human `by`
 * is accepted; anything else throws `confirmation-required`.
 * @param {string} root @param {{ item: string, by?: string, via?: string, note?: string, now?: number | Date, env?: Record<string, string | undefined> }} options
 */
export async function confirmWaiver(root, options = {}) {
  const o = isRecord(options) ? options : {};
  const home = resolve(String(root ?? '.'));
  const item = typeof o.item === 'string' ? o.item.trim() : '';
  if (!item) throw new AutoEditError('invalid-arguments', 'confirm needs an item id', { exitCode: 2, where: 'item' });
  if ((o.via ?? 'host') !== 'host') throw new AutoEditError('confirmation-required', 'only the host can confirm a waiver', { exitCode: 1, where: item });
  if (!isHumanWho(o.by ?? 'human')) throw new AutoEditError('confirmation-required', 'a waiver confirmation must come from the host on behalf of a person', { exitCode: 1, where: item });
  const nowMs = toMs(o.now);
  const review = readReview(home);
  if (!review) throw new AutoEditError('not-reviewed', 'no review yet (.film/review.json is missing)', { exitCode: 1 });
  if (isNeverWaivable(item)) throw new AutoEditError('not-waivable', `${item} can never be waived`, { exitCode: 1, where: item });
  const waivers = Array.isArray(review.waivers) ? review.waivers : [];
  const waiver = waivers.find((w) => isRecord(w) && w.item === item);
  if (!waiver) throw new AutoEditError('not-waived', `${item} has no waiver to confirm`, { exitCode: 1, where: item });
  waiver.confirmedBy = { by: 'human', via: 'host', at: isoNow(nowMs), ...(typeof o.note === 'string' && o.note.trim() ? { note: o.note.trim() } : {}) };
  review.waivers = waivers;
  const state = await diskState(home, { env: o.env ?? process.env });
  const done = recomputeDone(review, state);
  await writeJsonAtomic(reviewPath(home), review);
  return { review, waiver, done };
}

/**
 * Record a signoff. The host records it on behalf of a person (`via: 'host'`, `by: 'human'`); a `revise` on the
 * current film adds `signoff.revise` (blocking, human-only). An agent-written signoff (`via: 'agent'`) is stored but
 * never trusted: the derived `done` ignores it and copilot stays `needs-signoff`.
 * @param {string} root @param {{ decision: 'accept' | 'revise', note?: string | null, by?: string, via?: 'host' | 'agent', filmRev?: string | null, now?: number | Date, env?: Record<string, string | undefined> }} options
 */
export async function recordSignoff(root, options = {}) {
  const o = isRecord(options) ? options : {};
  const home = resolve(String(root ?? '.'));
  const decision = o.decision;
  if (decision !== 'accept' && decision !== 'revise') throw new AutoEditError('invalid-arguments', 'signoff decision must be accept or revise', { exitCode: 2, where: 'decision' });
  const via = o.via === undefined ? 'host' : o.via;
  if (via !== 'host' && via !== 'agent') throw new AutoEditError('invalid-arguments', 'signoff via must be host or agent', { exitCode: 2, where: 'via' });
  const rawBy = o.by === undefined ? (via === 'host' ? 'human' : 'agent') : o.by;
  if (via === 'host' && !isHumanWho(rawBy)) throw new AutoEditError('invalid-arguments', 'a host signoff is recorded on behalf of a person (by: human)', { exitCode: 2, where: 'by' });
  const by = isHumanWho(rawBy) ? 'human' : String(rawBy);
  const nowMs = toMs(o.now);
  const review = readReview(home);
  if (!review) throw new AutoEditError('not-reviewed', 'no review yet (.film/review.json is missing)', { exitCode: 1 });
  const filmRev = typeof o.filmRev === 'string' && o.filmRev ? o.filmRev : typeof review.filmRev === 'string' && review.filmRev ? review.filmRev : null;
  const note = typeof o.note === 'string' && o.note.trim() ? o.note.trim() : null;
  const signoff = { decision, note, by, via, filmRev, at: isoNow(nowMs) };
  review.signoff = signoff;
  const items = (Array.isArray(review.items) ? review.items : []).filter((it) => !(isRecord(it) && it.id === 'signoff.revise'));
  if (via === 'host' && isHumanWho(rawBy) && decision === 'revise' && filmRev && filmRev === review.filmRev) items.push(signoffReviseItem(signoff));
  review.items = items;
  const state = await diskState(home, { env: o.env ?? process.env });
  const done = recomputeDone(review, state);
  await writeJsonAtomic(reviewPath(home), review);
  return { review, signoff, done };
}

