/**
 * Pure pacing helpers for `openfilm review` (SPEC-027 §5.2, §5.3): our declared cuts on the primary picture track,
 * shot-length quantiles, the normalized 10-window pace curve, and beat mapping/alignment against music clips.
 *
 * Nothing here reads the disk, calls a model or writes a file. All times are seconds; ranges are half-open [from,to).
 */
import { clipFade } from './film-doc.mjs';

export const BEAT_TOLERANCE = 0.07;
export const CURVE_WINDOWS = 10;
export const CURVE_LIMIT = 0.25;
export const CUTS_PER_MINUTE_SLACK = 0.25;
export const SHOT_RATIO_MIN = 0.75;
export const SHOT_RATIO_MAX = 1.33;

const EPS = 1e-6;
/** @param {unknown} v @returns {v is number} */
const num = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * @typedef {{ id?: string, kind?: string, track?: number, at: number, from?: number, to?: number | null, length?: number | null, speed?: number, src?: string }} ClipRow
 * @typedef {{ t: number, soft: boolean, clipIds: string[] }} Cut
 */

/**
 * The primary picture track: among the unhidden sections, the one whose video/image clips cover the most of the
 * film's duration (clamped to [0, duration]); ties go to the lowest track index. Returns null when no unhidden
 * track has any picture clip.
 * @param {any} doc @param {{ clips?: ClipRow[], duration?: number | null }} [known]
 * @returns {{ track: number, coverage: number } | null}
 */
export function primaryPictureTrack(doc, { clips = [], duration = null } = {}) {
  if (!doc || !Array.isArray(doc.tracks)) return null;
  const rows = Array.isArray(clips) ? clips : [];
  const end = num(duration) && duration > 0 ? duration : filmEnd(rows);
  /** @type {{ track: number, coverage: number } | null} */
  let best = null;
  for (let ti = 0; ti < doc.tracks.length; ti += 1) {
    const track = doc.tracks[ti];
    if (!track || track.hidden === true) continue;
    const list = rows.filter((r) => r.track === ti && (r.kind === 'video' || r.kind === 'still') && num(r.at));
    if (!list.length) continue;
    let coverage = 0;
    for (const r of list) {
      const length = num(r.length) ? /** @type {number} */ (r.length) : 0;
      const a = Math.max(0, r.at);
      const b = Math.min(end > 0 ? end : r.at + length, r.at + length);
      if (b > a) coverage += b - a;
    }
    if (coverage <= EPS) continue;
    if (!best || coverage > best.coverage + EPS) best = { track: ti, coverage };
  }
  return best;
}

/** The latest clip end in film seconds, used when the caller has no duration. @param {ClipRow[]} rows */
function filmEnd(rows) {
  let end = 0;
  for (const r of rows) {
    const at = num(r.at) ? r.at : 0;
    const length = num(r.length) ? /** @type {number} */ (r.length) : 0;
    end = Math.max(end, at + length);
  }
  return end;
}

/** Rows of picture clips on unhidden tracks, paired with their clip objects. */
function pictureRows(doc, clips) {
  /** @type {Map<string, any>} */
  const byId = new Map();
  for (const track of doc.tracks ?? []) {
    for (const clip of track.clips ?? []) if (clip && typeof clip.id === 'string') byId.set(clip.id, clip);
  }
  return clips
    .map((row, index) => ({ row, index, clip: row.id != null ? byId.get(row.id) : null }))
    .filter(({ row }) => row.kind === 'video' || row.kind === 'still')
    .map((entry) => ({ ...entry, clip: entry.clip ?? null }));
}

/**
 * Our declared cuts: boundaries of `<video>`/`<img>` clips on the primary picture track that fall strictly inside
 * the film (0 and the film's end do not count). Overlay tracks and hidden tracks never contribute. A boundary at a
 * fade (the previous clip's fade-out or the next clip's fade-in) is marked `soft: true`.
 * @param {any} doc @param {{ clips?: ClipRow[], duration?: number | null }} [known]
 * @returns {{ cuts: Cut[], primaryTrack: number | null, duration: number }}
 */
