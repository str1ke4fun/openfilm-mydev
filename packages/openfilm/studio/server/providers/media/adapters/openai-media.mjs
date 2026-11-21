// @ts-check
/**
 * OpenAI-compatible media: image generations (`/images/generations`), speech (`/audio/speech`) and transcription
 * (`/audio/transcriptions`), all against `provider.baseURL` with `Authorization: Bearer <key>`. A gateway that speaks
 * the same three endpoints works by changing only `baseURL` and `api`.
 */
import { basename } from 'node:path';
import { extOf, landing, mimeOf, number, text } from '../../common.mjs';
import { MediaError } from '../errors.mjs';

/** @typedef {import('../types.mjs').MediaProvider} MediaProvider */
/** @typedef {import('../types.mjs').MediaVerb} MediaVerb */
/** @typedef {import('../../contract.mjs').RunContext} RunContext */

const baseOf = (/** @type {MediaProvider} */ provider) => String(provider.baseURL ?? '').replace(/\/+$/, '');

/** The model this run uses: the chosen one, else the provider's first for the capability. */
function chosenModel(/** @type {MediaProvider} */ provider, /** @type {MediaVerb} */ verb, /** @type {RunContext} */ ctx) {
  if (ctx.model) return ctx.model;
  const capability = verb === 'asr' ? 'asr' : verb === 'tts' ? 'tts' : 'image';
  const model = provider.models?.find((m) => m.capability === capability);
  if (!model) throw new MediaError('model-missing', `${provider.name ?? provider.id} names no ${capability} model.`, { retryable: false });
  return model.id;
}

/** A non-OK answer as a throwable with its HTTP status; the executor turns the status into a media error code. */
async function refusal(/** @type {MediaProvider} */ provider, /** @type {Response} */ res) {
  const body = await res.text().catch(() => '');
  return Object.assign(new Error(`${provider.name ?? provider.id} answered ${res.status}${body ? `: ${body.slice(0, 300)}` : ''}`), { status: res.status });
}

/**
 * An adapter bound to one fetch implementation (`globalThis.fetch` by default). Tests pass a fake; a run may also pass
 * `ctx.fetch`.
 * @param {{ fetch?: typeof fetch }} [deps]
 * @returns {import('../types.mjs').MediaAdapter}
 */
