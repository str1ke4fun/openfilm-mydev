/**
 * The models a provider says it serves, asked of its own address: OpenAI's `GET {base}/models`, Anthropic's
 * `GET {base}/v1/models`. The wizard shows them so a person picks a model id instead of typing it; nothing here is
 * written to a disk. The key, when the person has typed one, is sent as that service's own header and never appears
 * in a result or an error. Reads no Electron module, and `node --test` supplies its own fetch.
 */
import { validBaseURL } from './base-url.mjs';
import { redact } from './harness-profile.mjs';

/** The API formats a provider may be set up on, as DSH names them (setup-flow.mjs PROVIDER_APIS). */
export const MODEL_APIS = Object.freeze(['openai-responses', 'openai-completions', 'anthropic-messages']);

/** A list answer larger than this is a page, not a model list. */
const MAX_BODY = 2 * 1024 * 1024;

/** More than this is not a list a person picks from. */
const MAX_MODELS = 500;

const fail = (code, error, extra = {}) => ({ ok: false, code, error, ...extra });

/**
 * The request that asks `api` at `baseURL` for its models, in that service's own shape.
 * @param {string} api
 * @param {string} baseURL
 * @param {string} [key]
 */
export function modelsRequest(api, baseURL, key = '') {
  const base = String(baseURL ?? '').trim().replace(/\/+$/, '');
  if (api === 'anthropic-messages') {
    return {
      url: `${base}/v1/models?limit=1000`,
      headers: {
        accept: 'application/json',
        'anthropic-version': '2023-06-01',
        ...(key ? { 'x-api-key': key } : {}),
      },
    };
  }
  return {
    url: `${base}/models`,
    headers: {
      accept: 'application/json',
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
  };
}

/** One list item as the wizard needs it: the id, and a display name when the service has a different one. */
function modelOf(item) {
  if (typeof item === 'string') return { id: item };
  const id = String(item?.id ?? '').trim();
  if (!id) return null;
  const name = String(item?.display_name ?? item?.name ?? '').trim();
  return name && name !== id ? { id, name } : { id };
}

/**
 * Ask the provider's address for its models. Answers `{ ok: true, models: [{ id, name? }] }`, or the reason in the
 * service's own words with a `code` the page words (like probeModel's): `invalid-provider`, `key-refused`, `web-page`,
 * `unreachable`, `answered`. The key is never echoed.
 * @param {{ baseURL?: string, api?: string, key?: string }} input
 * @param {{ fetch?: typeof fetch, timeoutMs?: number }} [options]
 */
export async function listModels(input = {}, { fetch: fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
  const baseURL = String(input.baseURL ?? '').trim();
  const api = String(input.api ?? '').trim();
  const key = typeof input.key === 'string' ? input.key : '';
  if (!MODEL_APIS.includes(api)) return fail('invalid-provider', 'Choose one of the three API formats.');
  if (!validBaseURL(baseURL)) return fail('invalid-provider', 'The address must be https, or plain http only for this computer.');
  const request = modelsRequest(api, baseURL, key);

  let res;
  try {
    res = await fetchImpl(request.url, { method: 'GET', headers: request.headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return fail('unreachable', redact(`The service could not be reached: ${reason}`));
  }

  const page = /text\/html/i.test(res.headers?.get?.('content-type') ?? '');
  let body = '';
  try { body = await res.text(); } catch { /* no body */ }
  if (body.length > MAX_BODY) return fail('answered', `The answer at ${request.url} was too large to be a model list.`, { status: res.status });

  let json = null;
  try { json = JSON.parse(body); } catch { /* not JSON */ }
  const list = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : null;

  if (res.ok && !page && list) {
    const seen = new Set();
    const models = [];
    for (const item of list) {
      const model = modelOf(item);
      if (!model || seen.has(model.id)) continue;
      seen.add(model.id);
      models.push(model);
      if (models.length >= MAX_MODELS) break;
    }
    if (models.length) return { ok: true, models };
    return fail('answered', `The service at ${request.url} listed no models.`, { status: res.status });
  }

  let message = String(json?.error?.message ?? json?.message ?? body ?? '').slice(0, 300);
  if (res.status === 401 || res.status === 403) return fail('key-refused', 'The service did not accept this key.', { url: request.url, status: res.status });
  if (page || /^\s*</.test(body)) return fail('web-page', `${request.url} answers with a web page (${res.status}), not the API: check the address and the API format.`, { url: request.url, status: res.status });
  if (res.ok) return fail('answered', message ? redact(message) : `The service at ${request.url} did not answer with a model list.`, { url: request.url, status: res.status });
  if (message) return fail('answered', redact(message), { url: request.url, status: res.status });
  return fail('answered', `The service answered ${res.status}.`, { url: request.url, status: res.status });
}
