// @ts-check
/**
 * `openfilm edit` CLI handler (SPEC-024): apply, the subcommand wrappers (move / trim / split / remove / speed /
 * volume / track / stash / unstash / detach), managed add, log, diff, gate, undo, plus the `look` passthrough.
 *
 * Exit status: 0 done; 1 rejected (film-invalid, op-invalid, locked-track, host-unavailable, reconcile-required);
 * 2 usage (bad arguments, bad JSON, missing --base-hash, opid-reused, op-not-found); 3 baseline conflict
 * (base-stale, clip-gone, guard-failed, busy); 4 needs a person or the plan layer (preserve-hit, needs-confirm,
 * over-budget, undo-blocked). JSON envelopes use schema `openfilm.edit/1`; success data fields are mirrored at the
 * top level of the envelope and error data fields are merged into both `error` and the top level.
 */
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs as nodeParseArgs } from 'node:util';
import {
  AutoEditError, asAutoEditError, errorEnvelope, envelope, filmHashOf, filmRevOf, findProjectRoot,
  normalizeOpsInput, normalizeTaskFlags, requireHash,
} from './core.mjs';
import { generateOpId } from './trials.mjs';
import { createHostClient } from './host-client.mjs';
import { EDIT_CLI_SCHEMA, runOpsWrite, runUndo, readFilmState, applyOpsChecked, opsHashOf, confirmToken } from '../../plugins/edit/apply.mjs';
import { classifyChanges, formatDiff, preserveHitsFor, readPreserve } from '../../plugins/edit/diff.mjs';
import { checkLockedTracks, resolveHost } from '../../plugins/edit/gate.mjs';
import { runGuard } from './guard.mjs';
import {
  translateMove, translateRipple, translateTrim, translateSplit, translateRemove, translateSpeed,
  translateVolume, translateTrack, translateStash, translateUnstash, translateDetach,
} from '../../plugins/edit/commands.mjs';
import { readEditLog, formatLog, eventView } from '../../plugins/edit/log.mjs';
import { planAdd, addedLines } from '../../plugins/edit/add.mjs';

export { EDIT_CLI_SCHEMA };

export const EDIT_CLI_HELP = `openfilm edit <command> [options] [--json]

  look [what] [t | a-b]                the same look as \`openfilm look\`
  add <file...>                        put project files in the film (same output as before)
  apply <ops.json|-> [--base-hash sha256:<64hex>] [--base-rev <16hex>] [--op-id <id>]
        [--rebase] [--dry-run] [--confirm <token>] [--note <text>] [--task <id>] [--json]
  move <id> --at <s> [--track n] [--ripple]
  trim <id> [--start s] [--end s]
  split <id> --at <s> [--rest-id <id>]
  remove <id...>
  speed <id> <x>
  volume <id> (<x> | --db <n>)
  track <n> --lock|--hide|--mute [--off]
  stash <id> | unstash <id> | detach <id>
  log [opId] | diff <ops.json|-> | gate <ops.json|-> | undo <opId> [--base-hash sha256:<64hex>] [--op-id <id>]

  Write commands accept --base-hash, --base-rev, --op-id, --confirm, --note, --task, --candidate-id and
  --dry-run (--task-id is a deprecated alias of --task). Exit status: 0 done, 1 rejected, 2 usage, 3 film changed or guard failed (re-read and retry),
  4 needs a person or the plan layer (preserve-hit, needs-confirm, over-budget, undo-blocked).`;

const LOOK_HELP = `openfilm edit look [what] [t | a-b]

  The same look as \`openfilm look\`: draws the film (or one frame, or a range), checks it while drawing and
  prints what is wrong before the path of the picture.`;

const USAGE_CODE = 'usage';

/** @param {any} io */
function outLine(io, line) {
  const out = io?.out ?? process.stdout;
  if (typeof out === 'function') out(String(line));
  else out.write(String(line) + '\n');
}

/** @param {any} io */
function errLine(io, line) {
  const err = io?.err ?? process.stderr;
  if (typeof err === 'function') err(String(line));
  else err.write(String(line) + '\n');
}

function usage(message, where = 'arguments', actual = undefined) {
  return new AutoEditError(USAGE_CODE, message, {
    exitCode: 2, where, ...(actual !== undefined ? { actual } : {}), data: { code: USAGE_CODE },
  });
}

/**
 * Flag parser: `--name value`, `--name=value`, boolean flags and positionals; `--` ends options; `-` is a
 * positional (stdin). Unknown options are usage errors (exit 2).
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
        if (inline !== undefined) throw usage(`--${name} does not take a value`, `--${name}`, inline);
        out[name] = true;
        continue;
      }
      if (!values.includes(name)) throw usage(`unknown option --${name}`, `--${name}`);
      let value = inline;
      if (value === undefined) {
        if (i + 1 >= rest.length || rest[i + 1].startsWith('--')) throw usage(`--${name} needs a value`, `--${name}`);
        value = rest[++i];
      }
      out[name] = value;
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') throw usage(`unknown option ${arg}`, arg);
    out._.push(arg);
    if (!allowPositionals) throw usage(`unexpected argument ${arg}`, arg);
  }
  return out;
}

/** Read stdin as text from `io.stdin` (string or stream) or the process stream. @param {any} io */
async function readStdin(io) {
  if (typeof io?.stdin === 'string') return io.stdin;
  const stream = io?.stdin ?? process.stdin;
  if (stream && typeof stream[Symbol.asyncIterator] === 'function') {
    /** @type {string} */
    let text = '';
    for await (const chunk of stream) text += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return text;
  }
  return '';
}

