#!/usr/bin/env node
/**
 * Copy the workspace-only `@openfilm/breakdown` source into the published
 * `openfilm` package. The published package cannot depend on a private
 * workspace package, so the source is vendored at pack time.
 *
 *   node scripts/sync-breakdown.mjs           copy what changed, drop extras
 *   node scripts/sync-breakdown.mjs --check   report drift, exit 1 when stale
 *   node scripts/sync-breakdown.mjs --force   rewrite every vendored file
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SOURCE = fileURLToPath(new URL('../../breakdown/src', import.meta.url));
export const TARGET = fileURLToPath(new URL('../vendor/breakdown/src', import.meta.url));

const EXTENSIONS = new Set(['.mjs', '.js', '.json']);

/** @param {string} file */
const hash = (file) => createHash('sha256').update(file).digest('hex');

/**
 * Relative paths of the files the vendor carries, mapped to their content hash.
 * @param {string} dir
 * @returns {Promise<Map<string, string>>}
 */
async function files(dir) {
  /** @type {Map<string, string>} */
  const out = new Map();
  /** @param {string} folder */
  async function walk(folder) {
    let entries;
    try {
      entries = await readdir(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(folder, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      const ext = entry.name.slice(entry.name.lastIndexOf('.'));
      if (!EXTENSIONS.has(ext)) continue;
      out.set(relative(dir, full).split('\\').join('/'), hash(await readFile(full)));
    }
  }
  await walk(dir);
  return out;
}

/**
 * @param {{ source?: string, target?: string }} [options]
 * @returns {Promise<{ added: string[], changed: string[], removed: string[], ok: boolean }>}
 */
export async function compare({ source = SOURCE, target = TARGET } = {}) {
  const src = await files(source);
  const dst = await files(target);
  const added = [...src.keys()].filter((path) => !dst.has(path)).sort();
  const changed = [...src.keys()].filter((path) => dst.has(path) && dst.get(path) !== src.get(path)).sort();
  const removed = [...dst.keys()].filter((path) => !src.has(path)).sort();
  return { added, changed, removed, ok: added.length === 0 && changed.length === 0 && removed.length === 0 };
}

/**
 * @param {{ source?: string, target?: string, check?: boolean, force?: boolean }} [options]
 * @returns {Promise<{ added: string[], changed: string[], removed: string[], ok: boolean, written: number }>}
 */
export async function sync({ source = SOURCE, target = TARGET, check = false, force = false } = {}) {
  const diff = await compare({ source, target });
  if (check) return { ...diff, written: 0 };

  const src = await files(source);
  const write = force ? [...src.keys()] : [...diff.added, ...diff.changed];
  for (const path of write) {
    const dest = join(target, path);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, await readFile(join(source, path)));
  }
  for (const path of diff.removed) await rm(join(target, path), { force: true });

  return { ...diff, ok: true, written: write.length };
}

const main = async () => {
  const args = new Set(process.argv.slice(2));
  const result = await sync({ check: args.has('--check'), force: args.has('--force') });
  if (args.has('--check')) {
    if (result.ok) {
      console.log(`breakdown vendor is current (${TARGET})`);
      return;
    }
    for (const path of result.added) console.log(`missing ${path}`);
    for (const path of result.changed) console.log(`stale ${path}`);
    for (const path of result.removed) console.log(`extra ${path}`);
    console.log('run: node scripts/sync-breakdown.mjs');
    process.exitCode = 1;
    return;
  }
  console.log(
    `breakdown vendor synced: ${result.written} written, ${result.removed.length} removed (${TARGET})`,
  );
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
