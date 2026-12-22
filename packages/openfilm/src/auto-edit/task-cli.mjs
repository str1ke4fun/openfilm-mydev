// @ts-check
/**
 * `openfilm task` CLI handler (SPEC-031 §3.2-3.3, SPEC-032 §5.8).
 *
 * Subcommands: create, status, amend, bind-file, resume, cancel. `review` and `deliver` are delegated to
 * ./review.mjs (`taskReviewCli` / `taskDeliverCli`) through a dynamic import so a build without that module reports
 * a typed `not-available` envelope instead of crashing. JSON output is one `openfilm.cli-result/2` line whose `data`
 * carries the `openfilm.task/1` payload plus `data.familySchema`.
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { AutoEditError, asAutoEditError, cliError, cliResult, findProjectRoot } from './core.mjs';
import { renderHelp } from './command-registry.mjs';
import { TASK_ENVELOPE_SCHEMA, amendTask, bindFileBaseline, cancelTask, createTask, resumeTask, taskStatus } from './tasks.mjs';

export const TASK_CLI_HELP = renderHelp('task');

/** @param {any} io */
function outLine(io, line) {
  const out = io?.out ?? process.stdout;
  if (typeof out === 'function') out(line);
  else out.write(String(line) + '\n');
}

/** @param {any} io */
function errLine(io, line) {
  const err = io?.err ?? process.stderr;
  if (typeof err === 'function') err(line);
  else err.write(String(line) + '\n');
}

function argError(message, where = 'arguments', actual = null) {
  return new AutoEditError('invalid-arguments', message, { where, actual, exitCode: 2 });
}

/**
 * Tiny flag parser: `--name value`, `--name=value`, boolean flags, and positionals.
 * @param {string[]} rest
 * @param {{ values?: string[], flags?: string[], allowPositionals?: boolean }} spec
 */
function parseArgs(rest, { values = [], flags = [], allowPositionals = false } = {}) {
  /** @type {Record<string, any>} */
  const out = { _: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--') { out._.push(...rest.slice(i + 1)); break; }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
      if (flags.includes(name)) {
        if (inline !== undefined) throw argError(`--${name} does not take a value`, `--${name}`, inline);
        out[name] = true;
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

async function readInputFile(cwd, file) {
  if (typeof file !== 'string' || !file.trim()) throw argError('--input <file> is required', '--input');
  const path = resolve(cwd, file);
  let text;
  try { text = await readFile(path, 'utf8'); }
  catch (e) {
    throw new AutoEditError('input-missing', `cannot read task input ${file}: ${/** @type {Error} */ (e).message}`, { where: '--input', actual: file, exitCode: 2 });
  }
  try { return JSON.parse(text); }
  catch (e) {
    throw new AutoEditError('invalid-task-input', `task input ${file} is not valid JSON: ${/** @type {Error} */ (e).message}`, { where: 'input', actual: file, exitCode: 2 });
  }
}

function parseExpectedRev(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value) || Number(value) < 1) {
    throw argError('--expected-rev <n> must be a positive integer', '--expected-rev', value ?? null);
  }
  return Number(value);
}

/**
 * Parse `openfilm task` arguments without reading the project. Exposed for the registry parser smoke test
 * (SPEC-032 §5.8); required values are validated by `taskCli`. `review` and `deliver` are reported as delegated so
 * the caller can route them to `parseTaskReviewArgs` / `parseTaskDeliverArgs`.
 * @param {string[]} argv
 * @returns {{ sub: string, command: string, help: 'top' | 'sub' | false, delegated?: boolean, json: boolean, opts: Record<string, any> }}
 */
export function parseTaskArgs(argv = []) {
  const raw = Array.isArray(argv) ? argv.map(String) : [];
  const json = raw.includes('--json');
  const args = raw.filter((a) => a !== '--json');
  const sub = args[0] ?? '';
  const rest = args.slice(1);
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    return { sub: 'task', command: 'task', help: 'top', json, opts: { _: [] } };
  }
  if (sub === 'review' || sub === 'deliver') {
    return { sub, command: `task ${sub}`, help: false, delegated: true, json, opts: { _: rest } };
  }
  if (rest.includes('--help') || rest.includes('-h')) {
    return { sub, command: `task ${sub}`, help: 'sub', json, opts: { _: [] } };
  }
  /** @type {Record<string, any>} */
  let opts;
  if (sub === 'create') opts = parseArgs(rest, { values: ['input'] });
  else if (sub === 'status') opts = parseArgs(rest, { allowPositionals: true });
  else if (sub === 'resume' || sub === 'cancel') opts = parseArgs(rest, { values: ['expected-rev'], allowPositionals: true });
  else if (sub === 'amend') opts = parseArgs(rest, { values: ['expected-rev', 'input'], allowPositionals: true });
  else if (sub === 'bind-file') opts = parseArgs(rest, { values: ['task', 'requirement', 'expected-rev', 'sha256', 'confirm'] });
  else {
    throw argError(`unknown task subcommand "${sub}"; expected create, status, amend, bind-file, resume, cancel, review or deliver`, 'subcommand', sub);
  }
  return { sub, command: `task ${sub}`, help: false, json, opts };
}

