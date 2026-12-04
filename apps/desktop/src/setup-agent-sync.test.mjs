/** After first-run setup finishes, the chat selects the agent and model Setup just wrote. */
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// Run the real store with its native bridge replaced; the sync glue and the roster calls it makes are under test.
const bridgeSource = 'export const desktopBridge = () => globalThis.setupSyncTestBridge;';
const sessionsSource = 'export const forgetLocalAgentSessions = () => {};';
const storeUrl = new URL('../chat/src/state/local-agent-store.ts', import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    const source = specifier === '@/lib/desktop-bridge'
      ? bridgeSource
      : specifier === '@/lib/local-agent-run'
        ? sessionsSource
        : null;
    if (source) return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    /* the chat's sync imports the store by its alias; resolve it to the same module instance the test inspects */
    if (specifier === '@/state/local-agent-store') return { url: storeUrl, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { useLocalAgents } = await import('@/state/local-agent-store');
const { syncChatFromSetup } = await import('../chat/src/lib/setup-agent-sync.ts');

function harness(t) {
  const calls = [];
  const previousWindow = globalThis.window;
  globalThis.window = { localStorage: { getItem: () => null, setItem() {} } };
  globalThis.setupSyncTestBridge = {
    agents: {
      list: async () => null,
      onChange: () => {},
      setShown: (...args) => { calls.push(['setShown', ...args]); return Promise.resolve(); },
      connect: (...args) => { calls.push(['connect', ...args]); return Promise.resolve(); },
    },
    setup: { setDefaultAgent: (...args) => { calls.push(['setDefaultAgent', ...args]); return Promise.resolve(); } },
  };
  useLocalAgents.setState({ picked: 'claude', prefs: {}, options: {}, hydrated: false, roster: null, optionsError: {}, reportedRevision: {} });
  t.after(() => {
    globalThis.window = previousWindow;
    delete globalThis.setupSyncTestBridge;
  });
  return { store: useLocalAgents, calls };
}

test("a model platform write selects that harness and starts the chat on its model", async (t) => {
  const h = harness(t);
  syncChatFromSetup({ ok: true, destination: 'model-platform', harnessId: 'claude', model: 'claude-opus-4-5' });
  const state = h.store.getState();
  assert.equal(state.picked, 'claude');
  assert.deepEqual(state.prefs, { claude: { model: 'claude-opus-4-5' } });
  assert.deepEqual(h.calls, [
    ['setShown', 'claude', true],
    /* Claude Code starts disconnected: switching it on is not enough to make it usable */
    ['connect', 'claude'],
    ['setDefaultAgent', 'claude'],
  ]);
});

test("WorkBuddy's built-in model selects the own-key agent and its stored model, with nothing to connect", async (t) => {
  const h = harness(t);
  syncChatFromSetup({ ok: true, destination: 'workbuddy-builtin', harnessId: 'workbuddy', model: 'deepseek-chat', modelId: 'own-1' });
  assert.equal(h.store.getState().picked, 'byok');
  assert.deepEqual(h.store.getState().prefs, { byok: { model: 'own-1' } });
  assert.deepEqual(h.calls, [['setShown', 'byok', true], ['setDefaultAgent', 'workbuddy']]);
});

test("a DSH profile selects the DSH agent and its model as the ACP menu names it", async (t) => {
  const h = harness(t);
  syncChatFromSetup({ ok: true, destination: 'dsh-existing', harnessId: 'deepseek', profileId: 'work', providerId: 'fish', model: 'grok-4' });
  assert.equal(h.store.getState().picked, 'deepseek');
  assert.deepEqual(h.store.getState().prefs, { deepseek: { model: '["fish","grok-4"]' } });
  assert.deepEqual(h.calls, [
    ['setShown', 'deepseek', true],
    ['connect', 'deepseek'],
    ['setDefaultAgent', 'deepseek'],
  ]);
});

test('a setup that wrote nothing the chat uses leaves the chat as it was', async (t) => {
  const h = harness(t);
  syncChatFromSetup({ ok: false, destination: 'openfilm-byok', modelId: 'own-1' });
  const state = h.store.getState();
  assert.equal(state.picked, 'claude');
  assert.deepEqual(state.prefs, {});
  assert.deepEqual(h.calls, []);
});
