/**
 * The disk half of the harness provider flow: read a harness's effective config, keep its keys sealed, save the
 * full OpenFilm overlay DSH starts with, probe one provider, and tell `AgentSession` what to launch with.
 *
 * `--patch` replaces `config`, never merges it, so `save` always writes every provider. The overlay is written to a
 * `.tmp` file and renamed; the previous one is kept as `.bak-<time>`, at most ten of them. A source hash recorded in
 * the overlay detects DSH changing underneath OpenFilm.
 *
 * Reads no Electron module, so `node --test` can use it with an injected `dump`/`detect`/`probe`.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { applyCatalog as applyCatalogToProfile, buildOverlay, catalogProviders, normalizeProvider, parseProviders, publicProfile, redact, validModelRef } from './harness-profile.mjs';
import { validBaseURL } from './base-url.mjs';

export { validBaseURL };

/** The overlay DSH's `acp` profile starts with, under OpenFilm's own data folder. */
export const OVERLAY_NAME = 'dsh-acp.patch.yml';

/** The variable OpenFilm injects a provider's key in: its own name, so it never collides with DSH's credential refs. */
export function openfilmKeyEnv(provider) {
  const existing = typeof provider?.apiKeyEnv === 'string' ? provider.apiKeyEnv : '';
  if (/^OPENFILM_DSH_[A-Z0-9_]+$/.test(existing)) return existing;
  const raw = String(provider?.id ?? '');
  const id = raw.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  /* ids that differ only in punctuation must not share one variable (a-b vs a_b): a short, stable suffix */
  const suffix = /[^A-Za-z0-9]/.test(raw) ? `_${createHash('sha256').update(raw).digest('hex').slice(0, 6).toUpperCase()}` : '';
  return `OPENFILM_DSH_${id || 'PROVIDER'}${suffix}_API_KEY`;
}

/**
 * The credential names DSH itself knows, read from `~/.dsh/.credentials.yaml`: names only, never a value. A
 * provider whose key DSH holds reports `dsh`, in the app and in the launcher's scan alike.
 * @param {{ home?: string, readFile?: typeof readFileSync, parse?: (text: string) => any }} [options]
 */
export function dshCredentialRefs({ home = homedir(), readFile = readFileSync, parse = parseYaml } = {}) {
  try {
    const doc = parse(readFile(join(home, '.dsh', '.credentials.yaml'), 'utf8'));
    const refs = doc?.refs;
    if (Array.isArray(refs)) return new Set(refs.filter((name) => typeof name === 'string'));
    if (refs && typeof refs === 'object') return new Set(Object.keys(refs));
    return new Set();
  } catch { return new Set(); }
}

/**
 * The extra arguments a harness starts with. Only DSH has an overlay; without one it launches as it always did.
 * @param {string} id @param {{ overlayPath?: string | null, exists?: (path: string) => boolean }} [options]
 */
export function harnessLaunchArgs(id, { overlayPath = null, exists = existsSync } = {}) {
  if (id !== 'deepseek' || !overlayPath || !exists(overlayPath)) return [];
  return ['--patch', overlayPath];
}

/**
 * The environment a harness starts with: each provider with a key OpenFilm keeps gets it in an OpenFilm-only
 * variable. Never modifies the app's own environment.
 * @param {string} id @param {{ keys?: { get(harness: string, providerId: string): string | null }, providers?: any[] }} [options]
 */
export function harnessLaunchEnv(id, { keys = null, providers = [] } = {}) {
  if (id !== 'deepseek' || !keys) return {};
  const out = {};
  for (const provider of providers ?? []) {
    if (!provider?.id) continue;
    const key = keys.get?.(id, provider.id) ?? null;
    if (key) out[openfilmKeyEnv(provider)] = key;
  }
  return out;
}

const FORMATS = { 'openai-responses': 'responses', 'openai-completions': 'chat', 'anthropic-messages': 'anthropic' };

