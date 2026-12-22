// @ts-check
/**
 * Command registry for the auto-edit CLI family (SPEC-032 §5.8, T13).
 *
 * Single source of truth for what each command does, how it is invoked, its side effects and the recovery
 * actions attached to errors. Dependency-free on purpose: `core.mjs`, every `*-cli.mjs` and the bin all read it.
 */

/**
 * @typedef {{
 *   id: string, summary: string, command?: string, studio?: string, requiresConfirm?: boolean, when?: string,
 * }} Action
 * @typedef {{
 *   name: string, usage: string, summary: string, sideEffects: string, requires: string,
 *   examples: string[], exitCodes?: string, details?: string[],
 * }} Subcommand
 * @typedef {{
 *   family: string, summary: string, sideEffects: string, requires: string, subcommands: Subcommand[],
 * }} Family
 */

/** @type {Record<string, Action>} */
export const ACTIONS = {
  'start-studio': {
    id: 'start-studio',
    summary: 'Start OpenFilm Studio and open this project.',
    studio: 'Studio > open this project',
  },
  'run-auto-edit-doctor': {
    id: 'run-auto-edit-doctor',
    summary: 'Inspect host discovery, identity, project binding and available capabilities.',
    command: 'openfilm auto-edit doctor --project <path> --json',
  },
  'use-offline-candidate': {
    id: 'use-offline-candidate',
    summary: 'Keep working offline with a local candidate and commit it through Studio later.',
    command: 'openfilm trial propose <trialId> --ops <file> --json',
  },
  'check-studio-identity': {
    id: 'check-studio-identity',
    summary: 'Check which Studio identity this CLI uses (set OPENFILM_AGENT for a delegated agent identity).',
    command: 'openfilm auto-edit doctor --project <path> --json',
  },
  'set-openfilm-agent': {
    id: 'set-openfilm-agent',
    summary: 'Set OPENFILM_AGENT to a Studio agent id so delegated writes carry an agent identity.',
    command: 'openfilm auto-edit doctor --project <path> --json',
  },
  'open-project-in-studio': {
    id: 'open-project-in-studio',
    summary: 'Open this local project in Studio so it is bound to a Studio project id.',
    studio: 'Studio > open this project',
  },
  'check-studio': {
    id: 'check-studio',
    summary: 'Check whether Studio is running and reachable on the loopback address.',
    command: 'openfilm auto-edit doctor --project <path> --json',
  },
  'upgrade-studio': {
    id: 'upgrade-studio',
    summary: 'Upgrade or match OpenFilm Studio so it serves the openfilm.auto-edit/1 protocol.',
    studio: 'Update OpenFilm Studio to the current release',
  },
  'upgrade-cli': {
    id: 'upgrade-cli',
    summary: 'Upgrade the OpenFilm CLI so its protocol range matches the running Studio.',
    command: 'openfilm update',
  },
  'observe-project': {
    id: 'observe-project',
    summary: 'Observe the current project and its versions again before preparing new ops.',
    command: 'openfilm observe snapshot --json',
  },
  'refresh-candidate': {
    id: 'refresh-candidate',
    summary: 'Refresh the stale candidate against the current film.',
    command: 'openfilm trial refresh <candidateId> --json',
  },
  'request-studio-approval': {
    id: 'request-studio-approval',
    summary: 'Ask the person to approve or re-approve the plan in Studio.',
    studio: 'Studio > plan > approve',
  },
  'revise-candidate': {
    id: 'revise-candidate',
    summary: 'Revise the candidate so it no longer touches protected content.',
    command: 'openfilm trial refresh <candidateId> --json',
  },
  'amend-task-requirement': {
    id: 'amend-task-requirement',
    summary: 'Amend the task requirements with an explicit expected revision.',
    command: 'openfilm task amend <taskId> --expected-rev <n> --input <task.json> --json',
  },
  'bind-file-baseline': {
    id: 'bind-file-baseline',
    summary: 'Bind the protected file requirement to the current file sha256 baseline.',
    command: 'openfilm task bind-file --task <taskId> --requirement <id> --expected-rev <n> --confirm <token> --json',
    requiresConfirm: true,
  },
  'confirm-with-token': {
    id: 'confirm-with-token',
    summary: 'Repeat the write with the confirm token returned by the first call.',
    command: 'openfilm edit apply <ops.json> --confirm <token> --json',
    requiresConfirm: true,
  },
  'rerun-with-same-op-id': {
    id: 'rerun-with-same-op-id',
    summary: 'Retry the same operation with the same op id so a replay returns the original receipt.',
    command: 'openfilm edit apply <ops.json> --op-id <opId> --json',
  },
  'retry-with-same-op-id': {
    id: 'retry-with-same-op-id',
    summary: 'Retry the request with the same op id so a replay returns the original result.',
    command: 'openfilm trial commit <candidateId> --op-id <opId> --json',
  },
  'retry-request': {
    id: 'retry-request',
    summary: 'Retry the request after checking Studio health.',
    command: 'openfilm auto-edit doctor --project <path> --json',
  },
  'wait-for-budget-reset': {
    id: 'wait-for-budget-reset',
    summary: 'Wait for the autopilot budget window to reset.',
    studio: 'Studio > autopilot budget',
  },
  'request-budget': {
    id: 'request-budget',
    summary: 'Ask the person to raise the autopilot budget for this task.',
    studio: 'Studio > autopilot budget',
  },
  'resolve-conflicting-fields': {
    id: 'resolve-conflicting-fields',
    summary: 'Inspect the operation ledger and resolve the fields changed since the original edit.',
    command: 'openfilm edit log <opId> --json',
  },
  'create-new-operation': {
    id: 'create-new-operation',
    summary: 'Prepare a new operation against the current film instead of replaying the old one.',
    command: 'openfilm edit apply <ops.json> --dry-run --json',
  },
  'inspect-conflict': {
    id: 'inspect-conflict',
    summary: 'Inspect the operation ledger and the conflicting fields listed in the undo result.',
    command: 'openfilm edit log <opId> --json',
  },
  'new-edit': {
    id: 'new-edit',
    summary: 'Prepare a new edit against the current film.',
    command: 'openfilm edit apply <ops.json> --dry-run --json',
  },
  're-observe': {
    id: 're-observe',
    summary: 'Re-observe the current project before preparing new ops.',
    command: 'openfilm observe snapshot --json',
  },
  'create-new-candidate': {
    id: 'create-new-candidate',
    summary: 'Create a new candidate against the updated film.',
    command: 'openfilm trial create --task <taskId> --base-hash <sha256> --json',
  },
  'refetch-full-snapshot': {
    id: 'refetch-full-snapshot',
    summary: 'Fetch a full snapshot of the current project.',
    command: 'openfilm observe snapshot --json',
  },
  'adjust-edit': {
    id: 'adjust-edit',
    summary: 'Adjust the edit operations and dry-run them again.',
    command: 'openfilm edit apply <ops.json> --dry-run --json',
  },
  'review-protected-requirements': {
    id: 'review-protected-requirements',
    summary: 'Review the task requirements that protect content.',
    command: 'openfilm task status <taskId> --json',
  },
  'check-project-path': {
    id: 'check-project-path',
    summary: 'Check the project path and rerun the auto-edit doctor.',
    command: 'openfilm auto-edit doctor --project <path> --json',
  },
  'pass-project-relative-route': {
    id: 'pass-project-relative-route',
    summary: 'Use a project-relative auto-edit route and rerun the auto-edit doctor.',
    command: 'openfilm auto-edit doctor --project <path> --json',
  },
  'pass-a-valid-http-method': {
    id: 'pass-a-valid-http-method',
    summary: 'Check the request shape and rerun the auto-edit doctor.',
    command: 'openfilm auto-edit doctor --project <path> --json',
  },
  'pass-route-parameters': {
    id: 'pass-route-parameters',
    summary: 'Check the route parameters and rerun the auto-edit doctor.',
    command: 'openfilm auto-edit doctor --project <path> --json',
  },
  'use-request-with-route-and-body': {
    id: 'use-request-with-route-and-body',
    summary: 'Send the complete host request and rerun the auto-edit doctor.',
    command: 'openfilm auto-edit doctor --project <path> --json',
  },
  'retry-context': {
    id: 'retry-context',
    summary: 'Retry the context read; some fields were unreadable.',
    command: 'openfilm context project --json',
  },
  'page-context': {
    id: 'page-context',
    summary: 'Read the next page of the context with the returned cursor.',
    command: 'openfilm context project --cursor <cursor> --json',
  },
  'bind-task': {
    id: 'bind-task',
    summary: 'Create or bind a task for this project.',
    command: 'openfilm task create --input <task.json> --json',
  },
  'read-full-task': {
    id: 'read-full-task',
    summary: 'Read the full task record.',
    command: 'openfilm task status <taskId> --json',
  },
  'page-materials': {
    id: 'page-materials',
    summary: 'Read the next page of materials with the returned cursor.',
    command: 'openfilm context material --source <ref> --range <a:b> --cursor <cursor> --json',
  },
  'widen-query': {
    id: 'widen-query',
    summary: 'Widen the material query or try a synonym; zero hits is a valid search result.',
    command: 'openfilm context material --query <text> --json',
  },
  sample: {
    id: 'sample',
    summary: 'Sample the timeline at the listed times.',
    command: 'openfilm observe sample --times <t> --json',
  },
  'widen-window': {
    id: 'widen-window',
    summary: 'Read a wider timeline window to cover the uncovered range.',
    command: 'openfilm context material --timeline <a:b> --json',
  },
  'reduce-fields-or-raise-budget': {
    id: 'reduce-fields-or-raise-budget',
    summary: 'Request fewer fields or raise the byte budget.',
    command: 'openfilm context project --fields <fields> --json',
  },
  'reopen-first-page': {
    id: 'reopen-first-page',
    summary: 'Reopen the first page without the stale cursor.',
    command: 'openfilm context project --json',
  },
  'propose-candidate': {
    id: 'propose-candidate',
    summary: 'Propose a candidate for this task without touching the main film.',
    command: 'openfilm trial propose <trialId> --ops <file> --json',
  },
  'repair-source-path': {
    id: 'repair-source-path',
    summary: 'Repair the source mapping so unresolved clips resolve to their files.',
    command: 'openfilm observe snapshot --json',
  },
  'reselect-media': {
    id: 'reselect-media',
    summary: 'Reselect the media for unresolved clips.',
    command: 'openfilm observe snapshot --json',
  },
  'provide-renderer': {
    id: 'provide-renderer',
    summary: 'Open the project in Studio or configure a renderer so previews can render.',
    studio: 'Studio > preview',
  },
  'inspect-structural-diff': {
    id: 'inspect-structural-diff',
    summary: 'Inspect the structural diff of the candidate against the current film.',
    command: 'openfilm edit diff <ops.json> --json',
  },
  'resolve-blockers': {
    id: 'resolve-blockers',
    summary: 'Resolve the blockers reported by the task review status.',
    command: 'openfilm task status <taskId> --json',
  },
  'task-status': {
    id: 'task-status',
    summary: 'Read the task status and progress.',
    command: 'openfilm task status <taskId> --json',
  },
  'task-review-run': {
    id: 'task-review-run',
    summary: 'Run a task review.',
    command: 'openfilm task review run --task <taskId> --target candidate:<id> --json',
  },
  'task-review-assess': {
    id: 'task-review-assess',
    summary: 'Assess the latest task review.',
    command: 'openfilm task review assess --task <taskId> --review <reviewId> --json',
  },
  'task-review-status': {
    id: 'task-review-status',
    summary: 'Read the task review and delivery status.',
    command: 'openfilm task review status --task <taskId> --json',
  },
  revise: {
    id: 'revise',
    summary: 'Revise the candidate or task after the review asked for changes.',
    command: 'openfilm trial refresh <candidateId> --json',
  },
  'task-deliver': {
    id: 'task-deliver',
    summary: 'Deliver the reviewed task.',
    command: 'openfilm task deliver --task <taskId> --delivery-id <id> --json',
  },
  'mark-task-completed': {
    id: 'mark-task-completed',
    summary: 'Confirm the delivered task status.',
    command: 'openfilm task status <taskId> --json',
  },
  'resolve-delivery-reasons': {
    id: 'resolve-delivery-reasons',
    summary: 'Resolve the reasons that block delivery.',
    command: 'openfilm task review status --task <taskId> --json',
  },
  'deliver-managed': {
    id: 'deliver-managed',
    summary: 'Deliver through the managed Studio host path.',
    command: 'openfilm task deliver --task <taskId> --delivery-id <id> --json',
  },
  reconcile: {
    id: 'reconcile',
    summary: 'Reconcile the pending operation with the film before continuing.',
    command: 'openfilm task resume <taskId> --json',
  },
  complete: {
    id: 'complete',
    summary: 'Complete the operation and update the task review.',
    command: 'openfilm task review run --task <taskId> --target candidate:<id> --json',
  },
  abort: {
    id: 'abort',
    summary: 'Cancel the task instead of finishing the pending operation.',
    command: 'openfilm task cancel <taskId> --json',
  },
  'reconcile-operations': {
    id: 'reconcile-operations',
    summary: 'Reconcile pending operations before continuing.',
    command: 'openfilm task resume <taskId> --json',
  },
  'begin-work': {
    id: 'begin-work',
    summary: 'Begin work by proposing a candidate.',
    command: 'openfilm trial propose <trialId> --ops <file> --json',
  },
  'finish-inflight-operation': {
    id: 'finish-inflight-operation',
    summary: 'Finish the in-flight operation before starting another.',
    command: 'openfilm task status <taskId> --json',
  },
  'continue-work': {
    id: 'continue-work',
    summary: 'Continue work by proposing the next candidate.',
    command: 'openfilm trial propose <trialId> --ops <file> --json',
  },
  'review-candidates': {
    id: 'review-candidates',
    summary: 'Review the proposed candidates.',
    command: 'openfilm trial compare <trialId> --targets base,cA --anchor <clipId> --source-time <s> --before <s> --after <s> --json',
  },
  resume: {
    id: 'resume',
    summary: 'Resume the paused task.',
    command: 'openfilm task resume <taskId> --json',
  },
  deliver: {
    id: 'deliver',
    summary: 'Deliver the completed task.',
    command: 'openfilm task deliver --task <taskId> --delivery-id <id> --json',
  },
  'resolve-limitations': {
    id: 'resolve-limitations',
    summary: 'Resolve the listed limitations and query again.',
    command: 'openfilm observe snapshot --json',
  },
  'install-ffmpeg': {
    id: 'install-ffmpeg',
    summary: 'Install ffmpeg on PATH to decode samples.',
    command: 'openfilm auto-edit doctor --project <path> --json',
  },
  'request-covered-times': {
    id: 'request-covered-times',
    summary: 'Request times covered by a picture clip, or read the timeline with sources.',
    command: 'openfilm observe sample --times <t> --json',
  },
  'inspect-unresolved-clip': {
    id: 'inspect-unresolved-clip',
    summary: 'Inspect the unresolved clip and its source mapping.',
    command: 'openfilm observe snapshot --json',
  },
  'restore-subtitle': {
    id: 'restore-subtitle',
    summary: 'Restore or rebind the missing subtitle file.',
    command: 'openfilm observe snapshot --json',
  },
  'use-supported-target-or-mode': {
    id: 'use-supported-target-or-mode',
    summary: 'Use a supported preview target or mode.',
    command: 'openfilm trial preview <candidateId> --mode sheet --json',
  },
  'provide-renderer-or-open-in-studio': {
    id: 'provide-renderer-or-open-in-studio',
    summary: 'Configure a renderer or open the project in Studio to produce preview output.',
    studio: 'Studio > preview',
  },
  'read-command-help': {
    id: 'read-command-help',
    summary: 'Read the command help for the accepted options and grammar.',
    command: 'openfilm edit --help',
  },
  'inspect-error': {
    id: 'inspect-error',
    summary: 'Inspect the error details and rerun the auto-edit doctor.',
    command: 'openfilm auto-edit doctor --project <path> --json',
  },
  'report-issue': {
    id: 'report-issue',
    summary: 'Run the environment doctor and attach its report when reporting the issue.',
    command: 'openfilm doctor',
  },
};

