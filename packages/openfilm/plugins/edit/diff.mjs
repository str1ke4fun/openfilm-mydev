// @ts-check
/**
 * Edit batch classification (SPEC-024 §5.5): before/after classes, `changed` list, preserve hits and the destructive
 * list. All pure except `readPreserve`, which reads the approved plan's `preserve[]` through `src/plan.mjs`.
 */
import { diffFilm } from '../../src/auto-edit/edits.mjs';

/** Clip ids named by an op batch (the clips the agent asked to touch). @param {any[]} ops */
export function mentionedClipIds(ops) {
  /** @type {Set<string>} */
  const ids = new Set();
  for (const op of Array.isArray(ops) ? ops : []) {
    if (!op || typeof op !== 'object') continue;
    if (typeof op.clip === 'string' && op.op !== 'insert') ids.add(op.clip);
    if (op.op === 'insert') {
      if (typeof op.from === 'string') ids.add(op.from);
      if (typeof op.after === 'string') ids.add(op.after);
    }
    if (op.op === 'props' && Array.isArray(op.edits)) {
      for (const edit of op.edits) if (typeof edit?.clip === 'string') ids.add(edit.clip);
    }
    if (Array.isArray(op.clipIds)) for (const id of op.clipIds) if (typeof id === 'string') ids.add(id);
  }
  return [...ids];
}

/** Flatten a FilmValue into a clip map (raw clip objects, ids unique). @param {any} value */
function clipMap(value) {
  /** @type {Map<string, any>} */
  const map = new Map();
  for (const track of value?.tracks ?? []) for (const clip of track?.clips ?? []) if (clip && typeof clip.id === 'string') map.set(clip.id, clip);
  return map;
}

/** Fields of two clips that differ, as `{ before, after }` snapshots of those fields. */
function fieldDelta(beforeClip, afterClip) {
  /** @type {Record<string, unknown>} */
  const before = {};
  /** @type {Record<string, unknown>} */
  const after = {};
  const keys = new Set([...Object.keys(beforeClip ?? {}), ...Object.keys(afterClip ?? {})]);
  for (const key of keys) {
    if (key === 'id') continue;
    const a = beforeClip ? beforeClip[key] : undefined;
    const b = afterClip ? afterClip[key] : undefined;
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    before[key] = a === undefined ? null : structuredClone(a);
    after[key] = b === undefined ? null : structuredClone(b);
  }
  return { before, after };
}

/**
 * Classify one batch (SPEC-024 §5.5).
 * @param {any} beforeValue
 * @param {any} afterValue
 * @param {any[]} [ops]
 */
