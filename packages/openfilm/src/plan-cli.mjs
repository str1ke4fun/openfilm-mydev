// @ts-check
/**
 * `openfilm plan` command handler (SPEC-023 §6.2, SPEC-026 §5.2-5.5, §5.4).
 *
 * `planCli(argv, io)` is the handler the auto-edit router and the bin call: it resolves the project from `io.cwd`,
 * infers who is deciding from `OPENFILM_AGENT` / the terminal (`inferDecidedBy`), and prints output to `io.out` /
 * `io.err`. `planCommandLegacy(argv, options)` keeps the R-525 programmatic shape (`{code, lines, stderr}`) with the
 * legacy host/person default for decisions.
 *
 * Exit status: 0 done, 1 the plan refuses / is out of date / draft or candidate failure, 2 wrong arguments or not a
 * project, 4 not used here (gates map over-budget themselves).
 */
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import {
  PLAN_HELP, PlanError, answerQuestion, coverageOk, decidePlan, formatPlan, locateProject, planCoverage, planView,
  readPlan, writePlan,
} from './plan.mjs';
import { draftPlan, candidatesForSlot } from './plan-ref.mjs';
import { inferDecidedBy } from './auto-edit/autonomy.mjs';
import { AutoEditError, ENVELOPE_SCHEMA, errorEnvelope, findProjectRoot } from './auto-edit/core.mjs';

/** All flags any plan subcommand accepts; each subcommand is checked against its own list below. */
const OPTIONS = {
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  note: { type: 'string' },
  reason: { type: 'string' },
  revise: { type: 'boolean' },
  multi: { type: 'string' },
  coverage: { type: 'boolean' },
  'from-ref': { type: 'string' },
  range: { type: 'string' },
  goal: { type: 'string' },
  duration: { type: 'string' },
  keep: { type: 'string' },
  'no-probe': { type: 'boolean' },
  'shots-from': { type: 'string' },
  write: { type: 'boolean' },
  replace: { type: 'boolean' },
  'expected-revision': { type: 'string' },
  limit: { type: 'string' },
};

/** Flags allowed per subcommand. */
const ALLOWED = {
  show: ['json'],
  check: ['json', 'coverage'],
  answer: ['json', 'multi'],
  approve: ['json', 'note'],
  reject: ['json', 'note', 'reason', 'revise'],
  draft: ['json', 'from-ref', 'range', 'goal', 'duration', 'keep', 'no-probe', 'shots-from', 'write', 'replace', 'expected-revision'],
  candidates: ['json', 'limit'],
};

/** @typedef {{ code: number, lines: string[], stderr?: string[], json?: boolean }} CommandResult */

/** The error code for a thrown value. */
function codeOf(error) {
  if (error instanceof PlanError) return error.code;
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') return error.code;
  return 'command-failed';
}

/** The exit status of a thrown value in one subcommand. */
function exitCodeOf(sub, coverage, error) {
  const code = codeOf(error);
  const known = error instanceof PlanError || (error && typeof error === 'object' && 'exitCode' in error);
  if (sub === 'show' || sub === 'answer' || sub === 'approve' || sub === 'reject') return code === 'usage' ? 2 : 1;
  if (sub === 'check' && !coverage) return code === 'usage' ? 2 : 1;
  /* new commands: spec says missing/invalid plan, bad arguments and unknown project are exit 2 */
  if (code === 'usage' || code === 'bad-request' || code === 'not-a-project') return 2;
  if (sub === 'draft' && (code === 'reference-missing' || code === 'reference-duration' || code === 'keep-required')) return 2;
  if (sub === 'check' && (code === 'no-plan' || code === 'plan-invalid')) return 2;
  if (sub === 'candidates' && (code === 'no-plan' || code === 'plan-invalid' || code === 'no-slot')) return 2;
  if (known) return typeof /** @type {any} */ (error).exitCode === 'number' && !(error instanceof PlanError) ? /** @type {any} */ (error).exitCode : 1;
  return 1;
}

