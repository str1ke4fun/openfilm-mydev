import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requirementOf } from './capabilities.mjs';
import { expandCandidates, evaluateCandidate, defaultFallbackFor, planRoute, whenMatches } from './route.mjs';

/** A model the router accepts for an image request unless a test says otherwise. */
const model = (id = 'm1', extra = {}) => ({ id, capability: 'image', cost: { kind: 'metered' }, privacy: 'cloud', ...extra });

/**
 * A registry-shaped fake: providers by id, keys by id, and an api adapter for each unless `noAdapter` names one.
 */
function fakeRegistry({ providers = [], keys = {}, noAdapter = [] } = {}) {
  const map = new Map(providers.map((p) => [p.id, p]));
  const missing = new Set(noAdapter);
  return {
    provider: (id) => map.get(id) ?? null,
    model(provider, id) {
      const flat = typeof provider === 'string' ? map.get(provider) : provider;
      return flat?.models?.find((m) => m.id === id) ?? null;
    },
    key: (provider) => (Object.hasOwn(keys, provider.id) ? keys[provider.id] : provider.apiKeyEnv ? null : ''),
    adapterFor: (providerOrApi) => {
      const api = typeof providerOrApi === 'string' ? providerOrApi : providerOrApi?.api;
      return missing.has(api) ? null : { api };
    },
    unsupported: (provider) => missing.has(provider?.api),
  };
}

const imageReq = () => requirementOf('image', { prompt: 'x' });

test('expandCandidates: CLI wins over project, project over global, global over legacy, else none', () => {
  const req = imageReq();
  const project = [{ provider: 'p', model: 'a' }];
  const global = [{ provider: 'g', model: 'b' }];
  const legacy = [{ provider: 'l', model: 'c' }];
  assert.deepEqual(expandCandidates('image', req, { cli: { via: 'c', model: 'c' }, project, global, legacy }), [{ provider: 'c', model: 'c' }]);
  assert.deepEqual(expandCandidates('image', req, { cli: {}, project, global, legacy }), project);
  assert.deepEqual(expandCandidates('image', req, { cli: {}, project: [], global, legacy }), global);
  assert.deepEqual(expandCandidates('image', req, { cli: {}, project: [], global: [], legacy }), legacy);
  assert.deepEqual(expandCandidates('image', req, { cli: {} }), []);
});

test('an unknown privacy boundary is never an automatic fallback', () => {
  const registry = fakeRegistry({
    providers: [
      { id: 'main', api: 'x', models: [model('m1')] },
      { id: 'unknown', api: 'x', models: [model('u1', { privacy: 'unknown' })] },
    ],
    keys: { main: 'k', unknown: 'k' },
  });
  const req = imageReq();
  assert.equal(evaluateCandidate({ provider: 'main', model: 'm1' }, req, registry, 0, 0).status, 'usable');
  const second = evaluateCandidate({ provider: 'unknown', model: 'u1' }, req, registry, 0, 1);
  assert.equal(second.status, 'skipped');
  assert.ok(second.reasons.some((reason) => reason.code === 'privacy-violation'));
});

test('expandCandidates: CLI via with manual fallback stays pinned only', () => {
  const req = imageReq();
  assert.deepEqual(expandCandidates('image', req, {
    cli: { via: 'c', model: 'c', fallback: 'manual' },
    global: [{ provider: 'g', model: 'b' }],
  }), [{ provider: 'c', model: 'c' }], 'manual never opens the chain, even when the pinned candidate is skipped');
});

test('planRoute: an explicit CLI fallback applies without --via', () => {
  const registry = fakeRegistry({ providers: [{ id: 'a', api: 'x', models: [model('m1', { capability: 'asr' })] }], keys: { a: 'k' } });
  const settings = { routes: { asr: [{ provider: 'a', model: 'm1' }] } };
  assert.equal(planRoute({ verb: 'asr', args: { src: 'a.wav' }, settings, registry, cli: { fallback: 'manual' } }).plan.fallback, 'manual');
  assert.equal(planRoute({ verb: 'asr', args: { src: 'a.wav' }, settings, registry, cli: { fallback: 'always' } }).plan.fallback, 'always');
});

