import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

const hasFfmpeg = (() => {
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; }
})();
const ffmpeg = { skip: !hasFfmpeg && 'no ffmpeg', timeout: 180_000 };

test('derive writes the file once, records its lineage, and returns it on the second ask', async (t) => {
  const { root, input, sha256 } = await project(t);
  const calls = [];
  const source = { sha256, path: 'assets/a.mp4', duration: 10, tech: { fps: 30 } };
  const first = await deriveAsset({
    project: root, input, source, range: { t0: 1.2, t1: 2.8 }, recipe: 'trim', confirm: true, run: writing(calls),
  });
  assert.equal(first.cached, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].mode, 'visually-lossless', 'the default is not copy');
  assert.match(first.asset.id, /^drv_[0-9a-f]{16}$/);
  assert.equal(first.asset.schema, 'derived-asset/0');
  assert.equal(first.asset.derivedFrom.sha256, sha256);
  assert.deepEqual(first.asset.derivedFrom.range, {
    t0: 1.2,
    t1: 2.8,
    frames: { t0: 36, t1: 84, fps: 30, deltaMs: 0 },
  });
  assert.equal(first.asset.recipe.id, 'trim');
  assert.equal(first.asset.recipe.class, 'A');
  assert.deepEqual(first.asset.recipe.params, { mode: 'visually-lossless', fps: 30 });
  assert.equal(first.asset.generation, 1, 'a source is generation 0, so its first derivation is 1');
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
  await assert.rejects(deriveAsset({ ...base, recipe: 'nope', confirm: true }), (error) => error.code === 'recipe-unsupported');
  await assert.rejects(
    deriveAsset({ ...base, source: { ...source, sha256: 'b'.repeat(64) }, confirm: true }),
    (error) => error.code === 'source-changed',
  );
  assert.equal((await deriveList(root)).length, 0, 'a refused derivation leaves no index entry');
});

test('a cached derivation whose file is gone is rebuilt, not answered as cached', async (t) => {
  const { root, input, sha256 } = await project(t);
  const calls = [];
  const source = { sha256, path: 'assets/a.mp4', duration: 10, tech: { fps: 30 } };
  const base = { project: root, input, source, range: { t0: 1.2, t1: 2.8 }, recipe: 'trim', confirm: true, run: writing(calls) };
  const first = await deriveAsset(base);
  assert.equal(first.cached, false);

  await rm(join(root, first.asset.path));
  await assert.rejects(deriveAsset({ ...base, confirm: false }), (error) => error.code === 'needs-confirmation', 'rebuilding writes a file, so it needs confirmation');
  assert.equal(calls.length, 1, 'a refused rebuild runs nothing');

  const rebuilt = await deriveAsset(base);
  assert.equal(rebuilt.cached, false);
  assert.equal(rebuilt.asset.id, first.asset.id, 'the same derivation has the same identity');
  assert.equal(calls.length, 2);
  assert.ok((await stat(join(root, rebuilt.asset.path))).size > 0);

  const again = await deriveAsset(base);
  assert.equal(again.cached, true, 'the rebuilt file is found again');
  assert.equal(calls.length, 2);
});

test('generation starts at 1; only a derivation past 2 needs --allow-generation', async (t) => {
  const { root, input, sha256 } = await project(t);
  const calls = [];
  const first = await deriveAsset({
    project: root, input, source: { sha256, path: 'assets/a.mp4', duration: 10 },
    range: { t0: 0, t1: 2 }, recipe: 'trim', confirm: true, run: writing(calls),
  });
  assert.equal(first.asset.generation, 1);

  const second = await deriveAsset({
    project: root, input: join(root, first.asset.path), source: { sha256: first.asset.sha256, path: first.asset.path, duration: 2 },
    range: { t0: 0, t1: 1 }, recipe: 'trim', confirm: true, run: writing(calls),
  });
  assert.equal(second.asset.generation, 2, 'generation 2 does not need the flag');

  const refused = await deriveAsset({
    project: root, input: join(root, second.asset.path), source: { sha256: second.asset.sha256, path: second.asset.path, duration: 1 },
    range: { t0: 0, t1: 0.5 }, recipe: 'trim', confirm: true, run: writing(calls),
  }).catch((error) => error);
  assert.equal(refused.code, 'generation-limit');
  assert.match(refused.message, /3/, 'the error reports the generation it reached');

  const allowed = await deriveAsset({
    project: root, input: join(root, second.asset.path), source: { sha256: second.asset.sha256, path: second.asset.path, duration: 1 },
    range: { t0: 0, t1: 0.5 }, recipe: 'trim', confirm: true, allowGeneration: true, run: writing(calls),
  });
  assert.equal(allowed.asset.generation, 3);
});