/** Load an ops input `{opId, baseHash, ops, expect, note, ...}` from a file or `-`. @param {any} io @param {string} cwd */
async function loadJsonInput(io, cwd, file, what) {
  if (typeof file !== 'string' || !file) throw usage(`${what} needs an input file, or - for stdin`, 'input');
  /** @type {string} */
  let text;
  if (file === '-') text = await readStdin(io);
  else {
    try { text = await readFile(resolve(cwd, file), 'utf8'); }
    catch (e) {
      throw new AutoEditError(USAGE_CODE, `cannot read ${file}: ${/** @type {Error} */ (e).message}`, {
        exitCode: 2, where: 'input', actual: file, data: { code: USAGE_CODE, reason: 'input-missing' },
      });
    }
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new AutoEditError('invalid-json', `${what} input is not valid JSON: ${/** @type {Error} */ (e).message}`, {
      exitCode: 2, where: 'input', data: { code: 'invalid-json', where: 'input', reason: 'syntax' },
    });
  }
}

/** Build the success envelope with the data fields mirrored at the top level. */
function successEnvelope(command, data) {
  const warnings = Array.isArray(data?.warnings) ? data.warnings : [];
  const status = typeof data?.status === 'string' ? data.status : 'ok';
  const base = envelope({ schema: EDIT_CLI_SCHEMA, command, status, data, warnings, nextActions: [] });
  return { ...data, ...base };
}

/** Build the error envelope with error.data merged into `error` and the top level. */
function failureEnvelope(command, err) {
  const errData = err.data && typeof err.data === 'object' && !Array.isArray(err.data) ? err.data : null;
  const base = errorEnvelope({ schema: EDIT_CLI_SCHEMA, command, error: err, data: errData });
  const mergedError = { ...base.error, ...(errData ?? {}), code: base.error.code };
  return { ...(errData ?? {}), ...base, error: mergedError };
}

function hintsFor(err) {
  if (err.code === 'needs-confirm' && err.data?.confirm?.token) return [`rerun with --confirm ${err.data.confirm.token}`];
  if (err.code === 'base-stale') return ['re-read film.html and retry with the new --base-hash'];
  if (err.code === 'guard-failed') return ['re-read the clips named in failed[] and update expect guards'];
  if (err.code === 'preserve-hit') return ['change the edit or update the approved plan preserve list'];
  if (err.code === 'busy' || err.code === 'film-locked') return ['another write holds the film lock; retry shortly'];
  if (err.code === 'undo-blocked') return ['resolve the conflicting fields listed in blocked[] before undoing'];
  if (err.code === 'host-unavailable') {
    const actions = Array.isArray(err.data?.nextActions) ? err.data.nextActions.map(String) : [];
    return [
      'start OpenFilm Studio and open this project, then retry with the same --op-id',
      ...(actions.length ? [`next: ${actions.join(', ')}`] : []),
    ];
  }
  if (err.code === 'host-auth-failed') return ['check this CLI identity in Studio or set OPENFILM_AGENT, then rerun auto-edit doctor'];
  if (err.code === 'host-project-mismatch' || err.code === 'project-not-found') return ['open this local project in Studio and retry'];
  if (err.code === 'authorization-required') return ['request approval in Studio or run this as the person connection; check delegation'];
  if (err.code === 'host-error') return ['Studio failed the request; rerun auto-edit doctor and retry with the same --op-id'];
  if (err.code === 'host-request-required') return ['send the complete write request through Studio'];
  if (err.code === 'over-budget') return ['wait for the autopilot budget to reset or lower the change scope'];
  if (err.code === 'plan-invalid') return ['re-read the approved plan and fix its preserve list before retrying'];
  return [];
}

function nowOf(io) {
  if (typeof io?.now === 'function') return io.now();
  if (typeof io?.now === 'number') return io.now;
  return undefined;
}

function humanDryRun(data) {
  /** @type {string[]} */
  const lines = [];
  const d = formatDiff(data.diff, data.changed);
  if (d) lines.push(d);
  if (data.preserveHits?.length) lines.push(`preserve: ${data.preserveHits.map((/** @type {any} */ h) => `${h.clipId} (${h.reason})`).join(', ')}`);
  if (data.destructive?.length) lines.push(`destructive: ${data.destructive.map((/** @type {any} */ x) => `${x.id} (${x.kind})`).join(', ')}`);
  if (data.confirm?.required) lines.push(`confirm: ${data.confirm.token}`);
  if (!lines.length) lines.push('no changes');
  lines.push(`film rev ${data.filmRev}`);
  return lines.join('\n');
}