/** Who is answering or deciding: inferred from the caller for the CLI, legacy host/person for `planCommandLegacy`. */
function actorOptions(io, env) {
  if (io.legacyHost) return {};
  const inferred = inferDecidedBy({ env, tty: io.tty, stdinTTY: io.stdinTTY, stdoutTTY: io.stdoutTTY });
  return { via: inferred.via, decidedBy: inferred.decidedBy };
}

/** Human lines for `plan check --coverage`. */
function coverageLines(coverage, ok) {
  const s = coverage.slots;
  const d = coverage.duration;
  return [
    `coverage: ${ok ? 'ok' : 'short'} — slots ${s.filled}/${s.total} filled, ${s.skipped} skipped, ${s.empty} empty`,
    `duration: planned ${d.planned}s of ${d.target}s (delta ${d.delta >= 0 ? '+' : ''}${d.delta}s)`,
  ];
}

/** Human lines for `plan candidates`. */
function candidateLines(result) {
  const need = `need ${result.need.duration}s${result.need.motion ? ` ${result.need.motion}` : ''}`;
  const lines = [`slot ${result.slot}: ${need} — ${result.candidates.length} candidate${result.candidates.length === 1 ? '' : 's'}`];
  for (const c of result.candidates) {
    const p = c.parts;
    lines.push(`  ${Number(c.score).toFixed(4)}  ${c.source} [${c.range[0]}:${c.range[1]}]  fit ${p.durationFit} confirmed ${p.confirmedRange} motion ${p.motion} unused ${p.unused}`);
  }
  lines.push(`excluded: ${result.excluded.reference} reference/example, ${result.excluded.used} used, ${result.excluded.tooShort} too short`);
  return lines;
}

/**
 * Run one `openfilm plan` invocation without printing. `io` carries `cwd`, `env`, the tty facts, `legacyHost`, and
 * optional probe/host injection for draft and candidates.
 * @param {string[]} argv
 * @param {{ run?: string, cwd?: string, env?: Record<string, string | undefined>, legacyHost?: boolean,
 *   tty?: boolean, stdinTTY?: boolean, stdoutTTY?: boolean, host?: any,
 *   makeHost?: (input: { project: string }) => Promise<any>, probe?: (cap: string, info: any) => Promise<any>,
 *   now?: string | number | Date | (() => string | number | Date) }} [io]
 * @returns {Promise<CommandResult>}
 */
