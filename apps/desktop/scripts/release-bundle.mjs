/**
 * Assemble the delivery bundle around the installer: the installer itself, `release.json` (version, commit, build
 * time, patches, the installer's sha256), `SHA256SUMS.txt` for every file delivered, `setup/` and
 * `docs/release-notes.md`. A plain Node script: no Electron, no packaging tool, so its helpers can be tested
 * without building anything.
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';

/** A SHA-256 in hex, of a Buffer or a string. */
export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** Every file under `dir`, as paths relative to it with forward slashes. */
function walk(dir, root = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, root));
    else if (entry.isFile()) out.push(relative(root, full).split(sep).join('/'));
  }
  return out;
}

/**
 * Write the bundle to `outDir` (replacing what was there) and return what was written.
 * @param {{ outDir: string, installer: string, setupDir: string, docsDir: string, version: string,
 *           commit?: string | null, builtAt?: string, patches?: string[],
 *           copy?: typeof cpSync, readFile?: typeof readFileSync, writeFile?: typeof writeFileSync }} options
 */
export function releaseBundle({
  outDir, installer, setupDir, docsDir, version, commit = null, builtAt = new Date().toISOString(), patches = [],
  copy = cpSync, readFile = readFileSync, writeFile = writeFileSync,
}) {
  if (!outDir) throw new Error('The bundle needs an output folder.');
  if (!existsSync(installer)) throw new Error(`The installer was not found: ${installer}`);

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  /* the one executable thing, at the top */
  const installerName = basename(installer);
  copy(installer, join(outDir, installerName));
  /* setup/ as it is: the read-only check and the person's instructions */
  copy(setupDir, join(outDir, 'setup'), { recursive: true });
  /* only the release notes, not the rest of the docs tree */
  mkdirSync(join(outDir, 'docs'), { recursive: true });
  const notes = join(docsDir, 'release-notes.md');
  const warnings = [];
  if (existsSync(notes)) copy(notes, join(outDir, 'docs', 'release-notes.md'));
  else warnings.push('docs/release-notes.md was not found: the bundle has no release notes.');

  const manifest = {
    version,
    commit,
    builtAt,
    patches: Array.isArray(patches) ? patches.map(String) : [],
    sha256: sha256(readFile(installer)),
  };
  const manifestPath = join(outDir, 'release.json');
  writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  const files = walk(outDir).sort();
  const sums = files.filter((file) => file !== 'SHA256SUMS.txt')
    .map((file) => `${sha256(readFile(join(outDir, file)))}  ${file}`)
    .join('\n');
  const sumsPath = join(outDir, 'SHA256SUMS.txt');
  writeFile(sumsPath, `${sums}\n`);

  return { dir: outDir, manifest, sums: sumsPath, files: files.filter((file) => file !== 'SHA256SUMS.txt'), warnings };
}
