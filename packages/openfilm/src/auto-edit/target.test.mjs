import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filmHtml } from '../film-doc.mjs';
import { filmHashOf, filmRevOf } from './core.mjs';
import { parseTarget, candidateFiles, artifactFiles, findTargetFile, targetView } from './target.mjs';

const mainFilm = () => filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [{ id: 'm', src: 'assets/a.mp4', at: 0, time: [0, 2] }] }] });

async function project(t) {
  const dir = await mkdtemp(join(tmpdir(), 'af-target-'));
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(dir, { recursive: true, force: true }); });
  await writeFile(join(dir, 'film.html'), mainFilm());
  return dir;
}

test('parseTarget accepts main, candidate, artifact strings and objects; rejects bad forms with exit 2', () => {
  assert.deepEqual(parseTarget('main'), { kind: 'main' });
  assert.deepEqual(parseTarget(undefined), { kind: 'main' });
  assert.deepEqual(parseTarget('candidate:c1', { taskId: 't1' }), { kind: 'candidate', id: 'c1', taskId: 't1', trialId: null });
  assert.deepEqual(parseTarget('artifact:a1'), { kind: 'artifact', id: 'a1', taskId: null });
  assert.deepEqual(parseTarget({ kind: 'candidate', candidateId: 'c1', taskId: 't1', trialId: 'tr1' }), { kind: 'candidate', id: 'c1', taskId: 't1', trialId: 'tr1' });
  for (const bad of ['candidate:', 'candidate:../x', 'unknown:1', 42, { kind: 'nope' }, { kind: 'candidate' }]) {
    assert.throws(() => parseTarget(bad), (e) => e.code === 'invalid-target' && e.exitCode === 2, JSON.stringify(bad));
  }
});

test('targetView reads main with content hash and rev', async (t) => {
  const dir = await project(t);
  const view = targetView(dir, 'main');
  const text = await readFile(join(dir, 'film.html'), 'utf8');
  assert.equal(view.root, dir);
  assert.equal(view.entry, 'film.html');
  assert.equal(view.filmText, text);
  assert.equal(view.filmHash, filmHashOf(text));
  assert.equal(view.filmRev, filmRevOf(view.filmHash));
  assert.deepEqual(view.origin, { kind: 'main', path: 'film.html' });
});

test('candidate and artifact targets resolve to their own snapshots and never fall back to main', async (t) => {
  const dir = await project(t);
  const cdir = join(dir, '.film', 'auto-edit', 'tasks', 't1', 'trials', 'tr1', 'c1');
  await mkdir(cdir, { recursive: true });
  await writeFile(join(cdir, 'candidate.json'), JSON.stringify({ id: 'c1', baseHash: filmHashOf(mainFilm()) }));
  const candidateFilm = filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [{ id: 'c', src: 'assets/a.mp4', at: 1, time: [0, 1] }] }] });
  assert.notEqual(candidateFilm, mainFilm());
  await writeFile(join(cdir, 'film.html'), candidateFilm);

  const view = targetView(dir, 'candidate:c1', { taskId: 't1' });
  assert.notEqual(view.filmHash, filmHashOf(mainFilm()));
  assert.equal(view.filmHash, filmHashOf(candidateFilm));
  assert.equal(view.root, dir);
  assert.equal(view.entry, 'film.html');
  assert.deepEqual(view.origin, {
    kind: 'candidate', id: 'c1', taskId: 't1', trialId: 'tr1',
    path: '.film/auto-edit/tasks/t1/trials/tr1/c1/film.html',
  });
  assert.equal(candidateFiles(dir, { id: 'c1', taskId: 't1' }).trialId, 'tr1');
  assert.equal(findTargetFile(dir, { kind: 'candidate', id: 'c1', taskId: 't1' }).target.taskId, 't1');

  const adir = join(dir, '.film', 'auto-edit', 'tasks', 't1', 'artifacts');
  await mkdir(adir, { recursive: true });
  await writeFile(join(adir, 'a1.json'), JSON.stringify({ id: 'a1', sha256: 'abc' }));
  const artFilm = filmHtml({ stage: { w: 320, h: 180 }, tracks: [{ clips: [{ id: 'a', src: 'assets/a.mp4', at: 2, time: [0, 0.5] }] }] });
  await writeFile(join(adir, 'a1.html'), artFilm);
  const art = targetView(dir, 'artifact:a1', { taskId: 't1' });
  assert.equal(art.filmHash, filmHashOf(artFilm));
  assert.deepEqual(art.origin, { kind: 'artifact', id: 'a1', taskId: 't1', path: '.film/auto-edit/tasks/t1/artifacts/a1.html' });
  assert.equal(artifactFiles(dir, { id: 'a1', taskId: 't1' }).hasHtml, true);
});

