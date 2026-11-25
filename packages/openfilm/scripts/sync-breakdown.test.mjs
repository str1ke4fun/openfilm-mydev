import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compare, sync } from './sync-breakdown.mjs';

async function sandbox() {
  const root = await mkdtemp(join(tmpdir(), 'sync-breakdown-'));
  const source = join(root, 'source');
  const target = join(root, 'vendor', 'src');
  await mkdir(join(source, 'nested'), { recursive: true });
  await writeFile(join(source, 'index.mjs'), 'export const a = 1;\n');
  await writeFile(join(source, 'nested', 'cap.mjs'), 'export const b = 2;\n');
  await writeFile(join(source, 'notes.txt'), 'not vendored\n');
  return { root, source, target };
}

test('sync copies the source tree and ignores non-source files', async () => {
  const { root, source, target } = await sandbox();
  try {
    const first = await sync({ source, target });
    assert.equal(first.written, 2);
    assert.equal(await readFile(join(target, 'nested', 'cap.mjs'), 'utf8'), 'export const b = 2;\n');
    await assert.rejects(() => readFile(join(target, 'notes.txt'), 'utf8'));
    assert.deepEqual(await compare({ source, target }), { added: [], changed: [], removed: [], ok: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('check reports drift without writing', async () => {
  const { root, source, target } = await sandbox();
  try {
    await sync({ source, target });
    await writeFile(join(source, 'index.mjs'), 'export const a = 3;\n');
    await mkdir(join(target, 'stale'), { recursive: true });
    await writeFile(join(target, 'stale', 'old.mjs'), 'export const c = 4;\n');

    const diff = await compare({ source, target });
    assert.deepEqual(diff.changed, ['index.mjs']);
    assert.deepEqual(diff.removed, ['stale/old.mjs']);
    assert.equal(diff.ok, false);

    const result = await sync({ source, target, check: true });
    assert.equal(result.written, 0);
    assert.equal(await readFile(join(target, 'index.mjs'), 'utf8'), 'export const a = 1;\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a normal sync rewrites changes and drops extras', async () => {
  const { root, source, target } = await sandbox();
  try {
    await sync({ source, target });
    await writeFile(join(source, 'index.mjs'), 'export const a = 3;\n');
    await writeFile(join(target, 'stale.mjs'), 'export const c = 4;\n');
    const result = await sync({ source, target });
    assert.equal(result.written, 1);
    assert.deepEqual(result.removed, ['stale.mjs']);
    assert.equal(await readFile(join(target, 'index.mjs'), 'utf8'), 'export const a = 3;\n');
    assert.equal(await compare({ source, target }).then((d) => d.ok), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
