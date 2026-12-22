/**
 * `openfilm review` CLI (SPEC-027 §3, §5).
 *
 *   openfilm review [--json] [--ref <asset|path|film.html>] [--loudness <LUFS>] [--target <item>=<value>]... [--no-probe]
 *   openfilm review waive <itemId> --reason "<why>"
 *   openfilm review unwaive <itemId>
 *   openfilm review status [--json]
 *
 * Exit status: 0 the review ran (even when items fail), 1 the review itself failed (unreadable film, ffprobe
 * missing, non-waivable item, missing review), 2 usage or project errors. `--json` prints one
 * `openfilm.cli-result/2` line (SPEC-032 §5.8) whose `data` carries the `openfilm.review/0` payload plus
 * `data.familySchema`; the derived review `status` stays in `data.status`.
 */
import { resolve } from 'node:path';
import { AutoEditError, asAutoEditError, cliError, cliResult, findProjectRoot, isoNow } from './auto-edit/core.mjs';
import { renderHelp } from './auto-edit/command-registry.mjs';
import { REVIEW_SCHEMA, reviewStatus, runReview, unwaiveItem, waiveItem } from './review.mjs';

export const REVIEW_CLI_HELP = renderHelp('review');

/** @param {any} io @param {string} line */
function outLine(io, line) {
  const out = io?.out ?? process.stdout;
  if (typeof out === 'function') out(line);
  else out.write(String(line) + '\n');
}

/** @param {any} io @param {string} line */
function errLine(io, line) {
  const err = io?.err ?? process.stderr;
  if (typeof err === 'function') err(line);
  else err.write(String(line) + '\n');
}

/** @param {string} message @param {string} [where] @param {any} [actual] */
function argError(message, where = 'arguments', actual = null) {
  return new AutoEditError('invalid-arguments', message, { where, actual, exitCode: 2 });
}

/**
 * Flag parser: `--name value`, `--name=value`, boolean flags, repeatable values and positionals.
 * @param {string[]} rest
 * @param {{ values?: string[], repeat?: string[], flags?: string[], allowPositionals?: boolean }} spec
 */
function parseArgs(rest, { values = [], repeat = [], flags = [], allowPositionals = false } = {}) {
  /** @type {Record<string, any>} */
  const out = { _: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--') { out._.push(...rest.slice(i + 1)); break; }
    if (arg === '-h') { out.help = true; continue; }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
      if (name === 'help') { out.help = true; continue; }
      if (flags.includes(name)) {
        if (inline !== undefined) throw argError(`--${name} does not take a value`, `--${name}`, inline);
        out[name] = true;
        continue;
      }
      if (repeat.includes(name)) {
        let value = inline;
        if (value === undefined) {
          if (i + 1 >= rest.length || rest[i + 1].startsWith('--')) throw argError(`--${name} needs a value`, `--${name}`);
          value = rest[++i];
        }
        if (!Array.isArray(out[name])) out[name] = [];
        out[name].push(value);
        continue;
      }
      if (!values.includes(name)) throw argError(`unknown option --${name}`, `--${name}`);
      let value = inline;
      if (value === undefined) {
        if (i + 1 >= rest.length || rest[i + 1].startsWith('--')) throw argError(`--${name} needs a value`, `--${name}`);
        value = rest[++i];
      }
      out[name] = value;
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') throw argError(`unknown option ${arg}`, arg);
    out._.push(arg);
    if (!allowPositionals) throw argError(`unexpected argument ${arg}`, arg);
  }
  return out;
}

/** @param {string} cwd @param {string | undefined} rootOpt @param {string | undefined} positional */
function resolveRoot(cwd, rootOpt, positional) {
  if (typeof rootOpt === 'string' && rootOpt.trim()) return resolve(cwd, rootOpt);
  if (typeof positional === 'string' && positional.trim()) return resolve(cwd, positional);
  return findProjectRoot(cwd);
}

/** @param {string} status */
function doneLine(status) {
  switch (status) {
    case 'done': return 'done: done';
    case 'done-with-waivers': return 'done: done-with-waivers';
    case 'needs-signoff': return 'done: needs-signoff (waiting for a person to sign off)';
    case 'failing': return 'done: failing (blocking items fail; fix them or waive what may be waived)';
    case 'stale': return 'done: stale (film or render changed after the review; run openfilm review again)';
    case 'no-render': return 'done: no-render (run openfilm render first)';
    default: return 'done: not-reviewed';
  }
}

