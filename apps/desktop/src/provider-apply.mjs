/**
 * The one place a baseURL + key from the setup wizard is written, whatever the destination: DSH's OpenFilm overlay,
 * OpenFilm's own key store (BYOK), or a harness's existing configuration file (Claude Code, Codex). Each path is
 * injected, so the router itself never touches a disk and `node --test` needs no harness.
 *
 * The draft is checked once here — address, model and key — before any destination is called. A failure comes back
 * with its code and a redacted message; the key never appears in a result.
 *
 * `workbuddy-builtin` is the one destination whose key the person does not type: the main process reads the key
 * WorkBuddy already stores for that entry and hands it straight to the OpenFilm key store.
 */
import { validBaseURL } from './harness-ipc.mjs';
import { redact } from './harness-profile.mjs';

/**
 * The destinations a draft may be written to. WorkBuddy's and Qoder's own files are deliberately not among them;
 * `workbuddy-builtin` reads WorkBuddy's file and writes only OpenFilm's key store; `dsh-existing` applies one of
 * DSH's own profiles to the ACP overlay, keeping DSH's `~/.dsh` files untouched.
 */
export const APPLY_DESTINATIONS = Object.freeze(['openfilm-overlay', 'openfilm-byok', 'model-platform', 'workbuddy-builtin', 'dsh-existing']);

/** The API names a provider uses, and the BYOK formats the roster knows. */
const BYOK_FORMAT = Object.freeze({ 'anthropic-messages': 'anthropic', 'openai-completions': 'chat', 'openai-responses': 'responses' });

const fail = (code, error, extra = {}) => ({ ok: false, code, error, ...extra });

/**
 * @param {{ harness?: { addProvider(options: any): Promise<any> } | null,
 *           roster?: { saveOwnModel(config: any): Promise<any> } | null,
 *           modelPlatform?: { saveProfile(input: any): any, switchProfile(id: string, profileId: string): Promise<any> } | null,
 *           workbuddyModels?: { read(id: string): any } | null }} options
 */
