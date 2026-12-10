// Range evidence, proposals and derived-asset lineage.
// A range never creates a file: it is `source sha256 + [t0, t1)`. Only `derive`
// materializes one, and the result must carry `derivedFrom`, `recipe` and
// `generation` so it can be traced back and garbage-collected.
import { z } from 'zod';
import { sha256Hex, stableStringify } from '../hash.mjs';
import { ConfidenceSchema } from './evidence.mjs';

export const BOUNDARY_MODES = /** @type {const} */ (['frame', 'keyframe', 'shot', 'audio-zero']);

export const RANGE_CLAIMS = /** @type {const} */ ([
  'usable',
  'contains-subject',
  'has-watermark',
  'has-logo',
  'contains-speech',
  'silent',
  'clean-edges',
  'stable',
  'shaky',
]);

export const PROPOSAL_STATUSES = /** @type {const} */ (['proposed', 'confirmed', 'rejected', 'materialized', 'stale']);

/** Ranges shorter than this are not worth materializing; evidence may be shorter. */
export const RANGE_MIN_SECONDS = 0.1;

const HEX64 = /^[0-9a-f]{64}$/;

/** @typedef {'invalid-range' | 'range-too-short' | 'invalid-source'} RangeErrorCode */

export class RangeValueError extends Error {
  /**
   * @param {RangeErrorCode} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'RangeValueError';
    this.code = code;
  }
}

const BoundarySchema = z.strictObject({
  mode: z.enum(BOUNDARY_MODES),
  confidence: ConfidenceSchema,
  warnings: z.array(z.string()).default([]),
});

const FramesSchema = z.strictObject({
  t0: z.number().int().nonnegative(),
  t1: z.number().int().nonnegative(),
  fps: z.number().positive(),
  deltaMs: z.number().int(),
});

export const RangeRefSchema = z.strictObject({
  schema: z.literal('range-ref/0'),
  source: z.strictObject({
    sha256: z.string().regex(HEX64),
    path: z.string().min(1).optional(),
    duration: z.number().nonnegative(),
  }),
  t0: z.number().nonnegative(),
  t1: z.number().nonnegative(),
  frames: FramesSchema.optional(),
  boundary: BoundarySchema,
});

export const RangeSpanSchema = z.strictObject({
  t0: z.number().nonnegative(),
  t1: z.number().nonnegative(),
  frames: FramesSchema.optional(),
});

export const RangeProposalSchema = z.strictObject({
  schema: z.literal('range-proposal/0'),
  id: z.string().min(1),
  source: z.strictObject({
    sha256: z.string().regex(HEX64),
    path: z.string().min(1),
  }),
  range: RangeSpanSchema,
  claim: z.enum(RANGE_CLAIMS),
  confidence: ConfidenceSchema,
  because: z.string().min(1),
  evidenceIds: z.array(z.string()).default([]),
  competing: z.array(z.string()).default([]),
  createdBy: z.enum(['llm', 'human', 'tool']),
  createdAt: z.string().min(1),
});

export const RecipeSchema = z.strictObject({
  id: z.string().min(1),
  version: z.number().int().positive(),
  class: z.enum(['A', 'B', 'C']),
  params: z.record(z.string(), z.unknown()).default({}),
  paramsHash: z.string().min(1),
});

export const DerivedAssetSchema = z.strictObject({
  schema: z.literal('derived-asset/0'),
  id: z.string().regex(/^drv_[0-9a-f]{16}$/),
  path: z.string().min(1),
  sha256: z.string().regex(HEX64),
  bytes: z.number().int().nonnegative(),
  derivedFrom: z.strictObject({
    sha256: z.string().regex(HEX64),
    path: z.string().min(1),
    range: RangeSpanSchema,
  }),
  recipe: RecipeSchema,
  generation: z.number().int().nonnegative(),
  lineage: z
    .strictObject({
      parentChanged: z.boolean(),
      parentSha256AtCreation: z.string().regex(HEX64),
    })
    .optional(),
  createdBy: z.strictObject({
    kind: z.enum(['llm', 'human', 'tool']),
    id: z.string().min(1),
  }),
  evidenceIds: z.array(z.string()).default([]),
  license: z
    .strictObject({
      inherits: z.boolean(),
      notes: z.string().optional(),
    })
    .optional(),
  synthetic: z.boolean(),
  createdAt: z.string().min(1),
});

export const DerivedIndexSchema = z.strictObject({
  schema: z.literal('derived-index/0'),
  version: z.number().int().nonnegative().default(0),
  updatedAt: z.string().optional(),
  ffmpeg: z.string().optional(),
  assets: z.record(z.string(), DerivedAssetSchema).default({}),
});

export const ProposalEntrySchema = z.strictObject({
  proposalId: z.string().min(1),
  status: z.enum(PROPOSAL_STATUSES),
  decidedBy: z.string().optional(),
  decidedAt: z.string().optional(),
  because: z.string().optional(),
  derivedIds: z.array(z.string()).default([]),
  updatedAt: z.string().min(1),
});

export const ProposalIndexSchema = z.strictObject({
  schema: z.literal('range-proposal-index/0'),
  updatedAt: z.string().optional(),
  proposals: z.record(z.string(), ProposalEntrySchema).default({}),
});

/** @typedef {import('zod').infer<typeof RangeRefSchema>} RangeRef */
/** @typedef {import('zod').infer<typeof RangeProposalSchema>} RangeProposal */
/** @typedef {import('zod').infer<typeof DerivedAssetSchema>} DerivedAsset */
/** @typedef {import('zod').infer<typeof DerivedIndexSchema>} DerivedIndex */
/** @typedef {import('zod').infer<typeof ProposalIndexSchema>} ProposalIndex */
/** @typedef {z.infer<typeof BOUNDARY_MODES>} BoundaryMode */
/** @typedef {z.infer<typeof RANGE_CLAIMS>} RangeClaim */
/** @typedef {z.infer<typeof PROPOSAL_STATUSES>} ProposalStatus */

/**
 * @param {number} value
 * @returns {number}
 */
function roundMs(value) {
  return Math.round(value * 1000) / 1000;
}

/**
 * Normalize a requested range to milliseconds, then snap it to whole frames.
 * `t0` floors and `t1` ceils so the half-open span covers every frame the
 * request touches; an edge that moves more than half a frame means the request
 * was not frame-aligned and is flagged.
 * @param {{ t0: number, t1: number, duration?: number, fps?: number, mode?: BoundaryMode, minSeconds?: number }} input
 * @returns {{ t0: number, t1: number, frames?: { t0: number, t1: number, fps: number, deltaMs: number }, boundary: { mode: BoundaryMode, confidence: 'estimated', warnings: string[] } }}
 */
export function normalizeRange({ t0, t1, duration, fps, mode = 'frame', minSeconds = RANGE_MIN_SECONDS }) {
  if (typeof t0 !== 'number' || typeof t1 !== 'number' || !Number.isFinite(t0) || !Number.isFinite(t1)) {
    throw new RangeValueError('invalid-range', 't0 and t1 are required, finite seconds');
  }
  if (!BOUNDARY_MODES.includes(/** @type {any} */ (mode))) {
    throw new RangeValueError('invalid-range', `unknown boundary mode: ${mode}`);
  }
  if (t0 < 0) throw new RangeValueError('invalid-range', `t0 must be >= 0, got ${t0}`);
  if (!(t1 > t0)) throw new RangeValueError('invalid-range', `t1 (${t1}s) must be greater than t0 (${t0}s)`);
  if (duration != null && Number.isFinite(duration) && t1 > duration + 0.0005) {
    throw new RangeValueError('invalid-range', `t1 (${t1}s) exceeds the source duration (${duration}s)`);
  }
  if (t1 - t0 < minSeconds - 1e-9) {
    throw new RangeValueError('range-too-short', `range ${t1 - t0}s is shorter than the ${minSeconds}s minimum`);
  }

  const askedT0 = roundMs(t0);
  const askedT1 = roundMs(t1);
  if (!fps || !Number.isFinite(fps) || fps <= 0) {
    return { t0: askedT0, t1: askedT1, boundary: { mode, confidence: 'estimated', warnings: [] } };
  }

  const frame0 = Math.floor(askedT0 * fps + 1e-9);
  const frame1 = Math.ceil(askedT1 * fps - 1e-9);
  let alignedT0 = roundMs(frame0 / fps);
  let alignedT1 = roundMs(frame1 / fps);
  if (duration != null && Number.isFinite(duration) && alignedT1 > duration) alignedT1 = roundMs(duration);

  const deltaMs = Math.round((alignedT0 - askedT0) * 1000);
  const deltaEndMs = Math.round((alignedT1 - askedT1) * 1000);
  const halfFrameMs = 500 / fps;
  const warnings = [];
  if (Math.abs(deltaMs) > halfFrameMs + 1e-6 || Math.abs(deltaEndMs) > halfFrameMs + 1e-6) {
    warnings.push('range-not-frame-aligned');
  }

  return {
    t0: alignedT0,
    t1: alignedT1,
    frames: { t0: frame0, t1: frame1, fps, deltaMs },
    boundary: { mode, confidence: 'estimated', warnings },
  };
}

/**
 * Identity of a derived asset: the parent, the exact millisecond span, and the
 * recipe. Encoder versions may change bytes, but not the identity.
 * @param {{ parentSha256: string, t0: number, t1: number, recipe: { id: string, version: number, params?: Record<string, unknown> } }} input
 * @returns {string} lowercase hex
 */
export function derivationKey({ parentSha256, t0, t1, recipe }) {
  const parent = String(parentSha256).toLowerCase();
  if (!HEX64.test(parent)) throw new RangeValueError('invalid-source', 'parentSha256 must be 64 lowercase hex characters');
  if (!recipe || typeof recipe.id !== 'string' || !recipe.id) {
    throw new RangeValueError('invalid-source', 'recipe.id is required');
  }
  const ms0 = Math.round(t0 * 1000);
  const ms1 = Math.round(t1 * 1000);
  const params = stableStringify(recipe.params ?? {});
  return sha256Hex(`${parent}\0${ms0}\0${ms1}\0${recipe.id}@${recipe.version}\0${params}`);
}

/**
 * @param {string} key
 * @returns {string}
 */
export function derivedId(key) {
  return `drv_${key.slice(0, 16)}`;
}
