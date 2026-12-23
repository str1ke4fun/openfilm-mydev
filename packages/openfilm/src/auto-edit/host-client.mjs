// @ts-check
/**
 * CLI-side host client for OpenFilm Studio (SPEC-032 §5.2).
 *
 * Controlled writes have ONE execution path: the CLI discovers Studio on loopback, binds the local project to the
 * Studio project id, and sends the complete business request to the Studio route (`auto-edit/edit/apply`,
 * `auto-edit/edit/undo`, ...). Studio computes the diff/guard/delegation/shared transaction/receipt; the CLI only
 * displays the answer. `authorize()` exists ONLY for dry-run/capability probes: a real-write action is refused with
 * `host-request-required` before any HTTP request, so writes cannot accidentally bypass the Studio transaction.
 *
 * Discovery contract (exact):
 *   - Read `<home>/run.json` (the injected `home`, never an implicit real `~/.openfilm` in tests). If it exists it must
 *     parse, name a live `pid` (when present), and carry a loopback-only http(s) `origin`; otherwise the failure is
 *     `host-unavailable` with `details.reason` `'no-host'` (corrupt/stale/unreadable) or `'non-loopback'`.
 *   - With no run.json, fall back to `http://127.0.0.1:${OPENFILM_STUDIO_PORT || 4747}`. `OPENFILM_STUDIO_PORT` may
 *     only be an integer port 1..65535; any other value (a host, junk, out of range) is rejected and 4747 is used.
 *     `filmOrigin` and browser origins are never read as write targets, and no arbitrary URL env override exists.
 *   - `GET {origin}/api/health` with a short timeout (default 1500ms) must answer JSON with
 *     `product: 'openfilm-studio'` and `home === sha256(studioHome())` (homeTag).
 *   - A health transport failure/timeout/non-2xx when run.json exists is reported as `details.reason: 'timeout'`
 *     (cause in `details.cause`); with no run.json, a connection failure/unreachable fallback is `'no-host'`, while a
 *     timeout or non-2xx answer on a listening fallback port is `'timeout'`. Wrong product/invalid health JSON is
 *     `'no-host'`. A different homeTag is `'home-mismatch'`.
 *   - Protocol negotiation (SPEC-032 §5.14): health `protocol` must name a protocol in the CLI's supported range
 *     (`openfilm.auto-edit/1`). `product`, `version` and `home` stay descriptive: the product version never substitutes
 *     for protocol negotiation. A missing, invalid or incompatible protocol does NOT make discovery fail; the host is
 *     reported with `protocolStatus` (`compatible` | `missing` | `invalid` | `incompatible`) and `protocolReason`
 *     (`protocol-missing` | `protocol-invalid` | `protocol-incompatible`). Read-only requests (GET/HEAD and dry-run
 *     bodies) continue; every host write fails closed with `host-protocol-incompatible` (exit 4) before any HTTP request
 *     and offers `upgrade-studio` / `upgrade-cli` / `run-auto-edit-doctor` recovery actions. `app` is optional and only
 *     describes whether Studio is desktop-managed: `app: false` can still be a valid HTTP host.
 *
 * Identity and secrets:
 *   - With a truthy `OPENFILM_AGENT`, prefer run.json's key when `keyKind === 'agent'`; else derive
 *     `agentKeyOf(studioKey())`. Without `OPENFILM_AGENT`, use the person `studioKey()`.
 *   - The key is sent ONLY in the `x-studio-key` header, never in a URL/query/argv/log/error/report/nextActions/
 *     warnings, and is stored only as a non-enumerable property so JSON serialization of host/report objects cannot
 *     leak it. Server/network error text is redacted against every known key (and its fragments are never emitted).
 *   - A 401 on a request made with the person key, when run.json carries `keyKind: 'agent'`, retries the exact same
 *     request once with the agent key and updates the client/report identity to `agent` / `run-json`.
 *
 * Route normalization:
 *   `request(route, body)` accepts project-relative routes. `auto-edit/...` and `context...` are used as given.
 *   Well-known auto-edit heads (`edit`, `tasks`, `trials`, `candidates`, `operations`, `reviews`, `delegation`,
 *   `experience`) without the `auto-edit/` prefix are prefixed with `auto-edit/` for convenience. Absolute URLs,
 *   `..`/`.` segments (including percent-encoded forms), backslashes, queries, fragments and whitespace are rejected
 *   with a `usage` error (exit 2). Callers that want the raw project-base rest after the project id can pass any
 *   other relative path unchanged.
 *
 * Error mapping from Studio (non-2xx or `{ok:false}`):
 *   - Network failure/timeout -> `host-unavailable` exit 1 retryable; target requests include the same-op-id receipt
 *     guidance and `data.opId`.
 *   - 401 -> `host-auth-failed` exit 4; 403 -> `authorization-required` exit 4 (upstream code/reason preserved in
 *     data); 404 project-missing -> `project-not-found`/`host-project-mismatch` exit 4.
 *   - Family mapping enforces: `base-stale`/`cursor-stale` exit 3 retryable; `preserve-hit`, `needs-confirm`,
 *     `over-budget`, `undo-blocked`, `baseline-required`, `authorization-required` exit 4. `needs-confirm` preserves
 *     `data.confirm` and offers `confirm-with-token`/rerun guidance.
 *   - Other statuses preserve the upstream code/exitCode when present; 5xx becomes `host-error` exit 1 retryable
 *     with the upstream code in `data.upstreamCode`; `plan-invalid` keeps its upstream exit code (fail-closed).
 *   - Idempotent retry: target requests retry once (option `{retries}`) on transient network/timeout errors using the
 *     exact same serialized body (including the same opId); HTTP errors and 4xx/5xx are never auto-retried.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { AutoEditError, STUDIO_API_PROTOCOL, findProjectRoot } from './core.mjs';
import { agentKeyOf, studioHome } from '../../studio/server/projects.mjs';

/** API protocol advertised by Studio health and understood by this CLI (SPEC-032 §5.14). */
export const HOST_PROTOCOL = STUDIO_API_PROTOCOL;
/** Protocols this CLI can negotiate, in preference order. */
export const SUPPORTED_PROTOCOLS = Object.freeze([HOST_PROTOCOL]);
export const PROTOCOL_NEXT_ACTIONS = Object.freeze(['upgrade-studio', 'upgrade-cli', 'run-auto-edit-doctor']);
export const PROTOCOL_ERROR_CODE = 'host-protocol-incompatible';
export const DEFAULT_STUDIO_PORT = 4747;
export const DISCOVERY_TIMEOUT_MS = 1500;
export const REQUEST_TIMEOUT_MS = 15000;

/** Stable, ordered nextActions for every discovery/unavailability error. */
export const HOST_UNAVAILABLE_NEXT_ACTIONS = Object.freeze(['start-studio', 'run-auto-edit-doctor', 'use-offline-candidate']);
export const HOST_AUTH_FAILED_NEXT_ACTIONS = Object.freeze(['run-auto-edit-doctor', 'check-studio-identity', 'set-openfilm-agent']);
export const HOST_PROJECT_MISMATCH_NEXT_ACTIONS = Object.freeze(['open-project-in-studio', 'run-auto-edit-doctor']);

const CLIENT_STATE = Symbol('openfilm.host-client.state');
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const AUTO_EDIT_HEADS = new Set(['edit', 'tasks', 'trials', 'candidates', 'operations', 'reviews', 'delegation', 'experience']);

let cachedPackageVersion = null;

/** CLI package version (reads package.json next to src/auto-edit, once). */
export function cliPackageVersion() {
  if (cachedPackageVersion === null) {
    try {
      const url = new URL('../../package.json', import.meta.url);
      const pkg = JSON.parse(readFileSync(url, 'utf8'));
      cachedPackageVersion = typeof pkg?.version === 'string' ? pkg.version : '0.0.0';
    } catch {
      cachedPackageVersion = '0.0.0';
    }
  }
  return cachedPackageVersion;
}

/** Classify the health `protocol` field: compatible, missing, invalid or incompatible (format is `name/version`). */
export function classifyProtocol(health) {
  const raw = health?.protocol;
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return { status: 'missing', reason: 'protocol-missing', protocol: null, supported: [...SUPPORTED_PROTOCOLS] };
  }
  if (typeof raw !== 'string') {
    return { status: 'invalid', reason: 'protocol-invalid', protocol: null, actual: raw, supported: [...SUPPORTED_PROTOCOLS] };
  }
  const protocol = raw.trim();
  if (!/^[a-z][a-z0-9.-]*\/[1-9]\d*$/.test(protocol)) {
    return { status: 'invalid', reason: 'protocol-invalid', protocol, supported: [...SUPPORTED_PROTOCOLS] };
  }
  if (SUPPORTED_PROTOCOLS.includes(protocol)) {
    return { status: 'compatible', reason: null, protocol, supported: [...SUPPORTED_PROTOCOLS] };
  }
  return { status: 'incompatible', reason: 'protocol-incompatible', protocol, supported: [...SUPPORTED_PROTOCOLS] };
}

