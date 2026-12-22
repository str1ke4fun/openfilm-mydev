/**
 * Browser-safe pure helpers for auto-edit context delivery (SPEC-031 §5.2).
 *
 * No Node or Electron imports: the chat renderer can bundle this module for cursor preparation and idempotent commits,
 * while the Electron main process uses the same functions to assemble blocks and log deliveries. Preparation is pure
 * data work and never mutates cursor, skills or reminder state; only an explicit successful commit changes the store.
 */

export const CONTEXT_INITIAL_BUDGET = 4096;
export const CONTEXT_INCREMENTAL_BUDGET = 2048;
export const CONTEXT_MAX_IMAGES = 2;
export const CONTEXT_READ_TIMEOUT_MS = 300;
export const OPERATIONAL_LOG_KEEP_DAYS = 30;
export const MODEL_PAYLOAD_LOG_KEEP_DAYS = 7;

/** Same limits as the IPC prompt path: at most 20 pictures, each base64 value at most 8 MiB. */
export const PROMPT_IMAGES_MAX = 20;
export const PROMPT_IMAGE_MAX_CHARS = 8 * 1024 * 1024;
export const DEFAULT_IMAGE_TYPES = Object.freeze(['image/jpeg', 'image/png', 'image/webp']);

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const UTF8_ENCODER = new TextEncoder();

/** UTF-8 byte length of a string. @param {unknown} value */
export function utf8Bytes(value) {
  return UTF8_ENCODER.encode(String(value ?? '')).length;
}

/**
 * Cut `text` to at most `maxBytes` UTF-8 bytes without splitting a code point. Returns the clipped text and whether
 * anything was left out.
 * @param {unknown} text @param {number} maxBytes
 */
export function clipUtf8(text, maxBytes) {
  const source = String(text ?? '');
  const limit = Number.isFinite(Number(maxBytes)) ? Math.max(0, Math.floor(Number(maxBytes))) : 0;
  if (utf8Bytes(source) <= limit) return { text: source, trimmed: false };
  let out = '';
  let used = 0;
  for (const ch of source) {
    const size = utf8Bytes(ch);
    if (used + size > limit) break;
    out += ch;
    used += size;
  }
  return { text: out, trimmed: true };
}

/** Initial summaries get 4 KiB, incremental ones 2 KiB; an explicit budget can only lower that cap. */
export function contextBudget(context, { incremental = false } = {}) {
  const inc = context?.incremental === true || incremental === true;
  const cap = inc ? CONTEXT_INCREMENTAL_BUDGET : CONTEXT_INITIAL_BUDGET;
  const asked = Number(context?.budget);
  return Number.isFinite(asked) && asked > 0 ? Math.min(cap, Math.floor(asked)) : cap;
}

/** A stable cursor key separated by project, task, conversation and the actual harness session id. */
export function contextCursorKey({
  projectId = '',
  taskId = '',
  conversation = '',
  sessionId = '',
} = {}) {
  return JSON.stringify([String(projectId ?? ''), String(taskId ?? ''), String(conversation ?? ''), String(sessionId ?? '')]);
}

export function emptyContextStore() {
  return { cursors: {}, deliveries: {} };
}

function normaliseStore(store) {
  if (!isRecord(store)) return emptyContextStore();
  return {
    cursors: isRecord(store.cursors) ? store.cursors : {},
    deliveries: isRecord(store.deliveries) ? store.deliveries : {},
  };
}

/**
 * Plan a context read without touching the store. `rebuild` forces an initial full summary (session resume failure or
 * a model channel change) by ignoring the stored cursor for this request.
 */
export function planContextRequest({ store, key, turnSeq = 0, rebuild = false } = {}) {
  const state = normaliseStore(store);
  const saved = key && isRecord(state.cursors[key]) ? state.cursors[key] : null;
  const cursor = !rebuild && typeof saved?.cursor === 'string' && saved.cursor ? saved.cursor : null;
  const seq = Number.isFinite(Number(turnSeq)) ? Number(turnSeq) : 0;
  return {
    key: typeof key === 'string' ? key : '',
    turnSeq: seq,
    cursor,
    incremental: Boolean(cursor),
    rebuild: rebuild === true,
    ...(rebuild && saved?.cursor ? { resetReason: 'rebuild' } : {}),
  };
}

/** Query string for `GET /api/projects/{id}/context`. Only the first request adds no `since`. */
export function buildContextQuery({
  cursor = null,
  budget = CONTEXT_INITIAL_BUDGET,
  sinceBudget = CONTEXT_INCREMENTAL_BUDGET,
  taskId = null,
  target = null,
  view = 'project',
} = {}) {
  const params = new URLSearchParams();
  if (view) params.set('view', String(view));
  if (taskId != null && taskId !== '') params.set('task', String(taskId));
  if (target != null && target !== '') params.set('target', String(target));
  params.set('budget', String(budget));
  params.set('sinceBudget', String(sinceBudget));
  if (typeof cursor === 'string' && cursor) params.set('since', cursor);
  return params.toString();
}

