// Frame/PCM collection helpers shared by the engine and capabilities.

/**
 * @param {import('./providers/types.mjs').FrameProvider} provider
 * @param {import('./schema/source.mjs').SourceRef} source
 * @param {object} [opts]
 * @returns {Promise<import('./providers/types.mjs').Frame[]>}
 */
export async function collectFrames(provider, source, opts = {}) {
  /** @type {import('./providers/types.mjs').Frame[]} */
  const out = [];
  const max = /** @type {{max?: number}} */ (opts).max;
  for await (const frame of provider.frames(source, opts)) {
    out.push(frame);
    if (max != null && out.length >= max) break;
  }
  return out;
}
