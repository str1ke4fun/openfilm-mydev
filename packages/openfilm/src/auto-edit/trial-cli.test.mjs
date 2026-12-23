import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filmHtml, readFilmFile } from '../film-doc.mjs';
import { applyOps } from '../../studio/server/ops.mjs';
import { AutoEditError, filmHashOf, filmRevOf } from './core.mjs';
import { readOpsLedger } from './commit.mjs';
import { TASK_INPUT_SCHEMA, createTask } from './tasks.mjs';
import { TRIAL_SCHEMA } from './trials.mjs';
import { confirmToken } from './edits.mjs';
import { ACTIONS, renderHelp } from './command-registry.mjs';
import { trialCli, TRIAL_CLI_HELP } from './trial-cli.mjs';

const NOW = Date.UTC(2026, 11, 17, 9, 0, 0);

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
const OPS_A = [
  { op: 'props', edits: [
    { clip: 'face', prop: 'end', value: 10.4 },
    { clip: 'door', prop: 'at', value: 8.4 },
    { clip: 'door', prop: 'start', value: 11.67 },
  ] },
];
const OPS_B = [
  { op: 'props', edits: [
    { clip: 'face', prop: 'end', value: 10.6 },
    { clip: 'door', prop: 'at', value: 8.6 },
    { clip: 'door', prop: 'start', value: 11.87 },
  ] },
];
const MOVE_FACE = [{ op: 'props', edits: [{ clip: 'face', prop: 'at', value: 1 }] }];

const HOST = async (req) => ({ allowed: true, mode: req.mode, actor: req.actor, reasons: ['host-allowed'] });
const AUTO_HOST = async () => ({ allowed: true, mode: 'autopilot', actor: 'agent:auto' });

async function project() {
  const root = await mkdtemp(join(tmpdir(), 'openfilm-trial-cli-'));
  await mkdir(join(root, 'assets'), { recursive: true });
  await mkdir(join(root, 'captions'), { recursive: true });
  await mkdir(join(root, '.film'), { recursive: true });
  await writeFile(join(root, 'film.html'), BASE_HTML);
  await writeFile(join(root, 'assets', 'talk.mp4'), 'talk');
  await writeFile(join(root, 'assets', 'door.mp4'), 'door');
  await writeFile(join(root, 'captions', 'zh.vtt'), 'WEBVTT\n');
  return root;
}

async function makeTask(root, now = Date.UTC(2026, 11, 17, 8, 0, 0)) {
  const created = await createTask(root, {
    schema: TASK_INPUT_SCHEMA, originRef: 'turn-1', goal: 'Tighten the opening', scope: { axis: 'timeline', range: [0, 12] },
    requirements: [{ id: 'voice', kind: 'preserve-audio', clip: 'a2', range: [8, 11] }],
    preferences: [], deliverables: [{ kind: 'project' }],
  }, { now });
  return created.taskId;
}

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

/** Run trialCli with --json and parse the envelope from the last stdout line. */
async function run(root, argv, io = {}) {
  const out = [];
  const err = [];
  const code = await trialCli([...argv, '--json'], {
    cwd: root, out: (l) => out.push(l), err: (l) => err.push(l), now: NOW, ...isolatedIo(root, io),
  });
  let env = null;
  if (out.length) { try { env = JSON.parse(out[out.length - 1]); } catch { env = null; } }
  return { code, env, out, err };
}

