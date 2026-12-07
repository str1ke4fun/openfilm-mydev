'use client';

/**
 * The first-run wizard: scan this computer for agents, choose one, say where a baseURL + key should go, enter them,
 * and see what happened. It opens by itself on a fresh install, from `OPENFILM_SETUP` / `--setup`, from
 * `openfilm://setup[/<harness>]`, and from the readiness panel's button (state/setup-wizard).
 *
 * The scan, the writes and the probe are the main process's (src/setup-ipc.mjs → src/provider-apply.mjs); this file
 * only asks and shows. A key lives in this component's state, in a password field, until it is sent — then it is
 * cleared, and it is never written anywhere the page can read it back.
 */
import React from 'react';
import { createPortal } from 'react-dom';
import { Loader2, X } from 'lucide-react';
import { useT } from '@/i18n';
import { desktopBridge } from '@/lib/desktop-bridge';
import { syncChatFromSetup } from '@/lib/setup-agent-sync';
import { closeSetupWizard, useSetupWizardOpen, useSetupWizardPreselect } from '@/state/setup-wizard';
import { openEnvironmentPanel } from '@/state/environment-panel';
import {
  canSetUp, defaultApi, destinationNeedsKey, draftErrors, dshChoices, firstDestination, firstDshPick, isReady,
  providerIdFor, type ApplyResult, type DshPick, type HarnessEntry, type ScanReport,
} from '@/lib/setup-wizard';
import { HarnessPicker } from './HarnessPicker';
import { ProviderDestination } from './ProviderDestination';
import { ProviderResult } from './ProviderResult';

type Step = 'scan' | 'choose' | 'start' | 'source' | 'destination' | 'credentials' | 'result';

interface DraftState { baseURL: string; model: string; api: string; key: string; providerId: string; displayName: string; images: boolean; entryId: string }
const EMPTY_DRAFT: DraftState = { baseURL: '', model: '', api: 'openai-responses', key: '', providerId: '', displayName: '', images: true, entryId: '' };

const APIs = [
  ['openai-responses', 'wizard.api.responses'],
  ['openai-completions', 'wizard.api.completions'],
  ['anthropic-messages', 'wizard.api.anthropic'],
] as const;

function failure(error: unknown) {
  return { ok: false as const, code: 'failed', error: error instanceof Error ? error.message : String(error) };
}

