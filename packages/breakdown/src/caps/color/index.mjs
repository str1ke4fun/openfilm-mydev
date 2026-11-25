// Color capability registration. Adding a capability is one file plus one line.
import { statsCapability } from './stats.mjs';
import { paletteCapability } from './palette.mjs';
import { anchorCapability } from './anchor.mjs';
import { fitTreeCapability } from './fit-tree.mjs';
import { evaluateCapability } from './evaluate.mjs';
import { annotateCapability } from './annotate.mjs';
import { bakeLutCapability } from './bake-lut.mjs';
import { coverageCapability } from './coverage.mjs';
import { stabilityCapability } from './stability.mjs';
import { shotsCapability } from './shots.mjs';

/** @type {import('../../registry.mjs').Capability[]} */
export const colorCapabilities = [
  statsCapability,
  paletteCapability,
  anchorCapability,
  fitTreeCapability,
  evaluateCapability,
  annotateCapability,
  bakeLutCapability,
  coverageCapability,
  stabilityCapability,
  shotsCapability,
];

/**
 * Caps that belong to the cheap material card. `anchor` is card-grade too: it is
 * the only source of `labels.cast`, and hosts read warmth from it.
 */
export const colorCardCaps = ['shots', 'stats', 'palette', 'anchor'];

/**
 * @param {import('../../registry.mjs').Registry} registry
 */
export function registerColorCapabilities(registry) {
  for (const cap of colorCapabilities) registry.register(cap);
  return registry;
}