/** @param {any} review */
function reviewText(review) {
  const lines = [];
  lines.push(`review ${review.schema} · film ${review.filmRev ?? 'unknown'} · mode ${review.mode}`);
  lines.push(`render: ${review.render?.path ?? 'none'}`);
  for (const it of review.items ?? []) {
    const tag = it.status === 'fail' ? (it.blocking === true ? 'FAIL' : 'FAIL(warn)') : String(it.status).toUpperCase();
    const extra = it.level === 'info' ? ' (info)' : '';
    lines.push(`  ${tag.padEnd(10)} ${it.id}${extra}${it.reason ? ` — ${it.reason}` : ''}`);
    if ((it.status === 'fail' || it.status === 'warn') && it.next) lines.push(`             next: ${it.next}`);
  }
  if (review.waivers?.length) {
    for (const w of review.waivers) {
      const state = w.confirmedBy ? `confirmed${w.by === 'agent' ? ' (was agent proposal)' : ''}` : w.by === 'agent' ? 'agent proposal, awaiting a person in copilot' : 'unconfirmed';
      lines.push(`  waive      ${w.item} — ${w.reason} [${w.by}; ${state}]`);
    }
  }
  if (review.signoff) lines.push(`signoff: ${review.signoff.decision} via ${review.signoff.via} on film ${review.signoff.filmRev ?? 'unknown'}${review.signoff.note ? ` — ${review.signoff.note}` : ''}`);
  lines.push(doneLine(review.done?.status ?? 'not-reviewed'));
  if (review.done?.blocking?.length) lines.push(`blocking: ${review.done.blocking.join(', ')}`);
  else if (review.done?.warnings?.length) lines.push(`warnings: ${review.done.warnings.join(', ')}`);
  return lines.join('\n');
}

/**
 * Parse `openfilm review` arguments without reading the project. Exposed for the registry parser smoke test
 * (SPEC-032 §5.8); value semantics are validated by `reviewCli`.
 * @param {string[]} argv
 * @returns {{ sub: string, command: string, help: 'top' | 'sub' | false, json: boolean, opts: Record<string, any> }}
 */
export function parseReviewArgs(argv = []) {
  const raw = Array.isArray(argv) ? argv.map(String) : [];
  const json = raw.includes('--json');
  const args = raw.filter((a) => a !== '--json');
  const first = args[0] ?? '';
  if (first === 'help' || args.includes('--help') || args.includes('-h')) {
    return { sub: 'run', command: 'review', help: 'top', json, opts: { _: [] } };
  }
  const sub = ['status', 'waive', 'unwaive', 'run'].includes(first) ? first : 'run';
  const rest = sub === 'run' ? args : args.slice(1);
  let opts;
  if (sub === 'run') {
    opts = parseArgs(rest, { values: ['ref', 'loudness', 'root'], repeat: ['target'], flags: ['no-probe'] });
  } else if (sub === 'status') {
    opts = parseArgs(rest, { values: ['root'] });
  } else if (sub === 'waive') {
    opts = parseArgs(rest, { values: ['reason', 'root'], allowPositionals: true });
  } else {
    opts = parseArgs(rest, { values: ['root'], allowPositionals: true });
  }
  return { sub, command: sub === 'run' ? 'review' : `review ${sub}`, help: false, json, opts };
}

/**
 * Run one `openfilm review` invocation.
 * @param {string[]} argv
 * @param {{ cwd?: string, out?: ((line: string) => void) | NodeJS.WritableStream, err?: ((line: string) => void) | NodeJS.WritableStream, env?: Record<string, string | undefined>, now?: number | Date }} [io]
 * @returns {Promise<number>}
 */
