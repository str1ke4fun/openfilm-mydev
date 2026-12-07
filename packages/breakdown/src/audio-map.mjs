// `audio-map/0` producer: project audio evidence records into one queryable map.
// Segments are the non-overlapping partition cut by every measured boundary, so
// a range query returns the original segments and a boundary can be traced back
// to the capability that proposed it. Cross-modal joins key on (sha256, t0, t1)
// and return pairs; they never merge an audio card with a visual one.
import { parseAudioMap } from './schema/audio.mjs';

const KNOWN_CAPS = ['silence', 'music_activity', 'vad', 'sections', 'chords', 'onset', 'beatGrid', 'loudness'];
const SILENCE_SHARE = 0.5;

/** @param {number} x */
const round3 = (x) => Math.round(x * 1000) / 1000;

/** @param {number} t0 @param {number} t1 @param {{t0: number, t1: number}} range */
function overlapSeconds(t0, t1, range) {
  return Math.max(0, Math.min(t1, range.t1) - Math.max(t0, range.t0));
}

/**
 * @param {import('./schema/evidence.mjs').EvidenceRecord[]} records
 * @param {string} cap
 */
function recordsOfCap(records, cap) {
  return records.filter((record) => record.cap === cap);
}

/** @param {unknown} value */
function asArray(value) {
  return Array.isArray(value) ? value : [];
}

/**
 * @param {import('./schema/evidence.mjs').EvidenceRecord[]} records
 * @param {number} duration
 */
function boundariesOf(records, duration) {
  /** @type {number[]} */
  const bounds = [0, duration];
  const add = (/** @type {unknown} */ value) => {
    if (typeof value === 'number' && Number.isFinite(value)) bounds.push(Math.min(duration, Math.max(0, value)));
  };
  for (const record of records) {
    const m = /** @type {any} */ (record.m);
    if (!m) continue;
    if (record.cap === 'silence' || record.cap === 'vad' || record.cap === 'chords') {
      for (const segment of asArray(m.segments)) {
        add(/** @type {any} */ (segment)?.t0);
        add(/** @type {any} */ (segment)?.t1);
      }
    } else if (record.cap === 'music_activity') {
      for (const run of asArray(m.runs)) {
        add(/** @type {any} */ (run)?.t0);
        add(/** @type {any} */ (run)?.t1);
      }
    } else if (record.cap === 'sections') {
      for (const boundary of asArray(m.boundaries)) add(boundary);
      for (const segment of asArray(m.segments)) {
        add(/** @type {any} */ (segment)?.t0);
        add(/** @type {any} */ (segment)?.t1);
      }
    }
  }
  return [...new Set(bounds.map(round3))].sort((a, b) => a - b);
}

/**
 * @param {import('./schema/evidence.mjs').EvidenceRecord[]} records
 * @param {number} t0
 * @param {number} t1
 */
function segmentOf(records, t0, t1) {
  const span = Math.max(0, t1 - t0);
  /** @type {Record<string, number>} */
  const labels = {};
  /** @type {string[]} */
  const evidenceIds = [];
  const share = (/** @type {any} */ range) => (span > 0 ? overlapSeconds(t0, t1, range) / span : 0);

  /** @type {{ label: string, score: number, evidenceId: string }[]} */
  const found = [];

  const silenceIds = [];
  for (const record of recordsOfCap(records, 'silence')) {
    const m = /** @type {any} */ (record.m);
    if (asArray(m?.segments).some((segment) => share(segment) >= SILENCE_SHARE)) silenceIds.push(record.evidenceId);
  }
  const silent = silenceIds.length > 0;
  if (silent) evidenceIds.push(...silenceIds);

  if (!silent) {
    for (const record of recordsOfCap(records, 'music_activity')) {
      const m = /** @type {any} */ (record.m);
      for (const run of asArray(m?.runs)) {
        const ratio = share(run);
        if (ratio > 0 && (run?.value === 1 || run?.label === 'music')) found.push({ label: 'music', score: ratio, evidenceId: record.evidenceId });
      }
    }
    for (const record of recordsOfCap(records, 'vad')) {
      const m = /** @type {any} */ (record.m);
      for (const segment of asArray(m?.segments)) {
        const ratio = share(segment);
        if (ratio > 0) found.push({ label: 'speech', score: ratio, evidenceId: record.evidenceId });
      }
    }
    for (const record of recordsOfCap(records, 'chords')) {
      const m = /** @type {any} */ (record.m);
      for (const segment of asArray(m?.segments)) {
        const ratio = share(segment);
        if (ratio >= SILENCE_SHARE && segment?.quality && segment.quality !== 'none') {
          found.push({ label: `chord:${segment.root}:${segment.quality}`, score: ratio, evidenceId: record.evidenceId });
        }
      }
    }
    for (const entry of found) {
      labels[entry.label] = Math.max(labels[entry.label] ?? 0, round3(entry.score));
    }
    for (const entry of found) if (!evidenceIds.includes(entry.evidenceId)) evidenceIds.push(entry.evidenceId);
  } else {
    labels.silence = 1;
  }

  return { t0, t1, labels, evidenceIds };
}

