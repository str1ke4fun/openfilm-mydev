'use client';

/**
 * A harness's model providers, read and written without editing YAML: DSH's effective config (`--dump-config`) is
 * shown as providers, and "Apply built-in provider" writes OpenFilm's overlay (`--patch`), never DSH's own files.
 * Keys are entered here, sealed by the app; this page only ever sees their source and last four characters.
 *
 * Opened from the readiness panel's DeepSeek Harness row, where a person already is when the first message cannot be
 * sent (novice-onboarding §3: state, not a tutorial).
 */
import React from 'react';
import { AlertTriangle, Check, KeyRound, Loader2, PlugZap, RefreshCw, X } from 'lucide-react';
import { useT } from '@/i18n';
import { desktopBridge, type HarnessProfile, type HarnessProvider } from '@/lib/desktop-bridge';
import { InlineRecovery } from './InlineRecovery';

const HARNESS = 'deepseek';
const PROFILE = 'acp';

const KEY_SOURCE: Record<string, string> = { openfilm: 'harness.keyStatus.openfilm', dsh: 'harness.keyStatus.dsh', env: 'harness.keyStatus.env', missing: 'harness.keyStatus.missing' };

function ProviderRow({ provider, onChanged }: { provider: HarnessProvider; onChanged: () => void }) {
  const t = useT();
  const [editing, setEditing] = React.useState(false);
  const [key, setKey] = React.useState('');
  const [busy, setBusy] = React.useState<'test' | 'key' | null>(null);
  const [note, setNote] = React.useState<string | null>(null);
  const bridge = desktopBridge();
  const status = provider.keyStatus ?? 'missing';
  const models = provider.models?.length ?? 0;

  const test = async () => {
    if (!bridge?.harness) return;
    setBusy('test'); setNote(null);
    const result = await bridge.harness.probe({ providerId: provider.id }).catch((e) => ({ ok: false, error: e instanceof Error ? e.message : String(e), latencyMs: undefined }));
    setBusy(null);
    setNote(result.ok ? `${t('harness.probeOk')}${result.latencyMs != null ? ` · ${result.latencyMs} ms` : ''}` : result.error ?? t('harness.failed'));
  };
  const saveKey = async () => {
    if (!bridge?.harness || !key.trim()) return;
    setBusy('key'); setNote(null);
    const result = await bridge.harness.setKey({ providerId: provider.id, key }).catch((e) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    setBusy(null);
    if (result.ok) { setEditing(false); setKey(''); setNote(t('harness.saved')); onChanged(); }
    else setNote(result.error ?? t('harness.failed'));
  };

  return (
    <li className="rounded-[10px] border border-[var(--border)] bg-[var(--bg-field)]/60 px-3 py-2.5" data-harness-provider={provider.id}>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[13px] font-medium text-[var(--text)]">{provider.displayName || provider.id}</span>
            <code className="text-[11px] text-[var(--text-faint)]">{provider.id}</code>
            <span className={`rounded-full px-1.5 py-0.5 text-[10.5px] ${status === 'missing' ? 'bg-[var(--warn-soft,rgba(180,120,0,.16))] text-[var(--warn,#d9a441)]' : 'bg-[var(--bg-raised)] text-[var(--text-muted)]'}`}>
              {t(KEY_SOURCE[status] ?? 'harness.keyStatus.missing')}{provider.last4 ? ` · ****${provider.last4}` : ''}
            </span>
          </div>
          <p className="mt-0.5 break-all text-[11.5px] text-[var(--text-muted)]">{provider.api || '—'} · {provider.baseURL || '—'}</p>
          <p className="text-[11.5px] text-[var(--text-faint)]">{models} model{models === 1 ? '' : 's'}{provider.models?.length ? ` · ${provider.models.slice(0, 3).map((m) => m.id).join(', ')}${provider.models.length > 3 ? '…' : ''}` : ''}</p>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <button type="button" onClick={() => { void test(); }} disabled={busy !== null}
            className="inline-flex h-7 items-center gap-1 rounded-full border border-[var(--border-strong)] px-2.5 text-[11.5px] text-[var(--text)] transition hover:bg-[var(--bg-hover)] disabled:opacity-50">
            {busy === 'test' ? <Loader2 size={11} className="animate-spin" aria-hidden /> : <PlugZap size={11} aria-hidden />}{t('harness.test')}
          </button>
          <button type="button" onClick={() => setEditing((v) => !v)}
            className="inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-[11.5px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text)]">
            <KeyRound size={11} aria-hidden />{t('harness.setKey')}
          </button>
        </div>
      </div>
      {editing ? (
        <div className="mt-2 flex items-center gap-1.5">
          <input value={key} onChange={(e) => setKey(e.target.value)} type="password" autoComplete="off" placeholder={t('harness.keyPlaceholder')}
            className="h-7 min-w-0 flex-1 rounded-[6px] border border-[var(--border)] bg-[var(--bg-raised)] px-2 font-mono text-[12px] text-[var(--text)] outline-none focus:border-[var(--border-strong)]" />
          <button type="button" onClick={() => { void saveKey(); }} disabled={busy !== null || !key.trim()}
            className="inline-flex h-7 items-center gap-1 rounded-full bg-[var(--accent)] px-2.5 text-[11.5px] font-medium text-[var(--on-accent)] disabled:opacity-50">
            {busy === 'key' ? <Loader2 size={11} className="animate-spin" aria-hidden /> : <Check size={11} aria-hidden />}{t('harness.save')}
          </button>
          <button type="button" onClick={() => { setEditing(false); setKey(''); }} className="h-7 px-1 text-[11.5px] text-[var(--text-muted)] hover:text-[var(--text)]">{t('harness.cancel')}</button>
        </div>
      ) : null}
      {note ? <p className={`mt-1.5 text-[11.5px] ${note === t('harness.saved') || note.startsWith(t('harness.probeOk')) ? 'text-[var(--ok,#4caf7d)]' : 'text-[var(--err,#e06666)]'}`}>{note}</p> : null}
    </li>
  );
}

export function HarnessProviders({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT();
  const [state, setState] = React.useState<{ status: 'loading' | 'ready' | 'error'; profile?: HarnessProfile; overlayPath?: string | null; error?: string }>({ status: 'loading' });
  const [busy, setBusy] = React.useState<'apply' | null>(null);
  const [note, setNote] = React.useState<string | null>(null);
  const bridge = desktopBridge();

  const load = React.useCallback(async () => {
    if (!bridge?.harness) { setState({ status: 'error', error: t('harness.noBridge') }); return; }
    setState({ status: 'loading' });
    try {
      const result = await bridge.harness.read({ harness: HARNESS, profile: PROFILE });
      if (result.ok && result.profile) setState({ status: 'ready', profile: result.profile, overlayPath: result.overlayPath ?? null });
      else setState({ status: 'error', error: result.error ?? t('harness.failed') });
    } catch (e) {
      setState({ status: 'error', error: e instanceof Error ? e.message : String(e) });
    }
  }, [bridge, t]);

  React.useEffect(() => { if (open) void load(); }, [open, load]);

  const applyCatalog = async () => {
    if (!bridge?.harness) return;
    setBusy('apply'); setNote(null);
    const result = await bridge.harness.save({ applyCatalog: true }).catch((e) => ({ ok: false, error: e instanceof Error ? e.message : String(e), code: 'failed', overlayPath: undefined }));
    setBusy(null);
    /* it is applied: the dialog has done its job. A failure stays here with the reason and the next action. */
    if (result.ok) { onClose(); return; }
    setNote(result.code === 'conflict' ? t('harness.conflict') : result.error ?? t('harness.failed'));
  };

  if (!open) return null;
  const profiles = state.profile?.providers ?? [];

  return (
    <div className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/45 p-4" role="dialog" aria-modal="true" aria-label={t('harness.title')} data-harness-providers="">
      <div className="flex max-h-[86vh] w-full max-w-[560px] flex-col overflow-hidden rounded-[14px] border border-[var(--border-strong)] bg-[var(--bg-panel)] shadow-[0_20px_70px_rgba(0,0,0,.45)]">
        <header className="flex items-start gap-2 border-b border-[var(--border)] px-4 py-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-[14px] font-semibold text-[var(--text)]">{t('harness.title')}</h2>
            <p className="mt-0.5 text-[11.5px] leading-[17px] text-[var(--text-muted)]">{t('harness.subtitle')}</p>
          </div>
          <button type="button" aria-label={t('harness.close')} title={t('harness.close')} onClick={onClose}
            className="-mr-1 -mt-1 flex h-7 w-7 items-center justify-center rounded-full text-[var(--text-faint)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text)]">
            <X size={15} aria-hidden />
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {state.status === 'loading' ? <p className="flex items-center gap-2 text-[12.5px] text-[var(--text-muted)]"><Loader2 size={14} className="animate-spin" aria-hidden />{t('harness.loading')}</p> : null}
          {state.status === 'error' ? (
            <InlineRecovery what={t('harness.failed')} why={state.error} next={t('harness.readAgain')} where={state.profile?.path ?? undefined}>
              <button type="button" onClick={() => { void load(); }} className="inline-flex h-7 items-center gap-1 rounded-full border border-[var(--border-strong)] px-2.5 text-[11.5px]"><RefreshCw size={11} aria-hidden />{t('harness.readAgain')}</button>
            </InlineRecovery>
          ) : null}
          {state.status === 'ready' ? (
            <>
              {state.profile?.path ? <p className="mb-2 break-all text-[11px] text-[var(--text-faint)]">{t('harness.profile')}: <code className="font-mono">{state.profile.path}</code></p> : null}
              {profiles.length ? (
                <ul className="flex flex-col gap-1.5">{profiles.map((provider) => <ProviderRow key={provider.id} provider={provider} onChanged={() => { void load(); }} />)}</ul>
              ) : <p className="rounded-[8px] border border-dashed border-[var(--border)] px-3 py-4 text-center text-[12.5px] text-[var(--text-muted)]">{t('harness.empty')}</p>}
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button type="button" onClick={() => { void applyCatalog(); }} disabled={busy !== null}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--accent)] px-3 text-[12px] font-medium text-[var(--on-accent)] transition hover:opacity-90 disabled:opacity-50">
                  {busy === 'apply' ? <Loader2 size={12} className="animate-spin" aria-hidden /> : <Check size={12} aria-hidden />}{t('harness.apply')}
                </button>
                <button type="button" onClick={() => { void load(); }} className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--border-strong)] px-3 text-[12px] text-[var(--text)] transition hover:bg-[var(--bg-hover)]">
                  <RefreshCw size={12} aria-hidden />{t('harness.readAgain')}
                </button>
              </div>
              {note ? <p className="mt-2 flex items-start gap-1.5 text-[11.5px] text-[var(--text-muted)]"><AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden />{note}</p> : null}
              <p className="mt-2 text-[11px] leading-[16px] text-[var(--text-faint)]">{t('harness.overlayNote')}{state.overlayPath ? ` ${state.overlayPath}` : ''}</p>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
