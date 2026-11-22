/**
 * The built-in provider catalog: services that can be applied to a harness without the person writing YAML. In a
 * packaged app it is read from `<resources>/catalog/providers.catalog.json`, replaceable without rebuilding app.asar;
 * in development from `apps/desktop/resources/providers.catalog.json`. It never carries a key, only `apiKeyEnv` names.
 *
 * Reads no Electron module, so `node --test` can use it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The development copy, beside the app's sources. */
export const DEV_CATALOG = fileURLToPath(new URL('../resources/providers.catalog.json', import.meta.url));

/**
 * The catalog's file: the packaged one when it is there, the development one otherwise.
 * @param {{ resourcesPath?: string | null, devPath?: string, exists?: (path: string) => boolean }} options
 */
export function catalogFile({ resourcesPath = null, devPath = DEV_CATALOG, exists = existsSync } = {}) {
  if (resourcesPath) {
    const packaged = join(resourcesPath, 'catalog', 'providers.catalog.json');
    if (exists(packaged)) return packaged;
  }
  return devPath;
}

const invalid = (message) => Object.assign(new Error(message), { code: 'invalid-catalog' });

function validateProvider(provider, index) {
  const where = `providers[${index}]`;
  if (!provider || typeof provider !== 'object') throw invalid(`${where} is not an object.`);
  if (typeof provider.id !== 'string' || !provider.id) throw invalid(`${where} has no id.`);
  if (typeof provider.label !== 'string' || !provider.label) throw invalid(`${where} has no label.`);
  const harness = Array.isArray(provider.harness) ? provider.harness : [provider.harness];
  if (!harness.length || harness.some((id) => typeof id !== 'string' || !id)) throw invalid(`${where}.harness must name at least one harness.`);
  if (typeof provider.api !== 'string' || !provider.api) throw invalid(`${where} has no api.`);
  if (typeof provider.baseURL !== 'string' || !provider.baseURL) throw invalid(`${where} has no baseURL.`);
  if (!Array.isArray(provider.models) || !provider.models.length) throw invalid(`${where} has no models.`);
  for (const [modelIndex, model] of provider.models.entries()) {
    if (!model || typeof model.id !== 'string' || !model.id) throw invalid(`${where}.models[${modelIndex}] has no id.`);
  }
  if (typeof provider.defaultModel !== 'string' || !provider.models.some((model) => model.id === provider.defaultModel)) {
    throw invalid(`${where}.defaultModel is not one of its models.`);
  }
  if (typeof provider.auth !== 'string' || !provider.auth) throw invalid(`${where} has no auth.`);
}

/** Parse and validate a catalog file. Throws `invalid-catalog` for anything the provider form could not use. */
export function loadCatalog(file, { readFile = readFileSync } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(readFile(file, 'utf8'));
  } catch (e) {
    throw invalid(`Could not read the provider catalog: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!parsed || typeof parsed !== 'object' || !Number.isInteger(parsed.version) || parsed.version < 1) throw invalid('The provider catalog has no version.');
  if (!Array.isArray(parsed.providers)) throw invalid('The provider catalog has no providers.');
  const ids = new Set();
  parsed.providers.forEach((provider, index) => {
    validateProvider(provider, index);
    if (ids.has(provider.id)) throw invalid(`The provider catalog repeats ${provider.id}.`);
    ids.add(provider.id);
  });
  return parsed;
}

/** The catalog providers that name a harness. */
export function providersForHarness(catalog, harness) {
  return (catalog?.providers ?? []).filter((provider) => (Array.isArray(provider.harness) ? provider.harness : [provider.harness]).includes(harness));
}
