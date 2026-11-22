/**
 * DSH's provider profile as pure data and pure text: read the effective `dsh --profile acp --dump-config`, edit it in
 * memory, and write the full OpenFilm overlay DSH is started with (`--patch`). `--patch` replaces `config`, not merges
 * it, so an overlay always carries every provider, even the ones the person did not touch.
 *
 * Reads no Electron module and touches no disk, so `node --test` can use it. `harness-ipc.mjs` has the disk half.
 */
import { createHash } from 'node:crypto';
import { parseDocument, stringify } from 'yaml';

/** Every connection state a harness (or one provider of it) may be in. */
export const HARNESS_STATES = Object.freeze(['absent', 'found', 'cli-broken', 'needs-login', 'profile-missing', 'provider-missing',
  'key-missing', 'model-invalid', 'testing', 'ready', 'failed']);

/** DSH's own tag for a value it evaluates; read it as the expression's text, never evaluated here. */
export const JS_TAG = Object.freeze({ tag: 'tag:yaml.org,2002:js', resolve: (value) => String(value) });

/** Fields copied from a provider's models; anything else the provider keeps is kept too. */
const MODEL_KEYS = ['id', 'name', 'contextWindow', 'maxTokens', 'input'];

/** A SHA-256, hex, of what was read: the conflict check against DSH changing underneath OpenFilm. */
export function hashOf(text) {
  return createHash('sha256').update(String(text)).digest('hex');
}

/** A model reference as DSH writes it, or null. */
function modelRef(config) {
  if (!config || typeof config.provider !== 'string' || typeof config.model !== 'string') return null;
  if (!config.provider || !config.model) return null;
  return { provider: config.provider, model: config.model };
}

function normalizeModel(model) {
  if (!model || typeof model !== 'object') return null;
  const out = {};
  for (const key of MODEL_KEYS) if (model[key] !== undefined) out[key] = model[key];
  if (!out.id) return null;
  out.id = String(out.id);
  for (const key of ['name', 'contextWindow', 'maxTokens', 'input']) {
    if (out[key] === undefined) continue;
    if (key === 'contextWindow' || key === 'maxTokens') out[key] = Number(out[key]);
    else if (key === 'input') out[key] = Array.isArray(out[key]) ? out[key].map(String) : [String(out[key])];
    else out[key] = String(out[key]);
  }
  return out;
}

/**
 * A provider as the profile model keeps it: the DSH fields as they are (unknown ones too, so the overlay does not
 * drop a setting DSH knows and OpenFilm does not), with `id`, `models` and `origin` normalized.
 */
export function normalizeProvider(id, raw, origin = 'dsh') {
  const provider = { ...(raw && typeof raw === 'object' ? raw : {}), id: String(id), origin };
  provider.api = String(provider.api ?? '');
  provider.baseURL = String(provider.baseURL ?? '');
  if (provider.displayName !== undefined) provider.displayName = String(provider.displayName);
  if (provider.apiKeyEnv !== undefined) provider.apiKeyEnv = String(provider.apiKeyEnv);
  provider.models = (Array.isArray(provider.models) ? provider.models : []).map(normalizeModel).filter(Boolean);
  return provider;
}

/**
 * What `dsh --profile acp --dump-config` printed: the providers of its `llm-pi-ai`, both default models, and a hash
 * of the text for conflict detection. `!!js` does not throw and stays text.
 * @param {string} dumpText
 * @param {{ harness?: string, profile?: string, path?: string | null }} [options]
 */
