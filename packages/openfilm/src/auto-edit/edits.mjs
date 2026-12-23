/**
 * Pure edit semantics shared by the controlled edit CLI/service and trials (SPEC-024 §5.5, SPEC-031 §6.1–6.3):
 * diffing readback FilmValues by clip id, protected projections, gate checks (scope, preserve, locked tracks, roles),
 * confirm tokens, typed inverses and guarded undo planning.
 *
 * Nothing here touches the filesystem or the main film; callers supply values and call commitFilm under its lock.
 */
import { AutoEditError, canonicalJson, parseRange, roundSec, sha256Hex } from './core.mjs';
import { clipFade, clipKind, clipSpeed, kindOf } from '../film-doc.mjs';
import { EditError, applyOps } from '../../studio/server/ops.mjs';
import { inverse as inverseFromOps } from '../../studio/server/ops-inverse.mjs';

/** @typedef {import('../../studio/server/ops.mjs').FilmValue} FilmValue */
/** @typedef {import('../../studio/server/ops.mjs').Op} Op */

const EPS = 1e-9;
const same = (/** @type {unknown} */ a, /** @type {unknown} */ b) => canonicalJson(a) === canonicalJson(b);
const clean = (/** @type {any} */ v) => (v === undefined ? null : structuredClone(v));
/** Semantic film equality: an empty keyframes map equals an absent one. */
const filmSame = (/** @type {any} */ a, /** @type {any} */ b) => {
  const na = normalizeValue(a), nb = normalizeValue(b);
  const ka = na.keyframes && Object.keys(na.keyframes).length ? na.keyframes : undefined;
  const kb = nb.keyframes && Object.keys(nb.keyframes).length ? nb.keyframes : undefined;
  return same({ stage: na.stage ?? null, tracks: na.tracks, keyframes: ka ?? null }, { stage: nb.stage ?? null, tracks: nb.tracks, keyframes: kb ?? null });
};

/** Normalize a value without mutating it. */
function normalizeValue(/** @type {any} */ value) {
  const v = value && typeof value === 'object' ? value : {};
  return {
    ...(v.stage ? { stage: { w: Number(v.stage.w) || 0, h: Number(v.stage.h) || 0 } } : {}),
    tracks: Array.isArray(v.tracks) ? v.tracks : [],
    ...(v.keyframes && Object.keys(v.keyframes).length ? { keyframes: v.keyframes } : {}),
  };
}

/** Flatten clips in track order. @param {any} value */
function flatten(value) {
  /** @type {{ clip: any, track: number, index: number, id: string }[]} */
  const list = [];
  /** @type {Map<string, { clip: any, track: number, index: number, id: string }>} */
  const map = new Map();
  const v = normalizeValue(value);
  v.tracks.forEach((track, t) => {
    (Array.isArray(track?.clips) ? track.clips : []).forEach((clip, i) => {
      const id = String(clip?.id ?? '');
      if (!id) return;
      const entry = { clip, track: t, index: i, id };
      list.push(entry);
      if (!map.has(id)) map.set(id, entry);
    });
  });
  return { list, map, value: v };
}

/** Canonical clip fields (raw, without id), as `{key: {value, present}}`? Plain objects. */
const num = (/** @type {unknown} */ v, /** @type {number} */ fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const sourceStartOf = (/** @type {any} */ clip) => (Array.isArray(clip?.time) && clip.time.length ? num(clip.time[0], 0) : 0);
const sourceEndOf = (/** @type {any} */ clip) => (Array.isArray(clip?.time) && clip.time.length >= 2 && Number.isFinite(Number(clip.time[1])) ? Number(clip.time[1]) : null);
const atOf = (/** @type {any} */ clip) => num(clip?.at, 0);
const rawSpeedOf = (/** @type {any} */ clip) => (clip?.speed === undefined ? 1 : num(clip.speed, 1));
const volumeOf = (/** @type {any} */ clip) => (clip?.volume === undefined ? 1 : num(clip.volume, 1));

/** Timeline extent of a clip, or null when its length cannot be known (a page without duration, an open-ended video). */
function spanOf(/** @type {any} */ clip) {
  const at = atOf(clip);
  if (!clip || typeof clip !== 'object') return null;
  try {
    const speed = clipSpeed(clip);
    const start = sourceStartOf(clip);
    const end = sourceEndOf(clip);
    let length;
    if (end != null) length = (end - start) / speed;
    else if (kindOf(clip) === 'still' || kindOf(clip) === 'page') length = null;
    else return null;
    if (!(length != null && Number.isFinite(length) && length >= 0)) return null;
    return { at, end: at + length, length, speed, sourceStart: start, sourceEnd: end };
  } catch {
    return null;
  }
}

/** Subtract interval b from interval a. @returns {[number, number][]} */
function subtractInterval(/** @type {[number, number]} */ a, /** @type {[number, number]} */ b) {
  if (b[1] <= a[0] + EPS || b[0] >= a[1] - EPS) return [[a[0], a[1]]];
  const out = [];
  if (b[0] > a[0] + EPS) out.push([a[0], Math.min(b[0], a[1])]);
  if (b[1] < a[1] - EPS) out.push([Math.max(b[1], a[0]), a[1]]);
  return /** @type {[number, number][]} */ (out.filter(([x, y]) => y - x > 1e-6));
}

/** Symmetric difference of two intervals → list of changed timeline ranges. */
function symmetricDifference(/** @type {[number, number] | null} */ a, /** @type {[number, number] | null} */ b) {
  if (a && !b) return [a];
  if (!a && b) return [b];
  if (!a || !b) return [];
  return [...subtractInterval(a, b), ...subtractInterval(b, a)];
}

/** Merge and round ranges. @param {[number, number][]} ranges */
export function mergeRanges(ranges) {
  const sorted = ranges
    .map(([a, b]) => /** @type {[number, number]} */ ([roundSec(Math.min(a, b), 6), roundSec(Math.max(a, b), 6)]))
    .filter(([a, b]) => b - a > 1e-6)
    .sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  /** @type {[number, number][]} */
  const out = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + 1e-6) last[1] = Math.max(last[1], r[1]);
    else out.push([...r]);
  }
  return out;
}

/** Whole-film timeline extent from clip spans. @param {any} value */
function filmExtent(value) {
  const spans = flatten(value).list.map((e) => spanOf(e.clip)).filter(Boolean);
  if (!spans.length) return null;
  return [0, Math.max(...spans.map((s) => s.end))];
}

/** Track-level flags/captions for diffing. */
function trackView(/** @type {any} */ track, /** @type {number} */ index) {
  const t = track && typeof track === 'object' ? track : {};
  return {
    index,
    locked: Boolean(t.locked),
    hidden: Boolean(t.hidden),
    muted: Boolean(t.muted),
    attrs: t.attrs && typeof t.attrs === 'object' ? t.attrs : null,
    captions: t.captions && typeof t.captions === 'object' ? t.captions : null,
    clipIds: (Array.isArray(t.clips) ? t.clips : []).map((c) => String(c?.id ?? '')).filter(Boolean),
  };
}

/**
 * Raw diff used internally to build the unified `changed[]` entries. Returns raw field pairs keyed by clip id plus
 * class summaries (SPEC-031 §6.2, SPEC-024 §5.5).
 * @param {any} beforeValue
 * @param {any} afterValue
 */
