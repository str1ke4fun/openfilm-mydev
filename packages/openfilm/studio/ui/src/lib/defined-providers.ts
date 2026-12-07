/**
 * The form a person's own media service is written in (Settings → Services): a model row for each model it declares,
 * voices as lines (`id = Name | language | gender`), and what is sent to the server. Pure, so it is tested without a page.
 */
import type { DefinedCapability, DefinedModel, DefinedProviderFields, DefinedVoice } from './providers.ts';

/** The protocols this build has an adapter for (studio/server/providers/media/adapters). */
export const DEFINED_APIS = [
  { value: 'openai-media', label: 'OpenAI-compatible' },
  { value: 'media-json', label: 'Custom JSON gateway' },
  { value: 'fal-queue', label: 'fal.ai queue' },
  { value: 'local', label: 'Local service' },
] as const;

/** The capabilities the form offers (the server knows the rest, for a hand-written file). */
export const DEFINED_CAPABILITIES: DefinedCapability[] = ['tts', 'asr', 'image', 'video', 'music', 'sfx', 'cutout', 'image-search', 'video-search', 'web-search'];

export interface ModelDraft {
  capability: DefinedCapability;
  id: string;
  name: string;
  /** one voice a line: `id = Name | language | gender` */
  voices: string;
  /** what the model declares beyond these four fields (io, limits, cost, privacy, …), kept as sent */
  meta?: Record<string, unknown>;
}

/** The fields the form itself owns; metadata never overrides them. */
const FORM_FIELDS = ['id', 'name', 'capability', 'voices'];

export interface DefinedDraft {
  name: string;
  api: string;
  baseURL: string;
  apiKeyEnv: string;
  keysUrl: string;
  /** typed now; empty keeps the stored one (or means none for a new service) */
  key: string;
  /** an edit: take the stored key away */
  removeKey?: boolean;
  models: ModelDraft[];
}

export const emptyDraft = (): DefinedDraft => ({
  name: '', api: 'openai-media', baseURL: '', apiKeyEnv: '', keysUrl: '', key: '', removeKey: false,
  models: [{ capability: 'tts', id: '', name: '', voices: '' }],
});

/** The voices as lines: `id`, `id = Name`, then ` | language` and ` | m|f|n`. */
export const voicesToText = (voices: DefinedVoice[] | undefined): string =>
  (voices ?? []).map((voice) => `${voice.id}${voice.name && voice.name !== voice.id ? ` = ${voice.name}` : ''}${voice.language ? ` | ${voice.language}` : ''}${voice.gender ? ` | ${voice.gender}` : ''}`).join('\n');

/** The lines as voices; a blank or `#` line is skipped, and a line without an id is not a voice. */
export function voicesFromText(text: string): DefinedVoice[] {
  const voices: DefinedVoice[] = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [head, ...rest] = line.split('|').map((part) => part.trim());
    const [id, ...named] = (head ?? '').split('=').map((part) => part.trim());
    const name = named.join('=').trim();
    if (!id) continue;
    const language = rest[0] ?? '';
    const gender = rest[1] ?? '';
    voices.push({
      id,
      ...(name ? { name } : {}),
      ...(language ? { language } : {}),
      ...(gender === 'm' || gender === 'f' || gender === 'n' ? { gender } : {}),
    });
  }
  return voices;
}

/** The model's own metadata: everything the form does not edit, without identity fields or undefined values. */
function metaOf(model: DefinedModel): Record<string, unknown> | undefined {
  const meta: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(model)) {
    if (FORM_FIELDS.includes(key) || value === undefined) continue;
    meta[key] = value;
  }
  return Object.keys(meta).length ? meta : undefined;
}

/** The declared models as form rows (a service with none starts with one TTS row). */
export const modelsToDraft = (models: DefinedModel[] | undefined): ModelDraft[] =>
  (models?.length ? models : [{ id: '', capability: 'tts' as const }]).map((model) => {
    const meta = metaOf(model);
    return {
      capability: model.capability,
      id: model.id,
      name: model.name ?? '',
      voices: model.capability === 'tts' ? voicesToText(model.voices) : '',
      ...(meta ? { meta } : {}),
    };
  });

/** A defined provider's fields as the form (rawModels is what the server sent, not the grouped list). */
export function draftFromProvider(provider: {
  name: string; api?: string; baseURL?: string; env?: string; keysUrl?: string; rawModels?: DefinedModel[];
}): DefinedDraft {
  return {
    name: provider.name,
    api: provider.api ?? 'openai-media',
    baseURL: provider.baseURL ?? '',
    apiKeyEnv: provider.env ?? '',
    keysUrl: provider.keysUrl ?? '',
    key: '',
    removeKey: false,
    models: modelsToDraft(provider.rawModels),
  };
}

/** What the server takes: only named models, voices only for TTS, and a key only when one was typed (or taken away). */
export function draftToFields(draft: DefinedDraft, id: string | null = null): DefinedProviderFields {
  const models: DefinedModel[] = draft.models
    .filter((model) => model.id.trim())
    .map((model) => ({
      ...Object.fromEntries(Object.entries(model.meta ?? {}).filter(([key, value]) => value !== undefined && !FORM_FIELDS.includes(key))),
      id: model.id.trim(),
      ...(model.name.trim() ? { name: model.name.trim() } : {}),
      capability: model.capability,
      ...(model.capability === 'tts' && voicesFromText(model.voices).length ? { voices: voicesFromText(model.voices) } : {}),
    }));
  return {
    ...(id ? { id } : {}),
    name: draft.name.trim(),
    api: draft.api,
    baseURL: draft.baseURL.trim(),
    ...(draft.apiKeyEnv.trim() ? { apiKeyEnv: draft.apiKeyEnv.trim() } : {}),
    ...(draft.keysUrl.trim() ? { keysUrl: draft.keysUrl.trim() } : {}),
    ...(draft.key.trim() ? { key: draft.key.trim() } : draft.removeKey ? { key: '' } : {}),
    models,
  };
}
