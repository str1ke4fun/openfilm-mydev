// @ts-check
/**
 * `openfilm breakdown`: what a project's footage is, from material cards. The facts live in `.film/analysis/`; the
 * cards index in `.film/cards.json` is a derived read model. `status` and `find` only read; `card`, `probe` and
 * `index` write, under the analysis lock.
 *
 * The command answers in human lines or, with `--json`, one `openfilm.breakdown/0` object. Exit status: 0 done (an
 * empty answer is done), 1 the work failed, 2 a wrong command or no project.
 */
import { readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { libraryCoverage, openCards, stateOf } from './cards-store.mjs';
import { createBreakdownHost } from './breakdown-host.mjs';
import { readFilmFile } from './film-doc.mjs';
import { lookProject } from './plugin-look.mjs';
import { fileOf } from './shared.mjs';

export const ENVELOPE_SCHEMA = 'openfilm.breakdown/0';

export const BREAKDOWN_HELP = `openfilm breakdown status|find|card|probe|index

  What the project's footage is, from material cards: facts stored under .film/analysis/ and summarized in
  .film/cards.json. Videos and sounds only; pictures are not broken down yet.

  status              how much of the project has a card, and what the film uses without one (reads only)
  find                media with a card, filtered and sorted by its facts (reads only)
  card <path|sha>     build the card for one file; cached unless --force
  probe <path> …      run one deeper capability (--shots, --vad, --music) without changing the card
  index               build cards for the project's footage, a few minutes at a time

  --json              one JSON object instead of the human lines
  --help              this text`;

/** The project path a film names, `/` separated. @param {string} path */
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
 * @typedef {{ schema: string, ok: boolean, command: string, cached?: boolean, costMs?: number,
 *   warnings?: string[], next?: string[], error?: { code: string, message: string }, [field: string]: any }} Envelope
 */

/** @param {string} command @param {string} code @param {string} message @param {{ next?: string[] }} [extra] @returns {Envelope} */
function failure(command, code, message, { next } = {}) {
  return {
    schema: ENVELOPE_SCHEMA,
    ok: false,
    command,
    error: { code, message },
    ...(next ? { next } : {}),
  };
}

/** @param {string[]} argv what was typed after `breakdown`
 * @param {{ run?: string, cwd?: string, makeHost?: typeof createBreakdownHost }} [options]
 * @returns {Promise<{ code: 0 | 1 | 2, lines: string[], stderr?: string[] }>}
 */
export async function breakdownCommand(argv, { run = 'openfilm', cwd = process.cwd(), makeHost = createBreakdownHost } = {}) {
  const started = Date.now();
  const named = (text) => text.replace(/^( {2})?openfilm(?= )/gm, `$1${run}`);
  const sub = argv[0];
  const rest = argv.slice(1);
  const wantsJson = argv.includes('--json');

  if (!sub || sub === '--help' || sub === '-h') {
    return { code: sub ? 0 : 2, lines: [named(BREAKDOWN_HELP)] };
  }
  if (sub !== 'status') {
    return wantsJson
      ? { code: 2, lines: [JSON.stringify(failure(sub, 'usage', `unknown command: ${run} breakdown ${sub}`), null, 2)] }
      : { code: 2, lines: [], stderr: [`${run} breakdown: unknown command \`${sub}\``, '', named(BREAKDOWN_HELP)] };
  }

  let parsed;
  try {
    parsed = parseArgs({ args: rest, allowPositionals: false, options: { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  } catch (error) {
    const message = /** @type {Error} */ (error).message.replace(/\. To specify a positional argument.*$/s, '');
    return wantsJson
      ? { code: 2, lines: [JSON.stringify(failure('status', 'usage', message), null, 2)] }
      : { code: 2, lines: [], stderr: [`${run} breakdown status: ${message}`, '', named(BREAKDOWN_HELP)] };
  }
  if (parsed.values.help) return { code: 0, lines: [named(BREAKDOWN_HELP)] };
  const json = Boolean(parsed.values.json);

  const project = lookProject([], cwd);
  if (!project) {
    const message = `${resolve(cwd)} is not in a project`;
    const next = [`${run} open ${resolve(cwd)}`];
    return json
      ? { code: 2, lines: [JSON.stringify(failure('status', 'no-project', message, { next }), null, 2)] }
      : { code: 2, lines: [], stderr: [`${run} breakdown status: ${message}`, `next  ${next[0]}`] };
  }

  const host = await makeHost({ project });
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

  const warnings = [];
  if (cards.corrupt) warnings.push('cards-index-corrupt');
  const index = cards.raw.index ?? { state: 'idle', done: 0, total: 0, by: 'cli' };
  const next = [];
  if (unanalyzedUsed.length) next.push(`${run} breakdown card ${unanalyzedUsed[0]} --json`);
  if (coverage.analyzed < coverage.total) next.push(`${run} breakdown index --max-minutes=2`);
  if (!next.length) next.push(`${run} breakdown find --used --json`);

  if (json) {
    /** @type {Envelope} */
    const value = {
      schema: ENVELOPE_SCHEMA,
      ok: true,
      command: 'status',
      cached: true,
      costMs: Date.now() - started,
      project: host.project,
      coverage,
      counts,
      index,
      used: { clips: usage.clips.length },
      unanalyzedUsed,
      warnings,
      next,
    };
    return { code: 0, lines: [JSON.stringify(value, null, 2)] };
  }

  const lines = [
    `project  ${host.project}`,
    `cards    ${coverage.analyzed}/${coverage.total} analyzed · ${counts.stale} stale · ${counts.failed} failed · index ${index.state}`,
  ];
  if (unanalyzedUsed.length) {
    lines.push(`used without a card  ${unanalyzedUsed.length}`);
    for (const path of unanalyzedUsed.slice(0, 5)) lines.push(`  ${path}`);
    if (unanalyzedUsed.length > 5) lines.push(`  … ${unanalyzedUsed.length - 5} more`);
  }
  for (const warning of warnings) lines.push(`! ${warning}: the cards index could not be read; the next write rebuilds it`);
  lines.push(`next  ${next[0]}`);
  return { code: 0, lines };
}
