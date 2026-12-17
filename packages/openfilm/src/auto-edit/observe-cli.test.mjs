import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filmHtml } from '../film-doc.mjs';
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
  assert.equal(res.json.schema, 'openfilm.auto-edit/1');
  assert.equal(res.json.command, 'observe snapshot');
  assert.equal(res.json.ok, true);
  assert.equal(res.json.status, 'ok');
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
