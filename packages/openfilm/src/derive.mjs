// @ts-check
/**
 * Derived assets: the only place a range becomes a file (SPEC-019 §5). A derived file carries its parent's sha256,
 * the exact span, the recipe and its generation, so it can always be traced back. The identity of a derivation is
 * `derivationKey`: asking twice for the same parent, span and recipe (including the encoding mode) returns the file
 * that already exists.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { loadBreakdown } from './breakdown-host.mjs';
import { openDerived } from './derived-store.mjs';
import { openProposals } from './proposals-store.mjs';
import { ffmpeg } from './shared.mjs';
import { projectUsage } from './workspace.mjs';

/** The encoding modes a recipe may run in (SPEC-019 §7.2). `exact` is the old name for `visually-lossless`; `pcm` is
 * the analysis copy of `trim-audio` (PCM in WAV) and is refused for any other recipe. */
export const MODES = /** @type {const} */ (['copy', 'visually-lossless', 'generation', 'pcm']);

/** @typedef {'copy' | 'visually-lossless' | 'generation' | 'pcm'} DeriveMode */

/** Recipes v1: A-class only (the content is kept; only its extent changes). */
export const RECIPES = Object.freeze(/** @type {Record<string, { id: string, version: number, class: 'A' | 'B' | 'C', extension?: string, defaultMode: DeriveMode }>} */ ({
  trim: { id: 'trim', version: 1, class: 'A', extension: 'mp4', defaultMode: 'visually-lossless' },
  'trim-audio': { id: 'trim-audio', version: 1, class: 'A', extension: 'm4a', defaultMode: 'pcm' },
}));

/** Generation 2 is the last free one: a derivation past it needs `--allow-generation`. */
export const MAX_GENERATION = 2;

const METADATA = ['-map_metadata', '-1', '-fflags', '+bitexact', '-flags', '+bitexact'];
const COPY_TOLERANCE_SECONDS = 0.05;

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

/** @param {string | undefined | null} mode @returns {DeriveMode} */
export function canonicalMode(mode) {
  if (mode == null) return 'visually-lossless';
  if (mode === 'exact') return 'visually-lossless';
  if (!MODES.includes(/** @type {any} */ (mode))) throw new DeriveError('invalid-mode', `mode is ${MODES.join(', ')} (or exact), not ${mode}`);
  return /** @type {DeriveMode} */ (mode);
}

/**
 * The ffmpeg arguments a recipe needs. `copy` keeps the source streams untouched; the re-encoding modes are frame
 * exact. `visually-lossless` is the default (CRF 14, medium); `generation` is the fast tier for material an image or
 * video model reads rather than a person (CRF 18, veryfast); `pcm` is the analysis copy of an audio trim
 * (pcm_s16le WAV, SPEC-019 §7.2). `trim-audio` keeps only the sound.
 * @param {{ input: string, output: string, recipe: string, mode: DeriveMode, t0: number, t1: number }} job
 * @returns {string[]}
 */
