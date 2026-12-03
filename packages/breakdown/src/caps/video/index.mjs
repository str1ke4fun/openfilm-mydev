// Video capability registration. Video caps target a clip and share the color
// card's frame provider; they are registered beside color, not inside it.
import { shotsCapability } from './shots.mjs';
import { rhythmCapability } from './rhythm.mjs';
import { transitionsCapability } from './transitions.mjs';
import { cadenceCapability } from './cadence.mjs';
import { motionCapability } from './motion.mjs';
import { kenburnsCapability } from './kenburns.mjs';
import { compositionCapability } from './composition.mjs';
import { overlaysCapability } from './overlays.mjs';
import { embeddedAssetsCapability } from './embedded-assets.mjs';
import { rangeBoundaryCapability } from './range-boundary.mjs';
import { rangeShotsCapability } from './range-shots.mjs';

/** @type {import('../../registry.mjs').Capability[]} */
export const videoCapabilities = [
  shotsCapability,
  rhythmCapability,
  transitionsCapability,
  cadenceCapability,
  motionCapability,
  kenburnsCapability,
  compositionCapability,
  overlaysCapability,
  embeddedAssetsCapability,
  rangeBoundaryCapability,
  rangeShotsCapability,
];

/** Caps the default color card runs; it still reads `shots` from this group. */
export const videoCardCaps = ['shots'];

/**
 * @param {import('../../registry.mjs').Registry} registry
 */
export function registerVideoCapabilities(registry) {
  for (const cap of videoCapabilities) registry.register(cap);
  return registry;
}
