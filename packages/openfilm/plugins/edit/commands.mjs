// @ts-check
/**
 * `openfilm edit` subcommand translations (SPEC-024 §5.1): turn flags into the `applyOps` ops that already exist in
 * `studio/server/ops.mjs`. Pure: each function takes the current FilmValue and arguments and returns `Op[]`.
 * Times are seconds, three decimals, half-open; CLI track numbers are 1-based (as in `Track n is locked`).
 */
import { AutoEditError } from '../../src/auto-edit/core.mjs';
import { roundSec } from '../../src/auto-edit/core.mjs';

const round3 = (/** @type {number} */ n) => Math.round(n * 1000) / 1000;

function usage(/** @type {string} */ message, /** @type {string} */ where = 'arguments') {
  return new AutoEditError('usage', message, { exitCode: 2, where, data: { code: 'usage' } });
}

function opInvalid(/** @type {string} */ message, /** @type {string} */ where = 'ops') {
  return new AutoEditError('op-invalid', message, { exitCode: 1, where, data: { code: 'op-invalid', editKind: 'invalid' } });
}

function clipGone(/** @type {string} */ id) {
  return new AutoEditError('clip-gone', `clip "${id}" is not in film.html any more`, {
    exitCode: 3, where: 'clip', actual: id, retryable: true, data: { code: 'clip-gone', clipId: id },
  });
}

/** Find a clip by id: `{ clip, trackIndex, index }` or null. @param {any} value @param {string} id */
export function findClip(value, id) {
  const tracks = Array.isArray(value?.tracks) ? value.tracks : [];
  for (let trackIndex = 0; trackIndex < tracks.length; trackIndex += 1) {
    const clips = tracks[trackIndex]?.clips ?? [];
    const index = clips.findIndex((/** @type {any} */ c) => c?.id === id);
    if (index >= 0) return { clip: clips[index], trackIndex, index };
  }
  return null;
}

const number = (/** @type {any} */ v, /** @type {string} */ what, /** @type {string} */ where) => {
  const n = typeof v === 'number' ? v : Number(v);
  if (v === undefined || v === null || v === '' || !Number.isFinite(n)) throw usage(`${what} has to be a number of seconds`, where);
  return n;
};

const positiveInt = (/** @type {any} */ v, /** @type {string} */ what, /** @type {string} */ where) => {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isInteger(n) || n < 1) throw usage(`${what} has to be a track number from 1`, where);
  return n;
};

/** `move <id> --at s [--track n]` → `{op:'move'}`. @param {any} _value @param {{id:string, at:any, track?:any}} args */
export function translateMove(_value, { id, at, track }) {
  if (typeof id !== 'string' || !id) throw usage('move needs a clip id', 'id');
  const seconds = number(at, '--at', '--at');
  if (seconds < 0) throw usage('--at must be 0 or more seconds', '--at');
  const index = track === undefined || track === null ? null : positiveInt(track, '--track', '--track') - 1;
  return [{ op: 'move', clip: id, at: round3(seconds), ...(index != null ? { track: index } : {}) }];
}

/**
 * `move <id> --at s [--track n] --ripple`: one move plus a move for each following clip on the same track (keeps the
 * gap between neighbours). @param {any} value @param {{id:string, at:any, track?:any}} args
 */
export function translateRipple(value, { id, at, track }) {
  const found = findClip(value, id);
  if (!found) throw clipGone(id);
  const seconds = number(at, '--at', '--at');
  if (seconds < 0) throw usage('--at must be 0 or more seconds', '--at');
  const base = translateMove(value, { id, at: seconds, track });
  const delta = round3(seconds - (Number(found.clip.at) || 0));
  if (!delta) return base;
  const t = found.trackIndex;
  const clips = [...(value.tracks[t]?.clips ?? [])];
  const from = clips.findIndex((/** @type {any} */ c) => c?.id === id);
  const following = clips.slice(from + 1)
    .filter((/** @type {any} */ c) => (Number(c.at) || 0) >= (Number(found.clip.at) || 0))
    .sort((/** @type {any} */ a, /** @type {any} */ b) => (Number(a.at) || 0) - (Number(b.at) || 0));
  for (const clip of following) {
    const next = Math.max(0, round3((Number(clip.at) || 0) + delta));
    base.push({ op: 'move', clip: clip.id, at: next });
  }
  return base;
}