export function createOpenAIMediaAdapter({ fetch: injected } = {}) {
  return {
    api: 'openai-media',
    capabilities: ['image', 'tts', 'asr'],

    async run(provider, verb, args, ctx) {
      const doFetch = injected ?? ctx.fetch ?? fetch;
      const base = baseOf(provider);
      const model = chosenModel(provider, verb, ctx);
      const headers = { ...(ctx.key ? { authorization: `Bearer ${ctx.key}` } : {}) };
      /** @param {string} path @param {RequestInit} init */
      const send = (path, init) => doFetch(`${base}${path}`, { ...init, headers: { ...headers, ...init.headers }, signal: ctx.signal });

      if (verb === 'image') {
        const prompt = text(args.prompt);
        if (!prompt) throw new MediaError('invalid-request', '--prompt is required.', { retryable: false });
        const body = {
          model,
          prompt,
          n: number(args.n) ?? 1,
          response_format: 'b64_json',
          ...(text(args.size) ? { size: text(args.size) } : {}),
          ...(text(args.quality) ? { quality: text(args.quality) } : {}),
        };
        const res = await send('/images/generations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        if (!res.ok) throw await refusal(provider, res);
        const answer = /** @type {any} */ (await res.json());
        const item = answer?.data?.[0];
        if (!item) throw new MediaError('server-error', `${provider.name ?? provider.id} returned no image.`, { retryable: true });
        const bytes = typeof item.b64_json === 'string'
          ? new Uint8Array(Buffer.from(item.b64_json, 'base64'))
          : new Uint8Array(await (await doFetch(item.url)).arrayBuffer());
        const path = landing('image', args.out ?? 'image', extOf(text(args.format) === 'jpeg' ? 'image/jpeg' : 'image/png'));
        return {
          files: [{ path, bytes }],
          index: [{ src: path, kind: 'image' }],
          receipt: { provider: provider.id, model, images: [{ src: path }] },
        };
      }

      if (verb === 'tts') {
        const input = text(args.text);
        if (!input) throw new MediaError('invalid-request', '--text is required.', { retryable: false });
        const body = {
          model,
          input,
          voice: text(args.voice) || 'alloy',
          response_format: 'mp3',
          ...(number(args.speed) != null ? { speed: number(args.speed) } : {}),
        };
        const res = await send('/audio/speech', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        if (!res.ok) throw await refusal(provider, res);
        const bytes = new Uint8Array(await res.arrayBuffer());
        const path = landing('audio/vo', args.out ?? 'voice', extOf(res.headers.get('content-type'), 'mp3'));
        return {
          files: [{ path, bytes }],
          index: [{ src: path, kind: 'audio' }],
          receipt: { provider: provider.id, model, src: path },
        };
      }

      if (verb === 'asr') {
        const src = text(args.src);
        if (!src) throw new MediaError('invalid-request', '--src is required.', { retryable: false });
        const bytes = await ctx.read(src);
        const form = new FormData();
        form.append('file', new Blob([/** @type {BlobPart} */ (bytes)], { type: mimeOf(src) }), basename(src));
        form.append('model', model);
        form.append('response_format', 'verbose_json');
        form.append('timestamp_granularities[]', 'word');
        const res = await send('/audio/transcriptions', { method: 'POST', body: form });
        if (!res.ok) throw await refusal(provider, res);
        const answer = /** @type {any} */ (await res.json());
        const words = Array.isArray(answer.words)
          ? answer.words.map((/** @type {any} */ word) => ({ token: word.word ?? word.token, start: word.start, end: word.end }))
          : [];
        const dur = number(answer.duration) ?? (words.length ? words.at(-1).end : null);
        return {
          files: [],
          index: [{ src, ...(dur != null ? { dur } : {}), text: text(answer.text), transcribed: true, ...(words.length ? { words } : {}) }],
          receipt: { provider: provider.id, model, src, text: text(answer.text), words: words.length },
        };
      }

      throw new MediaError('unsupported-api', `${provider.name ?? provider.id} does not run ${verb}.`, { retryable: false });
    },

    async refresh(provider, ctx = {}) {
      const doFetch = injected ?? /** @type {any} */ (ctx).fetch ?? fetch;
      try {
        const res = await doFetch(`${baseOf(provider)}/models`, { headers: { authorization: `Bearer ${/** @type {any} */ (ctx).key ?? ''}` } });
        if (!res.ok) return [];
        const answer = /** @type {any} */ (await res.json());
        const models = Array.isArray(answer?.data) ? answer.data : [];
        return models.filter((/** @type {any} */ model) => typeof model.capability === 'string');
      } catch {
        return [];
      }
    },

    async probe(provider, ctx = {}) {
      const doFetch = injected ?? /** @type {any} */ (ctx).fetch ?? fetch;
      const startedAt = Date.now();
      try {
        const res = await doFetch(`${baseOf(provider)}/models`, { headers: { authorization: `Bearer ${/** @type {any} */ (ctx).key ?? ''}` } });
        return {
          status: res.status === 401 || res.status === 403 ? 'invalid-key' : res.ok ? 'ready' : 'unreachable',
          checkedAt: Date.now(),
          latencyMs: Date.now() - startedAt,
          source: 'models',
        };
      } catch {
        return { status: 'unreachable', checkedAt: Date.now(), latencyMs: Date.now() - startedAt, source: 'models' };
      }
    },
  };
}

/** The bundled adapter, using the process's fetch. */
export default createOpenAIMediaAdapter();