export function classifyChanges(beforeValue, afterValue, ops = []) {
  const raw = diffFilm(beforeValue, afterValue);
  const classes = raw.classes;
  /** @type {Record<string, string[]>} */
  const ids = {};
  for (const key of ['removed', 'replaced', 'muted', 'shortened', 'moved', 'added', 'retimed']) {
    ids[key] = (classes[key] ?? []).map((entry) => entry.clipId);
  }
  const mentioned = new Set(mentionedClipIds(ops));
  const beforeMap = clipMap(beforeValue);
  const afterMap = clipMap(afterValue);

  /* per-class id lists (details carried as objects with `id`, kept as bare ids) */
  /** @type {Record<string, any[]>} */
  const diff = {};
  for (const key of ['removed', 'replaced', 'muted', 'shortened', 'moved', 'added', 'retimed']) {
    diff[key] = (classes[key] ?? []).map((/** @type {any} */ entry) => ({ ...entry, id: entry.clipId }));
  }
  diff.kept = (classes.kept ?? []).map((/** @type {any} */ entry) => entry.clipId);

  /* destructive: removed, replaced, muted, shortened (SPEC-024 §5.5) */
  /** @type {any[]} */
  const destructive = [];
  for (const entry of classes.removed ?? []) destructive.push({ id: entry.clipId, kind: 'removed', ...(entry.src ? { src: entry.src } : {}) });
  for (const entry of classes.replaced ?? []) destructive.push({ id: entry.clipId, kind: 'replaced', from: entry.from ?? null, to: entry.to ?? null });
  for (const entry of classes.muted ?? []) destructive.push({ id: entry.clipId, kind: 'muted', reason: entry.reason ?? null, ...(entry.from !== undefined ? { from: entry.from, to: entry.to } : {}) });
  for (const entry of classes.shortened ?? []) destructive.push({ id: entry.clipId, kind: 'shortened', source: entry.source ?? null, length: entry.length ?? null });

  /* `changed` list for apply output: `{ id, kind, before, after }` */
  /** @type {any[]} */
  const changed = [];
  for (const entry of classes.removed ?? []) changed.push({ id: entry.clipId, kind: 'removed' });
  const entryById = new Map();
  for (const entry of raw.changed ?? []) if (entry && typeof entry.clipId === 'string') entryById.set(entry.clipId, entry);
  const sets = {
    replaced: new Set(ids.replaced), muted: new Set(ids.muted), shortened: new Set(ids.shortened),
    moved: new Set(ids.moved), retimed: new Set(ids.retimed),
  };
  const mutated = [...new Set([...sets.replaced, ...sets.muted, ...sets.shortened, ...sets.moved, ...sets.retimed])];
  for (const id of mutated) {
    const kind = sets.replaced.has(id) ? 'replaced'
      : sets.shortened.has(id) ? 'shortened'
        : sets.muted.has(id) ? 'muted'
          : sets.moved.has(id) ? 'moved' : 'retimed';
    const delta = fieldDelta(beforeMap.get(id), afterMap.get(id));
    if (!Object.keys(delta.before).length && !Object.keys(delta.after).length && entryById.has(id)) {
      /* track-flag mutation (mute/hide) or other structural entry with no raw clip field change */
      const entry = entryById.get(id);
      const before = {};
      const after = {};
      for (const [k, v] of Object.entries(entry)) {
        if (k === 'clipId' || !Array.isArray(v) || v.length !== 2) continue;
        before[k] = structuredClone(v[0]);
        after[k] = structuredClone(v[1]);
      }
      changed.push({ id, kind, before, after, ...(mentioned.has(id) ? {} : { byFit: true }) });
    } else {
      changed.push({ id, kind, before: delta.before, after: delta.after, ...(mentioned.has(id) ? {} : { byFit: true }) });
    }
  }
  for (const entry of classes.added ?? []) {
    const clip = afterMap.get(entry.clipId);
    changed.push({ id: entry.clipId, kind: 'added', after: clip ? structuredClone(clip) : {} });
  }

  /* post-fit clips that changed without being named in the ops */
  const byFit = [...new Set(raw.changed ?? []
    .filter((/** @type {any} */ entry) => entry?.clipId && !mentioned.has(entry.clipId) && afterMap.has(entry.clipId))
    .map((/** @type {any} */ entry) => entry.clipId))];

  return {
    raw,
    classes,
    diff,
    changed,
    destructive,
    byFit,
    affectedRanges: raw.affectedRanges ?? [],
    unchangedBindings: raw.unchangedBindings ?? [],
    noChange: Boolean(raw.noChange),
    reasons: raw.reasons ?? [],
  };
}

/** Source interval a clip covers in its source file; `Infinity` when open-ended. */
export function sourceCoverage(clip) {
  const time = clip?.time;
  if (Array.isArray(time) && time.length >= 2 && typeof time[0] === 'number' && typeof time[1] === 'number') return [time[0], time[1]];
  if (Array.isArray(time) && time.length >= 1 && typeof time[0] === 'number') return [time[0], Infinity];
  return [0, Infinity];
}

