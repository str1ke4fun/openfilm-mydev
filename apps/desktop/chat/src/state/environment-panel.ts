'use client';

/**
 * One environment panel for the whole chat (novice-onboarding §3): where what each agent on this computer still needs
 * is said, opened from the readiness panel and from the wizard's result. The same open/closed store shape as the
 * wizard's (state/setup-wizard), so any part of the page can ask for it.
 */
import React from 'react';

let open = false;
const listeners = new Set<() => void>();

const emit = () => { for (const listener of listeners) listener(); };

export function openEnvironmentPanel(): void {
  if (open) return;
  open = true;
  emit();
}

export function closeEnvironmentPanel(): void {
  if (!open) return;
  open = false;
  emit();
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export function useEnvironmentPanelOpen(): boolean {
  return React.useSyncExternalStore(subscribe, () => open, () => false);
}