/** `trim <id> [--start s] [--end s]` → `{op:'props'}` edits with `prop:'start'|'end'` (source seconds). */
export function translateTrim(_value, { id, start, end }) {
  if (typeof id !== 'string' || !id) throw usage('trim needs a clip id', 'id');
  if (start === undefined && end === undefined) throw usage('trim needs --start and/or --end', '--start');
  /** @type {any[]} */
  const edits = [];
  if (start !== undefined) { const n = number(start, '--start', '--start'); if (n < 0) throw usage('--start must be 0 or more seconds', '--start'); edits.push({ clip: id, prop: 'start', value: round3(n) }); }
  if (end !== undefined) { const n = number(end, '--end', '--end'); if (n < 0) throw usage('--end must be 0 or more seconds', '--end'); edits.push({ clip: id, prop: 'end', value: round3(n) }); }
  return [{ op: 'props', edits }];
}

/**
 * `split <id> --at s`: compute the two halves from the clip's `at`, `time` and `speed`. `--at` is the timeline second
 * where the cut happens; the right half starts there (`restTime`), the left keeps the start and ends at the cut.
 * @param {any} value @param {{id:string, at:any, restId?:string}} args
 */
export function translateSplit(value, { id, at, restId }) {
  if (typeof id !== 'string' || !id) throw usage('split needs a clip id', 'id');
  const found = findClip(value, id);
  if (!found) throw clipGone(id);
  const seconds = number(at, '--at', '--at');
  const clip = found.clip;
  const time = Array.isArray(clip.time) ? clip.time : null;
  if (!time || time.length < 2 || !(typeof time[0] === 'number' && typeof time[1] === 'number') || !(time[1] > time[0])) {
    throw opInvalid(`clip "${id}" has no source time range to split; set its time first`);
  }
  const clipAt = Number(clip.at) || 0;
  const speed = Number.isFinite(Number(clip.speed)) && Number(clip.speed) > 0 ? Number(clip.speed) : 1;
  const sourceStart = time[0];
  const sourceEnd = time[1];
  const duration = (sourceEnd - sourceStart) / speed;
  if (!(seconds > clipAt + 1e-9 && seconds < clipAt + duration - 1e-9)) {
    throw opInvalid(`split at ${seconds} s is outside clip "${id}" (${clipAt} to ${round3(clipAt + duration)} s on the timeline)`);
  }
  const splitSource = round3(sourceStart + (seconds - clipAt) * speed);
  return [{
    op: 'split',
    clip: id,
    at: round3(seconds),
    time: [round3(sourceStart), splitSource],
    restTime: [splitSource, round3(sourceEnd)],
    ...(typeof restId === 'string' && restId ? { restId } : {}),
  }];
}

/** `remove <id>…` → one `{op:'remove'}` each (destructive). @param {string[]} ids */
export function translateRemove(ids) {
  const list = Array.isArray(ids) ? ids.filter((/** @type {any} */ id) => typeof id === 'string' && id) : [];
  if (!list.length) throw usage('remove needs at least one clip id', 'id');
  return list.map((id) => ({ op: 'remove', clip: id }));
}

/** `speed <id> <x>` → `{op:'props', prop:'speed'}`; `x=1` removes the field (null). */
export function translateSpeed(_value, { id, x }) {
  if (typeof id !== 'string' || !id) throw usage('speed needs a clip id', 'id');
  const n = number(x, 'speed', 'speed');
  if (!(n > 0)) throw opInvalid('speed has to be more than 0');
  return [{ op: 'props', edits: [{ clip: id, prop: 'speed', value: n === 1 ? null : n }] }];
}

