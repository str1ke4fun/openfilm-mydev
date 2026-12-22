import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createBreakdownHost, loadBreakdown, originOf, sourceRefOf, withAnalysisLock } from './breakdown-host.mjs';

const lib = await loadBreakdown();
const { createSyntheticAudioProvider, createSyntheticFrameProvider } = lib;

function synthetic() {
  return {
    frame: createSyntheticFrameProvider({ width: 48, height: 27, frames: 8 }),
    audio: createSyntheticAudioProvider({ seconds: 4 }),
  };
}

async function project(t, files = {}) {
  const root = await mkdtemp(join(tmpdir(), 'of-host-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.film'), { recursive: true });
  for (const [path, body] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), body ?? '');
  }
  return root;
}

async function until(t, check, ms = 2000) {
  const end = Date.now() + ms;
  for (;;) {
    try { return await check(); } catch { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 10)); }
  }
}

test('loadBreakdown returns the vendored package, once', async () => {
  assert.equal(typeof lib.createBreakdown, 'function');
  assert.equal(typeof lib.createFfmpegProviders, 'function', 'the host makes its default providers from the same entry point');
  assert.equal(await loadBreakdown(), lib);
});

test('sourceRefOf maps the facts inspect knows and leaves the rest out', () => {
  const asset = {
    path: 'assets/a.mp4', sha256: 'a'.repeat(64), role: 'primary', origin: 'unknown', rights: 'unknown',
    duration: 12.5, width: 1920, height: 1080, fps: 29.97,
    video: { codec: 'h264', bitrate: 1000 },
    audio: { codec: 'aac', channels: 2, sampleRate: 48000 },
    hasAudio: true,
  };
  const abs = join('D:', 'film', 'assets', 'a.mp4');
  const ref = sourceRefOf(asset, { path: 'assets/a.mp4', abs, bytes: 99 });
  assert.equal(ref.schema, 'source-ref/0');
  assert.equal(ref.id, 'assets/a.mp4');
  assert.equal(ref.uri, pathToFileURL(abs).href);
  assert.equal(ref.sha256, asset.sha256);
  assert.equal(ref.bytes, 99);
  assert.equal(ref.duration, 12.5);
  assert.deepEqual(ref.tech, {
    width: 1920,
    height: 1080,
    fps: 29.97,
    codec: 'h264',
    audio: { sr: 48000, ch: 2, codec: 'aac' },
  });

  const silent = sourceRefOf({
    path: 'assets/b.mov', sha256: 'b'.repeat(64), duration: null, width: 0, height: 0, fps: null, hasAudio: false,
  }, { path: 'assets/b.mov' });
  assert.deepEqual(silent.tech, {}, 'nothing known, nothing invented');
  assert.equal(silent.duration, 0, 'a source ref duration is a number');
  assert.equal(silent.uri, undefined);
  assert.equal(silent.bytes, undefined);

  const halfAudio = sourceRefOf({
    path: 'assets/c.mp4', sha256: 'c'.repeat(64), duration: 3, width: 10, height: 10, hasAudio: true,
    audio: { codec: 'aac', channels: null, sampleRate: null },
  }, { path: 'assets/c.mp4' });
  assert.equal(halfAudio.tech.audio, undefined, 'an audio tech with no rate is left out, not zeroed');
});

test('originOf reads the made record first, then the role', () => {
  assert.equal(originOf({ made: { verb: 'video' }, role: 'reference' }), 'generated');
  assert.equal(originOf({ made: { verb: 'music' }, role: undefined }), 'generated');
  assert.equal(originOf({ made: { verb: 'video-search' }, role: 'example' }), 'found');
  assert.equal(originOf({ made: undefined, role: 'reference' }), 'reference');
  assert.equal(originOf({ role: 'example' }), 'example');
  assert.equal(originOf({ role: 'primary' }), 'imported');
  assert.equal(originOf({}), 'imported');
  assert.equal(originOf(), 'imported');
});

