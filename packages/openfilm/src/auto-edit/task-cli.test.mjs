import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { filmHtml } from '../film-doc.mjs';
import { filmHashOf } from './core.mjs';
import { ACTIONS, renderHelp } from './command-registry.mjs';
import { taskCli } from './task-cli.mjs';

const FILM = filmHtml({ stage: { w: 320, h: 180 }, tracks: [] });
const TASK_INPUT = {
  schema: 'openfilm.task-input/1',
  originRef: 'turn-3',
  goal: 'Trim the opening',
  scope: { axis: 'timeline', range: [1, 4] },
  requirements: [{ id: 'voice', kind: 'preserve-audio', clip: 'a1', range: [1, 4] }],
  preferences: ['keep it warm'],
  deliverables: [{ kind: 'project' }],
};

async function project() {
  const root = await mkdtemp(join(tmpdir(), 'openfilm-task-cli-'));
  await writeFile(join(root, 'film.html'), FILM);
  await mkdir(join(root, 'work'), { recursive: true });
  await writeFile(join(root, 'input.json'), JSON.stringify(TASK_INPUT));
  return root;
}

function capture(cwd) {
  const out = [];
  const err = [];
  return {
    io: { cwd, out: (line) => out.push(line), err: (line) => err.push(line) },
    out, err,
  };
}

function parseEnvelope(out) {
  assert.equal(out.length, 1, `expected one output line, got ${out.length}: ${out.join(' | ')}`);
  return JSON.parse(out[0]);
}

