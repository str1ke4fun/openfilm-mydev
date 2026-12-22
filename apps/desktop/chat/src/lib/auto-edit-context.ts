/**
 * The chat's side of auto-edit context delivery (SPEC-031 §5.2).
 *
 * Context is fetched at send time from Studio's same-origin context route after the agent session and its options
 * are settled. Reading and preparing it is pure data work: the cursor store is only written after the message was
 * actually sent (prompt success) or joined the running turn (steer `injected`). A slow or unavailable route never
 * blocks the send: the original words and reminders go out and the turn carries a notice with a re-query entry.
 */
import {
  CONTEXT_INCREMENTAL_BUDGET,
  CONTEXT_INITIAL_BUDGET,
  CONTEXT_READ_TIMEOUT_MS,
  buildContextQuery,
  commitContextDelivery,
  contextCursorKey,
  emptyContextStore,
  planContextRequest,
  prepareContextDelivery,
  readContextResponse,
} from '../../../src/auto-edit-context-pure.mjs';
import type { PromptContext } from './desktop-bridge';

const STORAGE_KEY = 'openfilm.auto-edit-context.v1';
const DELIVERIES_KEPT = 200;

interface StoredCursor {
  cursor: string;
  snapshotId: string | null;
  turnSeq: number;
  resetReason: string | null;
}

interface ContextStore {
  cursors: Record<string, StoredCursor>;
  deliveries: Record<string, unknown>;
}

export type TurnContextStatus = 'ok' | 'timeout' | 'unavailable';

export interface ContextCommitOutcome {
  kind: 'prompt' | 'steer';
  ok: boolean;
  outcome?: string;
}

export interface ContextCommitResult {
  committed: boolean;
  duplicate: boolean;
  cursorUpdated: boolean;
  staleCursor: boolean;
  reason?: string;
}

/** The prepared delivery plus its explicit, idempotent commit; holding it changes no state. */
export interface PreparedTurnContext {
  context: PromptContext | null;
  status: TurnContextStatus;
  requestId: string;
  deliveryId: string;
  commit(outcome: ContextCommitOutcome): ContextCommitResult;
}

export interface PrepareTurnContextOptions {
  /** Studio's project id (not the folder path): the context route is `/api/projects/{id}/context`. */
  studioProjectId: string | null | undefined;
  conversation: string;
  /** The actual harness session id once the session started or resumed. */
  harnessSessionId: string | null | undefined;
  turnId: string;
  turnSeq: number;
  kind: 'prompt' | 'steer';
  taskId?: string | null;
  /** Session resume failure or model channel change: ignore the stored cursor and rebuild a full short summary. */
  rebuild?: boolean;
  timeoutMs?: number;
}

function storageOrNull(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function readStore(storage: Storage | null = storageOrNull()): ContextStore {
  if (!storage) return emptyContextStore() as ContextStore;
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return emptyContextStore() as ContextStore;
    const parsed = JSON.parse(raw) as Partial<ContextStore> | null;
    if (!parsed || typeof parsed !== 'object') return emptyContextStore() as ContextStore;
    return {
      cursors: parsed.cursors && typeof parsed.cursors === 'object' ? parsed.cursors : {},
      deliveries: parsed.deliveries && typeof parsed.deliveries === 'object' ? parsed.deliveries : {},
    };
  } catch {
    return emptyContextStore() as ContextStore;
  }
}

function writeStore(store: ContextStore, storage: Storage | null = storageOrNull()): void {
  if (!storage) return;
  try {
    const ids = Object.keys(store.deliveries);
    const deliveries = ids.length > DELIVERIES_KEPT
      ? Object.fromEntries(ids.slice(-DELIVERIES_KEPT).map((id) => [id, store.deliveries[id]]))
      : store.deliveries;
    storage.setItem(STORAGE_KEY, JSON.stringify({ cursors: store.cursors, deliveries }));
  } catch {
    /* storage unavailable or full: the send must still succeed */
  }
}

