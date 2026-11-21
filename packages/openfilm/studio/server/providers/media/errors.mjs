// @ts-check
/**
 * One error vocabulary for every media provider (contract §8.4): what went wrong, whether trying another candidate can
 * help, and whether a service already accepted the task. Messages are redacted here, so no caller has to remember that
 * keys, bearer tokens and signed URL queries never leave the process.
 */

/**
 * A media failure with a stable code. `accepted` is set when a service took the job (or may have): after that the only
 * safe action is to resume that job, never to submit the same request to another provider.
 */
export class MediaError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ retryable?: boolean, accepted?: boolean, status?: number, cause?: unknown, [extra: string]: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'MediaError';
    this.code = code;
    if (options.retryable !== undefined) this.retryable = options.retryable;
    if (options.accepted !== undefined) this.accepted = options.accepted;
    if (options.status !== undefined) this.status = options.status;
    const { retryable: _r, accepted: _a, status: _s, cause: _c, ...extra } = options;
    Object.assign(this, extra);
  }
}

/** The codes a media failure can have. */
export const MEDIA_CODES = new Set([
  'auth', 'invalid-request', 'moderation', 'rate-limited', 'quota', 'balance', 'server-error', 'unreachable',
  'timeout', 'cancelled', 'not-found', 'job-in-flight', 'confirmation-required', 'cost-exceeded', 'privacy-violation',
  'capability-mismatch', 'unsupported-api', 'provider-missing', 'provider-disabled', 'key-missing', 'model-missing',
  'model-unavailable', 'model-unknown', 'circuit-open', 'no-route', 'fallback-exhausted', 'unsupported',
]);

/** Errors another candidate cannot fix: the request, the account or the privacy boundary is wrong. */
export const NON_FALLBACK_CODES = new Set([
  'invalid-request', 'auth', 'moderation', 'capability-mismatch', 'confirmation-required', 'cost-exceeded',
  'privacy-violation', 'job-in-flight', 'balance', 'quota', 'cancelled',
]);

/** Codes worth trying elsewhere when a route is `retryable`. */
const RETRYABLE_CODES = new Set(['rate-limited', 'server-error', 'unreachable', 'timeout']);

