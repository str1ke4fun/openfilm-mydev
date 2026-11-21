// @ts-check
/**
 * Provider lookup for the resolver: the catalog's flat providers merged with the person's settings; one key per
 * provider id; and a cached RuntimeProvider per flat provider. Nothing here makes a request.
 */
import { mergeProviders, validateBaseURL } from './catalog.mjs';
import { createRuntimeProvider } from './runtime.mjs';
import { adapterFor, mediaAdapters } from './adapters/index.mjs';

/** @typedef {import('./types.mjs').MediaProvider} MediaProvider */
/** @typedef {import('./types.mjs').MediaAdapter} MediaAdapter */
/** @typedef {import('./types.mjs').RuntimeProvider} RuntimeProvider */

/**
 * Build the registry the router and executor use.
 * @param {{
 *   settings?: { providers?: Record<string, Partial<MediaProvider>> | Partial<MediaProvider>[], keys?: Record<string, string>, off?: string[] },
 *   catalog?: { providers?: MediaProvider[] } | MediaProvider[],
 *   env?: Record<string, string | undefined>,
 * }} [options]
 */
export function createRegistry({ settings = {}, catalog = { providers: [] }, env = process.env } = {}) {
  const providers = mergeProviders(catalog, settings.providers ?? {});
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  /** @type {Map<string, RuntimeProvider>} */
  const runtimes = new Map();
  const off = new Set(settings.off ?? []);

  /** Apply the settings' on/off state without losing the provider's own `enabled`. An unsafe address also stays out. */
  for (const provider of providers) {
    try {
      validateBaseURL(provider.baseURL);
    } catch (e) {
      provider.enabled = false;
      provider.invalidBaseURL = e instanceof Error ? e.message : String(e);
    }
    if (off.has(provider.id)) provider.enabled = false;
  }

  /** The adapter for a provider (or an api name), or null when this build has none.
   * @param {MediaProvider | string | null | undefined} providerOrApi */
  const adapter = (providerOrApi) => {
    const api = typeof providerOrApi === 'string' ? providerOrApi : providerOrApi?.api;
    if (!api) return null;
    try {
      return adapterFor(api);
    } catch {
      return null;
    }
  };

  /** @param {MediaProvider | null | undefined} provider */
  const keyOf = (provider) => {
    if (!provider) return null;
    const kept = settings.keys?.[provider.id];
    if (typeof kept === 'string' && kept) return kept;
    if (!provider.apiKeyEnv) return '';
    const fromEnv = env?.[provider.apiKeyEnv];
    return typeof fromEnv === 'string' && fromEnv ? fromEnv : null;
  };

  return {
    catalog,
    providers,
    settings,
    env,
    adapters: mediaAdapters,

    /** @param {string} id */
    provider: (id) => byId.get(id) ?? null,

    /**
     * The model a candidate names, or null.
     * @param {MediaProvider | string} provider
     * @param {string} id
     */
    model(provider, id) {
      const flat = typeof provider === 'string' ? byId.get(provider) : provider;
      return flat?.models?.find((model) => model.id === id) ?? null;
    },

    /** The key a provider runs with; null when it needs one and has none; '' when it needs none. */
    key: keyOf,

    /** The adapter for a provider or api, or null (unsupported-api). */
    adapterFor: adapter,

    /** Whether this build has no adapter for a provider's api. @param {MediaProvider | null} provider */
    unsupported: (provider) => Boolean(provider) && adapter(provider) === null,

    /**
     * A cached runtime provider, or null when there is no such provider. A provider whose api has no adapter throws
     * `unsupported-api`, so the resolver reports it instead of crashing or silently skipping.
     * @param {string} id @returns {RuntimeProvider | null}
     */
    runtime(id) {
      const provider = byId.get(id);
      if (!provider) return null;
      const found = runtimes.get(id);
      if (found) return found;
      const chosen = adapter(provider);
      if (!chosen) throw Object.assign(new Error(`No media adapter for the "${provider.api}" api.`), { code: 'unsupported-api' });
      const runtime = createRuntimeProvider(provider, /** @type {MediaAdapter} */ (chosen), settings, env);
      runtimes.set(id, runtime);
      return runtime;
    },
  };
}
