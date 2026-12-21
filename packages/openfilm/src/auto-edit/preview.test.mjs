import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filmHtml, readFilmFile } from '../film-doc.mjs';
import { filmHashOf } from './core.mjs';
import {
  acquireLease, leaseActive, preview, previewCacheDir, previewCacheRoot, previewCandidate, previewCapability,
  previewKey, previewTarget, pruneCache, readLease, releaseLease, targetDependencyRefs,
} from './preview.mjs';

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
const sampleHtml = filmHtml(sampleValue, '');

async function project({ html = sampleHtml } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'openfilm-preview-'));
  await mkdir(join(root, 'assets'), { recursive: true });
  await mkdir(join(root, 'captions'), { recursive: true });
  await writeFile(join(root, 'film.html'), html, 'utf8');
  await writeFile(join(root, 'assets', 'talk.mp4'), 'talk');
  await writeFile(join(root, 'assets', 'door.mp4'), 'door');
  await writeFile(join(root, 'captions', 'zh.vtt'), 'WEBVTT\n');
  return root;
}

async function makeCandidate(root, id, html, { taskId = 't17', trialId = 'tr1' } = {}) {
  const dir = join(root, '.film', 'auto-edit', 'tasks', taskId, 'trials', trialId, id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'film.html'), html, 'utf8');
  await writeFile(join(dir, 'candidate.json'), JSON.stringify({
    schema: 'openfilm.candidate/1', candidateId: id, trialId, taskId, state: 'proposed',
    baseHash: filmHashOf(sampleHtml), baseRev: filmHashOf(sampleHtml).slice(7, 23),
    candidateHash: filmHashOf(html), candidateRev: filmHashOf(html).slice(7, 23),
    affectedRanges: [], changed: [], classes: {}, unchangedBindings: [], ops: [], requestHash: 'r', reviewed: false,
    createdAt: new Date().toISOString(),
  }), 'utf8');
  return dir;
}

test('targetDependencyRefs lists clips, captions, url() assets and classifies remote/unsafe paths', () => {
  const tracks = [
    { clips: [{ id: 'a', src: 'assets/a.mp4', time: [0, 1] }, { id: 'b', src: 'https://cdn.example/x.png' }, { id: 'c', src: '../escape.mp4' }], captions: { src: 'subs/en.vtt' } },
  ];
  const html = '<html><body><style>.x{background:url("assets/bg.png")}@font-face{font-family:X;src:url(assets/f.woff2)}</style></body></html>';
  const refs = targetDependencyRefs('/tmp/p', { filmText: html }, { tracks });
  assert.ok(refs.some((r) => r.path === 'assets/a.mp4' && r.role === 'video'));
  assert.ok(refs.some((r) => r.path === 'subs/en.vtt' && r.role === 'captions'));
  assert.ok(refs.some((r) => r.path === 'assets/bg.png' && r.role === 'asset'));
  assert.ok(refs.some((r) => r.path === 'https://cdn.example/x.png' && r.remote));
  assert.ok(refs.some((r) => r.path === '../escape.mp4' && r.unsafe));
});

