'use client';

/**
 * The model platform: one place for which service Claude Code, Codex and DeepSeek Harness use.
 *
 * It shows each harness's current provider and model, every provider OpenFilm knows (including the person's CC-switch
 * profiles, imported once), each key's source and last four characters, and lets the person switch, test, add, edit,
 * delete, or import. Keys never come back to the page: the backend keeps them sealed.
 */
import React from 'react';
import { ArrowRightLeft, Check, Download, Loader2, Pencil, Plus, RefreshCw, Trash2, Upload, X, Zap } from 'lucide-react';
import { useUiLocale } from '@/i18n';
import { desktopBridge, type ModelHarnessView, type ModelList, type ModelProfileView } from '@/lib/desktop-bridge';

const EN = {
  title: 'Models', subtitle: 'Which model service each harness uses. Keys are sealed by OpenFilm; only the last four are shown.',
  switch: 'Use', test: 'Test', edit: 'Edit', remove: 'Delete', add: 'Add profile', importCc: 'Import from CC-switch',
  importCurrent: 'Import current settings', inUse: 'In use', using: 'Using', models: 'Models', defaultModel: 'Default model',
  key: { openfilm: 'OpenFilm', config: 'Config file', env: 'Environment', dsh: 'DSH', missing: 'Missing' },
  name: 'Name', baseURL: 'Base URL', api: 'Protocol', modelsField: 'Models (comma-separated)', keyField: 'API key (blank keeps the current one)',
  notes: 'Notes', save: 'Save', cancel: 'Cancel', close: 'Close', dshNote: 'DSH keeps these profiles itself. OpenFilm applies the selected one to the ACP overlay the chat starts with.',
  useProfile: 'Use this profile', profile: 'Profile', noProfiles: 'No providers here yet.', noBridge: 'This page is not in the desktop app.',
  loading: 'Reading the harnesses…', failed: 'That did not work.', imported: 'Imported', noCurrent: 'No current settings', setKey: 'Set key', keyPlaceholder: 'API key',
  clearKey: 'Clear the stored key', confirmDelete: 'Delete {name}? Its stored key goes with it.', refresh: 'Read again', useProvider: 'Use',
  importDsh: 'Import all DSH models', dshCount: 'OpenFilm chat can use {chat} of DSH\'s {total} providers.',
  syncDsh: 'Sync to DSH Desktop', confirmSync: 'Replace the provider list in the DSH Desktop profile with OpenFilm\'s overlay? A backup of the current file is kept first.',
  syncedTo: 'Synced to', backupKept: 'backup',
};

const ZH: typeof EN = {
  title: '模型管理', subtitle: '每个 harness 用哪个模型服务。密钥由 OpenFilm 封装，只显示最后四位。',
  switch: '使用', test: '测试', edit: '编辑', remove: '删除', add: '添加配置', importCc: '从 CC-switch 导入',
  importCurrent: '导入当前设置', inUse: '正在使用', using: '当前', models: '模型', defaultModel: '默认模型',
  key: { openfilm: 'OpenFilm', config: '配置文件', env: '环境变量', dsh: 'DSH', missing: '缺少' },
  name: '名称', baseURL: '地址', api: '协议', modelsField: '模型（逗号分隔）', keyField: 'API Key（留空则保留现有）',
  notes: '备注', save: '保存', cancel: '取消', close: '关闭', dshNote: '这些是 DSH 自己的 profile；OpenFilm 把选中的一套应用到聊天启动时使用的 ACP overlay。',
  useProfile: '使用这个 profile', profile: 'Profile', noProfiles: '还没有 provider。', noBridge: '这个页面不在桌面应用里。',
  loading: '正在读取各 harness…', failed: '没有成功。', imported: '已导入', noCurrent: '没有当前设置', setKey: '设置密钥', keyPlaceholder: 'API Key',
  clearKey: '清除已存密钥', confirmDelete: '删除 {name}？它的已存密钥也会删除。', refresh: '重新读取', useProvider: '使用',
  importDsh: '导入全部 DSH 模型', dshCount: 'OpenFilm 聊天可用 DSH 全部 {total} 个 provider 中的 {chat} 个。',
  syncDsh: '同步到 DSH Desktop', confirmSync: '用 OpenFilm 的 overlay 替换 DSH Desktop profile 的 provider 列表？会先备份当前文件。',
  syncedTo: '已同步到', backupKept: '备份',
};