/** Protocol status of a host object (discovered hosts carry it; raw host objects are classified from `protocol`). */
function protocolInfoOfHost(host) {
  if (host?.protocolStatus) {
    return {
      status: host.protocolStatus,
      reason: host.protocolReason ?? `protocol-${host.protocolStatus}`,
      protocol: host.protocol ?? null,
      supported: Array.isArray(host.supportedProtocols) ? [...host.supportedProtocols] : [...SUPPORTED_PROTOCOLS],
    };
  }
  const verdict = classifyProtocol(host);
  return { status: verdict.status, reason: verdict.reason, protocol: verdict.protocol, supported: verdict.supported };
}

/** Fail-closed error for a host write when the host protocol is missing, invalid or incompatible. */
function protocolBlockedError(host) {
  const info = protocolInfoOfHost(host);
  const origin = host?.origin ?? 'the host';
  const message = info.status === 'missing'
    ? `OpenFilm Studio at ${origin} does not advertise an API protocol; upgrade Studio or the CLI before writing (supported: ${info.supported.join(', ')})`
    : info.status === 'invalid'
      ? `OpenFilm Studio at ${origin} advertises an invalid API protocol; upgrade Studio or the CLI before writing (supported: ${info.supported.join(', ')})`
      : `OpenFilm Studio protocol ${info.protocol ?? '(unknown)'} is not compatible with this CLI (supported: ${info.supported.join(', ')}); upgrade Studio or the CLI before writing`;
  return new AutoEditError(PROTOCOL_ERROR_CODE, message, {
    exitCode: 4, retryable: false, where: 'host',
    expected: info.supported,
    actual: info.protocol,
    data: {
      code: PROTOCOL_ERROR_CODE,
      reason: info.reason,
      protocolStatus: info.status,
      protocol: info.protocol,
      supportedProtocols: info.supported,
      studioVersion: host?.version ?? null,
      details: { reason: info.reason, protocolStatus: info.status, protocol: info.protocol, supportedProtocols: info.supported },
      nextActions: [...PROTOCOL_NEXT_ACTIONS],
    },
  });
}

/** `sha256(studioHome())` as hex, computed over the exact home string supplied. */
function homeTagOf(home) {
  return createHash('sha256').update(home).digest('hex');
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessageOf(error) {
  if (error instanceof Error && typeof error.message === 'string') return error.message;
  if (typeof error === 'string') return error;
  try { return String(error); } catch { return 'unknown error'; }
}

function isTimeoutError(error) {
  if (!error || typeof error !== 'object') return false;
  const name = /** @type {any} */ (error).name;
  const code = /** @type {any} */ (error).code;
  return name === 'TimeoutError' || name === 'AbortError' || code === 'ETIMEDOUT' || code === 'ABORT_ERR';
}

function timeoutError() {
  const error = new Error('the request timed out');
  error.name = 'TimeoutError';
  /** @type {any} */ (error).code = 'ETIMEDOUT';
  return error;
}

/**
 * Read or create `<home>/key` using Studio's algorithm (48 lowercase hex), without consulting process.env so an
 * injected home never touches the real ~/.openfilm.
 */
function studioKeyAt(home, { create = true } = {}) {
  const file = `${home}${sep}key`;
  try {
    const key = readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{48}$/.test(key)) return key;
  } catch { /* none yet */ }
  if (!create) return null;
  const key = randomBytes(24).toString('hex');
  mkdirSync(home, { recursive: true });
  writeFileSync(file, key, { mode: 0o600 });
  return key;
}

/** Redact known secrets (and raw fragments) from a string. */
function redactString(input, secrets) {
  if (typeof input !== 'string' || !input) return input;
  let out = input;
  for (const secret of secrets ?? []) {
    if (typeof secret !== 'string' || secret.length < 8) continue;
    if (out.includes(secret)) out = out.split(secret).join('[REDACTED]');
  }
  // Defense in depth: even a truncated echo of a 48-char key must not survive. Compare long hex-ish runs.
  out = out.replace(/[0-9a-fA-F]{32,}/g, (candidate) => {
    for (const secret of secrets ?? []) {
      if (typeof secret !== 'string' || secret.length < 8) continue;
      const tail = secret.slice(-8);
      if (candidate.includes(tail) || candidate === secret.slice(0, candidate.length)) return '[REDACTED]';
    }
    return candidate;
  });
  return out;
}

/** Recursively clone JSON-ish data while redacting every secret from strings. */
function redactDeep(value, secrets) {
  if (typeof value === 'string') return redactString(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, secrets));
  if (isRecord(value)) {
    /** @type {Record<string, any>} */
    const out = {};
    for (const [key, item] of Object.entries(value)) out[redactString(key, secrets)] = redactDeep(item, secrets);
    return out;
  }
  return value;
}

/** Define a non-enumerable secret property so JSON.stringify/report spreads never expose keys. */
function defineSecret(target, name, value) {
  Object.defineProperty(target, name, { value, enumerable: false, configurable: true, writable: true });
}

function resolveHome(options = {}) {
  if (typeof options.home === 'string' && options.home) return options.home;
  if (typeof options.env?.OPENFILM_HOME === 'string' && options.env.OPENFILM_HOME) return options.env.OPENFILM_HOME;
  return studioHome();
}

function defaultPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else; ESRCH means it is gone.
    return /** @type {any} */ (error)?.code === 'EPERM';
  }
}

/** Validate a loopback-only http(s) origin string; returns the normalized `origin` or null. */
function validateLoopbackOrigin(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  if (raw !== raw.trim()) return null;
  if (/[\s\u0000-\u001f\u007f\\]/.test(raw)) return null;
  if (!/^https?:\/\//i.test(raw)) return null;
  if (raw.includes('?') || raw.includes('#')) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (url.search || url.hash) return null;
  if (url.pathname !== '/' && url.pathname !== '') return null;
  const hostname = url.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostname)) return null;
  if (url.port) {
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  // Origin is scheme://host[:port]; URL.origin lowercases host and drops the trailing slash.
  return url.origin;
}

/** Integer port from OPENFILM_STUDIO_PORT; anything else falls back to 4747 (never a host). */
function fallbackPort(env) {
  const raw = env?.OPENFILM_STUDIO_PORT;
  let candidate = null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{1,5}$/.test(trimmed)) candidate = Number(trimmed);
  } else if (typeof raw === 'number') {
    candidate = raw;
  }
  if (Number.isInteger(candidate) && candidate >= 1 && candidate <= 65535) return candidate;
  return DEFAULT_STUDIO_PORT;
}

/** Build the typed `host-unavailable` error with non-empty nextActions and details.reason. */
export function hostUnavailable(reason, message, options = {}) {
  const details = {
    reason,
    ...(options.cause ? { cause: options.cause } : {}),
    ...(options.details && isRecord(options.details) ? options.details : {}),
  };
  const data = {
    ...(options.data && isRecord(options.data) ? options.data : {}),
    code: 'host-unavailable',
    reason,
    details,
    nextActions: [...(options.nextActions ?? HOST_UNAVAILABLE_NEXT_ACTIONS)],
  };
  return new AutoEditError('host-unavailable', message, {
    exitCode: 1,
    retryable: true,
    where: 'host',
    ...(options.expected !== undefined ? { expected: options.expected } : {}),
    ...(options.actual !== undefined ? { actual: options.actual } : {}),
    data,
  });
}

/** Read a fetch Response (real or injected) into `{ status, ok, json, text, parseError }`. */
async function readJsonResponse(res) {
  const anyRes = /** @type {any} */ (res);
  const status = Number(anyRes?.status ?? 0);
  const ok = typeof anyRes?.ok === 'boolean' ? anyRes.ok : status >= 200 && status < 300;
  try {
    if (typeof anyRes?.text === 'function') {
      const text = await anyRes.text();
      if (!text) return { status, ok, json: null, text: '', parseError: null };
      try { return { status, ok, json: JSON.parse(text), text, parseError: null }; }
      catch { return { status, ok, json: null, text, parseError: 'invalid JSON' }; }
    }
    if (typeof anyRes?.json === 'function') {
      const json = await anyRes.json();
      let text = '';
      try { text = JSON.stringify(json); } catch { /* cyclic injected object */ }
      return { status, ok, json, text, parseError: null };
    }
    if (typeof anyRes?.body === 'string') {
      try { return { status, ok, json: JSON.parse(anyRes.body), text: anyRes.body, parseError: null }; }
      catch { return { status, ok, json: null, text: anyRes.body, parseError: 'invalid JSON' }; }
    }
    return { status, ok, json: null, text: '', parseError: 'empty response' };
  } catch (error) {
    return { status, ok, json: null, text: '', parseError: errorMessageOf(error) };
  }
}

/** Origin of an http(s) URL, or null when it cannot be parsed. */
function originOfUrl(/** @type {string} */ value) {
  try {
    const parsed = new URL(value);
    return parsed.origin === 'null' ? null : parsed.origin;
  } catch { return null; }
}

