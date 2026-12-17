// @ts-check
/**
 * Reference-driven plan drafting and slot candidates (SPEC-026 §5.1-5.2).
 *
 * `draftPlan(project, options)` reads the reference's `shots`, `motion` and `beatGrid` evidence (probing through the
 * same breakdown host path when a capability is missing, unless `--no-probe` / `noProbe`), scales the slots to the
 * target duration (`keep: count` scales each shot linearly; `keep: pace` keeps durations and drops tail slots), and
 * returns a `status: "draft"` plan with empty slot fills, G10 unknowns and a baseRev that includes the reference
 * sha256. It never writes; the CLI calls `writePlan`.
 *
 * `candidatesForSlot(project, slotId, options)` lists source ranges for one slot, excluding reference/example
 * origins and already-used ranges, and scores each by the fixed weights SPEC-026 §5.2 names:
 * durationFit 0.4, confirmedRange 0.3, motion 0.2, unused 0.1 and semantic null.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  GATE_CANDIDATE, GATE_CORPUS, GATE_VETO, GATE_VERSION, PLAN_SCHEMA, PlanError, filmRevision,
  planView, readEvidenceSets, sha256HexOf,
} from './plan.mjs';
import { cardsFile } from './cards-store.mjs';
import { openProposals, readProposalEvidence } from './proposals-store.mjs';
import { projectUsage } from './workspace.mjs';
import { inferRole } from './inspect.mjs';
import { createBreakdownHost, originOf, withAnalysisLock } from './breakdown-host.mjs';

/* Fixed candidate weights (SPEC-026 §5.2): code constants, not user options. */
export const CANDIDATE_WEIGHTS = Object.freeze({ durationFit: 0.4, confirmedRange: 0.3, motion: 0.2, unused: 0.1 });
const RATIO_MIN = 0.8;
const RATIO_MAX = 1.25;
const FLASH_SECONDS = 0.1;
const EPS = 1e-6;

const round3 = (value) => Math.round(value * 1000) / 1000;
const round4 = (value) => Math.round(value * 10000) / 10000;
const clamp01 = (value) => Math.max(0, Math.min(1, value));
const finiteNum = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const posixPath = (value) => String(value).replace(/\\/g, '/');
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** A valid `[t0, t1]` range (finite, non-negative, t1 > t0), rounded to 3 decimals, or null. */
function rangeOfValue(value) {
  if (!Array.isArray(value) || value.length < 2) return null;
  const t0 = Number(value[0]);
  const t1 = Number(value[1]);
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || t0 < 0 || !(t1 > t0)) return null;
  return [round3(t0), round3(t1)];
}

/**
 * The motion label plan slots use: breakdown's kebab-case labels become camelCase (`push-in` -> `pushIn`,
 * `pull-out` -> `pullOut`); already-camel labels and the other labels pass through.
 * @param {unknown} raw @returns {string | null}
 */
export function motionLabel(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  const known = { 'push-in': 'pushIn', pushin: 'pushIn', 'pull-out': 'pullOut', pullout: 'pullOut' };
  const lower = text.toLowerCase();
  if (known[lower]) return known[lower];
  if (text.includes('-')) return text.replace(/-+([a-z0-9])/gi, (_, ch) => ch.toUpperCase());
  return text;
}

/** The time a run recorded, from a Date, a millisecond number or an ISO string. */
function timestampOf(now) {
  if (now === undefined || now === null) return new Date().toISOString();
  if (typeof now === 'function') return timestampOf(now());
  if (now instanceof Date) return now.toISOString();
  if (typeof now === 'number') return new Date(now).toISOString();
  if (typeof now === 'string') return now;
  return new Date().toISOString();
}

/** A range from `"t0:t1"` or `[t0, t1]`, or null. */
function parseRangeOption(value) {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return rangeOfValue(value);
  if (typeof value !== 'string') return null;
  const match = /^\s*(-?\d+(?:\.\d+)?)\s*:\s*(-?\d+(?:\.\d+)?)\s*$/.exec(value);
  if (!match) return null;
  return rangeOfValue([Number(match[1]), Number(match[2])]);
}

/** Read `.film/cards.json` tolerantly (a missing/corrupt file is `{}`). */
function readCardsRaw(project) {
  try {
    const parsed = JSON.parse(readFileSync(cardsFile(resolve(project)), 'utf8'));
    return isObject(parsed) && isObject(parsed.media) ? parsed : { media: {} };
  } catch {
    return { media: {} };
  }
}

/** Turn a user-given reference path into a project-relative `/` path; throws a usage PlanError outside the project. */
function referencePathOf(project, fromRef, cwd = project) {
  const root = resolve(project);
  const given = String(fromRef ?? '').trim();
  if (!given) throw new PlanError('usage', '--from-ref needs a reference file');
  let abs;
  if (isAbsolute(given)) abs = resolve(given);
  else {
    const fromRoot = resolve(root, given);
    abs = existsSync(fromRoot) ? fromRoot : resolve(cwd, given);
  }
  if (!existsSync(abs) || !statSync(abs).isFile()) throw new PlanError('reference-missing', `reference ${given}: no such file`);
  const rel = relative(root, abs);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new PlanError('usage', `reference ${given} is outside the project`);
  return posixPath(rel);
}