type Draft = {
  id?: string;
  harness: 'claude' | 'codex';
  name: string;
  api: string;
  baseURL: string;
  models: string;
  defaultModel: string;
  key: string;
  notes: string;
};

const keyLabel = (L: typeof EN, status: string) => L.key[status as keyof typeof L.key] ?? status;

function KeyBadge({ L, profile }: { L: typeof EN; profile: { keyStatus: string; last4: string | null } }) {
  const missing = profile.keyStatus === 'missing';
  return (
    <span className={`rounded-full px-1.5 py-0.5 text-[10.5px] ${missing ? 'bg-[var(--warn-soft,rgba(180,120,0,.16))] text-[var(--warn,#d9a441)]' : 'bg-[var(--bg-raised)] text-[var(--text-muted)]'}`}>
      {keyLabel(L, profile.keyStatus)}{profile.last4 ? ` · ****${profile.last4}` : ''}
    </span>
  );
}

function ProfileForm({ L, draft, busy, onChange, onCancel, onSave }: {
  L: typeof EN; draft: Draft; busy: boolean; onChange: (draft: Draft) => void; onCancel: () => void; onSave: () => void;
}) {
  const field = 'mt-1 w-full rounded-[6px] border border-[var(--border)] bg-[var(--bg-raised)] px-2 py-1.5 text-[12.5px] text-[var(--text)] outline-none focus:border-[var(--border-strong)]';
  const label = 'text-[11.5px] text-[var(--text-muted)]';
  return (
    <div className="mt-2 grid gap-2 rounded-[8px] border border-[var(--border)] bg-[var(--bg-field)]/50 p-3 sm:grid-cols-2">
      <label className={`${label} sm:col-span-2`}>{L.name}<input className={field} value={draft.name} onChange={(e) => onChange({ ...draft, name: e.target.value })} autoFocus /></label>
      <label className={label}>{L.baseURL}<input className={field} value={draft.baseURL} onChange={(e) => onChange({ ...draft, baseURL: e.target.value })} placeholder="https://…" /></label>
      <label className={label}>{L.api}
        <select className={field} value={draft.api} onChange={(e) => onChange({ ...draft, api: e.target.value })}>
          {draft.harness === 'claude' ? <option value="anthropic-messages">anthropic-messages</option> : <><option value="openai-responses">openai-responses</option><option value="openai-completions">openai-completions</option></>}
        </select>
      </label>
      <label className={label}>{L.modelsField}<input className={field} value={draft.models} onChange={(e) => onChange({ ...draft, models: e.target.value })} placeholder="model-a, model-b" /></label>
      <label className={label}>{L.defaultModel}<input className={field} value={draft.defaultModel} onChange={(e) => onChange({ ...draft, defaultModel: e.target.value })} /></label>
      <label className={`${label} sm:col-span-2`}>{L.keyField}<input className={field} type="password" autoComplete="off" value={draft.key} onChange={(e) => onChange({ ...draft, key: e.target.value })} placeholder={L.keyPlaceholder} /></label>
      <div className="flex items-center gap-2 sm:col-span-2">
        <button type="button" disabled={busy} onClick={onSave} className="inline-flex h-7 items-center gap-1 rounded-full bg-[var(--accent)] px-3 text-[12px] font-medium text-[var(--on-accent)] disabled:opacity-50">
          {busy ? <Loader2 size={12} className="animate-spin" aria-hidden /> : <Check size={12} aria-hidden />}{L.save}
        </button>
        <button type="button" onClick={onCancel} className="h-7 rounded-full px-2 text-[12px] text-[var(--text-muted)] hover:text-[var(--text)]">{L.cancel}</button>
      </div>
    </div>
  );
}

