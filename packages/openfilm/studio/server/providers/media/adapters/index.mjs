// @ts-check
/**
 * The adapters a flat provider can choose with its `api` (contract §4.4/§10.1).
 *
 * An adapter is code, never configuration: it reads the same flat provider entry and speaks one protocol. A provider
 * whose `api` has no adapter is reported as `unsupported-api`, not silently skipped.
 */
import openaiMedia from './openai-media.mjs';
import falQueue from './fal-queue.mjs';
import mediaJson from './media-json.mjs';
import local from './local.mjs';

/** @typedef {import('../types.mjs').MediaAdapter} MediaAdapter */

/** Every bundled adapter, by the `api` value that selects it. */
export const mediaAdapters = /** @type {Record<string, MediaAdapter>} */ ({
  'openai-media': openaiMedia,
  'fal-queue': falQueue,
  'media-json': mediaJson,
  local,
});

/**
 * The adapter for an `api`, or a throwable `unsupported-api` error.
 * @param {string} api @returns {MediaAdapter}
 */
export function adapterFor(api) {
  const adapter = mediaAdapters[api];
  if (!adapter) {
    throw Object.assign(new Error(`No media adapter for the "${api}" api.`), { code: 'unsupported-api' });
  }
  return adapter;
}

export default mediaAdapters;