/** Default recovery actions for an error code. Every id must exist in ACTIONS. @type {Record<string, string[]>} */
export const ERROR_ACTIONS = {
  'host-unavailable': ['start-studio', 'run-auto-edit-doctor', 'use-offline-candidate'],
  'host-auth-failed': ['run-auto-edit-doctor', 'check-studio-identity', 'set-openfilm-agent'],
  'host-project-mismatch': ['open-project-in-studio', 'run-auto-edit-doctor'],
  'host-protocol-incompatible': ['upgrade-studio', 'upgrade-cli', 'run-auto-edit-doctor'],
  'project-not-found': ['open-project-in-studio', 'run-auto-edit-doctor'],
  'host-error': ['run-auto-edit-doctor', 'retry-with-same-op-id'],
  'host-request-required': ['start-studio', 'run-auto-edit-doctor'],
  'base-stale': ['observe-project', 'refresh-candidate'],
  'cursor-stale': ['reopen-first-page'],
  'plan-stale': ['observe-project', 'request-studio-approval'],
  'approval-ignored': ['request-studio-approval'],
  'baseline-required': ['bind-file-baseline'],
  'needs-confirm': ['confirm-with-token'],
  'authorization-required': ['request-studio-approval'],
  'preserve-hit': ['revise-candidate', 'amend-task-requirement'],
  'undo-blocked': ['inspect-conflict', 'new-edit'],
  'locked-track': ['inspect-structural-diff', 'new-edit'],
  'clip-unresolved': ['repair-source-path', 'reselect-media'],
  'renderer-unavailable': ['provide-renderer', 'inspect-structural-diff'],
  'needs-budget': ['reduce-fields-or-raise-budget'],
  'over-budget': ['wait-for-budget-reset', 'request-budget'],
  'not-a-project': ['open-project-in-studio', 'run-auto-edit-doctor'],
  'invalid-hash': ['observe-project'],
  'invalid-range': ['observe-project'],
  'invalid-arguments': ['read-command-help'],
  'invalid-input': ['read-command-help'],
  'invalid-json': ['read-command-help'],
  'usage': ['read-command-help'],
  'conflicting-options': ['read-command-help'],
  'not-available': ['run-auto-edit-doctor'],
  'seq-regression': ['task-status'],
  'task-stale': ['task-status'],
  'command-failed': ['inspect-error', 'report-issue'],
  'internal-error': ['inspect-error', 'report-issue'],
  'not-found': ['inspect-error'],
  'op-not-found': ['inspect-conflict', 'run-auto-edit-doctor'],
  'serialize-unsafe': ['inspect-structural-diff', 'report-issue'],
  'no-plan': ['request-studio-approval'],
  'plan-invalid': ['request-studio-approval'],
  'plan-changed': ['observe-project', 'request-studio-approval'],
  'plan-exists': ['request-studio-approval'],
  'not-pending': ['request-studio-approval'],
  'blocking-questions': ['observe-project', 'request-studio-approval'],
};

