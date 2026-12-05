// The enrich tool catalog: what could fill a gap, at what cost, and what it
// touches. Wall-time estimates are for a minute of footage. A local tool
// genuinely costs no money; a provider price is unknown here and comes from a
// project price table, so `money: null` means "unknown", never "free".

/** @typedef {{ network: boolean, uploadsSource: boolean, writesEvidence: boolean }} Effects */
/** @typedef {{ wallMs: { p50: number, p95: number }, money: { amount: number, currency: string, source: string } | null, effects: Effects }} Cost */
/**
 * @typedef {{
 *   id: string, version: number, field: string, cap: string | null, costClass: 'local' | 'provider' | 'heavy',
 *   provider: string | null, requires: string[], confidenceCap: string,
 *   consentFloor: 'auto' | 'confirm' | 'human', cost: Cost
 * }} ToolDef
 */

/** Work that runs on this machine has no external fee. */
const LOCAL_MONEY = Object.freeze({ amount: 0, currency: 'USD', source: 'local' });

/** @param {number} p50 @param {number} p95 @param {Partial<Effects>} effects @param {Cost['money']} [money] @returns {Cost} */
const cost = (p50, p95, effects = {}, money = null) => ({
  wallMs: { p50, p95 },
  money,
  effects: { network: false, uploadsSource: false, writesEvidence: true, ...effects },
});

/** @type {ToolDef[]} */
const tools = [
  {
    id: 'ocr',
    version: 1,
    field: 'text',
    cap: 'ocr',
    costClass: 'provider',
    provider: 'frame.ocr',
    requires: ['frame.ocr'],
    confidenceCap: 'estimated',
    consentFloor: 'confirm',
    cost: cost(2000, 6000, { network: true }),
  },
  {
    id: 'face',
    version: 1,
    field: 'subject',
    cap: 'composition',
    costClass: 'provider',
    provider: 'frame.faces',
    requires: ['frame.faces'],
    confidenceCap: 'estimated',
    consentFloor: 'auto',
    cost: cost(1500, 4000),
  },
  {
    id: 'vad',
    version: 1,
    field: 'audio',
    cap: 'vad',
    costClass: 'local',
    provider: null,
    requires: ['audio.vad'],
    confidenceCap: 'estimated',
    consentFloor: 'auto',
    cost: cost(500, 1500, {}, LOCAL_MONEY),
  },
  {
    id: 'asr',
    version: 1,
    field: 'text',
    cap: null,
    costClass: 'provider',
    provider: 'audio.transcribe',
    requires: ['audio.transcribe'],
    confidenceCap: 'estimated',
    consentFloor: 'confirm',
    cost: cost(8000, 20000, { network: true }),
  },
  {
    id: 'vlm.describe',
    version: 1,
    field: 'subject',
    cap: null,
    costClass: 'heavy',
    provider: 'frame.vlm',
    requires: ['frame.vlm'],
    confidenceCap: 'hypothesis',
    consentFloor: 'human',
    cost: cost(12000, 30000, { network: true, uploadsSource: true }),
  },
  {
    id: 'transition.classify',
    version: 1,
    field: 'structure',
    cap: 'transitions',
    costClass: 'heavy',
    provider: null,
    requires: ['frame.frames'],
    confidenceCap: 'hypothesis',
    consentFloor: 'auto',
    cost: cost(3000, 9000, {}, LOCAL_MONEY),
  },
  {
    id: 'sections.model',
    version: 1,
    field: 'sections',
    cap: 'sections',
    costClass: 'heavy',
    provider: null,
    requires: ['audio.pcm'],
    confidenceCap: 'hypothesis',
    consentFloor: 'auto',
    cost: cost(2000, 6000, {}, LOCAL_MONEY),
  },
  {
    id: 'motion.hires',
    version: 1,
    field: 'motion',
    cap: 'motion',
    costClass: 'heavy',
    provider: null,
    requires: ['frame.frames'],
    confidenceCap: 'estimated',
    consentFloor: 'auto',
    cost: cost(4000, 12000, {}, LOCAL_MONEY),
  },
];

for (const tool of tools) Object.freeze(tool);

export const ENRICH_TOOLS = Object.freeze(tools);

/**
 * Whether the environment exposes one dotted provider path, e.g. `frame.ocr`.
 * @param {any} providers
 * @param {string} path
 */
function has(providers, path) {
  let node = providers;
  for (const part of path.split('.')) {
    if (!node || typeof node !== 'object') return false;
    node = node[part];
  }
  return Boolean(node);
}

/**
 * @param {string} field
 * @param {{ providers?: any }} [options]
 * @returns {ToolDef[]}
 */
export function toolsForField(field, { providers } = {}) {
  return ENRICH_TOOLS.filter(
    (tool) => tool.field === field && tool.requires.every((path) => has(providers, path)),
  );
}

/**
 * Consent follows what the tool touches, not how long it takes. An unknown
 * price is not free: it needs a confirmation. A price above the declared human
 * limit needs a person.
 * @param {ToolDef} tool
 * @param {{ money?: Cost['money'], humanLimit?: number }} [options]
 * @returns {'auto' | 'confirm' | 'human'}
 */
export function consentFor(tool, { money = tool.cost.money, humanLimit } = {}) {
  if (tool.cost.effects.uploadsSource) return 'human';
  if (money == null) return 'confirm';
  if (typeof humanLimit === 'number' && Number.isFinite(humanLimit) && money.amount >= humanLimit) return 'human';
  if (tool.cost.effects.network) return 'confirm';
  return 'auto';
}
