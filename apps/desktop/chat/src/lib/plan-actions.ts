/**
 * The plan's writes from the chat (SPEC-023 §6.8): answer a question and decide the plan through the shell, keeping
 * the view it answers with; and the message that sends the agent on after a decision.
 *
 * The shell writes the decisions, not the page. The agent is resumed by the chat's own turn path (App's
 * sendPlanResume), with `origin: 'plan'`, so the notice, the log and the resume of its session are the ones a turn
 * always has.
 */
import { translate } from '@/i18n';
import { desktopBridge, type PlanResult } from '@/lib/desktop-bridge';
import { adoptPlanView, refreshProjectPlan } from '@/lib/plan-store';
import type { PlanView } from 'openfilm/plan';

export type PlanAction = 'approve' | 'revise' | 'reject';

export type PlanOutcome = { ok: true; view: PlanView } | { ok: false; message: string };

const ERROR_KEYS: Record<string, string> = {
  'plan-changed': 'plan.error.planChanged',
  'agent-busy': 'plan.error.agentBusy',
  'plan-stale': 'plan.error.planStale',
  'blocking-questions': 'plan.error.blockingQuestions',
  'no-question': 'plan.error.noQuestion',
  'plan-invalid': 'plan.error.planInvalid',
  'no-plan': 'plan.error.noPlan',
  'not-pending': 'plan.error.notPending',
  'already-answered': 'plan.error.alreadyAnswered',
  'plan-draft': 'plan.error.planDraft',
};

function say(code: string | undefined, error: string | undefined): string {
  const key = code ? ERROR_KEYS[code] : undefined;
  const said = key ? translate(key) : '';
  if (said && said !== key) return said;
  return translate('plan.error.generic').replace('{error}', error || code || '');
}

async function settle(answer: PlanResult, project: string): Promise<PlanOutcome> {
  if (answer?.ok && answer.view) {
    adoptPlanView(project, answer.view);
    return { ok: true, view: answer.view };
  }
  const refused = answer as { code?: string; error?: string } | undefined;
  /* the plan changed under the person: read it again, so the card shows what the decision would have been about */
  if (refused?.code === 'plan-changed') void refreshProjectPlan(project);
  return { ok: false, message: say(refused?.code, refused?.error) };
}

/** Answer one of the plan's questions; it is recorded but does not approve the plan. */
export async function answerPlan(project: string, questionId: string, answer: string | string[], expectedRevision: number): Promise<PlanOutcome> {
  const bridge = desktopBridge()?.plan;
  if (!bridge) return { ok: false, message: translate('plan.error.unavailable') };
  try {
    return await settle(await bridge.answer(project, questionId, answer, expectedRevision), project);
  } catch (error) {
    return { ok: false, message: say(undefined, error instanceof Error ? error.message : String(error)) };
  }
}

/** Approve, ask for changes, or reject the plan: the host's decision, written to `.film/plan.json`. */
export async function decidePlan(project: string, action: PlanAction, note: string | null, expectedRevision: number): Promise<PlanOutcome> {
  const bridge = desktopBridge()?.plan;
  if (!bridge) return { ok: false, message: translate('plan.error.unavailable') };
  try {
    return await settle(await bridge.decide(project, action, note, expectedRevision), project);
  } catch (error) {
    return { ok: false, message: say(undefined, error instanceof Error ? error.message : String(error)) };
  }
}

/**
 * The message that sends the agent on after a decision (SPEC-023 §6.8): English, the plan's own words; the agent
 * answers in the person's language. It is not a secret channel — the notice and the reply are in the chat.
 */
export function planResumeMessage(action: 'approve' | 'revise', revision: number, note: string | null): string {
  if (action === 'approve') {
    return [
      `The person approved plan revision ${revision} in .film/plan.json.`,
      'Read its plan decisions and continue with the approved plan.',
      'Do not change what the plan says to preserve. Destructive edits still need their own dry-run and confirmation.',
    ].join('\n');
  }
  return [
    `The person asked for changes to plan revision ${revision}: ${note?.trim() || '(no reason given)'}`,
    'Revise .film/plan.json and stop again for approval. Do not edit the film yet.',
  ].join('\n');
}
