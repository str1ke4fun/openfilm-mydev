// @ts-check
/**
 * Which provider serves each verb of `openfilm get`, and the API of Studio's Settings → Services.
 *
 * A person's own key for ElevenLabs, Inworld, Cartesia, OpenAI, Google (the Gemini API), fal.ai, OpenRouter, Groq, Microsoft Azure (Azure AI Speech), Pexels,
 * Pixabay, Brave Search, Tavily or OpenFilm pays that service directly for what it can do. Each makes a kind of media with the model the person chose for
 * it (the provider's first unless they did). Keenable also works with no key: connected with one click, a key lifts its limits.
 * Who serves a verb: `--via <provider>` on the command, else the person's choice for that kind of media in Settings (`use`),
 * while it can; else nothing does. Every provider is treated alike: a kind with no choice goes to the first provider,
 * by name, that is connected and makes it (when one is connected, and when the one it had goes), and a choice the
 * person made is never changed.
 * Listing voices is part of voice-over: the provider that speaks finds the voices, so they never differ. Reading a web
 * page is part of web search the same way.
 */
import { HttpError, json, readJson } from '../http.mjs';
import { changeSettings, cleanKey, envKey, kindOf, modelFor, providerKey, readSettings } from '../keys.mjs';
import { shownService, withService } from '../custom-services.mjs';
import { cancelSignIn, signInState, signOut, startSignIn } from '../sign-in.mjs';
import { desktopAccount } from '../account.mjs';
import { accountProfile } from '../account-profile.mjs';
import elevenlabs from './elevenlabs.mjs';
import inworld from './inworld.mjs';
import cartesia from './cartesia.mjs';
import openai from './openai.mjs';
import google from './google.mjs';
import fal from './fal.mjs';
import openrouter from './openrouter.mjs';
import volcengine from './volcengine.mjs';
import pexels from './pexels.mjs';
import pixabay from './pixabay.mjs';
import brave from './brave.mjs';
import tavily from './tavily.mjs';
import groq from './groq.mjs';
import azure from './azure.mjs';
import doubao from './doubao.mjs';
import mimo from './mimo.mjs';
import keenable from './keenable.mjs';
import openfilm from './openfilm.mjs';
import local from './local.mjs';
import { addedProblems, addedProviders } from './added.mjs';
import { definedFrom, removeDefined } from './defined.mjs';

/**
 * @typedef {import('./contract.mjs').Provider} Provider @typedef {import('./contract.mjs').Verb} Verb
 * @typedef {import('../keys.mjs').ProviderSettings} ProviderSettings
 * @typedef {import('../http.mjs').Req} Req @typedef {import('../http.mjs').Res} Res
 */

/** The providers paid with the person's own key, and Local services, which takes none. */
const BUILT_IN = [elevenlabs, inworld, cartesia, openai, google, fal, openrouter, volcengine, pexels, pixabay, brave, tavily, groq, azure, doubao, mimo, keenable, openfilm, local];
/** Those, then the ones the person added (added.mjs), as last read (changed in place). */
const OWN = [...BUILT_IN];

/** The kinds of media the person chooses a provider and model for (Settings → Services). */
const USE_VERBS = /** @type {Verb[]} */ (['tts', 'music', 'sfx', 'asr', 'cutout', 'image', 'image-search', 'video-search', 'video', 'translate', 'web-search']);

export const listProviders = () => OWN;

/** The catalog Studio uses: the packaged presets, then the person's own catalog over them, read once.
 *  A missing or broken one leaves the built-in providers working; the reason is reported by `state()`. */
/** @type {any} */
let shippedCatalog;
/** @type {string} */
let catalogProblem = '';
/** @returns {Promise<import('./media/catalog.mjs').Catalog & { userVersion?: number }>} */
const mediaCatalog = async () => {
  if (!shippedCatalog) {
    const { loadCatalog, loadUserCatalog, mergeCatalogs } = await import('./media/catalog.mjs');
    const packaged = await loadCatalog().catch(() => /** @type {any} */ ({ version: 2, providers: [], routes: {}, fallback: {} }));
    let user = null;
    try { user = await loadUserCatalog(); } catch (e) { catalogProblem = e instanceof Error ? e.message : String(e); }
    shippedCatalog = mergeCatalogs(packaged, user);
  }
  return shippedCatalog;
};

