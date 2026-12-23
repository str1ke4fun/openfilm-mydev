import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filmHtml } from '../film-doc.mjs';
import { ACTIONS, renderHelp } from './command-registry.mjs';
import { observeCli } from './observe-cli.mjs';

const DOOR = { stage: { w: 320, h: 180 }, tracks: [{ clips: [{ id: 'door', src: 'assets/take.mp4', at: 8, time: [10, 14], speed: 2 }] }] };
const VTT = `WEBVTT

1
00:00:02.000 --> 00:00:03.000
two

2
00:00:04.000 --> 00:00:05.000
three
`;

async function project(t, files) {
  const dir = await mkdtemp(join(tmpdir(), 'af-obcli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    await mkdir(join(abs, '..'), { recursive: true });
    await writeFile(abs, content);
  }
  return dir;
}

async function run(argv, opts = {}) {
  const lines = [];
  const errs = [];
  const code = await observeCli(argv, {
    cwd: opts.cwd,
    out: (s) => lines.push(s),
    err: (s) => errs.push(s),
  });
  const text = lines.join('');
  let json = null;
  try { json = JSON.parse(text); } catch { /* text mode */ }
  return { code, text, json, err: errs.join('') };
}

test('observe snapshot --json returns the envelope; text mode prints compact lines', async (t) => {
  const dir = await project(t, { 'film.html': filmHtml(DOOR) });
  const res = await run(['snapshot', '--project', dir, '--json']);
  assert.equal(res.code, 0);
  assert.equal(res.json.schema, 'openfilm.cli-result/2');
  assert.equal(res.json.command, 'observe snapshot');
  assert.equal(res.json.ok, true);
  assert.equal(res.json.status, 'ok');
  assert.deepEqual(Object.keys(res.json).sort(), ['command', 'data', 'nextActions', 'ok', 'schema', 'status', 'warnings']);
  assert.equal(res.json.data.familySchema, 'openfilm.auto-edit/1');
  assert.equal(res.json.data.schema, 'openfilm.snapshot/1');
  assert.deepEqual(res.json.warnings, []);
  assert.deepEqual(res.json.nextActions, []);
  const text = await run(['snapshot', '--project', dir]);
  assert.equal(text.code, 0);
  assert.equal(text.json, null);
  assert.match(text.text, /film [0-9a-f]{16}/);
});

test('observe uses: ok, partial, and exit 2 for bad range, bad args, missing project and missing target', async (t) => {
  const dir = await project(t, { 'film.html': filmHtml(DOOR) });
  const ok = await run(['uses', '--project', dir, '--source', 'assets/take.mp4', '--range', '12:16', '--json']);
  assert.equal(ok.code, 0);
  assert.equal(ok.json.status, 'ok');
  assert.deepEqual(ok.json.data.intersections[0].timeline, [9, 10]);
  assert.deepEqual(ok.json.data.uncovered, [[14, 16]]);

  const partialDir = await project(t, { 'film.html': filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [{ id: 'open', src: 'assets/take.mp4', at: 0 }] }] }) });
  const partial = await run(['uses', '--project', partialDir, '--source', 'assets/take.mp4', '--range', '0:2', '--json']);
  assert.equal(partial.code, 0);
  assert.equal(partial.json.ok, true);
  assert.equal(partial.json.status, 'partial');
  assert.ok(partial.json.nextActions.length > 0);
  assert.ok(partial.json.nextActions.every((a) => a && ACTIONS[a.id]), 'partial nextActions are registered');

  const badRange = await run(['uses', '--project', dir, '--source', 'assets/take.mp4', '--range', '9:8', '--json']);
  assert.equal(badRange.code, 2);
  assert.equal(badRange.json.ok, false);
  assert.equal(badRange.json.error.code, 'invalid-range');

  const noSource = await run(['uses', '--project', dir, '--range', '0:1', '--json']);
  assert.equal(noSource.code, 2);
  assert.equal(noSource.json.error.code, 'bad-args');

  const noProject = await run(['snapshot', '--project', join(tmpdir(), `af-obcli-none-${process.pid}`), '--json']);
  assert.equal(noProject.code, 2);
  assert.equal(noProject.json.error.code, 'not-a-project');

  const noTarget = await run(['snapshot', '--project', dir, '--target', 'candidate:missing', '--json']);
  assert.equal(noTarget.code, 2);
  assert.equal(noTarget.json.error.code, 'target-missing');

  const unknown = await run(['bogus', '--project', dir, '--json']);
  assert.equal(unknown.code, 2);
  assert.equal(unknown.json.error.code, 'bad-args');
});

