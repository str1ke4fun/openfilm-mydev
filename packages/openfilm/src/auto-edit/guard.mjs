// @ts-check
/**
 * Unified edit domain guard (SPEC-024 §5.5): semantic preserve hits, locked-track checks (per-op plus full
 * before/after comparison), fail-closed approved-plan preserve loading and the combined `runGuard` used by the
 * edit apply/undo paths and by other core callers. Core auto-edit module: no plugin imports.
 */
import { AutoEditError, canonicalJson, safeProjectPath, sha256File } from './core.mjs';
import { readTask } from './tasks.mjs';
import { checkGate } from './edits.mjs';
import { planView } from '../plan.mjs';
import { studioKind, trackKind } from '../../studio/server/ops.mjs';

/** Source interval a clip covers in its source file; `Infinity` when open-ended. @param {any} clip */
export function sourceCoverage(clip) {
  const time = clip?.time;
  if (Array.isArray(time) && time.length >= 2 && typeof time[0] === 'number' && typeof time[1] === 'number') return [time[0], time[1]];
  if (Array.isArray(time) && time.length >= 1 && typeof time[0] === 'number') return [time[0], Infinity];
  return [0, Infinity];
}

/** Normalize one preserve item to `{ clipId, sourceRange:[t0,t1], track?, reason? }`. @param {any} item */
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

/** Flatten a FilmValue into clip id -> `{ clip, track, trackIndex }`. @param {any} value */
function clipEntries(value) {
  /** @type {Map<string, { clip: any, track: any, trackIndex: number }>} */
  const map = new Map();
  const tracks = Array.isArray(value?.tracks) ? value.tracks : [];
  for (let t = 0; t < tracks.length; t += 1) {
    const track = tracks[t];
    for (const clip of Array.isArray(track?.clips) ? track.clips : []) {
      if (clip && typeof clip.id === 'string') map.set(clip.id, { clip, track, trackIndex: t });
    }
  }
  return map;
}

/** Collapse empty/whitespace values so an absent field and an empty one read the same. */
function meaningful(/** @type {any} */ value) {
  if (value == null) return null;
  if (typeof value === 'string' && !value.trim()) return null;
  if (Array.isArray(value) && value.length === 0) return null;
  if (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0) return null;
  return value;
}

/**
 * Whether a clip's presentation controls changed in a way the guard cannot interpret as still visible. Arbitrary
 * CSS (`style`, `class`, `overrides`) and raw attributes (`attrs`) can hide an element; its stage geometry (`box`)
 * and own `size` can move or shrink it off the stage. Any change to these is `unknown`.
 */
function hideMechanismChanged(/** @type {any} */ beforeClip, /** @type {any} */ afterClip) {
  const before = beforeClip ?? {};
  const after = afterClip ?? {};
  for (const key of ['style', 'class', 'attrs', 'overrides', 'box', 'size']) {
    if (canonicalJson(meaningful(before[key])) !== canonicalJson(meaningful(after[key]))) return true;
  }
  return false;
}

/**
 * Preserve hits: a clip named in the approved plan's `preserve[]` whose derived visibility/audibility is no longer
 * guaranteed after the edit. The guard is semantic: it does not rely on `classes` alone, because `classes` only
 * records interpreted diffs. Reasons:
 *   removed | replaced | disabled | muted | hidden | unknown | source-range
 * `disabled` means the clip carries `disabled: true` (invisible and inaudible); `muted`/`hidden` include the after
 * track's flags; `unknown` means a presentation control (`style`, `class`, `attrs`, `overrides`) changed and the guard
 * cannot prove the clip is still visible. An unchanged style/class/attrs/overrides is fine.
 * @param {any} beforeValue
 * @param {any} afterValue
 * @param {any} classes
 * @param {any[]} preserve
 */
