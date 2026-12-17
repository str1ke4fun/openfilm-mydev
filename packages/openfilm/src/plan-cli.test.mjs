import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { filmHtml } from './film-doc.mjs';
import { planCommand } from './plan.mjs';
import { planCli } from './plan-cli.mjs';
import { DEFAULT_BUDGET, autonomySettingsHash, writeAutonomy } from './auto-edit/autonomy.mjs';

const now = () => new Date().toISOString();
const FIXED = '2026-12-17T00:00:00.000Z';
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function project(t, { plan } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'openfilm-plan-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.film'), { recursive: true });
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(join(dir, 'assets', 'a.mp4'), 'a');
  writeFileSync(join(dir, 'film.html'), filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [{ id: 'c1', src: 'assets/a.mp4' }] }] }));
  if (plan) writeFileSync(join(dir, '.film', 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
  return dir;
}

const plan = (over = {}) => ({
  schema: 'openfilm.plan/0', revision: 1, status: 'pending', createdAt: now(), updatedAt: now(),
  brief: { goal: 'cut a trailer' }, ...over,
});

const run = (args, options = {}) => planCommand(args, options);

/** Run `planCli` capturing out/err; `env` defaults to `{}` so the test never sees OPENFILM_* from the runner. */
async function cli(args, io = {}) {
  const out = [];
  const err = [];
  const code = await planCli(args, {
    cwd: io.cwd,
    env: io.env ?? {},
    tty: io.tty, stdinTTY: io.stdinTTY, stdoutTTY: io.stdoutTTY,
    host: io.host, makeHost: io.makeHost, probe: io.probe, now: io.now,
    out: (line) => out.push(line), err: (line) => err.push(line),
  });
  const text = out.join('\n');
  return { code, out, err, text, errorText: err.join('\n'), json: () => JSON.parse(text) };
}

/** Assert a successful result with the error text in the failure message. */
function ok(result, label = '') {
  assert.equal(result.code, 0, `${label}exit ${result.code}: ${result.errorText}${result.text}`);
}

/** Write one evidence set `.film/analysis/<sha>/<cap>/<file>` for a source (SPEC-026 evidence layout). */
function evidence(dir, sha, cap, records, { duration = 4, file = 'p.v1.json' } = {}) {
  const folder = join(dir, '.film', 'analysis', sha, cap);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, file), JSON.stringify({ schema: 'evidence/0', source: { sha256: sha, duration }, version: 1, records, relations: [] }));
}

const REF_SHOTS = [{ index: 0, start: 0, end: 1 }, { index: 1, start: 1, end: 2.5 }, { index: 2, start: 2.5, end: 4 }];
const REF_CUTS = [{ t: 1, kind: 'cut', refined: false }, { t: 2.5, kind: 'cut', refined: false }];
const refMotion = () => [
  { evidenceId: 'm0', cap: 'motion', target: { type: 'shot', shot: 0, t0: 0, t1: 1 }, paramsHash: 'p', confidence: 'estimated', l: { movement: 'static' }, warnings: [] },
  { evidenceId: 'm1', cap: 'motion', target: { type: 'shot', shot: 1, t0: 1, t1: 2.5 }, paramsHash: 'p', confidence: 'estimated', l: { movement: 'push-in' }, warnings: [] },
  { evidenceId: 'm2', cap: 'motion', target: { type: 'shot', shot: 2, t0: 2.5, t1: 4 }, paramsHash: 'p', confidence: 'estimated', l: { movement: 'pan' }, warnings: [] },
];
const refBeatGrid = () => ({ evidenceId: 'b0', cap: 'beatGrid', paramsHash: 'p', confidence: 'exact', m: { bpm: 120, beats: [0.5, 1.5, 2.0, 3.0] }, l: {}, warnings: [] });

/**
 * A project with a 4 s reference at assets/ref.mp4, its cards entry, and shots/motion/beatGrid evidence. Any
 * capability can be set to `null` to leave it missing.
 */
function refProject(t, options = {}) {
  const { shots = REF_SHOTS, cuts = REF_CUTS, shotWarnings = [], motion = refMotion(), beatGrid = refBeatGrid(), tempo = null } = options;
  const dir = project(t);
  const bytes = 'reference-bytes';
  writeFileSync(join(dir, 'assets', 'ref.mp4'), bytes);
  const refSha = sha256(bytes);
  writeFileSync(join(dir, '.film', 'cards.json'), JSON.stringify({
    schema: 'cards-index/0', version: 1,
    media: { 'assets/ref.mp4': { fp: 'fp-ref', sha256: refSha, size: bytes.length, mtime: 1, kind: 'video', duration: 4, origin: 'reference', state: 'indexed' } },
  }));
  if (shots) {
    evidence(dir, refSha, 'shots', [{ evidenceId: 'src:shots:p', cap: 'shots', target: { type: 'source' }, paramsHash: 'p', method: 'test', confidence: 'exact', m: { shots, cuts }, l: {}, warnings: shotWarnings }], { duration: 4 });
  }
  if (motion) evidence(dir, refSha, 'motion', motion, { duration: 4 });
  if (beatGrid) evidence(dir, refSha, 'beatGrid', [beatGrid], { duration: 4 });
  if (tempo) evidence(dir, refSha, 'tempo', [tempo], { duration: 4 });
  return { dir, refSha };
}

test('plan alone and --help print the help as a finished command', async () => {
  const alone = await run([], { run: 'npx openfilm@latest' });
  assert.equal(alone.code, 0);
  assert.match(alone.lines.join('\n'), /npx openfilm@latest plan show\|check\|answer\|approve\|reject/);
  const help = await run(['show', '--help']);
  assert.equal(help.code, 0);
  assert.match(help.lines.join('\n'), /openfilm plan/);
});