const READONLY = 'readonly';
const CANDIDATE = 'candidate';
const TASK_DRAFT = 'task-draft';
const HOST_WRITE = 'host-write';
const HOST_MANAGED = 'host-managed';

/**
 * @param {string} name @param {string} usage @param {string} summary
 * @param {{ sideEffects?: string, requires?: string, examples?: string[], exitCodes?: string, details?: string[] }} [extra]
 * @returns {Subcommand}
 */
const sub = (name, usage, summary, extra = {}) => ({
  name,
  usage,
  summary,
  sideEffects: extra.sideEffects ?? READONLY,
  requires: extra.requires ?? 'none',
  examples: extra.examples ?? [],
  ...(extra.exitCodes ? { exitCodes: extra.exitCodes } : {}),
  ...(extra.details ? { details: extra.details } : {}),
});

const EXIT_STD = '0 done, 1 rejected, 2 usage, 3 baseline conflict, 4 needs a person or the plan layer';

/** All auto-edit CLI families. @type {Record<string, Family>} */
export const FAMILIES = {
  observe: {
    family: 'observe',
    summary: 'Read the film, its source mappings, windows and samples without changing the project.',
    sideEffects: READONLY,
    requires: 'none',
    subcommands: [
      sub('snapshot', 'openfilm observe snapshot [--project <path>] [--target <t>] [--task <taskId>] [--json]', 'Versions, tracks, manifest, coverage and which parts are readable.', {
        details: ['--project defaults to the current folder or a parent.', '--target main|candidate:<id>|artifact:<id>; --task supplies task context for candidate or artifact reads.'],
        examples: ['openfilm observe snapshot --json', 'openfilm observe snapshot --project <path> --json'],
      }),
      sub('uses', 'openfilm observe uses --source <ref> --range a:b [--match direct|content|lineage] [--project <path>] [--target <t>] [--task <taskId>] [--json]', 'Where a source range appears in the film (source axis, half-open).', {
        details: ['The source range is half-open [a,b); --match is direct, content or lineage.'],
        examples: ['openfilm observe uses --source <ref> --range 0:5 --json'],
      }),
      sub('sources', 'openfilm observe sources --timeline a:b [--neighbors <n>] [--project <path>] [--target <t>] [--task <taskId>] [--json]', 'What the film plays in a timeline range and where it comes from.', {
        details: ['The timeline range is half-open [a,b); --neighbors adds caption cues on each side.'],
        examples: ['openfilm observe sources --timeline 0:5 --json'],
      }),
      sub('window', 'openfilm observe window --timeline a:b [--neighbors <n>] [--fields <f1,f2>] [--project <path>] [--target <t>] [--task <taskId>] [--json]', 'Frames, captions, audio and evidence in a window.', {
        details: ['Timeline axis: --timeline a:b (or --range a:b). Source axis: --source <ref> --range a:b.'],
        examples: ['openfilm observe window --timeline 0:5 --neighbors 1 --json'],
      }),
      sub('window', 'openfilm observe window --source <ref> --range a:b [--neighbors <n>] [--fields <f1,f2>] [--project <path>] [--target <t>] [--task <taskId>] [--json]', 'Frames, captions, audio and evidence in a window on the source axis.', {
        details: ['--fields limits expanded window sections.'],
        examples: ['openfilm observe window --source <ref> --range 0:5 --json'],
      }),
      sub('sample', 'openfilm observe sample --times t,... | --range a:b [--stream video|audio] [--include-muted] [--project <path>] [--target <t>] [--task <taskId>] [--json]', 'Sample the target at given times with precision reported.', {
        details: ['--stream defaults to video; --include-muted includes muted clips marked muted:true, audible:false with a reason.'],
        examples: ['openfilm observe sample --times 1,2 --json', 'openfilm observe sample --range 0:5 --stream audio --json'],
      }),
    ],
  },
  context: {
    family: 'context',
    summary: 'Bounded project and material context for an agent; summaries use a UTF-8 byte budget.',
    sideEffects: READONLY,
    requires: 'none',
    subcommands: [
      sub('project', 'openfilm context project [--task <taskId>] [--since <cursor>] [--cursor <cursor>] [--session <id>] [--since-budget <n>] [--target <t>] [--neighbors <n>] [--fields <f1,f2>] [--budget <n>] [--json]', 'Project, task, inventory, changes, materials and coverage in a bounded summary.', {
        details: [
          '--budget <n> and --since-budget <n> are UTF-8 bytes measured with Buffer.byteLength(text, "utf8"); they are not a token count.',
          '--since and --cursor resume a bounded read; a cursor bound to another snapshot or filterHash resets with code cursor-reset or fails with cursor-stale (exit 3).',
          '--fields limits the projection; unknown fields fail with invalid-arguments (exit 2) and list the allowed values.',
        ],
        examples: ['openfilm context project --json', 'openfilm context project --fields clipCount,tracks --budget 2048 --json'],
      }),
      sub('material', 'openfilm context material --source <ref> --range <a:b> [--neighbors <n>] [--task <taskId>] [--fields <f1,f2>] [--budget <n>] [--json]', 'Materials around one source range.', {
        details: [
          'The budget unit is UTF-8 bytes measured with Buffer.byteLength(text, "utf8").',
          'Search covers registered material fields only: file-name, human-description, transcript, generation-prompt, model-description. A zero-hit answer is valid and reports the searched categories, indexed files, searchable fields and skipped reasons.',
        ],
        examples: ['openfilm context material --source <ref> --range 0:5 --json'],
      }),
      sub('material', 'openfilm context material --timeline <a:b> [--target main|candidate:<id>] [--task <taskId>] [--neighbors <n>] [--fields <f1,f2>] [--budget <n>] [--json]', 'Materials around a timeline range.', {
        details: ['The budget unit is UTF-8 bytes measured with Buffer.byteLength(text, "utf8").'],
        examples: ['openfilm context material --timeline 0:5 --json'],
      }),
      sub('material', 'openfilm context material --query <text> [--limit <n>] [--cursor <cursor>] [--task <taskId>] [--fields <f1,f2>] [--budget <n>] [--json]', 'Search registered material fields only (file-name, human-description, transcript, generation-prompt, model-description).', {
        details: ['A zero-hit search exits 0 and reports categories, indexed files, searchable fields and skipped reasons.'],
        examples: ['openfilm context material --query <text> --json'],
      }),
    ],
  },
  task: {
    family: 'task',
    summary: 'Task lifecycle, file baselines, review and delivery.',
    sideEffects: TASK_DRAFT,
    requires: 'none',
    subcommands: [
      sub('create', 'openfilm task create --input <task.json> [--json]', 'Start a task from an openfilm.task-input/1 draft.', {
        sideEffects: TASK_DRAFT,
        details: ['nextActions includes observe-project and propose-candidate.'],
        examples: ['openfilm task create --input task.json --json'],
      }),
      sub('status', 'openfilm task status <taskId> [--json]', 'Task revision, phase, progress and next actions.', {
        examples: ['openfilm task status <taskId> --json'],
      }),
      sub('amend', 'openfilm task amend <taskId> --expected-rev <n> --input <task.json> [--json]', 'Revise the task; a stale revision conflicts.', {
        sideEffects: TASK_DRAFT,
        details: ['--expected-rev is the task revision the caller read; a stale revision fails with task-stale (exit 3).'],
        examples: ['openfilm task amend <taskId> --expected-rev 1 --input task.json --json'],
      }),
      sub('bind-file', 'openfilm task bind-file --task <taskId> --requirement <reqId> --expected-rev <n> [--sha256 <hex>] [--confirm <token>] [--json]', 'Bind a preserve-file requirement to the current file sha256 baseline.', {
        sideEffects: TASK_DRAFT, requires: 'confirm',
        details: ['Without a matching --confirm token the command returns needs-confirm (exit 4) with details.confirm.token.'],
        examples: ['openfilm task bind-file --task <taskId> --requirement <reqId> --expected-rev 1 --confirm <token> --json'],
      }),
      sub('resume', 'openfilm task resume <taskId> [--expected-rev <n>] [--json]', 'Reconcile pending work and continue; --expected-rev is a taskRev CAS (task-stale exit 3).', {
        sideEffects: TASK_DRAFT, examples: ['openfilm task resume <taskId> --expected-rev 1 --json'],
      }),
      sub('cancel', 'openfilm task cancel <taskId> [--expected-rev <n>] [--json]', 'Cancel future work; an in-flight commit stays; --expected-rev is a taskRev CAS (task-stale exit 3).', {
        sideEffects: TASK_DRAFT, examples: ['openfilm task cancel <taskId> --expected-rev 1 --json'],
      }),
      sub('review', 'openfilm task review run --task <taskId> [--target candidate:<id>|main] [--range <a:b>] [--provided <ref>] [--modality <file|image|audio|video|text>] [--check <id>=<state>] [--deps <path>] [--scope <axis|json>] [--review-id <id>] [--actor <name>] [--policy-rev <rev>] [--note <text>] [--root <dir>] [--json]', 'Run a task review (openfilm.task-review/1).', {
        sideEffects: TASK_DRAFT,
        details: [
          'Canonical grammar: openfilm task review run --task <id> --target candidate:<id> --json.',
          'Missing arguments are reported together in error.details.missing[].',
        ],
        examples: ['openfilm task review run --task <taskId> --target candidate:<id> --json'],
      }),
      sub('review', 'openfilm task review assess --task <taskId> --review <reviewId> [--question <text>] [--answer <text>] [--state <state>] [--by <agent|human|host>] [--ref <ref>] [--window <a:b>] [--reason <text>] [--basis <text>] [--blocking] [--event-id <id>] [--input <json|@file>] [--actor <name>] [--root <dir>] [--json]', 'Record an assessment on a task review.', {
        sideEffects: TASK_DRAFT,
        details: [
          'Assess grammar: openfilm task review assess --task <id> --review <reviewId> --input <json|@path> --json; --input accepts inline JSON or @<path>.',
          'Assessment schema openfilm.task-assessment/1 requires a non-empty question string and answer or state; assessment state is pass, fail, unknown, unreviewed or partial; check state is pass, fail, unknown, skip or unreviewed; by is agent, human or host.',
        ],
        examples: ['openfilm task review assess --task <taskId> --review <reviewId> --input @assessment.json --json'],
      }),
      sub('review', 'openfilm task review status --task <taskId> [--root <dir>] [--json]', 'Read task review and delivery status.', {
        details: ['Canonical grammar: openfilm task review status --task <id> --json.'],
        examples: ['openfilm task review status --task <taskId> --json'],
      }),
      sub('deliver', 'openfilm task deliver --task <taskId> --delivery-id <id> [--film-hash <sha256>] [--expected-rev <rev>] [--artifact <id>] [--review <id>] [--managed|--unmanaged] [--note <text>] [--root <dir>] [--json]', 'Delivery report for a reviewed task (host managed or offline).', {
        sideEffects: HOST_MANAGED, requires: 'host',
        details: [
          'Canonical grammar: openfilm task deliver --task <id> --delivery-id <id> --json.',
          'Missing arguments are reported together in error.details.missing[].',
          'A repeated deliver subcommand (openfilm task deliver deliver ...) is accepted only as a deprecated alias.',
          '--managed delivers through the Studio host; --unmanaged writes the offline delivery report. Exit 0 delivered or ready, 1 not ready, 2 usage, 4 authorization or confirmation.',
        ],
        examples: ['openfilm task deliver --task <taskId> --delivery-id <id> --json'],
      }),
    ],
  },
  edit: {
    family: 'edit',
    summary: 'Edit the film by clip id with CAS; controlled writes go through the Studio host.',
    sideEffects: HOST_WRITE,
    requires: 'host',
    subcommands: [
      sub('look', 'openfilm edit look [what] [t | a-b]', 'The same look as openfilm look.', {
        examples: ['openfilm edit look'],
      }),
      sub('add', 'openfilm edit add <file...> [--dry-run] [--json]', 'Put project files in the film.', {
        sideEffects: HOST_WRITE, requires: 'host', examples: ['openfilm edit add <file> --dry-run --json'],
      }),
      sub('apply', 'openfilm edit apply <ops.json|-> [--base-hash sha256:<64hex>] [--base-rev <16hex>] [--op-id <id>] [--task <taskId>] [--task-id <taskId>] [--candidate-id <id>] [--rebase] [--dry-run] [--confirm <token>] [--note <text>] [--json]', 'Apply ops as a controlled write (or dry-run them).', {
        sideEffects: HOST_WRITE, requires: 'host',
        details: [
          '<ops.json|-> accepts a bare ops array or {ops:[...]}; both normalize before the shared pipeline.',
          '--dry-run shares the write pipeline and skips persistence.',
        ],
        examples: ['openfilm edit apply ops.json --dry-run --json', 'openfilm edit apply ops.json --task <taskId> --confirm <token> --json'],
      }),
      sub('diff', 'openfilm edit diff <ops.json|-> [--base-hash sha256:<64hex>] [--base-rev <16hex>] [--task <taskId>] [--task-id <taskId>] [--candidate-id <id>] [--json]', 'Show the structural diff of ops without writing.', {
        details: ['edit diff <ops.json> previews operation differences; edit log reads the history.'],
        examples: ['openfilm edit diff ops.json --json'],
      }),
      sub('gate', 'openfilm edit gate <ops.json|-> [--base-hash sha256:<64hex>] [--base-rev <16hex>] [--task <taskId>] [--task-id <taskId>] [--candidate-id <id>] [--json]', 'Read-only report of base, preserve, locked and destructive gates.', {
        examples: ['openfilm edit gate ops.json --json'],
      }),
      sub('log', 'openfilm edit log [opId] [--json]', 'Read the edit ledger.', {
        examples: ['openfilm edit log --json', 'openfilm edit log <opId> --json'],
      }),
      sub('undo', 'openfilm edit undo <opId> [--base-hash sha256:<64hex>] [--op-id <id>] [--task <taskId>] [--task-id <taskId>] [--candidate-id <id>] [--confirm <token>] [--note <text>] [--json]', 'Undo a committed operation (typed inverse).', {
        sideEffects: HOST_WRITE, requires: 'host', examples: ['openfilm edit undo <opId> --json'],
      }),
      sub('move', 'openfilm edit move <id> --at <s> [--track <n>] [--ripple] [--json]', 'Move a clip.', {
        sideEffects: HOST_WRITE, requires: 'host', examples: ['openfilm edit move <id> --at 1 --json'],
      }),
      sub('trim', 'openfilm edit trim <id> [--start <s>] [--end <s>] [--json]', 'Trim a clip.', {
        sideEffects: HOST_WRITE, requires: 'host', examples: ['openfilm edit trim <id> --end 2 --json'],
      }),
      sub('split', 'openfilm edit split <id> --at <s> [--rest-id <id>] [--json]', 'Split a clip.', {
        sideEffects: HOST_WRITE, requires: 'host', examples: ['openfilm edit split <id> --at 1 --json'],
      }),
      sub('remove', 'openfilm edit remove <id...> [--json]', 'Remove clips.', {
        sideEffects: HOST_WRITE, requires: 'host', examples: ['openfilm edit remove <id> --json'],
      }),
      sub('speed', 'openfilm edit speed <id> <x> [--json]', 'Change clip speed.', {
        sideEffects: HOST_WRITE, requires: 'host', examples: ['openfilm edit speed <id> 2 --json'],
      }),
      sub('volume', 'openfilm edit volume <id> (<x> | --db <n>) [--json]', 'Change clip volume.', {
        sideEffects: HOST_WRITE, requires: 'host', examples: ['openfilm edit volume <id> 0.5 --json'],
      }),
      sub('track', 'openfilm edit track <n> --lock|--hide|--mute [--off] [--json]', 'Lock, hide or mute a track.', {
        sideEffects: HOST_WRITE, requires: 'host', examples: ['openfilm edit track 1 --mute --json'],
      }),
      sub('stash', 'openfilm edit stash <id> [--json]', 'Stash a clip.', { sideEffects: HOST_WRITE, requires: 'host', examples: ['openfilm edit stash <id> --json'] }),
      sub('unstash', 'openfilm edit unstash <id> [--json]', 'Unstash a clip.', { sideEffects: HOST_WRITE, requires: 'host', examples: ['openfilm edit unstash <id> --json'] }),
      sub('detach', 'openfilm edit detach <id> [--json]', 'Detach a clip.', { sideEffects: HOST_WRITE, requires: 'host', examples: ['openfilm edit detach <id> --json'] }),
    ],
  },
  trial: {
    family: 'trial',
    summary: 'Immutable candidates, previews, commits and typed undo.',
    sideEffects: CANDIDATE,
    requires: 'host',
    subcommands: [
      sub('create', 'openfilm trial create --task <taskId> [--task-id <taskId>] --base-hash sha256:<64hex> [--trial-id <id>] [--task-rev <n>] [--json]', 'Create a trial for a task.', {
        sideEffects: CANDIDATE, examples: ['openfilm trial create --task <taskId> --base-hash <sha256> --json'],
      }),
      sub('propose', 'openfilm trial propose <trialId> --ops <file|-> [--candidate-id <id>] [--parent <candidateId>] [--task <taskId>] [--json]', 'Propose an immutable candidate against the current film.', {
        sideEffects: CANDIDATE, examples: ['openfilm trial propose <trialId> --ops ops.json --json'],
      }),
      sub('preview', 'openfilm trial preview <candidateId> [--timeline a:b] [--range a:b] [--mode sheet,mix] [--target <main|candidate:<id>>] [--task <taskId>] [--trial-id <id>] [--resolution <w>x<h>] [--fps <n>] [--mix-mode <mode>] [--subtitle-mode <mode>] [--normalized] [--json]', 'Preview a candidate through the effective renderer capability.', {
        requires: 'renderer', examples: ['openfilm trial preview <candidateId> --mode sheet --json'],
      }),
      sub('compare', 'openfilm trial compare <trialId> --targets base,cA --anchor <clipId> --source-time <s> --before <s> --after <s> [--task <taskId>] [--json]', 'Compare candidate targets around an anchor.', {
        requires: 'renderer', examples: ['openfilm trial compare <trialId> --targets base,cA --anchor <clipId> --source-time 1 --before 1 --after 1 --json'],
      }),
      sub('commit', 'openfilm trial commit <candidateId> [--base-hash sha256:<64hex>] [--op-id <id>] [--confirm <token>] [--note <text>] [--task <taskId>] [--trial-id <id>] [--json]', 'Commit a candidate through the shared transaction and ledger.', {
        sideEffects: HOST_WRITE, requires: 'host', examples: ['openfilm trial commit <candidateId> --json'],
      }),
      sub('status', 'openfilm trial status <trialId> [--task <taskId>] [--json]', 'Read a trial and its candidates.', {
        examples: ['openfilm trial status <trialId> --json'],
      }),
      sub('list', 'openfilm trial list [trialId] [--task <taskId>] [--task-id <taskId>] [--json]', 'List candidates in all trials or in one trial.', {
        details: ['<trialId> is optional: no argument lists candidates of every trial (each item has trialId); one trial id filters that trial; --task <taskId> filters by task.'],
        examples: ['openfilm trial list --json', 'openfilm trial list <trialId> --json'],
      }),
      sub('discard', 'openfilm trial discard <candidateId> [--task <taskId>] [--trial-id <id>] [--reason <text>] [--json]', 'Discard a candidate.', {
        sideEffects: CANDIDATE, examples: ['openfilm trial discard <candidateId> --json'],
      }),
      sub('refresh', 'openfilm trial refresh <candidateId> [--task <taskId>] [--task-id <taskId>] [--trial-id <id>] [--new-revision] [--reason <text>] [--json]', 'Refresh a stale candidate idempotently.', {
        sideEffects: CANDIDATE,
        details: [
          'Default refresh is idempotent: repeating it for the same baseline returns the same candidate id with replayed:true.',
          'Explicit recompute uses --new-revision --reason <text>; a missing or empty --reason is a usage error (exit 2).',
        ],
        examples: ['openfilm trial refresh <candidateId> --json', 'openfilm trial refresh <candidateId> --new-revision --reason <text> --json'],
      }),
      sub('undo', 'openfilm trial undo <opId> [--base-hash sha256:<64hex>] [--op-id <newOpId>] [--confirm <token>] [--note <text>] [--task <taskId>] [--task-id <taskId>] [--candidate-id <id>] [--json]', 'Undo a committed operation.', {
        sideEffects: HOST_WRITE, requires: 'host', examples: ['openfilm trial undo <opId> --json'],
      }),
    ],
  },
  plan: {
    family: 'plan',
    summary: 'Show, draft, answer, check and decide the plan (.film/plan.json).',
    sideEffects: TASK_DRAFT,
    requires: 'none',
    subcommands: [
      sub('show', 'openfilm plan show [project] [--json]', 'Show the plan and its derived status.', { examples: ['openfilm plan show --json'] }),
      sub('check', 'openfilm plan check [project] [--coverage] [--json]', 'Check plan validity, expiry and approved-plan staleness.', {
        details: ['An approved plan whose baseline changed fails with plan-stale (exit 3); a draft, rejected or expired plan keeps its own status.'],
        examples: ['openfilm plan check --json', 'openfilm plan check --coverage --json'],
      }),
      sub('answer', 'openfilm plan answer <questionId> <value> [project] [--multi a,b] [--json]', 'Answer an open plan question.', {
        sideEffects: TASK_DRAFT, examples: ['openfilm plan answer <questionId> <value> --json'],
      }),
      sub('approve', 'openfilm plan approve [project] [--note <text>] [--json]', 'Approve the plan through an authorized person or host path.', {
        sideEffects: HOST_MANAGED, requires: 'host', examples: ['openfilm plan approve --json'],
      }),
      sub('reject', 'openfilm plan reject [project] [--reason <text>] [--revise] [--json]', 'Reject or request revision of the plan.', {
        sideEffects: TASK_DRAFT, examples: ['openfilm plan reject --reason <text> --json'],
      }),
      sub('draft', 'openfilm plan draft [--from-ref <ref>] [--range <a:b>] [--goal <text>] [--write] [--json]', 'Draft a plan from a reference.', { examples: ['openfilm plan draft --json'] }),
      sub('candidates', 'openfilm plan candidates <slotId> [--limit <n>] [--json]', 'List candidates for a plan slot.', {
        requires: 'host', examples: ['openfilm plan candidates <slotId> --json'],
      }),
    ],
  },
  review: {
    family: 'review',
    summary: 'Measure the render and film against review items and derive done status.',
    sideEffects: READONLY,
    requires: 'none',
    subcommands: [
      sub('review', 'openfilm review [--ref <asset|path|film.html>] [--loudness <LUFS>] [--target <item>=<value>] [--no-probe] [--root <dir>] [--json]', 'Run the review and derive done status.', {
        details: [
          'Review items cover picture, sound, captions and delivery checks; the report derives done status from the measured film.',
          '--target <item>= clears a CLI target override for that item; --no-probe skips media probing; --root defaults to the current project.',
        ],
        examples: ['openfilm review --json'],
      }),
      sub('waive', 'openfilm review waive <itemId> --reason <text> [--root <dir>] [--json]', 'Waive a review item with a reason.', {
        sideEffects: TASK_DRAFT, details: ['--reason is required.'],
        examples: ['openfilm review waive <itemId> --reason <text> --json'],
      }),
      sub('unwaive', 'openfilm review unwaive <itemId> [--root <dir>] [--json]', 'Remove a waiver.', {
        sideEffects: TASK_DRAFT, examples: ['openfilm review unwaive <itemId> --json'],
      }),
      sub('status', 'openfilm review status [--json] [--root <dir>]', 'Read the derived review status.', {
        examples: ['openfilm review status --json'],
      }),
    ],
  },
  experience: {
    family: 'experience',
    summary: 'Search and read published local experience cards.',
    sideEffects: READONLY,
    requires: 'none',
    subcommands: [
      sub('find', 'openfilm experience find --task <taskId> --query <text> [--limit <n>] [--root <dir>] [--home <dir>] [--json]', 'Search experience cards.', {
        details: [
          '--query accepts plain text or a structure JSON object, for example {"text":"...","structure":{"cutOffsetSec":{"value":0.33,"tolerance":0.05},"shotSize":"medium","actionPhase":"reach"}}.',
          '--home defaults to OPENFILM_EXPERIENCE_HOME, then <root>/.film/experience, then the project experience home.',
        ],
        examples: ['openfilm experience find --task <taskId> --query <text> --json'],
      }),
      sub('show', 'openfilm experience show <cardId> [--version <n>] [--root <dir>] [--home <dir>] [--json]', 'Show an experience card.', {
        details: ['Exit 0 on ok; 2 for invalid-argument, invalid-query or not-a-project; 1 for card-missing.'],
        examples: ['openfilm experience show <cardId> --json'],
      }),
    ],
  },
  'auto-edit': {
    family: 'auto-edit',
    summary: 'Auto-edit host diagnostics.',
    sideEffects: READONLY,
    requires: 'none',
    subcommands: [
      sub('doctor', 'openfilm auto-edit doctor --project <path> [--json]', 'Read-only report of host discovery, identity, project binding, protocol negotiation and capabilities.', {
        details: ['Never writes run.json or the project and never sends a write request. Exit 0 for ok or partial, 2 for an unreadable project.'],
        examples: ['openfilm auto-edit doctor --project <path> --json'],
      }),
    ],
  },
};

