// `validity`: what evidence in a given state may be consumed for.
//
// A record's confidence says how far its number can be trusted; its warnings
// say which way that trust leaks. Consumers ask one question — "may I do this
// with that?" — instead of comparing confidences by hand. Irreversible actions
// never pass on less than exact evidence, and a human confirmation is part of
// the answer, not something the caller may forget.

/**
 * SPEC-017 §4.3. Producers call `assertWarning`; the gate ignores unknown codes
 * so older records keep working.
 */
export const WARNING_CODES = Object.freeze([
  'full-frame-band',
  'ambiguous-region',
  'texture-not-bar',
  'low-variance-missing',
  'no-ocr-provider',
  'no-face-provider',
  'low-effective-fps',
  'short-window',
  'model-margin-low',
  'unstable-structure',
  'negative-unverified',
  'provider-version-mismatch',
]);

const WARNINGS = new Set(WARNING_CODES);

/** Lower is stronger. `unverified` and `unsupported` never satisfy a minimum. */
const STATE_RANK = Object.freeze({
  exact: 0,
  estimated: 1,
  hypothesis: 2,
  unverified: 3,
  unsupported: 4,
});

/** A warning that weakens the claim itself, not just one consumer. */
const MAX_STATE_BY_WARNING = Object.freeze({
  'full-frame-band': 'hypothesis',
  'ambiguous-region': 'hypothesis',
  'texture-not-bar': 'hypothesis',
  'low-variance-missing': 'hypothesis',
  'model-margin-low': 'hypothesis',
  'unstable-structure': 'hypothesis',
  'short-window': 'hypothesis',
  'provider-version-mismatch': 'hypothesis',
  'negative-unverified': 'unverified',
});

const action = (spec) => Object.freeze(spec);

/**
 * SPEC-017 §4.2. `requiresHuman` is part of the answer: `allowed` means the
 * evidence permits it, not that it may run unattended.
 */
export const CONSUMER_ACTIONS = Object.freeze({
  display: action({ minState: null, requiresHuman: false }),
  search: action({ minState: 'estimated', requiresHuman: false }),
  'cut-by-shot': action({ minState: 'exact', requiresHuman: false }),
  'speed-change': action({ minState: 'estimated', requiresHuman: false, blockedBy: ['low-effective-fps'] }),
  reframe: action({ minState: 'exact', requiresHuman: true, requiresSemantics: true }),
  'clean-reuse': action({ minState: 'exact', requiresHuman: true, requiresSemantics: true }),
  'delete-source': action({ minState: 'exact', requiresHuman: true }),
  'style-report': action({ minState: 'exact', requiresHuman: false }),
  'music-structure-edit': action({ minState: 'hypothesis', requiresHuman: true }),
});

/** @param {string} code */
export function isWarning(code) {
  return WARNINGS.has(code);
}

/**
 * A producer typo must fail at the point it is written, not at the consumer.
 * @param {string} code
 * @returns {string}
 */
export function assertWarning(code) {
  if (!WARNINGS.has(code)) throw new Error(`unknown warning code: ${code}`);
  return code;
}

/**
 * Collapse the six stored confidences into the five consumption states. A
 * model-selected label is a hypothesis by definition.
 * @param {string} confidence
 * @returns {'exact' | 'estimated' | 'hypothesis' | 'unverified' | 'unsupported'}
 */
export function stateOf(confidence) {
  switch (confidence) {
    case 'exact':
      return 'exact';
    case 'estimated':
      return 'estimated';
    case 'model':
    case 'hypothesis':
      return 'hypothesis';
    case 'unverified':
      return 'unverified';
    case 'unsupported':
      return 'unsupported';
    default:
      throw new Error(`unknown confidence: ${String(confidence)}`);
  }
}

/**
 * @param {string} actionId
 * @param {{ confidence?: string, warnings?: string[], semanticVerified?: boolean, evidenceId?: string }} [evidence]
 * @returns {{ action: string, state: string, status: 'allowed' | 'limited' | 'blocked',
 *   allowed: boolean, requiresHuman: boolean, reason: string }}
 */
export function gate(actionId, evidence = {}) {
  const spec = CONSUMER_ACTIONS[actionId];
  if (!spec) throw new Error(`unknown consumer action: ${actionId}`);
  if (!evidence.confidence) throw new Error(`gate(${actionId}) needs a confidence`);
  const evidenceId = typeof evidence.evidenceId === 'string' && evidence.evidenceId ? evidence.evidenceId : '';

  let state = stateOf(evidence.confidence);
  const warnings = Array.isArray(evidence.warnings) ? evidence.warnings : [];
  for (const warning of warnings) {
    const cap = MAX_STATE_BY_WARNING[warning];
    if (cap && STATE_RANK[cap] > STATE_RANK[state]) state = cap;
  }

  const requiresHuman = spec.requiresHuman === true;
  /** @param {'allowed' | 'limited' | 'blocked'} status @param {string} [reason] */
  const verdict = (status, reason = '') => ({
    action: actionId,
    state,
    status,
    allowed: status !== 'blocked',
    requiresHuman,
    reason: evidenceId && reason ? `evidence ${evidenceId}: ${reason}` : reason,
  });

  if (actionId === 'display') return verdict('allowed');

  if (state === 'unsupported') return verdict('blocked', `state 'unsupported': nothing was measured`);
  if (state === 'unverified') return verdict('blocked', `state 'unverified' cannot back '${actionId}'`);

  const blockedBy = (spec.blockedBy ?? []).find((warning) => warnings.includes(warning));
  if (blockedBy) return verdict('blocked', `warning '${blockedBy}' blocks '${actionId}'`);

  if (spec.requiresSemantics && evidence.semanticVerified !== true) {
    return verdict('blocked', `'${actionId}' needs verified semantic evidence`);
  }

  const minState = /** @type {keyof typeof STATE_RANK} */ (spec.minState);
  if (STATE_RANK[state] > STATE_RANK[minState]) {
    return verdict('blocked', `state '${state}' is below '${minState}' for '${actionId}'`);
  }

  return requiresHuman ? verdict('limited', 'needs human confirmation') : verdict('allowed');
}
