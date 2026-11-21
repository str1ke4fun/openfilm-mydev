/**
 * `openfilm models list|explain`: what media models exist, what each can take, and why a route would or would not use
 * it. Read-only: no request, no model call, no key value. `explain` is the same resolver `get` runs, without running it.
 */
import { readSettings } from '../studio/server/keys.mjs';
import { routeRegistry } from '../studio/server/providers/index.mjs';
import { expandCandidates, evaluateCandidate } from '../studio/server/providers/media/route.mjs';

const CAPABILITIES = ['image', 'video', 'tts', 'music', 'sfx', 'asr', 'cutout', 'image-search', 'video-search', 'translate', 'web-search'];

/** What a capability gives back, for a requirement made from the command line. */
const OUTPUT = {
  image: 'image', video: 'video', tts: 'audio', music: 'audio', sfx: 'audio', asr: 'timed-words',
  cutout: 'image', 'image-search': 'urls', 'video-search': 'urls', translate: 'text', 'web-search': 'text',
};

/** A comma-separated list, or an array (a flag said twice). */
const list = (value) => (Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [])
  .map((item) => String(item).trim()).filter(Boolean);

/**
 * `models list`: every provider and model, by capability, with where it runs and what it costs.
 * @param {{ capability?: string, json?: boolean }} opts
 */
async function listCommand(opts) {
  const settings = await readSettings();
  const registry = await routeRegistry(settings);
  const capability = opts.capability ? String(opts.capability) : null;
  if (capability && !CAPABILITIES.includes(capability)) throw new Error(`--capability is one of ${CAPABILITIES.join(', ')}`);
  const providers = registry.providers
    .map((provider) => ({
      id: provider.id,
      name: provider.name ?? provider.id,
      api: provider.api,
      builtIn: Boolean(provider.builtIn),
      key: registry.key(provider) === null ? 'missing' : 'present',
      models: (provider.models ?? [])
        .filter((model) => !capability || model.capability === capability)
        .map((model) => ({
          id: model.id || '(provider default)',
          name: model.name ?? model.id,
          capability: model.capability,
          cost: model.cost?.kind ?? 'unknown',
          privacy: model.privacy ?? 'unknown',
          status: model.status ?? 'unknown',
        })),
    }))
    .filter((provider) => provider.models.length);
  if (opts.json) return [JSON.stringify({ version: 1, providers }, null, 2)];
  const lines = [];
  for (const provider of providers) {
    lines.push(`${provider.name}  ${provider.id}  ${provider.api}  key:${provider.key}`);
    for (const model of provider.models) lines.push(`  ${model.capability.padEnd(13)} ${model.id}  ${model.cost} · ${model.privacy}`);
  }
  return [lines.length ? lines.join('\n') : `No models${capability ? ` for ${capability}` : ''} are configured. Connect a service in Studio → Settings → Services.`];
}

/**
 * `models explain <capability>`: the candidate chain the resolver would use, and every reason a candidate is skipped.
 * @param {string} capability @param {{ inputs?: unknown, seconds?: unknown, refs?: unknown, ratio?: unknown, language?: unknown,
 *   chars?: unknown, 'max-cost'?: unknown, privacy?: unknown, via?: unknown, model?: unknown, json?: boolean, project?: unknown }} opts
 */
