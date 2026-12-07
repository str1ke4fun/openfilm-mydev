// Public schema surface: runtime validation (zod) plus JSON Schema for other
// languages. Every schema carries a major version in its `schema` field.
import { z } from 'zod';

export * from './source.mjs';
export * from './evidence.mjs';
export * from './card.mjs';
export * from './color-card.mjs';
export * from './tag-card.mjs';
export * from './look.mjs';
export * from './audio.mjs';
export * from './layers.mjs';
export * from './range.mjs';

import { SourceRefSchema } from './source.mjs';
import { EvidenceSetSchema } from './evidence.mjs';
import { MaterialCardSchema } from './card.mjs';
import { ColorCardSchema } from './color-card.mjs';
import { TagCardSchema } from './tag-card.mjs';
import { LookTreeSchema } from './look.mjs';
import { AudioMapSchema } from './audio.mjs';
import { AnnotationSchema, IntentSchema } from './layers.mjs';
import {
  DerivedAssetSchema,
  DerivedIndexSchema,
  ProposalIndexSchema,
  RangeProposalSchema,
  RangeRefSchema,
} from './range.mjs';

/** @type {Record<string, z.ZodType>} */
export const SCHEMAS = {
  'source-ref/0': SourceRefSchema,
  'evidence/0': EvidenceSetSchema,
  'material-card/0': MaterialCardSchema,
  'color-card/0': ColorCardSchema,
  'tag-card/1': TagCardSchema,
  'openfilm.look/1': LookTreeSchema,
  'audio-map/0': AudioMapSchema,
  'annotation/0': AnnotationSchema,
  'intent/0': IntentSchema,
  'range-ref/0': RangeRefSchema,
  'range-proposal/0': RangeProposalSchema,
  'range-proposal-index/0': ProposalIndexSchema,
  'derived-asset/0': DerivedAssetSchema,
  'derived-index/0': DerivedIndexSchema,
};

/**
 * JSON Schema for cross-language consumers.
 * @param {z.ZodType} schema
 * @returns {Record<string, unknown>}
 */
export function jsonSchema(schema) {
  return /** @type {Record<string, unknown>} */ (z.toJSONSchema(schema));
}

/** @type {Record<string, Record<string, unknown>>} */
export const JSON_SCHEMAS = Object.fromEntries(
  Object.entries(SCHEMAS).map(([name, schema]) => [name, jsonSchema(schema)]),
);