export function preserveHitsFor(beforeValue, afterValue, classes, preserve) {
  const beforeEntries = clipEntries(beforeValue);
  const afterEntries = clipEntries(afterValue);
  const classIds = (/** @type {string} */ key) => new Set((Array.isArray(classes?.[key]) ? classes[key] : [])
    .map((/** @type {any} */ e) => (typeof e === 'string' ? e : e?.clipId))
    .filter((/** @type {any} */ id) => typeof id === 'string' && id));
  const removed = classIds('removed');
  const replaced = classIds('replaced');
  const muted = classIds('muted');
  const mutedEntries = Array.isArray(classes?.muted) ? classes.muted : [];
  /** @type {any[]} */
  const hits = [];
  for (const rawItem of Array.isArray(preserve) ? preserve : []) {
    const item = normalizePreserveItem(rawItem);
    if (!item) continue;
    const [t0, t1] = item.sourceRange;
    const beforeEntry = beforeEntries.get(item.clipId) ?? null;
    const afterEntry = afterEntries.get(item.clipId) ?? null;
    const beforeClip = beforeEntry?.clip ?? null;
    const afterClip = afterEntry?.clip ?? null;
    let reason = null;
    let afterRange = null;
    if (removed.has(item.clipId) || !afterEntry || !afterClip) {
      reason = 'removed';
      afterRange = null;
    } else {
      const cov = sourceCoverage(afterClip);
      afterRange = cov;
      if (replaced.has(item.clipId) || (beforeClip && afterClip.src !== beforeClip.src)) {
        reason = 'replaced';
      } else if (afterClip.disabled === true) {
        reason = 'disabled';
      } else {
        const track = afterEntry.track;
        const mine = mutedEntries.filter((/** @type {any} */ e) => (typeof e === 'string' ? e : e?.clipId) === item.clipId);
        const wasMuted = Boolean(beforeClip && (beforeClip.volume === 0 || beforeClip.muted === true || beforeClip.disabled === true));
        const nowMuted = afterClip.volume === 0 || afterClip.muted === true;
        if (track?.hidden === true || mine.some((/** @type {any} */ e) => e?.reason === 'track-hidden')) {
          reason = 'hidden';
        } else if (track?.muted === true || muted.has(item.clipId) || (nowMuted && !wasMuted)) {
          reason = 'muted';
        } else if (hideMechanismChanged(beforeClip, afterClip)) {
          reason = 'unknown';
        } else if (!(cov[0] <= t0 + 1e-6 && cov[1] >= t1 - 1e-6)) {
          reason = 'source-range';
        }
      }
    }
    if (!reason) continue;
    const beforeClipValue = beforeClip ? { src: beforeClip.src ?? null, time: Array.isArray(beforeClip.time) ? beforeClip.time.slice(0, 2) : null, volume: beforeClip.volume ?? null, at: beforeClip.at ?? null } : null;
    const afterClipValue = afterClip ? { src: afterClip.src ?? null, time: Array.isArray(afterClip.time) ? afterClip.time.slice(0, 2) : null, volume: afterClip.volume ?? null, at: afterClip.at ?? null } : null;
    hits.push({
      requirementId: typeof rawItem === 'object' && rawItem && typeof rawItem.id === 'string' ? rawItem.id : `plan:${item.clipId}`,
      source: 'plan',
      object: { clipId: item.clipId, range: item.sourceRange },
      property: reason,
      before: beforeClipValue,
      after: afterClipValue,
      range: item.sourceRange,
      severity: reason === 'unknown' ? 'unknown' : 'block',
      clipId: item.clipId,
      reason,
      sourceRange: item.sourceRange,
      afterRange: afterRange === null ? null : afterRange.map((/** @type {number} */ n) => (Number.isFinite(n) ? n : null)),
      preserve: item,
      ...(rawItem && typeof rawItem === 'object' ? { item: rawItem } : {}),
    });
  }
  return hits;
}