/**
 * The person's flat providers (media-provider-contract §4.2): each becomes a `Provider` `get.mjs` can use, through
 * the adapter its `api` names. One whose api has no adapter is kept visible, so the reason is `unsupported-api` and not
 * a silent absence. A flat provider whose id is a built-in provider's is left to the built-in module (its key and id
 * are the same); the catalog still describes its models for routing.
 * @param {import('../keys.mjs').ProviderSettings} settings
 * @param {any[]} taken
 * @param {{ includeBuiltInIds?: boolean }} [options] `includeBuiltInIds`: a configured override of a built-in id too
 */
async function flatProviders(settings, taken, { includeBuiltInIds = false } = {}) {
  const configured = Object.keys(settings.providers ?? {});
  if (!configured.length) return [];
  const catalog = await mediaCatalog();
  const { createRegistry } = await import('./media/registry.mjs');
  const registry = createRegistry({ settings, catalog });
  return configured
    .filter((id) => (includeBuiltInIds || !BUILT_IN.some((p) => p.id === id)) && !taken.some((/** @type {{ id?: string }} */ p) => p.id === id))
    .map((id) => {
      try {
        return registry.runtime(id);
      } catch {
        const flat = registry.provider(id);
        if (!flat) return null;
        return {
          id: flat.id, name: flat.name ?? flat.id, env: flat.apiKeyEnv ?? '', keysUrl: flat.keysUrl ?? '', billingUrl: flat.billingUrl ?? '',
          verbs: [], models: {}, mediaProvider: flat, adapter: null, unsupportedApi: true,
          run: async () => { throw Object.assign(new Error(`No media adapter for the "${flat.api}" api.`), { code: 'unsupported-api' }); },
        };
      }
    })
    .filter(Boolean);
}
/**
 * The providers brought up to date: the ones the person added read again, their flat media providers added, and the
 * models of those whose service says what it offers (`refresh`).
 */
export async function freshProviders(/** @type {{ force?: boolean }} */ options = {}) {
  const settings = await readSettings();
  const added = await addedProviders(new Set(BUILT_IN.map((p) => p.id)));
  const flat = /** @type {any[]} */ (await flatProviders(settings, added));
  OWN.splice(BUILT_IN.length, OWN.length - BUILT_IN.length, ...added, ...flat);
  await Promise.all(OWN.map((p) => p.refresh?.(options)));
  return OWN;
}

/**
 * The provider `id` when it can serve `verb` now. `strict` (asked for by name on the command): a sentence saying why
 * not, instead of null.
 * @param {string} id @param {Verb} verb @param {ProviderSettings} settings @param {boolean} strict
 */
async function named(id, verb, settings, strict) {
  /* a provider the person configured wins over a built-in module of the same id (its address, models and key) */
  let provider = null;
  if (settings.providers?.[id]) {
    const flat = /** @type {any[]} */ (await flatProviders(settings, [], { includeBuiltInIds: true }));
    provider = flat.find((p) => p.id === id) ?? null;
  }
  provider ??= OWN.find((p) => p.id === id) ?? null;
  const fail = (/** @type {string} */ why) => { if (strict) throw new Error(why); return null; };
  if (!provider) return fail(`There is no provider "${id}": use ${OWN.map((p) => p.id).join(', ')}.`);
  if (/** @type {{ unsupportedApi?: boolean, mediaProvider?: { api?: string } }} */ (provider).unsupportedApi) {
    return fail(`${provider.name} uses the "${/** @type {{ mediaProvider?: { api?: string } }} */ (provider).mediaProvider?.api}" protocol, which this OpenFilm has no adapter for (unsupported-api).`);
  }
  /* a flat provider's address is checked when the registry is built: http off this computer, credentials, file: */
  const media = /** @type {{ enabled?: boolean, invalidBaseURL?: string } | undefined} */ (/** @type {any} */ (provider).mediaProvider);
  if (media?.enabled === false) {
    return fail(`${provider.name} is turned off${media.invalidBaseURL ? `: ${media.invalidBaseURL}` : '.'}`);
  }
  if (provider.ready && !provider.verbs.includes(verb)) {
    return fail(`No local model for ${verb} is installed and on: the person installs one in Studio (the OpenFilm logo at the top left opens Settings → Services → Local services).`);
  }
  if (!provider.verbs.includes(verb)) return fail(`${provider.name} does not do ${verb}.`);
  if (!providerKey(provider, settings)) {
    return fail(provider.keyless
      ? `${provider.name} is not connected: connect it in Studio (the OpenFilm logo at the top left opens Settings → Services), no key needed, or set ${provider.env}.`
      : `There is no ${provider.name} key: add one in Studio (the OpenFilm logo at the top left opens Settings → Services) or set ${provider.env}.`);
  }
  return provider;
}

