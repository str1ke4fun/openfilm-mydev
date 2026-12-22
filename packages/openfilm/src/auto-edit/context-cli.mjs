// @ts-check
/**
 * `openfilm context` CLI handler (SPEC-031 §5.1-5.2).
 *
 * Subcommands: `project` and `material`. Both are read-only: no implicit analysis, cards, index or uploads. JSON
 * envelopes use schema `openfilm.context/1`; a partial read keeps `ok: true` with `status: 'partial'`. A stale
 * paging cursor surfaces as the typed `cursor-stale` error with exit code 1.
 */
import { AutoEditError, asAutoEditError, errorEnvelope, envelope, findProjectRoot } from './core.mjs';
import { CONTEXT_ENVELOPE_SCHEMA, materialContext, projectContext } from './context.mjs';

export const CONTEXT_CLI_HELP = `openfilm context — bounded, read-only project and material context

usage:
  openfilm context project [--task <id>] [--since <cursor>] [--cursor <cursor>]
          [--fields f1,f2] [--budget n] [--since-budget n] [--target <t>] [--session <id>] [--neighbors n] [--json]
  openfilm context material --source <ref> --range a:b [--neighbors n] [--task <id>] [--fields f1,f2] [--json]
  openfilm context material --timeline a:b [--target <t>] [--fields f1,f2] [--neighbors n] [--task <id>] [--json]
  openfilm context material --query <text> [--limit n] [--cursor <cursor>] [--fields f1,f2] [--task <id>] [--json]

  project   project, task, inventory, changes, materials and coverage in a bounded summary
  material  one source window, one timeline window, or a search over registered fields
            (file name, human description, transcript, generation prompt, model description)

  Summaries are bounded (4 KiB initial, 2 KiB incremental, at most two images); omitted items are recoverable
  by cursor. Read-only: no implicit analysis, cards, index or uploads.`;

/** @param {any} io */
function outLine(io, line) {
  const out = io?.out ?? process.stdout;
  if (typeof out === 'function') out(line);
  else out.write(String(line) + '\n');
}

/** @param {any} io */
function errLine(io, line) {
  const err = io?.err ?? process.stderr;
  if (typeof err === 'function') err(line);
  else err.write(String(line) + '\n');
}

function argError(message, where = 'arguments', actual = null) {
  return new AutoEditError('invalid-arguments', message, { where, actual, exitCode: 2 });
}

/**
 * Tiny flag parser: `--name value`, `--name=value`, boolean flags, and positionals.
 * @param {string[]} rest
 * @param {{ values?: string[], flags?: string[], allowPositionals?: boolean }} spec
 */
function parseArgs(rest, { values = [], flags = [], allowPositionals = false } = {}) {
  /** @type {Record<string, any>} */
  const out = { _: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--') { out._.push(...rest.slice(i + 1)); break; }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
      if (flags.includes(name)) {
        if (inline !== undefined) throw argError(`--${name} does not take a value`, `--${name}`, inline);
        out[name] = true;
        continue;
      }
      if (!values.includes(name)) throw argError(`unknown option --${name}`, `--${name}`);
      let value = inline;
      if (value === undefined) {
        if (i + 1 >= rest.length || rest[i + 1].startsWith('--')) throw argError(`--${name} needs a value`, `--${name}`);
        value = rest[++i];
      }
      out[name] = value;
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') throw argError(`unknown option ${arg}`, arg);
    out._.push(arg);
    if (!allowPositionals) throw argError(`unexpected argument ${arg}`, arg);
  }
  return out;
}

/**
 * @param {any} value @param {string} name @param {{ min?: number }} [opts]
 */
function parseIntegerOption(value, name, { min = 0 } = {}) {
  if (value === undefined) return undefined;
  const text = String(value).trim();
  if (!/^-?\d+$/.test(text) || Number(text) < min) {
    throw argError(`--${name} must be an integer >= ${min}`, `--${name}`, value);
  }
  return Number(text);
}

