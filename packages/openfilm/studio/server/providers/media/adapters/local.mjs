// @ts-check
/**
 * Local services as an adapter: the work happens on this computer, so there is no remote address to call. The runtime
 * supplies a `localRun` hook (the local model runner, wired in Task 5); without one the adapter says `unsupported`
 * rather than pretending a run happened.
 */
import { MediaError } from '../errors.mjs';

/** @typedef {import('../types.mjs').MediaProvider} MediaProvider */

/** @type {import('../types.mjs').MediaAdapter} */
export default {
  api: 'local',
  capabilities: ['asr', 'cutout', 'image'],

  async run(provider, verb, args, ctx) {
    const localRun = /** @type {any} */ (ctx).localRun;
    if (typeof localRun === 'function') {
      return localRun({ provider, verb, args, ctx });
    }
    if (typeof provider.command === 'string' && provider.command) {
      throw new MediaError('unsupported', `The local command for "${provider.id}" is not wired to the media adapter yet.`);
    }
    return /** @type {any} */ ({ code: 'unsupported' });
  },

  async refresh() {
    return [];
  },

  async probe() {
    /* there is no free remote endpoint to ask: only the local runner knows, so do not claim a result */
    return { status: 'unknown', checkedAt: Date.now(), source: 'local' };
  },
};
