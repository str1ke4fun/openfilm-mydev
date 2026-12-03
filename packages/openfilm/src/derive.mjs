// @ts-check
/**
 * Derived assets: the only place a range becomes a file (SPEC-019 §5). A derived file carries its parent's sha256,
 * the exact span, the recipe and its generation, so it can always be traced back. The identity of a derivation is
 * `derivationKey`: asking twice for the same parent, span and recipe returns the file that already exists.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { loadBreakdown } from './breakdown-host.mjs';
import { openDerived } from './derived-store.mjs';
import { openProposals } from './proposals-store.mjs';
import { ffmpeg } from './shared.mjs';
import { projectUsage } from './workspace.mjs';

/** Recipes v1: A-class only (the content is kept; only its extent changes). */
export const RECIPES = Object.freeze(/** @type {Record<string, { id: string, version: number, class: 'A' | 'B' | 'C', extension?: string, defaultMode: 'copy' | 'exact' }>} */ ({
  trim: { id: 'trim', version: 1, class: 'A', defaultMode: 'copy' },
  'trim-audio': { id: 'trim-audio', version: 1, class: 'A', extension: 'm4a', defaultMode: 'copy' },
}));

/** Generation 2 is the last one: a derived file may be derived once more, never twice. */
export const MAX_GENERATION = 2;

export class DeriveError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'DeriveError';
    this.code = code;
  }
}

/** @param {string} file */
export async function sha256OfFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** @param {number} seconds */
const ms = (seconds) => Math.round(seconds * 1000);

/** @param {string} path */
const posix = (path) => path.split(sep).join('/');

/**
 * The ffmpeg arguments a recipe needs. `copy` keeps the source streams untouched; `exact` re-encodes, so a span that
 * does not start on a keyframe is cut where it was asked for.
 * @param {{ input: string, output: string, recipe: string, mode: 'copy' | 'exact', t0: number, t1: number }} job
 * @returns {string[]}
 */
