import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIONS, ERROR_ACTIONS, FAMILIES, allExamples, actionCommands, examplesOf, normalizeAction, normalizeActions,
  nextActionsFor, parseTargetOf, renderHelp, sideEffectsOf,
} from './command-registry.mjs';

test('every family declares family/summary/sideEffects/requires/subcommands with usage and examples', () => {
  for (const name of ['observe', 'context', 'task', 'edit', 'trial', 'plan', 'review', 'experience', 'auto-edit']) {
    const fam = FAMILIES[name];
    assert.ok(fam, `family ${name}`);
    assert.equal(fam.family, name);
    assert.ok(fam.summary.length > 10, `${name} summary`);
    assert.ok(fam.sideEffects, `${name} sideEffects`);
    assert.ok(fam.requires, `${name} requires`);
    assert.ok(Array.isArray(fam.subcommands) && fam.subcommands.length > 0, `${name} subcommands`);
    for (const s of fam.subcommands) {
      assert.ok(s.name && s.usage.startsWith(`openfilm ${name}`), `${name} ${s.name} usage: ${s.usage}`);
      assert.ok(s.summary, `${name} ${s.name} summary`);
      assert.ok(s.sideEffects && s.requires, `${name} ${s.name} declarations`);
      assert.ok(Array.isArray(s.examples) && s.examples.length > 0, `${name} ${s.name} examples`);
    }
  }
  assert.equal(sideEffectsOf('edit', 'apply'), 'host-write');
  assert.equal(sideEffectsOf('observe', 'snapshot'), 'readonly');
  assert.ok(examplesOf('edit', 'apply').some((e) => e.includes('--dry-run')));
});

test('registry examples use the family grammar and only flags declared in the usage line', () => {
  const TOP = new Set(['doctor', 'update']);
  const declared = (usage) => new Set([...usage.matchAll(/--([a-z][a-z0-9-]*)/g)].map((m) => m[1]));
  const COMMON = new Set(['json', 'base-hash', 'base-rev', 'op-id', 'task', 'task-id', 'candidate-id', 'confirm', 'note', 'dry-run']);
  for (const command of allExamples()) {
    const tokens = command.split(/\s+/);
    assert.equal(tokens[0], 'openfilm', command);
    const fam = FAMILIES[tokens[1]];
    assert.ok(fam, `example family: ${command}`);
    const subName = fam.subcommands.some((s) => s.name === tokens[2]) ? tokens[2] : (fam.subcommands.some((s) => s.name === tokens[1]) ? tokens[1] : null);
    assert.ok(subName, `example subcommand: ${command}`);
    const subs = fam.subcommands.filter((s) => s.name === subName);
    const allowed = new Set(subs.flatMap((s) => [...declared(s.usage)]));
    for (const tok of tokens.slice(2)) {
      if (!tok.startsWith('--')) continue;
      const flag = tok.slice(2);
      assert.ok(allowed.has(flag) || (fam.family === 'edit' || fam.family === 'trial') && COMMON.has(flag), `${command}: undeclared --${flag}`);
    }
    void TOP;
  }
});

test('every ACTIONS entry has a summary and a command or studio path; ERROR_ACTIONS only references ACTIONS', () => {
  for (const [id, action] of Object.entries(ACTIONS)) {
    assert.equal(action.id, id);
    assert.ok(typeof action.summary === 'string' && action.summary.length > 5, `summary for ${id}`);
    assert.ok(typeof action.command === 'string' || typeof action.studio === 'string', `command or studio for ${id}`);
    if (action.command) assert.ok(action.command.startsWith('openfilm '), `action command for ${id}: ${action.command}`);
  }
  for (const [code, ids] of Object.entries(ERROR_ACTIONS)) {
    assert.ok(Array.isArray(ids) && ids.length > 0, `actions for ${code}`);
    for (const id of ids) assert.ok(ACTIONS[id], `ERROR_ACTIONS.${code} -> ${id}`);
  }
  const expected = {
    'host-unavailable': ['start-studio', 'run-auto-edit-doctor', 'use-offline-candidate'],
    'base-stale': ['observe-project', 'refresh-candidate'],
    'plan-stale': ['observe-project', 'request-studio-approval'],
    'approval-ignored': ['request-studio-approval'],
    'baseline-required': ['bind-file-baseline'],
    'needs-confirm': ['confirm-with-token'],
    'authorization-required': ['request-studio-approval'],
    'undo-blocked': ['inspect-conflict', 'new-edit'],
    'cursor-stale': ['reopen-first-page'],
    'clip-unresolved': ['repair-source-path', 'reselect-media'],
    'renderer-unavailable': ['provide-renderer', 'inspect-structural-diff'],
    'needs-budget': ['reduce-fields-or-raise-budget'],
    'over-budget': ['wait-for-budget-reset', 'request-budget'],
  };
  for (const [code, ids] of Object.entries(expected)) assert.deepEqual(ERROR_ACTIONS[code], ids, code);
  assert.equal(ACTIONS['run-auto-edit-doctor'].command, 'openfilm auto-edit doctor --project <path> --json');
});

