'use client';

/** Mounts the one model-platform dialog the chat shares; opened from the empty state and the readiness panel. */
import { ModelPlatform } from './ModelPlatform';
import { closeProvidersDialog, useProvidersDialog, useProvidersDialogTab } from '../lib/providers-dialog';

export function ModelPlatformHost() {
  const open = useProvidersDialog();
  const tab = useProvidersDialogTab();
  return <ModelPlatform open={open} initialTab={tab} onClose={closeProvidersDialog} />;
}
