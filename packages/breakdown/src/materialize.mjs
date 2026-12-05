// `materialize`: idempotent card generation. Cards are projections of evidence
// records; the core has no hard-coded cap list beyond the two default sets.
import { cacheKey, inputFingerprint, paramsHash } from './hash.mjs';
import { createContext, createRunState } from './context.mjs';
import { executeCaps, validateCapabilityRecords } from './execute.mjs';
import { colorCardCaps } from './caps/color/index.mjs';
import { audioCardCaps } from './caps/audio/index.mjs';
import { parseSourceRef } from './schema/source.mjs';
import { MaterialCardSchema } from './schema/card.mjs';

/** @typedef {{ registry: import('./registry.mjs').Registry, providers: import('./providers/types.mjs').Providers, evaluator: import('./providers/types.mjs').Evaluator, store: import('./providers/types.mjs').EvidenceStore, budget: import('./budget.mjs').Budget, calibrationId?: string }} Engine */

/**
 * A calibration id is a parameter: it changes `paramsHash` and is written on
 * every record, so evidence and the key that stores it stay in one calibration.
 * @param {Record<string, unknown>} params
 * @param {string} [calibrationId]
 */
function withCalibration(params, calibrationId) {
  return calibrationId ? { ...params, calibrationId } : params;
}