/**
 * Each kind of media with no choice goes to the first provider, by name, that is connected and makes it (the header's
 * rule); the person's choices stay.
 * @param {ProviderSettings} s
 */
function fill(s) {
  const connected = OWN.filter((p) => providerKey(p, s)).sort((a, b) => a.name.localeCompare(b.name));
  for (const verb of USE_VERBS) {
    if (s.use[verb]) {
      /* a v1 choice gets its v2 candidate; a route already there (even one whose provider went) is not rewritten */
      if (!s.routes[verb]?.length) s.routes[verb] = [{ provider: s.use[verb], ...(s.model[verb] ? { model: s.model[verb] } : {}) }];
      continue;
    }
    const next = connected.find((p) => /** @type {readonly string[]} */ (p.verbs).includes(verb));
    if (!next) continue;
    s.use[verb] = next.id;
    /* the kind had no route at all: it gets this one; a route whose provider went stays, to be explained */
    if (!s.routes[verb]?.length) s.routes[verb] = [{ provider: next.id }];
  }
}

/** The project's media settings, when the project keeps any (`<project>/.film/settings.json`); never a key.
 * @param {string | null | undefined} root @returns {Promise<{ routes: Record<string, any[]>, budget: { maxUsd: number } | null }>} */
async function projectMediaFor(root) {
  const none = { routes: /** @type {Record<string, any[]>} */ ({}), budget: null };
  if (!root) return none;
  try {
    const [{ readFile }, { join }] = await Promise.all([import('node:fs/promises'), import('node:path')]);
    const raw = JSON.parse(await readFile(join(root, '.film', 'settings.json'), 'utf8'));
    const routes = raw && typeof raw.mediaRoutes === 'object' && raw.mediaRoutes ? raw.mediaRoutes : {};
    const maxUsd = raw?.budget?.maxUsd;
    const budget = typeof maxUsd === 'number' && Number.isFinite(maxUsd) && maxUsd >= 0 ? { maxUsd } : null;
    return { routes, budget };
  } catch { return none; }
}

/**
 * The registry the resolver needs over both worlds: the built-in provider modules (their own `run`) and the person's
 * flat providers (through an adapter). `key` answers a key or '' for nothing needed, null for missing.
 * @param {import('../keys.mjs').ProviderSettings} settings
 * @returns {Promise<any>}
 */