export function cutsOfDoc(doc, { clips = [], duration = null } = {}) {
  if (!doc || !Array.isArray(doc.tracks)) return { cuts: [], primaryTrack: null, duration: num(duration) && duration > 0 ? duration : 0 };
  const rows = Array.isArray(clips) ? clips : [];
  const end = num(duration) && duration > 0 ? duration : filmEnd(rows);
  const primary = primaryPictureTrack(doc, { clips: rows, duration: end });
  if (!primary) return { cuts: [], primaryTrack: null, duration: end };
  const list = pictureRows(doc, rows)
    .filter(({ row }) => row.track === primary.track && num(row.at))
    .map(({ row, clip }) => {
      const length = num(row.length) ? /** @type {number} */ (row.length) : 0;
      const fade = clip ? clipFade(clip) : null;
      return { id: row.id ?? '', at: row.at, end: row.at + length, fade };
    })
    .sort((a, b) => a.at - b.at || a.end - b.end);
  /** @type {Cut[]} */
  const cuts = [];
  const push = (/** @type {number} */ t, /** @type {boolean} */ soft, /** @type {string} */ id) => {
    if (!(t > EPS && t < end - EPS)) return;
    const last = cuts.at(-1);
    if (last && Math.abs(last.t - t) <= 1e-4) {
      if (soft) last.soft = true;
      if (id && !last.clipIds.includes(id)) last.clipIds.push(id);
      return;
    }
    cuts.push({ t: round(t), soft, clipIds: id ? [id] : [] });
  };
  for (const c of list) {
    const fade = c.fade;
    const ending = list.find((o) => o !== c && Math.abs(o.end - c.end) <= 1e-4 && o.at < c.end - 1e-4);
    const starting = list.find((o) => o !== c && Math.abs(o.at - c.at) <= 1e-4 && o.end > c.at + 1e-4);
    push(c.at, Boolean((fade && fade[0] > 0) || (ending?.fade && ending.fade[1] > 0)), c.id);
    push(c.end, Boolean((fade && fade[1] > 0) || (starting?.fade && starting.fade[0] > 0)), c.id);
  }
  return { cuts, primaryTrack: primary.track, duration: end };
}

/** Shot lengths as the gaps between cuts (including the film's start and end). @param {Cut[]} cuts @param {number} duration */
export function shotLengths(cuts, duration) {
  const times = [0, ...cuts.map((c) => c.t).filter((t) => t > EPS && t < duration - EPS).sort((a, b) => a - b), duration];
  /** @type {number[]} */
  const lengths = [];
  for (let i = 1; i < times.length; i += 1) {
    const d = times[i] - times[i - 1];
    if (d > EPS) lengths.push(d);
  }
  return lengths;
}

/** A sorted list's quantile by linear interpolation (position (n-1)p). @param {number[]} values @param {number} p */
export function quantile(values, p) {
  const list = values.filter(num).slice().sort((a, b) => a - b);
  if (!list.length) return null;
  if (list.length === 1) return list[0];
  const pos = (list.length - 1) * Math.max(0, Math.min(1, p));
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return list[lo] + (list[hi] - list[lo]) * (pos - lo);
}

/**
 * Shot-length quantiles p25/p50/p75 in seconds.
 * @param {Cut[]} cuts @param {number} duration
 * @returns {{ p25: number | null, p50: number | null, p75: number | null, lengths: number[] }}
 */
export function shotQuantiles(cuts, duration) {
  const lengths = shotLengths(cuts, duration);
  return { p25: quantile(lengths, 0.25), p50: quantile(lengths, 0.5), p75: quantile(lengths, 0.75), lengths };
}

/** Declared cuts per minute; null when the film has no duration. @param {Cut[]} cuts @param {number} duration */
export function cutsPerMinute(cuts, duration) {
  if (!(duration > 0)) return null;
  return (cuts.length * 60) / duration;
}

/**
 * Normalized 10-window cut density: counts per equal timeline window divided by the total cut count, so the vector
 * sums to 1 (all zeros when there are no cuts). Changing the film's duration does not rescale the bars because the
 * windows are normalized to the film's own length.
 * @param {Cut[]} cuts @param {number} duration @param {number} [windows]
 * @returns {number[]}
 */
export function paceCurve(cuts, duration, windows = CURVE_WINDOWS) {
  const out = Array.from({ length: windows }, () => 0);
  if (!(duration > 0) || !cuts.length) return out;
  for (const c of cuts) {
    if (!(c.t >= 0) || c.t > duration) continue;
    const index = Math.min(windows - 1, Math.max(0, Math.floor((c.t / duration) * windows)));
    out[index] += 1;
  }
  const total = out.reduce((a, b) => a + b, 0);
  return total ? out.map((v) => v / total) : out;
}

