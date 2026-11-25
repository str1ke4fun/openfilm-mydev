// @ts-check
/**
 * The breakdown workspace: `.film/analysis/` plus a small manifest that says which version made it. Opening it is the
 * cheap half of the flow (a folder, one file, the project's card counts); analyzing is the other half and only runs
 * when `card`, `probe` or `index` is asked for. `open` never takes the analysis lock and never writes a card.
 */
import { readFileSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { analysisDir } from './breakdown-host.mjs';
import { libraryCoverage, openCards, stateOf } from './cards-store.mjs';
import { readFilmFile } from './film-doc.mjs';
import { fileOf } from './shared.mjs';
import { writeAtomic } from '../studio/server/atomic.mjs';

export const WORKSPACE_SCHEMA = 'breakdown-workspace/0';
export const WORKSPACE_VERSION = 1;

/** The version this checkout opened the workspace with; the manifest keeps the first one. */
const OPENFILM_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

/** @param {string} path */
const posix = (path) => String(path).split(sep).join('/');

/**
 * What the film uses: each clip with the project path its src names. Reads film.html; no ffprobe, no model.
 * @param {string} project
 * @returns {{ clips: { id?: string, src?: string, path: string | null }[], byPath: Map<string, number> }}
 */
export function projectUsage(project) {
  /** @type {{ id?: string, src?: string, path: string | null }[]} */
  const clips = [];
  let doc;
  try {
    doc = readFilmFile(readFileSync(join(resolve(project), 'film.html'), 'utf8')).doc;
  } catch {
    return { clips, byPath: new Map() };
  }
  for (const track of doc?.tracks ?? []) {
    for (const clip of track.clips ?? []) {
      let path = null;
      const src = typeof clip.src === 'string' ? clip.src : '';
      if (src && !/^[a-z][a-z0-9+.-]*:/i.test(src)) {
        try {
          path = posix(relative(resolve(project), fileOf(resolve(project), 'film.html', src)));
        } catch { /* a src outside the film, or a link that leads nowhere: no path to count */ }
      }
      clips.push({ id: clip.id, src: clip.src, path });
    }
  }
  /** @type {Map<string, number>} */
  const byPath = new Map();
  for (const clip of clips) if (clip.path) byPath.set(clip.path, (byPath.get(clip.path) ?? 0) + 1);
  return { clips, byPath };
}

/**
 * One report of a project's cards, for `status` and `open` alike: the same counts, from the same index.
 * @param {{ project: string, media(): Promise<{ path: string, kind: string, size: number, mtime: number }[]> }} host
 * @returns {Promise<{
 *   coverage: { analyzed: number, total: number, unanalyzedUsed: number },
 *   counts: Record<'none' | 'running' | 'partial' | 'done' | 'stale' | 'failed', number>,
 *   unanalyzedUsed: string[],
 *   index: any,
 *   warnings: string[],
 *   used: { clips: number },
 * }>}
 */
export async function projectReport(host) {
  const cards = await openCards(host.project);
  const media = await host.media();
  const usage = projectUsage(host.project);
  const usedPaths = [...usage.byPath.keys()];
  const coverage = libraryCoverage(cards.raw, media, usedPaths);

  /** @type {Record<string, number>} */
  const counts = { none: 0, running: 0, partial: 0, done: 0, stale: 0, failed: 0 };
  for (const file of media) counts[stateOf(cards.get(file.path), file)] += 1;
  const current = new Map(media.map((file) => [file.path, file]));
  const unanalyzedUsed = usedPaths.filter((path) => {
    const state = stateOf(cards.get(path), current.get(path));
    return state === 'none' || state === 'failed' || state === 'stale';
  });

  return {
    coverage,
    counts,
    unanalyzedUsed,
    index: cards.raw.index ?? { state: 'idle', done: 0, total: 0, by: 'cli' },
    warnings: cards.corrupt ? ['cards-index-corrupt'] : [],
    used: { clips: usage.clips.length },
  };
}

/** @param {string} project */
export function workspaceFile(project) {
  return join(analysisDir(project), 'workspace.json');
}

/**
 * Read the manifest. `newer` means a later OpenFilm wrote it: leave it alone.
 * @param {string} project
 * @returns {Promise<{ file: string, state: 'missing' | 'ok' | 'corrupt' | 'newer', workspace: any }>}
 */
export async function readWorkspace(project) {
  const file = workspaceFile(project);
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return { file, state: 'missing', workspace: null };
    throw error;
  }
  let workspace;
  try {
    workspace = JSON.parse(text);
  } catch {
    return { file, state: 'corrupt', workspace: null };
  }
  if (!workspace || typeof workspace !== 'object' || Array.isArray(workspace)
    || workspace.schema !== WORKSPACE_SCHEMA || !Number.isInteger(workspace.version) || workspace.version < 1
    || typeof workspace.createdAt !== 'string') {
    return { file, state: 'corrupt', workspace: null };
  }
  return { file, state: workspace.version > WORKSPACE_VERSION ? 'newer' : 'ok', workspace };
}

/**
 * Make the workspace exist and report where its cards are. Idempotent; no lock, no analysis.
 * @param {{ project: string, media(): Promise<any[]> }} host
 * @param {{ openfilm?: string }} [options]
 * @returns {Promise<{
 *   file: string, created: boolean, workspace: any,
 *   coverage: any, counts: any, unanalyzedUsed: string[], index: any, warnings: string[], used: { clips: number },
 * }>}
 */
export async function openWorkspace(host, { openfilm = OPENFILM_VERSION } = {}) {
  const read = await readWorkspace(host.project);
  /** @type {string[]} */
  const workspaceWarnings = [];
  let created = false;
  let workspace = read.workspace;

  if (read.state === 'missing' || read.state === 'corrupt') {
    workspace = {
      schema: WORKSPACE_SCHEMA,
      version: WORKSPACE_VERSION,
      createdAt: new Date().toISOString(),
      openfilm,
    };
    await mkdir(analysisDir(host.project), { recursive: true });
    try {
      await writeAtomic(read.file, `${JSON.stringify(workspace, null, 2)}\n`);
    } catch (error) {
      throw Object.assign(new Error(`the breakdown workspace could not be written: ${/** @type {Error} */ (error).message}`), {
        code: 'workspace-failed',
      });
    }
    created = true;
    if (read.state === 'corrupt') workspaceWarnings.push('workspace-corrupt');
  } else if (read.state === 'newer') {
    workspaceWarnings.push('workspace-newer');
  }

  const report = await projectReport(host);
  return { file: read.file, created, workspace, ...report, warnings: [...report.warnings, ...workspaceWarnings] };
}