test('show: no plan is not an error; a broken plan is', async (t) => {
  const empty = project(t);
  const none = await run(['show', empty]);
  assert.equal(none.code, 0);
  assert.equal(none.lines.join('\n'), 'no plan');

  writeFileSync(join(empty, '.film', 'plan.json'), '{ broken');
  const broken = await run(['show', empty]);
  assert.equal(broken.code, 1);
  assert.match(broken.lines.join('\n'), /plan: invalid/);

  const good = project(t, { plan: plan() });
  const shown = await run(['show', good]);
  assert.equal(shown.code, 0);
  assert.match(shown.lines.join('\n'), /plan: pending/);
  assert.match(shown.lines.join('\n'), /goal: cut a trailer/);

  const json = await run(['show', good, '--json']);
  const view = JSON.parse(json.lines.join('\n'));
  assert.equal(view.ok, true);
  assert.equal(view.status, 'pending');
  assert.equal(view.revision, 1);
});

test('check: errors exit 1, a stale plan exits 1, a clean plan exits 0, --coverage is honest', async (t) => {
  const good = project(t, { plan: plan() });
  assert.equal((await run(['check', good])).code, 0);
  const cov = await run(['check', good, '--coverage']);
  assert.equal(cov.code, 0, cov.stderr?.join('\n'));
  assert.match(cov.lines.join('\n'), /coverage: ok/);
  const covJson = await run(['check', good, '--coverage', '--json']);
  assert.equal(covJson.code, 0);
  assert.deepEqual(JSON.parse(covJson.lines.join('\n')), {
    slots: { total: 0, filled: 0, skipped: 0, empty: 0 },
    duration: { target: 0, planned: 0, delta: 0 },
  });

  const bad = project(t, { plan: plan({ schema: 'wrong' }) });
  assert.equal((await run(['check', bad])).code, 1);

  const stale = project(t, { plan: plan({ baseRev: 'sha256:0000' }) });
  const result = await run(['check', stale]);
  assert.equal(result.code, 1);
  assert.match(result.lines.join('\n'), /expired/);
});

test('answer writes a host decision; --multi writes a list', async (t) => {
  const dir = project(t, { plan: plan({ questions: [{ id: 'q1', header: 'ratio', question: '16:9 or 9:16?', blocking: true }] }) });
  const answered = await run(['answer', 'q1', '16:9', dir]);
  assert.equal(answered.code, 0, answered.stderr?.join('\n'));
  assert.match(answered.lines.join('\n'), /plan: pending/);
  assert.match(answered.lines.join('\n'), /q1 = 16:9 \(host\)/);

  const again = await run(['answer', 'q1', '9:16', dir]);
  assert.equal(again.code, 1);
  assert.match(again.stderr.join('\n'), /already answered/);

  const multi = project(t, { plan: plan({ questions: [{ id: 'q1', header: 'h', question: 'which?', multi: true, blocking: true }] }) });
  const many = await run(['answer', 'q1', 'a,b', multi, '--multi', 'a, b']);
  assert.equal(many.code, 0, many.stderr?.join('\n'));
  assert.match(many.lines.join('\n'), /q1 = a, b \(host\)/);
});

test('approve refuses blocking questions and approves a ready plan; reject --revise notes why', async (t) => {
  const blocked = project(t, { plan: plan({ questions: [{ id: 'q1', header: 'h', question: 'q?', blocking: true }] }) });
  const refused = await run(['approve', blocked]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr.join('\n'), /blocking questions/);

  const ready = project(t, { plan: plan() });
  const approved = await run(['approve', ready, '--note', 'go']);
  assert.equal(approved.code, 0, approved.stderr?.join('\n'));
  assert.match(approved.lines.join('\n'), /plan: approved/);

  const rejected = project(t, { plan: plan() });
  const result = await run(['reject', rejected, '--revise', '--reason', 'shorter']);
  assert.equal(result.code, 0, result.stderr?.join('\n'));
  assert.match(result.lines.join('\n'), /plan: rejected/);
  assert.match(result.lines.join('\n'), /plan = revise \(host: shorter\)/);
});

test('a wrong command, an unknown flag and a folder that is not a project are usage errors', async (t) => {
  const dir = project(t);
  const unknown = await run(['dance', dir]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr.join('\n'), /no such command "dance"/);
  const flag = await run(['show', '--nope', dir]);
  assert.equal(flag.code, 2);
  const nowhere = await run(['show', join(dir, 'missing')]);
  assert.equal(nowhere.code, 2);
});

test('the bin routes `openfilm plan show` to the command', async (t) => {
  const dir = project(t, { plan: plan() });
  const bin = resolve(import.meta.dirname, '..', 'bin', 'openfilm.mjs');
  const result = spawnSync(process.execPath, [bin, 'plan', 'show', dir], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /plan: pending/);
});

test('draft --from-ref reads shots, motion and beatGrid evidence into a draft plan without writing', async (t) => {
  const { dir, refSha } = refProject(t);
  const r = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'cut a trailer'], { cwd: dir, now: FIXED });
  ok(r);
  assert.equal(existsSync(join(dir, '.film', 'plan.json')), false, 'draft without --write writes nothing');
  const out = r.json();
  assert.equal(out.ok, true);
  assert.equal(out.wrote, false);
  assert.equal(out.schema, 'openfilm.plan/0');
  assert.equal(out.status, 'draft');
  assert.equal(out.revision, 0);
  assert.equal(out.createdAt, FIXED);
  assert.equal(out.plan.status, 'draft');
  assert.deepEqual(out.brief, { goal: 'cut a trailer', duration: 4 });
  assert.deepEqual(out.reference, {
    path: 'assets/ref.mp4', sha256: refSha, range: [0, 4],
    gate: { version: 1, corpus: 'res-019-wingman' }, scale: { keep: 'count', factor: 1 },
  });
  assert.equal(out.shots.length, 3);
  assert.deepEqual(out.shots.map((s) => s.id), ['s01', 's02', 's03']);
  assert.ok(out.shots.every((s) => s.role === null));
  assert.deepEqual(out.shots[0].slot, { at: 0, duration: 1, motion: 'static', beats: [0.5], flags: [], evidenceIds: ['src:shots:p', 'm0'] });
  assert.deepEqual(out.shots[1].slot, { at: 1, duration: 1.5, motion: 'pushIn', beats: [1.5, 2], flags: [], evidenceIds: ['src:shots:p', 'm1'] });
  assert.deepEqual(out.shots[2].slot, { at: 2.5, duration: 1.5, motion: 'pan', beats: [3], flags: [], evidenceIds: ['src:shots:p', 'm2'] });
  assert.deepEqual(out.unknowns.map((u) => u.what), ['transitions', 'overlays', 'composition', 'embeddedAssets', 'ocr', 'packaging', 'sections', 'role']);
  assert.ok(out.unknowns.every((u) => typeof u.why === 'string' && u.why.length > 0));
  assert.match(out.baseRev, /^sha256:[0-9a-f]{64}$/);
});