function windowLabel(m) {
  if (Array.isArray(m?.sourceWindow)) return ` [${m.sourceWindow[0]}:${m.sourceWindow[1]}]`;
  if (Array.isArray(m?.timelineWindows) && m.timelineWindows.length) {
    return ` @ ${m.timelineWindows.map((r) => `${r[0]}:${r[1]}`).join(',')}`;
  }
  return '';
}

/** @param {any} data */
function humanMaterial(data) {
  const lines = [];
  const q = data.query ?? {};
  if (data.mode === 'query') {
    lines.push(`material query ${JSON.stringify(q.text ?? '')}: ${data.materials.length} shown, ${data.page?.total ?? data.materials.length} matched, ${q.totalFiles ?? 0} registered files, ${q.searchableFields ?? 0} searchable fields, index=${q.indexStatus ?? 'unknown'}`);
    lines.push(`categories: ${(q.categories ?? []).join(', ')}`);
    if (q.zeroHits) lines.push('zero hits: the query is valid; results only cover registered fields');
    if (Array.isArray(q.skipped) && q.skipped.length) {
      for (const skip of q.skipped.slice(0, 20)) lines.push(`skipped: ${skip.source}${skip.ref ? ` ${skip.ref}` : ''}${skip.field ? ` ${skip.field}` : ''} (${skip.reason})`);
      if (q.skipped.length > 20) lines.push(`skipped: ... ${q.skipped.length - 20} more`);
    } else {
      lines.push('skipped: none');
    }
  } else {
    const range = data.mode === 'source' ? q.sourceRange : q.range;
    const label = data.mode === 'source' ? `${q.sourceRef} [${Array.isArray(range) ? `${range[0]}:${range[1]}` : ''}]` : `[${Array.isArray(range) ? `${range[0]}:${range[1]}` : ''}]`;
    lines.push(`material ${data.mode} ${label}: ${data.materials.length} shown, ${data.page?.total ?? data.materials.length} total`);
  }
  for (const m of data.materials ?? []) {
    const flags = [
      `hit=${(m.hitReason ?? []).join('+')}`,
      `frames=${m.frames?.length ?? 0}`,
      `lines=${m.neighborLines?.length ?? 0}`,
      `evidence=${m.evidenceIds?.length ?? 0}`,
      `gaps=${m.gaps?.length ?? 0}`,
      m.explicit ? 'explicit' : null,
    ].filter(Boolean).join(' ');
    lines.push(`- ${m.ref}${windowLabel(m)} ${flags}`);
    for (const h of m.hits ?? []) {
      const tc = Array.isArray(h.timecodes) && h.timecodes.length ? ` @${h.timecodes.map((t) => `${t.start}:${t.end}`).join(',')}` : '';
      lines.push(`  hit ${h.category}${h.field ? `:${h.field}` : ''}${tc}: ${String(h.matchedText ?? '').replace(/\s+/g, ' ')}`);
    }
  }
  const cov = data.coverage ?? {};
  const covParts = [
    `complete=${cov.complete === true}`,
    `unresolved=${cov.unresolvedCount ?? 0}`,
    `omitted=${data.page?.omitted ?? 0}`,
  ];
  if (data.page?.nextCursor) covParts.push(`cursor=${data.page.nextCursor}`);
  if (data.resetReason) covParts.push(`reset=${data.resetReason}`);
  lines.push(`coverage: ${covParts.join(' ')}`);
  if (Array.isArray(data.nextActions) && data.nextActions.length) lines.push(`next: ${data.nextActions.join(', ')}`);
  return lines.join('\n');
}

/**
 * Run one `openfilm context` invocation.
 * @param {string[]} argv
 * @param {{ cwd?: string, out?: ((line: string) => void) | NodeJS.WritableStream, err?: ((line: string) => void) | NodeJS.WritableStream }} [io]
 * @returns {Promise<number>}
 */
