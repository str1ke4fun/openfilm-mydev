// `openfilm.look` tree v1. The tree is the source of truth for a color treatment;
// a LUT is a baked leaf. Ops are ordered; the anchor is a first-class field.
import { z } from 'zod';

export const AnchorSchema = z.strictObject({
  id: z.literal('canonical-neutral-v1'),
  version: z.literal(1),
  params: z.strictObject({
    wb: z.tuple([z.number(), z.number(), z.number()]),
    desat: z.number().positive(),
    // Compact luma quantile table (linear light), evenly spaced in p.
    luma: z.array(z.number().min(0)).min(9),
    measured: z.record(z.string(), z.unknown()).optional(),
  }),
});

const ChannelMixOp = z.strictObject({
  op: z.literal('channelMix'),
  rows: z.array(z.array(z.number()).length(4)).length(3),
});

const ExposureOp = z.strictObject({
  op: z.literal('exposure'),
  value: z.number(),
});

const ContrastOp = z.strictObject({
  op: z.literal('contrast'),
  value: z.number().positive(),
});

const SaturationOp = z.strictObject({
  op: z.literal('saturation'),
  value: z.number().nonnegative(),
});

const ToneCurveOp = z
  .strictObject({
    op: z.literal('toneCurve'),
    points: z.number().int().min(2),
    all: z.array(z.number()).optional(),
    r: z.array(z.number()).optional(),
    g: z.array(z.number()).optional(),
    b: z.array(z.number()).optional(),
  })
  .refine((v) => Boolean(v.all || (v.r && v.g && v.b)), {
    message: 'toneCurve needs `all` or all of `r`, `g`, `b`',
  });

const Lut1dOp = z
  .strictObject({
    op: z.literal('lut1d'),
    size: z.number().int().min(2),
    r: z.array(z.number()),
    g: z.array(z.number()),
    b: z.array(z.number()),
  })
  .refine((v) => v.r.length === v.size && v.g.length === v.size && v.b.length === v.size, {
    message: 'lut1d channel tables must match `size`',
  });

const Lut3dOp = z
  .strictObject({
    op: z.literal('lut3d'),
    size: z.number().int().min(2),
    data: z.array(z.number()),
  })
  .refine((v) => v.data.length === v.size ** 3 * 3, {
    message: 'lut3d data must contain size^3 * 3 values',
  });

export const OpSchema = z.discriminatedUnion('op', [
  ChannelMixOp,
  ExposureOp,
  ContrastOp,
  SaturationOp,
  ToneCurveOp,
  Lut1dOp,
  Lut3dOp,
]);

const LabPoint = z.strictObject({ L: z.number(), a: z.number(), b: z.number() });

// Tree semantics (SPEC-012 §5.4): measurements of what the tree does, made by the evaluator.
// A generator change invalidates old annotations; the field is part of the contract.
export const LookAnnotationsSchema = z.strictObject({
  generator: z.string().min(1),
  blackPoint: LabPoint,
  midGrayL: z.number(),
  whitePoint: LabPoint,
  bands: z.strictObject({ shadow: LabPoint, mid: LabPoint, high: LabPoint }),
  localChromaGains: z.strictObject({ red: z.number(), green: z.number(), blue: z.number() }),
  mixLeak: z.number(),
  saturation: z.number(),
});

// What the source measured, not what the tree does. Nullable so an absent number stays absent.
export const LookSourceStatsSchema = z.strictObject({
  generator: z.string().min(1),
  Lp5: z.number().nullable(),
  Lp50: z.number().nullable(),
  Lp95: z.number().nullable(),
  contrast: z.number().nullable(),
  chromaP50: z.number().nullable(),
});

export const LookTreeSchema = z.strictObject({
  kind: z.literal('openfilm.look'),
  version: z.literal(1),
  id: z.string().min(1),
  space: z.literal('srgb'),
  amount: z.number().min(0).max(1),
  anchor: AnchorSchema,
  source: z.record(z.string(), z.unknown()).optional(),
  ops: z.array(OpSchema),
  assets: z.array(z.record(z.string(), z.unknown())).default([]),
  annotations: LookAnnotationsSchema.optional(),
  sourceStats: LookSourceStatsSchema.optional(),
  confidence: z.record(z.string(), z.unknown()).optional(),
  untested: z.array(z.string()).default([]),
});

/** @typedef {import('zod').infer<typeof LookAnnotationsSchema>} LookAnnotations */
/** @typedef {import('zod').infer<typeof LookSourceStatsSchema>} LookSourceStats */
/** @typedef {import('zod').infer<typeof LookTreeSchema>} LookTree */
/** @typedef {import('zod').infer<typeof OpSchema>} LookOp */

/**
 * @param {unknown} value
 * @returns {LookTree}
 */
export function parseLookTree(value) {
  return LookTreeSchema.parse(value);
}
