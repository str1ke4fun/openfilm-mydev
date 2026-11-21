import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMediaJsonAdapter } from './media-json.mjs';

test('a gateway answering with bytes lands under assets/, where get.mjs accepts it', async () => {
  const adapter = createMediaJsonAdapter({ fetch: async () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } }) });
  const result = await adapter.run({ id: 'gateway', baseURL: 'https://media.example/v1' }, 'image', { out: 'hero' }, { key: 'k' });
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].path, 'assets/image/hero.png');
});

test('a result fetched from an address defaults under assets/', async () => {
  const calls = [];
  const adapter = createMediaJsonAdapter({
    fetch: async (url) => {
      calls.push(String(url));
      if (calls.length === 1) return new Response(JSON.stringify({ files: [{ url: 'https://media.example/result' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response(new Uint8Array([4]), { status: 200, headers: { 'content-type': 'image/jpeg' } });
    },
  });
  const result = await adapter.run({ id: 'gateway', baseURL: 'https://media.example/v1' }, 'image', { out: 'hero' }, { key: 'k' });
  assert.equal(result.files[0].path, 'assets/media/result.jpg');
});
