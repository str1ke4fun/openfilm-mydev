// @ts-check
/**
 * `openfilm trial` CLI handler (SPEC-031 §3.2, SPEC-024): create, propose, preview, compare, commit, status, list,
 * discard, refresh and undo. Proposals are immutable candidates that never touch film.html; commit goes through the
 * shared transaction and ledger (`commitFilm`), undo is the typed per-field inverse.
 *
 * JSON envelopes use schema `openfilm.trial/1`; success data fields are mirrored at the top level of the envelope
 * and error data fields are merged into both `error` and the top level. Exit codes follow the family contract:
 * 0 done, 1 rejected, 2 usage, 3 baseline conflict, 4 needs a person or the plan layer.
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { AutoEditError, asAutoEditError, errorEnvelope, envelope, findProjectRoot, requireHash } from './core.mjs';
import {
  TRIAL_SCHEMA, createTrial, proposeCandidate, compareTrial, commitCandidate, getCandidate,
  trialStatus, listTrialCandidates, discardCandidate, refreshCandidate, generateOpId, candidateDestructive,
} from './trials.mjs';
import { previewCandidate, previewTarget } from './preview.mjs';
import { createHostClient } from './host-client.mjs';
import { runUndo } from '../../plugins/edit/apply.mjs';
import { prepareAuthorization, resolveHost, hostUnavailable } from '../../plugins/edit/gate.mjs';

export const TRIAL_CLI_HELP = `openfilm trial <command> [options] [--json]

  create --task <taskId> --base-hash sha256:<64hex> [--trial-id <id>] [--task-rev <n>]
  propose <trialId> --ops <file|-> [--candidate-id <id>] [--task-id <id>]
  preview <candidateId> [--timeline a:b] [--mode sheet,mix] [--task-id <id>] [--trial-id <id>]
  compare <trialId> --targets base,cA,cB --anchor <clipId> --source-time <s> --before <s> --after <s>
  commit <candidateId> [--base-hash sha256:<64hex>] [--op-id <id>] [--confirm <token>] [--note <text>]
  status <trialId> [--task-id <id>]
  list <trialId> [--task-id <id>]
  discard <candidateId> [--task-id <id>] [--trial-id <id>] [--reason <text>]
  refresh <candidateId> [--candidate-id <id>] [--task-id <id>] [--trial-id <id>]
  undo <opId> [--base-hash sha256:<64hex>] [--op-id <newOpId>] [--confirm <token>] [--note <text>]

  Candidates are immutable and never touch the main film; commit goes through the shared
  transaction and ledger. Exit status: 0 done, 1 rejected, 2 usage, 3 baseline conflict,
  4 needs a person or the plan layer (preserve-hit, needs-confirm, over-budget, undo-blocked).`;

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

function argError(message, where = 'arguments', actual = undefined) {
  return new AutoEditError('invalid-arguments', message, {
    exitCode: 2, where, ...(actual !== undefined ? { actual } : {}), data: { code: 'invalid-arguments' },
  });
}

/**
 * Flag parser: `--name value`, `--name=value`, boolean flags and positionals; `--` ends options; `-` is a positional.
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

/**
 * Read an ops JSON file (`-` for stdin). Accepts a bare ops array (kept for the R-536 migration) or an object
 * with an `ops` array; anything else is a typed `invalid-arguments` error.
 * @param {any} io @param {string} cwd @param {string} file
 */
async function readOpsFile(io, cwd, file) {
  if (typeof file !== 'string' || !file) throw argError('propose needs --ops <file|->', '--ops');
  /** @type {string} */
  let text;
  if (file === '-') text = await readStdin(io);
  else {
    try { text = await readFile(resolve(cwd, file), 'utf8'); }
    catch (e) {
      throw new AutoEditError('input-missing', `cannot read ops file ${file}: ${/** @type {Error} */ (e).message}`, {
        exitCode: 2, where: '--ops', actual: file, data: { code: 'input-missing' },
      });
    }
  }
  try {
    const value = JSON.parse(text.replace(/^﻿/, ''));
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object' && Array.isArray(value.ops)) return value.ops;
    throw new Error('expected an ops array or an object with an "ops" array');
  } catch (e) {
    throw new AutoEditError('invalid-arguments', `ops file is not valid JSON: ${/** @type {Error} */ (e).message}`, {
      exitCode: 2, where: 'ops', data: { code: 'invalid-arguments', reason: 'invalid-input' },
    });
  }
}

