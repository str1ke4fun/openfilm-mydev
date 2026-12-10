/**
 * A project's plan (`.film/plan.json`, SPEC-023 §6.6): the view the shell watches, held per project so the card and
 * the actions read one copy. A plan whose bytes did not change (`planHash`) is not a new state, so nothing re-renders.
 *
 * The shell watches the file while a page shows the project (`plan.watch`) and the last page to stop ends the watcher
 * (`plan.unwatch`). In a shell without the plan bridge — an older one, or the app started with OPENFILM_PLAN_CARD=0 —
 * `available` is false and the card draws nothing.
 */
import React from 'react';
import { desktopBridge } from '@/lib/desktop-bridge';
import type { PlanView } from 'openfilm/plan';

export interface PlanState {
  view: PlanView | null;
  /** the first read has not come back yet */
  loading: boolean;
  /** why the plan cannot be read at all (a broken bridge), not the plan file's own problems */
  error: string | null;
  /** false when this shell has no plan bridge: there is no card to show */
  available: boolean;
}

const EMPTY: PlanState = { view: null, loading: true, error: null, available: true };
const states = new Map<string, PlanState>();
const listeners = new Map<string, Set<() => void>>();
/** how many pages show each project's plan: the watcher runs while this is above zero */
const watching = new Map<string, number>();
let listening = false;

const stateOf = (project: string): PlanState => states.get(project) ?? EMPTY;

function tell(project: string) {
  for (const listener of listeners.get(project) ?? []) listener();
}

function put(project: string, next: PlanState) {
  const current = states.get(project);
  if (current
    && current.loading === next.loading
    && current.error === next.error
    && current.available === next.available
    && current.view?.planHash === next.view?.planHash
    && current.view?.status === next.view?.status
    && current.view?.revision === next.view?.revision) return;
  states.set(project, next);
  tell(project);
}

/** A plan view read or pushed by the shell: kept unless it is the one already here. */
export function adoptPlanView(project: string, view: PlanView): void {
  put(project, { view, loading: false, error: null, available: true });
}

function listen() {
  if (listening) return;
  const bridge = desktopBridge()?.plan;
  if (!bridge) return;
  listening = true;
  bridge.onEvent(({ project, view }) => { if (view) adoptPlanView(project, view); });
}

/** Read the plan again now: a decision refused as `plan-changed` shows the revision that won. */
export async function refreshProjectPlan(project: string): Promise<void> {
  const bridge = desktopBridge()?.plan;
  if (!bridge) return;
  try {
    const answer = await bridge.read(project);
    if (answer?.ok && answer.view) adoptPlanView(project, answer.view);
  } catch { /* the watcher's next event says what the plan is */ }
}

function watch(project: string) {
  const count = watching.get(project) ?? 0;
  watching.set(project, count + 1);
  if (count > 0) return;
  const bridge = desktopBridge()?.plan;
  if (!bridge) { put(project, { view: null, loading: false, error: null, available: false }); return; }
  listen();
  void bridge.watch(project).then(
    (answer) => {
      if (!watching.has(project)) return;
      if (answer?.ok && answer.view) adoptPlanView(project, answer.view);
      else put(project, { view: null, loading: false, error: null, available: true });
    },
    (error: unknown) => {
      if (!watching.has(project)) return;
      const message = error instanceof Error ? error.message : String(error);
      /* the app started with the plan card off: the shell registers no handlers, which is not an error */
      const missing = /No handler registered/i.test(message);
      put(project, { view: null, loading: false, error: missing ? null : message, available: !missing });
    },
  );
}

function unwatch(project: string) {
  const count = watching.get(project) ?? 0;
  if (count <= 0) return;
  if (count > 1) { watching.set(project, count - 1); return; }
  watching.delete(project);
  void desktopBridge()?.plan?.unwatch(project).catch(() => { /* the window may be closing */ });
}

/** The plan of `project` while a page shows it: watched on mount, the last watcher stopped on unmount. */
export function useProjectPlan(project: string | null): PlanState {
  const subscribe = React.useCallback((listener: () => void) => {
    if (!project) return () => {};
    const set = listeners.get(project) ?? new Set<() => void>();
    listeners.set(project, set);
    set.add(listener);
    return () => { set.delete(listener); };
  }, [project]);
  const read = React.useCallback(() => (project ? stateOf(project) : EMPTY), [project]);
  const state = React.useSyncExternalStore(subscribe, read, read);
  React.useEffect(() => {
    if (!project) return undefined;
    watch(project);
    return () => unwatch(project);
  }, [project]);
  return state;
}