/** Fetch with both an AbortSignal and a Promise.race deadline so injected fetchImpls that ignore signals time out. */
async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : REQUEST_TIMEOUT_MS;
  if (typeof fetchImpl !== 'function') {
    const error = new Error('no fetch implementation is available');
    error.name = 'FetchUnavailableError';
    throw error;
  }
  const controller = new AbortController();
  let timedOut = false;
  let timer;
  /** @type {any} */
  let signal = controller.signal;
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      const timeoutSignal = AbortSignal.timeout(ms);
      if (typeof AbortSignal.any === 'function') {
        try { signal = AbortSignal.any([controller.signal, timeoutSignal]); } catch { signal = timeoutSignal; }
      } else {
        signal = timeoutSignal;
      }
    }
  } catch { signal = controller.signal; }
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      try { controller.abort(); } catch { /* ignore */ }
      reject(timeoutError());
    }, ms);
  });
  try {
    /* Never follow redirects: the x-studio-key header must not be replayed to another origin. `manual` returns the
       3xx response itself so it is classified as a redirect rather than an opaque network failure. */
    const response = await Promise.race([
      Promise.resolve().then(() => fetchImpl(url, { ...init, redirect: 'manual', signal })),
      deadline,
    ]);
    const responseUrl = typeof response?.url === 'string' ? response.url : '';
    const status = Number(response?.status);
    const location = typeof response?.headers?.get === 'function' ? response.headers.get('location') : null;
    const isRedirectStatus = status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
    if (response?.type === 'opaqueredirect' || response?.redirected === true || isRedirectStatus || location
      || (responseUrl && originOfUrl(responseUrl) !== originOfUrl(url))) {
      const error = new Error(`refusing redirected response for ${url}`);
      error.name = 'RedirectBlockedError';
      throw error;
    }
    return response;
  } catch (error) {
    if (timedOut || isTimeoutError(error)) throw timeoutError();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchHealth(fetchImpl, origin, timeoutMs) {
  const response = await fetchWithTimeout(fetchImpl, `${origin}/api/health`, {
    method: 'GET',
    headers: { accept: 'application/json' },
  }, timeoutMs);
  const read = await readJsonResponse(response);
  if (!read.ok) {
    /** @type {any} */ (read).httpError = `HTTP ${read.status}`;
    return read;
  }
  return read;
}

/**
 * Discover this home's Studio on loopback. All dependencies are injectable for tests.
 *
 * @param {{
 *   env?: Record<string, string | undefined>, home?: string, fetchImpl?: Function, timeoutMs?: number,
 *   now?: () => number, pidAlive?: (pid: number) => boolean,
 * }} [options]
 */
export async function discoverHost(options = {}) {
  const env = options.env ?? process.env;
  const home = resolveHome(options);
  const homeTag = homeTagOf(home);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DISCOVERY_TIMEOUT_MS;
  if (typeof fetchImpl !== 'function') {
    throw hostUnavailable('no-host', 'no fetch implementation is available to reach OpenFilm Studio', {
      cause: 'fetch-unavailable', data: { homeTag },
    });
  }

  const runPath = `${home}${sep}run.json`;
  const hasRun = existsSync(runPath);
  /** @type {any} */ let run = null;
  /** @type {string} */ let origin;
  /** @type {'run-json' | 'fallback-port'} */ let originSource;

  if (hasRun) {
    let rawText;
    try { rawText = readFileSync(runPath, 'utf8'); }
    catch (error) {
      throw hostUnavailable('no-host', `Studio's run.json at ${runPath} cannot be read: ${errorMessageOf(error)}`, {
        cause: 'run-json-unreadable', data: { homeTag },
      });
    }
    try { run = JSON.parse(rawText.replace(/^﻿/, '')); }
    catch (error) {
      throw hostUnavailable('no-host', `Studio's run.json at ${runPath} is not valid JSON: ${errorMessageOf(error)}`, {
        cause: 'run-json-invalid', data: { homeTag },
      });
    }
    if (!isRecord(run)) {
      throw hostUnavailable('no-host', `Studio's run.json at ${runPath} is not a JSON object`, {
        cause: 'run-json-invalid', data: { homeTag },
      });
    }
    if (run.pid !== undefined && run.pid !== null) {
      if (!Number.isInteger(run.pid) || run.pid <= 0) {
        throw hostUnavailable('no-host', `Studio's run.json at ${runPath} has an invalid pid`, {
          cause: 'run-json-invalid', data: { homeTag },
        });
      }
      const alive = typeof options.pidAlive === 'function' ? options.pidAlive(run.pid) : defaultPidAlive(run.pid);
      if (!alive) {
        throw hostUnavailable('no-host', `Studio's run.json names pid ${run.pid}, which is not running (stale run.json)`, {
          cause: 'stale-run-json', data: { homeTag, pid: run.pid },
        });
      }
    }
    if (run.origin === undefined || run.origin === null) {
      throw hostUnavailable('no-host', `Studio's run.json at ${runPath} does not name an origin`, {
        cause: 'run-json-invalid', data: { homeTag },
      });
    }
    const validated = validateLoopbackOrigin(run.origin);
    if (!validated) {
      throw hostUnavailable('non-loopback', 'the Studio origin in run.json is not a loopback http(s) origin; refusing to use it as a host', {
        cause: 'non-loopback', data: { homeTag, originSource: 'run-json' },
      });
    }
    origin = validated;
    originSource = 'run-json';
  } else {
    origin = `http://127.0.0.1:${fallbackPort(env)}`;
    originSource = 'fallback-port';
  }

  let health;
  try {
    health = await fetchHealth(fetchImpl, origin, timeoutMs);
  } catch (error) {
    const timeout = isTimeoutError(error);
    const cause = timeout ? 'timeout' : 'network';
    const detail = redactString(errorMessageOf(error), []);
    if (!hasRun && cause === 'network') {
      throw hostUnavailable('no-host', `no Studio run.json was found and nothing answered at ${origin}: ${detail}`, {
        cause: 'unreachable-fallback', data: { homeTag, origin, originSource },
      });
    }
    throw hostUnavailable('timeout', `OpenFilm Studio at ${origin} did not answer /api/health (${cause}: ${detail})`, {
      cause, data: { homeTag, origin, originSource },
    });
  }
  if (!health.ok) {
    throw hostUnavailable('timeout', `OpenFilm Studio at ${origin} answered /api/health with HTTP ${health.status}`, {
      cause: `http-${health.status}`, data: { homeTag, origin, originSource, httpStatus: health.status },
    });
  }
  if (health.parseError || !isRecord(health.json)) {
    throw hostUnavailable('no-host', `OpenFilm Studio at ${origin} returned invalid health JSON`, {
      cause: 'invalid-health', data: { homeTag, origin, originSource },
    });
  }
  const body = health.json;
  if (body.product !== 'openfilm-studio') {
    throw hostUnavailable('no-host', `the service at ${origin} is not OpenFilm Studio (product mismatch)`, {
      cause: 'wrong-product', data: { homeTag, origin, originSource },
    });
  }
  if (body.home !== homeTag) {
    throw hostUnavailable('home-mismatch', `the Studio at ${origin} belongs to a different OPENFILM_HOME (home tag mismatch)`, {
      cause: 'home-mismatch', expected: homeTag, actual: typeof body.home === 'string' ? body.home : null,
      data: { homeTag, origin, originSource, expectedHomeTag: homeTag, actualHomeTag: typeof body.home === 'string' ? body.home : null },
    });
  }
  const protocolVerdict = classifyProtocol(body);
  const readOnly = options.readOnly === true;

  const agentEnv = typeof env?.OPENFILM_AGENT === 'string' ? env.OPENFILM_AGENT.trim() : '';
  const runAgentKey = run && run.keyKind === 'agent' && typeof run.key === 'string' && run.key ? run.key : null;
  let key;
  let identity;
  let identitySource;
  let fallbackAgentKey = null;
  try {
    if (agentEnv) {
      if (runAgentKey) { key = runAgentKey; identity = 'agent'; identitySource = 'run-json'; }
      else {
        const stored = studioKeyAt(home, { create: !readOnly });
        key = stored ? agentKeyOf(stored) : null;
        identity = key ? 'agent' : null;
        identitySource = key ? 'studio-key' : 'none';
      }
    } else {
      key = studioKeyAt(home, { create: !readOnly });
      identity = key ? 'person' : null;
      identitySource = key ? 'studio-key' : 'none';
      if (runAgentKey) fallbackAgentKey = runAgentKey;
    }
  } catch (error) {
    throw hostUnavailable('no-host', `the Studio key for ${homeTag} cannot be read or created: ${errorMessageOf(error)}`, {
      cause: 'key-unavailable', data: { homeTag, origin, originSource },
    });
  }

  /** @type {any} */
  const host = {
    origin,
    version: typeof body.version === 'string' ? body.version : null,
    protocol: protocolVerdict.protocol,
    protocolStatus: protocolVerdict.status,
    ...(protocolVerdict.reason ? { protocolReason: protocolVerdict.reason } : {}),
    supportedProtocols: [...SUPPORTED_PROTOCOLS],
    ...(Number.isInteger(run?.pid) ? { pid: run.pid } : {}),
    app: body.app === true || run?.app === true,
    ...(run?.keyKind === 'agent' ? { keyKind: 'agent' } : {}),
    originSource,
    homeTag,
    identity,
    identitySource,
  };
  if (fallbackAgentKey) defineSecret(host, 'fallbackAgentKey', fallbackAgentKey);
  if (key) defineSecret(host, 'key', key);
  return host;
}

/** Safe, JSON-serializable view of host info (never includes a key). */
function safeHostInfo(host, state = null) {
  if (!host) return null;
  return {
    origin: host.origin,
    version: host.version ?? null,
    protocol: host.protocol ?? null,
    protocolStatus: host.protocolStatus ?? 'missing',
    ...(host.protocolReason ? { protocolReason: host.protocolReason } : {}),
    supportedProtocols: Array.isArray(host.supportedProtocols) ? [...host.supportedProtocols] : [...SUPPORTED_PROTOCOLS],
    ...(host.pid !== undefined ? { pid: host.pid } : {}),
    app: host.app === true,
    ...(host.keyKind ? { keyKind: host.keyKind } : {}),
    originSource: host.originSource ?? null,
    homeTag: host.homeTag ?? null,
    identity: state?.identity ?? host.identity ?? null,
    identitySource: state?.identitySource ?? host.identitySource ?? null,
  };
}

/** Build a state holder shared by the client methods and `resolveProjectId`. */
function makeState(host, options = {}) {
  const secrets = options.secrets ?? new Set();
  if (host?.key) secrets.add(host.key);
  const fallback = host?.fallbackAgentKey ?? options.fallbackAgentKey ?? null;
  if (fallback) secrets.add(fallback);
  const state = {
    host,
    discoveryError: options.discoveryError ?? null,
    fetchImpl: options.fetchImpl ?? globalThis.fetch,
    timeoutMs: Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : REQUEST_TIMEOUT_MS,
    retries: Number.isInteger(options.retries) && options.retries >= 0 ? options.retries : 1,
    secrets,
    activeKey: host?.key ?? null,
    fallbackAgentKey: fallback,
    identity: host?.identity ?? null,
    identitySource: host?.identitySource ?? null,
    projectId: null,
    binding: null,
    switchToAgentKey(newKey) {
      if (!newKey) return;
      this.secrets.add(newKey);
      this.activeKey = newKey;
      this.identity = 'agent';
      this.identitySource = 'run-json';
      if (this.host) {
        defineSecret(this.host, 'key', newKey);
        this.host.identity = 'agent';
        this.host.identitySource = 'run-json';
      }
    },
  };
  return state;
}

/** Error for a 2xx response whose body is not a valid JSON envelope. */
function invalidResponseError(routeLabel, status, opId) {
  return new AutoEditError('host-error', `Studio returned an invalid JSON response for ${routeLabel}`, {
    exitCode: 1, retryable: false, where: 'host',
    data: {
      code: 'host-error', reason: 'invalid-response', httpStatus: status,
      ...(opId ? { opId } : {}),
      nextActions: ['run-auto-edit-doctor'],
    },
  });
}

/** Network/timeout failure mapped to host-unavailable with same-op-id receipt guidance. */
function networkUnavailableError({ timeout, causeMessage, routeLabel, opId, idempotent, secrets }) {
  const reason = timeout ? 'timeout' : 'network';
  const safeCause = redactString(causeMessage || '', secrets);
  const message = idempotent
    ? `the Studio host did not answer ${routeLabel} (${reason}${safeCause ? `: ${safeCause}` : ''}); retry with the same op-id${opId ? ` (${opId})` : ''} to get the original receipt; do not create a new op-id`
    : `the Studio host did not answer ${routeLabel} (${reason}${safeCause ? `: ${safeCause}` : ''})`;
  return new AutoEditError('host-unavailable', message, {
    exitCode: 1, retryable: true, where: 'host',
    data: {
      code: 'host-unavailable',
      reason,
      details: { reason, ...(timeout ? {} : { cause: 'network' }), ...(safeCause ? { message: safeCause } : {}) },
      ...(opId ? { opId } : {}),
      nextActions: idempotent
        ? ['retry-with-same-op-id', 'run-auto-edit-doctor', 'check-studio']
        : ['retry-request', 'run-auto-edit-doctor', 'check-studio'],
    },
  });
}

/** NextAction defaults for a mapped family code. */
function familyNextActions(code) {
  switch (code) {
    case 'base-stale': return ['re-observe', 'create-new-candidate'];
    case 'cursor-stale': return ['refetch-full-snapshot'];
    case 'preserve-hit': return ['adjust-edit', 'review-protected-requirements'];
    case 'needs-confirm': return ['confirm-with-token', 'rerun-with-same-op-id'];
    case 'over-budget': return ['wait-for-budget-reset', 'request-budget'];
    case 'undo-blocked': return ['resolve-conflicting-fields', 'create-new-operation'];
    case 'baseline-required': return ['bind-file-baseline'];
    case 'authorization-required': return ['request-studio-approval', 'run-auto-edit-doctor'];
    default: return ['run-auto-edit-doctor'];
  }
}

/** Merge required family nextActions with any extra server-provided ones, preserving order and deduplicating. */
function mergeNextActions(primary, secondary) {
  const merged = Array.isArray(primary) ? [...primary] : [];
  for (const item of Array.isArray(secondary) ? secondary : []) {
    if (item === undefined) continue;
    if (!merged.some((existing) => JSON.stringify(existing) === JSON.stringify(item))) merged.push(item);
  }
  return merged;
}

const EXIT4_FAMILY = new Set(['preserve-hit', 'needs-confirm', 'over-budget', 'undo-blocked', 'baseline-required', 'authorization-required']);
const PROJECT_MISSING_CODES = new Set(['no-such-project', 'project-not-found', 'project-missing', 'missing-project', 'project-id-missing']);

/**
 * Map a Studio error response to the CLI error contract. Returns (never throws) the AutoEditError to throw.
 */
function mapServerError({ status, json, text, parseError, routeLabel, opId, state }) {
  const secrets = state?.secrets ?? new Set();
  const body = isRecord(json) ? json : null;
  const rawErr = body?.error;
  const errObj = isRecord(rawErr) ? rawErr : null;
  const strErr = typeof rawErr === 'string' ? rawErr : null;
  const rawUpstreamCode = (errObj && typeof errObj.code === 'string' && errObj.code)
    || (body && typeof body.code === 'string' && body.code)
    || null;
  const upstreamCodeRaw = rawUpstreamCode === null ? null : redactString(rawUpstreamCode, secrets);
  const rawMessage = (errObj && typeof errObj.message === 'string' && errObj.message)
    || strErr
    || (body && typeof body.message === 'string' && body.message)
    || (typeof text === 'string' && text && !body ? text.trim().slice(0, 500) : '')
    || (parseError ? `invalid response (${parseError})` : '')
    || '';
  const message = redactString(rawMessage, secrets);
  const rawUpstreamWhere = errObj && typeof errObj.where === 'string' ? errObj.where : (body && typeof body.where === 'string' ? body.where : null);
  const upstreamWhere = rawUpstreamWhere === null ? null : redactString(rawUpstreamWhere, secrets);
  const upstreamExit = errObj && Number.isInteger(errObj.exitCode) ? errObj.exitCode
    : (body && Number.isInteger(body.exitCode) ? body.exitCode : null);
  const upstreamRetryable = Boolean((errObj && errObj.retryable === true) || (body && body.retryable === true));
  const rawExpected = errObj && Object.hasOwn(errObj, 'expected') ? errObj.expected : (body && Object.hasOwn(body, 'expected') ? body.expected : undefined);
  const rawActual = errObj && Object.hasOwn(errObj, 'actual') ? errObj.actual : (body && Object.hasOwn(body, 'actual') ? body.actual : undefined);
  const expected = rawExpected === undefined ? undefined : redactDeep(rawExpected, secrets);
  const actual = rawActual === undefined ? undefined : redactDeep(rawActual, secrets);

  let serverData = null;
  if (body) {
    if (body.data !== undefined) serverData = body.data;
    else if (body.details !== undefined) serverData = body.details;
    else if (errObj && errObj.data !== undefined) serverData = errObj.data;
    else if (errObj && errObj.details !== undefined) serverData = errObj.details;
  }
  const safeServerData = serverData === null ? null : redactDeep(serverData, secrets);
  const serverNextRaw = Array.isArray(body?.nextActions) ? body.nextActions
    : (Array.isArray(errObj?.nextActions) ? errObj.nextActions : []);
  const serverNext = redactDeep(serverNextRaw, secrets);
  const confirmRaw = (isRecord(safeServerData) && safeServerData.confirm !== undefined ? safeServerData.confirm : undefined)
    ?? (body && body.confirm !== undefined ? body.confirm : undefined)
    ?? (errObj && errObj.confirm !== undefined ? errObj.confirm : undefined);
  const confirm = confirmRaw === undefined ? undefined : redactDeep(confirmRaw, secrets);

  const mergedBase = isRecord(safeServerData)
    ? { ...safeServerData }
    : (safeServerData !== null ? { details: safeServerData } : {});
  if (confirm !== undefined) mergedBase.confirm = confirm;

  /**
   * @param {string} mappedCode
   * @param {string} fallbackMessage
   * @param {{ exitCode?: any, retryable?: any, where?: any, nextActions?: any, extraData?: any }} buildOpts
   */
  const build = (mappedCode, fallbackMessage, buildOpts) => {
    const { exitCode, retryable, where, nextActions, extraData } = buildOpts;
    const data = {
      ...mergedBase,
      ...(extraData ?? {}),
      code: mappedCode,
      ...(upstreamCodeRaw ? { upstreamCode: upstreamCodeRaw } : {}),
      ...(message ? { upstreamMessage: message } : {}),
      ...(upstreamWhere ? { upstreamWhere } : {}),
      ...(upstreamExit !== null ? { upstreamExitCode: upstreamExit } : {}),
      ...(upstreamRetryable ? { upstreamRetryable: true } : {}),
      ...(safeServerData !== null ? { upstreamData: safeServerData } : {}),
      ...(expected !== undefined ? { expected } : {}),
      ...(actual !== undefined ? { actual } : {}),
      ...(opId ? { opId } : {}),
      ...(Number.isInteger(status) && status ? { httpStatus: status } : {}),
      nextActions: redactDeep(nextActions ?? [], secrets),
    };
    return new AutoEditError(mappedCode, message || fallbackMessage, {
      exitCode,
      retryable: Boolean(retryable),
      where,
      ...(expected !== undefined ? { expected } : {}),
      ...(actual !== undefined ? { actual } : {}),
      data,
    });
  };

  if (status === 401) {
    return build('host-auth-failed', `Studio rejected the ${state?.identity ?? 'unknown'} identity (${state?.identitySource ?? 'unknown'}); run auto-edit doctor`, {
      exitCode: 4, retryable: false, where: 'host',
      nextActions: HOST_AUTH_FAILED_NEXT_ACTIONS,
      extraData: { identity: state?.identity ?? null, identitySource: state?.identitySource ?? null },
    });
  }
  if (status === 403) {
    return build('authorization-required', `the Studio host did not authorize ${routeLabel}; request approval in Studio`, {
      exitCode: 4, retryable: false, where: 'host',
      nextActions: ['request-studio-approval', 'run-auto-edit-doctor'],
    });
  }
  if (status === 404) {
    const code = upstreamCodeRaw;
    if (code === 'host-project-mismatch' || code === 'project-mismatch') {
      return build('host-project-mismatch', message || 'the Studio project no longer matches the local project', {
        exitCode: 4, retryable: false, where: 'project', nextActions: HOST_PROJECT_MISMATCH_NEXT_ACTIONS,
      });
    }
    const messageSaysProject = /no such project|project\s+(?:not found|missing|does not exist)/i.test(message);
    if (!code || PROJECT_MISSING_CODES.has(code) || messageSaysProject) {
      return build('project-not-found', message || 'the bound Studio project was not found', {
        exitCode: upstreamExit ?? 4, retryable: false, where: 'project', nextActions: HOST_PROJECT_MISMATCH_NEXT_ACTIONS,
      });
    }
    return build(code, message || `Studio returned HTTP 404 for ${routeLabel}`, {
      exitCode: upstreamExit ?? 4, retryable: upstreamRetryable, where: upstreamWhere ?? 'host',
      nextActions: serverNext.length ? serverNext : ['run-auto-edit-doctor'],
    });
  }
  if (upstreamCodeRaw === 'base-stale' || upstreamCodeRaw === 'cursor-stale') {
    const code = upstreamCodeRaw;
    return build(code, message || `${code}: the requested baseline no longer matches`, {
      exitCode: 3, retryable: true, where: upstreamWhere ?? 'host',
      nextActions: mergeNextActions(familyNextActions(code), serverNext),
    });
  }
  if (upstreamCodeRaw && EXIT4_FAMILY.has(upstreamCodeRaw)) {
    const code = upstreamCodeRaw;
    return build(code, message || `${code}: the Studio host refused the request`, {
      exitCode: 4, retryable: false, where: upstreamWhere ?? 'host',
      nextActions: mergeNextActions(familyNextActions(code), serverNext),
    });
  }
  if (status >= 500) {
    return build('host-error', `Studio failed with HTTP ${status} for ${routeLabel}`, {
      exitCode: 1, retryable: true, where: 'host',
      nextActions: opId ? ['retry-with-same-op-id', 'run-auto-edit-doctor'] : ['retry-request', 'run-auto-edit-doctor'],
    });
  }
  const code = upstreamCodeRaw || 'host-error';
  return build(code, message || `Studio returned HTTP ${status} for ${routeLabel}`, {
    exitCode: upstreamExit ?? 1,
    retryable: upstreamRetryable,
    where: upstreamWhere ?? 'host',
    nextActions: serverNext.length ? serverNext : ['run-auto-edit-doctor'],
  });
}

/**
 * Send one JSON request with identity fallback and idempotent network retry.
 * @param {any} state
 * @param {{ url: string, method?: string, body?: any, timeoutMs?: number, retries?: number, routeLabel: string, opId?: string, idempotent?: boolean }} req
 */
async function authedJson(state, { url, method = 'GET', body, timeoutMs, retries, routeLabel, opId, idempotent = true }) {
  if (!state.host) throw state.discoveryError ?? hostUnavailable('no-host', 'no Studio host is available', {});
  let serialized;
  if (body !== undefined) {
    try { serialized = JSON.stringify(body); }
    catch (error) {
      throw new AutoEditError('usage', `request body is not JSON-serializable: ${errorMessageOf(error)}`, {
        exitCode: 2, where: 'body', data: { code: 'usage', reason: 'invalid-body' },
      });
    }
  } else if (method !== 'GET' && method !== 'HEAD' && method !== 'DELETE') {
    serialized = '{}';
  }
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : state.timeoutMs;
  const maxRetries = Number.isInteger(retries) && retries >= 0 ? retries : state.retries;
  let networkFailures = 0;
  let authRetried = false;
  for (;;) {
    if (!state.activeKey) throw state.discoveryError ?? hostUnavailable('no-host', 'no Studio key is available', {});
    /** @type {Record<string, string>} */
    const headers = { accept: 'application/json', 'x-studio-key': state.activeKey };
    if (serialized !== undefined) headers['content-type'] = 'application/json';
    const init = { method, headers, ...(serialized !== undefined ? { body: serialized } : {}) };
    let response;
    try {
      response = await fetchWithTimeout(state.fetchImpl, url, init, ms);
    } catch (error) {
      const timeout = isTimeoutError(error);
      const causeMessage = errorMessageOf(error);
      if (error && /** @type {any} */ (error).name === 'FetchUnavailableError') {
        throw state.discoveryError ?? hostUnavailable('no-host', causeMessage, { cause: 'fetch-unavailable' });
      }
      if (error && /** @type {any} */ (error).name === 'RedirectBlockedError') {
        throw new AutoEditError('host-error', `Studio redirected ${routeLabel}; refusing to follow a redirect from the host`, {
          exitCode: 1, retryable: false, where: 'host',
          data: { code: 'host-error', reason: 'redirect-blocked', ...(opId ? { opId } : {}), nextActions: ['run-auto-edit-doctor'] },
        });
      }
      if (networkFailures < maxRetries) { networkFailures += 1; continue; }
      throw networkUnavailableError({ timeout, causeMessage, routeLabel, opId, idempotent, secrets: state.secrets });
    }
    const read = await readJsonResponse(response);
    if (read.status === 401 && !authRetried && state.fallbackAgentKey && state.activeKey !== state.fallbackAgentKey) {
      authRetried = true;
      state.switchToAgentKey(state.fallbackAgentKey);
      continue; // exact same serialized body, same opId, only the identity header changes
    }
    if (read.ok) {
      if (read.parseError || !isRecord(read.json)) throw invalidResponseError(routeLabel, read.status, opId);
      const payload = read.json;
      if (payload.ok === false) {
        throw mapServerError({ status: read.status, json: payload, text: read.text, parseError: null, routeLabel, opId, state });
      }
      return { status: read.status, body: payload };
    }
    throw mapServerError({ status: read.status, json: read.json, text: read.text, parseError: read.parseError, routeLabel, opId, state });
  }
}

function opIdOfBody(body) {
  if (!isRecord(body)) return undefined;
  for (const key of ['opId', 'newOpId', 'idempotencyKey']) {
    const value = body[key];
    if (typeof value === 'string' && value) return value;
  }
  return undefined;
}

/** Normalize a route or throw a usage error (exit 2). */
function normalizeRoute(route) {
  const usage = (message) => new AutoEditError('usage', message, {
    exitCode: 2, where: 'route', data: { code: 'usage', reason: 'invalid-route', nextActions: ['pass-project-relative-route'] },
  });
  if (typeof route !== 'string' || !route) throw usage('request route must be a non-empty string');
  if (route !== route.trim()) throw usage('request route must not have surrounding whitespace');
  if (route.startsWith('/') || route.startsWith('\\')) throw usage('request route must be project-relative, not absolute');
  if (route.includes('\\')) throw usage('request route must use forward slashes');
  if (route.includes('?') || route.includes('#')) throw usage('request route must not include a query or fragment');
  if (route.includes('://')) throw usage('request route must not be an absolute URL');
  if (/[\s\u0000-\u001f\u007f]/.test(route)) throw usage('request route must not contain whitespace or control characters');
  const segments = route.split('/');
  for (const segment of segments) {
    if (!segment) throw usage('request route must not contain empty path segments');
    if (segment === '.' || segment === '..') throw usage('request route must not contain dot segments');
    if (!/^[A-Za-z0-9._~:@%+-]+$/.test(segment)) throw usage('request route contains an unsupported character');
    let decoded;
    try { decoded = decodeURIComponent(segment); } catch { throw usage('request route has invalid percent-encoding'); }
    if (!decoded || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) {
      throw usage('request route contains an escaped path segment');
    }
  }
  if (route === 'auto-edit' || route.startsWith('auto-edit/')) return route;
  if (route === 'context' || route.startsWith('context/')) return route;
  const head = segments[0];
  if (AUTO_EDIT_HEADS.has(head)) return `auto-edit/${route}`;
  return route;
}

/** Canonicalize a local path: resolve, realpath when possible, strip Windows `\\?\`, drop trailing separators. */
function normalizeLocalPath(value) {
  let p = value;
  if (typeof p !== 'string') return '';
  try { p = resolve(p); } catch { /* keep raw */ }
  if (p.startsWith('\\\\?\\UNC\\')) p = `\\\\${p.slice(8)}`;
  else if (p.startsWith('\\\\?\\')) p = p.slice(4);
  if (p.length > 1 && /[\\/]$/.test(p) && !/^[A-Za-z]:[\\/]$/.test(p)) p = p.replace(/[\\/]+$/, '');
  return p;
}

function realOrNormalized(value) {
  const normalized = normalizeLocalPath(value);
  try { return normalizeLocalPath(realpathSync(normalized)); }
  catch { return normalized; }
}

function pathComparisonKey(value) {
  let key = normalizeLocalPath(value).replace(/\\/g, '/');
  if (process.platform === 'win32') key = key.toLowerCase();
  return key;
}

function canonicalProjectRoot(projectRoot, cwd = process.cwd()) {
  let root;
  if (typeof projectRoot === 'string' && projectRoot.trim()) {
    root = resolve(cwd, projectRoot);
  } else {
    root = findProjectRoot(cwd);
  }
  let real;
  try { real = realpathSync(root); }
  catch (error) {
    throw new AutoEditError('not-a-project', `project folder ${root} cannot be resolved: ${errorMessageOf(error)}`, {
      exitCode: 2, where: 'project', actual: root,
      data: { code: 'not-a-project', reason: 'project-path-unresolved', nextActions: ['check-project-path'] },
    });
  }
  let isDirectory = true;
  try { isDirectory = statSync(real).isDirectory(); } catch { isDirectory = false; }
  if (!isDirectory) {
    throw new AutoEditError('not-a-project', `project path ${normalizeLocalPath(real)} is not a directory`, {
      exitCode: 2, where: 'project', actual: normalizeLocalPath(real),
      data: { code: 'not-a-project', reason: 'project-path-not-directory', nextActions: ['check-project-path'] },
    });
  }
  return normalizeLocalPath(real);
}

/** Bind the local project root to a Studio project by realpath equality (never basename or list order). */
async function resolveBinding(state, projectRoot, opts = {}) {
  if (!state.host) throw state.discoveryError ?? hostUnavailable('no-host', 'no Studio host is available', {});
  const localRoot = canonicalProjectRoot(projectRoot ?? state.projectRoot ?? opts.projectRoot, opts.cwd);
  const url = `${state.host.origin}/api/projects`;
  const outcome = await authedJson(state, {
    url,
    method: 'GET',
    timeoutMs: opts.timeoutMs ?? state.timeoutMs,
    retries: opts.retries ?? state.retries,
    routeLabel: 'GET /api/projects',
    opId: undefined,
    idempotent: false,
  });
  const body = outcome.body;
  const list = isRecord(body) ? body.projects : undefined;
  if (!Array.isArray(list)) {
    throw new AutoEditError('host-error', 'Studio returned an invalid projects list from /api/projects', {
      exitCode: 1, retryable: false, where: 'host',
      data: { code: 'host-error', reason: 'invalid-projects-list', nextActions: ['run-auto-edit-doctor'] },
    });
  }
  const localKey = pathComparisonKey(localRoot);
  /** @type {{ entry: any, root: string, missing: boolean }[]} */
  const matches = [];
  /** @type {{ id: string | null, path: string, missing: boolean }[]} */
  const summaries = [];
  for (const raw of list) {
    if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id || typeof raw.path !== 'string' || !raw.path) continue;
    const normalized = normalizeLocalPath(raw.path);
    let real = null;
    try { real = normalizeLocalPath(realpathSync(normalized)); } catch { /* missing path: compare normalized */ }
    const comparePath = real ?? normalized;
    const missing = raw.missing === true || real === null;
    summaries.push({ id: raw.id, path: comparePath, missing });
    if (pathComparisonKey(comparePath) === localKey) matches.push({ entry: raw, root: comparePath, missing });
  }
  if (matches.length === 0) {
    const actualRoots = summaries.map((s) => s.path);
    throw new AutoEditError('host-project-mismatch', `the local project ${localRoot} is not opened in the Studio host (bound to a different project set)`, {
      exitCode: 4, retryable: false, where: 'project', expected: localRoot, actual: actualRoots,
      data: {
        code: 'host-project-mismatch',
        expected: localRoot,
        actual: actualRoots,
        projects: summaries,
        nextActions: [...HOST_PROJECT_MISMATCH_NEXT_ACTIONS],
      },
    });
  }
  const chosen = matches.find((m) => !m.missing) ?? matches[0];
  const warnings = [];
  if (matches.length > 1) warnings.push('duplicate-project-matches');
  if (chosen.missing) warnings.push('project-missing-in-studio');
  const binding = {
    projectId: chosen.entry.id,
    root: chosen.root,
    localRoot,
    matchedBy: 'realpath',
    project: redactDeep(chosen.entry, state.secrets),
    warnings,
  };
  state.projectId = binding.projectId;
  state.binding = binding;
  return binding;
}

