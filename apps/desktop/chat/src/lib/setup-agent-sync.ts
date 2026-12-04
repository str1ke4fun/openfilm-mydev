/**
 * What the chat takes from a finished first-run setup: the agent and model Setup wrote become the composer's.
 *
 * The wizard writes a provider to one destination (src/provider-apply.mjs); this selects the agent the chat talks to
 * through it (src/setup-selection.mjs), switches it on in the menu, connects it when it is one of the person's own
 * agents, and starts it on the model that was written. The roster's events update the menu behind it.
 */
import type { ApplyResult } from '@/lib/setup-wizard';
import { desktopBridge } from '@/lib/desktop-bridge';
import { useLocalAgents } from '@/state/local-agent-store';
import { setupSelection } from '../../../src/setup-selection.mjs';

export function syncChatFromSetup(answer: ApplyResult): void {
  const selection = setupSelection(answer);
  if (!selection) return;
  const agents = useLocalAgents.getState();
  agents.hydrate();
  agents.pick(selection.agent);
  if (selection.model) agents.setPref(selection.agent, 'model', selection.model);
  agents.noteSetupChoice({ agent: selection.agent, ...(selection.model ? { model: selection.model } : {}) });
  const bridge = desktopBridge();
  /* switch it on in the menu; the person's own agents also need connecting here (Claude Code starts disconnected) */
  const shown = Promise.resolve(bridge?.agents?.setShown?.(selection.agent, true)).catch(() => null);
  if (selection.agent !== 'byok') void Promise.resolve(bridge?.agents?.connect?.(selection.agent)).catch(() => null);
  /* once it is on, its catalogue reports that model first: the menu's own names replace the placeholder sooner */
  if (selection.model) void shown.then(() => bridge?.agents?.refreshModels?.(selection.agent, { model: selection.model })).catch(() => null);
  void agents.refresh();
  if (selection.harnessId) void Promise.resolve(bridge?.setup?.setDefaultAgent?.(selection.harnessId)).catch(() => null);
}
