'use client';

/**
 * The first-run wizard's data as the page reads it: the scan report (a harness, its state, where a key may go), the
 * words of each state, and the draft desktop:setup:configure takes. The rules themselves live on the main process
 * (src/setup-flow.mjs), so the page and the launcher judge a draft the same way; this file only names them.
 */
import { defaultDestination, nextStep, statusOf, validateDraft } from '../../../src/setup-flow.mjs';

/** A provider a harness already has, as the report keeps it: ids and models only, never a key. */
export interface HarnessProviderSummary {
  id: string;
  displayName?: string;
  api?: string;
  models: string[];
  hasKey: boolean;
}

/** Where a provider may be written for one harness. */
export interface HarnessDestination {
  id: string;
  label: string;
  available?: boolean;
  recommended?: boolean;
}

/** One DSH profile, as the deep scan reports it: its providers and the models they serve, never a key. */
export interface DshProfileChoice {
  id: string;
  name: string;
  isCurrent?: boolean;
  source?: string;
  providers: HarnessProviderSummary[];
  defaultModel?: { provider?: string; model?: string } | null;
}

/** One model WorkBuddy keeps for itself, as the scan reports it: no key value, only whether one is stored. */
export interface WorkBuddyModelEntry {
  id: string;
  name: string;
  baseURL: string;
  models: string[];
  hasKey: boolean;
}

/** One harness in the scan report (apps/desktop/src/harness-discovery.mjs). */
export interface HarnessEntry {
  id: string;
  label: string;
  installed: boolean;
  cli?: { path: string; source?: string | null } | null;
  app?: string | null;
  running?: boolean | null;
  needsApp?: boolean;
  canStart?: boolean;
  state: string;
  config?: {
    path?: string | null;
    overlayPath?: string | null;
    providers?: HarnessProviderSummary[];
    /** Every DSH profile, not only the acp one the chat starts with (a deep scan only). */
    profiles?: DshProfileChoice[];
    defaultModel?: { provider?: string; model?: string } | null;
    present?: boolean;
    configured?: boolean;
    models?: { present?: boolean; providers?: number | string[] | null; entries?: WorkBuddyModelEntry[] };
  };
  destinations?: HarnessDestination[];
  acp?: { available: boolean; verified: boolean };
  warnings?: string[];
  problems?: string[];
  install?: string;
}

/** The report both the desktop wizard and the launcher's `--scan` read. */
export interface ScanReport {
  version: number;
  askedAt: string;
  platform: string;
  deep: boolean;
  harnesses: HarnessEntry[];
  summary: { found: number; ready: number; recommendedAgent: string | null };
}

/** What the wizard sends to desktop:setup:configure (src/provider-apply.mjs). */
export interface SetupProvider {
  id: string;
  displayName?: string;
  api: string;
  /** For `workbuddy-builtin` the address and the model come from WorkBuddy's file, read in the main process. */
  baseURL?: string;
  model?: string;
  /** For `dsh-existing`, the DSH profile the chosen provider belongs to. */
  profileId?: string;
  /** Whether the model reads pictures; only the DSH overlay stores it (`input: ['text','image']`). */
  images?: boolean;
}
export interface SetupRequest {
  harnessId: string;
  destination: string;
  provider: SetupProvider;
  /** Empty for `workbuddy-builtin`: the main process reads WorkBuddy's own stored key. */
  key: string;
}

/** What desktop:setup:configure answers: what was written, and how a test went when one ran. */
export interface ApplyResult {
  ok: boolean;
  destination?: string;
  harnessId?: string;
  providerId?: string;
  model?: string;
  modelId?: string;
  profileId?: string;
  file?: string;
  overlayPath?: string;
  backup?: string | null;
  warnings?: string[];
  probe?: { ok: boolean; latencyMs?: number; models?: string[]; error?: string };
  code?: string;
  error?: string;
}

/** The state a harness is in, as the wizard words it (wizard.state.* in i18n). */
const STATE_KEYS: Record<string, string> = {
  ready: 'ready', found: 'found', 'provider-missing': 'providerMissing', 'key-missing': 'keyMissing',
  'model-invalid': 'modelInvalid', testing: 'testing', 'needs-login': 'needsLogin', 'cli-broken': 'cliBroken',
  failed: 'failed', absent: 'absent',
};

const ERROR_KEYS: Record<string, string> = {
  'invalid-request': 'invalidRequest', 'invalid-provider': 'invalidProvider', 'invalid-key': 'invalidKey',
  unsupported: 'unsupported', conflict: 'conflict', address: 'address', 'no-model': 'model', 'no-key': 'noKey',
  'no-format': 'unsupported', 'model-gone': 'model',
};

