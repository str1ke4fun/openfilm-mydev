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
import { AutoEditError, errorEnvelope, envelope } from './core.mjs';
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

/** Short usage printed for `openfilm <command> --help` and as the family's overview. */
export const AUTO_EDIT_HELP = {
  observe: `openfilm observe snapshot|uses|sources|window|sample [options] [--json]

  Read the film, its source mappings and what is in a window without changing the project.
  snapshot                 versions, tracks, manifest, coverage and which parts are readable
  uses --source <ref> --range a:b [--match direct|content|lineage]
                           where a source range appears in the film (source axis, half-open)
  sources --timeline a:b   what the film plays in a timeline range and where it comes from
  window --timeline a:b [--neighbors n]
                           frames, captions, audio and evidence in a window
  sample --times t,... | --range a:b [--stream video|audio]
                           sample the target at given times with precision reported

  Options: --target main|candidate:<id>|artifact:<id>, --task <id>, --fields f1,f2, --json
  Read-only: never runs analysis, probes, or writes project files.`,
  context: `openfilm context project|material [options] [--json]

  project [--task <id>] [--since <cursor>] [--cursor <cursor>]
          project, task, inventory, changes, materials and coverage in a bounded summary
  material --source <ref> --range a:b [--neighbors n]
          materials around one source range
  material --timeline a:b [--target main|candidate:<id>] [--fields f1,f2]
          materials around a timeline range
  material --query <text> [--limit n] [--cursor <cursor>]
          search registered fields only (name, description, transcript, prompt)

  Summaries are bounded (4 KiB initial, 2 KiB incremental, at most two images); omitted items
  are recoverable by cursor. Read-only: no implicit analysis, cards, index or uploads.`,
  task: `openfilm task create|status|amend|resume|cancel|review|deliver [options] [--json]

  create --input task.json             start a task from an openfilm.task-input/1 draft
  status <taskId>                      task revision, phase, progress and next actions
  amend <taskId> --expected-rev <n> --input task.json
                                       revise the task; a stale revision conflicts
  resume <taskId>                      reconcile pending work and continue
  cancel <taskId>                      cancel future work; an in-flight commit stays
  review run|assess|status …           task reviews (openfilm.task-review/1)
  deliver <taskId> --delivery-id <id>  signed delivery report (host only when managed)`,
  edit: `openfilm edit <command> [options] [--json]

  look [what] [t | a-b]                the same look as \`openfilm look\`
  add <file...>                        put project files in the film (same as before)
  apply <ops.json|-> [--base-hash sha256:<64hex>] [--op-id <id>] [--rebase]
        [--dry-run] [--confirm <token>] [--json]
  move <id> --at <s> [--track n] [--ripple]
  trim <id> [--start s] [--end s]
  split <id> --at <s> [--rest-id <id>]
  remove <id...>
  speed <id> <x>
  volume <id> (<x> | --db <n>)
  track <n> --lock|--hide|--mute [--off]
  stash <id> | unstash <id> | detach <id>
  log | diff | gate | undo <opId> --base-hash sha256:<64hex>

  Exit status: 0 done, 1 rejected, 2 usage, 3 film changed or guard failed (re-read and retry),
  4 needs a person or the plan layer (preserve-hit, needs-confirm, over-budget, undo-blocked).`,
  trial: `openfilm trial create|propose|preview|compare|commit|status|discard|refresh|undo [options] [--json]

  create --task <taskId> --base-hash sha256:<64hex>
  propose <trialId> --ops <file>
  preview <candidateId> --timeline a:b [--mode sheet,mix]
  compare <trialId> --targets base,cA,cB --anchor <clipId> --source-time <s> --before <s> --after <s>
  commit <candidateId> --base-hash sha256:<64hex> --op-id <opId>
  status <trialId>
  discard <candidateId>
  refresh <candidateId>
  undo <opId> --base-hash sha256:<64hex> --op-id <newOpId>

  Candidates are immutable and never touch the main film; commit goes through the shared
  transaction and ledger.`,
  plan: `openfilm plan [command] [options] [--json]

  Show, draft, and check a plan (plan slots, reference draft, coverage, decisions).
  See the plan command help for its subcommands: openfilm plan --help`,
  review: `openfilm review [--json] [--ref <asset|path|film.html>] [--loudness <LUFS>]
openfilm review waive <itemId> --reason "<why it is acceptable>"
openfilm review unwaive <itemId>
openfilm review status [--json]

  Measure the current render and film against the review items and derive done.status
  from review.json, render freshness, plan state, waivers and signoff.`,
  experience: `openfilm experience find|show [options] [--json]

  find --task <taskId> --query <text> [--limit 3] [--home <dir>]
  show <cardId> [--version n] [--home <dir>]

  Search published local experience packages (text and structure routes fused by RRF),
  filtered by authorization and the revocation ledger.`,
  'auto-edit': renderHelp('auto-edit'),
};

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
  if (argv[0] === '--help' || argv[0] === '-h') {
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
      io2.out(JSON.stringify(errorEnvelope({ schema: 'openfilm.auto-edit/1', command: `${command} ${argv[0] ?? ''}`.trim(), error: err })));
    } else {
      io2.err(`openfilm ${command}: ${err.code}: ${err.message}`);
    }
    return typeof err.exitCode === 'number' ? err.exitCode : 1;
  }
}

/** One JSON line: the text-mode helper shared by command modules. */
export const jsonLine = (/** @type {unknown} */ value) => JSON.stringify(value);

/** A successful envelope helper for handlers that only have data to print. */
export const okEnvelope = (/** @type {string} */ schema, /** @type {string} */ command, /** @type {unknown} */ data) => envelope({ schema, command, data });