/** sha256:<64hex> -> 64 hex, or compute the file hash when no valid card sha is available. */
function referenceShaOf(project, rel, card) {
  const known = sha256HexOf(card?.sha256);
  if (known) return known;
  const abs = resolve(project, rel);
  try {
    return createHash('sha256').update(readFileSync(abs)).digest('hex');
  } catch {
    throw new PlanError('reference-missing', `cannot read ${rel} to hash it`);
  }
}

/* ── evidence extraction ─────────────────────────────────────────────────── */

/** Find the latest evidence record of `cap` by looking in the set and then at any probe result. */
function recordsOfCap(sets, probed, cap) {
  const set = sets?.[cap];
  const base = Array.isArray(set?.records) ? set.records : [];
  const extra = Array.isArray(probed?.[cap]?.records) ? probed[cap].records : [];
  if (!extra.length) return base;
  const seen = new Set(base.map((record) => record?.evidenceId).filter((id) => typeof id === 'string'));
  return [...base, ...extra.filter((record) => typeof record?.evidenceId !== 'string' || !seen.has(record.evidenceId))];
}

/**
 * Shots from shots records: `m.shots` intervals, or cut `m.times` against a known duration. Tolerant of records
 * written before evidenceId existed.
 * @param {any[]} records @param {number | null} durationHint
 */
function shotsFromRecords(records, durationHint) {
  /** @type {{ shots: { start: number, end: number, index?: number }[], record: any } | null} */
  let found = null;
  for (const record of records) {
    if (!isObject(record) || record.cap !== 'shots' || !isObject(record.m)) continue;
    if (record.confidence === 'unsupported') continue;
    const m = record.m;
    const list = [];
    if (Array.isArray(m.shots) && m.shots.length) {
      for (const item of m.shots) {
        if (Array.isArray(item) && item.length >= 2) list.push({ start: Number(item[0]), end: Number(item[1]) });
        else if (isObject(item)) list.push({ start: Number(item.start ?? item.t0), end: Number(item.end ?? item.t1), ...(Number.isInteger(item.index) ? { index: item.index } : {}) });
      }
    }
    if (list.length) { found = { shots: list, record }; continue; }
    if (Array.isArray(m.times) && m.times.length) {
      const duration = finiteNum(m.duration) ?? finiteNum(durationHint);
      if (duration !== null && duration > 0) {
        const cuts = m.times.map(Number).filter((t) => Number.isFinite(t) && t > 0 && t < duration).sort((a, b) => a - b);
        const bounds = [0, ...cuts, duration];
        const built = bounds.slice(0, -1).map((start, i) => ({ start, end: bounds[i + 1], index: i }));
        found = { shots: built, record };
      }
    }
  }
  if (!found) return null;
  const shots = found.shots
    .filter((shot) => Number.isFinite(shot.start) && Number.isFinite(shot.end) && shot.end > shot.start + EPS)
    .map((shot, i) => ({
      index: i,
      sourceIndex: Number.isInteger(shot.index) ? shot.index : i,
      start: round3(shot.start), end: round3(shot.end), duration: round3(shot.end - shot.start),
    }))
    .sort((a, b) => a.start - b.start);
  if (!shots.length) return null;
  return { shots, record: found.record };
}

/**
 * Parse `--shots-from`: a list of cut times, a list of `{start,end}` / `[start,end]` shots, or an object with
 * `shots` / `times` / `cuts` / `records` (the breakdown probe JSON shape). This is the recovery path when the shots
 * probe is unavailable.
 * @param {string | any} source @param {{ project: string, cwd?: string, duration?: number | null }} options
 */