/** Every action referenced by an error code, or the unknown-code fallback. */
export function actionsForCode(/** @type {string} */ code) {
  const ids = ERROR_ACTIONS[code];
  if (ids && ids.length) return ids;
  return ['inspect-error', 'report-issue'];
}

/**
 * Normalize one action reference (id string or `{id|action, ...}`) into the public action shape.
 * Unknown ids fall back to `inspect-error` so every emitted id is registered.
 * @param {string | { id?: string, action?: string, summary?: string }} item
 * @returns {Action}
 */
export function normalizeAction(item) {
  const rawId = typeof item === 'string' ? item : String(item?.id ?? item?.action ?? '');
  const known = /** @type {Action | undefined} */ (ACTIONS[rawId]);
  if (!known) {
    const fallback = /** @type {Action} */ (ACTIONS['inspect-error']);
    return { id: fallback.id, summary: `${fallback.summary} (unregistered action: ${rawId || 'unknown'})`, ...(fallback.command ? { command: fallback.command } : {}) };
  }
  /** @type {Action} */
  const out = { id: known.id, summary: typeof item === 'object' && item?.summary ? item.summary : known.summary };
  if (known.command) out.command = known.command;
  if (known.studio) out.studio = known.studio;
  if (known.requiresConfirm) out.requiresConfirm = true;
  return /** @type {Action} */ (out);
}

