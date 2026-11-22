/**
 * Settings → Services: a media service the person defines themselves — its protocol, address, key and models, with a
 * TTS model's voices. Added or edited; the same form deletes one. Nothing here calls the service: the server validates
 * and keeps it (providers/defined.mjs), and its models then appear in "what makes each kind of media".
 */
import React from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { useT } from '@/i18n';
import { DEFINED_APIS, DEFINED_CAPABILITIES, draftFromProvider, draftToFields, emptyDraft, type DefinedDraft, type ModelDraft } from '@/lib/defined-providers';
import type { DefinedCapability, OwnProvider, ProvidersHook } from '@/lib/providers';
import { Card } from './ProvidersSection';
import { SettingsSelect } from './SettingsSelect';
import { SettingsButton, SettingsField, SettingsInset, settingsError, settingsLink } from './ui';

const fieldClass = 'flex flex-col gap-1.5 text-[13.5px] text-[var(--text-muted)]';
const TEXTAREA = 'w-full min-w-0 resize-y rounded-[8px] border border-[var(--border)] bg-transparent px-3 py-2 text-[13.5px] font-mono leading-[1.45] text-[var(--text)] outline-none transition placeholder:font-sans placeholder:text-[var(--text-faint)] hover:border-[var(--border-strong)] focus:border-[var(--text-muted)]';

