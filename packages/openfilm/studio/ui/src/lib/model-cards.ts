/**
 * A media model as a card says it (novice-onboarding §4.2): what it can see and make, what it costs, and where the
 * material goes. The facts come from the catalog's `MediaModel.io/limits/features/cost/privacy`, through
 * studio/server/providers/media/runtime.mjs, not from words written in the interface.
 *
 * Pure, and sparing: a model that says nothing gets no card, and a word this build does not know is left out rather
 * than guessed.
 */

export type ModelBadge = 'text' | 'image' | 'audio' | 'video' | 'tools' | 'context';

export type ModelCost = 'free' | 'metered' | 'unknown';
export type ModelPrivacy = 'local' | 'cloud' | 'either' | 'unknown';

export interface ModelCard {
  badges: ModelBadge[];
  /** null: the catalog does not say */
  cost: ModelCost | null;
  /** null: the catalog does not say */
  privacy: ModelPrivacy | null;
}

/** The fields of a model a card reads; a flat `MediaModel` as the runtime groups it. */
export interface CardModel {
  io?: { inputs?: string[]; outputs?: string[] };
  limits?: Record<string, unknown>;
  features?: Record<string, unknown>;
  cost?: { kind?: string };
  privacy?: string;
  /** some models state a context length on the model itself */
  context?: unknown;
}

const IO_WORDS = new Set<ModelBadge>(['text', 'image', 'audio', 'video']);
const BADGE_ORDER: ModelBadge[] = ['text', 'image', 'audio', 'video', 'tools', 'context'];
const COSTS = new Set<ModelCost>(['free', 'metered', 'unknown']);
const PRIVACIES = new Set<ModelPrivacy>(['local', 'cloud', 'either', 'unknown']);
/** At least this many tokens is a long context: a whole film's transcript fits. */
const LONG_CONTEXT = 200_000;

/** The card for `model`, or null when it says nothing a person could decide by. */
export function modelCard(model: CardModel | null | undefined): ModelCard | null {
  if (!model) return null;
  const badges = new Set<ModelBadge>();
  for (const side of [model.io?.inputs, model.io?.outputs]) {
    for (const word of side ?? []) if (IO_WORDS.has(word as ModelBadge)) badges.add(word as ModelBadge);
  }
  if (model.features?.tools === true) badges.add('tools');
  const context = model.limits?.maxContext ?? model.context;
  if (typeof context === 'number' && Number.isFinite(context) && context >= LONG_CONTEXT) badges.add('context');
  const cost = COSTS.has(model.cost?.kind as ModelCost) ? model.cost!.kind as ModelCost : null;
  const privacy = PRIVACIES.has(model.privacy as ModelPrivacy) ? model.privacy as ModelPrivacy : null;
  const ordered = BADGE_ORDER.filter((badge) => badges.has(badge));
  /* a short context is not a badge, but it is still something the catalog said: the card exists, its badges do not */
  const stated = model.limits != null || model.context != null;
  if (!ordered.length && cost === null && privacy === null && !stated) return null;
  return { badges: ordered, cost, privacy };
}