export function recipeArgs({ input, output, recipe, mode, t0, t1 }) {
  const seek = ['-ss', String(t0), '-i', input, '-t', String(Math.round((t1 - t0) * 1000) / 1000)];
  if (mode === 'copy') {
    if (recipe === 'trim-audio') return [...seek, '-vn', '-c:a', 'copy', output];
    return [...seek, '-c', 'copy', '-avoid_negative_ts', 'make_zero', output];
  }
  if (mode === 'pcm') return [...seek, '-vn', '-c:a', 'pcm_s16le', ...METADATA, output];
  const audio = recipe === 'trim-audio' ? ['-vn', '-c:a', 'aac', '-b:a', '192k'] : ['-c:a', 'aac', '-b:a', '192k'];
  if (recipe === 'trim-audio') return [...seek, ...audio, ...METADATA, output];
  if (mode === 'generation') {
    return [...seek, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', ...audio, ...METADATA, output];
  }
  return [...seek, '-c:v', 'libx264', '-preset', 'medium', '-crf', '14', ...audio, ...METADATA, output];
}

/** The `ffmpeg -version` first line, or null when ffmpeg is not on the PATH. */
export function ffmpegVersion() {
  try {
    const r = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8', windowsHide: true });
    const line = String(r.stdout ?? '').split('\n')[0].trim();
    return line || null;
  } catch { return null; }
}

/**
 * The keyframe timestamps a seek may start `copy` from. A failed probe returns none: copy then falls back instead of
 * silently cutting early.
 * @param {string} file @param {number} t0
 * @returns {Promise<number[]>}
 */
async function keyframesOf(file, t0) {
  const end = Math.max(2, Number(t0) + 1);
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-skip_frame', 'nokey',
    '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', '-read_intervals', `0%${end}`, file], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return [];
  return String(r.stdout ?? '').split(/\r?\n/)
    .map((line) => Number.parseFloat(line.trim()))
    .filter((value) => Number.isFinite(value));
}

/** @param {string} file @returns {Promise<number | null>} */
async function durationOf(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return null;
  const value = Number.parseFloat(String(r.stdout ?? '').trim());
  return Number.isFinite(value) ? value : null;
}

/**
 * Where a derivation lands: under `assets/derived/`, named by the original source stem, the derivation id and the
 * span. A derived source keeps the stem of the file it ultimately came from, so names do not stack.
 * @param {string} sourcePath @param {string} id @param {{ t0: number, t1: number }} range @param {string} extension
 */
export function derivedPathOf(sourcePath, id, { t0, t1 }, extension) {
  const name = posix(sourcePath).split('/').pop() ?? 'source';
  const base = name.split('.drv_')[0];
  const stem = extname(base) ? base.slice(0, -extname(base).length) : base;
  return posix(join('assets', 'derived', `${stem}.${id}.${ms(t0)}-${ms(t1)}${extension}`));
}

/** @param {string} project @param {string} assetPath */
const onDisk = (project, assetPath) => resolve(project, assetPath);

/**
 * The asset whose file is exactly the source, when the source is itself derived: deriving from a derived file is the
 * one way a generation above 1 exists. The path decides; two files with the same bytes still have different spans.
 * @param {any[]} assets @param {{ sha256: string, path: string }} source
 */
const parentOf = (assets, source) => assets.find((asset) => asset.path === source.path)
  ?? assets.find((asset) => String(asset.sha256).toLowerCase() === String(source.sha256).toLowerCase());

/**
 * One derivation, idempotent by `derivationKey`. The file is written to a temporary name that keeps the final
 * extension (ffmpeg chooses its muxer from it) and renamed only after ffmpeg succeeded and its sha256 is known, so a
 * failed run leaves no half file and no index entry.
 * @param {{
 *   project: string,
 *   input: string,
 *   source: { sha256: string, path: string, duration?: number, fps?: number, tech?: { fps?: number } },
 *   range: { t0: number, t1: number },
 *   recipe: string,
 *   mode?: 'copy' | 'visually-lossless' | 'exact' | 'generation' | 'pcm',
 *   confirm?: boolean,
 *   allowGeneration?: boolean,
 *   createdBy?: { kind: 'llm' | 'human' | 'tool', id: string },
 *   evidenceIds?: string[],
 *   keyframes?: number[],
 *   run?: (job: { input: string, output: string, recipe: string, mode: DeriveMode, t0: number, t1: number }) => Promise<void>,
 * }} options
 * @returns {Promise<{ asset: any, cached: boolean, key: string, warnings: string[] }>}
 */
