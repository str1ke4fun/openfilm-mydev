import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { filmHtml } from './film-doc.mjs';
import { planCommand } from './plan.mjs';

const now = () => new Date().toISOString();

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
  assert.equal((await run(['check', good, '--coverage'])).lines.join('\n'), 'coverage not implemented');
  assert.equal((await run(['check', good, '--coverage'])).code, 1);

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