function rawDiffFilm(beforeValue, afterValue) {
  const before = normalizeValue(beforeValue);
  const after = normalizeValue(afterValue);
  const b = flatten(before);
  const a = flatten(after);
  /** @type {any[]} */
  const changed = [];
  const classes = {
    removed: /** @type {any[]} */ ([]),
    replaced: /** @type {any[]} */ ([]),
    muted: /** @type {any[]} */ ([]),
    shortened: /** @type {any[]} */ ([]),
    moved: /** @type {any[]} */ ([]),
    added: /** @type {any[]} */ ([]),
    retimed: /** @type {any[]} */ ([]),
    kept: /** @type {any[]} */ ([]),
  };
  /** @type {[number, number][]} */
  const ranges = [];
  /** @type {any[]} */
  const reasons = [];
  /** @type {Set<string>} */
  const touched = new Set();
  let fullWiden = false;
  const widen = (/** @type {string} */ code, /** @type {string} */ message, /** @type {any} */ extra = {}) => {
    fullWiden = true;
    reasons.push({ code, message, ...extra });
  };
  const addRange = (/** @type {any} */ span) => { if (span) ranges.push([span.at, span.end]); };

  /* clips in after order, then clips only in before */
  const order = [...a.list.map((e) => e.id), ...b.list.map((e) => e.id).filter((id) => !a.map.has(id))];
  for (const id of order) {
    const old = b.map.get(id);
    const cur = a.map.get(id);
    if (old && !cur) {
      const span = spanOf(old.clip);
      touched.add(id);
      changed.push({ clipId: id, removed: [structuredClone(old.clip), null] });
      classes.removed.push({ clipId: id, src: old.clip.src, track: old.track, timelineRange: span ? [roundSec(span.at, 6), roundSec(span.end, 6)] : null });
      if (span) addRange(span); else widen('range-unknown', `cannot bound the duration of removed clip "${id}"`, { clipId: id });
      continue;
    }
    if (!old && cur) {
      const span = spanOf(cur.clip);
      touched.add(id);
      changed.push({ clipId: id, added: [null, structuredClone(cur.clip)] });
      classes.added.push({ clipId: id, src: cur.clip.src, track: cur.track, timelineRange: span ? [roundSec(span.at, 6), roundSec(span.end, 6)] : null });
      if (span) addRange(span); else widen('range-unknown', `cannot bound the duration of added clip "${id}"`, { clipId: id });
      continue;
    }
    if (!old || !cur) continue;
    const oc = /** @type {any} */ (old.clip);
    const nc = /** @type {any} */ (cur.clip);
    /** @type {Record<string, unknown>} */
    const entry = {};

    /* src / replacement */
    const srcChanged = oc.src !== nc.src;
    if (srcChanged) entry.src = [clone(oc.src), clone(nc.src)];
    /* canonical timing / audio fields */
    const oStart = sourceStartOf(oc), nStart = sourceStartOf(nc);
    const oEnd = sourceEndOf(oc), nEnd = sourceEndOf(nc);
    if (oStart !== nStart) entry.sourceStart = [oStart, nStart];
    if (oEnd !== nEnd) entry.sourceEnd = [oEnd, nEnd];
    const oAt = atOf(oc), nAt = atOf(nc);
    if (oAt !== nAt) entry.at = [oAt, nAt];
    const oRawSpeed = rawSpeedOf(oc), nRawSpeed = rawSpeedOf(nc);
    if (oRawSpeed !== nRawSpeed) entry.speed = [oRawSpeed, nRawSpeed];
    const oVol = volumeOf(oc), nVol = volumeOf(nc);
    if (oVol !== nVol) entry.volume = [oVol, nVol];
    if (old.track !== cur.track) entry.track = [old.track, cur.track];
    if (!same(oc.time, nc.time) && !('sourceStart' in entry) && !('sourceEnd' in entry)) entry.time = [clone(oc.time ?? null), clone(nc.time ?? null)];
    if (!same(oc.sound, nc.sound)) entry.sound = [clean(oc.sound), clean(nc.sound)];
    if (!same(oc.disabled, nc.disabled)) entry.disabled = [clean(oc.disabled), clean(nc.disabled)];
    if (!same(oc.at, nc.at) && !('at' in entry)) entry.at = [clean(oc.at), clean(nc.at)];

    /* remaining raw fields not covered by canonical names */
    const handled = new Set(['id', 'src', 'time', 'at', 'speed', 'volume', 'sound', 'disabled', 'overrides']);
    const keys = [...new Set([...Object.keys(oc), ...Object.keys(nc)])].filter((k) => !handled.has(k));
    for (const key of keys) {
      const ov = key in oc ? oc[key] : null;
      const nv = key in nc ? nc[key] : null;
      if (!same(ov, nv)) entry[key] = [clean(ov), clean(nv)];
    }
    /* fade lives inside overrides; report it by its canonical name when it changed */
    const oFade = clipFade(oc), nFade = clipFade(nc);
    if (!same(oFade, nFade)) entry.fade = [clone(oFade ?? null), clone(nFade ?? null)];
    if (!same(oc.overrides, nc.overrides) && !('fade' in entry)) entry.overrides = [clean(oc.overrides), clean(nc.overrides)];
    else if (!same(oc.overrides, nc.overrides) && 'fade' in entry) entry.overrides = [clean(oc.overrides), clean(nc.overrides)];

    const fieldChanged = Object.keys(entry).length > 0;
    if (!fieldChanged) {
      classes.kept.push({ clipId: id });
      continue;
    }
    touched.add(id);
    changed.push({ clipId: id, ...entry });

    /* classes per SPEC-024 §5.5 */
    const spanOld = spanOf(oc);
    const spanNew = spanOf(nc);
    if (srcChanged) classes.replaced.push({ clipId: id, from: oc.src ?? null, to: nc.src ?? null, timelineRange: spanNew ? [roundSec(spanNew.at, 6), roundSec(spanNew.end, 6)] : null });
    if (oVol !== 0 && nVol === 0) classes.muted.push({ clipId: id, reason: 'volume', from: oVol, to: nVol });
    const oldTrack = before.tracks[old.track];
    const newTrack = after.tracks[cur.track];
    if (old.track === cur.track) {
      if (!oldTrack?.muted && newTrack?.muted) classes.muted.push({ clipId: id, reason: 'track-muted', track: cur.track });
      if (!oldTrack?.hidden && newTrack?.hidden) classes.muted.push({ clipId: id, reason: 'track-hidden', track: cur.track });
    } else {
      if (newTrack?.muted) classes.muted.push({ clipId: id, reason: 'track-muted', track: cur.track });
      if (newTrack?.hidden) classes.muted.push({ clipId: id, reason: 'track-hidden', track: cur.track });
      classes.moved.push({ clipId: id, at: [oAt, nAt], track: [old.track, cur.track] });
    }
    if (old.track === cur.track && oAt !== nAt) classes.moved.push({ clipId: id, at: [oAt, nAt], track: [old.track, cur.track] });
    const widthOld = oEnd != null ? oEnd - oStart : null;
    const widthNew = nEnd != null ? nEnd - nStart : null;
    const lengthOld = spanOld ? spanOld.length : null;
    const lengthNew = spanNew ? spanNew.length : null;
    if ((widthOld != null && widthNew != null && widthNew < widthOld - 1e-6) || (lengthOld != null && lengthNew != null && lengthNew < lengthOld - 1e-6)) {
      classes.shortened.push({ clipId: id, source: widthOld != null && widthNew != null ? [roundSec(widthOld, 6), roundSec(widthNew, 6)] : null, length: lengthOld != null && lengthNew != null ? [roundSec(lengthOld, 6), roundSec(lengthNew, 6)] : null });
    }
    if (oRawSpeed !== nRawSpeed) classes.retimed.push({ clipId: id, from: oRawSpeed, to: nRawSpeed });

    /* changed timeline window: symmetric difference of the old and new coverage; if same coverage, use the span */
    const diffRanges = symmetricDifference(spanOld ? [spanOld.at, spanOld.end] : null, spanNew ? [spanNew.at, spanNew.end] : null);
    if (diffRanges.length) ranges.push(...diffRanges);
    else if (spanNew) ranges.push([spanNew.at, spanNew.end]);
    else if (spanOld) ranges.push([spanOld.at, spanOld.end]);
    else widen('range-unknown', `cannot bound the duration of changed clip "${id}"`, { clipId: id });
  }

  /* stage */
  const bs = normalizeValue(before).stage ?? { w: 0, h: 0 };
  const as = normalizeValue(after).stage ?? { w: 0, h: 0 };
  if (bs.w !== as.w || bs.h !== as.h) {
    changed.push({ clipId: null, stage: [{ w: bs.w, h: bs.h }, { w: as.w, h: as.h }] });
    widen('global-stage', 'a stage change affects the whole picture');
  }

  /* keyframes */
  const bk = before.keyframes ?? {};
  const ak = after.keyframes ?? {};
  /** @type {Record<string, [unknown, unknown]>} */
  const kfChanged = {};
  for (const name of [...new Set([...Object.keys(bk), ...Object.keys(ak)])].sort()) {
    if (!same(bk[name], ak[name])) kfChanged[name] = [clean(bk[name]), clean(ak[name])];
  }
  if (Object.keys(kfChanged).length) {
    changed.push({ clipId: null, keyframes: kfChanged });
    widen('global-keyframes', `keyframe changes (${Object.keys(kfChanged).join(', ')}) may affect any time on the timeline`, { names: Object.keys(kfChanged) });
  }

  /* tracks: flags, attrs, captions; clip additions/removals already handled by clip loop */
  const maxTracks = Math.max(before.tracks.length, after.tracks.length);
  /** @type {any[]} */
  const captionChanges = [];
  const capped = Math.min(before.tracks.length, after.tracks.length);
  for (let i = 0; i < capped; i++) {
    const bt = trackView(before.tracks[i], i);
    const at = trackView(after.tracks[i], i);
    /* only report track-level flags when the track itself is the same lane (match by caption src or common clips) */
    const common = bt.clipIds.filter((id) => at.clipIds.includes(id));
    const sameLane = (bt.captions && at.captions && bt.captions.src === at.captions.src)
      || (bt.captions && at.captions && bt.captions.src !== at.captions.src)
      || common.length > 0
      || (!bt.captions && !at.captions && (bt.clipIds.length === 0 || at.clipIds.length === 0 || common.length > 0));
    if (bt.captions && at.captions && !same(bt.captions, at.captions) && bt.captions.src === at.captions.src) {
      captionChanges.push({ clipId: null, track: i, captions: [clone(bt.captions), clone(at.captions)] });
    }
    if (!sameLane) continue;
    for (const field of ['locked', 'hidden', 'muted']) {
      if (bt[field] !== at[field]) {
        changed.push({ clipId: null, track: i, [field]: [bt[field], at[field]] });
        if (field === 'hidden' || field === 'muted') {
          for (const e of a.list.filter((x) => x.track === i)) {
            const span = spanOf(e.clip);
            if (span) ranges.push([span.at, span.end]);
          }
        }
      }
    }
    if (!same(bt.attrs, at.attrs)) changed.push({ clipId: null, track: i, attrs: [clean(bt.attrs), clean(at.attrs)] });
  }
  /* caption tracks added / removed / moved */
  const beforeCaps = before.tracks.map((t, i) => ({ src: t?.captions?.src, t, i })).filter((x) => x.src);
  const afterCaps = after.tracks.map((t, i) => ({ src: t?.captions?.src, t, i })).filter((x) => x.src);
  const beforeCapSrcs = new Set(beforeCaps.map((x) => x.src));
  const afterCapSrcs = new Set(afterCaps.map((x) => x.src));
  for (const cap of afterCaps) {
    const old = beforeCaps.find((x) => x.src === cap.src);
    if (!old) captionChanges.push({ clipId: null, track: cap.i, captions: [null, clone(cap.t.captions)] });
    else if (old.i !== cap.i) captionChanges.push({ clipId: null, captions: [clone(old.t.captions), clone(cap.t.captions)], track: [old.i, cap.i] });
  }
  for (const cap of beforeCaps) {
    if (!afterCapSrcs.has(cap.src)) captionChanges.push({ clipId: null, track: cap.i, captions: [clone(cap.t.captions), null] });
  }
  if (captionChanges.length) {
    changed.push(...captionChanges);
    widen('captions-changed', 'caption track changes bind across the timeline');
  }
  void maxTracks;

  /* unchanged bindings: clip ids in both with no changed field, then unchanged caption srcs */
  /** @type {string[]} */
  const unchangedBindings = [];
  for (const e of b.list) {
    if (!a.map.has(e.id)) continue;
    if (!touched.has(e.id)) unchangedBindings.push(e.id);
  }
  for (const cap of beforeCaps) {
    const cur = afterCaps.find((x) => x.src === cap.src);
    if (cur && same(cap.t.captions, cur.t.captions)) unchangedBindings.push(String(cap.src));
  }

  let affectedRanges = mergeRanges(ranges);
  if (fullWiden) {
    const extent = filmExtent(after) ?? filmExtent(before);
    if (extent && extent[1] > 0) affectedRanges = mergeRanges([...affectedRanges, extent]);
  }

  const noChange = changed.length === 0;
  return {
    rawChanged: changed,
    classes,
    affectedRanges: noChange ? [] : affectedRanges,
    unchangedBindings,
    noChange,
    reasons,
  };
}

/** Timeline range of one clip as `[start, end]`, or null when its duration is unknown. */
function spanRange(/** @type {any} */ clip) {
  const span = spanOf(clip);
  return span ? /** @type {[number, number]} */ ([roundSec(span.at, 6), roundSec(span.end, 6)]) : null;
}

/** Union timeline range of all clips on one track, or null when empty/unbounded. */
function trackRange(/** @type {any} */ value, /** @type {number} */ index) {
  const track = normalizeValue(value).tracks[index];
  const spans = (Array.isArray(track?.clips) ? track.clips : []).map((/** @type {any} */ clip) => spanOf(clip)).filter(Boolean);
  if (!spans.length) return null;
  return /** @type {[number, number]} */ ([
    roundSec(Math.min(...spans.map((s) => s.at)), 6),
    roundSec(Math.max(...spans.map((s) => s.end)), 6),
  ]);
}

/** Overrides with the clip's own fade removed, for comparing non-fade override differences. */
function overridesWithoutFade(/** @type {any} */ overrides) {
  if (!Array.isArray(overrides)) return overrides == null ? [] : overrides;
  /** @type {any[]} */
  const out = [];
  for (const item of overrides) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) { out.push(clone(item)); continue; }
    if (item.at !== undefined) { out.push(clone(item)); continue; }
    const { fade: _fade, ...rest } = item;
    if (Object.keys(rest).length) out.push(clone(rest));
  }
  return out;
}

/** Map a raw clip field key to the unified `class` value (SPEC-032 §5.7). */
function clipFieldClass(/** @type {string} */ key, /** @type {unknown} */ before, /** @type {unknown} */ after) {
  switch (key) {
    case 'src': return 'replaced';
    case 'volume': return before !== 0 && after === 0 ? 'muted' : 'volume';
    case 'fade': return 'fade';
    case 'speed': return 'speed';
    case 'sourceStart':
    case 'sourceEnd':
    case 'time': return 'source-range';
    case 'at':
    case 'track': return 'moved';
    default: return 'field';
  }
}