async function explain(capability, opts) {
  if (!CAPABILITIES.includes(capability)) throw new Error(`explain takes one of ${CAPABILITIES.join(', ')}`);
  const settings = await readSettings();
  const registry = await routeRegistry(settings);
  const project = await projectRoutesFor(process.cwd());
  const inputs = list(opts.inputs);
  /** @type {import('../studio/server/providers/media/types.mjs').MediaRequirement} */
  const req = {
    capability,
    inputs: /** @type {any} */ (inputs.length ? inputs : ['text']),
    output: /** @type {any} */ (OUTPUT[capability] ?? 'text'),
    ...(opts.seconds != null && Number.isFinite(Number(opts.seconds)) ? { seconds: Number(opts.seconds) } : {}),
    ...(opts.refs != null && Number.isFinite(Number(opts.refs)) ? { refs: Number(opts.refs) } : {}),
    ...(opts.chars != null && Number.isFinite(Number(opts.chars)) ? { chars: Number(opts.chars) } : {}),
    ...(opts.ratio ? { aspectRatio: String(opts.ratio) } : {}),
    ...(opts.language ? { language: String(opts.language) } : {}),
    ...(opts['max-cost'] === 'free' || opts['max-cost'] === 'metered' ? { maxCost: opts['max-cost'] } : {}),
    ...(opts.privacy === 'local' || opts.privacy === 'cloud' || opts.privacy === 'either' ? { privacy: opts.privacy } : {}),
  };
  /* `--model` without `--via` pins it on the first provider of the project/global route, as get does */
  const pinned = typeof opts.via === 'string' && opts.via
    ? opts.via
    : typeof opts.model === 'string' && opts.model
      ? (project[capability]?.[0]?.provider ?? settings.routes?.[capability]?.[0]?.provider)
      : undefined;
  const sources = {
    cli: { ...(pinned ? { via: pinned } : {}), ...(typeof opts.model === 'string' && opts.model ? { model: opts.model } : {}) },
    project: project[capability],
    global: settings.routes?.[capability],
    legacy: settings.use?.[capability] ? [{ provider: settings.use[capability], model: settings.model?.[capability] ?? '' }] : [],
    registry,
  };
  const expanded = expandCandidates(capability, req, sources);
  const evaluated = expanded.map((candidate, index) => evaluateCandidate(candidate, req, registry, Date.now(), index));
  const plan = {
    capability,
    candidates: evaluated.filter((candidate) => candidate.status === 'usable').map(({ candidate, model }) => ({ provider: candidate.provider, model: candidate.model, name: model?.name })),
    skipped: evaluated.filter((candidate) => candidate.status !== 'usable'),
    fallback: settings.fallback?.[capability] ?? (['asr', 'translate', 'image-search', 'video-search', 'web-search', 'cutout'].includes(capability) ? 'retryable' : 'manual'),
    source: sources.cli.via ? 'cli' : sources.project?.length ? 'project' : settings.routes?.[capability]?.length ? 'global' : 'legacy',
  };
  if (!expanded.length) {
    plan.skipped = [{ candidate: null, status: 'skipped', reasons: [{ code: 'no-route', detail: `There is no ${capability} route. Choose a provider and model in Settings.` }] }];
  }
  if (opts.json) return [JSON.stringify({ version: 1, requirement: req, plan }, null, 2)];
  const lines = [`${capability} · ${plan.candidates.length} usable · fallback ${plan.fallback} · from ${plan.source}`];
  for (const candidate of plan.candidates) lines.push(`✓ ${candidate.provider}/${candidate.model}${candidate.name ? `  ${candidate.name}` : ''}`);
  for (const skipped of plan.skipped) {
    const who = skipped.candidate ? `${skipped.candidate.provider}/${skipped.candidate.model}` : '(none)';
    for (const reason of skipped.reasons) lines.push(`✗ ${who}  ${reason.code}: ${reason.detail}${reason.next ? `  → ${reason.next}` : ''}`);
  }
  return [lines.join('\n')];
}

/** The project's routes beside the current folder, when it has any; never a key. */
async function projectRoutesFor(root) {
  try {
    const [{ readFile }, { join }] = await Promise.all([import('node:fs/promises'), import('node:path')]);
    const raw = JSON.parse(await readFile(join(root, '.film', 'settings.json'), 'utf8'));
    return raw && typeof raw.mediaRoutes === 'object' && raw.mediaRoutes ? raw.mediaRoutes : {};
  } catch { return {}; }
}

/**
 * `openfilm models <list|explain> …`.
 * @param {string[]} args @param {{ json?: boolean, capability?: string, inputs?: string, seconds?: string, refs?: string,
 *   ratio?: string, language?: string, chars?: string, 'max-cost'?: string, privacy?: string, via?: string, model?: string }} opts
 * @returns {Promise<{ ok: boolean, lines: string[] }>}
 */
export async function modelsCommand(args, opts = {}) {
  const [what, capability] = args;
  try {
    if (what === 'list' || what === undefined) return { ok: true, lines: await listCommand(opts) };
    if (what !== 'explain') throw new Error('models takes `list`, or `explain <capability>`');
    if (!capability) throw new Error(`explain needs a capability: ${CAPABILITIES.join(', ')}`);
    return { ok: true, lines: await explain(capability, opts) };
  } catch (e) {
    return { ok: false, lines: [`openfilm models: ${e instanceof Error ? e.message : String(e)}`] };
  }
}

export { CAPABILITIES };
