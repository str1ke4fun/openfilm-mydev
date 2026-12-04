// @ts-check
/**
 * One place to see and change which model service each harness uses: Claude Code, Codex and DeepSeek Harness.
 *
 * The harnesses keep their own configuration files (Claude's `~/.claude/settings.json`, Codex's `~/.codex/config.toml`,
 * DSH's profiles). This module reads those, imports the person's existing provider profiles (including CC-switch's
 * SQLite store), keeps OpenFilm's own profiles with sealed keys, and switches by writing the harness's file with a
 * backup. It never returns a key: the page sees `keyStatus` and `last4` only.
 *
 * It reads no Electron module, so `node --test` can use it with injected files, `fetch` and a sealer.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import YAML from 'yaml';

const require = createRequire(import.meta.url);

/** @typedef {{ id: string, harness: HarnessId, name: string, api: string, baseURL: string, models: string[],
 *   defaultModel: string | null, providerId?: string | null, source: string, notes?: string, websiteUrl?: string,
 *   _key?: string, _dshRef?: boolean, _envKey?: string | null }} ModelProfile */
/** @typedef {'claude' | 'codex' | 'deepseek'} HarnessId */

export const HARNESSES = Object.freeze([
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'deepseek', label: 'DeepSeek Harness' },
]);

const JS_TAG = Object.freeze({ tag: 'tag:yaml.org,2002:js', resolve: (value) => String(value) });
const text = (value) => (typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '');
const unique = (values) => [...new Set(values.map(text).filter(Boolean))];
const plain = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

/** A DSH patch entry's models as full definitions, each with a string id. */
function dshModels(raw) {
  const defs = [];
  for (const model of Array.isArray(raw) ? raw : []) {
    const source = typeof model === 'string' ? { id: model } : plain(model);
    const id = text(source.id);
    if (id) defs.push({ ...source, id });
  }
  return defs;
}
const isLoopback = (host) => host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host);

/** An address a key may be sent to: https, or http only to this computer. */
export function validBaseURL(value) {
  if (!value) return true; // an official harness profile that talks to its own service
  if (typeof value !== 'string' || /\s/.test(value)) return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && isLoopback(url.hostname);
}

/** A key as these services take it: printable ASCII, nothing a header cannot carry. */
export const validKey = (value) => typeof value === 'string' && /^[\x21-\x7e]+$/.test(value);

const address = (value) => { try { return new URL(value).origin + new URL(value).pathname.replace(/\/+$/, ''); } catch { return ''; } };
const hostOf = (value) => { try { return new URL(value).host; } catch { return ''; } };
const hash = (value) => createHash('sha256').update(value).digest('hex').slice(0, 10);
const slug = (value) => text(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'provider';

function readJsonFile(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

function readTextFile(file) {
  try { return readFileSync(file, 'utf8'); } catch { return null; }
}

function atomicJson(file, value, mode = 0o600) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode });
  renameSync(tmp, file);
}