/**
 * Bind a local project to the Studio project id.
 * @param {any} hostOrClient a host from `discoverHost` or a client from `createHostClient`
 * @param {string} [projectRoot]
 * @param {{ cwd?: string, fetchImpl?: Function, timeoutMs?: number, retries?: number, env?: Record<string, string | undefined> }} [opts]
 */
export async function resolveProjectId(hostOrClient, projectRoot, opts = {}) {
  let state = hostOrClient?.[CLIENT_STATE];
  if (!state) {
    const host = hostOrClient && isRecord(hostOrClient) && typeof hostOrClient.origin === 'string' ? hostOrClient : null;
    if (!host) {
      throw hostUnavailable('no-host', 'no Studio host is available to bind the project', { cause: 'no-host' });
    }
    state = makeState(host, {
      fetchImpl: opts.fetchImpl ?? globalThis.fetch,
      timeoutMs: opts.timeoutMs ?? REQUEST_TIMEOUT_MS,
      retries: opts.retries ?? 1,
    });
  }
  return resolveBinding(state, projectRoot, opts);
}

/**
 * Perform a complete business request against a Studio project route.
 * @param {any} state
 * @param {string} route
 * @param {any} [body]
 * @param {{ method?: string, timeoutMs?: number, retries?: number }} [opts]
 */
