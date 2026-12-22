// @ts-check
/**
 * A material card read the way people and agents ask about footage: one stable shape for both Studio and the
 * `openfilm breakdown` command. Pure: no IO, no package import. Missing evidence stays `null`; it never becomes 0.
 *
 * Changing a formula means bumping SUMMARY_VERSION, so cards written by an older build are summarized again.
 */

export const SUMMARY_VERSION = 1;

/** @typedef {'exact' | 'estimated' | 'model' | 'hypothesis' | 'unsupported' | 'unverified'} Confidence */
/** @typedef {{ cap: string, confidence: Confidence }} RecordLike */

/** @typedef {{
 *   brightness: number | null, warmth: number | null, saturation: number | null, contrast: number | null,
 *   highlightsClippedPct: number | null, skinPct: number | null, palette: string[], shots: number | null,
 *   confidence: Confidence
 * }} ColorSummary */

/** @typedef {{
 *   speechPct: number | null, musicPct: number | null, silencePct: number | null,
 *   loudnessLufs: number | null, truePeakDbfs: number | null, onsetsPerMin: number | null,
 *   tempoBpm: number | null, tempoAmbiguous: boolean | null, musicRuns: [number, number][],
 *   confidence: Confidence
 * }} AudioSummary */

const RANK = /** @type {Record<string, number>} */ ({ exact: 0, estimated: 1, model: 2, hypothesis: 3 });
const SPECIAL = new Set(['unsupported', 'unverified']);

const COLOR_CAPS = ['shots', 'stats', 'palette', 'anchor'];
const AUDIO_CAPS = ['probeAudio', 'loudness', 'silence', 'onset', 'tempo', 'music_activity'];

/** @param {unknown} v @returns {number | null} */
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** @param {unknown} v @returns {number | null} */
const int = (v) => {
  const n = num(v);
  return n == null ? null : Math.round(n) + 0;
};

/** @param {unknown} v @returns {number | null} */
const one = (v) => {
  const n = num(v);
  return n == null ? null : Math.round(n * 10) / 10 + 0;
};

/** @param {number} v @param {number} lo @param {number} hi */
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * The weakest confidence among the records a facet used. `unsupported` and `unverified` do not order with the others;
 * they decide only when nothing stronger was recorded.
 * @param {RecordLike[] | null} records
 * @param {string[]} caps
 * @returns {Confidence}
 */
export function facetConfidence(records, caps) {
  if (!Array.isArray(records) || records.length === 0) return 'unverified';
  const used = records.filter((record) => caps.includes(record.cap));
  if (used.length === 0) return 'unverified';
  let weak = -1;
  let unsupported = false;
  for (const record of used) {
    if (record.confidence === 'unsupported') unsupported = true;
    if (SPECIAL.has(record.confidence)) continue;
    const rank = RANK[record.confidence];
    if (rank != null && rank > weak) weak = rank;
  }
  if (weak >= 0) return /** @type {Confidence} */ (Object.keys(RANK).find((key) => RANK[key] === weak));
  return unsupported ? 'unsupported' : 'unverified';
}

/**
 * @param {any} card
 * @param {RecordLike[] | null} [records]
 * @returns {ColorSummary}
 */
export function summarizeColor(card, records = null) {
  const signature = card?.signature ?? {};
  const labels = card?.labels ?? {};
  const warnings = Array.isArray(card?.warnings) ? card.warnings : [];

  const Lp = Array.isArray(signature.Lp) ? signature.Lp : [];
  const wb = Array.isArray(labels.cast?.wb) ? labels.cast.wb : null;

  const palette = Array.isArray(labels.palette)
    ? labels.palette.filter((/** @type {unknown} */ hex) => typeof hex === 'string' && /^#[0-9a-f]{6}$/i.test(hex)).slice(0, 5)
    : [];

  const castWb0 = wb ? num(wb[0]) : null;
  const castWb2 = wb ? num(wb[2]) : null;
  const noShots = warnings.includes('no-scene-provider') || Boolean(card?.coverage?.skipped?.includes('shots'));
  const runs = Array.isArray(card?.runs) ? card.runs : [];

  return {
    brightness: int(Lp[1]),
    warmth: wb && wb.length === 3 && castWb0 != null && castWb0 > 0 && castWb2 != null && castWb2 > 0
      ? clamp(Math.round(300 * Math.log2(castWb2 / castWb0)), -100, 100) + 0
      : null,
    saturation: int(signature.chromaMean),
    contrast: one(signature.contrast),
    highlightsClippedPct: one(labels.clippedHiPct),
    skinPct: one(labels.skinPct),
    palette,
    shots: noShots || runs.length === 0 ? null : runs.length,
    confidence: facetConfidence(records, COLOR_CAPS),
  };
}

/**
 * @param {any} card
 * @param {RecordLike[] | null} [records]
 * @returns {AudioSummary}
 */
export function summarizeAudio(card, records = null) {
  const signature = card?.signature ?? {};
  const shares = card?.shares ?? {};
  const labels = card?.labels ?? {};

  /** @param {unknown} ratio @returns {number | null} */
  const pct = (ratio) => {
    const n = num(ratio);
    return n == null ? null : Math.round(n * 1000) / 10 + 0;
  };

  const musicRuns = (Array.isArray(card?.runs) ? card.runs : [])
    .filter((/** @type {any} */ run) => run?.labels?.music === 1)
    .map((/** @type {any} */ run) => /** @type {[number, number]} */ ([one(run.start) ?? 0, one(run.end) ?? 0]));

  const ambiguous = labels.tempoAmbiguous;
  const tempoAmbiguous = typeof ambiguous === 'boolean' ? ambiguous : ambiguous === 0 || ambiguous === 1 ? ambiguous === 1 : null;

  return {
    speechPct: pct(shares.speech),
    musicPct: pct(shares.music ?? signature.musicRatio),
    silencePct: pct(shares.silence),
    loudnessLufs: one(signature.lufs),
    truePeakDbfs: one(signature.truePeak),
    onsetsPerMin: int(signature.onsetPerMin),
    tempoBpm: int(signature.tempo),
    tempoAmbiguous,
    musicRuns,
    confidence: facetConfidence(records, AUDIO_CAPS),
  };
}

/**
 * Summarize a `material-card/0` by kind. Unknown kinds and missing cards are `null`.
 * @param {any} card
 * @param {RecordLike[] | null} [records]
 * @returns {ColorSummary | AudioSummary | null}
 */
export function summarizeCard(card, records = null) {
  if (!card || typeof card !== 'object') return null;
  if (card.kind === 'color') return summarizeColor(card, records);
  if (card.kind === 'audio') return summarizeAudio(card, records);
  return null;
}
