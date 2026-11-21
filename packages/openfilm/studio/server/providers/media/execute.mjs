// @ts-check
/**
 * The route executor (contract §5.5/§5.7): try usable candidates in order, record one Attempt per call, and enforce
 * the accepted guard. Once a provider said it took the job, no other candidate is tried: the only safe action is to
 * resume that job. Everything before the first request is either a planned candidate or a skipped diagnostic.
 */
import { createHash, randomUUID } from 'node:crypto';
import { MediaError, NON_FALLBACK_CODES, exhausted, normalizeMediaError, noRoute, recoverable, redact } from './errors.mjs';

/** @typedef {import('./types.mjs').RoutePlan} RoutePlan */
/** @typedef {import('./types.mjs').Attempt} Attempt */
/** @typedef {import('./types.mjs').RouteEntry} RouteEntry */

/**
 * Whether another candidate may be tried after `err` (contract §5.5). Manual never; retryable only for a retryable
 * error; always for anything that is not the request's/account's fault. An accepted job or a local privacy boundary
 * stops the chain even when the policy would otherwise allow it.
 * @param {RoutePlan & { req?: import('./types.mjs').MediaRequirement }} plan
 * @param {{ code?: string, retryable?: boolean, accepted?: boolean }} err
 * @param {number} index
 */
export function canFallback(plan, err, index) {
  if (index + 1 >= (plan?.candidates?.length ?? 0)) return false;
  if (err?.accepted === true || err?.code === 'job-in-flight') return false;
  if (plan.fallback === 'manual') return false;
  if (plan.fallback === 'always') return !NON_FALLBACK_CODES.has(String(err?.code));
  if (err?.retryable !== true) return false;

  /* privacy: local never crosses to a cloud candidate, however retryable the error is */
  const privacy = plan.req?.privacy ?? plan.privacy;
  if (privacy === 'local') {
    const next = plan.candidates[index + 1];
    if (!next?.model || next.model.privacy !== 'local') return false;
  }
  return true;
}

/** A stable representation of flags, so the same request hashes the same whatever the key order.
 * @param {unknown} value @returns {unknown} */
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    const object = /** @type {Record<string, unknown>} */ (value);
    return Object.fromEntries(Object.keys(object).sort().map((key) => [key, stable(object[key])]));
  }
  return value;
}

/**
 * The idempotency key of one candidate: capability, provider, model and normalized flags. Falling back to another
 * candidate produces a different key, because that is a different request.
 * @param {import('./types.mjs').MediaRequirement} req
 * @param {RouteEntry} candidate
 * @param {Record<string, unknown>} args
 */
export function idempotencyKey(req, candidate, args) {
  const payload = { capability: req.capability, provider: candidate.provider, model: candidate.model, args: stable(args ?? {}) };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * Run a planned route, one attempt per candidate, with the accepted guard.
 * @param {{
 *   verb: string,
 *   args?: Record<string, unknown>,
 *   plan: RoutePlan | { req: import('./types.mjs').MediaRequirement, plan: RoutePlan },
 *   registry?: any,
 *   ctx?: Record<string, any>,
 *   approve?: (spend: Record<string, unknown>) => Promise<boolean> | boolean,
 *   run?: (call: {
 *     verb: string, args: Record<string, unknown>, candidate: RouteEntry,
 *     model: import('./types.mjs').MediaModel | undefined, provider?: any, index: number, ctx: Record<string, any>,
 *   }) => Promise<any>,
 * }} options
 * @returns {Promise<{ result: any, provider: string, model: string, attempts: Attempt[], fallbackUsed: boolean }>}
 */
export async function runRoute(options) {
  const { verb } = options;
  const args = options.args ?? {};
  const routePlan = /** @type {RoutePlan} */ (/** @type {{ plan?: RoutePlan }} */ (options.plan)?.plan ?? options.plan);
  const registry = options.registry;
  const baseCtx = options.ctx ?? {};
  const candidates = routePlan?.candidates ?? [];
  if (!routePlan || candidates.length === 0) throw noRoute(routePlan?.capability ?? 'media', routePlan?.diagnostics ?? []);

  const maxAttempts = Math.max(0, Math.min(routePlan.maxAttempts ?? candidates.length, candidates.length));
  /** @type {Attempt[]} */
  const attempts = [];

  for (let i = 0; i < maxAttempts; i++) {
    const { candidate, model } = candidates[i];
    const startedAt = Date.now();
    /** @type {Attempt} */
    const attempt = {
      id: randomUUID(),
      provider: candidate.provider,
      model: candidate.model,
      startedAt,
      status: 'failed',
      ...(i > 0 ? { fallbackFrom: 0 } : {}),
    };

    /* a paid candidate the person has not approved yet is not sent */
    if (routePlan.needsConfirmation === true && typeof options.approve === 'function' && !baseCtx.yes) {
      const approved = await options.approve({ provider: candidate.provider, model: candidate.model, candidateIndex: i, ...(model?.privacy ? { privacy: model.privacy } : {}) });
      if (!approved) {
        attempt.status = 'skipped';
        attempt.code = 'confirmation-required';
        attempt.endedAt = Date.now();
        attempts.push(attempt);
        throw new MediaError('confirmation-required', 'The paid run was not approved.', { retryable: false, attempts, candidate, attempt });
      }
    }

    const provider = registry?.provider?.(candidate.provider) ?? undefined;
    const ctx = {
      ...baseCtx,
      ...(provider ? { provider } : {}),
      route: { capability: routePlan.capability, candidateIndex: i, candidateCount: maxAttempts },
      attempt: { id: attempt.id, startedAt },
      idempotencyKey: idempotencyKey(routePlan.req ?? { capability: routePlan.capability, inputs: [], output: 'text' }, candidate, args),
      checkpoint: async (/** @type {unknown} */ job) => {
        attempt.accepted = true;
        return baseCtx.checkpoint?.(job);
      },
    };

    try {
      const result = options.run
        ? await options.run({ verb, args, candidate, model, provider, index: i, ctx })
        : await registry.runtime(candidate.provider).run(verb, args, ctx);
      if (result && /** @type {{ code?: string }} */ (result).code === 'unsupported') {
        throw new MediaError('unsupported-api', `The ${candidate.provider} adapter has no local command for ${verb}.`, { retryable: false });
      }
      attempt.status = 'ok';
      attempt.endedAt = Date.now();
      attempts.push(attempt);
      return { result, provider: candidate.provider, model: candidate.model, attempts, fallbackUsed: i > 0 };
    } catch (error) {
      const err = normalizeMediaError(error);
      attempt.status = 'failed';
      attempt.code = err.code;
      attempt.message = redact(err.message);
      attempt.retryable = err.retryable;
      attempt.accepted = attempt.accepted || err.accepted === true;
      attempt.endedAt = Date.now();
      attempts.push(attempt);

      /* accepted (or a task the service says is in flight): never submit to another provider */
      if (attempt.accepted || err.code === 'job-in-flight') throw recoverable(candidate, attempt, err);
      if (!canFallback(routePlan, err, i)) throw exhausted(candidate, attempts, routePlan);
    }
  }

  throw exhausted(null, attempts, routePlan);
}
