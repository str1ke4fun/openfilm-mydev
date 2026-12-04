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

const { agentModelSummary, agentOptions, effectivePrefs, useLocalAgents } = await import('@/state/local-agent-store');
const { syncChatFromSetup } = await import('../chat/src/lib/setup-agent-sync.ts');

/** An agent switched on and ready whose model list is still being probed (the DSH agent right after setup). */
const probingCatalog = { models: [], defaultOrder: [], options: [], byModel: {}, updatedAt: 0, revision: 0, refreshing: true };

/** The catalogue ask is chained on the switch-on; let it run before reading the calls. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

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
      refreshModels: (...args) => { calls.push(['refreshModels', ...args]); return Promise.resolve({ ok: true }); },
    },
    setup: { setDefaultAgent: (...args) => { calls.push(['setDefaultAgent', ...args]); return Promise.resolve(); } },
  };
  useLocalAgents.setState({ picked: 'claude', prefs: {}, options: {}, hydrated: false, roster: null, setupChoice: null, optionsError: {}, reportedRevision: {} });
  t.after(() => {
    globalThis.window = previousWindow;
    delete globalThis.setupSyncTestBridge;
  });
  return { store: useLocalAgents, calls };
}

test("a model platform write selects that harness and starts the chat on its model", async (t) => {
  const h = harness(t);
  syncChatFromSetup({ ok: true, destination: 'model-platform', harnessId: 'claude', model: 'claude-opus-4-5' });
  await settle();
  const state = h.store.getState();
  assert.equal(state.picked, 'claude');
  assert.deepEqual(state.prefs, { claude: { model: 'claude-opus-4-5' } });
  assert.deepEqual(h.calls, [
    ['setShown', 'claude', true],
    /* Claude Code starts disconnected: switching it on is not enough to make it usable */
    ['connect', 'claude'],
    ['setDefaultAgent', 'claude'],
    /* the catalogue reports that model first, so the menu's names replace the placeholder sooner */
    ['refreshModels', 'claude', { model: 'claude-opus-4-5' }],
  ]);
});

test("WorkBuddy's built-in model selects the own-key agent and its stored model, with nothing to connect", async (t) => {
  const h = harness(t);
  syncChatFromSetup({ ok: true, destination: 'workbuddy-builtin', harnessId: 'workbuddy', model: 'deepseek-chat', modelId: 'own-1' });
  await settle();
  assert.equal(h.store.getState().picked, 'byok');
  assert.deepEqual(h.store.getState().prefs, { byok: { model: 'own-1' } });
  assert.deepEqual(h.calls, [
    ['setShown', 'byok', true],
    ['setDefaultAgent', 'workbuddy'],
    ['refreshModels', 'byok', { model: 'own-1' }],
  ]);
});

test("a DSH profile selects the DSH agent and its model as the ACP menu names it", async (t) => {
  const h = harness(t);
  syncChatFromSetup({ ok: true, destination: 'dsh-existing', harnessId: 'deepseek', profileId: 'work', providerId: 'fish', model: 'grok-4' });
  await settle();
  assert.equal(h.store.getState().picked, 'deepseek');
  assert.deepEqual(h.store.getState().prefs, { deepseek: { model: '["fish","grok-4"]' } });
  /* the conversation on screen takes the same agent and model (App.tsx), so the chat runs what was just set up */
  assert.deepEqual(h.store.getState().setupChoice, { agent: 'deepseek', model: '["fish","grok-4"]' });
  assert.deepEqual(h.calls, [
    ['setShown', 'deepseek', true],
    ['connect', 'deepseek'],
    ['setDefaultAgent', 'deepseek'],
    ['refreshModels', 'deepseek', { model: '["fish","grok-4"]' }],
  ]);
});

test('a setup that wrote nothing the chat uses leaves the chat as it was', async (t) => {
  const h = harness(t);
  syncChatFromSetup({ ok: false, destination: 'openfilm-byok', modelId: 'own-1' });
  const state = h.store.getState();
  assert.equal(state.picked, 'claude');
  assert.deepEqual(state.prefs, {});
  assert.equal(state.setupChoice, null);
  assert.deepEqual(h.calls, []);
});

test("the setup's model is the composer's before the agent has reported its list", async (t) => {
  const h = harness(t);
  /* the DSH agent switched on at Done: ready, its catalog still being probed (no model option yet) */
  h.store.setState({ roster: [{ id: 'deepseek', name: 'DeepSeek', shown: true, status: 'ready', catalog: probingCatalog }] });
  syncChatFromSetup({ ok: true, destination: 'dsh-existing', harnessId: 'deepseek', profileId: 'work', providerId: 'fish', model: 'grok-4' });
  const state = h.store.getState();
  const options = agentOptions(state, 'deepseek');
  const model = options?.find((o) => o.category === 'model');
  assert.ok(model, 'the menu offers a model row while the agent has not reported its list');
  assert.equal(model.currentValue, '["fish","grok-4"]');
  assert.deepEqual(agentModelSummary(options, effectivePrefs(state.prefs, 'deepseek', state.roster, options)), { model: 'grok-4', effort: null });
});

test("once the agent reports its list, its names replace the placeholder the setup showed", async (t) => {
  const h = harness(t);
  const pair = '["fish","grok-4"]';
  h.store.setState({
    roster: [{
      id: 'deepseek', name: 'DeepSeek', shown: true, status: 'ready',
      catalog: {
        models: [{ id: pair, name: 'Grok 4', shown: true }], defaultOrder: [pair],
        options: [{ id: 'model', name: 'Model', category: 'model', currentValue: pair, options: [{ value: pair, name: 'Grok 4' }] }],
        byModel: { [pair]: [] }, updatedAt: 1, revision: 1, refreshing: false,
      },
    }],
  });
  syncChatFromSetup({ ok: true, destination: 'dsh-existing', harnessId: 'deepseek', profileId: 'work', providerId: 'fish', model: 'grok-4' });
  const state = h.store.getState();
  const options = agentOptions(state, 'deepseek');
  assert.deepEqual(agentModelSummary(options, effectivePrefs(state.prefs, 'deepseek', state.roster, options)), { model: 'Grok 4', effort: null });
});
