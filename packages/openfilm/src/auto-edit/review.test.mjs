import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as review from './review.mjs';
import { ACTIONS, renderHelp } from './command-registry.mjs';
import { createTask, cancelTask } from './tasks.mjs';
import { createTrial } from './trials.mjs';
import { readSnapshot } from './observation.mjs';

const hexOf = (s) => createHash('sha256').update(s).digest('hex');

const BASE_FILM = [
  '<meta name="viewport" content="width=1920, height=1080">',
  '<section>',
  '<video id="a" src="take-a.mp4#t=3,5" at="0"></video>',
  '<video id="c" src="take-c.mp4#t=0,2" at="2"></video>',
  '</section>',
].join('\n');

const REFERENCE_FILM = [
  '<meta name="viewport" content="width=1920, height=1080">',
  '<section>',
  '<video id="a" src="take-a.mp4#t=3,5" at="0"></video>',
  '<video id="b" src="take-b.mp4#t=0,2" at="2"></video>',
  '</section>',
].join('\n');

const PARTIAL_FILM = [
  '<meta name="viewport" content="width=1920, height=1080">',
  '<section>',
  '<video id="a" src="take-a.mp4#t=3,4" at="0"></video>',
  '<video id="c" src="take-c.mp4#t=0,2" at="1"></video>',
  '</section>',
].join('\n');

const COPY_FILM = [
  '<meta name="viewport" content="width=1920, height=1080">',
  '<section>',
  '<video id="a" src="copy-a.mp4#t=3,5" at="0"></video>',
  '<video id="c" src="take-c.mp4#t=0,2" at="2"></video>',
  '</section>',
].join('\n');

const BASE_ASSETS = [
  { id: 'a', path: 'take-a.mp4', sha256: hexOf('take-a'), role: 'source', duration: 10 },
  { id: 'b', path: 'take-b.mp4', sha256: hexOf('take-b'), role: 'reference', duration: 10 },
  { id: 'c', path: 'take-c.mp4', sha256: hexOf('take-c'), role: 'broll', duration: 10 },
];

const HEAD = '<meta name="viewport" content="width=1920, height=1080">';
const filmWith = (...body) => [HEAD, ...body].join('\n');

async function makeProject({ film = BASE_FILM, assets = BASE_ASSETS, files = {}, task = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'of-task-review-'));
  await mkdir(join(root, '.film'), { recursive: true });
  await writeFile(join(root, 'film.html'), film);
  await writeFile(join(root, 'take-a.mp4'), 'take-a');
  await writeFile(join(root, 'take-b.mp4'), 'take-b');
  await writeFile(join(root, 'take-c.mp4'), 'take-c');
  await writeFile(join(root, 'out.mp4'), 'out');
  await writeFile(join(root, '.film', 'assets.json'), JSON.stringify({ assets }));
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(root, name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : '.'), { recursive: true });
    await writeFile(join(root, name), content);
  }
  const created = await createTask(root, {
    schema: 'openfilm.task-input/1',
    goal: 'task review test',
    scope: { axis: 'project' },
    requirements: task.requirements ?? [],
    deliverables: task.deliverables ?? [{ id: 'd1', kind: 'project' }],
    ...(task.preferences ? { preferences: task.preferences } : {}),
  });
  return { root, taskId: created.taskId, taskRev: created.taskRev };
}

async function expectError(fn, code, exitCode) {
  let caught = null;
  try { await fn(); } catch (e) { caught = e; }
  assert.ok(caught, `expected error ${code}`);
  assert.equal(caught.code, code);
  if (exitCode !== undefined) assert.equal(caught.exitCode, exitCode);
  return caught;
}

function ioFor(cwd, extra = {}) {
  const out = [];
  const err = [];
  return { out, err, io: { cwd, out: (line) => out.push(String(line)), err: (line) => err.push(String(line)), ...extra } };
}

let ffmpegOk = null;
function makeClip(file) {
  if (ffmpegOk == null) {
    try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); ffmpegOk = true; } catch { ffmpegOk = false; }
  }
  if (!ffmpegOk) return false;
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=640x360:d=1:r=10', '-c:v', 'mpeg4', '-q:v', '5', file], { stdio: 'ignore' });
  return true;
}

/* ── verifyRequirements ──────────────────────────────────────────────────── */

test('verifyRequirements: required/excluded ranges, forbidden roles, content copies, preserve-file/audio and conservative unverified', async () => {
  const { root, taskId } = await makeProject({
    files: { 'notes.txt': 'notes' },
    task: {
      requirements: [
        { id: 'r1', kind: 'required-range', source: 'a', range: [3, 5] },
        { id: 'r2', kind: 'excluded-range', source: 'b', range: [10, 12] },
        { id: 'r3', kind: 'role', role: 'reference' },
        { id: 'r4', kind: 'preserve-file', path: 'notes.txt', sha256: hexOf('notes') },
        { id: 'r5', kind: 'preserve-audio', source: 'a', range: [3, 5] },
      ],
    },
  });
  let v = await review.verifyRequirements(root, { taskId });
  assert.equal(v.schema, review.REQUIREMENTS_SCHEMA);
  assert.equal(v.allPassed, true);
  assert.deepEqual(v.requirements.map((r) => `${r.id}:${r.state}`), ['r1:pass', 'r2:pass', 'r3:pass', 'r4:pass', 'r5:pass']);
  const r1 = v.requirements[0];
  assert.equal(r1.evidence.visibleCoveredSec, 2);
  assert.equal(r1.evidence.visible[0].match, 'direct');
  assert.equal(r1.evidence.sha256, hexOf('take-a'));

  const ref = await makeProject({
    film: REFERENCE_FILM,
    task: {
      requirements: [
        { id: 'r2', kind: 'excluded-range', source: 'b', range: [0, 2] },
        { id: 'r3', kind: 'role', role: 'reference' },
      ],
    },
  });
  v = await review.verifyRequirements(ref.root, { taskId: ref.taskId });
  assert.equal(v.anyFailed, true);
  for (const r of v.requirements) {
    assert.equal(r.state, 'fail');
    assert.equal(r.reason, 'forbidden-content');
  }

  const copy = await makeProject({
    film: COPY_FILM,
    assets: [...BASE_ASSETS, { id: 'copya', path: 'copy-a.mp4', sha256: hexOf('take-a'), role: 'copy', duration: 10 }],
    files: { 'copy-a.mp4': 'take-a' },
    task: { requirements: [{ id: 'r1', kind: 'required-range', source: 'a', range: [3, 5] }] },
  });
  v = await review.verifyRequirements(copy.root, { taskId: copy.taskId });
  assert.equal(v.requirements[0].state, 'pass');
  assert.equal(v.requirements[0].evidence.visible[0].match, 'content');

  const partial = await makeProject({
    film: PARTIAL_FILM,
    task: { requirements: [{ id: 'r1', kind: 'required-range', source: 'a', range: [3, 5] }] },
  });
  v = await review.verifyRequirements(partial.root, { taskId: partial.taskId });
  assert.equal(v.requirements[0].state, 'fail');
  assert.equal(v.requirements[0].reason, 'not-visible');
  assert.deepEqual(v.requirements[0].actual.uncovered, [[4, 5]]);

  const unknown = await makeProject({
    film: COPY_FILM,
    assets: [...BASE_ASSETS.filter((a) => a.id !== 'a'), { id: 'copya', path: 'copy-a.mp4', role: 'copy' }],
    files: { 'copy-a.mp4': 'take-a', 'notes.txt': 'tampered' },
    task: {
      requirements: [
        { id: 'ru', kind: 'required-range', source: 'a', range: [3, 5] },
        { id: 'rf', kind: 'preserve-file', path: 'notes.txt', sha256: hexOf('notes') },
      ],
    },
  });
  v = await review.verifyRequirements(unknown.root, { taskId: unknown.taskId });
  const ru = v.requirements.find((r) => r.id === 'ru');
  const rf = v.requirements.find((r) => r.id === 'rf');
  assert.equal(ru.state, 'unverified');
  assert.equal(ru.reason, 'source-hash-unknown');
  assert.equal(rf.state, 'fail');
  assert.equal(rf.reason, 'file-changed');
  assert.equal(v.allPassed, false);
  assert.equal(v.anyUnverified, true);
  assert.equal(v.anyFailed, true);
});