export function parseProviders(dumpText, { harness = 'deepseek', profile = 'acp', path = null } = {}) {
  if (typeof dumpText !== 'string') throw Object.assign(new Error('The harness configuration was not text.'), { code: 'parse-failed' });
  const doc = parseDocument(dumpText, { customTags: [JS_TAG] });
  if (doc.errors?.length) {
    throw Object.assign(new Error(`Could not parse the harness configuration: ${doc.errors[0].message}`), { code: 'parse-failed' });
  }
  let entries;
  try {
    entries = doc.toJS({ maxAliasCount: 100 });
  } catch (e) {
    throw Object.assign(new Error(`Could not read the harness configuration: ${e instanceof Error ? e.message : String(e)}`), { code: 'parse-failed' });
  }
  const list = Array.isArray(entries) ? entries : Array.isArray(entries?.profile) ? entries.profile : [];
  const host = list.find((e) => e?.id === 'llm-pi-ai') ?? list.find((e) => e?.name === '@deepseek-ai/dsh-llm-pi-ai');
  const raw = host?.config?.providers;
  const providers = Object.entries(raw && typeof raw === 'object' ? raw : {})
    .filter(([, value]) => value && typeof value === 'object')
    .map(([id, value]) => normalizeProvider(id, value, 'dsh'));
  return {
    harness,
    profile,
    path: path ?? null,
    profileHash: hashOf(dumpText),
    providers,
    defaultModel: modelRef(list.find((e) => e?.id === 'agent-default-model')?.config),
    acpModel: modelRef(list.find((e) => e?.id === 'acp')?.config),
  };
}

/** A provider as DSH wants it in a patch: no OpenFilm bookkeeping (`origin`, `keyStatus`, `last4`). */
function dshProvider(provider) {
  const out = {};
  for (const [key, value] of Object.entries(provider)) {
    if (key === 'origin' || key === 'keyStatus' || key === 'last4') continue;
    if (key === 'id') continue;
    out[key] = value;
  }
  return out;
}

/**
 * The overlay text: every provider, both default models, and where it came from. `--patch` replaces `config`, so a
 * provider left out here would vanish from DSH.
 * @param {{ providers: any[], defaultModel?: any, acpModel?: any, source?: string | null, sourceHash?: string | null }} profile
 */
export function buildOverlay({ providers = [], defaultModel = null, acpModel = null, source = null, sourceHash = null }) {
  const map = {};
  for (const provider of providers) if (provider?.id) map[String(provider.id)] = dshProvider(provider);
  const entries = [{ id: 'llm-pi-ai', config: { providers: map } }];
  if (defaultModel) entries.push({ id: 'agent-default-model', config: { provider: defaultModel.provider, model: defaultModel.model } });
  if (acpModel) entries.push({ id: 'acp', config: { provider: acpModel.provider, model: acpModel.model } });
  const header = ['# Generated by OpenFilm. Do not edit by hand.', source ? `# source: ${source}` : null, sourceHash ? `# sourceHash: ${sourceHash}` : null]
    .filter(Boolean).join('\n');
  return `${header}\n${stringify(entries, { lineWidth: 0 })}`;
}

const invalid = (message) => Object.assign(new Error(message), { code: 'invalid-provider' });

/** Whether a default model points at a provider and a model that exist. */
export function validModelRef(providers, ref) {
  if (!ref) return false;
  const provider = providers.find((p) => p.id === ref.provider);
  return Boolean(provider && provider.models.some((m) => m.id === ref.model));
}

/**
 * The profile with a person's edits applied: `add` (providers), `edit` (`{ id, ...fields }`, `models` replaced whole),
 * `rename` (`{ from, to }`), `delete` (ids), and `defaultModel`/`acpModel`. Pure: the profile passed is not changed.
 * @param {any} profile @param {{ add?: any[], edit?: any[], delete?: string[], rename?: any[], defaultModel?: any, acpModel?: any }} [edits]
 */
