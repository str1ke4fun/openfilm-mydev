// `color-card/0`: the clip-level color card (SPEC-012 §5.5). A coarse projection of a material card:
// measurements and a small controlled vocabulary, never style words. Tags are nullable where the
// measurement behind them is absent — a missing number is not a neutral one.
import { z } from 'zod';
import { CoverageSchema } from './card.mjs';

export const LevelSchema = z.enum(['low', 'mid', 'high']);
export const CastNameSchema = z.enum(['neutral', 'warm', 'cool', 'magenta', 'green']);
export const HueSharesSchema = z.strictObject({
  warm: z.number(),
  green: z.number(),
  cool: z.number(),
  magenta: z.number(),
});

export const COLOR_CARD_WARNINGS = /** @type {const} */ ([
  'sparse-highlights',
  'near-neutral',
  'mixed-shots',
  'single-shot',
  'magenta-dominant',
  'flat-highlight-curve',
  'ambiguous-transfer',
]);
export const ColorCardWarningSchema = z.enum(COLOR_CARD_WARNINGS);

const ZoneABSchema = z.tuple([z.number(), z.number()]);

export const ColorCardSchema = z.strictObject({
  schema: z.literal('color-card/0'),
  source: z.strictObject({
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    duration: z.number().nonnegative(),
  }),
  tech: z.record(z.string(), z.unknown()).optional(),
  sample: z
    .strictObject({
      frames: z.number().int().nonnegative(),
      size: z.tuple([z.number().int().positive(), z.number().int().positive()]).optional(),
      stride: z.number().int().positive().optional(),
    })
    .optional(),
  signature: z.strictObject({
    Lp5: z.number().nullable(),
    Lp50: z.number().nullable(),
    Lp95: z.number().nullable(),
    contrast: z.number().nullable(),
    chromaP50: z.number().nullable(),
    chromaP90: z.number().nullable(),
    shadowAB: ZoneABSchema.nullable(),
    midAB: ZoneABSchema.nullable(),
    highAB: ZoneABSchema.nullable(),
    hueShares: HueSharesSchema.nullable(),
  }),
  palette: z.array(z.unknown()).optional(),
  shots: z
    .strictObject({
      cuts: z.number().int().nonnegative(),
      medianSeconds: z.number().nonnegative(),
    })
    .optional(),
  tags: z.strictObject({
    key: LevelSchema.nullable(),
    contrast: LevelSchema.nullable(),
    saturation: LevelSchema.nullable(),
    cast: z.strictObject({
      shadow: CastNameSchema.nullable(),
      mid: CastNameSchema.nullable(),
      high: CastNameSchema.nullable(),
    }),
    hue: HueSharesSchema.nullable(),
  }),
  warnings: z.array(ColorCardWarningSchema),
  coverage: CoverageSchema,
  costMs: z.number().nonnegative(),
});

/** @typedef {import('zod').infer<typeof ColorCardSchema>} ColorCard */

/** @param {unknown} value @returns {ColorCard} */
export function parseColorCard(value) {
  return ColorCardSchema.parse(value);
}