/** Decode either the route envelope or a raw projectContext result. */
export function readContextResponse(payload) {
  if (!isRecord(payload)) return null;
  const data = isRecord(payload.data) ? payload.data : payload;
  const project = isRecord(data.project) ? data.project : null;
  const summary = typeof data.summary === 'string' ? data.summary : null;
  if (summary === null && !Array.isArray(data.attachmentRefs)) return null;
  return {
    summary: summary ?? '',
    snapshotId: typeof data.snapshotId === 'string'
      ? data.snapshotId
      : typeof project?.snapshotId === 'string' ? project.snapshotId : null,
    attachmentRefs: Array.isArray(data.attachmentRefs) ? data.attachmentRefs : [],
    omitted: Number.isFinite(Number(data.omitted)) ? Number(data.omitted) : 0,
    cursor: typeof data.cursor === 'string' && data.cursor ? data.cursor : null,
    resetReason: typeof data.resetReason === 'string' && data.resetReason ? data.resetReason : null,
    status: typeof payload.status === 'string' ? payload.status : typeof data.status === 'string' ? data.status : 'ok',
  };
}

/** Persist a cursor only when it belongs to the latest turn sequence. Pure: returns a new store. */
export function commitContextCursor(store, { key, turnSeq = 0, cursor, snapshotId = null, resetReason = null } = {}) {
  const base = normaliseStore(store);
  if (typeof key !== 'string' || !key || typeof cursor !== 'string' || !cursor) {
    return { store: base, committed: false, reason: 'no-cursor' };
  }
  const seq = Number.isFinite(Number(turnSeq)) ? Number(turnSeq) : 0;
  const previous = isRecord(base.cursors[key]) ? base.cursors[key] : null;
  if (previous && Number.isFinite(Number(previous.turnSeq))) {
    const previousSeq = Number(previous.turnSeq);
    if (previous.cursor === cursor && previous.snapshotId === snapshotId && seq === previousSeq) {
      return { store: base, committed: false, duplicate: true };
    }
    /* Equal or lower sequence cannot overwrite another response: concurrent or late acks must not roll back. */
    if (seq <= previousSeq) {
      return { store: base, committed: false, reason: 'stale' };
    }
  }
  const next = {
    ...base,
    cursors: {
      ...base.cursors,
      [key]: {
        cursor,
        snapshotId: snapshotId ?? null,
        turnSeq: seq,
        resetReason: resetReason ?? null,
      },
    },
  };
  return { store: next, committed: true, resetReason: resetReason ?? null };
}

const RESERVED_WIN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * A project-relative reference with no absolute path, drive, UNC, `..` traversal, Windows ADS stream, NUL or reserved
 * device name. This is a lexical prefilter only; file-backed callers must still check realpath containment and file
 * type against the filesystem.
 */
export function isSafeAttachmentRef(ref) {
  if (typeof ref !== 'string' || !ref || ref.includes('\0')) return false;
  const cleaned = ref.replace(/\\/g, '/');
  if (cleaned.startsWith('/') || /^[A-Za-z]:/.test(ref) || cleaned.startsWith('//')) return false;
  for (const part of cleaned.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') return false;
    if (part.includes(':')) return false;
    if (RESERVED_WIN.test(part.replace(/[. ]+$/, ''))) return false;
  }
  return true;
}

/**
 * Prepare an immutable delivery record. Does not read or write any session state, reminders or skills.
 * Accepted `context` fields: required `summary`, `snapshotId`, `attachmentRefs`, `omitted`, plus optional routing
 * fields supplied by the chat (`requestId`, `deliveryId`, `turnSeq`, `incremental`, `budget`, `cursor`, `cursorKey`,
 * `resetReason`, `taskId`, `turnId`).
 */