export function applyEdits(profile, edits = {}) {
  const providers = (profile?.providers ?? []).map((provider) => ({
    ...provider,
    models: (provider.models ?? []).map((model) => ({ ...model })),
  }));
  const byId = new Map(providers.map((provider) => [provider.id, provider]));

  for (const added of Array.isArray(edits.add) ? edits.add : edits.add ? [edits.add] : []) {
    if (!added?.id) throw invalid('A provider needs an id.');
    if (byId.has(String(added.id))) throw invalid(`Provider ${added.id} already exists.`);
    const provider = normalizeProvider(added.id, added, 'openfilm');
    providers.push(provider);
    byId.set(provider.id, provider);
  }

  for (const change of Array.isArray(edits.edit) ? edits.edit : edits.edit ? [edits.edit] : []) {
    const provider = byId.get(String(change?.id ?? ''));
    if (!provider) throw invalid(`Provider ${String(change?.id)} does not exist.`);
    for (const [key, value] of Object.entries(change)) {
      if (key === 'id') continue;
      if (key === 'models') provider.models = (Array.isArray(value) ? value : []).map(normalizeModel).filter(Boolean);
      else if (key === 'baseURL' || key === 'api' || key === 'displayName' || key === 'apiKeyEnv') provider[key] = String(value);
      else provider[key] = value;
    }
  }

  const renames = Array.isArray(edits.rename) ? edits.rename : edits.rename ? [edits.rename] : [];
  const renamed = new Map();
  for (const rename of renames) {
    const from = String(rename?.from ?? '');
    const to = String(rename?.to ?? '');
    const provider = byId.get(from);
    if (!provider) throw invalid(`Provider ${from} does not exist.`);
    if (!to) throw invalid('A provider needs a new id.');
    if (byId.has(to)) throw invalid(`Provider ${to} already exists.`);
    provider.id = to;
    byId.delete(from);
    byId.set(to, provider);
    renamed.set(from, to);
  }

  for (const id of Array.isArray(edits.delete) ? edits.delete : edits.delete ? [edits.delete] : []) {
    const provider = byId.get(String(id));
    if (!provider) continue;
    providers.splice(providers.indexOf(provider), 1);
    byId.delete(provider.id);
  }

  const clonedRef = (ref) => (ref ? { provider: renamed.get(ref.provider) ?? ref.provider, model: ref.model } : null);
  const defaultModel = clonedRef(edits.defaultModel !== undefined ? edits.defaultModel : profile.defaultModel);
  const acpModel = clonedRef(edits.acpModel !== undefined ? edits.acpModel : profile.acpModel);
  for (const [name, ref] of [['defaultModel', defaultModel], ['acpModel', acpModel]]) {
    if (ref && !validModelRef(providers, ref)) throw invalid(`The ${name} points at ${ref.provider}/${ref.model}, which is not there.`);
  }
  return { ...profile, providers, defaultModel: defaultModel ?? null, acpModel: acpModel ?? null };
}

/** The catalog providers that name this harness. */
export function catalogProviders(catalog, harness) {
  return (catalog?.providers ?? []).filter((provider) => !provider?.harness || (Array.isArray(provider.harness) ? provider.harness : [provider.harness]).includes(harness));
}

/** The catalog provider this harness uses when the person has none: the one marked default, or the only one. */
export function defaultCatalogProvider(catalog, harness) {
  const usable = catalogProviders(catalog, harness);
  const marked = usable.filter((provider) => provider?.default === true);
  if (marked.length === 1) return marked[0];
  return usable.length === 1 ? usable[0] : null;
}

const address = (url) => String(url ?? '').trim().replace(/\/+$/, '').toLowerCase();

function sameBaseURLAndModel(provider, candidate) {
  if (!provider.baseURL || address(provider.baseURL) !== address(candidate?.baseURL)) return false;
  const mine = new Set((provider.models ?? []).map((model) => model.id));
  return (candidate?.models ?? []).some((model) => mine.has(model.id));
}

/**
 * Which of the person's providers each catalog entry is, in order: the same id, the same address and model, this
 * harness's declared default, else none. More than one candidate at the same step is ambiguous and never guessed.
 * @returns {{ matches: any[], ambiguous: any[] }} one `matches` entry per catalog provider for the harness
 */
