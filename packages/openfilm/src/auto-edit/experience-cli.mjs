// @ts-check
/**
 * `openfilm experience find` and `openfilm experience show` (R-535 / SPEC-031 §8.3). Thin protocol adapter over
 * experience.mjs: same validation, envelopes and exit codes for CLI and Studio.
 *
 *   openfilm experience find --task t17 --query <text> --limit 3 [--home dir] --json
 *   openfilm experience show <cardId> [--version 2] [--home dir] --json
 *
 * `--json` prints one JSON object (schema `openfilm.experience/1`, command `experience find|show`); text mode prints
 * human-readable lines. Exit status: 0 success, 1 runtime failure, 2 wrong arguments / not a project / card missing.
 */
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { AutoEditError, asAutoEditError, envelope, errorEnvelope, findProjectRoot } from './core.mjs';
import { CARD_SCHEMA, EXPERIENCE_SCHEMA, findCases, resolveExperienceHome, showCard } from './experience.mjs';

const HELP = `openfilm experience — read published local experience cards and cases (SPEC-031 §8)

  openfilm experience find --query <text> [--task <taskId>] [--limit 3] [--home <dir>] [--json]
  openfilm experience show <cardId> [--version <n>] [--home <dir>] [--json]

  find     search text + structure routes; returns only published, authorized, unrevoked cards/cases.
           --query may be plain text; use a JSON object ({"text":"…","structure":{"cutOffsetSec":{"value":0.33,"tolerance":0.05},"shotSize":"medium","actionPhase":"reach"}}) for structure criteria.
           --limit  default 3; --task only tags the request and requires a project unless --home is given.
  show     show one published, still-usable card version (highest published version unless --version).
  --home   experience library home; default $OPENFILM_EXPERIENCE_HOME, else <project>/.film/experience, else the user data dir.
  --json   print one JSON envelope (schema ${EXPERIENCE_SCHEMA}, command experience find|show).

  Exit status: 0 done (empty results included), 1 runtime failure, 2 wrong arguments, not a project, card missing.`;

function writer(io, key) {
  const sink = io?.[key];
  if (typeof sink === 'function') return (line) => sink(line);
  if (sink && typeof sink.write === 'function') return (line) => { sink.write(`${line}\n`); };
  return (line) => process[key === 'out' ? 'stdout' : 'stderr'].write(`${line}\n`);
}

/**
 * Run one `openfilm experience` invocation. Returns the numeric exit status (0 done, 1 runtime failure,
 * 2 wrong arguments / not a project / card missing), matching the auto-edit CLI router contract.
 * @param {string[]} argv words after `experience`
 * @param {{ cwd?: string, out?: ((line: string) => void) | NodeJS.WritableStream, err?: ((line: string) => void) | NodeJS.WritableStream, env?: NodeJS.ProcessEnv, now?: number, run?: string }} [io]
 * @returns {Promise<number>}
 */
