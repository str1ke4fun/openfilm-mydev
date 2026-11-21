// @ts-check
/**
 * fal's queue protocol: submit once to `<baseURL>/<model>`, checkpoint the job immediately (the accepted signal), poll
 * its status, then collect its result. On a restart the same job comes back as `ctx.resume` and is polled, never
 * submitted again.
 */
import { landing } from '../../common.mjs';
import { MediaError } from '../errors.mjs';

/** @typedef {import('../types.mjs').MediaProvider} MediaProvider */
/** @typedef {import('../types.mjs').MediaVerb} MediaVerb */

const baseOf = (/** @type {MediaProvider} */ provider) => String(provider.baseURL ?? '').replace(/\/+$/, '');
/** @returns {Record<string, string>} */
const authOf = (/** @type {{ key?: string }} */ ctx) => (ctx.key ? { authorization: `Key ${ctx.key}` } : {});

/** A non-OK answer as a throwable with its HTTP status. */
async function refusal(/** @type {MediaProvider} */ provider, /** @type {Response} */ res) {
  const body = await res.text().catch(() => '');
  return Object.assign(new Error(`${provider.name ?? provider.id} answered ${res.status}${body ? `: ${body.slice(0, 300)}` : ''}`), { status: res.status });
}

/**
 * An adapter bound to one fetch implementation (`globalThis.fetch` by default). `ctx.fetch` also works.
 * @param {{ fetch?: typeof fetch }} [deps]
 * @returns {import('../types.mjs').MediaAdapter}
 */
export function createFalQueueAdapter({ fetch: injected } = {}) {
  return {
    api: 'fal-queue',
    capabilities: ['image', 'video'],

    async run(provider, verb, args, ctx) {
      if (verb !== 'image' && verb !== 'video') {
        throw new MediaError('unsupported-api', `${provider.name ?? provider.id} does not run ${verb}.`, { retryable: false });
      }
      const doFetch = injected ?? ctx.fetch ?? fetch;
      const base = baseOf(provider);
      const model = ctx.model ?? provider.models?.find((m) => m.capability === verb)?.id;
      if (!model) throw new MediaError('model-missing', `${provider.name ?? provider.id} names no ${verb} model.`, { retryable: false });

      /** @type {any} */
      let job = ctx.resume;
      if (!job) {
        const { out: _out, ...input } = args;
        const res = await doFetch(`${base}/${model}`, {
          method: 'POST',
          headers: { ...authOf(ctx), 'content-type': 'application/json' },
          body: JSON.stringify(input),
          signal: ctx.signal,
        });
        if (!res.ok) throw await refusal(provider, res);
        job = await res.json();
        /* the only reliable accepted signal: right after the service took the job */
        await ctx.checkpoint?.(job);
      }

      const finished = await poll(doFetch, provider, model, job, base, ctx);
      const responseUrl = finished.response_url ?? `${base}/${model}/requests/${finished.request_id}`;
      const res = await doFetch(responseUrl, { headers: authOf(ctx), signal: ctx.signal });
      if (!res.ok) throw await refusal(provider, res);
      const answer = /** @type {any} */ (await res.json());
      const url = answer?.video?.url ?? answer?.images?.[0]?.url ?? answer?.url
        ?? (typeof answer?.output === 'string' ? answer.output : answer?.output?.[0]?.url);
      if (!url) throw new MediaError('server-error', `${provider.name ?? provider.id} returned no file.`, { retryable: false });

      /* the result lives on storage, not the queue: fetching it must not carry the queue key */
      const file = await doFetch(url, { signal: ctx.signal });
      if (!file.ok) throw Object.assign(new Error(`The result could not be fetched (${file.status}).`), { status: file.status });
      const bytes = new Uint8Array(await file.arrayBuffer());
      const path = verb === 'video'
        ? landing('video', args.out ?? 'clip', 'mp4')
        : landing('image', args.out ?? 'image', 'png');
      return {
        files: [{ path, bytes }],
        index: [{ src: path, kind: verb }],
        receipt: { provider: provider.id, model, request_id: finished.request_id ?? job.request_id ?? null, src: path },
      };
    },

    async refresh() {
      return [];
    },

    async probe() {
      /* fal offers no free model/health endpoint; do not pretend a paid generation is a probe */
      return { status: 'unknown', checkedAt: Date.now(), source: 'queue' };
    },
  };
}

/**
 * Poll until the job is complete, with an injectable sleep so tests never wait. A failed job is an error; the executor
 * still sees the attempt as accepted (it checkpointed the job) and never submits it elsewhere.
 * @param {typeof fetch} doFetch
 * @param {MediaProvider} provider
 * @param {string} model
 * @param {any} initial
 * @param {string} base
 * @param {any} ctx
 */
async function poll(doFetch, provider, model, initial, base, ctx) {
  let job = typeof initial === 'string' ? { request_id: initial } : { ...initial };
  if (!job.request_id && !job.status_url) throw new MediaError('server-error', 'The job has no id to resume.', { retryable: false });
  const maxPolls = Number(ctx.maxPolls) || 600;
  const interval = Number(ctx.pollIntervalMs) || 1000;
  for (let poll = 0; poll < maxPolls; poll++) {
    const statusUrl = job.status_url ?? `${base}/${model}/requests/${job.request_id}/status`;
    const res = await doFetch(statusUrl, { headers: authOf(ctx), signal: ctx.signal });
    if (!res.ok) throw await refusal(provider, res);
    const body = /** @type {any} */ (await res.json());
    if (body.status_url) job.status_url = body.status_url;
    if (body.response_url) job.response_url = body.response_url;
    const status = body.status ?? body.request_status;
    if (status === 'COMPLETED' || status === 'OK') return job;
    if (status === 'FAILED' || status === 'ERROR' || status === 'CANCELLED') {
      const why = typeof body.error === 'string' ? body.error : body.error?.message ?? body.detail ?? status;
      throw new MediaError('server-error', `${provider.name ?? provider.id} could not make this: ${why}`, { retryable: false });
    }
    await (typeof ctx.sleep === 'function' ? ctx.sleep(interval) : new Promise((done) => setTimeout(done, interval)));
  }
  throw new MediaError('timeout', `${provider.name ?? provider.id} did not finish in time; the job can be resumed.`, { retryable: false, accepted: true });
}

/** The bundled adapter, using the process's fetch. */
export default createFalQueueAdapter();
