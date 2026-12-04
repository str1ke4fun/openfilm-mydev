'use client';

/**
 * The scan's answer, one row per agent: what exists here, what state it is in, and the one action that moves it
 * forward — set it up, add another provider to it when it is ready, or install it. It is a status list, not a
 * tutorial: a row says the state, its button goes where it is fixed.
 */
import React from 'react';
import { ArrowUpRight, RefreshCw } from 'lucide-react';
import { useT } from '@/i18n';
import { canSetUp, isReady, stateKey, type HarnessEntry, type ScanReport } from '@/lib/setup-wizard';
import { AgentIcon, hasAgentIcon } from '../AgentIcons';

function Row({ entry, onChoose }: { entry: HarnessEntry; onChoose: (entry: HarnessEntry, reconfigure: boolean) => void }) {
  const t = useT();
  const ready = isReady(entry);
  const setUp = canSetUp(entry);
  const action = ready
    ? { label: t('wizard.addProvider'), run: () => onChoose(entry, true) }
    : setUp
      ? { label: t('wizard.setUp'), run: () => onChoose(entry, false) }
      : entry.install
        ? { label: t('wizard.install'), run: () => window.open(entry.install!, '_blank', 'noopener,noreferrer') }
        : null;
  const problems = entry.problems?.filter(Boolean) ?? [];
  /* DSH keeps more profiles than the acp one the chat starts with; say how many the chat cannot see yet */
  const dshProfiles = entry.id === 'deepseek' ? entry.config?.profiles ?? [] : [];
  const dshProviders = dshProfiles.reduce((count, profile) => count + (profile.providers?.length ?? 0), 0);
  const dshChat = dshProfiles.find((profile) => profile.isCurrent)?.providers?.length ?? 0;

  return (
    <li className="rounded-[10px] border border-[var(--border)] bg-[var(--bg-field)]/60 px-3 py-2.5" data-harness-entry={entry.id}>
      <div className="flex items-center gap-2.5">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] bg-[var(--bg-raised)] text-[var(--text-muted)]">
          {hasAgentIcon(entry.id) ? <AgentIcon id={entry.id} size={15} /> : <span className="h-2 w-2 rounded-full bg-current" />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[13px] font-medium text-[var(--text)]">{entry.label}</span>
            <span className={`rounded-full px-1.5 py-0.5 text-[10.5px] ${ready
              ? 'bg-[var(--ok-soft,rgba(76,175,125,.16))] text-[var(--ok,#4caf7d)]'
              : entry.installed ? 'bg-[var(--bg-raised)] text-[var(--text-muted)]' : 'bg-[var(--bg-raised)] text-[var(--text-faint)]'}`}>
              {ready ? t('wizard.ready') : t(stateKey(entry.state))}
            </span>
          </div>
          {entry.cli?.path ? <p className="mt-0.5 truncate text-[11px] text-[var(--text-faint)]" title={entry.cli.path}>{entry.cli.path}</p> : null}
        </div>
        {action ? (
          <button type="button" onClick={action.run}
            className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 text-[12px] transition ${ready
              ? 'border border-[var(--border-strong)] text-[var(--text)] hover:bg-[var(--bg-hover)]'
              : 'bg-[var(--accent)] font-medium text-[var(--on-accent)] hover:opacity-90'}`}>
            {action.label}<ArrowUpRight size={12} aria-hidden />
          </button>
        ) : (
          <span className="shrink-0 text-[11.5px] text-[var(--text-faint)]">{t('wizard.notAvailable')}</span>
        )}
      </div>
      {dshProfiles.length ? (
        <p className="mt-0.5 text-[11px] text-[var(--text-faint)]" data-dsh-count="">
          {t('wizard.dshProfiles').replace('{profiles}', String(dshProfiles.length)).replace('{providers}', String(dshProviders)).replace('{chat}', String(dshChat))}
        </p>
      ) : null}
      {problems.length ? <p className="mt-1 break-words text-[11px] text-[var(--err,#e06666)]">{problems[0]}</p> : null}
      {entry.warnings?.length ? (
        <p className="mt-1 break-words text-[11px] text-[var(--text-faint)]">{entry.warnings.join(' ')}</p>
      ) : null}
    </li>
  );
}

export function HarnessPicker({ report, onChoose, onRescan }: {
  report: ScanReport;
  onChoose: (entry: HarnessEntry, reconfigure: boolean) => void;
  onRescan: () => void;
}) {
  const t = useT();
  return (
    <div>
      <ul className="flex flex-col gap-1.5">
        {report.harnesses.map((entry) => <Row key={entry.id} entry={entry} onChoose={onChoose} />)}
      </ul>
      <div className="mt-3 flex items-center justify-between gap-2 px-1">
        <p className="text-[11.5px] text-[var(--text-faint)]">{t('wizard.foundSummary').replace('{n}', String(report.summary.found))}</p>
        <button type="button" onClick={onRescan} className="inline-flex items-center gap-1 text-[12px] text-[var(--text-muted)] transition hover:text-[var(--text)]">
          <RefreshCw size={11} aria-hidden />{t('wizard.scanAgain')}
        </button>
      </div>
    </div>
  );
}