/** Build the typed `preserve-hit` error (exit 4). @param {any[]} preserveHits */
export function preserveHitError(preserveHits) {
  const label = (/** @type {any} */ h) => `${h.clipId ?? h.object?.clipId ?? h.object?.path ?? h.requirementId} (${h.reason ?? h.property})`;
  const reasons = new Set(preserveHits.map((/** @type {any} */ h) => h?.reason).filter((/** @type {any} */ r) => typeof r === 'string'));
  const shared = reasons.size === 1 ? [...reasons][0] : null;
  /** @type {Record<string, any>} */
  const data = { code: 'preserve-hit', preserveHits, hits: preserveHits };
  if (shared) data.reason = shared;
  const first = preserveHits[0];
  if (first && (preserveHits.length === 1 || shared === 'baseline-required' || shared === 'file-changed')) {
    if (first.requirementId !== undefined) data.requirementId = first.requirementId;
    if (first.object?.path !== undefined) data.path = first.object.path;
    if (first.expected !== undefined) data.expected = first.expected;
    if (first.actual !== undefined) data.actual = first.actual;
    if (shared === 'baseline-required') data.nextActions = ['bind-file'];
  }
  return new AutoEditError('preserve-hit', `the edit touches preserved content: ${preserveHits.map(label).join(', ')}`, {
    exitCode: 4, where: 'preserve', retryable: false,
    ...(data.expected !== undefined ? { expected: data.expected } : {}),
    ...(data.actual !== undefined ? { actual: data.actual } : {}),
    data,
  });
}

/**
 * Read the preserve list from the project's plan. Only an approved plan's preserve list is enforced; a missing plan
 * adds the `no-plan` warning and another non-approved status adds `plan-not-approved` (SPEC-024 §5.5). A plan that
 * exists but is unreadable, corrupt or fails validation is fail-closed: `plan-invalid` (exit 1) is thrown, never
 * swallowed into `no-plan`.
 * @param {string} root
 * @param {{ env?: Record<string, string | undefined> }} [options]
 * @returns {Promise<{ preserve: any[], status: string, warnings: string[], plan: any }>}
 */
export async function readPreserve(root, { env = process.env } = {}) {
  let view;
  try {
    view = await planView(root, { env });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    throw new AutoEditError('plan-invalid', `the plan at .film/plan.json cannot be read: ${message}`, {
      exitCode: 1, where: 'plan', retryable: false,
      data: { code: 'plan-invalid', reason: 'plan-read-failed', cause: message },
    });
  }
  const status = typeof view?.status === 'string' ? view.status : 'invalid';
  if (status === 'approved') {
    return { preserve: Array.isArray(view.preserve) ? view.preserve : [], status, warnings: [], plan: view };
  }
  if (status === 'absent') {
    return { preserve: [], status, warnings: ['no-plan'], plan: view };
  }
  if (status === 'invalid') {
    const problems = Array.isArray(view?.problems) ? view.problems : [];
    const detail = problems
      .map((/** @type {any} */ p) => {
        const code = p?.code ?? 'invalid';
        const where = typeof p?.path === 'string' && p.path ? ` at ${p.path}` : '';
        const message = typeof p?.message === 'string' && p.message ? `: ${p.message}` : '';
        return `[${code}]${where}${message}`;
      })
      .join('; ');
    throw new AutoEditError('plan-invalid', `the plan at .film/plan.json is invalid${detail ? `: ${detail}` : ''}`, {
      exitCode: 1, where: 'plan', retryable: false,
      data: { code: 'plan-invalid', status, reason: problems[0]?.code ?? 'plan-invalid', problems, planHash: view?.planHash ?? null },
    });
  }
  return { preserve: [], status, warnings: ['plan-not-approved'], plan: view };
}

/** Semantic, comparable view of a track for locked-track before/after checks. @param {any} track */
function comparableTrack(track) {
  if (!track || typeof track !== 'object') return null;
  return {
    ...track,
    locked: Boolean(track.locked),
    hidden: Boolean(track.hidden),
    muted: Boolean(track.muted),
    attrs: track.attrs && typeof track.attrs === 'object' ? track.attrs : null,
    captions: track.captions && typeof track.captions === 'object' ? track.captions : null,
    clips: Array.isArray(track.clips) ? track.clips : [],
  };
}

