// @ts-check
/**
 * The packaged provider presets (`media.catalog.json`) and the merge of those with the person's own flat providers.
 *
 * A catalog entry is a full provider: `id + api + baseURL + apiKeyEnv + models[]`. The person's settings keep only what
 * differs; merging keeps the catalog's models and lets a user model of the same id override its fields. Nothing here
 * reads a key or calls a service.
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

/** @typedef {import('./types.mjs').MediaProvider} MediaProvider */
/** @typedef {import('./types.mjs').MediaModel} MediaModel */
/** @typedef {{ version: number, providers: MediaProvider[], routes: Record<string, import('./types.mjs').RouteEntry[]>, fallback: Record<string, string> }} Catalog */

/** The catalog that ships with Studio. */
export const catalogFile = () => fileURLToPath(new URL('./media.catalog.json', import.meta.url));

const sameHost = (/** @type {string} */ host) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';

/**
 * An address media may be sent to: `https:` anywhere, or plain `http:` only on this computer. Credentials in the address
 * are refused, as are `file:` and `data:`.
 * @param {string} value @returns {string}
 */
export function validateBaseURL(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('baseURL is required.');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`baseURL "${value}" is not an address.`);
  }
  if (url.username || url.password) throw new Error('baseURL must not carry a username or password.');
  if (url.protocol === 'https:') return url.href;
  if (url.protocol === 'http:' && sameHost(url.hostname)) return url.href;
  if (url.protocol === 'file:' || url.protocol === 'data:') throw new Error(`baseURL cannot be ${url.protocol}.`);
  throw new Error('baseURL must be https, or plain http only for localhost, 127.0.0.1 or [::1].');
}

/**
 * Read and validate a catalog. The file is data, never code: an entry without an `api`, `baseURL` or `models` is a
 * broken catalog, not a provider to guess about.
 * @param {string} [file] @returns {Promise<Catalog>}
 */
export async function loadCatalog(file = catalogFile()) {
  let raw;
  try {
    raw = JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    throw new Error(`The media catalog is not valid JSON (${/** @type {Error} */ (e).message}).`);
  }
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.providers)) throw new Error('The media catalog has no providers[].');
  const providers = raw.providers.map((/** @type {Record<string, unknown>} */ provider) => {
    const id = typeof provider.id === 'string' && provider.id ? provider.id : '(no id)';
    if (typeof provider.id !== 'string' || !provider.id) throw new Error('A media provider in the catalog has no id.');
    if (typeof provider.api !== 'string' || !provider.api) throw new Error(`The catalog provider "${id}" has no api.`);
    if (typeof provider.baseURL !== 'string' || !provider.baseURL) throw new Error(`The catalog provider "${id}" has no baseURL.`);
    if (!Array.isArray(provider.models)) throw new Error(`The catalog provider "${id}" has no models[].`);
    return /** @type {MediaProvider} */ ({ ...provider, origin: 'catalog' });
  });
  return {
    version: Number(raw.version) || 2,
    providers,
    routes: plain(raw.routes),
    fallback: plain(raw.fallback),
  };
}

/** An object of objects; anything else reads as none. */
const plain = (/** @type {unknown} */ value) => value && typeof value === 'object' && !Array.isArray(value) ? /** @type {Record<string, any>} */ (value) : {};

/** @param {unknown} value @returns {MediaProvider[]} */
const asProviders = (value) => {
  if (Array.isArray(value)) return /** @type {MediaProvider[]} */ (value);
  if (value && typeof value === 'object') return /** @type {MediaProvider[]} */ (Object.entries(value).map(([id, p]) => ({ id, .../** @type {Record<string, unknown>} */ (p) })));
  return [];
};

/**
 * Merge user overrides into catalog providers: user fields win, a user model of the same id overrides the catalog
 * model's fields, and a catalog model nobody overrides remains. Unknown fields survive both ways.
 * @param {Catalog | MediaProvider[] | { providers?: MediaProvider[] }} catalog
 * @param {Record<string, Partial<MediaProvider>> | Partial<MediaProvider>[]} userProviders
 * @returns {MediaProvider[]}
 */
export function mergeProviders(catalog, userProviders) {
  const base = asProviders(Array.isArray(catalog) ? catalog : catalog?.providers ?? []);
  const users = asProviders(userProviders);
  const merged = base.map((provider) => ({ ...provider, models: [...(provider.models ?? [])] }));
  const byId = new Map(merged.map((provider) => [provider.id, provider]));
  for (const user of users) {
    const existing = byId.get(user.id);
    if (!existing) {
      const added = /** @type {MediaProvider} */ ({ ...user, models: [...(user.models ?? [])], origin: 'user' });
      merged.push(added);
      byId.set(added.id, added);
      continue;
    }
    const models = new Map(existing.models.map((model) => [model.id, model]));
    for (const model of user.models ?? []) {
      const kept = models.get(model.id);
      models.set(model.id, /** @type {MediaModel} */ ({ ...kept, ...model }));
    }
    Object.assign(existing, { ...user, models: [...models.values()], origin: 'user' });
  }
  return merged;
}