/** `volume <id> (<x> | --db <n>)` → `{op:'props', prop:'volume'|'gainDb'}`; volume 0 counts as muted (destructive). */
export function translateVolume(_value, { id, x, db }) {
  if (typeof id !== 'string' || !id) throw usage('volume needs a clip id', 'id');
  if (x !== undefined && db !== undefined) throw usage('volume takes either a level (0 to 1) or --db, not both', '--db');
  if (x === undefined && db === undefined) throw usage('volume needs a level (0 to 1) or --db <n>', 'volume');
  if (db !== undefined) {
    const n = number(db, '--db', '--db');
    return [{ op: 'props', edits: [{ clip: id, prop: 'gainDb', value: n }] }];
  }
  const n = number(x, 'volume', 'volume');
  if (n < 0) throw opInvalid('volume has to be 0 or more');
  return [{ op: 'props', edits: [{ clip: id, prop: 'volume', value: n }] }];
}

/** `track <n> --lock|--hide|--mute [--off]` → `{op:'track', track:n-1, field, value}` (CLI n is 1-based). */
export function translateTrack(value, { n, field, off = false }) {
  const num = positiveInt(n, 'track', 'track');
  const index = num - 1;
  if (!Array.isArray(value?.tracks) || !value.tracks[index]) throw opInvalid(`no track ${num}`, 'track');
  const op = /** @type {'locked'|'hidden'|'muted'} */ (field === 'lock' ? 'locked' : field === 'hide' ? 'hidden' : field === 'mute' ? 'muted' : field);
  if (!['locked', 'hidden', 'muted'].includes(op)) throw usage('track needs --lock, --hide or --mute', 'track');
  return [{ op: 'track', track: index, field: op, value: !off }];
}

const STASH_MARK = 'data-stash';
const isStashTrack = (/** @type {any} */ t) => t?.hidden === true && t?.attrs?.[STASH_MARK] === '1';

/** `stash <id>`: move the clip onto a hidden stash track (created at the end when absent). */
export function translateStash(value, { id }) {
  if (typeof id !== 'string' || !id) throw usage('stash needs a clip id', 'id');
  const found = findClip(value, id);
  if (!found) throw clipGone(id);
  const at = round3(Number(found.clip.at) || 0);
  if (isStashTrack(value.tracks[found.trackIndex])) throw opInvalid(`clip "${id}" is already in the stash track`);
  const existing = value.tracks.findIndex(isStashTrack);
  if (existing >= 0) {
    /* ops.mjs `move` to an existing track; the stash track is already hidden */
    return [{ op: 'move', clip: id, at, track: existing }];
  }
  const index = value.tracks.length;
  return [
    { op: 'move', clip: id, at, newTrack: index, newTrackAttrs: { [STASH_MARK]: '1' } },
    { op: 'track', track: index, field: 'hidden', value: true },
  ];
}

/** `unstash <id>`: move a stashed clip back to the first visible, non-stash track (or a new first track). */
export function translateUnstash(value, { id }) {
  if (typeof id !== 'string' || !id) throw usage('unstash needs a clip id', 'id');
  const found = findClip(value, id);
  if (!found) throw clipGone(id);
  if (!isStashTrack(value.tracks[found.trackIndex])) throw opInvalid(`clip "${id}" is not in the stash track`);
  const at = round3(Number(found.clip.at) || 0);
  const target = value.tracks.findIndex((/** @type {any} */ t, /** @type {number} */ i) => i !== found.trackIndex && !isStashTrack(t));
  return [target >= 0 ? { op: 'move', clip: id, at, track: target } : { op: 'move', clip: id, at, newTrack: 0 }];
}

/** `detach <id>`: a new audio clip with the same src, and the picture clip muted (volume 0). */
export function translateDetach(value, { id }) {
  if (typeof id !== 'string' || !id) throw usage('detach needs a clip id', 'id');
  const found = findClip(value, id);
  if (!found) throw clipGone(id);
  const clip = found.clip;
  if (!clip || clip.sound === true) throw opInvalid(`clip "${id}" has no picture to detach its sound from`);
  const at = round3(Number(clip.at) || 0);
  const audio = {
    src: clip.src,
    sound: true,
    ...(at ? { at } : {}),
    ...(Array.isArray(clip.time) ? { time: [...clip.time] } : {}),
  };
  return [
    { op: 'insert', clip: audio },
    { op: 'props', edits: [{ clip: id, prop: 'volume', value: 0 }] },
  ];
}

export { roundSec };
