// @ts-check
/**
 * A custom gateway's smallest useful JSON protocol: POST `<baseURL>/<verb>` with the model and flags, and read back
 * files as base64, bytes or addresses. It is how a company gateway joins without a vendor-named adapter.
 *
 * Same-origin result addresses are fetched with the key; another host is fetched without it, so a key never follows a
 * redirect to somebody else's storage.
 */
import { extOf } from '../../common.mjs';

/** @typedef {import('../types.mjs').MediaProvider} MediaProvider */
/** @typedef {import('../types.mjs').MediaVerb} MediaVerb */

/** Where a verb's bytes land when the gateway answers with them directly: under assets/, as get.mjs requires. */
const DIR = { image: 'assets/image', video: 'assets/video', tts: 'assets/audio/vo', music: 'assets/audio/music', sfx: 'assets/audio/sfx', cutout: 'assets/image', asr: 'assets/transcript' };
const TYPE = { image: 'image', video: 'video', tts: 'audio', music: 'audio', sfx: 'audio', cutout: 'image', asr: 'text' };

/**
 * @param {{ fetch?: typeof fetch }} [deps]
 * @returns {import('../types.mjs').MediaAdapter}
 */
export function createMediaJsonAdapter({ fetch: injected } = {}) {
  const doFetch = injected ?? fetch;

  /** @param {Response} res */
  const failure = async (res) => Object.assign(new Error(`The media gateway answered ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`), { status: res.status });

  return {
    api: 'media-json',
    capabilities: ['image', 'video', 'tts', 'music', 'sfx', 'asr', 'cutout', 'image-search', 'video-search', 'translate', 'web-search'],

    async run(provider, verb, args, ctx) {
      const base = String(provider.baseURL).replace(/\/+$/, '');
      const res = await doFetch(`${base}/${verb}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ctx.key}` },
        body: JSON.stringify({ provider: provider.id, model: ctx.model ?? null, verb, args }),
        signal: ctx.signal,
      });
      if (!res.ok) throw await failure(res);
      const type = res.headers.get('content-type') ?? '';
      if (!/json/i.test(type)) {
        const bytes = new Uint8Array(await res.arrayBuffer());
        const path = `${/** @type {Record<string, string>} */ (DIR)[verb] ?? 'media'}/${args.out ?? verb}.${extOf(type, 'bin')}`;
        return { files: [{ path, bytes }], index: [], receipt: { provider: provider.id, model: ctx.model ?? null } };
      }
      const answer = /** @type {any} */ (await res.json());
      const files = [];
      for (const file of answer.files ?? []) {
        if (typeof file.b64 === 'string' || typeof file.bytes === 'string') {
          files.push({ path: file.path, bytes: new Uint8Array(Buffer.from(file.b64 ?? file.bytes, 'base64')) });
        } else if (typeof file.url === 'string') {
          files.push(await fetchResult(file.url, file.path, provider, ctx));
        }
      }
      return { files, index: answer.index ?? [], receipt: answer.receipt ?? { provider: provider.id, model: ctx.model ?? null } };
    },

    async refresh(provider, ctx = {}) {
      const base = String(provider.baseURL).replace(/\/+$/, '');
      try {
        const res = await doFetch(`${base}/models`, { headers: { authorization: `Bearer ${ctx.key ?? ''}` } });
        if (!res.ok) return [];
        const body = /** @type {any} */ (await res.json());
        return (Array.isArray(body) ? body : body.models ?? [])
          .filter((/** @type {any} */ model) => model && typeof model.id === 'string' && model.id && typeof model.capability === 'string' && model.capability)
          .map((/** @type {any} */ model) => ({ ...model }));
      } catch {
        return [];
      }
    },

    async probe(provider, ctx = {}) {
      const base = String(provider.baseURL).replace(/\/+$/, '');
      const startedAt = Date.now();
      try {
        const res = await doFetch(`${base}/health`, { headers: { authorization: `Bearer ${ctx.key ?? ''}` } });
        return {
          status: res.status === 401 || res.status === 403 ? 'invalid-key' : res.ok ? 'ready' : 'unreachable',
          checkedAt: Date.now(),
          latencyMs: Date.now() - startedAt,
          source: 'gateway',
        };
      } catch {
        return { status: 'unreachable', checkedAt: Date.now(), latencyMs: Date.now() - startedAt, source: 'gateway' };
      }
    },
  };

  /** @param {string} url @param {string} path @param {MediaProvider} provider @param {any} ctx */
  async function fetchResult(url, path, provider, ctx) {
    const sameOrigin = (() => { try { return new URL(url).origin === new URL(provider.baseURL).origin; } catch { return false; } })();
    const res = await doFetch(url, { headers: sameOrigin ? { authorization: `Bearer ${ctx.key}` } : {} });
    if (!res.ok) throw Object.assign(new Error(`The media gateway's result could not be fetched (${res.status}).`), { status: res.status });
    return { path: path ?? `assets/media/result.${extOf(res.headers.get('content-type'), 'bin')}`, bytes: new Uint8Array(await res.arrayBuffer()) };
  }
}

/** Unused marker kept for the type checker: what a result type a verb makes. */
export const outputTypeOf = (/** @type {MediaVerb} */ verb) => /** @type {Record<string, string>} */ (TYPE)[verb] ?? 'text';

export default createMediaJsonAdapter();
