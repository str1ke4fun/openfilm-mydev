// @ts-check
/**
 * `openfilm auto-edit doctor` (SPEC-032 §5.2, §5.14).
 *
 * Read-only diagnosis of host discovery, identity, project binding, protocol negotiation and capabilities.
 * It never writes the project, run.json or the ledger, never sends a host write request, and never prints keys.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AutoEditError, cliError, cliResult, contentRevOf, filmContentHashOf, filmHashOf } from './core.mjs';
import { PROTOCOL_NEXT_ACTIONS, HOST_UNAVAILABLE_NEXT_ACTIONS, createHostClient } from './host-client.mjs';
import { normalizeActions, renderHelp } from './command-registry.mjs';
import { readFilmFile } from '../film-doc.mjs';

export const DOCTOR_COMMAND = 'auto-edit doctor';

/** Help text rendered from the command registry. */
export function doctorHelp({ run = 'openfilm' } = {}) {
  return renderHelp('auto-edit', { run });
}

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

/** Tiny flag parser: `--name value`, `--name=value`, boolean flags and `-h`. */
function parseDoctorArgs(rest) {
  /** @type {{ project?: string, json?: boolean, help?: boolean }} */
  const out = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--json') { out.json = true; continue; }
    if (arg === '--help' || arg === '-h' || arg === 'help') { out.help = true; continue; }
    if (arg === '--') throw argError('unexpected argument --', 'arguments', '--');
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
      if (name !== 'project') throw argError(`unknown option --${name}`, `--${name}`, name);
      let value = inline;
      if (value === undefined) {
        if (i + 1 >= rest.length || rest[i + 1].startsWith('--')) throw argError('--project needs a value', '--project');
        value = rest[++i];
      }
      if (!value) throw argError('--project needs a value', '--project');
      out.project = value;
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') throw argError(`unknown option ${arg}`, arg, arg);
    throw argError(`unexpected argument ${arg}`, arg, arg);
  }
  return out;
}

/**
 * Parse `openfilm auto-edit doctor` arguments without reading the project. Exposed for the registry parser smoke
 * test (SPEC-032 §5.8).
 * @param {string[]} argv
 * @returns {{ sub: string, command: string, help: 'top' | 'sub' | false, json: boolean, opts: Record<string, any> }}
 */
export function parseAutoEditDoctorArgs(argv = []) {
  const raw = Array.isArray(argv) ? argv.map(String) : [];
  if (raw[0] === 'doctor') raw.shift();
  const json = raw.includes('--json');
  const opts = parseDoctorArgs(raw);
  return { sub: 'doctor', command: DOCTOR_COMMAND, help: opts.help ? 'top' : false, json, opts };
}

function probeTool(name, io) {
  if (io?.tools && typeof io.tools[name] === 'boolean') return io.tools[name];
  try {
    const r = spawnSync(name, ['-version'], { stdio: 'ignore', timeout: 4000 });
    return r.status === 0;
  } catch {
    return false;
  }
}

function hostUnavailableReason(report) {
  const data = report?.error?.details;
  if (data && typeof data.reason === 'string' && data.reason) return data.reason;
  if (typeof report?.error?.reason === 'string' && report.error.reason) return report.error.reason;
  if (report?.available) return 'host-protocol-incompatible';
  return 'no-host';
}

/**
 * Run one `openfilm auto-edit doctor` invocation.
 * @param {string[]} argv
 * @param {{
 *   cwd?: string, env?: Record<string, string | undefined>, out?: ((line: string) => void) | NodeJS.WritableStream,
 *   err?: ((line: string) => void) | NodeJS.WritableStream, home?: string, fetchImpl?: Function,
 *   now?: () => number, pidAlive?: (pid: number) => boolean, tools?: Record<string, boolean>, run?: string,
 * }} [io]
 * @returns {Promise<number>}
 */
