// Evidence record builder shared by all capabilities.
/**
 * @param {import('../providers/types.mjs').CapabilityContext} ctx
 * @param {{
 *   cap: {id: string, version: number},
 *   confidence: import('../schema/evidence.mjs').Confidence,
 *   m?: Record<string, unknown>,
 *   md?: Record<string, unknown>,
 *   l?: Record<string, unknown>,
 *   r?: Record<string, unknown>,
 *   warnings?: string[],
 *   target?: import('../schema/evidence.mjs').EvidenceRecord['target'],
 *   key?: string
 * }} parts
 * @returns {import('../schema/evidence.mjs').EvidenceRecord}
 */
export function makeRecord(ctx, { cap, confidence, m, md, l, r, warnings, target, key }) {
  return {
    evidenceId: `${ctx.source.id}:${cap.id}:${ctx.paramsHash}${key ? `:${key}` : ''}`,
    cap: cap.id,
    target: target ?? ctx.target,
    paramsHash: ctx.paramsHash,
    ...(typeof ctx.params?.calibrationId === 'string' ? { calibrationId: ctx.params.calibrationId } : {}),
    method: { id: cap.id, version: cap.version },
    confidence,
    ...(m ? { m } : {}),
    ...(md ? { md } : {}),
    ...(l ? { l } : {}),
    ...(r ? { r } : {}),
    ...(warnings && warnings.length ? { warnings } : {}),
  };
}
