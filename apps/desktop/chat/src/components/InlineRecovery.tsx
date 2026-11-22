'use client';

/**
 * A failure or blockage said in the four parts every such block must have (novice-onboarding §3.2):
 * what is happening, why (when known), the next action, and where the evidence is. A block with no next action is a
 * dead end, so callers should pass children (buttons) whenever they have one. Nothing here is a tutorial: the words
 * sit beside the control that fixes them.
 */
import React from 'react';
import { useT } from '@/i18n';

export interface InlineRecoveryProps {
  /** What is happening now, in plain words. */
  what: string;
  /** The technical reason, shown when there is one. */
  why?: React.ReactNode;
  /** The next action(s), as buttons or a short sentence. */
  next?: React.ReactNode;
  /** Where the evidence is: a path, a folder, a diagnostics report. */
  where?: React.ReactNode;
  /** Extra actions below the four parts. */
  children?: React.ReactNode;
}

export function InlineRecovery({ what, why, next, where, children }: InlineRecoveryProps) {
  const t = useT();
  const parts: Array<{ label: string; value: React.ReactNode }> = [
    { label: t('readiness.recovery.what'), value: what },
    ...(why ? [{ label: t('readiness.recovery.why'), value: why }] : []),
    ...(next ? [{ label: t('readiness.recovery.next'), value: next }] : []),
    ...(where ? [{ label: t('readiness.recovery.where'), value: where }] : []),
  ];
  return (
    <div data-inline-recovery="" className="text-[12px] leading-[18px] text-[var(--text-muted)]">
      <dl className="flex flex-col gap-1">
        {parts.map((part) => (
          <div key={part.label} className="flex gap-2">
            <dt className="w-[54px] shrink-0 text-[var(--text-faint)]">{part.label}</dt>
            <dd className="min-w-0 flex-1 break-words text-[var(--text)]">{part.value}</dd>
          </div>
        ))}
      </dl>
      {children ? <div className="mt-2 flex flex-wrap gap-1.5">{children}</div> : null}
    </div>
  );
}