export function parseShotsFrom(source, { project, cwd = project, duration = null } = {}) {
  let value = source;
  if (typeof source === 'string') {
    const text = source.trim();
    if (text.startsWith('[') || text.startsWith('{')) {
      try { value = JSON.parse(text); } catch (e) { throw new PlanError('usage', `--shots-from is not JSON: ${e instanceof Error ? e.message : String(e)}`); }
    } else {
      const fromCwd = resolve(cwd, text);
      const file = existsSync(fromCwd) ? fromCwd : resolve(project, text);
      let raw;
      try { raw = readFileSync(file, 'utf8'); } catch { throw new PlanError('usage', `--shots-from ${text}: no such file`); }
      try { value = JSON.parse(raw); } catch (e) { throw new PlanError('usage', `--shots-from ${text} is not JSON: ${e instanceof Error ? e.message : String(e)}`); }
    }
  }
  /** @type {{ shots: { index: number, sourceIndex: number, start: number, end: number, duration: number }[], key?: string, record?: any }} */
  const out = { shots: [] };
  const addFrom = (list) => {
    if (!Array.isArray(list)) return false;
    if (!list.length) return false;
    if (list.every((item) => typeof item === 'number')) {
      const dur = finiteNum(duration);
      if (dur === null || !(dur > 0)) throw new PlanError('usage', '--shots-from cut times need a known reference duration');
      const cuts = list.filter((t) => Number.isFinite(t) && t > 0 && t < dur).sort((a, b) => a - b);
      const bounds = [0, ...cuts, dur];
      out.shots = bounds.slice(0, -1).map((start, i) => ({ index: i, sourceIndex: i, start: bounds[i], end: bounds[i + 1], duration: bounds[i + 1] - start }));
      return true;
    }
    const built = [];
    for (const item of list) {
      if (Array.isArray(item) && item.length >= 2) built.push({ start: Number(item[0]), end: Number(item[1]) });
      else if (isObject(item)) built.push({ start: Number(item.start ?? item.t0), end: Number(item.end ?? item.t1), ...(Number.isInteger(item.index) ? { sourceIndex: item.index } : {}) });
    }
    const valid = built.filter((shot) => Number.isFinite(shot.start) && Number.isFinite(shot.end) && shot.end > shot.start + EPS).sort((a, b) => a.start - b.start);
    if (!valid.length) return false;
    out.shots = valid.map((shot, i) => ({
      index: i, sourceIndex: shot.sourceIndex ?? i, start: round3(shot.start), end: round3(shot.end), duration: round3(shot.end - shot.start),
    }));
    return true;
  };
  if (Array.isArray(value)) {
    if (!addFrom(value)) throw new PlanError('usage', '--shots-from holds no shots');
    return out;
  }
  if (!isObject(value)) throw new PlanError('usage', '--shots-from needs a JSON list or object');
  if (addFrom(value.shots) || addFrom(value.m?.shots)) return out;
  if (addFrom(value.times) || addFrom(value.cuts) || addFrom(value.m?.times) || addFrom(value.m?.cuts)) return out;
  if (Array.isArray(value.records)) {
    for (const record of value.records) {
      if (isObject(record) && record.cap === 'shots' && addFrom(record.m?.shots)) return out;
    }
  }
  throw new PlanError('usage', '--shots-from holds no shots, times or cuts');
}

/** Motion records with a placement: `{ movement, t0, t1, shot, evidenceId }`. */
function motionRecordsOf(records) {
  const out = [];
  for (const record of records) {
    if (!isObject(record) || record.cap !== 'motion') continue;
    const movement = motionLabel(record.l?.movement ?? record.l?.label);
    if (!movement) continue;
    const t0 = finiteNum(record.target?.t0);
    const t1 = finiteNum(record.target?.t1);
    const shot = Number.isInteger(record.target?.shot) ? record.target.shot : null;
    out.push({
      movement, t0, t1, shot,
      evidenceId: typeof record.evidenceId === 'string' && record.evidenceId ? record.evidenceId : null,
    });
  }
  return out;
}

/** The motion record for one reference shot: by shot index first, then by largest interval overlap. */
function motionForShot(records, shot) {
  let best = null;
  let bestOverlap = 0;
  for (const record of records) {
    if (record.t0 !== null && record.t1 !== null) {
      const overlap = Math.max(0, Math.min(shot.end, record.t1) - Math.max(shot.start, record.t0));
      if (overlap > bestOverlap + EPS) { best = record; bestOverlap = overlap; }
    }
  }
  if (best && (best.shot === null || best.shot === shot.sourceIndex)) return best;
  const byIndex = records.find((record) => record.shot === shot.sourceIndex);
  return byIndex ?? best;
}

/** The latest tempo record, or null. */
function tempoRecordOf(records) {
  let found = null;
  for (const record of records) if (isObject(record) && record.cap === 'tempo' && isObject(record.m)) found = record;
  return found;
}

/** Whether beatGrid has an octave ambiguity and the candidate BPMs to report. */
function tempoAmbiguityOf(tempo, beatRecord) {
  const candidates = [];
  const push = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      const bpm = typeof item === 'number' ? item : finiteNum(item?.bpm);
      if (bpm !== null && !candidates.includes(bpm)) candidates.push(bpm);
    }
  };
  push(tempo?.m?.candidates);
  push(beatRecord?.m?.candidates);
  const ambiguous = Boolean(tempo && (tempo.m?.ambiguous === true || (Array.isArray(tempo.warnings) && tempo.warnings.includes('tempo-ambiguous'))))
    || Boolean(beatRecord && beatRecord.m?.ambiguous === true);
  const bpm = finiteNum(tempo?.m?.bpm) ?? finiteNum(beatRecord?.m?.bpm);
  if (!ambiguous) return null;
  if (bpm === null && candidates.length < 2) return null;
  return { bpm, candidates };
}

/* ── draft ───────────────────────────────────────────────────────────────── */

/** Create a breakdown host for probing; the caller closes it when it created one. */
async function hostFor(project, options) {
  if (options.host) return { host: options.host, owned: false };
  if (typeof options.makeHost === 'function') return { host: await options.makeHost({ project }), owned: true };
  return { host: await createBreakdownHost({ project }), owned: true };
}

/** Probe one capability through the injected probe function, a fake host, or the real breakdown host. */
async function probeCapability(project, info, cap, options, state) {
  if (typeof options.probe === 'function') return await options.probe(cap, info);
  if (!state.host) {
    const made = await hostFor(project, options);
    state.host = made.host;
    state.owned = made.owned;
  }
  const host = state.host;
  let source = { id: info.sha256, sha256: info.sha256, ...(info.duration ? { duration: info.duration } : {}), ...(info.path ? { path: info.path } : {}) };
  if (typeof host.lookup === 'function' && typeof host.sourceOf === 'function') {
    const file = await host.lookup(info.path);
    source = await host.sourceOf(file, { sha256: info.sha256 });
  }
  return await withAnalysisLock(project, () => host.probe(cap, { source, level: 'M', wallMs: info.wallMs ?? 120000 }));
}

