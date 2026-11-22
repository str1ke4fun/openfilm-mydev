// @ts-check
/**
 * The media services a person adds themselves (Settings → Services): the same flat provider shape as the catalog
 * (`id + api + baseURL + apiKeyEnv + models[]`), written to `providers.json`, with a key kept like any other.
 *
 * Nothing here runs a service or reads a key: validation, the model/voice list a page sends, the cleanup a delete
 * needs, and the voices a TTS model declares for the library's voice picker.
 */
import { adapterFor } from './media/adapters/index.mjs';
import { validateBaseURL } from './media/catalog.mjs';

/** The kinds a model can be declared for. `voice` and `web-fetch` follow from `tts`/`web-search`. */
export const DEFINED_CAPABILITIES = /** @type {const} */ ([
  'tts', 'asr', 'image', 'video', 'music', 'sfx', 'cutout', 'image-search', 'video-search', 'translate', 'web-search',
]);
const CAPABILITIES = /** @type {Set<string>} */ (new Set(DEFINED_CAPABILITIES));
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ENV = /^[A-Z][A-Z0-9_]{0,99}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

/** A mistake in what the page sent: the route answers it as 400. @param {string} message */
const bad = (message) => Object.assign(new Error(message), { status: 400 });
const text = (/** @type {unknown} */ value) => (typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '');
const plain = (/** @type {unknown} */ value) => (value && typeof value === 'object' && !Array.isArray(value) ? /** @type {Record<string, any>} */ (value) : {});

/** The id a name is called by: `My TTS` → `my-tts` (a name with no Latin letters is `service`). */
export const slugOf = (/** @type {unknown} */ name) => text(name).normalize('NFKD').toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'service';