function ProfileCard({ L, profile, busy, onSwitch, onTest, onEdit, onRemove }: {
  L: typeof EN; profile: ModelProfileView; busy: string | null;
  onSwitch: () => void; onTest: () => void; onEdit?: () => void; onRemove?: () => void;
}) {
  const current = profile.isCurrent;
  return (
    <li className={`rounded-[10px] border px-3 py-2.5 ${current ? 'border-[var(--accent)]' : 'border-[var(--border)]'} bg-[var(--bg-field)]/60`} data-model-profile={profile.id}>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[13px] font-medium text-[var(--text)]">{profile.name}</span>
            {current ? <span className="rounded-full bg-[var(--accent)] px-1.5 py-0.5 text-[10.5px] text-[var(--on-accent)]">{L.inUse}</span> : null}
            <KeyBadge L={L} profile={profile} />
            {profile.source === 'cc-switch' ? <span className="text-[10.5px] text-[var(--text-faint)]">CC-switch</span> : null}
          </div>
          <p className="mt-0.5 break-all text-[11.5px] text-[var(--text-muted)]">{profile.api} · {profile.baseURL || 'official'}</p>
          <p className="text-[11.5px] text-[var(--text-faint)]">{L.models}: {(profile.models ?? []).join(', ') || '—'}{profile.defaultModel ? ` · ${L.defaultModel}: ${profile.defaultModel}` : ''}</p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
          <button type="button" onClick={onSwitch} disabled={busy !== null || current} className="inline-flex h-7 items-center gap-1 rounded-full border border-[var(--border-strong)] px-2 text-[11.5px] text-[var(--text)] transition hover:bg-[var(--bg-hover)] disabled:opacity-40">
            {busy === `switch:${profile.id}` ? <Loader2 size={11} className="animate-spin" aria-hidden /> : <ArrowRightLeft size={11} aria-hidden />}{L.switch}
          </button>
          <button type="button" onClick={onTest} disabled={busy !== null} className="inline-flex h-7 items-center gap-1 rounded-full px-2 text-[11.5px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text)] disabled:opacity-40">
            {busy === `test:${profile.id}` ? <Loader2 size={11} className="animate-spin" aria-hidden /> : <Zap size={11} aria-hidden />}{L.test}
          </button>
          {onEdit && profile.source !== 'current' ? <button type="button" onClick={onEdit} aria-label={L.edit} title={L.edit} className="grid h-7 w-7 place-items-center rounded-full text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"><Pencil size={12} aria-hidden /></button> : null}
          {onRemove && profile.source !== 'current' ? <button type="button" onClick={onRemove} aria-label={L.remove} title={L.remove} className="grid h-7 w-7 place-items-center rounded-full text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--err)]"><Trash2 size={12} aria-hidden /></button> : null}
        </div>
      </div>
    </li>
  );
}

