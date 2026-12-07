'use client';

/**
 * What to do before the first message: one row per agent that is not ready, with the state it is in and the one
 * action that moves it forward. It is a status panel, not a tutorial (novice-onboarding §3): a row says what is
 * happening, the row's action goes where it is fixed (Settings → Agents, or the maker's install page), and "Later"
 * keeps the empty project usable for importing and manual editing.
 *
 * Shown only while no agent is ready. Once one is, the chat's own agent menu is the place to switch.
 */
import React from 'react';
import { ArrowUpRight, RefreshCw, X } from 'lucide-react';
import { useT } from '@/i18n';
import { desktopBridge, type RosterAgent } from '@/lib/desktop-bridge';
import { useLocalAgents } from '../state/local-agent-store';
import { AgentIcon, hasAgentIcon } from './AgentIcons';
import { InlineRecovery } from './InlineRecovery';
import { openProvidersDialog } from '../lib/providers-dialog';
import { openEnvironmentPanel } from '../state/environment-panel';
import { openSetupWizard } from '../state/setup-wizard';

const DISMISSED = 'openfilm.readiness.dismissed.v1';
/** The agents worth showing first when nothing is ready: the ones the app is most likely to have set up. */
const ORDER = ['deepseek', 'claude', 'codex', 'openfilm', 'byok', 'cursor', 'copilot', 'opencode', 'qwen', 'kimi', 'minimax', 'codebuddy', 'antigravity'];
const MAX_ROWS = 4;

function wasDismissed(): boolean {
  try { return window.localStorage.getItem(DISMISSED) === '1'; } catch { return false; }
}

function dismiss(): void {
  try { window.localStorage.setItem(DISMISSED, '1'); } catch { /* private mode: shown again next time */ }
}

/** The state a row is in, as the panel words it. */
function statusKey(a: RosterAgent): string {
  if (a.status === 'ready') return 'readiness.status.ready';
  if (a.status === 'missing') return 'readiness.status.missing';
  if (a.status === 'sign-in') return 'readiness.status.signIn';
  if (a.status === 'key') return 'readiness.status.key';
  if (a.status === 'checking') return 'readiness.status.checking';
  if (a.status === 'off') return 'readiness.status.off';
  return 'readiness.status.waiting';
}

/** Rows to show: connected-but-not-ready first, then the common agents, at most four. */
export function readinessRows(roster: RosterAgent[] | null): RosterAgent[] {
  const shown = (roster ?? []).filter((a) => a.shown !== false && a.status !== 'off');
  const rank = (a: RosterAgent) => {
    const connected = a.status === 'ready' ? 0 : a.status === 'missing' ? 2 : 1;
    return [connected, ORDER.indexOf(a.id) < 0 ? ORDER.length : ORDER.indexOf(a.id)] as const;
  };
  return [...shown].sort((a, b) => {
    const [ca, oa] = rank(a);
    const [cb, ob] = rank(b);
    return ca - cb || oa - ob;
  }).slice(0, MAX_ROWS);
}

function openAgentSettings(): void {
  desktopBridge()?.openSettings?.('agents');
}

function Row({ agent, onCheck, onProviders }: { agent: RosterAgent; onCheck: () => void; onProviders: () => void }) {
  const t = useT();
  const [open, setOpen] = React.useState(false);
  const name = agent.id === 'byok' ? t('composer.agentOwnKey') : agent.name;
  const action = agent.status === 'missing' && agent.install
    ? { label: t('readiness.install'), run: () => window.open(agent.install!, '_blank', 'noopener,noreferrer') }
    : agent.status === 'checking'
      ? { label: t('readiness.recheck'), run: onCheck }
      : { label: t('readiness.setUp'), run: openAgentSettings };

  return (
    <li className="rounded-[10px] border border-[var(--border)] bg-[var(--bg-field)]/60">
      <div className="flex items-center gap-2.5 px-3 py-2">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[7px] bg-[var(--bg-raised)] text-[var(--text-muted)]">
          {hasAgentIcon(agent.id) ? <AgentIcon id={agent.id} size={14} /> : <span className="h-2 w-2 rounded-full bg-current" />}
        </span>
        <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}
          className="min-w-0 flex-1 truncate text-left text-[13px] font-medium text-[var(--text)]">
          {name}
        </button>
        <span className="shrink-0 text-[12px] text-[var(--text-muted)]">{t(statusKey(agent))}</span>
        <button type="button" onClick={action.run}
          className="ml-1 inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-[var(--border-strong)] px-2.5 text-[12px] text-[var(--text)] transition hover:bg-[var(--bg-hover)]">
          {action.label}
          {agent.status === 'checking' ? <RefreshCw size={12} aria-hidden /> : <ArrowUpRight size={12} aria-hidden />}
        </button>
        {agent.id === 'deepseek' ? (
          <button type="button" onClick={onProviders} title={t('readiness.providers')}
            className="shrink-0 rounded-full px-1.5 py-1 text-[11.5px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text)]">
            {t('readiness.providers')}
          </button>
        ) : null}
      </div>
      {open ? (
        <div className="border-t border-[var(--border)] px-3 py-2">
          <InlineRecovery
            what={t(statusKey(agent))}
            why={agent.error ? <span className="break-words">{agent.error}</span> : undefined}
            next={agent.setupRequired ? t('readiness.setupRequired') : undefined}
            where={agent.path ? <code className="break-all font-mono">{agent.path}</code> : undefined}
          />
          {!agent.error && !agent.path && !agent.setupRequired ? <p className="mt-1 text-[12px] text-[var(--text-muted)]">{t('readiness.diagnosticHint')}</p> : null}
        </div>
      ) : null}
    </li>
  );
}