test('artifact without sibling html falls back to main only when explicitly marked', async (t) => {
  const dir = await project(t);
  const adir = join(dir, '.film', 'auto-edit', 'tasks', 't1', 'artifacts');
  await mkdir(adir, { recursive: true });
  await writeFile(join(adir, 'a2.json'), JSON.stringify({ id: 'a2' }));
  const view = targetView(dir, 'artifact:a2', { taskId: 't1' });
  assert.equal(view.filmText, mainFilm());
  assert.equal(view.origin.kind, 'artifact');
  assert.equal(view.origin.fallback, 'main');
});

test('missing candidate, missing candidate film and missing artifact throw target-missing (exit 2), never main', async (t) => {
  const dir = await project(t);
  assert.throws(() => targetView(dir, 'candidate:nope'), (e) => e.code === 'target-missing' && e.exitCode === 2);
  assert.throws(() => targetView(dir, 'artifact:nope'), (e) => e.code === 'target-missing' && e.exitCode === 2);
  const cdir = join(dir, '.film', 'auto-edit', 'tasks', 't1', 'trials', 'tr1', 'partial');
  await mkdir(cdir, { recursive: true });
  await writeFile(join(cdir, 'candidate.json'), '{}');
  assert.throws(() => targetView(dir, 'candidate:partial', { taskId: 't1' }), (e) => e.code === 'target-missing' && e.exitCode === 2);
  const bdir = join(dir, '.film', 'auto-edit', 'tasks', 't1', 'trials', 'tr1', 'broken');
  await mkdir(bdir, { recursive: true });
  await writeFile(join(bdir, 'candidate.json'), '{not json');
  await writeFile(join(bdir, 'film.html'), mainFilm());
  assert.throws(() => targetView(dir, 'candidate:broken', { taskId: 't1' }), (e) => e.code === 'target-corrupt' && e.exitCode === 2);
  assert.throws(() => targetView(dir, 'candidate:partial', { taskId: 'other' }), (e) => e.code === 'target-missing' && e.exitCode === 2);
});

test('candidate id in two tasks is ambiguous without taskId and resolved with it', async (t) => {
  const dir = await project(t);
  for (const task of ['t1', 't2']) {
    const cdir = join(dir, '.film', 'auto-edit', 'tasks', task, 'trials', 'tr1', 'same');
    await mkdir(cdir, { recursive: true });
    await writeFile(join(cdir, 'candidate.json'), '{}');
    await writeFile(join(cdir, 'film.html'), mainFilm());
  }
  assert.throws(() => targetView(dir, 'candidate:same'), (e) => e.code === 'target-ambiguous' && e.exitCode === 2);
  assert.equal(targetView(dir, 'candidate:same', { taskId: 't2' }).origin.taskId, 't2');
});

test('missing main film throws target-missing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'af-target-empty-'));
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(dir, { recursive: true, force: true }); });
  assert.throws(() => targetView(dir, 'main'), (e) => e.code === 'target-missing' && e.exitCode === 2);
});
