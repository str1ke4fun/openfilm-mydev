/** The chat's agent and model a finished first-run setup selects, from the result its configure call answered. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { setupSelection } from './setup-selection.mjs';

test('a WorkBuddy built-in model selects the own-key agent and the model just stored', () => {
  assert.deepEqual(
    setupSelection({ ok: true, destination: 'workbuddy-builtin', harnessId: 'workbuddy', model: 'deepseek-chat', modelId: 'own-1' }),
    { agent: 'byok', model: 'own-1', harnessId: 'workbuddy' },
  );
});

test('an OpenFilm key selects the own-key agent, by the stored model id', () => {
  assert.deepEqual(
    setupSelection({ ok: true, destination: 'openfilm-byok', harnessId: 'claude', model: 'claude-sonnet-4-5', modelId: 'own-2' }),
    { agent: 'byok', model: 'own-2', harnessId: 'claude' },
  );
});

test('an own model stored before ids were used falls back to the model name', () => {
  assert.deepEqual(
    setupSelection({ ok: true, destination: 'openfilm-byok', harnessId: 'codex', model: 'gpt-5.1' }),
    { agent: 'byok', model: 'gpt-5.1', harnessId: 'codex' },
  );
});

test('an existing DSH profile selects the DSH agent and its model, as its ACP menu names it', () => {
  assert.deepEqual(
    setupSelection({ ok: true, destination: 'dsh-existing', harnessId: 'deepseek', profileId: 'work', providerId: 'fish', model: 'grok-4' }),
    { agent: 'deepseek', model: '["fish","grok-4"]', harnessId: 'deepseek' },
  );
});

test('a provider written to the DSH overlay selects the DSH agent and its model, its provider and all', () => {
  assert.deepEqual(
    setupSelection({ ok: true, destination: 'openfilm-overlay', harnessId: 'deepseek', providerId: 'company', model: 'company-fish' }),
    { agent: 'deepseek', model: '["company","company-fish"]', harnessId: 'deepseek' },
  );
});

test('a model platform write selects the harness whose own configuration it wrote', () => {
  assert.deepEqual(
    setupSelection({ ok: true, destination: 'model-platform', harnessId: 'claude', model: 'claude-opus-4-5' }),
    { agent: 'claude', model: 'claude-opus-4-5', harnessId: 'claude' },
  );
  assert.deepEqual(
    setupSelection({ ok: true, destination: 'model-platform', harnessId: 'codex', model: 'gpt-5.1-codex' }),
    { agent: 'codex', model: 'gpt-5.1-codex', harnessId: 'codex' },
  );
});

test('a result the chat has no agent for selects nothing', () => {
  assert.equal(setupSelection({ ok: false, destination: 'openfilm-byok', modelId: 'own-1' }), null);
  assert.equal(setupSelection({ ok: true, destination: 'model-platform', harnessId: 'deepseek', model: 'grok-4' }), null);
  assert.equal(setupSelection({ ok: true, destination: 'somewhere-else', harnessId: 'claude' }), null);
  assert.equal(setupSelection(undefined), null);
});

test('a result without a model still selects its agent', () => {
  assert.deepEqual(
    setupSelection({ ok: true, destination: 'openfilm-overlay', harnessId: 'deepseek' }),
    { agent: 'deepseek', harnessId: 'deepseek' },
  );
});