export function SetupWizard() {
  const t = useT();
  const open = useSetupWizardOpen();
  const preselect = useSetupWizardPreselect();
  const [report, setReport] = React.useState<ScanReport | null>(null);
  const [scanState, setScanState] = React.useState<'idle' | 'scanning' | 'failed'>('idle');
  const [scanError, setScanError] = React.useState<string | null>(null);
  const [step, setStep] = React.useState<Step>('scan');
  const [chosen, setChosen] = React.useState<HarnessEntry | null>(null);
  const [reconfigure, setReconfigure] = React.useState(false);
  const [destination, setDestination] = React.useState<string | null>(null);
  /* DSH: use a model it already has, or set up a new one */
  const [source, setSource] = React.useState<'existing' | 'new'>('new');
  const [dshPick, setDshPick] = React.useState<DshPick>({ profileId: '', providerId: '', model: '' });
  const [draft, setDraft] = React.useState<DraftState>(EMPTY_DRAFT);
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState<ApplyResult | null>(null);
  const [startError, setStartError] = React.useState<string | null>(null);
  /* the models the provider itself listed, when the person asked for them */
  const [models, setModels] = React.useState<Array<{ id: string; name?: string }> | null>(null);
  const [fetching, setFetching] = React.useState(false);
  const [modelsError, setModelsError] = React.useState<string | null>(null);
  const preselectRef = React.useRef<string | null>(null);
  const started = React.useRef(false);

  const set = (field: keyof DraftState) => (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    setDraft((current) => ({ ...current, [field]: event.target.value }));
    if (errors[field]) setErrors((current) => { const next = { ...current }; delete next[field]; return next; });
    /* another address or format is another service: the list it gave no longer applies */
    if (field === 'baseURL' || field === 'api') { setModels(null); setModelsError(null); }
  };

  const scanNow = React.useCallback(async (): Promise<ScanReport | null> => {
    setScanState('scanning'); setScanError(null);
    const bridge = desktopBridge();
    if (!bridge?.setup) { setScanState('failed'); setScanError(t('wizard.noBridge')); return null; }
    const answer = await bridge.setup.scan(true).catch(failure) as { ok: boolean; report?: unknown; error?: string };
    if (!answer.ok || !answer.report) {
      setScanState('failed'); setScanError(answer.error ?? t('wizard.scanFailed')); return null;
    }
    const next = answer.report as ScanReport;
    setReport(next); setScanState('idle');
    /* the first scan lands on the list; a rescan leaves the person where they were */
    setStep((current) => (current === 'scan' ? 'choose' : current));
    return next;
  }, [t]);

  /* a fresh wizard each time it opens: a new scan, the ask's harness chosen once the scan answers */
  React.useEffect(() => {
    if (!open) { started.current = false; return; }
    if (started.current) return;
    started.current = true;
    preselectRef.current = preselect;
    setReport(null); setScanState('idle'); setScanError(null); setStep('scan');
    setChosen(null); setReconfigure(false); setDestination(null); setDraft(EMPTY_DRAFT);
    setSource('new'); setDshPick({ profileId: '', providerId: '', model: '' });
    setErrors({}); setBusy(false); setResult(null); setStartError(null);
    setModels(null); setFetching(false); setModelsError(null);
    void scanNow().then((found) => {
      if (!found) return;
      const wanted = preselectRef.current;
      preselectRef.current = null;
      const entry = wanted ? found.harnesses.find((harness) => harness.id === wanted) : null;
      if (entry && canSetUp(entry)) pick(entry, isReady(entry));
    });
    // pick only sets state; the scan is the effect's own
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, preselect, scanNow]);

  const dismiss = () => {
    void desktopBridge()?.setup?.dismissWizard().catch(() => null);
    closeSetupWizard();
  };
  React.useEffect(() => {
    if (!open) return undefined;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); dismiss(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
    // dismiss closes over stable setters only
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  function pick(entry: HarnessEntry, add: boolean) {
    setChosen(entry); setReconfigure(add); setStartError(null); setResult(null); setErrors({});
    setDestination(firstDestination(entry, add));
    /* a WorkBuddy model with a stored key first: that is the one that can be copied as it is */
    const entries = entry.config?.models?.entries ?? [];
    const firstEntry = entries.find((model) => model.hasKey) ?? entries[0];
    setDraft({ ...EMPTY_DRAFT, api: defaultApi(entry.id), entryId: firstEntry?.id ?? '' });
    setSource('new'); setDshPick(firstDshPick(entry));
    setModels(null); setModelsError(null);
    setStep(entry.needsApp === true && entry.running === false ? 'start' : entry.id === 'deepseek' && dshChoices(entry).length ? 'source' : 'destination');
  }

  const start = async () => {
    if (!chosen) return;
    setBusy(true); setStartError(null);
    const answer = await desktopBridge()?.setup?.start(chosen.id).catch(failure) ?? failure(t('wizard.start.failed'));
    setBusy(false);
    if (answer.ok) setStep(chosen.id === 'deepseek' && dshChoices(chosen).length ? 'source' : 'destination');
    else setStartError(answer.error ?? t('wizard.start.failed'));
  }

  /* DSH: apply the chosen profile/provider/model to the overlay, or go on to enter a new provider */
  const sourceNext = async () => {
    if (!chosen) return;
    if (source === 'new') { setStep('destination'); return; }
    if (!dshPick.profileId || !dshPick.providerId || !dshPick.model) {
      setErrors({ dshPick: t('wizard.source.choose') });
      return;
    }
    setErrors({}); setBusy(true);
    const answer = await desktopBridge()?.setup?.configure({
      harnessId: chosen.id,
      destination: 'dsh-existing',
      provider: { id: dshPick.providerId, profileId: dshPick.profileId, model: dshPick.model },
      key: '',
    }).catch(failure) ?? failure(t('wizard.error.failed'));
    setBusy(false);
    setResult(answer as ApplyResult);
    setStep('result');
  };;

  /* ask the provider's own address for its models: the key, if typed, lets a service that requires one answer */
  const fetchModels = async () => {
    if (!draft.baseURL.trim()) {
      setErrors((current) => ({ ...current, baseURL: t('wizard.error.address') }));
      return;
    }
    setFetching(true); setModelsError(null);
    const answer = await desktopBridge()?.setup?.listModels?.({
      baseURL: draft.baseURL.trim(), api: draft.api, ...(draft.key.trim() ? { key: draft.key.trim() } : {}),
    }).catch(failure) ?? failure(t('wizard.error.failed'));
    setFetching(false);
    const listed = answer.ok ? (answer.models ?? []) : [];
    if (!listed.length) {
      setModels(null);
      setModelsError(answer.error ?? t('wizard.credentials.modelsFailed'));
      return;
    }
    setModels(listed);
    setDraft((current) => (current.model.trim() ? current : { ...current, model: listed[0].id }));
    setErrors((current) => { const next = { ...current }; delete next.model; return next; });
  };

  const save = async () => {
    if (!chosen || !destination) return;
    /* WorkBuddy's own model: the entry alone is sent; the main process reads its address and key */
    if (!destinationNeedsKey(destination)) {
      if (!draft.entryId) { setErrors({ entryId: t('wizard.credentials.workbuddyChoose') }); return; }
      setErrors({}); setBusy(true);
      const answer = await desktopBridge()?.setup?.configure({
        harnessId: chosen.id,
        destination,
        provider: { id: draft.entryId, api: draft.api },
        key: '',
      }).catch(failure) ?? failure(t('wizard.error.failed'));
      setBusy(false);
      setResult(answer as ApplyResult);
      setStep('result');
      return;
    }
    const providerId = destination === 'openfilm-overlay'
      ? (draft.providerId.trim() || providerIdFor(draft.baseURL, chosen.id))
      : providerIdFor(draft.baseURL, chosen.id);
    const checked = { providerId, api: draft.api, baseURL: draft.baseURL.trim(), model: draft.model.trim(), key: draft.key.trim() };
    const found = draftErrors(checked);
    if (Object.keys(found).length) { setErrors(found); return; }
    setErrors({}); setBusy(true);
    const answer = await desktopBridge()?.setup?.configure({
      harnessId: chosen.id,
      destination,
      provider: {
        id: providerId, api: checked.api, baseURL: checked.baseURL, model: checked.model,
        ...(draft.displayName.trim() ? { displayName: draft.displayName.trim() } : {}),
        ...(destination === 'openfilm-overlay' ? { images: draft.images } : {}),
      },
      key: checked.key,
    }).catch(failure) ?? failure(t('wizard.error.failed'));
    setBusy(false);
    /* sent: the key is not kept, in state or anywhere the page could read it back */
    setDraft((current) => ({ ...current, key: '' }));
    setResult(answer as ApplyResult);
    setStep('result');
  };

  /* The agent and model just set up become the chat's: the composer starts on what Setup wrote. */
  const done = async () => {
    if (result?.ok) {
      syncChatFromSetup(result);
      await desktopBridge()?.setup?.complete().catch(() => null);
      closeSetupWizard();
    } else dismiss();
  };

  const rescan = () => { setStep('choose'); void scanNow(); };

  if (!open) return null;

  const title = step === 'source' && chosen ? t('wizard.source.title').replace('{name}', chosen.label)
    : step === 'credentials' && chosen ? t('wizard.credentials.title').replace('{name}', chosen.label)
      : step === 'destination' && chosen ? t('wizard.destination.title')
        : step === 'start' && chosen ? t('wizard.start.title').replace('{name}', chosen.label)
          : t('wizard.title');
  const subtitle = step === 'choose' ? t('wizard.chooseSubtitle')
    : step === 'source' ? t('wizard.source.subtitle')
      : step === 'destination' ? t('wizard.destination.body')
        : step === 'credentials' ? t('wizard.credentials.subtitle')
          : step === 'result' ? t('wizard.result.subtitle')
            : step === 'start' ? t('wizard.start.body').replace('{name}', chosen?.label ?? '')
              : t('wizard.subtitle');

  return createPortal(
    <div className="fixed inset-0 z-[10060] grid place-items-center bg-black/45 p-4" onMouseDown={(event) => { if (event.target === event.currentTarget) dismiss(); }}>
      <div role="dialog" aria-modal="true" aria-label={t('wizard.title')} data-setup-wizard=""
        className="flex max-h-[86vh] w-[min(560px,calc(100vw-24px))] flex-col overflow-hidden rounded-[14px] border border-[var(--border-strong)] bg-[var(--bg-panel)] shadow-[0_24px_64px_rgba(0,0,0,0.4)]">
        <header className="flex items-start gap-2 border-b border-[var(--border)] px-4 py-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-[14px] font-semibold text-[var(--text)]">{title}</h2>
            <p className="mt-0.5 text-[11.5px] leading-[17px] text-[var(--text-muted)]">{subtitle}</p>
          </div>
          <button type="button" aria-label={t('wizard.close')} title={t('wizard.close')} onClick={dismiss}
            className="-mr-1 -mt-1 flex h-7 w-7 items-center justify-center rounded-full text-[var(--text-faint)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text)]">
            <X size={15} aria-hidden />
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {scanState === 'scanning' && step === 'scan' ? (
            <p className="flex items-center gap-2 py-6 text-[12.5px] text-[var(--text-muted)]"><Loader2 size={14} className="animate-spin" aria-hidden />{t('wizard.scanning')}</p>
          ) : null}
          {scanState === 'failed' && step === 'scan' ? (
            <div className="py-4">
              <p className="text-[12.5px] text-[var(--err,#e06666)]">{t('wizard.scanFailed')}</p>
              {scanError ? <p className="mt-1 break-words text-[11.5px] text-[var(--text-muted)]">{scanError}</p> : null}
              <button type="button" onClick={() => { void scanNow(); }}
                className="mt-3 inline-flex h-8 items-center rounded-full border border-[var(--border-strong)] px-3 text-[12px] text-[var(--text)] transition hover:bg-[var(--bg-hover)]">
                {t('wizard.scanAgain')}
              </button>
            </div>
          ) : null}

          {step === 'choose' && report ? <HarnessPicker report={report} onChoose={pick} onRescan={() => { void scanNow(); }} /> : null}

          {step === 'start' && chosen ? (
            <div>
              <p className="text-[12.5px] leading-[19px] text-[var(--text-muted)]">{t('wizard.start.body').replace('{name}', chosen.label)}</p>
              {startError ? <p className="mt-2 break-words text-[12px] text-[var(--err,#e06666)]">{startError}</p> : null}
              <div className="mt-3 flex items-center gap-2">
                <button type="button" onClick={() => { void start(); }} disabled={busy}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--accent)] px-3 text-[12px] font-medium text-[var(--on-accent)] transition hover:opacity-90 disabled:opacity-50">
                  {busy ? <Loader2 size={12} className="animate-spin" aria-hidden /> : null}{t('wizard.start.start').replace('{name}', chosen.label)}
                </button>
                <button type="button" onClick={() => setStep('destination')} className="h-8 rounded-full px-2.5 text-[12px] text-[var(--text-muted)] transition hover:text-[var(--text)]">
                  {t('wizard.start.skip')}
                </button>
              </div>
            </div>
          ) : null}

          {step === 'source' && chosen ? (
            <div className="flex flex-col gap-2">
              {([
                ['existing', 'wizard.source.existing', 'wizard.source.existingDetail'],
                ['new', 'wizard.source.new', 'wizard.source.newDetail'],
              ] as const).map(([id, label, detail]) => (
                <button key={id} type="button" role="radio" aria-checked={source === id} onClick={() => setSource(id)}
                  className={`flex items-start gap-2.5 rounded-[10px] border px-3 py-2.5 text-left transition ${source === id
                    ? 'border-[var(--accent)] bg-[var(--bg-field)]'
                    : 'border-[var(--border)] bg-[var(--bg-field)]/60 hover:bg-[var(--bg-hover)]'}`}>
                  <span className={`mt-[2px] flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border ${source === id ? 'border-[var(--accent)]' : 'border-[var(--border-strong)]'}`}>
                    {source === id ? <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]" /> : null}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13px] font-medium text-[var(--text)]">{t(label)}</span>
                    <span className="mt-0.5 block text-[11.5px] leading-[17px] text-[var(--text-muted)]">{t(detail)}</span>
                  </span>
                </button>
              ))}
              {source === 'existing' ? (
                <div className="flex flex-col gap-2 rounded-[10px] border border-[var(--border)] bg-[var(--bg-field)]/40 p-2.5">
                  {dshChoices(chosen).map((profile) => (
                    <div key={profile.id}>
                      <p className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--text-muted)]">
                        <span className="font-medium text-[var(--text)]">{profile.name}</span>
                        <code className="text-[10.5px] text-[var(--text-faint)]">{profile.id}</code>
                        {profile.isCurrent ? <span className="rounded-full bg-[var(--bg-raised)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)]">{t('wizard.source.current')}</span> : null}
                      </p>
                      <div className="mt-1 flex flex-col gap-1.5">
                        {profile.providers.filter((provider) => provider.models.length).map((provider) => {
                          const picked = dshPick.profileId === profile.id && dshPick.providerId === provider.id;
                          const wanted = profile.defaultModel?.provider === provider.id ? profile.defaultModel.model ?? '' : '';
                          const model = provider.models.includes(wanted) ? wanted : provider.models[0];
                          return (
                            <label key={provider.id} className={`flex items-start gap-2.5 rounded-[8px] border px-2.5 py-2 transition ${picked
                              ? 'border-[var(--accent)] bg-[var(--bg-field)]'
                              : 'border-[var(--border)] bg-[var(--bg-field)]/60 hover:bg-[var(--bg-hover)]'}`}>
                              <input type="radio" name="setup-dsh-provider" checked={picked}
                                onChange={() => setDshPick({ profileId: profile.id, providerId: provider.id, model })}
                                className="mt-[3px] h-3.5 w-3.5 shrink-0 accent-[var(--accent)]" />
                              <span className="min-w-0 flex-1">
                                <span className="flex flex-wrap items-center gap-1.5">
                                  <span className="text-[12.5px] font-medium text-[var(--text)]">{provider.displayName ?? provider.id}</span>
                                  <code className="text-[10.5px] text-[var(--text-faint)]">{provider.id}</code>
                                  {provider.hasKey ? null : (
                                    <span className="rounded-full bg-[var(--warn-soft,rgba(180,120,0,.16))] px-1.5 py-0.5 text-[10.5px] text-[var(--warn,#d9a441)]">{t('wizard.credentials.workbuddyNoKey')}</span>
                                  )}
                                </span>
                                {picked && provider.models.length > 1 ? (
                                  <select value={dshPick.model} onChange={(event) => setDshPick((current) => ({ ...current, model: event.target.value }))}
                                    className="mt-1 h-7 w-full min-w-0 rounded-[6px] border border-[var(--border)] bg-[var(--bg-raised)] px-2 text-[11.5px] text-[var(--text)] outline-none focus:border-[var(--border-strong)]">
                                    {provider.models.map((name) => <option key={name} value={name}>{name}</option>)}
                                  </select>
                                ) : (
                                  <span className="mt-0.5 block break-all text-[11px] text-[var(--text-faint)]">{provider.models.join(', ')}</span>
                                )}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                  {errors.dshPick ? <span className="text-[11px] text-[var(--err,#e06666)]">{errors.dshPick}</span> : null}
                  <p className="text-[11px] leading-[16px] text-[var(--text-faint)]">{t('wizard.source.note')}</p>
                </div>
              ) : null}
              <div className="mt-1 flex items-center gap-2">
                <button type="button" onClick={() => { void sourceNext(); }} disabled={busy}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--accent)] px-3 text-[12px] font-medium text-[var(--on-accent)] transition hover:opacity-90 disabled:opacity-50">
                  {busy ? <Loader2 size={12} className="animate-spin" aria-hidden /> : null}
                  {source === 'existing' ? t('wizard.source.use') : t('wizard.destination.continue')}
                </button>
                <button type="button" onClick={() => setStep('choose')} className="h-8 rounded-full px-2.5 text-[12px] text-[var(--text-muted)] transition hover:text-[var(--text)]">
                  {t('wizard.back')}
                </button>
              </div>
            </div>
          ) : null}

          {step === 'destination' && chosen ? (
            <div>
              <ProviderDestination entry={chosen} value={destination} onChange={setDestination} />
              {reconfigure ? <p className="mt-2 text-[11.5px] text-[var(--text-faint)]">{t('wizard.destination.reconfigure')}</p> : null}
              <div className="mt-3 flex items-center gap-2">
                <button type="button" onClick={() => setStep('credentials')} disabled={!destination}
                  className="inline-flex h-8 items-center rounded-full bg-[var(--accent)] px-3 text-[12px] font-medium text-[var(--on-accent)] transition hover:opacity-90 disabled:opacity-50">
                  {t('wizard.destination.continue')}
                </button>
                <button type="button" onClick={() => setStep(dshChoices(chosen).length ? 'source' : 'choose')} className="h-8 rounded-full px-2.5 text-[12px] text-[var(--text-muted)] transition hover:text-[var(--text)]">
                  {t('wizard.back')}
                </button>
              </div>
            </div>
          ) : null}

          {step === 'credentials' && chosen ? (
            <form className="flex flex-col gap-2.5" onSubmit={(event) => { event.preventDefault(); void save(); }}>
              {destinationNeedsKey(destination) ? (
                <>
              {destination === 'openfilm-overlay' ? (
                <div className="grid grid-cols-2 gap-2">
                  <Field label={t('wizard.credentials.providerId')} hint={t('wizard.credentials.providerIdHint')}
                    value={draft.providerId} onChange={set('providerId')} placeholder={providerIdFor(draft.baseURL, chosen.id)} error={errors.providerId} mono />
                  <Field label={t('wizard.credentials.displayName')} value={draft.displayName} onChange={set('displayName')} error={errors.displayName} />
                </div>
              ) : null}
              <Field label={t('wizard.credentials.baseURL')} value={draft.baseURL} onChange={set('baseURL')} placeholder="https://api.example.com/v1" error={errors.baseURL} mono />
              <div className="grid grid-cols-2 gap-2">
                <Field label={t('wizard.credentials.model')} hint={t('wizard.credentials.modelHint')} value={draft.model} onChange={set('model')} error={errors.model} mono list={models ? 'setup-model-options' : undefined} />
                <label className="flex min-w-0 flex-col gap-1 text-[11.5px] text-[var(--text-muted)]">
                  <span>{t('wizard.credentials.api')}</span>
                  <select value={draft.api} onChange={set('api')}
                    className="h-8 rounded-[6px] border border-[var(--border)] bg-[var(--bg-raised)] px-2 text-[12px] text-[var(--text)] outline-none focus:border-[var(--border-strong)]">
                    {APIs.map(([id, words]) => <option key={id} value={id}>{t(words)}</option>)}
                  </select>
                </label>
              </div>
              <div className="-mt-1 flex min-w-0 items-center gap-2">
                <button type="button" onClick={() => { void fetchModels(); }} disabled={fetching}
                  className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-[var(--border-strong)] px-2.5 text-[11.5px] text-[var(--text)] transition hover:bg-[var(--bg-hover)] disabled:opacity-50">
                  {fetching ? <Loader2 size={11} className="animate-spin" aria-hidden /> : null}{t('wizard.credentials.fetchModels')}
                </button>
                {models ? <span className="min-w-0 truncate text-[11px] text-[var(--text-faint)]">{t('wizard.credentials.modelsFound').replace('{n}', String(models.length))}</span> : null}
                {modelsError ? <span className="min-w-0 break-words text-[11px] text-[var(--err,#e06666)]">{modelsError}</span> : null}
              </div>
              {models ? (
                <datalist id="setup-model-options">
                  {models.map((model) => <option key={model.id} value={model.id}>{model.name ?? model.id}</option>)}
                </datalist>
              ) : null}
              <Field label={t('wizard.credentials.key')} hint={t('wizard.credentials.keyHint')} value={draft.key} onChange={set('key')} error={errors.key} mono password />
              {destination === 'openfilm-overlay' ? (
                <div className="flex flex-col gap-0.5">
                  <label className="flex items-center gap-2 text-[11.5px] text-[var(--text-muted)]">
                    <input type="checkbox" checked={draft.images} onChange={(event) => setDraft((current) => ({ ...current, images: event.target.checked }))}
                      className="h-3.5 w-3.5 accent-[var(--accent)]" />
                    <span>{t('wizard.credentials.images')}</span>
                  </label>
                  <span className="pl-[22px] text-[11px] text-[var(--text-faint)]">{t('wizard.credentials.imagesHint')}</span>
                </div>
              ) : destination === 'openfilm-byok' ? (
                <p className="text-[11px] text-[var(--text-faint)]">{t('wizard.credentials.byokImages')}</p>
              ) : null}
                </>
              ) : (
                <div className="flex flex-col gap-1.5">
                  <span className="text-[11.5px] text-[var(--text-muted)]">{t('wizard.credentials.workbuddyModels')}</span>
                  {(chosen.config?.models?.entries ?? []).map((model) => {
                    const picked = draft.entryId === model.id;
                    return (
                      <label key={model.id}
                        className={`flex items-start gap-2.5 rounded-[10px] border px-3 py-2 text-left transition ${picked
                          ? 'border-[var(--accent)] bg-[var(--bg-field)]'
                          : 'border-[var(--border)] bg-[var(--bg-field)]/60 hover:bg-[var(--bg-hover)]'}`}>
                        <input type="radio" name="setup-workbuddy-model" checked={picked} onChange={() => setDraft((current) => ({ ...current, entryId: model.id }))}
                          className="mt-[3px] h-3.5 w-3.5 shrink-0 accent-[var(--accent)]" />
                        <span className="min-w-0 flex-1">
                          <span className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[13px] font-medium text-[var(--text)]">{model.name}</span>
                            {model.hasKey ? null : (
                              <span className="rounded-full bg-[var(--warn-soft,rgba(180,120,0,.16))] px-1.5 py-0.5 text-[10.5px] text-[var(--warn,#d9a441)]">{t('wizard.credentials.workbuddyNoKey')}</span>
                            )}
                          </span>
                          <span className="mt-0.5 block break-all text-[11px] text-[var(--text-faint)]">{model.baseURL || '—'} · {model.models.join(', ')}</span>
                        </span>
                      </label>
                    );
                  })}
                  {errors.entryId ? <span className="text-[11px] text-[var(--err,#e06666)]">{errors.entryId}</span> : null}
                  <label className="flex min-w-0 flex-col gap-1 pt-1 text-[11.5px] text-[var(--text-muted)]">
                    <span>{t('wizard.credentials.api')}</span>
                    <select value={draft.api} onChange={set('api')}
                      className="h-8 rounded-[6px] border border-[var(--border)] bg-[var(--bg-raised)] px-2 text-[12px] text-[var(--text)] outline-none focus:border-[var(--border-strong)]">
                      {APIs.map(([id, words]) => <option key={id} value={id}>{t(words)}</option>)}
                    </select>
                  </label>
                  <p className="text-[11px] leading-[16px] text-[var(--text-faint)]">{t('wizard.credentials.workbuddyCopy')}</p>
                </div>
              )}
              <div className="mt-1 flex items-center gap-2">
                <button type="submit" disabled={busy}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--accent)] px-3 text-[12px] font-medium text-[var(--on-accent)] transition hover:opacity-90 disabled:opacity-50">
                  {busy ? <Loader2 size={12} className="animate-spin" aria-hidden /> : null}{t('wizard.credentials.save')}
                </button>
                <button type="button" onClick={() => setStep('destination')} className="h-8 rounded-full px-2.5 text-[12px] text-[var(--text-muted)] transition hover:text-[var(--text)]">
                  {t('wizard.back')}
                </button>
              </div>
            </form>
          ) : null}

          {step === 'result' && result && chosen ? (
            <ProviderResult result={result} harness={chosen} onDone={() => { void done(); }} onRetry={() => setStep(result.destination === 'dsh-existing' ? 'source' : 'credentials')} onRescan={rescan}
              onModify={() => { closeSetupWizard(); openEnvironmentPanel(); }} />
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function Field({ label, hint, value, onChange, error, placeholder, mono, password, list }: {
  label: string;
  hint?: string;
  value: string;
  onChange: (event: React.ChangeEvent<HTMLInputElement>) => void;
  error?: string;
  placeholder?: string;
  mono?: boolean;
  password?: boolean;
  list?: string;
}) {
  return (
    <label className="flex min-w-0 flex-col gap-1 text-[11.5px] text-[var(--text-muted)]">
      <span>{label}</span>
      <input value={value} onChange={onChange} placeholder={placeholder} list={list}
        type={password ? 'password' : 'text'} autoComplete="off" spellCheck={false}
        className={`h-8 min-w-0 rounded-[6px] border bg-[var(--bg-raised)] px-2 text-[12px] text-[var(--text)] outline-none ${error ? 'border-[var(--err,#e06666)]' : 'border-[var(--border)] focus:border-[var(--border-strong)]'} ${mono ? 'font-mono' : ''}`} />
      {error ? <span className="text-[11px] text-[var(--err,#e06666)]">{error}</span> : hint ? <span className="text-[11px] text-[var(--text-faint)]">{hint}</span> : null}
    </label>
  );
}
