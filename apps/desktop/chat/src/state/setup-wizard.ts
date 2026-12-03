'use client';

/**
 * One first-run wizard for the whole chat: opened by itself on a fresh install (main.mjs asks whether it should),
 * by `openfilm://setup[/<harness>]` while the app runs, by a command line (`OPENFILM_SETUP`, `--setup`), and by the
 * readiness panel's own button. The harness the ask names is preselected once the scan answers.
 */
import React from 'react';

let open = false;
let preselect: string | null = null;
const listeners = new Set<() => void>();

const emit = () => { for (const listener of listeners) listener(); };

/** Show the wizard; `id`: the harness to preselect (one the scan knows, or null). */
export function openSetupWizard(ask: { id?: string | null } = {}): void {
  preselect = ask.id ?? null;
  if (open) { emit(); return; }
  open = true;
  emit();
}

export function closeSetupWizard(): void {
  if (!open) return;
  open = false;
  preselect = null;
  emit();
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export function useSetupWizardOpen(): boolean {
  return React.useSyncExternalStore(subscribe, () => open, () => false);
}

export function useSetupWizardPreselect(): string | null {
  return React.useSyncExternalStore(subscribe, () => preselect, () => null);
}