export async function doctorCli(argv = [], io = {}) {
  const raw = Array.isArray(argv) ? argv.map(String) : [];
  if (raw[0] === 'doctor') raw.shift();
  const cwd = io?.cwd ?? process.cwd();
  const json = raw.includes('--json');
  try {
    const opts = parseDoctorArgs(raw);
    if (opts.help) {
      const help = doctorHelp({ run: io?.run ?? 'openfilm' });
      if (json) outLine(io, JSON.stringify(cliResult({ command: DOCTOR_COMMAND, data: { usage: help } })));
      else outLine(io, help);
      return 0;
    }
    if (!opts.project) throw argError('--project <path> is required', 'project');

    const root = resolve(cwd, opts.project);
    if (!existsSync(join(root, 'film.html'))) {
      throw new AutoEditError('project-not-found', `no film.html in ${root}`, {
        where: 'project', exitCode: 2, actual: root,
        data: { code: 'project-not-found', path: root, nextActions: ['run-auto-edit-doctor'] },
      });
    }

    /* project identity, read-only; an unparseable film keeps its raw hash and has no content revision */
    const text = readFileSync(join(root, 'film.html'), 'utf8');
    const filmHash = filmHashOf(text);
    let contentHash = null;
    let contentRev = null;
    try {
      const read = readFilmFile(text);
      if (read.value && !read.problems.length) {
        contentHash = filmContentHashOf(read.value);
        contentRev = contentRevOf(contentHash);
      }
    } catch {
      contentHash = null;
      contentRev = null;
    }

    const env = io?.env ?? process.env;
    const client = await createHostClient({
      projectRoot: root, env, home: io?.home, fetchImpl: io?.fetchImpl, now: io?.now,
      pidAlive: io?.pidAlive, readOnly: true,
    });
    const report = await client.report();

    const host = {
      available: Boolean(report.available),
      origin: report.origin ?? null,
      pid: report.pid ?? null,
      version: report.version ?? null,
      protocol: report.protocol ?? null,
      protocolStatus: report.protocolStatus ?? null,
      protocolReason: report.protocolReason ?? null,
      supportedProtocols: Array.isArray(report.supportedProtocols) ? report.supportedProtocols.slice() : [],
      protocolSupported: report.available === true && report.protocolSupported === true,
      protocolError: report.protocolError ?? null,
      health: report.available
        ? {
          product: 'openfilm-studio',
          protocol: report.protocol ?? null,
          version: report.version ?? null,
          homeTag: report.homeTag ?? null,
          app: report.app === true,
        }
        : null,
      identity: report.identity ?? null,
      identitySource: report.identitySource ?? null,
      app: report.app === true,
      ...(report.error ? { error: report.error } : {}),
    };

    const binding = {
      projectId: report.projectId ?? report.binding?.projectId ?? null,
      matchedBy: report.projectBound ? (report.binding?.matchedBy ?? 'realpath') : null,
    };
    const projectId = binding.projectId;

    const hostBound = report.available === true && report.projectBound === true;
    const protocolCompatible = report.available === true && report.protocolSupported === true;
    const canHostWrite = hostBound && protocolCompatible;
    const hostReason = !report.available ? hostUnavailableReason(report)
      : !report.projectBound ? (report.error?.details?.reason ?? 'project-not-bound')
        : !protocolCompatible ? (report.protocolReason ?? 'protocol-incompatible')
          : null;
    const writeReason = hostReason ?? 'host-protocol-incompatible';

    const ffmpeg = probeTool('ffmpeg', io);
    const ffprobe = probeTool('ffprobe', io);
    /** @type {{ id: string, available: boolean, reason?: string }[]} */
    const capabilities = [];
    const cap = (/** @type {string} */ id, /** @type {boolean} */ available, /** @type {string | null} */ reason = null) => {
      capabilities.push(reason ? { id, available, reason } : { id, available });
    };
    cap('observe', true);
    cap('context', true);
    cap('sample', ffmpeg && ffprobe, !ffmpeg ? 'ffmpeg-unavailable' : !ffprobe ? 'ffprobe-unavailable' : null);
    cap('edit.dry-run', hostBound, hostBound ? null : hostReason);
    cap('trial.propose', true);
    cap('preview', true);
    cap('edit.apply', canHostWrite, canHostWrite ? null : writeReason);
    cap('edit.undo', canHostWrite, canHostWrite ? null : writeReason);
    cap('trial.commit', canHostWrite, canHostWrite ? null : writeReason);
    cap('task.review', canHostWrite, canHostWrite ? null : writeReason);
    cap('task.deliver', canHostWrite, canHostWrite ? null : writeReason);
    cap('renderer', Boolean(io?.renderer), io?.renderer ? null : 'no-renderer-injected');
    cap('ffmpeg', ffmpeg, ffmpeg ? null : 'ffmpeg-unavailable');
    cap('ffprobe', ffprobe, ffprobe ? null : 'ffprobe-unavailable');
    const missing = capabilities.filter((c) => !c.available).map((c) => c.id);

    /** @type {string[]} */
    const actionIds = !report.available
      ? (Array.isArray(report.error?.nextActions) && report.error.nextActions.length ? report.error.nextActions : [...HOST_UNAVAILABLE_NEXT_ACTIONS])
      : !protocolCompatible
        ? [...PROTOCOL_NEXT_ACTIONS]
        : !report.projectBound
          ? (Array.isArray(report.error?.nextActions) && report.error.nextActions.length ? report.error.nextActions : ['open-project-in-studio', 'run-auto-edit-doctor'])
          : [];
    const nextActions = normalizeActions(actionIds);
    const status = missing.length ? 'partial' : 'ok';

    const data = {
      project: { root, filmHash, contentHash, contentRev, projectId },
      host,
      binding,
      capabilities,
      missing,
      nextActions,
    };

    if (json) {
      outLine(io, JSON.stringify(cliResult({ command: DOCTOR_COMMAND, status, data, nextActions })));
      return 0;
    }
    const lines = [];
    lines.push(`project: ${root}`);
    lines.push(`film: ${filmHash}${contentRev ? ` (content ${contentRev})` : ' (content unreadable)'}`);
    lines.push(`host: ${host.available ? `${host.origin} identity=${host.identity ?? 'unknown'} protocol=${host.protocol ?? 'none'} (${host.protocolStatus ?? 'unknown'})` : `unavailable (${hostUnavailableReason(report)})`}`);
    lines.push(`binding: ${projectId ? `project ${projectId} (${binding.matchedBy})` : 'not bound'}`);
    lines.push(`capabilities: ${capabilities.filter((c) => c.available).map((c) => c.id).join(', ') || 'none'}`);
    if (missing.length) lines.push(`missing: ${missing.join(', ')}`);
    for (const action of nextActions) {
      lines.push(`next: ${action.summary}${action.studio ? ` (${action.studio})` : action.command ? ` (${action.command})` : ''}`);
    }
    outLine(io, lines.join('\n'));
    return 0;
  } catch (e) {
    const err = e instanceof AutoEditError ? e : new AutoEditError('command-failed', e instanceof Error ? e.message : String(e), { exitCode: 1 });
    if (json) outLine(io, JSON.stringify(cliError({ command: DOCTOR_COMMAND, error: err })));
    else errLine(io, `openfilm auto-edit doctor: ${err.code}: ${err.message}`);
    return typeof err.exitCode === 'number' ? err.exitCode : 1;
  }
}

export default doctorCli;
