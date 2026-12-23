import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filmHtml, readFilmFile } from '../film-doc.mjs';
import { filmHashOf, filmRevOf } from './core.mjs';
import { readOpsLedger } from './commit.mjs';
import { ACTIONS, renderHelp } from './command-registry.mjs';
import { editCli, EDIT_CLI_SCHEMA } from './edit-cli.mjs';
import { confirmToken } from '../auto-edit/edits.mjs';
import { createTask, TASK_INPUT_SCHEMA } from './tasks.mjs';

const sampleValue = {
  stage: { w: 1920, h: 1080 },
  tracks: [
    { clips: [
      { id: 'face', src: 'assets/talk.mp4', time: [2, 10.73], volume: 0 },
      { id: 'door', src: 'assets/door.mp4', at: 8.73, time: [12, 15.27], volume: 0 },
    ] },
    { clips: [{ id: 'a2', src: 'assets/talk.mp4', sound: true, time: [2, 14] }] },
    { clips: [], captions: { src: 'captions/zh.vtt' } },
  ],
};
const BASE_HTML = filmHtml(sampleValue, '');
const BASE_HASH = filmHashOf(BASE_HTML);

async function project() {
  const root = await mkdtemp(join(tmpdir(), 'openfilm-edit-cli-'));
  await mkdir(join(root, 'assets'), { recursive: true });
  await mkdir(join(root, 'captions'), { recursive: true });
  await mkdir(join(root, '.film'), { recursive: true });
  await writeFile(join(root, 'film.html'), BASE_HTML);
  await writeFile(join(root, 'assets', 'talk.mp4'), 'talk');
  await writeFile(join(root, 'assets', 'door.mp4'), 'door');
  await writeFile(join(root, 'captions', 'zh.vtt'), 'WEBVTT\n');
  return root;
}

const HOST = async (req) => ({ allowed: true, mode: req.mode, actor: req.actor, reasons: ['host-allowed'] });

/** Keep offline tests off the real ~/.openfilm and off any Studio listening on 4747. */
const OFFLINE_FETCH = async () => {
  const error = new Error('test offline: connect ECONNREFUSED 127.0.0.1:4747');
  error.code = 'ECONNREFUSED';
  throw error;
};
function isolatedIo(root, io) {
  const env = { OPENFILM_HOME: join(root, '.test-openfilm-home'), ...(io.env ?? {}) };
  return { fetchImpl: OFFLINE_FETCH, ...io, env };
}

/** Run editCli with --json and parse the envelope from the last stdout line. */
async function run(root, argv, io = {}) {
  const out = [];
  const err = [];
  const code = await editCli([...argv, '--json'], {
    cwd: root, out: (l) => out.push(l), err: (l) => err.push(l), ...isolatedIo(root, io),
  });
  let env = null;
  if (out.length) { try { env = JSON.parse(out[out.length - 1]); } catch { env = null; } }
  return { code, env, out, err };
}

async function runText(root, argv, io = {}) {
  const out = [];
  const err = [];
  const code = await editCli(argv, {
    cwd: root, out: (l) => out.push(l), err: (l) => err.push(l), ...isolatedIo(root, io),
  });
  return { code, out, err };
}

async function filmOf(root) {
  const text = await readFile(join(root, 'film.html'), 'utf8');
  return { text, value: readFilmFile(text).value, hash: filmHashOf(text), rev: filmRevOf(filmHashOf(text)) };
}

async function ledgerOf(root) {
  return (await readOpsLedger(root)).events ?? [];
}

/** Run a writing command, first taking its confirm token from a dry run when it is destructive. */
async function writeOk(root, argv, host, extra = []) {
  const dry = await run(root, [...argv, '--dry-run']);
  assert.equal(dry.code, 0, `dry-run of ${argv.join(' ')} failed: ${JSON.stringify(dry.env?.error)}`);
  const token = dry.env.data?.confirm?.token ?? null;
  const res = await run(root, [...argv, ...(token ? ['--confirm', token] : []), ...extra], host);
  assert.equal(res.code, 0, `${argv.join(' ')} failed: ${JSON.stringify(res.env?.error)}`);
  return res;
}

async function writePlan(root, preserve, { approved = true } = {}) {
  const plan = {
    schema: 'openfilm.plan/0', revision: 1, status: approved ? 'approved' : 'draft',
    createdAt: '2026-12-17T00:00:00.000Z', updatedAt: '2026-12-17T00:00:00.000Z',
    goal: 'Keep the voice', baseRev: BASE_HASH, preserve,
    decisions: approved ? [{ questionId: null, answer: 'approve', via: 'host', at: '2026-12-17T00:00:00.000Z', decidedBy: 'person' }] : [],
  };
  await writeFile(join(root, '.film', 'plan.json'), JSON.stringify(plan, null, 2));
}

const REMOVE_DOOR = [{ op: 'remove', clip: 'door' }];
const REMOVE_FACE = [{ op: 'remove', clip: 'face' }];
const MOVE_FACE = [{ op: 'move', clip: 'face', at: 1 }];
const MOVE_A2 = [{ op: 'move', clip: 'a2', at: 1 }];