test('copy is used only for a keyframe-aligned start; otherwise it falls back and says so', async (t) => {
  const { root, input, sha256 } = await project(t);
  const calls = [];
  const source = { sha256, path: 'assets/a.mp4', duration: 10, tech: { fps: 30 } };
  const aligned = await deriveAsset({
    project: root, input, source, range: { t0: 1.2, t1: 2.8 }, recipe: 'trim', mode: 'copy',
    confirm: true, keyframes: [0, 1.2], run: writing(calls),
  });
  assert.equal(calls[0].mode, 'copy');
  assert.equal(aligned.asset.recipe.params.mode, 'copy');
  assert.ok(!aligned.warnings.includes('copy-fallback'));

  const fallback = await deriveAsset({
    project: root, input, source, range: { t0: 1.5, t1: 2.5 }, recipe: 'trim', mode: 'copy',
    confirm: true, keyframes: [0, 1.2], run: writing(calls),
  });
  assert.equal(calls[1].mode, 'visually-lossless');
  assert.equal(fallback.asset.recipe.params.mode, 'visually-lossless');
  assert.ok(fallback.warnings.includes('copy-fallback'));
});

test('the mode is part of the derivation identity', async (t) => {
  const { root, input, sha256 } = await project(t);
  const calls = [];
  const source = { sha256, path: 'assets/a.mp4', duration: 10, tech: { fps: 30 } };
  const copied = await deriveAsset({
    project: root, input, source, range: { t0: 1.2, t1: 2.8 }, recipe: 'trim', mode: 'copy',
    confirm: true, keyframes: [1.2], run: writing(calls),
  });
  const lossless = await deriveAsset({
    project: root, input, source, range: { t0: 1.2, t1: 2.8 }, recipe: 'trim', mode: 'visually-lossless',
    confirm: true, run: writing(calls),
  });
  assert.notEqual(lossless.asset.id, copied.asset.id);
  assert.equal(calls.length, 2, 'a different mode is a different derivation');
  assert.equal(copied.asset.recipe.params.mode, 'copy');
  assert.equal(lossless.asset.recipe.params.mode, 'visually-lossless');
});

test('derive aligns the span to the source frames and records them', async (t) => {
  const { root, input, sha256 } = await project(t);
  const result = await deriveAsset({
    project: root, input, source: { sha256, path: 'assets/a.mp4', duration: 10, tech: { fps: 30 } },
    range: { t0: 1.22, t1: 2.78 }, recipe: 'trim', confirm: true, run: writing([]),
  });
  assert.deepEqual(result.asset.derivedFrom.range, {
    t0: 1.2,
    t1: 2.8,
    frames: { t0: 36, t1: 84, fps: 30, deltaMs: -20 },
  });
  assert.match(result.asset.path, /\.1200-2800\.mp4$/);
  assert.ok(result.warnings.includes('range-not-frame-aligned'));
});

test('trim-audio defaults to pcm: a WAV for analysis, as SPEC-019 §7.1 says', async (t) => {
  const { root, input, sha256 } = await project(t);
  const calls = [];
  const result = await deriveAsset({
    project: root, input, source: { sha256, path: 'assets/a.mp4', duration: 10 }, range: { t0: 1, t1: 2.5 },
    recipe: 'trim-audio', confirm: true, run: writing(calls),
  });
  assert.equal(calls[0].mode, 'pcm');
  assert.match(result.asset.path, /\.wav$/, 'the analysis copy is PCM in WAV');
  assert.equal(result.asset.recipe.params.mode, 'pcm');

  const lossy = await deriveAsset({
    project: root, input, source: { sha256, path: 'assets/a.mp4', duration: 10 }, range: { t0: 1, t1: 2.5 },
    recipe: 'trim-audio', mode: 'visually-lossless', confirm: true, run: writing(calls),
  });
  assert.match(lossy.asset.path, /\.m4a$/, 'a re-encoded audio clip stays AAC');
  assert.notEqual(lossy.asset.id, result.asset.id, 'the mode is part of the identity');

  await assert.rejects(
    deriveAsset({ project: root, input, source: { sha256, path: 'assets/a.mp4', duration: 10 }, range: { t0: 1, t1: 2 }, recipe: 'trim', mode: 'pcm', confirm: true, run: writing(calls) }),
    (error) => error.code === 'invalid-mode' && /trim-audio/.test(error.message),
  );
});

