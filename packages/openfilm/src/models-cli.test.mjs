import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changeSettings } from '../studio/server/keys.mjs';
import { modelsCommand } from './models-cli.mjs';

before(async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'of-models-cli-'));
  process.env.OPENFILM_HOME = join(scratch, 'home');
  process.env.OPENFILM_LIBRARY = join(scratch, 'library');
  process.env.OPENFILM_API_URL = 'http://127.0.0.1:9';
  await changeSettings((s) => {
    s.providers.gateway = {
      name: 'Gateway', api: 'media-json', baseURL: 'https://media.example.com/v1', apiKeyEnv: 'GATEWAY_KEY',
      models: [{ id: 'image-v1', name: 'Image v1', capability: 'image', io: { inputs: ['text', 'image'], outputs: ['image'] }, limits: { maxRefs: 4 }, cost: { kind: 'metered' }, privacy: 'cloud' }],
    };
    s.keys.gateway = 'gateway-secret-0123456789';
    s.routes.image = [{ provider: 'gateway', model: 'image-v1' }];
  });
});

test('list shows configured and built-in models by capability, without any key', async () => {
  const { ok, lines } = await modelsCommand(['list', '--capability', 'image'], { capability: 'image', json: true });
  assert.equal(ok, true);
  const listed = JSON.parse(lines[0]);
  const gateway = listed.providers.find((p) => p.id === 'gateway');
  assert.equal(gateway.name, 'Gateway');
  assert.equal(gateway.key, 'present');
  assert.deepEqual(gateway.models.map((m) => m.id), ['image-v1']);
  assert.equal(gateway.models[0].capability, 'image');
  assert.equal(gateway.models[0].cost, 'metered');
  assert.equal(lines[0].includes('gateway-secret-0123456789'), false);
});

test('explain lists the candidate and every reason it cannot take the request', async () => {
  const { ok, lines } = await modelsCommand(['explain', 'image'], { json: true, refs: '6', inputs: 'text,image', ratio: '16:9' });
  assert.equal(ok, true);
  const explained = JSON.parse(lines[0]);
  assert.equal(explained.requirement.capability, 'image');
  assert.equal(explained.requirement.refs, 6);
  assert.deepEqual(explained.requirement.inputs, ['text', 'image']);
  assert.equal(explained.plan.candidates.length, 0);
  const reason = explained.plan.skipped.flatMap((s) => s.reasons).find((r) => r.code === 'capability-mismatch' || r.code === 'cost-exceeded');
  assert.ok(reason, 'the over-ref request is explained');
  assert.match(reason.detail, /reference|ref/i);
});

test('a request within the model\'s limits is usable', async () => {
  const { ok, lines } = await modelsCommand(['explain', 'image'], { json: true, refs: '2', inputs: 'text,image' });
  assert.equal(ok, true);
  const explained = JSON.parse(lines[0]);
  assert.deepEqual(explained.plan.candidates, [{ provider: 'gateway', model: 'image-v1', name: 'Image v1' }]);
});

test('an unknown capability is a sentence, not a crash', async () => {
  const { ok, lines } = await modelsCommand(['explain', 'hologram'], { json: true });
  assert.equal(ok, false);
  assert.match(lines[0], /explain takes one of/);
});