function atomicText(file, value, mode = 0o600) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${Date.now()}.tmp`;
  writeFileSync(tmp, value, { mode });
  renameSync(tmp, file);
}

function backupFile(file, backupDir, stamp) {
  if (!existsSync(file)) return null;
  mkdirSync(backupDir, { recursive: true });
  const target = join(backupDir, `${basename(file)}.${stamp}`);
  copyFileSync(file, target);
  return target;
}

/** The five Anthropic model slots a Claude Code provider names. */
const CLAUDE_MODEL_SLOTS = ['SONNET', 'OPUS', 'FABLE', 'HAIKU'];
const CLAUDE_MANAGED = [
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL',
  ...CLAUDE_MODEL_SLOTS.flatMap((slot) => [`ANTHROPIC_DEFAULT_${slot}_MODEL`, `ANTHROPIC_DEFAULT_${slot}_MODEL_NAME`]),
];

/** The Claude env keys a profile is made of. */
function claudeEnvProfile(name, env, { id, source = 'current', providerId = null } = {}) {
  const baseURL = text(env.ANTHROPIC_BASE_URL);
  const key = text(env.ANTHROPIC_AUTH_TOKEN) || text(env.ANTHROPIC_API_KEY);
  const models = unique([
    env.ANTHROPIC_MODEL,
    ...CLAUDE_MODEL_SLOTS.flatMap((slot) => [env[`ANTHROPIC_DEFAULT_${slot}_MODEL`]]),
    env.CLAUDE_CODE_SUBAGENT_MODEL,
  ]);
  return /** @type {ModelProfile} */ ({
    id: id ?? `current:claude`,
    harness: 'claude',
    name: name || (baseURL ? `Claude Code · ${hostOf(baseURL)}` : 'Claude Official'),
    api: 'anthropic-messages',
    baseURL,
    models,
    defaultModel: text(env.ANTHROPIC_MODEL) || models[0] || null,
    providerId,
    source,
    ...(key ? { _key: key } : {}),
  });
}

/** A Codex config's provider as a profile. */
function codexProfile(name, config, auth, { id, source = 'current', providerId = null } = {}) {
  const pid = text(config.model_provider) || 'custom';
  const provider = plain(plain(config.model_providers)[pid]);
  const token = text(provider.experimental_bearer_token) || text(auth?.OPENAI_API_KEY);
  const model = text(config.model);
  const catalog = Array.isArray(config.__models) ? config.__models : [];
  const models = unique([model, ...catalog]);
  return /** @type {ModelProfile} */ ({
    id: id ?? `current:codex`,
    harness: 'codex',
    name: name || (provider.name ? String(provider.name) : pid),
    api: text(provider.wire_api) === 'chat' ? 'openai-completions' : 'openai-responses',
    baseURL: text(provider.base_url),
    models,
    defaultModel: model || models[0] || null,
    providerId: providerId ?? pid,
    source,
    ...(token ? { _key: token } : {}),
  });
}

/**
 * The model platform. Options are injectable for tests:
 * `seal`/`unseal` (the app's keychain wrapper), `harnessKeys` (DSH's key store), `dshRefs` (DSH credential refs),
 * `applyDsh` (write a DSH profile into OpenFilm's ACP overlay), `fetch`, `now`.
 * @param {{
 *   dataDir: string, home?: string, seal?: (key: string, bound: string) => string, unseal?: (sealed: string, bound: string) => string | null,
 *   harnessKeys?: { get?: (harness: string, id: string) => string | null, last4?: (harness: string, id: string) => string | null } | null,
 *   dshRefs?: () => Set<string>, applyDsh?: ((profile: any) => Promise<any>) | null,
 *   fetch?: typeof fetch, now?: () => number, ccsDb?: string | null, dshDir?: string | null, overlayPath?: string | null,
 *   settingsFile?: string | null, codexConfigFile?: string | null, backupDir?: string | null,
 * }} options
 */
export function createModelPlatform({
  dataDir, home = homedir(), seal = (key) => key, unseal = (sealed) => sealed, harnessKeys = null, dshRefs = () => new Set(),
  applyDsh = null, fetch: doFetch = fetch, now = Date.now, ccsDb = null, dshDir = null, overlayPath = null,
  settingsFile = null, codexConfigFile = null, backupDir = null,
}) {
  const storeFile = join(dataDir, 'model-platform.json');
  const backups = backupDir ?? join(dataDir, 'backups');
  const claudeFile = settingsFile ?? join(home, '.claude', 'settings.json');
  const codexFile = codexConfigFile ?? join(home, '.codex', 'config.toml');
  const ccsFile = ccsDb ?? join(home, '.cc-switch', 'cc-switch.db');
  const profilesDir = dshDir ?? join(home, '.dsh', 'profiles');
  const credentialsFile = join(home, '.dsh', '.credentials.yaml');
  const overlay = overlayPath ?? join(dataDir, 'harness', 'dsh-acp.patch.yml');

  /** @type {{ version: number, imported: { ccSwitch: boolean }, active: Record<string, string | null>, profiles: Record<string, ModelProfile[]>, sealed: Record<string, string> } | null} */
  let cached = null;

  function readStore() {
    if (cached) return cached;
    const raw = readJsonFile(storeFile);
    cached = {
      version: 1,
      imported: { ccSwitch: raw?.imported?.ccSwitch === true },
      active: { claude: raw?.active?.claude ?? null, codex: raw?.active?.codex ?? null, deepseek: raw?.active?.deepseek ?? null },
      profiles: {
        claude: Array.isArray(raw?.profiles?.claude) ? raw.profiles.claude : [],
        codex: Array.isArray(raw?.profiles?.codex) ? raw.profiles.codex : [],
      },
      sealed: plain(raw?.sealed),
    };
    return cached;
  }

  function saveStore(next = cached) {
    cached = next;
    atomicJson(storeFile, next);
  }

  function sealedKey(id) {
    const value = readStore().sealed[id];
    if (!value) return null;
    try { return unseal(value, id); } catch { return null; }
  }

  function keyFor(profile) {
    if (profile._key) return profile._key;
    const kept = sealedKey(profile.id);
    if (kept) return kept;
    if (profile.harness === 'deepseek') return harnessKeys?.get?.('deepseek', profile.id) ?? null;
    return null;
  }

  function currentClaude() {
    const raw = readJsonFile(claudeFile);
    if (!raw) return null;
    const profile = claudeEnvProfile('', plain(raw.env), { id: 'current:claude' });
    return profile;
  }

  function currentCodex() {
    const raw = readTextFile(codexFile);
    if (!raw) return null;
    let config;
    try { config = parseToml(raw); } catch { return null; }
    const auth = readJsonFile(join(dirname(codexFile), 'auth.json'));
    const catalogFile = text(config.model_catalog_json);
    if (catalogFile) {
      const catalog = readJsonFile(catalogFile.startsWith('/') ? catalogFile : join(dirname(codexFile), catalogFile));
      if (Array.isArray(catalog?.models)) config.__models = catalog.models.map((m) => text(m?.id)).filter(Boolean);
    }
    const profile = codexProfile('', config, auth, { id: 'current:codex' });
    if (!profile.baseURL && !profile._key) profile.name = 'OpenAI Official';
    return profile;
  }

  function currentFor(harness) {
    return harness === 'claude' ? currentClaude() : harness === 'codex' ? currentCodex() : null;
  }

  /** Whether a profile and what the harness currently uses are the same connection. */
  function sameConnection(a, b) {
    return Boolean(a && b) && address(a.baseURL) === address(b.baseURL) && (a.defaultModel ?? '') === (b.defaultModel ?? '');
  }

  function keyInfo(profile, current) {
    if (profile.harness === 'deepseek') {
      if (harnessKeys?.get?.('deepseek', profile.id)) return { status: 'openfilm', last4: harnessKeys.last4?.('deepseek', profile.id) ?? null };
      if (profile._dshRef) return { status: 'dsh', last4: null };
      if (profile._envKey) return { status: 'env', last4: String(profile._envKey).slice(-4) };
      return { status: 'missing', last4: null };
    }
    const key = keyFor(profile) ?? (sameConnection(profile, current) ? current?._key : null);
    if (!key) return { status: 'missing', last4: null };
    return { status: profile.id.startsWith('current:') ? 'config' : sealedKey(profile.id) ? 'openfilm' : 'config', last4: key.slice(-4) };
  }

  /** The page's view: no `_key`, no sealed value, no raw config. */
  function publicProfile(profile, current) {
    const key = keyInfo(profile, current);
    const { _key, _dshRef, _envKey, ...rest } = /** @type {any} */ (profile);
    return { ...rest, keyStatus: key.status, last4: key.last4, isCurrent: sameConnection(profile, current) };
  }

  function storedFor(harness) {
    return readStore().profiles[harness] ?? [];
  }

  /** Stored profiles, with the harness's current settings folded in when no stored profile is it. */
  function harnessProfiles(harness) {
    const current = currentFor(harness);
    const stored = storedFor(harness);
    const matched = current ? stored.find((profile) => sameConnection(profile, current)) : null;
    const list = stored.map((profile) => publicProfile(profile, current));
    if (current && !matched) list.unshift(publicProfile(current, current));
    const active = matched?.id ?? (current ? current.id : null);
    return { profiles: list, activeId: active };
  }

  // ── importing ───────────────────────────────────────────────────────────────

  /** Read CC-switch's provider rows, if its database is here. Never returns a key to the page. */
  function ccSwitchProfiles() {
    if (!existsSync(ccsFile)) return { ok: false, error: 'CC-switch database not found.' };
    let DatabaseSync;
    try {
      // Node's built-in SQLite; absent on an older runtime.
      ({ DatabaseSync } = requireSqlite());
    } catch (e) {
      return { ok: false, error: `SQLite is not available here (${e instanceof Error ? e.message : String(e)}).` };
    }
    let db;
    try {
      db = new DatabaseSync(ccsFile, { readOnly: true });
      const rows = db.prepare("select id, app_type, name, settings_config, is_current, website_url from providers where app_type in ('claude','codex') order by app_type, sort_index").all();
      const out = [];
      for (const row of rows) {
        let config;
        try { config = JSON.parse(String(row.settings_config ?? '{}')); } catch { continue; }
        if (row.app_type === 'claude') {
          const profile = claudeEnvProfile(String(row.name ?? ''), plain(config.env), {
            id: `cc-switch:${row.id}`, source: 'cc-switch', providerId: null,
          });
          profile.websiteUrl = text(row.website_url) || undefined;
          out.push(profile);
        } else if (row.app_type === 'codex') {
          let parsed = {};
          try { parsed = parseToml(String(config.config ?? '')); } catch { parsed = {}; }
          const profile = codexProfile(String(row.name ?? ''), parsed, plain(config.auth), {
            id: `cc-switch:${row.id}`, source: 'cc-switch', providerId: text(parsed.model_provider) || 'custom',
          });
          profile.websiteUrl = text(row.website_url) || undefined;
          out.push(profile);
        }
      }
      return { ok: true, profiles: out };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      try { db?.close(); } catch { /* already closed */ }
    }
  }

  function importCcSwitch() {
    const found = ccSwitchProfiles();
    if (!found.ok) return found;
    const store = readStore();
    let count = 0;
    for (const profile of found.profiles) {
      const list = store.profiles[profile.harness] ?? [];
      const key = /** @type {any} */ (profile)._key;
      const { _key, ...kept } = /** @type {any} */ (profile);
      const existing = list.find((p) => p.id === kept.id);
      if (existing) Object.assign(existing, kept);
      else list.push(kept);
      store.profiles[profile.harness] = list;
      if (key) store.sealed[kept.id] = seal(key, kept.id);
      count += 1;
    }
    store.imported.ccSwitch = true;
    saveStore(store);
    return { ok: true, count };
  }

  function importCurrent(harness) {
    if (harness !== 'claude' && harness !== 'codex') return { ok: false, error: 'Only Claude Code and Codex have a current settings file.' };
    const current = currentFor(harness);
    if (!current) return { ok: false, error: 'No current settings file to import.' };
    const store = readStore();
    const id = `imported:${harness}:${hash(`${current.baseURL}\0${current.defaultModel}\0${now()}`)}`;
    const { _key, ...kept } = /** @type {any} */ (current);
    const profile = { ...kept, id, name: current.name, source: 'imported' };
    store.profiles[harness].push(profile);
    if (_key) store.sealed[id] = seal(_key, id);
    saveStore(store);
    return { ok: true, profile };
  }

  // ── DSH profiles ────────────────────────────────────────────────────────────

  function dshRefSet() {
    const direct = dshRefs();
    if (direct?.size) return direct;
    const raw = readTextFile(credentialsFile);
    if (!raw) return new Set();
    try {
      const doc = YAML.parseDocument(raw, { customTags: [JS_TAG] }).toJS({ maxAliasCount: 100 });
      const refs = doc?.refs;
      return new Set(Array.isArray(refs) ? refs.map(String) : Object.keys(plain(refs)));
    } catch { return new Set(); }
  }

  /** The providers and default models in one DSH patch file (and in OpenFilm's ACP overlay, when it has one). */
  function dshPatch(file) {
    const raw = readTextFile(file);
    if (!raw) return { providers: [], defaultModel: null, acpModel: null, path: file };
    let entries;
    try { entries = YAML.parseDocument(raw, { customTags: [JS_TAG] }).toJS({ maxAliasCount: 100 }); } catch { entries = []; }
    const list = Array.isArray(entries) ? entries : [];
    const llm = list.find((e) => e?.id === 'llm-pi-ai');
    const providers = Object.entries(plain(llm?.config?.providers)).map(([id, rawProvider]) => {
      const p = plain(rawProvider);
      const modelDefs = dshModels(p.models);
      return {
        id, name: text(p.displayName) || id, api: text(p.api) || 'openai-responses', baseURL: text(p.baseURL),
        apiKeyEnv: text(p.apiKeyEnv), models: unique(modelDefs.map((model) => model.id)), modelDefs,
      };
    });
    return {
      providers,
      defaultModel: plain(list.find((e) => e?.id === 'agent-default-model')?.config)?.provider ? plain(list.find((e) => e?.id === 'agent-default-model').config) : null,
      acpModel: plain(list.find((e) => e?.id === 'acp')?.config)?.provider ? plain(list.find((e) => e?.id === 'acp').config) : null,
      path: file,
    };
  }

  function dshProfiles() {
    const names = (() => { try { return readdirSync(profilesDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; } })();
    const refs = dshRefSet();
    const store = readStore();
    const active = store.active.deepseek ?? 'acp';
    return names.filter((name) => existsSync(join(profilesDir, name, 'cordis.patch.yml'))).sort().map((name) => {
      const base = dshPatch(join(profilesDir, name, 'cordis.patch.yml'));
      const own = name === 'acp' && existsSync(overlay) ? dshPatch(overlay) : base;
      const data = own.providers.length ? own : base;
      const providers = data.providers.map((provider) => {
        const fromOpenFilm = harnessKeys?.get?.('deepseek', provider.id);
        const fromEnv = provider.apiKeyEnv ? process.env[provider.apiKeyEnv] : null;
        const fromDsh = provider.apiKeyEnv && refs.has(provider.apiKeyEnv);
        return {
          ...provider,
          keyStatus: fromOpenFilm ? 'openfilm' : fromEnv ? 'env' : fromDsh ? 'dsh' : 'missing',
          last4: fromOpenFilm ? harnessKeys?.last4?.('deepseek', provider.id) ?? null : fromEnv ? String(fromEnv).slice(-4) : null,
          defaultModel: data.defaultModel,
        };
      });
      return {
        id: name,
        name: name === 'acp' ? 'ACP (OpenFilm)' : name === 'desktop' ? 'Desktop (DSH NEXT)' : name[0].toUpperCase() + name.slice(1),
        isCurrent: name === active,
        path: base.path,
        providers,
        defaultModel: data.defaultModel,
        acpModel: data.acpModel,
        source: name === 'acp' && own !== base ? 'openfilm-overlay' : 'dsh',
      };
    });
  }

  // ── writing ─────────────────────────────────────────────────────────────────

  function writeClaude(profile, key) {
    const raw = readJsonFile(claudeFile) ?? {};
    const env = { ...plain(raw.env) };
    for (const name of CLAUDE_MANAGED) delete env[name];
    if (profile.baseURL) {
      env.ANTHROPIC_BASE_URL = profile.baseURL;
      env.ANTHROPIC_AUTH_TOKEN = key;
      const model = profile.defaultModel || profile.models[0];
      if (model) {
        env.ANTHROPIC_MODEL = model;
        env.CLAUDE_CODE_SUBAGENT_MODEL = model;
        for (const slot of CLAUDE_MODEL_SLOTS) {
          env[`ANTHROPIC_DEFAULT_${slot}_MODEL`] = model;
          env[`ANTHROPIC_DEFAULT_${slot}_MODEL_NAME`] = model;
        }
      }
    }
    const backup = backupFile(claudeFile, backups, `${now()}`);
    atomicJson(claudeFile, { ...raw, env }, 0o600);
    return { file: claudeFile, backup };
  }

  function writeCodex(profile, key) {
    const config = (() => { try { return parseToml(readTextFile(codexFile) ?? ''); } catch { return {}; } })();
    const pid = text(profile.providerId) || slug(profile.name || profile.id);
    config.model_provider = pid;
    if (profile.defaultModel) config.model = profile.defaultModel;
    config.model_providers = plain(config.model_providers);
    const previous = plain(config.model_providers[pid]);
    config.model_providers[pid] = {
      ...previous,
      name: profile.name || pid,
      base_url: profile.baseURL,
      wire_api: profile.api === 'openai-completions' ? 'chat' : 'responses',
      requires_openai_auth: !key,
      ...(key ? { experimental_bearer_token: key } : {}),
    };
    const backup = backupFile(codexFile, backups, `${now()}`);
    atomicText(codexFile, stringifyToml(config), 0o600);
    return { file: codexFile, backup };
  }

  // ── public API ──────────────────────────────────────────────────────────────

  /**
   * A DSH profile as the page and the first-run scan get it: model ids, not the full definitions the overlay writer
   * needs, and no key suffix (the scan's contract forbids one; the page shows `keyStatus` only).
   */
  function publicDshProfile(profile) {
    const { providers, ...rest } = profile;
    return {
      ...rest,
      providers: (providers ?? []).map(({ modelDefs, last4, ...provider }) => ({ ...provider, last4: null })),
    };
  }

  function list() {
    const store = readStore();
    if (!store.imported.ccSwitch) {
      const imported = importCcSwitch();
      if (!imported.ok) {
        store.imported.ccSwitch = true;
        saveStore(store);
      }
    }
    const next = readStore();
    const harnesses = HARNESSES.map((harness) => {
      if (harness.id === 'deepseek') {
        return { ...harness, activeId: next.active.deepseek ?? 'acp', profiles: dshProfiles().map(publicDshProfile) };
      }
      const { profiles, activeId } = harnessProfiles(/** @type {'claude' | 'codex'} */ (harness.id));
      return { ...harness, activeId, profiles };
    });
    return { version: 1, harnesses, imported: { ccSwitch: next.imported.ccSwitch } };
  }

  function findProfile(harness, id) {
    if (harness === 'deepseek') return dshProfiles().find((profile) => profile.id === id) ?? null;
    const stored = storedFor(/** @type {'claude' | 'codex'} */ (harness)).find((profile) => profile.id === id);
    if (stored) return stored;
    return currentFor(harness)?.id === id ? currentFor(harness) : null;
  }

  /**
   * Copy every provider of every DSH profile into the ACP overlay, so OpenFilm chat can reach them all. The effective
   * acp profile's providers come first and win a duplicate id; each provider keeps its `apiKeyEnv` and model
   * definitions, so the overlay does not narrow a model to text-only. The acp default model is kept when it names a
   * merged provider and model; otherwise the first merged provider's first model becomes the default.
   */
  async function importDshProviders() {
    if (!applyDsh) return { ok: false, code: 'unsupported', error: 'This build cannot apply a DSH profile.' };
    const profiles = dshProfiles();
    const acp = profiles.find((profile) => profile.id === 'acp');
    const merged = [...(acp?.providers ?? [])];
    const seen = new Set(merged.map((provider) => provider.id));
    for (const profile of profiles) {
      if (profile.id === 'acp') continue;
      for (const provider of profile.providers ?? []) {
        if (seen.has(provider.id)) continue;
        seen.add(provider.id);
        merged.push(provider);
      }
    }
    if (!merged.length) return { ok: false, code: 'provider-missing', error: 'No DSH profile has a provider to import.' };
    const keep = (model) => (model?.provider && merged.some((provider) => provider.id === model.provider && provider.models?.includes(model.model)) ? model : null);
    const first = merged.find((provider) => provider.models?.length);
    const defaultModel = keep(acp?.defaultModel) ?? (first ? { provider: first.id, model: first.models[0] } : null);
    const applied = await applyDsh({
      id: 'acp', name: acp?.name ?? 'ACP (OpenFilm)', providers: merged, defaultModel, acpModel: defaultModel,
      source: 'openfilm-overlay',
    });
    if (!applied?.ok) return { ok: false, code: applied?.code ?? 'failed', error: applied?.error ?? 'The DSH providers were not imported.' };
    const store = readStore();
    store.active.deepseek = 'acp';
    saveStore(store);
    return { ok: true, count: merged.length, added: merged.length - (acp?.providers?.length ?? 0), list: list() };
  }

  /**
   * Make the models DSH already has reachable from chat without a visit to the models page: when OpenFilm has not
   * written an ACP overlay yet, copy every profile into one before the first DSH session starts. An overlay that
   * already exists is a choice the person made (the wizard, the models page) and is left alone; the import button is
   * the way to add to it. A failed import writes nothing, so the next launch tries again.
   */
  async function ensureDshOverlay() {
    if (existsSync(overlay)) return { ok: true, skipped: true };
    return importDshProviders();
  }

  /** Use one provider (and one of its models) of a DSH profile: apply that provider to the ACP overlay. */
  async function switchDshProvider(profileId, providerId, modelId) {
    if (!applyDsh) return { ok: false, code: 'unsupported', error: 'This build cannot apply a DSH profile.' };
    const profile = dshProfiles().find((item) => item.id === profileId);
    const provider = profile?.providers?.find((item) => item.id === providerId);
    if (!profile || !provider) return { ok: false, code: 'provider-missing', error: 'That DSH provider does not exist any more.' };
    const model = text(modelId) || provider.models?.[0];
    if (!model) return { ok: false, code: 'model-missing', error: `${provider.name} names no model.` };
    const defaultModel = { provider: providerId, model };
    const applied = await applyDsh({ ...profile, defaultModel, acpModel: defaultModel });
    if (!applied?.ok) return { ok: false, code: applied?.code ?? 'failed', error: applied?.error ?? 'The DSH provider was not applied.' };
    const store = readStore();
    store.active.deepseek = profileId;
    saveStore(store);
    return { ok: true, list: list() };
  }

  async function switchProfile(harness, id) {    const profile = findProfile(harness, id);
    if (!profile) return { ok: false, code: 'profile-missing', error: 'That profile does not exist any more.' };
    if (harness === 'deepseek') {
      if (!applyDsh) return { ok: false, code: 'unsupported', error: 'This build cannot apply a DSH profile.' };
      const applied = await applyDsh(profile);
      if (!applied?.ok) return { ok: false, code: applied?.code ?? 'failed', error: applied?.error ?? 'The DSH profile was not applied.' };
      const store = readStore();
      store.active.deepseek = id;
      saveStore(store);
      return { ok: true, list: list() };
    }
    if (!validBaseURL(profile.baseURL)) return { ok: false, code: 'invalid-provider', error: 'This address is not https or this computer.' };
    const key = keyFor(profile) ?? (sameConnection(profile, currentFor(harness)) ? currentFor(harness)?._key : null);
    if (profile.baseURL && !key) return { ok: false, code: 'key-missing', error: `No key for ${profile.name}. Set one first.` };
    if (key && !validKey(key)) return { ok: false, code: 'invalid-key', error: 'The key has characters an HTTP header cannot carry.' };
    const written = harness === 'claude' ? writeClaude(profile, key ?? '') : writeCodex(profile, key ?? '');
    const store = readStore();
    store.active[harness] = profile.id;
    saveStore(store);
    return { ok: true, ...written, list: list() };
  }

  function saveProfile(input = {}) {
    const harness = /** @type {'claude' | 'codex'} */ (input.harness);
    if (harness !== 'claude' && harness !== 'codex') return { ok: false, code: 'invalid-provider', error: 'Add profiles for Claude Code or Codex; DSH profiles come from DSH.' };
    const name = text(input.name);
    if (!name) return { ok: false, code: 'invalid-provider', error: 'A profile needs a name.' };
    const baseURL = text(input.baseURL);
    if (!validBaseURL(baseURL)) return { ok: false, code: 'invalid-provider', error: 'The address must be https, or plain http only for this computer.' };
    const models = unique(Array.isArray(input.models) ? input.models.map((m) => (typeof m === 'string' ? m : m?.id)) : String(input.models ?? '').split(','));
    const defaultModel = text(input.defaultModel) || models[0] || null;
    if (defaultModel && models.length && !models.includes(defaultModel)) return { ok: false, code: 'invalid-provider', error: 'The default model is not one of the profile\'s models.' };
    const api = text(input.api) || (harness === 'claude' ? 'anthropic-messages' : 'openai-responses');
    if (harness === 'claude' && api !== 'anthropic-messages') return { ok: false, code: 'invalid-provider', error: 'Claude Code speaks anthropic-messages.' };
    if (harness === 'codex' && !['openai-responses', 'openai-completions'].includes(api)) return { ok: false, code: 'invalid-provider', error: 'Codex speaks openai-responses or openai-completions.' };
    const key = typeof input.key === 'string' ? input.key.trim() : '';
    if (key && !validKey(key)) return { ok: false, code: 'invalid-key', error: 'An API key is printable ASCII with no spaces.' };
    const store = readStore();
    const profiles = store.profiles[harness];
    const existing = typeof input.id === 'string' ? profiles.find((profile) => profile.id === input.id) : null;
    const id = existing?.id ?? `of:${harness}:${hash(`${name}\0${baseURL}\0${now()}`)}`;
    const profile = /** @type {ModelProfile} */ ({
      id, harness, name, api, baseURL, models, defaultModel,
      providerId: text(input.providerId) || existing?.providerId || slug(name),
      source: 'openfilm',
      ...(text(input.notes) ? { notes: text(input.notes) } : {}),
      ...(text(input.websiteUrl) ? { websiteUrl: text(input.websiteUrl) } : {}),
    });
    if (existing) Object.assign(existing, profile);
    else profiles.push(profile);
    if (key) store.sealed[id] = seal(key, id);
    if (input.clearKey === true) delete store.sealed[id];
    saveStore(store);
    return { ok: true, profile: publicProfile(profile, currentFor(harness)), list: list() };
  }

  function deleteProfile(harness, id) {
    if (harness !== 'claude' && harness !== 'codex') return { ok: false, code: 'unsupported', error: 'DSH profiles come from DSH.' };
    const store = readStore();
    const before = store.profiles[harness].length;
    store.profiles[harness] = store.profiles[harness].filter((profile) => profile.id !== id);
    delete store.sealed[id];
    if (store.active[harness] === id) store.active[harness] = null;
    saveStore(store);
    return { ok: store.profiles[harness].length < before, list: list() };
  }

  /** Keep (or clear) one profile's key; a current settings file is imported first, not edited in place. */
  function setKey(harness, id, key) {
    if (harness !== 'claude' && harness !== 'codex') return { ok: false, code: 'unsupported', error: 'DSH keys are managed through the DSH provider store.' };
    const profile = storedFor(harness).find((p) => p.id === id);
    if (!profile) return { ok: false, code: 'profile-missing', error: 'Import the current settings as a profile first.' };
    const value = text(key);
    if (value && !validKey(value)) return { ok: false, code: 'invalid-key', error: 'An API key is printable ASCII with no spaces.' };
    const store = readStore();
    if (value) store.sealed[id] = seal(value, id);
    else delete store.sealed[id];
    saveStore(store);
    return { ok: true, list: list() };
  }

  async function probe(harness, id) {
    const profile = findProfile(harness, id);
    if (!profile) return { ok: false, code: 'profile-missing', error: 'That profile does not exist any more.' };
    if (harness === 'deepseek') return { ok: false, code: 'unsupported', error: 'Use the DSH provider Test in the harness dialog.' };
    if (!validBaseURL(profile.baseURL) || !profile.baseURL) return { ok: false, code: 'invalid-provider', error: 'This profile has no usable address.' };
    const key = keyFor(profile) ?? (sameConnection(profile, currentFor(harness)) ? currentFor(harness)?._key : null);
    if (!key) return { ok: false, code: 'key-missing', error: `No key for ${profile.name}.` };
    if (!validKey(key)) return { ok: false, code: 'invalid-key', error: 'The key has characters an HTTP header cannot carry.' };
    const model = profile.defaultModel || profile.models[0];
    if (!model) return { ok: false, code: 'model-missing', error: 'This profile names no model.' };
    const base = profile.baseURL.replace(/\/+$/, '');
    const started = now();
    try {
      let res;
      if (harness === 'claude') {
        res = await doFetch(`${base}/v1/messages`, {
          method: 'POST',
          headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
          body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }),
          signal: AbortSignal.timeout(10_000),
        });
      } else if (profile.api === 'openai-completions') {
        res = await doFetch(`${base}/chat/completions`, {
          method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }),
          signal: AbortSignal.timeout(10_000),
        });
      } else {
        res = await doFetch(`${base}/responses`, {
          method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model, max_output_tokens: 1, input: [{ role: 'user', content: [{ type: 'input_text', text: 'ping' }] }] }),
          signal: AbortSignal.timeout(10_000),
        });
      }
      return { ok: res.ok, status: res.status, latencyMs: Math.max(0, now() - started), ...(res.ok ? {} : { error: `HTTP ${res.status}` }) };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return { ok: false, code: 'probe-failed', latencyMs: Math.max(0, now() - started), error: message.replace(key, '[redacted]') };
    }
  }

  return {
    list,
    /** Every DSH profile, public-shaped: used by the first-run scan (never a key or its suffix). */
    dshProfiles: () => dshProfiles().map(publicDshProfile),
    importDshProviders,
    ensureDshOverlay,
    switchProfile,
    switchDshProvider,
    saveProfile,
    deleteProfile,
    setKey,
    probe,
    importCcSwitch,
    importCurrent,
  };
}

/**
 * A DSH profile as `harness.save` takes it. Each model keeps the capabilities the DSH profile declared (`input`,
 * window, token limit), so switching a provider in OpenFilm does not narrow the model to text-only. A profile read
 * by the model platform carries `modelDefs`; a page-shaped profile with only ids still maps to `{ id }`.
 */
export function dshApplyPayload(profile) {
  const defaultModel = profile?.defaultModel ?? null;
  const acpModel = profile?.acpModel ?? defaultModel;
  return {
    providers: (profile?.providers ?? []).map((provider) => {
      const defs = Array.isArray(provider?.modelDefs)
        ? provider.modelDefs
        : (provider?.models ?? []).map((model) => (typeof model === 'string' ? { id: model } : model));
      return {
        id: provider.id,
        displayName: provider.name ?? provider.displayName ?? provider.id,
        api: provider.api,
        baseURL: provider.baseURL,
        apiKeyEnv: provider.apiKeyEnv,
        models: defs.map((model) => ({ ...(typeof model === 'string' ? { id: model } : plain(model)) })),
      };
    }),
    defaultModel,
    acpModel,
  };
}

/** Node's built-in SQLite, required lazily so an older runtime can still use everything else. */
function requireSqlite() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('node:sqlite');
}
