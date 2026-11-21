import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOpenAIMediaAdapter } from './openai-media.mjs';

const provider = { id: 'openai-media', name: 'OpenAI', api: 'openai-media', baseURL: 'https://media.example/v1' };
const ctx = (extra = {}) => ({
  key: 'sk-test-0123456789',
  model: 'model-1',
  root: '/project',
  signal: new AbortController().signal,
  say() {},
  read: async () => new Uint8Array([1, 2, 3]),
  ...extra,
});

/** A fetch that records its calls and answers `reply(call)`. */
function fakeFetch(reply) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const call = { url: String(url), init };
    calls.push(call);
    return reply(call);
  };
  return { fn, calls };
}

test('image generations post to /images/generations with the bearer key and land a PNG', async () => {
  const bytes = Buffer.from('png-bytes');
  const { fn, calls } = fakeFetch(() => new Response(JSON.stringify({ data: [{ b64_json: bytes.toString('base64') }] }), { status: 200, headers: { 'content-type': 'application/json' } }));
  const adapter = createOpenAIMediaAdapter({ fetch: fn });
  const result = await adapter.run(provider, 'image', { prompt: 'a fox', out: 'fox', ratio: '1:1' }, ctx());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://media.example/v1/images/generations');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-test-0123456789');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model, 'model-1');
  assert.equal(body.prompt, 'a fox');
  assert.equal(body.response_format, 'b64_json');
  assert.equal(result.files[0].path, 'assets/image/fox.png');
  assert.deepEqual([...result.files[0].bytes], [...bytes]);
  assert.equal(result.receipt.model, 'model-1');
});

test('speech posts to /audio/speech and lands the returned bytes', async () => {
  const audio = Buffer.from('mp3-bytes');
  const { fn, calls } = fakeFetch(() => new Response(audio, { status: 200, headers: { 'content-type': 'audio/mpeg' } }));
  const adapter = createOpenAIMediaAdapter({ fetch: fn });
  const result = await adapter.run(provider, 'tts', { text: 'Hello', voice: 'alloy', out: 'line' }, ctx());
  assert.equal(calls[0].url, 'https://media.example/v1/audio/speech');
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-test-0123456789');
  assert.deepEqual(JSON.parse(calls[0].init.body), { model: 'model-1', input: 'Hello', voice: 'alloy', response_format: 'mp3' });
  assert.equal(result.files[0].path, 'assets/audio/vo/line.mp3');
  assert.deepEqual([...result.files[0].bytes], [...audio]);
});

test('transcription posts a multipart file to /audio/transcriptions and keeps word timings', async () => {
  const answer = { text: 'Hi there', language: 'en', duration: 1.5, words: [{ word: 'Hi', start: 0, end: 0.2 }, { word: 'there', start: 0.3, end: 0.6 }] };
  const { fn, calls } = fakeFetch(() => new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } }));
  const adapter = createOpenAIMediaAdapter({ fetch: fn });
  const result = await adapter.run(provider, 'asr', { src: 'assets/audio/talk.mp3' }, ctx());
  assert.equal(calls[0].url, 'https://media.example/v1/audio/transcriptions');
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-test-0123456789');
  const form = await new Request('http://x', { method: 'POST', body: calls[0].init.body }).formData();
  assert.equal(form.get('model'), 'model-1');
  assert.equal(form.get('response_format'), 'verbose_json');
  assert.equal(form.get('timestamp_granularities[]'), 'word');
  assert.equal(form.get('file').name, 'talk.mp3');
  assert.deepEqual(result.index[0].words, [{ token: 'Hi', start: 0, end: 0.2 }, { token: 'there', start: 0.3, end: 0.6 }]);
  assert.equal(result.index[0].dur, 1.5);
  assert.equal(result.index[0].transcribed, true);
});

test('a refused request keeps its HTTP status for the executor to normalize', async () => {
  const { fn } = fakeFetch(() => new Response('nope', { status: 401 }));
  const adapter = createOpenAIMediaAdapter({ fetch: fn });
  await assert.rejects(adapter.run(provider, 'image', { prompt: 'x', out: 'x' }, ctx()), (e) => e.status === 401);
});

test('a baseURL with a trailing slash is not doubled', async () => {
  const { fn, calls } = fakeFetch(() => new Response(JSON.stringify({ data: [{ b64_json: Buffer.from('x').toString('base64') }] }), { status: 200, headers: { 'content-type': 'application/json' } }));
  const adapter = createOpenAIMediaAdapter({ fetch: fn });
  await adapter.run({ ...provider, baseURL: 'https://media.example/v1/' }, 'image', { prompt: 'x', out: 'x' }, ctx());
  assert.equal(calls[0].url, 'https://media.example/v1/images/generations');
});