test('observe sources, window and sample --json wire the right flags', async (t) => {
  const dir = await project(t, {
    'film.html': filmHtml({ stage: { w: 320, h: 180 }, tracks: [
      { clips: [{ id: 'a', src: 'assets/a.mp4', at: 0, time: [0, 3] }] },
      { clips: [], captions: { src: 'captions/film.vtt' } },
    ] }),
    'captions/film.vtt': VTT,
  });
  const src = await run(['sources', '--project', dir, '--timeline', '2.5:4.5', '--json']);
  assert.equal(src.code, 0);
  assert.equal(src.json.data.axis, 'timeline');
  assert.deepEqual(src.json.data.query, [2.5, 4.5]);
  assert.equal(src.json.data.slices[0].clipId, 'a');

  const win = await run(['window', '--project', dir, '--timeline', '1.5:3.5', '--neighbors', '1', '--fields', 'captions', '--json']);
  assert.equal(win.code, 0);
  assert.equal(win.json.command, 'observe window');
  const cap = win.json.data.captions[0];
  assert.equal(cap.neighborCues, 1);
  assert.deepEqual(cap.cues.map((q) => q.text), ['two', 'three']);
  assert.equal(win.json.data.frames, undefined);

  const sample = await run(['sample', '--project', dir, '--times', '1', '--stream', 'video', '--json']);
  assert.equal(sample.code, 0);
  assert.equal(sample.json.data.schema, 'openfilm.sample/1');
  assert.deepEqual(sample.json.data.requested.times, [1]);
  const noTimes = await run(['sample', '--project', dir, '--json']);
  assert.equal(noTimes.code, 2);
  assert.equal(noTimes.json.error.code, 'bad-args');
  const badStream = await run(['sample', '--project', dir, '--times', '1', '--stream', 'both', '--json']);
  assert.equal(badStream.code, 2);
});

test('observe resolves the project from cwd and from a nested directory', async (t) => {
  const dir = await project(t, { 'film.html': filmHtml(DOOR), 'assets/take.mp4': 'x' });
  await mkdir(join(dir, 'deep', 'inside'), { recursive: true });
  const viaCwd = await run(['snapshot', '--json'], { cwd: join(dir, 'deep', 'inside') });
  assert.equal(viaCwd.code, 0);
  assert.equal(viaCwd.json.data.projectRoot, dir);
});

test('observe help documents every subcommand flag and is available before or after the command', async () => {
  const top = await run(['--help']);
  assert.equal(top.code, 0);
  assert.equal(top.err, '');
  assert.equal(top.text, renderHelp('observe'), 'help is rendered from the registry');
  for (const token of [
    'snapshot', 'uses', 'sources', 'window', 'sample',
    '--project', '--target', '--task', '--source', '--range', '--timeline',
    '--neighbors', '--fields', '--times', '--stream', '--json', '--help',
  ]) {
    assert.ok(top.text.includes(token), `help mentions ${token}`);
  }
  assert.match(top.text, /window --timeline a:b/);
  assert.match(top.text, /sources --timeline a:b/);
  assert.match(top.text, /uses --source <ref> --range a:b/);
  assert.match(top.text, /sample --times t,\.\.\. \| --range a:b \[--stream video\|audio\]/);

  const after = await run(['snapshot', '-h']);
  assert.equal(after.code, 0);
  assert.equal(after.text, top.text);

  const unknown = await run(['bogus', '--help']);
  assert.equal(unknown.code, 2);
  assert.equal(unknown.text, '');
  assert.equal(unknown.json, null);
  assert.match(unknown.err, /unknown observe command/);
});

test('observe --help --json emits a cli-result envelope naming the command', async () => {
  const top = await run(['--help', '--json']);
  assert.equal(top.code, 0);
  assert.equal(top.json.schema, 'openfilm.cli-result/2');
  assert.equal(top.json.command, 'observe');
  assert.equal(top.json.ok, true);
  assert.equal(top.json.data.usage, renderHelp('observe'));
  const sub = await run(['sources', '--help', '--json']);
  assert.equal(sub.code, 0);
  assert.equal(sub.json.command, 'observe sources');
  assert.equal(sub.json.ok, true);
  assert.equal(sub.json.data.usage, renderHelp('observe'));
});

