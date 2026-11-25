// @ts-check
/**
 * `openfilm breakdown`: what a project's footage is, from material cards. The facts live in `.film/analysis/`; the
 * cards index in `.film/cards.json` is a derived read model. `status` and `find` only read; `card`, `probe` and
 * `index` write, under the analysis lock.
 *
 * The command answers in human lines or, with `--json`, one `openfilm.breakdown/0` object. Exit status: 0 done (an
 * empty answer is done), 1 the work failed, 2 a wrong command or no project.
 */
import { readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { libraryCoverage, openCards, stateOf } from './cards-store.mjs';
import { createBreakdownHost, originOf } from './breakdown-host.mjs';
import { readFilmFile } from './film-doc.mjs';
import { inferRole } from './inspect.mjs';
import { fingerprint } from './media-fingerprint.mjs';
import { lookProject } from './plugin-look.mjs';
import { fileOf } from './shared.mjs';

export const ENVELOPE_SCHEMA = 'openfilm.breakdown/0';

export const BREAKDOWN_HELP = `openfilm breakdown status|find|card|probe|index

  What the project's footage is, from material cards: facts stored under .film/analysis/ and summarized in
  .film/cards.json. Videos and sounds only; pictures are not broken down yet.

  status              how much of the project has a card, and what the film uses without one (reads only)
  find                media with a card, filtered and sorted by its facts (reads only)
  card <path|sha>     build the card for one file; cached unless --force
  probe <path> …      run one deeper capability (--shots, --vad, --music) without changing the card
  index               build cards for the project's footage, a few minutes at a time

  --json              one JSON object instead of the human lines
  --help              this text`;

/** The project path a film names, `/` separated. @param {string} path */
const posix = (path) => String(path).split(sep).join('/');

/** The help as the command that ran this names itself. @param {string} text @param {string} run */
const named = (text, run) => text.replace(/^( {2})?openfilm(?= )/gm, `$1${run}`);

/**
 * What the film uses: each clip with the project path its src names. Reads film.html; no ffprobe, no model.
 * @param {string} project
 * @returns {{ clips: { id?: string, src?: string, path: string | null }[], byPath: Map<string, number> }}
 */
export function projectUsage(project) {
  /** @type {{ id?: string, src?: string, path: string | null }[]} */
  const clips = [];
  let doc;
  try {
    doc = readFilmFile(readFileSync(join(resolve(project), 'film.html'), 'utf8')).doc;
  } catch {
    return { clips, byPath: new Map() };
  }
  for (const track of doc?.tracks ?? []) {
    for (const clip of track.clips ?? []) {
      let path = null;
      const src = typeof clip.src === 'string' ? clip.src : '';
      if (src && !/^[a-z][a-z0-9+.-]*:/i.test(src)) {
        try {
          path = posix(relative(resolve(project), fileOf(resolve(project), 'film.html', src)));
        } catch { /* a src outside the film, or a link that leads nowhere: no path to count */ }
      }
      clips.push({ id: clip.id, src: clip.src, path });
    }
  }
  /** @type {Map<string, number>} */
  const byPath = new Map();
  for (const clip of clips) if (clip.path) byPath.set(clip.path, (byPath.get(clip.path) ?? 0) + 1);
  return { clips, byPath };
}

/**
 * @typedef {{ schema: string, ok: boolean, command: string, cached?: boolean, costMs?: number,
 *   warnings?: string[], next?: string[], error?: { code: string, message: string }, [field: string]: any }} Envelope
 * @typedef {{ run: string, cwd: string, json: boolean, started: number, makeHost: typeof createBreakdownHost }} Context
 */

/** @param {string} command @param {string} code @param {string} message @param {{ next?: string[] }} [extra] @returns {Envelope} */
function failure(command, code, message, { next } = {}) {
  return {
    schema: ENVELOPE_SCHEMA,
    ok: false,
    command,
    error: { code, message },
    ...(next ? { next } : {}),
  };
}

/**
 * A wrong command: the message (and the help) on stderr, or the envelope on stdout with `--json`.
 * @param {Context} ctx @param {string} command @param {string} message
 */
function usage(ctx, command, message) {
  if (ctx.json) return { code: /** @type {const} */ (2), lines: [JSON.stringify(failure(command, 'usage', message), null, 2)] };
  return {
    code: /** @type {const} */ (2),
    lines: [],
    stderr: [`${ctx.run} breakdown ${command}: ${message}`, '', named(BREAKDOWN_HELP, ctx.run)],
  };
}

/** @param {Context} ctx @param {string} command */
function noProject(ctx, command) {
  const message = `${resolve(ctx.cwd)} is not in a project`;
  const next = [`${ctx.run} open ${resolve(ctx.cwd)}`];
  if (ctx.json) return { code: /** @type {const} */ (2), lines: [JSON.stringify(failure(command, 'no-project', message, { next }), null, 2)] };
  return { code: /** @type {const} */ (2), lines: [], stderr: [`${ctx.run} breakdown ${command}: ${message}`, `next  ${next[0]}`] };
}

/**
 * Parse one subcommand's words. Its own options: `--music` is a fact to find by here and a probe there.
 * @param {Context} ctx @param {string} command @param {string[]} words
 * @param {import('node:util').ParseArgsConfig['options']} options
 */
function wordsOf(ctx, command, words, options) {
  let parsed;
  try {
    parsed = parseArgs({ args: words, allowPositionals: false, options: { ...options, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  } catch (error) {
    return { error: usage(ctx, command, /** @type {Error} */ (error).message.replace(/\. To specify a positional argument.*$/s, '')) };
  }
  if (parsed.values.help) return { done: { code: /** @type {const} */ (0), lines: [named(BREAKDOWN_HELP, ctx.run)] } };
  return { values: /** @type {Record<string, string | boolean | undefined>} */ (parsed.values), json: Boolean(parsed.values.json) };
}

/** A range `MIN:MAX`, both ends inside. @param {string} text @param {string} flag */
function rangeOf(text, flag) {
  const m = /^(-?\d+(?:\.\d+)?):(-?\d+(?:\.\d+)?)$/.exec(String(text).trim());
  if (!m) throw new Error(`${flag} is a range MIN:MAX, not ${text}`);
  const lo = Number(m[1]);
  const hi = Number(m[2]);
  if (lo > hi) throw new Error(`${flag} starts after it ends (${text})`);
  return { lo, hi };
}

/** A comma-separated set, every word inside `allowed`. @param {string} text @param {string[]} allowed @param {string} flag */
function setOf(text, allowed, flag) {
  const words = String(text).split(',').map((word) => word.trim()).filter(Boolean);
  const wrong = words.filter((word) => !allowed.includes(word));
  if (!words.length || wrong.length) throw new Error(`${flag} takes ${allowed.join(', ')}, not ${wrong.join(', ') || 'nothing'}`);
  return new Set(words);
}

/** @param {any} entry @param {(entry: any) => number | null} value */
const number = (entry, value) => {
  const n = value(entry);
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

const SORTS = ['path', 'duration', 'luma', 'warmth', 'speech', 'music', 'used'];
const FACT_OF = {
  duration: (/** @type {any} */ entry) => entry.duration,
  luma: (/** @type {any} */ entry) => entry.color?.brightness,
  warmth: (/** @type {any} */ entry) => entry.color?.warmth,
  speech: (/** @type {any} */ entry) => entry.audio?.speechPct,
  music: (/** @type {any} */ entry) => entry.audio?.musicPct,
  used: (/** @type {any} */ entry) => entry.used?.clips,
};

/**
 * Order by one fact, the empty answer always last (then by path). `used` reads the other way: more used first.
 * @param {any[]} list @param {string} sort
 */
function sortEntries(list, sort) {
  if (sort === 'path') return [...list].sort((a, b) => a.path.localeCompare(b.path));
  const fact = FACT_OF[/** @type {keyof typeof FACT_OF} */ (sort)];
  const direction = sort === 'used' ? -1 : 1;
  return [...list].sort((a, b) => {
    const va = number(a, fact);
    const vb = number(b, fact);
    if (va == null && vb == null) return a.path.localeCompare(b.path);
    if (va == null) return 1;
    if (vb == null) return -1;
    if (va !== vb) return (va < vb ? -1 : 1) * direction;
    return a.path.localeCompare(b.path);
  });
}

/** One media file as `find` reports it: the card's facts where there is one, the file's own where not. */
async function entryOf(host, file, cards, usedByPath) {
  const stored = cards.get(file.path) ?? {};
  const state = stateOf(stored, file);
  let fp = typeof stored.fp === 'string' ? stored.fp : null;
  if (!fp && file.abs) fp = await fingerprint(file.abs).catch(() => null);
  const cut = file.path.lastIndexOf('/');
  const role = inferRole({ path: file.path, dir: cut > 0 ? file.path.slice(0, cut) : undefined });
  const made = fp && host.madeOf ? host.madeOf(fp) : undefined;
  return {
    path: file.path,
    fp: fp ?? null,
    sha256: stored.sha256 ?? null,
    size: file.size,
    mtime: file.mtime,
    kind: file.kind,
    duration: stored.duration ?? null,
    origin: stored.origin ?? originOf({ made, role }),
    state,
    at: stored.at ?? null,
    costMs: stored.costMs ?? null,
    warnings: stored.warnings ?? [],
    coverage: stored.coverage ?? null,
    color: stored.color ?? null,
    audio: stored.audio ?? null,
    used: { clips: usedByPath.get(file.path) ?? 0 },
  };
}

/** One line of `find`, the facts it can show, `-` where there is none. @param {any} entry */
function describe(entry) {
  const facts = [];
  if (entry.color) {
    if (entry.color.brightness != null) facts.push(`luma ${entry.color.brightness}`);
    if (entry.color.warmth != null) facts.push(`warmth ${entry.color.warmth}`);
    if (entry.color.shots != null) facts.push(`${entry.color.shots} shots`);
  }
  if (entry.audio) {
    if (entry.audio.speechPct != null) facts.push(`speech ${entry.audio.speechPct}%`);
    if (entry.audio.musicPct != null) facts.push(`music ${entry.audio.musicPct}%`);
    if (entry.audio.loudnessLufs != null) facts.push(`${entry.audio.loudnessLufs} LUFS`);
  }
  const seconds = entry.duration == null ? '-' : `${Number(entry.duration).toFixed(1)}s`;
  return `${entry.path.padEnd(34)} ${String(entry.kind).padEnd(5)} ${String(entry.state).padEnd(7)} ${seconds.padStart(7)}  ${facts.length ? facts.join(' · ') : '-'}  used ${entry.used.clips}`;
}

/** @param {Context} ctx @param {string[]} words */
async function statusCommand(ctx, words) {
  const parsed = wordsOf(ctx, 'status', words, {});
  if (parsed.error) return parsed.error;
  if (parsed.done) return parsed.done;
  ctx.json = Boolean(parsed.json);

  const project = lookProject([], ctx.cwd);
  if (!project) return noProject(ctx, 'status');

  const host = await ctx.makeHost({ project });
  const cards = await openCards(host.project);
  const media = await host.media();
  const usage = projectUsage(host.project);
  const usedPaths = [...usage.byPath.keys()];
  const coverage = libraryCoverage(cards.raw, media, usedPaths);

  /** @type {Record<string, number>} */
  const counts = { none: 0, running: 0, partial: 0, done: 0, stale: 0, failed: 0 };
  for (const file of media) counts[stateOf(cards.get(file.path), file)] += 1;
  const current = new Map(media.map((file) => [file.path, file]));
  const unanalyzedUsed = usedPaths.filter((path) => {
    const state = stateOf(cards.get(path), current.get(path));
    return state === 'none' || state === 'failed' || state === 'stale';
  });

  const warnings = [];
  if (cards.corrupt) warnings.push('cards-index-corrupt');
  const index = cards.raw.index ?? { state: 'idle', done: 0, total: 0, by: 'cli' };
  const next = [];
  if (unanalyzedUsed.length) next.push(`${ctx.run} breakdown card ${unanalyzedUsed[0]} --json`);
  if (coverage.analyzed < coverage.total) next.push(`${ctx.run} breakdown index --max-minutes=2`);
  if (!next.length) next.push(`${ctx.run} breakdown find --used --json`);

  if (ctx.json) {
    /** @type {Envelope} */
    const value = {
      schema: ENVELOPE_SCHEMA,
      ok: true,
      command: 'status',
      cached: true,
      costMs: Date.now() - ctx.started,
      project: host.project,
      coverage,
      counts,
      index,
      used: { clips: usage.clips.length },
      unanalyzedUsed,
      warnings,
      next,
    };
    return { code: /** @type {const} */ (0), lines: [JSON.stringify(value, null, 2)] };
  }

  const lines = [
    `project  ${host.project}`,
    `cards    ${coverage.analyzed}/${coverage.total} analyzed · ${counts.stale} stale · ${counts.failed} failed · index ${index.state}`,
  ];
  if (unanalyzedUsed.length) {
    lines.push(`used without a card  ${unanalyzedUsed.length}`);
    for (const path of unanalyzedUsed.slice(0, 5)) lines.push(`  ${path}`);
    if (unanalyzedUsed.length > 5) lines.push(`  … ${unanalyzedUsed.length - 5} more`);
  }
  for (const warning of warnings) lines.push(`! ${warning}: the cards index could not be read; the next write rebuilds it`);
  lines.push(`next  ${next[0]}`);
  return { code: /** @type {const} */ (0), lines };
}

/** @param {Context} ctx @param {string[]} words */
async function findCommand(ctx, words) {
  const parsed = wordsOf(ctx, 'find', words, {
    used: { type: 'boolean' },
    unused: { type: 'boolean' },
    origin: { type: 'string' },
    kind: { type: 'string' },
    q: { type: 'string' },
    'min-duration': { type: 'string' },
    'max-duration': { type: 'string' },
    luma: { type: 'string' },
    warmth: { type: 'string' },
    speech: { type: 'string' },
    music: { type: 'string' },
    warnings: { type: 'boolean' },
    'no-warnings': { type: 'boolean' },
    analyzed: { type: 'boolean' },
    unanalyzed: { type: 'boolean' },
    sort: { type: 'string' },
    limit: { type: 'string' },
    all: { type: 'boolean' },
  });
  if (parsed.error) return parsed.error;
  if (parsed.done) return parsed.done;
  ctx.json = Boolean(parsed.json);
  const o = parsed.values ?? {};

  const opposite = (/** @type {boolean | undefined} */ a, /** @type {boolean | undefined} */ b, /** @type {string} */ pair) => {
    if (a && b) throw new Error(`--${pair.split('/')[0]} and --${pair.split('/')[1]} say opposite things`);
  };
  /** @type {Set<string> | null} */
  let origins = null;
  /** @type {Set<string> | null} */
  let kinds = null;
  /** @type {Record<string, { lo: number, hi: number }>} */
  const ranges = {};
  /** @type {{ min?: number, max?: number }} */
  const duration = {};
  let sort = 'path';
  let limit = 50;
  try {
    opposite(o.used, o.unused, 'used/unused');
    opposite(o.warnings, o['no-warnings'], 'warnings/no-warnings');
    opposite(o.analyzed, o.unanalyzed, 'analyzed/unanalyzed');
    if (o.origin != null) origins = setOf(String(o.origin), ['generated', 'found', 'imported', 'reference', 'example'], '--origin');
    if (o.kind != null) kinds = setOf(String(o.kind), ['video', 'audio'], '--kind');
    for (const flag of ['luma', 'warmth', 'speech', 'music']) {
      const text = o[flag];
      if (text != null) ranges[flag] = rangeOf(String(text), `--${flag}`);
    }
    if (o['min-duration'] != null) {
      duration.min = Number(o['min-duration']);
      if (!Number.isFinite(duration.min) || duration.min < 0) throw new Error(`--min-duration is a number of seconds, not ${o['min-duration']}`);
    }
    if (o['max-duration'] != null) {
      duration.max = Number(o['max-duration']);
      if (!Number.isFinite(duration.max) || duration.max < 0) throw new Error(`--max-duration is a number of seconds, not ${o['max-duration']}`);
    }
    if (o.sort != null) {
      if (!SORTS.includes(String(o.sort))) throw new Error(`--sort is one of ${SORTS.join(', ')}, not ${o.sort}`);
      sort = String(o.sort);
    }
    if (o.limit != null) {
      limit = Number(o.limit);
      if (!Number.isInteger(limit) || limit < 1) throw new Error(`--limit is a whole number from 1, not ${o.limit}`);
    }
  } catch (error) {
    return usage(ctx, 'find', /** @type {Error} */ (error).message);
  }

  const project = lookProject([], ctx.cwd);
  if (!project) return noProject(ctx, 'find');

  const host = await ctx.makeHost({ project });
  const cards = await openCards(host.project);
  const media = await host.media();
  const filmUsage = projectUsage(host.project);
  const coverage = libraryCoverage(cards.raw, media, [...filmUsage.byPath.keys()]);

  /** @type {any[]} */
  const entries = [];
  for (const file of media) entries.push(await entryOf(host, file, cards, filmUsage.byPath));

  const within = (/** @type {number | null} */ value, /** @type {{ lo: number, hi: number } | undefined} */ range) => value != null && (!range || (value >= range.lo && value <= range.hi));
  const matched = entries.filter((entry) => {
    if (o.used && entry.used.clips === 0) return false;
    if (o.unused && entry.used.clips > 0) return false;
    if (origins && !origins.has(entry.origin)) return false;
    if (kinds && !kinds.has(entry.kind)) return false;
    if (o.q != null && !String(entry.path).toLowerCase().includes(String(o.q).toLowerCase())) return false;
    if (duration.min != null && !(entry.duration != null && entry.duration >= duration.min)) return false;
    if (duration.max != null && !(entry.duration != null && entry.duration <= duration.max)) return false;
    if (ranges.luma && !within(number(entry, FACT_OF.luma), ranges.luma)) return false;
    if (ranges.warmth && !within(number(entry, FACT_OF.warmth), ranges.warmth)) return false;
    if (ranges.speech && !within(number(entry, FACT_OF.speech), ranges.speech)) return false;
    if (ranges.music && !within(number(entry, FACT_OF.music), ranges.music)) return false;
    if (o.warnings && entry.warnings.length === 0) return false;
    if (o['no-warnings'] && entry.warnings.length > 0) return false;
    const analyzed = entry.state === 'done' || entry.state === 'partial';
    if (o.analyzed && !analyzed) return false;
    if (o.unanalyzed && analyzed) return false;
    return true;
  });

  const sorted = sortEntries(matched, sort);
  const shown = o.all ? sorted : sorted.slice(0, limit);
  const warnings = [];
  if (cards.corrupt) warnings.push('cards-index-corrupt');
  const next = [];
  if (!matched.length && coverage.analyzed < coverage.total) next.push(`${ctx.run} breakdown index --max-minutes=2`);

  if (ctx.json) {
    /** @type {Envelope} */
    const value = {
      schema: ENVELOPE_SCHEMA,
      ok: true,
      command: 'find',
      cached: true,
      costMs: Date.now() - ctx.started,
      coverage,
      media: shown,
      matched: matched.length,
      warnings,
      next,
    };
    return { code: /** @type {const} */ (0), lines: [JSON.stringify(value, null, 2)] };
  }

  const lines = [`find  ${shown.length} of ${matched.length} matched · ${coverage.analyzed}/${coverage.total} analyzed`];
  for (const entry of shown) lines.push(describe(entry));
  if (!shown.length) lines.push('no media matched');
  if (shown.length < matched.length) lines.push(`— ${matched.length - shown.length} more (--all)`);
  for (const warning of warnings) lines.push(`! ${warning}: the cards index could not be read; the next write rebuilds it`);
  if (next.length) lines.push(`next  ${next[0]}`);
  return { code: /** @type {const} */ (0), lines };
}

/**
 * @param {string[]} argv what was typed after `breakdown`
 * @param {{ run?: string, cwd?: string, makeHost?: typeof createBreakdownHost }} [options]
 * @returns {Promise<{ code: 0 | 1 | 2, lines: string[], stderr?: string[] }>}
 */
export async function breakdownCommand(argv, { run = 'openfilm', cwd = process.cwd(), makeHost = createBreakdownHost } = {}) {
  const sub = argv[0];
  const rest = argv.slice(1);
  if (!sub || sub === '--help' || sub === '-h') {
    return { code: sub ? 0 : 2, lines: [named(BREAKDOWN_HELP, run)] };
  }
  if (sub !== 'status' && sub !== 'find') {
    const json = argv.includes('--json');
    return json
      ? { code: 2, lines: [JSON.stringify(failure(sub, 'usage', `unknown command: ${run} breakdown ${sub}`), null, 2)] }
      : { code: 2, lines: [], stderr: [`${run} breakdown: unknown command \`${sub}\``, '', named(BREAKDOWN_HELP, run)] };
  }
  /** @type {Context} */
  const ctx = { run, cwd, json: argv.includes('--json'), started: Date.now(), makeHost };
  return sub === 'status' ? statusCommand(ctx, rest) : findCommand(ctx, rest);
}