/** Caption track changes derived from before/after caption tracks by source reference. */
function captionChangedEntries(/** @type {any} */ before, /** @type {any} */ after) {
  /** @type {{ i: number, src: string, captions: any }[]} */
  const bCaps = [];
  /** @type {{ i: number, src: string, captions: any }[]} */
  const aCaps = [];
  before.tracks.forEach((/** @type {any} */ t, /** @type {number} */ i) => {
    if (t?.captions?.src) bCaps.push({ i, src: String(t.captions.src), captions: clean(t.captions) });
  });
  after.tracks.forEach((/** @type {any} */ t, /** @type {number} */ i) => {
    if (t?.captions?.src) aCaps.push({ i, src: String(t.captions.src), captions: clean(t.captions) });
  });
  const bBySrc = new Map(bCaps.map((c) => [c.src, c]));
  const used = new Set();
  /** @type {any[]} */
  const out = [];
  for (const a of aCaps) {
    const b = bBySrc.get(a.src);
    if (!b) {
      const sameIndex = bCaps.find((x) => x.i === a.i && !used.has(x.src));
      if (sameIndex) {
        used.add(sameIndex.src);
        out.push({ clipId: null, track: a.i, property: 'captions.src', before: sameIndex.src, after: a.src, class: 'captions', range: null });
      } else {
        out.push({ clipId: null, track: a.i, property: 'captions.src', before: null, after: a.src, class: 'captions', range: null });
      }
      continue;
    }
    used.add(b.src);
    if (b.i !== a.i) {
      out.push({ clipId: null, track: a.i, property: 'track', before: b.i, after: a.i, class: 'captions', range: null });
    }
    if (!same(b.captions, a.captions)) {
      out.push({ clipId: null, track: a.i, property: 'captions', before: b.captions, after: a.captions, class: 'captions', range: null });
    }
  }
  for (const b of bCaps) {
    if (used.has(b.src)) continue;
    out.push({ clipId: null, track: b.i, property: 'captions.src', before: b.src, after: null, class: 'captions', range: null });
  }
  return out;
}

/** Normalize raw diff entries into the unified `changed[]` schema (SPEC-032 §5.7). */
function unifyChanged(/** @type {any[]} */ rawChanged, /** @type {any} */ beforeValue, /** @type {any} */ afterValue) {
  const before = normalizeValue(beforeValue);
  const after = normalizeValue(afterValue);
  const b = flatten(before);
  const a = flatten(after);
  /** @type {any[]} */
  const out = [];
  for (const entry of rawChanged ?? []) {
    if (!entry || typeof entry !== 'object') continue;
    if ('removed' in entry && Array.isArray(entry.removed)) {
      const old = entry.removed[0];
      const oldEntry = b.map.get(entry.clipId);
      out.push({
        clipId: entry.clipId ?? null,
        track: oldEntry ? oldEntry.track : null,
        property: 'clip',
        before: clean(old),
        after: null,
        class: 'removed',
        range: spanRange(old),
      });
      continue;
    }
    if ('added' in entry && Array.isArray(entry.added)) {
      const cur = entry.added[1];
      const curEntry = a.map.get(entry.clipId);
      out.push({
        clipId: entry.clipId ?? null,
        track: curEntry ? curEntry.track : null,
        property: 'clip',
        before: null,
        after: clean(cur),
        class: 'added',
        range: spanRange(cur),
      });
      continue;
    }
    if (typeof entry.clipId === 'string') {
      const oldEntry = b.map.get(entry.clipId);
      const curEntry = a.map.get(entry.clipId);
      const oldClip = oldEntry?.clip ?? null;
      const newClip = curEntry?.clip ?? oldClip;
      const track = curEntry ? curEntry.track : oldEntry ? oldEntry.track : null;
      const range = spanRange(newClip) ?? spanRange(oldClip);
      const hasFade = Array.isArray(entry.fade);
      for (const [key, pair] of Object.entries(entry)) {
        if (key === 'clipId' || !Array.isArray(pair) || pair.length !== 2) continue;
        if (key === 'overrides' && hasFade) {
          if (same(overridesWithoutFade(pair[0]), overridesWithoutFade(pair[1]))) continue;
        }
        out.push({
          clipId: entry.clipId,
          track,
          property: key,
          before: clean(pair[0]),
          after: clean(pair[1]),
          class: clipFieldClass(key, pair[0], pair[1]),
          range,
        });
      }
      continue;
    }
    /* track-level entries: stage, keyframes, track flags/attrs; caption raw entries rebuild below */
    if ('stage' in entry && Array.isArray(entry.stage)) {
      out.push({
        clipId: null, track: null, property: 'stage',
        before: clean(entry.stage[0]), after: clean(entry.stage[1]), class: 'stage', range: null,
      });
    }
    if (entry.keyframes && typeof entry.keyframes === 'object') {
      for (const [name, pair] of Object.entries(entry.keyframes)) {
        if (!Array.isArray(pair) || pair.length !== 2) continue;
        out.push({
          clipId: null, track: null, property: `keyframes.${name}`,
          before: clean(pair[0]), after: clean(pair[1]), class: 'keyframes', range: null,
        });
      }
    }
    const trackIndex = typeof entry.track === 'number' ? entry.track : null;
    for (const key of ['locked', 'hidden', 'muted']) {
      if (!Array.isArray(entry[key]) || entry[key].length !== 2) continue;
      const cls = key === 'muted' ? 'muted' : 'track';
      const range = key === 'locked' ? null : (trackRange(after, trackIndex ?? -1) ?? trackRange(before, trackIndex ?? -1));
      out.push({
        clipId: null, track: trackIndex, property: key,
        before: clean(entry[key][0]), after: clean(entry[key][1]), class: cls, range,
      });
    }
    if (Array.isArray(entry.attrs) && entry.attrs.length === 2) {
      out.push({
        clipId: null, track: trackIndex, property: 'attrs',
        before: clean(entry.attrs[0]), after: clean(entry.attrs[1]), class: 'track', range: null,
      });
    }
  }
  out.push(...captionChangedEntries(before, after));
  return out;
}

/**
 * Unified changed-entry list for one before/after pair (SPEC-032 §5.7). `ops` is accepted for call-site symmetry.
 * Each item: `{ clipId, track, property, before, after, class, range }`.
 * @param {any} beforeValue
 * @param {any} afterValue
 * @param {any[]} [ops]
 */
export function changedEntries(beforeValue, afterValue, ops = []) {
  void ops;
  const raw = rawDiffFilm(beforeValue, afterValue);
  return unifyChanged(raw.rawChanged, beforeValue, afterValue);
}

/**
 * Compare two readback FilmValues by clip id, track, caption, stage and keyframes (SPEC-031 §6.2, SPEC-024 §5.5,
 * SPEC-032 §5.7). `changed` is the unified property-level entry list.
 * @param {FilmValue} beforeValue
 * @param {FilmValue} afterValue
 */
export function diffFilm(beforeValue, afterValue) {
  const raw = rawDiffFilm(beforeValue, afterValue);
  return {
    changed: unifyChanged(raw.rawChanged, beforeValue, afterValue),
    classes: raw.classes,
    affectedRanges: raw.noChange ? [] : raw.affectedRanges,
    unchangedBindings: raw.unchangedBindings,
    noChange: raw.noChange,
    reasons: raw.reasons,
  };
}

/** Clone helper that keeps plain JSON and null for undefined. */
function clone(/** @type {unknown} */ v) { return v === undefined ? null : structuredClone(v); }

/* ── protected projections ───────────────────────────────────────────────── */

/** Semantic projection of one clip for preserve/gate checks. */
function clipProjection(/** @type {any} */ clip, /** @type {number} */ trackIndex, /** @type {any} */ track) {
  const time = Array.isArray(clip?.time) ? clip.time.slice(0, 2) : null;
  const span = spanOf(clip);
  return {
    src: clip?.src ?? null,
    at: atOf(clip),
    time: time ? [...time] : null,
    speed: clipSpeed(clip),
    rawSpeed: rawSpeedOf(clip),
    volume: volumeOf(clip),
    fade: clipFade(clip) ?? null,
    sound: Boolean(clip?.sound),
    disabled: Boolean(clip?.disabled),
    track: trackIndex,
    timelineRange: span ? [roundSec(span.at, 6), roundSec(span.end, 6)] : null,
    trackFlags: { muted: Boolean(track?.muted), hidden: Boolean(track?.hidden), locked: Boolean(track?.locked) },
  };
}

/** Find a clip's entry. */
function entryOf(/** @type {any} */ value, /** @type {string} */ id) {
  return flatten(value).map.get(id) ?? null;
}

/** Normalized project-relative path (slashes, no leading ./). */
const normPath = (/** @type {unknown} */ p) => String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '');

/**
 * Semantic projection of protected items: named clips (`ids`) and declared files (`paths`). Used by gate/undo to
 * verify a protected binding is unchanged, independent of formatting or unrelated edits.
 * @param {FilmValue} value
 * @param {{ ids?: string[], paths?: string[] }} [o]
 */
export function preserveProjection(value, { ids = [], paths = [] } = {}) {
  const flat = flatten(value);
  /** @type {Record<string, any>} */
  const clips = {};
  for (const id of ids) {
    const e = flat.map.get(id);
    if (!e) { clips[id] = null; continue; }
    clips[id] = clipProjection(e.clip, e.track, flat.value.tracks[e.track]);
  }
  /** @type {Record<string, any>} */
  const files = {};
  for (const path of paths) {
    const p = normPath(path);
    /** @type {any[]} */
    const captions = [];
    flat.value.tracks.forEach((track, i) => {
      const src = track?.captions?.src;
      if (src && normPath(src) === p) {
        captions.push({ track: i, kind: track.captions.kind ?? null, srclang: track.captions.srclang ?? null, label: track.captions.label ?? null, hidden: Boolean(track.hidden), locked: Boolean(track.locked) });
      }
    });
    /** @type {any[]} */
    const refs = [];
    for (const e of flat.list) {
      if (e.clip?.src && normPath(e.clip.src) === p) {
        refs.push({ clipId: e.id, track: e.track, at: atOf(e.clip), time: Array.isArray(e.clip.time) ? [...e.clip.time] : null, speed: clipSpeed(e.clip), volume: volumeOf(e.clip), sound: Boolean(e.clip.sound) });
      }
    }
    files[p] = { bound: captions.length > 0 || refs.length > 0, captions, clips: refs };
  }
  return { clips, files };
}

/* ── gate ────────────────────────────────────────────────────────────────── */

/** Normalize a timeline range from [a,b] or "a:b" or {from,to}. */
function rangeNorm(/** @type {any} */ input, /** @type {string} */ where) {
  if (Array.isArray(input) && input.length === 2) return parseRange(`${input[0]}:${input[1]}`, where);
  if (input && typeof input === 'object' && 'from' in input && 'to' in input) return parseRange(`${input.from}:${input.to}`, where);
  return parseRange(input, where);
}

