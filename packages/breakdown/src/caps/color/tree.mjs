// `colorTreeOf`: wrap a fitted `openfilm.look` tree with its evidence (SPEC-012 §5.4) — the evaluator's
// annotations, the source signature, and the fit's measured confidence. Anything not measured is
// `null` and named in `untested`; this function never fills a gap with a plausible number.
import { parseLookTree } from '../../schema/look.mjs';

export const ANNOTATION_GENERATOR = 'tree-semantics/1';
export const SIGNATURE_GENERATOR = 'signature/1';

/** @param {unknown} v @returns {number | null} */
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * @param {{
 *   tree: import('../../schema/look.mjs').LookTree | Record<string, unknown>,
 *   annotations?: Record<string, unknown> | null,
 *   evaluation?: { meanDE?: number, mean?: number, p90?: number, p95?: number, over5?: number } | null,
 *   coverage?: { fill?: number, samples?: number, shots?: number } | null,
 *   signature?: { Lp?: (number | null)[], Lp5?: number | null, Lp50?: number | null, Lp95?: number | null, contrast?: number | null, chromaP50?: number | null, shotCount?: number | null } | null,
 *   untested?: string[]
 * }} parts
 */
export function colorTreeOf({ tree, annotations = null, evaluation = null, coverage = null, signature = null, untested = [] }) {
  const base = parseLookTree(tree);
  /** @type {string[]} */
  const gaps = [];

  /** @type {Record<string, unknown> | undefined} */
  let ann;
  if (annotations) ann = annotations.generator ? annotations : { generator: ANNOTATION_GENERATOR, ...annotations };
  else if (base.annotations) ann = base.annotations;
  else gaps.push('tree annotations not measured');

  /** @type {import('../../schema/look.mjs').LookSourceStats | undefined} */
  let sourceStats;
  if (signature) {
    sourceStats = {
      generator: SIGNATURE_GENERATOR,
      Lp5: num(signature.Lp?.[0] ?? signature.Lp5),
      Lp50: num(signature.Lp?.[1] ?? signature.Lp50),
      Lp95: num(signature.Lp?.[2] ?? signature.Lp95),
      contrast: num(signature.contrast),
      chromaP50: num(signature.chromaP50),
    };
  } else if (base.sourceStats) sourceStats = base.sourceStats;
  else gaps.push('source stats not measured');

  const fitResidual = evaluation
    ? {
        meanDE: num(evaluation.meanDE ?? evaluation.mean),
        p90: num(evaluation.p90),
        p95: num(evaluation.p95),
        over5: num(evaluation.over5),
      }
    : null;
  if (!evaluation) gaps.push('fit residual not measured');

  const shots = num(coverage?.shots ?? signature?.shotCount);
  const cubeCoverage = { lut17Fill: num(coverage?.fill), samples: num(coverage?.samples), shots };
  if (!coverage) gaps.push('cube coverage not measured');

  return parseLookTree({
    ...base,
    ...(ann ? { annotations: ann } : {}),
    ...(sourceStats ? { sourceStats } : {}),
    confidence: {
      ...(base.confidence ?? {}),
      structure: 'canonical',
      fitResidual,
      coverage: cubeCoverage,
    },
    untested: [...new Set([...base.untested, ...untested, ...gaps])],
  });
}
