// @ts-check
/**
 * The thin wrapper that makes a flat MediaProvider look like the `Provider` shape `get.mjs` already uses
 * (contract §4.4). It groups the flat `models[]` by capability for the old UI, adds `voice`/`web-fetch`, and sends
 * runs through the adapter chosen by `api`.
 */

/** @typedef {import('./types.mjs').MediaAdapter} MediaAdapter */
/** @typedef {import('./types.mjs').MediaProvider} MediaProvider */
/** @typedef {import('./types.mjs').RuntimeProvider} RuntimeProvider */
/** @typedef {import('./types.mjs').Capability} Capability */

/** Group a flat model list by capability, keeping the spec and dialogue flag the old UI reads.
 * @param {import('./types.mjs').MediaModel[] | null | undefined} models
 * @returns {Record<string, any[]>} */
function groupModels(models) {
  /** @type {Record<string, any[]>} */
  const grouped = {};
  for (const model of models ?? []) {
    const capability = model?.capability;
    if (!capability) continue;
    (grouped[capability] ??= []).push({
      id: model.id,
      ...(model.name ? { name: model.name } : {}),
      ...(model.spec ? { spec: model.spec } : {}),
      ...(model.features?.dialogue ? { dialogue: true } : {}),
      ...(model.features ? { features: model.features } : {}),
      /* the card's own facts (novice-onboarding §4.2): what it takes and makes, its limits, cost and privacy.
         Listed one by one, so nothing else a model carries — a key above all — reaches the page. */
      ...(model.io ? { io: model.io } : {}),
      ...(model.limits ? { limits: model.limits } : {}),
      ...(model.cost ? { cost: model.cost } : {}),
      ...(model.privacy ? { privacy: model.privacy } : {}),
    });
  }
  return grouped;
}

/** The verbs a grouped model list serves: its capabilities, plus voice for tts and web-fetch for web-search.
 * @param {Record<string, any[]>} grouped @returns {any[]} */
function verbsFor(grouped) {
  const verbs = Object.keys(grouped);
  if (grouped.tts) verbs.push('voice');
  if (grouped['web-search']) verbs.push('web-fetch');
  return /** @type {any[]} */ ([...new Set(verbs)]);
}

/**
 * A flat provider as the runtime Provider `get.mjs` calls, bound to one adapter.
 * @param {MediaProvider} flat
 * @param {MediaAdapter} adapter
 * @param {{ keys?: Record<string, string>, off?: string[] }} [settings]
 * @param {Record<string, string | undefined>} [env]
 * @returns {RuntimeProvider}
 */
export function createRuntimeProvider(flat, adapter, settings = {}, env = {}) {
  /** The key this provider would run with, for free probes and refreshes. */
  const key = () => settings.keys?.[flat.id] || (flat.apiKeyEnv ? env[flat.apiKeyEnv] ?? '' : '');

  /** A refresh or probe of a service that does not answer must not hold Settings open: each request gets a deadline.
   * @param {{ fetch?: typeof fetch, timeoutMs?: number }} [options] */
  const withDeadline = (options = {}) => {
    const doFetch = options.fetch ?? fetch;
    const timeoutMs = options.timeoutMs ?? 10_000;
    return (/** @type {any} */ input, /** @type {RequestInit} */ init = {}) =>
      doFetch(input, { ...init, signal: init.signal ?? AbortSignal.timeout(timeoutMs) });
  };

  /** @type {RuntimeProvider & { degraded?: boolean }} */
  const runtime = {
    id: flat.id,
    name: flat.name ?? flat.id,
    env: flat.apiKeyEnv ?? '',
    keysUrl: flat.keysUrl ?? '',
    billingUrl: flat.billingUrl ?? '',
    ...(flat.pricingUrl ? { pricingUrl: flat.pricingUrl } : {}),
    /* no key named: it connects in one click, as a free service does (a person may still add an environment name) */
    ...(flat.apiKeyEnv ? {} : { keyless: true }),
    verbs: /** @type {any[]} */ ([]),
    models: {},
    mediaProvider: flat,
    adapter,
    degraded: false,

    modelFor(capability, requested) {
      const models = flat.models.filter((model) => model.capability === capability);
      return models.find((model) => model.id === requested) ?? models[0] ?? null;
    },

    async run(verb, args, ctx) {
      return adapter.run(flat, verb, args, { ...ctx, provider: flat });
    },

    /**
     * Ask the adapter what models it offers now. Never throws: on failure the previous list stays and the provider is
     * marked degraded, so a route can still explain itself.
     * @param {{ force?: boolean, fetch?: typeof fetch }} [options]
     */
    async refresh(options = {}) {
      if (!adapter.refresh) return;
      try {
        const found = await adapter.refresh(flat, { key: key(), ...options, fetch: withDeadline(options) });
        if (Array.isArray(found) && found.length) {
          /* merge by id: a discovered list adds/updates fields, it does not erase a model the person declared */
          const byId = new Map((flat.models ?? []).map((model) => [model.id, model]));
          for (const model of found) if (model?.id) byId.set(model.id, { ...byId.get(model.id), ...model });
          flat.models = [...byId.values()];
          runtime.models = groupModels(flat.models);
          runtime.verbs = verbsFor(runtime.models);
        }
        runtime.degraded = false;
      } catch {
        runtime.degraded = true;
      }
    },

    /**
     * A cheap, non-generating check. Adapters without one answer `unknown` rather than pretending a paid run passed.
     * @param {{ fetch?: typeof fetch }} [options]
     */
    async probe(options = {}) {
      if (!adapter.probe) return { status: 'unknown', checkedAt: Date.now() };
      try {
        return await adapter.probe(flat, { key: key(), ...options, fetch: withDeadline(options) });
      } catch (e) {
        return { status: 'unreachable', checkedAt: Date.now(), detail: e instanceof Error ? e.message : String(e) };
      }
    },
  };

  runtime.models = groupModels(flat.models);
  runtime.verbs = verbsFor(runtime.models);
  return runtime;
}
