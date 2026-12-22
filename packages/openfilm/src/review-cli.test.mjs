import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { ACTIONS, renderHelp } from './auto-edit/command-registry.mjs';
import { reviewCli, REVIEW_CLI_HELP } from './review-cli.mjs';
import { REVIEW_SCHEMA, reviewPath } from './review.mjs';

const BASE_FILM = [
  '<meta name="viewport" content="width=1920, height=1080">',
  '<section>',
  ...[0, 1, 2, 3, 4].map((i) => `  <video id="${'abcde'[i]}" src="${'abcde'[i]}.mp4#t=0,2" at="${i * 2}"></video>`),
  '</section>',
].join('\n');

const OVERLAP_FILM = [
  '<meta name="viewport" content="width=1920, height=1080">',
  '<section>',
  '<video id="a" src="a.mp4#t=0,3" at="0"></video>',
  '<video id="b" src="missing.mp4#t=0,2" at="1"></video>',
  '</section>',
].join('\n');

async function makeProject({ film = BASE_FILM, files = ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4', 'e.mp4'], render = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'of-review-cli-'));
  await mkdir(join(root, '.film'), { recursive: true });
  await writeFile(join(root, 'film.html'), film);
  for (const f of files) {
    await mkdir(join(root, f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '.'), { recursive: true });
    await writeFile(join(root, f), f);
  }
  if (render) await writeFile(join(root, `${basename(root)}.mp4`), 'render');
  return root;
}

function ioFor(cwd) {
  const out = [];
  const err = [];
  return { out, err, io: { cwd, out: (line) => out.push(String(line)), err: (line) => err.push(String(line)) } };
}

/* ── help ────────────────────────────────────────────────────────────────── */

test('help is English, lists every subcommand and flag, and exits 0 in text and --json', async () => {
  const { out, err, io } = ioFor(tmpdir());
  assert.equal(await reviewCli(['--help'], io), 0);
  assert.equal(err.length, 0);
  assert.equal(out.length, 1);
  const help = out[0];
  assert.equal(help, renderHelp('review'));
  assert.match(help, /openfilm review \[options\]/);
  assert.match(help, /review waive <itemId> --reason/);
  assert.match(help, /review unwaive <itemId>/);
  assert.match(help, /review status \[--json\]/);
  for (const flag of ['--ref', '--loudness', '--target', '--no-probe', '--json', '--root']) assert.ok(help.includes(flag), `help lists ${flag}`);
  assert.ok(!/waiver \.\.\./.test(help));
  // help text must not contain CJK characters (public-release audit)
  assert.ok(!/[㐀-鿿]/.test(help), 'help text is English');

  // the exported constant matches what the CLI prints
  out.length = 0;
  await reviewCli(['help'], io);
  assert.equal(out[0], REVIEW_CLI_HELP);

  out.length = 0;
  assert.equal(await reviewCli(['--json', '--help'], io), 0);
  assert.equal(out.length, 1);
  const parsed = JSON.parse(out[0]);
  assert.equal(parsed.schema, 'openfilm.cli-result/2');
  assert.equal(parsed.command, 'review');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.usage, REVIEW_CLI_HELP);
  assert.equal(parsed.data.familySchema, REVIEW_SCHEMA);
});

/* ── run / status ────────────────────────────────────────────────────────── */