export async function reviewCli(argv = [], io = {}) {
  const raw = Array.isArray(argv) ? argv.map(String) : [];
  const json = raw.includes('--json');
  const args = raw.filter((a) => a !== '--json');
  const cwd = /** @type {any} */ (io)?.cwd ?? process.cwd();
  const env = /** @type {any} */ (io)?.env ?? process.env;
  const now = /** @type {any} */ (io)?.now;
  const first = args[0] ?? '';
  const subGuess = ['status', 'waive', 'unwaive', 'run', 'help'].includes(first) ? first : 'run';
  const command = subGuess === 'run' || subGuess === 'help' ? 'review' : `review ${subGuess}`;

  try {
    const parsed = parseReviewArgs(raw);
    if (parsed.help) {
      if (json) {
        outLine(io, JSON.stringify(cliResult({ command: 'review', data: { usage: REVIEW_CLI_HELP, familySchema: REVIEW_SCHEMA } })));
      } else outLine(io, REVIEW_CLI_HELP);
      return 0;
    }
    const sub = parsed.sub;
    const opts = parsed.opts;

    if (sub === 'run') {
      const root = resolveRoot(cwd, opts.root, undefined);
      const loudness = opts.loudness === undefined ? undefined : Number(opts.loudness);
      if (opts.loudness !== undefined && (!Number.isFinite(loudness) || String(opts.loudness).trim() === '')) throw argError(`--loudness expects a number, not ${JSON.stringify(opts.loudness)}`, '--loudness', opts.loudness);
      const review = await runReview(root, {
        ref: opts.ref ?? null,
        loudness,
        targets: Array.isArray(opts.target) ? opts.target : [],
        noProbe: opts['no-probe'] === true,
        env,
        ...(now !== undefined ? { now } : {}),
      });
      if (json) {
        outLine(io, JSON.stringify(cliResult({
          command: 'review',
          status: 'ok',
          data: { ...review, status: review.done.status, familySchema: REVIEW_SCHEMA },
          warnings: [],
          nextActions: [],
        })));
      } else {
        outLine(io, reviewText(review));
      }
      return 0;
    }

    if (sub === 'status') {
      const root = resolveRoot(cwd, opts.root, undefined);
      const status = await reviewStatus(root, { env });
      if (json) {
        outLine(io, JSON.stringify(cliResult({
          command: 'review status',
          status: 'ok',
          data: { ...status, at: isoNow(now !== undefined ? Number(now) : Date.now()), familySchema: REVIEW_SCHEMA },
          warnings: [],
          nextActions: [],
        })));
      } else {
        const lines = [`review status · film ${status.filmRev ?? 'unknown'} · mode ${status.mode}`];
        if (status.review) {
          lines.push(`reviewed film ${status.reviewedFilmRev ?? 'unknown'} · ${status.review?.createdAt ?? ''}`);
          if (status.targets) for (const [id, t] of Object.entries(status.targets)) lines.push(`  target ${id} = ${typeof t.value === 'object' ? JSON.stringify(t.value) : t.value} (from ${t.from})`);
          if (status.waivers.length) for (const w of status.waivers) lines.push(`  waive ${w.item} — ${w.reason} [${w.by}${w.confirmedBy ? ', confirmed' : ''}]`);
          if (status.signoff) lines.push(`signoff: ${status.signoff.decision} via ${status.signoff.via} on film ${status.signoff.filmRev ?? 'unknown'}`);
        }
        lines.push(doneLine(status.status));
        if (status.done?.blocking?.length) lines.push(`blocking: ${status.done.blocking.join(', ')}`);
        if (status.done?.warnings?.length) lines.push(`warnings: ${status.done.warnings.join(', ')}`);
        outLine(io, lines.join('\n'));
      }
      return 0;
    }

    if (sub === 'waive') {
      if (opts._.length !== 1) throw argError('waive needs exactly one <itemId>', 'itemId', opts._);
      if (opts.reason === undefined) throw argError('waive needs --reason "<why>"', '--reason');
      const root = resolveRoot(cwd, opts.root, undefined);
      const result = await waiveItem(root, { item: opts._[0], reason: opts.reason, by: 'agent', confirmedBy: null, env, ...(now !== undefined ? { now } : {}) });
      if (json) {
        outLine(io, JSON.stringify(cliResult({
          command: 'review waive',
          status: 'ok',
          data: { status: result.done.status, item: opts._[0], waiver: result.waiver, done: result.done, familySchema: REVIEW_SCHEMA },
          warnings: [],
          nextActions: [],
        })));
      } else {
        const lines = [`waived ${result.waiver.item}: ${result.waiver.reason}`];
        if (result.waiver.by === 'agent' && !result.waiver.confirmedBy) lines.push('this is an agent waiver; in copilot it takes effect only after a person confirms it');
        lines.push(doneLine(result.done.status));
        outLine(io, lines.join('\n'));
      }
      return 0;
    }

    if (sub === 'unwaive') {
      if (opts._.length !== 1) throw argError('unwaive needs exactly one <itemId>', 'itemId', opts._);
      const root = resolveRoot(cwd, opts.root, undefined);
      const result = await unwaiveItem(root, { item: opts._[0], env, ...(now !== undefined ? { now } : {}) });
      if (json) {
        outLine(io, JSON.stringify(cliResult({
          command: 'review unwaive',
          status: 'ok',
          data: { status: result.done.status, item: opts._[0], removed: true, done: result.done, familySchema: REVIEW_SCHEMA },
          warnings: [],
          nextActions: [],
        })));
      } else {
        outLine(io, `unwaived ${opts._[0]}\n${doneLine(result.done.status)}`);
      }
      return 0;
    }

    throw argError(`unknown review subcommand "${first}"; expected run, status, waive, unwaive or help`, 'subcommand', first);
  } catch (e) {
    const err = asAutoEditError(e);
    const exit = typeof err.exitCode === 'number' ? err.exitCode : 1;
    if (json) {
      outLine(io, JSON.stringify(cliError({ command, error: err })));
    } else {
      errLine(io, `openfilm review: ${err.code}: ${err.message}`);
    }
    return exit;
  }
}

export default reviewCli;
