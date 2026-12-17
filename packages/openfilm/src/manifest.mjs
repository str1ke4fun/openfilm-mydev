// @ts-check
/**
 * `openfilm manifest`: the project's assets as one file, `.film/assets.json` (version 1). A scan reads every media
 * file under the project (L0 only: `inspect.mjs`), keeps the id and role a person gave an asset before, and records
 * empty coverage that later observation fills. `--check` validates the file as it is and writes nothing.
 *
 * The file's shape is docs/superpowers/specs/2026-11-20-clip-perception-design.zh-CN.md §4. `role` is the only field a person is expected to
 * override: a re-scan never takes it back.
 */
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { readFilmFile } from './film-doc.mjs';
import { inspectPath } from './inspect.mjs';
import { fileOf } from './shared.mjs';

/** The manifest's version. */
export const MANIFEST_VERSION = 1;

/**
 * Where a project's manifest lives: `<project>/.film/assets.json`.
 * @param {string} project @returns {string}
 */
export function manifestPath(project) {
  return join(resolve(project), '.film', 'assets.json');
}

/**
 * The manifest on disk, or null when there is none (or it does not read).
 * @param {string} project @returns {any|null}
 */
export function readManifest(project) {
  try { return JSON.parse(readFileSync(manifestPath(project), 'utf8')); }
  catch { return null; }
}

/**
 * Scan the project and write (or return) its manifest. Without `write` and `check`, it is a dry scan.
 *
 * `write`: write `<project>/.film/assets.json`; ids and user-set `role`/`origin`/`rights` of an asset already in the
 * manifest are kept (matched by `path`), and its coverage entries are carried over.
 * `check`: read the manifest and return problems without writing: a missing file (`missing-file`), changed bytes
 * (`sha-mismatch`), a reference or example used on the timeline (`reference-used`), a version this code cannot read
 * (`bad-version`), and a missing manifest (`missing-manifest`).
 *
 * @param {string} project
 * @param {{ write?: boolean, check?: boolean }} [opts]
 * @returns {Promise<{ manifest: any|null, problems: { code: string, asset?: string, path?: string, message: string }[], wrote: boolean }>}
 */
export async function manifestFor(project, { write = false, check = false } = {}) {
  const root = resolve(project);
  if (check) {
    const manifest = readManifest(root);
    if (!manifest) {
      return { manifest: null, problems: [{ code: 'missing-manifest', path: '.film/assets.json', message: 'the project has no .film/assets.json to check' }], wrote: false };
    }
    return { manifest, problems: await checkManifest(root, manifest), wrote: false };
  }

  const existing = readManifest(root);
  const before = new Map((existing?.assets ?? []).filter((/** @type {any} */ a) => a && typeof a.path === 'string').map((/** @type {any} */ asset) => [asset.path, asset]));
  const taken = new Set((existing?.assets ?? []).map((/** @type {any} */ asset) => asset?.id).filter(Boolean));
  const scan = await inspectPath(root, { root });
  let next = 1;
  const assets = scan.assets.map((asset) => {
    const was = before.get(asset.path);
    let id = was?.id;
    if (!id) {
      while (taken.has(`a${next}`)) next += 1;
      id = `a${next}`;
      taken.add(id);
    }
    return {
      ...asset,
      id,
      /* a person's classification is theirs: a re-scan never takes it back */
      ...(typeof was?.role === 'string' ? { role: was.role } : {}),
      ...(typeof was?.origin === 'string' ? { origin: was.origin } : {}),
      ...(typeof was?.rights === 'string' ? { rights: was.rights } : {}),
      ...(was?.shots ? { shots: was.shots } : {}),
      ...(was?.speech ? { speech: was.speech } : {}),
      ...(was?.policy ? { policy: was.policy } : {}),
      ...(was?.quality ? { quality: was.quality } : {}),
    };
  });

  const oldCoverage = new Map((existing?.coverage?.sources ?? []).map((/** @type {any} */ source) => [source.assetId, source]));
  const manifest = {
    version: MANIFEST_VERSION,
    generatedAt: new Date().toISOString(),
    assets,
    coverage: {
      timeline: existing?.coverage?.timeline ?? null,
      sources: assets.map((asset) => ({
        assetId: asset.id,
        used: oldCoverage.get(asset.id)?.used ?? [],
        observed: oldCoverage.get(asset.id)?.observed ?? [],
      })),
    },
  };
  if (write) {
    mkdirSync(dirname(manifestPath(root)), { recursive: true });
    writeFileSync(manifestPath(root), `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return {
    manifest,
    problems: scan.problems.map((message) => ({ code: 'inspect-failed', message })),
    wrote: write,
  };
}

/**
 * What is wrong with a manifest as it stands: files that went away or changed, references used on the timeline.
 * @param {string} root @param {any} manifest
 * @returns {Promise<{ code: string, asset?: string, path?: string, message: string }[]>}
 */
async function checkManifest(root, manifest) {
  const problems = [];
  if (manifest?.version !== MANIFEST_VERSION) {
    problems.push({ code: 'bad-version', message: `assets.json is version ${manifest?.version ?? 'none'}; this openfilm reads version ${MANIFEST_VERSION}` });
  }
  const assets = Array.isArray(manifest?.assets) ? manifest.assets : [];
  for (const asset of assets) {
    if (!asset || typeof asset.path !== 'string') {
      problems.push({ code: 'bad-asset', message: 'an asset has no path' });
      continue;
    }
    const file = resolve(root, asset.path);
    if (!existsSync(file)) {
      problems.push({ code: 'missing-file', asset: asset.id, path: asset.path, message: `${asset.path} is missing` });
      continue;
    }
    if (typeof asset.sha256 === 'string') {
      const sha256 = await sha256Of(file);
      if (sha256 !== asset.sha256) {
        problems.push({ code: 'sha-mismatch', asset: asset.id, path: asset.path, message: `${asset.path} changed since it was scanned (${asset.sha256.slice(0, 12)}… → ${sha256.slice(0, 12)}…)` });
      }
    }
  }
  const used = usedFiles(root);
  for (const asset of assets) {
    if (!asset || !['reference', 'example'].includes(asset.role) || typeof asset.path !== 'string') continue;
    const file = resolve(root, asset.path);
    if (!used.has(file)) continue;
    problems.push({ code: 'reference-used', asset: asset.id, path: asset.path, message: `${asset.path} is a ${asset.role} and is used in film.html; promote it or use footage` });
  }
  return problems;
}

/** The files the project's film.html plays, in its current edit. Empty when it cannot be read. */
function usedFiles(/** @type {string} */ root) {
  const file = join(root, 'film.html');
  if (!existsSync(file)) return new Set();
  const { doc } = readFilmFile(readFileSync(file, 'utf8'));
  const used = new Set();
  for (const track of doc?.tracks ?? []) {
    for (const clip of track.clips ?? []) {
      if (typeof clip.src !== 'string' || /^[a-z][a-z0-9+.-]*:/i.test(clip.src)) continue;
      try { used.add(fileOf(root, 'film.html', clip.src)); }
      catch { used.add(resolve(root, clip.src)); }
    }
  }
  return used;
}

/** A file's sha256, streamed. */
async function sha256Of(/** @type {string} */ file) {
  const hash = createHash('sha256');
  for await (const piece of createReadStream(file)) hash.update(piece);
  return hash.digest('hex');
}