/** Normalize a list of action references; items are de-duplicated by id keeping the first occurrence. */
export function normalizeActions(/** @type {any} */ list) {
  const seen = new Set();
  /** @type {Action[]} */
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (item == null) continue;
    const action = normalizeAction(item);
    if (seen.has(action.id)) continue;
    seen.add(action.id);
    out.push(action);
  }
  return out;
}

/**
 * Default next actions for one error code, filled with the original code in summaries for the fallback.
 * @param {string} code @param {{ command?: string }} [ctx]
 */
export function nextActionsFor(/** @type {string} */ code, ctx = {}) {
  const ids = actionsForCode(code);
  const known = Boolean(ERROR_ACTIONS[code]?.length);
  const actions = ids.map((id) => normalizeAction(id));
  if (!known) {
    return actions.map((a) => ({ ...a, summary: `${a.summary} (error code: ${code})` }));
  }
  void ctx;
  return actions;
}

/** Registry entry for one canonical command name (`edit apply`) or family. */
export function familyOf(/** @type {string} */ command) {
  const name = String(command ?? '').trim().split(/\s+/)[0];
  return FAMILIES[name] ?? null;
}

/** Side effects of one family/subcommand (`readonly`, `candidate`, `task-draft`, `host-write`, `host-managed`). */
export function sideEffectsOf(/** @type {string} */ family, /** @type {string} */ subName) {
  const fam = FAMILIES[family];
  if (!fam) return null;
  const found = fam.subcommands.find((s) => s.name === subName);
  return found ? found.sideEffects : fam.sideEffects;
}