export function matchCatalog(profile, catalog) {
  const usable = catalogProviders(catalog, profile?.harness ?? 'deepseek');
  const defaults = usable.filter((candidate) => candidate?.default === true);
  const soleDefault = defaults.length === 0 && usable.length === 1;
  const matches = [];
  const ambiguous = [];
  for (const candidate of usable) {
    const byId = (profile?.providers ?? []).filter((provider) => candidate?.id === provider.id || candidate?.match?.providerId === provider.id);
    const byAddress = (profile?.providers ?? []).filter((provider) => sameBaseURLAndModel(provider, candidate));
    const kind = byId.length ? 'providerId' : byAddress.length ? 'baseURL+model' : 'default';
    const candidates = byId.length ? byId : byAddress;
    if (candidates.length > 1) {
      const ids = candidates.map((provider) => provider.id);
      ambiguous.push({ catalogId: candidate.id, how: kind, candidates: ids });
      matches.push({ catalogId: candidate.id, providerId: null, how: 'ambiguous', candidates: ids, catalog: candidate });
      continue;
    }
    if (candidates.length === 1) {
      matches.push({ catalogId: candidate.id, providerId: candidates[0].id, how: kind, catalog: candidate });
      continue;
    }
    if (candidate?.default === true || soleDefault) {
      matches.push({ catalogId: candidate.id, providerId: null, how: 'default', catalog: candidate });
      continue;
    }
    matches.push({ catalogId: candidate.id, providerId: null, how: 'none', catalog: candidate });
  }
  /* two catalog entries claiming the same provider: the person chooses, never the app */
  const claimed = new Map();
  for (const match of matches) {
    if (!match.providerId) continue;
    claimed.set(match.providerId, [...(claimed.get(match.providerId) ?? []), match]);
  }
  for (const [providerId, group] of claimed) {
    if (group.length < 2) continue;
    const ids = group.map((match) => match.catalogId);
    ambiguous.push({ providerId, candidates: ids });
    for (const match of group) {
      match.how = 'ambiguous';
      match.candidates = ids;
    }
  }
  return { matches, ambiguous };
}

/** The catalog provider's fields as a HarnessProvider. */
export function providerFromCatalog(catalogProvider, origin = 'openfilm') {
  const id = String(catalogProvider?.match?.providerId || catalogProvider?.id || '');
  if (!id) throw invalid('A catalog provider needs an id.');
  return normalizeProvider(id, {
    displayName: catalogProvider.label ?? id,
    api: catalogProvider.api ?? '',
    baseURL: catalogProvider.baseURL ?? '',
    ...(catalogProvider.apiKeyEnv ? { apiKeyEnv: catalogProvider.apiKeyEnv } : {}),
    models: (catalogProvider.models ?? []).map((model) => ({ ...model })),
  }, origin);
}

/** The catalog provider's default model, as a reference. */
export function catalogDefaultModel(catalogProvider, provider = providerFromCatalog(catalogProvider)) {
  const model = catalogProvider?.defaultModel ?? catalogProvider?.models?.[0]?.id;
  return model && provider.models.some((m) => m.id === model) ? { provider: provider.id, model } : null;
}

/**
 * The catalog's harness provider applied to the profile. A provider already there is only filled where a field is
 * missing; overwriting its values needs `acceptOverwrite`. Additions and changes are listed in `diff`.
 */
export function applyCatalog(profile, catalog, { acceptOverwrite = false } = {}) {
  const target = defaultCatalogProvider(catalog, profile?.harness ?? 'deepseek');
  if (!target) return { next: { ...profile }, diff: [], applied: 0 };
  const wanted = providerFromCatalog(target);
  const providers = (profile?.providers ?? []).map((provider) => ({ ...provider, models: (provider.models ?? []).map((model) => ({ ...model })) }));
  const existing = providers.find((provider) => provider.id === wanted.id) ?? providers.find((provider) => sameBaseURLAndModel(provider, target));
  let diff;
  let applied = 0;
  if (!existing) {
    providers.push(wanted);
    diff = { action: 'add', providerId: wanted.id, fields: ['displayName', 'api', 'baseURL', 'models'] };
    applied = 1;
  } else {
    const changes = {};
    for (const key of ['displayName', 'api', 'baseURL', 'apiKeyEnv']) {
      if (wanted[key] === undefined) continue;
      if (existing[key] === undefined || existing[key] === '') changes[key] = wanted[key];
      else if (acceptOverwrite && existing[key] !== wanted[key]) changes[key] = wanted[key];
    }
    if (acceptOverwrite && wanted.models?.length) changes.models = wanted.models;
    const ids = Object.keys(changes);
    if (ids.length) {
      Object.assign(existing, changes);
      diff = { action: 'update', providerId: existing.id, fields: ids };
      applied = 1;
    } else {
      diff = { action: 'conflict', providerId: existing.id, fields: ['displayName', 'api', 'baseURL', 'models'].filter((key) => wanted[key] !== undefined && wanted[key] !== existing[key]) };
    }
  }
  const next = { ...profile, providers };
  /* the default follows the provider actually in the profile: a match by address+model may have another id */
  const wantedModel = catalogDefaultModel(target, existing ?? wanted);
  if (wantedModel && (!next.defaultModel || !validModelRef(providers, next.defaultModel))) next.defaultModel = wantedModel;
  if (wantedModel && (!next.acpModel || !validModelRef(providers, next.acpModel))) next.acpModel = wantedModel;
  return { next, diff: [diff], applied };
}