export async function experienceCli(argv = [], io = {}) {
  const cwd = io.cwd ?? process.cwd();
  const out = writer(io, 'out');
  const err = writer(io, 'err');
  const env = io.env ?? process.env;
  const run = io.run ?? 'openfilm';
  const words = Array.isArray(argv) ? argv.map(String) : [];
  const sub = words[0];
  const wantsJson = words.includes('--json');
  let command = sub && !sub.startsWith('-') ? `experience ${sub}` : 'experience';

  const fail = (/** @type {unknown} */ e) => {
    const typed = asAutoEditError(e);
    const payload = errorEnvelope({ schema: EXPERIENCE_SCHEMA, command, error: typed });
    if (wantsJson) out(JSON.stringify(payload));
    else {
      err(`${run} ${command}: ${typed.code}: ${typed.message}`);
      if (typed.code === 'invalid-argument' || typed.code === 'invalid-query' || typed.code === 'not-a-project' || typed.code === 'card-missing') err(HELP);
    }
    return typeof typed.exitCode === 'number' ? typed.exitCode : 1;
  };

  try {
    if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
      const lines = HELP.split('\n');
      for (const line of lines) out(line);
      const ok = sub === '--help' || sub === '-h' || sub === 'help';
      return ok ? 0 : 2;
    }
    if (sub !== 'find' && sub !== 'show') {
      throw new AutoEditError('invalid-argument', `unknown command \`${run} experience ${sub}\`; use find or show`, { where: sub, exitCode: 2 });
    }
    const rest = words.slice(1);
    if (rest.includes('--help') || rest.includes('-h')) {
      for (const line of HELP.split('\n')) out(line);
      return 0;
    }
    let parsed;
    try {
      parsed = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          json: { type: 'boolean' },
          task: { type: 'string' },
          query: { type: 'string' },
          limit: { type: 'string' },
          home: { type: 'string' },
          root: { type: 'string' },
          version: { type: 'string' },
        },
      });
    } catch (e) {
      throw new AutoEditError('invalid-argument', e instanceof Error ? e.message : String(e), { exitCode: 2 });
    }
    const opts = parsed.values;
    const positionals = parsed.positionals ?? [];

    let root = opts.root ? resolve(String(opts.root)) : null;
    if (!root) {
      try { root = findProjectRoot(cwd); } catch { root = null; }
    }
    let home = opts.home ? resolve(String(opts.home)) : null;
    if (!home) {
      if (env.OPENFILM_EXPERIENCE_HOME) home = resolve(env.OPENFILM_EXPERIENCE_HOME);
      else if (root) home = join(root, '.film', 'experience');
      else if (opts.task) {
        throw new AutoEditError('not-a-project', `no film.html in ${resolve(cwd)} or its folders; pass --home to query an experience library without a project`, { where: cwd, exitCode: 2 });
      } else {
        home = resolveExperienceHome({});
      }
    }

    if (sub === 'find') {
      command = 'experience find';
      let query = opts.query;
      if (query == null && positionals.length) query = positionals.join(' ');
      if (query == null || !String(query).trim()) {
        throw new AutoEditError('invalid-argument', 'find needs --query <text> (or a JSON query object)', { where: 'query', exitCode: 2 });
      }
      let queryValue = query;
      const trimmed = String(query).trim();
      if (trimmed.startsWith('{')) {
        try { queryValue = JSON.parse(trimmed); }
        catch (e) { throw new AutoEditError('invalid-query', `--query JSON is invalid: ${e instanceof Error ? e.message : String(e)}`, { exitCode: 2 }); }
      }
      let limit = 3;
      if (opts.limit != null) {
        if (!/^\d+$/.test(String(opts.limit))) throw new AutoEditError('invalid-argument', '--limit must be a non-negative integer', { where: 'limit', actual: opts.limit, exitCode: 2 });
        limit = Number(opts.limit);
      }
      const data = await findCases({ root: root ?? undefined, home, taskId: opts.task, query: queryValue, limit, now: io.now });
      const payload = envelope({
        schema: EXPERIENCE_SCHEMA,
        command,
        status: 'ok',
        data,
        warnings: data.warnings ?? [],
        nextActions: [],
      });
      if (wantsJson) out(JSON.stringify(payload));
      else {
        for (const line of humanFind(data)) out(line);
      }
      return 0;
    }

    /* show */
    command = 'experience show';
    const cardId = opts.cardId ?? positionals[0];
    if (!cardId) throw new AutoEditError('invalid-argument', 'show needs a <cardId>', { where: 'cardId', exitCode: 2 });
    let version;
    if (opts.version != null) {
      if (!/^\d+$/.test(String(opts.version)) || Number(opts.version) < 1) {
        throw new AutoEditError('invalid-argument', '--version must be a positive integer', { where: 'version', actual: opts.version, exitCode: 2 });
      }
      version = Number(opts.version);
    }
    const card = await showCard({ cardId: String(cardId), version, home, root: root ?? undefined, now: io.now });
    const data = { schema: CARD_SCHEMA, ...card };
    const payload = envelope({ schema: EXPERIENCE_SCHEMA, command, status: 'ok', data, warnings: [], nextActions: [] });
    if (wantsJson) out(JSON.stringify(payload));
    else for (const line of humanCard(data)) out(line);
    return 0;
  } catch (e) {
    return fail(e);
  }
}

export default experienceCli;

function humanFind(/** @type {any} */ data) {
  const results = data.results ?? [];
  const lines = [];
  if (!results.length) {
    lines.push(`no matching cards${data.availableScopes?.length ? ` · available scopes: ${data.availableScopes.join(', ')}` : ''}`);
  } else {
    lines.push(`${results.length} of ${data.total ?? results.length} result(s) · scopes: ${(data.availableScopes ?? []).join(', ') || '-'}`);
  }
  results.forEach((r, i) => {
    const routes = (r.routes ?? []).map((x) => `${x.route}#${x.rank}`).join(',');
    lines.push(`${i + 1}. ${r.card.cardId}@${r.card.version}  [${routes}]  ${r.card.question ?? ''}`);
    if (r.case?.question || r.case?.caseId) lines.push(`   case ${r.case.caseId}${r.case.question ? `: ${r.case.question}` : ''}`);
    for (const route of r.routes ?? []) if (route.excerpt) lines.push(`   ${route.route}: ${route.excerpt}`);
    if (r.counterCaseIds?.length) lines.push(`   counterexamples: ${r.counterCaseIds.join(', ')}`);
  });
  for (const w of data.warnings ?? []) lines.push(`! ${w.code}${w.reason ? `: ${w.reason}` : w.message ? `: ${w.message}` : ''}`);
  return lines;
}

function humanCard(/** @type {any} */ card) {
  const lines = [
    `${card.cardId}@${card.version}  ${card.state}  validation: ${card.validation ?? 'untested'}`,
    `question: ${card.question ?? ''}`,
  ];
  for (const [label, key] of [['conditions', 'conditions'], ['premises', 'premises'], ['options', 'options'], ['review', 'reviewQuestions'], ['counterexamples', 'counterexamples']]) {
    const list = card[key];
    if (Array.isArray(list) && list.length) {
      lines.push(`${label}:`);
      for (const item of list) lines.push(`  - ${typeof item === 'string' ? item : JSON.stringify(item)}`);
    }
  }
  if (card.risk) lines.push(`risk: ${card.risk}`);
  if (card.supportCaseIds?.length) lines.push(`support cases: ${card.supportCaseIds.join(', ')}`);
  if (card.counterCaseIds?.length) lines.push(`counter cases: ${card.counterCaseIds.join(', ')}`);
  return lines;
}