test('draft --range clips shots to the range and defaults the target to the range span', async (t) => {
  const { dir } = refProject(t);
  const r = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--range', '1:4', '--goal', 'tail'], { cwd: dir });
  ok(r);
  const out = r.json();
  assert.deepEqual(out.reference.range, [1, 4]);
  assert.deepEqual(out.reference.scale, { keep: 'count', factor: 1 });
  assert.deepEqual(out.brief, { goal: 'tail', duration: 3 });
  assert.deepEqual(out.shots.map((s) => s.id), ['s01', 's02']);
  assert.deepEqual(out.shots[0].slot, { at: 0, duration: 1.5, motion: 'pushIn', beats: [0.5, 1], flags: [], evidenceIds: ['src:shots:p', 'm1'] });
  assert.deepEqual(out.shots[1].slot, { at: 1.5, duration: 1.5, motion: 'pan', beats: [2], flags: [], evidenceIds: ['src:shots:p', 'm2'] });

  const badRange = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--range', '4:1', '--goal', 'g'], { cwd: dir });
  assert.equal(badRange.code, 2);
  assert.equal(badRange.json().error.code, 'usage');
});

test('draft scales slots by the target ratio; keep defaults inside 0.8-1.25 and is required outside', async (t) => {
  const { dir } = refProject(t);
  const scaled = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g', '--duration', '3.2'], { cwd: dir });
  ok(scaled);
  const s = scaled.json();
  assert.deepEqual(s.reference.scale, { keep: 'count', factor: 0.8 });
  assert.deepEqual(s.shots.map((x) => x.slot.at), [0, 0.8, 2]);
  assert.deepEqual(s.shots.map((x) => x.slot.duration), [0.8, 1.2, 1.2]);
  assert.deepEqual(s.shots[0].slot.beats, [0.4]);
  assert.deepEqual(s.shots[1].slot.beats, [1.2, 1.6]);
  assert.deepEqual(s.shots[2].slot.beats, [2.4]);

  const up = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g', '--duration', '5'], { cwd: dir });
  ok(up);
  assert.deepEqual(up.json().reference.scale, { keep: 'count', factor: 1.25 });
  assert.deepEqual(up.json().brief, { goal: 'g', duration: 5 });

  const needKeep = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g', '--duration', '5.1'], { cwd: dir });
  assert.equal(needKeep.code, 2);
  assert.equal(needKeep.json().error.code, 'keep-required');
  assert.equal(needKeep.json().schema, 'openfilm.auto-edit/1');
  assert.equal(needKeep.json().command, 'plan draft');

  const low = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g', '--duration', '2'], { cwd: dir });
  assert.equal(low.code, 2);
  assert.equal(low.json().error.code, 'keep-required');

  const pace = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g', '--duration', '3', '--keep', 'pace'], { cwd: dir });
  ok(pace);
  const p = pace.json();
  assert.deepEqual(p.reference.scale, { keep: 'pace', factor: 0.75 });
  assert.deepEqual(p.shots.map((x) => x.slot.at), [0, 1]);
  assert.deepEqual(p.shots.map((x) => x.slot.duration), [1, 1.5]);
  assert.deepEqual(p.shots[0].slot.beats, [0.5]);
  assert.deepEqual(p.shots[1].slot.beats, [1.5, 2]);

  const paceTight = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g', '--duration', '2', '--keep', 'pace'], { cwd: dir });
  ok(paceTight);
  assert.deepEqual(paceTight.json().shots.map((x) => x.slot.at), [0]);
  assert.deepEqual(paceTight.json().shots.map((x) => x.slot.duration), [1]);

  const count = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g', '--duration', '2', '--keep', 'count'], { cwd: dir });
  ok(count);
  assert.deepEqual(count.json().shots.map((x) => x.slot.duration), [0.5, 0.75, 0.75]);
  assert.deepEqual(count.json().reference.scale, { keep: 'count', factor: 0.5 });

  const badKeep = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g', '--duration', '3', '--keep', 'fast'], { cwd: dir });
  assert.equal(badKeep.code, 2);
  assert.equal(badKeep.json().error.code, 'usage');
});

test('draft --write writes revision 1 and refuses to overwrite without --replace --expected-revision', async (t) => {
  const { dir, refSha } = refProject(t);
  const first = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g', '--write'], { cwd: dir, env: { OPENFILM_AGENT: 'claude' } });
  ok(first);
  const written = first.json();
  assert.equal(written.wrote, true);
  assert.equal(written.revision, 1);
  assert.equal(written.status, 'draft');
  assert.match(written.planHash, /^[0-9a-f]{16}$/);
  const file = join(dir, '.film', 'plan.json');
  assert.equal(existsSync(file), true);
  const onDisk = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(onDisk.revision, 1);
  assert.equal(onDisk.status, 'draft');
  assert.equal(onDisk.reference.sha256, refSha);
  assert.equal(onDisk.shots.length, 3);

  const shown = await cli(['show', dir, '--json'], { cwd: dir });
  ok(shown);
  assert.equal(shown.json().status, 'draft');
  assert.equal(shown.json().revision, 1);
  assert.equal(shown.json().planHash, written.planHash);
  assert.deepEqual(shown.json().preserve, []);

  const again = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g', '--write'], { cwd: dir });
  assert.equal(again.code, 1);
  assert.equal(again.json().error.code, 'plan-exists');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).revision, 1);

  const dry = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g'], { cwd: dir });
  ok(dry);
  assert.equal(dry.json().wrote, false);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).revision, 1);

  const noRev = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g', '--write', '--replace'], { cwd: dir });
  assert.equal(noRev.code, 2);
  assert.equal(noRev.json().error.code, 'usage');

  const stale = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g', '--write', '--replace', '--expected-revision', '0'], { cwd: dir });
  assert.equal(stale.code, 1);
  assert.equal(stale.json().error.code, 'plan-changed');

  const replaced = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g', '--write', '--replace', '--expected-revision', '1'], { cwd: dir });
  ok(replaced);
  assert.equal(replaced.json().revision, 2);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).revision, 2);

  const misplaced = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g', '--expected-revision', '2'], { cwd: dir });
  assert.equal(misplaced.code, 2);
  assert.equal(misplaced.json().error.code, 'usage');
});