test('review --json prints one JSON line with schema openfilm.review/0 and exits 0 even when items fail', async () => {
  const root = await makeProject();
  const { out, err, io } = ioFor(root);
  const code = await reviewCli(['--json', '--no-probe', '--target', 'duration.total=10', '--target', 'format.ratio=9:16'], io);
  assert.equal(code, 0);
  assert.equal(err.length, 0);
  assert.equal(out.length, 1, 'single line');
  assert.ok(!out[0].includes('\n'));
  const r = JSON.parse(out[0]);
  assert.equal(r.schema, 'openfilm.cli-result/2');
  assert.equal(r.ok, true);
  assert.equal(r.command, 'review');
  assert.equal(r.status, 'ok');
  assert.deepEqual(Object.keys(r).sort(), ['command', 'data', 'nextActions', 'ok', 'schema', 'status', 'warnings']);
  assert.equal(r.data.familySchema, REVIEW_SCHEMA);
  assert.equal(r.data.status, 'failing');
  assert.equal(r.data.done.status, 'failing');
  assert.deepEqual(r.data.targets['duration.total'], { value: 10, from: 'cli' });
  assert.deepEqual(r.data.targets['format.ratio'], { value: '9:16', from: 'cli' });
  const dur = r.data.items.find((it) => it.id === 'duration.total');
  assert.equal(dur.status, 'pass');
  const ratio = r.data.items.find((it) => it.id === 'format.ratio');
  assert.equal(ratio.status, 'fail');
  assert.equal(ratio.blocking, true);
  // --no-probe skips the probe-dependent items and writes no analysis cache
  const loud = r.data.items.find((it) => it.id === 'sound.loudness');
  assert.equal(loud.status, 'skip');
  assert.equal(loud.reason, 'no-probe');
  // the CLI wrote .film/review.json
  const disk = JSON.parse(await readFile(reviewPath(root), 'utf8'));
  assert.equal(disk.schema, REVIEW_SCHEMA);
  assert.equal(disk.done.status, 'failing');
});

test('review without a render still exits 0 and reports no-render; the project film.html is never modified', async () => {
  const root = await makeProject({ render: false });
  const before = await readFile(join(root, 'film.html'), 'utf8');
  const { out, io } = ioFor(root);
  const code = await reviewCli(['--json', '--no-probe'], io);
  assert.equal(code, 0);
  assert.equal(out.length, 1);
  const r = JSON.parse(out[0]);
  assert.equal(r.ok, true);
  assert.equal(r.status, 'ok');
  assert.equal(r.data.status, 'no-render');
  assert.equal(r.data.done.status, 'no-render');
  assert.equal(await readFile(join(root, 'film.html'), 'utf8'), before);
});

test('review text mode prints a readable summary ending in a done line; targets persist across runs', async () => {
  const root = await makeProject();
  const { out, err, io } = ioFor(root);
  const code = await reviewCli(['--no-probe', '--target', 'duration.total=10'], io);
  assert.equal(code, 0);
  assert.equal(err.length, 0);
  assert.equal(out.length, 1);
  const text = out[0];
  assert.match(text, /^review openfilm\.review\/0/);
  assert.match(text, /duration\.total/);
  assert.match(text, /done: (done|needs-signoff|failing|stale|no-render|done-with-waivers|not-reviewed)/);
  // --target persists in review.json; a second run without --target reuses it
  out.length = 0;
  await reviewCli(['--json', '--no-probe'], io);
  const second = JSON.parse(out[0]);
  assert.deepEqual(second.data.targets['duration.total'], { value: 10, from: 'cli' });
  assert.equal(second.data.items.find((it) => it.id === 'duration.total').targetFrom, 'cli');
  // `--target item=` deletes the CLI target
  out.length = 0;
  await reviewCli(['--json', '--no-probe', '--target', 'duration.total='], io);
  const third = JSON.parse(out[0]);
  assert.equal(third.data.targets['duration.total'], undefined);
  assert.equal(third.data.items.find((it) => it.id === 'duration.total').status, 'skip');
});

test('review status --json re-derives done.status from disk and works before any review', async () => {
  const root = await makeProject();
  let { out, io } = ioFor(root);
  assert.equal(await reviewCli(['status', '--json'], io), 0);
  let st = JSON.parse(out[0]);
  assert.equal(st.schema, 'openfilm.cli-result/2');
  assert.equal(st.ok, true);
  assert.equal(st.command, 'review status');
  assert.equal(st.status, 'ok');
  assert.equal(st.data.familySchema, REVIEW_SCHEMA);
  assert.equal(st.data.status, 'not-reviewed');
  assert.equal(st.data.review, null);
  assert.deepEqual(st.data.waivers, []);
  assert.equal(st.data.reviewedFilmRev, null);

  out.length = 0;
  await reviewCli(['--json', '--no-probe'], io);
  out.length = 0;
  assert.equal(await reviewCli(['status', '--json'], io), 0);
  st = JSON.parse(out[0]);
  assert.equal(st.status, 'ok');
  assert.equal(st.data.status, 'needs-signoff');
  assert.equal(st.data.mode, 'copilot');
  assert.ok(st.data.filmRev);
  assert.equal(st.data.reviewedFilmRev, st.data.filmRev);
  assert.ok(st.data.review && Array.isArray(st.data.review.items));

  // text mode status
  out.length = 0;
  const text = [];
  const textIo = { cwd: root, out: (l) => text.push(l), err: () => {} };
  assert.equal(await reviewCli(['status'], textIo), 0);
  assert.equal(text.length, 1);
  assert.match(text[0], /review status · film/);
  assert.match(text[0], /done: needs-signoff/);
});