/** @param {unknown} v */
const finite = (v, fallback = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

/**
 * @param {import('./schema/evidence.mjs').EvidenceRecord[]} records
 * @param {string} cap
 */
function recordsOf(records, cap) {
  return records.filter((r) => r.cap === cap);
}

/**
 * @param {import('./schema/evidence.mjs').EvidenceRecord[]} records
 */
function warningsOf(records) {
  return [...new Set(records.flatMap((r) => r.warnings ?? []))].sort();
}

/**
 * @param {import('./schema/evidence.mjs').EvidenceRecord[]} records
 * @param {string} cap
 * @returns {Record<string, any> | null}
 */
function payload(records, cap) {
  const rec = recordsOf(records, cap).find((r) => r.confidence !== 'unsupported');
  return rec?.m ?? null;
}

/**
 * Turn cut times into card runs. No invented per-run labels.
 * @param {{ times?: number[], count?: number } | null} shots
 * @param {import('./schema/evidence.mjs').EvidenceRecord['confidence']} conf
 * @param {number} duration
 */
function runsFromShots(shots, conf, duration) {
  const times = [...new Set((shots?.times ?? []).filter((t) => Number.isFinite(t) && t > 0 && t < duration))].sort(
    (a, b) => a - b,
  );
  const bounds = [0, ...times, duration];
  return bounds.slice(0, -1).map((start, i) => ({
    start: Math.round(start * 1000) / 1000,
    end: Math.round(bounds[i + 1] * 1000) / 1000,
    labels: /** @type {Record<string, number>} */ ({}),
    conf,
  }));
}

/**
 * @param {{
 *   source: import('./schema/source.mjs').SourceRef,
 *   records: import('./schema/evidence.mjs').EvidenceRecord[],
 *   coverage: import('./schema/card.mjs').MaterialCard['coverage'],
 *   costMs: number
 * }} parts
 * @returns {import('./schema/card.mjs').MaterialCard}
 */
function buildColorCard({ source, records, coverage, costMs }) {
  const stats = payload(records, 'stats');
  const palette = payload(records, 'palette')?.palette ?? [];
  const shots = payload(records, 'shots');
  const anchor = /** @type {any} */ (recordsOf(records, 'anchor').find((r) => r.md?.anchor)?.md?.anchor)?.params;
  const shotRec = recordsOf(records, 'shots')[0];

  /** @type {Record<string, unknown>} */
  const labels = {};
  if (stats) {
    labels.Lp = stats.Lp;
    labels.chromaMean = stats.chromaMean;
    labels.chromaP50 = stats.chromaP50;
    labels.chromaP95 = stats.chromaP95;
    labels.shadowAB = stats.shadowAB;
    labels.midAB = stats.midAB;
    labels.highAB = stats.highAB;
    labels.hueShares = stats.hueShares;
    labels.contrast = stats.contrast;
    labels.dynamicRange = stats.dynamicRange;
    labels.clippedHiPct = stats.clippedHiPct;
    labels.skinPct = stats.skinPct;
    labels.hueHist = stats.hueHist;
  }
  if (anchor) labels.cast = { wb: anchor.wb, desat: anchor.desat };
  if (palette.length) labels.palette = palette.map((/** @type {{hex: string}} */ p) => p.hex);

  const signature = {
    Lp: stats?.Lp ?? null,
    chromaMean: stats?.chromaMean ?? null,
    chromaP50: stats?.chromaP50 ?? null,
    chromaP95: stats?.chromaP95 ?? null,
    shadowAB: stats?.shadowAB ?? null,
    midAB: stats?.midAB ?? null,
    highAB: stats?.highAB ?? null,
    hueShares: stats?.hueShares ?? null,
    contrast: stats?.contrast ?? null,
    shotCount: shots?.count ?? null,
    palette: palette.map((/** @type {{hex: string, share: number}} */ p) => ({ hex: p.hex, share: p.share })),
  };

  return MaterialCardSchema.parse({
    schema: 'material-card/0',
    kind: 'color',
    source: { sha256: source.sha256, duration: source.duration },
    ...(Object.keys(source.tech ?? {}).length ? { tech: source.tech } : {}),
    labels,
    runs: runsFromShots(shots, shotRec?.confidence ?? 'unverified', source.duration),
    signature,
    coverage,
    warnings: warningsOf(records),
    costMs,
  });
}

/**
 * @param {{
 *   source: import('./schema/source.mjs').SourceRef,
 *   records: import('./schema/evidence.mjs').EvidenceRecord[],
 *   coverage: import('./schema/card.mjs').MaterialCard['coverage'],
 *   costMs: number
 * }} parts
 * @returns {import('./schema/card.mjs').MaterialCard}
 */
function buildAudioCard({ source, records, coverage, costMs }) {
  const tech = payload(records, 'probeAudio')?.tech ?? null;
  const loud = payload(records, 'loudness');
  const silence = payload(records, 'silence');
  const music = payload(records, 'music_activity');
  const vad = recordsOf(records, 'vad').find((r) => r.confidence !== 'unsupported')?.m ?? null;
  const onset = payload(records, 'onset');
  const tempo = payload(records, 'tempo');

  /** @type {Record<string, number>} */
  const shares = {};
  if (vad) shares.speech = finite(vad.ratio);
  if (music) shares.music = finite(music.musicRatio);
  if (silence) shares.silence = finite(silence.ratio);

  /** @type {import('./schema/card.mjs').MaterialCard['runs']} */
  const runs = [];
  for (const run of /** @type {{t0: number, t1: number, value?: number}[]} */ (music?.runs ?? [])) {
    if (run.value !== 1) continue;
    runs.push({
      start: finite(run.t0),
      end: finite(run.t1),
      labels: { music: 1 },
      conf: 'estimated',
    });
  }

  return MaterialCardSchema.parse({
    schema: 'material-card/0',
    kind: 'audio',
    source: { sha256: source.sha256, duration: source.duration },
    ...(tech ? { tech } : {}),
    shares,
    ...(tempo ? { labels: { tempoAmbiguous: tempo.ambiguous ? 1 : 0 } } : {}),
    runs,
    signature: {
      lufs: loud ? finite(loud.integratedLufs, -120) : null,
      truePeak: loud ? finite(loud.truePeakDbfs, -120) : null,
      onsetPerMin: onset ? finite(onset.densityPerMin) : null,
      onsetCount: onset ? finite(onset.count) : null,
      tempo: tempo && Number.isFinite(tempo.bpm) ? finite(tempo.bpm) : null,
      tempoAmbiguous: tempo ? Boolean(tempo.ambiguous) : null,
      musicRatio: music ? finite(music.musicRatio) : null,
    },
    coverage,
    warnings: warningsOf(records),
    costMs,
  });
}

/**
 * @param {import('./providers/types.mjs').Providers} providers
 * @param {'color' | 'audio'} kind
 */
function providerReady(providers, kind) {
  return kind === 'color' ? Boolean(providers.frame) : Boolean(providers.audio);
}

/**
 * @param {Engine} engine
 * @param {import('./schema/source.mjs').SourceRef} source
 * @param {'color' | 'audio'} kind
 * @param {{
 *   caps?: string[], params?: Record<string, unknown>, force?: boolean,
 *   providers?: import('./providers/types.mjs').Providers,
 *   store?: import('./providers/types.mjs').EvidenceStore,
 *   budget?: import('./budget.mjs').Budget
 * }} opts
 */
async function materializeOne(engine, source, kind, opts) {
  const started = Date.now();
  const providers = opts.providers ?? engine.providers;
  const store = opts.store ?? engine.store;
  const budget = opts.budget ?? engine.budget;
  const params = withCalibration(opts.params ?? {}, engine.calibrationId);
  const ids = opts.caps ?? (kind === 'color' ? colorCardCaps : audioCardCaps);
  const target = kind === 'color' ? { type: /** @type {const} */ ('clip') } : { type: /** @type {const} */ ('file') };
  const fingerprint = inputFingerprint({ target, tech: source.tech, duration: source.duration });

  /** @type {string[]} */
  const skipped = [];
  /** @type {Record<string, string>} */
  const reasons = {};

  /** @type {import('./registry.mjs').Capability[]} */
  const allowed = [];
  const wanted = engine.registry.order(ids);
  for (const cap of wanted) {
    if (cap.deps.some((d) => !allowed.some((a) => a.id === d))) {
      skipped.push(cap.id);
      reasons[cap.id] = 'dependency-skipped';
      continue;
    }
    if (!budget.allows(cap.cost)) {
      skipped.push(cap.id);
      reasons[cap.id] = 'budget';
      continue;
    }
    allowed.push(cap);
  }

  /** @type {Map<string, string>} */
  const keys = new Map();
  /** @type {Map<string, import('./schema/evidence.mjs').EvidenceRecord[]>} */
  const recordsByCap = new Map();
  let cached = 0;
  if (!opts.force) {
    for (const cap of allowed) {
      const key = cacheKey({
        source: source.sha256,
        cap: cap.id,
        paramsHash: paramsHash(cap.id, cap.version, params),
        fingerprint,
      });
      keys.set(cap.id, key);
      const set = await store.get(key);
      if (set) {
        recordsByCap.set(cap.id, set.records);
        cached++;
      }
    }
  }

  if (cached !== allowed.length) {
    const state = createRunState();
    for (const cap of allowed) {
      const key =
        keys.get(cap.id) ??
        cacheKey({
          source: source.sha256,
          cap: cap.id,
          paramsHash: paramsHash(cap.id, cap.version, params),
          fingerprint,
        });
      keys.set(cap.id, key);
      const ctx = createContext({
        source,
        cap,
        target,
        params,
        providers,
        evaluator: engine.evaluator,
        store,
        budget,
        derived: state.derived,
        frameMemo: state.frameMemo,
        pcmMemo: state.pcmMemo,
        probeMemo: state.probeMemo,
      });
      try {
        const records = await cap.run(ctx);
        validateCapabilityRecords(cap, records);
        state.derived.set(`records:${cap.id}`, records);
        recordsByCap.set(cap.id, records);
        const previous = await store.get(key);
        await store.put(key, {
          schema: 'evidence/0',
          source: { sha256: source.sha256, duration: source.duration },
          version: (previous?.version ?? 0) + 1,
          records,
          relations: [],
        });
      } catch (error) {
        skipped.push(cap.id);
        reasons[cap.id] = `error: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
  }

  /** @type {import('./schema/evidence.mjs').EvidenceRecord[]} */
  const records = [...recordsByCap.values()].flat();
  /** @type {string[]} */
  const ran = [];
  for (const cap of wanted) {
    const capRecords = recordsByCap.get(cap.id) ?? [];
    if (!capRecords.length) {
      if (!reasons[cap.id]) {
        skipped.push(cap.id);
        reasons[cap.id] = 'empty';
      }
      continue;
    }
    if (capRecords.every((r) => r.confidence === 'unsupported')) {
      skipped.push(cap.id);
      reasons[cap.id] = 'unsupported';
      continue;
    }
    ran.push(cap.id);
  }

  const coverage = {
    ran: [...new Set(ran)],
    skipped: [...new Set(skipped)],
    ...(Object.keys(reasons).length ? { reasons } : {}),
  };
  const card =
    kind === 'color'
      ? buildColorCard({ source, records, coverage, costMs: Date.now() - started })
      : buildAudioCard({ source, records, coverage, costMs: Date.now() - started });

  return {
    card,
    skipped: Object.entries(reasons).map(([cap, reason]) => `${source.id}:${kind}:${cap}:${reason}`),
    cachedAll: allowed.length > 0 && cached === allowed.length,
  };
}

/**
 * @param {Engine} engine
 * @param {import('./schema/source.mjs').SourceRef | import('./schema/source.mjs').SourceRef[]} sources
 * @param {{
 *   caps?: string[], kind?: 'color' | 'audio', budget?: import('./budget.mjs').Budget,
 *   store?: import('./providers/types.mjs').EvidenceStore,
 *   providers?: import('./providers/types.mjs').Providers,
 *   params?: Record<string, unknown>, force?: boolean
 * }} [opts]
 * @returns {Promise<{ cards: import('./schema/card.mjs').MaterialCard[], skipped: string[], costMs: number, cached: boolean }>}
 */
export async function materialize(engine, sources, opts = {}) {
  const started = Date.now();
  const list = (Array.isArray(sources) ? sources : [sources]).map((s) => parseSourceRef(s));
  const kinds = /** @type {('color' | 'audio')[]} */ (opts.kind ? [opts.kind] : ['color', 'audio']);
  /** @type {import('./schema/card.mjs').MaterialCard[]} */
  const cards = [];
  /** @type {string[]} */
  const skipped = [];
  const store = opts.store ?? engine.store;
  const providers = opts.providers ?? engine.providers;
  let everyCardCached = true;

  for (const source of list) {
    for (const kind of kinds) {
      if (!providerReady(providers, kind)) {
        skipped.push(`${source.id}:${kind}:*:no-provider`);
        continue;
      }
      const result = await materializeOne(engine, source, kind, { ...opts, providers, store });
      cards.push(result.card);
      everyCardCached = everyCardCached && result.cachedAll;
      skipped.push(...result.skipped);
      // A fully cached pass must not rewrite the stored card: that would replace
      // the cold `costMs` with the cache-hit cost and make init results mutable.
      if (store.putCard) {
        const key = `${source.sha256}:${kind}`;
        const existing = store.getCard ? await store.getCard(key) : null;
        if (!existing || !result.cachedAll) await store.putCard(key, result.card);
      }
    }
  }

  return { cards, skipped, costMs: Date.now() - started, cached: cards.length > 0 && everyCardCached };
}

/**
 * Run explicit capabilities (not the card path) with dependency resolution.
 * @param {Engine} engine
 * @param {string[]} ids
 * @param {import('./schema/source.mjs').SourceRef} source
 * @param {{ params?: Record<string, unknown>, target?: import('./schema/evidence.mjs').EvidenceRecord['target'], targetFor?: (capId: string) => import('./schema/evidence.mjs').EvidenceRecord['target'], budget?: import('./budget.mjs').Budget }} [opts]
 */
export async function runCapabilities(engine, ids, source, opts = {}) {
  return executeCaps({
    registry: engine.registry,
    ids,
    source,
    target: opts.target ?? { type: 'clip' },
    targetFor: opts.targetFor,
    paramsFor: () => withCalibration(opts.params ?? {}, engine.calibrationId),
    providers: engine.providers,
    evaluator: engine.evaluator,
    store: engine.store,
    budget: opts.budget ?? engine.budget,
  });
}