test('verifyRequirements: required ranges fail on disabled, hidden or muted clips and on wrong duration, position or order', async () => {
  const one = async (film, requirements) => {
    const p = await makeProject({ film, task: { requirements } });
    const v = await review.verifyRequirements(p.root, { taskId: p.taskId });
    return v.requirements;
  };
  const req = (extra = {}) => [{ id: 'r', kind: 'required-range', source: 'a', range: [3, 5], ...extra }];
  const aClip = (attrs = '') => `<section>\n<video id="a" src="take-a.mp4#t=3,5" at="0"${attrs}></video>\n</section>`;

  const disabled = await one(filmWith(aClip(' disabled')), req());
  assert.equal(disabled[0].state, 'fail');
  const hidden = await one(filmWith(`<section hidden>\n<video id="a" src="take-a.mp4#t=3,5" at="0"></video>\n</section>`), req());
  assert.equal(hidden[0].state, 'fail');
  const muted = await one(filmWith(aClip(' muted')), req());
  assert.equal(muted[0].state, 'fail');
  assert.equal(muted[0].reason, 'muted');
  const mutedTrack = await one(filmWith(`<section muted>\n<video id="a" src="take-a.mp4#t=3,5" at="0"></video>\n</section>`), req());
  assert.equal(mutedTrack[0].state, 'fail');

  const constraints = await one(BASE_FILM, [
    { id: 'pos-bad', kind: 'required-range', source: 'a', range: [3, 5], timeline: [2, 4] },
    { id: 'pos-ok', kind: 'required-range', source: 'a', range: [3, 5], timeline: [0, 2] },
    { id: 'at-bad', kind: 'required-range', source: 'a', range: [3, 5], at: 2 },
    { id: 'dur-bad', kind: 'required-range', source: 'a', range: [3, 5], minDuration: 3 },
    { id: 'dur-bad-2', kind: 'required-range', source: 'a', range: [3, 5], duration: 2.5 },
    { id: 'dur-ok', kind: 'required-range', source: 'a', range: [3, 5], minDuration: 2 },
    { id: 'before-bad', kind: 'required-range', source: 'a', range: [3, 5], before: 'nonexistent' },
    { id: 'after-bad', kind: 'required-range', source: 'a', range: [3, 5], after: 'c' },
    { id: 'before-ok', kind: 'required-range', source: 'a', range: [3, 5], before: 'c' },
    { id: 'sequence-bad', kind: 'required-range', source: 'a', range: [3, 5], order: ['c', 'a'] },
    { id: 'sequence-ok', kind: 'required-range', source: 'a', range: [3, 5], order: ['a', 'c'] },
  ]);
  const row = (id) => constraints.find((r) => r.id === id);
  assert.equal(row('pos-bad').state, 'fail');
  assert.equal(row('pos-bad').reason, 'position-mismatch');
  assert.equal(row('pos-ok').state, 'pass');
  assert.equal(row('at-bad').state, 'fail');
  assert.equal(row('dur-bad').state, 'fail');
  assert.equal(row('dur-bad').reason, 'duration-too-short');
  assert.equal(row('dur-bad-2').state, 'fail');
  assert.equal(row('dur-ok').state, 'pass');
  assert.equal(row('before-bad').state, 'unverified');
  assert.equal(row('after-bad').state, 'fail');
  assert.equal(row('after-bad').reason, 'order-mismatch');
  assert.equal(row('before-ok').state, 'pass');
  assert.equal(row('sequence-bad').state, 'fail');
  assert.equal(row('sequence-bad').reason, 'order-mismatch');
  assert.equal(row('sequence-ok').state, 'pass');

  const reverse = await one(filmWith(
    '<section>',
    '<video id="late-part" src="take-a.mp4#t=4,5" at="0"></video>',
    '<video id="early-part" src="take-a.mp4#t=3,4" at="1"></video>',
    '</section>',
  ), req());
  assert.equal(reverse[0].state, 'fail');
  assert.equal(reverse[0].reason, 'order-mismatch');

  const audioOnly = await one(filmWith(
    '<section><audio id="a-snd" src="take-a.mp4#t=3,5" at="0"></audio></section>',
  ), req());
  assert.equal(audioOnly[0].state, 'pass');
  assert.equal(audioOnly[0].evidence.audibleCoveredSec, 2);
});

test('verifyRequirements: excluded ranges ignore disabled, hidden or muted uses but flag unknown CSS hiding', async () => {
  const one = async (film, requirements) => {
    const p = await makeProject({ film, task: { requirements } });
    const v = await review.verifyRequirements(p.root, { taskId: p.taskId });
    return v.requirements;
  };
  const excluded = [{ id: 'r', kind: 'excluded-range', source: 'b', range: [0, 2] }];

  const disabled = await one(filmWith(
    '<section>',
    '<video id="b" src="take-b.mp4#t=0,2" at="2" disabled></video>',
    '</section>',
  ), excluded);
  assert.equal(disabled[0].state, 'pass');

  const hidden = await one(filmWith(
    '<section><video id="c" src="take-c.mp4#t=0,2" at="2"></video></section>',
    '<section hidden><video id="b" src="take-b.mp4#t=0,2" at="2"></video></section>',
  ), excluded);
  assert.equal(hidden[0].state, 'pass');

  const muted = await one(filmWith(
    '<section><video id="c" src="take-c.mp4#t=0,2" at="2"></video></section>',
    '<section><audio id="b-snd" src="take-b.mp4#t=0,2" at="2" muted></audio></section>',
  ), excluded);
  assert.equal(muted[0].state, 'pass');

  /* a muted video is still seen, so it remains a violation */
  const mutedVideo = await one(filmWith(
    '<section>',
    '<video id="b" src="take-b.mp4#t=0,2" at="2" muted></video>',
    '</section>',
  ), excluded);
  assert.equal(mutedVideo[0].state, 'fail');
  assert.equal(mutedVideo[0].reason, 'forbidden-content');

  const audibleAudio = await one(filmWith(
    '<section><audio id="b-snd" src="take-b.mp4#t=0,2" at="2"></audio></section>',
  ), excluded);
  assert.equal(audibleAudio[0].state, 'fail');
  assert.equal(audibleAudio[0].reason, 'forbidden-content');

  const cssClass = await one(filmWith(
    '<style>.ghost{opacity:0}</style>',
    '<section><video id="b" class="ghost" src="take-b.mp4#t=0,2" at="2"></video></section>',
  ), excluded);
  assert.equal(cssClass[0].state, 'unverified');
  assert.equal(cssClass[0].reason, 'visibility-unknown');

  const cssStyle = await one(filmWith(
    '<section><video id="b" style="opacity: 0" src="take-b.mp4#t=0,2" at="2"></video></section>',
  ), excluded);
  assert.equal(cssStyle[0].state, 'unverified');
});

