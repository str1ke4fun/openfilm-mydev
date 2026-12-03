/**
 * The first-run readiness panel's IPC and the small state behind it. Each harness is checked independently; one that
 * throws is a `failed` row, never a failed panel. Dismissals and the default agent are kept in `readiness.json`, so
 * they survive a restart (unlike the chat's in-memory `lastAgent`).
 *
 *   desktop:setup:read          → { ok, rows, defaultAgent, dismissed, ready, checkedAt }
 *   desktop:setup:check         → the same, probing every harness again
 *   desktop:setup:dismiss       { id } → { ok, rows, … }
 *   desktop:setup:default-agent { id | null } → { ok, defaultAgent }
 *   desktop:setup:scan          { deep? } → { ok, report }
 *   desktop:setup:start         { id } → { ok } (the person asked first; this only does it)
 *   desktop:setup:models        { baseURL, api, key? } → { ok, models } (asked of the provider itself)
 *   desktop:setup:configure     the wizard's draft → the apply router's result
 *   desktop:setup:complete      → { ok, onboardedAt }
 *   desktop:setup:dismiss-wizard → { ok, wizardDismissedAt }
 *   desktop:setup:open          → { ok, open, preselect } (whether the wizard should show, and on what)
 *
 * Reads no Electron module, so `node --test` can use it.
 */
import { HARNESS_IDS } from './harness-discovery.mjs';
import { shouldAutoOpen } from './setup-flow.mjs';
import { aggregate, createReadiness } from './setup-status.mjs';
import { redact } from './harness-profile.mjs';

/**
 * The wizard opened from a command line (`--setup`, `--setup=<id>`) or the environment (`OPENFILM_SETUP=<id>`).
 * Only a harness the scan knows is taken as a preselection; anything else just opens the wizard.
 * @param {readonly string[]} argv @param {Record<string, string | undefined>} env
 */
export function setupRequest(argv = [], env = {}) {
  const args = Array.isArray(argv) ? argv.map(String) : [];
  const at = args.findIndex((arg) => arg === '--setup' || arg.startsWith('--setup='));
  const asked = typeof env.OPENFILM_SETUP === 'string' && env.OPENFILM_SETUP !== '' ? true : at >= 0;
  if (!asked) return { requested: false, id: null };
  const raw = typeof env.OPENFILM_SETUP === 'string' && env.OPENFILM_SETUP !== ''
    ? env.OPENFILM_SETUP
    : (at >= 0 ? (args[at].includes('=') ? args[at].slice('--setup='.length) : args[at + 1] ?? '') : '');
  const id = raw.trim().toLowerCase();
  return { requested: true, id: HARNESS_IDS.includes(id) ? id : null };
}

/**
 * @param {{ dataDir: string, harnesses?: Array<{ id: string, label?: string }>,
 *           detect?: (id: string) => Promise<any>, readiness?: ReturnType<typeof createReadiness>,
 *           discovery?: { scan(options: { deep: boolean }): Promise<any> } | null,
 *           apply?: { apply(draft: any): Promise<any> } | null,
 *           modelList?: { list(input: { baseURL?: string, api?: string, key?: string }): Promise<any> } | null,
 *           startHarness?: ((id: string) => Promise<any>) | null,
 *           request?: { requested: boolean, id: string | null }, now?: () => Date }} options
 */
export function createSetup({
  dataDir, harnesses = [{ id: 'deepseek', label: 'DeepSeek Harness' }], detect = async () => ({ found: false }),
  readiness = createReadiness({ dataDir }), discovery = null, apply = null, modelList = null, startHarness = null,
  request = { requested: false, id: null }, now = () => new Date(),
}) {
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
    /** The same report the launcher's `--scan` prints: every harness, its state and where a key could go. */
    async scan({ deep = true } = {}) {
      if (!discovery) return { ok: false, code: 'unsupported', error: 'This build cannot scan for harnesses.' };
      try {
        return { ok: true, report: await discovery.scan({ deep: Boolean(deep) }) };
      } catch (e) {
        return { ok: false, code: 'scan-failed', error: redact(e instanceof Error ? e.message : String(e)) };
      }
    },
    /** Start an installed harness's application, after the person said yes. */
    async start(id) {
      if (!startHarness) return { ok: false, code: 'unsupported', error: 'This build cannot start that program.' };
      try {
        const result = await startHarness(String(id ?? ''));
        return { ok: result?.ok !== false, started: result?.ok !== false,
          ...(result?.ok === false ? { code: result.code ?? 'failed', error: redact(result.error ?? 'The program did not start.') } : {}) };
      } catch (e) {
        return { ok: false, code: 'failed', error: redact(e instanceof Error ? e.message : String(e)) };
      }
    },
    /** The models the service at that address says it serves, so the person picks one instead of typing it. */
    async listModels(input = {}) {
      if (!modelList) return { ok: false, code: 'unsupported', error: 'This build cannot ask a provider for its models.' };
      try {
        return await modelList.list({ baseURL: input?.baseURL, api: input?.api, key: input?.key });
      } catch (e) {
        return { ok: false, code: 'failed', error: redact(e instanceof Error ? e.message : String(e)) };
      }
    },
    /** Write the wizard's baseURL + key wherever the person chose. The router checks and redacts. */
    async configure(draft = {}) {
      if (!apply) return { ok: false, code: 'unsupported', error: 'This build cannot write a provider.' };
      return apply.apply(draft);
    },
    /** The wizard should open by itself on a blank chat, or because a command line asked for it. */
    open() {
      const state = readiness.read();
      return { ok: true, open: Boolean(request?.requested) || shouldAutoOpen(state, now().getTime()),
        preselect: request?.id ?? null, onboardedAt: state.onboardedAt ?? null };
    },
    async complete() {
      const state = readiness.complete(now());
      return { ok: true, onboardedAt: state.onboardedAt };
    },
    async dismissWizard() {
      const state = readiness.dismissWizard(now());
      return { ok: true, wizardDismissedAt: state.wizardDismissedAt };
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
  handle('desktop:setup:scan', (opts) => setup.scan({ deep: opts?.deep !== false }));
  handle('desktop:setup:start', (opts) => setup.start(opts?.id));
  handle('desktop:setup:models', (opts) => setup.listModels(opts));
  handle('desktop:setup:configure', (opts) => setup.configure(opts));
  handle('desktop:setup:complete', () => setup.complete());
  handle('desktop:setup:dismiss-wizard', () => setup.dismissWizard());
  handle('desktop:setup:open', () => setup.open());
}