export async function deriveAsset(options) {
  const {
    project, input, source, range, recipe: recipeName, confirm = false,
    allowGeneration = false, createdBy = { kind: 'tool', id: 'ffmpeg' }, evidenceIds = [],
  } = options;
  const lib = await loadBreakdown();
  const recipe = RECIPES[recipeName];
  if (!recipe) throw new DeriveError('recipe-unsupported', `no recipe ${recipeName}; recipes: ${Object.keys(RECIPES).join(', ')}`);
  let mode = canonicalMode(options.mode ?? recipe.defaultMode);
  if (mode === 'pcm' && recipe.id !== 'trim-audio') {
    throw new DeriveError('invalid-mode', 'pcm is an analysis copy of sound; use --recipe trim-audio');
  }

  const fps = Number(source.tech?.fps ?? source.fps);
  const hasFps = Number.isFinite(fps) && fps > 0;

  let normalized;
  try {
    normalized = lib.normalizeRange({ t0: Number(range.t0), t1: Number(range.t1), duration: source.duration, fps: hasFps ? fps : undefined, mode: 'frame' });
  } catch (error) {
    throw new DeriveError(/** @type {any} */ (error).code ?? 'invalid-range', /** @type {Error} */ (error).message);
  }
  const span = { t0: normalized.t0, t1: normalized.t1, ...(normalized.frames ? { frames: normalized.frames } : {}) };
  /** @type {string[]} */
  const warnings = [...normalized.boundary.warnings];

  const index = await openDerived(project);
  const parent = parentOf(index.list(), source);
  const generation = parent ? Number(parent.generation ?? 0) + 1 : 1;
  if (generation > MAX_GENERATION && !allowGeneration) {
    throw new DeriveError('generation-limit', `generation ${generation} is past the free limit of ${MAX_GENERATION}; pass --allow-generation to derive again`);
  }

  if (mode === 'copy') {
    const keys = options.keyframes ?? await keyframesOf(input, span.t0);
    const halfFrame = hasFps ? 0.5 / fps : 0.001;
    const aligned = keys.some((time) => Math.abs(time - span.t0) <= halfFrame + 1e-6);
    if (!aligned) {
      mode = 'visually-lossless';
      warnings.push('copy-fallback');
    }
  }

  const paramsOf = (/** @type {DeriveMode} */ which) => ({ mode: which, ...(hasFps ? { fps } : {}) });
  /* the analysis copy is a WAV; every other audio mode stays the recipe's container */
  const extension = recipe.extension
    ? `.${mode === 'pcm' ? 'wav' : recipe.extension}`
    : extname(source.path) || '.mp4';
  /** @type {string | null} */
  let temporary = null;
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const params = paramsOf(mode);
      const recipeRef = { id: recipe.id, version: recipe.version };
      const key = lib.derivationKey({ parentSha256: source.sha256, t0: span.t0, t1: span.t1, recipe: { ...recipeRef, params } });
      const id = lib.derivedId(key);
      const had = index.get(id);
      if (had) {
        if (existsSync(onDisk(project, had.path))) return { asset: had, cached: true, key, warnings };
        /* The index remembers a file that is gone (deleted by hand, or a restore that missed it): forget it and write
           it again rather than answering `cached: true` for a file that is not there. */
        index.remove(id);
      }

      if (!confirm) throw new DeriveError('needs-confirmation', `deriving ${source.path} ${span.t0}–${span.t1} writes a file; pass --confirm`);

      const actual = await sha256OfFile(input);
      if (actual !== String(source.sha256).toLowerCase()) {
        throw new DeriveError('source-changed', `${source.path} is no longer sha256 ${source.sha256}`);
      }

      const outputPath = derivedPathOf(source.path, id, span, extension);
      const output = onDisk(project, outputPath);
      temporary = `${output}.part-${randomBytes(4).toString('hex')}${extname(output)}`;
      await mkdir(dirname(output), { recursive: true });

      const job = { input, output: temporary, recipe: recipe.id, mode, t0: span.t0, t1: span.t1 };
      if (options.run) await options.run(job);
      else await ffmpeg(recipeArgs(job), { what: 'ffmpeg derive', timeoutMs: 30 * 60_000 }).done;

      if (mode === 'copy' && !options.run) {
        const measured = await durationOf(temporary);
        const tolerance = COPY_TOLERANCE_SECONDS + (hasFps ? 1 / fps : COPY_TOLERANCE_SECONDS);
        if (measured == null || Math.abs(measured - (span.t1 - span.t0)) > tolerance) {
          await rm(temporary, { force: true }).catch(() => {});
          temporary = null;
          mode = 'visually-lossless';
          warnings.push('copy-fallback');
          continue;
        }
      }

      const written = await stat(temporary);
      if (!(written.size > 0)) throw new DeriveError('ffmpeg-failed', 'ffmpeg wrote an empty file');
      await rename(temporary, output);
      temporary = null;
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
      if (!options.run && !index.raw.ffmpeg) index.raw.ffmpeg = ffmpegVersion() ?? undefined;
      index.set(asset);
      await index.flush();
      return { asset, cached: false, key, warnings };
    }
    throw new DeriveError('ffmpeg-failed', 'the copy path did not validate and the lossless fallback did not finish');
  } catch (error) {
    if (temporary) await rm(temporary, { force: true }).catch(() => {});
    if (error instanceof DeriveError) throw error;
    const message = /** @type {Error} */ (error).message ?? String(error);
    throw new DeriveError(/not found on the PATH/.test(message) ? 'ffmpeg-missing' : 'ffmpeg-failed', message);
  }
}