test('task create --json emits one openfilm.task/1 envelope and writes the task from a nested cwd', async () => {
  const root = await project();
  try {
    const { io, out, err } = capture(join(root, 'work'));
    const code = await taskCli(['create', '--input', '../input.json', '--json'], io);
    assert.equal(code, 0);
    assert.deepEqual(err, []);
    const env = parseEnvelope(out);
    assert.equal(env.schema, 'openfilm.cli-result/2');
    assert.equal(env.command, 'task create');
    assert.equal(env.ok, true);
    assert.equal(env.status, 'ok');
    assert.deepEqual(Object.keys(env).sort(), ['command', 'data', 'nextActions', 'ok', 'schema', 'status', 'warnings']);
    assert.equal(env.data.familySchema, 'openfilm.task/1');
    assert.ok(env.nextActions.every((a) => a && ACTIONS[a.id]), 'nextActions are registered');
    assert.ok(env.nextActions.some((a) => a.id === 'observe-project'));
    assert.ok(env.nextActions.some((a) => a.id === 'propose-candidate'));
    assert.match(env.data.taskId, /^t[0-9a-f]{8}$/);
    assert.equal(env.data.taskRev, 1);
    assert.equal(env.data.task.goal, TASK_INPUT.goal);
    assert.equal(env.data.progress.phase, 'ready');
    assert.ok(existsSync(join(root, '.film', 'auto-edit', 'tasks', env.data.taskId, 'task.json')));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('--json is accepted anywhere and human mode prints one concise line', async () => {
  const root = await project();
  try {
    const { io, out } = capture(root);
    const code = await taskCli(['--json', 'create', '--input', 'input.json'], io);
    assert.equal(code, 0);
    assert.equal(parseEnvelope(out).command, 'task create');

    const human = capture(root);
    const humanCode = await taskCli(['create', '--input', 'input.json'], human.io);
    assert.equal(humanCode, 0);
    assert.equal(human.out.length, 1);
    assert.match(human.out[0], /^task t[0-9a-f]{8} created at rev 1 \(ready\)$/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('task status/amend/resume/cancel round-trip through envelopes and exit codes', async () => {
  const root = await project();
  try {
    const created = capture(root);
    assert.equal(await taskCli(['create', '--input', 'input.json', '--json'], created.io), 0);
    const taskId = parseEnvelope(created.out).data.taskId;

    // status
    const status = capture(root);
    assert.equal(await taskCli(['status', taskId, '--json'], status.io), 0);
    const statusEnv = parseEnvelope(status.out);
    assert.equal(statusEnv.command, 'task status');
    assert.equal(statusEnv.data.taskId, taskId);
    assert.equal(statusEnv.data.phase, 'ready');
    assert.deepEqual(statusEnv.data.nextActions, ['begin-work']);
    const humanStatus = capture(root);
    assert.equal(await taskCli(['status', taskId], humanStatus.io), 0);
    assert.match(humanStatus.out[0], new RegExp(`^task ${taskId} rev 1 phase ready\\nnext: begin-work$`));

    // amend with the right rev
    await writeFile(join(root, 'amend.json'), JSON.stringify({ goal: 'Trim the opening more', preferences: ['shorter'] }));
    const amended = capture(root);
    assert.equal(await taskCli(['amend', taskId, '--expected-rev', '1', '--input', 'amend.json', '--json'], amended.io), 0);
    const amendEnv = parseEnvelope(amended.out);
    assert.equal(amendEnv.command, 'task amend');
    assert.equal(amendEnv.data.taskRev, 2);
    assert.equal(amendEnv.data.task.goal, 'Trim the opening more');
    assert.deepEqual(amendEnv.data.task.preferences, ['shorter']);

    // stale amend: exit 3 with task-stale in the envelope
    const stale = capture(root);
    assert.equal(await taskCli(['amend', taskId, '--expected-rev', '1', '--input', 'amend.json', '--json'], stale.io), 3);
    const staleEnv = parseEnvelope(stale.out);
    assert.equal(staleEnv.ok, false);
    assert.equal(staleEnv.schema, 'openfilm.cli-result/2');
    assert.equal(staleEnv.status, 'error');
    assert.equal(staleEnv.command, 'task amend');
    assert.equal(staleEnv.error.code, 'task-stale');
    assert.equal(staleEnv.error.exitCode, 3);
    assert.equal(staleEnv.error.expected, 1);
    assert.equal(staleEnv.error.actual, 2);
    assert.ok(staleEnv.nextActions.length > 0 && staleEnv.nextActions.every((a) => a && ACTIONS[a.id]));

    // human stale output goes to err
    const staleHuman = capture(root);
    assert.equal(await taskCli(['amend', taskId, '--expected-rev', '1', '--input', 'amend.json'], staleHuman.io), 3);
    assert.match(staleHuman.err[0], /task-stale/);

    // resume
    const resumed = capture(root);
    assert.equal(await taskCli(['resume', taskId, '--json'], resumed.io), 0);
    const resumeEnv = parseEnvelope(resumed.out);
    assert.equal(resumeEnv.command, 'task resume');
    assert.equal(resumeEnv.data.phase, 'ready');
    assert.equal(resumeEnv.data.resumedPoint.lastConfirmedFilmHash, filmHashOf(FILM));

    // cancel with an in-flight intent is refused but still returns 0 with cancelled:false
    const opDir = join(root, '.film', 'auto-edit', 'operations', 'op-cli');
    await mkdir(opDir, { recursive: true });
    await writeFile(join(opDir, 'intent.json'), JSON.stringify({ opId: 'op-cli', taskId, baseHash: filmHashOf(FILM), afterHash: `sha256:${'d'.repeat(64)}` }));
    const refused = capture(root);
    assert.equal(await taskCli(['cancel', taskId, '--json'], refused.io), 0);
    const refusedEnv = parseEnvelope(refused.out);
    assert.equal(refusedEnv.data.cancelled, false);
    assert.equal(refusedEnv.data.reason, 'in-flight-commit');
    assert.equal(refusedEnv.data.pendingOperations[0].opId, 'op-cli');
    assert.ok(existsSync(join(opDir, 'intent.json')));

    // resolve the intent then cancel succeeds
    await writeFile(join(root, '.film', 'ops.jsonl'), JSON.stringify({ kind: 'commit', opId: 'op-cli' }) + '\n');
    const cancelled = capture(root);
    assert.equal(await taskCli(['cancel', taskId, '--json'], cancelled.io), 0);
    const cancelEnv = parseEnvelope(cancelled.out);
    assert.equal(cancelEnv.data.cancelled, true);
    assert.equal(cancelEnv.data.phase, 'cancelled');
    const cancelHuman = capture(root);
    assert.equal(await taskCli(['cancel', taskId], cancelHuman.io), 0);
    assert.match(cancelHuman.out[0], /^task t[0-9a-f]{8} cancelled$/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('argument and input errors map to exit 2 envelopes', async () => {
  const root = await project();
  try {
    const cases = [
      { argv: ['create', '--json'], code: 'invalid-arguments' },
      { argv: ['create', '--input', 'missing.json', '--json'], code: 'input-missing' },
      { argv: ['create', '--input', 'bad.json', '--json'], code: 'invalid-task-input' },
      { argv: ['create', '--input', 'bad-range.json', '--json'], code: 'invalid-task-input' },
      { argv: ['create', '--input', 'input.json', '--bogus', '1', '--json'], code: 'invalid-arguments' },
      { argv: ['status', '--json'], code: 'invalid-arguments' },
      { argv: ['status', 'tmissing', '--json'], code: 'task-missing' },
      { argv: ['amend', 'tmissing', '--input', 'input.json', '--json'], code: 'invalid-arguments' },
      { argv: ['amend', 'tmissing', '--expected-rev', 'zero', '--input', 'input.json', '--json'], code: 'invalid-arguments' },
      { argv: ['amend', 'tmissing', '--expected-rev', '1', '--json'], code: 'invalid-arguments' },
      { argv: ['amend', 'tmissing', '--expected-rev', '1', '--input', 'input.json', '--json'], code: 'task-missing' },
      { argv: ['resume', '--json'], code: 'invalid-arguments' },
      { argv: ['resume', 'tmissing', '--json'], code: 'task-missing' },
      { argv: ['cancel', 'tmissing', '--json'], code: 'task-missing' },
      { argv: ['frobnicate', '--json'], code: 'invalid-arguments' },
    ];
    await writeFile(join(root, 'bad.json'), '{ not json');
    await writeFile(join(root, 'bad-range.json'), JSON.stringify({ ...TASK_INPUT, scope: { axis: 'timeline', range: [9, 2] } }));
    for (const { argv, code: expected } of cases) {
      const c = capture(root);
      const code = await taskCli(argv, c.io);
      assert.equal(code, 2, `exit code for ${argv.join(' ')}`);
      const env = parseEnvelope(c.out);
      assert.equal(env.schema, 'openfilm.cli-result/2');
      assert.equal(env.ok, false);
      assert.equal(env.status, 'error');
      assert.equal(env.error.code, expected, `error code for ${argv.join(' ')}`);
      assert.equal(env.error.exitCode, code, `error.exitCode equals the process exit for ${argv.join(' ')}`);
      assert.ok(env.nextActions.length > 0 && env.nextActions.every((a) => a && ACTIONS[a.id]), `error nextActions registered for ${argv.join(' ')}`);
      assert.equal(c.err.length, 0);
    }
    // no task directory was created by any failing create
    assert.equal(existsSync(join(root, '.film', 'auto-edit', 'tasks')), false);

    // human errors go to err with the code
    const human = capture(root);
    assert.equal(await taskCli(['status', 'tmissing'], human.io), 2);
    assert.deepEqual(human.out, []);
    assert.match(human.err[0], /task-missing/);

    // help
    const help = capture(root);
    assert.equal(await taskCli(['--help'], help.io), 0);
    assert.equal(help.out[0], renderHelp('task'));
    const helpJson = capture(root);
    assert.equal(await taskCli(['--json', '--help'], helpJson.io), 0);
    const helpEnv = parseEnvelope(helpJson.out);
    assert.equal(helpEnv.schema, 'openfilm.cli-result/2');
    assert.equal(helpEnv.ok, true);
    assert.equal(helpEnv.data.usage, renderHelp('task'));
    assert.equal(helpEnv.data.familySchema, 'openfilm.task/1');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('task review / deliver delegate to ./review.mjs or report not-available', async () => {
  const root = await project();
  try {
    const reviewModule = new URL('./review.mjs', import.meta.url);
    if (!existsSync(reviewModule)) {
      for (const kind of ['review', 'deliver']) {
        const c = capture(root);
        const code = await taskCli([kind, '--json'], c.io);
        assert.equal(code, 1);
        const env = parseEnvelope(c.out);
        assert.equal(env.schema, 'openfilm.task/1');
        assert.equal(env.command, `task ${kind}`);
        assert.equal(env.ok, false);
        assert.equal(env.error.code, 'not-available');
      }
    } else {
      // The review module exists: delegation must at least return a numeric exit code (no crash / no 'not-available').
      const c = capture(root);
      const code = await taskCli(['review', '--json'], c.io);
      assert.equal(typeof code, 'number');
      if (c.out.length) {
        const env = JSON.parse(c.out[c.out.length - 1]);
        if (env && env.ok === false) assert.notEqual(env.error?.code, 'not-available');
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('T4 task bind-file CLI needs-confirm, binds, replays and reports stale and file-changed', async () => {
  const root = await project();
  try {
    await writeFile(join(root, 'notes.txt'), 'notes');
    const input = { ...TASK_INPUT, requirements: [{ id: 'notes', kind: 'preserve-file', path: 'notes.txt' }] };
    await writeFile(join(root, 'bind-input.json'), JSON.stringify(input));
    let c = capture(root);
    assert.equal(await taskCli(['create', '--input', 'bind-input.json', '--json'], c.io), 0);
    const taskId = JSON.parse(c.out[0]).data.taskId;
    c = capture(root);
    let code = await taskCli(['bind-file', '--task', taskId, '--requirement', 'notes', '--expected-rev', '1', '--json'], c.io);
    assert.equal(code, 4);
    let env = JSON.parse(c.out[0]);
    assert.equal(env.schema, 'openfilm.cli-result/2');
    assert.equal(env.data, null);
    assert.equal(env.ok, false);
    assert.equal(env.status, 'error');
    assert.equal(env.error.exitCode, code);
    assert.ok(env.nextActions.length > 0 && env.nextActions.every((a) => a && ACTIONS[a.id]));
    assert.equal(env.error.code, 'needs-confirm');
    assert.equal(env.error.details.confirm.required, true);
    assert.match(env.error.details.confirm.token, /^[0-9a-f]{12}$/);
    const token = env.error.details.confirm.token;
    assert.deepEqual(env.error.details.confirm.summary, {
      taskId, requirementId: 'notes', path: 'notes.txt',
      sha256: createHash('sha256').update('notes').digest('hex'), size: 5, expectedRev: 1,
    });
    c = capture(root);
    code = await taskCli(['bind-file', '--task', taskId, '--requirement', 'notes', '--expected-rev', '1', '--confirm', token, '--json'], c.io);
    assert.equal(code, 0);
    env = JSON.parse(c.out[0]);
    assert.equal(env.ok, true);
    assert.equal(env.data.familySchema, 'openfilm.task/1');
    assert.equal(env.data.replayed, false);
    assert.equal(env.data.taskRev, 2);
    assert.equal(env.data.seq, 1);
    c = capture(root);
    code = await taskCli(['bind-file', '--task', taskId, '--requirement', 'notes', '--expected-rev', '1', '--confirm', token, '--json'], c.io);
    assert.equal(code, 0);
    env = JSON.parse(c.out[0]);
    assert.equal(env.data.replayed, true);
    assert.equal(env.data.taskRev, 2);
    c = capture(root);
    code = await taskCli(['bind-file', '--task', taskId, '--requirement', 'notes', '--expected-rev', '2', '--sha256', 'b'.repeat(64), '--json'], c.io);
    assert.equal(code, 4);
    env = JSON.parse(c.out[0]);
    assert.equal(env.error.code, 'file-changed');
    c = capture(root);
    code = await taskCli(['bind-file', '--task', taskId, '--requirement', 'notes', '--expected-rev', '1', '--json'], c.io);
    assert.equal(code, 3);
    env = JSON.parse(c.out[0]);
    assert.equal(env.error.code, 'task-stale');
    c = capture(root);
    assert.equal(await taskCli(['--help'], c.io), 0);
    assert.match(c.out[0], /bind-file/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
