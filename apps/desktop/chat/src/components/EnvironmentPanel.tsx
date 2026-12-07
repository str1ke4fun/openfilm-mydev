'use client';

/**
 * The environment panel (novice-onboarding §3): every agent on this computer with the state it is in, why, where to
 * look, and what moves it forward — the main process's own readiness (apps/desktop/src/setup-status.mjs), worded by
 * the `nextKeys` it sends so the panel and that judgement stay one list.
 *
 * It is the one place to come back to: the readiness panel's “Environment”, and the wizard's result (“Open
 * environment”), both open this same panel.
 */
import React from 'react';
import { createPortal } from 'react-dom';
import { Loader2, RefreshCw, X } from 'lucide-react';
import { useT } from '@/i18n';
import { desktopBridge, type SetupPanel, type SetupRow } from '@/lib/desktop-bridge';
import { closeEnvironmentPanel, useEnvironmentPanelOpen } from '@/state/environment-panel';
import { openSetupWizard } from '@/state/setup-wizard';

function Row({ row }: { row: SetupRow }) {
  const t = useT();
  return (
    <li className="rounded-[10px] border border-[var(--border)] bg-[var(--bg-field)]/60 px-3 py-2">
      <div className="flex items-baseline gap-2">
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--text)]">{row.label}</span>
        <span className="shrink-0 text-[12px] text-[var(--text-muted)]">{t(`readiness.state.${row.state}`)}</span>
      </div>
      <p className="mt-0.5 break-words text-[11.5px] leading-[17px] text-[var(--text-muted)]">{row.cause}</p>
      {row.evidencePath ? <p className="mt-0.5 break-all font-mono text-[10.5px] text-[var(--text-faint)]">{row.evidencePath}</p> : null}
      {row.nextKeys?.length ? (
        <ul className="mt-1 flex flex-wrap gap-x-2.5 gap-y-0.5 text-[11px] text-[var(--text-faint)]">
          {row.nextKeys.map((key) => <li key={key}>· {t(key)}</li>)}
        </ul>
      ) : null}
    </li>
  );
}

export function EnvironmentPanel() {
  const t = useT();
  const open = useEnvironmentPanelOpen();
  const [panel, setPanel] = React.useState<SetupPanel | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const load = React.useCallback(async (recheck: boolean) => {
    const bridge = desktopBridge();
    if (!bridge?.setup) { setError(t('wizard.noBridge')); return; }
    setBusy(true); setError(null);
    try {
      setPanel(recheck ? await bridge.setup.check() : await bridge.setup.read());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [t]);

  React.useEffect(() => { if (open) void load(false); }, [open, load]);
  React.useEffect(() => {
    if (!open) return undefined;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); closeEnvironmentPanel(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);

  if (!open) return null;
  const rows = panel?.rows ?? [];

  return createPortal(
    <div className="fixed inset-0 z-[10060] grid place-items-center bg-black/45 p-4" onMouseDown={(event) => { if (event.target === event.currentTarget) closeEnvironmentPanel(); }}>
      <div role="dialog" aria-modal="true" aria-label={t('readiness.environment.title')} data-environment-panel=""
        className="flex max-h-[86vh] w-[min(560px,calc(100vw-24px))] flex-col overflow-hidden rounded-[14px] border border-[var(--border-strong)] bg-[var(--bg-panel)] shadow-[0_24px_64px_rgba(0,0,0,0.4)]">
        <header className="flex items-start gap-2 border-b border-[var(--border)] px-4 py-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-[14px] font-semibold text-[var(--text)]">{t('readiness.environment.title')}</h2>
            <p className="mt-0.5 text-[11.5px] leading-[17px] text-[var(--text-muted)]">{t('readiness.environment.subtitle')}</p>
          </div>
          <button type="button" aria-label={t('readiness.environment.close')} title={t('readiness.environment.close')} onClick={closeEnvironmentPanel}
            className="-mr-1 -mt-1 flex h-7 w-7 items-center justify-center rounded-full text-[var(--text-faint)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text)]">
            <X size={15} aria-hidden />
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {busy && !rows.length ? (
            <p className="flex items-center gap-2 py-6 text-[12.5px] text-[var(--text-muted)]"><Loader2 size={14} className="animate-spin" aria-hidden />{t('readiness.environment.checking')}</p>
          ) : null}
          {error ? <p className="break-words py-3 text-[12px] text-[var(--err,#e06666)]">{t('readiness.environment.failed')} {error}</p> : null}
          {!busy && !error && !rows.length ? <p className="py-4 text-[12.5px] text-[var(--text-muted)]">{t('readiness.environment.empty')}</p> : null}
          {rows.length ? <ul className="flex flex-col gap-1.5">{rows.map((row) => <Row key={row.id} row={row} />)}</ul> : null}
        </div>
        <footer className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] px-4 py-2.5">
          <button type="button" onClick={() => { void load(true); }} disabled={busy}
            className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--border-strong)] px-3 text-[12px] text-[var(--text)] transition hover:bg-[var(--bg-hover)] disabled:opacity-50">
            {busy ? <Loader2 size={12} className="animate-spin" aria-hidden /> : <RefreshCw size={12} aria-hidden />}
            {t('readiness.environment.recheck')}
          </button>
          <div className="ml-auto flex items-center gap-2">
            <button type="button" onClick={() => desktopBridge()?.openSettings?.('agents')}
              className="h-8 rounded-full px-2.5 text-[12px] text-[var(--text-muted)] transition hover:text-[var(--text)]">
              {t('readiness.environment.openSettings')}
            </button>
            <button type="button" onClick={() => { closeEnvironmentPanel(); openSetupWizard(); }}
              className="inline-flex h-8 items-center rounded-full bg-[var(--accent)] px-3 text-[12px] font-medium text-[var(--on-accent)] transition hover:opacity-90">
              {t('readiness.environment.setUpAgent')}
            </button>
          </div>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