test('garbage collection honours age, parent lineage, and only confirmed proposals', async (t) => {
  const { root, input, sha256 } = await project(t);
  const calls = [];
  const source = { sha256, path: 'assets/a.mp4', duration: 10 };
  const parent = await deriveAsset({ project: root, input, source, range: { t0: 0, t1: 2 }, recipe: 'trim', confirm: true, run: writing(calls) });
  const child = await deriveAsset({
    project: root, input: join(root, parent.asset.path), source: { sha256: parent.asset.sha256, path: parent.asset.path, duration: 2 },
    range: { t0: 0, t1: 1 }, recipe: 'trim', confirm: true, run: writing(calls),
  });
  const loose = await deriveAsset({ project: root, input, source, range: { t0: 3, t1: 4 }, recipe: 'trim', confirm: true, run: writing(calls) });

  await writeFile(join(root, 'film.html'), filmHtml({
    stage: { w: 320, h: 180 },
    tracks: [{ clips: [{ src: child.asset.path }] }],
  }));
  const proposalBook = (status) => JSON.stringify({
    schema: 'range-proposal-index/0',
    proposals: {
      prop_test: {
        proposalId: 'prop_test', status, derivedIds: [loose.asset.id],
        updatedAt: new Date().toISOString(),
      },
    },
  });
  await writeFile(join(root, '.film', 'proposals.json'), proposalBook('confirmed'));

  const fresh = await collectGarbage(root, { dryRun: true });
  assert.deepEqual(fresh.collect, [], 'nothing is collected before gcDays');
  assert.deepEqual(fresh.keep, [child.asset.id, loose.asset.id, parent.asset.id].sort());

  const dry = await collectGarbage(root, { dryRun: true, gcDays: 0 });
  assert.deepEqual(dry.collect, [], 'a confirmed proposal keeps the loose asset');
  assert.deepEqual(dry.keep, [child.asset.id, loose.asset.id, parent.asset.id].sort());
  assert.equal(dry.reasons[child.asset.id], 'film');
  assert.equal(dry.reasons[parent.asset.id], 'lineage');
  assert.equal((await deriveList(root)).length, 3, 'a dry run removes nothing');

  await writeFile(join(root, '.film', 'proposals.json'), proposalBook('rejected'));
  const rejected = await collectGarbage(root, { dryRun: true, gcDays: 0 });
  assert.deepEqual(rejected.collect, [loose.asset.id], 'a rejected proposal is not a reference');
  assert.equal(rejected.reasons[loose.asset.id], 'unreferenced');

  const done = await collectGarbage(root, { gcDays: 0 });
  assert.deepEqual(done.deleted, [loose.asset.path]);
  assert.deepEqual((await deriveList(root)).map((asset) => asset.id).sort(), [child.asset.id, parent.asset.id].sort());
  await assert.rejects(stat(join(root, loose.asset.path)), { code: 'ENOENT' });
  assert.ok((await stat(join(root, child.asset.path))).size > 0);
  assert.ok((await stat(join(root, parent.asset.path))).size > 0, 'the parent of a kept asset stays');
  assert.ok((await stat(input)).size > 0, 'the source is never collected');

  await assert.rejects(removeDerived(root, child.asset.id), (error) => error.code === 'in-use');
  await assert.rejects(removeDerived(root, parent.asset.id), (error) => error.code === 'in-use');
  assert.deepEqual(await removeDerived(root, loose.asset.id), { removed: false }, 'a collected asset is already gone');
});