/** A minimal request to the provider's own API, for `probe` when no test supplies one. Never a generation. */
async function defaultProbe({ baseURL, key, format, model }) {
  const base = String(baseURL).replace(/\/+$/, '');
  const request = format === 'anthropic'
    ? { url: `${base}/v1/messages`, headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: { model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] } }
    : format === 'chat'
      ? { url: `${base}/chat/completions`, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: { model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] } }
      : { url: `${base}/responses`, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: { model, max_output_tokens: 1, input: [{ role: 'user', content: [{ type: 'input_text', text: 'ping' }] }] } };
  const res = await fetch(request.url, { method: 'POST', headers: request.headers, body: JSON.stringify(request.body), signal: AbortSignal.timeout(10_000) });
  if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
  return { ok: true };
}

const code = (name) => Object.assign(new Error(name), { code: name });

/**
 * @param {{ dataDir: string, keys: any, harness?: string, profile?: string, profilePath?: string | null,
 *           profileDir?: string | null, overlayPath?: string | null, catalog?: any,
 *           detect?: () => Promise<{ installed?: boolean, cli?: any, source?: string | null }>,
 *           dump?: (request: { cli: any, profile: string }) => Promise<string>,
 *           env?: Record<string, string | undefined>, dshRefs?: Set<string>,
 *           probe?: (request: any) => Promise<any>, now?: () => number,
 *           readFile?: typeof readFileSync, writeFile?: typeof writeFileSync, rename?: typeof renameSync,
 *           copyFile?: typeof copyFileSync, exists?: typeof existsSync, mkdir?: typeof mkdirSync,
 *           readdir?: typeof readdirSync, unlink?: typeof unlinkSync }} options
 */