/**
 * Every derived asset, oldest first, with `lineage.parentChanged` where the cards index knows the parent.
 * @param {string} project
 * @returns {Promise<any[]>}
 */
export async function deriveList(project) {
  const index = await openDerived(project);
  const known = await knownShas(project);
  return index.list()
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id)))
    .map((asset) => withLineage(asset, known));
}

/**
 * One derived asset by id. `lineage.parentChanged` compares the parent's sha recorded at creation with the cards
 * index now; a parent the index does not know is not reported as changed.
 * @param {string} project @param {string} id
 * @returns {Promise<any | null>}
 */
export async function deriveShow(project, id) {
  const index = await openDerived(project);
  const asset = index.get(id) ?? null;
  if (!asset) return null;
  return withLineage(asset, await knownShas(project));
}

/**
 * @param {string} project
 * @returns {Promise<Map<string, string>>} path → sha256 from the cards index
 */
async function knownShas(project) {
  try {
    const { readFile } = await import('node:fs/promises');
    const raw = JSON.parse(await readFile(join(resolve(project), '.film', 'cards.json'), 'utf8'));
    /** @type {Map<string, string>} */
    const shas = new Map();
    for (const [path, card] of Object.entries(raw?.media ?? {})) {
      const sha = /** @type {any} */ (card)?.sha256;
      if (typeof sha === 'string') shas.set(posix(path), sha.toLowerCase());
    }
    return shas;
  } catch { return new Map(); }
}

/** @param {any} asset @param {Map<string, string>} known */
function withLineage(asset, known) {
  const path = posix(String(asset.derivedFrom?.path ?? ''));
  const sha = known.get(path);
  if (!sha) return asset;
  const parentSha256AtCreation = String(asset.derivedFrom.sha256).toLowerCase();
  return { ...asset, lineage: { parentChanged: sha !== parentSha256AtCreation, parentSha256AtCreation } };
}

/**
 * What still refers to a derived asset: a clip of the film that plays it, or a confirmed/materialized proposal that
 * records it. A rejected or proposed decision is not a reason to keep the bytes. `why` names the rule for each id.
 * @param {string} project
 * @returns {Promise<{ ids: Set<string>, why: Map<string, string> }>}
 */