/**
 * Draft a plan from a reference (SPEC-026 §5.2). Returns the draft plan object; nothing is written here.
 * @param {string} project
 * @param {{
 *   fromRef?: string | null, range?: string | [number, number] | null, goal: string, duration?: number | null,
 *   keep?: 'pace' | 'count' | null, noProbe?: boolean, shotsFrom?: string | any, cwd?: string,
 *   host?: any, makeHost?: (input: { project: string }) => Promise<any>, probe?: (cap: string, info: any) => Promise<any>,
 *   now?: string | number | Date | (() => string | number | Date), wallMs?: number,
 * }} options
 */
export async function draftPlan(project, options = {}) {
  const root = resolve(project);
  const goal = typeof options.goal === 'string' ? options.goal.trim() : '';
  if (!goal) throw new PlanError('usage', '--goal "<text>" is required');
  const at = timestampOf(options.now);
  const noProbe = options.noProbe === true;

  const hasRef = options.fromRef !== undefined && options.fromRef !== null && String(options.fromRef).trim() !== '';
  if (!hasRef) {
    if (options.range !== undefined && options.range !== null) throw new PlanError('usage', '--range needs --from-ref');
    if (options.keep !== undefined && options.keep !== null) throw new PlanError('usage', '--keep needs --from-ref');
    const dur = options.duration === undefined || options.duration === null ? null : Number(options.duration);
    if (dur !== null && (!Number.isFinite(dur) || !(dur > 0))) throw new PlanError('usage', '--duration is a number of seconds, more than 0');
    /** @type {any} */
    const draft = {
      schema: PLAN_SCHEMA, revision: 0, status: 'draft', createdAt: at, updatedAt: at, goal,
      brief: { goal, ...(dur !== null ? { duration: round3(dur) } : {}) },
      shots: [], unknowns: [],
    };
    const baseRev = filmRevision(root, draft);
    if (baseRev) draft.baseRev = baseRev;
    return draft;
  }

  /* 1. reference: path inside the project, sha256, range */
  const refPath = referencePathOf(root, options.fromRef, options.cwd ?? root);
  const cards = readCardsRaw(root);
  const card = isObject(cards.media[refPath]) ? cards.media[refPath] : null;
  const refSha = referenceShaOf(root, refPath, card);
  const givenRange = parseRangeOption(options.range);
  if (options.range !== undefined && options.range !== null && !givenRange) throw new PlanError('usage', '--range is t0:t1 with 0 <= t0 < t1');

  /** @type {{ host?: any, owned?: boolean }} */
  const state = {};
  /** @type {Record<string, any>} */
  const probed = {};
  let sets = readEvidenceSets(root, refSha);

  const probe = async (cap) => {
    let result;
    try {
      result = await probeCapability(root, { project: root, path: refPath, sha256: refSha, duration: finiteNum(card?.duration) }, cap, options, state);
    } catch (e) {
      throw Object.assign(new PlanError(cap === 'shots' ? 'shots-unavailable' : `${cap}-unavailable`,
        `${cap} probe failed: ${e instanceof Error ? e.message : String(e)}`), { cap, cause: e });
    }
    if (isObject(result)) probed[cap] = result;
    sets = readEvidenceSets(root, refSha);
  };

  try {
    /* 2. shots: evidence, --shots-from, or a probe (fatal when it fails; nothing is written) */
    const existingShots = shotsFromRecords(recordsOfCap(sets, probed, 'shots'), finiteNum(card?.duration));
    let shotsInfo = existingShots;
    if (options.shotsFrom !== undefined && options.shotsFrom !== null && options.shotsFrom !== '') {
      shotsInfo = parseShotsFrom(options.shotsFrom, { project: root, cwd: options.cwd ?? root, duration: finiteNum(card?.duration) });
      /* keep the evidence record for its evidenceId, warnings and cuts when the reference has shots evidence */
      if (!shotsInfo.record && existingShots) shotsInfo.record = existingShots.record;
    } else if (!shotsInfo) {
      if (noProbe) throw new PlanError('shots-unavailable', 'no shots evidence for the reference and --no-probe was given: probe shots first or pass --shots-from <json>');
      try {
        await probe('shots');
      } catch (e) {
        if (e instanceof PlanError) throw new PlanError('shots-unavailable', e.message);
        throw e;
      }
      shotsInfo = shotsFromRecords(recordsOfCap(sets, probed, 'shots'), finiteNum(card?.duration));
      if (!shotsInfo) throw new PlanError('shots-unavailable', 'shots probe wrote no shots for the reference');
    }

    /* 3. reference duration and range */
    let refDuration = null;
    const evidenceDur = Object.values(sets).map((set) => finiteNum(set?.source?.duration)).find((value) => value !== null && value > 0)
      ?? finiteNum(probed.shots?.source?.duration);
    if (finiteNum(card?.duration) !== null && card.duration > 0) refDuration = card.duration;
    else if (evidenceDur) refDuration = evidenceDur;
    else if (givenRange) refDuration = givenRange[1];
    else if (shotsInfo.shots.length) refDuration = shotsInfo.shots[shotsInfo.shots.length - 1].end;
    else if (finiteNum(options.duration) !== null && options.duration > 0) refDuration = options.duration;
    if (refDuration === null || !(refDuration > 0)) throw new PlanError('reference-duration', `the duration of ${refPath} is unknown: give cards.json a duration, pass --range or probe shots first`);
    const rangeStart = givenRange ? round3(givenRange[0]) : 0;
    const rangeEnd = givenRange ? round3(givenRange[1]) : round3(refDuration);
    if (!(rangeEnd > rangeStart)) throw new PlanError('usage', '--range is t0:t1 with 0 <= t0 < t1');
    const span = rangeEnd - rangeStart;

    /* 4. motion: evidence, or a probe that may fail without aborting the draft */
    let motionRecords = motionRecordsOf(recordsOfCap(sets, probed, 'motion'));
    const hasMotionSet = sets.motion !== undefined || probed.motion !== undefined;
    if (!hasMotionSet) {
      if (noProbe) throw new PlanError('motion-unavailable', 'no motion evidence for the reference and --no-probe was given: probe motion first');
      try { await probe('motion'); } catch { /* motion is best-effort: slots carry no motion */ }
      motionRecords = motionRecordsOf(recordsOfCap(sets, probed, 'motion'));
    }

    /* 5. beatGrid: evidence, or a probe whose failure becomes an unknown */
    let beatRecords = recordsOfCap(sets, probed, 'beatGrid');
    let beatProbeError = null;
    const hasBeatSet = sets.beatGrid !== undefined || probed.beatGrid !== undefined;
    if (!hasBeatSet) {
      if (noProbe) throw new PlanError('beatgrid-unavailable', 'no beatGrid evidence for the reference and --no-probe was given: probe beatGrid first');
      try { await probe('beatGrid'); } catch (e) { beatProbeError = e instanceof Error ? e.message : String(e); }
      beatRecords = recordsOfCap(sets, probed, 'beatGrid');
    }
    let beatRecord = null;
    for (const record of beatRecords) if (isObject(record) && record.cap === 'beatGrid' && isObject(record.m)) beatRecord = record;
    const beatWarnings = Array.isArray(beatRecord?.warnings) ? beatRecord.warnings : [];
    const beatBpm = finiteNum(beatRecord?.m?.bpm);
    const rawBeats = Array.isArray(beatRecord?.m?.beats) ? beatRecord.m.beats.map(Number).filter((t) => Number.isFinite(t) && t >= 0).sort((a, b) => a - b) : [];
    const beatFailed = beatProbeError !== null || !beatRecord || beatRecord.confidence === 'unsupported' || beatBpm === null || rawBeats.length === 0
      || beatWarnings.includes('no-audio-provider') || beatWarnings.includes('no-pulse');
    const beats = beatFailed ? [] : rawBeats;
    const tempoRecords = recordsOfCap(sets, probed, 'tempo');

    /* 6. scale: factor, keep rule */
    const target = options.duration === undefined || options.duration === null ? span : Number(options.duration);
    if (!Number.isFinite(target) || !(target > 0)) throw new PlanError('usage', '--duration is a number of seconds, more than 0');
    const ratio = target / span;
    let keep = options.keep ?? null;
    if (keep !== null) {
      if (keep !== 'pace' && keep !== 'count') throw new PlanError('usage', '--keep is pace or count');
    } else if (ratio >= RATIO_MIN - 1e-9 && ratio <= RATIO_MAX + 1e-9) {
      keep = 'count';
    } else {
      throw new PlanError('keep-required', `target/reference ratio ${round3(ratio)} is outside ${RATIO_MIN}-${RATIO_MAX}: pass --keep pace or --keep count`);
    }
    const factor = target / span;

    /* 7. shots overlapping the range, clipped */
    const clipped = shotsInfo.shots
      .map((shot) => ({ ...shot, clipStart: Math.max(shot.start, rangeStart), clipEnd: Math.min(shot.end, rangeEnd) }))
      .filter((shot) => shot.clipEnd - shot.clipStart > EPS);
    const shotsRecord = shotsInfo.record ?? null;
    const warnings = Array.isArray(shotsRecord?.warnings) ? shotsRecord.warnings : [];
    const cuts = Array.isArray(shotsRecord?.m?.cuts) ? shotsRecord.m.cuts.filter(isObject) : [];

    /** Build one slot + shot for a clipped reference shot at the given placement and scaling. */
    const slotFor = (shot, atTime, duration, beatScale, beatBase) => {
      const motion = motionForShot(motionRecords, shot);
      const flags = [];
      const cutFlash = cuts.some((cut) => cut.kind === 'flash' && (Math.abs(Number(cut.t) - shot.start) <= 0.001 || Math.abs(Number(cut.t) - shot.end) <= 0.001));
      if ((shot.end - shot.start) < FLASH_SECONDS - 1e-9 || cutFlash) flags.push('flash');
      if (warnings.includes('short-shot-merged')) flags.push('short-shot-merged');
      /* half-open [start, end): a beat on a cut belongs to the shot that starts there; the range end stays inclusive */
      const inShot = beats.filter((beat) => beat >= shot.clipStart - 1e-6
        && (beat < shot.clipEnd - 1e-6 || (shot.clipEnd >= rangeEnd - 1e-6 && beat <= shot.clipEnd + 1e-6)));
      const slotBeats = inShot.map((beat) => (beatScale === null ? round3(beatBase + (beat - shot.clipStart)) : round3(beatBase + (beat - shot.clipStart) * beatScale)));
      const evidenceIds = [];
      if (typeof shotsRecord?.evidenceId === 'string' && shotsRecord.evidenceId) evidenceIds.push(shotsRecord.evidenceId);
      if (motion?.evidenceId) evidenceIds.push(motion.evidenceId);
      const slot = {
        at: round3(atTime),
        duration: round3(duration),
        ...(motion ? { motion: motion.movement } : {}),
        ...(slotBeats.length ? { beats: slotBeats } : {}),
        flags,
        evidenceIds: [...new Set(evidenceIds)],
      };
      return slot;
    };

    /** @type {any[]} */
    const shotsOut = [];
    const pushSlot = (shot, atTime, duration, beatScale, beatBase) => {
      const id = `s${String(shotsOut.length + 1).padStart(2, '0')}`;
      shotsOut.push({ id, slot: slotFor(shot, atTime, duration, beatScale, beatBase), role: null });
    };
    if (keep === 'count') {
      for (const shot of clipped) {
        const atTime = (shot.clipStart - rangeStart) * factor;
        pushSlot(shot, atTime, (shot.clipEnd - shot.clipStart) * factor, factor, atTime);
      }
    } else {
      const kept = [];
      let total = 0;
      for (const shot of clipped) {
        const dur = shot.clipEnd - shot.clipStart;
        if (total + dur > target + EPS) break;
        kept.push({ shot, at: total, dur });
        total += dur;
      }
      for (const item of kept) pushSlot(item.shot, item.at, item.dur, null, item.at);
    }

    /* 8. unknowns: G10 candidates and vetoes, role, then beatGrid notes */
    /** @type {{ what: string, why: string }[]} */
    const unknowns = [
      ...GATE_CANDIDATE.map((what) => ({ what, why: `candidate (G10 v${GATE_VERSION}): positions only, types are not trusted` })),
      ...GATE_VETO.map((what) => ({ what, why: `veto (G10 v${GATE_VERSION})` })),
      { what: 'role', why: 'no content-axis capability (SPEC-010)' },
    ];
    if (beatFailed) {
      const reason = beatProbeError !== null ? beatProbeError
        : beatWarnings.includes('no-audio-provider') ? 'no audio track (no-audio-provider)'
          : beatWarnings.includes('no-pulse') ? 'no pulse (no-pulse)'
            : beatWarnings.includes('beat-not-significant') ? 'beat grid not significant (beat-not-significant)'
              : !beatRecord ? 'no beatGrid evidence' : 'beatGrid has no beats';
      unknowns.push({ what: 'beatGrid', why: `no beats: ${reason}` });
    } else {
      const ambiguity = tempoAmbiguityOf(tempoRecordOf(tempoRecords), beatRecord);
      if (ambiguity) {
        const list = ambiguity.candidates.length ? ` (candidates: ${ambiguity.candidates.join(', ')} BPM)` : '';
        unknowns.push({ what: 'beatGrid', why: `tempo has octave candidates${list}; only the primary BPM ${ambiguity.bpm ?? beatBpm} is used` });
      }
    }

    /** @type {any} */
    const reference = {
      path: refPath,
      sha256: refSha,
      range: [rangeStart, rangeEnd],
      gate: { version: GATE_VERSION, corpus: GATE_CORPUS },
      scale: { keep, factor: round3(factor) },
    };
    /** @type {any} */
    const draft = {
      schema: PLAN_SCHEMA, revision: 0, status: 'draft', createdAt: at, updatedAt: at, goal,
      brief: { goal, duration: round3(target) },
      reference,
      shots: shotsOut,
      unknowns,
    };
    const baseRev = filmRevision(root, draft);
    if (baseRev) draft.baseRev = baseRev;
    return draft;
  } finally {
    if (state.owned && state.host && typeof state.host.close === 'function') {
      try { await state.host.close(); } catch { /* closing a probe host is best-effort */ }
    }
  }
}

