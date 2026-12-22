// @ts-check
/**
 * Cross-family CLI contract checks (SPEC-032 §5.8, plan T14): every registry example and action command is accepted
 * by the family parser, `--help` is registry-rendered text, and `--json` on stdout is exactly one
 * `openfilm.cli-result/2` line with the fixed top-level keys and exit/error invariants.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTIONS, actionCommands, allExamples, renderHelp } from './command-registry.mjs';
import { parseObserveArgs } from './observe-cli.mjs';
import { parseContextArgs } from './context-cli.mjs';
import { parseTaskArgs } from './task-cli.mjs';
import { parseTaskDeliverArgs, parseTaskReviewArgs } from './review.mjs';
import { parseEditArgs } from './edit-cli.mjs';
import { parseTrialArgs } from './trial-cli.mjs';
import { parseExperienceArgs } from './experience-cli.mjs';
import { parseAutoEditDoctorArgs } from './doctor-cli.mjs';
import { parsePlanArgs } from '../plan-cli.mjs';
import { parseReviewArgs } from '../review-cli.mjs';

const FAMILY_NAMES = ['observe', 'context', 'task', 'edit', 'trial', 'plan', 'review', 'experience', 'auto-edit'];
const BIN = fileURLToPath(new URL('../../bin/openfilm.mjs', import.meta.url));
const RESULT_KEYS = ['command', 'data', 'nextActions', 'ok', 'schema', 'status', 'warnings'];
const ERROR_KEYS = ['command', 'data', 'error', 'nextActions', 'ok', 'schema', 'status', 'warnings'];

/** Route a registry command line to its family's parse-only helper. @param {string} command */
function parseCommand(command) {
  const tokens = command.trim().split(/\s+/);
  assert.equal(tokens[0], 'openfilm', command);
  const family = tokens[1];
  if (family === 'doctor' || family === 'update') return null;
  const raw = tokens.slice(2);
  if (family === 'task') {
    if (raw[0] === 'review') return parseTaskReviewArgs(raw.slice(1));
    if (raw[0] === 'deliver') return parseTaskDeliverArgs(raw.slice(1));
    return parseTaskArgs(raw);
  }
  switch (family) {
    case 'observe': return parseObserveArgs(raw);
    case 'context': return parseContextArgs(raw);
    case 'edit': return parseEditArgs(raw);
    case 'trial': return parseTrialArgs(raw);
    case 'plan': return parsePlanArgs(raw);
    case 'review': return parseReviewArgs(raw);
    case 'experience': return parseExperienceArgs(raw);
    case 'auto-edit': return parseAutoEditDoctorArgs(raw);
    default: return assert.fail(`no parser for family ${family} in: ${command}`);
  }
}

/** @param {string[]} args @param {string} cwd */
function runCli(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, OPENFILM_NO_UPDATE_CHECK: '1', OPENFILM_NO_BROWSER: '1' },
  });
}

test('every registry example and action command is accepted by its family parser', () => {
  const commands = [...new Set([...allExamples(), ...actionCommands()])];
  let parsed = 0;
  for (const command of commands) {
    if (/^openfilm (doctor|update)\b/.test(command)) continue;
    try {
      const result = parseCommand(command);
      assert.ok(result, command);
      parsed += 1;
    } catch (e) {
      assert.fail(`parser rejected registry command "${command}": ${/** @type {any} */ (e)?.code ?? ''} ${/** @type {any} */ (e)?.message ?? e}`);
    }
  }
  assert.ok(parsed >= 70, `expected most registry commands parsed, got ${parsed}`);
});

test('--task grammar appears in edit, trial, task review and task deliver help', () => {
  for (const text of [renderHelp('edit'), renderHelp('trial'), renderHelp('task', { sub: 'review' }), renderHelp('task', { sub: 'deliver' })]) {
    assert.ok(text.includes('--task'), text.slice(0, 80));
  }
});