test('verifyRequirements: required ranges with class or arbitrary style hiding stay unverified', async () => {
  const one = async (film) => {
    const p = await makeProject({ film, task: { requirements: [{ id: 'r', kind: 'required-range', source: 'a', range: [3, 5] }] } });
    const v = await review.verifyRequirements(p.root, { taskId: p.taskId });
    return v.requirements[0];
  };
  const byClass = await one(filmWith(
    '<style>.ghost{opacity:0}</style>',
    '<section><video id="a" class="ghost" src="take-a.mp4#t=3,5" at="0"></video></section>',
  ));
  assert.notEqual(byClass.state, 'pass');
  assert.equal(byClass.state, 'unverified');
  assert.equal(byClass.reason, 'visibility-unknown');

  const byStyle = await one(filmWith(
    '<section><video id="a" style="opacity: 0" src="take-a.mp4#t=3,5" at="0"></video></section>',
  ));
  assert.notEqual(byStyle.state, 'pass');
  assert.equal(byStyle.state, 'unverified');

  const lutStyle = await one(filmWith(
    '<section><video id="a" style="--of-lut: url(tone.cube)" src="take-a.mp4#t=3,5" at="0"></video></section>',
  ));
  assert.equal(lutStyle.state, 'pass', 'a LUT custom property is not hiding CSS');
});

test('verifyRequirements: duration and resolution are measured from the actual artifact file with ffprobe', async (t) => {
  const { root, taskId } = await makeProject({
    task: {
      requirements: [
        { id: 'd-ok', kind: 'duration', path: 'clip-1s.mp4', seconds: 1.0, tolerance: 0.2 },
        { id: 'd-bad', kind: 'duration', path: 'clip-1s.mp4', seconds: 5, tolerance: 0.1 },
        { id: 'r-ok', kind: 'resolution', path: 'clip-1s.mp4', width: 640, height: 360 },
        { id: 'r-bad', kind: 'resolution', path: 'clip-1s.mp4', value: '1920x1080' },
        { id: 'stream-v', kind: 'file', path: 'clip-1s.mp4', streams: ['video'] },
        { id: 'stream-a', kind: 'file', path: 'clip-1s.mp4', streams: ['audio'] },
        { id: 'd-missing', kind: 'duration', artifact: 'a-nope', seconds: 1 },
      ],
    },
  });
  if (!makeClip(join(root, 'clip-1s.mp4'))) { t.skip('ffmpeg not available'); return; }
  const art = await review.registerArtifact(root, { taskId, path: 'clip-1s.mp4', kind: 'mp4' });
  const v = await review.verifyRequirements(root, { taskId });
  const row = (id) => v.requirements.find((r) => r.id === id);
  assert.equal(row('d-ok').state, 'pass');
  assert.equal(row('d-ok').evidence.measurement.method, 'ffprobe');
  assert.ok(Math.abs(row('d-ok').measured.duration - 1) < 0.05);
  assert.equal(row('d-bad').state, 'fail');
  assert.equal(row('d-bad').reason, 'duration-out-of-range');
  assert.equal(row('r-ok').state, 'pass');
  assert.deepEqual(row('r-ok').measured, { width: 640, height: 360 });
  assert.equal(row('r-bad').state, 'fail');
  assert.equal(row('r-bad').reason, 'resolution-mismatch');
  assert.equal(row('stream-v').state, 'pass');
  assert.equal(row('stream-a').state, 'fail');
  assert.equal(row('stream-a').reason, 'stream-missing');
  assert.equal(row('d-missing').state, 'missing');
  assert.equal(row('d-missing').reason, 'artifact-missing');
  assert.equal(row('d-ok').evidence.artifactId, art.artifactId);
});

/* ── artifacts ───────────────────────────────────────────────────────────── */

test('registerArtifact and recheckArtifact: immutable records, stale on byte change, escapes and devices denied', async () => {
  const { root, taskId } = await makeProject();
  await writeFile(join(root, 'render.mp4'), 'render-1');
  const art = await review.registerArtifact(root, { taskId, path: 'render.mp4', kind: 'mp4', renderSettings: { crf: 20 } });
  assert.equal(art.schema, review.TASK_ARTIFACT_SCHEMA);
  assert.equal(art.path, 'render.mp4');
  assert.equal(art.fileHash, `sha256:${hexOf('render-1')}`);
  assert.equal(art.renderSettings.crf, 20);
  let rc = await review.recheckArtifact(root, art.artifactId, { taskId });
  assert.equal(rc.kind, 'artifact-recheck');
  assert.equal(rc.fresh, true);
  await writeFile(join(root, 'render.mp4'), 'render-2');
  rc = await review.recheckArtifact(root, { artifactId: art.artifactId, taskId });
  assert.equal(rc.fresh, false);
  assert.ok(rc.staleReasons.some((r) => r.cause === 'file-changed'));
  await expectError(() => review.registerArtifact(root, { taskId, artifactId: art.artifactId, path: 'render.mp4', kind: 'mp4' }), 'artifact-id-exists', 1);
  for (const bad of ['../escape.mp4', 'C:/Windows/win.ini', 'render.mp4:ads', 'CON', 'film.html']) {
    await expectError(() => review.registerArtifact(root, { taskId, path: bad, kind: 'mp4' }), 'path-denied', 2);
  }
  const html = await review.registerArtifact(root, { taskId, path: 'film.html', kind: 'project' }).catch((e) => e);
  assert.equal(html.code, 'path-denied');
});

/* ── runTaskReview ───────────────────────────────────────────────────────── */

