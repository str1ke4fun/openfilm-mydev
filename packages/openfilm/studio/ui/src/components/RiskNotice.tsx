/**
 * The first-use risk checklist (novice-onboarding §5), over ConfirmDialog: what could be lost, said plainly, and one
 * button to go on. The rules are lib/risk-checks; the words are `risk.*` in the i18n tables.
 *
 * `useRiskNotice` is how a handler asks: `await ask(importChecklist(...))` resolves true when there is nothing to
 * show or the person understood, false when they backed out; a yes marks that first use as seen.
 */
import React from 'react';
import { useT } from '@/i18n';
import { markRiskSeen, type RiskChecklist } from '@/lib/risk-checks';
import { ConfirmDialog } from './ConfirmDialog';

export function RiskNotice({ checklist, onConfirm, onCancel }: {
  checklist: RiskChecklist | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  if (!checklist?.show) return null;
  const body = checklist.points.map((point) => `• ${t(point)}`).join('\n');
  return (
    <ConfirmDialog
      open
      title={t(`risk.title.${checklist.id}`)}
      description={body}
      confirmLabel={t('risk.confirm')}
      cancelLabel={t('risk.cancel')}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}

/** A notice a handler can await; put `element` in the page once. */
export function useRiskNotice() {
  const [pending, setPending] = React.useState<{ checklist: RiskChecklist; resolve: (ok: boolean) => void } | null>(null);
  const current = React.useRef(pending);
  current.current = pending;

  const ask = React.useCallback((checklist: RiskChecklist): Promise<boolean> => {
    if (!checklist.show) return Promise.resolve(true);
    return new Promise((resolve) => setPending({ checklist, resolve }));
  }, []);

  const settle = React.useCallback((ok: boolean) => {
    const at = current.current;
    current.current = null;
    setPending(null);
    if (ok && at) markRiskSeen(at.checklist.id);
    at?.resolve(ok);
  }, []);

  const element = (
    <RiskNotice
      checklist={pending?.checklist ?? null}
      onConfirm={() => settle(true)}
      onCancel={() => settle(false)}
    />
  );

  return { ask, element };
}