export function createHarnessRuntime({
  dataDir, keys, harness = 'deepseek', profile = 'acp', profilePath = null, profileDir = null, overlayPath = null, catalog = null,
  detect = async () => ({ installed: false, cli: null }), dump = async () => { throw code('no-harness'); },
  env = process.env, dshRefs = new Set(), probe = defaultProbe, now = Date.now, onSaved = () => {},
  readFile = readFileSync, writeFile = writeFileSync, rename = renameSync, copyFile = copyFileSync,
  exists = existsSync, mkdir = mkdirSync, readdir = readdirSync, unlink = unlinkSync,
}) {
  const dir = join(dataDir, 'harness');
  const overlay = overlayPath ?? join(dir, OVERLAY_NAME);
  const source = profilePath ?? join(profileDir ?? join(homedir(), '.dsh', 'profiles'), profile, 'cordis.patch.yml');
  const profiles = profileDir ?? join(homedir(), '.dsh', 'profiles');

  const stamp = () => new Date(now()).toISOString().replace(/[:.]/g, '-');

  function atomicWrite(file, text) {
    mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFile(tmp, text, { mode: 0o600 });
    rename(tmp, file);
  }

  function backup(file, kind = 'bak') {
    if (!exists(file)) return null;
    const target = `${file}.${kind}-${stamp()}`;
    copyFile(file, target);
    return target;
  }

  /** Keep the ten newest automatic backups of the overlay; a manual one is the person's to keep. */
  function prune() {
    try {
      const backups = readdir(dir).filter((name) => name.startsWith(`${basename(overlay)}.bak-`) && !name.includes('.bak-manual-')).sort();
      for (const name of backups.slice(0, Math.max(0, backups.length - 10))) unlink(join(dir, name));
    } catch { /* no folder yet */ }
  }

  const keySource = (provider) => {
    const key = keys.get(harness, provider.id);
    if (key) return { status: 'openfilm', last4: key.slice(-4) };
    const name = provider.apiKeyEnv;
    if (name && env[name]) return { status: 'env', last4: String(env[name]).slice(-4) };
    if (name && dshRefs.has(name)) return { status: 'dsh', last4: null };
    return { status: 'missing', last4: null };
  };

  function overlayProfile() {
    if (!exists(overlay)) return null;
    try {
      return parseProviders(readFile(overlay, 'utf8'), { harness, profile, path: source });
    } catch {
      return null;
    }
  }

  async function current() {
    const installation = await detect();
    if (!installation?.installed) return { error: { ok: false, code: 'no-harness', error: 'The harness was not found on this computer.', evidencePath: null } };
    let text;
    try {
      text = await dump({ cli: installation.cli, profile });
    } catch (e) {
      return { error: { ok: false, code: 'dump-failed', error: redact(e instanceof Error ? e.message : String(e)), evidencePath: source } };
    }
    let parsed;
    try {
      parsed = parseProviders(text, { harness, profile, path: source });
    } catch (e) {
      return { error: { ok: false, code: 'parse-failed', error: redact(e instanceof Error ? e.message : String(e)), evidencePath: source } };
    }
    return { installation, parsed };
  }

  function validateProviders(providers) {
    if (!Array.isArray(providers)) return 'No providers were given.';
    const ids = new Set();
    for (const provider of providers) {
      const id = String(provider?.id ?? '');
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) return `Provider id ${JSON.stringify(id)} is not valid.`;
      if (ids.has(id)) return `Provider ${id} is listed twice.`;
      ids.add(id);
      if (!validBaseURL(provider?.baseURL)) return `Provider ${id} has an address OpenFilm will not send a key to.`;
      if (provider?.models !== undefined && (!Array.isArray(provider.models) || provider.models.some((model) => !model?.id))) return `Provider ${id} has a model without an id.`;
    }
    return null;
  }

  return {
    harness,
    profile,
    dataDir,
    overlayPath: overlay,
    profilePath: source,

    /** The effective profile as the page gets it: key sources and last4 only. */
    async read() {
      const found = await current();
      if (found.error) return found.error;
      let data = found.parsed;
      const over = overlayProfile();
      if (over) {
        const known = new Map(found.parsed.providers.map((provider) => [provider.id, provider.origin]));
        data = {
          ...found.parsed,
          providers: over.providers.map((provider) => ({ ...provider, origin: known.get(provider.id) ?? 'openfilm' })),
          defaultModel: over.defaultModel ?? found.parsed.defaultModel,
          acpModel: over.acpModel ?? found.parsed.acpModel,
        };
      }
      const sources = Object.fromEntries(data.providers.map((provider) => [provider.id, keySource(provider)]));
      return {
        ok: true,
        profile: publicProfile({ ...data, path: source }, sources),
        overlayPath: over ? overlay : null,
        /* the built-in providers this harness may apply, without any key (only apiKeyEnv names) */
        ...(catalog ? { catalog: { version: catalog.version, providers: catalogProviders(catalog, harness) } } : {}),
      };
    },

    /**
     * Write the overlay with every provider. A `sourceHash` the page read earlier that no longer matches the
     * harness is a conflict: nothing is written until the person chooses what to do. `applyCatalog` merges the
     * built-in provider first, so a first run can reach `ready` without the page building the profile itself.
     */
    async save({ providers = [], defaultModel = null, acpModel = null, sourceHash = null, applyCatalog = false, acceptOverwrite = false } = {}) {
      if (applyCatalog) {
        if (!catalog) return { ok: false, code: 'no-catalog', error: 'No provider catalog is available.' };
        const found = await current();
        if (found.error) return found.error;
        if (sourceHash != null && found.parsed.profileHash !== sourceHash) {
          return { ok: false, code: 'conflict', sourceHash: found.parsed.profileHash,
            error: 'The harness configuration changed since it was read. Read it again before saving.' };
        }
        const applied = applyCatalogToProfile({ ...found.parsed, path: source }, catalog, { acceptOverwrite });
        providers = applied.next.providers;
        defaultModel = applied.next.defaultModel;
        acpModel = applied.next.acpModel;
        sourceHash = found.parsed.profileHash;
      }
      const problem = validateProviders(providers);
      if (problem) return { ok: false, code: 'invalid-provider', error: problem };
      const chosen = providers.map((provider) => normalizeProvider(provider.id, provider, provider.origin ?? 'openfilm'));
      for (const [name, ref] of [['defaultModel', defaultModel], ['acpModel', acpModel]]) {
        if (ref && !validModelRef(chosen, ref)) return { ok: false, code: 'invalid-provider', error: `The ${name} points at a provider or model that is not there.` };
      }

      let currentHash = sourceHash ?? null;
      /* record the hash the overlay was made from; with one the page read earlier, a different hash is a conflict */
      try {
        const found = await current();
        if (found.error) {
          if (sourceHash != null) return found.error;
        } else {
          if (sourceHash != null && found.parsed.profileHash !== sourceHash) {
            return { ok: false, code: 'conflict', sourceHash: found.parsed.profileHash,
              error: 'The harness configuration changed since it was read. Read it again before saving.' };
          }
          if (currentHash == null) currentHash = found.parsed.profileHash;
        }
      } catch { /* no harness to read: the page can still write what it has */ }

      const keyed = chosen.map((provider) => (keys.get(harness, provider.id) ? { ...provider, apiKeyEnv: openfilmKeyEnv(provider) } : provider));
      const warnings = keyed.filter((provider) => keySource(provider).status === 'missing')
        .map((provider) => ({ providerId: provider.id, code: 'key-missing', apiKeyEnv: provider.apiKeyEnv ?? openfilmKeyEnv(provider) }));
      const text = buildOverlay({ providers: keyed, defaultModel, acpModel, source, sourceHash: currentHash });
      const previous = backup(overlay);
      atomicWrite(overlay, text);
      prune();
      /* a session already running still has the old overlay: the next one starts with this */
      try { onSaved({ overlayPath: overlay, providers: keyed }); } catch { /* the overlay is saved either way */ }
      return { ok: true, overlayPath: overlay, warnings, sourceHash: currentHash, backup: previous };
    },

    /**
     * Add a provider to the overlay, or change the one with that id: the effective profile is read, the provider
     * merged in, the key stored, and the whole map saved with every other provider intact. A `sourceHash` that no
     * longer matches is a conflict and writes nothing; a key just stored for it is cleared again. The probe result
     * comes back with the provider kept either way, so a wrong key can be retried or the provider removed.
     */
    async addProvider({ provider = null, apiKey = '', defaultModel = null, sourceHash = null } = {}) {
      const id = String(provider?.id ?? '').trim();
      if (!id) return { ok: false, code: 'invalid-provider', error: 'A provider id is needed.' };
      const key = typeof apiKey === 'string' ? apiKey.trim() : '';
      if (key && !/^[\x21-\x7e]+$/.test(key)) {
        return { ok: false, code: 'invalid-key', error: 'An API key is printable ASCII with no spaces. Paste the key itself, not a label or translated text.' };
      }
      const read = await this.read();
      if (!read.ok) return read;
      if (sourceHash != null && read.profile.profileHash !== sourceHash) {
        return { ok: false, code: 'conflict', sourceHash: read.profile.profileHash,
          error: 'The harness configuration changed since it was read. Read it again before saving.' };
      }
      const before = read.profile.providers.find((item) => item.id === id) ?? null;
      const models = provider?.models === undefined ? before?.models ?? []
        : (Array.isArray(provider.models) ? provider.models : [])
          .map((model) => (typeof model === 'string' ? { id: model } : model));
      const merged = normalizeProvider(id, { ...(before ?? {}), ...provider, models }, before?.origin ?? 'openfilm');
      const next = before ? read.profile.providers.map((item) => (item.id === id ? merged : item)) : [...read.profile.providers, merged];
      const wanted = defaultModel ?? read.profile.defaultModel;
      if (!validModelRef(next, wanted)) return { ok: false, code: 'invalid-provider', error: 'The model is not one of the provider\'s models.' };
      if (key) {
        const stored = await this.setKey({ providerId: id, key });
        if (!stored.ok) return stored;
      }
      const saved = await this.save({
        providers: next,
        defaultModel: wanted,
        acpModel: wanted,
        sourceHash: sourceHash ?? read.profile.profileHash,
      });
      if (!saved.ok) {
        if (key) await this.setKey({ providerId: id, key: '' });
        return saved;
      }
      return {
        ok: true,
        providerId: id,
        created: !before,
        overlayPath: saved.overlayPath,
        backup: saved.backup ?? null,
        sourceHash: saved.sourceHash,
        warnings: saved.warnings ?? [],
        probe: key ? await this.probe({ providerId: id }) : null,
      };
    },

    /**
     * Remove a provider from the overlay and forget its key. Removing the last provider deletes the overlay (with a
     * backup) rather than writing an empty one, so DSH falls back to its own configuration.
     */
    async removeProvider({ providerId = '', sourceHash = null } = {}) {
      const id = String(providerId ?? '');
      if (!id) return { ok: false, code: 'invalid-provider', error: 'A provider id is needed.' };
      const read = await this.read();
      if (!read.ok) return read;
      if (sourceHash != null && read.profile.profileHash !== sourceHash) {
        return { ok: false, code: 'conflict', sourceHash: read.profile.profileHash,
          error: 'The harness configuration changed since it was read. Read it again before saving.' };
      }
      const target = read.profile.providers.find((item) => item.id === id);
      if (!target) return { ok: false, code: 'provider-missing', error: 'That provider is not in the profile.' };
      const providers = read.profile.providers.filter((item) => item.id !== id);
      const without = (ref) => (ref && ref.provider === id ? null : ref);
      if (!providers.length) {
        if (target.origin === 'dsh' || !exists(overlay)) {
          return { ok: false, code: 'dsh-owned', error: `${target.displayName ?? id} is DSH's own provider; OpenFilm does not remove it.` };
        }
        const kept = backup(overlay);
        unlink(overlay);
        await this.setKey({ providerId: id, key: '' });
        try { onSaved({ overlayPath: overlay, providers: [] }); } catch { /* the overlay is gone either way */ }
        return { ok: true, providerId: id, overlayPath: null, backup: kept, sourceHash: read.profile.profileHash };
      }
      const saved = await this.save({
        providers,
        defaultModel: without(read.profile.defaultModel),
        acpModel: without(read.profile.acpModel),
        sourceHash: sourceHash ?? read.profile.profileHash,
      });
      if (!saved.ok) return saved;
      await this.setKey({ providerId: id, key: '' });
      return { ok: true, providerId: id, overlayPath: saved.overlayPath, backup: saved.backup ?? null, sourceHash: saved.sourceHash, warnings: saved.warnings ?? [] };
    },

    /** Store (or clear, with an empty key) one provider's key. The key never comes back out of this call.
     *  An API key is printable ASCII: a non-Latin-1 character cannot go in an HTTP header, and is refused here
     *  rather than at the first request. */
    async setKey({ providerId, key } = {}) {
      const id = String(providerId ?? '');
      if (!id) return { ok: false, code: 'invalid-provider', error: 'A provider id is needed.' };
      const value = typeof key === 'string' ? key.trim() : '';
      if (value && !/^[\x21-\x7e]+$/.test(value)) {
        return { ok: false, code: 'invalid-key', error: 'An API key is printable ASCII with no spaces. Paste the key itself, not a label or translated text.' };
      }
      return keys.set(harness, id, value);
    },

    /** One minimal request to the provider, never a generation. The result never carries the key.
     *  The provider is always one from the saved profile: the page cannot name an address or an environment
     *  variable to send a secret to. An environment key is used only for a DSH-owned provider whose `apiKeyEnv`
     *  is still the one DSH's own profile declares. */
    async probe({ providerId } = {}) {
      const read = await this.read();
      if (!read.ok) return { ok: false, code: read.code, error: read.error };
      const target = read.profile.providers.find((p) => p.id === String(providerId ?? ''));
      if (!target) return { ok: false, code: 'provider-missing', error: 'That provider is not in the profile.' };
      if (!validBaseURL(target.baseURL)) return { ok: false, code: 'invalid-provider', error: 'This address is not https or this computer.' };
      let key = keys.get(harness, target.id);
      if (!key && target.origin === 'dsh' && target.apiKeyEnv) {
        /* only the variable DSH itself names: a page cannot rename the variable in the overlay to read another */
        const base = await current();
        const original = base.parsed?.providers?.find((provider) => provider.id === target.id);
        if (original && original.apiKeyEnv === target.apiKeyEnv) key = env[target.apiKeyEnv] ?? null;
      }
      if (!key) return { ok: false, code: 'key-missing', error: `No key for ${target.displayName ?? target.apiKeyEnv ?? target.id}.` };
      if (!/^[\x21-\x7e]+$/.test(key)) {
        return { ok: false, code: 'invalid-key', error: 'The saved key has characters an HTTP header cannot carry. Set it again (printable ASCII, no spaces).' };
      }
      const format = FORMATS[target.api] ?? 'responses';
      const started = now();
      try {
        const result = await probe({ provider: target, key, format, baseURL: target.baseURL, model: target.models?.[0]?.id });
        return { ok: result?.ok !== false, latencyMs: Math.max(0, now() - started), ...(result?.models ? { models: result.models } : {}),
          ...(result?.error ? { error: redact(result.error) } : {}) };
      } catch (e) {
        return { ok: false, code: 'probe-failed', latencyMs: Math.max(0, now() - started), error: keys.redactAll(e instanceof Error ? e.message : String(e)) };
      }
    },

    /** Write the `desktop` profile's own patch file from the `acp` overlay, with a backup first. Explicit only. */
    async sync({ from = 'acp', to = 'desktop' } = {}) {
      if (from !== 'acp' || to !== 'desktop') return { ok: false, code: 'invalid-provider', error: 'Only acp → desktop is supported.' };
      const over = overlayProfile();
      if (!over) return { ok: false, code: 'no-overlay', error: 'Save the providers first.' };
      const target = join(profiles, to, 'cordis.patch.yml');
      const text = buildOverlay({ providers: over.providers, defaultModel: over.defaultModel, acpModel: over.acpModel, source: target, sourceHash: over.profileHash });
      const previous = backup(target);
      atomicWrite(target, text);
      return { ok: true, path: target, backup: previous };
    },

    /** Keep a copy of the current overlay before the person tries something. */
    async backup() {
      const path = backup(overlay, 'bak-manual');
      return path ? { ok: true, path } : { ok: false, code: 'no-overlay', error: 'There is no saved overlay yet.' };
    },

    /** What `AgentSession` starts this harness with, or null when there is nothing OpenFilm has to add. */
    async launch(id) {
      if (id !== harness) return null;
      const args = harnessLaunchArgs(harness, { overlayPath: overlay, exists });
      const over = overlayProfile();
      const launchEnv = harnessLaunchEnv(harness, { keys, providers: over?.providers ?? [] });
      if (!args.length && !Object.keys(launchEnv).length) return null;
      return { args, env: launchEnv };
    },
  };
}

