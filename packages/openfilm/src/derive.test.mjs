import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collectGarbage,
  deriveAsset,
  deriveList,
  deriveShow,
  DeriveError,
  recipeArgs,
  removeDerived,
  sha256OfFile,
} from './derive.mjs';
import { filmHtml } from './film-doc.mjs';

async function project(t) {
  const root = await mkdtemp(join(tmpdir(), 'of-derive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.film'), { recursive: true });
  await mkdir(join(root, 'assets'), { recursive: true });
  const input = join(root, 'assets', 'a.mp4');
  await writeFile(input, 'source-bytes');
  const sha256 = await sha256OfFile(input);
  await writeFile(join(root, '.film', 'cards.json'), JSON.stringify({
    schema: 'cards-index/0',
    version: 1,
    media: { 'assets/a.mp4': { sha256, size: 12, mtime: 100, duration: 10, state: 'done' } },
  }));
  await writeFile(join(root, 'film.html'), filmHtml({ stage: { w: 320, h: 180 }, tracks: [] }));
  return { root, input, sha256 };
}

/** A runner that writes the bytes the caller names, as ffmpeg would. */
const writing = (calls, bytes = 'derived-bytes') => async (job) => {
  calls.push(job);
  await writeFile(job.output, `${bytes}-${calls.length}`);
};

test('derive writes the file once, records its lineage, and returns it on the second ask', async (t) => {
  const { root, input, sha256 } = await project(t);
  const calls = [];
  const source = { sha256, path: 'assets/a.mp4', duration: 10 };
  const first = await deriveAsset({
    project: root, input, source, range: { t0: 1.2, t1: 2.8 }, recipe: 'trim', confirm: true, run: writing(calls),
  });
  assert.equal(first.cached, false);
  assert.equal(calls.length, 1);
  assert.match(first.asset.id, /^drv_[0-9a-f]{16}$/);
  assert.equal(first.asset.schema, 'derived-asset/0');
  assert.equal(first.asset.derivedFrom.sha256, sha256);
  assert.deepEqual(first.asset.derivedFrom.range, { t0: 1.2, t1: 2.8 });
  assert.equal(first.asset.recipe.id, 'trim');
  assert.equal(first.asset.recipe.class, 'A');
  assert.equal(first.asset.generation, 0);
  assert.equal(first.asset.synthetic, false);
  assert.equal(first.asset.bytes, (await stat(join(root, first.asset.path))).size);
  assert.equal(first.asset.sha256, await sha256OfFile(join(root, first.asset.path)));
  assert.match(first.asset.path, /^assets\/derived\/a\.drv_[0-9a-f]{16}\.1200-2800\.mp4$/);

  const again = await deriveAsset({
    project: root, input, source, range: { t0: 1.2, t1: 2.8 }, recipe: 'trim', confirm: true, run: writing(calls),
  });
  assert.equal(again.cached, true);
  assert.equal(again.asset.id, first.asset.id);
  assert.equal(calls.length, 1, 'the same derivation is not run twice');

  const index = JSON.parse(await readFile(join(root, '.film', 'derived.json'), 'utf8'));
  assert.equal(index.schema, 'derived-index/0');
  assert.equal(index.assets[first.asset.id].path, first.asset.path);

  assert.deepEqual((await deriveList(root)).map((asset) => asset.id), [first.asset.id]);
  assert.equal((await deriveShow(root, first.asset.id)).path, first.asset.path);
  assert.equal(await deriveShow(root, 'drv_0000000000000000'), null);
});

test('derive refuses without confirmation, outside the source, and when the source changed', async (t) => {
  const { root, input, sha256 } = await project(t);
  const source = { sha256, path: 'assets/a.mp4', duration: 10 };
  const base = { project: root, input, source, range: { t0: 1, t1: 2 }, recipe: 'trim', run: writing([]) };

  await assert.rejects(deriveAsset(base), (error) => error instanceof DeriveError && error.code === 'needs-confirmation');
  await assert.rejects(deriveAsset({ ...base, range: { t0: 2, t1: 1 }, confirm: true }), (error) => error.code === 'invalid-range');
  await assert.rejects(deriveAsset({ ...base, range: { t0: 0, t1: 11 }, confirm: true }), (error) => error.code === 'invalid-range');
  await assert.rejects(deriveAsset({ ...base, recipe: 'nope', confirm: true }), (error) => error.code === 'unknown-recipe');
  await assert.rejects(
    deriveAsset({ ...base, source: { ...source, sha256: 'b'.repeat(64) }, confirm: true }),
    (error) => error.code === 'source-changed',
  );
  assert.equal((await deriveList(root)).length, 0, 'a refused derivation leaves no index entry');
});