test('draft marks flash and merged short shots, and reports beatGrid gaps and tempo ambiguity as unknowns', async (t) => {
  const flashy = refProject(t, {
    shots: [{ index: 0, start: 0, end: 0.08 }, { index: 1, start: 0.08, end: 4 }],
    cuts: [],
    shotWarnings: ['short-shot-merged'],
    motion: [],
    beatGrid: { evidenceId: 'b0', cap: 'beatGrid', paramsHash: 'p', confidence: 'unsupported', m: { bpm: null, beats: [] }, l: {}, warnings: ['no-audio-provider'] },
  });
  const r = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g'], { cwd: flashy.dir });
  ok(r);
  const out = r.json();
  assert.deepEqual(out.shots.map((s) => s.slot.flags), [['flash', 'short-shot-merged'], ['short-shot-merged']]);
  assert.equal('motion' in out.shots[0].slot, false);
  assert.equal('beats' in out.shots[0].slot, false);
  assert.ok(out.shots.every((s) => !('beats' in s.slot)), 'no beats when beatGrid is unsupported');
  const beatUnknown = out.unknowns.find((u) => u.what === 'beatGrid');
  assert.match(beatUnknown.why, /no audio/);
  assert.equal(out.unknowns.length, 9);

  const flashCut = refProject(t, { cuts: [{ t: 1, kind: 'flash' }, { t: 2.5, kind: 'cut' }] });
  const cutR = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g'], { cwd: flashCut.dir });
  ok(cutR);
  assert.deepEqual(cutR.json().shots.map((s) => s.slot.flags), [['flash'], ['flash'], []]);

  const tempo = refProject(t, {
    tempo: { evidenceId: 't0', cap: 'tempo', paramsHash: 'p', confidence: 'estimated', m: { bpm: 120, candidates: [{ bpm: 120, score: 1 }, { bpm: 60, score: 0.7 }], ambiguous: true }, l: {}, warnings: ['tempo-ambiguous'] },
  });
  const tempoR = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g'], { cwd: tempo.dir });
  ok(tempoR);
  const tempoOut = tempoR.json();
  assert.deepEqual(tempoOut.shots[0].slot.beats, [0.5]);
  assert.deepEqual(tempoOut.shots.map((s) => s.slot.beats.length), [1, 2, 1], 'primary BPM beats still fill the slots');
  const tempoUnknown = tempoOut.unknowns.find((u) => u.what === 'beatGrid');
  assert.match(tempoUnknown.why, /octave candidates/);
  assert.match(tempoUnknown.why, /120/);
  assert.match(tempoUnknown.why, /60/);
  assert.equal(tempoOut.unknowns.length, 9);
});

test('draft --no-probe refuses missing evidence; a shots probe failure is fatal without writing; --shots-from recovers', async (t) => {
  const noShots = refProject(t, { shots: null });
  const r0 = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g', '--no-probe', '--write'], { cwd: noShots.dir });
  assert.equal(r0.code, 1);
  assert.equal(r0.json().error.code, 'shots-unavailable');
  assert.equal(r0.json().schema, 'openfilm.auto-edit/1');
  assert.equal(existsSync(join(noShots.dir, '.film', 'plan.json')), false);

  const probeFail = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g', '--write'], {
    cwd: noShots.dir, probe: async () => { throw new Error('ffmpeg missing'); },
  });
  assert.equal(probeFail.code, 1);
  assert.equal(probeFail.json().error.code, 'shots-unavailable');
  assert.match(probeFail.json().error.message, /shots probe failed: ffmpeg missing/);
  assert.equal(existsSync(join(noShots.dir, '.film', 'plan.json')), false);

  const shotsJson = JSON.stringify({ m: { shots: [{ index: 0, start: 0, end: 2 }, { index: 1, start: 2, end: 4 }], cuts: [{ t: 2, kind: 'cut' }] } });
  const recovered = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g', '--no-probe', '--shots-from', shotsJson], { cwd: noShots.dir });
  ok(recovered);
  const rec = recovered.json();
  assert.equal(rec.shots.length, 2);
  assert.deepEqual(rec.shots.map((s) => s.slot.duration), [2, 2]);
  assert.deepEqual(rec.shots.map((s) => s.slot.at), [0, 2]);
  assert.deepEqual(rec.shots[0].slot.beats, [0.5, 1.5]);
  assert.deepEqual(rec.shots[1].slot.beats, [2, 3]);
  assert.equal(rec.reference.scale.factor, 1);

  const noMotion = refProject(t, { motion: null });
  const m = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g', '--no-probe'], { cwd: noMotion.dir });
  assert.equal(m.code, 1);
  assert.equal(m.json().error.code, 'motion-unavailable');

  const noBeat = refProject(t, { beatGrid: null });
  const b = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g', '--no-probe'], { cwd: noBeat.dir });
  assert.equal(b.code, 1);
  assert.equal(b.json().error.code, 'beatgrid-unavailable');

  const beatProbeFail = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g'], {
    cwd: noBeat.dir, probe: async () => { throw new Error('no audio'); },
  });
  ok(beatProbeFail);
  const bpf = beatProbeFail.json();
  assert.ok(bpf.shots.every((s) => !('beats' in s.slot)));
  assert.match(bpf.unknowns.find((u) => u.what === 'beatGrid').why, /beatGrid probe failed: no audio/);
});

