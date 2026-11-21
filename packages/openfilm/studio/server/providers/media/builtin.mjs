// @ts-check
/**
 * The built-in providers (openai.mjs, fal.mjs, local.mjs, …) as flat `MediaProvider` entries, so the router and
 * `openfilm models` see one shape. The adapter protocol stays the provider's own module: these entries are for
 * capability matching, explanation and ordering, never for calling the service.
 */

/** @typedef {import('./types.mjs').MediaProvider} MediaProvider */
/** @typedef {import('./types.mjs').MediaModel} MediaModel */

/**
 * What a built-in provider costs and where it runs, when it does not say itself. Its own module predates
 * `cost/privacy`; a cloud service with the person's key is metered and cloud, Local services are free and local, and
 * OpenFilm's own service is metered and cloud. `unknown` is kept where the free tier makes either untrue.
 */
function defaultsOf(/** @type {string} */ id) {
  if (id === 'local') return { cost: { kind: /** @type {const} */ ('free') }, privacy: /** @type {const} */ ('local') };
  if (id === 'keenable') return { cost: { kind: /** @type {const} */ ('unknown') }, privacy: /** @type {const} */ ('cloud') };
  return { cost: { kind: /** @type {const} */ ('metered') }, privacy: /** @type {const} */ ('cloud') };
}

/** A model as the flat shape keeps it: the old `spec` and `dialogue` become `spec` and `features.dialogue`. */
function flatModel(/** @type {{ id: string, name?: string } & Record<string, unknown>} */ model, /** @type {string} */ capability) {
  const { dialogue, ...spec } = /** @type {{ dialogue?: boolean, [key: string]: unknown }} */ (model);
  return /** @type {MediaModel} */ ({
    id: model.id,
    ...(model.name ? { name: model.name } : {}),
    capability,
    ...(Object.keys(spec).some((key) => key !== 'id' && key !== 'name')
      ? { spec: /** @type {import('../contract.mjs').ModelSpec} */ (spec) }
      : {}),
    ...(dialogue ? { features: { dialogue: true } } : {}),
  });
}

/**
 * A built-in `Provider` as a flat entry. Its `api` is `builtin:<id>`: no adapter is looked up for it, so the router
 * uses the provider's own `run` through the registry bridge rather than an adapter.
 * @param {{ id: string, name?: string, env?: string, keysUrl?: string, billingUrl?: string, pricingUrl?: string,
 *   verbs?: string[], models?: Record<string, Array<{ id: string, name?: string } & Record<string, unknown>>> }} provider
 * @returns {MediaProvider}
 */
export function flatFromProvider(provider) {
  const defaults = defaultsOf(provider.id);
  /** @type {MediaModel[]} */
  const models = [];
  for (const [capability, list] of Object.entries(provider.models ?? {})) {
    for (const model of list ?? []) {
      models.push({
        ...flatModel(model, capability),
        ...defaults,
        source: 'catalog',
        status: 'ready',
      });
    }
  }
  /* A provider may serve a verb without naming a model (Azure's voices): one default candidate, so the route can
     choose it; get then leaves the model to the provider's own default. */
  const covered = new Set(models.map((model) => model.capability));
  for (const verb of provider.verbs ?? []) {
    const capability = /** @type {import('./types.mjs').Capability} */ (verb === 'voice' ? 'tts' : verb === 'web-fetch' ? 'web-search' : verb);
    if (covered.has(capability)) continue;
    models.push(/** @type {MediaModel} */ ({ id: '', name: provider.name ?? provider.id, capability, ...defaults, source: 'catalog', status: 'ready' }));
    covered.add(capability);
  }
  return /** @type {MediaProvider} */ ({
    id: provider.id,
    name: provider.name ?? provider.id,
    api: `builtin:${provider.id}`,
    baseURL: '',
    ...(provider.env ? { apiKeyEnv: provider.env } : {}),
    ...(provider.keysUrl ? { keysUrl: provider.keysUrl } : {}),
    ...(provider.billingUrl ? { billingUrl: provider.billingUrl } : {}),
    ...(provider.pricingUrl ? { pricingUrl: provider.pricingUrl } : {}),
    models,
    origin: 'built-in',
    builtIn: true,
  });
}

/**
 * Every built-in provider as a flat entry, in the order Settings lists them.
 * @param {Array<Parameters<typeof flatFromProvider>[0]>} providers
 * @returns {MediaProvider[]}
 */
export function flatFromProviders(providers) {
  return providers.map(flatFromProvider);
}

/**
 * Whether a flat provider is one of the built-in modules (not a user connection): its `api` names `builtin:`.
 * @param {MediaProvider} provider
 */
export const isBuiltIn = (provider) => typeof provider?.api === 'string' && provider.api.startsWith('builtin:');
