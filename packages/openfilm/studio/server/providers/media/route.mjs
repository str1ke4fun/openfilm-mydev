// @ts-check
/**
 * The pure route resolver (contract §5): expand an ordered candidate chain from CLI/project/global/legacy sources,
 * evaluate each candidate cheap checks first, and keep only usable ones in the executable plan. It reads no key values,
 * makes no request, writes nothing, and does not call the clock except through `now`.
 */
import { diagnostic, match, requirementOf, toCapabilities } from './capabilities.mjs';

/** @typedef {import('./types.mjs').MediaProvider} MediaProvider */
/** @typedef {import('./types.mjs').MediaModel} MediaModel */
/** @typedef {import('./types.mjs').MediaRequirement} MediaRequirement */
/** @typedef {import('./types.mjs').RouteEntry} RouteEntry */
/** @typedef {import('./types.mjs').RouteDiagnostic} RouteDiagnostic */
/** @typedef {import('./types.mjs').EvaluatedCandidate} EvaluatedCandidate */
/** @typedef {import('./types.mjs').Capability} Capability */

/** Which capabilities may move to another candidate on a retryable failure. */
const RETRYABLE = new Set(['asr', 'translate', 'image-search', 'video-search', 'web-search', 'cutout']);

/**
 * The default fallback policy of a capability (contract §5.6). Creation is manual because another model makes a
 * different thing; transcription, retrieval, translation and cutout are retryable because the request is the same.
 * @param {string} capability @returns {'manual' | 'retryable'}
 */
export function defaultFallbackFor(capability) {
  return RETRYABLE.has(capability) ? 'retryable' : 'manual';
}

/** The first model of a provider that serves the capability, or '' when the registry cannot say.
 * @param {{ provider?: (id: string) => MediaProvider | null } | null | undefined} registry
 * @param {string} providerId @param {string} capability */
function firstModelOf(registry, providerId, capability) {
  const provider = registry?.provider?.(providerId);
  return provider?.models?.find((model) => model.capability === capability)?.id ?? '';
}

/** The first non-empty candidate list of the given layers.
 * @param {Array<RouteEntry[] | null | undefined>} layers @returns {RouteEntry[]} */
const firstRoute = (...layers) => layers.find((route) => Array.isArray(route) && route.length > 0) ?? [];

/**
 * Whether a candidate's `when` admits this requirement (contract §3.4). It says when the candidate is the right one:
 * the request's inputs must all be listed when `inputs` is given; `seconds` must fall inside `minSeconds`/`maxSeconds`
 * when known; `privacy` and `quality` are matched when both sides name one; `maxCost: 'free'` never admits a run that
 * asks for a meter or more, and any other `maxCost` admits a free run. A field the request does not state is not a
 * reason to skip, and unknown keys are ignored.
 * @param {Record<string, unknown> | undefined} when @param {MediaRequirement} req @returns {boolean}
 */
export function whenMatches(when, req) {
  if (!when || typeof when !== 'object' || Array.isArray(when)) return true;
  if (Array.isArray(when.inputs)) {
    const allowed = new Set(when.inputs.filter((input) => typeof input === 'string'));
    if (![...req.inputs].every((input) => allowed.has(input))) return false;
  }
  if (typeof when.minSeconds === 'number' && Number.isFinite(when.minSeconds) && req.seconds != null && req.seconds < when.minSeconds) return false;
  if (typeof when.maxSeconds === 'number' && Number.isFinite(when.maxSeconds) && req.seconds != null && req.seconds > when.maxSeconds) return false;
  if (typeof when.privacy === 'string' && when.privacy !== 'either' && req.privacy && req.privacy !== 'either' && when.privacy !== req.privacy) return false;
  if (when.maxCost === 'free' && req.maxCost === 'metered') return false;
  if (typeof when.quality === 'string' && req.quality && when.quality !== req.quality) return false;
  return true;
}

/** Route entries with the same provider and model: the first stays, later duplicates are dropped.
 * @param {RouteEntry[]} entries @returns {RouteEntry[]} */