/** L1/2 distance between two normalized curves (0..1). @param {number[]} a @param {number[]} b */
export function curveDistance(a, b) {
  const n = Math.max(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += Math.abs((a[i] ?? 0) - (b[i] ?? 0));
  return sum / 2;
}

/**
 * Reference cuts from a breakdown `shots` record: drop `kind: 'flash'` transitions, and always consume them as
 * `estimated` however the record labels its own confidence (SPEC-027 §5.3 #3).
 * @param {any} shots
 * @param {number | null} [duration]
 * @returns {{ cuts: Cut[], confidence: 'estimated', cutsFrom: 'probe:shots' }}
 */
export function referenceCutsFromShots(shots, duration = null) {
  /** @type {{ t: number, kind?: string }[]} */
  let raw = [];
  if (Array.isArray(shots)) raw = shots.map((v) => (typeof v === 'number' ? { t: v } : v));
  else if (shots && typeof shots === 'object') {
    if (Array.isArray(shots.cuts)) raw = shots.cuts;
    else if (Array.isArray(shots.times)) raw = shots.times.map((/** @type {number} */ t) => ({ t }));
  }
  /** @type {Cut[]} */
  const cuts = [];
  for (const c of raw) {
    if (!c || !num(c.t)) continue;
    if (c.kind === 'flash') continue;
    if (duration != null && !(c.t > EPS && c.t < duration - EPS)) continue;
    cuts.push({ t: round(c.t), soft: false, clipIds: [] });
  }
  cuts.sort((a, b) => a.t - b.t);
  return { cuts, confidence: 'estimated', cutsFrom: 'probe:shots' };
}

/**
 * Random-chance alignment rates for a tempo: 2 × 0.07 / P for full beats and twice that for the half-beat grid,
 * with P the beat period in film seconds (`60 / bpm / speed`). 120 BPM at 1× gives 0.28 full; 170 BPM gives ~0.397.
 * @param {number} bpm @param {number} [speed]
 * @returns {{ period: number, chanceFull: number, chanceHalf: number, target: number }}
 */
export function tempoBaseline(bpm, speed = 1) {
  if (!(bpm > 0)) return { period: NaN, chanceFull: NaN, chanceHalf: NaN, target: 0.6 };
  const period = 60 / bpm / (speed > 0 ? speed : 1);
  const chanceFull = (2 * BEAT_TOLERANCE) / period;
  const chanceHalf = (4 * BEAT_TOLERANCE) / period;
  return { period, chanceFull, chanceHalf, target: Math.max(0.6, chanceFull + 0.25) };
}

/**
 * Map one music clip's beats from source seconds onto the film timeline. `beats` are source seconds. Only beats
 * inside the clip's source span [from, to) count; half-beats land half a source period after each beat.
 * @param {{ beats: number[], from?: number, to?: number | null, at: number, speed?: number, bpm?: number | null, half?: boolean }} clip
 * @returns {number[]}
 */
export function mapBeats({ beats, from = 0, to = null, at, speed = 1, bpm = null, half = false }) {
  if (!Array.isArray(beats) || !num(at)) return [];
  const rate = speed > 0 ? speed : 1;
  const start = num(from) ? from : 0;
  const end = num(to) ? /** @type {number} */ (to) : Infinity;
  const period = num(bpm) && bpm > 0 ? 60 / bpm : null;
  /** @type {number[]} */
  const out = [];
  const add = (/** @type {number} */ b) => {
    if (b < start - EPS || b >= end - EPS) return;
    if (period != null && half) {
      const h = b + period / 2;
      if (h >= start - EPS && h < end - EPS) out.push(round(at + (h - start) / rate));
    }
    out.push(round(at + (b - start) / rate));
  };
  for (const b of beats) if (num(b)) add(b);
  return [...new Set(out)].sort((a, b) => a - b);
}

/** Nearest distance from t to a sorted list of times. @param {number} t @param {number[]} sorted */
function near(t, sorted) {
  if (!sorted.length) return Infinity;
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < t) lo = mid + 1; else hi = mid;
  }
  return Math.min(Math.abs(sorted[lo] - t), lo > 0 ? Math.abs(sorted[lo - 1] - t) : Infinity);
}

/**
 * Beat alignment of our cuts against the film's music clips.
 * @param {Cut[]} cuts
 * @param {{ at: number, length?: number | null, from?: number, to?: number | null, speed?: number, beats: number[], bpm?: number | null, confidence?: string, ambiguousBpm?: number[] }[]} music
 * @param {{ tolerance?: number }} [opts]
 * @returns {{
 *   full: number | null, half: number | null, counted: number, tolerance: number,
 *   chance: number, chanceHalf: number, target: number, bpm: number | null,
 *   octaves: { bpm: number, full: number | null, half: number | null, chance: number, target: number }[],
 *   confidence: 'estimated' | 'hypothesis'
 * }}
 */