export async function runPlan(argv = [], io = {}) {
  const run = io.run ?? 'openfilm';
  const cwd = resolve(io.cwd ?? process.cwd());
  const env = io.env ?? process.env;
  const named = (text) => text.replace(/^( {2})?openfilm(?= )/gm, `$1${run}`);
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') return { code: 0, lines: [named(PLAN_HELP)] };

  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: OPTIONS });
  } catch (e) {
    return { code: 2, lines: [], stderr: [`${run} plan: ${e instanceof Error ? e.message.replace(/\. To specify a positional argument.*$/s, '') : String(e)}`] };
  }
  const { values: o, positionals } = parsed;
  const [sub, ...rest] = positionals;
  if (o.help || !sub) return { code: 0, lines: [named(PLAN_HELP)] };
  if (!ALLOWED[sub]) return { code: 2, lines: [], stderr: [`${run} plan: no such command "${sub}"`, named(PLAN_HELP)] };
  const json = o.json === true;
  const allowed = ALLOWED[sub];
  const used = Object.keys(o);
  const badFlag = used.find((key) => key !== 'help' && !allowed.includes(key));
  if (badFlag) return { code: 2, lines: [], stderr: [`${run} plan ${sub}: unknown option --${badFlag}`] };

  /** The project around a folder positional, or a usage error. */
  const project = (target) => locateProject(target ?? '.', cwd);
  /** The project around `io.cwd` for the new commands (SPEC-026 §5.2). */
  const root = () => {
    try { return findProjectRoot(cwd); } catch (e) { throw new PlanError('usage', e instanceof Error ? e.message : String(e)); }
  };

  try {
    if (sub === 'show') {
      const view = await planView(project(rest[0]), { env });
      return { code: view.status === 'invalid' ? 1 : 0, lines: [json ? JSON.stringify({ ok: view.status !== 'invalid', ...view }, null, 2) : formatPlan(view).join('\n')] };
    }

    if (sub === 'check' && o.coverage) {
      const dir = project(rest[0]);
      const view = await planView(dir, { env });
      if (!view.plan) throw new PlanError('no-plan', 'there is no plan to check coverage for');
      if (view.status === 'invalid') throw new PlanError('plan-invalid', 'the plan has errors: fix it before checking coverage');
      const coverage = planCoverage(view.plan);
      const ok = coverageOk(coverage);
      return { code: ok ? 0 : 1, lines: json ? [JSON.stringify(coverage, null, 2)] : coverageLines(coverage, ok), ...(json ? { json: true } : {}) };
    }

    if (sub === 'check') {
      const view = await planView(project(rest[0]), { env });
      const bad = view.status === 'invalid' || view.status === 'expired';
      return { code: bad ? 1 : 0, lines: [json ? JSON.stringify({ ok: !bad, ...view }, null, 2) : formatPlan(view).join('\n')] };
    }

    if (sub === 'answer') {
      const [questionId, value, folder] = rest;
      const answerFrom = o.multi ?? value;
      if (!questionId || !answerFrom) return { code: 2, lines: [], stderr: [`${run} plan answer: answer <questionId> <value> [project]`] };
      const dir = project(folder);
      const view = await planView(dir, { env });
      if (view.status === 'invalid' || view.status === 'absent') throw new PlanError('plan-invalid', formatPlan(view).join('\n'));
      const answer = o.multi !== undefined ? o.multi.split(',').map((part) => part.trim()).filter(Boolean) : value;
      const next = await answerQuestion(view.project, { questionId, answer, expectedRevision: view.revision, env, ...actorOptions(io, env) });
      return { code: 0, lines: [json ? JSON.stringify({ ok: true, ...next }, null, 2) : formatPlan(next).join('\n')] };
    }

    if (sub === 'approve' || sub === 'reject') {
      const action = sub === 'approve' ? 'approve' : o.revise ? 'revise' : 'reject';
      const note = sub === 'approve' ? o.note : o.reason ?? o.note;
      const dir = project(rest[0]);
      const view = await planView(dir, { env });
      if (view.status === 'absent') throw new PlanError('no-plan', 'no plan');
      const next = await decidePlan(view.project, { action, note, expectedRevision: view.revision, env, ...actorOptions(io, env) });
      return { code: 0, lines: [json ? JSON.stringify({ ok: true, ...next }, null, 2) : formatPlan(next).join('\n')] };
    }

    if (sub === 'draft') {
      if (rest.length) throw new PlanError('usage', `plan draft takes no project argument (unexpected "${rest[0]}"); run it inside the project`);
      const dir = root();
      const write = o.write === true;
      const replace = o.replace === true;
      const revRaw = o['expected-revision'];
      if (!write && (replace || revRaw !== undefined)) throw new PlanError('usage', '--replace and --expected-revision need --write');
      if (replace && (revRaw === undefined || !/^\d+$/.test(String(revRaw).trim()))) throw new PlanError('usage', '--replace needs --expected-revision <n>');
      if (revRaw !== undefined && !replace) throw new PlanError('usage', '--expected-revision needs --replace');
      let duration = null;
      if (o.duration !== undefined) {
        duration = Number(o.duration);
        if (!Number.isFinite(duration) || !(duration > 0)) throw new PlanError('usage', '--duration is a number of seconds, more than 0');
      }
      const draft = await draftPlan(dir, {
        fromRef: o['from-ref'] ?? null, range: o.range ?? null, goal: o.goal ?? '', duration,
        keep: o.keep ?? null, noProbe: o['no-probe'] === true, shotsFrom: o['shots-from'], cwd,
        host: io.host, makeHost: io.makeHost, probe: io.probe, now: io.now,
      });
      let written = draft;
      let view = null;
      if (write) {
        const current = readPlan(dir);
        const exists = current.plan !== null || current.error !== null || current.bytes !== null;
        if (exists && !replace) {
          const rev = current.plan && Number.isInteger(current.plan.revision) ? current.plan.revision : 0;
          throw new PlanError('plan-exists', `a plan already exists at revision ${rev}: pass --replace --expected-revision ${rev} to overwrite it`);
        }
        const expectedRevision = replace ? Number(String(revRaw).trim()) : 0;
        view = await writePlan(dir, draft, { expectedRevision, env });
        written = view.plan;
      }
      const payload = {
        ok: true, wrote: write,
        ...(view ? { status: view.status, revision: view.revision, planHash: view.planHash } : {}),
        plan: written,
        ...written,
      };
      return { code: 0, lines: [JSON.stringify(payload, null, 2)], json: true };
    }

    if (sub === 'candidates') {
      const slotId = rest[0];
      if (!slotId) throw new PlanError('usage', 'candidates <slotId> [--limit 5]');
      if (rest.length > 1) throw new PlanError('usage', `candidates takes one slot id (unexpected "${rest[1]}")`);
      const dir = root();
      let limit = 5;
      if (o.limit !== undefined) {
        limit = Number(o.limit);
        if (!Number.isInteger(limit) || limit < 1) throw new PlanError('usage', '--limit is a whole number, 1 or more');
      }
      const result = await candidatesForSlot(dir, slotId, { limit, env, host: io.host, makeHost: io.makeHost });
      return { code: 0, lines: json ? [JSON.stringify(result, null, 2)] : candidateLines(result), ...(json ? { json: true } : {}) };
    }

    return { code: 2, lines: [], stderr: [`${run} plan: no such command "${sub}"`, named(PLAN_HELP)] };
  } catch (e) {
    const coverage = sub === 'check' && o.coverage === true;
    const legacy = sub === 'show' || sub === 'answer' || sub === 'approve' || sub === 'reject' || (sub === 'check' && !coverage);
    const code = codeOf(e);
    const message = e instanceof Error ? e.message : String(e);
    const exitCode = exitCodeOf(sub, coverage, e);
    if (legacy) return { code: exitCode, lines: [], stderr: [`${run} plan ${sub}: ${message}`] };
    const shaped = new AutoEditError(code, message, { exitCode });
    if (json || sub === 'draft') {
      return { code: exitCode, lines: [JSON.stringify(errorEnvelope({ schema: ENVELOPE_SCHEMA, command: `plan ${sub}`, error: shaped }))], json: true };
    }
    return { code: exitCode, lines: [], stderr: [`${run} plan ${sub}: ${message}`] };
  }
}