/** Normalize one preserve item to `{ clipId, sourceRange:[t0,t1], track?, reason? }`. */
export function normalizePreserveItem(item) {
  if (!item || typeof item !== 'object') return null;
  const clipId = typeof item.clipId === 'string' ? item.clipId : typeof item.clip === 'string' ? item.clip : null;
  if (!clipId) return null;
  const range = Array.isArray(item.sourceRange) && item.sourceRange.length === 2 && item.sourceRange.every((/** @type {any} */ n) => typeof n === 'number' && Number.isFinite(n))
    ? [item.sourceRange[0], item.sourceRange[1]] : null;
  if (!range || !(range[1] > range[0])) return null;
  return {
    clipId,
    sourceRange: range,
    ...(typeof item.track === 'string' ? { track: item.track } : {}),
    ...(typeof item.reason === 'string' ? { reason: item.reason } : {}),
  };
}

/**
 * Preserve hits: a clip named in the approved plan's `preserve[]` that is removed / replaced / muted, or whose source
 * interval no longer fully covers `sourceRange` after the edit (SPEC-024 §5.5).
 */
export function preserveHitsFor(beforeValue, afterValue, classes, preserve) {
  const afterMap = clipMap(afterValue);
  const removed = new Set((classes?.removed ?? []).map((e) => e.clipId));
  const replaced = new Set((classes?.replaced ?? []).map((e) => e.clipId));
  const muted = new Set((classes?.muted ?? []).map((e) => e.clipId));
  /** @type {any[]} */
  const hits = [];
  for (const rawItem of Array.isArray(preserve) ? preserve : []) {
    const item = normalizePreserveItem(rawItem);
    if (!item) continue;
    const [t0, t1] = item.sourceRange;
    const afterClip = afterMap.get(item.clipId);
    let reason = null;
    let afterRange = null;
    if (removed.has(item.clipId) || !afterClip) { reason = 'removed'; afterRange = null; }
    else if (replaced.has(item.clipId)) { reason = 'replaced'; afterRange = sourceCoverage(afterClip); }
    else if (muted.has(item.clipId)) { reason = 'muted'; afterRange = sourceCoverage(afterClip); }
    else {
      const cov = sourceCoverage(afterClip);
      afterRange = cov;
      if (!(cov[0] <= t0 + 1e-6 && cov[1] >= t1 - 1e-6)) reason = 'source-range';
    }
    if (!reason) continue;
    hits.push({
      clipId: item.clipId,
      reason,
      sourceRange: item.sourceRange,
      afterRange: afterRange === null ? null : afterRange.map((n) => (Number.isFinite(n) ? n : null)),
      preserve: item,
      ...(rawItem && typeof rawItem === 'object' ? { item: rawItem } : {}),
    });
  }
  return hits;
}

/**
 * Read the preserve list from the project's plan. Only an approved plan's preserve list is enforced; a missing plan
 * adds the `no-plan` warning (SPEC-024 §5.5).
 * @param {string} root
 * @param {{ env?: Record<string, string | undefined> }} [options]
 * @returns {Promise<{ preserve: any[], status: string, warnings: string[], plan: any }>}
 */
export async function readPreserve(root, { env = process.env } = {}) {
  try {
    const mod = await import('../../src/plan.mjs');
    if (typeof mod.planView !== 'function') return { preserve: [], status: 'absent', warnings: ['no-plan'], plan: null };
    const view = await mod.planView(root, { env });
    const status = view?.status ?? 'absent';
    if (status === 'approved') return { preserve: Array.isArray(view.preserve) ? view.preserve : [], status, warnings: [], plan: view };
    if (status === 'absent') return { preserve: [], status, warnings: ['no-plan'], plan: view };
    return { preserve: [], status, warnings: ['plan-not-approved'], plan: view };
  } catch {
    return { preserve: [], status: 'absent', warnings: ['no-plan'], plan: null };
  }
}

/** Human-readable diff summary for non-JSON output. */
export function formatDiff(diff) {
  const lines = [];
  for (const key of ['removed', 'replaced', 'muted', 'shortened', 'moved', 'added', 'retimed']) {
    const list = diff?.[key] ?? [];
    if (list.length) lines.push(`${key}: ${list.map((/** @type {any} */ e) => e.id ?? e.clipId).join(', ')}`);
  }
  return lines.join('\n');
}
