// `joint`: one capability's evidence can be weaker because of another's.
//
// SPEC-017 §3.7: `cadence.duplicateRatio` is a quality covariate, not a verdict
// on the file. AI-generated or transcoded footage repeats frames; motion and
// ken-burns estimates computed on those repeated frames are still hypotheses,
// however exact the arithmetic looks. The adjustment is a pure projection: the
// producer's records are never rewritten.
import { assertWarning } from './validity.mjs';

/** Above this share of repeated frames, motion evidence is only a hypothesis. */
export const DUPLICATE_LIMIT = 0.46;
/** At or below this effective frame rate, motion evidence is only a hypothesis. */
export const FPS_FLOOR = 16;
/** Capabilities whose numbers the cadence covariates weaken. */
const AFFECTED = Object.freeze(['motion', 'kenburns']);
const DIRECT = new Set(['exact', 'estimated']);

/**
 * @param {import('./schema/evidence.mjs').EvidenceRecord[]} records
 * @returns {import('./schema/evidence.mjs').EvidenceRecord[]}
 */
export function jointOf(records) {
  const cadence = records.find((record) => record.cap === 'cadence' && record.confidence !== 'unsupported');
  const payload = /** @type {{ duplicateRatio?: unknown, fpsHint?: unknown } | undefined} */ (cadence?.m);
  const duplicateRatio = Number(payload?.duplicateRatio);
  const fpsHint = Number(payload?.fpsHint);
  const low =
    (Number.isFinite(duplicateRatio) && duplicateRatio >= DUPLICATE_LIMIT) ||
    (Number.isFinite(fpsHint) && fpsHint <= FPS_FLOOR);
  if (!low) return records;

  return records.map((record) => {
    if (!AFFECTED.includes(record.cap)) return record;
    const warnings = [...new Set([...(record.warnings ?? []), assertWarning('low-effective-fps')])].sort();
    // A record already at hypothesis or below keeps its confidence; the warning
    // still travels, so a consumer can see why the quality is limited.
    const confidence = DIRECT.has(record.confidence) ? 'hypothesis' : record.confidence;
    return { ...record, confidence, warnings };
  });
}