export function beatAlignment(cuts, music, { tolerance = BEAT_TOLERANCE } = {}) {
  const clips = Array.isArray(music) ? music.filter((m) => m && Array.isArray(m.beats) && m.beats.length) : [];
  if (!clips.length) {
    return { full: null, half: null, counted: 0, tolerance, chance: null, chanceHalf: null, target: 0.6, bpm: null, octaves: [], confidence: 'estimated' };
  }
  const confidences = clips.map((m) => (m.confidence === 'hypothesis' ? 'hypothesis' : 'estimated'));
  const confidence = confidences.every((c) => c === 'hypothesis') ? 'hypothesis' : 'estimated';
  const firstBpm = clips.map((m) => m.bpm).find((b) => num(b) && b > 0) ?? null;
  const ambiguous = clips.some((m) => Array.isArray(m.ambiguousBpm) && m.ambiguousBpm.length > 1) || !!music?.find?.((m) => m?.ambiguous);
  /** Cuts that fall inside at least one music clip's film range. @param {Cut} c */
  const inMusic = (c) => clips.some((m) => {
    const length = num(m.length) ? /** @type {number} */ (m.length) : num(m.to) && num(m.from) ? (m.to - m.from) / (m.speed > 0 ? m.speed : 1) : null;
    if (length == null) return true;
    return c.t >= m.at - EPS && c.t < m.at + length - EPS;
  });
  const countedCuts = cuts.filter(inMusic);
  const runFor = (/** @type {number[]} */ bpms) => {
    const fullBeats = new Set();
    const halfBeats = new Set();
    const chances = [];
    for (const m of clips) {
      let beats = m.beats;
      let bpm = bpms[0] ?? m.bpm ?? null;
      if (bpms.length && bpms[0] !== m.bpm) {
        const sourcePeriod = num(m.bpm) && m.bpm > 0 ? 60 / m.bpm : null;
        if (sourcePeriod && bpms[0] > 0) {
          const ratio = bpms[0] / m.bpm;
          if (Math.abs(ratio - 2) < 1e-6) beats = beats.filter((_, i) => i % 2 === 0);
          else if (Math.abs(ratio - 0.5) < 1e-6) {
            beats = beats.flatMap((b) => [b, b + sourcePeriod / 2]).sort((a, b) => a - b);
          }
        }
        bpm = bpms[0];
      } else if (!(bpm > 0)) {
        const diffs = beats.slice(1).map((b, i) => b - beats[i]).filter((d) => d > 0);
        const median = diffs.sort((a, b) => a - b)[Math.floor(diffs.length / 2)];
        bpm = median ? 60 / median : 120;
      }
      for (const t of mapBeats({ beats, from: m.from, to: m.to, at: m.at, speed: m.speed, bpm, half: false })) fullBeats.add(t);
      for (const t of mapBeats({ beats, from: m.from, to: m.to, at: m.at, speed: m.speed, bpm, half: true })) halfBeats.add(t);
      const base = tempoBaseline(/** @type {number} */ (bpm), m.speed ?? 1);
      chances.push(base);
    }
    const fullList = [...fullBeats].sort((a, b) => a - b);
    const halfList = [...halfBeats].sort((a, b) => a - b);
    const full = countedCuts.length ? countedCuts.filter((c) => near(c.t, fullList) <= tolerance + EPS).length / countedCuts.length : null;
    const half = countedCuts.length ? countedCuts.filter((c) => near(c.t, halfList) <= tolerance + EPS).length / countedCuts.length : null;
    const chance = chances.length ? Math.max(...chances.map((c) => c.chanceFull)) : null;
    const chanceHalf = chances.length ? Math.max(...chances.map((c) => c.chanceHalf)) : null;
    const target = chance != null ? Math.max(0.6, chance + 0.25) : 0.6;
    return { full, half, chance, chanceHalf, target, bpm: bpms[0] ?? firstBpm };
  };
  if (ambiguous && firstBpm) {
    /** @type {number[]} */
    const octaves = [];
    for (const m of clips) {
      for (const b of (Array.isArray(m.ambiguousBpm) ? m.ambiguousBpm : [])) if (num(b) && b > 0) octaves.push(b);
      if (!Array.isArray(m.ambiguousBpm) && num(m.bpm) && m.bpm > 0) octaves.push(m.bpm * 2, m.bpm / 2);
    }
    const unique = [...new Set(octaves)].filter((b) => Math.abs(b - firstBpm) > 1e-6).slice(0, 2);
    const list = [firstBpm, ...unique].map((b) => ({ bpm: b, ...runFor([b]) }));
    const primary = list[0];
    return {
      full: primary.full, half: primary.half, counted: countedCuts.length, tolerance,
      chance: primary.chance, chanceHalf: primary.chanceHalf, target: primary.target, bpm: primary.bpm,
      octaves: list.map(({ bpm, full, half, chance, target }) => ({ bpm, full, half, chance, target })),
      confidence,
    };
  }
  const one = runFor([]);
  return {
    full: one.full, half: one.half, counted: countedCuts.length, tolerance,
    chance: one.chance, chanceHalf: one.chanceHalf, target: one.target, bpm: one.bpm,
    octaves: [], confidence,
  };
}

/** Round a time to microseconds, avoiding float noise in persisted values. @param {number} t */
export const round = (/** @type {number} */ t) => Math.round(t * 1e6) / 1e6;
