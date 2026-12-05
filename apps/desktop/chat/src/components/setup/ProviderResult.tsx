'use client';

/**
 * What happened to the provider, and the one thing that can be done about it: it answered (Done), it was saved but did
 * not answer (Test again, Remove), the write failed (Try again, or scan again when the configuration changed), or the
 * key is not one the provider accepts (Try again with another).
 *
 * The provider is kept when only the test failed: its key is sealed and the harness is usable once the provider is
 * reachable. Removing it takes it out again (DSH's overlay: with a backup).
 */
import React from 'react';
import { AlertTriangle, Check, Loader2 } from 'lucide-react';
import { useT } from '@/i18n';
import { desktopBridge } from '@/lib/desktop-bridge';
import { errorKey, type ApplyResult, type HarnessEntry } from '@/lib/setup-wizard';

type ProbeNote = { state: 'testing' | 'done' | 'removed'; ok?: boolean; text?: string } | null;

export function ProviderResult({ result, harness, onDone, onRetry, onRescan, onModify }: {
  result: ApplyResult;
  harness: HarnessEntry;
  onDone: () => void;
  onRetry: () => void;
  onRescan: () => void;
  /** the one way back in: close the wizard and open the environment, where anything still off is said */
  onModify?: () => void;
}) {
  const t = useT();
  const [note, setNote] = React.useState<ProbeNote>(null);
  const [busy, setBusy] = React.useState(false);
  const saved = result.ok;
  const probeFailed = saved && result.probe && result.probe.ok === false;

  const testAgain = async () => {
    const bridge = desktopBridge();
    if (!bridge || !result.providerId) return;
    setBusy(true); setNote({ state: 'testing' });
    const answered: { ok: boolean; latencyMs?: number; models?: string[]; error?: string } = result.destination === 'model-platform' && result.profileId
      ? await bridge.models?.probe(harness.id, result.profileId).catch(() => ({ ok: false })) ?? { ok: false }
      : await bridge.harness?.probe({ providerId: result.providerId }).catch(() => ({ ok: false })) ?? { ok: false };
    setBusy(false);
    if (answered.ok) {
      setNote({ state: 'done', ok: true, text: answered.latencyMs != null
        ? t('wizard.result.probeOk').replace('{ms}', String(answered.latencyMs)) : t('wizard.result.probeOkShort') });
    } else {
      setNote({ state: 'done', ok: false, text: answered.error ?? t('wizard.result.probeFailed') });
    }
  };

  const remove = async () => {
    const bridge = desktopBridge();
    if (!bridge?.harness?.removeProvider || !result.providerId) return;
    setBusy(true); setNote(null);
    const removed = await bridge.harness.removeProvider({ providerId: result.providerId }).catch((e: unknown) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    setBusy(false);
    if (removed.ok) setNote({ state: 'removed' });
    else setNote({ state: 'done', ok: false, text: (removed as { error?: string }).error ?? t('harness.failed') });
  };

  const answeredBadly = !saved || probeFailed || (note?.state === 'done' && note.ok === false);
  const heading = note?.state === 'removed' ? t('wizard.result.removed')
    : !saved ? t(errorKey(result.code))
      : probeFailed || (note?.state === 'done' && note.ok === false) ? t('wizard.result.savedNotAnswered')
        : t('wizard.result.saved');
  const tone = answeredBadly ? 'warn' : 'ok';
  const conflict = !saved && result.code === 'conflict';
  const canRemove = saved && (probeFailed || (note?.state === 'done' && note.ok === false)) && Boolean(result.providerId);

  return (
    <div data-setup-result="">
      <div className="flex items-start gap-2.5">
        <span className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${tone === 'ok' ? 'bg-[var(--ok-soft,rgba(76,175,125,.16))] text-[var(--ok,#4caf7d)]' : 'bg-[var(--warn-soft,rgba(180,120,0,.16))] text-[var(--warn,#d9a441)]'}`}>
          {tone === 'ok' ? <Check size={15} aria-hidden /> : <AlertTriangle size={15} aria-hidden />}
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="text-[13.5px] font-semibold text-[var(--text)]">{heading}</h3>
          {!saved && result.error ? <p className="mt-1 break-words text-[12px] leading-[18px] text-[var(--text-muted)]">{result.error}</p> : null}
          {saved ? (
            <div className="mt-1 flex flex-col gap-0.5 text-[12px] leading-[18px] text-[var(--text-muted)]">
              <span className="break-all">{harness.label}{result.model ? ` · ${result.model}` : ''}</span>
              {result.destination === 'openfilm-overlay' ? <span className="break-all">{t('wizard.result.overlay')}{result.overlayPath ? ` ${result.overlayPath}` : ''}</span> : null}
              {result.destination === 'openfilm-byok' ? <span>{t('wizard.result.byokSaved')}</span> : null}
              {result.destination === 'model-platform' ? <span className="break-all">{t('wizard.result.modelPlatformSaved').replace('{file}', result.file ?? '')}</span> : null}
              {result.backup ? <span className="break-all">{t('wizard.result.backup').replace('{path}', result.backup)}</span> : null}
              {result.probe?.ok === true ? <span className="text-[var(--ok,#4caf7d)]">{t('wizard.result.probeOk').replace('{ms}', String(result.probe.latencyMs ?? 0))}{result.probe.models?.length ? ` · ${result.probe.models.slice(0, 3).join(', ')}` : ''}</span> : null}
              {result.warnings?.length ? <span className="break-words">{result.warnings.join(' ')}</span> : null}
            </div>
          ) : null}
          {note ? (
            <p className={`mt-1.5 break-words text-[12px] ${note.state === 'testing' ? 'text-[var(--text-muted)]' : note.ok === false ? 'text-[var(--err,#e06666)]' : 'text-[var(--ok,#4caf7d)]'}`}>
              {note.state === 'testing' ? t('wizard.result.testing') : note.text ?? ''}
            </p>
          ) : null}
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {!saved ? (
          <>
            <button type="button" onClick={conflict ? onRescan : onRetry}
              className="inline-flex h-8 items-center rounded-full bg-[var(--accent)] px-3 text-[12px] font-medium text-[var(--on-accent)] transition hover:opacity-90">
              {conflict ? t('wizard.result.rescan') : t('wizard.result.retry')}
            </button>
            <button type="button" onClick={onDone} className="h-8 rounded-full px-2.5 text-[12px] text-[var(--text-muted)] transition hover:text-[var(--text)]">
              {t('wizard.result.close')}
            </button>
          </>
        ) : (
          <>
            {canRemove || result.destination === 'model-platform' ? (
              <button type="button" onClick={() => { void testAgain(); }} disabled={busy}
                className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--border-strong)] px-3 text-[12px] text-[var(--text)] transition hover:bg-[var(--bg-hover)] disabled:opacity-50">
                {busy ? <Loader2 size={12} className="animate-spin" aria-hidden /> : null}{t('wizard.result.testAgain')}
              </button>
            ) : null}
            {canRemove ? (
              <button type="button" onClick={() => { void remove(); }} disabled={busy}
                className="inline-flex h-8 items-center rounded-full px-2.5 text-[12px] text-[var(--text-muted)] transition hover:text-[var(--err,#e06666)] disabled:opacity-50">
                {t('wizard.result.remove')}
              </button>
            ) : null}
            {onModify ? (
              <button type="button" onClick={onModify}
                className="h-8 rounded-full px-2.5 text-[12px] text-[var(--text-muted)] transition hover:text-[var(--text)]">
                {t('wizard.result.environment')}
              </button>
            ) : null}
            <button type="button" onClick={onDone}
              className="inline-flex h-8 items-center rounded-full bg-[var(--accent)] px-3 text-[12px] font-medium text-[var(--on-accent)] transition hover:opacity-90">
              {t('wizard.result.done')}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