export async function routeRegistry(settings) {
  const catalog = await mediaCatalog();
  const [{ createRegistry }, { flatFromProviders, isBuiltIn }] = await Promise.all([
    import('./media/registry.mjs'), import('./media/builtin.mjs'),
  ]);
  const flat = createRegistry({ settings, catalog });
  const builtins = flatFromProviders(BUILT_IN).map((provider) => ({ ...provider, enabled: !(settings.off ?? []).includes(provider.id) }));
  const configured = new Set(Object.keys(settings.providers ?? {}));
  /* a catalog preset stays available (models list), but a built-in module wins an id collision unless the person
     configured that id themselves: `local` must remain the running local service, not the catalog's example address */
  const presets = flat.providers.filter((provider) => !configured.has(provider.id) && !BUILT_IN.some((p) => p.id === provider.id));
  const overrides = flat.providers.filter((provider) => configured.has(provider.id));
  const byId = new Map([...presets, ...builtins, ...overrides].map((provider) => [provider.id, provider]));
  /** @param {string} id */
  const existing = (id) => OWN.find((p) => p.id === id) ?? null;
  return {
    providers: [...byId.values()],
    provider: (/** @type {string} */ id) => byId.get(id) ?? null,
    model(/** @type {any} */ provider, /** @type {string} */ id) {
      const found = typeof provider === 'string' ? byId.get(provider) : provider;
      return found?.models?.find((/** @type {any} */ model) => model.id === id) ?? null;
    },
    key(/** @type {any} */ provider) {
      const builtIn = isBuiltIn(provider) ? existing(provider.id) : null;
      if (builtIn) {
        const found = providerKey(builtIn, settings);
        return found ? found.key : null;
      }
      if (provider.enabled === false) return null;
      const kept = settings.keys?.[provider.id];
      if (typeof kept === 'string' && kept) return kept;
      if (!provider.apiKeyEnv) return '';
      const fromEnv = process.env[provider.apiKeyEnv];
      return typeof fromEnv === 'string' && fromEnv ? fromEnv : null;
    },
    unsupported: (/** @type {any} */ provider) => (isBuiltIn(provider) ? false : flat.adapterFor(provider) === null),
    runtime(/** @type {string} */ id) {
      /* a configured override is the connection to use, even when its id is also a built-in provider's */
      if (Object.hasOwn(settings.providers ?? {}, id)) return flat.runtime(id);
      const builtIn = existing(id);
      return builtIn ?? flat.runtime(id);
    },
    adapterFor: flat.adapterFor,
  };
}

/**
 * The plan for one request, as `get` and `openfilm models explain` both need it: the project's routes, the person's
 * global routes and a v1 fallback, with `--via/--model/--fallback` on top. Pure after the settings and project file
 * are read; makes no request and reads no key value.
 * @param {string} verb @param {Record<string, unknown>} args
 * @param {{ settings: import('../keys.mjs').ProviderSettings, root?: string | null, via?: string, model?: string,
 *   fallback?: 'manual' | 'retryable' | 'always', maxCost?: 'free' | 'metered', privacy?: 'local' | 'cloud' | 'either',
 *   maxAttempts?: number }} options
 * @returns {Promise<any>}
 */
export async function routePlanFor(verb, args, { settings, root = null, via, model, fallback, maxCost, privacy, maxAttempts } = /** @type {any} */ ({})) {
  const [{ planRoute }, { requirementOf }] = await Promise.all([
    import('./media/route.mjs'), import('./media/capabilities.mjs'),
  ]);
  const registry = await routeRegistry(settings);
  const { routes: projectRoutes, budget } = await projectMediaFor(root);
  const planArgs = {
    ...args,
    ...(maxCost ? { 'max-cost': maxCost } : {}),
    ...(privacy ? { privacy } : {}),
  };
  /* a project budget of 0 asks for free models only; a larger one allows paid models (no exact price is enforced) */
  if (!maxCost && budget?.maxUsd === 0) planArgs['max-cost'] = 'free';
  /* a candidate that names no model is the provider's first for this capability (a v1 use/model migration) */
  const capability = requirementOf(verb, planArgs).capability;
  /** @param {any[] | undefined} list */
  const withFirstModel = (list) => (Array.isArray(list) ? list.map((entry) => ({
    ...entry,
    model: entry.model || registry.provider(entry.provider)?.models?.find((/** @type {any} */ model) => model.capability === capability)?.id || '',
  })) : list);
  const globalRoutes = withFirstModel(settings.routes?.[capability]);
  const projectCapability = withFirstModel(projectRoutes[capability]);
  /* `--model` without `--via` pins the model on the first provider of the route (contract §5.1): it never silently
     moves the request to another provider. */
  const pinned = via ?? (model ? (projectCapability?.[0]?.provider ?? globalRoutes?.[0]?.provider) : undefined);
  const planned = planRoute({
    verb,
    args: planArgs,
    settings: {
      ...settings,
      projectRoutes: { ...projectRoutes, [capability]: projectCapability },
      routes: { ...settings.routes, [capability]: globalRoutes },
      ...(maxAttempts ? { maxAttempts } : {}),
    },
    registry,
    cli: { ...(pinned ? { via: pinned } : {}), ...(model ? { model } : {}), ...(fallback ? { fallback } : {}) },
  });
  return { ...planned, registry };
}

