// @ts-check
/**
 * The shapes the media provider contract is written in (docs/superpowers/specs/2026-11-20-media-provider-contract-design.zh-CN.md §4).
 *
 * These are types only: nothing here runs, and nothing here reads a file, a key or the network. A provider is flat
 * (`id + api + baseURL + apiKeyEnv + models[]`); its `api` chooses an adapter, and a route is an ordered list of
 * `{ provider, model }` candidates. The runtime resolver turns a request into a requirement, matches it against each
 * model's capabilities, and hands a plan to the executor.
 *
 * @typedef {'image' | 'video' | 'tts' | 'music' | 'sfx' | 'asr' | 'cutout' | 'image-search' | 'video-search' | 'translate' | 'web-search'} Capability
 * @typedef {Capability | 'voice' | 'web-fetch'} MediaVerb
 * @typedef {'text' | 'image' | 'video' | 'audio' | 'voice-sample' | 'mask' | 'markup' | 'url' | 'lines'} MediaInput
 * @typedef {'image' | 'video' | 'audio' | 'text' | 'timed-words' | 'urls'} MediaOutput
 *
 * @typedef {{
 *   id: string,
 *   name?: string,
 *   capability: Capability,
 *   io?: { inputs: MediaInput[], outputs: MediaOutput[] },
 *   spec?: import('../contract.mjs').ModelSpec,
 *   limits?: {
 *     minSeconds?: number,
 *     maxSeconds?: number,
 *     maxRefs?: number,
 *     maxBytes?: number,
 *     maxChars?: number,
 *     languages?: string[],
 *     voices?: number,
 *   },
 *   voices?: { id: string, name?: string, language?: string, gender?: 'm' | 'f' | 'n' }[],
 *   features?: {
 *     referenceImages?: boolean | number,
 *     referenceVideos?: boolean | number,
 *     firstFrame?: boolean | 'optional' | 'required',
 *     lastFrame?: boolean,
 *     audioInput?: boolean,
 *     audioOutput?: boolean,
 *     voiceClone?: boolean,
 *     dialogue?: boolean,
 *     timedWords?: boolean,
 *     diarization?: boolean,
 *     orientation?: string[],
 *     license?: string,
 *     safeSearch?: boolean,
 *   },
 *   cost?: { kind: 'free' | 'metered' | 'unknown', note?: string },
 *   privacy?: 'local' | 'cloud' | 'either' | 'unknown',
 *   quality?: 'draft' | 'standard' | 'premium',
 *   latency?: 'fast' | 'normal' | 'slow',
 *   source?: 'catalog' | 'discovered' | 'merged',
 *   status?: 'ready' | 'degraded' | 'unknown' | 'unavailable',
 * }} MediaModel
 *
 * @typedef {{
 *   id: string,
 *   name?: string,
 *   api: string,
 *   baseURL: string,
 *   apiKeyEnv?: string,
 *   keysUrl?: string,
 *   billingUrl?: string,
 *   pricingUrl?: string,
 *   models: MediaModel[],
 *   enabled?: boolean,
 *   origin?: 'catalog' | 'user' | 'built-in',
 *   cooldownUntil?: number,
 *   [extra: string]: unknown,
 * }} MediaProvider
 *
 * @typedef {{
 *   inputs: Set<MediaInput>,
 *   outputs: Set<MediaOutput>,
 *   maxSeconds?: number,
 *   maxRefs?: number,
 *   maxBytes?: number,
 *   maxChars?: number,
 *   languages?: Set<string>,
 *   voices?: number,
 *   firstFrame?: 'optional' | 'required',
 *   lastFrame?: boolean,
 *   features: Set<string>,
 *   ratios?: Set<string>,
 *   resolutions?: Set<string>,
 *   formats?: Set<string>,
 *   qualities?: Set<string>,
 * }} ModelCapabilities
 *
 * @typedef {{
 *   capability: Capability,
 *   inputs: MediaInput[],
 *   output: MediaOutput,
 *   seconds?: number,
 *   refs?: number,
 *   bytes?: number,
 *   chars?: number,
 *   language?: string,
 *   voices?: number,
 *   aspectRatio?: string,
 *   resolution?: string,
 *   format?: string,
 *   transparent?: boolean,
 *   mask?: boolean,
 *   markup?: boolean,
 *   needsTimedWords?: boolean,
 *   maxCost?: 'free' | 'metered',
 *   privacy?: 'local' | 'cloud' | 'either',
 *   quality?: 'draft' | 'standard' | 'premium',
 * }} MediaRequirement
 *
 * @typedef {{ provider: string, model: string, enabled?: boolean, when?: Record<string, unknown> }} RouteEntry
 * @typedef {RouteEntry[]} Route
 *
 * @typedef {{
 *   code: 'provider-missing' | 'provider-disabled' | 'unsupported-api' | 'key-missing'
 *     | 'model-missing' | 'model-unavailable' | 'model-unknown' | 'capability-mismatch'
 *     | 'cost-exceeded' | 'costUnknown' | 'privacy-violation' | 'circuit-open' | 'no-route',
 *   provider?: string,
 *   model?: string,
 *   detail: string,
 *   next?: string,
 *   where?: string,
 * }} RouteDiagnostic
 *
 * @typedef {{ candidate: RouteEntry, status: 'usable' | 'skipped' | 'invalid', reasons: RouteDiagnostic[], model?: MediaModel }} EvaluatedCandidate
 *
 * @typedef {{
 *   capability: Capability,
 *   candidates: EvaluatedCandidate[],
 *   fallback: 'manual' | 'retryable' | 'always',
 *   maxAttempts: number,
 *   source: 'cli' | 'project' | 'global' | 'legacy' | 'none',
 *   diagnostics: RouteDiagnostic[],
 *   skipped?: EvaluatedCandidate[],
 *   needsConfirmation?: boolean,
 *   privacy?: 'local' | 'cloud' | 'either',
 *   req?: MediaRequirement,
 * }} RoutePlan
 *
 * @typedef {{
 *   id: string,
 *   provider: string,
 *   model: string,
 *   startedAt: number,
 *   endedAt?: number,
 *   status: 'ok' | 'failed' | 'skipped',
 *   code?: string,
 *   message?: string,
 *   retryable?: boolean,
 *   accepted?: boolean,
 *   fallbackFrom?: number,
 * }} Attempt
 *
 * @typedef {{
 *   api: string,
 *   capabilities: Capability[],
 *   run: (provider: MediaProvider, verb: MediaVerb, args: Record<string, unknown>, ctx: import('../contract.mjs').RunContext & {
 *     provider?: MediaProvider,
 *     route?: { capability: Capability, candidateIndex: number, candidateCount: number },
 *     attempt?: { id: string, startedAt: number },
 *     idempotencyKey?: string,
 *     fetch?: typeof fetch,
 *   }) => Promise<import('../contract.mjs').RunResult>,
 *   refresh?: (provider: MediaProvider, ctx?: Record<string, unknown>) => Promise<MediaModel[]>,
 *   probe?: (provider: MediaProvider, ctx?: Record<string, unknown>) => Promise<{ status: string, checkedAt?: number, latencyMs?: number, source?: string, detail?: string }>,
 * }} MediaAdapter
 *
 * @typedef {import('../contract.mjs').Provider & {
 *   mediaProvider: MediaProvider,
 *   adapter: MediaAdapter,
 *   degraded?: boolean,
 *   modelFor: (capability: Capability, requested?: string) => MediaModel | null,
 *   probe?: (options?: Record<string, unknown>) => Promise<{ status: string, checkedAt?: number, latencyMs?: number, source?: string, detail?: string }>,
 * }} RuntimeProvider
 */

export {};