async function referencedIds(project) {
  const used = new Set(projectUsage(project).byPath.keys());
  const book = await openProposals(project);
  const index = await openDerived(project);
  /** @type {Set<string>} */
  const ids = new Set();
  /** @type {Map<string, string>} */
  const why = new Map();
  for (const asset of index.list()) {
    if (used.has(asset.path)) { ids.add(asset.id); why.set(asset.id, 'film'); }
    for (const entry of Object.values(book.raw.proposals ?? {})) {
      if (!['confirmed', 'materialized'].includes(String(/** @type {any} */ (entry).status))) continue;
      if (Array.isArray(/** @type {any} */ (entry).derivedIds) && /** @type {any} */ (entry).derivedIds.includes(asset.id)) {
        ids.add(asset.id);
        if (!why.has(asset.id)) why.set(asset.id, 'proposal');
      }
    }
  }
  return { ids, why };
}

/** @param {string} project @param {string} assetPath */
function insideDerived(project, assetPath) {
  const root = resolve(project, 'assets', 'derived');
  const file = resolve(project, assetPath);
  return file === root || file.startsWith(`${root}${sep}`);
}

/**
 * Collect derived files nothing refers to. Sources and any file outside `assets/derived/` are never touched. A file
 * newer than `gcDays` stays, and so does the parent of any file that stays (lineage is transitive).
 * @param {string} project
 * @param {{ dryRun?: boolean, gcDays?: number, now?: number }} [options]
 * @returns {Promise<{ keep: string[], collect: string[], deleted: string[], reasons: Record<string, string>, gcDays: number }>}
 */
export async function collectGarbage(project, { dryRun = false, gcDays = 30, now = Date.now() } = {}) {
  const index = await openDerived(project);
  const referenced = await referencedIds(project);
  const assets = index.list();
  const byId = new Map(assets.map((asset) => [asset.id, asset]));
  const cutoff = now - Math.max(0, Number(gcDays) || 0) * 86_400_000;
  /** @type {Record<string, string>} */
  const reasons = {};
  const survivors = new Set();
  for (const asset of assets) {
    if (referenced.ids.has(asset.id)) {
      survivors.add(asset.id);
      reasons[asset.id] = referenced.why.get(asset.id) ?? 'referenced';
    } else if (!(Date.parse(asset.createdAt) <= cutoff)) {
      survivors.add(asset.id);
      reasons[asset.id] = 'too-new';
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const asset of assets) {
      if (survivors.has(asset.id)) continue;
      const isParent = [...survivors].some((id) => {
        const child = byId.get(id);
        const from = child?.derivedFrom;
        return Boolean(from) && (from.path === asset.path || String(from.sha256).toLowerCase() === String(asset.sha256).toLowerCase());
      });
      if (isParent) {
        survivors.add(asset.id);
        reasons[asset.id] = 'lineage';
        changed = true;
      }
    }
  }
  const stale = assets.filter((asset) => !survivors.has(asset.id));
  for (const asset of stale) reasons[asset.id] = 'unreferenced';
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
  return {
    keep: assets.filter((asset) => survivors.has(asset.id)).map((asset) => asset.id).sort(),
    collect: stale.map((asset) => asset.id).sort(),
    deleted: dryRun ? [] : deleted.sort(),
    reasons,
    gcDays,
  };
}

/**
 * Remove one derived asset; refuses while the film, a decision or another derived asset still refers to it.
 * @param {string} project @param {string} id
 * @returns {Promise<{ removed: boolean, path?: string }>}
 */
export async function removeDerived(project, id) {
  const index = await openDerived(project);
  const asset = index.get(id);
  if (!asset) return { removed: false };
  const referenced = await referencedIds(project);
  const childOfIt = index.list().some((other) => other.id !== id
    && (other.derivedFrom?.path === asset.path || String(other.derivedFrom?.sha256).toLowerCase() === String(asset.sha256).toLowerCase()));
  if (referenced.ids.has(id) || childOfIt) {
    throw new DeriveError('in-use', `${id} is still used by the film, a confirmed proposal, or another derived asset`);
  }
  index.remove(id);
  await index.flush();
  if (insideDerived(project, asset.path)) await rm(onDisk(project, asset.path), { force: true }).catch(() => {});
  return { removed: true, path: asset.path };
}
