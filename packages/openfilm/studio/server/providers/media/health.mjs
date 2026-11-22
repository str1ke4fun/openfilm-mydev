// @ts-check
/**
 * Provider health and the circuit breaker (contract §7): a probe result plus the configured key, models and capability
 * become one of the states Settings shows. `probe` is never a paid generation, and a probe that cannot check says
 * `unknown` rather than pretending `ready`.
 */

/** What to do next, in the Settings card. */
const NEXT = {
  'not-configured': 'Connect a service or use a catalog preset.',
  'unsupported-api': 'Choose a provider with a supported api, or add an adapter.',
  'key-missing': 'Add the key named by apiKeyEnv.',
  'invalid-key': 'Enter a new key, or open the key page.',
  unreachable: 'Check the base URL, network or proxy.',
  'no-models': 'Sync the models, or declare them in the catalog.',
  'capability-missing': 'Choose a model that serves this capability, or change the route.',
  degraded: 'Retry the probe; the last model list is still shown.',
  ready: 'Choose a route.',
};

/**
 * The state of one provider for one capability.
 * @param {import('./types.mjs').MediaProvider | undefined | null} provider
 * @param {{
 *   key?: string | null,
 *   capability?: import('./types.mjs').Capability,
 *   probe?: { status?: string, checkedAt?: number, latencyMs?: number, source?: string, detail?: string },
 *   unsupported?: boolean,
 *   degraded?: boolean,
 * }} [options]
 */
export function healthOf(provider, options = {}) {
  const { key, capability, probe, unsupported, degraded } = options;
  /** @param {string} state @param {Record<string, unknown>} [extra] */
  const answer = (state, extra = {}) => ({
    state,
    next: NEXT[state],
    where: 'Settings → Services',
    ...(probe?.checkedAt !== undefined ? { checkedAt: probe.checkedAt } : {}),
    ...(probe?.latencyMs !== undefined ? { latencyMs: probe.latencyMs } : {}),
    ...(probe?.source ? { source: probe.source } : {}),
    ...(probe?.detail ? { detail: probe.detail } : {}),
    ...extra,
  });

  if (!provider) return answer('not-configured');
  if (unsupported) return answer('unsupported-api');
  if (key === null) return answer('key-missing');
  if (probe?.status === 'invalid-key') return answer('invalid-key');
  if (probe?.status === 'unreachable') return answer('unreachable');

  const models = Array.isArray(provider.models) ? provider.models : [];
  if (models.length === 0) return answer('no-models');
  if (capability && !models.some((model) => model.capability === capability)) {
    return answer('capability-missing', { capability });
  }
  if (degraded || probe?.status === 'degraded') return answer('degraded');
  return answer('ready');
}

/** Whether the provider's circuit is open at `now` (it is skipped by automatic fallback meanwhile). */
export const circuitOpen = (provider, now = Date.now()) => typeof provider?.cooldownUntil === 'number' && provider.cooldownUntil > now;

/**
 * Record one failed attempt: after `threshold` in a row the circuit opens for `cooldownMs`. A person choosing the
 * provider by hand may still try it.
 * @param {any} provider @param {number} [now] @param {{ threshold?: number, cooldownMs?: number }} [options]
 */
export function recordFailure(provider, now = Date.now(), { threshold = 3, cooldownMs = 60_000 } = {}) {
  if (!provider) return 0;
  provider.failures = (Number(provider.failures) || 0) + 1;
  if (provider.failures >= threshold) provider.cooldownUntil = now + cooldownMs;
  return provider.failures;
}

/** A success closes the circuit and forgets the failure count. */
export function recordSuccess(provider) {
  if (!provider) return;
  provider.failures = 0;
  delete provider.cooldownUntil;
}

/**
 * Probe through the registry without throwing: an unsupported api, missing provider or failed probe becomes a health
 * state for the card.
 * @param {any} registry @param {string} id @param {Record<string, unknown>} [options]
 */
export async function probeProvider(registry, id, options = {}) {
  let runtime;
  try {
    runtime = registry.runtime(id);
  } catch (e) {
    const code = /** @type {{ code?: string }} */ (e)?.code;
    return { status: code === 'unsupported-api' ? 'unsupported-api' : 'unreachable', checkedAt: Date.now(), detail: e instanceof Error ? e.message : String(e) };
  }
  if (!runtime) return { status: 'not-configured', checkedAt: Date.now() };
  try {
    return await runtime.probe(options);
  } catch (e) {
    return { status: 'unreachable', checkedAt: Date.now(), detail: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Ask the adapter for its models now. Never throws; on failure the previous list is reported with `degraded: true`.
 * @param {any} registry @param {string} id @param {Record<string, unknown>} [options]
 */
export async function refreshProvider(registry, id, options = {}) {
  let runtime;
  try {
    runtime = registry.runtime(id);
  } catch {
    return { models: null, degraded: true };
  }
  if (!runtime) return { models: null, degraded: false };
  try {
    await runtime.refresh?.(options);
  } catch {
    /* the runtime itself keeps the old list and sets degraded */
  }
  return { models: runtime.models ?? null, degraded: Boolean(runtime.degraded) };
}