test('runTaskReview: main/artifact/candidate targets, scope, channels and host checks; ids are immutable', async () => {
  const { root, taskId } = await makeProject();
  const rv = await review.runTaskReview(root, {
    taskId,
    timelineRange: '0:2',
    provided: [{ ref: 'sheet.png', modality: 'image' }],
    checks: [{ id: 'look', state: 'pass', by: 'human' }, { id: 'draft', state: 'skip', required: false }],
    reviewId: 'rv-main',
    note: 'hello',
  });
  assert.equal(rv.reviewId, 'rv-main');
  assert.equal(rv.schema, review.TASK_REVIEW_SCHEMA);
  assert.equal(rv.target.kind, 'main');
  assert.deepEqual(rv.scope, { axis: 'timeline', range: [0, 2] });
  assert.deepEqual(rv.channels, { text: true, image: true, audio: false, video: false });
  assert.deepEqual(rv.checks.map((c) => `${c.id}:${c.state}:${c.by}`), ['target-resolved:pass:host', 'film-parse:pass:host', 'scope:pass:host', 'look:pass:human', 'draft:skip:host']);
  assert.equal(rv.note, 'hello');
  const disk = JSON.parse(await readFile(join(root, '.film/auto-edit/tasks', taskId, 'reviews/rv-main.json'), 'utf8'));
  assert.equal(disk.reviewId, 'rv-main');
  assert.equal(disk.delivery, 'pending');
  await expectError(() => review.runTaskReview(root, { taskId, reviewId: 'rv-main' }), 'review-id-exists', 1);
  await expectError(() => review.runTaskReview(root, { taskId, checks: [{ id: 'scope', state: 'pass' }] }), 'invalid-arguments', 2);
  await expectError(() => review.runTaskReview(root, { taskId, target: 'candidate:nope' }), 'target-missing', 2);
  await expectError(() => review.runTaskReview(root, { taskId, target: 'nonsense' }), 'invalid-target', 2);
  await expectError(() => review.runTaskReview(root, { taskId, timelineRange: '5:1' }), 'invalid-range', 2);

  await writeFile(join(root, 'alt.mp4'), 'alt');
  const art = await review.registerArtifact(root, { taskId, path: 'alt.mp4', kind: 'mp4' });
  const rvArt = await review.runTaskReview(root, { taskId, target: `artifact:${art.artifactId}` });
  assert.equal(rvArt.target.kind, 'artifact');
  assert.equal(rvArt.target.id, art.artifactId);
  assert.equal(rvArt.target.filmHash, rv.target.filmHash);
  assert.equal(rvArt.checks.find((c) => c.id === 'artifact-integrity').state, 'pass');

  // candidate target: a review of a proposed candidate is recorded but never gates the main task
  const snap = await readSnapshot(root, {});
  const trial = await createTrial(root, { taskId, baseHash: snap.film.hash, trialId: 't1', now: 100 });
  const cdir = join(root, '.film/auto-edit/tasks', taskId, 'trials', trial.trialId, 'c1');
  await mkdir(cdir, { recursive: true });
  await writeFile(join(cdir, 'film.html'), BASE_FILM);
  await writeFile(join(cdir, 'candidate.json'), JSON.stringify({ candidateId: 'c1', trialId: trial.trialId, taskId, baseHash: trial.baseHash, createdAt: '2026-01-01T00:00:00.000Z' }));
  const rvCand = await review.runTaskReview(root, { taskId, target: 'candidate:c1', checks: [{ id: 'cand-look', state: 'fail' }] });
  assert.equal(rvCand.target.kind, 'candidate');
  assert.equal(rvCand.checks.find((c) => c.id === 'candidate-state').state, 'pass');
  await review.runTaskReview(root, { taskId });
  const st = await review.taskReviewStatus(root, { taskId });
  assert.equal(st.status, 'ready');
  const receipt = await review.deliverTask(root, { taskId, deliveryId: 'dc1', hostAuthorize: { allow: true } });
  assert.ok(!receipt.reviewIds.includes(rvCand.reviewId));
  assert.ok(receipt.reviewIds.every((id) => st.reviews.find((r) => r.reviewId === id)?.targetKey === 'main'));
});

/* ── assessments and gating ──────────────────────────────────────────────── */

test('assessTaskReview: append-only events, idempotency/conflict, creative observations do not block, blocking ones gate', async () => {
  const { root, taskId } = await makeProject();
  const rv = await review.runTaskReview(root, { taskId });
  await expectError(() => review.assessTaskReview(root, { taskId, reviewId: 'nope', input: { question: 'q', state: 'pass' } }), 'review-missing', 2);
  await expectError(() => review.assessTaskReview(root, { taskId, reviewId: rv.reviewId, input: { state: 'pass' } }), 'invalid-arguments', 2);
  await expectError(() => review.assessTaskReview(root, { taskId, reviewId: rv.reviewId, input: { question: 'q', state: 'bogus' } }), 'invalid-arguments', 2);

  let out = await review.assessTaskReview(root, { taskId, reviewId: rv.reviewId, input: { eventId: 'ev-pass', question: 'Does it look right?', answer: 'Yes', state: 'pass', by: 'human', refs: ['sheet.png'] } });
  assert.equal(out.written, 1);
  assert.equal(out.deduplicated, 0);
  assert.equal(out.assessment.eventId, 'ev-pass');
  out = await review.assessTaskReview(root, { taskId, reviewId: rv.reviewId, input: { eventId: 'ev-pass', question: 'Does it look right?', answer: 'Yes', state: 'pass', by: 'human', refs: ['sheet.png'] } });
  assert.equal(out.written, 0);
  assert.equal(out.deduplicated, 1);
  assert.equal(out.assessments.length, 1);
  await expectError(() => review.assessTaskReview(root, { taskId, reviewId: rv.reviewId, input: { eventId: 'ev-pass', question: 'Does it look right?', state: 'fail' } }), 'assessment-id-conflict', 1);

  // creative observations: a non-blocking fail never blocks and never leaks into the immutable review record
  out = await review.assessTaskReview(root, { taskId, reviewId: rv.reviewId, input: { eventId: 'ev-taste', question: 'Subtitle style?', answer: 'Could be nicer', state: 'fail', blocking: false } });
  assert.equal(out.written, 1);
  let st = await review.taskReviewStatus(root, { taskId });
  assert.equal(st.status, 'ready');
  const disk = JSON.parse(await readFile(join(root, '.film/auto-edit/tasks', taskId, 'reviews', `${rv.reviewId}.json`), 'utf8'));
  assert.deepEqual(disk.assessments, []);
  const read = await review.readTaskReview(root, { taskId, reviewId: rv.reviewId });
  assert.equal(read.assessments.length, 2);

  // a blocking fail needs revision
  await review.assessTaskReview(root, { taskId, reviewId: rv.reviewId, input: { eventId: 'ev-fail', question: 'Color?', state: 'fail', reason: 'too dark', blocking: true } });
  st = await review.taskReviewStatus(root, { taskId });
  assert.equal(st.status, 'needs-revision');
  assert.ok(st.needsRevision.some((x) => x.code === 'assessment-failed'));
  await expectError(() => review.deliverTask(root, { taskId, deliveryId: 'd-blk1', hostAuthorize: { allow: true } }), 'delivery-refused', 1);

  // an open/unknown blocking assessment keeps the task pending
  const p2 = await makeProject();
  const rv2 = await review.runTaskReview(p2.root, { taskId: p2.taskId });
  await review.assessTaskReview(p2.root, { taskId: p2.taskId, reviewId: rv2.reviewId, input: { question: 'Color?', state: 'unknown', blocking: true } });
  const st2 = await review.taskReviewStatus(p2.root, { taskId: p2.taskId });
  assert.equal(st2.status, 'pending');
  assert.ok(st2.pending.some((x) => x.code === 'assessment-open'));

  // failing required host check -> needs-revision; unknown required check -> pending
  const p3 = await makeProject();
  await review.runTaskReview(p3.root, { taskId: p3.taskId, checks: [{ id: 'look', state: 'fail', reason: 'bad' }] });
  assert.equal((await review.taskReviewStatus(p3.root, { taskId: p3.taskId })).status, 'needs-revision');
  await review.runTaskReview(p3.root, { taskId: p3.taskId, checks: [{ id: 'look', state: 'unknown' }] });
  const st3 = await review.taskReviewStatus(p3.root, { taskId: p3.taskId });
  assert.equal(st3.status, 'pending');
  assert.ok(st3.pending.some((x) => x.code === 'check-unknown'));
});

