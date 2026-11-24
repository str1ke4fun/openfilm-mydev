// Material card: a cheap, low-resolution projection of a clip. Cards are not
// labels; fine-grained probes refine them without rewriting them.
import { z } from 'zod';
import { ConfidenceSchema } from './evidence.mjs';

export const RunSchema = z.strictObject({
  start: z.number().nonnegative(),
  end: z.number().nonnegative(),
  labels: z.record(z.string(), z.number()),
  conf: ConfidenceSchema,
});

export const CoverageSchema = z.strictObject({
  ran: z.array(z.string()),
  skipped: z.array(z.string()),
  reasons: z.record(z.string(), z.string()).optional(),
});

export const MaterialCardSchema = z.strictObject({
  schema: z.literal('material-card/0'),
  kind: z.enum(['color', 'audio']),
  source: z.strictObject({
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    duration: z.number().nonnegative(),
  }),
  tech: z.record(z.string(), z.unknown()).optional(),
  shares: z.record(z.string(), z.number()).optional(),
  labels: z.record(z.string(), z.unknown()).optional(),
  runs: z.array(RunSchema),
  signature: z.record(z.string(), z.unknown()),
  coverage: CoverageSchema,
  warnings: z.array(z.string()).optional(),
  costMs: z.number().nonnegative(),
});

/** @typedef {import('zod').infer<typeof MaterialCardSchema>} MaterialCard */

/**
 * @param {unknown} value
 * @returns {MaterialCard}
 */
export function parseMaterialCard(value) {
  return MaterialCardSchema.parse(value);
}