export function createProviderApply({ harness = null, roster = null, modelPlatform = null, workbuddyModels = null } = {}) {
  /** A destination's own failure, with its code and no secret. */
  const fromDestination = (result) => {
    const error = result?.error ?? 'The provider was not saved.';
    return fail(result?.code ?? 'failed', redact(error));
  };

  async function apply(request = {}) {
    const harnessId = String(request.harnessId ?? '').trim();
    const destination = String(request.destination ?? '').trim();
    if (!harnessId) return fail('invalid-request', 'A harness id is needed.');
    if (!APPLY_DESTINATIONS.includes(destination)) {
      return fail('unsupported', `OpenFilm does not write a provider to ${destination || 'that destination'}. Use OpenFilm's own key (BYOK).`);
    }
    const provider = request.provider && typeof request.provider === 'object' ? request.provider : {};
    const api = String(provider.api ?? '').trim();

    /* WorkBuddy's own entry: the person picks it, the main process reads it, and no key crosses the page */
    if (destination === 'workbuddy-builtin') {
      if (harnessId !== 'workbuddy') return fail('unsupported', 'Only WorkBuddy has built-in models OpenFilm can copy.');
      if (!workbuddyModels) return fail('unsupported', 'This build cannot read WorkBuddy models.');
      if (!roster) return fail('unsupported', 'This build cannot store an OpenFilm key.');
      const entryId = String(provider.id ?? '').trim();
      if (!entryId) return fail('invalid-provider', 'Choose a WorkBuddy model.');
      let read;
      try { read = await workbuddyModels.read(entryId); } catch (e) {
        return fail(e?.code ?? 'failed', redact(e instanceof Error ? e.message : String(e)));
      }
      if (!read?.ok) return fail(read?.code ?? 'failed', redact(read?.error ?? 'That WorkBuddy model was not read.'));
      const entry = read.entry ?? {};
      const baseURL = String(entry.baseURL ?? '').trim();
      if (!baseURL || !validBaseURL(baseURL)) return fail('invalid-provider', 'That WorkBuddy model has no usable address.');
      const model = String(entry.model ?? '').trim();
      if (!model) return fail('invalid-provider', 'That WorkBuddy model names no model.');
      const key = String(entry.key ?? '').trim();
      if (!key) return fail('key-missing', 'That WorkBuddy model has no stored key.');
      if (!/^[\x21-\x7e]+$/.test(key)) return fail('invalid-key', 'The stored key has characters an HTTP header cannot carry.');
      const name = String(entry.name ?? '').trim() || model;
      const result = await roster.saveOwnModel({ name, format: BYOK_FORMAT[api] ?? 'anthropic', baseUrl: baseURL, model, key });
      if (!result?.ok) return fromDestination(result);
      return { ok: true, destination, harnessId, providerId: entryId, model, modelId: result.id };
    }

    /* A DSH provider the person already configured: pick it, and the model platform applies it to the overlay */
    if (destination === 'dsh-existing') {
      if (harnessId !== 'deepseek') return fail('unsupported', 'Only DSH has profiles OpenFilm can apply.');
      if (!modelPlatform?.switchDshProvider) return fail('unsupported', 'This build cannot apply a DSH profile.');
      const profileId = String(provider.profileId ?? '').trim();
      const providerId = String(provider.id ?? provider.providerId ?? '').trim();
      const model = String(provider.model ?? '').trim();
      if (!profileId || !providerId) return fail('invalid-provider', 'Choose a DSH profile and provider.');
      if (!model) return fail('invalid-provider', 'Choose a model that provider serves.');
      const applied = await modelPlatform.switchDshProvider(profileId, providerId, model);
      if (!applied?.ok) return fail(applied?.code ?? 'failed', redact(applied?.error ?? 'That DSH provider was not applied.'));
      return { ok: true, destination, harnessId, profileId, providerId, model };
    }

    const baseURL = String(provider.baseURL ?? '').trim();
    if (!validBaseURL(baseURL)) return fail('invalid-provider', 'The address must be https, or plain http only for this computer.');
    const model = String(provider.model ?? provider.models?.[0]?.id ?? provider.models?.[0] ?? '').trim();
    if (!model) return fail('invalid-provider', 'Name the model the provider serves.');
    const key = typeof request.key === 'string' ? request.key.trim() : '';
    if (!key) return fail('invalid-key', 'Paste the key.');
    if (!/^[\x21-\x7e]+$/.test(key)) return fail('invalid-key', 'An API key is printable ASCII with no spaces.');
    const name = String(provider.displayName ?? provider.name ?? provider.id ?? model).trim() || model;
    /* whether the model reads pictures, as the wizard's checkbox says; a draft without the field keeps DSH's own default */
    if (provider.images !== undefined && typeof provider.images !== 'boolean') return fail('invalid-provider', 'The picture support of the model is a yes or no.');
    const images = typeof provider.images === 'boolean' ? provider.images : null;

    try {
      if (destination === 'openfilm-overlay') {
        if (harnessId !== 'deepseek') return fail('unsupported', 'Only DSH takes a provider overlay.');
        if (!harness) return fail('unsupported', 'This build cannot write a DSH provider.');
        const id = String(provider.id ?? '').trim();
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) return fail('invalid-provider', 'A provider id is a name of letters, digits, dot, dash or underscore.');
        const result = await harness.addProvider({
          provider: {
            id, displayName: name, api: api || 'openai-responses', baseURL,
            models: [{ id: model, ...(images === null ? {} : { input: images ? ['text', 'image'] : ['text'] }) }],
          },
          apiKey: key,
          defaultModel: { provider: id, model },
          sourceHash: request.sourceHash ?? null,
        });
        if (!result?.ok) return fromDestination(result);
        return {
          ok: true, destination, harnessId, providerId: id, model,
          ...(result.probe ? { probe: result.probe } : {}),
          ...(result.overlayPath ? { overlayPath: result.overlayPath } : {}),
          ...(result.backup ? { backup: result.backup } : {}),
          ...(result.sourceHash ? { sourceHash: result.sourceHash } : {}),
          ...(result.warnings?.length ? { warnings: result.warnings } : {}),
        };
      }

      if (destination === 'openfilm-byok') {
        if (!roster) return fail('unsupported', 'This build cannot store an OpenFilm key.');
        const format = BYOK_FORMAT[api] ?? (harnessId === 'claude' ? 'anthropic' : 'responses');
        const result = await roster.saveOwnModel({ name, format, baseUrl: baseURL, model, key });
        if (!result?.ok) return fromDestination(result);
        return { ok: true, destination, harnessId, model, modelId: result.id };
      }

      /* model-platform: the harness's own configuration file */
      if (harnessId !== 'claude' && harnessId !== 'codex') return fail('unsupported', 'Only Claude Code and Codex have a configuration file OpenFilm writes.');
      if (!modelPlatform) return fail('unsupported', 'This build cannot write that configuration.');
      const chosenApi = api || (harnessId === 'claude' ? 'anthropic-messages' : 'openai-responses');
      const saved = await modelPlatform.saveProfile({
        harness: harnessId, name, api: chosenApi, baseURL, models: [model], defaultModel: model, key,
      });
      if (!saved?.ok) return fromDestination(saved);
      const applied = await modelPlatform.switchProfile(harnessId, saved.profile?.id);
      if (!applied?.ok) return fromDestination(applied);
      return { ok: true, destination, harnessId, model, profileId: saved.profile?.id,
        ...(applied.file ? { file: applied.file } : {}), ...(applied.backup ? { backup: applied.backup } : {}) };
    } catch (e) {
      return fail(e?.code ?? 'failed', redact(e instanceof Error ? e.message : String(e)));
    }
  }

  return { apply };
}
