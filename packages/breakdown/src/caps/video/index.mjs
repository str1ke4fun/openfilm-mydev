// Video capability registration. Video caps target a clip and share the color
// card's frame provider; they are registered beside color, not inside it.
import { shotsCapability } from './shots.mjs';
import { rhythmCapability } from './rhythm.mjs';

/** @type {import('../../registry.mjs').Capability[]} */
export const videoCapabilities = [shotsCapability, rhythmCapability];

/** Caps the default color card runs; it still reads `shots` from this group. */
export const videoCardCaps = ['shots'];

/**
 * @param {import('../../registry.mjs').Registry} registry
 */
export function registerVideoCapabilities(registry) {
  for (const cap of videoCapabilities) registry.register(cap);
  return registry;
}