/* ── candidates ──────────────────────────────────────────────────────────── */

const VIDEO_EXT = /\.(mp4|mov|m4v|webm|mkv|avi|mts|m2ts|3gp|ogv)$/i;

/** The origin of one material: card origin, else `originOf({made, role})` (SPEC-026 §5.2). */
function originOfMaterial(path, entry, host) {
  const known = ['generated', 'found', 'reference', 'example', 'imported'];
  if (entry && known.includes(entry.origin)) return entry.origin;
  const cut = path.lastIndexOf('/');
  const role = (entry && typeof entry.role === 'string' ? entry.role : null) ?? inferRole({ path, dir: cut > 0 ? path.slice(0, cut) : undefined });
  if (role === 'reference' || role === 'example') return role;
  let made;
  if (entry && entry.made !== undefined) made = entry.made;
  else if (host && typeof host.madeOf === 'function' && entry?.fp) made = host.madeOf(entry.fp);
  return originOf({ made, role });
}

/** Normalize a range given as `{t0,t1}` or `[t0,t1]` to rounded `[t0, t1]`. */
function normalizeCandidateRange(value) {
  const range = Array.isArray(value) ? rangeOfValue(value) : isObject(value) ? rangeOfValue([value.t0, value.t1]) : null;
  if (!range) return null;
  return [round3(range[0]), round3(range[1])];
}