/** Map a timeline time on a clip to source seconds; null when not on it. */
function sourceAtTime(/** @type {any} */ clip, /** @type {number} */ timelineTime) {
  const span = spanOf(clip);
  if (!span) return null;
  if (timelineTime < span.at - 1e-6 || timelineTime > span.end + 1e-6) return null;
  return span.sourceStart + (timelineTime - span.at) * span.speed;
}

/** Map a source time on a clip to timeline seconds; null when not on it. Open-ended clips cover to infinity. */
function timeAtSource(/** @type {any} */ clip, /** @type {number} */ sourceTime) {
  if (!clip || typeof clip !== 'object') return null;
  const start = sourceStartOf(clip);
  const end = sourceEndOf(clip);
  if (sourceTime < start - 1e-6 || (end != null && sourceTime > end + 1e-6)) return null;
  return atOf(clip) + (sourceTime - start) / clipSpeed(clip);
}

/** Source interval a clip covers in its source file: `[start, end]`, end `Infinity` when open-ended. */
function sourceCoverageOf(/** @type {any} */ clip) {
  const end = sourceEndOf(clip);
  return /** @type {[number, number]} */ ([sourceStartOf(clip), end == null ? Number.POSITIVE_INFINITY : end]);
}

/** Whether an audio-contributing clip is audible (sound clip or video volume > 0). */
function audible(/** @type {any} */ clip, /** @type {any} */ track) {
  if (!clip || track?.muted || track?.hidden) return false;
  const kind = kindOf(clip);
  if (kind === 'sound') return true;
  if (kind === 'video' || kind === 'still' || kind === 'page') {
    /* a video contributes sound when its volume is non-zero; stills/pages have no audio of their own */
    return kind === 'video' && volumeOf(clip) !== 0;
  }
  return false;
}

/** Semantic audio contributor projection over a timeline window. */
function mixProjection(/** @type {any} */ value, /** @type {[number, number]} */ window, /** @type {Set<string>} */ ignore) {
  const flat = flatten(value);
  /** @type {Map<string, any>} */
  const out = new Map();
  for (const e of flat.list) {
    if (ignore.has(e.id)) continue;
    const track = flat.value.tracks[e.track];
    if (!audible(e.clip, track)) continue;
    const span = spanOf(e.clip);
    if (!span) return { unverified: true, clips: [], reason: `cannot bound clip "${e.id}"` };
    if (span.end <= window[0] + 1e-6 || span.at >= window[1] - 1e-6) continue;
    out.set(e.id, {
      src: e.clip.src ?? null,
      at: atOf(e.clip),
      time: Array.isArray(e.clip.time) ? e.clip.time.slice(0, 2) : null,
      speed: clipSpeed(e.clip),
      rawSpeed: rawSpeedOf(e.clip),
      volume: volumeOf(e.clip),
      fade: clipFade(e.clip) ?? null,
      trackMuted: Boolean(track?.muted),
      trackHidden: Boolean(track?.hidden),
    });
  }
  return { unverified: false, clips: [...out.entries()].sort(([a], [b]) => a.localeCompare(b)) };
}

/**
 * Check that changes stay inside the allowed scope, preserve requirements hold, locked tracks are untouched and
 * roles/references are respected (SPEC-031 §6.2, SPEC-024 §5.5).
 * @param {{
 *   baseValue: FilmValue, afterValue: FilmValue, diff?: any,
 *   scope?: any, protect?: any, requirements?: any, lockedTracks?: (number | { track: number })[], authorization?: any,
 *   depsChanges?: (string | { path: string })[], deps?: any, changedDeps?: string[]
 * }} args
 */
export function checkGate(args) {
  const baseValue = normalizeValue(args.baseValue);
  const afterValue = normalizeValue(args.afterValue);
  const diff = args.diff ?? diffFilm(baseValue, afterValue);
  const affectedRanges = diff.affectedRanges ?? [];
  /** @type {any[]} */
  const violations = [];
  /** @type {[number, number][]} */
  let outsideRanges = [];
  const scope = args.scope ?? null;

  /* 1. scope: allowed timeline window and/or allowed clips */
  if (scope) {
    let scopeRange = null;
    if (Array.isArray(scope) || typeof scope === 'string') scopeRange = rangeNorm(scope, 'scope');
    else if (scope.range != null) scopeRange = rangeNorm(scope.range, 'scope.range');
    if (scopeRange) {
      /** @type {[number, number][]} */
      const outside = [];
      for (const r of affectedRanges) outside.push(...subtractInterval(r, scopeRange));
      outsideRanges = mergeRanges(outside);
      if (outsideRanges.length) {
        violations.push({
          code: 'out-of-scope',
          message: `changes fall outside the allowed range [${roundSec(scopeRange[0], 6)}, ${roundSec(scopeRange[1], 6)}]: ${outsideRanges.map(([a, b]) => `[${roundSec(a, 6)}, ${roundSec(b, 6)}]`).join(', ')}`,
          scopeRange,
          affectedRanges,
          outsideRanges,
        });
      }
    }
    if (scope && !Array.isArray(scope) && Array.isArray(scope.clips) && scope.clips.length) {
      const allowed = new Set(scope.clips.map(String));
      const changedIds = new Set();
      for (const c of diff.changed ?? []) {
        if (c && c.clipId) changedIds.add(String(c.clipId));
        else if (c && c.clipId === null) changedIds.add(null);
      }
      for (const id of changedIds) {
        if (id === null || !allowed.has(id)) {
          violations.push({ code: 'out-of-scope', message: id === null ? 'global film changes are outside the allowed clips' : `clip "${id}" is outside the allowed clips`, clipId: id, allowedClips: [...allowed] });
        }
      }
    }
  }

  /* 2. locked tracks */
  /** @type {Set<number>} */
  const locked = new Set();
  for (const l of args.lockedTracks ?? []) {
    if (typeof l === 'number') locked.add(l);
    else if (l && typeof l === 'object' && typeof l.track === 'number') locked.add(l.track);
  }
  baseValue.tracks.forEach((t, i) => { if (t?.locked) locked.add(i); });
  for (const idx of [...locked].sort((a, b) => a - b)) {
    const beforeTrack = baseValue.tracks[idx];
    const afterTrack = afterValue.tracks[idx];
    if (!same(beforeTrack ?? null, afterTrack ?? null)) {
      violations.push({
        code: 'locked-track',
        message: `Track ${idx + 1} is locked`,
        track: idx + 1,
        trackIndex: idx,
        action: afterTrack == null ? 'removed' : 'changed',
      });
    }
  }

  /* 3. protected requirements */
  /** @type {any[]} */
  let protect = args.protect ?? args.requirements ?? [];
  if (protect && !Array.isArray(protect) && Array.isArray(protect.requirements)) protect = protect.requirements;
  if (!Array.isArray(protect)) protect = [];
  const changedDeps = new Set();
  for (const p of [...(args.depsChanges ?? []), ...(args.changedDeps ?? []), ...(args.deps?.changedPaths ?? []), ...(args.deps?.changed ?? [])]) {
    changedDeps.add(normPath(typeof p === 'string' ? p : p?.path));
  }
  for (const req of protect) {
    if (!req || typeof req !== 'object') continue;
    const kind = String(req.kind ?? '');
    if (kind === 'preserve-audio') {
      const id = String(req.clip ?? req.clipId ?? req.target ?? '');
      const bEntry = entryOf(baseValue, id);
      const aEntry = entryOf(afterValue, id);
      const reqId = req.id ?? id;
      if (!bEntry) {
        violations.push({ code: 'protected-changed', requirementId: reqId, kind, clipId: id, reason: 'clip-missing-before', message: `protected audio clip "${id}" was not in the base film` });
        continue;
      }
      if (!aEntry) {
        violations.push({ code: 'protected-changed', requirementId: reqId, kind, clipId: id, reason: 'clip-missing', message: `protected audio clip "${id}" was removed` });
        continue;
      }
      const beforeProj = clipProjection(bEntry.clip, bEntry.track, baseValue.tracks[bEntry.track]);
      const afterProj = clipProjection(aEntry.clip, aEntry.track, afterValue.tracks[aEntry.track]);
      /** @type {string[]} */
      const changedFields = [];
      const audioFields = ['src', 'volume', 'fade', 'sound', 'speed', 'rawSpeed', 'disabled'];
      for (const f of audioFields) if (!same(beforeProj[f], afterProj[f])) changedFields.push(f);
      const beforeTrackFlags = beforeProj.trackFlags;
      const afterTrackFlags = afterProj.trackFlags;
      if (beforeTrackFlags.muted !== afterTrackFlags.muted) changedFields.push('track.muted');
      if (beforeTrackFlags.hidden !== afterTrackFlags.hidden) changedFields.push('track.hidden');
      if (changedFields.length) {
        violations.push({
          code: 'protected-changed', requirementId: reqId, kind, clipId: id, reason: 'audio-props-changed', fields: changedFields,
          message: `protected audio clip "${id}" changed (${changedFields.join(', ')})`,
          before: beforeProj, after: afterProj,
        });
      }
      /* range coverage + mapping */
      const axis = req.axis ?? req.basis ?? 'source';
      if (req.range != null || req.sourceRange != null) {
        const raw = req.range ?? req.sourceRange;
        const r = rangeNorm(raw, 'protect.range');
        if (axis === 'timeline') {
          const spanB = spanOf(bEntry.clip), spanA = spanOf(aEntry.clip);
          const coversBefore = spanB != null && spanB.at <= r[0] + 1e-6 && spanB.end >= r[1] - 1e-6;
          const coversAfter = spanA != null && spanA.at <= r[0] + 1e-6 && spanA.end >= r[1] - 1e-6;
          if (!coversAfter) {
            violations.push({ code: 'protected-changed', requirementId: reqId, kind, clipId: id, reason: 'range-uncovered', range: r, axis, message: `protected audio clip "${id}" no longer covers timeline range [${r[0]}, ${r[1]}]` });
          } else if (coversBefore) {
            const sb0 = sourceAtTime(bEntry.clip, r[0]), sb1 = sourceAtTime(bEntry.clip, r[1]);
            const sa0 = sourceAtTime(aEntry.clip, r[0]), sa1 = sourceAtTime(aEntry.clip, r[1]);
            if (sb0 == null || sb1 == null || sa0 == null || sa1 == null || Math.abs(sb0 - sa0) > 1e-5 || Math.abs(sb1 - sa1) > 1e-5) {
              violations.push({ code: 'protected-changed', requirementId: reqId, kind, clipId: id, reason: 'source-mapping-changed', range: r, axis, beforeSource: [sb0, sb1], afterSource: [sa0, sa1], message: `protected audio clip "${id}" maps timeline [${r[0]}, ${r[1]}] to a different source range` });
            }
          }
          /* related mix over the required timeline window */
          if (coversBefore && coversAfter) {
            const mB = mixProjection(baseValue, r, new Set([id]));
            const mA = mixProjection(afterValue, r, new Set([id]));
            if (mB.unverified || mA.unverified) {
              violations.push({ code: 'protected-changed', requirementId: reqId, kind, clipId: id, reason: 'mix-unverified', message: `the mix around protected audio clip "${id}" cannot be bounded` });
            } else if (!same(mB.clips, mA.clips)) {
              violations.push({ code: 'protected-changed', requirementId: reqId, kind, clipId: id, reason: 'mix-changed', range: r, before: mB.clips, after: mA.clips, message: `other audio in the protected window [${r[0]}, ${r[1]}] changed` });
            }
          }
        } else {
          const covB = sourceCoverageOf(bEntry.clip), covA = sourceCoverageOf(aEntry.clip);
          const coversB = covB[0] <= r[0] + 1e-6 && covB[1] >= r[1] - 1e-6;
          const coversA = covA[0] <= r[0] + 1e-6 && covA[1] >= r[1] - 1e-6;
          if (!coversA) {
            violations.push({ code: 'protected-changed', requirementId: reqId, kind, clipId: id, reason: 'range-uncovered', range: r, axis: 'source', message: `protected audio clip "${id}" no longer covers source range [${r[0]}, ${r[1]}]` });
          } else if (coversB) {
            const tb0 = timeAtSource(bEntry.clip, r[0]), tb1 = timeAtSource(bEntry.clip, r[1]);
            const ta0 = timeAtSource(aEntry.clip, r[0]), ta1 = timeAtSource(aEntry.clip, r[1]);
            if (tb0 == null || tb1 == null || ta0 == null || ta1 == null || Math.abs(tb0 - ta0) > 1e-5 || Math.abs(tb1 - ta1) > 1e-5) {
              violations.push({ code: 'protected-changed', requirementId: reqId, kind, clipId: id, reason: 'timeline-mapping-changed', range: r, axis: 'source', beforeTimeline: [tb0, tb1], afterTimeline: [ta0, ta1], message: `protected audio clip "${id}" maps source [${r[0]}, ${r[1]}] to a different timeline range` });
            }
            /* related mix over the timeline the protected source covers */
            const tbRange = [Math.min(tb0 ?? Infinity, tb1 ?? Infinity), Math.max(tb0 ?? -Infinity, tb1 ?? -Infinity)];
            if (Number.isFinite(tbRange[0]) && Number.isFinite(tbRange[1]) && tbRange[1] > tbRange[0]) {
              const mB = mixProjection(baseValue, /** @type {[number, number]} */ (tbRange), new Set([id]));
              const mA = mixProjection(afterValue, /** @type {[number, number]} */ (tbRange), new Set([id]));
              if (mB.unverified || mA.unverified) {
                violations.push({ code: 'protected-changed', requirementId: reqId, kind, clipId: id, reason: 'mix-unverified', message: `the mix around protected audio clip "${id}" cannot be bounded` });
              } else if (!same(mB.clips, mA.clips)) {
                violations.push({ code: 'protected-changed', requirementId: reqId, kind, clipId: id, reason: 'mix-changed', range: tbRange, before: mB.clips, after: mA.clips, message: `other audio overlapping protected source [${r[0]}, ${r[1]}] changed` });
              }
            }
          }
        }
      } else {
        /* no range: the whole clip mapping and its surrounding track mix must be unchanged */
        if (!same(beforeProj.volume, afterProj.volume) || !same(beforeProj.fade, afterProj.fade) || beforeProj.timelineRange?.[0] !== afterProj.timelineRange?.[0] || beforeProj.timelineRange?.[1] !== afterProj.timelineRange?.[1]) {
          if (!changedFields.length) violations.push({ code: 'protected-changed', requirementId: reqId, kind, clipId: id, reason: 'audio-mapping-changed', message: `protected audio clip "${id}" changed its placement or mix` });
        }
      }
    } else if (kind === 'preserve-file') {
      const path = normPath(req.path ?? req.file ?? req.src ?? '');
      if (!path) continue;
      const reqId = req.id ?? path;
      const beforeProj = preserveProjection(baseValue, { paths: [path] }).files[path];
      const afterProj = preserveProjection(afterValue, { paths: [path] }).files[path];
      if (!same(beforeProj, afterProj)) {
        violations.push({ code: 'protected-changed', requirementId: reqId, kind, path, reason: 'binding-changed', before: beforeProj, after: afterProj, message: `protected file "${path}" changed its binding` });
      }
      if (changedDeps.has(path)) {
        violations.push({ code: 'protected-changed', requirementId: reqId, kind, path, reason: 'dependency-changed', message: `protected file "${path}" changed on disk` });
      }
    }
  }

  /* 4. roles / references */
  const auth = args.authorization ?? {};
  /** @type {Map<string, string>} */
  const roles = new Map();
  const addRole = (/** @type {string} */ p, /** @type {string} */ role) => { if (p) roles.set(normPath(p), String(role)); };
  if (Array.isArray(auth.roles)) {
    for (const r of auth.roles) if (r && (r.path || r.src)) addRole(r.path ?? r.src, r.role ?? '');
  } else if (auth.roles && typeof auth.roles === 'object') {
    for (const [p, role] of Object.entries(auth.roles)) addRole(p, String(role));
  }
  for (const p of [...(auth.referenceOnly ?? []), ...(scope?.referenceOnly ?? [])]) addRole(p, 'reference');
  /** @type {string[]} */
  const denied = [...(auth.deniedSources ?? []), ...(scope?.deniedSources ?? [])].map(normPath);
  const allowReference = Boolean(auth.allowReference ?? scope?.allowReference ?? false);
  const baseFlat = flatten(baseValue);
  const afterFlat = flatten(afterValue);
  for (const e of afterFlat.list) {
    const src = normPath(e.clip?.src ?? '');
    if (!src) continue;
    const role = roles.get(src);
    if (role === 'reference' && !allowReference) {
      const prior = baseFlat.map.get(e.id);
      const priorSrc = normPath(prior?.clip?.src ?? '');
      const newlyUsed = !prior || priorSrc !== src || prior.track !== e.track || atOf(prior.clip) !== atOf(e.clip);
      if (newlyUsed) {
        violations.push({ code: 'role-denied', clipId: e.id, src, role, message: `"${src}" is reference-only and cannot be used in the film` });
      }
    }
    if (denied.includes(src)) {
      const prior = baseFlat.map.get(e.id);
      const newlyUsed = !prior || normPath(prior.clip?.src ?? '') !== src;
      if (newlyUsed) violations.push({ code: 'role-denied', clipId: e.id, src, reason: 'denied-source', message: `"${src}" is not allowed in the film` });
    }
  }

  return { ok: violations.length === 0, violations, affectedRanges, outsideRanges };
}