async function runText(root, argv, io = {}) {
  const out = [];
  const err = [];
  const code = await trialCli(argv, {
    cwd: root, out: (l) => out.push(l), err: (l) => err.push(l), now: NOW, ...isolatedIo(root, io),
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

/** A project with a task and a trial `tr1` opened on the current film. */
async function setup({ settings = null } = {}) {
  const root = await project();
  const taskId = await makeTask(root);
  if (settings) await writeFile(join(root, '.film', 'settings.json'), JSON.stringify(settings));
  const created = await run(root, ['create', '--task', taskId, '--base-hash', BASE_HASH, '--trial-id', 'tr1']);
  assert.equal(created.code, 0, JSON.stringify(created.env?.error));
  return { root, taskId };
}

async function writeOps(root, name, value) {
  const file = join(root, name);
  await writeFile(file, JSON.stringify(value));
  return name;
}

test('trial help, usage errors and not-a-project exit codes', async () => {
  const root = await project();
  const empty = await mkdtemp(join(tmpdir(), 'openfilm-trial-noproj-'));
  try {
    const help = await runText(root, []);
    assert.equal(help.code, 0);
    assert.equal(help.out[0], TRIAL_CLI_HELP);
    assert.equal(help.out[0], renderHelp('trial'));
    assert.match(help.out[0], /^openfilm trial <command>/);
    assert.equal((await runText(root, ['help'])).code, 0);
    assert.equal((await runText(root, ['status', '--help'])).code, 0);
    const jsonHelp = await run(root, ['help']);
    assert.equal(jsonHelp.code, 0);
    assert.equal(jsonHelp.env.schema, 'openfilm.cli-result/2');
    assert.equal(jsonHelp.env.command, 'trial');
    assert.equal(jsonHelp.env.ok, true);
    assert.equal(jsonHelp.env.data.usage, TRIAL_CLI_HELP);
    assert.equal(jsonHelp.env.data.familySchema, TRIAL_SCHEMA);

    const bogus = await run(root, ['bogus']);
    assert.equal(bogus.code, 2);
    assert.equal(bogus.env.schema, 'openfilm.cli-result/2');
    assert.equal(bogus.env.ok, false);
    assert.equal(bogus.env.status, 'error');
    assert.equal(bogus.env.data, null);
    assert.equal(bogus.env.command, 'trial bogus');
    assert.equal(bogus.env.error.code, 'invalid-arguments');
    assert.equal(bogus.env.error.exitCode, 2);
    assert.ok(bogus.env.nextActions.length > 0 && bogus.env.nextActions.every((a) => a && ACTIONS[a.id]));

    const noTask = await run(root, ['create', '--base-hash', BASE_HASH]);
    assert.equal(noTask.code, 2);
    assert.equal(noTask.env.error.code, 'invalid-arguments');
    assert.match(noTask.env.error.message, /--task/);

    const noHash = await run(root, ['create', '--task', 't1']);
    assert.equal(noHash.code, 2);
    assert.equal(noHash.env.error.code, 'invalid-arguments');
    assert.match(noHash.env.error.message, /--base-hash/);

    const badHash = await run(root, ['create', '--task', 't1', '--base-hash', 'nope']);
    assert.equal(badHash.code, 2);
    assert.equal(badHash.env.error.code, 'invalid-hash');

    const badRev = await run(root, ['create', '--task', 't1', '--base-hash', BASE_HASH, '--task-rev', 'soon']);
    assert.equal(badRev.code, 2);
    assert.equal(badRev.env.error.code, 'invalid-arguments');

    const badFlag = await run(root, ['status', 'tr1', '--nope', 'x']);
    assert.equal(badFlag.code, 2);
    assert.equal(badFlag.env.error.code, 'invalid-arguments');
    const badFlagText = await runText(root, ['status', 'tr1', '--nope', 'x']);
    assert.equal(badFlagText.code, 2);
    assert.match(badFlagText.err[0], /^openfilm trial: invalid-arguments: unknown option --nope/);

    assert.equal((await run(root, ['status'])).code, 2);
    assert.equal((await run(root, ['propose', 'tr1'])).env.error.code, 'invalid-arguments');
    assert.equal((await run(root, ['propose', '--ops', 'x.json'])).env.error.code, 'invalid-arguments');

    const noFile = await run(root, ['propose', 'tr1', '--ops', 'nope.json']);
    assert.equal(noFile.code, 2);
    assert.equal(noFile.env.error.code, 'input-missing');

    const badJson = await run(root, ['propose', 'tr1', '--ops', '-'], { stdin: '{not json' });
    assert.equal(badJson.code, 2);
    assert.equal(badJson.env.error.code, 'invalid-arguments');

    const noProject = await run(empty, ['status', 'tr1']);
    assert.equal(noProject.code, 2);
    assert.equal(noProject.env.error.code, 'not-a-project');
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(empty, { recursive: true, force: true });
  }
});

test('trial create writes trial.json and base.html and requires the current base hash', async () => {
  const root = await project();
  try {
    const taskId = await makeTask(root);
    const made = await run(root, ['create', '--task', taskId, '--base-hash', BASE_HASH, '--trial-id', 'tr1', '--task-rev', '1']);
    assert.equal(made.code, 0, JSON.stringify(made.env?.error));
    assert.equal(made.env.schema, 'openfilm.cli-result/2');
    assert.equal(made.env.data.familySchema, TRIAL_SCHEMA);
    assert.equal(made.env.ok, true);
    assert.equal(made.env.command, 'trial create');
    assert.equal(made.env.data.trialId, 'tr1');
    assert.equal(made.env.data.taskId, taskId);
    assert.equal(made.env.data.baseHash, BASE_HASH);
    assert.equal(made.env.data.baseRev, filmRevOf(BASE_HASH));
    assert.equal(made.env.data.taskRev, 1);
    assert.equal(made.env.data.trialId, 'tr1');
    assert.match(made.env.data.createdAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(await readFile(join(root, '.film', 'auto-edit', 'tasks', taskId, 'trials', 'tr1', 'base.html'), 'utf8'), BASE_HTML);
    const trialJson = JSON.parse(await readFile(join(root, '.film', 'auto-edit', 'tasks', taskId, 'trials', 'tr1', 'trial.json'), 'utf8'));
    assert.equal(trialJson.schema, TRIAL_SCHEMA);
    assert.equal(trialJson.taskId, taskId);
    assert.equal(trialJson.baseHash, BASE_HASH);

    const human = await runText(root, ['create', '--task', taskId, '--base-hash', BASE_HASH, '--trial-id', 'tr2']);
    assert.equal(human.code, 0);
    assert.equal(human.out[0], `trial tr2 created for task ${taskId} at rev ${filmRevOf(BASE_HASH)}`);

    const staleHash = `sha256:${'0'.repeat(64)}`;
    const stale = await run(root, ['create', '--task', taskId, '--base-hash', staleHash, '--trial-id', 'tr3']);
    assert.equal(stale.code, 3);
    assert.equal(stale.env.error.code, 'base-stale');
    assert.equal(stale.env.data, null);
    assert.equal(stale.env.error.details.filmRev, filmRevOf(BASE_HASH));
    assert.equal(stale.env.error.exitCode, 3);
    const staleHuman = await runText(root, ['create', '--task', taskId, '--base-hash', staleHash]);
    assert.equal(staleHuman.code, 3);
    assert.match(staleHuman.err[0], /^openfilm trial: base-stale: /);

    const dup = await run(root, ['create', '--task', taskId, '--base-hash', BASE_HASH, '--trial-id', 'tr1']);
    assert.equal(dup.code, 2);
    assert.equal(dup.env.error.code, 'id-exists');

    const noTask = await run(root, ['create', '--task', 't_missing', '--base-hash', BASE_HASH]);
    assert.equal(noTask.code, 2);
    assert.equal(noTask.env.error.code, 'task-missing');

    const auto = await run(root, ['create', '--task', taskId, '--base-hash', BASE_HASH]);
    assert.equal(auto.code, 0, JSON.stringify(auto.env?.error));
    assert.match(auto.env.data.trialId, /^tr_[0-9a-f]{8}$/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('trial propose creates immutable candidates without touching the film; status and list report derived states', async () => {
  const { root, taskId } = await setup();
  try {
    await writeOps(root, 'ops-a.json', OPS_A);
    const a = await run(root, ['propose', 'tr1', '--ops', 'ops-a.json', '--candidate-id', 'cA']);
    assert.equal(a.code, 0, JSON.stringify(a.env?.error));
    assert.equal(a.env.schema, 'openfilm.cli-result/2');
    assert.equal(a.env.data.familySchema, TRIAL_SCHEMA);
    assert.equal(a.env.command, 'trial propose');
    assert.equal(a.env.data.candidateId, 'cA');
    assert.equal(a.env.data.trialId, 'tr1');
    assert.equal(a.env.data.taskId, taskId);
    assert.equal(a.env.data.state, 'proposed');
    assert.equal(a.env.data.baseHash, BASE_HASH);
    assert.ok(Array.isArray(a.env.data.changed) && a.env.data.changed.length > 0);
    assert.ok(a.env.data.diff && Array.isArray(a.env.data.diff.changed));
    assert.match(a.env.data.candidateHash, /^sha256:[0-9a-f]{64}$/);
    assert.match(a.env.data.requestHash, /^sha256:[0-9a-f]{64}$/);
    assert.ok(Array.isArray(a.env.data.ops) && a.env.data.ops.length === 1);
    assert.equal(a.env.data.candidateId, 'cA');

    const b = await run(root, ['propose', 'tr1', '--ops', '-', '--candidate-id', 'cB'], { stdin: JSON.stringify({ ops: OPS_B }) });
    assert.equal(b.code, 0, JSON.stringify(b.env?.error));
    assert.equal(b.env.data.candidateId, 'cB');

    const human = await runText(root, ['propose', 'tr1', '--ops', 'ops-a.json', '--candidate-id', 'cC']);
    assert.equal(human.code, 0, JSON.stringify(human.err));
    assert.match(human.out[0], /^candidate cC proposed in trial tr1 \([0-9a-f]{16}\)$/);

    assert.equal(await readFile(join(root, 'film.html'), 'utf8'), BASE_HTML);

    const dup = await run(root, ['propose', 'tr1', '--ops', 'ops-a.json', '--candidate-id', 'cA']);
    assert.equal(dup.code, 2);
    assert.equal(dup.env.error.code, 'id-exists');

    await writeOps(root, 'ops-bad.json', [{ op: 'nope', clip: 'face' }]);
    const bad = await run(root, ['propose', 'tr1', '--ops', 'ops-bad.json', '--candidate-id', 'cBad']);
    assert.equal(bad.code, 1);
    assert.equal(bad.env.error.code, 'op-invalid');

    await writeOps(root, 'ops-empty.json', []);
    const empty = await run(root, ['propose', 'tr1', '--ops', 'ops-empty.json']);
    assert.equal(empty.code, 2);
    assert.equal(empty.env.error.code, 'invalid-ops');

    const noTrial = await run(root, ['propose', 'tr_nope', '--ops', 'ops-a.json']);
    assert.equal(noTrial.code, 2);
    assert.equal(noTrial.env.error.code, 'trial-missing');

    const st = await run(root, ['status', 'tr1']);
    assert.equal(st.code, 0);
    assert.equal(st.env.schema, 'openfilm.cli-result/2');
    assert.equal(st.env.data.familySchema, TRIAL_SCHEMA);
    assert.equal(st.env.command, 'trial status');
    assert.equal(st.env.status, 'ok');
    assert.equal(st.env.data.status, 'active');
    assert.equal(st.env.data.trialId, 'tr1');
    assert.equal(st.env.data.taskId, taskId);
    assert.equal(st.env.data.stale, false);
    assert.equal(st.env.data.baseRev, filmRevOf(BASE_HASH));
    assert.equal(st.env.data.counts.proposed, 3);
    assert.equal(st.env.data.candidates.length, 3);
    assert.equal(st.env.data.candidates.length, 3);

    const stHuman = await runText(root, ['status', 'tr1']);
    assert.equal(stHuman.code, 0);
    const stLines = stHuman.out.join('\n').split('\n');
    assert.equal(stLines[0], `trial tr1 task ${taskId} status active base ${filmRevOf(BASE_HASH)}`);
    assert.equal(stLines[1], 'candidates: cA (proposed), cB (proposed), cC (proposed)');

    const list = await run(root, ['list', 'tr1', '--task-id', taskId]);
    assert.equal(list.code, 0);
    assert.equal(list.env.command, 'trial list');
    assert.equal(list.env.data.count, 3);
    const listHuman = await runText(root, ['list', 'tr1', '--task-id', taskId]);
    assert.equal(listHuman.code, 0);
    const listLines = listHuman.out.join('\n').split('\n');
    assert.equal(listLines.length, 3);
    assert.match(listLines[0], /^cA  proposed  [0-9a-f]{16}$/);

    assert.equal((await run(root, ['create', '--task', taskId, '--base-hash', BASE_HASH, '--trial-id', 'tr2'])).code, 0);
    const emptyList = await run(root, ['list', 'tr2']);
    assert.equal(emptyList.code, 0);
    assert.equal(emptyList.env.data.count, 0);
    assert.deepEqual(emptyList.env.data.candidates, []);
    assert.equal((await runText(root, ['list', 'tr2'])).out[0], 'no candidates');

    const missing = await run(root, ['status', 'tr_nope']);
    assert.equal(missing.code, 2);
    assert.equal(missing.env.error.code, 'trial-missing');
    assert.equal((await run(root, ['list', 'tr_nope'])).code, 2);
    assert.equal((await run(root, ['status'])).code, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('trial preview renders candidates through the preview capability without touching the main film', async () => {
  const { root } = await setup();
  try {
    await writeOps(root, 'ops-a.json', OPS_A);
    const a = await run(root, ['propose', 'tr1', '--ops', 'ops-a.json', '--candidate-id', 'cA']);
    assert.equal(a.code, 0, JSON.stringify(a.env?.error));

    const render = async ({ mode, cacheDir, actualRange }) => {
      await mkdir(cacheDir, { recursive: true });
      const file = join(cacheDir, `${mode}.out`);
      await writeFile(file, mode, 'utf8');
      return { files: [file], precision: mode === 'sheet' ? 'frame' : 'sample', actualRange };
    };
    const rendered = await run(root, ['preview', 'cA', '--timeline', '0:5', '--mode', 'sheet,mix'], { render });
    assert.equal(rendered.code, 0, JSON.stringify(rendered.env?.error));
    assert.equal(rendered.env.schema, 'openfilm.cli-result/2');
    assert.equal(rendered.env.data.familySchema, TRIAL_SCHEMA);
    assert.equal(rendered.env.command, 'trial preview');
    assert.equal(rendered.env.ok, true);
    assert.equal(rendered.env.data.target, 'candidate:cA');
    assert.equal(rendered.env.data.origin.kind, 'candidate');
    assert.equal(rendered.env.data.origin.id, 'cA');
    assert.equal(rendered.env.data.filmHash, a.env.data.candidateHash);
    assert.equal(rendered.env.data.filmRev, filmRevOf(a.env.data.candidateHash));
    assert.equal(rendered.env.status, 'ok');
    assert.equal(rendered.env.data.status, 'exact');
    assert.deepEqual(rendered.env.data.requestedRange, [0, 5]);
    assert.deepEqual(rendered.env.data.actualRange, [0, 5]);
    assert.equal(rendered.env.data.previews.sheet.files.length, 1);
    assert.equal(rendered.env.data.previews.sheet.files[0].split(/[\\/]/).pop(), 'sheet.out');
    assert.equal(rendered.env.data.previews.mix.precision, 'sample');
    assert.ok(rendered.env.data.cacheKey);
    assert.match(rendered.env.data.cacheDir, /^\.film\/auto-edit\/cache\/auto-edit\//);

    const human = await runText(root, ['preview', 'cA', '--mode', 'sheet'], { render });
    assert.equal(human.code, 0, JSON.stringify(human.err));
    const lines = human.out.join('\n').split('\n');
    assert.equal(lines[0], `candidate:cA  exact  rev ${filmRevOf(a.env.data.candidateHash)}`);
    assert.match(lines[1], /^→ .*sheet\.out$/);

    const partial = await run(root, ['preview', 'cA']);
    assert.equal(partial.code, 0);
    assert.equal(partial.env.ok, true);
    assert.equal(partial.env.status, 'partial');
    assert.equal(partial.env.data.status, 'unavailable');
    assert.equal(partial.env.data.previews.sheet.error, 'render-unavailable');
    assert.ok(partial.env.warnings.some((w) => w.code === 'render-unavailable'));

    assert.equal(await readFile(join(root, 'film.html'), 'utf8'), BASE_HTML);

    const missing = await run(root, ['preview', 'cNope']);
    assert.equal(missing.code, 2);
    assert.equal(missing.env.error.code, 'target-missing');

    await writeOps(root, 'ops-ghost.json', [{ op: 'insert', clip: { id: 'ghost', src: 'assets/ghost.mp4', time: [0, 2] }, at: 0 }]);
    const ghost = await run(root, ['propose', 'tr1', '--ops', 'ops-ghost.json', '--candidate-id', 'cGhost']);
    assert.equal(ghost.code, 0, JSON.stringify(ghost.env?.error));
    const unsup = await run(root, ['preview', 'cGhost'], { render });
    assert.equal(unsup.code, 1);
    assert.equal(unsup.env.ok, false);
    assert.equal(unsup.env.status, 'error');
    assert.equal(unsup.env.data.status, 'unsupported');
    assert.equal(unsup.env.data.ok, false);
    assert.ok(unsup.env.warnings.some((w) => w.code === 'resource-missing'));
    const unsupHuman = await runText(root, ['preview', 'cGhost']);
    assert.equal(unsupHuman.code, 1);
    assert.match(unsupHuman.out.join('\n'), /^candidate:cGhost  unsupported  rev /);

    const noArg = await run(root, ['preview']);
    assert.equal(noArg.code, 2);
    assert.equal(noArg.env.error.code, 'invalid-arguments');

    const main = await run(root, ['preview', '--target', 'main', '--mode', 'sheet'], { render });
    assert.equal(main.code, 0, JSON.stringify(main.env?.error));
    assert.equal(main.env.data.target, 'main');
    assert.equal(main.env.data.filmHash, BASE_HASH);
    assert.equal(await readFile(join(root, 'film.html'), 'utf8'), BASE_HTML);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('trial compare maps the anchor window across base and candidates', async () => {
  const { root } = await setup();
  try {
    await writeOps(root, 'a.json', OPS_A);
    await writeOps(root, 'b.json', OPS_B);
    await writeOps(root, 'cut.json', [{ op: 'remove', clip: 'door' }]);
    assert.equal((await run(root, ['propose', 'tr1', '--ops', 'a.json', '--candidate-id', 'cA'])).code, 0);
    assert.equal((await run(root, ['propose', 'tr1', '--ops', 'b.json', '--candidate-id', 'cB'])).code, 0);
    assert.equal((await run(root, ['propose', 'tr1', '--ops', 'cut.json', '--candidate-id', 'cCut'])).code, 0);

    const res = await run(root, ['compare', 'tr1', '--targets', 'base,cA,cB', '--anchor', 'a2', '--source-time', '10.73', '--before', '1', '--after', '1']);
    assert.equal(res.code, 0, JSON.stringify(res.env?.error));
    assert.equal(res.env.schema, 'openfilm.cli-result/2');
    assert.equal(res.env.data.familySchema, TRIAL_SCHEMA);
    assert.equal(res.env.command, 'trial compare');
    assert.equal(res.env.ok, true);
    assert.equal(res.env.status, 'ok');
    assert.equal(res.env.data.status, 'ok');
    assert.deepEqual(res.env.data.anchor, { clipId: 'a2', sourceTime: 10.73, before: 1, after: 1 });
    assert.deepEqual(res.env.data.windows.base, [7.73, 9.73]);
    assert.deepEqual(res.env.data.windows.cA, [7.73, 9.73]);
    assert.deepEqual(res.env.data.windows.cB, [7.73, 9.73]);
    assert.equal(res.env.data.targets.length, 3);

    const human = await runText(root, ['compare', 'tr1', '--targets', 'base,cA', '--anchor', 'a2', '--source-time', '10.73', '--before', '1', '--after', '1']);
    assert.equal(human.code, 0);
    const lines = human.out.join('\n').split('\n');
    assert.equal(lines[0], 'anchor a2 @ 10.73 s');
    assert.equal(lines[1], 'base  [7.73, 9.73]  speed 1  at 0');
    assert.equal(lines[2], 'cA  [7.73, 9.73]  speed 1  at 0');

    const part = await run(root, ['compare', 'tr1', '--targets', 'base,cCut', '--anchor', 'door', '--source-time', '13', '--before', '0.5', '--after', '0.5']);
    assert.equal(part.code, 0, JSON.stringify(part.env?.error));
    assert.equal(part.env.ok, true);
    assert.equal(part.env.status, 'partial');
    assert.equal(part.env.data.status, 'partial');
    assert.deepEqual(part.env.data.windows.base, [9.23, 10.23]);
    assert.equal(part.env.data.windows.cCut, null);
    assert.deepEqual(part.env.data.missing, ['cCut']);
    const cut = part.env.data.targets.find((t) => t.target === 'cCut');
    assert.equal(cut.status, 'anchor-missing');
    assert.equal(cut.reason, 'clip-not-found');
    const partHuman = await runText(root, ['compare', 'tr1', '--targets', 'base,cCut', '--anchor', 'door', '--source-time', '13', '--before', '0.5', '--after', '0.5']);
    assert.equal(partHuman.code, 0);
    assert.match(partHuman.out.join('\n'), /cCut  anchor-missing \(clip-not-found\)/);

    const all = await run(root, ['compare', 'tr1', '--anchor', 'a2', '--source-time', '10.73']);
    assert.equal(all.code, 0, JSON.stringify(all.env?.error));
    assert.deepEqual(all.env.data.targets.map((t) => t.target).sort(), ['base', 'cA', 'cB', 'cCut']);

    const noTarget = await run(root, ['compare', 'tr1', '--targets', 'base,cNope', '--anchor', 'a2', '--source-time', '10.73']);
    assert.equal(noTarget.code, 2);
    assert.equal(noTarget.env.error.code, 'target-missing');
    const noAnchor = await run(root, ['compare', 'tr1', '--targets', 'base', '--source-time', '10.73']);
    assert.equal(noAnchor.code, 2);
    assert.equal(noAnchor.env.error.code, 'invalid-arguments');
    const noTime = await run(root, ['compare', 'tr1', '--targets', 'base', '--anchor', 'a2']);
    assert.equal(noTime.code, 2);
    assert.equal(noTime.env.error.code, 'invalid-arguments');
    const badTime = await run(root, ['compare', 'tr1', '--targets', 'base', '--anchor', 'a2', '--source-time', 'soon']);
    assert.equal(badTime.code, 2);
    assert.equal(badTime.env.error.code, 'invalid-arguments');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('trial discard marks candidates and refresh replays stale ops as a new candidate', async () => {
  const { root } = await setup();
  try {
    await writeOps(root, 'a.json', OPS_A);
    await writeOps(root, 'b.json', OPS_B);
    assert.equal((await run(root, ['propose', 'tr1', '--ops', 'a.json', '--candidate-id', 'cA'])).code, 0);
    assert.equal((await run(root, ['propose', 'tr1', '--ops', 'b.json', '--candidate-id', 'cB'])).code, 0);

    const dropped = await run(root, ['discard', 'cB', '--reason', 'not needed']);
    assert.equal(dropped.code, 0, JSON.stringify(dropped.env?.error));
    assert.equal(dropped.env.command, 'trial discard');
    assert.equal(dropped.env.data.candidateId, 'cB');
    assert.equal(dropped.env.data.state, 'discarded');
    assert.equal(dropped.env.data.reason, 'not needed');
    assert.equal(await readFile(join(root, 'film.html'), 'utf8'), BASE_HTML);
    const human = await runText(root, ['discard', 'cB']);
    assert.equal(human.code, 0);
    assert.equal(human.out[0], 'candidate cB discarded');

    const commitDropped = await run(root, ['commit', 'cB', '--op-id', 'op_drop'], { authorize: HOST });
    assert.equal(commitDropped.code, 1);
    assert.equal(commitDropped.env.error.code, 'candidate-discarded');

    const selfRefresh = await run(root, ['refresh', 'cA']);
    assert.equal(selfRefresh.code, 0, JSON.stringify(selfRefresh.env?.error));
    assert.equal(selfRefresh.env.data.candidateId, 'cA');
    assert.equal(selfRefresh.env.data.replayed, true);
    assert.equal(selfRefresh.env.data.previousCandidateId, 'cA');

    const newerValue = applyOps(structuredClone(sampleValue), [{ op: 'props', edits: [{ clip: 'a2', prop: 'volume', value: 0.5 }] }]);
    const newerText = filmHtml(newerValue, BASE_HTML);
    assert.notEqual(newerText, BASE_HTML);
    await writeFile(join(root, 'film.html'), newerText);
    const newerHash = filmHashOf(newerText);
    const st = await run(root, ['status', 'tr1']);
    assert.equal(st.env.data.stale, true);
    assert.equal(st.env.data.candidates.find((c) => c.candidateId === 'cA').state, 'stale');

    const refreshed = await run(root, ['refresh', 'cA', '--candidate-id', 'cA2']);
    assert.equal(refreshed.code, 0, JSON.stringify(refreshed.env?.error));
    assert.equal(refreshed.env.command, 'trial refresh');
    assert.equal(refreshed.env.data.candidateId, 'cA2');
    assert.equal(refreshed.env.data.parentCandidateId, 'cA');
    assert.equal(refreshed.env.data.previousCandidateId, 'cA');
    assert.equal(refreshed.env.data.state, 'proposed');
    assert.equal(refreshed.env.data.baseHash, newerHash);
    assert.equal(refreshed.env.data.trialId, 'tr1');
    assert.equal(refreshed.env.data.previousCandidateId, 'cA');

    const humanRefresh = await runText(root, ['refresh', 'cA', '--candidate-id', 'cA3']);
    assert.equal(humanRefresh.code, 0, JSON.stringify(humanRefresh.err));
    assert.equal(humanRefresh.out[0], `candidate cA3 refreshed from cA (base ${filmRevOf(newerHash)})`);

    const after = await run(root, ['status', 'tr1']);
    assert.equal(after.env.data.candidates.find((c) => c.candidateId === 'cA').state, 'stale');
    assert.equal(after.env.data.candidates.find((c) => c.candidateId === 'cB').state, 'discarded');
    assert.equal(after.env.data.candidates.find((c) => c.candidateId === 'cA2').state, 'proposed');
    assert.equal(after.env.data.candidates.find((c) => c.candidateId === 'cA3').state, 'proposed');

    const missing = await run(root, ['refresh', 'cNope']);
    assert.equal(missing.code, 2);
    assert.equal(missing.env.error.code, 'target-missing');

    const reused = await run(root, ['propose', 'tr1', '--ops', 'a.json', '--candidate-id', 'cA2']);
    assert.equal(reused.code, 2);
    assert.equal(reused.env.error.code, 'id-exists');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('trial commit needs a host, records through the ledger, replays idempotently and refuses a changed base', async () => {
  const { root, taskId } = await setup();
  try {
    await writeOps(root, 'move.json', MOVE_FACE);
    await writeOps(root, 'a.json', OPS_A);
    const c = await run(root, ['propose', 'tr1', '--ops', 'move.json', '--candidate-id', 'cMove']);
    assert.equal(c.code, 0, JSON.stringify(c.env?.error));

    const offline = await run(root, ['commit', 'cMove', '--op-id', 'op_c1']);
    assert.equal(offline.code, 1);
    assert.equal(offline.env.error.code, 'host-unavailable');
    assert.equal(offline.env.error.details.reason, 'no-host');
    assert.equal(offline.env.error.details.reason, 'no-host');
    assert.deepEqual(offline.env.nextActions.map((x) => x.id), ['start-studio', 'run-auto-edit-doctor', 'use-offline-candidate']);
    assert.ok(offline.env.nextActions.every((x) => x && ACTIONS[x.id]));
    assert.equal(offline.env.error.exitCode, 1);
    assert.equal(await readFile(join(root, 'film.html'), 'utf8'), BASE_HTML);
    assert.equal((await ledgerOf(root)).length, 0);

    const done = await run(root, ['commit', 'cMove', '--op-id', 'op_c1', '--note', 'move the voice'], { authorize: HOST });
    assert.equal(done.code, 0, JSON.stringify(done.env?.error));
    assert.equal(done.env.schema, 'openfilm.cli-result/2');
    assert.equal(done.env.data.familySchema, TRIAL_SCHEMA);
    assert.equal(Object.keys(done.env).sort().join(','), 'command,data,nextActions,ok,schema,status,warnings');
    assert.equal(done.env.command, 'trial commit');
    assert.equal(done.env.ok, true);
    assert.equal(done.env.data.opId, 'op_c1');
    assert.equal(done.env.data.candidateId, 'cMove');
    assert.equal(done.env.data.filmHash, c.env.data.candidateHash);
    assert.equal(done.env.data.filmRev, filmRevOf(c.env.data.candidateHash));
    assert.equal(done.env.data.replayed, false);
    assert.equal(done.env.data.state, 'committed');
    assert.equal(done.env.data.decision.mode, 'copilot');
    assert.ok(Array.isArray(done.env.warnings));
    const candidateFilm = await readFile(join(root, '.film', 'auto-edit', 'tasks', done.env.data.taskId, 'trials', 'tr1', 'cMove', 'film.html'), 'utf8');
    assert.equal(await readFile(join(root, 'film.html'), 'utf8'), candidateFilm);
    const ledger = await ledgerOf(root);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].kind, 'commit');
    assert.equal(ledger[0].candidateId, 'cMove');
    assert.equal(ledger[0].opId, 'op_c1');
    assert.equal(ledger[0].note, 'move the voice');
    assert.equal(ledger[0].filmHash, c.env.data.candidateHash);

    const st = await run(root, ['status', 'tr1']);
    assert.equal(st.env.status, 'ok');
    assert.equal(st.env.data.status, 'committed');
    assert.equal(st.env.data.candidates.find((x) => x.candidateId === 'cMove').state, 'committed');

    const replay = await run(root, ['commit', 'cMove', '--op-id', 'op_c1']);
    assert.equal(replay.code, 0, JSON.stringify(replay.env?.error));
    assert.equal(replay.env.data.replayed, true);
    assert.equal(replay.env.data.filmHash, c.env.data.candidateHash);
    assert.equal((await ledgerOf(root)).length, 1);
    const replayHuman = await runText(root, ['commit', 'cMove', '--op-id', 'op_c1']);
    assert.equal(replayHuman.code, 0, JSON.stringify(replayHuman.err));
    assert.equal(replayHuman.out[0], `committed cMove as op_c1  rev ${filmRevOf(c.env.data.candidateHash)}  replayed`);

    const again = await run(root, ['commit', 'cMove', '--op-id', 'op_c2']);
    assert.equal(again.code, 1);
    assert.equal(again.env.error.code, 'candidate-committed');
    /* offline (no injected host, no Studio) replay of a committed candidate with another opId is candidate-committed, never a write */
    const againOffline = await run(root, ['commit', 'cMove', '--op-id', 'op_c3']);
    assert.equal(againOffline.code, 1);
    assert.equal(againOffline.env.error.code, 'candidate-committed');
    assert.equal(againOffline.env.error.details.opId, 'op_c1');
    assert.equal(await readFile(join(root, 'film.html'), 'utf8'), candidateFilm);
    assert.equal((await ledgerOf(root)).length, 1);

    const cA = await run(root, ['propose', 'tr1', '--ops', 'a.json', '--candidate-id', 'cA']);
    assert.equal(cA.code, 0, JSON.stringify(cA.env?.error));
    const stale = await run(root, ['commit', 'cA', '--op-id', 'op_c2'], { authorize: HOST });
    assert.equal(stale.code, 3);
    assert.equal(stale.env.error.code, 'base-stale');
    assert.equal(stale.env.error.details.filmHash, c.env.data.candidateHash);

    const wrongBase = await run(root, ['commit', 'cA', '--base-hash', `sha256:${'0'.repeat(64)}`], { authorize: HOST });
    assert.equal(wrongBase.code, 3);
    assert.equal(wrongBase.env.error.code, 'base-stale');
    assert.equal(wrongBase.env.error.details.candidateBaseHash, BASE_HASH);
    assert.equal(wrongBase.env.data, null);

    const missing = await run(root, ['commit', 'cNope'], { authorize: HOST });
    assert.equal(missing.code, 2);
    assert.equal(missing.env.error.code, 'target-missing');
    const noArg = await run(root, ['commit']);
    assert.equal(noArg.code, 2);
    assert.equal(noArg.env.error.code, 'invalid-arguments');
    const badHash = await run(root, ['commit', 'cA', '--base-hash', 'nope']);
    assert.equal(badHash.code, 2);
    assert.equal(badHash.env.error.code, 'invalid-hash');

    assert.equal(await readFile(join(root, 'film.html'), 'utf8'), candidateFilm);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('trial commit gates destructive candidates on host authorization and confirmation', async () => {
  const { root } = await setup();
  try {
    await writeOps(root, 'a.json', OPS_A);
    const cA = await run(root, ['propose', 'tr1', '--ops', 'a.json', '--candidate-id', 'cA']);
    assert.equal(cA.code, 0, JSON.stringify(cA.env?.error));
    const token = confirmToken(BASE_HASH, OPS_A);
    assert.equal(cA.env.data.baseHash, BASE_HASH);

    const need = await run(root, ['commit', 'cA', '--op-id', 'op_d1'], { authorize: HOST });
    assert.equal(need.code, 4);
    assert.equal(need.env.schema, 'openfilm.cli-result/2');
    assert.equal(need.env.status, 'error');
    assert.equal(need.env.data, null);
    assert.equal(need.env.error.exitCode, 4);
    assert.ok(need.env.nextActions.length > 0 && need.env.nextActions.every((a) => a && ACTIONS[a.id]));
    assert.equal(need.env.error.code, 'needs-confirm');
    assert.equal(need.env.error.details.confirm.required, true);
    assert.equal(need.env.error.details.confirm.token, token);
    assert.equal(need.env.error.details.confirm.baseHash, BASE_HASH);
    assert.equal(need.env.error.details.confirm.token, token);
    assert.ok(need.env.error.details.destructive.some((d) => d.id === 'face' && d.kind === 'shortened'));
    assert.equal(await readFile(join(root, 'film.html'), 'utf8'), BASE_HTML);
    assert.equal((await ledgerOf(root)).length, 0);

    const wrong = await run(root, ['commit', 'cA', '--op-id', 'op_d1', '--confirm', '000000000000'], { authorize: HOST });
    assert.equal(wrong.code, 4);
    assert.equal(wrong.env.error.code, 'needs-confirm');

    const humanNeed = await runText(root, ['commit', 'cA', '--op-id', 'op_d1'], { authorize: HOST });
    assert.equal(humanNeed.code, 4);
    assert.match(humanNeed.err.join('\n'), new RegExp(`rerun with --confirm ${token}`));

    const denied = await run(root, ['commit', 'cA', '--op-id', 'op_d1', '--confirm', token], {
      authorize: async () => ({ allowed: false, code: 'unauthorized', message: 'not now' }),
    });
    assert.equal(denied.code, 1);
    assert.equal(denied.env.error.code, 'unauthorized');
    assert.equal(denied.env.error.message, 'not now');

    const done = await run(root, ['commit', 'cA', '--op-id', 'op_d1', '--confirm', token], { authorize: HOST });
    assert.equal(done.code, 0, JSON.stringify(done.env?.error));
    assert.equal(done.env.data.filmHash, cA.env.data.candidateHash);
    assert.equal(done.env.data.decision.mode, 'copilot');
    assert.deepEqual(done.env.data.decision.reasons, ['confirmed']);
    const ledger = await ledgerOf(root);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].opId, 'op_d1');
    assert.equal(ledger[0].decision.mode, 'copilot');
    assert.ok(Array.isArray(ledger[0].destructive) && ledger[0].destructive.length > 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('trial commit autopilot writes within budget, downgrades when settings or env say copilot, and refuses over budget', async () => {
  const roots = [];
  try {
    /* autopilot in settings and host: a non-destructive candidate commits directly */
    const auto = await setup({ settings: { autonomy: { mode: 'autopilot', budget: { maxDestructiveOps: 5 } } } });
    roots.push(auto.root);
    await writeOps(auto.root, 'move.json', MOVE_FACE);
    assert.equal((await run(auto.root, ['propose', 'tr1', '--ops', 'move.json', '--candidate-id', 'cMove'])).code, 0);
    const direct = await run(auto.root, ['commit', 'cMove'], { authorize: AUTO_HOST });
    assert.equal(direct.code, 0, JSON.stringify(direct.env?.error));
    assert.equal(direct.env.data.decision.mode, 'autopilot');
    assert.deepEqual(direct.env.data.decision.reasons, ['autopilot-direct']);
    assert.equal(direct.env.data.actor, 'agent:auto');
    assert.match(direct.env.data.opId, /^op_\d{14}_[0-9a-f]{4}$/);

    /* autopilot destructive within budget: writes and records an autopilot-budget decision */
    const within = await setup({ settings: { autonomy: { mode: 'autopilot', budget: { maxDestructiveOps: 2 } } } });
    roots.push(within.root);
    await writeOps(within.root, 'a.json', OPS_A);
    const cA = await run(within.root, ['propose', 'tr1', '--ops', 'a.json', '--candidate-id', 'cA']);
    assert.equal(cA.code, 0, JSON.stringify(cA.env?.error));
    const autoDone = await run(within.root, ['commit', 'cA', '--op-id', 'op_auto2'], { authorize: AUTO_HOST });
    assert.equal(autoDone.code, 0, JSON.stringify(autoDone.env?.error));
    assert.equal(autoDone.env.data.filmHash, cA.env.data.candidateHash);
    assert.equal(autoDone.env.data.decision.mode, 'autopilot');
    assert.deepEqual(autoDone.env.data.decision.reasons, ['autopilot-budget']);
    assert.equal(autoDone.env.data.decision.usage, 0);
    assert.equal(autoDone.env.data.decision.needed, 1);
    const withinLedger = await ledgerOf(within.root);
    assert.equal(withinLedger.length, 1);
    assert.equal(withinLedger[0].decision.mode, 'autopilot');

    /* autopilot destructive over budget: refused with exit 4, nothing written */
    const over = await setup({ settings: { autonomy: { mode: 'autopilot', budget: { maxDestructiveOps: 0 } } } });
    roots.push(over.root);
    await writeOps(over.root, 'a.json', OPS_A);
    assert.equal((await run(over.root, ['propose', 'tr1', '--ops', 'a.json', '--candidate-id', 'cA'])).code, 0);
    const overBudget = await run(over.root, ['commit', 'cA', '--op-id', 'op_over'], { authorize: AUTO_HOST });
    assert.equal(overBudget.code, 4);
    assert.equal(overBudget.env.error.code, 'over-budget');
    assert.equal(overBudget.env.error.details.mode, 'autopilot');
    assert.equal(overBudget.env.error.details.quota, 0);
    assert.equal(overBudget.env.error.details.usage, 0);
    assert.equal(overBudget.env.error.details.needed, 1);
    assert.equal(overBudget.env.error.details.budget.maxDestructiveOps, 0);
    assert.ok(overBudget.env.error.details.destructive.some((d) => d.id === 'face'));
    assert.equal(await readFile(join(over.root, 'film.html'), 'utf8'), BASE_HTML);
    assert.equal((await ledgerOf(over.root)).length, 0);

    /* host says autopilot but settings say copilot: the grant is downgraded */
    const down = await setup({ settings: { autonomy: { mode: 'copilot', budget: { maxDestructiveOps: 5 } } } });
    roots.push(down.root);
    await writeOps(down.root, 'move.json', MOVE_FACE);
    assert.equal((await run(down.root, ['propose', 'tr1', '--ops', 'move.json', '--candidate-id', 'cMove'])).code, 0);
    const lowered = await run(down.root, ['commit', 'cMove', '--op-id', 'op_down'], { authorize: AUTO_HOST });
    assert.equal(lowered.code, 0, JSON.stringify(lowered.env?.error));
    assert.equal(lowered.env.data.decision.mode, 'copilot');
    assert.deepEqual(lowered.env.data.decision.reasons, ['non-destructive']);

    /* env can only lower autopilot: destructive work needs confirmation even when the host grants autopilot */
    const envDown = await setup({ settings: { autonomy: { mode: 'autopilot', budget: { maxDestructiveOps: 5 } } } });
    roots.push(envDown.root);
    await writeOps(envDown.root, 'a.json', OPS_A);
    assert.equal((await run(envDown.root, ['propose', 'tr1', '--ops', 'a.json', '--candidate-id', 'cA'])).code, 0);
    const need = await run(envDown.root, ['commit', 'cA', '--op-id', 'op_env'], {
      authorize: AUTO_HOST, env: { OPENFILM_AUTONOMY: 'copilot' },
    });
    assert.equal(need.code, 4);
    assert.equal(need.env.error.code, 'needs-confirm');
    assert.equal(need.env.error.details.confirm.token, confirmToken(BASE_HASH, OPS_A));
    assert.equal(await readFile(join(envDown.root, 'film.html'), 'utf8'), BASE_HTML);
  } finally {
    for (const root of roots) await rm(root, { recursive: true, force: true });
  }
});

test('trial undo commits a typed inverse operation, replays, and blocks on conflicts', async () => {
  const roots = [];
  try {
    const { root } = await setup();
    roots.push(root);
    await writeOps(root, 'move.json', MOVE_FACE);
    assert.equal((await run(root, ['propose', 'tr1', '--ops', 'move.json', '--candidate-id', 'cMove'])).code, 0);
    const committed = await run(root, ['commit', 'cMove', '--op-id', 'op_u1'], { authorize: HOST });
    assert.equal(committed.code, 0, JSON.stringify(committed.env?.error));

    const offline = await run(root, ['undo', 'op_u1']);
    assert.equal(offline.code, 1);
    assert.equal(offline.env.error.code, 'host-unavailable');

    const undone = await run(root, ['undo', 'op_u1'], { authorize: HOST });
    assert.equal(undone.code, 0, JSON.stringify(undone.env?.error));
    assert.equal(undone.env.schema, 'openfilm.cli-result/2');
    assert.equal(undone.env.data.familySchema, TRIAL_SCHEMA);
    assert.equal(undone.env.command, 'trial undo');
    assert.equal(undone.env.ok, true);
    assert.equal(undone.env.data.kind, 'undo');
    assert.equal(undone.env.data.undoOf, 'op_u1');
    assert.equal(undone.env.data.opId, 'undo:op_u1');
    assert.equal(undone.env.data.replayed, false);
    const after = await filmOf(root);
    const clips = after.value.tracks.flatMap((t) => t.clips);
    assert.equal(Number(clips.find((c) => c.id === 'face').at ?? 0), 0);
    assert.equal(clips.find((c) => c.id === 'face').time[1], 10.73);
    const ledger = await ledgerOf(root);
    assert.equal(ledger.length, 2);
    assert.equal(ledger[1].kind, 'undo');
    assert.equal(ledger[1].undoOf, 'op_u1');
    assert.equal(ledger[1].opId, 'undo:op_u1');

    const replay = await runText(root, ['undo', 'op_u1'], { authorize: HOST });
    assert.equal(replay.code, 0, JSON.stringify(replay.err));
    assert.equal(replay.out[0], `undo op_u1 as undo:op_u1  rev ${after.rev}  replayed`);
    assert.equal((await ledgerOf(root)).length, 2);

    const unknown = await run(root, ['undo', 'op_nope'], { authorize: HOST });
    assert.equal(unknown.code, 2);
    assert.equal(unknown.env.error.code, 'op-not-found');
    const noArg = await run(root, ['undo'], { authorize: HOST });
    assert.equal(noArg.code, 2);
    assert.equal(noArg.env.error.code, 'invalid-arguments');

    /* conflicting later edit of a field the operation changed: undo-blocked exit 4, nothing overwritten */
    const conflict = await setup();
    roots.push(conflict.root);
    await writeOps(conflict.root, 'move.json', MOVE_FACE);
    assert.equal((await run(conflict.root, ['propose', 'tr1', '--ops', 'move.json', '--candidate-id', 'cMove'])).code, 0);
    assert.equal((await run(conflict.root, ['commit', 'cMove', '--op-id', 'op_u2'], { authorize: HOST })).code, 0);
    const committedText = await readFile(join(conflict.root, 'film.html'), 'utf8');
    const humanValue = applyOps(structuredClone(readFilmFile(committedText).value), [{ op: 'props', edits: [{ clip: 'face', prop: 'at', value: 7 }] }]);
    const humanHtml = filmHtml(humanValue, committedText);
    await writeFile(join(conflict.root, 'film.html'), humanHtml);
    const blocked = await run(conflict.root, ['undo', 'op_u2'], { authorize: HOST });
    assert.equal(blocked.code, 4);
    assert.equal(blocked.env.error.code, 'undo-blocked');
    assert.equal(blocked.env.error.details.irreversible, true);
    assert.equal(blocked.env.error.details.opId, 'op_u2');
    assert.ok(Array.isArray(blocked.env.error.details.blocked) && blocked.env.error.details.blocked.length > 0);
    assert.equal(await readFile(join(conflict.root, 'film.html'), 'utf8'), humanHtml);
    assert.equal((await ledgerOf(conflict.root)).length, 1);

    /* explicit base hash conflicts with a changed film; custom new op id is honoured */
    const other = await setup();
    roots.push(other.root);
    await writeOps(other.root, 'move.json', MOVE_FACE);
    assert.equal((await run(other.root, ['propose', 'tr1', '--ops', 'move.json', '--candidate-id', 'cMove'])).code, 0);
    assert.equal((await run(other.root, ['commit', 'cMove', '--op-id', 'op_u3'], { authorize: HOST })).code, 0);
    const stale = await run(other.root, ['undo', 'op_u3', '--base-hash', `sha256:${'0'.repeat(64)}`], { authorize: HOST });
    assert.equal(stale.code, 3);
    assert.equal(stale.env.error.code, 'base-stale');
    const custom = await run(other.root, ['undo', 'op_u3', '--op-id', 'myundo', '--note', 'revert'], { authorize: HOST });
    assert.equal(custom.code, 0, JSON.stringify(custom.env?.error));
    assert.equal(custom.env.data.opId, 'myundo');
    assert.equal(custom.env.data.undoOf, 'op_u3');
    const otherLedger = await ledgerOf(other.root);
    assert.equal(otherLedger.length, 2);
    assert.equal(otherLedger[1].opId, 'myundo');
    assert.equal(otherLedger[1].undoOf, 'op_u3');
    assert.equal(otherLedger[1].note, 'revert');
  } finally {
    for (const root of roots) await rm(root, { recursive: true, force: true });
  }
});

test('host-client routing: commit and replay send the complete body to Studio, undo uses edit/undo, no local writes', async () => {
  const { root, taskId } = await setup();
  try {
    await writeOps(root, 'move.json', MOVE_FACE);
    assert.equal((await run(root, ['propose', 'tr1', '--ops', 'move.json', '--candidate-id', 'cMove'])).code, 0);
    const requests = [];
    let commits = 0;
    const hostMeta = { product: 'openfilm-studio', origin: 'http://127.0.0.1:4747', projectId: 'p1' };
    const client = {
      async request(route, body) {
        requests.push({ route, body: structuredClone(body) });
        if (route.startsWith('auto-edit/tasks/') && route.endsWith('/commit')) {
          commits += 1;
          return {
            ok: true, schema: 'openfilm.auto-edit/1', command: 'trial commit', status: 'ok',
            data: {
              ok: true, version: 1, kind: 'commit', taskId, candidateId: body.candidateId, opId: body.opId, state: 'committed',
              replayed: commits > 1, filmHash: BASE_HASH, filmRev: filmRevOf(BASE_HASH), rev: filmRevOf(BASE_HASH),
              candidateBaseHash: BASE_HASH, warnings: [], host: hostMeta,
            },
            host: hostMeta, warnings: [], nextActions: [],
          };
        }
        if (route === 'auto-edit/edit/undo') {
          return {
            ok: true, schema: 'openfilm.auto-edit/1', command: 'trial undo', status: 'ok',
            data: {
              ok: true, version: 1, kind: 'undo', undoOf: body.undoOf, opId: body.newOpId ?? `undo:${body.undoOf}`,
              filmHash: BASE_HASH, filmRev: filmRevOf(BASE_HASH), rev: filmRevOf(BASE_HASH), replayed: false,
              warnings: [], host: hostMeta,
            },
            host: hostMeta, warnings: [], nextActions: [],
          };
        }
        throw new Error(`unexpected route ${route}`);
      },
    };

    /* commit: default baseHash comes from the candidate; the CLI never commits locally */
    const committed = await run(root, ['commit', 'cMove', '--op-id', 'op_host_c1', '--note', 'ship it'], { hostClient: client });
    assert.equal(committed.code, 0, JSON.stringify(committed.env?.error));
    assert.equal(committed.env.schema, 'openfilm.cli-result/2');
    assert.equal(committed.env.data.familySchema, TRIAL_SCHEMA);
    assert.equal(committed.env.command, 'trial commit');
    assert.equal(committed.env.ok, true);
    assert.equal(committed.env.data.candidateId, 'cMove');
    assert.equal(committed.env.data.opId, 'op_host_c1');
    assert.equal(committed.env.data.state, 'committed');
    assert.equal(committed.env.data.replayed, false);
    assert.equal(committed.env.data.host.product, 'openfilm-studio');
    assert.equal(requests.length, 1);
    assert.equal(committed.env.data.taskId, taskId);
    assert.equal(requests[0].route, `auto-edit/tasks/${taskId}/commit`);
    assert.deepEqual(requests[0].body, {
      candidateId: 'cMove', baseHash: BASE_HASH, opId: 'op_host_c1', note: 'ship it',
    });
    assert.equal((await filmOf(root)).hash, BASE_HASH);
    assert.equal((await ledgerOf(root)).length, 0);
    assert.equal((await run(root, ['status', 'tr1'])).env.data.status, 'active');

    /* replay: the same complete body goes back to the commit route and Studio reports replayed */
    const replay = await runText(root, ['commit', 'cMove', '--op-id', 'op_host_c1', '--note', 'ship it'], { hostClient: client });
    assert.equal(replay.code, 0, JSON.stringify(replay.err));
    assert.equal(replay.out[0], `committed cMove as op_host_c1  rev ${filmRevOf(BASE_HASH)}  replayed`);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].route, requests[0].route);
    assert.deepEqual(requests[1].body, requests[0].body);
    assert.equal((await ledgerOf(root)).length, 0);

    /* undo: a factory hostClient routes to edit/undo with the trial.undo action and options */
    const undone = await run(root, [
      'undo', 'op_host_c1', '--op-id', 'undo_host', '--base-hash', BASE_HASH, '--confirm', 'tok_1', '--note', 'revert',
      '--task-id', 'task_1', '--candidate-id', 'cand_1',
    ], { hostClient: async () => client });
    assert.equal(undone.code, 0, JSON.stringify(undone.env?.error));
    assert.equal(undone.env.command, 'trial undo');
    assert.equal(undone.env.data.kind, 'undo');
    assert.equal(undone.env.data.undoOf, 'op_host_c1');
    assert.equal(undone.env.data.opId, 'undo_host');
    assert.equal(undone.env.data.replayed, false);
    assert.equal(requests.length, 3);
    assert.equal(requests[2].route, 'auto-edit/edit/undo');
    assert.deepEqual(requests[2].body, {
      action: 'trial.undo', undoOf: 'op_host_c1', newOpId: 'undo_host', baseHash: BASE_HASH, confirm: 'tok_1', note: 'revert',
      taskId: 'task_1', candidateId: 'cand_1',
    });
    assert.equal((await filmOf(root)).hash, BASE_HASH);
    assert.equal((await ledgerOf(root)).length, 0);

    /* --confirm is forwarded verbatim to the Studio commit route so the host can verify the token */
    const confirmed = await run(root, ['commit', 'cMove', '--op-id', 'op_host_c2', '--confirm', 'tok_confirm'], { hostClient: client });
    assert.equal(confirmed.code, 0, JSON.stringify(confirmed.env?.error));
    assert.equal(requests.length, 4);
    assert.deepEqual(requests[3].body, {
      candidateId: 'cMove', baseHash: BASE_HASH, opId: 'op_host_c2', confirm: 'tok_confirm',
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('host-client routing: commit/undo denials keep typed reasons and add host hints without writes', async () => {
  const { root } = await setup();
  try {
    await writeOps(root, 'move.json', MOVE_FACE);
    assert.equal((await run(root, ['propose', 'tr1', '--ops', 'move.json', '--candidate-id', 'cMove'])).code, 0);
    const routes = [];
    const denied = {
      async request(route, body) {
        routes.push({ route, body });
        throw new AutoEditError('authorization-required', 'copilot mode requires a person', {
          exitCode: 4, where: 'authorize',
          data: { code: 'authorization-required', reason: 'copilot-mode-human-required', nextActions: ['request-approval'] },
        });
      },
    };
    const commitDenied = await runText(root, ['commit', 'cMove', '--op-id', 'op_deny_1'], { hostClient: denied });
    assert.equal(commitDenied.code, 4);
    assert.ok(routes[0].route.startsWith('auto-edit/tasks/'));
    assert.ok(commitDenied.err.some((line) => /authorization-required/.test(line)));
    assert.ok(commitDenied.err.some((line) => /request approval in Studio/.test(line)));
    assert.equal((await filmOf(root)).hash, BASE_HASH);
    assert.equal((await ledgerOf(root)).length, 0);

    const undoDenied = await run(root, ['undo', 'op_host_c1'], { hostClient: denied });
    assert.equal(undoDenied.code, 4);
    assert.equal(routes[1].route, 'auto-edit/edit/undo');
    assert.equal(undoDenied.env.error.code, 'authorization-required');
    assert.equal(undoDenied.env.error.details.reason, 'copilot-mode-human-required');
    assert.equal(undoDenied.env.ok, false);
    assert.equal((await filmOf(root)).hash, BASE_HASH);
    assert.equal((await ledgerOf(root)).length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('T15 trial list without trialId lists all trials, filters by --task-id, and returns candidates under data', async () => {
  const { root, taskId } = await setup();
  try {
    await writeOps(root, 'a.json', OPS_A);
    await writeOps(root, 'b.json', OPS_B);
    assert.equal((await run(root, ['propose', 'tr1', '--ops', 'a.json', '--candidate-id', 'cA'])).code, 0);
    assert.equal((await run(root, ['create', '--task', taskId, '--base-hash', BASE_HASH, '--trial-id', 'tr2'])).code, 0);
    assert.equal((await run(root, ['propose', 'tr2', '--ops', 'b.json', '--candidate-id', 'cB'])).code, 0);

    const all = await run(root, ['list']);
    assert.equal(all.code, 0, JSON.stringify(all.env?.error));
    assert.equal(all.env.command, 'trial list');
    assert.equal(all.env.data.familySchema, TRIAL_SCHEMA);
    assert.equal(all.env.data.count, 2);
    assert.equal(all.env.data.trialId, null);
    assert.deepEqual(all.env.data.candidates.map((c) => c.candidateId).sort(), ['cA', 'cB']);
    assert.deepEqual(all.env.data.candidates.map((c) => c.trialId).sort(), ['tr1', 'tr2']);
    for (const c of all.env.data.candidates) assert.ok(c.trialId);

    const filtered = await run(root, ['list', '--task-id', taskId]);
    assert.equal(filtered.code, 0);
    assert.equal(filtered.env.data.count, 2);

    const only = await run(root, ['list', 'tr2', '--task-id', taskId]);
    assert.equal(only.code, 0);
    assert.deepEqual(only.env.data.candidates.map((c) => c.candidateId), ['cB']);
    assert.equal(only.env.data.trialId, 'tr2');

    const humanAll = await runText(root, ['list']);
    assert.equal(humanAll.code, 0, humanAll.err.join('\n'));
    const humanLines = humanAll.out.join('\n').split('\n');
    assert.equal(humanLines.length, 2);
    assert.match(humanLines[0], /^tr[12]  c[AB]  proposed  [0-9a-f]{16}$/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('T15 trial refresh is idempotent by default and supports --new-revision --reason', async () => {
  const { root } = await setup();
  try {
    await writeOps(root, 'a.json', OPS_A);
    assert.equal((await run(root, ['propose', 'tr1', '--ops', 'a.json', '--candidate-id', 'cA'])).code, 0);
    const newerValue = applyOps(structuredClone(sampleValue), [{ op: 'props', edits: [{ clip: 'a2', prop: 'volume', value: 0.5 }] }]);
    const newerText = filmHtml(newerValue, BASE_HTML);
    await writeFile(join(root, 'film.html'), newerText);

    const first = await run(root, ['refresh', 'cA']);
    assert.equal(first.code, 0, JSON.stringify(first.env?.error));
    assert.match(first.env.data.candidateId, /^c_[0-9a-f]{12}$/);
    assert.equal(first.env.data.replayed, false);
    assert.equal(first.env.data.previousCandidateId, 'cA');
    const second = await run(root, ['refresh', 'cA']);
    assert.equal(second.code, 0, JSON.stringify(second.env?.error));
    assert.equal(second.env.data.candidateId, first.env.data.candidateId);
    assert.equal(second.env.data.replayed, true);
    const humanReplay = await runText(root, ['refresh', 'cA']);
    assert.equal(humanReplay.code, 0);
    assert.match(humanReplay.out[0], new RegExp(`^candidate ${first.env.data.candidateId} replayed from cA \\(base `));

    const missingReason = await run(root, ['refresh', 'cA', '--new-revision']);
    assert.equal(missingReason.code, 2);
    assert.equal(missingReason.env.error.code, 'invalid-arguments');
    const emptyReason = await run(root, ['refresh', 'cA', '--new-revision', '--reason', '   ']);
    assert.equal(emptyReason.code, 2);
    assert.equal(emptyReason.env.error.code, 'invalid-arguments');

    const r1 = await run(root, ['refresh', 'cA', '--new-revision', '--reason', 'recompute framing']);
    assert.equal(r1.code, 0, JSON.stringify(r1.env?.error));
    assert.notEqual(r1.env.data.candidateId, first.env.data.candidateId);
    assert.equal(r1.env.data.refreshReason, 'recompute framing');
    assert.equal(r1.env.data.refreshRevision, 1);
    assert.equal(r1.env.data.parentCandidateId, 'cA');
    const r1Again = await run(root, ['refresh', 'cA', '--new-revision', '--reason', 'recompute framing']);
    assert.equal(r1Again.code, 0);
    assert.equal(r1Again.env.data.candidateId, r1.env.data.candidateId);
    assert.equal(r1Again.env.data.replayed, true);
    assert.equal(r1Again.env.data.refreshRevision, 1);
    const r2 = await run(root, ['refresh', 'cA', '--new-revision', '--reason', 'second opinion']);
    assert.equal(r2.code, 0, JSON.stringify(r2.env?.error));
    assert.notEqual(r2.env.data.candidateId, r1.env.data.candidateId);
    assert.equal(r2.env.data.refreshRevision, 2);
    assert.equal(r2.env.data.parentCandidateId, 'cA');

    const listed = await run(root, ['list', 'tr1']);
    assert.equal(listed.code, 0);
    assert.equal(listed.env.data.candidates.length, 4);
  } finally { await rm(root, { recursive: true, force: true }); }
});
