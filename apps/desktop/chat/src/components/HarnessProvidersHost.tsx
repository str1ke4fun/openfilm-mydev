'use client';

/** Mounts the one Providers dialog the chat shares; rendered from the empty state, which is where the entry lives. */
import { HarnessProviders } from './HarnessProviders';
import { closeProvidersDialog, useProvidersDialog } from '../lib/providers-dialog';

export function HarnessProvidersHost() {
  const open = useProvidersDialog();
  return <HarnessProviders open={open} onClose={closeProvidersDialog} />;
}