export function ReadinessPanel() {
  const t = useT();
  const roster = useLocalAgents((s) => s.roster);
  const refresh = useLocalAgents((s) => s.refresh);
  const [dismissed, setDismissed] = React.useState(wasDismissed);
  const rows = readinessRows(roster);

  if (!roster?.length) return null;
  /* “Later” keeps the empty project quiet, but leaves one door back to the model services */
  if (dismissed) {
    return (
      <div className="mx-auto mt-5 flex w-full max-w-[420px] items-center justify-center gap-3">
        <button type="button" onClick={() => openProvidersDialog('deepseek')}
          className="rounded-full px-2.5 py-1 text-[11.5px] text-[var(--text-faint)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-muted)]">
          {t('readiness.providers')}
        </button>
        <button type="button" onClick={() => openEnvironmentPanel()}
          className="rounded-full px-2.5 py-1 text-[11.5px] text-[var(--text-faint)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-muted)]">
          {t('readiness.environment.title')}
        </button>
      </div>
    );
  }
  if (rows.length === 0) return null;
  /* one is ready: the chat can start, so the panel is not what the person needs */
  if (roster.some((a) => a.shown !== false && a.status === 'ready')) return null;

  return (
    <section aria-label={t('readiness.title')} data-readiness-panel=""
      className="mx-auto mt-5 w-full max-w-[420px] rounded-[12px] border border-[var(--border)] bg-[var(--bg-raised)] p-3 text-left">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="text-[13px] font-semibold text-[var(--text)]">{t('readiness.title')}</h3>
          <p className="mt-0.5 text-[12px] leading-[17px] text-[var(--text-muted)]">{t('readiness.subtitle')}</p>
        </div>
        <button type="button" aria-label={t('readiness.later')} title={t('readiness.later')}
          onClick={() => { dismiss(); setDismissed(true); }}
          className="-mr-1 -mt-1 flex h-7 w-7 items-center justify-center rounded-full text-[var(--text-faint)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text)]">
          <X size={14} aria-hidden />
        </button>
      </div>
      <ul className="mt-2.5 flex flex-col gap-1.5">
        {rows.map((agent) => <Row key={agent.id} agent={agent} onCheck={() => { void refresh(); }} onProviders={() => openProvidersDialog('deepseek')} />)}
      </ul>
      <div className="mt-2 flex items-center justify-between gap-2 px-1 text-[12px]">
        <button type="button" onClick={() => { void refresh(); }} className="text-[var(--text-muted)] transition hover:text-[var(--text)]">
          {t('readiness.recheck')}
        </button>
        <div className="flex items-center gap-3">
          {/* the wizard again: it scans this computer and puts a baseURL + key where the chosen agent reads it */}
          <button type="button" onClick={() => openSetupWizard()} className="text-[var(--text-muted)] transition hover:text-[var(--text)]">
            {t('wizard.title')}
          </button>
          <button type="button" onClick={() => openProvidersDialog('deepseek')} className="text-[var(--text-muted)] transition hover:text-[var(--text)]">
            {t('readiness.providers')}
          </button>
          {/* every agent, its own state and next step, in one place */}
          <button type="button" onClick={() => openEnvironmentPanel()} className="text-[var(--text-muted)] transition hover:text-[var(--text)]">
            {t('readiness.environment.title')}
          </button>
          <button type="button" onClick={openAgentSettings} className="inline-flex items-center gap-1 font-medium text-[var(--text)] transition hover:underline">
            {t('readiness.seeAll')}<ArrowUpRight size={12} aria-hidden />
          </button>
        </div>
      </div>
    </section>
  );
}
