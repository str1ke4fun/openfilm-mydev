import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listModels, modelsRequest } from './model-list.mjs';

const KEY = 'sk-fake-models-1234';

/** A fetch stand-in: records the request and answers with whatever the test says the service answered. */
function answer({ status = 200, body = '', contentType = 'application/json', throws = null } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (throws) throw throws;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name) => (name.toLowerCase() === 'content-type' ? contentType : null) },
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    };
  };
  return { calls, fetch };
}

test('an OpenAI-shaped address asks {base}/models, with the key only when one was typed', () => {
  assert.deepEqual(modelsRequest('openai-responses', 'https://api.example.invalid/v1/', KEY), {
    url: 'https://api.example.invalid/v1/models',
    headers: { accept: 'application/json', authorization: `Bearer ${KEY}` },
  });
  assert.equal(modelsRequest('openai-completions', 'https://api.example.invalid/v1').headers.authorization, undefined);
});

test('an Anthropic-shaped address asks {base}/v1/models in its own header', () => {
  assert.deepEqual(modelsRequest('anthropic-messages', 'https://api.example.invalid', KEY), {
    url: 'https://api.example.invalid/v1/models?limit=1000',
    headers: { accept: 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': KEY },
  });
});

test('the list comes back as ids with display names, deduped', async () => {
  const { calls, fetch } = answer({
    body: { data: [
      { id: 'model-a', display_name: 'Model A' },
      { id: 'model-b' },
      { id: 'model-b', name: 'again' },
      { id: '' },
      'model-c',
    ] },
  });
  const result = await listModels({ baseURL: 'https://api.example.invalid/v1', api: 'openai-responses', key: KEY }, { fetch });
  assert.deepEqual(result, { ok: true, models: [{ id: 'model-a', name: 'Model A' }, { id: 'model-b' }, { id: 'model-c' }] });
  assert.equal(calls[0].url, 'https://api.example.invalid/v1/models');
  assert.doesNotMatch(JSON.stringify(result), /sk-fake/);
});

test('a bare array is a list too (some gateways answer that way)', async () => {
  const { fetch } = answer({ body: ['deepseek-chat', { id: 'deepseek-reasoner' }] });
  const result = await listModels({ baseURL: 'https://api.example.invalid/v1', api: 'openai-completions' }, { fetch });
  assert.deepEqual(result, { ok: true, models: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] });
});

test('a bad format or an address a key may not go to is refused before any request', async () => {
  for (const input of [
    { baseURL: 'https://api.example.invalid/v1', api: 'something-else' },
    { baseURL: 'http://example.com/v1', api: 'openai-responses' },
    { baseURL: 'file:///etc/passwd', api: 'openai-responses' },
  ]) {
    const { calls, fetch } = answer({ body: { data: [] } });
    const result = await listModels(input, { fetch });
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.equal(result.code, 'invalid-provider', JSON.stringify(input));
    assert.equal(calls.length, 0);
  }
});

test('a refused key says so, and does not quote the key', async () => {
  const { fetch } = answer({ status: 401, body: { error: { message: 'invalid key ' + KEY } } });
  const result = await listModels({ baseURL: 'https://api.example.invalid/v1', api: 'openai-responses', key: KEY }, { fetch });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'key-refused');
  assert.doesNotMatch(JSON.stringify(result), /sk-fake/);
});

test('a web page where the API should be is named as that', async () => {
  const { fetch } = answer({ status: 200, contentType: 'text/html', body: '<!doctype html><title>hi</title>' });
  const result = await listModels({ baseURL: 'https://api.example.invalid', api: 'openai-responses' }, { fetch });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'web-page');
  assert.match(result.error, /api\.example\.invalid/);
});

test('a service error comes back in its own words, redacted', async () => {
  const { fetch } = answer({ status: 500, body: { error: { message: 'upstream said Bearer ' + KEY + ' is bad' } } });
  const result = await listModels({ baseURL: 'https://api.example.invalid/v1', api: 'openai-responses', key: KEY }, { fetch });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'answered');
  assert.match(result.error, /\[redacted\]/);
  assert.doesNotMatch(JSON.stringify(result), /sk-fake/);
});

test('an unreachable service is unreachable, not a crash', async () => {
  const { fetch } = answer({ throws: new Error('getaddrinfo ENOTFOUND api.example.invalid') });
  const result = await listModels({ baseURL: 'https://api.example.invalid/v1', api: 'openai-responses' }, { fetch });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'unreachable');
  assert.match(result.error, /ENOTFOUND/);
});

test('an answer with no models in it says that instead of returning an empty picker', async () => {
  const { fetch } = answer({ body: { data: [] } });
  const result = await listModels({ baseURL: 'https://api.example.invalid/v1', api: 'openai-responses' }, { fetch });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'answered');
});