export function recipeArgs({ input, output, recipe, mode, t0, t1 }) {
  const seek = ['-ss', String(t0), '-i', input, '-t', String(Math.round((t1 - t0) * 1000) / 1000)];
  if (mode === 'copy') {
    if (recipe === 'trim-audio') return [...seek, '-vn', '-c:a', 'copy', output];
    return [...seek, '-c', 'copy', '-avoid_negative_ts', 'make_zero', output];
  }
  if (recipe === 'trim-audio') return [...seek, '-vn', '-c:a', 'aac', '-b:a', '192k', output];
  return [...seek, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-c:a', 'aac', '-b:a', '192k', output];
}

/**
 * Where a derivation lands: under `assets/derived/`, named by the source, the derivation id and the span.
 * @param {string} sourcePath @param {string} id @param {{ t0: number, t1: number }} range @param {string} extension
 */
export function derivedPathOf(sourcePath, id, { t0, t1 }, extension) {
  const name = posix(sourcePath).split('/').pop() ?? 'source';
  const stem = extname(name) ? name.slice(0, -extname(name).length) : name;
  return posix(join('assets', 'derived', `${stem}.${id}.${ms(t0)}-${ms(t1)}${extension}`));
}

/** @param {string} project @param {string} assetPath */
const onDisk = (project, assetPath) => resolve(project, assetPath);

/**
 * The asset whose file is exactly the source, when the source is itself derived: deriving from a derived file is the
 * one way a generation above 0 exists. The path decides; two files with the same bytes still have different spans.
 * @param {any[]} assets @param {{ sha256: string, path: string }} source
 */
const parentOf = (assets, source) => assets.find((asset) => asset.path === source.path)
  ?? assets.find((asset) => String(asset.sha256).toLowerCase() === String(source.sha256).toLowerCase());

/**
 * One derivation, idempotent by `derivationKey`. The file is written to a temporary name and renamed only after ffmpeg
 * succeeded and its sha256 is known, so a failed run leaves no half file and no index entry.
 * @param {{
 *   project: string,
 *   input: string,
 *   source: { sha256: string, path: string, duration?: number },
 *   range: { t0: number, t1: number },
 *   recipe: string,
 *   params?: Record<string, unknown>,
 *   mode?: 'copy' | 'exact',
 *   confirm?: boolean,
 *   allowGeneration?: boolean,
 *   createdBy?: { kind: 'llm' | 'human' | 'tool', id: string },
 *   evidenceIds?: string[],
 *   run?: (job: { input: string, output: string, recipe: string, mode: 'copy' | 'exact', t0: number, t1: number }) => Promise<void>,
 * }} options
 * @returns {Promise<{ asset: any, cached: boolean, key: string }>}
 */
export async function deriveAsset(options) {
  const {
    project, input, source, range, recipe: recipeName, params = {}, confirm = false,
    allowGeneration = false, createdBy = { kind: 'tool', id: 'ffmpeg' }, evidenceIds = [],
  } = options;
  const lib = await loadBreakdown();
  const recipe = RECIPES[recipeName];
  if (!recipe) throw new DeriveError('unknown-recipe', `no recipe ${recipeName}; recipes: ${Object.keys(RECIPES).join(', ')}`);
  const mode = options.mode ?? recipe.defaultMode;
  if (mode !== 'copy' && mode !== 'exact') throw new DeriveError('invalid-range', `--mode is copy or exact, not ${mode}`);

  let normalized;
  try {
    normalized = lib.normalizeRange({ t0: Number(range.t0), t1: Number(range.t1), duration: source.duration, mode: 'frame' });
  } catch (error) {
    throw new DeriveError(/** @type {any} */ (error).code ?? 'invalid-range', /** @type {Error} */ (error).message);
  }
  const span = { t0: normalized.t0, t1: normalized.t1 };
  const recipeRef = { id: recipe.id, version: recipe.version };
  const key = lib.derivationKey({ parentSha256: source.sha256, t0: span.t0, t1: span.t1, recipe: { ...recipeRef, params } });
  const id = lib.derivedId(key);

  const index = await openDerived(project);
  const had = index.get(id);
  if (had) return { asset: had, cached: true, key };
  if (!confirm) throw new DeriveError('needs-confirmation', `deriving ${source.path} ${span.t0}–${span.t1} writes a file; pass --confirm`);

  const parent = parentOf(index.list(), source);
  const generation = parent ? Number(parent.generation ?? 0) + 1 : 0;
  if (parent && !allowGeneration) {
    throw new DeriveError('generation-limit', `${source.path} is derived itself (generation ${parent.generation}); pass --allow-generation to derive again`);
  }
  if (generation > MAX_GENERATION) throw new DeriveError('generation-limit', `generation ${generation} is past the ${MAX_GENERATION} limit`);

  const actual = await sha256OfFile(input);
  if (actual !== String(source.sha256).toLowerCase()) {
    throw new DeriveError('source-changed', `${source.path} is no longer sha256 ${source.sha256}`);
  }

  const extension = recipe.extension ? `.${recipe.extension}` : extname(source.path) || '.mp4';
  const outputPath = derivedPathOf(source.path, id, span, extension);
  const output = onDisk(project, outputPath);
  const temporary = `${output}.tmp-${randomBytes(4).toString('hex')}`;
  await mkdir(dirname(output), { recursive: true });

  const job = { input, output: temporary, recipe: recipe.id, mode: /** @type {'copy' | 'exact'} */ (mode), t0: span.t0, t1: span.t1 };
  try {
    if (options.run) await options.run(job);
    else await ffmpeg(recipeArgs({ ...job, output: temporary }), { what: 'ffmpeg derive', timeoutMs: 30 * 60_000 }).done;
    const written = await stat(temporary);
    if (!(written.size > 0)) throw new DeriveError('ffmpeg-failed', 'ffmpeg wrote an empty file');
    await rename(temporary, output);
    const bytes = written.size;
    const sha256 = await sha256OfFile(output);
    const asset = {
      schema: 'derived-asset/0',
      id,
      path: outputPath,
      sha256,
      bytes,
      derivedFrom: { sha256: String(source.sha256).toLowerCase(), path: source.path, range: span },
      recipe: { id: recipe.id, version: recipe.version, class: recipe.class, params, paramsHash: lib.paramsHash(recipe.id, recipe.version, params) },
      generation,
      createdBy,
      evidenceIds: [...evidenceIds].map(String),
      license: { inherits: true, notes: 'inherits the parent\'s source terms' },
      synthetic: false,
      createdAt: new Date().toISOString(),
    };
    index.set(asset);
    await index.flush();
    return { asset, cached: false, key };
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    if (error instanceof DeriveError) throw error;
    const message = /** @type {Error} */ (error).message ?? String(error);
    throw new DeriveError(/not found on the PATH/.test(message) ? 'ffmpeg-missing' : 'ffmpeg-failed', message);
  }
}

/**
 * Every derived asset, oldest first.
 * @param {string} project
 * @returns {Promise<any[]>}
 */
export async function deriveList(project) {
  const index = await openDerived(project);
  return index.list().sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id)));
}

