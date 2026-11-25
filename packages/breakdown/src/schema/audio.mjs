// Audio map: the canonical JSON form of an audio breakdown. Segments are the
// non-overlapping partition of the timeline; concurrent labels hang off segments;
// items (words, notes, events, beats) may cross segments.
import { z } from 'zod';
import { ConfidenceSchema } from './evidence.mjs';

export const SegmentSchema = z.strictObject({
  t0: z.number().nonnegative(),
  t1: z.number().nonnegative(),
  labels: z.record(z.string(), z.number()),
  evidenceIds: z.array(z.string()).default([]),
});

export const ItemSchema = z.strictObject({
  kind: z.enum(['word', 'sentence', 'note', 'event', 'beat']),
  t0: z.number().nonnegative(),
  t1: z.number().nonnegative(),
  text: z.string().optional(),
  value: z.number().optional(),
  confidence: ConfidenceSchema.optional(),
});

export const AudioMapSchema = z.strictObject({
  schema: z.literal('audio-map/0'),
  source: z.strictObject({
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    duration: z.number().nonnegative(),
  }),
  segments: z.array(SegmentSchema),
  items: z.array(ItemSchema).default([]),
  confidence: z.record(z.string(), z.unknown()).optional(),
  coverage: z.record(z.string(), z.unknown()).optional(),
});

/** @typedef {import('zod').infer<typeof AudioMapSchema>} AudioMap */

/**
 * @param {unknown} value
 * @returns {AudioMap}
 */
export function parseAudioMap(value) {
  return AudioMapSchema.parse(value);
}