/* ── waive / unwaive ─────────────────────────────────────────────────────── */

test('review waive records an agent proposal and unwaive removes it; both print JSON when asked', async () => {
  const root = await makeProject();
  let { out, err, io } = ioFor(root);
  // create a blocking, waivable fail: 10 s film vs a 12 s CLI target
  assert.equal(await reviewCli(['--json', '--no-probe', '--target', 'duration.total=12'], io), 0);
  out.length = 0;
  assert.equal(await reviewCli(['waive', 'duration.total', '--reason', 'client approved 10 s', '--json'], io), 0);
  assert.equal(err.length, 0);
  assert.equal(out.length, 1);
  const w = JSON.parse(out[0]);
  assert.equal(w.ok, true);
  assert.equal(w.command, 'review waive');
  assert.equal(w.status, 'ok');
  assert.equal(w.data.status, 'failing', 'in copilot an agent waiver is only a proposal');
  assert.equal(w.data.waiver.item, 'duration.total');
  assert.equal(w.data.waiver.reason, 'client approved 10 s');
  assert.equal(w.data.waiver.by, 'agent');
  assert.equal(w.data.waiver.confirmedBy, null);
  const disk = JSON.parse(await readFile(reviewPath(root), 'utf8'));
  assert.equal(disk.waivers.length, 1);
  assert.equal(disk.waivers[0].confirmedBy, null);

  // status sees the waiver
  out.length = 0;
  await reviewCli(['status', '--json'], io);
  const st = JSON.parse(out[0]);
  assert.equal(st.data.waivers.length, 1);
  assert.equal(st.data.status, 'failing');

  // unwaive
  out.length = 0;
  assert.equal(await reviewCli(['unwaive', 'duration.total', '--json'], io), 0);
  const u = JSON.parse(out[0]);
  assert.equal(u.ok, true);
  assert.equal(u.command, 'review unwaive');
  assert.equal(u.data.removed, true);
  assert.equal(u.data.done.status, 'failing');
  assert.equal(JSON.parse(await readFile(reviewPath(root), 'utf8')).waivers.length, 0);

  // text mode waive and unwaive
  out.length = 0;
  await reviewCli(['waive', 'duration.total', '--reason', 'again'], io);
  assert.match(out[0], /^waived duration\.total: again/);
  assert.match(out[0], /agent waiver/);
  out.length = 0;
  await reviewCli(['unwaive', 'duration.total'], io);
  assert.match(out[0], /^unwaived duration\.total/);
});

/* ── exit codes and errors ───────────────────────────────────────────────── */