export function ModelPlatform({ open, onClose, initialTab = 'claude' }: { open: boolean; onClose: () => void; initialTab?: 'claude' | 'codex' | 'deepseek' }) {
  const zh = useUiLocale() === 'zh-CN';
  const L = zh ? ZH : EN;
  const bridge = desktopBridge();
  const [list, setList] = React.useState<ModelList | null>(null);
  const [tab, setTab] = React.useState<'claude' | 'codex' | 'deepseek'>(initialTab);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [note, setNote] = React.useState<string | null>(null);
  const [draft, setDraft] = React.useState<Draft | null>(null);
  const [dshId, setDshId] = React.useState<string | null>(null);

  React.useEffect(() => { if (open) setTab(initialTab); }, [open, initialTab]);

  const refresh = React.useCallback(async () => {
    if (!bridge?.models) { setNote(L.noBridge); return; }
    setBusy('list'); setNote(null);
    try {
      const next = await bridge.models.list();
      setList(next);
      const dsh = next.harnesses.find((h) => h.id === 'deepseek');
      setDshId((current) => current && dsh?.profiles.some((p) => p.id === current) ? current : dsh?.activeId ?? dsh?.profiles[0]?.id ?? null);
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally { setBusy(null); }
  }, [bridge, L.noBridge]);

  React.useEffect(() => { if (open) void refresh(); }, [open, refresh]);

  if (!open) return null;
  const harness = list?.harnesses.find((h) => h.id === tab) as ModelHarnessView | undefined;
  const current = harness?.profiles.find((p) => p.isCurrent);
  const dsh = list?.harnesses.find((h) => h.id === 'deepseek');
  const dshProfile = dsh?.profiles.find((p) => p.id === dshId) ?? dsh?.profiles.find((p) => p.isCurrent) ?? dsh?.profiles[0];

  const run = async (key: string, action: () => Promise<{ ok: boolean; list?: ModelList; error?: string; code?: string }>) => {
    setBusy(key); setNote(null);
    const result = await action().catch((e) => ({ ok: false, error: e instanceof Error ? e.message : String(e), list: undefined as ModelList | undefined }));
    setBusy(null);
    if (result.ok) { if (result.list) setList(result.list); else await refresh(); }
    else setNote(result.error ?? L.failed);
    return result;
  };

  const switchProfile = (harnessId: string, id: string) => run(`switch:${id}`, () => bridge!.models!.switch(harnessId, id).then((r) => ({ ...r, list: r.list })));
  const testProfile = (harnessId: string, id: string) => run(`test:${id}`, async () => {
    const result = await bridge!.models!.probe(harnessId, id);
    if (!result.ok) return { ok: false, error: result.error ?? `HTTP ${result.status ?? '?'}` };
    setNote(`${L.test}: ${result.status ?? 200} · ${result.latencyMs ?? '?'} ms`);
    return { ok: true };
  });

  const saveDraft = () => {
    if (!draft) return;
    void run('save', async () => {
      const result = await bridge!.models!.save({
        ...draft,
        models: draft.models.split(',').map((m) => m.trim()).filter(Boolean),
        key: draft.key || undefined,
      });
      if (result.ok) setDraft(null);
      return result;
    });
  };

  const editProfile = (profile: ModelProfileView) => setDraft({
    id: profile.id, harness: profile.harness as 'claude' | 'codex', name: profile.name, api: profile.api,
    baseURL: profile.baseURL, models: (profile.models ?? []).join(', '), defaultModel: profile.defaultModel ?? '',
    key: '', notes: profile.notes ?? '',
  });

  const removeProfile = (profile: ModelProfileView) => {
    if (!globalThis.confirm?.(L.confirmDelete.replace('{name}', profile.name))) return;
    void run(`remove:${profile.id}`, () => bridge!.models!.remove(profile.harness, profile.id));
  };

  const importSource = (source: 'cc-switch' | 'current', harnessId?: string) => {
    void run(`import:${source}`, async () => {
      const result = await bridge!.models!.import(source, harnessId);
      if (result.ok) setNote(`${L.imported}: ${result.count ?? 1}`);
      return result;
    });
  };

  /* Copy every DSH profile's providers into the ACP overlay the chat starts with. */
  const importDsh = () => {
    void run('import-dsh', async () => {
      const result = await bridge!.models!.importDsh();
      if (result.ok) setNote(`${L.imported}: ${result.count ?? 0}`);
      return result;
    });
  };
  /* Copy the saved overlay into DSH's own desktop profile, after a second confirmation and a backup. */
  const syncDesktop = () => {
    if (!globalThis.confirm?.(L.confirmSync)) return;
    void (async () => {
      setBusy('sync-dsh'); setNote(null);
      const result = await bridge!.harness?.sync?.({ from: 'acp', to: 'desktop' }) ?? { ok: false, error: L.failed };
      setBusy(null);
      if (result.ok) setNote(`${L.syncedTo}: ${result.path ?? ''}${result.backup ? ` · ${L.backupKept}: ${result.backup}` : ''}`);
      else setNote(result.error ?? L.failed);
    })();
  };
  const dshTotal = (dsh?.profiles ?? []).reduce((count, profile) => count + (profile.providers?.length ?? 0), 0);  const dshChat = (dsh?.profiles ?? []).filter((profile) => profile.isCurrent)
    .reduce((count, profile) => count + (profile.providers?.length ?? 0), 0);

  return (
    <div className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/45 p-4" role="dialog" aria-modal="true" aria-label={L.title} data-model-platform="">
      <div className="flex max-h-[88vh] w-full max-w-[780px] flex-col overflow-hidden rounded-[14px] border border-[var(--border-strong)] bg-[var(--bg-panel)] shadow-[0_20px_70px_rgba(0,0,0,.45)]">
        <header className="flex items-start gap-2 border-b border-[var(--border)] px-4 py-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-[15px] font-semibold text-[var(--text)]">{L.title}</h2>
            <p className="mt-0.5 text-[11.5px] leading-[17px] text-[var(--text-muted)]">{L.subtitle}</p>
          </div>
          <button type="button" aria-label={L.close} title={L.close} onClick={onClose} className="-mr-1 -mt-1 flex h-7 w-7 items-center justify-center rounded-full text-[var(--text-faint)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"><X size={15} aria-hidden /></button>
        </header>

        <div className="flex items-center gap-1 border-b border-[var(--border)] px-3 py-2">
          {(list?.harnesses ?? [{ id: 'claude', label: 'Claude Code' }, { id: 'codex', label: 'Codex' }, { id: 'deepseek', label: 'DeepSeek Harness' }] as ModelHarnessView[]).map((item) => (
            <button key={item.id} type="button" onClick={() => { setTab(item.id); setDraft(null); }}
              className={`rounded-full px-3 py-1 text-[12px] transition ${tab === item.id ? 'bg-[var(--accent)] text-[var(--on-accent)]' : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]'}`}>
              {item.label}
            </button>
          ))}
          <button type="button" onClick={() => { void refresh(); }} disabled={busy === 'list'} className="ml-auto grid h-7 w-7 place-items-center rounded-full text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]" aria-label={L.refresh} title={L.refresh}>
            {busy === 'list' ? <Loader2 size={13} className="animate-spin" aria-hidden /> : <RefreshCw size={13} aria-hidden />}
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {tab !== 'deepseek' ? (
            <>
              {current ? (
                <p className="mb-2 rounded-[8px] bg-[var(--bg-field)] px-3 py-2 text-[12px] text-[var(--text-muted)]">
                  {L.using}: <span className="font-medium text-[var(--text)]">{current.name}</span>{current.defaultModel ? ` · ${current.defaultModel}` : ''} · <KeyBadge L={L} profile={current} />
                </p>
              ) : <p className="mb-2 text-[12px] text-[var(--text-faint)]">{L.noCurrent}</p>}
              <ul className="flex flex-col gap-1.5">
                {(harness?.profiles ?? []).map((profile) => (
                  <React.Fragment key={profile.id}>
                    <ProfileCard L={L} profile={profile} busy={busy}
                      onSwitch={() => { void switchProfile(profile.harness, profile.id); }}
                      onTest={() => { void testProfile(profile.harness, profile.id); }}
                      onEdit={() => editProfile(profile)}
                      onRemove={() => removeProfile(profile)} />
                    {draft?.id === profile.id ? <ProfileForm L={L} draft={draft} busy={busy === 'save'} onChange={setDraft} onCancel={() => setDraft(null)} onSave={saveDraft} /> : null}
                  </React.Fragment>
                ))}
              </ul>
              {draft && !draft.id ? <ProfileForm L={L} draft={draft} busy={busy === 'save'} onChange={setDraft} onCancel={() => setDraft(null)} onSave={saveDraft} /> : null}
              {!harness?.profiles.length && !draft ? <p className="rounded-[8px] border border-dashed border-[var(--border)] px-3 py-5 text-center text-[12.5px] text-[var(--text-muted)]">{L.noProfiles}</p> : null}
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" onClick={() => setDraft({ harness: tab as 'claude' | 'codex', name: '', api: tab === 'claude' ? 'anthropic-messages' : 'openai-responses', baseURL: '', models: '', defaultModel: '', key: '', notes: '' })}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--border-strong)] px-3 text-[12px] text-[var(--text)] hover:bg-[var(--bg-hover)]"><Plus size={12} aria-hidden />{L.add}</button>
                <button type="button" onClick={() => importSource('current', tab)} className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--border-strong)] px-3 text-[12px] text-[var(--text)] hover:bg-[var(--bg-hover)]"><Download size={12} aria-hidden />{L.importCurrent}</button>
                <button type="button" onClick={() => importSource('cc-switch')} className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--border-strong)] px-3 text-[12px] text-[var(--text)] hover:bg-[var(--bg-hover)]"><Download size={12} aria-hidden />{L.importCc}</button>
              </div>
            </>
          ) : (
            <>
              <p className="mb-2 rounded-[8px] bg-[var(--bg-field)] px-3 py-2 text-[11.5px] leading-[17px] text-[var(--text-muted)]">{L.dshNote}</p>
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <p className="min-w-0 flex-1 text-[11.5px] text-[var(--text-muted)]">{L.dshCount.replace('{chat}', String(dshChat)).replace('{total}', String(dshTotal))}</p>
                <button type="button" onClick={importDsh} disabled={busy !== null || dshTotal === 0}
                  className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-[var(--border-strong)] px-2.5 text-[11.5px] text-[var(--text)] hover:bg-[var(--bg-hover)] disabled:opacity-40">
                  {busy === 'import-dsh' ? <Loader2 size={11} className="animate-spin" aria-hidden /> : <Download size={11} aria-hidden />}{L.importDsh}
                </button>
                <button type="button" onClick={syncDesktop} disabled={busy !== null}
                  className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-[var(--border-strong)] px-2.5 text-[11.5px] text-[var(--text)] hover:bg-[var(--bg-hover)] disabled:opacity-40">
                  {busy === 'sync-dsh' ? <Loader2 size={11} className="animate-spin" aria-hidden /> : <Upload size={11} aria-hidden />}{L.syncDsh}
                </button>
              </div>
              <div className="mb-3 flex flex-wrap gap-1.5">
                {(dsh?.profiles ?? []).map((profile) => (
                  <button key={profile.id} type="button" onClick={() => setDshId(profile.id)}
                    className={`rounded-full px-2.5 py-1 text-[11.5px] ${dshProfile?.id === profile.id ? 'bg-[var(--text)] text-[var(--bg-panel)]' : 'border border-[var(--border-strong)] text-[var(--text-muted)] hover:text-[var(--text)]'}`}>
                    {profile.name}{profile.isCurrent ? ' · ✓' : ''}
                  </button>
                ))}
              </div>
              {dshProfile ? (
                <>
                  <div className="mb-2 flex flex-wrap items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="text-[13px] font-medium text-[var(--text)]">{dshProfile.name} <span className="text-[10.5px] font-normal text-[var(--text-faint)]">{L.profile}: {dshProfile.path}</span></p>
                      <p className="text-[11.5px] text-[var(--text-muted)]">{L.defaultModel}: {dshProfile.defaultModel ? `${(dshProfile.defaultModel as any).provider} / ${(dshProfile.defaultModel as any).model}` : '—'}</p>
                    </div>
                    <button type="button" onClick={() => { void switchProfile('deepseek', dshProfile.id); }} disabled={busy !== null || dshProfile.isCurrent}
                      className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--accent)] px-3 text-[12px] font-medium text-[var(--on-accent)] disabled:opacity-40">
                      {busy === `switch:${dshProfile.id}` ? <Loader2 size={12} className="animate-spin" aria-hidden /> : <ArrowRightLeft size={12} aria-hidden />}{L.useProfile}
                    </button>
                  </div>
                  <ul className="flex flex-col gap-1.5">
                    {(dshProfile.providers ?? []).map((provider) => (
                      <li key={provider.id} className="rounded-[10px] border border-[var(--border)] bg-[var(--bg-field)]/60 px-3 py-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[13px] font-medium text-[var(--text)]">{provider.name}</span>
                          <code className="text-[10.5px] text-[var(--text-faint)]">{provider.id}</code>
                          <KeyBadge L={L} profile={provider} />
                          {provider.apiKeyEnv ? <code className="text-[10.5px] text-[var(--text-faint)]">{provider.apiKeyEnv}</code> : null}
                          <button type="button" disabled={busy !== null || (dshProfile.isCurrent && (dshProfile.defaultModel as any)?.provider === provider.id)}
                            onClick={() => { void run(`use-dsh:${provider.id}`, () => bridge!.models!.useDsh(dshProfile.id, provider.id, provider.models?.[0] ?? '')); }}
                            className="ml-auto inline-flex h-6 items-center gap-1 rounded-full border border-[var(--border-strong)] px-2 text-[10.5px] text-[var(--text)] hover:bg-[var(--bg-hover)] disabled:opacity-40">
                            {busy === `use-dsh:${provider.id}` ? <Loader2 size={10} className="animate-spin" aria-hidden /> : <ArrowRightLeft size={10} aria-hidden />}{L.useProvider}
                          </button>
                        </div>
                        <p className="mt-0.5 break-all text-[11.5px] text-[var(--text-muted)]">{provider.api} · {provider.baseURL || 'official'}</p>
                        <p className="text-[11.5px] text-[var(--text-faint)]">{L.models}: {(provider.models ?? []).join(', ') || '—'}</p>
                      </li>
                    ))}
                  </ul>
                  {!dshProfile.providers?.length ? <p className="rounded-[8px] border border-dashed border-[var(--border)] px-3 py-5 text-center text-[12.5px] text-[var(--text-muted)]">{L.noProfiles}</p> : null}
                </>
              ) : <p className="text-[12.5px] text-[var(--text-muted)]">{L.noProfiles}</p>}
            </>
          )}
          {note ? <p className="mt-3 break-words rounded-[8px] bg-[var(--bg-field)] px-3 py-2 text-[12px] text-[var(--text-muted)]">{note}</p> : null}
        </div>
      </div>
    </div>
  );
}
