'use client';

/** One dialog for the whole chat: the empty-state chip and the readiness panel open the same Providers dialog. */
import React from 'react';

export type ModelsTab = 'claude' | 'codex' | 'deepseek';
let open = false;
let initialTab: ModelsTab = 'claude';
const listeners = new Set<() => void>();

const emit = () => { for (const listener of listeners) listener(); };

export function openProvidersDialog(tab: ModelsTab = 'claude'): void {
  initialTab = tab;
  if (open) { emit(); return; }
  open = true;
  emit();
}

export function closeProvidersDialog(): void {
  if (!open) return;
  open = false;
  emit();
}

export function useProvidersDialog(): boolean {
  return React.useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    () => open,
    () => false,
  );
}

export function useProvidersDialogTab(): ModelsTab {
  return React.useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    () => initialTab,
    () => /** @type {ModelsTab} */ ('claude'),
  );
}