test('media lists videos and sounds under assets, never pictures, hidden folders or .film', async (t) => {
  const root = await project(t, {
    'assets/b.wav': '',
    'assets/a.mp4': '',
    'assets/photo.png': '',
    '.film/hidden.mp4': '',
    'assets/.cache/x.mp4': '',
    'notes/n.mp4': '',
  });
  const host = await createBreakdownHost({ project: root, providers: synthetic() });
  const media = await host.media();
  assert.deepEqual(media.map((m) => m.path), ['assets/a.mp4', 'assets/b.wav']);
  assert.equal(media[0].abs, join(root, 'assets', 'a.mp4'));
  assert.equal(media[0].kind, 'video');
  assert.equal(media[1].kind, 'audio');
  assert.deepEqual(await host.media(), media, 'the listing is kept for the life of one host');
});

test('media follows a link in assets to the place it names', async (t) => {
  const root = await project(t, { 'assets/real.mp4': 'x' });
  try {
    await symlink(join(root, 'assets', 'real.mp4'), join(root, 'assets', 'alias.mp4'), 'file');
  } catch (error) {
    t.skip(`this machine does not let the test make a link: ${error.code}`);
    return;
  }
  const host = await createBreakdownHost({ project: root, providers: synthetic() });
  const alias = (await host.media()).find((m) => m.path === 'assets/alias.mp4');
  assert.ok(alias, 'a link is one of the project media');
  assert.equal(alias.abs, join(root, 'assets', 'alias.mp4'));
});

test('lookup finds a file by path or by a sha prefix, and refuses what is not media', async (t) => {
  const root = await project(t, { 'assets/a.mp4': '', 'assets/b.wav': '', 'assets/photo.png': '' });
  const sha = 'ab'.repeat(32);
  await writeFile(join(root, '.film', 'cards.json'), JSON.stringify({
    schema: 'cards-index/0', version: 1, media: { 'assets/a.mp4': { sha256: sha, state: 'done' } },
  }));
  const host = await createBreakdownHost({ project: root, providers: synthetic() });

  assert.equal((await host.lookup('assets/b.wav')).path, 'assets/b.wav');
  assert.equal((await host.lookup(join(root, 'assets', 'b.wav'))).path, 'assets/b.wav', 'an absolute path inside the project');
  assert.equal((await host.lookup(sha.slice(0, 8))).path, 'assets/a.mp4', 'a sha prefix reads the cards index');
  assert.equal((await host.lookup(sha.toUpperCase().slice(0, 8))).path, 'assets/a.mp4', 'a pasted digest is folded');
  assert.equal((await host.lookup('assets/photo.png')).kind, 'image', 'a picture is found; the caller says it is not supported');

  await assert.rejects(host.lookup('assets/missing.mp4'), (error) => error.code === 'not-media');
  await assert.rejects(host.lookup(join(root, '..', 'outside.mp4')), (error) => error.code === 'not-media');
  await assert.rejects(host.lookup('ffffffffff'), (error) => error.code === 'not-found');
});

test('lookup finds a file by its verified sha256 even when the cards index is missing', async (t) => {
  const root = await project(t, { 'assets/a.mp4': 'take-bytes', 'assets/b.wav': 'sound-bytes', 'assets/noindex.mp4': 'plain' });
  const realA = createHash('sha256').update('take-bytes').digest('hex');
  const realB = createHash('sha256').update('sound-bytes').digest('hex');
  await writeFile(join(root, '.film', 'assets.json'), JSON.stringify({
    schema: 'assets-manifest/0', version: 1,
    assets: [{ id: 'a', path: 'assets/a.mp4', sha256: realA }],
  }));
  const host = await createBreakdownHost({ project: root, providers: synthetic() });
  assert.equal((await host.lookup(realA.slice(0, 10))).path, 'assets/a.mp4', 'the manifest sha identifies the file, verified against its bytes');
  await assert.rejects(host.lookup('no-such-sha'), (error) => /not-media|not-found/.test(error.code));

  /* no cards index and no manifest entry: the analysis directory name is the content sha; the bytes confirm it */
  await mkdir(join(root, '.film', 'analysis', realB, 'shots'), { recursive: true });
  assert.equal((await host.lookup(realB.slice(0, 12))).path, 'assets/b.wav', 'a stored analysis directory identifies the file by content');
  await assert.rejects(host.lookup('ffffffffffff'), (error) => error.code === 'not-found');
});