test('a derived file may be derived once more, and generation 2 is the last', async (t) => {
  const { root, input, sha256 } = await project(t);
  const calls = [];
  const first = await deriveAsset({
    project: root, input, source: { sha256, path: 'assets/a.mp4', duration: 10 },
    range: { t0: 0, t1: 2 }, recipe: 'trim', confirm: true, run: writing(calls),
  });
  const secondInput = join(root, first.asset.path);
  const second = await deriveAsset({
    project: root, input: secondInput, source: { sha256: first.asset.sha256, path: first.asset.path, duration: 2 },
    range: { t0: 0, t1: 1 }, recipe: 'trim', confirm: true, run: writing(calls),
  }).catch((error) => error);
  assert.equal(second.code, 'generation-limit', 'a derived source needs --allow-generation');

  const allowed = await deriveAsset({
    project: root, input: secondInput, source: { sha256: first.asset.sha256, path: first.asset.path, duration: 2 },
    range: { t0: 0, t1: 1 }, recipe: 'trim', confirm: true, allowGeneration: true, run: writing(calls),
  });
  assert.equal(allowed.asset.generation, 1);

  const thirdInput = join(root, allowed.asset.path);
  const last = await deriveAsset({
    project: root, input: thirdInput, source: { sha256: allowed.asset.sha256, path: allowed.asset.path, duration: 1 },
    range: { t0: 0, t1: 0.5 }, recipe: 'trim', confirm: true, allowGeneration: true, run: writing(calls),
  });
  assert.equal(last.asset.generation, 2);

  const past = await deriveAsset({
    project: root, input: join(root, last.asset.path), source: { sha256: last.asset.sha256, path: last.asset.path, duration: 0.5 },
    range: { t0: 0, t1: 0.4 }, recipe: 'trim', confirm: true, allowGeneration: true, run: writing(calls),
  }).catch((error) => error);
  assert.equal(past.code, 'generation-limit');
});

test('garbage collection keeps what the film or a proposal refers to, and rm refuses those', async (t) => {
  const { root, input, sha256 } = await project(t);
  const calls = [];
  const source = { sha256, path: 'assets/a.mp4', duration: 10 };
  const kept = await deriveAsset({ project: root, input, source, range: { t0: 0, t1: 1 }, recipe: 'trim', confirm: true, run: writing(calls) });
  const loose = await deriveAsset({ project: root, input, source, range: { t0: 2, t1: 3 }, recipe: 'trim', confirm: true, run: writing(calls) });

  await writeFile(join(root, 'film.html'), filmHtml({
    stage: { w: 320, h: 180 },
    tracks: [{ clips: [{ src: kept.asset.path }] }],
  }));

  const dry = await collectGarbage(root, { dryRun: true });
  assert.deepEqual(dry.keep, [kept.asset.id]);
  assert.deepEqual(dry.collect, [loose.asset.id]);
  assert.equal((await deriveList(root)).length, 2, 'a dry run removes nothing');

  const done = await collectGarbage(root);
  assert.deepEqual(done.deleted, [loose.asset.path]);
  assert.deepEqual((await deriveList(root)).map((asset) => asset.id), [kept.asset.id]);
  await assert.rejects(stat(join(root, loose.asset.path)), { code: 'ENOENT' });
  assert.ok((await stat(join(root, kept.asset.path))).size > 0);
  assert.ok((await stat(input)).size > 0, 'the source is never collected');

  await assert.rejects(removeDerived(root, kept.asset.id), (error) => error.code === 'in-use');
  assert.deepEqual(await removeDerived(root, loose.asset.id), { removed: false }, 'a collected asset is already gone');
});

test('recipe args cut the span asked for; copy keeps the streams and exact re-encodes', () => {
  assert.deepEqual(recipeArgs({ input: 'in.mp4', output: 'out.mp4', recipe: 'trim', mode: 'copy', t0: 1.5, t1: 2.5 }), [
    '-ss', '1.5', '-i', 'in.mp4', '-t', '1', '-c', 'copy', '-avoid_negative_ts', 'make_zero', 'out.mp4',
  ]);
  assert.deepEqual(recipeArgs({ input: 'in.mp4', output: 'out.m4a', recipe: 'trim-audio', mode: 'exact', t0: 2, t1: 3 }), [
    '-ss', '2', '-i', 'in.mp4', '-t', '1', '-vn', '-c:a', 'aac', '-b:a', '192k', 'out.m4a',
  ]);
});
