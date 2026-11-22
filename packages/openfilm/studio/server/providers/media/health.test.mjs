import { test } from 'node:test';
import assert from 'node:assert/strict';
import { healthOf, circuitOpen, recordFailure, recordSuccess, probeProvider, refreshProvider } from './health.mjs';

const provider = (extra = {}) => ({ id: 'p', name: 'P', api: 'media-json', baseURL: 'https://p.example', models: [{ id: 'm', capability: 'image' }], ...extra });

test('healthOf: no provider is not-configured', () => {
  assert.equal(healthOf(undefined, {}).state, 'not-configured');
});

test('healthOf: an api without an adapter is unsupported-api', () => {
  assert.equal(healthOf(provider({ api: 'odd' }), { unsupported: true }).state, 'unsupported-api');
});

test('healthOf: a missing key is key-missing, before any probe result', () => {
  assert.equal(healthOf(provider(), { key: null, probe: { status: 'unreachable' } }).state, 'key-missing');
});

test('healthOf: probe outcomes map to invalid-key, unreachable and degraded', () => {
  assert.equal(healthOf(provider(), { key: 'k', probe: { status: 'invalid-key' } }).state, 'invalid-key');
  assert.equal(healthOf(provider(), { key: 'k', probe: { status: 'unreachable' } }).state, 'unreachable');
  assert.equal(healthOf(provider(), { key: 'k', probe: { status: 'degraded' } }).state, 'degraded');
});

test('healthOf: no models is no-models, and a missing capability is capability-missing', () => {
  assert.equal(healthOf(provider({ models: [] }), { key: 'k' }).state, 'no-models');
  assert.equal(healthOf(provider(), { key: 'k', capability: 'asr' }).state, 'capability-missing');
});

test('healthOf: connected with a key and models is ready, with the probe evidence', () => {
  const health = healthOf(provider(), { key: 'k', probe: { status: 'ready', checkedAt: 5, latencyMs: 12, source: 'models' } });
  assert.equal(health.state, 'ready');
  assert.equal(health.checkedAt, 5);
  assert.equal(health.latencyMs, 12);
  assert.equal(health.source, 'models');
});

test('the circuit opens after the threshold, stays open until the cooldown, and closes on success', () => {
  const p = provider();
  const now = 1_000;
  recordFailure(p, now, { threshold: 3, cooldownMs: 10_000 });
  recordFailure(p, now + 1, { threshold: 3, cooldownMs: 10_000 });
  assert.equal(circuitOpen(p, now + 2), false);
  recordFailure(p, now + 2, { threshold: 3, cooldownMs: 10_000 });
  assert.equal(circuitOpen(p, now + 3), true);
  assert.equal(circuitOpen(p, now + 20_000), false);
  recordSuccess(p);
  assert.equal(circuitOpen(p, now + 3), false);
  assert.equal(p.failures, 0);
});

test('probeProvider never throws: unsupported and missing providers become health states', async () => {
  const registry = {
    runtime: (id) => {
      if (id === 'missing') return null;
      if (id === 'odd') throw Object.assign(new Error('no adapter'), { code: 'unsupported-api' });
      return { probe: async () => ({ status: 'ready', checkedAt: 1 }) };
    },
  };
  assert.equal((await probeProvider(registry, 'ok')).status, 'ready');
  assert.equal((await probeProvider(registry, 'missing')).status, 'not-configured');
  assert.equal((await probeProvider(registry, 'odd')).status, 'unsupported-api');
});

test('refreshProvider reports the cached models and never throws', async () => {
  const runtime = {
    models: { image: [{ id: 'm' }] },
    degraded: false,
    refresh: async () => { runtime.degraded = true; throw new Error('offline'); },
  };
  const result = await refreshProvider({ runtime: () => runtime }, 'p');
  assert.equal(result.degraded, true);
  assert.deepEqual(result.models.image.map((m) => m.id), ['m']);
  assert.equal((await refreshProvider({ runtime: () => null }, 'p')).models, null);
});