test('sourceOf inspects the file and trusts a sha256 the host already knows', async (t) => {
  const root = await project(t, { 'assets/a.mp4': 'hello' });
  let asked;
  const host = await createBreakdownHost({
    project: root,
    providers: synthetic(),
    inspect: async (abs, options) => {
      asked = { abs, options };
      return {
        path: abs, sha256: options?.sha256 ?? 'd'.repeat(64), role: 'primary', origin: 'unknown', rights: 'unknown',
        duration: 1, width: 10, height: 10, fps: null, hasAudio: false,
      };
    },
  });
  const known = 'e'.repeat(64);
  const source = await host.sourceOf('assets/a.mp4', { sha256: known });
  assert.equal(asked.abs, join(root, 'assets', 'a.mp4'));
  assert.equal(asked.options.sha256, known);
  assert.equal(source.sha256, known);
  assert.equal(source.bytes, 5);
  assert.equal(source.id, 'assets/a.mp4');
  assert.equal(source.duration, 1);
  assert.equal(source.tech.width, 10);
});

test('cardsOf builds only the card the streams support, and reports cache hits', async (t) => {
  const root = await project(t, { 'assets/a.mp4': '' });
  const host = await createBreakdownHost({ project: root, providers: synthetic() });
  const asset = {
    path: 'assets/a.mp4', sha256: 'c'.repeat(64), duration: 4, width: 48, height: 27, fps: 25,
    video: { codec: 'h264' }, audio: { codec: 'pcm', channels: 1, sampleRate: 16000 }, hasAudio: true,
  };
  const source = sourceRefOf(asset, { path: 'assets/a.mp4' });

  const first = await host.cardsOf(source);
  assert.deepEqual(first.cards.map((card) => card.kind).sort(), ['audio', 'color']);
  assert.equal(first.cached, false);
  assert.ok(first.costMs >= 0);

  const second = await host.cardsOf(source);
  assert.equal(second.cached, true, 'the second pass reads what the first stored');
  assert.deepEqual(second.cards.map((card) => card.kind).sort(), ['audio', 'color']);

  const silent = sourceRefOf({ ...asset, audio: undefined, hasAudio: false }, { path: 'assets/a.mp4' });
  const colorOnly = await host.cardsOf(silent);
  assert.deepEqual(colorOnly.cards.map((card) => card.kind), ['color'], 'no sound stream, no audio card');

  assert.ok((await host.recordsOf(asset.sha256)).length > 0, 'the evidence is in the store under the source sha');
  const still = sourceRefOf({ ...asset, width: 0, height: 0, video: undefined, audio: undefined, hasAudio: false }, { path: 'assets/a.mp4' });
  await assert.rejects(host.cardsOf(still), (error) => error.code === 'not-supported');
});

test('probe runs one capability and stores it, and absent models stay unsupported', async (t) => {
  const root = await project(t, { 'assets/a.mp4': '' });
  const host = await createBreakdownHost({ project: root, providers: synthetic() });
  const asset = {
    path: 'assets/a.mp4', sha256: 'e'.repeat(64), duration: 4, width: 48, height: 27, fps: 25,
    video: { codec: 'h264' }, audio: { codec: 'pcm', channels: 1, sampleRate: 16000 }, hasAudio: true,
  };
  const source = sourceRefOf(asset, { path: 'assets/a.mp4' });

  const vad = await host.probe('vad', { source });
  assert.deepEqual(vad.records.map((record) => record.confidence), ['unsupported']);
  assert.deepEqual(vad.records[0].warnings, ['vad-model-missing']);
  assert.equal((await host.recordsOf(asset.sha256)).length, 0, 'nothing unsupported is stored');

  await assert.rejects(host.probe('composition', { source }), (error) => error.code === 'vetoed-capability' && /composition/.test(error.message) && /RES-019/.test(error.message));
  await assert.rejects(host.probe('ocr', { source, level: 'L' }), (error) => error.code === 'vetoed-capability');
  assert.equal((await host.recordsOf(asset.sha256)).length, 0, 'a vetoed capability runs no algorithm and stores nothing');

  const beats = await host.probe('beatGrid', { source });
  assert.equal(beats.records[0].cap, 'beatGrid');
  assert.ok(['estimated', 'hypothesis', 'unsupported'].includes(beats.records[0].confidence));

  const stats = await host.probe('stats', { source });
  assert.ok(stats.records.length > 0);
  assert.ok((await host.recordsOf(asset.sha256)).some((record) => record.cap === 'stats'));
});

