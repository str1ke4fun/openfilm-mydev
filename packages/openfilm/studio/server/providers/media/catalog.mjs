// @ts-check
/**
 * The packaged provider presets (`media.catalog.json`) and the merge of those with the person's own flat providers.
 *
 * A catalog entry is a full provider: `id + api + baseURL + apiKeyEnv + models[]`. The person's settings keep only what
 * differs; merging keeps the catalog's models and lets a user model of the same id override its fields. Nothing here
 * reads a key or calls a service.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { studioHome } from '../../projects.mjs';

/** @typedef {import('./types.mjs').MediaProvider} MediaProvider */
/** @typedef {import('./types.mjs').MediaModel} MediaModel */
/** @typedef {{ version: number, providers: MediaProvider[], routes: Record<string, import('./types.mjs').RouteEntry[]>, fallback: Record<string, string> }} Catalog */

/** The catalog that ships with Studio. */
export const catalogFile = () => fileURLToPath(new URL('./media.catalog.json', import.meta.url));

/** The person's (or an enterprise's) own catalog, when it exists: `~/.openfilm/media.catalog.json`. */
export const userCatalogFile = () => join(studioHome(), 'media.catalog.json');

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

/** The catalog format this build reads. A newer one is refused rather than guessed at. */
export const CATALOG_VERSION = 2;

/** An object of objects; anything else reads as none. */
const plain = (/** @type {unknown} */ value) => value && typeof value === 'object' && !Array.isArray(value) ? /** @type {Record<string, any>} */ (value) : {};

/** One parsed catalog, validated; throws a sentence naming what is wrong. @param {any} raw @returns {Catalog} */
function parseCatalog(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.providers)) throw new Error('The media catalog has no providers[].');
  const version = raw.version == null ? CATALOG_VERSION : Number(raw.version);
  if (!Number.isInteger(version) || version < 1 || version > CATALOG_VERSION) {
    throw new Error(`The media catalog is version ${raw.version}; this build reads version ${CATALOG_VERSION}.`);
  }
  const providers = raw.providers.map((/** @type {Record<string, unknown>} */ provider) => {
    const id = typeof provider.id === 'string' && provider.id ? provider.id : '(no id)';
    if (typeof provider.id !== 'string' || !provider.id) throw new Error('A media provider in the catalog has no id.');
    if (typeof provider.api !== 'string' || !provider.api) throw new Error(`The catalog provider "${id}" has no api.`);
    if (typeof provider.baseURL !== 'string' || !provider.baseURL) throw new Error(`The catalog provider "${id}" has no baseURL.`);
    if (!Array.isArray(provider.models)) throw new Error(`The catalog provider "${id}" has no models[].`);
    return /** @type {MediaProvider} */ ({ ...provider, origin: 'catalog' });
  });
  return { version, providers, routes: plain(raw.routes), fallback: plain(raw.fallback) };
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
  return parseCatalog(raw);
}

/**
 * The person's own catalog (`~/.openfilm/media.catalog.json`): `null` when the file is not there, the catalog when it
 * is. A file that exists but is wrong throws, so the caller can keep the packaged catalog and say what happened.
 * @param {string} [file] @returns {Promise<Catalog | null>}
 */
export async function loadUserCatalog(file = userCatalogFile()) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e)?.code === 'ENOENT') return null;
    throw e;
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`The user media catalog is not valid JSON (${/** @type {Error} */ (e).message}).`);
  }
  return parseCatalog(raw);
}

/**
 * The catalog Studio uses: the packaged presets, then the person's own catalog over them. A user provider overrides the
 * packaged one with the same id (models merge by id), user routes and fallbacks win, and unknown fields survive both
 * ways. The version stays the packaged format's; the user catalog's own version is kept beside it.
 * @param {Catalog} packaged @param {Catalog | null | undefined} user @returns {Catalog & { userVersion?: number }}
 */
export function mergeCatalogs(packaged, user) {
  if (!user) return packaged;
  return {
    version: packaged?.version ?? CATALOG_VERSION,
    userVersion: user.version,
    providers: mergeProviders(packaged, user.providers ?? []),
    routes: { ...(packaged?.routes ?? {}), ...(user.routes ?? {}) },
    fallback: { ...(packaged?.fallback ?? {}), ...(user.fallback ?? {}) },
  };
}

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