function humanWrite(data) {
  const parts = [`film.html  rev ${data.filmRev}`];
  if (data.rebased) parts.push('rebased');
  if (data.replayed) parts.push('replayed');
  parts.push(`op ${data.opId}`);
  return parts.join('  ');
}

/** Shared options for every writing subcommand. */
const COMMON_VALUES = ['base-hash', 'base-rev', 'op-id', 'confirm', 'note', 'task', 'task-id', 'candidate-id'];
const COMMON_FLAGS = ['dry-run'];

/**
 * Resolve the common write options for one subcommand.
 * @param {Record<string, any>} opts
 */
function commonWrite(opts) {
  if (opts['base-rev'] !== undefined && opts['base-hash'] === undefined) {
    /* a subcommand does not need a base; rev-only CAS is only meaningful for `edit apply` */
    throw usage('--base-rev needs --base-hash on this command; use `edit apply --base-rev` for rev-only CAS', '--base-rev');
  }
  return {
    requestedBaseHash: opts['base-hash'] ?? null,
    requestedBaseRev: opts['base-rev'] ?? null,
    opId: opts['op-id'],
    confirm: opts.confirm ?? null,
    note: opts.note ?? null,
    taskId: normalizeTaskFlags(opts),
    candidateId: opts['candidate-id'] ?? null,
    dryRun: opts['dry-run'] === true,
  };
}