test('draft without --from-ref makes an empty draft; usage errors exit 2', async (t) => {
  const dir = project(t);
  const g = await cli(['draft', '--goal', 'make a short', '--duration', '10', '--write'], { cwd: dir });
  ok(g);
  const out = g.json();
  assert.equal(out.wrote, true);
  assert.equal(out.revision, 1);
  assert.equal(out.schema, 'openfilm.plan/0');
  assert.deepEqual(out.brief, { goal: 'make a short', duration: 10 });
  assert.deepEqual(out.shots, []);
  assert.deepEqual(out.unknowns, []);
  assert.equal('reference' in out, false);
  assert.equal(existsSync(join(dir, '.film', 'plan.json')), true);

  const { dir: refDir } = refProject(t);
  const noGoal = await cli(['draft', '--from-ref', 'assets/ref.mp4'], { cwd: refDir });
  assert.equal(noGoal.code, 2);
  assert.equal(noGoal.json().error.code, 'usage');

  const outsidePath = join(tmpdir(), `openfilm-outside-ref-${Date.now()}.mp4`);
  writeFileSync(outsidePath, 'outside');
  t.after(() => rmSync(outsidePath, { force: true }));
  const outside = await cli(['draft', '--from-ref', outsidePath, '--goal', 'g'], { cwd: refDir });
  assert.equal(outside.code, 2);
  assert.equal(outside.json().error.code, 'usage');

  const missingRef = await cli(['draft', '--from-ref', 'assets/nope.mp4', '--goal', 'g'], { cwd: refDir });
  assert.equal(missingRef.code, 2);
  assert.equal(missingRef.json().error.code, 'reference-missing');

  const badDuration = await cli(['draft', '--goal', 'g', '--duration', '0'], { cwd: dir });
  assert.equal(badDuration.code, 2);

  const extraPositional = await cli(['draft', refDir, '--goal', 'g'], { cwd: refDir });
  assert.equal(extraPositional.code, 2);
  assert.equal(extraPositional.json().error.code, 'usage');

  const missingShotsFile = await cli(['draft', '--from-ref', 'assets/ref.mp4', '--goal', 'g', '--no-probe', '--shots-from', 'nope.json'], { cwd: refDir });
  assert.equal(missingShotsFile.code, 2);
  assert.equal(missingShotsFile.json().error.code, 'usage');

  const notProject = mkdtempSync(join(tmpdir(), 'openfilm-not-a-project-'));
  t.after(() => rmSync(notProject, { recursive: true, force: true }));
  const nowhere = await cli(['draft', '--goal', 'g'], { cwd: notProject });
  assert.equal(nowhere.code, 2);
  assert.equal(nowhere.json().error.code, 'usage');
});

/** A project with film clips, six materials (reference, example, a-d), evidence for a.mp4 and a draft plan with slot shots. */
function candidatesProject(t) {
  const dir = project(t);
  writeFileSync(join(dir, 'film.html'), filmHtml({
    stage: { w: 320, h: 180 },
    tracks: [{ clips: [{ id: 'c1', src: 'assets/a.mp4', time: [0, 1] }, { id: 'c2', src: 'assets/d.mp4', time: [0, 6] }] }],
  }));
  for (const name of ['ref', 'ex', 'b', 'c', 'd']) writeFileSync(join(dir, 'assets', `${name}.mp4`), `${name}-bytes`);
  const shas = {};
  const media = {};
  for (const [name, origin, duration] of [['ref', 'reference', 4], ['ex', 'example', 4], ['a', 'found', 6], ['b', 'generated', 6], ['c', 'found', 1], ['d', 'found', 6]]) {
    const bytes = readFileSync(join(dir, 'assets', `${name}.mp4`));
    const sha = sha256(bytes);
    shas[name] = sha;
    media[`assets/${name}.mp4`] = { fp: `fp-${name}`, sha256: sha, size: bytes.length, mtime: 1, kind: 'video', duration, origin, state: 'indexed' };
  }
  writeFileSync(join(dir, '.film', 'cards.json'), JSON.stringify({ schema: 'cards-index/0', version: 1, media }));
  evidence(dir, shas.a, 'motion', [
    { evidenceId: 'mA0', cap: 'motion', target: { type: 'shot', shot: 0, t0: 0, t1: 2 }, l: { movement: 'push-in' } },
    { evidenceId: 'mA1', cap: 'motion', target: { type: 'shot', shot: 1, t0: 2, t1: 4 }, l: { movement: 'static' } },
    { cap: 'motion', target: { type: 'shot', shot: 2, t0: 4, t1: 6 }, l: { movement: 'pan' } },
  ], { duration: 6 });
  evidence(dir, shas.a, 'range.shots', [{ evidenceId: 'rA', cap: 'range.shots', m: { shots: [{ start: 1, end: 3 }, { start: 4, end: 6 }] }, l: {}, warnings: [] }], { duration: 6 });
  evidence(dir, shas.a, 'range.proposal', [
    { evidenceId: 'p1', cap: 'range.proposal', target: { type: 'range', t0: 0, t1: 2 }, paramsHash: 'p1', l: { id: 'p1', range: { t0: 0, t1: 2 } } },
    { evidenceId: 'p2', cap: 'range.proposal', target: { type: 'range', t0: 2, t1: 4 }, paramsHash: 'p2', l: { id: 'p2', range: { t0: 2, t1: 4 } } },
  ], { duration: 6 });
  writeFileSync(join(dir, '.film', 'proposals.json'), JSON.stringify({
    schema: 'range-proposal-index/0',
    proposals: {
      p1: { proposalId: 'p1', status: 'confirmed', derivedIds: [], updatedAt: now() },
      p2: { proposalId: 'p2', status: 'proposed', derivedIds: [], updatedAt: now() },
    },
  }));
  const candPlan = {
    schema: 'openfilm.plan/0', revision: 1, status: 'draft', createdAt: now(), updatedAt: now(), goal: 'candidates',
    brief: { goal: 'candidates' },
    shots: [
      { id: 's01', role: null, slot: { at: 0, duration: 2, motion: 'pushIn', flags: [], evidenceIds: [] } },
      { id: 's02', role: null, slot: { at: 2, duration: 2, flags: [], evidenceIds: [] } },
      { id: 's03', role: null, slot: { at: 4, duration: 2, motion: 'pan' }, skip: { why: 'no source yet' } },
    ],
  };
  writeFileSync(join(dir, '.film', 'plan.json'), `${JSON.stringify(candPlan, null, 2)}\n`);
  return { dir, shas };
}