/**
 * @param {import('./schema/evidence.mjs').EvidenceRecord[]} records
 */
function itemsOf(records) {
  /** @type {{ kind: 'event' | 'beat', t0: number, t1: number, value?: number }[]} */
  const items = [];
  for (const record of recordsOfCap(records, 'onset')) {
    const m = /** @type {any} */ (record.m);
    for (const time of asArray(m?.times)) {
      if (typeof time === 'number' && Number.isFinite(time)) items.push({ kind: 'event', t0: time, t1: time });
    }
  }
  for (const record of recordsOfCap(records, 'beatGrid')) {
    const m = /** @type {any} */ (record.m);
    asArray(m?.beats).forEach((time, index) => {
      if (typeof time === 'number' && Number.isFinite(time)) items.push({ kind: 'beat', t0: time, t1: time, value: index });
    });
  }
  return items.sort((a, b) => a.t0 - b.t0);
}

/**
 * @param {import('./schema/evidence.mjs').EvidenceRecord[]} records
 */
function confidenceOf(records) {
  /** @type {Record<string, string>} */
  const confidence = {};
  /** @type {Record<string, Set<string>>} */
  const seen = {};
  for (const record of records) {
    (seen[record.cap] ??= new Set()).add(record.confidence);
  }
  for (const [cap, values] of Object.entries(seen)) confidence[cap] = values.size === 1 ? [...values][0] : 'mixed';
  return confidence;
}

/**
 * Build `audio-map/0` from the evidence records of one asset.
 * @param {{ source: { sha256: string, duration: number }, records: import('./schema/evidence.mjs').EvidenceRecord[] }} input
 */
export function buildAudioMap({ source, records }) {
  const duration = Math.max(0, Number(source.duration) || 0);
  const boundaries = boundariesOf(records, duration);
  /** @type {{ t0: number, t1: number, labels: Record<string, number>, evidenceIds: string[] }[]} */
  const segments = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    const t0 = boundaries[i];
    const t1 = boundaries[i + 1];
    if (t1 > t0) segments.push(segmentOf(records, t0, t1));
  }
  if (!segments.length) segments.push({ t0: 0, t1: duration, labels: {}, evidenceIds: [] });

  const ran = [...new Set(records.map((record) => record.cap))];
  return parseAudioMap({
    schema: 'audio-map/0',
    source: { sha256: source.sha256, duration },
    segments,
    items: itemsOf(records),
    confidence: confidenceOf(records),
    coverage: { ran, skipped: KNOWN_CAPS.filter((cap) => !ran.includes(cap)) },
  });
}

/**
 * Segments intersecting [t0, t1) plus items starting inside it. Segments keep
 * their original boundaries; clip only the caller needs it.
 * @param {import('./schema/audio.mjs').AudioMap} map
 * @param {number} t0
 * @param {number} t1
 */
export function queryAudioMap(map, t0, t1) {
  return {
    segments: map.segments.filter((segment) => segment.t1 > t0 && segment.t0 < t1),
    items: map.items.filter((item) => item.t0 >= t0 && item.t0 < t1),
  };
}

/**
 * The segment containing `t`, or null at the end of the file.
 * @param {import('./schema/audio.mjs').AudioMap} map
 * @param {number} t
 */
export function segmentAt(map, t) {
  return map.segments.find((segment) => t >= segment.t0 && t < segment.t1) ?? null;
}

/**
 * Join audio segments with visual ranges on (sha256, t0, t1). Exact identity
 * only: shapes are paired, never merged into one card.
 * @param {import('./schema/audio.mjs').AudioMap} map
 * @param {{ sha256: string, ranges: { t0: number, t1: number }[] }} visual
 */
export function joinAudioVisual(map, visual) {
  if (visual.sha256 !== map.source.sha256) return [];
  /** @type {{ audio: any, visual: any }[]} */
  const pairs = [];
  for (const audio of map.segments) {
    const match = visual.ranges.find((range) => range.t0 === audio.t0 && range.t1 === audio.t1);
    if (match) pairs.push({ audio, visual: match });
  }
  return pairs;
}

export { parseAudioMap };