export const stateKey = (state: string): string => `wizard.state.${STATE_KEYS[state] ?? 'unknown'}`;
export const errorKey = (code: string | undefined): string => `wizard.error.${ERROR_KEYS[code ?? ''] ?? 'failed'}`;

/** A harness that can be set up now: installed, and in a state a provider can move forward. */
export const canSetUp = (entry: HarnessEntry | null | undefined): boolean => Boolean(entry?.installed)
  && !['absent', 'cli-broken', 'failed', 'unknown'].includes(statusOf(entry));

/** Whether the harness is already ready (a provider can still be added to it, as another). */
export const isReady = (entry: HarnessEntry | null | undefined): boolean => statusOf(entry) === 'ready';

/** The destinations a draft may go to, in the report's order. */
export const destinationsOf = (entry: HarnessEntry | null | undefined): HarnessDestination[] =>
  (entry?.destinations ?? []).filter((destination) => destination && destination.available !== false);

/** Where the wizard starts for this harness: DSH's overlay, everyone else's OpenFilm key (src/setup-flow.mjs). */
export const firstDestination = (entry: HarnessEntry | null | undefined, reconfigure = false): string | null =>
  (entry ? defaultDestination(entry, { reconfigure }) : null) ?? destinationsOf(entry)[0]?.id ?? null;

/** The next step the main process would take, for a wizard that has already chosen its harness. */
export const stepFor = (entry: HarnessEntry, extra: {
  reconfigure?: boolean; startAnswered?: boolean; destination?: string | null; verifying?: boolean; saved?: boolean;
} = {}): string => nextStep({ entry, ...extra });

/** The DSH profiles that name at least one model: what the first-run wizard can apply as it is. */
export const dshChoices = (entry: HarnessEntry | null | undefined): DshProfileChoice[] =>
  (entry?.config?.profiles ?? []).filter((profile) => (profile.providers ?? []).some((provider) => (provider.models ?? []).length));

/** One DSH provider and model the wizard may apply to the overlay. */
export interface DshPick { profileId: string; providerId: string; model: string }

/** The first DSH provider/model to offer: the current profile, its default model, else the first of each. */
export function firstDshPick(entry: HarnessEntry | null | undefined): DshPick {
  const profile = dshChoices(entry).find((item) => item.isCurrent) ?? dshChoices(entry)[0];
  const providers = (profile?.providers ?? []).filter((provider) => provider.models.length);
  const provider = providers.find((item) => item.id === profile?.defaultModel?.provider) ?? providers[0];
  const wanted = profile?.defaultModel?.model ?? '';
  return {
    profileId: profile?.id ?? '',
    providerId: provider?.id ?? '',
    model: provider && provider.models.includes(wanted) ? wanted : provider?.models[0] ?? '',
  };
}

/**
 * Whether a destination needs a key typed into the wizard. WorkBuddy's own models carry theirs in WorkBuddy's file,
 * which the main process reads; every other destination stores a key the person pastes.
 */
export const destinationNeedsKey = (destination: string | null): boolean => destination !== 'workbuddy-builtin';

/** What a draft is missing, in the wizard's words: the main process's own rules (src/setup-flow.mjs). */
export function draftErrors(
  draft: { providerId?: string; api?: string; baseURL?: string; model?: string; key?: string; images?: boolean },
  { requireKey = true }: { requireKey?: boolean } = {},
): Record<string, string> {
  return validateDraft(draft, { requireKey }).errors;
}

/* WorkBuddy's file names no protocol: its entries are custom Claude-compatible gateways, so the wizard starts on
 * anthropic-messages (the credentials page still offers the other formats). */
const API_BY_HARNESS: Record<string, string> = { claude: 'anthropic-messages', codex: 'openai-responses', deepseek: 'openai-responses', workbuddy: 'anthropic-messages' };

/** The API format a harness's provider starts on. */
export const defaultApi = (harnessId: string): string => API_BY_HARNESS[harnessId] ?? 'openai-responses';

/**
 * A provider id DSH accepts, derived from the address's own name: `https://api.deepseek.com` → `deepseek`; an IP or a
 * name on this computer → `local`. Only suggested (the wizard shows it when the overlay is the destination).
 */
export function providerIdFor(baseURL: string, fallback = 'provider'): string {
  let host = '';
  try { host = new URL(baseURL).hostname; } catch { /* not yet an address */ }
  if (!host || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) return host ? 'local' : fallback;
  const parts = host.replace(/^www\./, '').split('.').filter(Boolean);
  const pick = (parts.length > 1 ? parts[parts.length - 2] : parts[0]) ?? '';
  const id = pick.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 40);
  return id || fallback;
}