/** A web page, or ''. */
function webAddress(/** @type {unknown} */ value) {
  const said = text(value);
  if (!said) return '';
  let url;
  try { url = new URL(said); } catch { throw bad('The key page is an http or https address.'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw bad('The key page is an http or https address.');
  return url.href;
}

/** A model's id: what its service calls it (slashes and colons are allowed). */
function modelId(/** @type {unknown} */ value, /** @type {number} */ at) {
  const id = text(value);
  if (!id || id.length > 200 || CONTROL.test(id)) throw bad(`Model ${at + 1}: give it the id its service uses (200 characters at most).`);
  return id;
}

/** The voices a TTS model declares, each with a unique id. */
function voicesOf(/** @type {unknown} */ value, /** @type {string} */ model) {
  const list = Array.isArray(value) ? value : [];
  const seen = new Set();
  return list.map((voice, at) => {
    const raw = typeof voice === 'string' ? { id: voice } : plain(voice);
    const id = text(raw.id);
    if (!id || id.length > 120 || CONTROL.test(id)) throw bad(`Model "${model}" voice ${at + 1}: give it the id its service uses.`);
    if (seen.has(id)) throw bad(`Model "${model}" lists the voice "${id}" twice.`);
    seen.add(id);
    const name = text(raw.name) || id;
    if (name.length > 120 || CONTROL.test(name)) throw bad(`Model "${model}" voice "${id}": the name is 120 characters at most.`);
    const language = text(raw.language);
    const gender = text(raw.gender);
    return /** @type {Record<string, string>} */ ({
      id, name,
      ...(language ? { language: language.slice(0, 40) } : {}),
      ...(gender === 'm' || gender === 'f' || gender === 'n' ? { gender } : {}),
    });
  });
}

/** The meta a model may carry beyond its id, name, capability and voices (the canvas reads `spec`). */
const MODEL_META = ['io', 'spec', 'limits', 'features', 'cost', 'privacy', 'quality', 'latency', 'status'];
/** @param {Record<string, any>} raw */
const metaOf = (raw) => Object.fromEntries(MODEL_META.filter((key) => raw[key] !== undefined).map((key) => [key, raw[key]]));

/**
 * What a page sends for a defined service, as the flat provider `providers.json` keeps.
 *
 * `id`: an existing service's id (an edit; it does not change), or null (a new one). `taken`: the ids a new service
 * may not use (the built-in ones and the other defined ones). An explicit `id` from the page is kept and must be free;
 * otherwise the name's slug is used, numbered when taken. Throws an Error with `status: 400` for a page mistake.
 * @param {unknown} value
 * @param {{ id?: string | null, taken?: ReadonlySet<string> }} [options]
 * @returns {{ id: string, provider: import('./media/types.mjs').MediaProvider }}
 */
export function definedFrom(value, { id: fixedId = null, taken = new Set() } = {}) {
  const raw = plain(value);
  const name = text(raw.name);
  if (!name || name.length > 60 || CONTROL.test(name)) throw bad('Give the service a name (60 characters at most).');

  const api = text(raw.api);
  if (!api) throw bad('Choose the protocol the service speaks.');
  try { adapterFor(api); } catch { throw bad(`This OpenFilm has no adapter for "${api}". Choose openai-media, fal-queue, media-json or local.`); }

  let baseURL;
  try { baseURL = validateBaseURL(text(raw.baseURL)).replace(/\/+$/, ''); }
  catch (e) { throw bad(e instanceof Error ? e.message : String(e)); }

  const apiKeyEnv = text(raw.apiKeyEnv);
  if (apiKeyEnv && !ENV.test(apiKeyEnv)) throw bad('The environment variable is capital letters, digits and _, e.g. MY_TTS_API_KEY.');

  const keysUrl = webAddress(raw.keysUrl);

  const listed = Array.isArray(raw.models) ? raw.models : [];
  if (!listed.length) throw bad('Add at least one model (its id and what it makes).');
  const seen = new Set();
  const models = listed.map((entry, at) => {
    const model = plain(entry);
    const id = modelId(model.id, at);
    if (seen.has(id)) throw bad(`The model "${id}" is listed twice.`);
    seen.add(id);
    const capability = text(model.capability);
    if (!CAPABILITIES.has(capability)) throw bad(`Model "${id}": capability is one of ${DEFINED_CAPABILITIES.join(', ')}.`);
    const modelName = text(model.name) || id;
    if (modelName.length > 120 || CONTROL.test(modelName)) throw bad(`Model "${id}": the name is 120 characters at most.`);
    const voices = voicesOf(model.voices, id);
    return /** @type {import('./media/types.mjs').MediaModel} */ ({
      ...metaOf(model), id, name: modelName, capability: /** @type {import('./media/types.mjs').Capability} */ (capability),
      ...(voices.length ? { voices } : {}),
    });
  });

  let id = fixedId ?? text(raw.id) ?? slugOf(name);
  if (fixedId) {
    /* an edit keeps its id, even if the name changed */
  } else if (!text(raw.id)) {
    const base = slugOf(name);
    id = base;
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  }
  if (!ID.test(id)) throw bad('The service id is lowercase letters, digits and dashes (40 characters at most).');
  if (taken.has(id)) throw bad(`There is already a service "${id}".`);

  return {
    id,
    provider: /** @type {import('./media/types.mjs').MediaProvider} */ ({
      name, api, baseURL,
      ...(apiKeyEnv ? { apiKeyEnv } : {}),
      ...(keysUrl ? { keysUrl } : {}),
      models,
    }),
  };
}

/**
 * Take a defined service away with everything that named it: its definition, key, account, off switch, the choices
 * and every route candidate that used it. A route with another candidate keeps it; one left empty goes.
 * @param {import('../keys.mjs').ProviderSettings} settings
 * @param {string} id
 */
export function removeDefined(settings, id) {
  const providers = settings.providers ?? {};
  if (!Object.hasOwn(providers, id)) throw Object.assign(new Error('There is no such service.'), { status: 404 });
  delete providers[id];
  settings.providers = providers;
  delete settings.keys[id];
  if (settings.accounts) delete settings.accounts[id];
  settings.off = (settings.off ?? []).filter((one) => one !== id);

  for (const [verb, entries] of Object.entries(settings.routes ?? {})) {
    const next = (entries ?? []).filter((entry) => entry.provider !== id);
    if (next.length) settings.routes[verb] = next;
    else delete settings.routes[verb];
    if (settings.use?.[verb] !== id) continue;
    const first = next[0];
    if (first) {
      settings.use[verb] = first.provider;
      if (first.model) settings.model[verb] = first.model;
      else delete settings.model[verb];
    } else {
      delete settings.use[verb];
      delete settings.model[verb];
    }
  }
  for (const [verb, provider] of Object.entries(settings.use ?? {})) {
    if (provider !== id) continue;
    delete settings.use[verb];
    delete settings.model[verb];
  }
  for (const verb of Object.keys(settings.model ?? {})) if (!settings.use?.[verb]) delete settings.model[verb];
  return settings;
}

/**
 * The defined TTS services and voices, as the library keeps them (`providers[]` + `voices[]`). A service with no TTS
 * model is left out; a TTS model without voices contributes nothing (the voice picker then takes an id by hand).
 * @param {import('../keys.mjs').ProviderSettings} settings
 */
export function definedVoiceLibrary(settings) {
  /** @type {{ id: string, name: string, models: { id: string, name: string }[] }[]} */
  const providers = [];
  /** @type {Record<string, unknown>[]} */
  const voices = [];
  for (const [id, definition] of Object.entries(settings.providers ?? {})) {
    const models = (Array.isArray(definition?.models) ? definition.models : [])
      .filter((/** @type {any} */ model) => model?.capability === 'tts' && text(model.id));
    if (!models.length) continue;
    providers.push({ id, name: text(definition.name) || id, models: models.map((/** @type {any} */ model) => ({ id: text(model.id), name: text(model.name) || text(model.id) })) });
    for (const model of models) {
      for (const voice of Array.isArray(model.voices) ? model.voices : []) {
        const voiceId = text(voice?.id);
        if (!voiceId) continue;
        voices.push({
          provider: id, id: voiceId, name: text(voice.name) || voiceId, description: null,
          gender: voice.gender === 'm' || voice.gender === 'f' || voice.gender === 'n' ? voice.gender : null,
          age: null, language: text(voice.language) || null, accent: null, tags: [], sample: null, featured: true, uses: null,
        });
      }
    }
  }
  return { providers, voices };
}

/**
 * `library` (`library/voices.json`) with the defined services' voices added: a service the library already has keeps
 * its own entry, and only the voices it did not have are added.
 * @param {{ version: number, providers: any[], voices: any[] }} library
 * @param {import('../keys.mjs').ProviderSettings} settings
 */
export function withDefinedVoices(library, settings) {
  const { providers, voices } = definedVoiceLibrary(settings);
  if (!providers.length) return library;
  const known = new Set((library.providers ?? []).map((/** @type {{ id: string }} */ provider) => provider.id));
  const seen = new Set((library.voices ?? []).map((/** @type {{ provider: string, id: string }} */ voice) => `${voice.provider}\n${voice.id}`));
  return {
    ...library,
    providers: [...(library.providers ?? []), ...providers.filter((provider) => !known.has(provider.id))],
    voices: [...(library.voices ?? []), ...voices.filter((voice) => !seen.has(`${voice.provider}\n${voice.id}`))],
  };
}