/* ── status priority, stale, audio channel semantics ─────────────────────── */

test('taskReviewStatus: pending -> ready -> stale on film edit -> needs-revision after a fresh failing review -> delivered', async () => {
  const { root, taskId } = await makeProject({ task: { requirements: [{ id: 'r1', kind: 'required-range', source: 'a', range: [3, 5] }] } });
  await expectError(() => review.taskReviewStatus(root, { taskId: 'nope' }), 'task-missing', 2);
  let st = await review.taskReviewStatus(root, { taskId });
  assert.equal(st.schema, review.TASK_REVIEW_SCHEMA);
  assert.equal(st.kind, 'task-review-status');
  assert.equal(st.status, 'pending');
  assert.ok(st.pending.some((x) => x.code === 'review-missing'));

  // image-only review: channels never claim audio was listened to
  const rv = await review.runTaskReview(root, { taskId, provided: [{ ref: 'sheet.png', modality: 'image' }] });
  assert.deepEqual(rv.channels, { text: true, image: true, audio: false, video: false });
  st = await review.taskReviewStatus(root, { taskId });
  assert.equal(st.status, 'ready');
  assert.equal(st.ready, true);
  assert.equal(st.legacy.mapped, 'pending');
  assert.equal(st.deliverables[0].state, 'ready');

  // film edit: stale outranks needs-revision
  await writeFile(join(root, 'film.html'), PARTIAL_FILM);
  st = await review.taskReviewStatus(root, { taskId });
  assert.equal(st.status, 'stale');
  assert.ok(st.stale.some((x) => x.code === 'review-stale' && x.target === 'main'));
  assert.ok(st.needsRevision.some((x) => x.code === 'requirement-failed'));

  // a fresh review over the failing film leaves only needs-revision (unsatisfied explicit requirement blocks)
  await review.runTaskReview(root, { taskId });
  st = await review.taskReviewStatus(root, { taskId });
  assert.equal(st.status, 'needs-revision');
  assert.equal(st.stale.length, 0);
  assert.ok(st.needsRevision.some((x) => x.code === 'requirement-failed'));

  // audio listen requirement: fails when the mapped range is not audible, and blocks delivery
  const aud = await makeProject({
    film: PARTIAL_FILM,
    task: { requirements: [{ id: 'ra', kind: 'preserve-audio', source: 'a', range: [4, 5] }] },
  });
  await review.runTaskReview(aud.root, { taskId: aud.taskId, provided: [{ ref: 'sheet.png', modality: 'image' }] });
  const sta = await review.taskReviewStatus(aud.root, { taskId: aud.taskId });
  assert.equal(sta.status, 'needs-revision');
  assert.ok(sta.needsRevision.some((x) => x.code === 'requirement-failed'));
  const refused = await expectError(() => review.deliverTask(aud.root, { taskId: aud.taskId, deliveryId: 'd-aud', hostAuthorize: { allow: true } }), 'delivery-refused', 1);
  assert.ok(refused.data.reasons.some((r) => r.kind === 'requirement' && r.item === 'ra' && r.code === 'unmet'));

  // restore the film and deliver
  await writeFile(join(root, 'film.html'), BASE_FILM);
  await review.runTaskReview(root, { taskId });
  st = await review.taskReviewStatus(root, { taskId });
  assert.equal(st.status, 'ready');
  const receipt = await review.deliverTask(root, { taskId, deliveryId: 'dl1', expectedRev: st.taskRev, hostAuthorize: { allow: true, ref: 'ok-1' } });
  assert.equal(receipt.schema, review.TASK_DELIVERY_SCHEMA);
  assert.equal(receipt.delivered, true);
  st = await review.taskReviewStatus(root, { taskId });
  assert.equal(st.status, 'delivered');
  assert.equal(st.delivered, true);
  assert.equal(st.delivery.deliveryId, 'dl1');
  assert.deepEqual(st.delivery.nextActions, ['mark-task-completed']);
  assert.equal(st.legacy.mapped, 'pending');
});

/* ── file deliverables and artifact staleness ────────────────────────────── */

test('file deliverables: missing/stale artifact reasons, auto-selection and refusal after the artifact changes', async () => {
  const { root, taskId } = await makeProject({ task: { deliverables: [{ id: 'd1', kind: 'project' }, { id: 'render', kind: 'mp4', path: 'out.mp4' }] } });
  let st = await review.taskReviewStatus(root, { taskId });
  assert.equal(st.status, 'pending');
  const missing = st.deliverables.find((d) => d.id === 'render');
  assert.equal(missing.axis, 'file');
  assert.equal(missing.state, 'pending');
  assert.equal(missing.reason, 'artifact-missing');
  assert.ok(st.pending.some((p) => p.code === 'artifact-missing' && p.deliverable === 'render'));
  const report0 = await review.deliverTask(root, { taskId, deliveryId: 'df0', managed: false });
  assert.equal(report0.ready, false);
  assert.ok(report0.reasons.some((r) => r.kind === 'deliverable' && r.item === 'render' && r.code === 'missing'));
  await expectError(() => review.deliverTask(root, { taskId, deliveryId: 'df0', hostAuthorize: { allow: true } }), 'delivery-refused', 1);

  const art = await review.registerArtifact(root, { taskId, path: 'out.mp4', kind: 'mp4' });
  await review.runTaskReview(root, { taskId, target: 'main', now: 1000 });
  await review.runTaskReview(root, { taskId, target: `artifact:${art.artifactId}`, now: 2000 });
  st = await review.taskReviewStatus(root, { taskId });
  assert.equal(st.status, 'ready');
  assert.equal(st.deliverables.find((d) => d.id === 'render').state, 'ready');
  assert.equal(st.deliverables.find((d) => d.id === 'render').artifactId, art.artifactId);

  const receipt = await review.deliverTask(root, { taskId, deliveryId: 'df1', hostAuthorize: { allow: true, ref: 'auth-f' } });
  assert.deepEqual(receipt.artifactIds, [art.artifactId]);
  assert.equal(receipt.reviewIds.length, 2);
  assert.equal(receipt.delivered, true);

  // artifact edited on disk -> stale deliverable and refused delivery
  await writeFile(join(root, 'out.mp4'), 'out-edited');
  st = await review.taskReviewStatus(root, { taskId });
  assert.equal(st.status, 'stale');
  assert.ok(st.stale.some((s) => s.code === 'artifact-stale' && s.artifactId === art.artifactId));
  const row = st.deliverables.find((d) => d.id === 'render');
  assert.equal(row.state, 'stale');
  assert.ok(row.reasons.some((r) => r.cause === 'file-changed'));
  const refused = await expectError(() => review.deliverTask(root, { taskId, deliveryId: 'df2', hostAuthorize: { allow: true } }), 'delivery-refused', 1);
  assert.ok(refused.data.reasons.some((r) => r.kind === 'artifact' && r.item === art.artifactId && r.code === 'stale'));

  // artifact that goes missing entirely is reported as a missing/stale artifact reason
  const { root: r2, taskId: t2 } = await makeProject({ task: { deliverables: [{ id: 'render', kind: 'mp4', path: 'out.mp4' }] } });
  const art2 = await review.registerArtifact(r2, { taskId: t2, path: 'out.mp4', kind: 'mp4' });
  await review.runTaskReview(r2, { taskId: t2, target: `artifact:${art2.artifactId}` });
  await writeFile(join(r2, 'film.html'), BASE_FILM + '\n<!-- edited -->');
  await review.taskReviewStatus(r2, { taskId: t2 });
  const { rm } = await import('node:fs/promises');
  await rm(join(r2, 'out.mp4'));
  const st2 = await review.taskReviewStatus(r2, { taskId: t2 });
  assert.equal(st2.status, 'stale');
  assert.ok(st2.stale.some((s) => s.code === 'artifact-stale' && s.artifactId === art2.artifactId));
});