/** Map a plain Error from `planAdd` to the CLI's typed error (exit 1; no files named -> usage exit 2). */
function mapAddError(error) {
  if (error instanceof AutoEditError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (/^Name the files to add/.test(message)) {
    return new AutoEditError(USAGE_CODE, message, { exitCode: 2, where: 'files', data: { code: USAGE_CODE } });
  }
  const locked = /^Track (\d+) is locked/.exec(message);
  if (locked) {
    return new AutoEditError('locked-track', `Track ${locked[1]} is locked`, {
      exitCode: 1, where: 'tracks', data: { code: 'locked-track', track: Number(locked[1]), trackIndex: Number(locked[1]) - 1 },
    });
  }
  return new AutoEditError('add-invalid', message, { exitCode: 1, where: 'files', data: { code: 'add-invalid' } });
}

/** Flatten a host-client success envelope into the CLI data object while keeping the host metadata. */
function unwrapHostResult(result) {
  if (!result || typeof result !== 'object') return result;
  const inner = result.data && typeof result.data === 'object' && !Array.isArray(result.data) ? result.data : null;
  if (!inner) return result;
  return {
    ...result,
    ...inner,
    ...(inner.warnings === undefined && Array.isArray(result.warnings) ? { warnings: result.warnings } : {}),
    data: inner,
  };
}

/** Complete business request body for `auto-edit/edit/apply`. */
function applyRequestBody({
  action, opId, ops, baseHash = null, baseRev = null, rebase = false, expect: expectGuards = {},
  confirm = null, note = null, taskId = null, candidateId = null,
}) {
  /** @type {Record<string, any>} */
  const body = { action, opId, ops, dryRun: false };
  if (baseHash !== null && baseHash !== undefined && baseHash !== '') body.baseHash = baseHash;
  if (baseRev !== null && baseRev !== undefined && baseRev !== '') body.baseRev = baseRev;
  if (rebase) body.rebase = true;
  if (expectGuards && typeof expectGuards === 'object' && Object.keys(expectGuards).length) body.expect = expectGuards;
  if (confirm !== null && confirm !== undefined) body.confirm = confirm;
  if (note !== null && note !== undefined) body.note = note;
  if (taskId !== null && taskId !== undefined) body.taskId = taskId;
  if (candidateId !== null && candidateId !== undefined) body.candidateId = candidateId;
  return body;
}

const LOOK_OPTIONS = {
  count: { type: 'string' }, full: { type: 'boolean' }, out: { type: 'string', short: 'o' }, '4k': { type: 'boolean' },
  scale: { type: 'string' }, blur: { type: 'boolean' }, samples: { type: 'string' }, shutter: { type: 'string' },
  alpha: { type: 'boolean' }, subtitles: { type: 'boolean' }, fps: { type: 'string' }, workers: { type: 'string' },
  loudness: { type: 'string' }, json: { type: 'boolean' }, write: { type: 'boolean' }, check: { type: 'boolean' },
  shots: { type: 'boolean' }, audio: { type: 'boolean' }, quality: { type: 'boolean' }, capability: { type: 'string' },
  inputs: { type: 'string' }, seconds: { type: 'string' }, refs: { type: 'string' }, ratio: { type: 'string' },
  language: { type: 'string' }, chars: { type: 'string' }, 'max-cost': { type: 'string' }, privacy: { type: 'string' },
  via: { type: 'string' }, model: { type: 'string' }, help: { type: 'boolean', short: 'h' },
};
const LOOK_RANGES = /** @type {Record<string, [number, number, boolean]>} */ ({
  count: [1, 200, true], fps: [1, 240, false], scale: [0.1, 8, false], samples: [1, 64, true], shutter: [0, 1, false],
  workers: [1, 64, true], loudness: [-70, -5, false],
});

/**
 * `openfilm edit look …`: the same look as `openfilm look`, with its flags parsed the way bin/openfilm.mjs does.
 * @param {string[]} rest @param {any} io @param {boolean} json
 */
async function runLook(rest, io, json) {
  if (typeof io?.look !== 'function') {
    /* the real CLI: spawn `openfilm look`, so `openfilm edit look …` is byte-for-byte `openfilm look …` */
    const bin = fileURLToPath(new URL('../../bin/openfilm.mjs', import.meta.url));
    const argv = ['look', ...rest, ...(json && !rest.includes('--json') ? ['--json'] : [])];
    const child = spawnSync(process.execPath, [bin, ...argv], {
      cwd: /** @type {any} */ (io)?.cwd ?? process.cwd(),
      env: { ...process.env, ...((/** @type {any} */ (io))?.env ?? {}) },
      encoding: 'utf8',
      windowsHide: true,
    });
    const emit = (/** @type {string} */ text, /** @type {(line: string) => void} */ sink) => {
      if (!text) return;
      const trimmed = text.replace(/\r?\n$/, '');
      if (trimmed) for (const line of trimmed.split(/\r?\n/)) sink(line);
    };
    emit(child.stdout ?? '', (line) => outLine(io, line));
    emit(child.stderr ?? '', (line) => errLine(io, line));
    if (typeof child.status === 'number') return child.status;
    return 1;
  }
  if (rest.includes('--help') || rest.includes('-h')) { outLine(io, LOOK_HELP); return 0; }
  let parsed;
  try {
    parsed = nodeParseArgs({ args: rest, allowPositionals: true, options: LOOK_OPTIONS });
  } catch (e) {
    errLine(io, `openfilm look: ${String(/** @type {Error} */ (e).message).replace(/\. To specify a positional argument.*$/s, '')}`);
    return 2;
  }
  const { values: o, positionals } = parsed;
  const num = (/** @type {any} */ v) => (v == null ? undefined : Number(v));
  const opts = {
    ...o, json,
    loudness: num(o.loudness), count: num(o.count), scale: num(o.scale), samples: num(o.samples),
    shutter: num(o.shutter), fps: num(o.fps), workers: num(o.workers),
  };
  for (const [name, [lo, hi, whole]] of Object.entries(LOOK_RANGES)) {
    const v = opts[name];
    if (v === undefined || (Number.isFinite(v) && v >= lo && v <= hi && (!whole || Number.isInteger(v)))) continue;
    errLine(io, `openfilm look: --${name} is ${whole ? 'a whole number' : 'a number'} from ${lo} to ${hi}, not ${o[name]}`);
    return 2;
  }
  try {
    const fn = typeof io?.look === 'function' ? io.look : (await import('../../src/look.mjs')).look;
    const result = await fn(positionals, opts);
    for (const line of result?.lines ?? []) outLine(io, line);
    if (result?.ok === false) return result.usage ? 2 : 1;
    return 0;
  } catch (e) {
    errLine(io, `openfilm look: ${e instanceof Error ? e.message : String(e)}`);
    try {
      const { UsageError } = await import('../../src/shared.mjs');
      return e instanceof UsageError ? 2 : 1;
    } catch { return 1; }
  }
}

/**
 * Run one `openfilm edit` invocation.
 * @param {string[]} argv
 * @param {{
 *   cwd?: string, out?: ((line: string) => void) | NodeJS.WritableStream, err?: ((line: string) => void) | NodeJS.WritableStream,
 *   env?: Record<string, string | undefined>, authorize?: (req: any) => any, host?: any, actor?: { kind: string, id: string },
 *   hostClient?: any, home?: string, fetchImpl?: Function, requestTimeoutMs?: number, discoveryTimeoutMs?: number,
 *   retries?: number, pidAlive?: (pid: number) => boolean,
 *   stdin?: string | NodeJS.ReadableStream, look?: (args: string[], opts: any) => Promise<any>, now?: number | (() => number),
 *   facts?: (file: string) => Promise<{ duration: number } | null>,
 * }} [io]
 * @returns {Promise<number>}
 */
export async function editCli(argv = [], io = {}) {
  const raw = Array.isArray(argv) ? argv.map(String) : [];
  const json = raw.includes('--json');
  const args = raw.filter((a) => a !== '--json');
  const sub = args[0] ?? '';
  const rest = args.slice(1);
  const command = sub ? `edit ${sub}` : 'edit';
  const cwd = /** @type {any} */ (io)?.cwd ?? process.cwd();

  if (sub === 'look') return runLook(rest, io, json);

  try {
    if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
      if (json) outLine(io, JSON.stringify(envelope({ schema: EDIT_CLI_SCHEMA, command: 'edit', data: { usage: EDIT_CLI_HELP } })));
      else outLine(io, EDIT_CLI_HELP);
      return 0;
    }
    if (rest.includes('--help') || rest.includes('-h')) {
      if (json) outLine(io, JSON.stringify(envelope({ schema: EDIT_CLI_SCHEMA, command, data: { usage: EDIT_CLI_HELP } })));
      else outLine(io, EDIT_CLI_HELP);
      return 0;
    }

    const root = findProjectRoot(cwd);
    /** Controlled writes go through Studio when no legacy injected host is present. */
    let clientPromise = null;
    const usesHostClient = () => Boolean(io?.hostClient) || !resolveHost(io);
    const hostClient = async () => {
      if (io?.hostClient) {
        const client = typeof io.hostClient === 'function' ? await io.hostClient() : io.hostClient;
        if (!client || typeof client.request !== 'function') throw usage('hostClient must provide request(route, body)', 'hostClient');
        return client;
      }
      if (!clientPromise) {
        clientPromise = createHostClient({
          projectRoot: root, cwd,
          ...(io?.env !== undefined ? { env: io.env } : {}),
          ...(typeof io?.home === 'string' ? { home: io.home } : {}),
          ...(typeof io?.fetchImpl === 'function' ? { fetchImpl: io.fetchImpl } : {}),
          ...(typeof io?.requestTimeoutMs === 'number' ? { timeoutMs: io.requestTimeoutMs } : {}),
          ...(typeof io?.discoveryTimeoutMs === 'number' ? { discoveryTimeoutMs: io.discoveryTimeoutMs } : {}),
          ...(Number.isInteger(io?.retries) ? { retries: io.retries } : {}),
          ...(typeof io?.pidAlive === 'function' ? { pidAlive: io.pidAlive } : {}),
        });
      }
      return clientPromise;
    };
    /** @type {any} */
    let data;
    /** @type {string} */
    let human = '';
    const now = nowOf(io);

    if (sub === 'apply') {
      const opts = parseArgs(rest, {
        values: [...COMMON_VALUES], flags: ['rebase', 'dry-run', 'json'], allowPositionals: true,
      });
      if (opts._.length !== 1) throw usage('apply needs exactly one <ops.json|-> argument', 'input', opts._);
      const input = await loadJsonInput(io, cwd, opts._[0], 'apply');
      const ops = normalizeOpsInput(input, { what: 'apply' });
      const inputObj = Array.isArray(input) ? {} : input;
      const baseHash = opts['base-hash'] ?? inputObj.baseHash ?? null;
      const baseRev = opts['base-rev'] ?? inputObj.baseRev ?? null;
      const opId = opts['op-id'] ?? inputObj.opId ?? generateOpId(now ?? Date.now());
      const note = opts.note ?? inputObj.note ?? null;
      const taskId = normalizeTaskFlags(opts) ?? inputObj.taskId ?? null;
      const candidateId = opts['candidate-id'] ?? inputObj.candidateId ?? null;
      const expect = inputObj.expect ?? {};
      const dryRun = opts['dry-run'] === true;
      if (!dryRun && usesHostClient()) {
        const client = await hostClient();
        const result = await client.request('auto-edit/edit/apply', applyRequestBody({
          action: 'edit.apply', opId, ops, baseHash, baseRev, rebase: opts.rebase === true,
          expect, confirm: opts.confirm ?? null, note, taskId, candidateId,
        }));
        data = unwrapHostResult(result);
      } else {
        data = await runOpsWrite(root, {
          io, command, action: 'edit.apply', opId, ops,
          requestedBaseHash: baseHash, requestedBaseRev: baseRev, rebase: opts.rebase === true,
          expect, dryRun, confirm: opts.confirm ?? null,
          note, taskId, candidateId, now,
        });
      }
      human = data.dryRun ? humanDryRun(data) : humanWrite(data);
    } else if (sub === 'diff' || sub === 'gate') {
      const opts = parseArgs(rest, {
        values: ['base-hash', 'base-rev', 'task', 'task-id', 'candidate-id'], flags: ['json'], allowPositionals: true,
      });
      if (opts._.length !== 1) throw usage(`${sub} needs exactly one <ops.json|-> argument`, 'input', opts._);
      const input = await loadJsonInput(io, cwd, opts._[0], sub);
      const ops = normalizeOpsInput(input, { what: sub });
      const inputObj = Array.isArray(input) ? {} : input;
      const taskId = normalizeTaskFlags(opts) ?? inputObj.taskId ?? null;
      if (sub === 'diff') {
        data = await runOpsWrite(root, {
          io, command, action: 'edit.diff', opId: generateOpId(now ?? Date.now()), ops,
          requestedBaseHash: opts['base-hash'] ?? inputObj.baseHash ?? null,
          requestedBaseRev: opts['base-rev'] ?? inputObj.baseRev ?? null,
          rebase: false, expect: inputObj.expect ?? {}, dryRun: true, confirm: null, note: null,
          taskId, candidateId: opts['candidate-id'] ?? inputObj.candidateId ?? null, now,
        });
        human = humanDryRun(data);
      } else {
        /* read-only gate report: never throws for stale / preserve / locked / destructive */
        const loaded = await readFilmState(root);
        const after = applyOpsChecked(loaded.value, ops);
        const cls = classifyChanges(loaded.value, after, ops);
        const preserveInfo = await readPreserve(root, { env: io?.env ?? process.env });
        const guard = await runGuard({
          root, before: loaded.value, after, ops, classes: cls.classes, env: io?.env ?? process.env,
          throwOnHit: false, taskId, candidateId: opts['candidate-id'] ?? inputObj.candidateId ?? null,
        });
        const preserveHits = guard.hits;
        const violations = guard.lockedViolations;
        const baseHashFlag = opts['base-hash'] ?? inputObj.baseHash ?? null;
        const baseRevFlag = opts['base-rev'] ?? inputObj.baseRev ?? null;
        /** @type {any} */
        const base = { baseHash: null, baseRev: null, filmHash: loaded.hash, filmRev: loaded.rev, match: null, stale: false };
        if (baseHashFlag != null) {
          const h = requireHash(baseHashFlag, 'baseHash');
          base.baseHash = h;
          base.baseRev = filmRevOf(h);
          base.match = h === loaded.hash;
          base.stale = !base.match;
        } else if (baseRevFlag != null) {
          const want = String(baseRevFlag).trim().toLowerCase();
          base.baseRev = want;
          base.match = [loaded.rev, loaded.hash, loaded.hash.slice(7)].includes(want);
          base.stale = !base.match;
        }
        const opsHash = opsHashOf(ops);
        const token = cls.destructive.length ? confirmToken(loaded.hash, ops) : null;
        /** Read-only host report: never prompts, never writes, never leaks the key. */
        let hostInfo = { available: Boolean(resolveHost(io)) };
        if (usesHostClient()) {
          try {
            const client = await hostClient();
            hostInfo = typeof client.report === 'function'
              ? await client.report()
              : { available: Boolean(client.host) };
          } catch (e) {
            hostInfo = { available: false, error: { code: 'host-unavailable', message: e instanceof Error ? e.message : String(e) } };
          }
        }
        data = {
          ok: true, version: 1, base, opsHash, filmHash: loaded.hash, filmRev: loaded.rev, rev: loaded.rev,
          diff: cls.diff, changed: cls.changed,
          preserve: { status: preserveInfo.status, hits: preserveHits },
          preserveHits,
          hits: guard.hits,
          affectedRanges: guard.affectedRanges,
          checked: guard.checked,
          locked: { ok: violations.length === 0, violations },
          destructive: cls.destructive,
          confirm: token ? { required: true, token, baseHash: loaded.hash, opsHash, reasons: cls.destructive } : null,
          host: hostInfo,
          warnings: [...(preserveInfo.warnings ?? [])],
        };
        const lines = [];
        const d = formatDiff(data.diff, data.changed);
        if (d) lines.push(d);
        if (preserveHits.length) lines.push(`preserve: ${preserveHits.map((/** @type {any} */ h) => `${h.clipId} (${h.reason})`).join(', ')}`);
        for (const v of violations) lines.push(`locked: ${v.message} (${v.clipId ?? v.reason})`);
        if (base.stale) lines.push(`base-stale: film is now rev ${base.filmRev}${base.baseHash ? ` (given ${String(base.baseHash).slice(0, 23)}…)` : ''}`);
        if (token) lines.push(`confirm: ${token}`);
        lines.push(`gate: ${!base.stale && !preserveHits.length && !violations.length ? 'ok' : 'blocked'}`);
        human = lines.join('\n');
      }
    } else if (sub === 'undo') {
      const opts = parseArgs(rest, {
        values: ['base-hash', 'op-id', 'confirm', 'note'], flags: ['json'], allowPositionals: true,
      });
      if (opts._.length !== 1) throw usage('undo needs exactly one <opId> argument', 'opId', opts._);
      if (usesHostClient()) {
        const client = await hostClient();
        /** @type {Record<string, any>} */
        const body = { action: 'edit.undo', undoOf: opts._[0] };
        if (opts['op-id'] !== undefined) body.newOpId = opts['op-id'];
        if (opts['base-hash'] !== undefined) body.baseHash = opts['base-hash'];
        if (opts.confirm !== undefined) body.confirm = opts.confirm;
        if (opts.note !== undefined) body.note = opts.note;
        data = unwrapHostResult(await client.request('auto-edit/edit/undo', body));
      } else {
        data = await runUndo(root, {
          io, command, targetOpId: opts._[0], newOpId: opts['op-id'] ?? null,
          requestedBaseHash: opts['base-hash'] ?? null, confirm: opts.confirm ?? null, note: opts.note ?? null, now,
        });
      }
      human = humanWrite(data);
    } else if (sub === 'log') {
      const opts = parseArgs(rest, { flags: ['json'], allowPositionals: true });
      if (opts._.length > 1) throw usage('log takes at most one <opId>', 'opId', opts._);
      const log = await readEditLog(root);
      if (opts._.length === 1) {
        const found = log.events.find((/** @type {any} */ e) => e?.opId === opts._[0]);
        if (!found) {
          throw new AutoEditError('op-not-found', `no operation ${opts._[0]} in the ledger`, {
            exitCode: 2, where: 'opId', actual: opts._[0], data: { code: 'op-not-found', opId: opts._[0] },
          });
        }
        data = { ok: true, version: 1, count: 1, events: [eventView(found)] };
        human = formatLog([found]);
      } else {
        const events = log.events.map((/** @type {any} */ e) => eventView(e));
        data = { ok: true, version: 1, count: events.length, events };
        human = formatLog(log.events);
      }
    } else if (sub === 'add') {
      const opts = parseArgs(rest, { values: COMMON_VALUES, flags: [...COMMON_FLAGS, 'json'], allowPositionals: true });
      const opts2 = commonWrite(opts);
      if (!opts._.length) throw usage('Name the files to add.', 'files');
      const files = opts._.map(String);
      /** @type {any} */
      let plan;
      try { plan = await planAdd(root, files, { cwd, facts: io?.facts }); }
      catch (e) { throw mapAddError(e); }
      const hash = filmHashOf(plan.current.text);
      const loaded = { text: plan.current.text, value: plan.beforeValue, hash, rev: filmRevOf(hash) };
      const opId = opts2.opId ?? generateOpId(now ?? Date.now());
      if (!opts2.dryRun && usesHostClient()) {
        const client = await hostClient();
        const result = await client.request('auto-edit/edit/apply', applyRequestBody({
          action: 'edit.add', opId, ops: plan.ops, baseHash: opts2.requestedBaseHash ?? hash,
          confirm: opts2.confirm, note: opts2.note, taskId: opts2.taskId, candidateId: opts2.candidateId,
        }));
        data = unwrapHostResult(result);
      } else {
        data = await runOpsWrite(root, {
          io, command, action: 'edit.add', opId, ops: plan.ops,
          requestedBaseHash: opts2.requestedBaseHash, requestedBaseRev: null, rebase: false, expect: {},
          dryRun: opts2.dryRun, confirm: opts2.confirm, note: opts2.note, taskId: opts2.taskId, candidateId: opts2.candidateId,
          loaded, baseRequired: false, now,
        });
      }
      const lines = addedLines(plan.added);
      data = { ...data, added: plan.added, lines };
      human = opts2.dryRun ? [humanDryRun(data), ...lines].join('\n') : lines.join('\n');
    } else {
      /* subcommand wrappers: translate flags into applyOps ops on the current film */
      const write = async (/** @type {Record<string, any>} */ opts, /** @type {(value: any) => any[]} */ translate, /** @type {{ human?: (d: any) => string }} */ how = {}) => {
        const opts2 = commonWrite(opts);
        const dryRun = opts2.dryRun;
        const loaded = await readFilmState(root);
        const ops = translate(loaded.value);
        const opId = opts2.opId ?? generateOpId(now ?? Date.now());
        if (!dryRun && usesHostClient()) {
          const client = await hostClient();
          const result = await client.request('auto-edit/edit/apply', applyRequestBody({
            action: `edit.${sub}`, opId, ops, baseHash: opts2.requestedBaseHash ?? loaded.hash,
            confirm: opts2.confirm, note: opts2.note, taskId: opts2.taskId, candidateId: opts2.candidateId,
          }));
          data = unwrapHostResult(result);
        } else {
          data = await runOpsWrite(root, {
            io, command, action: `edit.${sub}`, opId, ops,
            requestedBaseHash: opts2.requestedBaseHash, requestedBaseRev: null, rebase: false, expect: {},
            dryRun, confirm: opts2.confirm, note: opts2.note, taskId: opts2.taskId, candidateId: opts2.candidateId,
            loaded, baseRequired: false, now,
          });
        }
        data = { ...data, translated: ops };
        human = dryRun ? humanDryRun(data) : (how.human ? how.human(data) : humanWrite(data));
      };

      if (sub === 'move') {
        const opts = parseArgs(rest, {
          values: [...COMMON_VALUES, 'at', 'track'], flags: [...COMMON_FLAGS, 'ripple', 'json'], allowPositionals: true,
        });
        if (opts._.length !== 1) throw usage('move needs exactly one <id>', 'id', opts._);
        if (opts.at === undefined) throw usage('move needs --at <seconds>', '--at');
        const id = opts._[0];
        await write(opts, (value) => (opts.ripple ? translateRipple(value, { id, at: opts.at, track: opts.track }) : translateMove(value, { id, at: opts.at, track: opts.track })),
          { human: (d) => `moved ${id} to ${opts.at} s${opts.track ? ` on track ${opts.track}` : ''}  ${humanWrite(d)}` });
      } else if (sub === 'trim') {
        const opts = parseArgs(rest, {
          values: [...COMMON_VALUES, 'start', 'end'], flags: [...COMMON_FLAGS, 'json'], allowPositionals: true,
        });
        if (opts._.length !== 1) throw usage('trim needs exactly one <id>', 'id', opts._);
        const id = opts._[0];
        await write(opts, (value) => translateTrim(value, { id, start: opts.start, end: opts.end }),
          { human: (d) => `trimmed ${id}${opts.start !== undefined ? ` start ${opts.start}` : ''}${opts.end !== undefined ? ` end ${opts.end}` : ''}  ${humanWrite(d)}` });
      } else if (sub === 'split') {
        const opts = parseArgs(rest, {
          values: [...COMMON_VALUES, 'at', 'rest-id'], flags: [...COMMON_FLAGS, 'json'], allowPositionals: true,
        });
        if (opts._.length !== 1) throw usage('split needs exactly one <id>', 'id', opts._);
        if (opts.at === undefined) throw usage('split needs --at <seconds>', '--at');
        const id = opts._[0];
        await write(opts, (value) => translateSplit(value, { id, at: opts.at, restId: opts['rest-id'] }),
          { human: (d) => `split ${id} at ${opts.at} s  ${humanWrite(d)}` });
      } else if (sub === 'remove') {
        const opts = parseArgs(rest, { values: COMMON_VALUES, flags: [...COMMON_FLAGS, 'json'], allowPositionals: true });
        const ids = opts._.map(String);
        await write(opts, () => translateRemove(ids), { human: (d) => `removed ${ids.join(', ')}  ${humanWrite(d)}` });
      } else if (sub === 'speed') {
        const opts = parseArgs(rest, { values: COMMON_VALUES, flags: [...COMMON_FLAGS, 'json'], allowPositionals: true });
        if (opts._.length !== 2) throw usage('speed needs <id> <x>', 'arguments', opts._);
        const [id, x] = opts._;
        await write(opts, (value) => translateSpeed(value, { id, x }),
          { human: (d) => `set ${id} speed ${x}  ${humanWrite(d)}` });
      } else if (sub === 'volume') {
        const opts = parseArgs(rest, { values: [...COMMON_VALUES, 'db'], flags: [...COMMON_FLAGS, 'json'], allowPositionals: true });
        if (opts._.length < 1 || opts._.length > 2) throw usage('volume needs <id> (<x> | --db <n>)', 'arguments', opts._);
        const id = opts._[0];
        const x = opts._.length === 2 ? opts._[1] : undefined;
        await write(opts, (value) => translateVolume(value, { id, x, db: opts.db }),
          { human: (d) => `set ${id} volume ${opts.db !== undefined ? `${opts.db} dB` : x}  ${humanWrite(d)}` });
      } else if (sub === 'track') {
        const opts = parseArgs(rest, {
          values: COMMON_VALUES, flags: [...COMMON_FLAGS, 'lock', 'hide', 'mute', 'off', 'json'], allowPositionals: true,
        });
        if (opts._.length !== 1) throw usage('track needs exactly one <n>', 'n', opts._);
        const chosen = ['lock', 'hide', 'mute'].filter((f) => opts[f]);
        if (chosen.length !== 1) throw usage('track needs exactly one of --lock, --hide or --mute', 'track');
        const field = chosen[0];
        const n = opts._[0];
        await write(opts, (value) => translateTrack(value, { n, field, off: opts.off === true }),
          { human: (d) => `track ${n} ${field}${opts.off ? ' off' : ''}  ${humanWrite(d)}` });
      } else if (sub === 'stash' || sub === 'unstash' || sub === 'detach') {
        const opts = parseArgs(rest, { values: COMMON_VALUES, flags: [...COMMON_FLAGS, 'json'], allowPositionals: true });
        if (opts._.length !== 1) throw usage(`${sub} needs exactly one <id>`, 'id', opts._);
        const id = opts._[0];
        const translate = sub === 'stash' ? translateStash : sub === 'unstash' ? translateUnstash : translateDetach;
        await write(opts, (value) => translate(value, { id }), { human: (d) => `${sub} ${id}  ${humanWrite(d)}` });
      } else {
        throw usage(`unknown edit subcommand "${sub}"; expected apply, add, look, move, trim, split, remove, speed, volume, track, stash, unstash, detach, log, diff, gate or undo`, 'subcommand', sub);
      }
    }

    if (json) outLine(io, JSON.stringify(successEnvelope(command, data)));
    else if (human) outLine(io, human);
    return 0;
  } catch (e) {
    const err = asAutoEditError(e);
    if (json) {
      outLine(io, JSON.stringify(failureEnvelope(command, err)));
    } else {
      errLine(io, `openfilm edit: ${err.code}: ${err.message}`);
      for (const hint of hintsFor(err)) errLine(io, `  ${hint}`);
    }
    return typeof err.exitCode === 'number' ? err.exitCode : 1;
  }
}

export default editCli;
