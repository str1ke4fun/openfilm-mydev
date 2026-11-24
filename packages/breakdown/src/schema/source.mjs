// Source reference: the unit every evidence record points at. Host-neutral; `id`
// is only meaningful inside the host, `sha256` is the cross-project key.
import { z } from 'zod';

export const AudioTechSchema = z.strictObject({
  sr: z.number().int().positive(),
  ch: z.number().int().positive(),
  codec: z.string().optional(),
});

export const TechSchema = z.strictObject({
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  fps: z.number().positive().optional(),
  codec: z.string().optional(),
  primaries: z.string().optional(),
  transfer: z.string().optional(),
  range: z.string().optional(),
  bitDepth: z.number().int().positive().optional(),
  audio: AudioTechSchema.optional(),
});

export const SourceRefSchema = z.strictObject({
  schema: z.literal('source-ref/0'),
  id: z.string().min(1),
  uri: z.string().optional(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().nonnegative().optional(),
  duration: z.number().nonnegative(),
  tech: TechSchema,
});

/** @typedef {import('zod').infer<typeof SourceRefSchema>} SourceRef */
/** @typedef {import('zod').infer<typeof TechSchema>} Tech */

/**
 * @param {unknown} value
 * @returns {SourceRef}
 */
export function parseSourceRef(value) {
  return SourceRefSchema.parse(value);
}