/** The saved choices. */
export const providerSettings = () => readSettings();

/**
 * After a Local model came, went or was turned on or off: a kind it alone can make now goes to it, and a kind it can
 * no longer make goes to what else makes it (the header's rule). Written only when that changes something.
 */
export async function localModelsChanged() {
  await local.refresh?.();
  const settings = await readSettings();
  const before = JSON.stringify([settings.use, settings.routes]);
  const next = structuredClone(settings);
  if (!providerKey(local, next)) for (const [verb, id] of Object.entries(next.use)) if (id === local.id) delete next.use[verb];
  for (const [verb, id] of Object.entries(next.use)) if (id === local.id && !local.verbs.includes(/** @type {Verb} */ (verb))) delete next.use[verb];
  fill(next);
  if (JSON.stringify([next.use, next.routes]) !== before) await changeSettings((s) => { s.use = next.use; s.routes = next.routes; });
}

/**
 * Who serves `verb`: `via` (a provider id from `--via`), else the person's choice while it can. null:
 * nothing is chosen, or what is chosen cannot serve now.
 * @param {Verb} verb @param {{ via?: string | null, settings?: ProviderSettings }} [options]
 * @returns {Promise<Provider | null>}
 */
export async function chooseProvider(verb, { via, settings } = {}) {
  const saved = settings ?? await providerSettings();
  /* every provider that speaks also lists its voices; one that searches the web reads its pages */
  const kind = /** @type {Verb} */ (kindOf(verb));
  /* what the one it would be offers now */
  await OWN.find((p) => p.id === (via || saved.use[kind]))?.refresh?.();
  if (via) return named(via, kind, saved, true);
  const chosen = saved.use[kind];
  if (!chosen) return null;
  return named(chosen, kind, saved, false);
}

/**
 * What each kind of media is made with, as Settings → Services shows it: the person's choice while its provider has a
 * key, else none. A choice whose key went away (an environment's key not set where Studio runs now) is kept in the
 * settings, and comes back with the key, but is not shown as if it could make anything.
 * @param {ProviderSettings} settings
 */
export function shownChoices(settings) {
  const live = (/** @type {string} */ verb) => {
    const provider = OWN.find((p) => p.id === settings.use[verb]);
    return provider && providerKey(provider, settings) ? provider : null;
  };
  return {
    use: Object.fromEntries(USE_VERBS.map((v) => [v, live(v)?.id ?? null])),
    /* the model each kind of media is made with, whoever makes it */
    model: Object.fromEntries(USE_VERBS.map((v) => {
      const provider = live(v);
      return [v, (provider && modelFor(settings, provider, v)) ?? null];
    })),
  };
}

