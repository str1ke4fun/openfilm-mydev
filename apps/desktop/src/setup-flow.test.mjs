import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DISMISS_DAYS, STEP_ORDER, defaultDestination, nextStep, shouldAutoOpen, statusOf, validateDraft } from './setup-flow.mjs';

const dsh = (over = {}) => ({
  id: 'deepseek',
  installed: true,
  needsApp: true,
  running: true,
  state: 'ready',
  destinations: [
    { id: 'openfilm-overlay', available: true, recommended: true },
    { id: 'openfilm-byok', available: true },
  ],
  ...over,
});

test('the steps run scan, choose, start, destination, credentials, verify, done', () => {
  assert.deepEqual(STEP_ORDER, ['scan', 'choose', 'start', 'destination', 'credentials', 'verify', 'done']);
});

test('a ready DSH needs neither a destination nor credentials', () => {
  assert.equal(statusOf(dsh()), 'ready');
  assert.equal(defaultDestination(dsh()), null);
  assert.equal(nextStep({ entry: dsh() }), 'done');
});

test('a DSH without providers goes to the destination step, the overlay first', () => {
  const entry = dsh({ state: 'needs-provider' });
  assert.equal(nextStep({ entry }), 'destination');
  assert.equal(defaultDestination(entry), 'openfilm-overlay');
});

test('a DSH without a key keeps the overlay and asks only for the key', () => {
  const entry = dsh({ state: 'needs-key' });
  assert.equal(defaultDestination(entry), 'openfilm-overlay');
  assert.equal(nextStep({ entry, destination: 'openfilm-overlay' }), 'credentials');
});

test('an installed app that is not running asks before it starts', () => {
  const entry = dsh({ running: false });
  assert.equal(nextStep({ entry }), 'start');
  assert.equal(nextStep({ entry, startAnswered: true }), 'done');
});

test('a CLI agent never enters the start step', () => {
  const entry = { id: 'claude', installed: true, needsApp: false, running: null, state: 'ready', destinations: [] };
  assert.equal(nextStep({ entry }), 'done');
});

test('a person adding a provider to a ready harness is asked where it goes', () => {
  assert.equal(nextStep({ entry: dsh(), reconfigure: true }), 'destination');
  assert.equal(defaultDestination(dsh(), { reconfigure: true }), 'openfilm-overlay');
});

test('WorkBuddy with built-in models starts on those, not on OpenFilm BYOK', () => {
  const entry = { id: 'workbuddy', installed: true, state: 'found', destinations: [
    { id: 'workbuddy-builtin', available: true }, { id: 'openfilm-byok', available: true },
  ] };
  assert.equal(defaultDestination(entry), 'workbuddy-builtin');
  assert.equal(defaultDestination({ ...entry, destinations: [{ id: 'openfilm-byok', available: true }] }), 'openfilm-byok');
});

test('a missing harness cannot continue past choose', () => {
  const entry = dsh({ installed: false, state: 'absent' });
  assert.equal(nextStep({ entry }), 'choose');
  assert.equal(defaultDestination(entry), null);
});

test('base URL, model, key and the provider id are checked before a save', () => {
  const good = { providerId: 'my-gateway', api: 'openai-responses', baseURL: 'https://api.example.com/v1', model: 'model-1', key: 'sk-test-123' };
  assert.deepEqual(validateDraft(good), { ok: true, errors: {} });
  assert.equal(validateDraft({ ...good, baseURL: 'http://example.com/v1' }).ok, false);
  assert.equal(validateDraft({ ...good, baseURL: 'http://127.0.0.1:8080/v1' }).ok, true);
  assert.equal(validateDraft({ ...good, model: '   ' }).ok, false);
  assert.equal(validateDraft({ ...good, key: '' }).ok, false);
  assert.equal(validateDraft({ ...good, key: 'has spaces' }).ok, false);
  assert.equal(validateDraft({ ...good, providerId: 'not valid!' }).ok, false);
  assert.equal(validateDraft({ ...good, api: 'openai' }).ok, false);
  const keyOptional = validateDraft({ ...good, key: '' }, { requireKey: false });
  assert.equal(keyOptional.ok, true);
  /* whether the model reads pictures is optional, but when said it is a yes or a no */
  assert.equal(validateDraft({ ...good, images: true }).ok, true);
  assert.equal(validateDraft({ ...good, images: false }).ok, true);
  const badImages = validateDraft({ ...good, images: 'yes' });
  assert.equal(badImages.ok, false);
  assert.ok(badImages.errors.images);
});

test('the wizard opens once, and not for a week after it is dismissed', () => {
  const now = Date.parse('2026-12-03T00:00:00Z');
  assert.equal(shouldAutoOpen({}, now), true);
  assert.equal(shouldAutoOpen({ onboardedAt: '2026-12-01T00:00:00Z' }, now), false);
  const dismissed = new Date(now - 2 * 86400000).toISOString();
  assert.equal(shouldAutoOpen({ wizardDismissedAt: dismissed }, now), false);
  const old = new Date(now - (DISMISS_DAYS + 1) * 86400000).toISOString();
  assert.equal(shouldAutoOpen({ wizardDismissedAt: old }, now), true);
  assert.equal(shouldAutoOpen({ wizardDismissedAt: 'not a date' }, now), true);
});
