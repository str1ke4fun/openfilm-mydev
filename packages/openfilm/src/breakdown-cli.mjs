// @ts-check
/**
 * `openfilm breakdown`: what a project's footage is, from material cards. The facts live in `.film/analysis/`; the
 * cards index in `.film/cards.json` is a derived read model. `status`, `find` and `enrich status` only read; `open`
 * writes the small workspace manifest; `card`, `probe`, `index` and `enrich run` write evidence under the analysis
 * lock; `enrich plan` files a plan and its consent in `.film/enrich-plans.json`.
 *
 * The command answers in human lines or, with `--json`, one `openfilm.breakdown/0` object. Exit status: 0 done (an
 * empty answer is done), 1 the work failed, 2 a wrong command or no project.
 */
import { randomBytes } from 'node:crypto';
import { relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { evidenceIdOf, uses } from './auto-edit/observation.mjs';
import { libraryCoverage, openCards, stateOf } from './cards-store.mjs';
import { createBreakdownHost, HostError, loadBreakdown, originOf, withAnalysisLock } from './breakdown-host.mjs';
import { checkBudget, noteRun, openEnrich } from './enrich-store.mjs';
import { inferRole } from './inspect.mjs';
import { fingerprint } from './media-fingerprint.mjs';
import { lookProject } from './plugin-look.mjs';
import { findProposalEvidence, openProposals, readProposalEvidence, TRANSITIONS, writeProposalEvidence } from './proposals-store.mjs';
import { collectGarbage, deriveAsset, deriveList, deriveShow, DeriveError, MODES, RECIPES, removeDerived } from './derive.mjs';
import { refreshRangeSummaries } from './range-summary.mjs';
import { summarizeAudio, summarizeColor } from './card-summary.mjs';
import { openWorkspace, projectReport, projectUsage } from './workspace.mjs';

export const ENVELOPE_SCHEMA = 'openfilm.breakdown/0';

export const BREAKDOWN_HELP = `openfilm breakdown open|status|find|card|probe|index|enrich|ranges|propose|confirm|reject|derive

  What the project's footage is, from material cards: facts stored under .film/analysis/ and summarized in
  .film/cards.json. Videos and sounds only; pictures are not broken down yet.

  open                make or read the workspace manifest and report coverage (writes one small file)
  status              how much of the project has a card, and what the film uses without one (reads only)
  find                media with a card, filtered and sorted by its facts (reads only)
  card <path|sha>     build the card for one file; cached unless --force
  probe <path> …      run one deeper capability (--shots, --vad, --music, --cap <id>) without changing the card;
                      --range t0:t1 with --cap probes that part of the file only
  index               build cards for the project's footage, a few minutes at a time
  ranges <path>       the parts of a file that were proposed, confirmed or measured, and how the film uses them
  propose <path>      file a range claim (--from --to --claim --because); an LLM or a person proposes, never derives
  confirm <proposalId> / reject <proposalId>   decide a proposal; neither materializes anything
  derive <path>       materialize a span (--from --to --recipe trim|trim-audio
                      [--mode copy|visually-lossless|generation|pcm] --confirm, with a confirmed
                      --proposal <id> or --used); pcm writes a WAV analysis copy and is trim-audio only;
                      --list, --show <id>, --rm <id>, --gc [--dry-run] [--days 30] read or collect derived files
  enrich plan <path> --gap <field> [--tool <id>]   price and consent for filling one gap
  enrich run <planId> [--confirm]                  run an approved plan and reproject the card
  enrich status <path>                             what the card knows, its gaps, and its plans

  --json              one JSON object instead of the human lines
  --help              this text`;

/** The help as the command that ran this names itself. @param {string} text @param {string} run */
const named = (text, run) => text.replace(/^( {2})?openfilm(?= )/gm, `$1${run}`);

/**
 * @typedef {{ schema: string, ok: boolean, command: string, cached?: boolean, costMs?: number,
 *   warnings?: string[], next?: string[], error?: { code: string, message: string }, [field: string]: any }} Envelope
 * @typedef {{ run: string, cwd: string, json: boolean, started: number, makeHost: typeof createBreakdownHost,
 *   deriveRun?: (job: { input: string, output: string, recipe: string, mode: 'copy' | 'visually-lossless' | 'generation' | 'pcm', t0: number, t1: number }) => Promise<void> }} Context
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
 * A command that ran and failed: its own code on stderr, or the envelope on stdout.
 * @param {Context} ctx @param {string} command @param {unknown} error @param {string} [code]
 */
function failed(ctx, command, error, code) {
  const errorCode = code ?? (error instanceof HostError ? error.code : 'analysis-failed');
  const message = error instanceof Error ? error.message : String(error);
  if (ctx.json) return { code: /** @type {const} */ (1), lines: [JSON.stringify(failure(command, errorCode, message), null, 2)] };
  return { code: /** @type {const} */ (1), lines: [], stderr: [`${ctx.run} breakdown ${command}: ${message}`] };
}

/**
 * A command that needs a yes and did not get one: exit 2, like a wrong command, but with its own code.
 * @param {Context} ctx @param {string} command @param {string} code @param {string} message
 */
function refused(ctx, command, code, message) {
  const next = [`${ctx.run} breakdown ${command} … --confirm`];
  if (ctx.json) return { code: /** @type {const} */ (2), lines: [JSON.stringify(failure(command, code, message, { next }), null, 2)] };
  return { code: /** @type {const} */ (2), lines: [], stderr: [`${ctx.run} breakdown ${command}: ${message}`, `next  ${next[0]}`] };
}

/**
 * Parse one subcommand's words. Its own options: `--music` is a fact to find by here and a probe there.
 * @param {Context} ctx @param {string} command @param {string[]} words
 * @param {import('node:util').ParseArgsConfig['options']} options
 * @param {{ positionals?: boolean }} [shape]
 */
function wordsOf(ctx, command, words, options, { positionals = false } = {}) {
  let parsed;
  try {
    parsed = parseArgs({ args: words, allowPositionals: positionals, options: { ...options, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  } catch (error) {
    return { error: usage(ctx, command, /** @type {Error} */ (error).message.replace(/\. To specify a positional argument.*$/s, '')) };
  }
  if (parsed.values.help) return { done: { code: /** @type {const} */ (0), lines: [named(BREAKDOWN_HELP, ctx.run)] } };
  return {
    values: /** @type {Record<string, string | boolean | undefined>} */ (parsed.values),
    positionals: parsed.positionals,
    json: Boolean(parsed.values.json),
  };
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

/** The shortest span a range command takes, in seconds (SPEC-019 `RANGE_MIN_SECONDS`). */
const RANGE_MIN_SECONDS = 0.1;

/**
 * A span checked against its source: an end after its start, inside the file, long enough. What it returns is the
 * asked seconds, rounded to milliseconds; frame snapping is the capability's business, not the command's.
 * @param {{ lo: number, hi: number }} span @param {string} flag @param {number} duration
 * @returns {{ t0: number, t1: number }}
 */
function spanOf(span, flag, duration) {
  if (!(span.hi > span.lo)) throw new Error(`${flag} needs an end after its start (${span.lo}:${span.hi})`);
  if (span.lo < 0) throw new Error(`${flag} starts below 0 (${span.lo})`);
  if (Number.isFinite(duration) && duration > 0 && span.hi > duration + 0.0005) {
    throw new Error(`${flag} ends past the file's length of ${duration} s (${span.hi})`);
  }
  if (span.hi - span.lo < RANGE_MIN_SECONDS - 1e-9) {
    throw new Error(`${flag} is shorter than ${RANGE_MIN_SECONDS} s (${span.lo}:${span.hi})`);
  }
  return { t0: Math.round(span.lo * 1000) / 1000, t1: Math.round(span.hi * 1000) / 1000 };
}

/** A proposal id: `prop_` and a sortable time, with randomness so two tools cannot choose one. */
const proposalId = () => `prop_${Date.now().toString(36)}${randomBytes(6).toString('hex')}`;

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
async function openCommand(ctx, words) {
  const parsed = wordsOf(ctx, 'open', words, {});
  if (parsed.error) return parsed.error;
  if (parsed.done) return parsed.done;
  ctx.json = Boolean(parsed.json);

  const project = lookProject([], ctx.cwd);
  if (!project) return noProject(ctx, 'open');

  const host = await ctx.makeHost({ project });
  let result;
  try {
    result = await openWorkspace(host);
  } catch (error) {
    return failed(ctx, 'open', error, 'workspace-failed');
  }

  const { coverage, counts, index, warnings } = result;
  const unanalyzed = coverage.total - coverage.analyzed;
  const next = [];
  if (coverage.total === 0) next.push(`${ctx.run} breakdown find --json`);
  else if (unanalyzed > 0) next.push(`${ctx.run} breakdown index --max-minutes=2`);
  else next.push(`${ctx.run} breakdown find --used --json`);

  if (ctx.json) {
    /** @type {Envelope} */
    const value = {
      schema: ENVELOPE_SCHEMA,
      ok: true,
      command: 'open',
      costMs: Date.now() - ctx.started,
      project: host.project,
      created: result.created,
      workspace: result.workspace,
      coverage,
      counts,
      index,
      used: result.used,
      warnings,
      next,
    };
    return { code: /** @type {const} */ (0), lines: [JSON.stringify(value, null, 2)] };
  }

  const shown = relative(host.project, result.file).replace(/\\/g, '/');
  const lines = [
    `${'project'.padEnd(11)}${host.project}`,
    `${'workspace'.padEnd(11)}${shown}  ${result.created ? 'opened' : 'already open'}`,
    `${'cards'.padEnd(11)}${coverage.analyzed}/${coverage.total} analyzed · ${unanalyzed} unanalyzed · index ${index.state}`,
  ];
  for (const warning of warnings) lines.push(`! ${warning}`);
  lines.push(`${'next'.padEnd(11)}${next[0]}`);
  return { code: /** @type {const} */ (0), lines };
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
  const report = await projectReport(host);
  const { coverage, counts, unanalyzedUsed, index, warnings, used } = report;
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
      used,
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

/** The colour facts a card summary holds, for one human line. @param {any} summary */
function colorFacts(summary) {
  const facts = [];
  if (summary.brightness != null) facts.push(`luma ${summary.brightness}`);
  if (summary.warmth != null) facts.push(`warmth ${summary.warmth}`);
  if (summary.saturation != null) facts.push(`sat ${summary.saturation}`);
  if (summary.contrast != null) facts.push(`contrast ${summary.contrast}`);
  if (summary.shots != null) facts.push(`${summary.shots} shots`);
  if (summary.palette.length) facts.push(`${summary.palette.length} colours`);
  return facts.join(' · ') || '-';
}

/** The sound facts a card summary holds, for one human line. @param {any} summary */
function audioFacts(summary) {
  const facts = [];
  if (summary.speechPct != null) facts.push(`speech ${summary.speechPct}%`);
  if (summary.musicPct != null) facts.push(`music ${summary.musicPct}%`);
  if (summary.silencePct != null) facts.push(`silence ${summary.silencePct}%`);
  if (summary.loudnessLufs != null) facts.push(`${summary.loudnessLufs} LUFS`);
  if (summary.onsetPerMin != null) facts.push(`${summary.onsetPerMin} onsets/min`);
  if (summary.tempoBpm != null) facts.push(`${summary.tempoBpm} BPM${summary.tempoAmbiguous ? '?' : ''}`);
  return facts.join(' · ') || '-';
}

/**
 * The `cards.json` entry for a file whose cards were just built or read back.
 * @param {any} host @param {any} file @param {any} source @param {any} result @param {any} stored
 */
async function entryOfBuild(host, file, source, result, stored) {
  /** @type {Record<string, any>} */
  const raw = {};
  for (const card of result.cards) if (card?.kind) raw[card.kind] = card;
  const ranCaps = new Set(Object.values(raw).flatMap((card) => card.coverage?.ran ?? []));
  const records = (await host.recordsOf(source.sha256)).filter((record) => ranCaps.has(record.cap));
  const expectedKinds = (Number(source.tech?.width) > 0 && Number(source.tech?.height) > 0 ? 1 : 0)
    + (source.tech?.audio ? 1 : 0);

  /** @type {Record<string, any>} */
  const coverage = {};
  for (const [kind, card] of Object.entries(raw)) coverage[kind] = card.coverage ?? null;
  const warnings = [...new Set(Object.values(raw).flatMap((card) => /** @type {string[]} */ (card.warnings ?? [])))].sort();

  const cut = file.path.lastIndexOf('/');
  const role = inferRole({ path: file.path, dir: cut > 0 ? file.path.slice(0, cut) : undefined });
  const same = stored != null && stored.size === file.size && stored.mtime === file.mtime;
  const fp = same && typeof stored.fp === 'string' ? stored.fp : await fingerprint(file.abs);
  const origin = same && typeof stored.origin === 'string'
    ? stored.origin
    : originOf({ made: fp ? host.madeOf(fp) : undefined, role });

  return {
    raw,
    entry: {
      fp,
      sha256: String(source.sha256).toLowerCase(),
      size: file.size,
      mtime: file.mtime,
      kind: file.kind,
      duration: source.duration,
      origin,
      state: Object.keys(raw).length && Object.keys(raw).length >= expectedKinds ? 'done' : 'partial',
      at: new Date().toISOString(),
      costMs: result.costMs,
      warnings,
      coverage,
      color: raw.color ? summarizeColor(raw.color, records) : null,
      audio: raw.audio ? summarizeAudio(raw.audio, records) : null,
    },
  };
}

/**
 * How many of a card's facts stand in each state. The card decides; this only counts what it says.
 * @param {any} tagCard
 * @returns {{ total: number, known: number, partial: number, unknown: number, unsupported: number }}
 */
function factsSummary(tagCard) {
  const states = Object.values(tagCard?.facts ?? {}).map((/** @type {any} */ fact) => fact.state);
  const count = (/** @type {string} */ state) => states.filter((entry) => entry === state).length;
  return { total: states.length, known: count('known'), partial: count('partial'), unknown: count('unknown'), unsupported: count('unsupported') };
}

/** Irreversible actions a human should see refused, even in a short card. */
const DESTRUCTIVE_AFFORDANCES = new Set(['delete-source', 'reframe', 'clean-reuse']);

/**
 * The card's refusals, one readable line each. The JSON envelope leaves the
 * affordances structured; only the text view flattens them.
 * @param {any} tagCard
 */
function blockedLines(tagCard) {
  return (tagCard?.affordances ?? [])
    .filter((/** @type {any} */ entry) => DESTRUCTIVE_AFFORDANCES.has(entry.id) && entry.status === 'blocked')
    .map((/** @type {any} */ entry) => `blocked  ${entry.id}  ${entry.reason ?? 'blocked'}`);
}

/** @param {Context} ctx @param {string[]} words */
async function cardCommand(ctx, words) {
  const parsed = wordsOf(ctx, 'card', words, { force: { type: 'boolean' } }, { positionals: true });
  if (parsed.error) return parsed.error;
  if (parsed.done) return parsed.done;
  ctx.json = Boolean(parsed.json);
  const force = Boolean(parsed.values?.force);
  const key = parsed.positionals?.[0];
  if (!key) return usage(ctx, 'card', 'which file? give a project path or the start of a sha256');
  if (parsed.positionals.length > 1) return usage(ctx, 'card', 'one file at a time');

  const project = lookProject([], ctx.cwd);
  if (!project) return noProject(ctx, 'card');

  const host = await ctx.makeHost({ project });
  /** @type {any} */
  let file;
  try {
    file = await host.lookup(key);
  } catch (error) {
    return failed(ctx, 'card', error);
  }

  const before = await openCards(host.project);
  const known = before.get(file.path);
  const unchanged = known != null && known.size === file.size && known.mtime === file.mtime;
  const knownSha = unchanged && typeof known.sha256 === 'string' ? known.sha256 : undefined;

  /** @type {any} */
  let source;
  try {
    source = await host.sourceOf(file, { sha256: knownSha });
  } catch (error) {
    return failed(ctx, 'card', error);
  }

  /** @type {any} */
  let outcome;
  try {
    outcome = await withAnalysisLock(host.project, async () => {
      const result = await host.cardsOf(source, { force });
      const cards = await openCards(host.project);
      const { entry, raw } = await entryOfBuild(host, file, source, result, cards.get(file.path));
      cards.set(file.path, entry);
      await cards.flush();
      return { result, entry, raw, cards };
    });
  } catch (error) {
    return failed(ctx, 'card', error);
  }

  const { result, entry, raw } = outcome;
  const used = projectUsage(host.project).byPath;
  const media = { path: file.path, ...entry, used: { clips: used.get(file.path) ?? 0 } };
  const next = [];

  /** @type {any} */
  let tagCard;
  try {
    tagCard = await host.tagCardOf(source);
  } catch (error) {
    return failed(ctx, 'card', error);
  }

  if (ctx.json) {
    /** @type {Envelope} */
    const value = {
      schema: ENVELOPE_SCHEMA,
      ok: true,
      command: 'card',
      cached: Boolean(result.cached),
      costMs: Date.now() - ctx.started,
      media,
      coverage: entry.coverage,
      cards: raw,
      tagCard,
      probes: [],
      warnings: entry.warnings,
      next,
    };
    return { code: /** @type {const} */ (0), lines: [JSON.stringify(value, null, 2)] };
  }

  const summary = factsSummary(tagCard);
  const lines = [
    `card  ${file.path}  ${entry.state}  ${result.cached ? 'cached' : `built in ${entry.costMs} ms`}`,
    `sha   ${entry.sha256.slice(0, 12)}…`,
  ];
  if (entry.color) lines.push(`color  ${colorFacts(entry.color)}  ${entry.color.confidence}`);
  if (entry.audio) lines.push(`audio  ${audioFacts(entry.audio)}  ${entry.audio.confidence}`);
  lines.push(`used  ${media.used.clips} clip${media.used.clips === 1 ? '' : 's'}`);
  lines.push(`facts  known ${summary.known}/${summary.total} · partial ${summary.partial} · unknown ${summary.unknown} · unsupported ${summary.unsupported}  ·  revision ${tagCard.revision}`);
  for (const gap of tagCard.unknowns) lines.push(`gap  ${gap.field}  ${gap.state}  ${gap.reason}`);
  lines.push(...blockedLines(tagCard));
  for (const warning of entry.warnings) lines.push(`! ${warning}`);
  return { code: /** @type {const} */ (0), lines };
}

/** The probe switches and the capability each runs. */
const PROBES = { shots: 'shots', vad: 'vad', music: 'music_activity' };
/** @param {string} name @returns {string} */
const capOf = (name) => PROBES[/** @type {keyof typeof PROBES} */ (name)] ?? name;
/** @param {Context} ctx @param {string[]} words */
async function probeCommand(ctx, words) {
  const parsed = wordsOf(ctx, 'probe', words, {
    shots: { type: 'boolean' },
    vad: { type: 'boolean' },
    music: { type: 'boolean' },
    cap: { type: 'string' },
    range: { type: 'string' },
    budget: { type: 'string' },
    'max-seconds': { type: 'string' },
  }, { positionals: true });
  if (parsed.error) return parsed.error;
  if (parsed.done) return parsed.done;
  ctx.json = Boolean(parsed.json);
  const o = parsed.values ?? {};
  const chosen = /** @type {('shots' | 'vad' | 'music')[]} */ (['shots', 'vad', 'music'].filter((name) => Boolean(o[name])));
  if (chosen.length > 1 || (o.cap != null && chosen.length)) return usage(ctx, 'probe', 'one probe at a time');
  if (!chosen.length && o.cap == null) return usage(ctx, 'probe', 'which probe? give --shots, --vad, --music or --cap <id>');
  const probe = o.cap == null ? chosen[0] : String(o.cap);
  /* The G10 refusal is the same at the CLI and the host, so a scripted probe and a library call agree. */
  const refusal = (await loadBreakdown()).refusalFor(probe);
  if (refusal) return failed(ctx, 'probe', new HostError('vetoed-capability', refusal));
  /** @type {{ lo: number, hi: number } | null} */
  let asked = null;
  if (o.range != null) {
    if (o.cap == null) return usage(ctx, 'probe', '--range needs --cap: a named capability is probed at a part of the file');
    try {
      asked = rangeOf(String(o.range), '--range');
    } catch (error) {
      return usage(ctx, 'probe', /** @type {Error} */ (error).message);
    }
    if (!(asked.hi > asked.lo)) return usage(ctx, 'probe', `--range needs an end after its start (${o.range})`);
  }
  const key = parsed.positionals?.[0];
  if (!key) return usage(ctx, 'probe', 'which file? give a project path or the start of a sha256');
  if (parsed.positionals.length > 1) return usage(ctx, 'probe', 'one file at a time');

  const level = String(o.budget ?? 'M').toUpperCase();
  if (!['S', 'M', 'L', 'XL'].includes(level)) return usage(ctx, 'probe', `--budget is one of S, M, L, XL, not ${o.budget}`);
  const maxSeconds = o['max-seconds'] == null ? 120 : Number(o['max-seconds']);
  if (!Number.isFinite(maxSeconds) || maxSeconds <= 0) return usage(ctx, 'probe', `--max-seconds is a positive number, not ${o['max-seconds']}`);
  const stderr = [];
  if (level === 'XL') stderr.push('note: --budget XL probes can take minutes; stop it with ctrl+c if it is not wanted');

  const project = lookProject([], ctx.cwd);
  if (!project) return noProject(ctx, 'probe');

  const host = await ctx.makeHost({ project });
  /** @type {any} */
  let file;
  try {
    file = await host.lookup(key);
  } catch (error) {
    return failed(ctx, 'probe', error);
  }
  if (file.kind === 'image') return failed(ctx, 'probe', new HostError('not-supported', `${file.path} is a picture; probes read video and sound`));

  const before = await openCards(host.project);
  const known = before.get(file.path);
  const unchanged = known != null && known.size === file.size && known.mtime === file.mtime;
  const knownSha = unchanged && typeof known.sha256 === 'string' ? known.sha256 : undefined;

  /** @type {any} */
  let source;
  /** @type {any} */
  let result;
  /** @type {{ t0: number, t1: number } | undefined} */
  let range;
  try {
    source = await host.sourceOf(file, { sha256: knownSha });
    if (asked) {
      try {
        range = spanOf(asked, '--range', source.duration);
      } catch (error) {
        const message = /** @type {Error} */ (error).message;
        throw new HostError(/shorter than/.test(message) ? 'range-too-short' : 'invalid-range', message);
      }
    }
    result = await withAnalysisLock(host.project, () => host.probe(capOf(probe), { source, ...(range ? { range } : {}), level, wallMs: maxSeconds * 1000 }));
  } catch (error) {
    return failed(ctx, 'probe', error);
  }

  const target = range ? { type: /** @type {const} */ ('range'), t0: range.t0, t1: range.t1 } : (result.records?.[0]?.target ?? { type: 'file' });
  const evidence = (result.records ?? []).map((/** @type {any} */ record) => ({
    cap: record.cap,
    version: record.method?.version ?? 1,
    methodVersion: record.method?.version ?? 1,
    evidenceId: evidenceIdOf(record),
    target: record.target ?? target,
    confidence: record.confidence,
    ...(record.m !== undefined ? { m: record.m } : {}),
    ...(record.md !== undefined ? { md: record.md } : {}),
    ...(record.l !== undefined ? { l: record.l } : {}),
  }));
  const warnings = [...new Set([
    ...(result.records ?? []).flatMap((/** @type {any} */ record) => record.warnings ?? []),
  ])].sort();
  /* look matches a clip to its stored range evidence through `.film/cards.json` (path → sha), and probe leaves the
     card index alone: when the file has no current card, say how to get one instead of leaving the evidence invisible. */
  const next = knownSha == null ? [`openfilm breakdown card ${file.path}`] : [];
  const value = {
    schema: ENVELOPE_SCHEMA,
    ok: true,
    command: 'probe',
    cached: Boolean(result.cached),
    costMs: Date.now() - ctx.started,
    probe,
    media: { path: file.path, sha256: String(source.sha256).toLowerCase() },
    ...(range ? { range } : {}),
    target,
    cost: level,
    evidence,
    warnings,
    next,
  };

  if (ctx.json) return { code: /** @type {const} */ (0), lines: [JSON.stringify(value, null, 2)], ...(stderr.length ? { stderr } : {}) };
  const lines = [`probe  ${file.path}  ${probe}  ${range ? `${range.t0.toFixed(3)}–${range.t1.toFixed(3)}  ` : ''}${level}  ${Date.now() - ctx.started} ms${result.cached ? '  cached' : ''}`];
  for (const record of evidence) lines.push(`evidence  ${record.cap} v${record.version}  ${record.confidence}  ${record.evidenceId}`);
  for (const warning of warnings) lines.push(`! ${warning}`);
  for (const step of next) lines.push(`next  ${step}`);
  return { code: /** @type {const} */ (0), lines, ...(stderr.length ? { stderr } : {}) };
}

/** The confidence order, strongest first: a span carries the weakest evidence about it. */
const CONFIDENCE_ORDER = ['exact', 'estimated', 'model', 'hypothesis', 'unverified', 'unsupported'];

/** @param {unknown[]} list @returns {string | null} */
function weakestOf(list) {
  const known = [...new Set(list.filter((value) => typeof value === 'string' && value !== 'unsupported'))]
    .sort((a, b) => CONFIDENCE_ORDER.indexOf(a) - CONFIDENCE_ORDER.indexOf(b));
  return known.length ? /** @type {string} */ (known[known.length - 1]) : null;
}

/** @param {number} value */
const seconds = (value) => Number(value.toFixed(3)).toFixed(3);
/** Milliseconds as `start–end` seconds, for messages about a span. @param {number[]} ms */
const propair = (ms) => `${seconds(ms[0] / 1000)}–${seconds(ms[1] / 1000)}`;

/** @param {Context} ctx @param {string[]} words */
async function rangesCommand(ctx, words) {
  const parsed = wordsOf(ctx, 'ranges', words, {
    used: { type: 'boolean' },
    claimed: { type: 'string' },
    'include-proposed': { type: 'boolean' },
    limit: { type: 'string' },
  }, { positionals: true });
  if (parsed.error) return parsed.error;
  if (parsed.done) return parsed.done;
  ctx.json = Boolean(parsed.json);
  const o = parsed.values ?? {};
  const key = parsed.positionals?.[0];
  if (!key) return usage(ctx, 'ranges', 'which file? give a project path or the start of a sha256');
  if (parsed.positionals.length > 1) return usage(ctx, 'ranges', 'one file at a time');
  const limit = o.limit == null ? 0 : Number(o.limit);
  if (o.limit != null && (!Number.isInteger(limit) || limit < 1)) return usage(ctx, 'ranges', `--limit is a whole number from 1, not ${o.limit}`);
  const includeProposed = Boolean(o['include-proposed']);

  const project = lookProject([], ctx.cwd);
  if (!project) return noProject(ctx, 'ranges');

  const host = await ctx.makeHost({ project });
  /** @type {any} */
  let file;
  /** @type {any} */
  let source;
  /** @type {any[]} */
  let records;
  try {
    file = await host.lookup(key);
    const known = (await openCards(host.project)).get(file.path);
    const unchanged = known != null && known.size === file.size && known.mtime === file.mtime;
    source = await host.sourceOf(file, { sha256: unchanged && typeof known.sha256 === 'string' ? known.sha256 : undefined });
    records = await host.recordsOf(source.sha256);
  } catch (error) {
    return failed(ctx, 'ranges', error);
  }

  const book = await openProposals(host.project);
  const proposals = (await readProposalEvidence(host.project, source.sha256))
    .map((/** @type {any} */ proposal) => ({ ...proposal, status: book.get(proposal.id)?.status ?? 'proposed' }))
    .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || a.id.localeCompare(b.id));
  const filmUsage = projectUsage(host.project);
  const derived = (await deriveList(host.project)).filter((asset) => String(asset.derivedFrom?.sha256).toLowerCase() === String(source.sha256).toLowerCase());

  /** @type {Map<string, { t0: number, t1: number, records: any[], proposals: any[] }>} */
  const spans = new Map();
  /** @param {number} t0 @param {number} t1 */
  const spanAt = (t0, t1) => {
    const spanKey = `${Math.round(t0 * 1000)}-${Math.round(t1 * 1000)}`;
    let span = spans.get(spanKey);
    if (!span) spans.set(spanKey, (span = { t0, t1, records: [], proposals: [] }));
    return span;
  };
  for (const record of records) {
    const target = record?.target;
    if (record?.cap === 'range.proposal') continue; // a proposal is a decision, not a measurement; its id is not evidence
    if (target?.type !== 'range' || !Number.isFinite(target.t0) || !Number.isFinite(target.t1)) continue;
    spanAt(target.t0, target.t1).records.push(record);
  }
  for (const proposal of proposals) {
    const range = proposal.range;
    if (!range || !Number.isFinite(range.t0) || !Number.isFinite(range.t1)) continue;
    spanAt(range.t0, range.t1).proposals.push(proposal);
  }

  /** The timeline uses of one span, beside the old count: which clips play it and where (observation.uses). */
  const intersectionsOf = async (/** @type {number} */ t0, /** @type {number} */ t1) => {
    try {
      const found = await uses(host.project, { sourceRef: file.path, sourceRange: [t0, t1] });
      return found.intersections.map((entry) => ({
        clipId: entry.clipId, track: entry.track, source: entry.source, timeline: entry.timeline,
        speed: entry.speed, visibility: entry.visibility, match: entry.match,
      }));
    } catch { return []; }
  };

  /** @type {any[]} */
  let rows = (await Promise.all([...spans.values()].map(async (span) => {
    const decided = span.proposals.filter((proposal) => proposal.status !== 'proposed');
    const proposed = includeProposed ? span.proposals.filter((proposal) => proposal.status === 'proposed') : [];
    const shown = decided.length ? decided : proposed;
    const best = shown.find((proposal) => proposal.status === 'confirmed') ?? shown.find((proposal) => proposal.status === 'materialized') ?? shown[0] ?? null;
    const boundary = span.records.find((record) => record.cap === 'range.boundary' && record.confidence !== 'unsupported');
    const t0 = Math.round(span.t0 * 1000) / 1000;
    const t1 = Math.round(span.t1 * 1000) / 1000;
    return {
      t0,
      t1,
      claim: best?.claim ?? null,
      status: best?.status ?? null,
      confidence: weakestOf([best?.confidence, ...span.records.map((record) => record.confidence)]),
      boundary: boundary?.m?.frames ? 'frame' : null,
      evidenceIds: [...new Set(span.records.map((/** @type {any} */ record) => record.evidenceId))].sort(),
      warnings: [...new Set(span.records.flatMap((/** @type {any} */ record) => record.warnings ?? []))].sort(),
      used: filmUsage.byRange.get(`${file.path}#${Math.round(span.t0 * 1000)}-${Math.round(span.t1 * 1000)}`) ?? 0,
      intersections: await intersectionsOf(t0, t1),
    };
  }))).sort((a, b) => a.t0 - b.t0 || a.t1 - b.t1);

  if (o.claimed != null) rows = rows.filter((row) => row.claim === o.claimed);
  if (o.used) rows = rows.filter((row) => row.used > 0);
  const total = rows.length;
  if (limit) rows = rows.slice(0, limit);

  const next = [];
  if (total > rows.length) next.push(`${ctx.run} breakdown ranges ${file.path} --limit ${limit * 2} --json`);
  const unbounded = rows.find((row) => row.boundary == null);
  if (unbounded) next.push(`${ctx.run} breakdown probe ${file.path} --cap range.boundary --range ${unbounded.t0}:${unbounded.t1} --json`);

  const warnings = book.corrupt ? ['proposals-rebuilt'] : [];

  if (ctx.json) {
    /** @type {Envelope} */
    const value = {
      schema: ENVELOPE_SCHEMA,
      ok: true,
      command: 'ranges',
      cached: true,
      costMs: Date.now() - ctx.started,
      media: { path: file.path, sha256: String(source.sha256).toLowerCase(), duration: source.duration },
      ranges: rows,
      proposals,
      derived,
      warnings,
      next,
    };
    return { code: /** @type {const} */ (0), lines: [JSON.stringify(value, null, 2)] };
  }

  const lines = [`ranges  ${file.path}  ${rows.length}${total > rows.length ? ` of ${total}` : ''}  ·  used ${[...filmUsage.byRange].filter(([entry]) => entry.startsWith(`${file.path}#`)).reduce((sum, [, count]) => sum + count, 0)}`];
  for (const row of rows) {
    lines.push(`${seconds(row.t0)}–${seconds(row.t1)}  ${row.claim ?? '-'}  ${row.confidence ?? '-'}  ${row.boundary ?? '-'}  used ${row.used}`);
    for (const warning of row.warnings) lines.push(`! ${warning}`);
  }
  for (const proposal of proposals) lines.push(`proposal  ${proposal.id}  ${proposal.status}  ${proposal.claim}  ${seconds(proposal.range.t0)}–${seconds(proposal.range.t1)}`);
  for (const asset of derived) lines.push(`derived  ${asset.id}  ${asset.path}  gen ${asset.generation}`);
  for (const warning of warnings) lines.push(`! ${warning}`);
  for (const suggestion of next) lines.push(`next  ${suggestion}`);
  return { code: /** @type {const} */ (0), lines };
}

/** @param {Context} ctx @param {string[]} words */
async function proposeCommand(ctx, words) {
  const parsed = wordsOf(ctx, 'propose', words, {
    from: { type: 'string' },
    to: { type: 'string' },
    claim: { type: 'string' },
    because: { type: 'string' },
    evidence: { type: 'string', multiple: true },
    competing: { type: 'string', multiple: true },
    confidence: { type: 'string' },
    by: { type: 'string' },
  }, { positionals: true });
  if (parsed.error) return parsed.error;
  if (parsed.done) return parsed.done;
  ctx.json = Boolean(parsed.json);
  const o = parsed.values ?? {};
  const key = parsed.positionals?.[0];
  if (!key) return usage(ctx, 'propose', 'which file? give a project path or the start of a sha256');
  if (parsed.positionals.length > 1) return usage(ctx, 'propose', 'one file at a time');
  if (o.from == null || o.to == null) return usage(ctx, 'propose', 'which part of the file? give --from and --to in seconds');
  const span = { lo: Number(o.from), hi: Number(o.to) };
  if (!Number.isFinite(span.lo) || !Number.isFinite(span.hi)) return usage(ctx, 'propose', `--from and --to are seconds, not ${o.from} and ${o.to}`);
  if (o.claim == null) return usage(ctx, 'propose', 'what is claimed? --claim takes usable, contains-subject, has-watermark, has-logo, contains-speech, silent, clean-edges, stable or shaky');
  const lib = await loadBreakdown();
  if (!lib.RANGE_CLAIMS.includes(String(o.claim))) return usage(ctx, 'propose', `--claim takes ${lib.RANGE_CLAIMS.join(', ')}, not ${o.claim}`);
  if (o.because == null || !String(o.because).trim()) return usage(ctx, 'propose', '--because says why; a claim with no reason is not worth keeping');
  const confidence = o.confidence == null ? 'estimated' : String(o.confidence);
  if (!['exact', 'estimated', 'model', 'hypothesis'].includes(confidence)) {
    return usage(ctx, 'propose', `--confidence is exact, estimated, model or hypothesis, not ${confidence}`);
  }
  const createdBy = o.by == null ? 'llm' : String(o.by);
  if (!['llm', 'human', 'tool'].includes(createdBy)) return usage(ctx, 'propose', `--by is llm, human or tool, not ${createdBy}`);

  const project = lookProject([], ctx.cwd);
  if (!project) return noProject(ctx, 'propose');

  const host = await ctx.makeHost({ project });
  /** @type {any} */
  let file;
  /** @type {any} */
  let source;
  /** @type {{ t0: number, t1: number }} */
  let range;
  try {
    file = await host.lookup(key);
    const known = (await openCards(host.project)).get(file.path);
    const unchanged = known != null && known.size === file.size && known.mtime === file.mtime;
    source = await host.sourceOf(file, { sha256: unchanged && typeof known.sha256 === 'string' ? known.sha256 : undefined });
    range = spanOf(span, '--from/--to', source.duration);
  } catch (error) {
    return failed(ctx, 'propose', error, error instanceof HostError ? error.code : 'invalid-range');
  }

  const proposal = {
    schema: 'range-proposal/0',
    id: proposalId(),
    source: { sha256: String(source.sha256).toLowerCase(), path: file.path },
    range,
    claim: String(o.claim),
    confidence,
    because: String(o.because).trim(),
    evidenceIds: [...(o.evidence ?? [])].map(String),
    competing: [...(o.competing ?? [])].map(String),
    createdBy,
    createdAt: new Date().toISOString(),
  };

  try {
    await withAnalysisLock(host.project, async () => {
      await writeProposalEvidence(host.project, source, proposal);
      const book = await openProposals(host.project);
      book.set(proposal.id, { status: 'proposed', updatedAt: proposal.createdAt });
      await book.flush();
      await refreshRangeSummaries(host.project);
    });
  } catch (error) {
    return failed(ctx, 'propose', error);
  }

  const next = [`${ctx.run} breakdown confirm ${proposal.id} --json`];
  if (ctx.json) {
    /** @type {Envelope} */
    const value = {
      schema: ENVELOPE_SCHEMA,
      ok: true,
      command: 'propose',
      costMs: Date.now() - ctx.started,
      media: { path: file.path, sha256: String(source.sha256).toLowerCase() },
      proposal: { ...proposal, status: 'proposed' },
      warnings: [],
      next,
    };
    return { code: /** @type {const} */ (0), lines: [JSON.stringify(value, null, 2)] };
  }
  const lines = [
    `proposal  ${proposal.id}  ${seconds(range.t0)}–${seconds(range.t1)}  ${proposal.claim}  ${proposal.confidence}  proposed`,
    `because  ${proposal.because}`,
    `next  ${next[0]}`,
  ];
  return { code: /** @type {const} */ (0), lines };
}

/**
 * `confirm` and `reject`: move one proposal's status, nothing else. Neither materializes a file.
 * @param {Context} ctx @param {'confirm' | 'reject'} action @param {string[]} words
 */
async function decideCommand(ctx, action, words) {
  const parsed = wordsOf(ctx, action, words, { because: { type: 'string' } }, { positionals: true });
  if (parsed.error) return parsed.error;
  if (parsed.done) return parsed.done;
  ctx.json = Boolean(parsed.json);
  const id = parsed.positionals?.[0];
  if (!id) return usage(ctx, action, 'which proposal? give its id (prop_…)');
  if (parsed.positionals.length > 1) return usage(ctx, action, 'one proposal at a time');
  const target = action === 'confirm' ? 'confirmed' : 'rejected';

  const project = lookProject([], ctx.cwd);
  if (!project) return noProject(ctx, action);

  /** @type {any} */
  let proposal = null;
  /** @type {string} */
  let status;
  try {
    status = await withAnalysisLock(project, async () => {
      const book = await openProposals(project);
      proposal = await findProposalEvidence(project, id);
      const entry = book.get(id);
      if (!entry && !proposal) throw new HostError('not-found', `no proposal ${id}`);
      const from = entry?.status ?? 'proposed';
      const allowed = TRANSITIONS[from] ?? [];
      if (!allowed.includes(target)) {
        throw new HostError('invalid-transition', `proposal ${id} is ${from}; it cannot become ${target} (${from} allows ${allowed.join(', ') || 'nothing'})`);
      }
      const now = new Date().toISOString();
      book.set(id, {
        status: target,
        decidedBy: 'human',
        decidedAt: now,
        ...(parsed.values?.because ? { because: String(parsed.values.because) } : {}),
        updatedAt: now,
      });
      await book.flush();
      await refreshRangeSummaries(project);
      return target;
    });
  } catch (error) {
    return failed(ctx, action, error);
  }

  const shown = proposal ? { ...proposal, status } : { id, status };
  const next = [];
  if (status === 'confirmed' && proposal?.source?.path) {
    next.push(`${ctx.run} breakdown derive ${proposal.source.path} --from ${seconds(proposal.range.t0)} --to ${seconds(proposal.range.t1)} --recipe trim --proposal ${id} --confirm --json`);
  }
  if (ctx.json) {
    /** @type {Envelope} */
    const value = {
      schema: ENVELOPE_SCHEMA,
      ok: true,
      command: action,
      costMs: Date.now() - ctx.started,
      proposalId: id,
      proposal: shown,
      warnings: [],
      next,
    };
    return { code: /** @type {const} */ (0), lines: [JSON.stringify(value, null, 2)] };
  }
  const lines = [`proposal  ${id}  ${status}`];
  if (proposal) lines.push(`range  ${seconds(proposal.range.t0)}–${seconds(proposal.range.t1)}  ${proposal.claim}  ${proposal.confidence}`);
  for (const suggestion of next) lines.push(`next  ${suggestion}`);
  return { code: /** @type {const} */ (0), lines };
}

/**
 * `derive`: the only command that turns a range into a file. `--list/--show/--rm/--gc` read or collect; the bare
 * form derives one span with one recipe, idempotent by derivation key.
 * @param {Context} ctx @param {string[]} words
 */
async function deriveCommand(ctx, words) {
  const parsed = wordsOf(ctx, 'derive', words, {
    list: { type: 'boolean' },
    show: { type: 'string' },
    rm: { type: 'string' },
    gc: { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    days: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    recipe: { type: 'string' },
    mode: { type: 'string' },
    confirm: { type: 'boolean' },
    'allow-generation': { type: 'boolean' },
    proposal: { type: 'string' },
    used: { type: 'boolean' },
  }, { positionals: true });
  if (parsed.error) return parsed.error;
  if (parsed.done) return parsed.done;
  ctx.json = Boolean(parsed.json);
  const o = parsed.values ?? {};
  const readings = [Boolean(o.list), o.show != null, o.rm != null, Boolean(o.gc)].filter(Boolean).length;
  if (readings > 1) return usage(ctx, 'derive', 'one of --list, --show, --rm or --gc at a time');

  const project = lookProject([], ctx.cwd);
  if (!project) return noProject(ctx, 'derive');

  if (o.list) {
    const assets = await deriveList(project);
    if (ctx.json) {
      /** @type {Envelope} */
      const value = {
        schema: ENVELOPE_SCHEMA, ok: true, command: 'derive', costMs: Date.now() - ctx.started,
        derived: assets, total: assets.length, warnings: [], next: [],
      };
      return { code: /** @type {const} */ (0), lines: [JSON.stringify(value, null, 2)] };
    }
    const lines = [`derived  ${assets.length}`];
    for (const asset of assets) {
      lines.push(`${asset.id}  ${asset.path}  ${seconds(asset.derivedFrom.range.t0)}–${seconds(asset.derivedFrom.range.t1)}  gen ${asset.generation}  ${asset.bytes} B`);
    }
    return { code: /** @type {const} */ (0), lines };
  }

  if (o.show != null) {
    const asset = await deriveShow(project, String(o.show));
    if (!asset) return failed(ctx, 'derive', new HostError('not-found', `no derived asset ${o.show}`), 'not-found');
    if (ctx.json) {
      /** @type {Envelope} */
      const value = { schema: ENVELOPE_SCHEMA, ok: true, command: 'derive', costMs: Date.now() - ctx.started, asset, warnings: [], next: [] };
      return { code: /** @type {const} */ (0), lines: [JSON.stringify(value, null, 2)] };
    }
    return {
      code: /** @type {const} */ (0),
      lines: [
        `${asset.id}  ${asset.path}  ${asset.bytes} B  sha256 ${asset.sha256}`,
        `from  ${asset.derivedFrom.path}  ${seconds(asset.derivedFrom.range.t0)}–${seconds(asset.derivedFrom.range.t1)}  gen ${asset.generation}`,
        `recipe  ${asset.recipe.id}@${asset.recipe.version}  ${asset.recipe.class}  ${JSON.stringify(asset.recipe.params)}`,
      ],
    };
  }

  if (o.rm != null) {
    /** @type {{ removed: boolean, path?: string }} */
    let removed;
    try {
      removed = await withAnalysisLock(project, () => removeDerived(project, String(o.rm)));
    } catch (error) {
      return failed(ctx, 'derive', error, error instanceof DeriveError ? error.code : undefined);
    }
    if (!removed.removed) return failed(ctx, 'derive', new HostError('not-found', `no derived asset ${o.rm}`), 'not-found');
    if (ctx.json) {
      /** @type {Envelope} */
      const value = { schema: ENVELOPE_SCHEMA, ok: true, command: 'derive', costMs: Date.now() - ctx.started, removed: { id: o.rm, path: removed.path }, warnings: [], next: [] };
      return { code: /** @type {const} */ (0), lines: [JSON.stringify(value, null, 2)] };
    }
    return { code: /** @type {const} */ (0), lines: [`removed  ${o.rm}  ${removed.path}`] };
  }

  if (o.gc) {
    const dryRun = Boolean(o['dry-run']);
    const gcDays = o.days == null ? 30 : Number(o.days);
    if (!Number.isFinite(gcDays) || gcDays < 0) return usage(ctx, 'derive', `--days is a number of days, not ${o.days}`);
    /** @type {{ keep: string[], collect: string[], deleted: string[], reasons: Record<string, string>, gcDays: number }} */
    let collected;
    try {
      collected = await withAnalysisLock(project, () => collectGarbage(project, { dryRun, gcDays }));
    } catch (error) {
      return failed(ctx, 'derive', error);
    }
    if (ctx.json) {
      /** @type {Envelope} */
      const value = { schema: ENVELOPE_SCHEMA, ok: true, command: 'derive', costMs: Date.now() - ctx.started, dryRun, derived: collected, warnings: [], next: [] };
      return { code: /** @type {const} */ (0), lines: [JSON.stringify(value, null, 2)] };
    }
    const lines = [`gc  ${dryRun ? 'would collect' : 'collected'} ${collected.collect.length}  ·  keep ${collected.keep.length}  ·  ${collected.gcDays} days`];
    for (const id of collected.keep) lines.push(`keep  ${id}  ${collected.reasons[id]}`);
    for (const id of collected.collect) lines.push(`${dryRun ? 'would delete' : 'deleted'}  ${id}  ${collected.reasons[id]}`);
    return { code: /** @type {const} */ (0), lines };
  }

  const key = parsed.positionals?.[0];
  if (!key) return usage(ctx, 'derive', 'which file? give a project path or the start of a sha256');
  if (parsed.positionals.length > 1) return usage(ctx, 'derive', 'one file at a time');
  if (o.from == null || o.to == null) return usage(ctx, 'derive', 'which part of the file? give --from and --to in seconds');
  const asked = { lo: Number(o.from), hi: Number(o.to) };
  if (!Number.isFinite(asked.lo) || !Number.isFinite(asked.hi)) return usage(ctx, 'derive', `--from and --to are seconds, not ${o.from} and ${o.to}`);
  if (o.recipe == null) return usage(ctx, 'derive', `--recipe takes ${Object.keys(RECIPES).join(' or ')}`);
  if (!RECIPES[String(o.recipe)]) return usage(ctx, 'derive', `--recipe takes ${Object.keys(RECIPES).join(' or ')}, not ${o.recipe}`);
  const mode = o.mode == null ? undefined : String(o.mode);
  const modeNames = [...MODES, 'exact'];
  if (mode != null && !modeNames.includes(mode)) return usage(ctx, 'derive', `--mode is ${modeNames.join(', ')}, not ${mode}`);

  const host = await ctx.makeHost({ project });
  /** @type {any} */
  let file;
  /** @type {any} */
  let source;
  /** @type {{ t0: number, t1: number }} */
  let range;
  try {
    file = await host.lookup(key);
    const known = (await openCards(host.project)).get(file.path);
    const unchanged = known != null && known.size === file.size && known.mtime === file.mtime;
    source = await host.sourceOf(file, { sha256: unchanged && typeof known.sha256 === 'string' ? known.sha256 : undefined });
    range = spanOf(asked, '--from/--to', source.duration);
  } catch (error) {
    return failed(ctx, 'derive', error, error instanceof HostError ? error.code : 'invalid-range');
  }

  const proposalIdAsked = o.proposal == null ? null : String(o.proposal);
  const usedAsked = Boolean(o.used);
  if (proposalIdAsked) {
    const book = await openProposals(project);
    const status = book.get(proposalIdAsked)?.status;
    if (!['confirmed', 'materialized'].includes(String(status))) {
      return failed(ctx, 'derive', new HostError('proposal-not-confirmed', `proposal ${proposalIdAsked} is ${status ?? 'unknown'}; confirm it first`), 'proposal-not-confirmed');
    }
    const proposal = await findProposalEvidence(project, proposalIdAsked);
    if (!proposal) return failed(ctx, 'derive', new HostError('not-found', `no proposal evidence ${proposalIdAsked}`), 'not-found');
    if (String(proposal.source?.sha256).toLowerCase() !== String(source.sha256).toLowerCase() || proposal.source?.path !== file.path) {
      return failed(ctx, 'derive', new HostError('proposal-source-mismatch', `proposal ${proposalIdAsked} is for ${proposal.source?.path ?? 'another source'}, not ${file.path}`), 'proposal-source-mismatch');
    }
    const askedMs = [Math.round(range.t0 * 1000), Math.round(range.t1 * 1000)];
    const proposalMs = [Math.round(Number(proposal.range?.t0) * 1000), Math.round(Number(proposal.range?.t1) * 1000)];
    if (askedMs[0] !== proposalMs[0] || askedMs[1] !== proposalMs[1]) {
      return failed(ctx, 'derive', new HostError('proposal-range-mismatch', `proposal ${proposalIdAsked} covers ${propair(proposalMs)}, not ${propair(askedMs)}`), 'proposal-range-mismatch');
    }
  } else if (!usedAsked) {
    return refused(ctx, 'derive', 'needs-confirmation', 'an A-class derivation needs a confirmed proposal (--proposal <id>) or --used');
  } else {
    const usedKey = `${file.path}#${Math.round(range.t0 * 1000)}-${Math.round(range.t1 * 1000)}`;
    const inFilm = projectUsage(project).byRange.get(usedKey) ?? 0;
    if (!inFilm) {
      return refused(ctx, 'derive', 'range-not-used', `${file.path} ${propair([Math.round(range.t0 * 1000), Math.round(range.t1 * 1000)])} is not used in film.html; confirm a proposal or use the span first`);
    }
  }

  /** @type {{ asset: any, cached: boolean }} */
  let result;
  try {
    result = await withAnalysisLock(project, async () => {
      const derived = await deriveAsset({
        project, input: file.abs, source: { ...source, path: file.path }, range, recipe: String(o.recipe), mode,
        confirm: Boolean(o.confirm),
        allowGeneration: Boolean(o['allow-generation']),
        createdBy: { kind: 'human', id: 'cli' },
        run: ctx.deriveRun,
      });
      if (proposalIdAsked && !derived.cached) {
        const book = await openProposals(project);
        const entry = book.get(proposalIdAsked) ?? { proposalId: proposalIdAsked };
        book.set(proposalIdAsked, {
          status: 'materialized',
          derivedIds: [...new Set([...(entry.derivedIds ?? []), derived.asset.id])],
          updatedAt: new Date().toISOString(),
        });
        await book.flush();
      }
      await refreshRangeSummaries(project);
      return derived;
    });
  } catch (error) {
    if (error instanceof DeriveError && error.code === 'needs-confirmation') return refused(ctx, 'derive', error.code, error.message);
    return failed(ctx, 'derive', error, error instanceof DeriveError ? error.code : undefined);
  }

  const next = [];
  if (proposalIdAsked) next.push(`${ctx.run} breakdown ranges ${file.path} --json`);
  if (ctx.json) {
    /** @type {Envelope} */
    const value = {
      schema: ENVELOPE_SCHEMA, ok: true, command: 'derive', cached: result.cached, costMs: Date.now() - ctx.started,
      media: { path: file.path, sha256: String(source.sha256).toLowerCase() },
      range,
      asset: result.asset,
      derived: await deriveList(project),
      warnings: result.warnings,
      next,
    };
    return { code: /** @type {const} */ (0), lines: [JSON.stringify(value, null, 2)] };
  }
  const lines = [`derived  ${result.asset.id}  ${result.asset.path}  ${seconds(range.t0)}–${seconds(range.t1)}  ${result.cached ? 'cached' : 'wrote'}  ${result.asset.bytes} B`];
  for (const warning of result.warnings) lines.push(`warning  ${warning}`);
  for (const suggestion of next) lines.push(`next  ${suggestion}`);
  return { code: /** @type {const} */ (0), lines };
}

/** @param {Context} ctx @param {string[]} words */
async function indexCommand(ctx, words) {
  const parsed = wordsOf(ctx, 'index', words, {
    wait: { type: 'boolean' },
    'max-minutes': { type: 'string' },
    force: { type: 'boolean' },
  });
  if (parsed.error) return parsed.error;
  if (parsed.done) return parsed.done;
  ctx.json = Boolean(parsed.json);
  const o = parsed.values ?? {};
  const wait = Boolean(o.wait);
  const force = Boolean(o.force);
  const maxMinutes = o['max-minutes'] == null ? 2 : Number(o['max-minutes']);
  if (!Number.isFinite(maxMinutes) || maxMinutes < 0) return usage(ctx, 'index', `--max-minutes is a number from 0, not ${o['max-minutes']}`);

  const project = lookProject([], ctx.cwd);
  if (!project) return noProject(ctx, 'index');

  const host = await ctx.makeHost({ project });
  const filmUsage = projectUsage(host.project);
  const media = [...(await host.media())].sort((a, b) => {
    const ua = filmUsage.byPath.get(a.path) ?? 0;
    const ub = filmUsage.byPath.get(b.path) ?? 0;
    if (ua !== ub) return ub - ua;
    return a.path.localeCompare(b.path);
  });
  const total = media.length;
  const maxMs = wait ? Number.POSITIVE_INFINITY : maxMinutes * 60_000;
  const started = Date.now();

  /** @type {{ cards: any, processed: number, cachedAll: boolean, state: string }} */
  let outcome;
  try {
    outcome = await withAnalysisLock(host.project, async () => {
      const cards = await openCards(host.project);
      let processed = 0;
      let cachedAll = true;
      let lastFlush = Date.now();
      cards.patch({ index: { state: 'running', done: 0, total, by: 'cli' } });
      await cards.flush();

      for (const file of media) {
        const known = cards.get(file.path);
        const same = known != null && known.size === file.size && known.mtime === file.mtime;
        try {
          const source = await host.sourceOf(file, { sha256: same && typeof known.sha256 === 'string' ? known.sha256 : undefined });
          const result = await host.cardsOf(source, { force });
          const { entry } = await entryOfBuild(host, file, source, result, known);
          cards.set(file.path, entry);
          cachedAll = cachedAll && Boolean(result.cached);
        } catch (error) {
          cards.set(file.path, {
            size: file.size,
            mtime: file.mtime,
            kind: file.kind,
            state: 'failed',
            at: new Date().toISOString(),
            warnings: [error instanceof HostError ? error.code : 'analysis-failed'],
          });
        }
        processed++;
        const now = Date.now();
        if (processed % 8 === 0 || now - lastFlush >= 2000) {
          cards.patch({ index: { state: 'running', done: processed, total, by: 'cli' } });
          await cards.flush();
          lastFlush = now;
        }
        if (now - started >= maxMs) break;
      }

      const state = processed < total ? 'paused' : 'done';
      cards.patch({ index: { state, done: processed, total, by: 'cli' } });
      await cards.flush();
      await refreshRangeSummaries(host.project);
      return { cards, processed, cachedAll, state };
    });
  } catch (error) {
    return failed(ctx, 'index', error);
  }

  const { cards, processed, cachedAll, state } = outcome;
  const coverage = libraryCoverage(cards.raw, media, [...filmUsage.byPath.keys()]);
  /** @type {Record<string, number>} */
  const counts = { none: 0, running: 0, partial: 0, done: 0, stale: 0, failed: 0 };
  for (const file of media) counts[stateOf(cards.get(file.path), file)] += 1;
  const warnings = [];
  if (cards.corrupt) warnings.push('cards-index-corrupt');
  const next = [];
  if (state === 'paused') next.push(`${ctx.run} breakdown index --max-minutes=2 --json`);
  else {
    const current = new Map(media.map((file) => [file.path, file]));
    const failed = media.find((file) => stateOf(cards.get(file.path), file) === 'failed');
    if (failed) next.push(`${ctx.run} breakdown card ${failed.path} --json`);
    else {
      const missing = [...filmUsage.byPath.keys()].find((path) => {
        const status = stateOf(cards.get(path), current.get(path));
        return status === 'none' || status === 'stale';
      });
      if (missing) next.push(`${ctx.run} breakdown card ${missing} --json`);
    }
  }

  if (ctx.json) {
    /** @type {Envelope} */
    const value = {
      schema: ENVELOPE_SCHEMA,
      ok: true,
      command: 'index',
      cached: cachedAll,
      costMs: Date.now() - ctx.started,
      project: host.project,
      coverage,
      counts,
      index: cards.raw.index,
      used: { clips: filmUsage.clips.length },
      warnings,
      next,
    };
    return { code: /** @type {const} */ (0), lines: [JSON.stringify(value, null, 2)] };
  }

  const lines = [
    `index  ${state}  ${processed}/${total}  ·  analyzed ${coverage.analyzed}/${coverage.total}  ·  ${cachedAll ? 'cached' : `${Date.now() - ctx.started} ms`}`,
  ];
  for (const warning of warnings) lines.push(`! ${warning}`);
  if (next.length) lines.push(`next  ${next[0]}`);
  return { code: /** @type {const} */ (0), lines };
}

/**
 * One file with its source ref and its card, for the enrich commands. The card index says whether the bytes still
 * match the sha it recorded, so unchanged files are not hashed again.
 * @param {any} host @param {string} key
 * @returns {Promise<{ file: any, source: any, tagCard: any }>}
 */
async function cardContext(host, key) {
  const file = await host.lookup(key);
  const cards = await openCards(host.project);
  const known = cards.get(file.path);
  const unchanged = known != null && known.size === file.size && known.mtime === file.mtime;
  const sha256 = unchanged && typeof known.sha256 === 'string' ? known.sha256 : undefined;
  const source = await host.sourceOf(file, { sha256 });
  const tagCard = await host.tagCardOf(source);
  return { file, source, tagCard };
}

/** Why this consent level is what it is, in one phrase. @param {string} consent */
const consentWhy = (consent) => (consent === 'human' ? 'it uploads the source' : consent === 'confirm' ? 'it uses the network' : 'it reads local evidence');

/** @param {any} plan */
function planLines(plan) {
  const p50 = (plan.cost.wallMs.p50 / 1000).toFixed(1);
  const p95 = (plan.cost.wallMs.p95 / 1000).toFixed(1);
  const effects = plan.cost.effects ?? plan.effects;
  const money = plan.cost.money;
  return [
    `cost  ~${p50}–${p95} s  ·  class ${plan.cost.class ?? 'unknown'}`,
    money ? `money  ${money.amount} ${money.currency}  (${money.source})` : 'money  unknown',
    `touch network ${effects.network ? 'yes' : 'no'} · uploads source ${effects.uploadsSource ? 'yes' : 'no'} · writes evidence ${effects.writesEvidence ? 'yes' : 'no'}`,
  ];
}

/** @param {Context} ctx @param {string[]} words */
async function enrichPlanCommand(ctx, words) {
  const parsed = wordsOf(ctx, 'enrich plan', words, {
    gap: { type: 'string' },
    tool: { type: 'string' },
  }, { positionals: true });
  if (parsed.error) return parsed.error;
  if (parsed.done) return parsed.done;
  ctx.json = Boolean(parsed.json);
  const o = parsed.values ?? {};
  const gap = typeof o.gap === 'string' ? o.gap : '';
  if (!gap) return usage(ctx, 'enrich plan', '--gap <field> says which gap to fill');
  const key = parsed.positionals?.[0];
  if (!key) return usage(ctx, 'enrich plan', 'which file? give a project path or the start of a sha256');
  if (parsed.positionals.length > 1) return usage(ctx, 'enrich plan', 'one file at a time');

  const project = lookProject([], ctx.cwd);
  if (!project) return noProject(ctx, 'enrich plan');
  const host = await ctx.makeHost({ project });

  /** @type {any} */
  let file;
  /** @type {any} */
  let source;
  /** @type {any} */
  let tagCard;
  try {
    ({ file, source, tagCard } = await cardContext(host, key));
  } catch (error) {
    return failed(ctx, 'enrich plan', error);
  }

  if (!(gap in (tagCard.facts ?? {}))) {
    return usage(ctx, 'enrich plan', `no field called ${gap}; fields: ${Object.keys(tagCard.facts).join(', ')}`);
  }
  const entry = tagCard.unknowns.find((/** @type {any} */ candidate) => candidate.field === gap);
  if (!entry) return usage(ctx, 'enrich plan', `${gap} is ${tagCard.facts[gap].state}; there is no gap to fill`);
  if (!entry.options.length) {
    return failed(ctx, 'enrich plan', new HostError('tool-unavailable', `no tool in this environment can fill ${gap}`));
  }

  const toolId = typeof o.tool === 'string' ? o.tool : entry.options[0].tool;
  if (!entry.options.some((/** @type {any} */ option) => option.tool === toolId)) {
    return usage(ctx, 'enrich plan', `--tool ${toolId} cannot fill ${gap} here; options: ${entry.options.map((/** @type {any} */ option) => option.tool).join(', ')}`);
  }

  /** @type {any} */
  let plan;
  try {
    plan = await host.buildEnrichPlan({ tagCard, field: gap, toolId, source });
  } catch (error) {
    return failed(ctx, 'enrich plan', error);
  }

  const book = await openEnrich(host.project);
  book.set(plan.planId, {
    plan,
    source: { sha256: String(source.sha256).toLowerCase(), id: file.path, duration: source.duration },
    status: 'planned',
    consent: plan.consent,
    createdAt: plan.createdAt,
  });
  book.audit({ action: 'plan', planId: plan.planId, field: gap, tool: plan.tool.id });
  await book.flush();
  const budget = checkBudget(book.raw);
  const warnings = book.corrupt ? ['enrich-plans-corrupt'] : [];
  const run = `${ctx.run} breakdown enrich run ${plan.planId}${plan.consent === 'auto' ? '' : ' --confirm'}`;

  if (ctx.json) {
    /** @type {Envelope} */
    const value = {
      schema: ENVELOPE_SCHEMA,
      ok: true,
      command: 'enrich plan',
      cached: false,
      costMs: Date.now() - ctx.started,
      media: { path: file.path, sha256: String(source.sha256).toLowerCase() },
      field: gap,
      plan,
      budget,
      warnings,
      next: [run],
    };
    return { code: /** @type {const} */ (0), lines: [JSON.stringify(value, null, 2)] };
  }

  const lines = [
    `plan  ${plan.planId}  ${gap} ← ${plan.tool.id} v${plan.tool.version}  ${plan.consent}`,
    ...planLines(plan),
    `card  revision ${tagCard.revision}  ·  ${gap} ${tagCard.facts[gap].state}  ${entry.reason}`,
    `next  ${run}`,
  ];
  for (const warning of warnings) lines.push(`! ${warning}`);
  return { code: /** @type {const} */ (0), lines };
}

/** @param {Context} ctx @param {string[]} words */
async function enrichRunCommand(ctx, words) {
  const parsed = wordsOf(ctx, 'enrich run', words, { confirm: { type: 'boolean' } }, { positionals: true });
  if (parsed.error) return parsed.error;
  if (parsed.done) return parsed.done;
  ctx.json = Boolean(parsed.json);
  const planId = parsed.positionals?.[0];
  if (!planId) return usage(ctx, 'enrich run', 'which plan? give the planId `enrich plan` printed');
  if (parsed.positionals.length > 1) return usage(ctx, 'enrich run', 'one plan at a time');
  const confirm = Boolean(parsed.values?.confirm);

  const project = lookProject([], ctx.cwd);
  if (!project) return noProject(ctx, 'enrich run');
  const host = await ctx.makeHost({ project });
  const book = await openEnrich(host.project);
  const record = book.get(planId);
  if (!record) return failed(ctx, 'enrich run', new HostError('unknown-plan', `no plan ${planId} in ${book.file}`));
  const plan = record.plan;

  /** @type {any} */
  let file;
  /** @type {any} */
  let source;
  /** @type {any} */
  let tagCard;
  try {
    file = await host.lookup(record.source?.id ?? plan.source?.id);
    source = await host.sourceOf(file); // the bytes are hashed: a plan binds to them
    tagCard = await host.tagCardOf(source);
  } catch (error) {
    return failed(ctx, 'enrich run', error);
  }

  /** @type {{ ok: boolean, reason?: string, cached?: boolean }} */
  const verdict = record.status === 'ran' && String(record.plan?.binding?.sourceSha ?? '').toLowerCase() === String(source.sha256).toLowerCase()
    ? { ok: true, cached: true }
    : host.planStatus(plan, { tagCard, sourceSha: source.sha256 });
  if (verdict.ok && verdict.cached) {
    // The same plan runs once: a repeated call reads the recorded result and
    // is not billed again. A new measurement needs a new plan for the new card.
    const budget = checkBudget(book.raw);
    const evidence = (Array.isArray(record.evidence) ? record.evidence : []).map((/** @type {any} */ item) => ({
      ...item,
      methodVersion: item.methodVersion ?? item.version ?? 1,
      evidenceId: item.evidenceId ?? evidenceIdOf(item),
      target: item.target ?? { type: 'file' },
    }));
    const warnings = Array.isArray(record.warnings) ? record.warnings : [];
    if (ctx.json) {
      /** @type {Envelope} */
      const value = {
        schema: ENVELOPE_SCHEMA,
        ok: true,
        command: 'enrich run',
        cached: true,
        costMs: Date.now() - ctx.started,
        planId,
        field: plan.field,
        tool: plan.tool,
        consent: plan.consent,
        media: { path: file.path, sha256: String(source.sha256).toLowerCase() },
        evidence,
        revision: record.revision ?? null,
        cost: { planned: plan.cost.money ?? null, actual: record.actualMoney ?? null, wallMs: record.actualCostMs ?? 0 },
        budget: { used: budget.used, limit: budget.limit, day: budget.day },
        warnings,
        next: [],
      };
      return { code: /** @type {const} */ (0), lines: [JSON.stringify(value, null, 2)] };
    }
    const lines = [
      `cached  ${planId}  already ran  ${record.runAt ?? 'earlier'}`,
      `cost  ${plan.cost.money ? `${plan.cost.money.amount} ${plan.cost.money.currency}` : 'money unknown'}  ·  actual ${record.actualCostMs ?? 0} ms`,
    ];
    for (const item of evidence) lines.push(`evidence  ${item.cap} v${item.version}  ${item.confidence}`);
    for (const warning of warnings) lines.push(`! ${warning}`);
    return { code: /** @type {const} */ (0), lines };
  }
  if (!verdict.ok) {
    book.set(planId, { ...record, status: 'stale' });
    await book.flush();
    return failed(ctx, 'enrich run', new HostError('plan-stale', `${planId} no longer matches this card (${verdict.reason}); plan it again`));
  }
  if (plan.consent !== 'auto' && !confirm) {
    book.audit({ action: 'refuse', planId, reason: 'needs-confirmation' });
    await book.flush();
    const message = `${planId} needs --confirm: ${consentWhy(plan.consent)}`;
    if (ctx.json) {
      return {
        code: /** @type {const} */ (2),
        lines: [JSON.stringify({ ...failure('enrich run', 'needs-confirmation', message), planId, consent: plan.consent }, null, 2)],
      };
    }
    return { code: /** @type {const} */ (2), lines: [], stderr: [`${ctx.run} breakdown enrich run: ${message}`] };
  }
  const budget = checkBudget(book.raw, { money: plan.cost.money ?? null });
  if (!budget.ok) {
    const message = budget.reason === 'money'
      ? `money budget: ${budget.planned} ${budget.currency} would exceed ${budget.limit} ${budget.currency} (spent ${budget.spent} ${budget.currency})`
      : `${budget.used} runs on ${budget.day}; the limit is ${budget.limit}`;
    return failed(ctx, 'enrich run', new HostError('budget-exceeded', message));
  }
  if (!plan.tool.cap) {
    return failed(ctx, 'enrich run', new HostError('tool-unavailable', `${plan.tool.id} has no runner in this build`));
  }

  /** @type {any} */
  let result;
  try {
    result = await withAnalysisLock(host.project, () => host.probe(plan.tool.cap, { source }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    book.set(planId, { ...record, status: 'failed', error: message });
    book.audit({ action: 'run-failed', planId, error: message });
    await book.flush();
    return failed(ctx, 'enrich run', error);
  }

  const after = await host.tagCardOf(source).catch(() => tagCard);
  const evidence = (result.records ?? []).map((/** @type {any} */ item) => ({
    cap: item.cap,
    version: item.method?.version ?? 1,
    methodVersion: item.method?.version ?? 1,
    confidence: item.confidence,
    evidenceId: evidenceIdOf(item),
    target: item.target ?? { type: 'file' },
    ...(item.m !== undefined ? { m: item.m } : {}),
    ...(item.md !== undefined ? { md: item.md } : {}),
    ...(item.l !== undefined ? { l: item.l } : {}),
  }));
  const warnings = [...new Set((result.records ?? []).flatMap((/** @type {any} */ item) => item.warnings ?? []))].sort();
  const revision = { before: tagCard.revision, after: after.revision };
  const actualMoney = plan.cost.money ?? null;
  const provider = plan.tool.provider ?? null;
  const providerVersion = plan.tool.providerVersion ?? null;

  noteRun(book.raw, { money: actualMoney });
  book.set(planId, {
    ...record,
    status: 'ran',
    runAt: new Date().toISOString(),
    actualCostMs: result.costMs,
    actualMoney,
    provider,
    providerVersion,
    evidence,
    warnings,
    revision,
  });
  book.audit({
    action: 'run',
    planId,
    cap: plan.tool.cap,
    tool: { id: plan.tool.id, version: plan.tool.version },
    provider,
    providerVersion,
    consent: plan.consent,
    costMs: result.costMs,
    money: actualMoney,
    records: evidence.map((/** @type {any} */ item) => ({ cap: item.cap, version: item.version, evidenceId: item.evidenceId })),
  });
  await book.flush();

  const published = {
    used: book.raw.budget.runs,
    limit: budget.limit,
    day: budget.day,
    ...(book.raw.budget.money && Object.keys(book.raw.budget.money).length ? { money: book.raw.budget.money } : {}),
  };

  if (ctx.json) {
    /** @type {Envelope} */
    const value = {
      schema: ENVELOPE_SCHEMA,
      ok: true,
      command: 'enrich run',
      cached: false,
      costMs: Date.now() - ctx.started,
      planId,
      field: plan.field,
      tool: plan.tool,
      consent: plan.consent,
      media: { path: file.path, sha256: String(source.sha256).toLowerCase() },
      evidence,
      revision,
      cost: { planned: plan.cost.money ?? null, actual: actualMoney, wallMs: result.costMs },
      budget: published,
      warnings,
      next: [],
    };
    return { code: /** @type {const} */ (0), lines: [JSON.stringify(value, null, 2)] };
  }

  const lines = [
    `run   ${planId}  ${plan.field} ← ${plan.tool.id}  ${Date.now() - ctx.started} ms`,
    `card  revision ${tagCard.revision} → ${after.revision}  ·  ${plan.field} ${after.facts?.[plan.field]?.state ?? 'unknown'}`,
    `cost  ${actualMoney ? `${actualMoney.amount} ${actualMoney.currency}` : 'money unknown'}  ·  ${result.costMs} ms`,
  ];
  for (const item of evidence) lines.push(`evidence  ${item.cap} v${item.version}  ${item.confidence}`);
  for (const warning of warnings) lines.push(`! ${warning}`);
  return { code: /** @type {const} */ (0), lines };
}

/** @param {Context} ctx @param {string[]} words */
async function enrichStatusCommand(ctx, words) {
  const parsed = wordsOf(ctx, 'enrich status', words, {}, { positionals: true });
  if (parsed.error) return parsed.error;
  if (parsed.done) return parsed.done;
  ctx.json = Boolean(parsed.json);
  const key = parsed.positionals?.[0];
  if (!key) return usage(ctx, 'enrich status', 'which file? give a project path or the start of a sha256');
  if (parsed.positionals.length > 1) return usage(ctx, 'enrich status', 'one file at a time');

  const project = lookProject([], ctx.cwd);
  if (!project) return noProject(ctx, 'enrich status');
  const host = await ctx.makeHost({ project });

  /** @type {any} */
  let file;
  /** @type {any} */
  let source;
  /** @type {any} */
  let tagCard;
  try {
    ({ file, source, tagCard } = await cardContext(host, key));
  } catch (error) {
    return failed(ctx, 'enrich status', error);
  }

  const book = await openEnrich(host.project);
  const sha = String(source.sha256).toLowerCase();
  const plans = Object.entries(book.raw.plans)
    .filter(([, record]) => String(record.plan?.binding?.sourceSha ?? '').toLowerCase() === sha)
    .map(([planId, record]) => ({
      planId,
      field: record.plan.field,
      tool: record.plan.tool.id,
      status: record.status,
      consent: record.consent,
      createdAt: record.createdAt,
      ...(record.runAt ? { runAt: record.runAt } : {}),
      ...(record.plan?.cost?.money || record.actualMoney
        ? { money: { planned: record.plan?.cost?.money ?? null, actual: record.actualMoney ?? null } }
        : {}),
      ...(record.actualCostMs !== undefined ? { actualCostMs: record.actualCostMs } : {}),
    }))
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const summary = factsSummary(tagCard);
  const warnings = book.corrupt ? ['enrich-plans-corrupt'] : [];

  if (ctx.json) {
    /** @type {Envelope} */
    const value = {
      schema: ENVELOPE_SCHEMA,
      ok: true,
      command: 'enrich status',
      cached: true,
      costMs: Date.now() - ctx.started,
      media: { path: file.path, sha256: sha },
      tagCard,
      summary,
      plans,
      warnings,
      next: [],
    };
    return { code: /** @type {const} */ (0), lines: [JSON.stringify(value, null, 2)] };
  }

  const lines = [
    `card  ${file.path}  revision ${tagCard.revision}  ·  known ${summary.known}/${summary.total} · partial ${summary.partial} · unknown ${summary.unknown} · unsupported ${summary.unsupported}`,
  ];
  for (const gap of tagCard.unknowns) {
    const options = gap.options.map((/** @type {any} */ option) => `${option.tool} (${option.consent})`).join(', ');
    lines.push(`gap   ${gap.field}  ${gap.state}  ${gap.reason}${options ? `  → ${options}` : ''}`);
  }
  for (const plan of plans) {
    const cost = plan.money
      ? `  ${plan.money.planned ? `${plan.money.planned.amount} ${plan.money.planned.currency}` : 'money unknown'} → ${plan.money.actual ? `${plan.money.actual.amount} ${plan.money.actual.currency}` : 'not run'}`
      : '';
    lines.push(`plan  ${plan.planId}  ${plan.field} ← ${plan.tool}  ${plan.status}  ${plan.consent}${cost}`);
  }
  for (const warning of warnings) lines.push(`! ${warning}`);
  return { code: /** @type {const} */ (0), lines };
}

/** @param {Context} ctx @param {string[]} words */
async function enrichCommand(ctx, words) {
  const sub = words[0];
  if (!sub || sub === '--help' || sub === '-h') return { code: /** @type {const} */ (0), lines: [named(BREAKDOWN_HELP, ctx.run)] };
  if (sub === 'plan') return enrichPlanCommand(ctx, words.slice(1));
  if (sub === 'run') return enrichRunCommand(ctx, words.slice(1));
  if (sub === 'status') return enrichStatusCommand(ctx, words.slice(1));
  return usage(ctx, 'enrich', `unknown subcommand \`${sub}\`; use plan, run or status`);
}

/**
 * @param {string[]} argv what was typed after `breakdown`
 * @param {{ run?: string, cwd?: string, makeHost?: typeof createBreakdownHost }} [options]
 * @returns {Promise<{ code: 0 | 1 | 2, lines: string[], stderr?: string[] }>}
 */
export async function breakdownCommand(argv, { run = 'openfilm', cwd = process.cwd(), makeHost = createBreakdownHost, deriveRun } = {}) {
  const sub = argv[0];
  const rest = argv.slice(1);
  if (!sub || sub === '--help' || sub === '-h') {
    return { code: sub ? 0 : 2, lines: [named(BREAKDOWN_HELP, run)] };
  }
  if (!['open', 'status', 'find', 'card', 'probe', 'index', 'enrich', 'ranges', 'propose', 'confirm', 'reject', 'derive'].includes(sub)) {
    const json = argv.includes('--json');
    return json
      ? { code: 2, lines: [JSON.stringify(failure(sub, 'usage', `unknown command: ${run} breakdown ${sub}`), null, 2)] }
      : { code: 2, lines: [], stderr: [`${run} breakdown: unknown command \`${sub}\``, '', named(BREAKDOWN_HELP, run)] };
  }
  /** @type {Context} */
  const ctx = { run, cwd, json: argv.includes('--json'), started: Date.now(), makeHost, deriveRun };
  if (sub === 'open') return openCommand(ctx, rest);
  if (sub === 'status') return statusCommand(ctx, rest);
  if (sub === 'find') return findCommand(ctx, rest);
  if (sub === 'card') return cardCommand(ctx, rest);
  if (sub === 'probe') return probeCommand(ctx, rest);
  if (sub === 'ranges') return rangesCommand(ctx, rest);
  if (sub === 'propose') return proposeCommand(ctx, rest);
  if (sub === 'confirm' || sub === 'reject') return decideCommand(ctx, sub, rest);
  if (sub === 'derive') return deriveCommand(ctx, rest);
  if (sub === 'index') return indexCommand(ctx, rest);
  return enrichCommand(ctx, rest);
}
