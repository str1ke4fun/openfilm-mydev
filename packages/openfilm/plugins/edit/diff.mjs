// @ts-check
/**
 * Edit batch classification (SPEC-024 §5.5, SPEC-032 §5.7): before/after classes, unified `changed` entries,
 * preserve hits and the destructive list. All pure except `readPreserve`, which reads the approved plan's
 * `preserve[]` through `src/plan.mjs`.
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

/**
 * Classify one batch (SPEC-024 §5.5, SPEC-032 §5.7).
 * `changed` carries the unified `{clipId, track, property, before, after, class, range}` entries plus the legacy
 * helper fields `id`, `kind` and `byFit`.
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

  /* unified `changed` entries with legacy `id`/`kind`/`byFit` helper fields */
  const sets = {
    replaced: new Set(ids.replaced), muted: new Set(ids.muted), shortened: new Set(ids.shortened),
    moved: new Set(ids.moved), retimed: new Set(ids.retimed),
  };
  /** @type {any[]} */
  const changed = (raw.changed ?? []).map((/** @type {any} */ entry) => {
    const id = entry?.clipId ?? null;
    let kind = entry?.class ?? 'field';
    if (typeof id === 'string') {
      for (const key of ['replaced', 'shortened', 'muted', 'moved', 'retimed']) {
        if (sets[/** @type {keyof typeof sets} */ (key)].has(id)) { kind = key; break; }
      }
    }
    return {
      ...structuredClone(entry),
      id,
      kind,
      ...(typeof id === 'string' && !mentioned.has(id) ? { byFit: true } : {}),
    };
  });
  diff.changed = changed;

  /* post-fit clips that changed without being named in the ops */
  const byFit = [...new Set((raw.changed ?? [])
    .filter((/** @type {any} */ entry) => typeof entry?.clipId === 'string' && !mentioned.has(entry.clipId) && afterMap.has(entry.clipId))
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

/** Human-readable diff summary for non-JSON output. @param {any} diff @param {any[]} [changed] */
export function formatDiff(diff, changed) {
  const lines = [];
  for (const key of ['removed', 'replaced', 'muted', 'shortened', 'moved', 'added', 'retimed']) {
    const list = diff?.[key] ?? [];
    if (list.length) lines.push(`${key}: ${list.map((/** @type {any} */ e) => e.id ?? e.clipId).join(', ')}`);
  }
  const entries = Array.isArray(changed) ? changed : (Array.isArray(diff?.changed) ? diff.changed : []);
  const show = (/** @type {any} */ v) => (v === null || v === undefined ? 'null' : typeof v === 'string' ? v : JSON.stringify(v));
  for (const entry of entries) {
    if (!entry || typeof entry.property !== 'string') continue;
    const label = entry.clipId != null ? String(entry.clipId) : entry.track != null ? `track:${entry.track}` : 'film';
    lines.push(`${label} ${entry.property} ${show(entry.before)} -> ${show(entry.after)}`);
  }
  return lines.join('\n');
}
