/**
 * The scan behind both first-run entries: which harnesses this computer has, what state each is in, and where a
 * provider key could go. One report shape for the desktop wizard and the branch launcher's `--scan`; the launcher
 * reads it as JSON and never sees a key.
 *
 * A harness entry names providers by id and models by id only. `hasKey` is a yes or no; `last4`, any key, address
 * header or environment value never enters the report. `--deep` (the default in the app) also reads DSH's
 * configuration; a shallow scan only says the program is there.
 *
 * Reads no Electron module. DSH's own reader is injected, so `node --test` needs no DSH.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { aggregateState } from './harness-profile.mjs';

/** The report's contract: bump only when a consumer has to change with it. */
export const SCAN_VERSION = 1;

/** The harnesses a scan looks for, in the order the wizard lists them. */
export const HARNESS_IDS = Object.freeze(['deepseek', 'claude', 'codex', 'workbuddy', 'qoder']);

const LABELS = Object.freeze({
  deepseek: 'DeepSeek Harness',
  claude: 'Claude Code',
  codex: 'Codex',
  workbuddy: 'WorkBuddy',
  qoder: 'Qoder',
});

/** Whether a provider has a key, from the profile's own `keyStatus` (a status, never the value). */
function hasKeyOf(provider) {
  const raw = provider?.keyStatus;
  const status = typeof raw === 'string' ? raw : raw?.status;
  return Boolean(status) && status !== 'missing';
}

/** The provider list as the report keeps it: ids, model ids and a yes/no. */
function providersOf(profile) {
  return (profile?.providers ?? []).map((provider) => ({
    id: String(provider.id),
    ...(provider.displayName ? { displayName: String(provider.displayName) } : {}),
    ...(provider.api ? { api: String(provider.api) } : {}),
    models: (provider.models ?? []).map((model) => String(model.id)),
    hasKey: hasKeyOf(provider),
  }));
}

/**
 * Every DSH profile as the report keeps it: profile and provider names, model ids and a yes/no for a key. The
 * `last4` and model definitions the model platform keeps are dropped here, so the report cannot carry a key suffix.
 */
function profilesOf(profiles) {
  return (profiles ?? []).map((profile) => ({
    id: String(profile.id),
    name: String(profile.name ?? profile.id),
    isCurrent: Boolean(profile.isCurrent),
    source: String(profile.source ?? 'dsh'),
    providers: (profile.providers ?? []).map((provider) => ({
      id: String(provider.id),
      ...(provider.name || provider.displayName ? { displayName: String(provider.name ?? provider.displayName) } : {}),
      ...(provider.api ? { api: String(provider.api) } : {}),
      models: (provider.models ?? []).map((model) => String(model?.id ?? model)),
      hasKey: hasKeyOf(provider),
    })),
    ...(profile.defaultModel ? { defaultModel: profile.defaultModel } : {}),
  }));
}

/**
 * The destinations a harness may send a provider to, in order. WorkBuddy's own file is never written; when it holds
 * models, its entries are offered for copying into OpenFilm's own key store.
 */
function destinationsOf(id, models = null) {
  if (id === 'deepseek') {
    return [
      { id: 'openfilm-overlay', label: 'OpenFilm overlay for DSH', available: true },
      { id: 'openfilm-byok', label: "OpenFilm's own key (BYOK)", available: true },
    ];
  }
  if (id === 'claude' || id === 'codex') {
    return [
      { id: 'openfilm-byok', label: "OpenFilm's own key (BYOK)", available: true },
      { id: 'model-platform', label: `${LABELS[id]}'s own configuration`, available: true },
    ];
  }
  if (id === 'workbuddy' && Array.isArray(models?.entries) && models.entries.length) {
    return [
      { id: 'workbuddy-builtin', label: "WorkBuddy's own models (copied to OpenFilm)", available: true },
      { id: 'openfilm-byok', label: "OpenFilm's own key (BYOK)", available: true },
    ];
  }
  /* Qoder's own file is not written: only OpenFilm's own key */
  return [{ id: 'openfilm-byok', label: "OpenFilm's own key (BYOK)", available: true }];
}

/** An agent OpenFilm starts itself is available; one whose CLI cannot be started alone is not. */
function acpOf(id) {
  if (id === 'workbuddy' || id === 'qoder') return { available: false, verified: false };
  return { available: true, verified: true };
}

/** The warnings a harness carries into the report. */
function warningsOf(id) {
  if (id === 'qoder') return ['Qoder ACP support is unverified on this computer; OpenFilm can use its own key (BYOK).'];
  if (id === 'workbuddy') return ['WorkBuddy\'s bundled CLI needs the WorkBuddy app\'s own sign-in; OpenFilm can copy one of WorkBuddy\'s own models, or use its own key (BYOK).'];
  return [];
}

/**
 * The discovery over this computer. Every dependency is injected: the agents' installer lookup, DSH's reader, the
 * bundled-agent finders, the file system and the clock.
 */
