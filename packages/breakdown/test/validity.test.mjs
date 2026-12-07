// `validity`: what a record with a given state and warnings may be consumed
// for. An irreversible action never passes on less than exact evidence.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONSUMER_ACTIONS,
  WARNING_CODES,
  assertWarning,
  gate,
  isWarning,
  stateOf,
} from '../src/validity.mjs';

test('the twelve standard warning codes are frozen and spelled once', () => {
  assert.equal(WARNING_CODES.length, 12);
  assert.ok(Object.isFrozen(WARNING_CODES));
  assert.equal(new Set(WARNING_CODES).size, 12);
  assert.ok(WARNING_CODES.includes('full-frame-band'));
  assert.ok(WARNING_CODES.includes('model-margin-low'));
  assert.ok(WARNING_CODES.includes('negative-unverified'));
});

test('confidence collapses to five states; model is a hypothesis', () => {
  assert.equal(stateOf('exact'), 'exact');
  assert.equal(stateOf('estimated'), 'estimated');
  assert.equal(stateOf('model'), 'hypothesis');
  assert.equal(stateOf('hypothesis'), 'hypothesis');
  assert.equal(stateOf('unsupported'), 'unsupported');
  assert.equal(stateOf('unverified'), 'unverified');
  assert.throws(() => stateOf('certain'), /unknown confidence/);
});

test('display accepts any state, including unmeasured evidence', () => {
  for (const confidence of ['exact', 'estimated', 'model', 'hypothesis', 'unverified', 'unsupported']) {
    const verdict = gate('display', { confidence });
    assert.equal(verdict.allowed, true, confidence);
    assert.equal(verdict.status, 'allowed', confidence);
  }
});

test('search needs an estimate; unverified and unsupported stay out', () => {
  assert.equal(gate('search', { confidence: 'estimated' }).status, 'allowed');
  assert.equal(gate('search', { confidence: 'hypothesis' }).allowed, false);
  assert.equal(gate('search', { confidence: 'unverified' }).allowed, false);
  assert.equal(gate('search', { confidence: 'unsupported' }).allowed, false);
  assert.match(gate('search', { confidence: 'unverified' }).reason, /unverified/);
});

test('cutting by a shot boundary needs exact evidence', () => {
  assert.equal(gate('cut-by-shot', { confidence: 'exact' }).status, 'allowed');
  const estimated = gate('cut-by-shot', { confidence: 'estimated' });
  assert.equal(estimated.allowed, false);
  assert.equal(estimated.status, 'blocked');
  assert.match(estimated.reason, /exact/);
});

test('a low effective frame rate blocks speed changes', () => {
  assert.equal(gate('speed-change', { confidence: 'exact' }).status, 'allowed');
  const verdict = gate('speed-change', { confidence: 'exact', warnings: ['low-effective-fps'] });
  assert.equal(verdict.allowed, false);
  assert.match(verdict.reason, /low-effective-fps/);
});

test('reframe needs exact evidence, verified semantics, and a human', () => {
  assert.equal(gate('reframe', { confidence: 'exact' }).allowed, false);
  const verdict = gate('reframe', { confidence: 'exact', semanticVerified: true });
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.status, 'limited');
  assert.equal(verdict.requiresHuman, true);
});

test('deleting the source never runs without a human, even on exact evidence', () => {
  const verdict = gate('delete-source', { confidence: 'exact' });
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.requiresHuman, true);
  assert.equal(verdict.status, 'limited');
  assert.equal(gate('delete-source', { confidence: 'estimated' }).allowed, false);
});

test('music structure edits accept hypothesis boundaries as candidates', () => {
  const verdict = gate('music-structure-edit', { confidence: 'model' });
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.requiresHuman, true);
  assert.equal(gate('music-structure-edit', { confidence: 'unsupported' }).allowed, false);
});

test('margin and structure warnings downgrade a label to a hypothesis', () => {
  for (const warning of ['model-margin-low', 'unstable-structure', 'short-window']) {
    const verdict = gate('cut-by-shot', { confidence: 'exact', warnings: [warning] });
    assert.equal(verdict.state, 'hypothesis', warning);
    assert.equal(verdict.allowed, false, warning);
  }
});

test('an unverified negative conclusion can only be shown', () => {
  const verdict = gate('search', { confidence: 'exact', warnings: ['negative-unverified'] });
  assert.equal(verdict.state, 'unverified');
  assert.equal(verdict.allowed, false);
});

test('unknown warning codes are ignored by the gate but rejected by producers', () => {
  assert.equal(gate('search', { confidence: 'exact', warnings: ['legacy-code'] }).status, 'allowed');
  assert.equal(assertWarning('short-window'), 'short-window');
  assert.equal(isWarning('short-window'), true);
  assert.equal(isWarning('legacy-code'), false);
  assert.throws(() => assertWarning('legacy-code'), /unknown warning code/);
});

test('an unknown action is a programming error, not a silent allow', () => {
  assert.throws(() => gate('publish', { confidence: 'exact' }), /unknown consumer action/);
  assert.ok(Object.isFrozen(CONSUMER_ACTIONS));
});

test('a refusal names the evidence it read', () => {
  const verdict = gate('cut-by-shot', { confidence: 'estimated', evidenceId: 'clip.mp4:shots:ph' });
  assert.equal(verdict.status, 'blocked');
  assert.match(verdict.reason, /^evidence clip\.mp4:shots:ph: state 'estimated'/);
  assert.equal(gate('display', { confidence: 'exact', evidenceId: 'clip:shots' }).reason, '', 'an allow needs no explanation');
});