/** What Settings → Services shows. Never a key: where it comes from and its last four characters. */
async function state() {
  await freshProviders();
  const settings = await readSettings();
  const account = await desktopAccount();
  const catalog = await mediaCatalog();
  /* the signed-in account's name and picture (account-profile.mjs) */
  const own = OWN.find((p) => p.id === 'openfilm');
  const signed = own ? providerKey(own, settings) : null;
  const profile = signed?.source === 'file' && account.connection?.status !== 401 ? await accountProfile(signed.key) : null;
  return {
    providers: OWN.map((p) => {
      const key = providerKey(p, settings);
      const invalid = p.id === 'openfilm' && account.connection?.status === 401;
      /* `envKey`: the environment has one (connected or not), so connecting can use it */
      const inEnv = envKey(p);
      /* a service the person defined, not a built-in module: its definition is what Settings edits */
      const definition = BUILT_IN.some((builtIn) => builtIn.id === p.id) ? null : settings.providers?.[p.id] ?? null;
      return {
        id: p.id, name: p.name, verbs: p.verbs, models: p.models ?? {}, keysUrl: p.keysUrl, pricingUrl: p.pricingUrl, env: key?.env ?? inEnv?.env ?? p.env, envKey: Boolean(inEnv),
        /* `keyless`: it connects without a key; connected so, it has no last four */
        ...(p.keyless ? { keyless: true } : {}),
        /* `noKey`: it takes no key at all (a local service): connected and disconnected with one click */
        ...(p.ready ? { noKey: true } : {}), source: invalid ? null : key?.source ?? null, last4: key?.key ? key.key.slice(-4) : null,
        ...(invalid ? { connectionError: 'This OpenFilm connection is no longer valid. Connect again.' } : {}),
        /* connected by signing in (sign-in.mjs), and as whom */
        signIn: Boolean(p.signIn), account: key?.source === 'file' ? settings.accounts[p.id] ?? null : null,
        ...(p.id === 'openfilm' && profile ? { profile } : {}),
        /* one the person added (added.mjs), not built in */
        ...(p.added ? { added: true } : {}),
        /* one the person defined in Settings → Services: what it is, and its models as written (not grouped) */
        ...(definition ? { defined: true, api: definition.api, baseURL: definition.baseURL, rawModels: definition.models ?? [] } : {}),
      };
    }),
    /* the added services left out, and why */
    ...(addedProblems.size ? { addedProblems: [...addedProblems].map(([folder, problem]) => ({ folder, problem })) } : {}),
    signingIn: signInState(),
    /* where the presets came from, and the format version: the person's own catalog over the packaged one, when there
       is one; a broken user catalog keeps the packaged one and is explained here */
    catalog: {
      version: catalog.version,
      source: catalog.userVersion ? 'user' : 'packaged',
      ...(catalog.userVersion ? { userVersion: catalog.userVersion } : {}),
      ...(catalogProblem ? { problem: catalogProblem } : {}),
    },
    ...shownChoices(settings),
    custom: settings.custom.map(shownService),
    /* the library searched by meaning at OpenFilm's service, or by its words alone */
    librarySearch: settings.libraryOff ? null : 'openfilm',
  };
}

/**
 * Studio's `/api/providers/*` (the editor page, with the launch key like the rest of the API). Each answers the state:
 *   GET    /api/providers           → { providers: [{ id, name, verbs, models: { verb: [{ id, name }] }, keysUrl, pricingUrl, env,
 *                                       keyless?, noKey?, source: 'file' | 'env' | null, last4, account, profile? (OpenFilm: { name, avatar }) }],
 *                                       use: { verb: provider id | null },
 *                                       model: { verb: model id | null },
 *                                       librarySearch: 'openfilm' | null }
 *   PUT    /api/providers/:id/key   { key }               the key kept for that provider
 *   PUT    /api/providers/:id/key   { env: true }         the environment's key used for it again
 *   PUT    /api/providers/:id/key   { key: '' }           a keyless provider connected without a key
 *   DELETE /api/providers/:id/key                         disconnected: the kept key forgotten, the environment's
 *                                                         not used (until it is connected again)
 *   PUT    /api/providers/use       { verb, provider, model? }  who serves that kind of media (an id, or null: none),
 *                                       and with which of its models (its first when none is given)
 *   PUT    /api/providers/library-search { on }  the library searched by meaning at OpenFilm's service (on, the
 *                                       default) or by its words alone
 *   POST   /api/providers/:id/billing → {}, the provider's own page for its balance opened in the person's browser
 *   POST   /api/providers/:id/sign-in         a provider with `signIn`: its website opened in the person's browser to
 *                                       sign in (sign-in.mjs); the state's `signingIn` says who is waiting, and why
 *                                       the last one failed; the key it gives is kept like a pasted one, with
 *                                       `account` (the email it is connected as)
 *   POST   /api/providers/:id/sign-in/cancel  the waiting sign-in dropped
 *   (DELETE /api/providers/:id/key signs a signed-in provider out: its key revoked there, then forgotten)
 *   POST   /api/providers/custom   { name, url, key?, auth?, note? }   one of the person's own services added
 *                                       (custom-services.mjs); the state has `custom: [{ id, name, url, auth, note,
 *                                       last4 }]`
 *   PUT    /api/providers/custom/:id  the same fields, changed (no `key`: kept as it is; '': none)
 *   DELETE /api/providers/custom/:id  taken away
 * @param {Req} req @param {Res} res @param {string[]} parts the path after /api/providers
 * @param {{ openBrowser: (url: string) => void }} options
 */