async function doRequest(state, route, body, opts = {}) {
  if (!state.host) throw state.discoveryError ?? hostUnavailable('no-host', 'no Studio host is available', {});
  const normalizedRoute = normalizeRoute(route);
  const method = String(opts.method ?? 'POST').toUpperCase();
  if (!['POST', 'PATCH', 'PUT', 'DELETE', 'GET', 'HEAD'].includes(method)) {
    throw new AutoEditError('usage', `unsupported host request method ${method}`, {
      exitCode: 2, where: 'method', data: { code: 'usage', reason: 'invalid-method', nextActions: ['pass-a-valid-http-method'] },
    });
  }
  // Read-only requests continue on a protocol mismatch; any write or non-dry-run mutation fails closed before HTTP.
  // `dryRun` only makes a request read-only on the two edit routes that implement it; elsewhere it is ignored.
  const dryRunRoute = normalizedRoute === 'auto-edit/edit/apply' || normalizedRoute === 'auto-edit/edit/undo';
  const readOnlyRequest = method === 'GET' || method === 'HEAD' || (dryRunRoute && isRecord(body) && body.dryRun === true);
  if (!readOnlyRequest && protocolInfoOfHost(state.host).status !== 'compatible') {
    throw protocolBlockedError(state.host);
  }
  const binding = state.projectId ? { projectId: state.projectId } : await resolveBinding(state, state.projectRoot, opts);
  const url = `${state.host.origin}/api/projects/${encodeURIComponent(binding.projectId)}/${normalizedRoute}`;
  const opId = opIdOfBody(body);
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : state.timeoutMs;
  const retries = opts.retries === undefined ? state.retries : Math.max(0, Number.isInteger(opts.retries) ? opts.retries : 0);
  const outcome = await authedJson(state, {
    url, method, body, timeoutMs, retries,
    routeLabel: normalizedRoute, opId, idempotent: true,
  });
  return successResult(outcome.body, safeHostInfo(state.host, state), state.secrets);
}