/* ── deliverTask authorization, idempotency, conflicts ───────────────────── */

test('deliverTask: unmanaged report writes nothing, managed needs authorization, idempotent replay, conflict on different request, expectedRev/filmHash refusals', async () => {
  const { root, taskId } = await makeProject();
  const rv = await review.runTaskReview(root, { taskId });
  const report = await review.deliverTask(root, { taskId, deliveryId: 'dl1', managed: false });
  assert.equal(report.kind, 'delivery-report');
  assert.equal(report.managed, false);
  assert.equal(report.delivered, false);
  assert.equal(report.ready, true);
  assert.deepEqual(report.nextActions, ['deliver-managed']);
  await expectError(() => readFile(join(root, '.film/auto-edit/tasks', taskId, 'deliveries/dl1.json')), 'ENOENT');

  await expectError(() => review.deliverTask(root, { taskId, deliveryId: 'dl1', managed: true }), 'authorization-required', 4);
  const denied = await expectError(() => review.deliverTask(root, { taskId, deliveryId: 'dl1', hostAuthorize: { allow: false, reason: 'no' } }), 'not-authorized', 4);
  assert.equal(denied.data.deliveryId, 'dl1');

  let seen = null;
  const receipt = await review.deliverTask(root, {
    taskId, deliveryId: 'dl1', expectedRev: report.taskRev, note: 'ship it', reviewIds: [rv.reviewId],
    hostAuthorize: (ctx) => { seen = ctx; return { allow: true, ref: 'auth-1', by: 'host' }; },
  });
  assert.equal(seen.kind, 'deliver');
  assert.equal(seen.deliveryId, 'dl1');
  assert.equal(seen.reviewIds[0], rv.reviewId);
  assert.equal(seen.filmHash, report.filmHash);
  assert.equal(receipt.schema, 'openfilm.task-delivery/1');
  assert.equal(receipt.delivered, true);
  assert.equal(receipt.managed, true);
  assert.equal(receipt.authorizationRef, 'auth-1');
  assert.equal(receipt.note, 'ship it');
  assert.equal(receipt.reviewIds[0], rv.reviewId);
  const onDisk = JSON.parse(await readFile(join(root, '.film/auto-edit/tasks', taskId, 'deliveries/dl1.json'), 'utf8'));
  assert.equal(onDisk.deliveryId, 'dl1');

  const replay = await review.deliverTask(root, { taskId, deliveryId: 'dl1', expectedRev: report.taskRev, reviewIds: [rv.reviewId], hostAuthorize: { allow: true } });
  assert.equal(replay.idempotent, true);
  assert.equal(replay.requestHash, receipt.requestHash);
  await expectError(() => review.deliverTask(root, { taskId, deliveryId: 'dl1', filmHash: `sha256:${'0'.repeat(64)}`, reviewIds: [rv.reviewId], hostAuthorize: { allow: true } }), 'delivery-id-conflict', 1);

  const revBad = await expectError(() => review.deliverTask(root, { taskId, deliveryId: 'dl2', expectedRev: Number(report.taskRev) + 99, hostAuthorize: { allow: true } }), 'task-stale', 3);
  assert.equal(revBad.data.code, 'task-stale');
  assert.equal(revBad.data.expected, report.taskRev);
  assert.equal(revBad.data.actual, Number(report.taskRev) + 99);

  const filmBad = await expectError(() => review.deliverTask(root, { taskId, deliveryId: 'dl3', filmHash: `sha256:${'0'.repeat(64)}`, hostAuthorize: { allow: true } }), 'delivery-refused', 1);
  assert.ok(filmBad.data.reasons.some((r) => r.kind === 'film' && r.code === 'stale' && r.cause === 'film-changed'));

  const idBad = await expectError(() => review.deliverTask(root, { taskId, deliveryId: 'dl4', artifactIds: ['a-missing'], reviewIds: ['rv-missing'], hostAuthorize: { allow: true } }), 'delivery-refused', 1);
  assert.ok(idBad.data.reasons.some((r) => r.kind === 'artifact' && r.item === 'a-missing' && r.code === 'missing'));
  assert.ok(idBad.data.reasons.some((r) => r.kind === 'review' && r.item === 'rv-missing' && r.code === 'missing'));

  await expectError(() => review.deliverTask(root, { taskId, deliveryId: 'bad id', hostAuthorize: { allow: true } }), 'invalid-arguments', 2);
  await expectError(() => review.deliverTask(root, { taskId, deliveryId: 'dl5', filmHash: 'nope', hostAuthorize: { allow: true } }), 'invalid-hash', 2);

  // cancelled task: blocked outranks everything and refuses delivery
  const { root: r2, taskId: t2 } = await makeProject();
  await review.runTaskReview(r2, { taskId: t2 });
  await cancelTask(r2, t2);
  const st2 = await review.taskReviewStatus(r2, { taskId: t2 });
  assert.equal(st2.status, 'blocked');
  assert.ok(st2.blocked.some((b) => b.code === 'task-cancelled'));
  const blockedErr = await expectError(() => review.deliverTask(r2, { taskId: t2, deliveryId: 'dc', hostAuthorize: { allow: true } }), 'delivery-refused', 1);
  assert.ok(blockedErr.data.reasons.some((r) => r.kind === 'task' && r.code === 'blocked'));
});

/* ── corrupt records, aliases, observeResult ─────────────────────────────── */

test('corrupt review records are reported as stale instead of crashing; aliases and observeResult share behavior', async () => {
  assert.equal(review.recordAssessment, review.assessTaskReview);
  assert.equal(review.deliveryStatus, review.taskReviewStatus);
  assert.equal(review.mapLegacyReviewStatus('not-reviewed'), 'pending');
  assert.equal(review.mapLegacyReviewStatus('stale'), 'stale');
  assert.equal(review.mapLegacyReviewStatus('done-with-waivers'), 'ready');

  const { root, taskId } = await makeProject();
  await review.runTaskReview(root, { taskId });
  const dir = join(root, '.film/auto-edit/tasks', taskId, 'reviews');
  await writeFile(join(dir, 'rvzz.json'), '{ broken');
  const corruptErr = await expectError(() => review.readTaskReview(root, { taskId, reviewId: 'rvzz' }), 'review-corrupt');
  assert.equal(corruptErr.code, 'review-corrupt');
  const st = await review.taskReviewStatus(root, { taskId });
  assert.equal(st.status, 'stale');
  assert.ok(st.stale.some((s) => s.code === 'review-corrupt'));

  const p = await makeProject();
  const plain = await review.observeResult(p.root, { taskId: p.taskId });
  assert.equal(plain.schema, 'openfilm.task-review/1');
  assert.equal(plain.assessments.length, 0);
  const combined = await review.observeResult(p.root, { taskId: p.taskId, input: { question: 'Looks right?', answer: 'Yes', state: 'pass', by: 'human' } });
  assert.equal(combined.assessments.length, 1);
  assert.equal(combined.assessment.state, 'pass');
  assert.equal(combined.written, 1);
  const read = await review.readTaskReview(p.root, { taskId: p.taskId, reviewId: combined.reviewId });
  assert.equal(read.assessments.length, 1);
  const fresh = await review.observeResult(p.root, { taskId: p.taskId });
  assert.notEqual(fresh.reviewId, combined.reviewId);
  assert.equal(fresh.assessments.length, 0);
});