function dedupe(entries) {
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {RouteEntry[]} */
  const kept = [];
  for (const entry of entries) {
    if (!entry || typeof entry.provider !== 'string') continue;
    const model = typeof entry.model === 'string' ? entry.model : '';
    const key = `${entry.provider}\0${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push({ ...entry, model });
  }
  return kept;
}

/**
 * The candidate chain before eligibility checks (contract §5.2). A `--via` pins the first candidate and, by default,
 * is the whole chain; with an explicit `--fallback` the project/global/legacy candidates follow it, deduped.
 * `enabled: false` is kept for the plan to explain as skipped.
 * @param {string} verb
 * @param {MediaRequirement} req
 * @param {{
 *   cli?: { via?: string, model?: string, fallback?: string },
 *   project?: RouteEntry[], global?: RouteEntry[], legacy?: RouteEntry[],
 *   registry?: { provider?: (id: string) => MediaProvider | null },
 * }} [sources]
 * @returns {RouteEntry[]}
 */
export function expandCandidates(verb, req, sources = {}) {
  const cli = sources.cli ?? {};
  if (cli.via) {
    const model = cli.model ?? firstModelOf(sources.registry, cli.via, req.capability);
    const pinned = [{ provider: cli.via, model }];
    /* `manual` (and no policy at all) means this provider only; retryable/always opens the rest of the chain */
    if (!cli.fallback || cli.fallback === 'manual') return dedupe(pinned);
    return dedupe([...pinned, ...(sources.project ?? []), ...(sources.global ?? []), ...(sources.legacy ?? [])]);
  }
  return dedupe(firstRoute(sources.project, sources.global, sources.legacy));
}

/** The layer that supplied the chain, for the receipt's `source`.
 * @param {{ cli?: { via?: string }, project?: RouteEntry[], global?: RouteEntry[], legacy?: RouteEntry[] }} sources */
function sourceOf(sources) {
  if (sources.cli?.via) return 'cli';
  if (sources.project?.length) return 'project';
  if (sources.global?.length) return 'global';
  if (sources.legacy?.length) return 'legacy';
  return 'none';
}

/**
 * Whether one candidate may run, checked cheapest first (contract §5.3). Every failure is a skipped candidate with a
 * diagnostic; it is never an exception.
 * @param {RouteEntry} candidate
 * @param {MediaRequirement} req
 * @param {ReturnType<import('./registry.mjs').createRegistry>} registry
 * @param {number} now
 * @param {number} position
 * @returns {EvaluatedCandidate}
 */
export function evaluateCandidate(candidate, req, registry, now = Date.now(), position = 0) {
  /** @type {RouteDiagnostic[]} */
  const reasons = [];
  const providerId = candidate.provider;
  const modelId = candidate.model;
  /** @param {RouteDiagnostic['code']} code @param {string} detail */
  const skip = (code, detail) => {
    reasons.push(diagnostic(code, { provider: providerId, model: modelId, detail, where: 'route' }));
    return { candidate, status: /** @type {const} */ ('skipped'), reasons };
  };
  const provider = registry.provider(providerId);
  if (!provider) return skip('provider-missing', `There is no provider "${providerId}".`);
  if (provider.enabled === false || candidate.enabled === false) {
    return skip('provider-disabled', /** @type {{ invalidBaseURL?: string }} */ (provider).invalidBaseURL
      ? `The provider "${providerId}" is turned off: ${/** @type {{ invalidBaseURL?: string }} */ (provider).invalidBaseURL}`
      : `The provider "${providerId}" or this candidate is turned off.`);
  }
  const unsupported = typeof registry.unsupported === 'function'
    ? registry.unsupported(provider)
    : Boolean(registry.adapterFor && !registry.adapterFor(provider));
  if (unsupported) return skip('unsupported-api', `The provider "${providerId}" uses the "${provider.api}" api, which has no adapter.`);
  if (registry.key(provider) === null) return skip('key-missing', `The provider "${providerId}" has no key.`);
  if (typeof provider.cooldownUntil === 'number' && provider.cooldownUntil > now) {
    return skip('circuit-open', `The provider "${providerId}" is cooling down after failures.`);
  }

  const model = registry.model(provider, modelId);
  if (!model) return skip('model-missing', `The provider "${providerId}" has no model "${modelId}".`);
  if (model.status === 'unavailable') return skip('model-unavailable', `The model "${modelId}" is unavailable.`);
  if (model.status === 'unknown' && position > 0) {
    return skip('model-unknown', `The model "${modelId}" is discovered but not described, so it cannot be an automatic fallback.`);
  }
  /* an unknown privacy boundary is not a cloud or a local one: it may be chosen, never fallen back to silently */
  if (model.privacy === 'unknown' && position > 0) {
    return skip('privacy-violation', `The model "${modelId}" has an unknown privacy boundary, so it cannot be an automatic fallback; choose it explicitly.`);
  }

  const mismatches = match(model, toCapabilities(model), req);
  if (mismatches.length) return { candidate, status: 'skipped', reasons: mismatches };
  if (!whenMatches(candidate.when, req)) {
    return skip('capability-mismatch', `The candidate "${providerId}/${modelId}" is not for this run (its when does not match).`);
  }
  return { candidate, status: 'usable', reasons: [], model };
}

/** A v1 `use/model` pair as one route entry (contract §6.3); 'auto' is no choice.
 * @param {{ use?: Record<string, string>, model?: Record<string, string> }} settings
 * @param {string} verb @param {string} capability
 * @param {{ provider?: (id: string) => MediaProvider | null } | null | undefined} registry @returns {RouteEntry[]} */
function legacyRoute(settings, verb, capability, registry) {
  const use = settings.use?.[verb] ?? settings.use?.[capability];
  if (!use || use === 'auto') return [];
  const model = settings.model?.[verb] ?? settings.model?.[capability] ?? firstModelOf(registry, use, capability);
  return [{ provider: use, model }];
}

/** The project's routes, accepting the field names a project may use.
 * @param {{ projectRoutes?: Record<string, RouteEntry[]>, project?: { mediaRoutes?: Record<string, RouteEntry[]> }, mediaRoutes?: Record<string, RouteEntry[]> }} settings
 * @returns {Record<string, RouteEntry[]>} */
const projectRoutes = (settings) => settings.projectRoutes ?? settings.project?.mediaRoutes ?? settings.mediaRoutes ?? {};

/**
 * Plan a route: the requirement, the executable candidates, every skipped reason, the fallback policy and the source.
 * @param {{
 *   verb: string,
 *   args?: Record<string, unknown>,
 *   settings?: Record<string, any>,
 *   registry: ReturnType<import('./registry.mjs').createRegistry>,
 *   now?: number,
 *   cli?: { via?: string, model?: string, fallback?: string },
 * } | string} options
 * @returns {{ req: MediaRequirement, plan: import('./types.mjs').RoutePlan }}
 */
export function planRoute(options) {
  const positional = typeof options === 'string';
  const opts = /** @type {any} */ (positional
    ? { verb: options, args: arguments[1], settings: arguments[2], registry: arguments[3], now: arguments[4], cli: arguments[5] }
    : options);
  const { verb } = opts;
  const args = opts.args ?? {};
  const settings = opts.settings ?? {};
  const registry = opts.registry;
  const now = opts.now ?? Date.now();
  const cli = opts.cli ?? settings.cli ?? {};
  const req = requirementOf(verb, args);
  const capability = /** @type {Capability} */ (req.capability);

  const legacy = settings.legacyRoutes?.[capability] ?? legacyRoute(settings, verb, capability, registry);
  const sources = {
    cli,
    project: projectRoutes(settings)[capability],
    global: settings.routes?.[capability],
    legacy,
    registry,
  };
  const expanded = expandCandidates(verb, req, sources);
  const evaluated = expanded.map((candidate, index) => evaluateCandidate(candidate, req, registry, now, index));
  const usable = evaluated.filter((candidate) => candidate.status === 'usable');
  const skipped = evaluated.filter((candidate) => candidate.status !== 'usable');
  const diagnostics = evaluated.flatMap((candidate) => candidate.reasons);
  if (!expanded.length) {
    diagnostics.push(diagnostic('no-route', { detail: `There is no ${capability} route. Choose a provider and model in Settings.`, where: 'route' }));
  }

  const requested = ['manual', 'retryable', 'always'].includes(cli.fallback) ? cli.fallback
    : cli.via ? 'manual' : settings.fallback?.[capability];
  const fallback = typeof requested === 'string' && ['manual', 'retryable', 'always'].includes(requested) ? /** @type {any} */ (requested) : defaultFallbackFor(capability);

  return {
    req,
    plan: {
      capability,
      candidates: usable,
      skipped,
      fallback,
      maxAttempts: Math.min(settings.maxAttempts ?? usable.length, usable.length),
      source: sourceOf(sources),
      diagnostics,
      req,
    },
  };
}