/** Normalize a 2xx Studio envelope and attach safe host info to `data.host` and top-level `host`. */
function successResult(body, hostInfo, secrets) {
  const safeBody = redactDeep(body, secrets);
  const base = isRecord(safeBody) ? { ...safeBody } : {};
  const rawData = base.data;
  const baseData = isRecord(rawData) ? { ...rawData } : (rawData !== null && rawData !== undefined ? { value: rawData } : {});
  const host = hostInfo;
  base.data = { ...baseData, host };
  base.host = host;
  if (base.ok === undefined) base.ok = true;
  if (base.status === undefined) base.status = 'ok';
  if (!Array.isArray(base.warnings)) base.warnings = [];
  if (!Array.isArray(base.nextActions)) base.nextActions = [];
  return base;
}

/** Report error summary for `report()`: redacted, includes details.reason and non-empty nextActions. */
function reportError(error, secrets) {
  const safeData = redactDeep(isRecord(error?.data) ? error.data : {}, secrets);
  const dataDetails = isRecord(safeData.details) ? safeData.details : {};
  const code = redactString(error?.code ?? 'host-error', secrets);
  const fallbackReason = code === 'host-project-mismatch' ? 'project-mismatch' : (code === 'host-unavailable' ? 'no-host' : code);
  const reason = typeof safeData.reason === 'string' && safeData.reason ? safeData.reason
    : (typeof dataDetails.reason === 'string' && dataDetails.reason ? dataDetails.reason : fallbackReason);
  const nextActions = Array.isArray(safeData.nextActions) && safeData.nextActions.length
    ? safeData.nextActions
    : redactDeep(HOST_UNAVAILABLE_NEXT_ACTIONS, secrets);
  return {
    code,
    message: redactString(errorMessageOf(error), secrets),
    exitCode: Number.isInteger(error?.exitCode) ? error.exitCode : 1,
    retryable: Boolean(error?.retryable),
    where: typeof error?.where === 'string' ? redactString(error.where, secrets) : 'host',
    ...(error?.expected !== undefined ? { expected: redactDeep(error.expected, secrets) } : (safeData.expected !== undefined ? { expected: safeData.expected } : {})),
    ...(error?.actual !== undefined ? { actual: redactDeep(error.actual, secrets) } : (safeData.actual !== undefined ? { actual: safeData.actual } : {})),
    ...(typeof safeData.reason === 'string' && safeData.reason ? { reason: safeData.reason } : { reason }),
    ...(Array.isArray(safeData.projects) ? { projects: safeData.projects } : {}),
    details: { ...(isRecord(safeData.details) ? safeData.details : {}), ...(reason ? { reason } : {}) },
    nextActions,
  };
}