test('spawned CLI: --help equals renderHelp and --json stdout is exactly one cli-result/2 line', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'openfilm-cli-contract-'));
  try {
    writeFileSync(join(tmp, 'film.html'), '<!doctype html><html><body></body></html>');
    for (const family of FAMILY_NAMES) {
      const r = runCli([family, '--help'], tmp);
      assert.equal(r.status, 0, `${family} --help exited ${r.status}: ${r.stderr}`);
      assert.equal(r.stdout, `${renderHelp(family)}\n`, `${family} --help must equal renderHelp(${family})`);
    }
    for (const [family, sub] of [['task', 'review'], ['task', 'deliver']]) {
      const r = runCli([family, sub, '--help'], tmp);
      assert.equal(r.status, 0, `${family} ${sub} --help exited ${r.status}: ${r.stderr}`);
      assert.equal(r.stdout, `${renderHelp(family, { sub })}\n`, `${family} ${sub} --help must equal renderHelp`);
    }

    const jsonCases = [
      ['observe', 'definitely-not-a-command', '--json'],
      ['context', 'definitely-not-a-command', '--json'],
      ['task', 'definitely-not-a-command', '--json'],
      ['edit', 'definitely-not-a-command', '--json'],
      ['trial', 'definitely-not-a-command', '--json'],
      ['plan', 'approve', '--json'],
      ['review', '--help', '--json'],
      ['experience', 'definitely-not-a-command', '--json'],
      ['auto-edit', 'definitely-not-a-command', '--json'],
    ];
    for (const args of jsonCases) {
      const label = args.join(' ');
      const r = runCli(args, tmp);
      assert.ok(r.stdout.endsWith('\n'), `${label}: stdout should end with a newline, got ${JSON.stringify(r.stdout)}`);
      assert.equal(r.stdout.split('\n').length, 2, `${label}: --json stdout must be exactly one JSON line plus its newline, got ${JSON.stringify(r.stdout)}`);
      const lines = r.stdout.trimEnd().split('\n');
      assert.equal(lines.length, 1, `${label}: --json stdout must be exactly one line, got ${lines.length}: ${r.stdout}`);
      assert.ok(!r.stdout.includes(' is out (this is an older one)'), `${label}: stdout looks like an update notice`);
      /** @type {any} */
      let env;
      try { env = JSON.parse(lines[0]); } catch { assert.fail(`${label}: stdout is not JSON: ${lines[0]}`); }
      assert.equal(env.schema, 'openfilm.cli-result/2', label);
      assert.equal(typeof env.command, 'string', label);
      assert.ok(env.command.length > 0 && !env.command.includes('  '), `${label}: command "${env.command}"`);
      assert.ok(['ok', 'partial', 'error'].includes(env.status), `${label}: status ${env.status}`);
      assert.equal(env.ok, env.status !== 'error', `${label}: ok/status invariant`);
      assert.ok(Array.isArray(env.warnings), `${label}: warnings`);
      assert.ok(Array.isArray(env.nextActions), `${label}: nextActions`);
      for (const action of env.nextActions) assert.ok(ACTIONS[action.id], `${label}: unregistered nextAction ${action.id}`);
      if (env.status === 'error') {
        assert.deepEqual(Object.keys(env).sort(), ERROR_KEYS, label);
        assert.ok(env.error && typeof env.error.code === 'string' && env.error.code.length > 0, label);
        assert.equal(env.error.exitCode, r.status, `${label}: error.exitCode must equal the process exit code`);
        assert.ok(env.nextActions.length > 0, `${label}: error nextActions must not be empty`);
      } else {
        assert.deepEqual(Object.keys(env).sort(), RESULT_KEYS, label);
        assert.ok(env.data && typeof env.data.familySchema === 'string', `${label}: data.familySchema`);
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('top-level USAGE mentions the auto-edit doctor, trial list and trial refresh grammar', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'openfilm-cli-usage-'));
  try {
    const r = runCli(['--help'], tmp);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes('openfilm auto-edit doctor --project <path> [--json]'), r.stdout);
    assert.ok(r.stdout.includes('trial list'), r.stdout);
    assert.ok(r.stdout.includes('refresh --new-revision'), r.stdout);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});


test('spawned CLI: successful observe snapshot --json is exactly one JSON line on stdout', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'openfilm-cli-stdout-'));
  try {
    writeFileSync(join(tmp, 'film.html'), '<!doctype html><html><body></body></html>');
    const r = runCli(['observe', 'snapshot', '--project', tmp, '--json'], tmp);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.split('\n').length, 2, `stdout must be one JSON line plus newline: ${JSON.stringify(r.stdout.slice(-40))}`);
    const env = JSON.parse(r.stdout);
    assert.equal(env.schema, 'openfilm.cli-result/2');
    assert.equal(env.status, 'ok');
    assert.equal(r.stderr, '');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