test('recipe args cut the span asked for; visually-lossless is the default, generation is the fast tier', () => {
  assert.deepEqual(recipeArgs({ input: 'in.mp4', output: 'out.mp4', recipe: 'trim', mode: 'copy', t0: 1.5, t1: 2.5 }), [
    '-ss', '1.5', '-i', 'in.mp4', '-t', '1', '-c', 'copy', '-avoid_negative_ts', 'make_zero', 'out.mp4',
  ]);
  assert.deepEqual(recipeArgs({ input: 'in.mp4', output: 'out.m4a', recipe: 'trim-audio', mode: 'visually-lossless', t0: 2, t1: 3 }), [
    '-ss', '2', '-i', 'in.mp4', '-t', '1', '-vn', '-c:a', 'aac', '-b:a', '192k',
    '-map_metadata', '-1', '-fflags', '+bitexact', '-flags', '+bitexact', 'out.m4a',
  ]);
  assert.deepEqual(recipeArgs({ input: 'in.mp4', output: 'out.wav', recipe: 'trim-audio', mode: 'pcm', t0: 2, t1: 3 }), [
    '-ss', '2', '-i', 'in.mp4', '-t', '1', '-vn', '-c:a', 'pcm_s16le',
    '-map_metadata', '-1', '-fflags', '+bitexact', '-flags', '+bitexact', 'out.wav',
  ]);
  assert.deepEqual(recipeArgs({ input: 'in.mp4', output: 'out.mp4', recipe: 'trim', mode: 'visually-lossless', t0: 1, t1: 2 }), [
    '-ss', '1', '-i', 'in.mp4', '-t', '1', '-c:v', 'libx264', '-preset', 'medium', '-crf', '14',
    '-c:a', 'aac', '-b:a', '192k', '-map_metadata', '-1', '-fflags', '+bitexact', '-flags', '+bitexact', 'out.mp4',
  ]);
  assert.deepEqual(recipeArgs({ input: 'in.mp4', output: 'out.mp4', recipe: 'trim', mode: 'generation', t0: 1, t1: 2 }), [
    '-ss', '1', '-i', 'in.mp4', '-t', '1', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
    '-c:a', 'aac', '-b:a', '192k', '-map_metadata', '-1', '-fflags', '+bitexact', '-flags', '+bitexact', 'out.mp4',
  ]);
});

test('a real ffmpeg writes the derived file and records its version', ffmpeg, async (t) => {
  const { root } = await project(t);
  const input = join(root, 'assets', 'real.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=1.2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', input], { stdio: 'ignore', timeout: 120_000 });
  const sha256 = await sha256OfFile(input);
  const result = await deriveAsset({
    project: root, input, source: { sha256, path: 'assets/real.mp4', duration: 1.2, tech: { fps: 30 } },
    range: { t0: 0.2, t1: 0.8 }, recipe: 'trim', confirm: true,
  });
  assert.equal(result.cached, false);
  assert.equal(result.asset.recipe.params.mode, 'visually-lossless');
  const duration = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0',
    join(root, result.asset.path)], { encoding: 'utf8' }).trim());
  assert.ok(Math.abs(duration - 0.6) <= 0.05, `derived duration ${duration} should be 0.6 s`);
  const index = JSON.parse(await readFile(join(root, '.film', 'derived.json'), 'utf8'));
  assert.match(String(index.ffmpeg), /^ffmpeg version/);
});

test('a real ffmpeg writes an analysis copy as PCM WAV', ffmpeg, async (t) => {
  const { root } = await project(t);
  const input = join(root, 'assets', 'real.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=1.2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.2', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', input],
  { stdio: 'ignore', timeout: 120_000 });
  const sha256 = await sha256OfFile(input);
  const result = await deriveAsset({
    project: root, input, source: { sha256, path: 'assets/real.mp4', duration: 1.2, tech: { fps: 30 } },
    range: { t0: 0.2, t1: 0.8 }, recipe: 'trim-audio', confirm: true,
  });
  assert.equal(result.asset.recipe.params.mode, 'pcm');
  assert.match(result.asset.path, /\.wav$/);
  const codec = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0',
    join(root, result.asset.path)], { encoding: 'utf8' }).trim();
  assert.equal(codec, 'pcm_s16le');
});

test('a real ffmpeg copy request falls back when the start is not a keyframe', ffmpeg, async (t) => {
  const { root } = await project(t);
  const input = join(root, 'assets', 'real.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=1.2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '30', input], { stdio: 'ignore', timeout: 120_000 });
  const sha256 = await sha256OfFile(input);
  const result = await deriveAsset({
    project: root, input, source: { sha256, path: 'assets/real.mp4', duration: 1.2, tech: { fps: 30 } },
    range: { t0: 0.5, t1: 0.9 }, recipe: 'trim', mode: 'copy', confirm: true,
  });
  assert.ok(result.warnings.includes('copy-fallback'));
  assert.equal(result.asset.recipe.params.mode, 'visually-lossless');
});