/** Build the read-only report used by `edit gate` / doctor. Never throws. */
async function buildReport(state, projectRoot, opts = {}) {
  const unavailableBase = {
    available: false,
    origin: null,
    version: null,
    protocol: null,
    protocolStatus: null,
    protocolReason: null,
    supportedProtocols: [...SUPPORTED_PROTOCOLS],
    protocolSupported: false,
    protocolError: null,
    pid: null,
    app: false,
    keyKind: null,
    originSource: null,
    homeTag: null,
    identity: null,
    identitySource: null,
    projectBound: false,
    projectId: null,
    projectRoot: null,
    localRoot: null,
    binding: { projectId: null, matchedBy: null },
    warnings: [],
  };
  if (!state.host) {
    const error = state.discoveryError ?? hostUnavailable('no-host', 'no Studio host is available', {});
    return { ...unavailableBase, error: reportError(error, state.secrets) };
  }
  const host = safeHostInfo(state.host, state);
  /** @type {any} */
  const protocolInfo = protocolInfoOfHost(state.host);
  const report = {
    ...unavailableBase,
    ...host,
    available: true,
    protocolSupported: protocolInfo.status === 'compatible',
    protocolReason: protocolInfo.reason,
    protocolError: protocolInfo.status === 'compatible' ? null : (() => {
      const blocked = protocolBlockedError(state.host);
      return { code: blocked.code, message: blocked.message, reason: protocolInfo.reason, protocolStatus: protocolInfo.status, protocol: protocolInfo.protocol, supportedProtocols: protocolInfo.supported };
    })(),
  };
  try {
    const binding = await resolveBinding(state, projectRoot ?? state.projectRoot, opts);
    report.projectBound = true;
    report.projectId = binding.projectId;
    report.projectRoot = binding.root;
    report.localRoot = binding.localRoot;
    report.binding = { projectId: binding.projectId, matchedBy: binding.matchedBy };
    report.warnings = [...binding.warnings];
    return report;
  } catch (error) {
    const ae = error instanceof AutoEditError ? error : new AutoEditError('host-error', errorMessageOf(error), {
      exitCode: 1, retryable: false, where: 'host',
      data: { code: 'host-error', reason: 'report-failed', nextActions: ['run-auto-edit-doctor'] },
    });
    report.projectBound = false;
    report.projectId = null;
    report.error = reportError(ae, state.secrets);
    return report;
  }
}

/**
 * Create the host client bound to one local project.
 * @param {{
 *   projectRoot?: string, env?: Record<string, string | undefined>, fetchImpl?: Function, home?: string,
 *   now?: () => number, timeoutMs?: number, discoveryTimeoutMs?: number, retries?: number,
 *   pidAlive?: (pid: number) => boolean, cwd?: string, readOnly?: boolean,
 * }} [options]
 */
export async function createHostClient(options = {}) {
  const env = options.env ?? process.env;
  const home = resolveHome(options);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const discoveryTimeoutMs = Number.isFinite(options.discoveryTimeoutMs) && options.discoveryTimeoutMs > 0
    ? options.discoveryTimeoutMs : DISCOVERY_TIMEOUT_MS;
  const requestTimeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : REQUEST_TIMEOUT_MS;
  let host = null;
  /** @type {AutoEditError | null} */
  let discoveryError = null;
  try {
    host = await discoverHost({
      env, home, fetchImpl, timeoutMs: discoveryTimeoutMs,
      now: options.now, pidAlive: options.pidAlive, readOnly: options.readOnly === true,
    });
  } catch (error) {
    discoveryError = error instanceof AutoEditError ? error
      : hostUnavailable('no-host', `Studio discovery failed: ${errorMessageOf(error)}`, { cause: 'discovery-failed' });
  }
  const state = makeState(host, {
    fetchImpl,
    timeoutMs: requestTimeoutMs,
    retries: options.retries,
    discoveryError,
  });
  state.projectRoot = options.projectRoot;
  state.cwd = options.cwd;

  /** Dry-run/capability probe only: real-write actions are refused before any HTTP request. */
  async function authorize(request) {
    if (!isRecord(request)) {
      throw new AutoEditError('usage', 'authorize() needs a request object', {
        exitCode: 2, where: 'authorize', data: { code: 'usage', reason: 'invalid-authorize-request' },
      });
    }
    const action = typeof request.action === 'string' ? request.action : '';
    const dryRun = request.dryRun === true || request.mode === 'dry-run';
    if (action === 'edit.dryRun' || (action === 'edit.apply' && dryRun)) {
      const body = buildApplyRequestBody(request);
      const result = await authorizeRequest(state, 'auto-edit/edit/apply', body);
      return verdictFromResult(result, request);
    }
    if ((action === 'edit.undo' || action === 'trial.undo') && dryRun) {
      const body = buildUndoRequestBody(request);
      const result = await authorizeRequest(state, 'auto-edit/edit/undo', body);
      return verdictFromResult(result, request);
    }
    throw new AutoEditError('host-request-required', `real write action ${action || '(none)'} cannot use authorize(); send a complete business request with request(route, body)`, {
      exitCode: 4, retryable: false, where: 'host',
      data: { code: 'host-request-required', action: action || null, nextActions: ['use-request-with-route-and-body'] },
    });
  }

  /** Use the same execution path as request(), with explicit route normalization. */
  async function authorizeRequest(stateArg, route, body) {
    // authorize() only ever sends dry-run bodies; doRequest() is the one controlled-write execution path.
    return doRequest(stateArg, route, body, { retries: 0 });
  }

  /** @type {any} */
  const client = {
    host,
    get identity() { return state.identity; },
    get identitySource() { return state.identitySource; },
    get projectId() { return state.projectId; },
    authorize,
    async request(route, body, opts = {}) {
      return doRequest(state, route, body, opts);
    },
    async report() {
      try {
        return await buildReport(state, options.projectRoot, { cwd: options.cwd });
      } catch (error) {
        // report() must never throw or expose a key.
        return {
          available: false,
          origin: null,
          version: null,
          protocol: null,
          protocolStatus: null,
          protocolReason: null,
          supportedProtocols: [...SUPPORTED_PROTOCOLS],
          protocolSupported: false,
          protocolError: null,
          pid: null,
          app: false,
          keyKind: null,
          originSource: null,
          homeTag: null,
          identity: null,
          identitySource: null,
          projectBound: false,
          projectId: null,
          projectRoot: null,
          localRoot: null,
          binding: { projectId: null, matchedBy: null },
          warnings: [],
          error: reportError(error instanceof AutoEditError ? error : hostUnavailable('no-host', errorMessageOf(error), { cause: 'report-failed' }), state.secrets),
        };
      }
    },
  };
  Object.defineProperty(client, CLIENT_STATE, { value: state, enumerable: false, configurable: false, writable: false });
  return client;
}