function successEnvelope(command, data) {
  const warnings = Array.isArray(data?.warnings) ? data.warnings : [];
  const status = typeof data?.status === 'string' ? data.status : 'ok';
  const ok = data?.ok !== false;
  const base = envelope({ schema: TRIAL_SCHEMA, command, status, data, warnings, nextActions: Array.isArray(data?.nextActions) ? data.nextActions : [] });
  return { ...data, ...base, ok };
}

function failureEnvelope(command, err) {
  const errData = err.data && typeof err.data === 'object' && !Array.isArray(err.data) ? err.data : null;
  const base = errorEnvelope({ schema: TRIAL_SCHEMA, command, error: err, data: errData });
  const mergedError = { ...base.error, ...(errData ?? {}), code: base.error.code };
  return { ...(errData ?? {}), ...base, error: mergedError };
}

function hintsFor(err) {
  if (err.code === 'needs-confirm' && err.data?.confirm?.token) return [`rerun with --confirm ${err.data.confirm.token}`];
  if (err.code === 'base-stale') return ['re-read film.html; create a new trial or refresh stale candidates'];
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
  if (err.code === 'host-request-required') return ['send the complete business request through Studio'];
  if (err.code === 'over-budget') return ['wait for the autopilot budget to reset or lower the change scope'];
  if (err.code === 'plan-invalid') return ['re-read the approved plan and fix its preserve list before retrying'];
  return [];
}

/** Flatten a host-client success envelope into the CLI data object while keeping host metadata. */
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

function numberArg(/** @type {any} */ value, /** @type {string} */ what) {
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) throw argError(`${what} has to be a number`, what, value);
  return n;
}

/**
 * Run one `openfilm trial` invocation.
 * @param {string[]} argv
 * @param {{
 *   cwd?: string, out?: ((line: string) => void) | NodeJS.WritableStream, err?: ((line: string) => void) | NodeJS.WritableStream,
 *   env?: Record<string, string | undefined>, authorize?: (req: any) => any, host?: any, actor?: { kind: string, id: string },
 *   hostClient?: any, home?: string, fetchImpl?: Function, requestTimeoutMs?: number, discoveryTimeoutMs?: number,
 *   retries?: number, pidAlive?: (pid: number) => boolean,
 *   stdin?: string | NodeJS.ReadableStream, render?: Function, now?: number | (() => number),
 * }} [io]
 * @returns {Promise<number>}
 */
