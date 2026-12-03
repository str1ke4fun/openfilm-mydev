// The four interfaces, as documentation-only typedefs. Implementations live in
// providers/, evaluator/ and store/ and are replaceable by a host.
//
// Hard rules for capability code:
//   1. never read files, clocks or global paths directly;
//   2. never import a host package;
//   3. accept only plain data (frames, PCM, trees) through the context.

/**
 * @typedef {{
 *   t: number,
 *   w: number,
 *   h: number,
 *   rgb: Uint8Array | Uint8ClampedArray
 * }} Frame
 */

/**
 * @typedef {{
 *   frames(src: import('../schema/source.mjs').SourceRef, opts?: {
 *     start?: number, end?: number, stride?: number, max?: number,
 *     width?: number, height?: number, fps?: number
 *   }): AsyncIterable<Frame>,
 *   scenes?(src: import('../schema/source.mjs').SourceRef, opts?: { threshold?: number }): Promise<number[]>,
 *   faces?(src: import('../schema/source.mjs').SourceRef, opts?: {
 *     start?: number, end?: number, max?: number
 *   }): Promise<{ t?: number, box: [number, number, number, number] }[]>,
 *   ocr?(src: import('../schema/source.mjs').SourceRef, opts?: {
 *     start?: number, end?: number, fps?: number, max?: number,
 *     width?: number, height?: number
 *   }): Promise<{ t: number, text: string, bbox: [number, number, number, number], confidence: number }[]>
 * }} FrameProvider
 */

/**
 * @typedef {{
 *   pcm(src: import('../schema/source.mjs').SourceRef, opts?: {
 *     sr?: number, ch?: number, start?: number, end?: number
 *   }): Promise<Float32Array[]>,
 *   probe(src: import('../schema/source.mjs').SourceRef): Promise<import('../schema/source.mjs').Tech>,
 *   loudness?(src: import('../schema/source.mjs').SourceRef, opts?: {
 *     start?: number, end?: number
 *   }): Promise<{ integratedLufs: number, truePeakDbfs?: number, lra?: number }>,
 *   loudnessRange?(src: import('../schema/source.mjs').SourceRef, opts: {
 *     start: number, end: number
 *   }): Promise<{ integratedLufs: number, truePeakDbfs?: number, lra?: number }>,
 *   vad?(src: import('../schema/source.mjs').SourceRef, opts?: {
 *     sr?: number
 *   }): Promise<{ t0: number, t1: number, probability: number }[]>,
 *   transcribe?(src: import('../schema/source.mjs').SourceRef, opts?: {
 *     language?: string
 *   }): Promise<{
 *     text: string, t0: number, t1: number,
 *     words?: { t0: number, t1: number, text: string, confidence?: number }[]
 *   }[]>,
 *   stems?(src: import('../schema/source.mjs').SourceRef, opts?: {
 *     model?: string, sr?: number
 *   }): Promise<{ sr: number, stems: Record<string, Float32Array[]> }>,
 *   diarize?(src: import('../schema/source.mjs').SourceRef, opts?: {
 *     maxSpeakers?: number
 *   }): Promise<{ t0: number, t1: number, speaker: string }[]>
 * }} AudioProvider
 *
 * `stems` returns one channel list per stem (`vocals`, `drums`, `bass`, ...)
 * at the reported sample rate; `diarize` returns time ranges with a host-owned
 * speaker label. Neither is a built-in capability: a host provides the model,
 * and a capability that needs it must report `unsupported` when it is absent.
 */

/** @typedef {{ probe(src: import('../schema/source.mjs').SourceRef): Promise<import('../schema/source.mjs').Tech> }} MediaProbe */

/** @typedef {{ frame?: FrameProvider, audio?: AudioProvider, probe?: MediaProbe }} Providers */

/**
 * @typedef {{
 *   apply(tree: import('../schema/look.mjs').LookTree, rgb: ArrayLike<number>, out?: Uint8Array | number[]): Uint8Array | number[]
 *   annotate(tree: import('../schema/look.mjs').LookTree): Record<string, unknown>
 *   compile(tree: import('../schema/look.mjs').LookTree, target: string): Promise<{ bytes: Uint8Array, format: string }>
 * }} Evaluator
 */

/**
 * @typedef {{
 *   get(key: string): Promise<import('../schema/evidence.mjs').EvidenceSet | null>,
 *   put(key: string, set: import('../schema/evidence.mjs').EvidenceSet): Promise<void>,
 *   list(query?: { source?: string, cap?: string, since?: number, limit?: number }): Promise<import('../schema/evidence.mjs').EvidenceSet[]>,
 *   versions?(key: string): Promise<number[]>,
 *   getCard?(key: string): Promise<import('../schema/card.mjs').MaterialCard | null>,
 *   putCard?(key: string, card: import('../schema/card.mjs').MaterialCard): Promise<void>
 * }} EvidenceStore
 */

/**
 * @typedef {{
 *   source: import('../schema/source.mjs').SourceRef,
 *   target: import('../schema/evidence.mjs').EvidenceRecord['target'],
 *   params: Record<string, unknown>,
 *   paramsHash: string,
 *   providers: Providers,
 *   evaluator: Evaluator,
 *   store: EvidenceStore,
 *   budget: import('../budget.mjs').Budget,
 *   sampleFrames(opts?: object): Promise<Frame[]>,
 *   pcm(opts?: object): Promise<Float32Array[]>,
 *   probe(): Promise<import('../schema/source.mjs').Tech>,
 *   derived: Map<string, unknown>
 * }} CapabilityContext
 */

export {};