export function createDiscovery({
  home = homedir(), platform = process.platform, now = () => new Date(),
  detect = () => ({ installed: false, cli: null }), harness = null, dshProfiles = null,
  workbuddy = () => ({ installed: false }), qoder = () => ({ installed: false }),
  exists = existsSync, findQoder = null, findWorkBuddy = null, windowsApps = undefined,
} = {}) {
  const harnessEntry = async (deep) => {
    const found = detect('deepseek') ?? { installed: false, cli: null };
    const installed = Boolean(found.installed);
    const base = {
      id: 'deepseek',
      label: LABELS.deepseek,
      installed,
      cli: found.cli ? { path: found.cli.path ?? String(found.cli), source: found.source ?? null } : null,
      running: null,
      needsApp: false,
      canStart: false,
      state: installed ? 'found' : 'absent',
      config: { path: found.cli?.path ?? null, providers: [], profiles: [] },
      destinations: destinationsOf('deepseek'),
      acp: acpOf('deepseek'),
      warnings: warningsOf('deepseek'),
      problems: [],
    };
    if (!installed || !deep || !harness) return base;
    let read;
    try { read = await harness.read(); } catch (error) {
      return { ...base, state: 'cli-broken', problems: [String(error?.message ?? error)] };
    }
    if (!read?.ok) {
      if (read?.code === 'no-harness') return { ...base, state: 'absent', installed: false };
      return { ...base, state: 'cli-broken', problems: [String(read?.error ?? read?.code ?? 'The harness could not be read.')] };
    }
    const profile = read.profile ?? {};
    const providers = providersOf(profile);
    let profiles = [];
    if (typeof dshProfiles === 'function') {
      try { profiles = profilesOf(dshProfiles()); } catch { profiles = []; }
    }
    const state = aggregateState({
      found: true,
      providers: profile.providers ?? [],
      keySources: Object.fromEntries(providers.map((provider) => [provider.id, provider.hasKey ? 'present' : 'missing'])),
      defaultModel: profile.defaultModel ?? null,
    });
    return {
      ...base,
      state,
      config: {
        path: profile.path ?? null,
        overlayPath: read.overlayPath ?? null,
        providers,
        profiles,
        defaultModel: profile.defaultModel ?? null,
        ...(profile.acpModel ? { acpModel: profile.acpModel } : {}),
      },
    };
  };

  const codingEntry = (id) => {
    const found = detect(id) ?? { installed: false, cli: null };
    const installed = Boolean(found.installed);
    const settings = id === 'claude' ? join(home, '.claude', 'settings.json') : join(home, '.codex', 'config.toml');
    return {
      id,
      label: LABELS[id],
      installed,
      cli: found.cli ? { path: found.cli.path ?? String(found.cli), source: found.source ?? null } : null,
      running: null,
      needsApp: false,
      canStart: false,
      state: installed ? 'found' : 'absent',
      config: { path: settings, present: exists(settings) },
      destinations: destinationsOf(id),
      acp: acpOf(id),
      warnings: warningsOf(id),
      problems: [],
    };
  };

  const workbuddyEntry = () => {
    const found = workbuddy() ?? { installed: false };
    const installed = Boolean(found.installed);
    const models = {
      ...(found.models ?? { present: false, providers: null }),
      entries: Array.isArray(found.models?.entries) ? found.models.entries : [],
    };
    return {
      id: 'workbuddy',
      label: LABELS.workbuddy,
      installed,
      app: found.app ?? null,
      cli: found.cli ? { path: found.cli, source: 'bundled' } : null,
      running: null,
      needsApp: false,
      canStart: false,
      state: installed ? 'found' : 'absent',
      config: { path: found.configDir ? `${found.configDir}${platform === 'win32' ? '\\' : '/'}models.json` : null, models },
      destinations: destinationsOf('workbuddy', models),
      acp: acpOf('workbuddy'),
      warnings: warningsOf('workbuddy'),
      problems: [],
    };
  };

  const qoderEntry = () => {
    const found = qoder() ?? { installed: false };
    const installed = Boolean(found.installed);
    return {
      id: 'qoder',
      label: LABELS.qoder,
      installed,
      cli: found.cli ? { path: found.cli, source: 'path' } : null,
      running: null,
      needsApp: false,
      canStart: false,
      state: installed ? 'found' : 'absent',
      config: { path: found.configDir ?? null, configured: Boolean(found.configured) },
      destinations: destinationsOf('qoder'),
      acp: acpOf('qoder'),
      warnings: warningsOf('qoder'),
      problems: [],
      ...(installed ? {} : { install: found.install ?? 'https://qoder.com/' }),
    };
  };

  return {
    /** The report: every harness, installed or not. `deep` also reads DSH's configuration. */
    async scan({ deep = false } = {}) {
      const harnesses = [
        await harnessEntry(deep),
        codingEntry('claude'),
        codingEntry('codex'),
        workbuddyEntry(),
        qoderEntry(),
      ];
      const installed = harnesses.filter((entry) => entry.installed);
      const ready = harnesses.filter((entry) => entry.state === 'ready');
      const recommended = ready[0] ?? installed.find((entry) => ['deepseek', 'claude', 'codex'].includes(entry.id)) ?? null;
      return {
        version: SCAN_VERSION,
        askedAt: now().toISOString(),
        platform,
        deep: Boolean(deep),
        harnesses,
        summary: { found: installed.length, ready: ready.length, recommendedAgent: recommended?.id ?? null },
      };
    },
  };
}