export async function providersRoute(req, res, parts, { openBrowser }) {
  if (!parts.length && req.method === 'GET') return json(res, 200, await state());
  /* the person's own media services (defined.mjs): a flat provider with its models and an optional voice list */
  if (parts[0] === 'defined' && parts.length <= 2) {
    const id = parts[1] ?? null;
    if (id === null ? req.method !== 'POST' : req.method !== 'PUT' && req.method !== 'DELETE') throw new HttpError(405, 'POST to add, PUT or DELETE one');
    try {
      if (req.method === 'DELETE') {
        await changeSettings((s) => removeDefined(s, id));
      } else {
        const input = /** @type {Record<string, unknown>} */ (await readJson(req));
        if (id !== null && !(await readSettings()).providers?.[id]) throw new HttpError(404, 'There is no such service.');
        /* the key is checked before the settings change: a refused one leaves the old one in place */
        /** @type {string | undefined} */
        let key;
        if (input.key !== undefined) {
          try { key = input.key === '' ? '' : cleanKey(input.key); }
          catch (e) { throw new HttpError(400, /** @type {Error} */ (e).message); }
        }
        await changeSettings((s) => {
          const taken = new Set([...BUILT_IN.map((p) => p.id), ...Object.keys(s.providers ?? {})].filter((one) => one !== id));
          const saved = definedFrom(input, { id, taken });
          /* fields a newer OpenFilm (or a hand edit) put on this provider stay, as `providers.json` keeps them */
          s.providers = { ...(s.providers ?? {}), [saved.id]: { ...(s.providers?.[saved.id] ?? {}), ...saved.provider } };
          if (key !== undefined) {
            if (key === '') delete s.keys[saved.id];
            else s.keys[saved.id] = key;
          }
          s.off = (s.off ?? []).filter((one) => one !== saved.id);
        });
      }
    } catch (e) {
      const status = /** @type {{ status?: number }} */ (e)?.status;
      if (status) throw new HttpError(status, /** @type {Error} */ (e).message);
      throw e;
    }
    await freshProviders({ force: true });
    return json(res, 200, await state());
  }
  if (parts[0] === 'custom' && parts.length <= 2) {
    const id = parts[1] ?? null;
    if (id === null ? req.method !== 'POST' : req.method !== 'PUT' && req.method !== 'DELETE') throw new HttpError(405, 'POST to add, PUT or DELETE one');
    const input = req.method === 'DELETE' ? {} : /** @type {Record<string, unknown>} */ (await readJson(req));
    try {
      await changeSettings((s) => {
        s.custom = req.method === 'DELETE' ? s.custom.filter((c) => c.id !== id) : withService(s.custom, id, input);
      });
    } catch (e) {
      const status = /** @type {{ status?: number }} */ (e)?.status;
      if (status) throw new HttpError(status, /** @type {Error} */ (e).message);
      throw e;
    }
    return json(res, 200, await state());
  }
  if (parts.length === 2 && parts[1] === 'billing' && req.method === 'POST') {
    const provider = OWN.find((p) => p.id === parts[0]);
    if (!provider) throw new HttpError(404, 'no such provider');
    openBrowser(provider.billingUrl);
    return json(res, 200, {});
  }
  if (parts[1] === 'sign-in' && req.method === 'POST' && parts.length <= 3) {
    const provider = OWN.find((p) => p.id === parts[0]);
    if (!provider?.signIn) throw new HttpError(404, 'no such provider to sign in to');
    if (parts[2] === 'cancel') cancelSignIn();
    else if (parts.length === 2) {
      const id = provider.id;
      await startSignIn(/** @type {Provider & { signIn: NonNullable<Provider['signIn']> }} */ (provider), {
        openBrowser,
        done: async ({ key, email }) => {
          await provider.refresh?.({ force: true });
          await changeSettings((s) => {
            s.keys[id] = key;
            if (email) s.accounts[id] = email; else delete s.accounts[id];
            s.off = s.off.filter((x) => x !== id);
            fill(s);
          });
        },
      });
    } else throw new HttpError(404, 'no such API');
    return json(res, 200, await state());
  }
  if (parts.length === 2 && parts[1] === 'key') {
    const provider = OWN.find((p) => p.id === parts[0]);
    if (!provider) throw new HttpError(404, 'no such provider');
    if (req.method === 'PUT') {
      const body = /** @type {{ key?: unknown, env?: unknown }} */ (await readJson(req));
      const on = (/** @type {import('../keys.mjs').ProviderSettings} */ s) => { s.off = s.off.filter((id) => id !== provider.id); };
      if (body.env === true) {
        if (!envKey(provider)) throw new HttpError(400, `${provider.env} is not set here`);
        await provider.refresh?.();
        await changeSettings((s) => { on(s); fill(s); });
        return json(res, 200, await state());
      }
      let key;
      try { key = (provider.keyless || provider.ready) && body.key === '' ? '' : cleanKey(body.key); if (key) provider.checkKey?.(key); } catch (e) { throw new HttpError(400, /** @type {Error} */ (e).message); }
      await provider.refresh?.();
      /* one that takes no key at all (`ready`) is connected again by being on, with nothing kept */
      await changeSettings((s) => { if (!provider.ready) s.keys[provider.id] = key; on(s); fill(s); });
      return json(res, 200, await state());
    }
    if (req.method === 'DELETE') {
      const kept = (await readSettings()).keys[provider.id];
      if (provider.signIn && kept) await signOut(/** @type {Provider & { signIn: NonNullable<Provider['signIn']> }} */ (provider), kept);
      await changeSettings((s) => {
        delete s.keys[provider.id];
        delete s.accounts[provider.id];
        /* one connected without a kept key (the environment's, or none at all) stays off until connected again */
        if ((envKey(provider) || provider.ready) && !s.off.includes(provider.id)) s.off.push(provider.id);
        /* what a provider that can no longer be used made goes to what else makes it */
        if (!providerKey(provider, s)) for (const [verb, id] of Object.entries(s.use)) if (id === provider.id) delete s.use[verb];
        fill(s);
      });
      return json(res, 200, await state());
    }
  }
  if (parts.length === 1 && parts[0] === 'library-search' && req.method === 'PUT') {
    const { on } = /** @type {{ on?: unknown }} */ (await readJson(req));
    if (typeof on !== 'boolean') throw new HttpError(400, 'on: true (OpenFilm searches it by meaning) or false (by its words)');
    await changeSettings((s) => { s.libraryOff = !on; });
    return json(res, 200, await state());
  }
  if (parts.length === 1 && parts[0] === 'use' && req.method === 'PUT') {
    await freshProviders();
    const { verb, provider, model } = /** @type {{ verb?: unknown, provider?: unknown, model?: unknown }} */ (await readJson(req));
    const kind = USE_VERBS.find((v) => v === verb);
    if (!kind) throw new HttpError(400, `verb: one of ${USE_VERBS.join(', ')}`);
    const id = provider == null || provider === '' ? null : String(provider);
    if (id !== null && !OWN.some((p) => p.id === id && p.verbs.includes(kind))) throw new HttpError(400, `${id} cannot do ${kind}`);
    /* the provider's model, by id; its first unless one is given */
    const models = OWN.find((p) => p.id === id)?.models?.[kind] ?? [];
    const named = model == null || model === '' ? null : models.find((m) => m.id === model);
    if (model != null && model !== '' && !named) throw new HttpError(400, `${id ?? 'no provider'} has no model ${String(model)} for ${kind}`);
    await changeSettings((s) => {
      /* the route (v2) and the v1 fields say the same thing; a kind with no choice has no candidate */
      if (id === null) delete s.routes[kind];
      else s.routes[kind] = [{ provider: id, ...(named && named !== models[0] ? { model: named.id } : {}) }];
      if (id === null) delete s.use[kind]; else s.use[kind] = id;
      if (named && named !== models[0]) s.model[kind] = named.id; else delete s.model[kind];
    });
    return json(res, 200, await state());
  }
  throw new HttpError(404, 'no such API');
}