/* ── confirm token / ops hash ────────────────────────────────────────────── */

/** Stable hash of an op batch: `sha256:<64hex>` over canonical JSON. */
export function opsHashOf(/** @type {unknown} */ ops) {
  return `sha256:${sha256Hex(canonicalJson(ops))}`;
}

/**
 * Confirmation token binding one batch of ops to one full CAS base hash: first 12 hex of
 * `sha256(baseHash + opsHash)` (SPEC-024 §5.5). It never replaces host authorization.
 * @param {string} baseHash @param {unknown} ops
 */
export function confirmToken(baseHash, ops) {
  if (ops === undefined && baseHash && typeof baseHash === 'object') {
    return sha256Hex(`openfilm.confirm/v1:${canonicalJson(baseHash)}`).slice(0, 12);
  }
  const base = String(baseHash ?? '');
  return sha256Hex(`${base}${opsHashOf(ops)}`).slice(0, 12);
}

/* ── typed inverse ───────────────────────────────────────────────────────── */

/** Fields of a clip other than id (and at, which is restored through move/fields). */
function residualFix(/** @type {any} */ result, /** @type {any} */ before) {
  const r = flatten(result), b = flatten(before);
  /** @type {Op[]} */
  const ops = [];
  for (const [id, old] of b.map) {
    const cur = r.map.get(id);
    if (!cur) continue;
    const oc = /** @type {Record<string, unknown>} */ (old.clip);
    const nc = /** @type {Record<string, unknown>} */ (cur.clip);
    /** @type {Record<string, unknown>} */
    const fields = {};
    for (const key of new Set([...Object.keys(oc), ...Object.keys(nc)])) {
      if (key === 'id') continue;
      if (!same(oc[key], nc[key])) fields[key] = key in oc ? clone(oc[key]) : null;
    }
    if (Object.keys(fields).length) ops.push({ op: 'fields', clip: id, fields });
  }
  const rk = result.keyframes ?? {}, bk = before.keyframes ?? {};
  /** @type {Record<string, string | null>} */
  const set = {};
  for (const name of new Set([...Object.keys(rk), ...Object.keys(bk)])) if (rk[name] !== bk[name]) set[name] = bk[name] ?? null;
  if (Object.keys(set).length) ops.push({ op: 'keyframes', set });
  return ops;
}

/**
 * Typed inverse of a batch: dedicated reverse ops per class (split, track-layout, captions/uncaptions, keyframes,
 * tracks, moves, inserts/removes) plus residuals for post-batch adaptation (fitFades/fitClipLengths/ownMotion).
 * @param {FilmValue} beforeValue @param {Op[]} ops @param {FilmValue} afterValue
 * @returns {{ inverse: Op[], summary: { ops: number, kinds: string[], clips: string[], keyframes: boolean, tracks: boolean } }}
 */
export function inverseForOps(beforeValue, ops, afterValue) {
  if (!Array.isArray(ops)) throw new AutoEditError('undo-unavailable', 'the committed operation has no op list to invert', { exitCode: 1 });
  const before = normalizeValue(beforeValue);
  const after = normalizeValue(afterValue);
  /** @type {Op[]} */
  let base;
  try { base = inverseFromOps(before, after, ops); }
  catch (e) { throw new AutoEditError('undo-unavailable', `cannot invert this operation: ${e instanceof Error ? e.message : String(e)}`, { exitCode: 1 }); }
  let result;
  try { result = base.length ? applyOps(structuredClone(after), base) : structuredClone(after); }
  catch (e) { throw new AutoEditError('undo-unavailable', `inverse does not apply: ${e instanceof Error ? e.message : String(e)}`, { exitCode: 1 }); }
  const residual = residualFix(result, before);
  const inverseOps = [...base, ...residual];
  let final;
  try { final = residual.length ? applyOps(structuredClone(result), residual) : result; }
  catch (e) { throw new AutoEditError('undo-unavailable', `inverse residual does not apply: ${e instanceof Error ? e.message : String(e)}`, { exitCode: 1 }); }
  if (!filmSame(final, before)) {
    throw new AutoEditError('undo-unavailable', 'the generated inverse does not restore the film to its previous value', { exitCode: 1 });
  }
  const f = flatten(before);
  /** @type {Set<string>} */
  const clips = new Set();
  for (const op of ops) {
    if (op && typeof op === 'object') {
      if ('clip' in op && typeof op.clip === 'string') clips.add(op.clip);
      if (op.op === 'split') { for (const e of flatten(after).map.values()) if (!f.map.has(e.id)) clips.add(e.id); }
      if (op.op === 'props' && Array.isArray(op.edits)) for (const e of op.edits) if (e?.clip) clips.add(String(e.clip));
    }
  }
  return {
    inverse: inverseOps,
    summary: {
      ops: inverseOps.length,
      kinds: [...new Set(inverseOps.map((o) => o?.op).filter(Boolean))],
      clips: [...clips],
      keyframes: inverseOps.some((o) => o?.op === 'keyframes'),
      tracks: inverseOps.some((o) => o?.op === 'track' || o?.op === 'track-layout' || o?.op === 'reorder' || o?.op === 'insert' || o?.op === 'move'),
    },
  };
}