/**
 * The CLI router handler for `openfilm plan <subcommand>` (SPEC-026 §5.2). Prints to `io.out`/`io.err`, infers the
 * caller for decisions, and returns the exit status (0, 1 or 2).
 * @param {string[]} argv
 * @param {{ cwd?: string, out?: (line: string) => void, err?: (line: string) => void,
 *   env?: Record<string, string | undefined>, tty?: boolean, stdinTTY?: boolean, stdoutTTY?: boolean,
 *   host?: any, makeHost?: (input: { project: string }) => Promise<any>, probe?: (cap: string, info: any) => Promise<any>,
 *   now?: any }} [io]
 * @returns {Promise<number>}
 */
export async function planCli(argv = [], io = {}) {
  const out = typeof io.out === 'function' ? io.out : (line) => console.log(line);
  const err = typeof io.err === 'function' ? io.err : (line) => console.error(line);
  const result = await runPlan(argv, { ...io, legacyHost: false, run: io.run ?? 'openfilm' });
  for (const line of result.lines ?? []) out(line);
  for (const line of result.stderr ?? []) err(line);
  return result.code;
}

/**
 * The R-525 programmatic `planCommand` shape: `{code, lines, stderr}` with the host/person default for decisions.
 * @param {string[]} argv
 * @param {{ run?: string, cwd?: string, env?: Record<string, string | undefined> }} [options]
 * @returns {Promise<CommandResult>}
 */
export async function planCommandLegacy(argv = [], options = {}) {
  const { run = 'openfilm', cwd = process.cwd(), env } = options;
  return runPlan(argv, { run, cwd, env, legacyHost: true });
}
