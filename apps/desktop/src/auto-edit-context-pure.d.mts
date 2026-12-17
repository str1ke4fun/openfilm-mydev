export const CONTEXT_INITIAL_BUDGET: number;
export const CONTEXT_INCREMENTAL_BUDGET: number;
export const CONTEXT_MAX_IMAGES: number;
export const CONTEXT_READ_TIMEOUT_MS: number;
export const OPERATIONAL_LOG_KEEP_DAYS: number;
export const MODEL_PAYLOAD_LOG_KEEP_DAYS: number;
export const PROMPT_IMAGES_MAX: number;
export const PROMPT_IMAGE_MAX_CHARS: number;
export const DEFAULT_IMAGE_TYPES: readonly string[];

export interface StoredCursor {
  cursor: string;
  snapshotId?: string | null;
  turnSeq?: number;
  resetReason?: string | null;
}

export interface ContextStore {
  cursors: Record<string, StoredCursor>;
  deliveries: Record<string, unknown>;
}

export interface PreparedContextDelivery {
  deliveryId: string;
  requestId: string | null;
  key: string;
  turnSeq: number;
  summary: string;
  summaryBytes: number;
  summaryTrimmed: boolean;
  budget: number;
  incremental: boolean;
  snapshotId: string | null;
  attachmentRefs: string[];
  omitted: number;
  cursorAfter: string | null;
  cursorKey: string | null;
  resetReason: string | null;
  taskId: string | null;
  turnId: string | null;
}

export function utf8Bytes(value: unknown): number;
export function clipUtf8(text: unknown, maxBytes: number): { text: string; trimmed: boolean };
export function contextBudget(context: unknown, options?: { incremental?: boolean }): number;
export function contextCursorKey(input?: {
  projectId?: string;
  taskId?: string | null;
  conversation?: string;
  sessionId?: string | null;
}): string;
export function emptyContextStore(): ContextStore;
export function planContextRequest(input?: {
  store?: unknown;
  key?: string;
  turnSeq?: number;
  rebuild?: boolean;
}): {
  key: string;
  turnSeq: number;
  cursor: string | null;
  incremental: boolean;
  rebuild: boolean;
  resetReason?: string;
};
export function buildContextQuery(input?: {
  cursor?: string | null;
  budget?: number;
  sinceBudget?: number;
  taskId?: string | null;
  target?: string | null;
  view?: string;
}): string;
export interface DecodedContext {
  summary: string;
  snapshotId: string | null;
  attachmentRefs: unknown[];
  omitted: number;
  cursor: string | null;
  resetReason: string | null;
  status: string;
}
export function readContextResponse(payload: unknown): DecodedContext | null;
export function commitContextCursor(store: unknown, input?: {
  key?: string;
  turnSeq?: number;
  cursor?: string;
  snapshotId?: string | null;
  resetReason?: string | null;
}): {
  store: ContextStore;
  committed: boolean;
  duplicate?: boolean;
  reason?: string;
  resetReason?: string | null;
};
export function isSafeAttachmentRef(ref: unknown): boolean;
export function prepareContextDelivery(input?: {
  deliveryId?: string;
  requestId?: string | null;
  key?: string;
  turnSeq?: number;
  context?: Record<string, any> | null;
}): PreparedContextDelivery | null;
export function isDeliverySent(outcome: unknown): boolean;
export function commitContextDelivery(store: unknown, delivery: PreparedContextDelivery | Record<string, any> | null, outcome: unknown): {
  store: ContextStore;
  committed: boolean;
  duplicate?: boolean;
  cursorUpdated?: boolean;
  staleCursor?: boolean;
  reason?: string;
  cursorReason?: string;
  delivery?: unknown;
};
export function shouldPersistModelPayload(diagnostics: unknown): boolean;