/* ── CLI adapters ────────────────────────────────────────────────────────── */

test('taskReviewCli and taskDeliverCli: envelopes, text mode, help, exit codes and errors', async () => {
  const { root, taskId } = await makeProject();
  let { out, err, io } = ioFor(root);

  assert.equal(await review.taskReviewCli(['--help'], io), 0);
  assert.ok(out[0].includes('openfilm task review'));
  assert.ok(out[0].includes('--task'));
  assert.equal(out[0], renderHelp('task', { sub: 'review' }));
  assert.ok(!/[\u3400-\u9fff]/.test(out[0]));
  assert.equal(err.length, 0);
  out.length = 0;
  assert.equal(await review.taskReviewCli(['help', '--json'], io), 0);
  let env = JSON.parse(out[0]);
  assert.equal(env.schema, 'openfilm.cli-result/2');
  assert.equal(env.ok, true);
  assert.equal(env.command, 'task review');
  assert.equal(env.data.usage, review.TASK_REVIEW_CLI_HELP);
  assert.equal(env.data.familySchema, 'openfilm.task/1');
  out.length = 0;
  assert.equal(await review.taskDeliverCli(['help', '--json'], io), 0);
  env = JSON.parse(out[0]);
  assert.equal(env.schema, 'openfilm.cli-result/2');
  assert.equal(env.ok, true);
  assert.equal(env.command, 'task deliver');
  assert.equal(env.data.usage, review.TASK_DELIVER_CLI_HELP);
  assert.equal(env.data.usage, renderHelp('task', { sub: 'deliver' }));
  assert.ok(env.data.usage.includes('--task'));
  out.length = 0;
  assert.equal(await review.taskDeliverCli(['--help'], io), 0);
  assert.equal(out[0], renderHelp('task', { sub: 'deliver' }));

  out.length = 0;
  assert.equal(await review.taskReviewCli(['status', '--task', taskId, '--json'], io), 0);
  env = JSON.parse(out[0]);
  assert.equal(env.schema, 'openfilm.cli-result/2');
  assert.equal(env.ok, true);
  assert.equal(env.status, 'ok');
  assert.equal(env.command, 'task review status');
  assert.equal(env.data.familySchema, 'openfilm.task/1');
  assert.equal(env.data.status, 'pending');
  assert.deepEqual(Object.keys(env).sort(), ['command', 'data', 'nextActions', 'ok', 'schema', 'status', 'warnings']);

  out.length = 0;
  assert.equal(await review.taskReviewCli(['run', '--task', taskId, '--range', '0:2', '--provided', 'sheet.png', '--modality', 'image', '--check', 'look=pass', '--json'], io), 0);
  env = JSON.parse(out[0]);
  assert.equal(env.schema, 'openfilm.cli-result/2');
  assert.equal(env.status, 'ok');
  assert.equal(env.command, 'task review run');
  assert.equal(env.data.familySchema, 'openfilm.task/1');
  assert.equal(env.data.scope.range[0], 0);
  assert.ok(env.nextActions.length > 0 && env.nextActions.every((a) => a && ACTIONS[a.id]));
  assert.equal(env.data.channels.image, true);
  assert.equal(env.data.channels.audio, false);
  const reviewId = env.data.reviewId;
  assert.ok(env.data.checks.some((c) => c.id === 'look' && c.state === 'pass'));

  out.length = 0;
  assert.equal(await review.taskReviewCli(['assess', '--task', taskId, '--review', reviewId, '--question', 'Is it good?', '--answer', 'Yes', '--state', 'pass', '--by', 'human', '--event-id', 'cjev1', '--json'], io), 0);
  env = JSON.parse(out[0]);
  assert.equal(env.schema, 'openfilm.cli-result/2');
  assert.equal(env.status, 'ok');
  assert.equal(env.command, 'task review assess');
  assert.equal(env.data.familySchema, 'openfilm.task/1');
  assert.equal(env.data.written, 1);
  out.length = 0;
  assert.equal(await review.taskReviewCli(['assess', '--task', taskId, '--review', reviewId, '--question', 'Is it good?', '--answer', 'Yes', '--state', 'pass', '--by', 'human', '--event-id', 'cjev1', '--json'], io), 0);
  assert.equal(JSON.parse(out[0]).data.deduplicated, 1);

  out.length = 0;
  assert.equal(await review.taskReviewCli(['status', '--task', taskId], io), 0);
  assert.match(out[0], /status ready/);
  assert.ok(!/[\u3400-\u9fff]/.test(out[0]));

  // deliver --json unmanaged when ready exits 0; --managed without hostAuthorize exits 4
  out.length = 0;
  assert.equal(await review.taskDeliverCli(['deliver', '--task', taskId, '--delivery-id', 'cli-d1', '--unmanaged', '--json'], io), 0);
  env = JSON.parse(out[0]);
  assert.equal(env.schema, 'openfilm.cli-result/2');
  assert.equal(env.status, 'ok');
  assert.equal(env.command, 'task deliver');
  assert.equal(env.data.familySchema, 'openfilm.task/1');
  assert.equal(env.data.ready, true);
  assert.equal(env.data.managed, false);

  out.length = 0;
  assert.equal(await review.taskDeliverCli(['--task', taskId, '--delivery-id', 'cli-d2', '--managed', '--json'], io), 4);
  env = JSON.parse(out[0]);
  assert.equal(env.schema, 'openfilm.cli-result/2');
  assert.equal(env.ok, false);
  assert.equal(env.status, 'error');
  assert.equal(env.data, null);
  assert.equal(env.error.code, 'authorization-required');
  assert.equal(env.error.exitCode, 4);
  assert.ok(env.nextActions.length > 0 && env.nextActions.every((a) => a && ACTIONS[a.id]));

  out.length = 0;
  const managedIo = ioFor(root, { hostAuthorize: { allow: true, ref: 'cli-auth' } });
  assert.equal(await review.taskDeliverCli(['--task', taskId, '--delivery-id', 'cli-d3', '--expected-rev', String((await review.taskReviewStatus(root, { taskId })).taskRev), '--json'], managedIo.io), 0);
  env = JSON.parse(managedIo.out[0]);
  assert.equal(env.data.delivered, true);
  assert.equal(env.data.authorizationRef, 'cli-auth');

  managedIo.out.length = 0;
  assert.equal(await review.taskDeliverCli(['--task', taskId, '--delivery-id', 'cli-d4', '--film-hash', 'bad', '--json'], managedIo.io), 2);
  env = JSON.parse(managedIo.out[0]);
  assert.equal(env.schema, 'openfilm.cli-result/2');
  assert.equal(env.status, 'error');
  assert.equal(env.error.code, 'invalid-hash');
  assert.equal(env.error.exitCode, 2);
  assert.ok(env.nextActions.length > 0 && env.nextActions.every((a) => a && ACTIONS[a.id]));

  out.length = 0;
  assert.equal(await review.taskReviewCli(['frobnicate', '--json'], io), 2);
  env = JSON.parse(out[0]);
  assert.equal(env.schema, 'openfilm.cli-result/2');
  assert.equal(env.status, 'error');
  assert.equal(env.data, null);
  assert.equal(env.error.code, 'invalid-arguments');
  assert.equal(env.error.exitCode, 2);
  assert.ok(env.nextActions.length > 0 && env.nextActions.every((a) => a && ACTIONS[a.id]));
  out.length = 0;
  assert.equal(await review.taskReviewCli(['status', '--json'], io), 2);
  env = JSON.parse(out[0]);
  assert.equal(env.error.code, 'invalid-arguments');
  assert.deepEqual(env.error.details.missing, ['--task']);
  assert.equal(env.error.exitCode, 2);
  out.length = 0;
  assert.equal(await review.taskReviewCli(['assess', '--json'], io), 2);
  env = JSON.parse(out[0]);
  assert.equal(env.error.code, 'invalid-arguments');
  assert.deepEqual(env.error.details.missing, ['--task', '--review', '--question', '--answer|--state']);
  assert.equal(env.error.exitCode, 2);
  out.length = 0;
  assert.equal(await review.taskDeliverCli(['--json'], io), 2);
  env = JSON.parse(out[0]);
  assert.equal(env.error.code, 'invalid-arguments');
  assert.deepEqual(env.error.details.missing, ['--task', '--delivery-id']);
  assert.equal(env.error.exitCode, 2);
  assert.ok(env.nextActions.length > 0 && env.nextActions.every((a) => a && ACTIONS[a.id]));

  const bare = await mkdtemp(join(tmpdir(), 'of-task-review-bare-'));
  const bareIo = ioFor(bare);
  assert.equal(await review.taskReviewCli(['status', '--task', taskId, '--json'], bareIo.io), 2);
  assert.equal(JSON.parse(bareIo.out[0]).error.code, 'not-a-project');

  const textIo = ioFor(root);
  out = [];
  assert.equal(await review.taskDeliverCli(['--task', taskId, '--delivery-id', 'cli-d5', '--unmanaged'], textIo.io), 0);
  assert.ok(textIo.out.length >= 1);
  assert.match(textIo.out.join('\n'), /task deliver/);
  assert.equal(textIo.err.length, 0);
});