/**
 * One state from the pieces a detector has, in the order they gate: a failed test first, then absence, a broken CLI,
 * sign-in, the profile, providers, keys, the default model; `ready` only when all of them pass.
 * @param {{ found?: boolean | null, versionOk?: boolean | null, signedIn?: boolean | null, profileMissing?: boolean,
 *           profile?: any, providers?: any[], providerCount?: number, keySources?: Record<string, string>,
 *           defaultModel?: any, testing?: boolean, failed?: boolean }} input
 */
export function aggregateState(input = {}) {
  if (input.testing) return 'testing';
  if (input.failed) return 'failed';
  if (input.found === false) return 'absent';
  if (input.versionOk === false) return 'cli-broken';
  if (input.signedIn === false) return 'needs-login';
  if (input.profileMissing === true) return 'profile-missing';
  const providers = Array.isArray(input.providers) ? input.providers : Array.isArray(input.profile?.providers) ? input.profile.providers : null;
  const count = input.providerCount ?? providers?.length;
  if (count === 0) return 'provider-missing';
  const keySources = input.keySources ?? {};
  const sources = Object.values(keySources);
  if (sources.length && sources.every((source) => source === 'missing')) return 'key-missing';
  const defaultModel = input.defaultModel ?? input.profile?.defaultModel ?? null;
  if (providers && defaultModel && !validModelRef(providers, defaultModel)) return 'model-invalid';
  if (providers && providers.length) return 'ready';
  return input.found ? 'found' : 'absent';
}

/**
 * The profile as the page gets it: key sources and the last four characters only. No key value ever lives in the
 * profile; this also drops any bookkeeping a caller might have added.
 */
export function publicProfile(profile, keyStatus = {}) {
  const providers = (profile?.providers ?? []).map((provider) => {
    const source = keyStatus[provider.id];
    const status = typeof source === 'string' ? source : source?.status ?? 'missing';
    const last4 = typeof source === 'string' ? null : source?.last4 ?? null;
    return { ...dshProvider(provider), id: provider.id, origin: provider.origin ?? 'dsh', keyStatus: status, ...(last4 ? { last4 } : {}) };
  });
  return {
    harness: profile?.harness ?? 'deepseek',
    profile: profile?.profile ?? 'acp',
    path: profile?.path ?? null,
    profileHash: profile?.profileHash ?? null,
    hash: profile?.profileHash ?? null,
    keyStatus: Object.fromEntries(providers.map((provider) => [provider.id, provider.keyStatus])),
    defaultModel: profile?.defaultModel ?? null,
    acpModel: profile?.acpModel ?? null,
    providers,
  };
}

/** `KEY=value`, `token: "..."`, `Authorization: Bearer ...`, and bare `sk-...` keys, as `[redacted]`. */
export function redact(text) {
  let out = String(text ?? '');
  out = out.replace(/(\b[A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)[A-Za-z0-9_]*\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[redacted]');
  out = out.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{4,}/gi, '$1 [redacted]');
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted]');
  return out;
}