/** Overlap-based motion fit for a candidate range against the material's motion records. */
function motionFitOf(needMotion, motionRecords, t0, t1) {
  if (!needMotion) return 1;
  const want = motionLabel(needMotion);
  let total = 0;
  let good = 0;
  for (const record of motionRecords) {
    if (record.t0 === null || record.t1 === null) continue;
    const overlap = Math.max(0, Math.min(t1, record.t1) - Math.max(t0, record.t0));
    if (overlap <= EPS) continue;
    total += overlap;
    if (record.movement === want) good += overlap;
  }
  if (total <= EPS) return 0;
  return clamp01(good / total);
}

const msOf = (seconds) => Math.round(seconds * 1000);

/**
 * The candidates for one slot (SPEC-026 §5.2). Only materials whose origin is not reference/example are searched:
 * confirmed range proposals first, then `range.shots` shot ranges, then the whole clip when it is long enough.
 * @param {string} project @param {string} slotId
 * @param {{ limit?: number, host?: any, makeHost?: (input: { project: string }) => Promise<any>, env?: Record<string, string | undefined> }} [options]
 */
export async function candidatesForSlot(project, slotId, options = {}) {
  const root = resolve(project);
  const limit = options.limit === undefined ? 5 : Number(options.limit);
  if (!Number.isInteger(limit) || limit < 1) throw new PlanError('usage', '--limit is a whole number, 1 or more');
  const view = await planView(root, { env: options.env ?? process.env });
  if (!view.plan) throw new PlanError('no-plan', 'there is no plan');
  if (view.status === 'invalid') throw new PlanError('plan-invalid', 'the plan has errors: fix it before asking for candidates');
  const plan = view.plan;
  const shot = (Array.isArray(plan.shots) ? plan.shots : []).find((entry) => isObject(entry) && entry.id === slotId && isObject(entry.slot));
  if (!shot) throw new PlanError('no-slot', `no slot "${slotId}" in the plan`);
  const needDuration = Number(shot.slot.duration);
  const needMotion = typeof shot.slot.motion === 'string' && shot.slot.motion ? shot.slot.motion : null;

  /* materials: host media (videos) merged with cards.json entries */
  let host = options.host ?? null;
  let ownedHost = false;
  if (!host) {
    try {
      const made = await hostFor(root, options);
      host = made.host; ownedHost = made.owned;
    } catch { host = null; }
  }
  try {
    /** @type {Map<string, any>} */
    const materials = new Map();
    const cards = readCardsRaw(root);
    for (const [rawPath, entry] of Object.entries(cards.media)) {
      if (!isObject(entry)) continue;
      const path = posixPath(rawPath);
      const video = entry.kind === 'video' || (entry.kind === undefined && VIDEO_EXT.test(path));
      if (!video) continue;
      materials.set(path, { path, entry });
    }
    let hostMedia = [];
    if (host && typeof host.media === 'function') {
      try { hostMedia = await host.media(); } catch { hostMedia = []; }
    }
    for (const file of Array.isArray(hostMedia) ? hostMedia : []) {
      if (!isObject(file) || file.kind !== 'video' || typeof file.path !== 'string') continue;
      const path = posixPath(file.path);
      if (!materials.has(path)) materials.set(path, { path, entry: cards.media[path] ?? null });
    }

    const usage = projectUsage(root);
    /** @type {{ path: string, t0: number, t1: number | null }[]} */
    const usedClips = usage.clips
      .filter((clip) => typeof clip.path === 'string')
      .map((clip) => ({ path: posixPath(clip.path), t0: Number(clip.t0 ?? 0), t1: typeof clip.t1 === 'number' ? clip.t1 : null }));
    for (const entry of Array.isArray(plan.shots) ? plan.shots : []) {
      if (!isObject(entry) || typeof entry.source !== 'string' || !entry.source.trim()) continue;
      const range = rangeOfValue(entry.range);
      if (!range) continue;
      usedClips.push({ path: posixPath(entry.source), t0: range[0], t1: range[1] });
    }
    const usedPaths = new Set(usedClips.map((clip) => clip.path));
    const refPath = isObject(plan.reference) && typeof plan.reference.path === 'string' ? posixPath(plan.reference.path) : null;

    let referenceExcluded = 0;
    let usedExcluded = 0;
    let tooShortExcluded = 0;
    /** @type {any[]} */
    const candidates = [];
    const book = await openProposals(root);

    for (const material of [...materials.values()].sort((a, b) => a.path.localeCompare(b.path))) {
      const { path, entry } = material;
      const origin = originOfMaterial(path, entry, host);
      if (origin === 'reference' || origin === 'example' || (refPath !== null && path === refPath)) {
        referenceExcluded++;
        continue;
      }
      const sha = sha256HexOf(entry?.sha256)
        ?? (() => { try { return createHash('sha256').update(readFileSync(resolve(root, path))).digest('hex'); } catch { return null; } })();
      const sets = sha ? readEvidenceSets(root, sha) : {};
      const evidenceDur = Object.values(sets).map((set) => finiteNum(set?.source?.duration)).find((value) => value !== null && value > 0) ?? null;
      const duration = finiteNum(entry?.duration) !== null && entry.duration > 0 ? entry.duration : evidenceDur;
      const motionRecords = motionRecordsOf(Array.isArray(sets.motion?.records) ? sets.motion.records : []);

      /* ranges: confirmed proposals, then range.shots, then the whole clip; deduped per material */
      /** @type {Map<string, { t0: number, t1: number, confirmed: boolean, evidenceIds: Set<string> }>} */
      const ranges = new Map();
      const addRange = (rawRange, confirmed, evidenceId) => {
        const range = normalizeCandidateRange(rawRange);
        if (!range) return;
        const key = `${msOf(range[0])}-${msOf(range[1])}`;
        const existing = ranges.get(key);
        if (existing) {
          existing.confirmed = existing.confirmed || confirmed;
          if (typeof evidenceId === 'string' && evidenceId) existing.evidenceIds.add(evidenceId);
        } else {
          ranges.set(key, { t0: range[0], t1: range[1], confirmed, evidenceIds: new Set(typeof evidenceId === 'string' && evidenceId ? [evidenceId] : []) });
        }
      };
      if (sha) {
        const proposals = await readProposalEvidence(root, sha);
        for (const proposal of proposals) {
          const entryStatus = book.raw.proposals?.[proposal.id]?.status ?? 'proposed';
          if (entryStatus !== 'confirmed' && entryStatus !== 'materialized') continue;
          addRange(proposal.range, true, proposal.evidenceId);
        }
        const rangeRecords = Array.isArray(sets['range.shots']?.records) ? sets['range.shots'].records : [];
        for (const record of rangeRecords) {
          if (!isObject(record) || record.cap !== 'range.shots' || !isObject(record.m)) continue;
          const evidenceId = typeof record.evidenceId === 'string' ? record.evidenceId : null;
          for (const item of Array.isArray(record.m.shots) ? record.m.shots : []) {
            const raw = Array.isArray(item) ? item : isObject(item) ? [item.start ?? item.t0, item.end ?? item.t1] : null;
            if (raw) addRange(raw, false, evidenceId);
          }
        }
      }
      if (duration !== null && duration > 0) addRange([0, round3(duration)], false, null);

      const materialUnused = usedPaths.has(path) ? 0 : 1;
      const isExactUsed = (t0, t1) => usedClips.some((clip) => clip.path === path && msOf(clip.t0) === msOf(t0)
        && (clip.t1 === null ? duration !== null && msOf(duration) === msOf(t1) : msOf(clip.t1) === msOf(t1)));

      for (const item of ranges.values()) {
        const candDur = item.t1 - item.t0;
        if (candDur + 1e-9 < needDuration) { tooShortExcluded++; continue; }
        if (isExactUsed(item.t0, item.t1)) { usedExcluded++; continue; }
        const denom = Math.max(candDur, needDuration);
        const durationFit = denom > 0 ? clamp01(1 - Math.abs(candDur - needDuration) / denom) : 0;
        const confirmedRange = item.confirmed ? 1 : 0;
        const motion = motionFitOf(needMotion, motionRecords, item.t0, item.t1);
        const evidenceIds = new Set(item.evidenceIds);
        for (const record of motionRecords) {
          if (!record.evidenceId || record.t0 === null || record.t1 === null) continue;
          if (Math.min(item.t1, record.t1) - Math.max(item.t0, record.t0) > EPS) evidenceIds.add(record.evidenceId);
        }
        const parts = {
          durationFit: round4(durationFit),
          confirmedRange,
          motion: round4(motion),
          unused: materialUnused,
          semantic: null,
        };
        const score = round4(CANDIDATE_WEIGHTS.durationFit * parts.durationFit + CANDIDATE_WEIGHTS.confirmedRange * parts.confirmedRange
          + CANDIDATE_WEIGHTS.motion * parts.motion + CANDIDATE_WEIGHTS.unused * parts.unused);
        candidates.push({ source: path, range: [item.t0, item.t1], score, parts, evidenceIds: [...evidenceIds] });
      }
    }

    candidates.sort((a, b) => (b.score - a.score)
      || (b.parts.confirmedRange - a.parts.confirmedRange)
      || (b.parts.durationFit - a.parts.durationFit)
      || (b.parts.motion - a.parts.motion)
      || (b.parts.unused - a.parts.unused)
      || a.source.localeCompare(b.source)
      || (a.range[0] - b.range[0])
      || (a.range[1] - b.range[1]));
    return {
      ok: true,
      slot: slotId,
      need: { duration: round3(needDuration), motion: needMotion },
      candidates: candidates.slice(0, limit),
      excluded: { reference: referenceExcluded, used: usedExcluded, tooShort: tooShortExcluded },
    };
  } finally {
    if (ownedHost && host && typeof host.close === 'function') {
      try { await host.close(); } catch { /* closing a host is best-effort */ }
    }
  }
}