test('candidates: confirmed, shot ranges and whole clips scored; reference, used and short excluded', async (t) => {
  const { dir } = candidatesProject(t);
  const host = { media: async () => [], madeOf: () => undefined };
  const r = await cli(['candidates', 's01', '--json'], { cwd: dir, host });
  ok(r);
  const out = r.json();
  assert.equal(out.ok, true);
  assert.equal(out.slot, 's01');
  assert.deepEqual(out.need, { duration: 2, motion: 'pushIn' });
  assert.deepEqual(out.excluded, { reference: 2, used: 1, tooShort: 1 });
  assert.deepEqual(out.candidates.map((c) => [c.source, c.range, c.score]), [
    ['assets/a.mp4', [0, 2], 0.9],
    ['assets/a.mp4', [1, 3], 0.5],
    ['assets/a.mp4', [4, 6], 0.4],
    ['assets/b.mp4', [0, 6], 0.2333],
    ['assets/a.mp4', [0, 6], 0.2],
  ]);
  const [p1, shot13, shot46, wholeB, wholeA] = out.candidates;
  assert.deepEqual(p1.parts, { durationFit: 1, confirmedRange: 1, motion: 1, unused: 0, semantic: null });
  assert.deepEqual(p1.evidenceIds, ['p1', 'mA0']);
  assert.deepEqual(shot13.parts, { durationFit: 1, confirmedRange: 0, motion: 0.5, unused: 0, semantic: null });
  assert.deepEqual(shot13.evidenceIds, ['rA', 'mA0', 'mA1']);
  assert.deepEqual(shot46.parts, { durationFit: 1, confirmedRange: 0, motion: 0, unused: 0, semantic: null });
  assert.deepEqual(shot46.evidenceIds, ['rA']);
  assert.deepEqual(wholeB.parts, { durationFit: 0.3333, confirmedRange: 0, motion: 0, unused: 1, semantic: null });
  assert.deepEqual(wholeA.parts, { durationFit: 0.3333, confirmedRange: 0, motion: 0.3333, unused: 0, semantic: null });
  assert.ok(out.candidates.every((c) => c.parts.semantic === null));
  assert.ok(!out.candidates.some((c) => c.range[0] === 2 && c.range[1] === 4), 'a proposed-only range is not a candidate');

  const limited = await cli(['candidates', 's01', '--limit', '2', '--json'], { cwd: dir, host });
  ok(limited);
  assert.equal(limited.json().candidates.length, 2);
  assert.deepEqual(limited.json().excluded, { reference: 2, used: 1, tooShort: 1 });

  const noMotion = await cli(['candidates', 's02', '--json'], { cwd: dir, host });
  ok(noMotion);
  assert.deepEqual(noMotion.json().need, { duration: 2, motion: null });
  assert.deepEqual(noMotion.json().candidates[0].parts, { durationFit: 1, confirmedRange: 1, motion: 1, unused: 0, semantic: null });
  assert.equal(noMotion.json().candidates[0].score, 0.9);
});

test('candidates: human output, missing or invalid plan, unknown slot and bad limit exit 2', async (t) => {
  const { dir } = candidatesProject(t);
  const host = { media: async () => [], madeOf: () => undefined };
  const human = await cli(['candidates', 's01'], { cwd: dir, host });
  ok(human);
  assert.match(human.text, /slot s01: need 2s pushIn/);
  assert.match(human.text, /0\.9000\s+assets\/a\.mp4 \[0:2\]/);
  assert.match(human.text, /excluded: 2 reference\/example, 1 used, 1 too short/);

  const emptyDir = project(t);
  const missing = await cli(['candidates', 's01', '--json'], { cwd: emptyDir, host });
  assert.equal(missing.code, 2);
  assert.equal(missing.json().error.code, 'no-plan');
  assert.equal(missing.json().command, 'plan candidates');

  const badSlot = await cli(['candidates', 'nope', '--json'], { cwd: dir, host });
  assert.equal(badSlot.code, 2);
  assert.equal(badSlot.json().error.code, 'no-slot');

  const badLimit = await cli(['candidates', 's01', '--limit', '0'], { cwd: dir, host });
  assert.equal(badLimit.code, 2);

  const noSlotArg = await cli(['candidates'], { cwd: dir, host });
  assert.equal(noSlotArg.code, 2);

  const broken = project(t, { plan: plan({ schema: 'wrong' }) });
  const invalid = await cli(['candidates', 's01', '--json'], { cwd: broken, host });
  assert.equal(invalid.code, 2);
  assert.equal(invalid.json().error.code, 'plan-invalid');

  const notProject = mkdtempSync(join(tmpdir(), 'openfilm-not-a-project-'));
  t.after(() => rmSync(notProject, { recursive: true, force: true }));
  const nowhere = await cli(['candidates', 's01', '--json'], { cwd: notProject, host });
  assert.equal(nowhere.code, 2);
  assert.equal(nowhere.json().error.code, 'usage');
});

