/**
 * The IPC around the model platform (src/model-platform.mjs): list the harnesses' profiles, switch, add/edit/delete,
 * set a key, probe, import. Errors come back as `{ ok: false, code, error }`; no key is ever in a result.
 *
 *   desktop:models:list                     → { version, harnesses, imported }
 *   desktop:models:switch  { harness, id }  → { ok, list?, file?, backup? }
 *   desktop:models:save    { profile }      → { ok, profile?, list? }
 *   desktop:models:delete  { harness, id }  → { ok, list? }
 *   desktop:models:set-key { harness, id, key } → { ok, list? }
 *   desktop:models:probe   { harness, id }  → { ok, status?, latencyMs?, error? }
 *   desktop:models:import  { source: 'cc-switch' | 'current', harness? } → { ok, count?, profile? }
 *   desktop:models:import-dsh                              → { ok, count?, added?, list? }
 */
export function registerModelPlatformIpc(ipcMain, { models, trusted }) {
  const handle = (channel, fn) => ipcMain.handle(channel, async (event, options) => {
    if (!trusted(event)) throw new Error('not the page');
    try {
      return await fn(options ?? {});
    } catch (e) {
      const error = e instanceof Error ? e : new Error(String(e));
      return { ok: false, code: /** @type {{ code?: string }} */ (e)?.code ?? 'failed', error: error.message };
    }
  });

  handle('desktop:models:list', () => models.list());
  handle('desktop:models:switch', (opts) => models.switchProfile(opts.harness, opts.id));
  handle('desktop:models:use-dsh', (opts) => models.switchDshProvider(opts.profileId, opts.providerId, opts.model));
  handle('desktop:models:save', (opts) => models.saveProfile(opts.profile ?? opts));
  handle('desktop:models:delete', (opts) => models.deleteProfile(opts.harness, opts.id));
  handle('desktop:models:set-key', (opts) => models.setKey(opts.harness, opts.id, opts.key));
  handle('desktop:models:probe', (opts) => models.probe(opts.harness, opts.id));
  handle('desktop:models:import', (opts) => (opts.source === 'current' ? models.importCurrent(opts.harness) : models.importCcSwitch()));
  handle('desktop:models:import-dsh', () => models.importDshProviders());
}
