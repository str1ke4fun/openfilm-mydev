/**
 * The first-run wizard's own rules, as pure data: which step comes next, which provider destination a harness starts
 * with, what a draft must say before it is saved, and when the wizard opens by itself. The scan's facts come from
 * harness-discovery.mjs; the writes happen in provider-apply.mjs. Reads no Electron module.
 *
 * Steps: scan → choose → start → destination → credentials → verify → done. `start` exists only for an application
 * that has to be running (DSH, WorkBuddy) and is never entered without the person's answer.
 */
import { validBaseURL } from './base-url.mjs';

export const STEP_ORDER = Object.freeze(['scan', 'choose', 'start', 'destination', 'credentials', 'verify', 'done']);

/** How long a dismissed wizard stays closed before it may open by itself again. */
export const DISMISS_DAYS = 7;

/** The API formats a provider may be set up on, as DSH names them. */
export const PROVIDER_APIS = Object.freeze(['openai-responses', 'openai-completions', 'anthropic-messages']);
export const DEFAULT_API = 'openai-responses';

/** The scan's state for one harness, unchanged; `unknown` when there is no entry. */
export function statusOf(entry) {
  return entry?.state ?? 'unknown';
}

/**
 * Where a provider for this harness should go first. A ready harness needs nowhere unless the person is adding one;
 * a missing or broken one cannot be configured. DSH prefers the OpenFilm overlay; every other harness prefers OpenFilm's
 * own key (BYOK), the destination that never edits the harness's files.
 */
export function defaultDestination(entry, { reconfigure = false } = {}) {
  if (!entry || entry.installed === false) return null;
  const status = statusOf(entry);
  if (status === 'ready' && !reconfigure) return null;
  if (['absent', 'cli-broken', 'failed', 'unknown'].includes(status)) return null;
  const available = (entry.destinations ?? []).filter((destination) => destination && destination.available !== false);
  const find = (id) => available.find((destination) => destination.id === id)?.id ?? null;
  if (entry.id === 'deepseek') return find('openfilm-overlay') ?? find('openfilm-byok');
  if (entry.id === 'workbuddy') return find('workbuddy-builtin') ?? find('openfilm-byok');
  return find('openfilm-byok') ?? available.find((destination) => destination.recommended)?.id ?? available[0]?.id ?? null;
}

/**
 * The next step for the wizard's current state. `state`: `{ entry, startAnswered, reconfigure, destination, verifying,
 * saved }`. A ready harness with nothing to add is done; a link-only destination (`keep`, `open-harness`,
 * `open-settings`) ends there too.
 */
export function nextStep(state = {}) {
  const { entry, startAnswered = false, reconfigure = false, destination = null, verifying = false, saved = false } = state;
  if (!entry || entry.installed === false) return 'choose';
  if (entry.needsApp === true && entry.running === false && !startAnswered) return 'start';
  const status = statusOf(entry);
  if (status === 'ready' && !reconfigure) return 'done';
  if (['absent', 'cli-broken', 'failed', 'unknown'].includes(status)) return 'choose';
  if (!destination) return 'destination';
  if (destination === 'keep' || destination === 'open-harness' || destination === 'open-settings') return 'done';
  if (saved) return 'done';
  if (verifying) return 'verify';
  return 'credentials';
}

/**
 * Whether a draft may be sent: an id DSH accepts, one of its API formats, an address a key may go to, a model, and —
 * when the destination stores one — a printable-ASCII key with no spaces.
 * @param {{ providerId?: string, api?: string, baseURL?: string, model?: string, key?: string, images?: boolean }} draft
 * @param {{ requireKey?: boolean }} [options]
 * @returns {{ ok: boolean, errors: Record<string, string> }}
 */
export function validateDraft(draft = {}, { requireKey = true } = {}) {
  const errors = {};
  const id = String(draft.providerId ?? '').trim();
  if (id && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) errors.providerId = 'Use letters, digits, dots, dashes or underscores, starting with a letter or digit.';
  const api = String(draft.api ?? DEFAULT_API);
  if (!PROVIDER_APIS.includes(api)) errors.api = 'Choose one of the three API formats.';
  if (!validBaseURL(String(draft.baseURL ?? '').trim())) errors.baseURL = 'The address must be https://, or http:// for this computer only.';
  if (!String(draft.model ?? '').trim()) errors.model = 'Name the model the provider answers with.';
  if (draft.images !== undefined && typeof draft.images !== 'boolean') errors.images = 'State whether the model reads pictures.';
  if (requireKey && !/^[\x21-\x7e]+$/.test(String(draft.key ?? '').trim())) errors.key = 'Paste the key itself: printable ASCII with no spaces.';
  return { ok: Object.keys(errors).length === 0, errors };
}

/**
 * Whether the wizard should open by itself on this blank chat: once, until the person finishes or dismisses it, and
 * again only after a week.
 * @param {{ onboardedAt?: string | null, wizardDismissedAt?: string | null }} readiness
 */
export function shouldAutoOpen(readiness = {}, now = Date.now()) {
  if (readiness?.onboardedAt) return false;
  const dismissed = Date.parse(readiness?.wizardDismissedAt ?? '');
  return !(Number.isFinite(dismissed) && now - dismissed < DISMISS_DAYS * 86_400_000);
}