export function prepareContextDelivery({
  deliveryId,
  requestId = null,
  key = '',
  turnSeq = 0,
  context = null,
} = {}) {
  if (!isRecord(context)) return null;
  const incremental = context.incremental === true;
  const budget = contextBudget(context, { incremental });
  const rawSummary = typeof context.summary === 'string' ? context.summary : '';
  const summaryBytes = utf8Bytes(rawSummary);
  const clipped = clipUtf8(rawSummary, budget);
  const attachmentRefs = (Array.isArray(context.attachmentRefs) ? context.attachmentRefs : [])
    .map((ref) => (typeof ref === 'string' ? ref : isRecord(ref) ? (ref.ref ?? ref.path ?? ref.src ?? ref.file ?? null) : null))
    .filter((ref) => isSafeAttachmentRef(ref))
    .filter((ref) => ref.length <= 4096)
    .filter((ref, index, all) => all.indexOf(ref) === index)
    .slice(0, CONTEXT_MAX_IMAGES);
  const seq = Number.isFinite(Number(turnSeq))
    ? Number(turnSeq)
    : Number.isFinite(Number(context.turnSeq)) ? Number(context.turnSeq) : 0;
  const omitted = Number.isFinite(Number(context.omitted)) ? Number(context.omitted) : 0;
  return {
    deliveryId: typeof deliveryId === 'string' && deliveryId
      ? deliveryId
      : typeof context.deliveryId === 'string' ? context.deliveryId : '',
    requestId: typeof requestId === 'string' && requestId
      ? requestId
      : typeof context.requestId === 'string' ? context.requestId : null,
    key: typeof key === 'string' ? key : typeof context.key === 'string' ? context.key : '',
    turnSeq: seq,
    summary: clipped.text,
    summaryBytes,
    summaryTrimmed: clipped.trimmed,
    budget,
    incremental,
    snapshotId: typeof context.snapshotId === 'string' && context.snapshotId ? context.snapshotId : null,
    attachmentRefs,
    omitted,
    cursorAfter: typeof context.cursor === 'string' && context.cursor
      ? context.cursor
      : typeof context.cursorAfter === 'string' && context.cursorAfter ? context.cursorAfter : null,
    cursorKey: typeof context.cursorKey === 'string' && context.cursorKey ? context.cursorKey : null,
    resetReason: typeof context.resetReason === 'string' && context.resetReason ? context.resetReason : null,
    taskId: typeof context.taskId === 'string' && context.taskId ? context.taskId : null,
    turnId: typeof context.turnId === 'string' && context.turnId ? context.turnId : null,
  };
}

/** Whether an outcome means the message actually reached the agent (or joined its running turn). */
export function isDeliverySent(outcome) {
  if (!isRecord(outcome)) return false;
  if (outcome.kind === 'prompt') return outcome.ok === true;
  if (outcome.kind === 'steer') return outcome.ok !== false && outcome.outcome === 'injected';
  return false;
}

/**
 * Commit the cursor (if any) and delivery idempotency token. Pure: returns a new store plus what was committed.
 * Only a successful prompt or a confirmed `injected` steer commits; queued, failed and fallback outcomes leave the
 * store unchanged. Repeating a deliveryId is a no-op. An older turn sequence may mark its own delivery, but never
 * rolls a cursor backwards.
 */
export function commitContextDelivery(store, delivery, outcome) {
  const base = normaliseStore(store);
  if (!isRecord(delivery) || typeof delivery.deliveryId !== 'string' || !delivery.deliveryId) {
    return { store: base, committed: false, reason: 'no-delivery' };
  }
  const id = delivery.deliveryId;
  const existing = isRecord(base.deliveries[id]) ? base.deliveries[id] : null;
  if (existing) {
    return {
      store: base,
      committed: false,
      duplicate: true,
      cursorUpdated: false,
      delivery: existing,
    };
  }
  if (!isDeliverySent(outcome)) {
    return { store: base, committed: false, reason: 'not-sent' };
  }
  const deliveries = {
    ...base.deliveries,
    [id]: {
      key: delivery.key ?? null,
      turnSeq: delivery.turnSeq ?? 0,
      snapshotId: delivery.snapshotId ?? null,
      attachmentRefs: Array.isArray(delivery.attachmentRefs)
        ? delivery.attachmentRefs.filter((ref) => typeof ref === 'string')
        : [],
      status: 'committed',
      kind: outcome.kind,
      outcome: outcome.outcome ?? null,
    },
  };
  let cursors = base.cursors;
  let cursorUpdated = false;
  let cursorReason = null;
  let staleCursor = false;
  if (delivery.cursorKey && delivery.cursorAfter) {
    const cursorResult = commitContextCursor(
      { cursors, deliveries },
      {
        key: delivery.cursorKey,
        turnSeq: delivery.turnSeq,
        cursor: delivery.cursorAfter,
        snapshotId: delivery.snapshotId,
        resetReason: delivery.resetReason,
      },
    );
    cursors = cursorResult.store.cursors;
    cursorUpdated = cursorResult.committed === true;
    cursorReason = cursorResult.reason ?? null;
    staleCursor = cursorResult.reason === 'stale';
  }
  return {
    store: { cursors, deliveries },
    committed: true,
    duplicate: false,
    cursorUpdated,
    staleCursor,
    ...(cursorReason ? { cursorReason } : {}),
    delivery: deliveries[id],
  };
}

/** Model-payload persistence is off unless the user explicitly enabled diagnostics. */
export function shouldPersistModelPayload(diagnostics) {
  if (diagnostics === true) return true;
  if (!isRecord(diagnostics)) return false;
  return diagnostics.diagnostics === true || diagnostics.developer === true;
}