test('expandCandidates: CLI via with an explicit fallback appends the routes after the pinned candidate', () => {
  const req = imageReq();
  const result = expandCandidates('image', req, {
    cli: { via: 'p', model: 'a', fallback: 'retryable' },
    project: [{ provider: 'p', model: 'a' }, { provider: 'q', model: 'b' }],
    global: [{ provider: 'q', model: 'b' }, { provider: 'r', model: 'c' }],
  });
  assert.deepEqual(result, [{ provider: 'p', model: 'a' }, { provider: 'q', model: 'b' }, { provider: 'r', model: 'c' }]);
});

test('expandCandidates dedupes by provider+model but keeps another model of the same provider', () => {
  const req = imageReq();
  const result = expandCandidates('image', req, {
    cli: {},
    project: [{ provider: 'p', model: 'a' }, { provider: 'p', model: 'b' }, { provider: 'p', model: 'a' }],
  });
  assert.deepEqual(result, [{ provider: 'p', model: 'a' }, { provider: 'p', model: 'b' }]);
});

test('expandCandidates keeps an enabled:false entry so the plan can explain it', () => {
  const req = imageReq();
  const result = expandCandidates('image', req, { cli: {}, project: [{ provider: 'p', model: 'a', enabled: false }] });
  assert.deepEqual(result, [{ provider: 'p', model: 'a', enabled: false }]);
});

test('whenMatches: inputs, seconds, privacy, cost and quality are the candidate\'s own conditions', () => {
  assert.equal(whenMatches(undefined, imageReq()), true, 'no when admits everything');
  assert.equal(whenMatches({ inputs: ['text'] }, imageReq()), true);
  assert.equal(whenMatches({ inputs: ['image'] }, imageReq()), false, 'an image request needs text input');
  assert.equal(whenMatches({ minSeconds: 8 }, requirementOf('video', { prompt: 'x', duration: 5 })), false);
  assert.equal(whenMatches({ maxSeconds: 4 }, requirementOf('video', { prompt: 'x', duration: 5 })), false);
  assert.equal(whenMatches({ maxSeconds: 8 }, requirementOf('video', { prompt: 'x', duration: 5 })), true);
  assert.equal(whenMatches({ minSeconds: 8 }, requirementOf('video', { prompt: 'x' })), true, 'an unknown length is not a skip');
  assert.equal(whenMatches({ privacy: 'local' }, requirementOf('image', { prompt: 'x', privacy: 'cloud' })), false);
  assert.equal(whenMatches({ privacy: 'either' }, requirementOf('image', { prompt: 'x', privacy: 'local' })), true);
  assert.equal(whenMatches({ maxCost: 'free' }, requirementOf('image', { prompt: 'x', 'max-cost': 'metered' })), false);
  assert.equal(whenMatches({ maxCost: 'metered' }, requirementOf('image', { prompt: 'x', 'max-cost': 'free' })), true, 'a paid-capable candidate can still serve a free run');
  assert.equal(whenMatches({ quality: 'premium' }, requirementOf('image', { prompt: 'x', quality: 'draft' })), false);
  assert.equal(whenMatches({ future: 'anything' }, imageReq()), true, 'unknown conditions are ignored');
});

test('evaluateCandidate skips a candidate whose when does not match, and the plan says why', () => {
  const registry = fakeRegistry({ providers: [{ id: 'p', api: 'x', models: [model('m1')] }], keys: { p: 'k' } });
  const entry = { provider: 'p', model: 'm1', when: { inputs: ['image'] } };
  const result = evaluateCandidate(entry, imageReq(), registry, 0, 0);
  assert.equal(result.status, 'skipped');
  assert.ok(result.reasons.some((reason) => reason.code === 'capability-mismatch' && /when/.test(reason.detail)));
  const plan = planRoute({ verb: 'image', args: { prompt: 'x' }, settings: { routes: { image: [entry] } }, registry });
  assert.equal(plan.plan.candidates.length, 0);
  assert.ok(plan.plan.diagnostics.some((reason) => /when/.test(reason.detail)));
  const kept = planRoute({ verb: 'image', args: { prompt: 'x' }, settings: { routes: { image: [{ ...entry, when: { inputs: ['text'] } }] } }, registry });
  assert.equal(kept.plan.candidates.length, 1);
});