/** Example commands for one family/subcommand. */
export function examplesOf(/** @type {string} */ family, /** @type {string} */ subName) {
  const fam = FAMILIES[family];
  if (!fam) return [];
  return fam.subcommands.filter((s) => s.name === subName).flatMap((s) => s.examples);
}

/** All example commands in the registry. */
export function allExamples() {
  return Object.values(FAMILIES).flatMap((f) => f.subcommands.flatMap((s) => s.examples));
}

/** All action commands in the registry (only those invoking `openfilm`). */
export function actionCommands() {
  return Object.values(ACTIONS).map((a) => a.command).filter((c) => Boolean(c));
}

/**
 * Split an `openfilm ...` command template into its canonical family, subcommand and remaining arguments.
 * @param {string} command
 */
export function parseTargetOf(/** @type {string} */ command) {
  const tokens = String(command ?? '').trim().split(/\s+/).filter(Boolean);
  if (tokens[0] === 'openfilm') tokens.shift();
  const family = tokens[0] ?? '';
  const fam = FAMILIES[family];
  let subName = '';
  let rest = tokens.slice(1);
  if (fam) {
    const first = rest[0] ?? '';
    if (fam.subcommands.some((s) => s.name === first)) {
      subName = first;
      rest = rest.slice(1);
    } else if (fam.subcommands.some((s) => s.name === family)) {
      subName = family;
    }
  }
  return { family, sub: subName, args: rest };
}

