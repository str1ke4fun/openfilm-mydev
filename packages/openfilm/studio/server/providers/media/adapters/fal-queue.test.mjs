import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFalQueueAdapter } from './fal-queue.mjs';

const provider = { id: 'fal-queue', name: 'fal.ai', api: 'fal-queue', baseURL: 'https://queue.fal.run' };
const job = { request_id: 'req-1', status_url: 'https://queue.fal.run/status/req-1', response_url: 'https://queue.fal.run/result/req-1' };

const ctx = (extra = {}) => ({
  key: 'fal-key-0123456789',
  model: 'fal-ai/seedance-2.0',
  root: '/project',
  signal: new AbortController().signal,
  say() {},
  read: async () => new Uint8Array(),
  sleep: async () => {},
  ...extra,
});

/** A fetch that answers by URL shape and records every call. */
function fakeFetch({ submit = () => new Response(JSON.stringify(job), { status: 200, headers: { 'content-type': 'application/json' } }), status = () => new Response(JSON.stringify({ status: 'COMPLETED' }), { status: 200, headers: { 'content-type': 'application/json' } }), result = () => new Response(JSON.stringify({ video: { url: 'https://cdn.example/clip.mp4' } }), { status: 200, headers: { 'content-type': 'application/json' } }), file = () => new Response(Buffer.from('mp4-bytes'), { status: 200, headers: { 'content-type': 'video/mp4' } }) } = {}) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const at = String(url);
    const call = { url: at, method: init.method ?? 'GET', init };
    calls.push(call);
    if (at === 'https://cdn.example/clip.mp4') return file(call);
    if (at.startsWith('https://queue.fal.run/status/')) return status(call);
    if (at.startsWith('https://queue.fal.run/result/')) return result(call);
    return submit(call);
  };
  return { fn, calls };
}

test('submits once, checkpoints the job immediately, polls and collects the result', async () => {
  let checkpointed = null;
  let callsAtStatus = null;
  const { fn, calls } = fakeFetch({ status: (call) => { callsAtStatus = calls.length; return new Response(JSON.stringify({ status: 'COMPLETED' }), { status: 200, headers: { 'content-type': 'application/json' } }); } });
  const adapter = createFalQueueAdapter({ fetch: fn });
  const result = await adapter.run(provider, 'video', { prompt: 'a fox', out: 'fox', duration: 5 }, ctx({
    checkpoint: async (value) => { checkpointed = value; },
  }));
  assert.deepEqual(checkpointed, job);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, 'https://queue.fal.run/fal-ai/seedance-2.0');
  assert.equal(calls[0].init.headers.authorization, 'Key fal-key-0123456789');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.prompt, 'a fox');
  assert.equal(body.duration, 5);
  /* checkpoint happened before the first status poll */
  assert.equal(callsAtStatus, 2);
  assert.equal(calls[1].url, 'https://queue.fal.run/status/req-1');
  assert.equal(calls[2].url, 'https://queue.fal.run/result/req-1');
  assert.equal(calls[3].url, 'https://cdn.example/clip.mp4');
  assert.equal(calls[3].init.headers?.authorization, undefined);
  assert.equal(result.files[0].path, 'assets/video/fox.mp4');
  assert.deepEqual([...result.files[0].bytes], [...Buffer.from('mp4-bytes')]);
  assert.equal(result.receipt.request_id, 'req-1');
});

test('a resume job is polled and never submitted again', async () => {
  let submitted = false;
  const { fn, calls } = fakeFetch({ submit: () => { submitted = true; return new Response('{}', { status: 500 }); } });
  const adapter = createFalQueueAdapter({ fetch: fn });
  await adapter.run(provider, 'video', { prompt: 'x', out: 'x' }, ctx({ resume: job }));
  assert.equal(submitted, false);
  assert.equal(calls[0].url, 'https://queue.fal.run/status/req-1');
});

test('a resume with only a request id builds the status and response addresses from baseURL', async () => {
  const seen = [];
  const fn = async (url) => {
    seen.push(String(url));
    if (String(url).endsWith('/status')) return new Response(JSON.stringify({ status: 'COMPLETED' }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (String(url).endsWith('/requests/req-9')) return new Response(JSON.stringify({ images: [{ url: 'https://cdn.example/pic.png' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(Buffer.from('png'), { status: 200, headers: { 'content-type': 'image/png' } });
  };
  const adapter = createFalQueueAdapter({ fetch: fn });
  const result = await adapter.run(provider, 'image', { prompt: 'x', out: 'pic' }, ctx({ model: 'fal-ai/flux-2-pro', resume: { request_id: 'req-9' } }));
  assert.equal(seen[0], 'https://queue.fal.run/fal-ai/flux-2-pro/requests/req-9/status');
  assert.equal(seen[1], 'https://queue.fal.run/fal-ai/flux-2-pro/requests/req-9');
  assert.equal(result.files[0].path, 'assets/image/pic.png');
});

test('a job that stays queued is polled with the injected sleep, not a real wait', async () => {
  let polls = 0;
  const { fn } = fakeFetch({
    status: () => {
      polls += 1;
      return new Response(JSON.stringify({ status: polls < 3 ? 'IN_PROGRESS' : 'COMPLETED' }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  let sleeps = 0;
  const adapter = createFalQueueAdapter({ fetch: fn });
  await adapter.run(provider, 'video', { prompt: 'x', out: 'x' }, ctx({ sleep: async () => { sleeps += 1; } }));
  assert.equal(polls, 3);
  assert.equal(sleeps, 2);
});

test('a submit refusal keeps its status and does not checkpoint', async () => {
  let checked = false;
  const { fn } = fakeFetch({ submit: () => new Response('busy', { status: 503 }) });
  const adapter = createFalQueueAdapter({ fetch: fn });
  await assert.rejects(adapter.run(provider, 'video', { prompt: 'x', out: 'x' }, ctx({ checkpoint: async () => { checked = true; } })), (e) => e.status === 503);
  assert.equal(checked, false);
});

test('a failed job is an error after it was accepted', async () => {
  const { fn } = fakeFetch({ status: () => new Response(JSON.stringify({ status: 'FAILED', error: 'generation failed' }), { status: 200, headers: { 'content-type': 'application/json' } }) });
  const adapter = createFalQueueAdapter({ fetch: fn });
  await assert.rejects(adapter.run(provider, 'video', { prompt: 'x', out: 'x' }, ctx({ checkpoint: async () => {} })), /generation failed/);
});