export async function contextCli(argv = [], io = {}) {
  const raw = Array.isArray(argv) ? argv.map(String) : [];
  const json = raw.includes('--json');
  const args = raw.filter((a) => a !== '--json');
  const sub = args[0] ?? '';
  const rest = args.slice(1);
  const command = sub ? `context ${sub}` : 'context';
  const cwd = /** @type {any} */ (io)?.cwd ?? process.cwd();

  try {
    if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
      if (json) outLine(io, JSON.stringify(envelope({ schema: CONTEXT_ENVELOPE_SCHEMA, command: 'context', data: { usage: CONTEXT_CLI_HELP } })));
      else outLine(io, CONTEXT_CLI_HELP);
      return 0;
    }
    if (rest.includes('--help') || rest.includes('-h')) {
      outLine(io, CONTEXT_CLI_HELP);
      return 0;
    }
    if (sub !== 'project' && sub !== 'material') {
      throw argError(`unknown context subcommand "${sub}"; expected project or material`, 'subcommand', sub);
    }

    const root = findProjectRoot(cwd);
    /** @type {any} */
    let data;

    if (sub === 'project') {
      const opts = parseArgs(rest, { values: ['task', 'since', 'cursor', 'fields', 'budget', 'since-budget', 'target', 'session', 'neighbors'] });
      if (opts._.length) throw argError(`unexpected argument ${opts._[0]}`, opts._[0]);
      const budget = parseIntegerOption(opts.budget, 'budget', { min: 1 });
      const sinceBudget = parseIntegerOption(opts['since-budget'], 'since-budget', { min: 1 });
      const neighbors = parseIntegerOption(opts.neighbors, 'neighbors', { min: 0 });
      data = await projectContext(root, {
        taskId: opts.task ?? null,
        since: opts.since ?? null,
        cursor: opts.cursor ?? null,
        fields: opts.fields ?? null,
        budget,
        sinceBudget,
        target: opts.target ?? 'main',
        sessionId: opts.session ?? null,
        neighbors,
      });
      const status = data.status === 'partial' ? 'partial' : 'ok';
      if (json) outLine(io, JSON.stringify(envelope({ schema: CONTEXT_ENVELOPE_SCHEMA, command, status, data, warnings: data.warnings ?? [], nextActions: data.nextActions ?? [] })));
      else outLine(io, data.summary ?? '');
      return 0;
    }

    const opts = parseArgs(rest, { values: ['task', 'source', 'range', 'neighbors', 'timeline', 'target', 'query', 'limit', 'fields', 'cursor', 'budget'] });
    if (opts._.length) throw argError(`unexpected argument ${opts._[0]}`, opts._[0]);
    const neighbors = parseIntegerOption(opts.neighbors, 'neighbors', { min: 0 });
    const limit = parseIntegerOption(opts.limit, 'limit', { min: 1 });
    const budget = parseIntegerOption(opts.budget, 'budget', { min: 1 });
    data = await materialContext(root, {
      taskId: opts.task ?? null,
      source: opts.source ?? null,
      range: opts.range ?? null,
      neighbors,
      timeline: opts.timeline ?? null,
      target: opts.target ?? 'main',
      query: opts.query ?? null,
      limit,
      fields: opts.fields ?? null,
      cursor: opts.cursor ?? null,
      budget,
    });
    const status = data.status === 'partial' ? 'partial' : 'ok';
    if (json) {
      outLine(io, JSON.stringify(envelope({ schema: CONTEXT_ENVELOPE_SCHEMA, command, status, data, warnings: data.warnings ?? [], nextActions: data.nextActions ?? [] })));
    } else {
      outLine(io, humanMaterial(data));
    }
    return 0;
  } catch (e) {
    const err = asAutoEditError(e);
    if (json) outLine(io, JSON.stringify(errorEnvelope({ schema: CONTEXT_ENVELOPE_SCHEMA, command, error: err })));
    else errLine(io, `openfilm context: ${err.code}: ${err.message}`);
    return typeof err.exitCode === 'number' ? err.exitCode : 1;
  }
}

export default contextCli;