/* ── guarded undo planning ───────────────────────────────────────────────── */

/** Compare before/after semantically to list what an undo must restore and guard. */
function affectedModel(/** @type {any} */ before, /** @type {any} */ after) {
  const b = flatten(before), a = flatten(after);
  /** @type {Map<string, { old: any, cur: any, keys: string[] }>} */
  const common = new Map();
  /** @type {string[]} */
  const added = [];
  /** @type {string[]} */
  const removed = [];
  for (const e of a.list) if (!b.map.has(e.id)) added.push(e.id);
  for (const e of b.list) if (!a.map.has(e.id)) removed.push(e.id);
  for (const [id, old] of b.map) {
    const cur = a.map.get(id);
    if (!cur) continue;
    const oc = /** @type {Record<string, unknown>} */ (old.clip);
    const nc = /** @type {Record<string, unknown>} */ (cur.clip);
    const keys = [...new Set([...Object.keys(oc), ...Object.keys(nc)])].filter((k) => k !== 'id' && k !== 'at' && !same(oc[k], nc[k]));
    const atChanged = atOf(oc) !== atOf(nc);
    const trackChanged = old.track !== cur.track;
    if (keys.length || atChanged || trackChanged) common.set(id, { old: { clip: oc, at: atOf(oc), track: old.track }, cur: { clip: nc, at: atOf(nc), track: cur.track }, keys: [...keys, ...(atChanged ? ['at'] : []), ...(trackChanged ? ['track'] : [])] });
  }
  const bk = before.keyframes ?? {}, ak = after.keyframes ?? {};
  /** @type {string[]} */
  const keyframes = [...new Set([...Object.keys(bk), ...Object.keys(ak)])].filter((n) => bk[n] !== ak[n]);
  const bs = before.stage ?? null, as = after.stage ?? null;
  const stageChanged = !same(bs, as);
  /* track-level changes matched by lane identity (caption src or shared clip ids) */
  /** @type {{ beforeIndex: number, afterIndex: number | null, flags: string[], captions?: { kind: 'added' | 'removed' | 'changed', before?: any, after?: any } }[]} */
  const tracks = [];
  const bTracks = before.tracks, aTracks = after.tracks;
  const anchorsOf = (/** @type {any} */ tr, /** @type {any} */ other, /** @type {any} */ trOther) => (Array.isArray(tr?.clips) ? tr.clips : []).map((c) => c?.id).filter((id) => id && (other.map.has(id) || trOther?.clips?.some((c) => c?.id === id)));
  void anchorsOf;
  const bIds = new Set(b.list.map((e) => e.id));
  const aIds = new Set(a.list.map((e) => e.id));
  /** @type {Map<number, number>} */
  const bToA = new Map();
  bTracks.forEach((tr, i) => {
    const src = tr?.captions?.src;
    const own = (tr?.clips ?? []).map((c) => c?.id).filter((id) => aIds.has(id));
    let j = -1;
    if (src) j = aTracks.findIndex((x) => x?.captions?.src === src);
    if (j < 0 && own.length) j = aTracks.findIndex((x) => (x?.clips ?? []).some((c) => own.includes(c?.id)));
    if (j >= 0) bToA.set(i, j);
  });
  for (const [i, j] of bToA) {
    const bt = bTracks[i], at = aTracks[j];
    const flags = ['locked', 'hidden', 'muted'].filter((f) => Boolean(bt?.[f]) !== Boolean(at?.[f]));
    const capB = bt?.captions ?? null, capA = at?.captions ?? null;
    let captions;
    if (capB && capA && !same(capB, capA)) captions = { kind: /** @type {const} */ ('changed'), before: capB, after: capA };
    tracks.push({ beforeIndex: i, afterIndex: j, flags, ...(captions ? { captions } : {}) });
  }
  /* caption tracks added in after */
  aTracks.forEach((tr, j) => {
    if (!tr?.captions?.src) return;
    if (!bTracks.some((x) => x?.captions?.src === tr.captions.src)) {
      tracks.push({ beforeIndex: -1, afterIndex: j, flags: ['hidden', 'locked'].filter((f) => Boolean(tr[f])), captions: { kind: 'added', after: tr.captions } });
    }
  });
  /* caption tracks removed in after */
  bTracks.forEach((tr, i) => {
    if (!tr?.captions?.src) return;
    if (!aTracks.some((x) => x?.captions?.src === tr.captions.src)) {
      tracks.push({ beforeIndex: i, afterIndex: null, flags: ['hidden', 'locked'].filter((f) => Boolean(tr[f])), captions: { kind: 'removed', before: tr.captions } });
    }
  });
  /* track order changed, using lane identities: only a true bijection of the tracks is a reorder */
  /** @type {number[] | null} */
  let trackOrder = null;
  if (bTracks.length === aTracks.length && bToA.size === bTracks.length) {
    const mapped = [...bToA.values()];
    if (new Set(mapped).size === mapped.length && !mapped.every((v, idx) => v === idx)) trackOrder = [...bToA.entries()].map(([bi, ai]) => ({ before: bi, after: ai }));
  }
  return {
    before, after, common, added, removed, keyframes, stageChanged,
    trackFlags: tracks.filter((t) => t.flags.length && t.beforeIndex >= 0 && t.afterIndex != null),
    captions: tracks.filter((t) => t.captions && t.captions.kind !== 'changed'),
    captionChanged: tracks.filter((t) => t.captions?.kind === 'changed'),
    trackOrder,
    bIds, aIds, b, a,
  };
}

/** Current flat entry helper. */
const curEntry = (/** @type {any} */ value, /** @type {string} */ id) => flatten(value).map.get(id) ?? null;

/**
 * Map each track of `after` to its current track index by lane identity (caption file or surviving clips). Extra tracks
 * added after the commit are allowed; an ambiguous or missing lane returns null (fail closed).
 * @param {any} after @param {any} current @returns {Map<number, number> | null}
 */
function afterLaneMap(after, current) {
  const cf = flatten(current);
  const aTracks = after.tracks ?? [], cTracks = current.tracks ?? [];
  if (cTracks.length < aTracks.length) return null;
  const curIds = new Set(cf.list.map((e) => e.id));
  /** @type {Map<number, number>} */
  const map = new Map();
  const used = new Set();
  for (let j = 0; j < aTracks.length; j++) {
    const tr = aTracks[j];
    const src = tr?.captions?.src;
    let k = -1;
    if (src) k = cTracks.findIndex((x) => x?.captions?.src === src);
    if (k < 0) {
      const ids = (tr?.clips ?? []).map((c) => c?.id).filter((id) => id && curIds.has(id));
      if (ids.length) {
        const cands = [];
        cTracks.forEach((x, i) => { if ((x?.clips ?? []).some((c) => ids.includes(c?.id))) cands.push(i); });
        if (cands.length === 1) k = cands[0];
      }
    }
    if (k < 0 || used.has(k)) return null;
    map.set(j, k);
    used.add(k);
  }
  return map;
}

/** Lane identity key of a track, stable across unrelated edits. @param {any} track @param {Set<string>} ids */
function laneKey(track, ids) {
  if (track?.captions?.src) return `captions:${track.captions.src}`;
  const own = (track?.clips ?? []).map((c) => c?.id).filter((id) => id && ids.has(id)).sort();
  return own.length ? `clips:${own.join(',')}` : 'empty';
}

/** Whether a current track layout still shows the after film's track positions for a clip (positional when counts match). */
function expectedTrackOf(/** @type {any} */ current, /** @type {any} */ after, /** @type {string} */ clipId, /** @type {number} */ afterTrack) {
  const cf = flatten(current), af = flatten(after);
  if (cf.value.tracks.length === af.value.tracks.length) {
    /* anchor check: every other after clip that survives must be on the same track index */
    let consistent = true;
    for (const e of af.list) {
      if (e.id === clipId) continue;
      const c = cf.map.get(e.id);
      if (c && c.track !== e.track) { consistent = false; break; }
    }
    if (consistent) return { index: afterTrack, positional: true };
  }
  /* locate the after track through surviving other clips or its caption file */
  const track = af.value.tracks[afterTrack];
  const others = (track?.clips ?? []).map((c) => c?.id).filter((id) => id && id !== clipId && cf.map.has(id));
  /** @type {Set<number>} */
  const candidates = new Set();
  if (track?.captions?.src) {
    cf.value.tracks.forEach((t, i) => { if (t?.captions?.src === track.captions.src) candidates.add(i); });
  }
  if (others.length) {
    const idxs = others.map((id) => cf.map.get(id)?.track).filter((v) => typeof v === 'number');
    if (idxs.length === others.length && idxs.every((v) => v === idxs[0])) candidates.add(/** @type {number} */ (idxs[0]));
  }
  if (candidates.size === 1) return { index: [...candidates][0], positional: false };
  return null;
}

/**
 * Plan a typed undo of one committed operation against the current film (SPEC-031 §6.3, SPEC-024 §5.4).
 * For each affected semantic field: current == post-commit value → restore to before; current == before → skip;
 * otherwise blocked (`undo-blocked`). Unrelated later edits are preserved; whole-film hash equality is never required.
 * @param {{ currentValue: FilmValue, targetOp: any, currentRev?: string, beforeValue?: FilmValue, afterValue?: FilmValue }} args
 * @returns {{ ops: Op[], skipped: any[], blocked: any[], irreversible: boolean, canUndo: boolean, expected: any }}
 */