/**
 * Render the help text for one family (or one subcommand of it) from the registry.
 * @param {string} family @param {{ sub?: string, run?: string }} [options]
 */
export function renderHelp(/** @type {string} */ family, { sub: subName, run = 'openfilm' } = {}) {
  const fam = FAMILIES[family];
  if (!fam) return '';
  const named = (/** @type {string} */ text) => text.replace(/\bopenfilm\b/g, run);
  const pick = subName ? fam.subcommands.filter((s) => s.name === subName) : fam.subcommands;
  const lines = [];
  if (family === 'plan' && !subName) {
    lines.push(named('openfilm plan show|check|answer|approve|reject|draft|candidates [options] [--json]'));
  } else if (family === 'review' && !subName) {
    lines.push(named('openfilm review [options] [--json] | waive | unwaive | status'));
  } else if (family === 'auto-edit') {
    lines.push(named('openfilm auto-edit doctor --project <path> [--json]'));
  } else if (family === 'edit' && !subName) {
    lines.push(named('openfilm edit <command> [options] [--json]'));
  } else if (family === 'trial' && !subName) {
    lines.push(named('openfilm trial <command> [options] [--json]'));
  } else if (family === 'task' && subName === 'review') {
    lines.push(named('openfilm task review run|assess|status [options] [--json]'));
  } else if (family === 'task' && subName === 'deliver') {
    lines.push(named('openfilm task deliver --task <taskId> --delivery-id <id> [--json]'));
  } else {
    const names = [...new Set(fam.subcommands.map((s) => s.name))];
    lines.push(named(`openfilm ${family} ${subName ?? `<${names.join('|')}>`} [options] [--json]`));
  }
  lines.push('', named(fam.summary));
  lines.push('', 'Commands:');
  const seen = new Set();
  for (const s of pick) {
    const key = `${s.name}|${s.usage}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(`  ${named(s.usage)}`);
    lines.push(`    ${s.summary}`);
    lines.push(`    side effects: ${s.sideEffects} · requires: ${s.requires}`);
    for (const detail of s.details ?? []) lines.push(`    ${named(detail)}`);
  }
  if (subName && pick.length === 0) {
    lines.push(`  (no subcommand "${subName}")`);
  }
  const examples = [...new Set(pick.flatMap((s) => s.examples))];
  if (examples.length) {
    lines.push('', 'Examples:');
    for (const ex of examples) lines.push(`  ${named(ex)}`);
  }
  if (family === 'edit' || family === 'trial') {
    lines.push('', 'Write flags: --base-hash, --base-rev, --op-id, --task, --task-id, --candidate-id, --confirm, --note, --dry-run, --json; --task-id is a deprecated alias of --task.');
  }
  lines.push('', 'Global flags: --json, --help.');
  lines.push('', `Exit status: ${EXIT_STD}.`);
  return lines.join('\n');
}
