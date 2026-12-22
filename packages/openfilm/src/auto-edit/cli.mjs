// @ts-check
/**
 * CLI router for the auto-edit command family: observe, context, task, edit, trial, plan, review and
 * experience. Each subcommand lives in its own module; this file only selects the handler, prints
 * the family's usage and maps a thrown AutoEditError to the exit-status contract.
 *
 * Exit status follows the design specs: 0 done (including partial reads with status 'partial'),
 * 1 the command or film failed, 2 wrong arguments or not a project, 3 baseline conflict (re-read
 * and retry), 4 needs a person or the plan layer to decide.
 */
import { AutoEditError, cliError, cliResult } from './core.mjs';
import { renderHelp } from './command-registry.mjs';

/** Top-level command names this router owns. */
export const AUTO_EDIT_COMMANDS = ['observe', 'context', 'task', 'edit', 'trial', 'plan', 'review', 'experience', 'auto-edit'];

/** @type {Record<string, () => Promise<(argv: string[], io: { cwd?: string, out?: (line: string) => void, err?: (line: string) => void }) => Promise<number>> >} */
const LOADERS = {
  observe: () => import('./observe-cli.mjs').then((m) => m.observeCli),
  context: () => import('./context-cli.mjs').then((m) => m.contextCli),
  task: () => import('./task-cli.mjs').then((m) => m.taskCli),
  edit: () => import('./edit-cli.mjs').then((m) => m.editCli),
  trial: () => import('./trial-cli.mjs').then((m) => m.trialCli),
  plan: () => import('../plan-cli.mjs').then((m) => m.planCli),
  review: () => import('../review-cli.mjs').then((m) => m.reviewCli),
  experience: () => import('./experience-cli.mjs').then((m) => m.experienceCli),
  'auto-edit': () => import('./doctor-cli.mjs').then((m) => m.doctorCli),
};

/** Short usage printed for `openfilm <command> --help` and as the family's overview, rendered from the registry. */
export const AUTO_EDIT_HELP = Object.fromEntries(AUTO_EDIT_COMMANDS.map((command) => [command, renderHelp(command)]));

/**
 * Canonical space-separated command name for an error envelope (`edit apply`, `task review run`, `auto-edit doctor`).
 * @param {string} command @param {string[]} argv
 */
function canonicalCommand(command, argv) {
  const words = [command];
  const first = argv[0] ?? '';
  if (argv.length && !first.startsWith('-')) words.push(first);
  if (command === 'task' && (first === 'review' || first === 'deliver')) {
    const second = argv[1] ?? '';
    if (second && !second.startsWith('-') && ['run', 'assess', 'status'].includes(second)) words.push(second);
  }
  return words.join(' ');
}

/**
 * Run one auto-edit command. `io` carries the working directory and the output sinks so tests can
 * call the router without touching process stdio.
 * @param {string} command @param {string[]} argv
 * @param {{ cwd?: string, out?: (line: string) => void, err?: (line: string) => void }} [io]
 * @returns {Promise<number>}
 */
export async function autoEditCli(command, argv = [], io = {}) {
  const io2 = { cwd: io.cwd ?? process.cwd(), out: io.out ?? ((line) => console.log(line)), err: io.err ?? ((line) => console.error(line)) };
  const load = LOADERS[command];
  if (!load) {
    io2.err(`openfilm: unknown auto-edit command ${command}. One of: ${AUTO_EDIT_COMMANDS.join(', ')}`);
    return 2;
  }
  if ((argv[0] === '--help' || argv[0] === '-h') && !argv.includes('--json')) {
    io2.out(AUTO_EDIT_HELP[command] ?? '');
    return 0;
  }
  /* `openfilm review` runs the review with no arguments; every other command prints its usage */
  if (argv.length === 0 && command !== 'review') {
    io2.out(AUTO_EDIT_HELP[command]);
    return 0;
  }
  let handler;
  try { handler = await load(); }
  catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    io2.err(`openfilm ${command}: ${message}`);
    return 1;
  }
  if (typeof handler !== 'function') {
    io2.err(`openfilm ${command}: command module exposes no handler`);
    return 1;
  }
  try {
    return await handler(argv, io2);
  } catch (e) {
    const err = e instanceof AutoEditError
      ? e
      : new AutoEditError('command-failed', e instanceof Error ? e.message : String(e), { exitCode: 1 });
    if (argv.includes('--json')) {
      io2.out(JSON.stringify(cliError({ command: canonicalCommand(command, argv), error: err })));
    } else {
      io2.err(`openfilm ${command}: ${err.code}: ${err.message}`);
    }
    return typeof err.exitCode === 'number' ? err.exitCode : 1;
  }
}

/** One JSON line: the text-mode helper shared by command modules. */
export const jsonLine = (/** @type {unknown} */ value) => JSON.stringify(value);

/** A successful cli-result helper for handlers that only have data to print. */
export const okEnvelope = (/** @type {string} */ schema, /** @type {string} */ command, /** @type {unknown} */ data) => cliResult({
  command,
  data: { ...(data && typeof data === 'object' ? /** @type {Record<string, unknown>} */ (data) : {}), familySchema: schema },
});
