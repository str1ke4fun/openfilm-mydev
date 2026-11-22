/**
 * The first-run readiness panel's IPC and the small state behind it. Each harness is checked independently; one that
 * throws is a `failed` row, never a failed panel. Dismissals and the default agent are kept in `readiness.json`, so
 * they survive a restart (unlike the chat's in-memory `lastAgent`).
 *
 *   desktop:setup:read          → { ok, rows, defaultAgent, dismissed, ready, checkedAt }
 *   desktop:setup:check         → the same, probing every harness again
 *   desktop:setup:dismiss       { id } → { ok, rows, … }
 *   desktop:setup:default-agent { id | null } → { ok, defaultAgent }
 *
 * Reads no Electron module, so `node --test` can use it.
 */
import { aggregate, createReadiness } from './setup-status.mjs';
import { redact } from './harness-profile.mjs';

/**
 * @param {{ dataDir: string, harnesses?: Array<{ id: string, label?: string }>,
 *           detect?: (id: string) => Promise<any>, readiness?: ReturnType<typeof createReadiness> }} options
 */
export function createSetup({ dataDir, harnesses = [{ id: 'deepseek', label: 'DeepSeek Harness' }], detect = async () => ({ found: false }), readiness = createReadiness({ dataDir }) }) {
  let checks = 0;

  async function panel() {
    const kept = readiness.read();
    const detections = [];
    for (const harness of harnesses) {
      let input;
      try {
        input = (await detect(harness.id)) ?? {};
      } catch (e) {
        input = { found: true, failed: true, error: e instanceof Error ? e.message : String(e) };
      }
      detections.push({ id: harness.id, label: harness.label ?? harness.id, ...input });
    }
    return { ok: true, ...aggregate(detections, kept), checkedAt: ++checks };
  }

  return {
    read: panel,
    check: panel,
    async dismiss(id) {
      readiness.dismiss(id);
      return panel();
    },
    async setDefaultAgent(id) {
      const state = readiness.setDefaultAgent(id);
      return { ok: true, defaultAgent: state.defaultAgent };
    },
    /** For callers that need the readiness file itself (tests, diagnostics). */
    readiness,
  };
}

/**
 * Register the setup channels, under the same trusted-sender rule as the rest of the page's.
 * @param {{ handle: Function }} ipcMain
 * @param {{ setup: ReturnType<typeof createSetup>, trusted: (event: any) => boolean }} options
 */
export function registerSetupIpc(ipcMain, { setup, trusted }) {
  const handle = (channel, fn) => ipcMain.handle(channel, async (event, opts) => {
    if (!trusted(event)) throw new Error('not the page');
    try {
      return await fn(opts ?? {});
    } catch (e) {
      return { ok: false, code: e?.code ?? 'failed', error: redact(e instanceof Error ? e.message : String(e)) };
    }
  });
  handle('desktop:setup:read', () => setup.read());
  handle('desktop:setup:check', () => setup.check());
  handle('desktop:setup:dismiss', (opts) => setup.dismiss(opts?.id));
  handle('desktop:setup:default-agent', (opts) => setup.setDefaultAgent(opts?.id ?? null));
}
