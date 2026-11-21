import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseBundle, sha256 } from './release-bundle.mjs';

const temp = (name) => mkdtempSync(join(tmpdir(), `openfilm-${name}-`));

function fixture() {
  const root = temp('bundle');
  const outDir = join(root, 'out');
  const setupDir = join(root, 'setup');
  const docsDir = join(root, 'docs');
  mkdirSync(outDir, { recursive: true });
  mkdirSync(setupDir, { recursive: true });
  mkdirSync(docsDir, { recursive: true });
  const installer = join(outDir, 'OpenFilm-Setup-0.4.0-x64.exe');
  writeFileSync(installer, 'installer bytes');
  writeFileSync(join(setupDir, 'preflight.ps1'), 'Write-Output "ok"');
  writeFileSync(join(setupDir, 'README.md'), '# setup');
  writeFileSync(join(docsDir, 'release-notes.md'), '# notes');
  return { root, outDir, setupDir, docsDir, installer };
}

test('release.json carries the version, commit, build time, patches and installer hash', () => {
  const f = fixture();
  const result = releaseBundle({
    outDir: join(f.outDir, 'bundle'), installer: f.installer, setupDir: f.setupDir, docsDir: f.docsDir,
    version: '0.4.0', commit: 'abc1234', builtAt: '2026-11-21T10:00:00.000Z', patches: ['0001-dsh-next-agent.patch'],
  });
  const manifest = JSON.parse(readFileSync(join(result.dir, 'release.json'), 'utf8'));
  assert.equal(manifest.version, '0.4.0');
  assert.equal(manifest.commit, 'abc1234');
  assert.equal(manifest.builtAt, '2026-11-21T10:00:00.000Z');
  assert.deepEqual(manifest.patches, ['0001-dsh-next-agent.patch']);
  assert.equal(manifest.sha256, sha256(readFileSync(f.installer)));
  assert.equal(sha256('abc'), createHash('sha256').update('abc').digest('hex'));
});

test('the bundle has the documented layout and checksums that match every file', () => {
  const f = fixture();
  const result = releaseBundle({
    outDir: join(f.outDir, 'bundle'), installer: f.installer, setupDir: f.setupDir, docsDir: f.docsDir,
    version: '0.4.0', commit: 'abc1234', builtAt: '2026-11-21T10:00:00.000Z', patches: [],
  });
  for (const file of ['OpenFilm-Setup-0.4.0-x64.exe', 'setup/preflight.ps1', 'setup/README.md', 'docs/release-notes.md', 'release.json', 'SHA256SUMS.txt']) {
    assert.equal(existsSync(join(result.dir, file)), true, file);
  }
  const sums = readFileSync(join(result.dir, 'SHA256SUMS.txt'), 'utf8').trim().split('\n');
  assert.ok(sums.length >= 5);
  for (const line of sums) {
    const match = line.match(/^([0-9a-f]{64})  (.+)$/);
    assert.ok(match, line);
    const file = join(result.dir, match[2]);
    assert.equal(sha256(readFileSync(file)), match[1], match[2]);
  }
  assert.equal(sums.some((line) => line.endsWith('  SHA256SUMS.txt')), false);
  assert.deepEqual(result.files.sort(), ['OpenFilm-Setup-0.4.0-x64.exe', 'docs/release-notes.md', 'release.json', 'setup/README.md', 'setup/preflight.ps1'].sort());
});

test('an existing bundle folder is replaced, not merged', () => {
  const f = fixture();
  const outDir = join(f.outDir, 'bundle');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'stale.txt'), 'old');
  const result = releaseBundle({ outDir, installer: f.installer, setupDir: f.setupDir, docsDir: f.docsDir, version: '0.4.0', commit: 'abc', builtAt: 'now', patches: [] });
  assert.equal(existsSync(join(result.dir, 'stale.txt')), false);
});

test('release.mjs assembles the bundle after the Windows installer is built', () => {
  const script = readFileSync(fileURLToPath(new URL('./release.mjs', import.meta.url)), 'utf8');
  assert.match(script, /from '\.\/release-bundle\.mjs'/);
  assert.match(script, /releaseBundle\(/);
  assert.match(script, /version: pkg\.version/);
  assert.match(script, /patches/);
  /* it runs after builder.build, and only for the Windows installer */
  const build = script.indexOf('await builder.build(');
  const bundle = script.indexOf('releaseBundle(');
  assert.ok(build > 0 && bundle > build);
});

test('release-bundle imports nothing that needs Electron', () => {
  const script = readFileSync(fileURLToPath(new URL('./release-bundle.mjs', import.meta.url)), 'utf8');
  assert.doesNotMatch(script, /from 'electron'|require\('electron'\)/);
  assert.doesNotMatch(script, /electron-builder/);
});