test('T4 review keeps expected-hash-missing unverified for unbound preserve-file and points to bind-file', async () => {
  const { root, taskId } = await makeProject({
    files: { 'notes.txt': 'notes' },
    task: { requirements: [{ id: 'notes', kind: 'preserve-file', path: 'notes.txt' }] },
  });
  try {
    const v = await review.verifyRequirements(root, { taskId });
    const row = v.requirements.find((r) => r.id === 'notes');
    assert.equal(row.state, 'unverified');
    assert.equal(row.reason, 'expected-hash-missing');
    assert.ok(Array.isArray(row.nextActions));
    assert.ok(row.nextActions.includes('bind-file'));
  } finally { await rm(root, { recursive: true, force: true }); }
});


test('T16 task review and deliver reject stale expected-rev with task-stale exit 3', async () => {
  const { root, taskId, taskRev } = await makeProject();
  try {
    let caught = null;
    try { await review.runTaskReview(root, { taskId, expectedRev: Number(taskRev) + 7 }); } catch (e) { caught = e; }
    assert.ok(caught);
    assert.equal(caught.code, 'task-stale');
    assert.equal(caught.exitCode, 3);
    assert.equal(caught.data.code, 'task-stale');
    assert.equal(caught.data.expected, taskRev);
    assert.equal(caught.data.actual, Number(taskRev) + 7);
    const st = await review.taskReviewStatus(root, { taskId });
    assert.equal(st.reviews.length, 0, 'stale review writes nothing');

    const { out, io } = ioFor(root);
    assert.equal(await review.taskReviewCli(['run', '--task', taskId, '--expected-rev', '99', '--json'], io), 3);
    const env = JSON.parse(out[0]);
    assert.equal(env.schema, 'openfilm.cli-result/2');
    assert.equal(env.ok, false);
    assert.equal(env.status, 'error');
    assert.equal(env.error.code, 'task-stale');
    assert.equal(env.error.exitCode, 3);

    const { out: out2, io: io2 } = ioFor(root);
    assert.equal(await review.taskDeliverCli(['--task', taskId, '--delivery-id', 'stale-d', '--expected-rev', '99', '--managed', '--json'], io2), 3);
    const env2 = JSON.parse(out2[0]);
    assert.equal(env2.error.code, 'task-stale');
    assert.equal(env2.error.exitCode, 3);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('registerArtifact denies reserved host files case-insensitively and symlink escapes', async () => {
  const { root, taskId } = await makeProject();
  await mkdir(join(root, '.film/auto-edit/tasks/other'), { recursive: true });
  await mkdir(join(root, '.film/auto-edit/tasks', taskId, 'reviews'), { recursive: true });
  await writeFile(join(root, '.film/review.json'), '{}');
  await writeFile(join(root, '.film/auto-edit/tasks/other/task.json'), '{}');
  await writeFile(join(root, '.film/auto-edit/tasks', taskId, 'reviews', 'x.json'), '{}');
  for (const bad of [
    '.film/review.json', `.film/auto-edit/tasks/${taskId}/reviews/x.json`,
    '.film/auto-edit/tasks/other/task.json',
  ]) {
    await expectError(() => review.registerArtifact(root, { taskId, path: bad, kind: 'project' }), 'path-denied', 2);
  }
  /* film.html is denied too, including a different case where the filesystem resolves it */
  await expectError(() => review.registerArtifact(root, { taskId, path: 'film.html', kind: 'project' }), 'path-denied', 2);
  if (process.platform === 'win32') await expectError(() => review.registerArtifact(root, { taskId, path: 'FILM.HTML', kind: 'project' }), 'path-denied', 2);
  const outside = await mkdtemp(join(tmpdir(), 'openfilm-outside-'));
  try {
    await writeFile(join(outside, 'secret.txt'), 'secret');
    let linked = false;
    try {
      await symlink(join(outside, 'secret.txt'), join(root, 'link.txt'), 'file');
      linked = true;
    } catch (e) {
      if (!['EPERM', 'EACCES', 'ENOTSUP', 'UNKNOWN'].includes(e?.code)) throw e;
    }
    if (linked) {
      await expectError(() => review.registerArtifact(root, { taskId, path: 'link.txt', kind: 'mp4' }), 'path-denied', 2);
    }
  } finally { await rm(outside, { recursive: true, force: true }); }
});