test('usage errors exit 2 with ok:false JSON; non-waivable items and missing reviews exit 1', async () => {
  const root = await makeProject();
  let { out, err, io } = ioFor(root);

  // unknown option
  assert.equal(await reviewCli(['--json', '--nope'], io), 2);
  assert.equal(out.length, 1);
  let e = JSON.parse(out[0]);
  assert.equal(e.schema, 'openfilm.cli-result/2');
  assert.equal(e.ok, false);
  assert.equal(e.status, 'error');
  assert.equal(e.data, null);
  assert.equal(e.error.code, 'invalid-arguments');
  assert.equal(e.error.exitCode, 2);
  assert.ok(e.nextActions.length > 0 && e.nextActions.every((a) => a && ACTIONS[a.id]));
  assert.match(e.error.message, /unknown option --nope/);

  // unknown target item
  out.length = 0;
  assert.equal(await reviewCli(['--json', '--target', 'nope=1'], io), 2);
  assert.equal(JSON.parse(out[0]).error.code, 'unknown-target');

  // malformed target value
  out.length = 0;
  assert.equal(await reviewCli(['--json', '--target', 'duration.total=-1'], io), 2);
  assert.equal(JSON.parse(out[0]).error.code, 'invalid-target');

  // --loudness outside range
  out.length = 0;
  assert.equal(await reviewCli(['--json', '--loudness', '-2'], io), 2);

  // waive without --reason
  out.length = 0;
  assert.equal(await reviewCli(['waive', 'duration.total', '--json'], io), 2);
  assert.equal(JSON.parse(out[0]).error.code, 'invalid-arguments');
  assert.match(JSON.parse(out[0]).error.message, /--reason/);

  // waive without an itemId
  out.length = 0;
  assert.equal(await reviewCli(['waive', '--reason', 'x', '--json'], io), 2);
  assert.equal(JSON.parse(out[0]).error.code, 'invalid-arguments');

  // waive before any review -> exit 1, not-reviewed
  out.length = 0;
  assert.equal(await reviewCli(['waive', 'duration.total', '--reason', 'x', '--json'], io), 1);
  assert.equal(JSON.parse(out[0]).error.code, 'not-reviewed');
  out.length = 0;
  assert.equal(await reviewCli(['unwaive', 'duration.total', '--json'], io), 1);
  assert.equal(JSON.parse(out[0]).error.code, 'not-reviewed');

  // non-waivable item -> exit 1
  const bad = await makeProject({ film: OVERLAP_FILM, files: ['a.mp4'] });
  const badIo = ioFor(bad);
  assert.equal(await reviewCli(['--json', '--no-probe'], badIo.io), 0);
  badIo.out.length = 0;
  assert.equal(await reviewCli(['waive', 'tech.overlap', '--reason', 'fine', '--json'], badIo.io), 1);
  assert.equal(JSON.parse(badIo.out[0]).error.code, 'not-waivable');

  // unwaive on an item that is not waived -> exit 1
  badIo.out.length = 0;
  assert.equal(await reviewCli(['unwaive', 'tech.overlap', '--json'], badIo.io), 1);
  assert.equal(JSON.parse(badIo.out[0]).error.code, 'not-waived');

  // text-mode errors go to stderr
  out.length = 0;
  err.length = 0;
  const textIo = { cwd: root, out: (l) => out.push(l), err: (l) => err.push(l) };
  assert.equal(await reviewCli(['--nope'], textIo), 2);
  assert.equal(out.length, 0);
  assert.match(err[0], /^openfilm review: invalid-arguments: /);

  // unknown subcommand is a usage error
  out.length = 0;
  assert.equal(await reviewCli(['frobnicate', '--json'], io), 2);
  assert.equal(out.length, 1);
  assert.equal(JSON.parse(out[0]).ok, false);
});

test('a non-project cwd is a usage error (exit 2); an unreadable review fails status with exit 1', async () => {
  const bare = await mkdtemp(join(tmpdir(), 'of-review-bare-'));
  let { out, io } = ioFor(bare);
  assert.equal(await reviewCli(['--json'], io), 2);
  assert.equal(JSON.parse(out[0]).error.code, 'not-a-project');
  out.length = 0;
  assert.equal(await reviewCli(['status', '--json'], io), 2);
  assert.equal(JSON.parse(out[0]).error.code, 'not-a-project');

  // corrupt .film/review.json: status reports a review failure (exit 1), not "not-reviewed"
  const root = await makeProject();
  await reviewCli(['--json', '--no-probe'], ioFor(root).io);
  await writeFile(reviewPath(root), '{ broken');
  const bad = ioFor(root);
  assert.equal(await reviewCli(['status', '--json'], bad.io), 1);
  assert.equal(JSON.parse(bad.out[0]).error.code, 'review-corrupt');
});
