// @ts-check
/**
 * `openfilm observe snapshot|uses|sources|window|sample --json`: the CLI face of `observation.mjs` (SPEC-031 §4.1).
 * One JSON envelope on stdout: `{ schema, command, ok, status, data, warnings, nextActions }`. Success (including a
 * legal empty result) exits 0, a partial read is `ok:true status:'partial'` and still exits 0, runtime failures exit
 * 1, bad arguments / missing project / missing target exit 2. Progress and diagnostics never mix into stdout.
 */
import { resolve } from 'node:path';
import {
  AutoEditError, ENVELOPE_SCHEMA, asAutoEditError, envelope, errorEnvelope, findProjectRoot,
} from './core.mjs';
import { readSnapshot, uses, sources, readWindow, sample } from './observation.mjs';

const COMMANDS = ['snapshot', 'uses', 'sources', 'window', 'sample'];
const VALUE_FLAGS = new Set(['project', 'target', 'task', 'range', 'timeline', 'source', 'match', 'neighbors', 'times', 'stream', 'fields']);

const USAGE = `usage: openfilm observe snapshot|uses|sources|window|sample [options] [--json]

  snapshot [--target ...] [--task <id>]
  uses --source <ref> --range a:b [--match direct|content|lineage]
  sources --timeline a:b [--neighbors n]
  window --timeline a:b [--neighbors n] [--fields f1,f2]
  window --source <ref> --range a:b [--neighbors n] [--fields f1,f2]
  sample --times t,... | --range a:b [--stream video|audio] [--include-muted]

Options:
  --project DIR     project folder; defaults to the current folder or a parent
  --target ...      main (default), candidate:<id> or artifact:<id>
  --task ID         task context for candidate or artifact reads
  --neighbors n     caption cues to include on each side (non-negative integer)
  --fields f1,f2    limit expanded window sections
  --include-muted   include muted clips in audio samples (marked muted:true, audible:false, reason)
  --json            print one openfilm.auto-edit/1 envelope line on stdout
  --help            show this help
`;

function badArgs(message, where = 'args', actual = null) {
  return new AutoEditError('bad-args', message, { where, actual, exitCode: 2 });
}

/**
 * Parse argv tokens (after `observe`): the subcommand plus `--flag value` / `--flag=value` pairs and `--json`.
 * @param {string[]} argv
 */
export function parseObserveArgs(argv) {
  const args = Array.isArray(argv) ? argv.map(String) : [];
  /** @type {Record<string, string | boolean>} */
  const flags = {};
  let command = null;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '-h') { flags.help = true; continue; }
    if (!token.startsWith('--')) {
      if (command != null) throw badArgs(`unexpected argument: ${token}`, 'argv', token);
      command = token;
      continue;
    }
    const body = token.slice(2);
    if (body === 'json') { flags.json = true; continue; }
    if (body === 'help') { flags.help = true; continue; }
    if (body === 'include-muted') { flags['include-muted'] = true; continue; }
    const eq = body.indexOf('=');
    if (eq > 0) {
      const name = body.slice(0, eq);
      if (!VALUE_FLAGS.has(name)) throw badArgs(`unknown flag --${name}`, 'argv', `--${name}`);
      flags[name] = body.slice(eq + 1);
      continue;
    }
    if (!VALUE_FLAGS.has(body)) throw badArgs(`unknown flag --${body}`, 'argv', `--${body}`);
    const value = args[i + 1];
    if (value == null || value.startsWith('--')) throw badArgs(`flag --${body} needs a value`, body, null);
    flags[body] = value;
    i += 1;
  }
  return { command, flags };
}

/**
 * Best-effort scan for the subcommand before parsing succeeds, so usage errors raised midway through
 * argv still name the command the caller was addressing.
 * @param {string[]} args
 */
function scanCommand(args) {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '-h') continue;
    if (!token.startsWith('--')) return token;
    const body = token.slice(2);
    if (body.includes('=')) continue;
    if (VALUE_FLAGS.has(body)) {
      const value = args[i + 1];
      if (value != null && !value.startsWith('--')) i += 1;
    }
  }
  return null;
}

/** @param {any} io */
function writer(io, which) {
  const direct = io?.[which];
  if (typeof direct === 'function') return direct;
  if (direct && typeof direct.write === 'function') return (/** @type {string} */ s) => direct.write(s);
  return which === 'out' ? (/** @type {string} */ s) => process.stdout.write(s) : (/** @type {string} */ s) => process.stderr.write(s);
}

function commandName(sub) {
  return sub ? `observe ${sub}` : 'observe';
}

function warningsOf(data) {
  if (!data || typeof data !== 'object') return [];
  if (Array.isArray(data.warnings)) {
    return data.warnings.map((w) => (typeof w === 'string' ? { code: 'warning', message: w } : w)).filter((w) => w && typeof w === 'object');
  }
  return [];
}