export function planUndo(args) {
  const current = normalizeValue(args.currentValue);
  const targetOp = args.targetOp ?? {};
  const ops = Array.isArray(targetOp.ops) ? targetOp.ops : [];
  const before = normalizeValue(args.beforeValue ?? targetOp.beforeValue);
  const after = normalizeValue(args.afterValue ?? targetOp.afterValue);
  /** @type {Op[]} */
  const planned = [];
  /** @type {any[]} */
  const skipped = [];
  /** @type {any[]} */
  const blocked = [];
  const block = (/** @type {any} */ b) => blocked.push({ code: 'undo-blocked', property: b.property ?? b.field ?? null, ...b });

  /* Specialized guard for a layout-only batch: nothing but the track-layout slices may change. */
  if (ops.length && ops.every((op) => op?.op === 'track-layout')) {
    const cf = flatten(current);
    for (const op of ops) {
      if (!Array.isArray(op.from) || !Array.isArray(op.to) || op.at == null) continue;
      const slice = cf.value.tracks.slice(op.at, op.at + op.from.length).map((t) => (t?.clips ?? []).map((c) => c?.id));
      if (!same(slice, op.to)) {
        block({ reason: 'track-layout-changed', field: 'track-layout', track: op.at, expected: op.to, actual: slice });
      }
    }
    if (!blocked.length) {
      for (const op of [...ops].reverse()) planned.push({ op: 'track-layout', at: op.at, from: op.to, to: op.from });
    }
    return { ops: planned, skipped, blocked, irreversible: blocked.length > 0, canUndo: blocked.length === 0, expected: { before: projectAffected(before, after, before), kind: 'track-layout' } };
  }

  const model = affectedModel(before, after);
  const cf = flatten(current);
  /** @type {Op[]} */
  const deferred = [];
  /** @type {Op[]} */
  const orderOps = [];
  /** @type {Map<number, number> | null} */
  const reorderedTracks = model.trackOrder ? new Map(model.trackOrder.map((e) => [e.before, e.after])) : null;

  /* 0. track order: restore the before order of the lanes the commit permuted. Planned last because every other op
     below names tracks by their current (pre-reorder) index; flags and caption edits travel with the lane. */
  if (model.trackOrder) {
    const lanes = afterLaneMap(after, current);
    /** @type {any} */
    let conflict = null;
    if (!lanes) {
      conflict = { reason: 'track-order-changed', field: 'trackOrder', property: 'trackOrder', expected: model.trackOrder, actual: null, message: 'the track layout changed after the commit' };
    } else {
      for (const e of flatten(after).list) {
        const cur = cf.map.get(e.id);
        if (!cur) continue;
        const lane = lanes.get(e.track);
        if (lane == null || cur.track !== lane) {
          conflict = { reason: 'track-order-changed', field: 'trackOrder', property: 'trackOrder', clipId: e.id, expectedTrack: lane ?? null, actualTrack: cur.track, expected: model.trackOrder, actual: cur.track, message: 'a clip changed tracks after the commit' };
          break;
        }
      }
      if (!conflict) {
        for (let j = 0; j < after.tracks.length; j++) {
          const src = after.tracks[j]?.captions?.src;
          if (src && current.tracks[lanes.get(j)]?.captions?.src !== src) {
            conflict = { reason: 'track-order-changed', field: 'trackOrder', property: 'trackOrder', expected: model.trackOrder, actual: null, message: 'a caption track changed after the commit' };
            break;
          }
        }
      }
      if (!conflict) {
        /** @type {number[]} */
        const desired = new Array(after.tracks.length).fill(-1);
        for (const entry of model.trackOrder) desired[entry.before] = /** @type {number} */ (lanes.get(entry.after));
        const positions = [...lanes.values()].sort((a, b) => a - b);
        const order = current.tracks.map((_, i) => i);
        for (let p = 0; p < positions.length; p++) {
          const want = desired[p];
          const at = positions[p];
          if (want < 0) { conflict = { reason: 'track-order-changed', field: 'trackOrder', property: 'trackOrder', expected: model.trackOrder, actual: null, message: 'the track order changed after the commit' }; break; }
          if (order[at] === want) continue;
          const from = order.indexOf(want);
          if (from < 0) { conflict = { reason: 'track-order-changed', field: 'trackOrder', property: 'trackOrder', expected: model.trackOrder, actual: null, message: 'the track order changed after the commit' }; break; }
          orderOps.push({ op: 'reorder', from, to: at });
          const [moved] = order.splice(from, 1);
          order.splice(at, 0, moved);
        }
      }
    }
    if (conflict) block(conflict);
  }

  /* 1. common clips: field-by-field guards, then restores */
  for (const [id, item] of model.common) {
    const cur = cf.map.get(id);
    if (!cur) {
      block({ reason: 'clip-missing', clipId: id, field: 'clip', property: 'clip', expected: item.cur.clip, actual: null, message: `clip "${id}" was removed after the commit` });
      continue;
    }
    /* A track-index change fully explained by the commit's reorder is restored by the reorder ops, not by moving clips. */
    const keys = reorderedTracks && item.old.track !== item.cur.track && reorderedTracks.get(item.old.track) === item.cur.track
      ? item.keys.filter((k) => k !== 'track')
      : item.keys;
    /** @type {Record<string, unknown>} */
    const restoreFields = {};
    /** @type {string[]} */
    const fieldKeys = keys.filter((k) => k !== 'at' && k !== 'track');
    for (const field of fieldKeys) {
      const oldVal = field in item.old.clip ? item.old.clip[field] : undefined;
      const newVal = field in item.cur.clip ? item.cur.clip[field] : undefined;
      const curVal = field in cur.clip ? cur.clip[field] : undefined;
      if (same(curVal, newVal)) {
        if (same(oldVal, newVal)) continue;
        restoreFields[field] = oldVal === undefined ? null : structuredClone(oldVal);
      } else if (same(curVal, oldVal)) {
        skipped.push({ clipId: id, field, reason: 'already-before' });
      } else {
        block({ clipId: id, track: cur.track, field, property: field, reason: `"${field}" was modified after commit`, expected: clean(newVal), actual: clean(curVal) });
      }
    }
    /* clip-level fade lives in overrides; ensure canonical fade restored when only it changed */
    if (keys.includes('at') || keys.includes('track')) {
      const exp = expectedTrackOf(current, after, id, item.cur.track);
      if (!exp) {
        block({ clipId: id, track: cur.track, field: 'track', property: 'track', reason: 'track identity is ambiguous after later edits', expectedTrack: item.cur.track, actualTrack: cur.track, expected: item.cur.track, actual: cur.track });
      } else {
        if (cur.track !== exp.index) {
          block({ clipId: id, track: cur.track, field: 'track', property: 'track', reason: 'clip was moved to another track after commit', expectedTrack: exp.index, actualTrack: cur.track, expected: exp.index, actual: cur.track });
        } else {
          const curAt = atOf(cur.clip);
          const oldAt = atOf(item.old.clip);
          const afterAt = atOf(item.cur.clip);
          if (curAt !== afterAt) {
            block({ clipId: id, track: cur.track, field: 'at', property: 'at', reason: 'clip position was modified after commit', expected: afterAt, actual: curAt });
          } else if (keys.includes('at') || cur.track !== item.old.track || curAt !== oldAt) {
            if (keys.includes('at') && curAt === oldAt) {
              skipped.push({ clipId: id, field: 'at', reason: 'already-before' });
            } else {
              /* locate the old track (or recreate it) */
              const target = locateBeforeTrack(current, after, before, item.old.track, cf);
              if (!target) {
                block({ clipId: id, track: cur.track, field: 'track', property: 'track', reason: 'the original track cannot be identified after later edits', expectedTrack: item.old.track, actualTrack: cur.track, expected: item.old.track, actual: cur.track });

              } else {
                if ('newTrack' in target) {
                  const attrs = before.tracks[item.old.track]?.attrs;
                  deferred.push({ op: 'move', clip: id, at: oldAt, newTrack: target.newTrack, ...(attrs ? { newTrackAttrs: structuredClone(attrs) } : {}) });
                  for (const f of ['locked', 'hidden', 'muted']) {
                    if (before.tracks[item.old.track]?.[f]) deferred.push({ op: 'track', track: target.newTrack, field: f, value: true });
                  }
                } else if (cur.track !== target.track || curAt !== oldAt) {
                  planned.push({ op: 'move', clip: id, at: oldAt, track: target.track });
                }
              }
            }
          } else if (keys.includes('track') && item.old.track !== item.cur.track) {
            skipped.push({ clipId: id, field: 'track', reason: 'already-before' });
          }
        }
      }
    }
    if (Object.keys(restoreFields).length) planned.push({ op: 'fields', clip: id, fields: restoreFields });
  }

  /* 2. clips added by the commit: remove if still as committed */
  for (const id of model.added) {
    const cur = cf.map.get(id);
    const target = model.a.map.get(id);
    if (!cur || !target) { skipped.push({ clipId: id, field: 'clip', reason: 'already-before' }); continue; }
    const oc = /** @type {Record<string, unknown>} */ (target.clip);
    const cc = /** @type {Record<string, unknown>} */ (cur.clip);
    const diffs = [...new Set([...Object.keys(oc), ...Object.keys(cc)])].filter((k) => k !== 'id' && !same(oc[k], cc[k]));
    const expTrack = expectedTrackOf(current, after, id, target.track);
    if (diffs.length || atOf(oc) !== atOf(cc) || !expTrack || expTrack.index !== cur.track) {
      const property = diffs[0] ?? (atOf(oc) !== atOf(cc) ? 'at' : 'track');
      block({ clipId: id, track: cur.track, field: property, property, reason: 'added clip was modified after commit', expected: { clip: clean(oc), track: target.track }, actual: { clip: clean(cc), track: cur.track } });
    } else {
      planned.push({ op: 'remove', clip: id });
    }
  }

  /* 3. clips removed by the commit: put back if the id is free, or treat as already-before if identical */
  for (const id of model.removed) {
    const old = model.b.map.get(id);
    if (!old) continue;
    const cur = cf.map.get(id);
    const oc = /** @type {Record<string, unknown>} */ (old.clip);
    if (cur) {
      const cc = /** @type {Record<string, unknown>} */ (cur.clip);
      const sameClip = Object.keys(oc).every((k) => k === 'id' || same(oc[k], cc[k])) && same(cc, oc);
      if (sameClip) skipped.push({ clipId: id, field: 'clip', reason: 'already-before' });
      else block({ clipId: id, track: cur.track, field: 'clip', property: 'clip', reason: 'the clip id was reused by a different clip', expected: clean(oc), actual: clean(cc) });
      continue;
    }
    const home = locateBeforeTrack(current, after, before, old.track, cf);
    if (!home) {
      block({ clipId: id, track: null, field: 'track', property: 'track', reason: 'the track this clip was on cannot be identified after later edits', expectedTrack: old.track, expected: old.track, actual: null });
      continue;
    }
    const row = structuredClone(old.clip);
    if ('track' in home && home.track != null) planned.push({ op: 'insert', clip: row, track: home.track });
    else if ('newTrack' in home) {
      const attrs = before.tracks[old.track]?.attrs;
      deferred.push({ op: 'insert', clip: row, newTrack: home.newTrack, ...(attrs ? { newTrackAttrs: structuredClone(attrs) } : {}) });
      for (const f of ['locked', 'hidden', 'muted']) {
        if (before.tracks[old.track]?.[f]) deferred.push({ op: 'track', track: home.newTrack, field: f, value: true });
      }
    }
  }

  /* 4. keyframes / stage */
  /** @type {Record<string, string | null>} */
  const kfSet = {};
  for (const name of model.keyframes) {
    const oldVal = (before.keyframes ?? {})[name];
    const newVal = (after.keyframes ?? {})[name];
    const curVal = (current.keyframes ?? {})[name];
    if (same(curVal, newVal)) kfSet[name] = oldVal ?? null;
    else if (same(curVal, oldVal)) skipped.push({ field: `keyframes.${name}`, reason: 'already-before' });
    else block({ field: `keyframes.${name}`, reason: 'keyframes were modified after commit', expected: clean(newVal), actual: clean(curVal) });
  }
  if (Object.keys(kfSet).length) planned.push({ op: 'keyframes', set: kfSet });
  if (model.stageChanged) {
    if (same(current.stage, after.stage)) {
      const st = before.stage ?? { w: 1920, h: 1080 };
      planned.push({ op: 'stage', w: st.w, h: st.h });
    } else if (same(current.stage, before.stage)) skipped.push({ field: 'stage', reason: 'already-before' });
    else block({ field: 'stage', reason: 'the stage was modified after commit', expected: clean(after.stage), actual: clean(current.stage) });
  }

  /* 5. caption tracks added by the commit */
  for (const entry of model.captions) {
    const cap = /** @type {any} */ (entry.captions);
    if (cap.kind === 'added') {
      const src = cap.after.src;
      const curIdx = current.tracks.findIndex((t) => t?.captions?.src === src);
      if (curIdx < 0) { skipped.push({ field: 'captions', src, reason: 'already-before' }); continue; }
      const curCap = current.tracks[curIdx].captions;
      const exp = expectedTrackOf(current, after, `captions:${src}`, /** @type {number} */ (entry.afterIndex));
      if (!same(curCap, cap.after) || (exp && exp.positional && curIdx !== entry.afterIndex)) {
        block({ field: 'captions', src, reason: 'caption track was modified after commit', expected: cap.after, actual: curCap });
      } else {
        planned.push({ op: 'uncaptions', src });
      }
    } else if (cap.kind === 'removed') {
      const src = cap.before.src;
      const curIdx = current.tracks.findIndex((t) => t?.captions?.src === src);
      if (curIdx >= 0) {
        if (same(current.tracks[curIdx].captions, cap.before)) skipped.push({ field: 'captions', src, reason: 'already-before' });
        else block({ field: 'captions', src, reason: 'a caption track with this src was added later with different settings', expected: cap.before, actual: current.tracks[curIdx].captions });
        continue;
      }
      const target = locateBeforeTrack(current, after, before, entry.beforeIndex, cf);
      if (!target) {
        block({ field: 'captions', src, reason: 'the caption track position is ambiguous after later edits' });
        continue;
      }
      if ('newTrack' in target) {
        deferred.push({ op: 'captions', at: target.newTrack, captions: structuredClone(cap.before) });
        for (const f of entry.flags) deferred.push({ op: 'track', track: target.newTrack, field: f, value: true });
      } else {
        for (const f of entry.flags) planned.push({ op: 'track', track: target.track, field: f, value: true });
        planned.push({ op: 'captions', at: target.track, captions: structuredClone(cap.before) });
      }
    }
  }
  for (const entry of model.captionChanged) {
    const src = entry.captions.after.src;
    const curIdx = current.tracks.findIndex((t) => t?.captions?.src === src);
    if (curIdx < 0) { block({ field: 'captions', src, reason: 'caption track is missing' }); continue; }
    if (same(current.tracks[curIdx].captions, entry.captions.before)) { skipped.push({ field: 'captions', src, reason: 'already-before' }); continue; }
    if (!same(current.tracks[curIdx].captions, entry.captions.after)) { block({ field: 'captions', src, reason: 'caption track was modified after commit', expected: entry.captions.after, actual: current.tracks[curIdx].captions }); continue; }
    const target = locateBeforeTrack(current, after, before, entry.beforeIndex, cf);
    if (!target || 'newTrack' in target || target.track == null) { block({ field: 'captions', src, reason: 'the caption track position is ambiguous after later edits' }); continue; }
    planned.push({ op: 'uncaptions', src }, { op: 'captions', at: target.track, captions: structuredClone(entry.captions.before) });
  }

  /* 6. track flags */
  for (const entry of model.trackFlags) {
    const exp = expectedTrackOf(current, after, `\0track:${entry.afterIndex}`, entry.afterIndex == null ? 0 : entry.afterIndex);
    let curIdx = exp?.index ?? null;
    if (curIdx == null) {
      /* map through an anchor clip on the after track */
      const aTrack = after.tracks[entry.afterIndex ?? -1];
      const anchor = (aTrack?.clips ?? []).map((c) => c?.id).find((id) => id && cf.map.has(id));
      if (anchor) curIdx = cf.map.get(anchor)?.track ?? null;
    }
    if (curIdx == null || !current.tracks[curIdx]) {
      block({ field: 'track', track: entry.afterIndex, reason: 'track identity is ambiguous after later edits' });
      continue;
    }
    for (const f of entry.flags) {
      const oldVal = Boolean(before.tracks[entry.beforeIndex]?.[f]);
      const newVal = Boolean(after.tracks[entry.afterIndex ?? -1]?.[f]);
      const curVal = Boolean(current.tracks[curIdx]?.[f]);
      if (curVal === newVal) {
        if (oldVal !== newVal) planned.push({ op: 'track', track: curIdx, field: f, value: oldVal });
      } else if (curVal === oldVal) skipped.push({ field: `track.${f}`, track: entry.afterIndex, reason: 'already-before' });
      else block({ field: `track.${f}`, property: f, track: entry.afterIndex, reason: 'track flag was modified after commit', expected: newVal, actual: curVal });
    }
  }

  const opsOut = [...planned, ...deferred, ...orderOps];
  return {
    ops: opsOut,
    skipped,
    blocked,
    irreversible: blocked.length > 0,
    canUndo: blocked.length === 0,
    expected: { before: projectAffected(before, after, before) },
  };
}