test('a range probe keeps the asked span as its evidence target; the capability reports frame alignment', async (t) => {
  const root = await project(t, { 'assets/a.mp4': '' });
  const host = await createBreakdownHost({ project: root, providers: synthetic() });
  const asset = {
    path: 'assets/a.mp4', sha256: 'f'.repeat(64), duration: 4, width: 48, height: 27, fps: 25,
    video: { codec: 'h264' }, audio: { codec: 'pcm', channels: 1, sampleRate: 8000 }, hasAudio: true,
  };
  const source = sourceRefOf(asset, { path: 'assets/a.mp4' });

  /* 1.128 s at 25 fps is 28.2 frames: the tail moves to 1.16 s, more than half a frame away */
  const asked = { t0: 0.52, t1: 1.128 };
  const first = await host.probe('range.boundary', { source, range: asked });
  assert.equal(first.cached, false);
  const record = first.records[0];
  assert.deepEqual(record.target, { type: 'range', t0: 0.52, t1: 1.128 }, 'the evidence keeps the span the caller asked for');
  assert.deepEqual(record.m.frames, { t0: 13, t1: 29 });
  assert.equal(record.m.deltaMs, 0, 'the start was already on a frame; the end is the edge that moved');
  assert.ok(record.warnings.includes('range-not-frame-aligned'), JSON.stringify(record.warnings));

  const again = await host.probe('range.boundary', { source, range: asked });
  assert.equal(again.cached, true);
  assert.deepEqual(again.records[0].target, record.target, 'the cached answer is about the same asked span');
});

test('a plan is priced from the project table; a broken table is an error, not free', async (t) => {
  const root = await project(t, {
    'assets/a.mp4': '',
    '.film/enrich-prices.json': JSON.stringify({
      schema: 'enrich-prices/0',
      currency: 'USD',
      entries: [{ tool: 'ocr', perMinute: 0.6, source: 'test vendor' }],
    }),
  });
  const base = synthetic();
  const providers = {
    frame: {
      ...base.frame,
      ocr: lib.createSyntheticOcrProvider({ tracks: [{ t0: 0, t1: 1, text: 'HELLO', bbox: [0, 0, 1, 1] }] }),
    },
    audio: base.audio,
  };
  const inspect = async () => ({ sha256: 'a'.repeat(64), duration: 60, tech: { width: 48, height: 27, fps: 8, audio: { sr: 8000, ch: 1 } } });
  const host = await createBreakdownHost({ project: root, providers, inspect });
  const file = await host.lookup('assets/a.mp4');
  const source = await host.sourceOf(file);
  const card = await host.tagCardOf(source);
  const plan = await host.buildEnrichPlan({ tagCard: card, field: 'text', toolId: 'ocr', source });
  assert.deepEqual(plan.cost.money, { amount: 0.6, currency: 'USD', source: 'test vendor' });
  assert.equal(plan.consent, 'confirm');

  await writeFile(join(root, '.film', 'enrich-prices.json'), '{ not json');
  const broken = await createBreakdownHost({ project: root, providers, inspect });
  await assert.rejects(
    broken.buildEnrichPlan({ tagCard: card, field: 'text', toolId: 'ocr', source }),
    (error) => error.code === 'prices-invalid' && /enrich-prices\.json/.test(error.message),
  );
});