test('expandCandidates fills a missing CLI model from the registry', () => {
  const req = imageReq();
  const registry = fakeRegistry({ providers: [{ id: 'p', api: 'media-json', baseURL: 'https://p.example', models: [model('first'), model('second')] }] });
  assert.deepEqual(expandCandidates('image', req, { cli: { via: 'p' }, registry }), [{ provider: 'p', model: 'first' }]);
});

test('evaluateCandidate checks provider-missing first', () => {
  const result = evaluateCandidate({ provider: 'nope', model: 'm' }, imageReq(), fakeRegistry(), Date.now(), 0);
  assert.equal(result.status, 'skipped');
  assert.equal(result.reasons[0].code, 'provider-missing');
});

test('evaluateCandidate checks provider-disabled before a missing key', () => {
  const registry = fakeRegistry({ providers: [{ id: 'p', api: 'media-json', baseURL: 'https://p.example', enabled: false, models: [model()] }] });
  const result = evaluateCandidate({ provider: 'p', model: 'm1' }, imageReq(), registry, Date.now(), 0);
  assert.equal(result.reasons[0].code, 'provider-disabled');
});

test('evaluateCandidate reports a provider whose api has no adapter', () => {
  const registry = fakeRegistry({ providers: [{ id: 'p', api: 'odd', baseURL: 'https://p.example', models: [model()] }], noAdapter: ['odd'] });
  const result = evaluateCandidate({ provider: 'p', model: 'm1' }, imageReq(), registry, Date.now(), 0);
  assert.equal(result.reasons[0].code, 'unsupported-api');
});

test('evaluateCandidate checks key-missing, then circuit-open', () => {
  const registry = fakeRegistry({ providers: [{ id: 'p', api: 'media-json', baseURL: 'https://p.example', apiKeyEnv: 'P_KEY', models: [model()] }] });
  assert.equal(evaluateCandidate({ provider: 'p', model: 'm1' }, imageReq(), registry, Date.now(), 0).reasons[0].code, 'key-missing');

  const withKey = fakeRegistry({ providers: [{ id: 'p', api: 'media-json', baseURL: 'https://p.example', models: [model()] }], keys: { p: 'k' } });
  const cooling = fakeRegistry({
    providers: [{ id: 'p', api: 'media-json', baseURL: 'https://p.example', cooldownUntil: Date.now() + 60_000, models: [model()] }],
    keys: { p: 'k' },
  });
  assert.equal(evaluateCandidate({ provider: 'p', model: 'm1' }, imageReq(), withKey, Date.now(), 0).status, 'usable');
  assert.equal(evaluateCandidate({ provider: 'p', model: 'm1' }, imageReq(), cooling, Date.now(), 0).reasons[0].code, 'circuit-open');
});

test('evaluateCandidate checks model-missing and model-unavailable before capabilities', () => {
  const registry = fakeRegistry({
    providers: [{ id: 'p', api: 'media-json', baseURL: 'https://p.example', models: [model('m1', { status: 'unavailable' })] }],
    keys: { p: 'k' },
  });
  assert.equal(evaluateCandidate({ provider: 'p', model: 'gone' }, imageReq(), registry, Date.now(), 0).reasons[0].code, 'model-missing');
  assert.equal(evaluateCandidate({ provider: 'p', model: 'm1' }, imageReq(), registry, Date.now(), 0).reasons[0].code, 'model-unavailable');
});

test('evaluateCandidate skips an unknown discovered model as a fallback, but not as the primary choice', () => {
  const registry = fakeRegistry({
    providers: [{ id: 'p', api: 'media-json', baseURL: 'https://p.example', models: [model('m1', { status: 'unknown' })] }],
    keys: { p: 'k' },
  });
  assert.equal(evaluateCandidate({ provider: 'p', model: 'm1' }, imageReq(), registry, Date.now(), 0).status, 'usable');
  assert.equal(evaluateCandidate({ provider: 'p', model: 'm1' }, imageReq(), registry, Date.now(), 1).reasons[0].code, 'model-unknown');
});

test('evaluateCandidate reports the capability mismatch of too many references', () => {
  const registry = fakeRegistry({
    providers: [{ id: 'p', api: 'media-json', baseURL: 'https://p.example', models: [model('m1', { limits: { maxRefs: 4 } })] }],
    keys: { p: 'k' },
  });
  const req = requirementOf('image', { prompt: 'x', ref: ['1', '2', '3', '4', '5', '6'] });
  const result = evaluateCandidate({ provider: 'p', model: 'm1' }, req, registry, Date.now(), 0);
  assert.equal(result.status, 'skipped');
  assert.ok(result.reasons.some((r) => r.code === 'capability-mismatch'));
});