const TOKEN_PREFIX = /\b(?:sk|rk|pk|gsk|fal|tvly|xai|hf|AIza)[-_][A-Za-z0-9_-]{8,}\b/g;
const BEARER = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const AUTHORIZATION = /(\bauthorization\s*[:=]\s*)(?!\[redacted\]|Bearer\s+\[redacted\])["']?[^\s,;"']+/gi;
const ASSIGNMENT = /(\b(?:api[_-]?key|access[_-]?key|key|token|secret|password)\s*[:=]\s*)["']?[^\s&"',;}]+/gi;
const SIGNED_QUERY = /([?&](?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Goog-Signature|X-Goog-Credential|Signature|sig|token|key|api[_-]?key|Expires|Policy)=)[^&\s"']+/gi;
const URL_CREDENTIALS = /\b(https?:\/\/)[^/\s@]+@/gi;

/**
 * Whatever must never be logged, receipted or shown: key-shaped values, bearer tokens, Authorization headers, URL
 * credentials and the query of a signed address.
 * @param {unknown} value @returns {string}
 */
export function redact(value) {
  return String(value ?? '')
    .replace(BEARER, '$1 [redacted]')
    .replace(AUTHORIZATION, '$1[redacted]')
    .replace(TOKEN_PREFIX, '[redacted]')
    .replace(ASSIGNMENT, '$1[redacted]')
    .replace(SIGNED_QUERY, '$1[redacted]')
    .replace(URL_CREDENTIALS, '$1[redacted]@');
}

const statusOf = (/** @type {any} */ e) => {
  const value = Number(e?.status ?? e?.statusCode ?? e?.response?.status ?? e?.httpStatus);
  return Number.isFinite(value) && value >= 100 ? value : undefined;
};

const textOf = (/** @type {any} */ e) => {
  const parts = [e?.message, e?.body, e?.text, e?.detail, e?.reason].filter((v) => typeof v === 'string' && v);
  return parts.join(' ');
};

const MODERATION = /moderation|content[ _-]?polic|safety system|flagged|blocked by|nsfw|not allowed to generate/i;
const QUOTA = /insufficient[ _-]?quota|quota[ _-]?exceeded|out of quota|quota exhausted/i;
const BALANCE = /insufficient[ _-]?(?:credits|balance)|exhausted balance|credit balance|out of balance|payment required|top up/i;
const NETWORK = /ECONNREFUSED|ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|EPIPE|ENETUNREACH|fetch failed|network error|socket hang up/i;

/** The code a status and body imply when the caller did not name one. */
function codeOf(/** @type {number | undefined} */ status, /** @type {string} */ text, /** @type {any} */ e) {
  if (MODERATION.test(text)) return 'moderation';
  if (QUOTA.test(text)) return 'quota';
  if (BALANCE.test(text)) return 'balance';
  if (status === 401 || status === 403) return 'auth';
  if (status === 402) return 'balance';
  if (status === 429) return 'rate-limited';
  if (status === 400 || status === 422) return 'invalid-request';
  if (status === 404) return 'not-found';
  if (status === 409) return 'job-in-flight';
  if (status === 451) return 'moderation';
  if (status !== undefined && status >= 500) return 'server-error';
  if (e?.name === 'AbortError' || e?.name === 'TimeoutError' || e?.code === 'ABORT_ERR') {
    return e?.name === 'TimeoutError' ? 'timeout' : 'cancelled';
  }
  if (NETWORK.test(text) || ['ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE', 'ENETUNREACH'].includes(e?.code)) {
    return 'unreachable';
  }
  return 'unsupported';
}

/**
 * Any thrown thing as a media error: `{ code, message, retryable, accepted }`. A code the caller set is kept; a status
 * (401/403, 402, 429, 5xx, …) or known body phrase supplies one otherwise. The message is redacted.
 * @param {unknown} error @returns {MediaError & { status?: number }}
 */
export function normalizeMediaError(error) {
  const e = /** @type {any} */ (error);
  if (e instanceof MediaError && e.retryable !== undefined && e.message === redact(e.message)) {
    return /** @type {MediaError & { status?: number }} */ (e);
  }
  const status = statusOf(e);
  const text = redact(textOf(e));
  const named = typeof e?.code === 'string' && e.code ? e.code : null;
  let code = named && MEDIA_CODES.has(named) ? named : null;
  if (code === null) code = codeOf(status, text, e);
  if (code === 'unsupported') code = 'unsupported-api';

  const accepted = e?.accepted === true || e?.mediaUncertain === true;
  let retryable = typeof e?.retryable === 'boolean' ? e.retryable : RETRYABLE_CODES.has(code);
  if (!retryable && code === 'rate-limited') retryable = true;

  const message = text || (/** @type {Record<string, string>} */ ({
    auth: 'The service did not accept the key.',
    'rate-limited': 'The service is rate-limiting this account.',
    quota: 'The account has no quota left.',
    balance: 'The account has no balance left.',
    'server-error': 'The service is not answering right now.',
    unreachable: 'The service could not be reached.',
    'invalid-request': 'The service refused this request.',
    moderation: 'The service refused this content.',
    'job-in-flight': 'The service already accepted this task.',
    'unsupported-api': 'This provider protocol is not supported.',
  })[String(code)] ?? 'The media request failed.');

  return new MediaError(code, message, { ...(status !== undefined ? { status } : {}), retryable, accepted, cause: error });
}

/**
 * The task was accepted (checkpointed) and then failed: it may have completed and been paid for, so the next step is to
 * resume it, never to submit it elsewhere.
 * @param {{ provider: string, model: string }} candidate
 * @param {import('./types.mjs').Attempt} attempt
 * @param {unknown} error
 */
export function recoverable(candidate, attempt, error) {
  const why = error instanceof Error ? error.message : String(error ?? '');
  return new MediaError('job-in-flight',
    redact(`${candidate.provider}/${candidate.model} accepted this task; it may already be complete and paid. Resume it instead of submitting again${why ? `: ${why}` : '.'}`),
    { retryable: false, accepted: true, recoverable: true, candidate, attempt, cause: error });
}

/**
 * No candidate worked. The message names every attempt's reason, so a receipt or a person can read both.
 * @param {{ provider: string, model: string } | null} candidate
 * @param {import('./types.mjs').Attempt[]} attempts
 * @param {{ capability?: string, diagnostics?: import('./types.mjs').RouteDiagnostic[] }} [plan]
 */
export function exhausted(candidate, attempts, plan = {}) {
  const why = attempts.map((a) => `${a.provider}/${a.model}: ${a.code ?? a.status}${a.message ? ` (${a.message})` : ''}`).join('; ');
  return new MediaError('fallback-exhausted', redact(`No media candidate could run.${why ? ` ${why}` : ''}`), {
    retryable: false,
    candidate,
    attempts,
    ...(plan.capability ? { capability: plan.capability } : {}),
    ...(plan.diagnostics ? { diagnostics: plan.diagnostics } : {}),
  });
}

/**
 * There was no usable candidate at all (or none at this privacy/cost boundary). The diagnostics say why each was
 * skipped.
 * @param {string} capability
 * @param {import('./types.mjs').RouteDiagnostic[]} [diagnostics]
 * @param {string} [detail]
 */
export function noRoute(capability, diagnostics = [], detail) {
  const why = diagnostics.map((d) => d.detail || d.code).filter(Boolean).join('; ');
  return new MediaError('no-route', redact(detail ?? `No usable ${capability} candidate.${why ? ` ${why}` : ''}`), {
    retryable: false,
    capability,
    diagnostics,
  });
}