test('observe usage errors name the addressed command and exit 2 in JSON and text modes', async (t) => {
  const dir = await project(t, { 'film.html': filmHtml(DOOR) });
  const jsonErr = await run(['snapshot', '--project', dir, '--bogus', '--json']);
  assert.equal(jsonErr.code, 2);
  assert.equal(jsonErr.err, '');
  assert.equal(jsonErr.json.schema, 'openfilm.cli-result/2');
  assert.equal(jsonErr.json.command, 'observe snapshot');
  assert.equal(jsonErr.json.ok, false);
  assert.equal(jsonErr.json.status, 'error');
  assert.equal(jsonErr.json.data, null);
  assert.equal(jsonErr.json.error.code, 'bad-args');
  assert.equal(jsonErr.json.error.where, 'argv');
  assert.equal(jsonErr.json.error.exitCode, 2);
  assert.deepEqual(jsonErr.json.warnings, []);
  assert.ok(jsonErr.json.nextActions.length > 0, 'errors carry next actions');
  assert.ok(jsonErr.json.nextActions.every((a) => a && ACTIONS[a.id]), 'error nextActions are registered');

  const textErr = await run(['snapshot', '--project', dir, '--bogus']);
  assert.equal(textErr.code, 2);
  assert.equal(textErr.text, '');
  assert.equal(textErr.json, null);
  assert.match(textErr.err, /error \[bad-args\]/);

  const noCommand = await run(['--json', '--bogus']);
  assert.equal(noCommand.code, 2);
  assert.equal(noCommand.json.command, 'observe');
  assert.equal(noCommand.json.error.code, 'bad-args');

  const noCommandText = await run(['--bogus']);
  assert.equal(noCommandText.code, 2);
  assert.equal(noCommandText.text, '');
  assert.match(noCommandText.err, /error \[bad-args\]/);

  const missingValue = await run(['sources', '--timeline', '--json']);
  assert.equal(missingValue.code, 2);
  assert.equal(missingValue.json.command, 'observe sources');
  assert.equal(missingValue.json.error.code, 'bad-args');

  const unknown = await run(['bogus', '--json']);
  assert.equal(unknown.code, 2);
  assert.equal(unknown.json.command, 'observe bogus');
  assert.equal(unknown.json.error.code, 'bad-args');
});

test('observe rejects malformed numeric values and conflicting flags with usage exit 2', async (t) => {
  const dir = await project(t, { 'film.html': filmHtml(DOOR), 'assets/take.mp4': 'x' });
  for (const bad of ['', ' ', 'abc', '-1', '1.5', '1e2', '+1', '9007199254740993']) {
    const res = await run(['window', '--project', dir, '--timeline', '0:1', `--neighbors=${bad}`, '--json']);
    assert.equal(res.code, 2, `neighbors=${JSON.stringify(bad)} exits 2`);
    assert.equal(res.err, '');
    assert.equal(res.json.command, 'observe window');
    assert.equal(res.json.error.code, 'bad-args');
    assert.equal(res.json.error.where, 'neighbors');
  }

  const both = await run(['sample', '--project', dir, '--times', '1', '--range', '0:2', '--json']);
  assert.equal(both.code, 2);
  assert.equal(both.err, '');
  assert.equal(both.json.command, 'observe sample');
  assert.equal(both.json.error.code, 'invalid-args');

  const badRange = await run(['sources', '--project', dir, '--timeline', '2:1', '--json']);
  assert.equal(badRange.code, 2);
  assert.equal(badRange.json.error.code, 'invalid-range');

  const badMatch = await run(['uses', '--project', dir, '--source', 'assets/take.mp4', '--range', '0:1', '--match', 'weird', '--json']);
  assert.equal(badMatch.code, 2);
  assert.equal(badMatch.json.error.code, 'invalid-args');

  const badFields = await run(['window', '--project', dir, '--timeline', '0:1', '--fields', 'nope', '--json']);
  assert.equal(badFields.code, 2);
  assert.equal(badFields.json.error.code, 'invalid-args');

  const bothAxes = await run(['window', '--project', dir, '--source', 'assets/take.mp4', '--timeline', '0:1', '--range', '0:1', '--json']);
  assert.equal(bothAxes.code, 2);
  assert.equal(bothAxes.json.error.code, 'bad-args');

  const bothTimelines = await run(['sources', '--project', dir, '--timeline', '0:1', '--range', '0:1', '--json']);
  assert.equal(bothTimelines.code, 2);
  assert.equal(bothTimelines.json.error.code, 'bad-args');
});