/**
 * Delegate `task review` / `task deliver` to ./review.mjs.
 * @param {'review' | 'deliver'} kind @param {string[]} argvAfter @param {any} io
 */
async function delegate(kind, argvAfter, io) {
  let mod = null;
  try { mod = await import('./review.mjs'); }
  catch (e) {
    const code = /** @type {any} */ (e)?.code;
    if (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'MODULE_NOT_FOUND') throw e;
  }
  const fn = kind === 'review' ? mod?.taskReviewCli : mod?.taskDeliverCli;
  if (typeof fn !== 'function') {
    const which = kind === 'review' ? 'taskReviewCli' : 'taskDeliverCli';
    throw new AutoEditError('not-available', `task ${kind} is not available: ./review.mjs does not export ${which}`, {
      where: `task ${kind}`, exitCode: 1,
    });
  }
  const result = await fn(argvAfter, io);
  if (typeof result === 'number') return result;
  if (result && typeof result.exitCode === 'number') return result.exitCode;
  return 0;
}

/**
 * Run one `openfilm task` invocation.
 * @param {string[]} argv
 * @param {{ cwd?: string, out?: ((line: string) => void) | NodeJS.WritableStream, err?: ((line: string) => void) | NodeJS.WritableStream }} [io]
 * @returns {Promise<number>}
 */
