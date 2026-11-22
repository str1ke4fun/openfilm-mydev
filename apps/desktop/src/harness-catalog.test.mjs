import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { catalogFile, loadCatalog, providersForHarness } from './harness-catalog.mjs';

const devPath = fileURLToPath(new URL('../resources/providers.catalog.json', import.meta.url));

test('catalogFile uses the packaged copy when it is there, the development one otherwise', () => {
  const resourcesPath = mkdtempSync(join(tmpdir(), 'openfilm-resources-'));
  const packaged = catalogFile({ resourcesPath, devPath, exists: (file) => file.includes(`${join(resourcesPath, 'catalog')}`) });
  assert.equal(packaged, join(resourcesPath, 'catalog', 'providers.catalog.json'));
  assert.equal(catalogFile({ resourcesPath, devPath, exists: () => false }), devPath);
  assert.equal(catalogFile({ resourcesPath: null, devPath, exists: () => true }), devPath);
});

test('the shipped catalog loads, names its harnesses, and carries no secret', () => {
  const catalog = loadCatalog(devPath);
  assert.equal(catalog.version, 1);
  assert.ok(catalog.providers.length >= 1);
  const deepseek = providersForHarness(catalog, 'deepseek');
  assert.ok(deepseek.length >= 1);
  for (const provider of catalog.providers) {
    assert.equal(typeof provider.id, 'string');
    assert.equal(typeof provider.label, 'string');
    assert.ok(Array.isArray(provider.harness));
    assert.ok(Array.isArray(provider.models) && provider.models.length > 0);
    assert.ok(provider.models.some((model) => model.id === provider.defaultModel));
    const text = JSON.stringify(provider);
    assert.doesNotMatch(text, /sk-[A-Za-z0-9]/);
    assert.doesNotMatch(text, /"apiKey"\s*:/);
    assert.doesNotMatch(text, /"key"\s*:/);
  }
});

test('loadCatalog rejects a malformed catalog with a code the IPC can show', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'openfilm-catalog-')), 'catalog.json');
  for (const body of ['not json', JSON.stringify({ version: 0, providers: [] }), JSON.stringify({ version: 1, providers: [{ id: 'x' }] })]) {
    writeFileSync(file, body);
    assert.throws(() => loadCatalog(file), (e) => e.code === 'invalid-catalog');
  }
});