test('an injected OCR provider does not lift the G10 veto', async (t) => {
  const root = await project(t, { 'assets/a.mp4': '' });
  const base = synthetic();
  const providers = {
    frame: {
      ...base.frame,
      ocr: lib.createSyntheticOcrProvider({ tracks: [{ t0: 0.5, t1: 1.5, text: 'HELLO', bbox: [10, 10, 60, 24] }] }),
    },
    audio: base.audio,
  };
  const inspect = async () => ({ sha256: 'b'.repeat(64), duration: 6, tech: { width: 48, height: 27, fps: 8, audio: { sr: 8000, ch: 1 } } });
  const host = await createBreakdownHost({ project: root, providers, inspect });
  const source = await host.sourceOf(await host.lookup('assets/a.mp4'));

  const before = await host.tagCardOf(source);
  assert.equal(before.facts.text.state, 'unknown', 'the provider exists but has not run');
  assert.equal(before.facts.text.reason, 'not-probed');

  const plan = await host.buildEnrichPlan({ tagCard: before, field: 'text', toolId: 'ocr', source });
  assert.equal(plan.consent, 'confirm');
  assert.equal(plan.cost.money, null, 'no price table, no invented price');

  // SPEC-016 §10.3: the fixed real-corpus verdict is not bypassable by handing the host a provider. A vetoed
  // capability runs no algorithm and stores nothing, so the card cannot quietly turn "refused" into "measured".
  await assert.rejects(host.probe('ocr', { source }), (error) => error.code === 'vetoed-capability' && /ocr/.test(error.message));
  const after = await host.tagCardOf(source);
  assert.equal(after.revision, before.revision, 'a refused capability writes no evidence');
  assert.equal(after.facts.text.state, 'unknown');
});

test('a permitted capability fills its field through the same probe protocol', async (t) => {
  const root = await project(t, { 'assets/a.mp4': '' });
  const inspect = async () => ({ sha256: 'f'.repeat(64), duration: 4, tech: { width: 48, height: 27, fps: 8 } });
  const host = await createBreakdownHost({ project: root, providers: synthetic(), inspect });
  const source = await host.sourceOf(await host.lookup('assets/a.mp4'));

  const before = await host.tagCardOf(source);
  assert.equal(before.facts.color.state, 'unknown');
  const result = await host.probe('stats', { source });
  assert.ok(result.records.length > 0);

  const after = await host.tagCardOf(source);
  assert.notEqual(after.facts.color.state, 'unknown', 'the probe filled the field it measures');
  assert.deepEqual(after.facts.color.evidence, result.records.map((record) => record.evidenceId));
  assert.equal(after.revision, before.revision + result.records.length);
});

test('the analysis lock keeps a second writer out and takes over a stale one', async (t) => {
  const root = await project(t);
  const lock = join(root, '.film', 'analysis', '.lock');
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const first = withAnalysisLock(root, async () => { await held; });
  await until(t, () => stat(lock));
  await assert.rejects(withAnalysisLock(root, async () => { throw new Error('must not run'); }, { waitMs: 80 }), (error) => error.code === 'busy');
  release();
  await first;
  await assert.rejects(stat(lock), (error) => error.code === 'ENOENT', 'the lock is gone when the work ends');

  await mkdir(dirname(lock), { recursive: true });
  await writeFile(lock, JSON.stringify({ pid: 1, at: Date.now() - 11 * 60_000 }));
  const ran = await withAnalysisLock(root, async () => 'ran');
  assert.equal(ran, 'ran', 'a lock left by a dead process does not block forever');

  await mkdir(dirname(lock), { recursive: true });
  await writeFile(lock, JSON.stringify({ pid: 1, at: Date.now() }));
  await assert.rejects(withAnalysisLock(root, async () => 'no', { waitMs: 300, takeoverMs: 60_000 }), (error) => error.code === 'busy');
  await rm(lock, { force: true });
});

test('the host projects audio evidence into an audio map without measuring', async (t) => {
  const root = await project(t, { 'assets/a.mp4': '' });
  const inspect = async () => ({ sha256: 'e'.repeat(64), duration: 4, tech: { width: 48, height: 27, fps: 8 } });
  const host = await createBreakdownHost({ project: root, providers: synthetic(), inspect });
  const source = await host.sourceOf(await host.lookup('assets/a.mp4'));
  await host.probe('stats', { source });
  await host.probe('silence', { source });

  const map = await host.audioMapOf(source);
  assert.equal(map.schema, 'audio-map/0');
  assert.equal(map.source.sha256, source.sha256);
  assert.ok(!map.coverage.ran.includes('stats'), 'visual evidence stays out of the audio map');
  assert.ok(map.coverage.ran.includes('silence'));
  const hit = lib.segmentAt(map, 1);
  assert.equal(hit?.labels.silence, 1, 'the projected map answers an interval query');
  assert.deepEqual(await host.audioMapOf(source), map, 'reading the map measures nothing');
});