test('action commands are accepted by the registry grammar', () => {
  for (const command of actionCommands()) {
    const tokens = command.split(/\s+/);
    assert.equal(tokens[0], 'openfilm', command);
    const target = parseTargetOf(command);
    if (['doctor', 'update'].includes(tokens[1]) && tokens.length === 2) continue;
    if (tokens[1] === 'edit' && tokens[2] === '--help') continue;
    const fam = FAMILIES[target.family];
    assert.ok(fam, `family for ${command}`);
    assert.ok(target.sub, `subcommand for ${command}`);
    const declared = new Set(fam.subcommands.filter((s) => s.name === target.sub).flatMap((s) => [...s.usage.matchAll(/--([a-z][a-z0-9-]*)/g)].map((m) => m[1])));
    for (const tok of tokens) {
      if (!tok.startsWith('--')) continue;
      assert.ok(declared.has(tok.slice(2)), `${command}: undeclared --${tok.slice(2)}`);
    }
  }
});

test('renderHelp renders plan, trial and review from the registry without a self loop', () => {
  const plan = renderHelp('plan');
  assert.match(plan, /^openfilm plan show\|check\|answer\|approve\|reject\/?/m);
  assert.ok(plan.includes('plan-stale') || plan.includes('Check plan validity'));
  assert.ok(!plan.includes('openfilm plan --help\nSee'));
  assert.match(renderHelp('plan', { sub: 'check' }), /openfilm plan check/);
  const trial = renderHelp('trial');
  assert.match(trial, /openfilm trial list/);
  assert.match(trial, /--new-revision/);
  assert.match(trial, /--task <taskId>/);
  assert.match(renderHelp('review'), /^openfilm review/);
  assert.match(renderHelp('auto-edit'), /openfilm auto-edit doctor --project <path>/);
  assert.equal(renderHelp('nope'), '');
});

test('parseTargetOf and action normalization', () => {
  assert.deepEqual(parseTargetOf('openfilm edit apply ops.json --dry-run --json'), { family: 'edit', sub: 'apply', args: ['ops.json', '--dry-run', '--json'] });
  assert.deepEqual(parseTargetOf('openfilm plan show --json'), { family: 'plan', sub: 'show', args: ['--json'] });
  assert.deepEqual(parseTargetOf('openfilm auto-edit doctor --project p --json'), { family: 'auto-edit', sub: 'doctor', args: ['--project', 'p', '--json'] });
  assert.equal(normalizeAction('observe-project').id, 'observe-project');
  assert.equal(normalizeAction({ action: 'provide-renderer-or-open-in-studio', summary: 'custom' }).summary, 'custom');
  assert.equal(normalizeAction('not-registered').id, 'inspect-error');
  assert.deepEqual(normalizeActions(['start-studio', { id: 'start-studio' }, 'run-auto-edit-doctor']).map((a) => a.id), ['start-studio', 'run-auto-edit-doctor']);
  const acts = nextActionsFor('host-unavailable');
  assert.deepEqual(acts.map((a) => a.id), ['start-studio', 'run-auto-edit-doctor', 'use-offline-candidate']);
  assert.equal(acts[1].command, 'openfilm auto-edit doctor --project <path> --json');
  assert.ok(nextActionsFor('mystery').every((a) => a.summary.includes('mystery')));
});