/**
 * One derived asset by id.
 * @param {string} project @param {string} id
 * @returns {Promise<any | null>}
 */
export async function deriveShow(project, id) {
  const index = await openDerived(project);
  return index.get(id) ?? null;
}

/**
 * What still refers to a derived asset: a clip of the film that plays it, a proposal that records it, or another
 * derived asset whose parent is it. Only the first two keep it, by design: an asset is collected when the film and
 * the decisions have let it go.
 * @param {string} project
 * @returns {Promise<Set<string>>}
 */
async function referencedIds(project) {
  const used = new Set(projectUsage(project).byPath.keys());
  const book = await openProposals(project);
  const index = await openDerived(project);
  /** @type {Set<string>} */
  const keep = new Set();
  for (const asset of index.list()) {
    if (used.has(asset.path)) keep.add(asset.id);
    for (const entry of Object.values(book.raw.proposals ?? {})) {
      if (Array.isArray(entry.derivedIds) && entry.derivedIds.includes(asset.id)) keep.add(asset.id);
    }
  }
  return keep;
}

/** @param {string} project @param {string} assetPath */
function insideDerived(project, assetPath) {
  const root = resolve(project, 'assets', 'derived');
  const file = resolve(project, assetPath);
  return file === root || file.startsWith(`${root}${sep}`);
}

/**
 * Collect derived files nothing refers to. Sources and any file outside `assets/derived/` are never touched.
 * @param {string} project
 * @param {{ dryRun?: boolean }} [options]
 * @returns {Promise<{ keep: string[], collect: string[], deleted: string[] }>}
 */
export async function collectGarbage(project, { dryRun = false } = {}) {
  const index = await openDerived(project);
  const keep = await referencedIds(project);
  const assets = index.list();
  const kept = assets.filter((asset) => keep.has(asset.id)).map((asset) => asset.id).sort();
  const stale = assets.filter((asset) => !keep.has(asset.id));
  /** @type {string[]} */
  const deleted = [];
  for (const asset of stale) {
    index.remove(asset.id);
    if (insideDerived(project, asset.path)) {
      await rm(onDisk(project, asset.path), { force: true }).catch(() => {});
      deleted.push(asset.path);
    }
  }
  if (!dryRun && stale.length) await index.flush();
  return { keep: kept, collect: stale.map((asset) => asset.id).sort(), deleted: dryRun ? [] : deleted.sort() };
}

/**
 * Remove one derived asset; refuses while the film or a proposal still refers to it.
 * @param {string} project @param {string} id
 * @returns {Promise<{ removed: boolean, path?: string }>}
 */
export async function removeDerived(project, id) {
  const index = await openDerived(project);
  const asset = index.get(id);
  if (!asset) return { removed: false };
  if ((await referencedIds(project)).has(id)) {
    throw new DeriveError('in-use', `${id} is still used by the film or a proposal`);
  }
  index.remove(id);
  await index.flush();
  if (insideDerived(project, asset.path)) await rm(onDisk(project, asset.path), { force: true }).catch(() => {});
  return { removed: true, path: asset.path };
}