/**
 * Locked-track gate (SPEC-024 §5.5). Returns violations `{ track (1-based), trackIndex, clipId, reason, message }`;
 * never throws. Per-op rules give early diagnostics (`clip-on-locked-track`, `move-target-locked`,
 * `insert-target-locked`, `unlock-locked-track`, `track-layout-locked`, `reorder-locked`). When `after` is supplied
 * the full before/after comparison also treats any semantic change to a track that is locked in `before` as
 * `locked-track-changed`, catching bypasses such as `props` setting `locked:false`, muting/hiding a locked track,
 * editing a clip on it through `props`/`fields`, or layout shifts.
 * @param {{ before: any, ops?: any[], after?: any }} args
 */
export function checkLockedTracks({ before, ops, after }) {
  /** @type {any[]} */
  const violations = [];
  const tracks = Array.isArray(before?.tracks) ? before.tracks : [];
  const locked = (/** @type {number} */ index) => Boolean(tracks[index]?.locked);
  const push = (/** @type {number} */ index, /** @type {string} */ reason, /** @type {string | null} */ clipId = null) => {
    if (!Number.isInteger(index) || index < 0 || index >= tracks.length) return;
    violations.push({ track: index + 1, trackIndex: index, clipId, reason, message: `Track ${index + 1} is locked` });
  };
  const find = (/** @type {string} */ id) => {
    for (let t = 0; t < tracks.length; t += 1) {
      const index = (tracks[t]?.clips ?? []).findIndex((/** @type {any} */ c) => c?.id === id);
      if (index >= 0) return { trackIndex: t, clip: tracks[t].clips[index] };
    }
    return null;
  };
  const opList = Array.isArray(ops) ? ops : [];
  for (const op of opList) {
    if (!op || typeof op !== 'object') continue;
    switch (op.op) {
      case 'move': {
        const at = find(op.clip);
        if (!at) break;
        if (locked(at.trackIndex)) push(at.trackIndex, 'clip-on-locked-track', op.clip);
        if (typeof op.track === 'number' && locked(op.track)) push(op.track, 'move-target-locked', op.clip);
        break;
      }
      case 'insert': {
        if (typeof op.from === 'string') {
          const at = find(op.from);
          if (at && locked(at.trackIndex)) push(at.trackIndex, 'clip-on-locked-track', op.from);
        }
        if (typeof op.after === 'string') {
          const at = find(op.after);
          if (at) {
            if (locked(at.trackIndex)) push(at.trackIndex, 'insert-target-locked', op.after);
          }
        } else if (typeof op.track === 'number') {
          if (locked(op.track)) push(op.track, 'insert-target-locked', op.clip?.id ?? null);
        } else if (op.newTrack == null && !(op.track && typeof op.track === 'object')) {
          /* no track named: ops.mjs puts it on the last track showing its kind, else a new track at the end */
          const kind = studioKind(op.from != null ? find(op.from)?.clip ?? op.clip : op.clip);
          let target = -1;
          for (let i = tracks.length - 1; i >= 0; i -= 1) {
            const t = tracks[i];
            if (t?.clips?.length && trackKind(t) === kind) { target = i; break; }
          }
          if (target >= 0 && locked(target)) push(target, 'insert-target-locked', op.clip?.id ?? null);
        }
        break;
      }
      case 'track': {
        if (op.field === 'locked' && !op.value && locked(op.track)) push(op.track, 'unlock-locked-track', null);
        break;
      }
      case 'props': {
        for (const edit of Array.isArray(op.edits) ? op.edits : []) {
          if (edit?.prop !== 'track') continue;
          const at = edit.clip ? find(edit.clip) : null;
          if (at && locked(at.trackIndex)) push(at.trackIndex, 'clip-on-locked-track', edit.clip);
          if (typeof edit.value === 'number' && locked(edit.value)) push(edit.value, 'move-target-locked', edit.clip ?? null);
        }
        break;
      }
      case 'track-layout': {
        const at = Number.isInteger(op.at) ? op.at : 0;
        const span = Math.max(Array.isArray(op.from) ? op.from.length : 0, Array.isArray(op.to) ? op.to.length : 0);
        for (let i = at; i < at + span; i += 1) if (locked(i)) push(i, 'track-layout-locked', null);
        break;
      }
      case 'reorder': {
        if (Number.isInteger(op.from) && locked(op.from)) push(op.from, 'reorder-locked', null);
        if (Number.isInteger(op.to) && locked(op.to)) push(op.to, 'reorder-locked', null);
        break;
      }
      default:
        if (typeof op.clip === 'string') {
          const at = find(op.clip);
          if (at && locked(at.trackIndex)) push(at.trackIndex, 'clip-on-locked-track', op.clip);
        }
    }
  }
  /* full before/after semantics: a track locked in `before` must be unchanged at the same index */
  if (after && typeof after === 'object') {
    const afterTracks = Array.isArray(after.tracks) ? after.tracks : [];
    for (let i = 0; i < tracks.length; i += 1) {
      if (!tracks[i]?.locked) continue;
      if (canonicalJson(comparableTrack(tracks[i])) !== canonicalJson(comparableTrack(afterTracks[i]))) {
        push(i, 'locked-track-changed', null);
      }
    }
  }
  /* de-duplicate by track+clip+reason */
  const seen = new Set();
  return violations.filter((v) => {
    const key = `${v.trackIndex}|${v.clipId ?? ''}|${v.reason}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Build the typed `locked-track` error (exit 1) from violations. @param {any[]} violations */
function lockedTrackError(violations) {
  const first = violations[0];
  return new AutoEditError('locked-track', first.message, {
    exitCode: 1, where: 'tracks', data: { code: 'locked-track', track: first.track, trackIndex: first.trackIndex, clipId: first.clipId ?? null, violations },
  });
}

/** Throw `locked-track` (exit 1) for the first locked-track violation, message `Track n is locked`. @param {any} args */
export function assertUnlockedTracks(args) {
  const violations = checkLockedTracks(args);
  if (violations.length) throw lockedTrackError(violations);
}

/** Requirement timeline/source range as `[start,end]` (half-open) or null. @param {any} req */
function requirementRange(req) {
  const raw = req && (req.range ?? req.sourceRange);
  if (Array.isArray(raw) && raw.length === 2 && typeof raw[0] === 'number' && typeof raw[1] === 'number') return [raw[0], raw[1]];
  return null;
}

/**
 * Evaluate task requirements (SPEC-032 §5.3) through `checkGate` and normalize its violations to the unified hit
 * schema. Unknown requirement kinds block the write with `severity:'unknown'`.
 * @param {string} root @param {any} before @param {any} after @param {any} task
 */
async function taskRequirementHits(root, before, after, task) {
  if (!task) return { hits: [], affectedRanges: [], outsideRanges: [], scope: null };
  const requirements = Array.isArray(task.requirements) ? task.requirements : [];
  /* Task scope (SPEC-031 §4): the allowed timeline window and/or clips. A source-axis range is not compared
   * against timeline affected ranges; clips still apply. */
  const rawScope = task.scope && typeof task.scope === 'object' ? task.scope : null;
  const axis = typeof rawScope?.axis === 'string' ? rawScope.axis : null;
  /** @type {Record<string, any> | null} */
  const gateScope = rawScope ? {
    ...(axis !== 'source' && Array.isArray(rawScope.range) && rawScope.range.length === 2 ? { range: rawScope.range } : {}),
    ...(Array.isArray(rawScope.clips) && rawScope.clips.length ? { clips: rawScope.clips } : {}),
  } : null;
  const useScope = Boolean(gateScope && (gateScope.range || gateScope.clips));
  const gate = checkGate({ baseValue: before, afterValue: after, requirements, ...(useScope ? { scope: gateScope } : {}) });
  /** @type {any[]} */
  const hits = [];
  const push = (/** @type {any} */ base, /** @type {string} */ property, /** @type {any} */ beforeValue, /** @type {any} */ afterValue, /** @type {string} */ severity = 'block') => {
    hits.push({ ...base, property, before: beforeValue ?? null, after: afterValue ?? null, range: base.range ?? null, severity });
  };
  for (const v of gate.violations ?? []) {
    if (v?.code === 'out-of-scope') {
      if (Array.isArray(v.outsideRanges) && v.outsideRanges.length) {
        hits.push({
          requirementId: 'scope', source: 'scope', object: { range: v.outsideRanges }, property: 'range',
          before: v.scopeRange ?? null, after: v.outsideRanges, range: v.scopeRange ?? null, severity: 'block', reason: 'out-of-scope',
        });
      } else {
        const clipId = v.clipId ?? null;
        hits.push({
          requirementId: 'scope', source: 'scope', object: clipId != null ? { clipId } : {}, ...(clipId != null ? { clipId } : {}),
          property: 'clip', before: v.allowedClips ?? null, after: clipId, range: null, severity: 'block', reason: 'out-of-scope',
        });
      }
      continue;
    }
    if (v?.code !== 'protected-changed') continue;
    const req = requirements.find((/** @type {any} */ r) => r && (r.id ?? '') === (v.requirementId ?? '')) ?? null;
    const kind = String(v.kind ?? req?.kind ?? '');
    const range = requirementRange(req);
    if (kind === 'preserve-audio') {
      const clipId = v.clipId ?? req?.clip ?? req?.clipId ?? null;
      const base = {
        requirementId: v.requirementId ?? clipId, source: 'task', object: { clipId }, clipId,
        reason: v.reason, range,
      };
      /* A requirement pointing at a clip absent from the base film has nothing to preserve yet. */
      if (v.reason === 'clip-missing-before') continue;
      if (v.reason === 'clip-missing') push(base, 'clip', true, false);
      else if (v.reason === 'audio-props-changed') {
        const beforeProj = v.before ?? {};
        const afterProj = v.after ?? {};
        const valueOf = (/** @type {any} */ proj, /** @type {string} */ field) => {
          if (field === 'track.muted') return proj?.trackFlags?.muted ?? null;
          if (field === 'track.hidden') return proj?.trackFlags?.hidden ?? null;
          return proj?.[field] ?? null;
        };
        for (const field of Array.isArray(v.fields) ? v.fields : []) push(base, field, valueOf(beforeProj, field), valueOf(afterProj, field));
      } else if (v.reason === 'range-uncovered') push(base, 'range', null, null);
      else if (v.reason === 'source-mapping-changed') push(base, 'range', v.beforeSource ?? null, v.afterSource ?? null);
      else if (v.reason === 'timeline-mapping-changed') push(base, 'range', v.beforeTimeline ?? null, v.afterTimeline ?? null);
      else if (v.reason === 'mix-changed') push(base, 'mix', v.before ?? null, v.after ?? null);
      else if (v.reason === 'mix-unverified') push(base, 'mix', null, null, 'unknown');
      else push(base, v.reason === 'audio-mapping-changed' ? 'placement' : 'clip', null, null);
    } else if (kind === 'preserve-file') {
      const path = v.path ?? req?.path ?? null;
      const property = v.reason === 'dependency-changed' ? 'file-sha256' : 'file-binding';
      hits.push({
        requirementId: v.requirementId ?? path, source: 'task', object: { path }, property,
        before: v.before ?? null, after: v.after ?? null, range: null, severity: 'block', reason: v.reason,
      });
    }
  }
  /* preserve-file baseline binding: a missing digest blocks with baseline-required; a mismatched digest blocks with file-changed */
  for (const req of requirements) {
    if (!req || typeof req !== 'object' || String(req.kind ?? '') !== 'preserve-file') continue;
    const path = typeof req.path === 'string' ? req.path.trim().replace(/\\/g, '/') : '';
    if (!path) continue;
    const reqId = req.id ?? path;
    const rawSha = req.sha256 ?? req.hash ?? req.expectedHash ?? null;
    const declared = typeof rawSha === 'string' ? rawSha.trim().toLowerCase().replace(/^sha256:/, '') : null;
    if (!declared) {
      hits.push({
        requirementId: reqId, source: 'task', object: { path }, property: 'file-sha256',
        before: null, after: null, range: null, severity: 'block', reason: 'baseline-required',
      });
      continue;
    }
    let actual = null;
    try {
      const abs = await safeProjectPath(root, path, { allowMissing: false });
      actual = (await sha256File(abs)).replace(/^sha256:/, '').toLowerCase();
    } catch { actual = null; }
    if (actual !== declared) {
      hits.push({
        requirementId: reqId, source: 'task', object: { path }, property: 'file-sha256',
        before: declared, after: actual, expected: declared, actual, range: null, severity: 'block',
        reason: actual === null ? 'file-missing' : 'file-changed',
      });
    }
  }
  /* unknown requirement kinds cannot be verified: block related writes with severity unknown */
  if (canonicalJson(before) !== canonicalJson(after)) {
    for (const req of requirements) {
      if (!req || typeof req !== 'object') continue;
      const kind = String(req.kind ?? '');
      if (kind === 'preserve-audio' || kind === 'preserve-file') continue;
      hits.push({
        requirementId: req.id ?? kind ?? 'requirement', source: 'task', object: {}, property: 'kind',
        before: null, after: null, range: requirementRange(req), severity: 'unknown', reason: 'unknown-requirement-kind',
      });
    }
  }
  return { hits, affectedRanges: gate.affectedRanges ?? [], outsideRanges: gate.outsideRanges ?? [], scope: useScope ? gateScope : null };
}

/**
 * Combined domain guard: load the preserve list fail-closed, read task requirements when `taskId` names an existing
 * task, compute semantic hits and locked-track violations. Plan preserve hits come from `preserveHitsFor`; task
 * requirement hits come from `checkGate`. With `throwOnHit` the preserve/task hit is thrown first
 * (`preserve-hit`, exit 4), then a locked-track violation (`locked-track`, exit 1). Otherwise report all findings.
 * @param {{
 *   root: string, before: any, after: any, ops?: any[], classes?: any, env?: Record<string, string | undefined>,
 *   throwOnHit?: boolean, taskId?: string | null, candidateId?: string | null, plan?: any, hostPolicy?: any,
 * }} args
 * @returns {Promise<{ ok: boolean, hits: any[], preserveHits: any[], lockedViolations: any[], preserve: { status: string, warnings: string[] }, affectedRanges: any[], outsideRanges: any[], checked: any }>}
 */
export async function runGuard({
  root, before, after, ops = [], classes = null, env = process.env, throwOnHit = false,
  taskId = null, candidateId = null, plan = null, hostPolicy = null,
}) {
  const preserveInfo = await readPreserve(root, { env });
  const planHits = preserveHitsFor(before, after, classes, preserveInfo.preserve);
  /** @type {any} */
  let task = plan ?? null;
  /* An explicit taskId that names no task is fail-closed: never silently drop its requirements/scope. */
  if (!task && taskId) task = (await readTask(root, taskId)).task;
  const taskInfo = await taskRequirementHits(root, before, after, task);
  const lockedViolations = checkLockedTracks({ before, ops, after });
  const hits = [...taskInfo.hits, ...planHits];
  const preserve = { status: preserveInfo.status, warnings: [...(preserveInfo.warnings ?? [])] };
  if (throwOnHit) {
    if (hits.length) throw preserveHitError(hits);
    if (lockedViolations.length) throw lockedTrackError(lockedViolations);
  }
  return {
    ok: hits.length === 0 && lockedViolations.length === 0,
    hits, preserveHits: hits, lockedViolations, preserve,
    affectedRanges: taskInfo.affectedRanges, outsideRanges: taskInfo.outsideRanges,
    checked: {
      task: task ? (taskId ?? task.id ?? null) : null, candidate: candidateId ?? null, plan: preserveInfo.status,
      policy: hostPolicy ?? null, locked: lockedViolations.length === 0,
      scope: taskInfo.scope ?? null,
    },
  };
}
