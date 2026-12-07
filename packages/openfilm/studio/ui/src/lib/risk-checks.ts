/**
 * The short checklist shown the first time an edit could lose something the person did not expect
 * (novice-onboarding §5): importing files, taking a video's sound off its picture, and exporting.
 *
 * Pure: what to say and whether it was already said. The dialog is components/RiskNotice.tsx, and each point is
 * an i18n path under `risk.`. A person who said yes once is not asked again; the choice is kept in localStorage,
 * like the workbench guide's.
 */

export type RiskKind = 'import' | 'detach' | 'export';

export interface RiskChecklist {
  /** which first use this is; also what its "seen" mark is kept under */
  id: RiskKind;
  /** whether to show it at all: the first time only */
  show: boolean;
  /** i18n paths, each a sentence about what will — or will not — happen */
  points: string[];
}

/** A localStorage-shaped store; the tests give their own. */
export interface RiskStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const SEEN_KEY = 'openfilm.risk.seen';

const seenList = (storage: RiskStorage | undefined): string[] => {
  try {
    return (storage?.getItem(SEEN_KEY) ?? '').split(',').filter(Boolean);
  } catch {
    return [];
  }
};

/** Whether the checklist for `id` was already shown and accepted. */
export function riskSeen(id: RiskKind, storage: RiskStorage | undefined = globalThis.localStorage): boolean {
  return seenList(storage).includes(id);
}

/** Remember that the checklist for `id` was shown and accepted; a store that refuses is asked again next time. */
export function markRiskSeen(id: RiskKind, storage: RiskStorage | undefined = globalThis.localStorage): void {
  try {
    const had = seenList(storage);
    if (!had.includes(id)) storage?.setItem(SEEN_KEY, [...had, id].join(','));
  } catch {
    /* private mode, or no storage: the checklist is shown again */
  }
}

/** The first import: originals are read, not rewritten, and reference footage is kept out of the film by default. */
export function importChecklist({ files = 1, seen = false }: { files?: number; seen?: boolean } = {}): RiskChecklist {
  return { id: 'import', show: files > 0 && !seen, points: ['risk.originalsReadOnly', 'risk.referenceExcluded'] };
}

/** The first detach: the sound leaves the picture, and the timeline (not the original file) is what can be undone. */
export function detachChecklist({ clips = 1, seen = false }: { clips?: number; seen?: boolean } = {}): RiskChecklist {
  return { id: 'detach', show: clips > 0 && !seen, points: ['risk.audioLost', 'risk.timelineRecoverable'] };
}

/** The first export: an existing name is kept free (a number is added), and an AI disclosure needs a decision. */
export function exportChecklist({ seen = false, aiDisclosure = false }: { seen?: boolean; aiDisclosure?: boolean } = {}): RiskChecklist {
  return {
    id: 'export',
    show: !seen,
    points: aiDisclosure ? ['risk.overwriteAvoided', 'risk.aiDisclosure'] : ['risk.overwriteAvoided'],
  };
}