test('defaultFallbackFor: retrieval, transcription and cutout retry; creation is manual', () => {
  for (const capability of ['asr', 'translate', 'image-search', 'video-search', 'web-search', 'cutout']) {
    assert.equal(defaultFallbackFor(capability), 'retryable', capability);
  }
  for (const capability of ['image', 'video', 'tts', 'music', 'sfx']) {
    assert.equal(defaultFallbackFor(capability), 'manual', capability);
  }
});

test('planRoute keeps only usable candidates, exposes skipped ones, and names the source', () => {
  const registry = fakeRegistry({
    providers: [
      { id: 'one', api: 'media-json', baseURL: 'https://one.example', models: [model('m1')] },
      { id: 'two', api: 'media-json', baseURL: 'https://two.example', enabled: false, models: [model('m2')] },
    ],
    keys: { one: 'k', two: 'k' },
  });
  const { req, plan } = planRoute({
    verb: 'image',
    args: { prompt: 'x' },
    settings: { routes: { image: [{ provider: 'one', model: 'm1' }, { provider: 'two', model: 'm2' }] } },
    registry,
    now: Date.now(),
  });
  assert.equal(req.capability, 'image');
  assert.deepEqual(plan.candidates.map((c) => c.candidate.provider), ['one']);
  assert.deepEqual(plan.skipped.map((c) => c.reasons[0].code), ['provider-disabled']);
  assert.deepEqual(plan.diagnostics.map((d) => d.code), ['provider-disabled']);
  assert.equal(plan.source, 'global');
  assert.equal(plan.fallback, 'manual');
  assert.equal(plan.maxAttempts, 1);
});

test('planRoute prefers a project route and lets settings.fallback override the capability default', () => {
  const registry = fakeRegistry({ providers: [{ id: 'p', api: 'media-json', baseURL: 'https://p.example', models: [model()] }], keys: { p: 'k' } });
  const { plan } = planRoute({
    verb: 'image',
    args: { prompt: 'x' },
    settings: {
      routes: { image: [{ provider: 'g', model: 'g1' }] },
      mediaRoutes: { image: [{ provider: 'p', model: 'm1' }] },
      fallback: { image: 'always' },
    },
    registry,
  });
  assert.equal(plan.source, 'project');
  assert.equal(plan.fallback, 'always');
});

test('planRoute: an explicit CLI via pins the first candidate and defaults the fallback to manual', () => {
  const registry = fakeRegistry({ providers: [{ id: 'p', api: 'media-json', baseURL: 'https://p.example', models: [model('m1', { capability: 'asr', io: { inputs: ['audio', 'video'], outputs: ['timed-words'] } })] }], keys: { p: 'k' } });
  const { plan } = planRoute({ verb: 'asr', args: { src: 'a.mp4' }, settings: { routes: { asr: [{ provider: 'other', model: 'x' }] } }, registry, cli: { via: 'p', model: 'm1' } });
  assert.equal(plan.source, 'cli');
  assert.equal(plan.fallback, 'manual');
  assert.deepEqual(plan.candidates.map((c) => c.candidate.provider), ['p']);
});

test('planRoute migrates a v1 use/model into one legacy candidate', () => {
  const registry = fakeRegistry({ providers: [{ id: 'legacy-p', api: 'media-json', baseURL: 'https://p.example', models: [model('legacy-m')] }], keys: { 'legacy-p': 'k' } });
  const { plan } = planRoute({ verb: 'image', args: { prompt: 'x' }, settings: { use: { image: 'legacy-p' }, model: { image: 'legacy-m' } }, registry });
  assert.equal(plan.source, 'legacy');
  assert.deepEqual(plan.candidates.map((c) => c.candidate), [{ provider: 'legacy-p', model: 'legacy-m' }]);
});

test('planRoute with no route says no-route and never guesses', () => {
  const { plan } = planRoute({ verb: 'image', args: { prompt: 'x' }, settings: {}, registry: fakeRegistry() });
  assert.deepEqual(plan.candidates, []);
  assert.equal(plan.source, 'none');
  assert.equal(plan.diagnostics[0].code, 'no-route');
});
