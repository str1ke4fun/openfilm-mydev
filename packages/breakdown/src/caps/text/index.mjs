// Text capability registration. Text caps read `frame` metadata from a host
// provider; they never decode or render by themselves.
import { ocrCapability } from './ocr.mjs';
import { packagingCapability } from './packaging.mjs';

/** @type {import('../../registry.mjs').Capability[]} */
export const textCapabilities = [ocrCapability, packagingCapability];

/**
 * @param {import('../../registry.mjs').Registry} registry
 */
export function registerTextCapabilities(registry) {
  for (const cap of textCapabilities) registry.register(cap);
  return registry;
}
