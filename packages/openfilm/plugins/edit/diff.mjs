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

/** Fields of two clips that differ, as `{ before, after }` snapshots of those fields. @param {any} beforeClip @param {any} afterClip */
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
  /** @type {Record<string, any[]>} */
  const classes = raw.classes ?? {};
  /** @type {Record<string, string[]>} */
  const ids = {};
  for (const key of ['removed', 'replaced', 'muted', 'shortened', 'moved', 'added', 'retimed']) {
    ids[key] = (classes[key] ?? []).map((/** @type {any} */ entry) => entry.clipId);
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
      /** @type {Record<string, any>} */
      const before = {};
      /** @type {Record<string, any>} */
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

/*
 * Preserve helpers live in the core guard (SPEC-024 §5.5 unified edit domain guard) so apply, undo, the CLI gate
 * and other core callers share one semantic implementation; these re-exports keep the plugin API intact.
 */
export { sourceCoverage, normalizePreserveItem, preserveHitsFor, readPreserve } from '../../src/auto-edit/guard.mjs';

/** Human-readable diff summary for non-JSON output. @param {any} diff */
export function formatDiff(diff) {
  const lines = [];
  for (const key of ['removed', 'replaced', 'muted', 'shortened', 'moved', 'added', 'retimed']) {
    const list = diff?.[key] ?? [];
    if (list.length) lines.push(`${key}: ${list.map((/** @type {any} */ e) => e.id ?? e.clipId).join(', ')}`);
  }
  return lines.join('\n');
}