function nextActionsOf(sub, data, status) {
  if (status !== 'partial') return [];
  /** @type {string[]} */
  const out = [];
  if (data?.complete === false) out.push('resolve the listed limitations (unresolved clips or unverified source identity) and query again');
  if (Array.isArray(data?.gaps)) {
    for (const gap of data.gaps) {
      if (gap?.code === 'sampler-unavailable') out.push('install ffmpeg on PATH to decode samples; stills and references are already listed');
      else if (gap?.code === 'no-clip-at-time') out.push('request times covered by a picture clip, or read the timeline with sources');
      else if (gap?.code === 'unresolved-clip' || gap?.code === 'unmapped-clip') out.push(`inspect unresolved clip ${gap.clipId ?? ''}`.trim());
      else if (gap?.code === 'subtitles-missing') out.push(`restore or rebind subtitle ${gap.file ?? ''}`.trim());
    }
  }
  return [...new Set(out)];
}

/** Compact human output for text mode (never used for --json). */
function humanLines(sub, data) {
  const lines = [];
  if (sub === 'snapshot') {
    lines.push(`film ${data.filmRev} ${data.filmHash} (${data.target.kind}${data.target.id ? `:${data.target.id}` : ''})`);
    lines.push(`duration ${data.film.duration}s · tracks ${data.film.trackCount} · clips ${data.film.clipCount}`);
    lines.push(`manifest ${data.manifest.status} · cards ${data.parts.cards.status} · evidence ${data.parts.evidence.status}`);
    lines.push(`snapshot ${data.snapshotId}`);
  } else if (sub === 'uses') {
    lines.push(`source ${data.sourcePath ?? data.sourceRef} ${data.query[0]}–${data.query[1]} complete=${data.complete} covered=${data.coveredSec}s`);
    for (const row of data.intersections) lines.push(`  ${row.clipId}  track ${row.track}  source ${row.source[0]}–${row.source[1]}  timeline ${row.timeline[0]}–${row.timeline[1]}  x${row.speed}  ${row.match}`);
    if (data.uncovered) lines.push(`  uncovered ${data.uncovered.map((r) => `${r[0]}–${r[1]}`).join(', ') || 'none'}`);
  } else if (sub === 'sources') {
    lines.push(`timeline ${data.query[0]}–${data.query[1]} complete=${data.complete} covered=${data.coveredSec}s`);
    for (const s of data.slices) lines.push(`  t${s.track} ${s.clipId ?? '?'} ${s.kind} ${s.source} ${s.sourceRange ? `${s.sourceRange[0]}–${s.sourceRange[1]}` : 'still'} @ ${s.timeline[0]}–${s.timeline[1]}`);
    for (const c of data.captions) lines.push(`  captions ${c.timeline} ${c.file} (${c.cues.length} in window)`);
  } else if (sub === 'window') {
    lines.push(`${data.axis} ${data.query[0]}–${data.query[1]}`);
    for (const f of data.frames ?? []) lines.push(`  frame ${f.time}s ${f.clipId} ${f.source}@${f.sourceTime}s`);
    for (const c of data.captions ?? []) lines.push(`  captions ${c.timeline} ${c.file}: ${c.cues.map((q) => q.text).join(' | ') || '(none)'}`);
  } else if (sub === 'sample') {
    lines.push(`sample ${data.stream} ${data.precision} (${data.mode}) cache ${data.cache.dir}${data.cache.written ? ' written' : ''}`);
    for (const item of data.items) lines.push(`  requested ${item.requestedTimelineTime ?? item.requestedTime ?? `${item.requestedRange?.[0]}–${item.requestedRange?.[1]}`} → actual ${item.actualTimelineTime ?? item.actualTime ?? item.actualRange?.[1] ?? 'n/a'} ${item.precision} ${item.output?.path ?? ''}`.trimEnd());
    for (const g of data.gaps ?? []) lines.push(`  gap ${g.code}: ${g.message}`);
  }
  return lines;
}

/**
 * Run an `observe` command. Writes the envelope (JSON) or compact lines to `io.out`/`io.out` stderr; returns the exit
 * code: 0 ok or partial, 1 runtime failure, 2 bad args or project/target error.
 *
 * @param {string[]} argv arguments after `observe`
 * @param {{ cwd?: string, out?: ((s: string) => void) | { write(s: string): any }, err?: ((s: string) => void) | { write(s: string): any } }} [io]
 * @returns {Promise<number>}
 */