/** Extract a user-supplied confirmation token from an authorize() probe request (never the generated token). */
function suppliedConfirmOf(request) {
  if (typeof request.suppliedConfirm === 'string' && request.suppliedConfirm) return request.suppliedConfirm;
  if (isRecord(request.confirm)) {
    if (typeof request.confirm.supplied === 'string' && request.confirm.supplied) return request.confirm.supplied;
    return undefined;
  }
  if (typeof request.confirm === 'string' && request.confirm) return request.confirm;
  return undefined;
}

/** Body for a dry-run apply probe/request. */
function buildApplyRequestBody(request) {
  /** @type {Record<string, any>} */
  const body = {
    ops: Array.isArray(request.ops) ? request.ops : [],
    opId: request.opId,
    baseHash: request.baseHash,
  };
  if (request.baseRev !== undefined && request.baseRev !== null) body.baseRev = request.baseRev;
  if (request.rebase === true) body.rebase = true;
  if (isRecord(request.expect)) body.expect = request.expect;
  body.dryRun = true;
  if (request.taskId !== undefined && request.taskId !== null) body.taskId = request.taskId;
  if (request.candidateId !== undefined && request.candidateId !== null) body.candidateId = request.candidateId;
  if (typeof request.note === 'string' && request.note) body.note = request.note;
  const confirm = suppliedConfirmOf(request);
  if (confirm) body.confirm = confirm;
  return body;
}

/** Body for a dry-run undo probe/request. */
function buildUndoRequestBody(request) {
  /** @type {Record<string, any>} */
  const body = { dryRun: true };
  const target = typeof request.undoOf === 'string' && request.undoOf ? request.undoOf
    : typeof request.targetOpId === 'string' && request.targetOpId ? request.targetOpId
      : typeof request.target === 'string' && request.target ? request.target : null;
  if (target) body.undoOf = target;
  if (typeof request.newOpId === 'string' && request.newOpId) body.newOpId = request.newOpId;
  else if (typeof request.opId === 'string' && request.opId) {
    if (target) body.newOpId = request.opId;
    else if (request.action === 'edit.undo') body.newOpId = request.opId;
    else body.opId = request.opId;
  }
  if (typeof request.baseHash === 'string' && request.baseHash) body.baseHash = request.baseHash;
  if (request.taskId !== undefined && request.taskId !== null) body.taskId = request.taskId;
  if (request.candidateId !== undefined && request.candidateId !== null) body.candidateId = request.candidateId;
  if (typeof request.note === 'string' && request.note) body.note = request.note;
  const confirm = suppliedConfirmOf(request);
  if (confirm) body.confirm = confirm;
  return body;
}

/** Shape a successful dry-run apply/undo response as a host verdict accepted by gate.interpretVerdict. */
function verdictFromResult(result, request) {
  const data = isRecord(result?.data) ? result.data : {};
  const budget = isRecord(data.budget) ? data.budget : (isRecord(request.budget) ? request.budget : undefined);
  return {
    allowed: true,
    authorized: true,
    dryRun: true,
    decision: 'dry-run',
    mode: typeof data.mode === 'string' ? data.mode : (typeof request.mode === 'string' ? request.mode : 'copilot'),
    actor: data.actor !== undefined ? data.actor : request.actor,
    policyRev: data.policyRev !== undefined ? data.policyRev : null,
    budget,
    authorizationRef: data.authorizationRef !== undefined ? data.authorizationRef : null,
    reasons: Array.isArray(data.reasons) ? data.reasons : ['dry-run'],
    preview: data.preview !== undefined ? data.preview : data,
    data,
    warnings: Array.isArray(result?.warnings) ? result.warnings : [],
    nextActions: Array.isArray(result?.nextActions) ? result.nextActions : [],
  };
}

/** Static action -> Studio route table (project-base-relative rest paths). */
export const HOST_ACTION_ROUTES = Object.freeze({
  'edit.apply': { method: 'POST', route: 'auto-edit/edit/apply' },
  'edit.dryRun': { method: 'POST', route: 'auto-edit/edit/apply' },
  'edit.undo': { method: 'POST', route: 'auto-edit/edit/undo' },
  'trial.undo': { method: 'POST', route: 'auto-edit/edit/undo' },
  'task.create': { method: 'POST', route: 'auto-edit/tasks' },
  'task.get': { method: 'GET', route: 'auto-edit/tasks/{taskId}' },
  'task.amend': { method: 'PATCH', route: 'auto-edit/tasks/{taskId}' },
  'task.cancel': { method: 'POST', route: 'auto-edit/tasks/{taskId}/cancel' },
  'task.resume': { method: 'POST', route: 'auto-edit/tasks/{taskId}/resume' },
  'task.trials': { method: 'POST', route: 'auto-edit/tasks/{taskId}/trials' },
  'task.commit': { method: 'POST', route: 'auto-edit/tasks/{taskId}/commit' },
  'task.review': { method: 'POST', route: 'auto-edit/tasks/{taskId}/reviews' },
  'task.review-status': { method: 'GET', route: 'auto-edit/tasks/{taskId}/review-status' },
  'task.deliver': { method: 'POST', route: 'auto-edit/tasks/{taskId}/deliver' },
  'trial.get': { method: 'GET', route: 'auto-edit/trials/{trialId}' },
  'trial.propose': { method: 'POST', route: 'auto-edit/trials/{trialId}/candidates' },
  'trial.candidates': { method: 'GET', route: 'auto-edit/trials/{trialId}/candidates' },
  'trial.compare': { method: 'POST', route: 'auto-edit/trials/{trialId}/compare' },
  'trial.commit': { method: 'POST', route: 'auto-edit/tasks/{taskId}/commit' },
  'candidate.get': { method: 'GET', route: 'auto-edit/candidates/{candidateId}' },
  'candidate.preview': { method: 'POST', route: 'auto-edit/candidates/{candidateId}/preview' },
  'candidate.discard': { method: 'POST', route: 'auto-edit/candidates/{candidateId}/discard' },
  'candidate.refresh': { method: 'POST', route: 'auto-edit/candidates/{candidateId}/refresh' },
  'operation.get': { method: 'GET', route: 'auto-edit/operations/{opId}' },
  'operation.undo': { method: 'POST', route: 'auto-edit/operations/{opId}/undo' },
  'review.get': { method: 'GET', route: 'auto-edit/reviews/{reviewId}' },
  'review.assess': { method: 'POST', route: 'auto-edit/reviews/{reviewId}/assessments' },
  'delegation.get': { method: 'GET', route: 'auto-edit/delegation' },
  'delegation.set': { method: 'POST', route: 'auto-edit/delegation' },
  'experience.find': { method: 'POST', route: 'auto-edit/experience/find' },
  'experience.card': { method: 'GET', route: 'auto-edit/experience/{cardId}' },
  'context.project': { method: 'GET', route: 'context' },
  'context.material': { method: 'POST', route: 'context/material' },
});

/**
 * Resolve a business action to its Studio HTTP method and project-base-relative route.
 * Returns null for an unknown action; throws `usage` (exit 2) when a required path parameter is missing.
 * Note `task.amend` is a PATCH; callers must pass the method through to `request(route, body, {method})`.
 * @param {string} action
 * @param {Record<string, any>} [params]
 */
export function routeForAction(action, params = {}) {
  const spec = HOST_ACTION_ROUTES[action];
  if (!spec) return null;
  const missing = [];
  const route = spec.route.replace(/\{(\w+)\}/g, (_, name) => {
    const value = params?.[name];
    if (typeof value !== 'string' || !value) { missing.push(name); return ''; }
    return encodeURIComponent(value);
  });
  if (missing.length) {
    throw new AutoEditError('usage', `routeForAction(${action}) needs ${missing.join(', ')}`, {
      exitCode: 2, where: 'arguments',
      data: { code: 'usage', reason: 'missing-route-param', action, missing, nextActions: ['pass-route-parameters'] },
    });
  }
  return { action, method: spec.method, route: normalizeRoute(route) };
}

/** Constant-time comparison helper for tests/callers that need to check key equality without leaking fragments. */
export function keysEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}