test('main target with all local dependencies resolves exact and mix is local-mix', async () => {
  const root = await project();
  try {
    const cap = await previewCapability({ root, target: 'main' });
    assert.equal(cap.overall, 'exact');
    assert.equal(cap.depsStatus, 'complete');
    assert.equal(cap.dimensions.target.kind, 'main');
    assert.equal(cap.dimensions.subtitles.status, 'exact');
    assert.equal(cap.dimensions.subtitles.mode, 'native');
    assert.equal(cap.dimensions.deps.status, 'complete');
    assert.deepEqual(cap.dimensions.deps.unresolved, []);
    assert.equal(cap.dimensions.page.static, true);
    assert.equal(cap.dimensions.mix.mixMode, 'local-mix');
    assert.equal(cap.dimensions.mix.normalizedRequested, false);
    assert.equal(cap.dimensions.mix.normalized, false);
    assert.equal(cap.dimensions.mix.normalizedClaimed, false);
    assert.equal(cap.dimensions.mix.comparableToExport, false);
    assert.deepEqual(cap.reasons, []);
    const full = await previewCapability({ root, target: 'main', mixMode: 'full-mix', normalized: true });
    assert.equal(full.dimensions.mix.mixMode, 'full-mix');
    assert.equal(full.dimensions.mix.normalizedRequested, true);
    assert.equal(full.dimensions.mix.normalized, false);
    assert.equal(full.dimensions.mix.normalizedClaimed, false);
    assert.equal(full.dimensions.mix.comparableToExport, false, 'structural capability never claims a normalized render');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('font fallback difference and alternate subtitle burn path are partial', async () => {
  const root = await project();
  try {
    const font = await previewCapability({ root, target: 'main', fonts: { chain: ['Inter', 'Arial'], exportChain: ['Inter'] } });
    assert.equal(font.overall, 'partial');
    assert.equal(font.dimensions.fonts.status, 'partial');
    assert.deepEqual(font.dimensions.fonts.chain, ['Inter', 'Arial']);
    assert.ok(font.reasons.some((r) => r.code === 'font-fallback'));
    const burn = await previewCapability({ root, target: 'main', subtitleMode: 'burn' });
    assert.equal(burn.overall, 'partial');
    assert.equal(burn.dimensions.subtitles.mode, 'burn');
    assert.equal(burn.dimensions.subtitles.status, 'partial');
    assert.equal(burn.dimensions.subtitles.reason, 'burn-path-differs');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('candidate dynamic/remote content is partial and depsStatus partial', async () => {
  const root = await project();
  try {
    const dyn = {
      tracks: [
        { clips: [{ id: 'face', src: 'assets/talk.mp4', time: [2, 10.73] }, { id: 'page', src: 'pages/title.html' }] },
        { clips: [], captions: { src: 'captions/zh.vtt' } },
      ],
    };
    const html = filmHtml(dyn, '');
    await mkdir(join(root, 'pages'), { recursive: true });
    await writeFile(join(root, 'pages', 'title.html'), '<html></html>', 'utf8');
    await makeCandidate(root, 'cDyn', html);
    const cap = await previewCapability({ root, target: 'candidate:cDyn', view: undefined });
    assert.equal(cap.overall, 'partial');
    assert.equal(cap.depsStatus, 'partial');
    assert.equal(cap.dimensions.target.kind, 'candidate');
    assert.equal(cap.dimensions.page.static, false);
    assert.equal(cap.dimensions.page.dynamic, true);
    assert.ok(cap.reasons.some((r) => r.code === 'dynamic-or-remote'));
    const remote = { tracks: [{ clips: [{ id: 'r', src: 'https://example.com/a.mp4', time: [0, 2] }] }] };
    const rhtml = filmHtml(remote, '');
    await makeCandidate(root, 'cRemote', rhtml);
    const rcap = await previewCapability({ root, target: 'candidate:cRemote' });
    assert.equal(rcap.overall, 'partial');
    assert.equal(rcap.depsStatus, 'partial');
    assert.equal(rcap.dimensions.deps.remote.length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('candidate legacy burned subtitles are unsupported and preview never falls back to main', async () => {
  const root = await project();
  try {
    await makeCandidate(root, 'cA', sampleHtml);
    const before = await readFile(join(root, 'film.html'), 'utf8');
    const cap = await previewCapability({ root, target: 'candidate:cA', subtitleMode: 'legacy-burn' });
    assert.equal(cap.overall, 'unsupported');
    assert.equal(cap.dimensions.subtitles.status, 'unsupported');
    assert.equal(cap.dimensions.subtitles.reason, 'legacy-burn-main');
    const out = await previewCandidate(root, { candidateId: 'cA', timelineRange: '7.5:9.5', subtitleMode: 'burn' });
    assert.equal(out.ok, false);
    assert.equal(out.status, 'unsupported');
    assert.equal(out.cacheKey, null);
    assert.equal(out.filmHash, filmHashOf(sampleHtml));
    assert.notEqual(out.filmHash, filmHashOf(before === '' ? 'none' : 'other'));
    assert.equal(await readFile(join(root, 'film.html'), 'utf8'), before);
    assert.equal(existsSync(previewCacheRoot(root)), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('an artifact that only resolves to main is unsupported, never previewed as main', async () => {
  const root = await project();
  try {
    const dir = join(root, '.film', 'auto-edit', 'tasks', 't17', 'artifacts');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'art1.json'), JSON.stringify({ artifactId: 'art1' }), 'utf8');
    const cap = await previewCapability({ root, target: 'artifact:art1' });
    assert.equal(cap.overall, 'unsupported');
    assert.ok(cap.reasons.some((r) => r.code === 'target-main-fallback'));
    const out = await previewTarget(root, { target: 'artifact:art1' });
    assert.equal(out.status, 'unsupported');
    assert.equal(out.ok, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('missing and escaping resources are unsupported with reasons', async () => {
  const root = await project();
  try {
    const missing = filmHtml({ tracks: [{ clips: [{ id: 'x', src: 'assets/nope.mp4', time: [0, 1] }] }] }, '');
    await makeCandidate(root, 'cMiss', missing);
    const capM = await previewCapability({ root, target: 'candidate:cMiss' });
    assert.equal(capM.overall, 'unsupported');
    assert.ok(capM.dimensions.deps.unresolved.some((u) => u.path === 'assets/nope.mp4' && u.reason === 'missing'));
    assert.ok(capM.reasons.some((r) => r.code === 'resource-missing'));
    const escape = filmHtml({ tracks: [{ clips: [{ id: 'x', src: '../secret.mp4', time: [0, 1] }] }] }, '');
    await makeCandidate(root, 'cEsc', escape);
    const capE = await previewCapability({ root, target: 'candidate:cEsc' });
    assert.equal(capE.overall, 'unsupported');
    assert.ok(capE.dimensions.deps.unresolved.some((u) => u.path === '../secret.mp4' && u.reason === 'path-denied'));
    assert.ok(capE.reasons.some((r) => r.code === 'path-denied'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('unverified dependencies never become exact', async () => {
  const root = await project();
  try {
    const cap = await previewCapability({ root, target: 'main', deps: { depsHash: null, depsStatus: 'unverified', dependencies: [] } });
    assert.equal(cap.overall, 'partial');
    assert.equal(cap.depsStatus, 'unverified');
    assert.ok(cap.reasons.some((r) => r.code === 'deps-unverified'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('previewKey is stable and changes with target, range or dependency hash', () => {
  const a = { targetHash: 'sha256:aa', depsHash: 'd1|complete', actualRange: [7.5, 9.5], mode: ['sheet', 'mix'], resolution: 480, fps: 1 };
  const b = { ...a, mode: ['mix', 'sheet'] };
  assert.equal(previewKey(a), previewKey(b));
  assert.equal(typeof previewKey(a), 'string');
  assert.match(previewKey(a), /^[0-9a-f]{64}$/);
  assert.notEqual(previewKey(a), previewKey({ ...a, targetHash: 'sha256:bb' }));
  assert.notEqual(previewKey(a), previewKey({ ...a, actualRange: [7.5, 8.5] }));
  assert.notEqual(previewKey(a), previewKey({ ...a, depsHash: 'd2|complete' }));
  assert.notEqual(previewKey(a), previewKey({ ...a, subtitleMode: 'burn' }));
  assert.notEqual(previewKey(a), previewKey({ ...a, normalized: true }));
  assert.equal(previewKey({ ...a, normalized: false }), previewKey(a));
  assert.equal(previewKey({ ...a, subtitleMode: 'burn' }), previewKey({ ...a, subtitleMode: 'burned' }));
  assert.equal(previewKey({ ...a, mixMode: 'bogus' }), previewKey({ ...a, mixMode: 'local-mix' }));
});

test('a cache lease keeps an entry from prune and LRU removes the oldest unreferenced', async () => {
  const root = await project();
  try {
    const base = previewCacheRoot(root);
    const entries = [['old', 1000, 300], ['mid', 2000, 300], ['new', 3000, 300]];
    for (const [key, when, size] of entries) {
      const dir = join(base, key);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'result.json'), JSON.stringify({ mode: 'sheet', files: [], pad: 'x'.repeat(size) }), 'utf8');
      await utimes(join(dir, 'result.json'), new Date(when * 1000), new Date(when * 1000));
      await utimes(dir, new Date(when * 1000), new Date(when * 1000));
    }
    const lease = await acquireLease(root, 'old', { now: 5000 });
    assert.equal(leaseActive(lease), true);
    assert.deepEqual(lease, { pid: process.pid, token: lease.token, refs: 1, at: new Date(5000).toISOString() });
    const r1 = await pruneCache(root, { maxBytes: 350, now: 6000 * 1000 });
    assert.ok(r1.skipped.includes('old'));
    assert.ok(r1.removed.includes('mid'));
    assert.equal(existsSync(previewCacheDir(root, 'old')), true);
    assert.equal(existsSync(previewCacheDir(root, 'mid')), false);
    assert.equal(await releaseLease(root, 'old', lease.token), true);
    assert.equal(await readLease(root, 'old'), null);
    const r2 = await pruneCache(root, { maxBytes: 0, now: 7000 * 1000 });
    assert.ok(r2.removed.includes('old'));
    assert.ok(r2.removed.includes('new'));
    assert.equal(existsSync(join(base, 'old')), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('lease acquisition refuses a live foreign lease and allows release by token only', async () => {
  const root = await project();
  try {
    const lease = await acquireLease(root, 'k1', { now: 1 });
    await assert.rejects(() => acquireLease(root, 'k1', { now: 2 }), (e) => e.code === 'cache-busy' && e.exitCode === 3);
    assert.equal(await releaseLease(root, 'k1', 'wrong-token'), false);
    assert.equal(await releaseLease(root, 'k1', lease.token), true);
    assert.equal(await readLease(root, 'k1'), null);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('EBUSY on unlink leaves a tombstone that is retried on the next prune', async () => {
  const root = await project();
  try {
    const dir = previewCacheDir(root, 'busy');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'result.json');
    await writeFile(file, JSON.stringify({ mode: 'sheet', files: [] }), 'utf8');
    let calls = 0;
    const mockUnlink = async (p) => {
      calls += 1;
      if (calls === 1) { const e = new Error('resource busy'); e.code = 'EBUSY'; throw e; }
      await rm(p, { force: true });
    };
    const r1 = await pruneCache(root, { maxBytes: 0, now: 1000, unlink: mockUnlink });
    assert.deepEqual(r1.tombstones, ['busy']);
    assert.equal(existsSync(join(dir, '.tombstone')), true);
    assert.equal(existsSync(file), true);
    const r2 = await pruneCache(root, { maxBytes: 0, now: 2000, unlink: mockUnlink });
    assert.ok(r2.removed.includes('busy'));
    assert.equal(existsSync(dir), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('protected cache entries and files outside the cache root are never pruned', async () => {
  const root = await project();
  try {
    const dir = previewCacheDir(root, 'keepme');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'result.json'), '{}', 'utf8');
    await writeFile(join(dir, '.protected'), 'x', 'utf8');
    await mkdir(join(root, '.film', 'auto-edit', 'operations', 'op1'), { recursive: true });
    await writeFile(join(root, '.film', 'auto-edit', 'operations', 'op1', 'before.html'), 'base', 'utf8');
    await writeFile(join(root, '.film', 'ops.jsonl'), '{"v":1}\n', 'utf8');
    const r = await pruneCache(root, { maxBytes: 0, now: 1000 });
    assert.ok(r.skipped.includes('keepme'));
    assert.equal(existsSync(join(dir, 'result.json')), true);
    assert.equal(existsSync(join(root, '.film', 'auto-edit', 'operations', 'op1', 'before.html')), true);
    assert.equal(existsSync(join(root, '.film', 'ops.jsonl')), true);
    assert.equal(existsSync(join(root, 'film.html')), true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('previewCandidate writes only cache, never the main film, and reports partial without a renderer', async () => {
  const root = await project();
  try {
    await makeCandidate(root, 'cA', sampleHtml);
    const mainBefore = await readFile(join(root, 'film.html'));
    const mainStatBefore = await stat(join(root, 'film.html'));
    const out = await previewCandidate(root, { candidateId: 'cA', timelineRange: '7.5:9.5', mode: 'sheet,mix', now: 1000 });
    assert.equal(out.ok, true);
    assert.equal(out.status, 'partial');
    assert.equal(out.capability.overall, 'exact');
    assert.equal(out.target, 'candidate:cA');
    assert.deepEqual(out.requestedRange, [7.5, 9.5]);
    assert.deepEqual(out.actualRange, [7.5, 9.5]);
    assert.match(out.cacheKey, /^[0-9a-f]{64}$/);
    assert.equal(out.previews.sheet.mode, 'sheet');
    assert.deepEqual(out.previews.sheet.requestedRange, [7.5, 9.5]);
    assert.equal(out.previews.sheet.error, 'render-unavailable');
    assert.ok(out.previews.mix);
    const result = JSON.parse(await readFile(join(root, out.previews.sheet.resultFile), 'utf8'));
    assert.equal(result.mode, 'sheet');
    assert.equal(result.error, 'render-unavailable');
    assert.equal(await readFile(join(root, 'film.html'), 'utf8'), mainBefore.toString('utf8'));
    assert.equal((await stat(join(root, 'film.html'))).mtimeMs, mainStatBefore.mtimeMs);
    assert.equal(await readLease(root, out.cacheKey), null);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('preview accepts an injected renderer and the preview alias routes candidates and targets', async () => {
  const root = await project();
  try {
    await makeCandidate(root, 'cA', sampleHtml);
    let seen = null;
    const render = async (ctx) => {
      seen = ctx;
      const file = join(ctx.root, '.film', 'cache', 'auto-edit', ctx.key, 'sheet', 'sheet.png');
      await mkdir(join(ctx.root, '.film', 'cache', 'auto-edit', ctx.key, 'sheet'), { recursive: true });
      await writeFile(file, 'png', 'utf8');
      return { files: [file], precision: 'frame-exact' };
    };
    const out = await preview(root, { candidateId: 'cA', timelineRange: '7.5:9.5', mode: 'sheet', render, now: 2000 });
    assert.equal(out.status, 'exact');
    assert.equal(seen.mode, 'sheet');
    assert.equal(seen.target, 'candidate:cA');
    assert.equal(out.previews.sheet.precision, 'frame-exact');
    assert.equal(out.previews.sheet.files.length, 1);
    const main = await preview(root, { target: 'main', timelineRange: '0:2', mode: 'sheet', render, now: 2001 });
    assert.equal(main.origin.kind, 'main');
    assert.equal(main.status, 'exact');
    assert.equal(main.capability.dimensions.mix.normalized, false);
    assert.equal(main.capability.dimensions.mix.comparableToExport, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('preview normalized changes the cache key, is passed to the renderer and is only claimed from normalized full-mix output', async () => {
  const root = await project();
  try {
    const plain = await previewTarget(root, { target: 'main', mode: 'mix', mixMode: 'full-mix', normalized: false, now: 3000 });
    const requested = await previewTarget(root, { target: 'main', mode: 'mix', mixMode: 'full-mix', normalized: true, now: 3001 });
    assert.notEqual(plain.cacheKey, requested.cacheKey, 'normalized must enter the cache key');
    assert.notEqual(plain.cacheDir, requested.cacheDir);
    assert.equal(plain.capability.dimensions.mix.normalizedRequested, false);
    assert.equal(plain.capability.dimensions.mix.normalized, false);
    assert.equal(requested.status, 'partial');
    assert.equal(requested.capability.overall, 'exact');
    assert.equal(requested.capability.dimensions.mix.normalizedRequested, true);
    assert.equal(requested.capability.dimensions.mix.normalized, false, 'no renderer means no normalized output');
    assert.equal(requested.capability.dimensions.mix.normalizedClaimed, false);
    assert.equal(requested.capability.dimensions.mix.comparableToExport, false);

    const makeRender = (normalizedFlag) => async (ctx) => {
      const file = join(ctx.root, '.film', 'cache', 'auto-edit', ctx.key, ctx.mode, `${ctx.mode}.bin`);
      await mkdir(join(ctx.root, '.film', 'cache', 'auto-edit', ctx.key, ctx.mode), { recursive: true });
      await writeFile(file, 'mix', 'utf8');
      return {
        files: [file], precision: normalizedFlag ? 'normalized' : 'local-mix',
        ...(normalizedFlag === null ? {} : { normalized: normalizedFlag }),
      };
    };
    let seen = null;
    const ok = await previewTarget(root, {
      target: 'main', mode: 'mix', mixMode: 'full-mix', normalized: true, now: 3002,
      render: async (ctx) => { seen = ctx; return makeRender(true)(ctx); },
    });
    assert.equal(seen.normalized, true);
    assert.equal(seen.mixMode, 'full-mix');
    assert.equal(ok.status, 'exact');
    assert.equal(ok.capability.dimensions.mix.normalized, true);
    assert.equal(ok.capability.dimensions.mix.normalizedClaimed, true);
    assert.equal(ok.capability.dimensions.mix.comparableToExport, true);

    /* a renderer that reports unnormalized output cannot satisfy a normalized request */
    const un = await previewTarget(root, {
      target: 'main', mode: 'mix', mixMode: 'full-mix', normalized: true, now: 3003, render: makeRender(false),
    });
    assert.equal(un.status, 'exact');
    assert.equal(un.capability.dimensions.mix.normalized, false);
    assert.equal(un.capability.dimensions.mix.normalizedClaimed, false);
    assert.equal(un.capability.dimensions.mix.comparableToExport, false);

    /* a sheet-only preview is never a full-mix output */
    const sheet = await previewTarget(root, {
      target: 'main', mode: 'sheet', mixMode: 'full-mix', normalized: true, now: 3004, render: makeRender(null),
    });
    assert.equal(sheet.status, 'exact');
    assert.equal(sheet.capability.dimensions.mix.normalized, false);
    assert.equal(sheet.capability.dimensions.mix.comparableToExport, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
