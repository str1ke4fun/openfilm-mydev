// `tag-card/1`: the complete card. Every declared field has a state; a field
// with no measurement says `unknown` or `unsupported`, never zero.
import { z } from 'zod';
import { ConfidenceSchema } from './evidence.mjs';

export const FactStateSchema = z.enum(['known', 'partial', 'unknown', 'unsupported', 'conflict', 'not-applicable']);

export const FactSchema = z.strictObject({
  state: FactStateSchema,
  confidence: ConfidenceSchema.optional(),
  evidence: z.array(z.string()).default([]),
  value: z.unknown().optional(),
  /** Both sides of a same-level disagreement; the card does not pick one. */
  alternatives: z.array(z.strictObject({
    evidence: z.string().min(1),
    confidence: ConfidenceSchema,
    value: z.unknown().optional(),
  })).optional(),
  reason: z.string().optional(),
  layer: z.enum(['base', 'enrichment']).optional(),
});

export const EnrichOptionSchema = z.strictObject({
  tool: z.string().min(1),
  provider: z.string().nullable().optional(),
  costClass: z.string().min(1),
  wallMs: z.strictObject({ p50: z.number().nonnegative(), p95: z.number().nonnegative() }).nullable().optional(),
  money: z.unknown().nullable().optional(),
  consent: z.enum(['auto', 'confirm', 'human']),
});

export const UnknownSchema = z.strictObject({
  field: z.string().min(1),
  state: FactStateSchema,
  reason: z.string().min(1),
  requiredFor: z.array(z.string()).default([]),
  options: z.array(EnrichOptionSchema).default([]),
});

export const AffordanceSchema = z.strictObject({
  id: z.string().min(1),
  status: z.enum(['allowed', 'limited', 'blocked']),
  gate: z.string().min(1),
  evidence: z.array(z.string()).default([]),
  reason: z.string().optional(),
});

export const TagCardSchema = z.strictObject({
  schema: z.literal('tag-card/1'),
  source: z.strictObject({
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    duration: z.number().nonnegative(),
    tech: z.record(z.string(), z.unknown()).optional(),
  }),
  revision: z.number().int().nonnegative(),
  createdAt: z.string().min(1),
  layers: z.strictObject({
    base: z.strictObject({ caps: z.array(z.string()).default([]), costMs: z.number().nonnegative().optional() }),
    enrichments: z.array(z.record(z.string(), z.unknown())).default([]),
  }),
  facts: z.record(z.string(), FactSchema),
  unknowns: z.array(UnknownSchema),
  affordances: z.array(AffordanceSchema),
  warnings: z.array(z.string()).default([]),
  provenance: z.record(z.string(), z.unknown()),
});

/** @param {unknown} value */
export function parseTagCard(value) {
  return TagCardSchema.parse(value);
}
