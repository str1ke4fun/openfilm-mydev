'use client';

/**
 * Where the baseURL + key should go for this harness. DSH's overlay keeps its own files untouched; OpenFilm's own
 * key never touches a harness at all; Claude Code's and Codex's configuration file is written through the model
 * platform's existing backup path. WorkBuddy's own models can be copied into OpenFilm's key store; its file is not
 * written. Qoder's own file is not offered.
 */
import { useT } from '@/i18n';
import { destinationsOf, type HarnessEntry } from '@/lib/setup-wizard';

/** The words of one destination, by its id. */
export function destinationWords(destinationId: string): { label: string; detail: string } {
  if (destinationId === 'openfilm-overlay') return { label: 'wizard.destination.openfilmOverlay', detail: 'wizard.destination.openfilmOverlayDetail' };
  if (destinationId === 'openfilm-byok') return { label: 'wizard.destination.openfilmByok', detail: 'wizard.destination.openfilmByokDetail' };
  if (destinationId === 'model-platform') return { label: 'wizard.destination.modelPlatform', detail: 'wizard.destination.modelPlatformDetail' };
  if (destinationId === 'workbuddy-builtin') return { label: 'wizard.destination.workbuddyBuiltin', detail: 'wizard.destination.workbuddyBuiltinDetail' };
  return { label: '', detail: '' };
}

export function ProviderDestination({ entry, value, onChange }: {
  entry: HarnessEntry;
  value: string | null;
  onChange: (destination: string) => void;
}) {
  const t = useT();
  const options = destinationsOf(entry);
  return (
    <div role="radiogroup" aria-label={t('wizard.destination.title')} className="flex flex-col gap-1.5">
      {options.map((destination) => {
        const words = destinationWords(destination.id);
        const label = words.label ? t(words.label).replace('{name}', entry.label) : destination.label;
        const detail = words.detail ? t(words.detail).replace('{name}', entry.label) : '';
        const picked = value === destination.id;
        return (
          <button key={destination.id} type="button" role="radio" aria-checked={picked} onClick={() => onChange(destination.id)}
            className={`flex items-start gap-2.5 rounded-[10px] border px-3 py-2.5 text-left transition ${picked
              ? 'border-[var(--accent)] bg-[var(--bg-field)]'
              : 'border-[var(--border)] bg-[var(--bg-field)]/60 hover:bg-[var(--bg-hover)]'}`}>
            <span className={`mt-[2px] flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border ${picked ? 'border-[var(--accent)]' : 'border-[var(--border-strong)]'}`}>
              {picked ? <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]" /> : null}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-medium text-[var(--text)]">{label}</span>
              {detail ? <span className="mt-0.5 block text-[11.5px] leading-[17px] text-[var(--text-muted)]">{detail}</span> : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}
