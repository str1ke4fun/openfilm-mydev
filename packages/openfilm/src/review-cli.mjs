/**
 * `openfilm review` CLI (SPEC-027 §3, §5).
 *
 *   openfilm review [--json] [--ref <asset|path|film.html>] [--loudness <LUFS>] [--target <item>=<value>]... [--no-probe]
 *   openfilm review waive <itemId> --reason "<why>"
 *   openfilm review unwaive <itemId>
 *   openfilm review status [--json]
 *
 * Exit status: 0 the review ran (even when items fail), 1 the review itself failed (unreadable film, ffprobe
 * missing, non-waivable item, missing review), 2 usage or project errors. `--json` prints one JSON line with
 * schema `openfilm.review/0`.
 */
import { resolve } from 'node:path';
import { AutoEditError, asAutoEditError, findProjectRoot, isoNow } from './auto-edit/core.mjs';
import { REVIEW_SCHEMA, reviewStatus, runReview, unwaiveItem, waiveItem } from './review.mjs';

export const REVIEW_CLI_HELP = `openfilm review — measure the render and film, derive done.status

usage:
  openfilm review [options]                 run a review and write .film/review.json
  openfilm review waive <itemId> --reason "<why it is acceptable>"
  openfilm review unwaive <itemId>          remove a waiver
  openfilm review status [--json]           re-derive done.status from disk

options for \`review\`:
  --ref <asset|path|film.html>   compare pace against a reference (asset id, project path or another film)
  --loudness <LUFS>              loudness target (default -14, or the plan's brief.delivery)
  --target <item>=<value>        set a target; repeatable; <item>= removes a CLI target
                                 items: duration.total, format.ratio, sound.loudness,
                                        pace.cutsPerMinute, pace.shotLength, beat.alignment
  --no-probe                     skip ffprobe/watch/beat probes; items needing them are skipped
  --root <dir>                   project folder (default: the nearest folder with film.html)
  --json                         print one JSON line
  -h, --help                     show this help

exit status: 0 the review ran, 1 the review failed, 2 usage or project error`;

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

/** @param {any} v */
function errorJson(v) {
  return { code: v.code, message: v.message, ...(v.where != null ? { where: v.where } : {}), ...(v.expected !== undefined ? { expected: v.expected } : {}), ...(v.actual !== undefined ? { actual: v.actual } : {}) };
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
  const sub = ['status', 'waive', 'unwaive', 'run', 'help'].includes(first) ? first : 'run';
  const rest = sub === 'run' ? args : args.slice(1);
  const command = sub === 'run' ? 'review' : `review ${sub}`;

  try {
    if (sub === 'help' || args.includes('--help') || args.includes('-h')) {
      if (json) outLine(io, JSON.stringify({ schema: REVIEW_SCHEMA, ok: true, command: 'review', help: REVIEW_CLI_HELP }));
      else outLine(io, REVIEW_CLI_HELP);
      return 0;
    }

    if (sub === 'run') {
      const opts = parseArgs(rest, { values: ['ref', 'loudness', 'root'], repeat: ['target'], flags: ['no-probe'] });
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
        const out = { schema: REVIEW_SCHEMA, ok: true, command: 'review', status: review.done.status, ...review };
        outLine(io, JSON.stringify(out));
      } else {
        outLine(io, reviewText(review));
      }
      return 0;
    }

    if (sub === 'status') {
      const opts = parseArgs(rest, { values: ['root'] });
      const root = resolveRoot(cwd, opts.root, undefined);
      const status = await reviewStatus(root, { env });
      if (json) {
        const out = { schema: REVIEW_SCHEMA, ok: true, command: 'review status', at: isoNow(now !== undefined ? Number(now) : Date.now()), ...status };
        outLine(io, JSON.stringify(out));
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
      const opts = parseArgs(rest, { values: ['reason', 'root'], allowPositionals: true });
      if (opts._.length !== 1) throw argError('waive needs exactly one <itemId>', 'itemId', opts._);
      if (opts.reason === undefined) throw argError('waive needs --reason "<why>"', '--reason');
      const root = resolveRoot(cwd, opts.root, undefined);
      const result = await waiveItem(root, { item: opts._[0], reason: opts.reason, by: 'agent', confirmedBy: null, env, ...(now !== undefined ? { now } : {}) });
      if (json) {
        outLine(io, JSON.stringify({ schema: REVIEW_SCHEMA, ok: true, command: 'review waive', status: result.done.status, item: opts._[0], waiver: result.waiver, done: result.done }));
      } else {
        const lines = [`waived ${result.waiver.item}: ${result.waiver.reason}`];
        if (result.waiver.by === 'agent' && !result.waiver.confirmedBy) lines.push('this is an agent waiver; in copilot it takes effect only after a person confirms it');
        lines.push(doneLine(result.done.status));
        outLine(io, lines.join('\n'));
      }
      return 0;
    }

    if (sub === 'unwaive') {
      const opts = parseArgs(rest, { values: ['root'], allowPositionals: true });
      if (opts._.length !== 1) throw argError('unwaive needs exactly one <itemId>', 'itemId', opts._);
      const root = resolveRoot(cwd, opts.root, undefined);
      const result = await unwaiveItem(root, { item: opts._[0], env, ...(now !== undefined ? { now } : {}) });
      if (json) {
        outLine(io, JSON.stringify({ schema: REVIEW_SCHEMA, ok: true, command: 'review unwaive', status: result.done.status, item: opts._[0], removed: true, done: result.done }));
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
      outLine(io, JSON.stringify({ schema: REVIEW_SCHEMA, ok: false, command, error: errorJson(err) }));
    } else {
      errLine(io, `openfilm review: ${err.code}: ${err.message}`);
    }
    return exit;
  }
}

export default reviewCli;