/** Add (`provider` null) or edit one of the person's own media services. */
export function DefinedProviderDialog({ provider, hook, onClose }: { provider: OwnProvider | null; hook: ProvidersHook; onClose: () => void }) {
  const t = useT();
  const [draft, setDraft] = React.useState<DefinedDraft>(() => (provider ? draftFromProvider(provider) : emptyDraft()));
  const busy = hook.busy === 'defined' || (provider ? hook.busy === provider.id : false);
  const problem = hook.problemFor === 'defined' || (provider && hook.problemFor === provider.id) ? hook.problem : null;
  const set = <K extends keyof DefinedDraft>(key: K, value: DefinedDraft[K]) => setDraft((current) => ({ ...current, [key]: value }));
  const setModel = (at: number, patch: Partial<ModelDraft>) => setDraft((current) => ({
    ...current,
    models: current.models.map((model, i) => (i === at ? { ...model, ...patch } : model)),
  }));
  const addModel = () => setDraft((current) => ({ ...current, models: [...current.models, { capability: 'tts', id: '', name: '', voices: '' }] }));
  const removeModel = (at: number) => setDraft((current) => ({ ...current, models: current.models.filter((_, i) => i !== at) }));
  const canSave = Boolean(draft.name.trim() && draft.baseURL.trim() && draft.models.some((model) => model.id.trim()));

  const save = async () => {
    if (busy || !canSave) return;
    if (await hook.saveDefined(provider?.id ?? null, draftToFields(draft, provider?.id ?? null))) onClose();
  };
  const remove = async () => {
    if (!provider || busy) return;
    if (!globalThis.confirm?.(t('settings.providers.defined.deleteConfirm').replaceAll('{name}', provider.name))) return;
    if (await hook.removeDefined(provider.id)) onClose();
  };
  const title = provider ? t('settings.providers.defined.titleEdit').replaceAll('{name}', provider.name) : t('settings.providers.defined.titleAdd');

  return (
    <Card label={title} onClose={onClose}>
      <h2 className="pr-8 text-[20px] font-semibold leading-tight tracking-[-0.01em] text-[var(--text)]">{title}</h2>
      <p className="mt-1.5 text-[14px] leading-relaxed text-[var(--text-muted)]">{t('settings.providers.defined.intro')}</p>

      <form className="mt-5 flex flex-col gap-3.5" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <label className={fieldClass}>{t('settings.providers.defined.name')}
          <SettingsField autoFocus value={draft.name} onChange={(event) => set('name', event.target.value)} placeholder={t('settings.providers.defined.namePlaceholder')} maxLength={60} />
        </label>

        <div className="grid gap-3.5 sm:grid-cols-2">
          <div className={fieldClass}>{t('settings.providers.defined.api')}
            <SettingsSelect<string> label={t('settings.providers.defined.api')} value={draft.api}
              options={DEFINED_APIS.map((api) => ({ value: api.value, label: t(`settings.providers.defined.apis.${api.value}`) || api.label }))}
              onChange={(value) => set('api', value)} />
          </div>
          <label className={fieldClass}>{t('settings.providers.defined.baseURL')}
            <SettingsField value={draft.baseURL} onChange={(event) => set('baseURL', event.target.value)} placeholder="https://tts.example.com/v1" spellCheck={false} className="font-mono placeholder:font-sans" />
          </label>
        </div>

        <div className="grid gap-3.5 sm:grid-cols-2">
          <label className={fieldClass}>{t('settings.providers.defined.env')}
            <SettingsField value={draft.apiKeyEnv} onChange={(event) => set('apiKeyEnv', event.target.value)} placeholder="MY_TTS_API_KEY" spellCheck={false} className="font-mono placeholder:font-sans" />
          </label>
          <label className={fieldClass}>{t('settings.providers.defined.keysUrl')}
            <SettingsField value={draft.keysUrl} onChange={(event) => set('keysUrl', event.target.value)} placeholder="https://tts.example.com/keys" spellCheck={false} className="font-mono placeholder:font-sans" />
          </label>
        </div>

        <label className={fieldClass}>{t('settings.providers.defined.key')}
          <SettingsField type="password" autoComplete="off" spellCheck={false} value={draft.key}
            onChange={(event) => { set('key', event.target.value); if (event.target.value) set('removeKey', false); }}
            placeholder={provider?.last4 && !draft.removeKey ? t('settings.providers.defined.keyKeep').replaceAll('{last4}', provider.last4) : t('settings.providers.defined.keyOptional')}
            className="font-mono placeholder:font-sans" />
        </label>
        {provider?.last4 && !draft.key ? (
          <button type="button" className={`${settingsLink} self-start text-[13px]`} onClick={() => set('removeKey', !draft.removeKey)}>
            {t(draft.removeKey ? 'settings.providers.defined.keyKeepIt' : 'settings.providers.defined.removeKey')}
          </button>
        ) : null}

        <div className="mt-1 flex items-center justify-between gap-3">
          <span className="text-[13.5px] font-medium text-[var(--text)]">{t('settings.providers.defined.models')}</span>
          <span className="text-[12.5px] text-[var(--text-faint)]">{t('settings.providers.defined.modelsHint')}</span>
        </div>

        <div className="flex flex-col gap-2.5">
          {draft.models.map((model, at) => (
            <SettingsInset key={at}>
              <div className="flex items-end gap-2">
                <div className={`${fieldClass} w-[152px] shrink-0`}>{t('settings.providers.defined.capability')}
                  <SettingsSelect<DefinedCapability> label={t('settings.providers.defined.capability')} value={model.capability} width={152}
                    options={DEFINED_CAPABILITIES.map((capability) => ({ value: capability, label: t(`settings.providers.verbs.${capability}`) }))}
                    onChange={(value) => setModel(at, { capability: value })} />
                </div>
                <label className={`${fieldClass} flex-1`}>{t('settings.providers.defined.modelId')}
                  <SettingsField value={model.id} onChange={(event) => setModel(at, { id: event.target.value })} placeholder={t('settings.providers.defined.modelIdPlaceholder')} spellCheck={false} className="font-mono placeholder:font-sans" />
                </label>
                <label className={`${fieldClass} flex-1`}>{t('settings.providers.defined.modelName')}
                  <SettingsField value={model.name} onChange={(event) => setModel(at, { name: event.target.value })} placeholder={t('settings.providers.defined.modelNamePlaceholder')} maxLength={120} />
                </label>
                <button type="button" aria-label={t('settings.providers.defined.removeModel')} title={t('settings.providers.defined.removeModel')}
                  disabled={draft.models.length <= 1} onClick={() => removeModel(at)}
                  className="mb-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-[8px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--err)] disabled:opacity-30">
                  <Trash2 size={15} aria-hidden />
                </button>
              </div>
              {model.capability === 'tts' ? (
                <label className={fieldClass}>{t('settings.providers.defined.voices')}
                  <textarea rows={3} value={model.voices} onChange={(event) => setModel(at, { voices: event.target.value })}
                    placeholder={t('settings.providers.defined.voicesPlaceholder')} className={TEXTAREA} />
                </label>
              ) : null}
            </SettingsInset>
          ))}
        </div>
        <div>
          <SettingsButton type="button" onClick={addModel}><Plus size={15} strokeWidth={2} />{t('settings.providers.defined.addModel')}</SettingsButton>
        </div>

        {problem ? <p className={settingsError} role="alert">{problem}</p> : null}

        <div className="mt-2 flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border)] pt-4">
          {provider ? <SettingsButton type="button" variant="quiet" disabled={busy} onClick={() => void remove()} className="mr-auto text-[var(--err)]">{t('settings.providers.defined.delete')}</SettingsButton> : null}
          <SettingsButton type="button" variant="quiet" onClick={onClose}>{t('settings.providers.defined.cancel')}</SettingsButton>
          <SettingsButton type="submit" variant="primary" disabled={busy || !canSave}>{busy ? t('settings.providers.defined.saving') : t('settings.providers.defined.save')}</SettingsButton>
        </div>
      </form>
    </Card>
  );
}