export async function trialCli(argv = [], io = {}) {
  const raw = Array.isArray(argv) ? argv.map(String) : [];
  const json = raw.includes('--json');
  const args = raw.filter((a) => a !== '--json');
  const sub = args[0] ?? '';
  const rest = args.slice(1);
  const command = sub ? `trial ${sub}` : 'trial';
  const cwd = /** @type {any} */ (io)?.cwd ?? process.cwd();

  try {
    if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
      if (json) outLine(io, JSON.stringify(envelope({ schema: TRIAL_SCHEMA, command: 'trial', data: { usage: TRIAL_CLI_HELP } })));
      else outLine(io, TRIAL_CLI_HELP);
      return 0;
    }
    if (rest.includes('--help') || rest.includes('-h')) {
      if (json) outLine(io, JSON.stringify(envelope({ schema: TRIAL_SCHEMA, command, data: { usage: TRIAL_CLI_HELP } })));
      else outLine(io, TRIAL_CLI_HELP);
      return 0;
    }

    const root = findProjectRoot(cwd);
    const now = typeof io?.now === 'function' ? io.now() : typeof io?.now === 'number' ? io.now : Date.now();
    /** Controlled writes go through Studio when no legacy injected host is present. */
    let clientPromise = null;
    const usesHostClient = () => Boolean(io?.hostClient) || !resolveHost(io);
    const hostClient = async () => {
      if (io?.hostClient) {
        const client = typeof io.hostClient === 'function' ? await io.hostClient() : io.hostClient;
        if (!client || typeof client.request !== 'function') throw argError('hostClient must provide request(route, body)', 'hostClient');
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
    /** @type {number} */
    let exitCode = 0;

    if (sub === 'create') {
      const opts = parseArgs(rest, { values: ['task', 'base-hash', 'trial-id', 'task-rev'] });
      const taskId = opts.task;
      if (typeof taskId !== 'string' || !taskId) throw argError('create needs --task <taskId>', '--task');
      if (opts['base-hash'] === undefined) throw argError('create needs --base-hash sha256:<64hex>', '--base-hash');
      const baseHash = requireHash(opts['base-hash'], 'baseHash');
      const taskRev = opts['task-rev'] === undefined ? null : numberArg(opts['task-rev'], '--task-rev');
      const result = await createTrial(root, { taskId, baseHash, taskRev, trialId: opts['trial-id'] ?? null, now });
      data = { ok: true, ...result };
      human = `trial ${result.trialId} created for task ${result.taskId} at rev ${result.baseRev}`;
    } else if (sub === 'propose') {
      const opts = parseArgs(rest, {
        values: ['ops', 'candidate-id', 'task-id', 'parent'], flags: ['json'], allowPositionals: true,
      });
      if (opts._.length !== 1) throw argError('propose needs exactly one <trialId>', 'trialId', opts._);
      if (opts.ops === undefined) throw argError('propose needs --ops <file|->', '--ops');
      const ops = await readOpsFile(io, cwd, opts.ops);
      const result = await proposeCandidate(root, {
        trialId: opts._[0], taskId: opts['task-id'] ?? null, candidateId: opts['candidate-id'] ?? null,
        parentCandidateId: opts.parent ?? null, ops, now,
      });
      data = { ok: true, ...result };
      human = `candidate ${result.candidateId} proposed in trial ${result.trialId} (${result.candidateRev})`;
    } else if (sub === 'preview') {
      const opts = parseArgs(rest, {
        values: ['timeline', 'range', 'mode', 'task-id', 'trial-id', 'resolution', 'fps', 'mix-mode', 'subtitle-mode', 'target'],
        flags: ['normalized', 'json'], allowPositionals: true,
      });
      /** @type {string | null} */
      let candidateId = null;
      /** @type {string | null} */
      let target = null;
      if (opts._.length === 1) { candidateId = opts._[0]; target = `candidate:${candidateId}`; }
      else if (opts._.length === 0 && opts.target) { target = opts.target; }
      else if (opts._.length === 0 && !opts['trial-id']) throw argError('preview needs exactly one <candidateId> (or --target)', 'candidateId', opts._);
      else if (opts._.length > 1) throw argError('preview needs exactly one <candidateId> (or --target)', 'candidateId', opts._);
      /** @type {any} */
      const previewOpts = {
        timelineRange: opts.timeline ?? opts.range ?? null,
        mode: opts.mode ?? 'sheet,mix',
        taskId: opts['task-id'] ?? null,
        trialId: opts['trial-id'] ?? null,
        now,
        ...(typeof io?.render === 'function' ? { render: io.render } : {}),
      };
      if (opts.resolution !== undefined) previewOpts.resolution = numberArg(opts.resolution, '--resolution');
      if (opts.fps !== undefined) previewOpts.fps = numberArg(opts.fps, '--fps');
      if (opts['mix-mode'] !== undefined) previewOpts.mixMode = opts['mix-mode'];
      if (opts['subtitle-mode'] !== undefined) previewOpts.subtitleMode = opts['subtitle-mode'];
      if (opts.normalized) previewOpts.normalized = true;
      if (candidateId) data = await previewCandidate(root, { ...previewOpts, candidateId });
      else data = await previewTarget(root, { ...previewOpts, target: target ?? 'main' });
      const lines = [`${data.target}  ${data.status}  rev ${data.filmRev ?? '-'}`];
      for (const p of Object.values(data.previews ?? {})) {
        const files = Array.isArray(p?.files) ? p.files : [];
        if (files.length) for (const f of files) lines.push(`→ ${f}`);
        else lines.push(`${p.mode}: ${p.error ?? p.precision ?? 'no output'}`);
      }
      for (const w of data.warnings ?? []) lines.push(`! ${w.code ?? w}: ${w.message ?? ''}`.trim());
      human = lines.join('\n');
      exitCode = data.ok === false ? 1 : 0;
    } else if (sub === 'compare') {
      const opts = parseArgs(rest, {
        values: ['targets', 'anchor', 'source-time', 'before', 'after', 'task-id'], flags: ['json'], allowPositionals: true,
      });
      if (opts._.length !== 1) throw argError('compare needs exactly one <trialId>', 'trialId', opts._);
      const targets = typeof opts.targets === 'string' && opts.targets.trim()
        ? opts.targets.split(',').map((/** @type {string} */ t) => t.trim()).filter(Boolean) : undefined;
      /** @type {any} */
      const anchor = {};
      if (opts.anchor !== undefined) anchor.clipId = opts.anchor;
      const sourceTime = numberArg(opts['source-time'], '--source-time');
      if (sourceTime !== undefined) anchor.sourceTime = sourceTime;
      const before = numberArg(opts.before, '--before');
      const after = numberArg(opts.after, '--after');
      if (before !== undefined) anchor.before = before;
      if (after !== undefined) anchor.after = after;
      const result = await compareTrial(root, { trialId: opts._[0], taskId: opts['task-id'] ?? null, targets, anchor });
      data = { ...result, ok: result.ok !== false };
      const lines = [`anchor ${result.anchor.clipId} @ ${result.anchor.sourceTime} s`];
      for (const t of result.targets ?? []) {
        lines.push(t.window
          ? `${t.target}  [${t.window[0]}, ${t.window[1]}]  speed ${t.speed ?? 1}  at ${t.at ?? 0}`
          : `${t.target}  ${t.status}${t.reason ? ` (${t.reason})` : ''}`);
      }
      human = lines.join('\n');
    } else if (sub === 'status') {
      const opts = parseArgs(rest, { values: ['task-id'], flags: ['json'], allowPositionals: true });
      if (opts._.length !== 1) throw argError('status needs exactly one <trialId>', 'trialId', opts._);
      const result = await trialStatus(root, opts._[0], { taskId: opts['task-id'] ?? null });
      data = { ok: true, ...result };
      const lines = [
        `trial ${result.trialId} task ${result.taskId} status ${result.status} base ${result.baseRev}${result.stale ? ' (stale)' : ''}`,
        `candidates: ${(result.candidates ?? []).map((/** @type {any} */ c) => `${c.candidateId} (${c.state})`).join(', ') || 'none'}`,
      ];
      human = lines.join('\n');
    } else if (sub === 'list') {
      const opts = parseArgs(rest, { values: ['task-id'], flags: ['json'], allowPositionals: true });
      if (opts._.length !== 1) throw argError('list needs exactly one <trialId>', 'trialId', opts._);
      const candidates = await listTrialCandidates(root, opts._[0], { taskId: opts['task-id'] ?? null });
      data = { ok: true, trialId: opts._[0], candidates, count: candidates.length };
      human = candidates.length
        ? candidates.map((/** @type {any} */ c) => `${c.candidateId}  ${c.state}  ${c.candidateRev ?? ''}${c.parentCandidateId ? `  <- ${c.parentCandidateId}` : ''}`).join('\n')
        : 'no candidates';
    } else if (sub === 'discard') {
      const opts = parseArgs(rest, { values: ['task-id', 'trial-id', 'reason'], flags: ['json'], allowPositionals: true });
      if (opts._.length !== 1) throw argError('discard needs exactly one <candidateId>', 'candidateId', opts._);
      const result = await discardCandidate(root, opts._[0], {
        taskId: opts['task-id'] ?? null, trialId: opts['trial-id'] ?? null, reason: opts.reason ?? null, now,
      });
      data = { ok: true, ...result };
      human = `candidate ${result.candidateId} ${result.state}`;
    } else if (sub === 'refresh') {
      const opts = parseArgs(rest, { values: ['candidate-id', 'task-id', 'trial-id'], flags: ['json'], allowPositionals: true });
      if (opts._.length !== 1) throw argError('refresh needs exactly one <candidateId>', 'candidateId', opts._);
      const oldId = opts._[0];
      const result = await refreshCandidate(root, oldId, {
        taskId: opts['task-id'] ?? null, trialId: opts['trial-id'] ?? null, candidateId: opts['candidate-id'] ?? null, now,
      });
      data = { ok: true, previousCandidateId: oldId, ...result };
      human = `candidate ${result.candidateId} refreshed from ${oldId} (base ${result.baseRev})`;
    } else if (sub === 'commit') {
      const opts = parseArgs(rest, {
        values: ['base-hash', 'op-id', 'confirm', 'note', 'task-id', 'trial-id'], flags: ['json'], allowPositionals: true,
      });
      if (opts._.length !== 1) throw argError('commit needs exactly one <candidateId>', 'candidateId', opts._);
      const candidateId = opts._[0];
      const opId = opts['op-id'] ?? generateOpId(now);
      const requestedBase = opts['base-hash'] !== undefined ? requireHash(opts['base-hash'], 'baseHash') : null;
      const c = await getCandidate(root, { id: candidateId, taskId: opts['task-id'] ?? null, trialId: opts['trial-id'] ?? null });
      /** @type {any} */
      const callArgs = {
        candidateId, taskId: c.taskId, trialId: c.trialId, opId, now,
        ...(requestedBase !== null ? { baseHash: requestedBase } : {}),
        ...(opts.note !== undefined ? { note: opts.note } : {}),
        ...(io?.env !== undefined && io?.env !== null ? { env: io.env } : {}),
      };
      /** @type {any} */
      let result;
      if (usesHostClient()) {
        /* real writes go through Studio once: its authorizer decides, the film commits server-side */
        const client = await hostClient();
        /** @type {any} */
        const body = { candidateId, baseHash: requestedBase ?? c.baseHash, opId };
        if (opts.note !== undefined) body.note = opts.note;
        try {
          const raw = await client.request(`auto-edit/tasks/${encodeURIComponent(c.taskId)}/commit`, body);
          result = unwrapHostResult(raw);
        } catch (e) {
          const err = asAutoEditError(e);
          /* Offline replay of a locally committed candidate stays a read-only ledger receipt (or candidate-committed). */
          if (!io?.hostClient && err.code === 'host-unavailable' && c.state === 'committed') {
            result = await commitCandidate(root, callArgs);
          } else throw e;
        }
      } else {
        if (c.state === 'proposed') {
          /* legacy injected-host path: host authorization, effective autonomy, destructive confirmation / budget */
          if (!resolveHost(io)) throw hostUnavailable();
          const destructive = candidateDestructive(c);
          const auth = await prepareAuthorization({
            root, io, action: 'trial.commit', command, opId, baseHash: requestedBase ?? c.baseHash, ops: c.ops ?? [],
            destructive, suppliedConfirm: opts.confirm ?? null, taskId: c.taskId ?? null, candidateId, candidate: true,
          });
          Object.assign(callArgs, {
            authorize: auth.authorize, decision: auth.decision, requireHost: true, actor: auth.actor,
            ...(auth.policyRev != null ? { policyRev: auth.policyRev } : {}),
            ...(auth.authorizationRef != null ? { authorizationRef: auth.authorizationRef } : {}),
          });
        }
        result = await commitCandidate(root, callArgs);
      }
      data = { ok: true, ...result, warnings: Array.isArray(result.warnings) ? result.warnings.map((/** @type {any} */ w) => (typeof w === 'string' ? w : w?.code ?? String(w))) : [] };
      human = `committed ${candidateId} as ${result.opId}  rev ${result.filmRev}${result.replayed ? '  replayed' : ''}`;
    } else if (sub === 'undo') {
      const opts = parseArgs(rest, {
        values: ['base-hash', 'op-id', 'confirm', 'note', 'task-id', 'candidate-id'], flags: ['json'], allowPositionals: true,
      });
      if (opts._.length !== 1) throw argError('undo needs exactly one <opId>', 'opId', opts._);
      if (usesHostClient()) {
        const client = await hostClient();
        /** @type {any} */
        const body = { action: 'trial.undo', undoOf: opts._[0] };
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
      human = `undo ${data.undoOf ?? opts._[0]} as ${data.opId}  rev ${data.filmRev}${data.replayed ? '  replayed' : ''}`;
    } else {
      throw argError(`unknown trial subcommand "${sub}"; expected create, propose, preview, compare, commit, status, list, discard, refresh or undo`, 'subcommand', sub);
    }

    if (json) outLine(io, JSON.stringify(successEnvelope(command, data)));
    else if (human) outLine(io, human);
    return exitCode;
  } catch (e) {
    const err = asAutoEditError(e);
    if (json) {
      outLine(io, JSON.stringify(failureEnvelope(command, err)));
    } else {
      errLine(io, `openfilm trial: ${err.code}: ${err.message}`);
      for (const hint of hintsFor(err)) errLine(io, `  ${hint}`);
    }
    return typeof err.exitCode === 'number' ? err.exitCode : 1;
  }
}

export default trialCli;