test('check --coverage reports filled, skipped and empty slots and applies the 0.5 s / 3% rules', async (t) => {
  const mk = (slots, brief) => plan({ brief: { goal: 'g', ...(brief ?? {}) }, shots: slots });
  const dirA = project(t, {
    plan: mk([
      { id: 's01', role: null, source: 'assets/a.mp4', range: [0, 2], slot: { at: 0, duration: 2 } },
      { id: 's02', role: null, source: 'assets/a.mp4', range: [0, 2], slot: { at: 2, duration: 3 } },
      { id: 's03', role: null, slot: { at: 5, duration: 1 }, skip: { why: 'no source' } },
    ], { duration: 5 }),
  });
  const r = await cli(['check', dirA, '--coverage', '--json'], { cwd: dirA });
  ok(r);
  assert.deepEqual(r.json(), { slots: { total: 3, filled: 2, skipped: 1, empty: 0 }, duration: { target: 5, planned: 5, delta: 0 } });

  const human = await cli(['check', dirA, '--coverage'], { cwd: dirA });
  ok(human);
  assert.match(human.text, /coverage: ok — slots 2\/3 filled, 1 skipped, 0 empty/);
  assert.match(human.text, /duration: planned 5s of 5s \(delta \+0s\)/);

  const withTarget = (target, duration) => project(t, {
    plan: mk([{ id: 's01', role: null, source: 'assets/a.mp4', range: [0, 2], slot: { at: 0, duration } }], { duration: target }),
  });
  assert.equal((await cli(['check', withTarget(10, 10.5), '--coverage', '--json'])).code, 0, '10.5 of 10 is within 0.5 s');
  const over = await cli(['check', withTarget(10, 10.51), '--coverage', '--json'], { cwd: '.' });
  assert.equal(over.code, 1);
  assert.equal(over.json().duration.delta, 0.51);
  assert.equal((await cli(['check', withTarget(100, 103), '--coverage', '--json'])).code, 0, '103 of 100 is within 3%');
  assert.equal((await cli(['check', withTarget(100, 103.01), '--coverage', '--json'])).code, 1);

  const draft = project(t, {
    plan: plan({ status: 'draft', brief: { goal: 'g', duration: 4 }, shots: [
      { id: 's01', role: null, slot: { at: 0, duration: 2 } },
      { id: 's02', role: null, source: 'assets/a.mp4', range: [0, 2], slot: { at: 2, duration: 2 } },
    ] }),
  });
  const empty = await cli(['check', draft, '--coverage', '--json'], { cwd: draft });
  assert.equal(empty.code, 1);
  assert.deepEqual(empty.json(), { slots: { total: 2, filled: 1, skipped: 0, empty: 1 }, duration: { target: 4, planned: 2, delta: -2 } });

  const none = await cli(['check', project(t), '--coverage', '--json']);
  assert.equal(none.code, 2);
  assert.equal(none.json().error.code, 'no-plan');
  const broken = project(t, { plan: plan({ schema: 'wrong' }) });
  const invalid = await cli(['check', broken, '--coverage', '--json'], { cwd: broken });
  assert.equal(invalid.code, 2);
  assert.equal(invalid.json().error.code, 'plan-invalid');
});

test('decidedBy is inferred: OPENFILM_AGENT is an agent, a terminal is the host, anything else is cli', async (t) => {
  const copilotHash = autonomySettingsHash({ mode: 'copilot', budget: DEFAULT_BUDGET });

  const agentDir = project(t, { plan: plan() });
  const agent = await cli(['approve', agentDir], { cwd: agentDir, env: { OPENFILM_AGENT: 'claude' } });
  ok(agent);
  assert.match(agent.text, /plan: pending/);
  assert.match(agent.text, /plan = approve \(agent\) by agent:claude/);
  const agentDisk = JSON.parse(readFileSync(join(agentDir, '.film', 'plan.json'), 'utf8'));
  assert.equal(agentDisk.decisions.length, 1);
  assert.equal(agentDisk.decisions[0].via, 'agent');
  assert.equal(agentDisk.decisions[0].decidedBy, 'agent:claude');
  assert.deepEqual(agentDisk.decisions[0].policy, { mode: 'copilot', settingsHash: copilotHash });
  const agentView = await cli(['show', agentDir, '--json'], { cwd: agentDir, env: {} });
  ok(agentView);
  assert.equal(agentView.json().status, 'pending');
  assert.equal(agentView.json().effective, null);
  assert.equal(agentView.json().effectiveDecision, null);
  assert.equal(agentView.json().autonomy.mode, 'copilot');
  assert.equal(agentView.json().autonomy.policyRev, null);
  assert.deepEqual(agentView.json().autonomy.spent, { usd: 0, min: 0, reviewRounds: 0, destructiveOps: 0 });
  assert.deepEqual(agentView.json().autonomy.exhausted, []);

  const namedDir = project(t, { plan: plan() });
  const named = await cli(['approve', namedDir], { cwd: namedDir, env: { OPENFILM_AGENT: 'claude', OPENFILM_AGENT_NAME: 'planner' } });
  ok(named);
  assert.equal(JSON.parse(readFileSync(join(namedDir, '.film', 'plan.json'), 'utf8')).decisions[0].decidedBy, 'agent:planner');

  const ttyDir = project(t, { plan: plan() });
  const tty = await cli(['approve', ttyDir], { cwd: ttyDir, env: {}, tty: true });
  ok(tty);
  assert.match(tty.text, /plan: approved/);
  assert.match(tty.text, /plan = approve \(host\)/);
  const ttyDisk = JSON.parse(readFileSync(join(ttyDir, '.film', 'plan.json'), 'utf8'));
  assert.equal(ttyDisk.decisions[0].via, 'host');
  assert.equal(ttyDisk.decisions[0].decidedBy, 'person');
  assert.equal('policy' in ttyDisk.decisions[0], false);
  const ttyView = await cli(['show', ttyDir, '--json'], { cwd: ttyDir, env: {} });
  assert.equal(ttyView.json().status, 'approved');
  assert.equal(ttyView.json().effective.answer, 'approve');

  const cliDir = project(t, { plan: plan() });
  const cliRun = await cli(['approve', cliDir], { cwd: cliDir, env: {}, stdinTTY: false, stdoutTTY: false });
  ok(cliRun);
  assert.match(cliRun.text, /plan: pending/);
  assert.match(cliRun.text, /plan = approve \(agent\) by cli/);
  const cliDisk = JSON.parse(readFileSync(join(cliDir, '.film', 'plan.json'), 'utf8'));
  assert.equal(cliDisk.decisions[0].via, 'agent');
  assert.equal(cliDisk.decisions[0].decidedBy, 'cli');
  assert.equal((await cli(['show', cliDir, '--json'], { cwd: cliDir, env: {} })).json().status, 'pending');

  const bothDir = project(t, { plan: plan() });
  const both = await cli(['approve', bothDir], { cwd: bothDir, env: { OPENFILM_AGENT: 'claude' }, tty: true });
  ok(both);
  assert.equal(JSON.parse(readFileSync(join(bothDir, '.film', 'plan.json'), 'utf8')).decisions[0].decidedBy, 'agent:claude', 'agent env wins over a terminal');

  const flagDir = project(t, { plan: plan() });
  const flag = await cli(['approve', flagDir, '--decided-by', 'agent:me'], { cwd: flagDir, env: {} });
  assert.equal(flag.code, 2);
  assert.match(flag.errorText, /decided-by/);
  assert.equal(existsSync(join(flagDir, '.film', 'plan.json')), true);

  const qDir = project(t, { plan: plan({ questions: [{ id: 'q1', header: 'ratio', question: '16:9 or 9:16?', blocking: true }] }) });
  const qTty = await cli(['answer', 'q1', '16:9', qDir], { cwd: qDir, env: {}, tty: true });
  ok(qTty);
  assert.match(qTty.text, /q1 = 16:9 \(host\)/);
  assert.equal(JSON.parse(readFileSync(join(qDir, '.film', 'plan.json'), 'utf8')).decisions[0].decidedBy, 'person');

  const qAgentDir = project(t, { plan: plan({ questions: [{ id: 'q1', header: 'ratio', question: '16:9 or 9:16?', blocking: true }] }) });
  const qAgent = await cli(['answer', 'q1', '16:9', qAgentDir], { cwd: qAgentDir, env: { OPENFILM_AGENT: 'claude' } });
  ok(qAgent);
  assert.match(qAgent.text, /q1 = 16:9 \(agent\) by agent:claude/);
  const qAgentDisk = JSON.parse(readFileSync(join(qAgentDir, '.film', 'plan.json'), 'utf8'));
  assert.equal(qAgentDisk.decisions[0].decidedBy, 'agent:claude');
});