/**
 * The channels the page uses, under the same trusted-sender rule as the agents' own:
 *
 *   desktop:harness:read    { harness, profile, refresh? } → { ok, profile }
 *   desktop:harness:save    { providers, defaultModel, acpModel, sourceHash } → { ok, overlayPath, warnings }
 *   desktop:harness:add-provider    { provider, apiKey, defaultModel, sourceHash } → { ok, providerId, probe }
 *   desktop:harness:remove-provider { providerId, sourceHash } → { ok, providerId }
 *   desktop:harness:probe   { providerId } → { ok, latencyMs, models?, error? }
 *   desktop:harness:key     { providerId, key } → { ok, last4 }
 *   desktop:harness:sync    { from: 'acp', to: 'desktop' } → { ok, path, backup }
 *   desktop:harness:backup  {} → { ok, path }
 *
 * @param {{ handle: Function }} ipcMain
 * @param {{ harness: ReturnType<typeof createHarnessRuntime>, trusted: (event: any) => boolean }} options
 */
export function registerHarnessIpc(ipcMain, { harness, trusted }) {
  const handle = (channel, fn) => ipcMain.handle(channel, async (event, opts) => {
    if (!trusted(event)) throw new Error('not the page');
    try {
      return await fn(opts ?? {});
    } catch (e) {
      return { ok: false, code: e?.code ?? 'failed', error: redact(e instanceof Error ? e.message : String(e)) };
    }
  });
  handle('desktop:harness:read', (opts) => harness.read(opts));
  handle('desktop:harness:save', (opts) => harness.save(opts));
  handle('desktop:harness:add-provider', (opts) => harness.addProvider(opts));
  handle('desktop:harness:remove-provider', (opts) => harness.removeProvider(opts));
  handle('desktop:harness:probe', (opts) => harness.probe(opts));
  handle('desktop:harness:key', (opts) => harness.setKey(opts));
  handle('desktop:harness:sync', (opts) => harness.sync(opts));
  handle('desktop:harness:backup', () => harness.backup());
}