export async function observeCli(argv, io = {}) {
  const out = writer(io, 'out');
  const err = writer(io, 'err');
  const rawArgs = Array.isArray(argv) ? argv.map(String) : [];
  const json = rawArgs.includes('--json');
  /** @type {string | null} */
  let command = scanCommand(rawArgs);
  try {
    const parsed = parseObserveArgs(rawArgs);
    command = parsed.command;
    const flags = parsed.flags;
    if (flags.help === true && (command == null || COMMANDS.includes(command))) {
      out(USAGE);
      return 0;
    }
    if (!command) throw badArgs(`missing command; expected ${COMMANDS.join('|')}`, 'argv', null);
    if (!COMMANDS.includes(command)) throw badArgs(`unknown observe command ${JSON.stringify(command)}; expected ${COMMANDS.join('|')}`, 'argv', command);
    const full = commandName(command);

    const projectArg = flags.project != null ? String(flags.project) : null;
    let root;
    try {
      root = projectArg != null ? findProjectRoot(resolve(io?.cwd ? String(io.cwd) : process.cwd(), projectArg)) : findProjectRoot(io?.cwd ? String(io.cwd) : process.cwd());
    } catch (error) {
      const e = asAutoEditError(error);
      if (e.code === 'not-a-project' && projectArg != null) {
        throw new AutoEditError('not-a-project', `no film.html in ${projectArg} or its folders`, { where: 'project', actual: projectArg, exitCode: 2 });
      }
      throw e;
    }
    const target = flags.target != null ? String(flags.target) : 'main';
    const taskId = flags.task != null ? String(flags.task) : null;
    const rangeFlag = flags.range != null ? String(flags.range) : null;
    const timelineFlag = flags.timeline != null ? String(flags.timeline) : null;
    const sourceFlag = flags.source != null ? String(flags.source) : null;
    const matchFlag = flags.match != null ? String(flags.match) : 'direct';
    if (flags.neighbors != null && (!/^\d+$/.test(String(flags.neighbors)) || !Number.isSafeInteger(Number(flags.neighbors)))) {
      throw badArgs('--neighbors must be a non-negative integer', 'neighbors', flags.neighbors);
    }
    const neighborsRaw = flags.neighbors != null ? Number(flags.neighbors) : 0;
    const fields = flags.fields != null ? String(flags.fields) : null;
    const stream = flags.stream != null ? String(flags.stream) : 'video';
    const times = flags.times != null ? String(flags.times) : null;

    /** @type {any} */
    let data;
    let status = 'ok';
    if (command === 'snapshot') {
      data = await readSnapshot(root, { taskId, target });
      status = data.film.status === 'ok' ? 'ok' : 'partial';
    } else if (command === 'uses') {
      if (sourceFlag == null) throw badArgs('uses needs --source', 'source', null);
      if (rangeFlag == null) throw badArgs('uses needs --range from:to', 'range', null);
      data = await uses(root, { sourceRef: sourceFlag, sourceRange: rangeFlag, target, taskId, match: matchFlag });
      status = data.complete ? 'ok' : 'partial';
    } else if (command === 'sources') {
      if (timelineFlag != null && rangeFlag != null) throw badArgs('sources takes --timeline or --range, not both', 'timeline', timelineFlag);
      if (timelineFlag == null && rangeFlag == null) throw badArgs('sources needs --timeline from:to', 'timeline', null);
      data = await sources(root, { target, timelineRange: timelineFlag ?? rangeFlag, taskId, neighborCues: neighborsRaw });
      status = data.complete ? 'ok' : 'partial';
    } else if (command === 'window') {
      if (sourceFlag != null) {
        if (timelineFlag != null) throw badArgs('window takes --timeline or --source with --range, not both', 'timeline', timelineFlag);
        if (rangeFlag == null) throw badArgs('window on the source axis needs --source and --range', 'range', null);
        data = await readWindow(root, { target, taskId, sourceRef: sourceFlag, sourceRange: rangeFlag, neighborCues: neighborsRaw, fields });
      } else {
        if (timelineFlag != null && rangeFlag != null) throw badArgs('window takes --timeline or --range, not both', 'timeline', timelineFlag);
        if (timelineFlag == null && rangeFlag == null) throw badArgs('window needs --timeline from:to (or --source with --range)', 'timeline', null);
        data = await readWindow(root, { target, taskId, timelineRange: timelineFlag ?? rangeFlag, neighborCues: neighborsRaw, fields });
      }
      status = data.coverage?.complete === false || (data.uses && data.uses.complete === false) ? 'partial' : 'ok';
    } else if (command === 'sample') {
      if (times == null && rangeFlag == null) throw badArgs('sample needs --times t1,t2 or --range from:to', 'times', null);
      data = await sample(root, { target, taskId, stream, times, range: rangeFlag, includeMuted: flags['include-muted'] === true });
      status = data.gaps.some((g) => g.code !== 'mix-unavailable') ? 'partial' : 'ok';
    }

    const warnings = warningsOf(data);
    const nextActions = nextActionsOf(command, data, status);
    const result = envelope({ schema: ENVELOPE_SCHEMA, command: full, status, data, warnings, nextActions });
    if (json) out(`${JSON.stringify(result)}\n`);
    else {
      for (const line of humanLines(command, data)) out(`${line}\n`);
      for (const warning of warnings) err(`! ${warning.message ?? warning.code}\n`);
    }
    return 0;
  } catch (error) {
    const e = asAutoEditError(error);
    const full = commandName(command);
    const failed = errorEnvelope({ schema: ENVELOPE_SCHEMA, command: full, error: e });
    if (json) out(`${JSON.stringify(failed)}\n`);
    else err(`error [${e.code}]: ${e.message}\n`);
    return typeof e.exitCode === 'number' ? e.exitCode : 1;
  }
}