export async function taskCli(argv = [], io = {}) {
  const raw = Array.isArray(argv) ? argv.map(String) : [];
  const json = raw.includes('--json');
  const args = raw.filter((a) => a !== '--json');
  const sub = args[0] ?? '';
  const rest = args.slice(1);
  const command = sub ? `task ${sub}` : 'task';
  const cwd = /** @type {any} */ (io)?.cwd ?? process.cwd();

  try {
    if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
      if (json) {
        outLine(io, JSON.stringify(cliResult({ command: 'task', data: { usage: TASK_CLI_HELP, familySchema: TASK_ENVELOPE_SCHEMA } })));
      } else outLine(io, TASK_CLI_HELP);
      return 0;
    }
    if (sub === 'review' || sub === 'deliver') {
      // Pass the raw arguments through, including --json, so the review module owns its own envelope.
      return await delegate(sub, raw.slice(1), io);
    }
    if (rest.includes('--help') || rest.includes('-h')) {
      outLine(io, TASK_CLI_HELP);
      return 0;
    }

    const root = findProjectRoot(cwd);
    /** @type {any} */
    let data;
    /** @type {string} */
    let human;

    if (sub === 'create') {
      const opts = parseArgs(rest, { values: ['input'] });
      if (opts._.length) throw argError(`unexpected argument ${opts._[0]}`, opts._[0]);
      const input = await readInputFile(cwd, opts.input);
      const result = await createTask(root, input, { now: Date.now(), host: null });
      data = result;
      human = `task ${result.taskId} created at rev ${result.taskRev} (${result.progress.phase})`;
    } else if (sub === 'status') {
      const opts = parseArgs(rest, { allowPositionals: true });
      if (opts._.length !== 1) throw argError('status needs exactly one <taskId>', 'taskId', opts._);
      const result = await taskStatus(root, opts._[0]);
      data = result;
      const lines = [`task ${result.taskId} rev ${result.taskRev} phase ${result.phase}`];
      if (result.nextActions.length) lines.push(`next: ${result.nextActions.join(', ')}`);
      if (result.pendingOperations.length) lines.push(`pending operations: ${result.pendingOperations.map((p) => `${p.opId} (${p.filmState})`).join(', ')}`);
      if (result.lastValidReview) lines.push(`last valid review: ${result.lastValidReview.reviewId} (${result.lastValidReview.decision ?? result.lastValidReview.status ?? 'recorded'})`);
      human = lines.join('\n');
    } else if (sub === 'amend') {
      const opts = parseArgs(rest, { values: ['expected-rev', 'input'], allowPositionals: true });
      if (opts._.length !== 1) throw argError('amend needs exactly one <taskId>', 'taskId', opts._);
      const expectedRev = parseExpectedRev(opts['expected-rev']);
      const input = await readInputFile(cwd, opts.input);
      const result = await amendTask(root, opts._[0], { expectedRev, input, now: Date.now() });
      data = result;
      human = `task ${result.taskId} amended to rev ${result.taskRev}`;
      if (Array.isArray(result.warnings) && result.warnings.length) human += ` (warnings: ${result.warnings.join(', ')})`;
    } else if (sub === 'bind-file') {
      const opts = parseArgs(rest, { values: ['task', 'requirement', 'expected-rev', 'sha256', 'confirm'] });
      if (typeof opts.task !== 'string' || !opts.task.trim()) throw argError('bind-file requires --task <taskId>', '--task');
      if (typeof opts.requirement !== 'string' || !opts.requirement.trim()) throw argError('bind-file requires --requirement <reqId>', '--requirement');
      const expectedRev = parseExpectedRev(opts['expected-rev']);
      const result = await bindFileBaseline(root, {
        taskId: opts.task.trim(), requirementId: opts.requirement.trim(), expectedRev,
        sha256: opts.sha256 ?? null, confirm: opts.confirm ?? null,
        actor: /** @type {any} */ (io)?.env?.OPENFILM_ACTOR ?? null, now: Date.now(),
      });
      data = result;
      human = `task ${result.taskId} requirement ${result.requirementId} bound to ${result.sha256} at rev ${result.taskRev}${result.replayed ? ' (replayed)' : ''}`;
    } else if (sub === 'resume') {
      const opts = parseArgs(rest, { values: ['expected-rev'], allowPositionals: true });
      if (opts._.length !== 1) throw argError('resume needs exactly one <taskId>', 'taskId', opts._);
      const expectedRev = opts['expected-rev'] !== undefined ? parseExpectedRev(opts['expected-rev']) : null;
      const result = await resumeTask(root, opts._[0], { now: Date.now(), expectedRev });
      data = result;
      human = `task ${result.taskId} resumed at phase ${result.phase} (seq ${result.resumedPoint.seq})`;
      if (result.pendingOperations.length) human += `\npending operations: ${result.pendingOperations.map((p) => p.opId).join(', ')}`;
    } else if (sub === 'cancel') {
      const opts = parseArgs(rest, { values: ['expected-rev'], allowPositionals: true });
      if (opts._.length !== 1) throw argError('cancel needs exactly one <taskId>', 'taskId', opts._);
      const expectedRev = opts['expected-rev'] !== undefined ? parseExpectedRev(opts['expected-rev']) : null;
      const result = await cancelTask(root, opts._[0], { now: Date.now(), expectedRev });
      data = result;
      human = result.cancelled
        ? `task ${result.taskId} cancelled`
        : `task ${result.taskId} not cancelled: ${result.reason} (${result.pendingOperations.map((p) => p.opId).join(', ')}); reconcile the in-flight operations first`;
    } else {
      throw argError(`unknown task subcommand "${sub}"; expected create, status, amend, bind-file, resume, cancel, review or deliver`, 'subcommand', sub);
    }

    const nextActions = Array.isArray(data?.nextActions) ? data.nextActions : [];
    const warnings = Array.isArray(data?.warnings) ? data.warnings : [];
    if (json) {
      const status = data?.status === 'partial' ? 'partial' : 'ok';
      outLine(io, JSON.stringify(cliResult({
        command, status, data: { ...data, familySchema: TASK_ENVELOPE_SCHEMA }, warnings, nextActions,
      })));
    } else {
      outLine(io, human);
    }
    return 0;
  } catch (e) {
    const err = asAutoEditError(e);
    if (json) {
      outLine(io, JSON.stringify(cliError({ command, error: err })));
    } else {
      errLine(io, `openfilm task: ${err.code}: ${err.message}`);
      if (err.code === 'needs-confirm' && /** @type {any} */ (err)?.data?.confirm) {
        const conf = /** @type {any} */ (err).data.confirm;
        errLine(io, `confirm token: ${conf.token}`);
      }
    }
    return typeof err.exitCode === 'number' ? err.exitCode : 1;
  }
}

export default taskCli;