test('autopilot: an agent approval counts only while settings hash and mode match; OPENFILM_AUTONOMY only downgrades', async (t) => {
  const dir = project(t, { plan: plan() });
  await writeAutonomy(dir, { mode: 'autopilot', budget: { maxDestructiveOps: 2 } });
  const budget = { ...DEFAULT_BUDGET, maxDestructiveOps: 2 };
  const hash = autonomySettingsHash({ mode: 'autopilot', budget });

  const approved = await cli(['approve', dir], { cwd: dir, env: { OPENFILM_AGENT: 'claude' } });
  ok(approved);
  assert.match(approved.text, /plan: approved/);
  const disk = JSON.parse(readFileSync(join(dir, '.film', 'plan.json'), 'utf8'));
  assert.equal(disk.decisions[0].policy.mode, 'autopilot');
  assert.equal(disk.decisions[0].policy.settingsHash, hash);

  const shown = await cli(['show', dir, '--json'], { cwd: dir, env: {} });
  ok(shown);
  const view = shown.json();
  assert.equal(view.status, 'approved');
  assert.equal(view.effective.answer, 'approve');
  assert.equal(view.autonomy.mode, 'autopilot');
  assert.equal(view.autonomy.limits.maxDestructiveOps, 2);
  assert.deepEqual(view.autonomy.spent, { usd: 0, min: 0, reviewRounds: 0, destructiveOps: 0 });
  assert.deepEqual(view.autonomy.exhausted, []);

  const downgraded = await cli(['show', dir, '--json'], { cwd: dir, env: { OPENFILM_AUTONOMY: 'copilot' } });
  ok(downgraded);
  assert.equal(downgraded.json().status, 'pending');
  assert.equal(downgraded.json().effective, null);
  assert.equal(downgraded.json().autonomy.mode, 'copilot');
  assert.deepEqual(downgraded.json().autonomy.spent, { usd: 0, min: 0, reviewRounds: 0, destructiveOps: 0 });
  assert.equal(JSON.parse(readFileSync(join(dir, '.film', 'plan.json'), 'utf8')).decisions.length, 1, 'the decision on disk is untouched');

  const settings = JSON.parse(readFileSync(join(dir, '.film', 'settings.json'), 'utf8'));
  assert.equal(settings.autonomy.mode, 'autopilot');

  await writeAutonomy(dir, { mode: 'copilot' });
  const afterSwitch = await cli(['show', dir, '--json'], { cwd: dir, env: {} });
  assert.equal(afterSwitch.json().status, 'pending', 'switching settings changes the hash and retracts the agent approval');
  assert.equal(afterSwitch.json().autonomy.mode, 'copilot');

  const copilotDir = project(t, { plan: plan() });
  const copilotAgent = await cli(['approve', copilotDir], { cwd: copilotDir, env: { OPENFILM_AGENT: 'claude' } });
  ok(copilotAgent);
  const noUpgrade = await cli(['show', copilotDir, '--json'], { cwd: copilotDir, env: { OPENFILM_AUTONOMY: 'autopilot' } });
  ok(noUpgrade);
  assert.equal(noUpgrade.json().autonomy.mode, 'copilot', 'OPENFILM_AUTONOMY=autopilot cannot upgrade copilot');
  assert.equal(noUpgrade.json().status, 'pending');
});
