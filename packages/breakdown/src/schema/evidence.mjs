// Evidence records: M (measurement), Md (model/fit), L (label), R (relation).
// Records are immutable; corrections append a new record with `because`/relations.
import { z } from 'zod';

export const ConfidenceSchema = z.enum(['exact', 'estimated', 'model', 'hypothesis', 'unsupported', 'unverified']);

export const TargetSchema = z.strictObject({
  type: z.enum(['file', 'clip', 'shot', 'range', 'frame', 'tree']),
  t0: z.number().nonnegative().optional(),
  t1: z.number().nonnegative().optional(),
  id: z.string().optional(),
  shot: z.number().int().nonnegative().optional(),
});

export const MethodSchema = z.strictObject({
  id: z.string().min(1),
  version: z.number().int().positive(),
});

/** @type {Record<string, z.ZodType>} */
const PayloadSchema = {};
PayloadSchema.m = z.record(z.string(), z.unknown());
PayloadSchema.md = z.record(z.string(), z.unknown());
PayloadSchema.l = z.record(z.string(), z.unknown());
PayloadSchema.r = z.record(z.string(), z.unknown());

export const EvidenceRecordSchema = z.strictObject({
  evidenceId: z.string().min(1),
  cap: z.string().min(1),
  target: TargetSchema,
  paramsHash: z.string().min(1),
  /** Present when the run was calibrated; the id is folded into paramsHash. */
  calibrationId: z.string().min(1).optional(),
  method: MethodSchema,
  confidence: ConfidenceSchema,
  m: z.record(z.string(), z.unknown()).optional(),
  md: z.record(z.string(), z.unknown()).optional(),
  l: z.record(z.string(), z.unknown()).optional(),
  r: z.record(z.string(), z.unknown()).optional(),
  because: z.array(z.string()).optional(),
  warnings: z.array(z.string()).optional(),
});

export const RelationSchema = z.strictObject({
  relationId: z.string().min(1),
  kind: z.enum(['refines', 'supports', 'supersedes', 'contradicts']),
  from: z.string().min(1),
  to: z.string().min(1),
});

export const EvidenceSetSchema = z.strictObject({
  schema: z.literal('evidence/0'),
  source: z.strictObject({
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    duration: z.number().nonnegative(),
  }),
  version: z.number().int().positive(),
  records: z.array(EvidenceRecordSchema),
  relations: z.array(RelationSchema).default([]),
});

/** @typedef {import('zod').infer<typeof EvidenceRecordSchema>} EvidenceRecord */
/** @typedef {import('zod').infer<typeof EvidenceSetSchema>} EvidenceSet */
/** @typedef {import('zod').infer<typeof ConfidenceSchema>} Confidence */

/**
 * @param {unknown} value
 * @returns {EvidenceSet}
 */
export function parseEvidenceSet(value) {
  return EvidenceSetSchema.parse(value);
}
