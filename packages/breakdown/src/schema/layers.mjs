// Overlays and task intent. Annotations never write back into the evidence graph;
// intent records what a task wants to do with evidence ids.
import { z } from 'zod';

export const AnnotationSchema = z.strictObject({
  schema: z.literal('annotation/0'),
  key: z.strictObject({
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    t0: z.number().nonnegative().optional(),
    t1: z.number().nonnegative().optional(),
    evidenceId: z.string().optional(),
  }),
  text: z.string(),
  origin: z.enum(['human', 'llm']),
  model: z.string().optional(),
  version: z.number().int().positive(),
  supersedes: z.string().optional(),
});

export const IntentSchema = z.strictObject({
  schema: z.literal('intent/0'),
  task: z.enum(['breakdown', 'apply', 'compare', 'edit', 'subtitle', 'hook']),
  evidenceIds: z.array(z.string()),
  note: z.string().optional(),
});

/** @typedef {import('zod').infer<typeof AnnotationSchema>} Annotation */
/** @typedef {import('zod').infer<typeof IntentSchema>} Intent */