test('observe accepts documented flag forms, including source-axis window and sample --range', async (t) => {
  const dir = await project(t, { 'film.html': filmHtml(DOOR), 'assets/take.mp4': 'x' });

  const uses = await run(['uses', '--project', dir, '--source', 'assets/take.mp4', '--range', '12:16', '--json']);
  assert.equal(uses.code, 0);
  assert.equal(uses.json.command, 'observe uses');
  assert.deepEqual(uses.json.data.intersections[0].timeline, [9, 10]);

  const winSource = await run(['window', '--project', dir, '--source', 'assets/take.mp4', '--range', '12:16', '--fields', 'frames,uses', '--json']);
  assert.equal(winSource.code, 0);
  assert.equal(winSource.json.command, 'observe window');
  assert.equal(winSource.json.data.axis, 'source');
  assert.deepEqual(winSource.json.data.query, [12, 16]);
  assert.equal(winSource.json.data.uses.match, 'direct');
  assert.equal(winSource.json.data.frames.length, 1);

  const eqForms = await run(['window', `--project=${dir}`, '--timeline=1:2', '--neighbors=0', '--json']);
  assert.equal(eqForms.code, 0);
  assert.equal(eqForms.json.command, 'observe window');
  assert.deepEqual(eqForms.json.data.query, [1, 2]);

  const sampleRange = await run(['sample', '--project', dir, '--range', '0:1', '--stream', 'audio', '--json']);
  assert.equal(sampleRange.code, 0);
  assert.equal(sampleRange.json.command, 'observe sample');
  assert.deepEqual(sampleRange.json.data.requested.range, [0, 1]);

  const retired = await run(['window', '--project', dir, '--source', 'assets/take.mp4', '--source-range', '0:1', '--json']);
  assert.equal(retired.code, 2);
  assert.equal(retired.json.error.code, 'bad-args');
});


test('observe snapshot exposes T7 clip provenance/counts; sample --include-muted wires muted clips and mix gap', async (t) => {
  const snaps = [];
  const snapDir = await project(t, { 'film.html': filmHtml(DOOR) });
  const snapRes = await (async () => {
    const code = await observeCli(['snapshot', '--project', snapDir, '--json'], { out: (l) => snaps.push(l), err: () => {} });
    return { code, json: JSON.parse(snaps.join('')) };
  })();
  assert.equal(snapRes.code, 0);
  const data = snapRes.json.data;
  assert.equal(data.film.clipCount, 1);
  assert.equal(data.coverage.clips.total, 1);
  assert.equal(data.film.clipCount, data.coverage.clips.total);
  assert.equal(data.tracks[0].counts.clips, 1);
  assert.equal(data.film.clips[0].resolved, true);
  assert.equal(data.film.clips[0].sourcePath, 'assets/take.mp4');
  assert.ok('provenance' in data.film.clips[0]);

  const film = filmHtml({ stage: { w: 320, h: 180 }, tracks: [
    { clips: [{ id: 'vo', src: 'assets/vo.mp3', at: 0, time: [0, 4] }] },
    { clips: [{ id: 'muted', src: 'assets/m1.mp3', at: 0, time: [0, 4], volume: 0 }] },
  ] });
  const cards = { schema: 'cards-index/0', version: 1, media: {
    'assets/vo.mp3': { duration: 4, state: 'done' },
    'assets/m1.mp3': { duration: 4, state: 'done' },
  } };
  const dir = await project(t, { 'film.html': film, 'assets/vo.mp3': 'vo', 'assets/m1.mp3': 'm1', '.film/cards.json': JSON.stringify(cards) });
  const plain = await run(['sample', '--project', dir, '--stream', 'audio', '--times', '1', '--json']);
  assert.equal(plain.code, 0);
  assert.equal(plain.json.schema, 'openfilm.cli-result/2');
  assert.equal(plain.json.data.familySchema, 'openfilm.auto-edit/1');
  assert.ok(!plain.json.data.items.some((i) => i.clipId === 'muted'));
  assert.equal(plain.json.data.skipped.muted, 1);
  assert.equal(plain.json.data.mixAvailable, false);
  assert.ok(!plain.json.data.items.some((i) => i.kind === 'mix'));
  assert.ok(plain.json.data.gaps.some((g) => g.code === 'mix-unavailable' && g.stream === 'mix'));

  const included = await run(['sample', '--project', dir, '--stream', 'audio', '--times', '1', '--include-muted', '--json']);
  assert.equal(included.code, 0);
  const muted = included.json.data.items.find((i) => i.clipId === 'muted');
  assert.ok(muted, '--include-muted includes the muted clip');
  assert.equal(muted.muted, true);
  assert.equal(muted.audible, false);
  assert.equal(muted.reason, 'muted');
  assert.equal(included.json.data.skipped.muted, 0);
});