/**
 * Locate the current track corresponding to a track index in `before`, or where to create it when it was dropped.
 * @param {any} current @param {any} after @param {any} before @param {number} beforeTrack @param {any} cf
 * @returns {{ track: number } | { newTrack: number } | null}
 */
function locateBeforeTrack(current, after, before, beforeTrack, cf) {
  const bTrack = before.tracks[beforeTrack];
  if (!bTrack) return null;
  const captionSrc = bTrack.captions?.src;
  if (captionSrc) {
    const idx = cf.value.tracks.findIndex((t) => t?.captions?.src === captionSrc);
    if (idx >= 0) return { track: idx };
  }
  /* surviving clips that were on this before track */
  const survivors = (bTrack.clips ?? []).map((c) => c?.id).filter((id) => id && cf.map.has(id));
  /** @type {Set<number>} */
  const candidateTracks = new Set();
  for (const id of survivors) {
    const cur = cf.map.get(id);
    const target = flatten(after).map.get(id);
    if (!cur || !target) continue;
    /* the clip is on the same current track as its after position → that track is the surviving lane */
    const exp = expectedTrackOf(current, after, id, target.track);
    if (exp && cur.track === exp.index) candidateTracks.add(cur.track);
  }
  if (candidateTracks.size === 1) return { track: [...candidateTracks][0] };
  if (candidateTracks.size > 1) return null;
  /* the before track was dropped after the commit: find where it should be recreated relative to surviving before lanes */
  if (cf.value.tracks.length === flatten(after).value.tracks.length) {
    /* no structural change since commit: if the after film has no track at this identity, it was dropped by the
       commit itself; recreate just below the nearest before track above it that survives */
    for (let t = beforeTrack - 1; t >= 0; t--) {
      const b = before.tracks[t];
      if (!b) continue;
      if (b.captions?.src) {
        const idx = cf.value.tracks.findIndex((x) => x?.captions?.src === b.captions.src);
        if (idx >= 0) return { newTrack: idx + 1 };
      }
      const anchor = (b.clips ?? []).map((c) => c?.id).find((id) => id && cf.map.has(id));
      if (anchor) {
        const aTarget = flatten(after).map.get(anchor);
        const exp = expectedTrackOf(current, after, anchor, aTarget?.track ?? 0);
        if (exp) return { newTrack: exp.index + 1 };
      }
    }
    return { newTrack: 0 };
  }
  return null;
}

/**
 * Projection of only the affected parts of a film relative to before→after, used to verify an undo restored what the
 * target operation changed while leaving unrelated later edits alone.
 * @param {any} before @param {any} after @param {any} value
 */
export function projectAffected(beforeValue, afterValue, value) {
  const before = normalizeValue(beforeValue), after = normalizeValue(afterValue);
  const model = affectedModel(before, after);
  const vf = flatten(value);
  const out = { clips: {}, addedPresent: {}, removedPresent: {}, keyframes: {}, stage: null, trackFlags: [], captions: {} };
  for (const [id, item] of model.common) {
    const cur = vf.map.get(id);
    /** @type {Record<string, unknown>} */
    const fields = {};
    for (const key of item.keys) {
      if (key === 'track') continue;
      const clip = cur?.clip ?? {};
      fields[key] = key in clip ? clean(clip[key]) : null;
    }
    out.clips[id] = { present: Boolean(cur), fields };
  }
  for (const id of model.added) out.addedPresent[id] = vf.map.has(id);
  for (const id of model.removed) {
    const cur = vf.map.get(id);
    out.removedPresent[id] = cur ? clean(cur.clip) : null;
  }
  for (const name of model.keyframes) out.keyframes[name] = (value.keyframes ?? {})[name] ?? null;
  const bs = before.stage ?? null, as = after.stage ?? null;
  if (!same(bs, as)) out.stage = value.stage ?? null;
  for (const entry of model.trackFlags) {
    const aTrack = after.tracks[entry.afterIndex ?? -1];
    const anchor = (aTrack?.clips ?? []).map((c) => c?.id).find((id) => id && vf.map.has(id));
    const idx = anchor ? vf.map.get(anchor)?.track : entry.afterIndex;
    const curTrack = idx != null ? value.tracks?.[idx] : null;
    const flags = Object.fromEntries(entry.flags.map((f) => [f, Boolean(curTrack?.[f])]));
    out.trackFlags.push({ before: entry.beforeIndex, flags });
  }
  for (const entry of model.captions) {
    const cap = entry.captions;
    const src = cap.kind === 'added' ? cap.after.src : cap.before.src;
    out.captions[src] = Boolean((value.tracks ?? []).some((t) => t?.captions?.src === src));
  }
  if (model.trackOrder) {
    const ids = new Set([...model.bIds, ...model.aIds]);
    /* Only the lanes the reorder touched (present before the commit) are projected, so later unrelated tracks are ignored. */
    const beforeLanes = new Set((before.tracks ?? []).map((t) => laneKey(t, ids)));
    out.trackOrder = (value.tracks ?? []).map((t) => laneKey(t, ids)).filter((k) => beforeLanes.has(k));
  }
  return out;
}

/**
 * Apply a plan made by planUndo to a current value. Returns the current value unchanged when blocked.
 * @param {FilmValue} currentValue @param {any} plan
 * @returns {{ value: FilmValue, skipped: any[], blocked?: any[] }}
 */
export function applyInverse(currentValue, plan) {
  const skipped = plan?.skipped ?? [];
  if (plan?.blocked?.length) return { value: currentValue, skipped, blocked: plan.blocked };
  const ops = plan?.ops ?? [];
  if (!ops.length) return { value: currentValue, skipped };
  try {
    return { value: applyOps(structuredClone(currentValue), ops), skipped };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { value: currentValue, skipped, blocked: [{ code: 'undo-blocked', reason: 'inverse-failed', property: 'affected', clipId: null, track: null, expected: null, actual: null, message }] };
  }
}

/** Convenience: whether a value still has the semantic projection of before for the affected parts. */
export function undoMatchesBefore(beforeValue, afterValue, value) {
  return same(projectAffected(beforeValue, afterValue, beforeValue), projectAffected(beforeValue, afterValue, value));
}

/** Throw a typed AutoEditError for an applyOps EditError. */
export function asEditAutoError(/** @type {unknown} */ e, /** @type {string} */ code = 'op-invalid') {
  if (e instanceof AutoEditError) return e;
  const message = e instanceof Error ? e.message : String(e);
  const kind = e instanceof EditError ? e.kind : 'invalid';
  return new AutoEditError(code, message, { exitCode: kind === 'conflict' ? 3 : 2 });
}
