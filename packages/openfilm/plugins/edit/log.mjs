// @ts-check
/**
 * `.film/ops.jsonl` view (SPEC-024 §5.4): read the authoritative ledger for `edit log`, idempotency lookups and
 * `edit undo`. Writing stays in the shared `commitFilm` service; this module only reads.
 */
import { AutoEditError } from '../../src/auto-edit/core.mjs';
import { opsHashOf } from '../../src/auto-edit/edits.mjs';
import { readOpsLedger } from '../../src/auto-edit/commit.mjs';

export { opsHashOf };

/** Read the ledger: `{events, corrupted, raw}` (corrupt ledger -> `reconcile-required`). @param {string} root */
export async function readEditLog(root) {
  const ledger = await readOpsLedger(root);
  if (ledger.corrupted) {
    throw new AutoEditError('reconcile-required', 'the ops ledger is corrupt; reconcile before editing', {
      exitCode: 1, where: '.film/ops.jsonl', data: { code: 'reconcile-required', reason: 'ledger-corrupt', corrupted: ledger.corrupted },
    });
  }
  return { events: ledger.events ?? [], raw: ledger.raw ?? '' };
}

/** Find an authoritative commit/undo event by opId. @param {string} root @param {string} opId */
export async function findEditEvent(root, opId) {
  const { events } = await readEditLog(root);
  return events.find((event) => event?.opId === opId && ['commit', 'undo'].includes(event.kind ?? 'commit')) ?? null;
}

/** Compact ledger line for human `edit log` output. @param {any} event */
export function formatEvent(event) {
  const at = event.at ?? '';
  const kind = event.kind ?? 'commit';
  const actor = event.actor ?? 'user';
  const rev = event.filmRev ? ` rev ${event.filmRev}` : '';
  const undo = kind === 'undo' && event.undoOf ? ` undo-of ${event.undoOf}` : '';
  const destructive = Array.isArray(event.destructive) && event.destructive.length ? ` destructive(${event.destructive.length})` : '';
  return `${at} ${kind} ${event.opId}${undo} by ${actor}${rev}${destructive}`;
}

/** Human `edit log` output (oldest first). @param {any} events */
export function formatLog(events) {
  const lines = (Array.isArray(events) ? events : []).map(formatEvent);
  return lines.length ? lines.join('\n') : 'no operations recorded';
}

/** The json view of a ledger event for `edit log --json`. @param {any} event */
export function eventView(event) {
  return {
    opId: event.opId,
    kind: event.kind ?? 'commit',
    ...(event.undoOf ? { undoOf: event.undoOf } : {}),
    at: event.at ?? null,
    actor: event.actor ?? null,
    taskId: event.taskId ?? null,
    candidateId: event.candidateId ?? null,
    policyRev: event.policyRev ?? null,
    authorizationRef: event.authorizationRef ?? null,
    baseHash: event.baseHash ?? event.beforeHash ?? null,
    filmHash: event.filmHash ?? event.afterHash ?? null,
    filmRev: event.filmRev ?? null,
    requestHash: event.requestHash ?? null,
    opsHash: event.opsHash ?? null,
    destructive: Array.isArray(event.destructive) ? event.destructive : [],
    decision: event.decision ?? null,
    note: event.note ?? null,
    affectedRanges: event.affectedRanges ?? [],
  };
}
