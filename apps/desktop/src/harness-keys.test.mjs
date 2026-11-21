import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harnessKeys } from './harness-keys.mjs';

const tempFile = () => join(mkdtempSync(join(tmpdir(), 'openfilm-keys-')), 'harness-keys.json');
const seal = (text) => Buffer.from(`sealed:${text}`);
const unseal = (data) => String(data).replace(/^sealed:/, '');
const store = (file = tempFile()) => harnessKeys({ file, seal, unseal });

test('set stores a sealed key, get returns it, last4 is the ending only', () => {
  const file = tempFile();
  const keys = store(file);
  assert.deepEqual(keys.set('deepseek', 'company-fatfish', 'sk-live-abcd1234'), { ok: true, last4: '1234' });
  assert.equal(keys.get('deepseek', 'company-fatfish'), 'sk-live-abcd1234');
  assert.equal(keys.last4('deepseek', 'company-fatfish'), '1234');
  /* sealed at rest: the file never holds the key */
  const raw = readFileSync(file, 'utf8');
  assert.doesNotMatch(raw, /sk-live-abcd1234/);
  assert.match(raw, /deepseek:company-fatfish/);
});

test('an empty or missing key clears it', () => {
  const keys = store();
  keys.set('deepseek', 'p', 'sk-one');
  assert.deepEqual(keys.set('deepseek', 'p', ''), { ok: true, last4: null });
  assert.equal(keys.get('deepseek', 'p'), null);
  keys.set('deepseek', 'p', 'sk-one');
  keys.set('deepseek', 'p', null);
  assert.equal(keys.get('deepseek', 'p'), null);
  assert.equal(keys.last4('deepseek', 'p'), null);
});

test('entries are isolated by harness and provider', () => {
  const keys = store();
  keys.set('deepseek', 'a', 'sk-aaaa');
  keys.set('deepseek', 'b', 'sk-bbbb');
  keys.set('claude', 'a', 'sk-cccc');
  assert.equal(keys.get('deepseek', 'a'), 'sk-aaaa');
  assert.equal(keys.get('deepseek', 'b'), 'sk-bbbb');
  assert.equal(keys.get('claude', 'a'), 'sk-cccc');
  assert.deepEqual(keys.harness('deepseek'), { a: 'sk-aaaa', b: 'sk-bbbb' });
});

test('redactAll removes the key values it knows about, and key-shaped text', () => {
  const keys = store();
  keys.set('deepseek', 'p', 'sk-live-abcd1234');
  const text = keys.redactAll('key sk-live-abcd1234 echoed; API_KEY=other-secret; safe=kept');
  assert.doesNotMatch(text, /sk-live-abcd1234|other-secret/);
  assert.match(text, /safe=kept/);
});

test('a corrupt store starts empty instead of throwing', () => {
  const file = tempFile();
  writeFileSync(file, 'not json');
  const keys = store(file);
  assert.equal(keys.get('deepseek', 'p'), null);
  keys.set('deepseek', 'p', 'sk-one');
  assert.equal(keys.get('deepseek', 'p'), 'sk-one');
});