test('edit help and usage errors: exit 2 for bad args/JSON/missing --base-hash, exit 1 for an unknown op', async () => {
  const root = await project();
  try {
    const help = await runText(root, []);
    assert.equal(help.code, 0);
    assert.equal(help.out[0], renderHelp('edit'));
    assert.match(help.out[0], /^openfilm edit <command>/);
    assert.equal((await runText(root, ['help'])).code, 0);
    assert.match((await runText(root, ['--help'])).out[0], /openfilm edit <command>/);
    const noSub = await run(root, ['bogus']);
    assert.equal(noSub.code, 2);
    assert.equal(noSub.env.schema, 'openfilm.cli-result/2');
    assert.equal(noSub.env.ok, false);
    assert.equal(noSub.env.status, 'error');
    assert.equal(noSub.env.data, null);
    assert.equal(noSub.env.error.code, 'usage');
    assert.equal(noSub.env.error.exitCode, 2);
    assert.equal(noSub.env.command, 'edit bogus');
    assert.ok(noSub.env.nextActions.length > 0 && noSub.env.nextActions.every((a) => a && ACTIONS[a.id]));
    const badFlag = await runText(root, ['move', 'face', '--at', '1', '--nope']);
    assert.equal(badFlag.code, 2);
    assert.match(badFlag.err[0], /usage: unknown option --nope/);
    const badJson = await run(root, ['apply', '-'], { stdin: '{not json' });
    assert.equal(badJson.code, 2);
    assert.equal(badJson.env.error.code, 'invalid-json');
    assert.equal(badJson.env.error.where, 'input');
    assert.equal(badJson.env.error.details.reason, 'syntax');
    const tmp = join(root, 'ops.json');
    await writeFile(tmp, JSON.stringify({ ops: MOVE_FACE }));
    const noBase = await run(root, ['apply', tmp], { authorize: HOST });
    assert.equal(noBase.code, 2);
    assert.equal(noBase.env.error.code, 'usage');
    assert.match(noBase.env.error.message, /--base-hash/);
    await writeFile(tmp, JSON.stringify({ baseHash: BASE_HASH, ops: [{ op: 'nope', clip: 'face' }] }));
    const unknownOp = await run(root, ['apply', tmp], { authorize: HOST });
    assert.equal(unknownOp.code, 1);
    assert.equal(unknownOp.env.error.code, 'op-invalid');
    assert.equal(unknownOp.env.ok, false);
    assert.equal((await filmOf(root)).hash, BASE_HASH);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('input grammar (SPEC-032 §5.1): bare ops array, invalid-input structure errors, and --task/--task-id conflict', async () => {
  const root = await project();
  try {
    /* bare [op,...] works for apply, diff and gate */
    for (const sub of ['apply', 'diff', 'gate']) {
      const res = await run(root, [sub, '-', ...(sub === 'apply' ? ['--dry-run'] : [])], { stdin: JSON.stringify(MOVE_FACE) });
      assert.equal(res.code, 0, `${sub} bare array: ${JSON.stringify(res.env?.error)}`);
      assert.equal(res.env.data.changed.some((c) => c.id === 'face'), true, sub);
    }
    /* {ops:[...]} keeps working */
    const wrapped = await run(root, ['apply', '-', '--dry-run'], { stdin: JSON.stringify({ ops: MOVE_FACE }) });
    assert.equal(wrapped.code, 0);
    assert.equal(wrapped.env.data.changed.some((c) => c.id === 'face'), true);

    /* syntax error vs structure error */
    const syntax = await run(root, ['apply', '-'], { stdin: '{"ops": [' });
    assert.equal(syntax.code, 2);
    assert.equal(syntax.env.error.code, 'invalid-json');
    assert.equal(syntax.env.error.where, 'input');
    assert.equal(syntax.env.error.details.reason, 'syntax');
    assert.equal(syntax.env.ok, false);
    for (const [sub, bad, actual] of [
      ['apply', '42', 'number'], ['apply', '{"ops":1}', 'object'], ['apply', '{"foo":1}', 'object'],
      ['diff', '42', 'number'], ['gate', '{"ops":1}', 'object'],
    ]) {
      const res = await run(root, [sub, '-'], { stdin: bad });
      assert.equal(res.code, 2, `${sub} ${bad}`);
      assert.equal(res.env.error.code, 'invalid-input', `${sub} ${bad}`);
      assert.equal(res.env.error.where, 'ops', `${sub} ${bad}`);
      assert.equal(res.env.error.details.expected, 'ops[] | {ops:[]}');
      assert.equal(res.env.error.details.actual, actual);
      assert.equal(res.env.error.details.where, 'ops');
      assert.equal(res.env.error.details.reason, 'invalid-structure');
    }
    /* empty ops are invalid-input too */
    const empty = await run(root, ['apply', '-'], { stdin: '[]' });
    assert.equal(empty.code, 2);
    assert.equal(empty.env.error.code, 'invalid-input');
    assert.equal(empty.env.error.details.reason, 'empty-ops');

    /* --task is canonical; --task-id is accepted as a deprecated alias; disagreement is exit 2 */
    const task = await createTask(root, {
      schema: TASK_INPUT_SCHEMA, originRef: 'turn-1', goal: 'Keep the voice', scope: { axis: 'project' },
      requirements: [], preferences: [], deliverables: [{ kind: 'project' }],
    }, { now: Date.UTC(2026, 11, 17, 8, 0, 0) });
    const dry = await run(root, ['apply', '-', '--dry-run', '--task', task.taskId], { stdin: JSON.stringify({ ops: MOVE_FACE }) });
    assert.equal(dry.code, 0);
    const alias = await run(root, ['apply', '-', '--dry-run', '--task-id', task.taskId], { stdin: JSON.stringify({ ops: MOVE_FACE }) });
    assert.equal(alias.code, 0);
    const same = await run(root, ['apply', '-', '--dry-run', '--task', task.taskId, '--task-id', task.taskId], { stdin: JSON.stringify({ ops: MOVE_FACE }) });
    assert.equal(same.code, 0);
    /* an explicit --task that names no task is fail-closed instead of silently dropping its requirements */
    const missing = await run(root, ['apply', '-', '--dry-run', '--task', 'task_missing'], { stdin: JSON.stringify({ ops: MOVE_FACE }) });
    assert.equal(missing.code, 2);
    assert.equal(missing.env.error.code, 'task-missing');
    const conflict = await run(root, ['apply', '-', '--dry-run', '--task', 'task_1', '--task-id', 'task_2'], { stdin: JSON.stringify({ ops: MOVE_FACE }) });
    assert.equal(conflict.code, 2);
    assert.equal(conflict.env.error.code, 'conflicting-options');
    assert.equal(conflict.env.error.where, 'task');
    assert.deepEqual(conflict.env.error.details.options, ['--task', '--task-id']);
    const flattened = await run(root, ['diff', '-', '--task', 'a', '--task-id', 'b'], { stdin: JSON.stringify({ ops: MOVE_FACE }) });
    assert.equal(flattened.code, 2);
    assert.equal(flattened.env.error.code, 'conflicting-options');
    /* input.taskId stays accepted from the JSON body */
    const jsonTask = await run(root, ['apply', '-', '--dry-run'], { stdin: JSON.stringify({ taskId: task.taskId, ops: MOVE_FACE }) });
    assert.equal(jsonTask.code, 0);
    assert.equal(jsonTask.env.data.checked.task, task.taskId);
    const jsonMissing = await run(root, ['apply', '-', '--dry-run'], { stdin: JSON.stringify({ taskId: 'task_missing', ops: MOVE_FACE }) });
    assert.equal(jsonMissing.code, 2);
    assert.equal(jsonMissing.env.error.code, 'task-missing');
    /* help marks --task canonical and --task-id deprecated */
    const help = await runText(root, ['--help']);
    assert.match(help.out[0], /--task-id is a deprecated alias of --task/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('apply --dry-run: diff classes, destructive list, deterministic confirm token, no write, no host needed', async () => {
  const root = await project();
  try {
    const input = { opId: 'op_dry_1', baseHash: BASE_HASH, ops: REMOVE_DOOR, note: 'drop the door' };
    const a = await run(root, ['apply', '-', '--base-hash', BASE_HASH, '--dry-run'], { stdin: JSON.stringify(input) });
    assert.equal(a.code, 0);
    assert.equal(a.env.ok, true);
    assert.equal(a.env.schema, 'openfilm.cli-result/2');
    assert.deepEqual(Object.keys(a.env).sort(), ['command', 'data', 'nextActions', 'ok', 'schema', 'status', 'warnings']);
    assert.equal(a.env.data.familySchema, EDIT_CLI_SCHEMA);
    assert.equal(a.env.data.dryRun, true);
    assert.equal(a.env.data.filmHash, BASE_HASH);
    assert.equal(a.env.data.filmRev, filmRevOf(BASE_HASH));
    assert.deepEqual(a.env.data.diff.removed.map((e) => e.id), ['door']);
    assert.equal(a.env.data.diff.kept.includes('face'), true);
    assert.equal(a.env.data.destructive[0].id, 'door');
    assert.equal(a.env.data.destructive[0].kind, 'removed');
    assert.equal(a.env.data.confirm.required, true);
    assert.equal(a.env.data.confirm.token.length, 12);
    assert.equal(a.env.data.confirm.token, confirmToken(BASE_HASH, REMOVE_DOOR));
    assert.deepEqual(a.env.warnings, ['no-plan']);
    assert.equal((await filmOf(root)).hash, BASE_HASH);
    assert.equal(existsSync(join(root, '.film', 'ops.jsonl')), false);
    const b = await run(root, ['apply', '-', '--dry-run'], { stdin: JSON.stringify(input) });
    assert.equal(b.env.data.confirm.token, a.env.data.confirm.token);
    const human = await runText(root, ['diff', '-'], { stdin: JSON.stringify({ ops: MOVE_FACE }) });
    assert.equal(human.code, 0);
    assert.match(human.out[0], /moved: face/);
    const gated = await run(root, ['gate', '-'], { stdin: JSON.stringify({ ops: REMOVE_DOOR, baseHash: `sha256:${'0'.repeat(64)}` }) });
    assert.equal(gated.code, 0);
    assert.equal(gated.env.data.base.stale, true);
    assert.equal(gated.env.data.base.match, false);
    assert.equal(gated.env.data.base.filmHash, BASE_HASH);
    assert.equal(gated.env.data.destructive.length, 1);
    assert.equal(gated.env.data.host.available, false);
    assert.equal(gated.env.data.preserve.status, 'absent');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('apply strict write: needs-confirm (4), confirm token, ledger audit fields, replay and opid-reused', async () => {
  const root = await project();
  try {
    const input = { opId: 'op_door_1', baseHash: BASE_HASH, ops: REMOVE_DOOR, note: 'cut door shot' };
    const tmp = join(root, 'ops.json');
    await writeFile(tmp, JSON.stringify(input));
    const offline = await run(root, ['apply', tmp, '--base-hash', BASE_HASH]);
    assert.equal(offline.code, 1);
    assert.equal(offline.env.error.code, 'host-unavailable');
    assert.equal((await filmOf(root)).hash, BASE_HASH);
    const token = confirmToken(BASE_HASH, REMOVE_DOOR);
    const unconfirmed = await run(root, ['apply', tmp, '--base-hash', BASE_HASH], { authorize: HOST });
    assert.equal(unconfirmed.code, 4);
    assert.equal(unconfirmed.env.error.code, 'needs-confirm');
    assert.equal(unconfirmed.env.error.details.confirm.token, token);
    assert.equal(unconfirmed.env.error.details.confirm.required, true);
    assert.equal(unconfirmed.env.error.details.confirm.token, token);
    assert.equal((await filmOf(root)).hash, BASE_HASH);
    assert.equal((await ledgerOf(root)).length, 0);
    const wrong = await run(root, ['apply', tmp, '--base-hash', BASE_HASH, '--confirm', '000000000000'], { authorize: HOST });
    assert.equal(wrong.code, 4);
    assert.equal(wrong.env.error.code, 'needs-confirm');
    const done = await run(root, ['apply', tmp, '--base-hash', BASE_HASH, '--confirm', token, '--note', 'cut door shot'], { authorize: HOST, env: { OPENFILM_AGENT: 'a1' } });
    assert.equal(done.code, 0);
    assert.equal(done.env.ok, true);
    assert.equal(done.env.data.replayed, false);
    assert.equal(done.env.data.rebased, false);
    assert.equal(done.env.data.cas, 'hash');
    assert.equal(done.env.data.opId, 'op_door_1');
    assert.equal(done.env.data.baseHash, BASE_HASH);
    assert.equal(done.env.data.baseRev, filmRevOf(BASE_HASH));
    const after = await filmOf(root);
    assert.equal(done.env.data.filmHash, after.hash);
    assert.equal(done.env.data.filmRev, after.rev);
    assert.equal(after.value.tracks[0].clips.some((c) => c.id === 'door'), false);
    assert.deepEqual(done.env.data.changed.map((c) => [c.id, c.kind]), [['door', 'removed']]);
    assert.equal(done.env.data.decision.mode, 'copilot');
    assert.equal(done.env.data.actor, 'agent:a1');
    const ledger = await ledgerOf(root);
    assert.equal(ledger.length, 1);
    const ev = ledger[0];
    assert.equal(ev.kind, 'commit');
    assert.equal(ev.opId, 'op_door_1');
    assert.equal(ev.baseHash, BASE_HASH);
    assert.equal(ev.filmHash, after.hash);
    assert.equal(ev.note, 'cut door shot');
    assert.equal(ev.actor, done.env.data.actor);
    assert.equal(ev.destructive.length, 1);
    assert.ok(ev.requestHash);
    assert.ok(ev.opsHash);
    assert.ok(ev.inverse);
    /* replay: same opId + same request -> replayed true, no second ledger line */
    const replay = await run(root, ['apply', tmp, '--base-hash', BASE_HASH], { authorize: HOST });
    assert.equal(replay.code, 0);
    assert.equal(replay.env.data.replayed, true);
    assert.equal(replay.env.data.filmHash, after.hash);
    assert.equal((await ledgerOf(root)).length, 1);
    /* same opId, different ops -> opid-reused exit 2 */
    await writeFile(tmp, JSON.stringify({ opId: 'op_door_1', baseHash: BASE_HASH, ops: MOVE_FACE }));
    const reused = await run(root, ['apply', tmp, '--base-hash', BASE_HASH], { authorize: HOST });
    assert.equal(reused.code, 2);
    assert.equal(reused.env.error.code, 'opid-reused');
    assert.equal((await filmOf(root)).hash, after.hash);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('base-stale (3), --rebase expect guards (guard-failed 3), track-layout refused, controlled candidates never rebase', async () => {
  const root = await project();
  try {
    const host = { authorize: HOST };
    const moved = await run(root, ['apply', '-', '--base-hash', BASE_HASH, '--op-id', 'op_move_1'], { stdin: JSON.stringify({ ops: MOVE_A2 }) , ...host });
    assert.equal(moved.code, 0);
    const current = await filmOf(root);
    assert.notEqual(current.hash, BASE_HASH);
    const stale = await run(root, ['apply', '-', '--base-hash', BASE_HASH, '--op-id', 'op_stale'], { stdin: JSON.stringify({ ops: MOVE_FACE }), ...host });
    assert.equal(stale.code, 3);
    assert.equal(stale.env.error.code, 'base-stale');
    assert.equal(stale.env.error.details.filmHash, current.hash);
    assert.equal(stale.env.error.details.filmRev, current.rev);
    assert.equal(stale.env.data, null);
    assert.equal((await filmOf(root)).hash, current.hash);
    /* rebase without a guard for the named clip */
    const noGuard = await run(root, ['apply', '-', '--base-hash', BASE_HASH, '--op-id', 'op_rb_0', '--rebase'], { stdin: JSON.stringify({ ops: MOVE_FACE }), ...host });
    assert.equal(noGuard.code, 3);
    assert.equal(noGuard.env.error.code, 'guard-failed');
    assert.equal(noGuard.env.error.details.failed[0].clipId, 'face');
    assert.equal(noGuard.env.error.details.failed[0].field, 'expect');
    /* rebase with a wrong guard */
    const wrongGuard = await run(root, ['apply', '-', '--base-hash', BASE_HASH, '--op-id', 'op_rb_1', '--rebase'], {
      stdin: JSON.stringify({ ops: MOVE_FACE, expect: { face: { src: 'assets/talk.mp4', at: 5 } } }), ...host,
    });
    assert.equal(wrongGuard.code, 3);
    assert.equal(wrongGuard.env.error.code, 'guard-failed');
    assert.deepEqual(wrongGuard.env.error.details.failed.map((f) => [f.clipId, f.field]), [['face', 'at']]);
    /* rebase with guards matching the current film */
    const ok = await run(root, ['apply', '-', '--base-hash', BASE_HASH, '--op-id', 'op_rb_2', '--rebase'], {
      stdin: JSON.stringify({ ops: MOVE_FACE, expect: { face: { src: 'assets/talk.mp4', at: 0, time: [2, 10.73], track: 0 } } }), ...host,
    });
    assert.equal(ok.code, 0);
    assert.equal(ok.env.data.rebased, true);
    assert.equal(ok.env.data.requestedBaseHash, BASE_HASH);
    assert.equal(ok.env.data.baseHash, current.hash);
    const rebased = await filmOf(root);
    assert.equal(rebased.value.tracks[0].clips.find((c) => c.id === 'face').at, 1);
    assert.equal(rebased.value.tracks[1].clips.find((c) => c.id === 'a2').at, 1);
    /* track-layout is only accepted strict */
    const layout = await run(root, ['apply', '-', '--base-hash', BASE_HASH, '--op-id', 'op_rb_layout', '--rebase'], {
      stdin: JSON.stringify({ ops: [{ op: 'track-layout', at: 0, from: [['face']], to: [['face']] }], expect: { face: { at: 1 } } }), ...host,
    });
    assert.equal(layout.code, 1);
    assert.equal(layout.env.error.code, 'op-invalid');
    /* controlled candidate (candidateId) never rebases */
    const cand = await run(root, ['apply', '-', '--base-hash', BASE_HASH, '--op-id', 'op_rb_cand', '--rebase', '--candidate-id', 'c_1'], {
      stdin: JSON.stringify({ ops: MOVE_FACE, expect: { face: { at: 1 } } }), ...host,
    });
    assert.equal(cand.code, 1);
    assert.equal(cand.env.error.code, 'rebase-refused');
    assert.equal((await filmOf(root)).hash, rebased.hash);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('--base-rev only is rev-only CAS: forces copilot with warnings, wrong rev is base-stale, both must agree', async () => {
  const root = await project();
  try {
    await writeFile(join(root, '.film', 'settings.json'), JSON.stringify({ autonomy: { mode: 'autopilot', budget: { maxDestructiveOps: 3 } } }));
    const autopilotHost = { authorize: async (req) => ({ allowed: true, mode: 'autopilot', actor: req.actor }) };
    const tmp = join(root, 'ops.json');
    await writeFile(tmp, JSON.stringify({ ops: MOVE_FACE }));
    const ok = await run(root, ['apply', tmp, '--base-rev', filmRevOf(BASE_HASH), '--op-id', 'op_rev_1'], autopilotHost);
    assert.equal(ok.code, 0);
    assert.equal(ok.env.data.cas, 'rev-only');
    assert.equal(ok.env.data.rebased, false);
    assert.equal(ok.env.data.decision.mode, 'copilot');
    assert.ok(ok.env.warnings.includes('rev-only-cas'));
    assert.ok(ok.env.warnings.includes('autopilot-requires-base-hash'));
    const after = await filmOf(root);
    const stale = await run(root, ['apply', tmp, '--base-rev', filmRevOf(BASE_HASH), '--op-id', 'op_rev_2'], autopilotHost);
    assert.equal(stale.code, 3);
    assert.equal(stale.env.error.code, 'base-stale');
    assert.equal(stale.env.error.details.filmRev, after.rev);
    const mismatch = await run(root, ['apply', tmp, '--base-hash', BASE_HASH, '--base-rev', '0123456789abcdef', '--op-id', 'op_rev_3'], autopilotHost);
    assert.equal(mismatch.code, 2);
    assert.equal(mismatch.env.error.code, 'usage');
    /* destructuring confirm: rev-only + non-destructive went straight through without --confirm */
    assert.equal((await filmOf(root)).hash, after.hash);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('autopilot budget: destructive within budget writes and records decision, over budget is exit 4, host copilot downgrade needs confirm', async () => {
  const root = await project();
  try {
    await writeFile(join(root, '.film', 'settings.json'), JSON.stringify({ autonomy: { mode: 'autopilot', budget: { maxDestructiveOps: 1 } } }));
    const autopilotHost = { authorize: async (req) => ({ allowed: true, mode: 'autopilot', actor: req.actor, reasons: ['policy-autopilot'] }) };
    const t0 = Date.UTC(2026, 11, 17, 9, 0, 0);
    const first = await run(root, ['apply', '-', '--base-hash', BASE_HASH, '--op-id', 'op_auto_1'], { stdin: JSON.stringify({ ops: REMOVE_DOOR }), ...autopilotHost, now: t0 });
    assert.equal(first.code, 0);
    assert.equal(first.env.data.decision.mode, 'autopilot');
    assert.equal(first.env.data.decision.budget.maxDestructiveOps, 1);
    const after1 = await filmOf(root);
    const ledger = await ledgerOf(root);
    assert.equal(ledger[0].decision.mode, 'autopilot');
    assert.ok(Array.isArray(ledger[0].decision.reasons));
    /* second destructive commit the same day exceeds maxDestructiveOps 1 */
    const over = await run(root, ['apply', '-', '--base-hash', after1.hash, '--op-id', 'op_auto_2'], { stdin: JSON.stringify({ ops: REMOVE_FACE }), ...autopilotHost, now: t0 + 1000 });
    assert.equal(over.code, 4);
    assert.equal(over.env.error.code, 'over-budget');
    assert.equal(over.env.error.details.quota, 1);
    assert.equal(over.env.error.details.usage, 1);
    assert.equal((await filmOf(root)).hash, after1.hash);
    /* non-destructive edit still goes through under autopilot */
    const move = await run(root, ['apply', '-', '--base-hash', after1.hash, '--op-id', 'op_auto_3'], { stdin: JSON.stringify({ ops: MOVE_FACE }), ...autopilotHost, now: t0 + 2000 });
    assert.equal(move.code, 0);
    assert.equal(move.env.data.decision.mode, 'autopilot');
    /* settings say autopilot but the host grants only copilot: destructive needs a person */
    const copilotHost = { authorize: async (req) => ({ allowed: true, mode: 'copilot', actor: req.actor }) };
    const after2 = await filmOf(root);
    const need = await run(root, ['apply', '-', '--base-hash', after2.hash, '--op-id', 'op_auto_4'], { stdin: JSON.stringify({ ops: REMOVE_FACE }), ...copilotHost, now: t0 + 3000 });
    assert.equal(need.code, 4);
    assert.equal(need.env.error.code, 'needs-confirm');
    /* an explicit host denial is unauthorized exit 1; a host needs-confirm verdict keeps its token */
    const deny = { authorize: async () => ({ allowed: false, code: 'unauthorized', message: 'not allowed' }) };
    const denied = await run(root, ['apply', '-', '--base-hash', after2.hash, '--op-id', 'op_auto_5'], { stdin: JSON.stringify({ ops: MOVE_FACE }), ...deny });
    assert.equal(denied.code, 1);
    assert.equal(denied.env.error.code, 'unauthorized');
    const hostConfirm = { authorize: async (req) => ({ allowed: false, code: 'needs-confirm', confirm: { reason: 'person' } }) };
    const hc = await run(root, ['apply', '-', '--base-hash', after2.hash, '--op-id', 'op_auto_6'], { stdin: JSON.stringify({ ops: REMOVE_FACE }), ...hostConfirm });
    assert.equal(hc.code, 4);
    assert.equal(hc.env.error.code, 'needs-confirm');
    assert.equal(hc.env.error.details.confirm.token, confirmToken(after2.hash, REMOVE_FACE));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('preserve: approved plan preserve[] refuses removal and source-range shrink (exit 4), no plan warns', async () => {
  const root = await project();
  try {
    const host = { authorize: HOST };
    await writePlan(root, [{ clipId: 'a2', sourceRange: [8, 11], reason: 'voice' }]);
    const remove = await run(root, ['apply', '-', '--base-hash', BASE_HASH, '--op-id', 'op_p_1', '--dry-run'], { stdin: JSON.stringify({ ops: [{ op: 'remove', clip: 'a2' }] }) });
    assert.equal(remove.code, 0);
    assert.equal(remove.env.data.preserveHits[0].clipId, 'a2');
    assert.equal(remove.env.data.preserveHits[0].reason, 'removed');
    assert.deepEqual(remove.env.warnings, []);
    const blocked = await run(root, ['apply', '-', '--base-hash', BASE_HASH, '--op-id', 'op_p_1', '--confirm', confirmToken(BASE_HASH, [{ op: 'remove', clip: 'a2' }])], { stdin: JSON.stringify({ ops: [{ op: 'remove', clip: 'a2' }] }), ...host });
    assert.equal(blocked.code, 4);
    assert.equal(blocked.env.error.code, 'preserve-hit');
    assert.equal(blocked.env.error.details.hits[0].clipId, 'a2');
    assert.equal(blocked.env.error.details.preserveHits.length, 1);
    assert.equal((await filmOf(root)).hash, BASE_HASH);
    /* trim that shrinks the source coverage below [8, 11] */
    const trim = await run(root, ['apply', '-', '--base-hash', BASE_HASH, '--op-id', 'op_p_2'], { stdin: JSON.stringify({ ops: [{ op: 'props', edits: [{ clip: 'a2', prop: 'end', value: 10.5 }] }] }), ...host });
    assert.equal(trim.code, 4);
    assert.equal(trim.env.error.code, 'preserve-hit');
    assert.equal(trim.env.error.details.preserveHits[0].reason, 'source-range');
    /* unrelated edit passes and keeps preserve quiet */
    const ok = await run(root, ['apply', '-', '--base-hash', BASE_HASH, '--op-id', 'op_p_3'], { stdin: JSON.stringify({ ops: MOVE_FACE }), ...host });
    assert.equal(ok.code, 0);
    /* a draft plan is not enforced and warns plan-not-approved */
    await writePlan(root, [{ clipId: 'a2', sourceRange: [8, 11] }], { approved: false });
    const after = await filmOf(root);
    const draft = await run(root, ['apply', '-', '--base-hash', after.hash, '--op-id', 'op_p_4', '--dry-run'], { stdin: JSON.stringify({ ops: [{ op: 'remove', clip: 'a2' }] }) });
    assert.equal(draft.code, 0);
    assert.deepEqual(draft.env.warnings, ['plan-not-approved']);
    assert.equal(draft.env.data.preserveHits.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('locked tracks: locking is allowed, moving/naming clips on a locked track and unlocking are refused (exit 1)', async () => {
  const root = await project();
  try {
    const host = { authorize: HOST };
    const lock = await run(root, ['apply', '-', '--base-hash', BASE_HASH, '--op-id', 'op_lock_1'], { stdin: JSON.stringify({ ops: [{ op: 'track', track: 0, field: 'locked', value: true }] }), ...host });
    assert.equal(lock.code, 0);
    const afterLock = await filmOf(root);
    assert.equal(afterLock.value.tracks[0].locked, true);
    const moveText = await runText(root, ['move', 'face', '--at', '1'], host);
    assert.equal(moveText.code, 1);
    assert.match(moveText.err[0], /locked-track: Track 1 is locked/);
    const move = await run(root, ['move', 'face', '--at', '1', '--op-id', 'op_lock_2'], host);
    assert.equal(move.code, 1);
    assert.equal(move.env.error.code, 'locked-track');
    assert.match(move.env.error.message, /^Track 1 is locked/);
    assert.equal(move.env.error.details.track, 1);
    /* moving a clip from track 2 onto the locked track 1 is refused too */
    const onto = await run(root, ['move', 'a2', '--at', '0', '--track', '1', '--op-id', 'op_lock_3'], host);
    assert.equal(onto.code, 1);
    assert.equal(onto.env.error.code, 'locked-track');
    /* an agent may lock but not unlock */
    const unlock = await run(root, ['track', '1', '--lock', '--off', '--op-id', 'op_lock_4'], host);
    assert.equal(unlock.code, 1);
    assert.equal(unlock.env.error.code, 'locked-track');
    assert.equal((await filmOf(root)).hash, afterLock.hash);
    /* gate reports the violation without throwing */
    const gate = await run(root, ['gate', '-'], { stdin: JSON.stringify({ ops: MOVE_FACE }) });
    assert.equal(gate.code, 0);
    assert.equal(gate.env.data.locked.ok, false);
    assert.equal(gate.env.data.locked.violations[0].message, 'Track 1 is locked');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('subcommands translate to applyOps ops: move/ripple, trim, split, remove, speed, volume, track, stash/unstash, detach', async () => {
  const root = await project();
  try {
    const host = { authorize: HOST };
    /* move + human output; times at three decimals */
    const moved = await runText(root, ['move', 'door', '--at', '8.5'], host);
    assert.equal(moved.code, 0);
    assert.match(moved.out[0], /^moved door to 8.5 s  film\.html  rev /);
    let film = await filmOf(root);
    assert.equal(film.value.tracks[0].clips.find((c) => c.id === 'door').at, 8.5);
    /* ripple: moving face earlier pulls door along by the same delta */
    const ripple = await run(root, ['move', 'face', '--at', '0.5', '--ripple', '--op-id', 'op_rip'], host);
    assert.equal(ripple.code, 0);
    assert.equal(ripple.env.data.translated.length, 2);
    film = await filmOf(root);
    assert.equal(film.value.tracks[0].clips.find((c) => c.id === 'face').at, 0.5);
    assert.equal(film.value.tracks[0].clips.find((c) => c.id === 'door').at, 9);
    /* trim --start/--end (shortening is destructive: the token comes from a dry run) */
    const trimDry = await run(root, ['trim', 'face', '--start', '1.5', '--end', '9.25', '--dry-run']);
    assert.equal(trimDry.code, 0);
    assert.equal(trimDry.env.data.destructive[0].kind, 'shortened');
    assert.equal(trimDry.env.data.confirm.required, true);
    const trim = await run(root, ['trim', 'face', '--start', '1.5', '--end', '9.25', '--op-id', 'op_trim', '--confirm', trimDry.env.data.confirm.token], host);
    assert.equal(trim.code, 0);
    film = await filmOf(root);
    assert.deepEqual(film.value.tracks[0].clips.find((c) => c.id === 'face').time, [1.5, 9.25]);
    /* split at a timeline second: at/time/restTime computed from clip at/time/speed; rest id is minted */
    const split = await writeOk(root, ['split', 'face', '--at', '4', '--op-id', 'op_split'], host);
    assert.equal(split.env.data.translated[0].op, 'split');
    assert.equal(split.env.data.translated[0].at, 4);
    assert.equal(split.env.data.translated[0].time[1], split.env.data.translated[0].restTime[0]);
    film = await filmOf(root);
    const faceParts = film.value.tracks[0].clips.filter((c) => c.src === 'assets/talk.mp4' || (c.id ?? '').startsWith('face'));
    assert.equal(faceParts.length >= 2, true);
    const right = film.value.tracks[0].clips.find((c) => c.id !== 'face' && c.at === 4);
    assert.ok(right, 'right half starts at the split time on the timeline');
    assert.equal(right.time[0], split.env.data.translated[0].restTime[0]);
    /* split with explicit restId and outside the clip -> op-invalid */
    const badSplit = await run(root, ['split', 'door', '--at', '100', '--op-id', 'op_split_bad'], host);
    assert.equal(badSplit.code, 1);
    assert.equal(badSplit.env.error.code, 'op-invalid');
    /* speed 2 writes speed (shortens: destructive); speed 1 removes the field */
    const speed = await writeOk(root, ['speed', 'a2', '2', '--op-id', 'op_speed'], host);
    assert.equal(speed.env.data.destructive[0].kind, 'shortened');
    film = await filmOf(root);
    assert.equal(film.value.tracks[1].clips.find((c) => c.id === 'a2').speed, 2);
    const reset = await writeOk(root, ['speed', 'a2', '1', '--op-id', 'op_speed_1'], host);
    film = await filmOf(root);
    assert.equal('speed' in film.value.tracks[1].clips.find((c) => c.id === 'a2'), false);
    /* volume --db (gainDb is rounded to 3 decimals by applyOps) */
    const db = await writeOk(root, ['volume', 'a2', '--db', '-6', '--op-id', 'op_vol'], host);
    film = await filmOf(root);
    const a2 = film.value.tracks[1].clips.find((c) => c.id === 'a2');
    assert.ok(Math.abs(a2.volume - 10 ** (-6 / 20)) < 1e-3);
    assert.equal(a2.volume, 0.501);
    /* volume 0 counts as muted (destructive): needs confirm */
    const muted = await run(root, ['volume', 'a2', '0', '--op-id', 'op_mut'], host);
    assert.equal(muted.code, 4);
    assert.equal(muted.env.error.code, 'needs-confirm');
    assert.equal(muted.env.error.details.destructive[0].kind, 'muted');
    /* track --mute without --off (track muting marks the track, not the clips' fields: not destructive) */
    const mute = await writeOk(root, ['track', '2', '--mute', '--op-id', 'op_mute'], host);
    film = await filmOf(root);
    assert.equal(film.value.tracks[1].muted, true);
    /* stash moves the clip onto a hidden stash track (muted by the hidden track: destructive); unstash brings it back */
    const stash = await writeOk(root, ['stash', 'door', '--op-id', 'op_stash'], host);
    assert.equal(stash.env.data.destructive.some((d) => d.kind === 'muted'), true);
    film = await filmOf(root);
    const stashTrack = film.value.tracks.find((t) => t.attrs?.['data-stash'] === '1');
    assert.ok(stashTrack, 'stash track exists');
    assert.equal(stashTrack.hidden, true);
    assert.ok(stashTrack.clips.some((c) => c.id === 'door'));
    const unstash = await writeOk(root, ['unstash', 'door', '--op-id', 'op_unstash'], host);
    film = await filmOf(root);
    assert.ok(film.value.tracks[0].clips.some((c) => c.id === 'door'));
    assert.equal((film.value.tracks.find((t) => t.attrs?.['data-stash'] === '1')?.clips ?? []).some((c) => c.id === 'door'), false);
    /* a sound clip (sound:true already) has no picture to detach -> op-invalid */
    const detach = await run(root, ['detach', 'a2', '--op-id', 'op_detach'], host);
    assert.equal(detach.code, 1);
    assert.equal(detach.env.error.code, 'op-invalid');
    /* detach a picture inserts a sound clip of the same src and sets the picture's volume to 0 */
    const det = await writeOk(root, ['detach', 'face', '--op-id', 'op_detach2'], host);
    assert.equal(det.env.data.changed.some((c) => c.kind === 'added'), true);
    film = await filmOf(root);
    const faceNow = film.value.tracks[0].clips.find((c) => c.id === 'face');
    assert.equal(faceNow.volume, 0);
    const detached = film.value.tracks.flatMap((t) => t.clips).find((c) => c.sound === true && c.src === 'assets/talk.mp4' && c.id !== 'a2');
    assert.ok(detached, 'detached sound clip exists');
    /* missing clip -> clip-gone exit 3; bad args -> usage exit 2 */
    const gone = await run(root, ['move', 'nope', '--at', '1', '--op-id', 'op_gone'], host);
    assert.equal(gone.code, 3);
    assert.equal(gone.env.error.code, 'clip-gone');
    const badArgs = await run(root, ['trim', 'face', '--op-id', 'op_bad'], host);
    assert.equal(badArgs.code, 2);
    assert.equal(badArgs.env.error.code, 'usage');
    /* missing required flag */
    assert.equal((await run(root, ['move', 'face'], host)).code, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('log reads the ledger, filters by opId, reports human lines and op-not-found (2)', async () => {
  const root = await project();
  try {
    const host = { authorize: HOST };
    const empty = await runText(root, ['log']);
    assert.equal(empty.code, 0);
    assert.equal(empty.out[0], 'no operations recorded');
    await run(root, ['move', 'face', '--at', '1', '--op-id', 'op_log_1'], host);
    await run(root, ['move', 'face', '--at', '2', '--op-id', 'op_log_2'], host);
    const log = await run(root, ['log']);
    assert.equal(log.code, 0);
    assert.equal(log.env.data.count, 2);
    assert.deepEqual(log.env.data.events.map((e) => e.opId), ['op_log_1', 'op_log_2']);
    assert.equal(log.env.data.events[0].actor, 'agent:cli');
    const one = await run(root, ['log', 'op_log_2']);
    assert.equal(one.code, 0);
    assert.equal(one.env.data.events.length, 1);
    assert.equal(one.env.data.events[0].opId, 'op_log_2');
    const text = await runText(root, ['log']);
    assert.equal(text.code, 0);
    const logLines = text.out.join('\n').split('\n');
    assert.equal(logLines.length, 2);
    assert.match(logLines[0], /commit op_log_1 by agent:cli rev /);
    assert.match(logLines[1], /commit op_log_2/);
    const missing = await run(root, ['log', 'op_nope']);
    assert.equal(missing.code, 2);
    assert.equal(missing.env.error.code, 'op-not-found');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('undo: typed per-field inverse, new undo:<opId> ledger event, keeps later unrelated edits, blocks conflicts (4)', async () => {
  const root = await project();
  try {
    const host = { authorize: HOST };
    /* commit: move face, then trim door end; undo the trim after an unrelated move */
    const move1 = await run(root, ['apply', '-', '--base-hash', BASE_HASH, '--op-id', 'op_u_move'], { stdin: JSON.stringify({ ops: MOVE_FACE }), ...host });
    assert.equal(move1.code, 0);
    let film = await filmOf(root);
    const trimOps = [{ op: 'props', edits: [{ clip: 'door', prop: 'end', value: 14.5 }] }];
    const trim = await run(root, ['apply', '-', '--base-hash', film.hash, '--op-id', 'op_u_trim', '--confirm', confirmToken(film.hash, trimOps)], { stdin: JSON.stringify({ ops: trimOps }), ...host });
    assert.equal(trim.code, 0);
    film = await filmOf(root);
    /* unrelated later edit by a person: move a2 */
    const move2 = await run(root, ['apply', '-', '--base-hash', film.hash, '--op-id', 'op_u_move2'], { stdin: JSON.stringify({ ops: MOVE_A2 }), ...host });
    assert.equal(move2.code, 0);
    film = await filmOf(root);
    const undo = await run(root, ['undo', 'op_u_trim'], host);
    assert.equal(undo.code, 0);
    assert.equal(undo.env.data.opId, 'undo:op_u_trim');
    assert.equal(undo.env.data.kind, 'undo');
    assert.equal(undo.env.data.undoOf, 'op_u_trim');
    const afterUndo = await filmOf(root);
    const door = afterUndo.value.tracks[0].clips.find((c) => c.id === 'door');
    assert.deepEqual(door.time, [12, 15.27], 'trim restored');
    assert.equal(afterUndo.value.tracks[0].clips.find((c) => c.id === 'face').at, 1, 'earlier move kept');
    assert.equal(afterUndo.value.tracks[1].clips.find((c) => c.id === 'a2').at, 1, 'later unrelated edit kept');
    const ledger = await ledgerOf(root);
    const undoEvent = ledger.find((e) => e.opId === 'undo:op_u_trim');
    assert.equal(undoEvent.kind, 'undo');
    assert.equal(undoEvent.undoOf, 'op_u_trim');
    /* replaying the same undo is idempotent */
    const replay = await run(root, ['undo', 'op_u_trim'], host);
    assert.equal(replay.code, 0);
    assert.equal(replay.env.data.replayed, true);
    /* unknown target op -> op-not-found exit 2 */
    const missing = await run(root, ['undo', 'op_missing'], host);
    assert.equal(missing.code, 2);
    assert.equal(missing.env.error.code, 'op-not-found');
    /* conflict: trim door end 14.5, then someone removes door -> undo-blocked exit 4 */
    const trim2Ops = [{ op: 'props', edits: [{ clip: 'door', prop: 'end', value: 14.2 }] }];
    const trim2 = await run(root, ['apply', '-', '--base-hash', afterUndo.hash, '--op-id', 'op_u_trim2', '--confirm', confirmToken(afterUndo.hash, trim2Ops)], { stdin: JSON.stringify({ ops: trim2Ops }), ...host });
    assert.equal(trim2.code, 0);
    film = await filmOf(root);
    const removeDoor = await run(root, ['apply', '-', '--base-hash', film.hash, '--op-id', 'op_u_remove', '--confirm', confirmToken(film.hash, [{ op: 'remove', clip: 'door' }])], { stdin: JSON.stringify({ ops: [{ op: 'remove', clip: 'door' }] }), ...host });
    assert.equal(removeDoor.code, 0);
    const blocked = await run(root, ['undo', 'op_u_trim2'], host);
    assert.equal(blocked.code, 4);
    assert.equal(blocked.env.error.code, 'undo-blocked');
    assert.equal(blocked.env.error.details.irreversible, true);
    assert.equal(blocked.env.error.details.opId, 'op_u_trim2');
    assert.ok(Array.isArray(blocked.env.error.details.blocked) && blocked.env.error.details.blocked.length);
    /* undo an operation whose field was changed again -> undo-blocked */
    const beforeConflict = await filmOf(root);
    const move3 = await run(root, ['apply', '-', '--base-hash', beforeConflict.hash, '--op-id', 'op_u_move3'], { stdin: JSON.stringify({ ops: [{ op: 'move', clip: 'a2', at: 3 }] }), ...host });
    assert.equal(move3.code, 0);
    film = await filmOf(root);
    const move4 = await run(root, ['apply', '-', '--base-hash', film.hash, '--op-id', 'op_u_move4'], { stdin: JSON.stringify({ ops: [{ op: 'move', clip: 'a2', at: 4 }] }), ...host });
    assert.equal(move4.code, 0);
    const conflict = await run(root, ['undo', 'op_u_move3'], host);
    assert.equal(conflict.code, 4);
    assert.equal(conflict.env.error.code, 'undo-blocked');
    /* undo with an explicit --base-hash mismatch -> base-stale exit 3 */
    const mism = await run(root, ['undo', 'op_u_move4', '--base-hash', BASE_HASH], host);
    assert.equal(mism.code, 3);
    assert.equal(mism.env.error.code, 'base-stale');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('add through the shared transaction: host-unavailable offline, managed write with ledger, legacy messages, dry-run offline', async () => {
  const root = await project();
  try {
    await writeFile(join(root, 'assets', 'pic.png'), 'png-bytes');
    const host = { authorize: HOST };
    /* offline: no direct write, fail closed before probing */
    const offline = await run(root, ['add', 'assets/pic.png', '--op-id', 'op_add_off']);
    assert.equal(offline.code, 1);
    assert.equal(offline.env.error.code, 'host-unavailable');
    assert.equal((await filmOf(root)).hash, BASE_HASH);
    /* offline dry-run still works */
    const dry = await run(root, ['add', 'assets/pic.png', '--dry-run']);
    assert.equal(dry.code, 0);
    assert.equal(dry.env.data.dryRun, true);
    assert.equal(dry.env.data.added.length, 1);
    assert.equal((await filmOf(root)).hash, BASE_HASH);
    /* legacy messages survive, typed for the CLI */
    const bare = await run(root, ['add'], host);
    assert.equal(bare.code, 2);
    assert.equal(bare.env.error.code, 'usage');
    assert.match(bare.env.error.message, /^Name the files to add\./);
    const gone = await run(root, ['add', 'assets/gone.mp4'], host);
    assert.equal(gone.code, 1);
    assert.equal(gone.env.error.code, 'add-invalid');
    assert.match(gone.env.error.message, /gone\.mp4: there is no such file\./);
    const lockedTurn = await run(root, ['apply', '-', '--base-hash', BASE_HASH, '--op-id', 'op_lock_all'], { stdin: JSON.stringify({ ops: [{ op: 'track', track: 0, field: 'locked', value: true }] }), ...host });
    assert.equal(lockedTurn.code, 0);
    const lockedFilm = await filmOf(root);
    const locked = await run(root, ['add', 'assets/pic.png'], host);
    assert.equal(locked.code, 1);
    assert.equal(locked.env.error.code, 'locked-track');
    assert.match(locked.env.error.message, /^Track 1 is locked/);
    assert.equal((await filmOf(root)).hash, lockedFilm.hash);
    /* unlock via raw op on the ledger path is refused too, so start over from a clean project for the success path */
  } finally { await rm(root, { recursive: true, force: true }); }
  const root2 = await project();
  try {
    await writeFile(join(root2, 'assets', 'pic.png'), 'png-bytes');
    const host = { authorize: HOST };
    const human = await runText(root2, ['add', 'assets/pic.png'], host);
    assert.equal(human.code, 0);
    assert.match(human.out[0], /^film\.html#pic  assets\/pic\.png, 4 s from 12 s on track 1$/);
    const film = await filmOf(root2);
    const pic = film.value.tracks[0].clips.find((c) => c.id === 'pic');
    assert.ok(pic);
    assert.deepEqual(pic.time, [0, 4]);
    const ledger = await ledgerOf(root2);
    assert.equal(ledger.length, 1);
    assert.match(ledger[0].opId, /^op_\d{14}_[0-9a-f]{4}$/);
    assert.equal(ledger[0].kind, 'commit');
    const json = await run(root2, ['add', 'assets/pic.png', '--op-id', 'op_add_1'], host);
    assert.equal(json.code, 0);
    assert.equal(json.env.data.lines.length, 1);
    assert.equal(json.env.data.added[0].src, 'assets/pic.png');
    assert.equal(json.env.data.opId, 'op_add_1');
    assert.equal(json.env.data.filmHash, (await filmOf(root2)).hash);
  } finally { await rm(root2, { recursive: true, force: true }); }
});

test('edit look --json emits cli-result envelopes for help and usage failures', async () => {
  const root = await project();
  try {
    const io = { look: async () => { throw new Error('look must not run for help or bad flags'); } };
    const help = await run(root, ['look', '--help'], io);
    assert.equal(help.code, 0);
    assert.equal(help.env.schema, 'openfilm.cli-result/2');
    assert.equal(help.env.command, 'edit look');
    assert.equal(help.env.ok, true);
    assert.equal(help.env.data.familySchema, EDIT_CLI_SCHEMA);
    assert.match(help.env.data.usage, /openfilm look/);
    const bad = await run(root, ['look', 'face', '--count', '0'], io);
    assert.equal(bad.code, 2);
    assert.equal(bad.env.schema, 'openfilm.cli-result/2');
    assert.equal(bad.env.command, 'edit look');
    assert.equal(bad.env.ok, false);
    assert.equal(bad.env.error.code, 'usage');
    assert.match(bad.env.error.message, /--count is a whole number/);
    assert.equal(bad.env.error.exitCode, 2);
    const unknownFlag = await run(root, ['look', 'face', '--nope'], io);
    assert.equal(unknownFlag.code, 2);
    assert.equal(unknownFlag.env.error.code, 'usage');
    const failed = await run(root, ['look', 'face'], { look: async () => { throw new Error('boom'); } });
    assert.equal(failed.code, 1);
    assert.equal(failed.env.ok, false);
    assert.equal(failed.env.error.code, 'look-failed');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('edit look delegates: injected look gets parsed flags like bin, bad option ranges are usage 2', async () => {
  const root = await project();
  try {
    const calls = [];
    const io = { cwd: root, look: async (args, opts) => { calls.push({ args, opts }); return { ok: true, lines: ['→ out/sheet.png'], files: [] }; } };
    const out = [];
    const code = await editCli(['look', 'face', '--json', '--count', '4', '--full'], { ...io, out: (l) => out.push(l), err: () => {} });
    assert.equal(code, 0);
    assert.deepEqual(out, ['→ out/sheet.png']);
    assert.deepEqual(calls[0].args, ['face']);
    assert.equal(calls[0].opts.json, true);
    assert.equal(calls[0].opts.count, 4);
    assert.equal(calls[0].opts.full, true);
    const bad = await editCli(['look', 'face', '--count', '0'], { ...io, out: () => {}, err: () => {} });
    assert.equal(bad, 2);
    const failed = await editCli(['look', 'face'], { cwd: root, look: async () => ({ ok: false, lines: ['✗ bad film'] }), out: () => {}, err: () => {} });
    assert.equal(failed, 1);
    const notProject = await editCli(['look', 'face'], { cwd: '/definitely/not/a/project', look: async () => { throw new Error('is not in a project'); }, out: () => {}, err: () => {} });
    assert.equal(notProject, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('host-client routing: real writes send one complete request to Studio, dry-run stays local, gate reads report', async () => {
  const root = await project();
  try {
    const requests = [];
    let reports = 0;
    const hostMeta = { product: 'openfilm-studio', origin: 'http://127.0.0.1:4747', projectId: 'p1' };
    const client = {
      async request(route, body) {
        requests.push({ route, body });
        if (route === 'auto-edit/edit/apply') {
          return {
            ok: true, schema: 'openfilm.auto-edit/1', command: 'edit apply', status: 'ok',
            data: {
              ok: true, version: 1, opId: body.opId, kind: 'commit', filmHash: BASE_HASH, filmRev: filmRevOf(BASE_HASH),
              rev: filmRevOf(BASE_HASH), replayed: false, changed: 1, warnings: [], host: hostMeta,
            },
            host: hostMeta, warnings: [], nextActions: [],
          };
        }
        if (route === 'auto-edit/edit/undo') {
          return {
            ok: true, schema: 'openfilm.auto-edit/1', command: 'edit undo', status: 'ok',
            data: {
              ok: true, version: 1, opId: body.newOpId ?? `undo:${body.undoOf}`, kind: 'undo', undoOf: body.undoOf,
              filmHash: BASE_HASH, filmRev: filmRevOf(BASE_HASH), rev: filmRevOf(BASE_HASH), replayed: false,
              changed: 1, warnings: [], host: hostMeta,
            },
            host: hostMeta, warnings: [], nextActions: [],
          };
        }
        throw new Error(`unexpected route ${route}`);
      },
      async report() {
        reports += 1;
        return { available: false, identity: null, reason: 'no-host' };
      },
    };
    const host = { hostClient: client };
    const ops = JSON.stringify({ ops: MOVE_A2, expect: { clips: ['a2'] } });

    // apply: the full business request reaches Studio, and the CLI does not touch the local film or ledger.
    const applied = await run(root, [
      'apply', '-', '--base-hash', BASE_HASH, '--base-rev', BASE_HASH.slice(7, 23), '--op-id', 'op_host_1',
      '--rebase', '--confirm', 'tok_1', '--note', 'via host', '--task-id', 'task_1', '--candidate-id', 'cand_1',
    ], { stdin: ops, ...host });
    assert.equal(applied.code, 0, JSON.stringify(applied.env?.error));
    assert.equal(applied.env.data.opId, 'op_host_1');
    assert.equal(applied.env.data.host.product, 'openfilm-studio');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].route, 'auto-edit/edit/apply');
    assert.deepEqual(requests[0].body, {
      action: 'edit.apply', opId: 'op_host_1', ops: MOVE_A2, baseHash: BASE_HASH, baseRev: BASE_HASH.slice(7, 23),
      rebase: true, expect: { clips: ['a2'] }, confirm: 'tok_1', note: 'via host', taskId: 'task_1', candidateId: 'cand_1',
      dryRun: false,
    });
    assert.equal((await filmOf(root)).hash, BASE_HASH);
    assert.equal((await ledgerOf(root)).length, 0);

    // dry-run is pure local preview: zero host requests.
    const dry = await run(root, ['apply', '-', '--dry-run', '--op-id', 'op_dry'], { stdin: ops, ...host });
    assert.equal(dry.code, 0, JSON.stringify(dry.env?.error));
    assert.equal(dry.env.data.dryRun, true);
    assert.equal(dry.env.data.changed.length, 1);
    assert.equal(requests.length, 1);
    assert.equal((await filmOf(root)).hash, BASE_HASH);

    // subcommand wrapper: translated ops and the loaded base hash go to the same apply route.
    const moved = await run(root, ['move', 'a2', '--at', '1', '--op-id', 'op_host_move', '--note', 'mv'], host);
    assert.equal(moved.code, 0, JSON.stringify(moved.env?.error));
    assert.equal(requests.length, 2);
    assert.equal(requests[1].route, 'auto-edit/edit/apply');
    assert.deepEqual(requests[1].body, {
      action: 'edit.move', opId: 'op_host_move', ops: [{ op: 'move', clip: 'a2', at: 1 }], baseHash: BASE_HASH,
      note: 'mv', dryRun: false,
    });
    assert.deepEqual(moved.env.data.translated, [{ op: 'move', clip: 'a2', at: 1 }]);

    // managed add: planned add ops plus base hash go to Studio, never a local write.
    await writeFile(join(root, 'assets', 'pic.png'), 'png');
    const added = await run(root, ['add', 'assets/pic.png', '--op-id', 'op_host_add', '--note', 'add pic'], host);
    assert.equal(added.code, 0, JSON.stringify(added.env?.error));
    assert.equal(requests.length, 3);
    assert.equal(requests[2].route, 'auto-edit/edit/apply');
    assert.equal(requests[2].body.action, 'edit.add');
    assert.equal(requests[2].body.opId, 'op_host_add');
    assert.equal(requests[2].body.baseHash, BASE_HASH);
    assert.equal(requests[2].body.note, 'add pic');
    assert.ok(Array.isArray(requests[2].body.ops) && requests[2].body.ops.length > 0);
    assert.equal(added.env.data.added.length, 1);
    assert.equal((await filmOf(root)).hash, BASE_HASH);

    // undo: a factory hostClient is resolved once for the undo route.
    const undone = await run(root, [
      'undo', 'op_prev', '--op-id', 'undo_host', '--base-hash', BASE_HASH, '--confirm', 'tok_2', '--note', 'back',
      '--task-id', 'task_1', '--candidate-id', 'cand_1',
    ], { hostClient: async () => client });
    assert.equal(undone.code, 0, JSON.stringify(undone.env?.error));
    assert.equal(requests.length, 4);
    assert.equal(requests[3].route, 'auto-edit/edit/undo');
    assert.deepEqual(requests[3].body, {
      action: 'edit.undo', undoOf: 'op_prev', newOpId: 'undo_host', baseHash: BASE_HASH, confirm: 'tok_2', note: 'back',
      taskId: 'task_1', candidateId: 'cand_1',
    });
    assert.equal(undone.env.data.undoOf, 'op_prev');
    assert.equal(undone.env.data.opId, 'undo_host');
    assert.equal((await filmOf(root)).hash, BASE_HASH);

    // gate: read-only report through the host client, never request() and never a throw.
    const beforeGate = requests.length;
    const gate = await run(root, ['gate', '-'], { stdin: JSON.stringify({ ops: MOVE_A2 }), ...host });
    assert.equal(gate.code, 0, JSON.stringify(gate.env?.error));
    assert.equal(reports, 1);
    assert.equal(requests.length, beforeGate);
    assert.deepEqual(gate.env.data.host, { available: false, identity: null, reason: 'no-host' });
    assert.equal(gate.env.data.changed.length, 1);
    assert.equal((await filmOf(root)).hash, BASE_HASH);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('host-client routing: host errors and hints surface typed reasons without writes', async () => {
  const root = await project();
  try {
    let requested = 0;
    const denied = {
      async request() {
        requested += 1;
        const { AutoEditError } = await import('./core.mjs');
        throw new AutoEditError('host-unavailable', 'Studio is not reachable', {
          exitCode: 1, retryable: true, where: 'host',
          data: {
            code: 'host-unavailable', reason: 'no-host', nextActions: ['start-studio', 'run-auto-edit-doctor', 'use-offline-candidate'],
          },
        });
      },
      async report() {
        const { AutoEditError } = await import('./core.mjs');
        throw new AutoEditError('host-unavailable', 'Studio is not reachable', { data: { code: 'host-unavailable', reason: 'no-host' } });
      },
    };
    const failed = await runText(root, ['apply', '-', '--base-hash', BASE_HASH, '--op-id', 'op_off_1'], {
      stdin: JSON.stringify({ ops: MOVE_A2 }), hostClient: denied,
    });
    assert.equal(failed.code, 1);
    assert.ok(requested > 0);
    assert.ok(failed.err.some((line) => /host-unavailable/.test(line)));
    assert.ok(failed.err.some((line) => /start OpenFilm Studio/.test(line)));
    assert.ok(failed.err.some((line) => /next: start-studio, run-auto-edit-doctor, use-offline-candidate/.test(line)));
    assert.doesNotMatch(failed.err.join('\n'), /--json|hostClient/);
    assert.equal((await filmOf(root)).hash, BASE_HASH);

    // A failing read-only report degrades to available:false and still returns a gate report.
    const gate = await runText(root, ['gate', '-'], { stdin: JSON.stringify({ ops: MOVE_A2 }), hostClient: denied });
    assert.equal(gate.code, 0, gate.err.join('\n'));
    assert.match(gate.out.join('\n'), /gate: ok/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('not a project: exit 2 usage, no files written', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'openfilm-edit-noproj-'));
  try {
    const res = await run(tmp, ['move', 'face', '--at', '1']);
    assert.equal(res.code, 2);
    assert.equal(res.env.ok, false);
    assert.match(res.env.error.code, /not-a-project|usage/);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('T2 base validation: wrong base hash/rev is base-stale (exit 3) for dry-run and apply without writes', async () => {
  const root = await project();
  try {
    const otherHash = filmHashOf(BASE_HTML + '<!-- other -->');
    const otherRev = filmRevOf(otherHash);
    const ops = [{ op: 'props', edits: [{ clip: 'door', prop: 'at', value: 9.5 }] }];
    let hostCalls = 0;
    const host = { authorize: async (req) => { hostCalls += 1; return HOST(req); } };
    for (const mode of ['dry-run', 'apply']) {
      const argv = ['apply', '-', '--base-hash', otherHash, '--op-id', `op_bad_${mode}`, ...(mode === 'dry-run' ? ['--dry-run'] : [])];
      const res = await run(root, argv, { stdin: JSON.stringify(ops), ...host });
      assert.equal(res.code, 3, `${mode} exit`);
      assert.equal(res.env.error.code, 'base-stale');
      assert.equal(res.env.error.details.requestedBaseHash, otherHash);
      assert.equal(res.env.error.details.currentBaseHash, BASE_HASH);
      assert.equal(res.env.error.details.baseMatch, false);
      assert.equal(res.env.error.details.contentMatch, false);
      assert.equal((await filmOf(root)).hash, BASE_HASH);
      assert.equal((await ledgerOf(root)).length, 0);
      assert.equal(existsSync(join(root, '.film', 'ops')), false);
    }
    assert.equal(hostCalls, 0);
    const badRev = await run(root, ['apply', '-', '--base-rev', otherRev, '--op-id', 'op_bad_rev', '--dry-run'], { stdin: JSON.stringify(ops) });
    assert.equal(badRev.code, 3);
    assert.equal(badRev.env.error.code, 'base-stale');
    assert.equal(badRev.env.error.details.requestedBaseRev, otherRev);
    assert.equal(badRev.env.error.details.currentBaseHash, BASE_HASH);
    assert.equal(badRev.env.error.details.baseMatch, false);
    /* correct base dry-run preview carries the base fields and writes nothing */
    const ok = await run(root, ['apply', '-', '--base-hash', BASE_HASH, '--op-id', 'op_good_dry', '--dry-run'], { stdin: JSON.stringify(ops) });
    assert.equal(ok.code, 0);
    assert.equal(ok.env.data.requestedBaseHash, BASE_HASH);
    assert.equal(ok.env.data.currentBaseHash, BASE_HASH);
    assert.equal(ok.env.data.baseMatch, true);
    assert.equal(ok.env.data.contentMatch, true);
    assert.equal(ok.env.data.decision.mode, 'dry-run');
    assert.equal(ok.env.data.dryRun, true);
    assert.equal((await filmOf(root)).hash, BASE_HASH);
    assert.equal((await ledgerOf(root)).length, 0);
    assert.equal(existsSync(join(root, '.film', 'ops')), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('T2 dry-run reports locked-track violations without writing', async () => {
  const root = await project();
  try {
    const lock = await run(root, ['apply', '-', '--base-hash', BASE_HASH, '--op-id', 'op_lock_t2'], { stdin: JSON.stringify({ ops: [{ op: 'track', track: 0, field: 'locked', value: true }] }), authorize: HOST });
    assert.equal(lock.code, 0);
    const afterLock = await filmOf(root);
    const eventsBefore = (await ledgerOf(root)).length;
    const dry = await run(root, ['apply', '-', '--base-hash', afterLock.hash, '--op-id', 'op_lock_dry', '--dry-run'], { stdin: JSON.stringify({ ops: MOVE_FACE }) });
    assert.equal(dry.code, 0);
    assert.equal(dry.env.data.locked.ok, false);
    assert.equal(dry.env.data.locked.violations[0].message, 'Track 1 is locked');
    assert.equal(dry.env.data.lockedViolations[0].message, 'Track 1 is locked');
    assert.equal((await filmOf(root)).hash, afterLock.hash);
    assert.equal((await ledgerOf(root)).length, eventsBefore);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('T3 edit gate is a read-only report with unified task hits and checked details', async () => {
  const root = await project();
  try {
    const created = await createTask(root, {
      schema: TASK_INPUT_SCHEMA, originRef: 'turn-1', goal: 'Keep the voice', scope: { axis: 'timeline', range: [0, 12] },
      requirements: [{ id: 'voice', kind: 'preserve-audio', clip: 'a2', range: [2, 3] }],
      preferences: [], deliverables: [{ kind: 'project' }],
    }, { now: Date.UTC(2026, 11, 17, 8, 0, 0) });
    const gate = await run(root, ['gate', '-', '--task', created.taskId], { stdin: JSON.stringify({ ops: [{ op: 'props', edits: [{ clip: 'a2', prop: 'volume', value: 0.2 }] }] }) });
    assert.equal(gate.code, 0);
    assert.equal(gate.env.ok, true);
    assert.equal(gate.env.data.checked.task, created.taskId);
    assert.equal(gate.env.data.hits[0].source, 'task');
    assert.equal(gate.env.data.hits[0].requirementId, 'voice');
    assert.equal(gate.env.data.hits[0].property, 'volume');
    assert.equal(gate.env.data.hits[0].object.clipId, 'a2');
    assert.equal(gate.env.data.preserve.status, 'absent');
    assert.equal((await filmOf(root)).hash, BASE_HASH);
    assert.equal((await ledgerOf(root)).length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});