function randomId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch { /* fall back below */ }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function unavailable(status: TurnContextStatus, requestId: string, deliveryId: string): PreparedTurnContext {
  const none = (): ContextCommitResult => ({ committed: false, duplicate: false, cursorUpdated: false, staleCursor: false, reason: 'no-context' });
  return { context: null, status, requestId, deliveryId, commit: none };
}

/**
 * Read and prepare this turn's context. Nothing is written to the cursor store here: `commit` must be called only
 * after the prompt actually succeeded or steer answered `injected`.
 */
export async function prepareTurnContext({
  studioProjectId,
  conversation,
  harnessSessionId,
  turnId,
  turnSeq,
  kind,
  taskId = null,
  rebuild = false,
  timeoutMs = CONTEXT_READ_TIMEOUT_MS,
}: PrepareTurnContextOptions): Promise<PreparedTurnContext> {
  const requestId = randomId();
  const deliveryId = `${turnId}:${turnSeq}:${kind}`;
  if (typeof studioProjectId !== 'string' || !studioProjectId) return unavailable('unavailable', requestId, deliveryId);

  const cursorKey = contextCursorKey({
    projectId: studioProjectId,
    taskId: taskId ?? '',
    conversation,
    sessionId: harnessSessionId ?? '',
  });
  const store = readStore();
  const plan = planContextRequest({ store, key: cursorKey, turnSeq, rebuild });
  const query = buildContextQuery({
    cursor: plan.cursor,
    budget: CONTEXT_INITIAL_BUDGET,
    sinceBudget: CONTEXT_INCREMENTAL_BUDGET,
    taskId,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  let payload: unknown;
  try {
    const res = await fetch(`/api/projects/${encodeURIComponent(studioProjectId)}/context?${query}`, { signal: controller.signal });
    if (!res.ok) return unavailable('unavailable', requestId, deliveryId);
    payload = await res.json();
  } catch {
    return unavailable(controller.signal.aborted ? 'timeout' : 'unavailable', requestId, deliveryId);
  } finally {
    clearTimeout(timer);
  }

  const decoded = readContextResponse(payload);
  if (!decoded || typeof decoded.summary !== 'string') return unavailable('unavailable', requestId, deliveryId);

  /* An incompatible cursor falls back to a full summary under the initial 4 KiB budget, tagged with resetReason. */
  const resetReason = decoded.resetReason ?? (plan.rebuild ? plan.resetReason ?? null : null);
  const incremental = plan.incremental && !resetReason;
  const delivery = prepareContextDelivery({
    deliveryId,
    requestId,
    key: cursorKey,
    turnSeq,
    context: {
      summary: decoded.summary,
      snapshotId: decoded.snapshotId,
      attachmentRefs: decoded.attachmentRefs,
      omitted: decoded.omitted,
      cursor: decoded.cursor,
      cursorKey,
      incremental,
      budget: incremental ? CONTEXT_INCREMENTAL_BUDGET : CONTEXT_INITIAL_BUDGET,
      resetReason,
      taskId,
      turnId,
    },
  });
  if (!delivery) return unavailable('unavailable', requestId, deliveryId);

  /* Cast: the prepared record carries every PromptContext field plus its routing metadata. */
  const context = delivery as unknown as PromptContext;
  return {
    context,
    status: 'ok',
    requestId,
    deliveryId,
    commit(outcome: ContextCommitOutcome): ContextCommitResult {
      /* Re-read at commit time: concurrent responses commit in acknowledgement order, ordered by turn sequence. */
      const result = commitContextDelivery(readStore(), delivery, outcome);
      if (result.committed) writeStore(result.store as ContextStore);
      return {
        committed: result.committed === true,
        duplicate: result.duplicate === true,
        cursorUpdated: result.cursorUpdated === true,
        staleCursor: result.staleCursor === true,
        ...(result.reason ? { reason: result.reason } : {}),
      };
    },
  };
}
