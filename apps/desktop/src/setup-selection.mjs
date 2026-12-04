/**
 * Which of the chat's agents a finished first-run setup should select, and which model it should start on.
 *
 * The wizard writes a provider to one destination (src/provider-apply.mjs); this maps that write back to the agent the
 * chat actually talks to: an own key (`byok`) for WorkBuddy's built-in models and OpenFilm's key store, DSH's agent
 * (`deepseek`) for its overlay and profiles, and the harness itself when its own configuration file was written.
 * Reads no Electron module, so `node --test` can use it.
 */

/** Destinations whose provider the chat uses through one of its own agents. */
const AGENT_BY_DESTINATION = Object.freeze({
  'workbuddy-builtin': 'byok',
  'openfilm-byok': 'byok',
  'dsh-existing': 'deepseek',
  'openfilm-overlay': 'deepseek',
});

const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

/**
 * The chat agent and model a successful apply result selects; null when it wrote something the chat has no agent for.
 * An own key's model is its stored id (the menu lists ids), falling back to the model's name for results from before
 * each own model had an id. DSH's menu lists a model as the JSON pair `[provider id, model]` its ACP session reports.
 * @param {{ ok?: boolean, destination?: string, harnessId?: string, providerId?: string, model?: string, modelId?: string } | null | undefined} result
 * @returns {{ agent: 'byok' | 'deepseek' | 'claude' | 'codex', model?: string, harnessId?: string } | null}
 */
export function setupSelection(result) {
  if (!result || result.ok !== true) return null;
  const harnessId = text(result.harnessId);

  if (result.destination === 'model-platform') {
    if (result.harnessId !== 'claude' && result.harnessId !== 'codex') return null;
    const model = text(result.model);
    return { agent: result.harnessId, ...(model ? { model } : {}), harnessId: result.harnessId };
  }

  const agent = AGENT_BY_DESTINATION[result.destination];
  if (!agent) return null;
  const named = text(agent === 'byok' ? result.modelId ?? result.model : result.model);
  const providerId = text(result.providerId);
  const model = agent === 'deepseek' && named && providerId ? JSON.stringify([providerId, named]) : named;
  return { agent, ...(model ? { model } : {}), ...(harnessId ? { harnessId } : {}) };
}
