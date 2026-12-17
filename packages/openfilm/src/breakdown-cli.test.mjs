import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { breakdownCommand, ENVELOPE_SCHEMA } from './breakdown-cli.mjs';
import { HostError } from './breakdown-host.mjs';
import { filmHtml } from './film-doc.mjs';
import { sha256OfFile } from './derive.mjs';
import { buildPlan, parsePrices, planMatches, projectTagCard, toolsForField } from '../vendor/breakdown/src/index.mjs';

async function project(t, { tracks = [], files = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'of-breakdown-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.film'), { recursive: true });
  for (const file of files) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), '');
  }
  await writeFile(join(root, 'film.html'), filmHtml({ stage: { w: 320, h: 180 }, tracks }));
  return root;
}

/** A host whose media listing is given, so the command can be tested without ffmpeg or the package. */
const hostOf = (media) => async ({ project }) => ({ project, media: async () => media });

async function cards(root, value) {
  await writeFile(join(root, '.film', 'cards.json'), JSON.stringify(value));
}

const usedTracks = [{ clips: [{ id: 'a', src: 'assets/a.mp4', at: 0 }, { id: 'b', src: 'assets/b.wav', at: 2 }] }];
const twoMedia = [
  { path: 'assets/a.mp4', kind: 'video', size: 10, mtime: 100 },
  { path: 'assets/b.wav', kind: 'audio', size: 20, mtime: 200 },
];

test('breakdown alone prints its help, and --help is a finished command', async () => {
  const none = await breakdownCommand([], { cwd: process.cwd() });
  assert.equal(none.code, 2);
  assert.match(none.lines.join('\n'), /openfilm breakdown open\|status\|find\|card\|probe\|index/);
  assert.match(none.lines.join('\n'), /status\s+how much/);

  const help = await breakdownCommand(['status', '--help'], { cwd: process.cwd() });
  assert.equal(help.code, 0);
  assert.match(help.lines.join('\n'), /openfilm breakdown/);
});

test('an unknown command is a usage error that names it', async () => {
  const plain = await breakdownCommand(['nope'], { run: 'npx openfilm@latest' });
  assert.equal(plain.code, 2);
  assert.match((plain.stderr ?? []).join('\n'), /npx openfilm@latest breakdown: unknown command `nope`/);

  const json = await breakdownCommand(['nope', '--json'], {});
  assert.equal(json.code, 2);
  const value = JSON.parse(json.lines.join('\n'));
  assert.equal(value.ok, false);
  assert.equal(value.error.code, 'usage');
});

test('status counts the cards the project has, and the files the film uses without one', async (t) => {
  const root = await project(t, { tracks: usedTracks, files: ['assets/a.mp4', 'assets/b.wav'] });
  await cards(root, {
    schema: 'cards-index/0',
    version: 1,
    index: { state: 'paused', done: 1, total: 2, by: 'cli' },
    media: {
      'assets/a.mp4': { state: 'done', size: 10, mtime: 100, sha256: 'a'.repeat(64) },
      'assets/b.wav': { state: 'done', size: 20, mtime: 999 },
    },
  });
  const before = await readFile(join(root, '.film', 'cards.json'), 'utf8');

  const result = await breakdownCommand(['status', '--json'], { cwd: root, makeHost: hostOf(twoMedia) });
  assert.equal(result.code, 0);
  const value = JSON.parse(result.lines.join('\n'));
  assert.equal(value.schema, ENVELOPE_SCHEMA);
  assert.equal(value.ok, true);
  assert.equal(value.command, 'status');
  assert.equal(value.cached, true);
  assert.equal(value.project, root);
  assert.deepEqual(value.coverage, { analyzed: 1, total: 2, unanalyzedUsed: 1 });
  assert.deepEqual(value.counts, { none: 0, running: 0, partial: 0, done: 1, stale: 1, failed: 0 });
  assert.equal(value.index.state, 'paused');
  assert.deepEqual(value.unanalyzedUsed, ['assets/b.wav']);
  assert.deepEqual(value.warnings, []);
  assert.equal(value.next[0], 'openfilm breakdown card assets/b.wav --json');
  assert.equal(value.used.clips, 2);

  assert.equal(await readFile(join(root, '.film', 'cards.json'), 'utf8'), before, 'status reads, and writes nothing');
});

test('status says the same things in human lines', async (t) => {
  const root = await project(t, { tracks: usedTracks, files: ['assets/a.mp4', 'assets/b.wav'] });
  await cards(root, {
    schema: 'cards-index/0',
    version: 1,
    index: { state: 'idle', done: 0, total: 0 },
    media: { 'assets/a.mp4': { state: 'done', size: 10, mtime: 100 } },
  });
  const result = await breakdownCommand(['status'], { cwd: root, makeHost: hostOf(twoMedia) });
  assert.equal(result.code, 0);
  const text = result.lines.join('\n');
  assert.match(text, /cards {4}1\/2 analyzed · 0 stale · 0 failed · index idle/);
  assert.match(text, /used without a card {2}1/);
  assert.match(text, /assets\/b\.wav/);
  assert.match(text, /next {2}openfilm breakdown card assets\/b\.wav --json/);
});

test('a folder that is not a project is no-project, with the command that starts one', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'of-not-a-project-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const makeHost = async () => { throw new Error('a host must not be built'); };

  const result = await breakdownCommand(['status', '--json'], { cwd: root, makeHost });
  assert.equal(result.code, 2);
  const value = JSON.parse(result.lines.join('\n'));
  assert.equal(value.ok, false);
  assert.equal(value.error.code, 'no-project');
  assert.equal(value.next[0], `openfilm open ${root}`);

  const plain = await breakdownCommand(['status'], { cwd: root, makeHost });
  assert.equal(plain.code, 2);
  assert.match((plain.stderr ?? []).join('\n'), /is not in a project/);
  assert.match((plain.stderr ?? []).join('\n'), /next {2}openfilm open/);
});

test('a corrupt cards index reads as empty and says so', async (t) => {
  const root = await project(t, { tracks: usedTracks, files: ['assets/a.mp4', 'assets/b.wav'] });
  await writeFile(join(root, '.film', 'cards.json'), '{ not json');
  const result = await breakdownCommand(['status', '--json'], { cwd: root, makeHost: hostOf(twoMedia) });
  const value = JSON.parse(result.lines.join('\n'));
  assert.equal(value.ok, true);
  assert.deepEqual(value.warnings, ['cards-index-corrupt']);
  assert.deepEqual(value.coverage, { analyzed: 0, total: 2, unanalyzedUsed: 2 });
});

test('status takes no positional words', async (t) => {
  const root = await project(t, {});
  const result = await breakdownCommand(['status', 'extra'], { cwd: root });
  assert.equal(result.code, 2);
  assert.match((result.stderr ?? []).join('\n'), /does not take positional arguments/);
});

test('open makes the workspace and reports coverage without analyzing anything', async (t) => {
  const root = await project(t, { tracks: usedTracks, files: ['assets/a.mp4', 'assets/b.wav'] });
  await cards(root, {
    schema: 'cards-index/0',
    version: 1,
    index: { state: 'idle', done: 0, total: 0 },
    media: { 'assets/a.mp4': { state: 'done', size: 10, mtime: 100 } },
  });
  const before = await readFile(join(root, '.film', 'cards.json'), 'utf8');
  const makeHost = async ({ project }) => ({
    project,
    media: async () => twoMedia,
    cardsOf: async () => { throw new Error('open must never analyze'); },
  });

  const result = await breakdownCommand(['open', '--json'], { cwd: root, makeHost });
  assert.equal(result.code, 0, (result.stderr ?? []).join('\n'));
  const value = JSON.parse(result.lines.join('\n'));
  assert.equal(value.schema, ENVELOPE_SCHEMA);
  assert.equal(value.ok, true);
  assert.equal(value.command, 'open');
  assert.equal(value.created, true);
  assert.equal(value.workspace.schema, 'breakdown-workspace/0');
  assert.equal(value.workspace.version, 1);
  assert.equal(value.workspace.promptedAt, undefined, 'a CLI open is not a dialog');
  assert.deepEqual(value.coverage, { analyzed: 1, total: 2, unanalyzedUsed: 1 });
  assert.deepEqual(value.counts, { none: 1, running: 0, partial: 0, done: 1, stale: 0, failed: 0 });
  assert.equal(value.index.state, 'idle');
  assert.equal(value.next[0], 'openfilm breakdown index --max-minutes=2');
  assert.equal(await readFile(join(root, '.film', 'cards.json'), 'utf8'), before, 'open reads the index, never rewrites it');
  assert.deepEqual(await readdir(join(root, '.film', 'analysis')), ['workspace.json'], 'no lock, no evidence');
});

test('open says already open the second time, and keeps the first date', async (t) => {
  const root = await project(t, { files: ['assets/a.mp4', 'assets/b.wav'] });
  const first = await breakdownCommand(['open', '--json'], { cwd: root, makeHost: hostOf(twoMedia) });
  const firstValue = JSON.parse(first.lines.join('\n'));

  const second = await breakdownCommand(['open'], { cwd: root, makeHost: hostOf(twoMedia) });
  assert.equal(second.code, 0);
  const text = second.lines.join('\n');
  assert.match(text, /^project {2}/m);
  assert.match(text, /^workspace {2}\.film\/analysis\/workspace\.json {2}already open$/m);
  assert.match(text, /^cards {6}0\/2 analyzed · 2 unanalyzed · index idle$/m);
  assert.match(text, /^next {7}openfilm breakdown index --max-minutes=2$/m);

  const again = JSON.parse((await breakdownCommand(['open', '--json'], { cwd: root, makeHost: hostOf(twoMedia) })).lines.join('\n'));
  assert.equal(again.created, false);
  assert.equal(again.workspace.createdAt, firstValue.workspace.createdAt);
});

test('open takes no positional words, and needs a project', async (t) => {
  const root = await project(t, {});
  const extra = await breakdownCommand(['open', 'extra'], { cwd: root });
  assert.equal(extra.code, 2);
  assert.match((extra.stderr ?? []).join('\n'), /does not take positional arguments/);

  const nowhere = await mkdtemp(join(tmpdir(), 'of-not-a-project-'));
  t.after(() => rm(nowhere, { recursive: true, force: true }));
  const missing = await breakdownCommand(['open', '--json'], { cwd: nowhere, makeHost: async () => { throw new Error('no host'); } });
  assert.equal(missing.code, 2);
  const value = JSON.parse(missing.lines.join('\n'));
  assert.equal(value.error.code, 'no-project');
  assert.equal(value.next[0], `openfilm open ${nowhere}`);
});

// The facts find filters on: one film, three files it may use, one card per interesting state.
const findMedia = [
  { path: 'assets/a.mp4', kind: 'video', size: 10, mtime: 100 },
  { path: 'assets/b.wav', kind: 'audio', size: 20, mtime: 200 },
  { path: 'assets/c.mp4', kind: 'video', size: 30, mtime: 300 },
  { path: 'assets/d.mp4', kind: 'video', size: 40, mtime: 400 },
];
const findCards = {
  schema: 'cards-index/0',
  version: 1,
  index: { state: 'idle', done: 0, total: 0 },
  media: {
    'assets/a.mp4': {
      state: 'done', size: 10, mtime: 100, duration: 12.5, origin: 'imported',
      color: { brightness: 46, warmth: -18, shots: 7 },
      audio: { speechPct: null, musicPct: 3, loudnessLufs: -17.3 },
      warnings: ['audio-silent'],
    },
    'assets/b.wav': {
      state: 'done', size: 20, mtime: 200, duration: 3, origin: 'generated',
      color: null, audio: { speechPct: 62, musicPct: 1 },
    },
    'assets/d.mp4': { state: 'done', size: 41, mtime: 400, duration: 8, origin: 'found', color: { brightness: 80 } },
  },
};

test('find reports carded media with its facts and how much the film uses it', async (t) => {
  const root = await project(t, { tracks: [{ clips: [{ src: 'assets/a.mp4' }, { src: 'assets/a.mp4' }, { src: 'assets/b.wav' }] }], files: findMedia.map((file) => file.path) });
  await cards(root, findCards);
  const before = await readFile(join(root, '.film', 'cards.json'), 'utf8');

  const result = await breakdownCommand(['find', '--json'], { cwd: root, makeHost: hostOf(findMedia) });
  assert.equal(result.code, 0);
  const value = JSON.parse(result.lines.join('\n'));
  assert.equal(value.schema, ENVELOPE_SCHEMA);
  assert.equal(value.ok, true);
  assert.equal(value.command, 'find');
  assert.equal(value.cached, true);
  assert.deepEqual(value.coverage, { analyzed: 2, total: 4, unanalyzedUsed: 0 });
  assert.deepEqual(value.media.map((entry) => entry.path), ['assets/a.mp4', 'assets/b.wav', 'assets/c.mp4', 'assets/d.mp4']);
  assert.deepEqual(value.media[0], {
    path: 'assets/a.mp4', fp: null, sha256: null, size: 10, mtime: 100, kind: 'video', duration: 12.5,
    origin: 'imported', state: 'done', at: null, costMs: null, warnings: ['audio-silent'],
    coverage: null, color: { brightness: 46, warmth: -18, shots: 7 },
    audio: { speechPct: null, musicPct: 3, loudnessLufs: -17.3 }, used: { clips: 2 },
  });
  assert.equal(value.media[1].used.clips, 1);
  assert.equal(value.media[2].state, 'none', 'a file with no card is still reported');
  assert.equal(value.media[3].state, 'stale', 'a file changed since its card was written');
  assert.deepEqual(value.warnings, []);
  assert.equal(await readFile(join(root, '.film', 'cards.json'), 'utf8'), before, 'find reads, and writes nothing');
});

test('find filters on facts: a range never matches a missing value, and stale is not analyzed', async (t) => {
  const root = await project(t, { tracks: [{ clips: [{ src: 'assets/a.mp4' }, { src: 'assets/b.wav' }] }], files: findMedia.map((file) => file.path) });
  await cards(root, findCards);
  const find = async (...words) => {
    const result = await breakdownCommand(['find', ...words, '--json'], { cwd: root, makeHost: hostOf(findMedia) });
    assert.equal(result.code, 0, (result.stderr ?? []).join('\n'));
    return JSON.parse(result.lines.join('\n'));
  };

  assert.deepEqual((await find('--used')).media.map((entry) => entry.path), ['assets/a.mp4', 'assets/b.wav']);
  assert.deepEqual((await find('--unused')).media.map((entry) => entry.path), ['assets/c.mp4', 'assets/d.mp4']);
  assert.deepEqual((await find('--speech=0:100')).media.map((entry) => entry.path), ['assets/b.wav'], 'speechPct null never matches');
  assert.deepEqual((await find('--music=0:5')).media.map((entry) => entry.path), ['assets/a.mp4', 'assets/b.wav']);
  assert.deepEqual((await find('--luma=40:50')).media.map((entry) => entry.path), ['assets/a.mp4']);
  assert.deepEqual((await find('--luma=0:100', '--kind=audio')).media.map((entry) => entry.path), []);
  assert.deepEqual((await find('--origin=generated,found')).media.map((entry) => entry.path), ['assets/b.wav', 'assets/d.mp4']);
  assert.deepEqual((await find('--analyzed')).media.map((entry) => entry.path), ['assets/a.mp4', 'assets/b.wav'], 'stale is not analyzed');
  assert.deepEqual((await find('--unanalyzed')).media.map((entry) => entry.path), ['assets/c.mp4', 'assets/d.mp4']);
  assert.deepEqual((await find('--warnings')).media.map((entry) => entry.path), ['assets/a.mp4']);
  assert.deepEqual((await find('--no-warnings')).media.map((entry) => entry.path), ['assets/b.wav', 'assets/c.mp4', 'assets/d.mp4']);
  assert.deepEqual((await find('--min-duration=3', '--max-duration=10')).media.map((entry) => entry.path), ['assets/b.wav', 'assets/d.mp4']);
  assert.deepEqual((await find('--q=assets/B')).media.map((entry) => entry.path), ['assets/b.wav']);
});

test('find sorts by a fact with missing values last, and limits unless --all', async (t) => {
  const root = await project(t, { tracks: [{ clips: [{ src: 'assets/a.mp4' }, { src: 'assets/a.mp4' }, { src: 'assets/b.wav' }] }], files: findMedia.map((file) => file.path) });
  await cards(root, findCards);
  const find = async (...words) => {
    const result = await breakdownCommand(['find', ...words, '--json'], { cwd: root, makeHost: hostOf(findMedia) });
    return JSON.parse(result.lines.join('\n'));
  };

  assert.deepEqual((await find('--sort=used')).media.map((entry) => entry.path), ['assets/a.mp4', 'assets/b.wav', 'assets/c.mp4', 'assets/d.mp4'], 'used reads the other way');
  assert.deepEqual((await find('--sort=duration')).media.map((entry) => entry.path), ['assets/b.wav', 'assets/d.mp4', 'assets/a.mp4', 'assets/c.mp4'], 'no duration last');
  assert.deepEqual((await find('--sort=luma')).media.map((entry) => entry.path), ['assets/a.mp4', 'assets/d.mp4', 'assets/b.wav', 'assets/c.mp4']);
  const limited = await find('--limit=2');
  assert.deepEqual(limited.media.map((entry) => entry.path), ['assets/a.mp4', 'assets/b.wav']);
  assert.equal(limited.matched, 4);
  assert.equal((await find('--all')).media.length, 4);

  const human = await breakdownCommand(['find'], { cwd: root, makeHost: hostOf(findMedia) });
  const text = human.lines.join('\n');
  assert.match(text, /^find {2}4 of 4 matched · 2\/4 analyzed/);
  assert.match(text, /assets\/a\.mp4\s+video\s+done\s+12\.5s\s+luma 46 · warmth -18 · 7 shots · music 3% · -17\.3 LUFS\s+used 2/);
  assert.match(text, /assets\/b\.wav\s+audio\s+done\s+3\.0s\s+speech 62% · music 1%\s+used 1/);
  const humanLimited = await breakdownCommand(['find', '--limit=1'], { cwd: root, makeHost: hostOf(findMedia) });
  assert.match(humanLimited.lines.join('\n'), /— 3 more \(--all\)/);
});

test('find answers an empty match as done, with the way to fill the library', async (t) => {
  const root = await project(t, { files: findMedia.map((file) => file.path) });
  await cards(root, { ...findCards, media: {} });
  const result = await breakdownCommand(['find', '--q=zzz', '--json'], { cwd: root, makeHost: hostOf(findMedia) });
  assert.equal(result.code, 0);
  const value = JSON.parse(result.lines.join('\n'));
  assert.equal(value.ok, true);
  assert.deepEqual(value.media, []);
  assert.equal(value.matched, 0);
  assert.equal(value.next[0], 'openfilm breakdown index --max-minutes=2');
});

test('find refuses contradictory or malformed filters', async (t) => {
  const root = await project(t, {});
  const fails = async (words) => {
    const result = await breakdownCommand(['find', ...words], { cwd: root, makeHost: hostOf([]) });
    assert.equal(result.code, 2, words.join(' '));
    return (result.stderr ?? []).join('\n');
  };
  assert.match(await fails(['--used', '--unused']), /say opposite things/);
  assert.match(await fails(['--speech=abc']), /range MIN:MAX/);
  assert.match(await fails(['--luma=100:0']), /starts after it ends/);
  assert.match(await fails(['--sort=nope']), /--sort is one of/);
  assert.match(await fails(['--limit=0']), /whole number from 1/);
  assert.match(await fails(['--origin=made-up']), /--origin takes/);
});

const rawColorCard = {
  schema: 'material-card/0', kind: 'color',
  source: { sha256: 'a'.repeat(64), duration: 12.5 },
  tech: { width: 1280, height: 720 },
  labels: { Lp: [0, 46], cast: { wb: [1, 1, 1] }, palette: ['#1a1c22'] },
  runs: Array.from({ length: 7 }, (_, i) => ({ start: i, end: i + 1, labels: {}, conf: 'exact' })),
  signature: { Lp: [0, 46], chromaMean: 21, contrast: 12.4, shotCount: 7, palette: [] },
  coverage: { ran: ['shots', 'stats', 'palette'], skipped: [], reasons: {} },
  warnings: [],
  costMs: 5,
};
const rawAudioCard = {
  schema: 'material-card/0', kind: 'audio',
  source: { sha256: 'a'.repeat(64), duration: 12.5 },
  shares: { speech: 0.62, music: 0.03, silence: 0.12 },
  labels: {},
  runs: [],
  signature: { lufs: -17.3, truePeak: -1.2, musicRatio: 0.03 },
  coverage: { ran: ['probeAudio', 'loudness', 'silence', 'stereo', 'hpss', 'onset', 'tempo', 'music_activity'], skipped: [], reasons: {} },
  warnings: ['vad-model-missing'],
  costMs: 7,
};
const cardRecords = [
  { cap: 'shots', confidence: 'exact' },
  { cap: 'stats', confidence: 'exact' },
  { cap: 'palette', confidence: 'estimated' },
  { cap: 'probeAudio', confidence: 'exact' },
  { cap: 'loudness', confidence: 'estimated' },
];

/** Follow one dotted provider path, e.g. `frame.ocr`. */
function providerAt(providers, path) {
  let node = providers;
  for (const part of String(path).split('.')) {
    if (!node || (typeof node !== 'object' && typeof node !== 'function')) return undefined;
    node = node[part];
  }
  return node;
}

/** A host that builds the two synthetic cards, so the command can be tested without ffmpeg. */
function cardHostOf(media, { records = () => cardRecords, cards, onSource, probe, providers = { frame: {} }, sha = () => 'a'.repeat(64), prices = null } = {}) {
  const calls = [];
  const probeCalls = [];
  const source = (file) => ({
    schema: 'source-ref/0', id: file.path, sha256: sha(), duration: 12.5,
    tech: { width: 1280, height: 720, audio: { sr: 48000, ch: 2 } }, bytes: file.size,
  });
  const out = {
    calls,
    probeCalls,
    makeHost: async ({ project }) => ({
      project,
      media: async () => media,
      lookup: async (key) => {
        const file = media.find((entry) => entry.path === key);
        if (!file) throw new HostError('not-media', `${key} is not media in this project`);
        return file;
      },
      sourceOf: async (file, options) => {
        onSource?.(options);
        return source(file);
      },
      cardsOf: async (from, options) => {
        calls.push({ ...options, id: from.id });
        return cards ? cards() : { cards: [rawColorCard, rawAudioCard], skipped: [], costMs: 12, cached: true };
      },
      recordsOf: async () => records(),
      tagCardOf: async (from) => projectTagCard({ source: from, records: records(), providers }),
      buildEnrichPlan: async ({ tagCard, field, toolId, source: from }) => {
        const tool = toolsForField(field, { providers }).find((entry) => entry.id === toolId);
        if (!tool) throw new HostError('tool-unavailable', `${toolId} cannot fill ${field} in this environment`);
        const provider = tool.provider ? providerAt(providers, tool.provider) : undefined;
        const providerVersion = provider && ['string', 'number'].includes(typeof provider.version) ? provider.version : null;
        return buildPlan({ tagCard, field, tool, source: from, durationSec: from.duration, prices, providerVersion });
      },
      planStatus: (plan, { tagCard, sourceSha, now = new Date() }) => {
        const tool = toolsForField(plan.field, { providers }).find((entry) => entry.id === plan.tool.id);
        const provider = tool?.provider ? providerAt(providers, tool.provider) : undefined;
        const providerVersion = provider && ['string', 'number'].includes(typeof provider.version) ? provider.version : null;
        return planMatches(plan, { tagCard, sourceSha, now, toolVersion: tool?.version, providerVersion });
      },
      madeOf: () => undefined,
      probe: async (id, options) => {
        probeCalls.push({ id, ...options });
        return probe ? probe(id, options) : { id, records: [], caps: [id], costMs: 1 };
      },
    }),
  };
  return out;
}

const oneVideo = [{ path: 'assets/a.mp4', abs: '', kind: 'video', size: 10, mtime: 100 }];

test('card builds the card for one file, writes it to the index, and reports the facts', async (t) => {
  const root = await project(t, { tracks: [{ clips: [{ src: 'assets/a.mp4' }] }], files: ['assets/a.mp4'] });
  const host = cardHostOf([{ ...oneVideo[0], abs: join(root, 'assets/a.mp4') }], {
    cards: () => ({ cards: [rawColorCard, rawAudioCard], skipped: [], costMs: 12, cached: false }),
  });

  const result = await breakdownCommand(['card', 'assets/a.mp4', '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(result.code, 0, (result.stderr ?? []).join('\n'));
  const value = JSON.parse(result.lines.join('\n'));
  assert.equal(value.ok, true);
  assert.equal(value.command, 'card');
  assert.equal(value.cached, false);
  assert.equal(value.media.path, 'assets/a.mp4');
  assert.equal(value.media.state, 'done');
  assert.equal(value.media.sha256, 'a'.repeat(64));
  assert.match(value.media.fp, /^f1-[0-9a-f]{32}$/);
  assert.equal(value.media.origin, 'imported');
  assert.deepEqual(value.media.used, { clips: 1 });
  assert.equal(value.media.color.brightness, 46);
  assert.equal(value.media.color.shots, 7);
  assert.equal(value.media.color.confidence, 'estimated');
  assert.equal(value.media.audio.speechPct, 62);
  assert.equal(value.media.audio.musicPct, 3);
  assert.deepEqual(value.media.warnings, ['vad-model-missing']);
  assert.deepEqual(value.coverage.color, rawColorCard.coverage);
  assert.deepEqual(value.coverage.audio, rawAudioCard.coverage);
  assert.deepEqual(value.cards, { color: rawColorCard, audio: rawAudioCard }, 'the cards verbatim');
  assert.equal(value.tagCard.schema, 'tag-card/1');
  assert.equal(value.tagCard.facts.structure.state, 'known');
  assert.equal(value.tagCard.facts.text.state, 'unsupported');
  assert.equal(value.tagCard.facts.text.reason, 'no-ocr-provider');
  assert.deepEqual(value.probes, []);
  assert.equal(host.calls[0].force, false);

  const index = JSON.parse(await readFile(join(root, '.film', 'cards.json'), 'utf8'));
  assert.equal(index.media['assets/a.mp4'].state, 'done');
  assert.equal(index.media['assets/a.mp4'].color.brightness, 46);
  assert.equal(index.media['assets/a.mp4'].coverage.color.ran.includes('shots'), true);
  assert.equal(index.media['assets/a.mp4'].size, 10);
  assert.equal(index.media['assets/a.mp4'].mtime, 100);

  const human = await breakdownCommand(['card', 'assets/a.mp4'], { cwd: root, makeHost: host.makeHost });
  assert.equal(human.code, 0);
  const text = human.lines.join('\n');
  assert.match(text, /^card {2}assets\/a\.mp4 {2}done {2}(cached|built in 12 ms)/);
  assert.match(text, /color {2}luma 46 · warmth 0 · sat 21 · contrast 12\.4 · 7 shots · 1 colours {2}estimated/);
  assert.match(text, /audio {2}speech 62% · music 3% · silence 12% · -17\.3 LUFS {2}estimated/);
  assert.match(text, /used {2}1 clip/);
  assert.match(text, /^facts {2}known \d+\/10 · partial \d+ · unknown \d+ · unsupported \d+ {2}· {2}revision \d+$/m);
  assert.match(text, /^gap {2}text {2}unsupported {2}no-ocr-provider$/m);
  assert.match(text, /! vad-model-missing/);
});

test('the card text names the destructive actions it refuses', async (t) => {
  const root = await project(t, { tracks: [{ clips: [{ src: 'assets/a.mp4' }] }], files: ['assets/a.mp4'] });
  const host = cardHostOf([{ ...oneVideo[0], abs: join(root, 'assets/a.mp4') }]);

  const json = await breakdownCommand(['card', 'assets/a.mp4', '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(json.code, 0, (json.stderr ?? []).join('\n'));
  const value = JSON.parse(json.lines.join('\n'));
  const affordance = (id) => value.tagCard.affordances.find((entry) => entry.id === id);
  assert.equal(affordance('delete-source').status, 'limited');
  assert.equal(affordance('reframe').status, 'blocked');
  assert.equal(affordance('clean-reuse').status, 'blocked');
  assert.equal(affordance('display').status, 'allowed');

  const text = (await breakdownCommand(['card', 'assets/a.mp4'], { cwd: root, makeHost: host.makeHost })).lines.join('\n');
  assert.match(text, /^gap {2}text {2}unsupported {2}no-ocr-provider$/m);
  assert.match(text, /^blocked {2}reframe {2}state 'unsupported': nothing was measured$/m);
  assert.match(text, /^blocked {2}clean-reuse {2}state 'unsupported': nothing was measured$/m);
  assert.doesNotMatch(text, /^blocked {2}delete-source/m, 'exact structure may still delete, with a human');
});

test('card answers from stored evidence when nothing changed, and probe records do not move its values', async (t) => {
  const root = await project(t, { tracks: [{ clips: [{ src: 'assets/a.mp4' }] }], files: ['assets/a.mp4'] });
  const file = { ...oneVideo[0], abs: join(root, 'assets/a.mp4') };
  await cards(root, {
    schema: 'cards-index/0',
    version: 1,
    index: { state: 'idle', done: 0, total: 0 },
    media: {
      'assets/a.mp4': {
        fp: 'f1-' + 'c'.repeat(32), sha256: 'a'.repeat(64), size: 10, mtime: 100, state: 'done',
        duration: 12.5, origin: 'imported',
        coverage: { color: rawColorCard.coverage, audio: rawAudioCard.coverage },
        color: { brightness: 46, warmth: 0, saturation: 21, contrast: 12.4, shots: 7, palette: ['#1a1c22'], confidence: 'estimated' },
        audio: { speechPct: 62, musicPct: 3, silencePct: 12, loudnessLufs: -17.3, confidence: 'exact' },
      },
    },
  });

  let probed = false;
  const host = cardHostOf([file], {
    records: () => [...cardRecords, ...(probed ? [{ cap: 'vad', confidence: 'estimated' }, { cap: 'shots', confidence: 'exact' }] : [])],
  });

  const first = await breakdownCommand(['card', 'assets/a.mp4', '--json'], { cwd: root, makeHost: host.makeHost });
  const one = JSON.parse(first.lines.join('\n'));
  assert.equal(one.cached, true);
  assert.equal(host.calls.length, 1);

  probed = true;
  const second = await breakdownCommand(['card', 'assets/a.mp4', '--json'], { cwd: root, makeHost: host.makeHost });
  const two = JSON.parse(second.lines.join('\n'));
  assert.deepEqual(two.cards, one.cards);
  assert.deepEqual(two.media.color, one.media.color);
  assert.deepEqual(two.media.audio, one.media.audio);
  assert.equal(two.media.fp, 'f1-' + 'c'.repeat(32), 'the fingerprint already known is kept');
});

test('card --force builds again, and a missing file is a failure with its code', async (t) => {
  const root = await project(t, { files: ['assets/a.mp4'] });
  const file = { ...oneVideo[0], abs: join(root, 'assets/a.mp4') };
  await cards(root, { schema: 'cards-index/0', version: 1, media: { 'assets/a.mp4': { sha256: 'a'.repeat(64), size: 10, mtime: 100, state: 'done' } } });
  const host = cardHostOf([file]);

  const forced = await breakdownCommand(['card', 'assets/a.mp4', '--force', '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(forced.code, 0);
  assert.equal(host.calls[0].force, true);

  const missing = await breakdownCommand(['card', 'assets/nope.mp4', '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(missing.code, 1);
  const value = JSON.parse(missing.lines.join('\n'));
  assert.equal(value.ok, false);
  assert.equal(value.error.code, 'not-media');

  const unnamed = await breakdownCommand(['card'], { cwd: root, makeHost: host.makeHost });
  assert.equal(unnamed.code, 2);
  assert.match((unnamed.stderr ?? []).join('\n'), /which file/);
});

test('probe runs one capability and leaves the card index alone', async (t) => {
  const root = await project(t, { files: ['assets/a.mp4'] });
  const file = { ...oneVideo[0], abs: join(root, 'assets/a.mp4') };
  await cards(root, { schema: 'cards-index/0', version: 1, media: { 'assets/a.mp4': { sha256: 'a'.repeat(64), size: 10, mtime: 100, state: 'done' } } });
  const before = await readFile(join(root, '.film', 'cards.json'), 'utf8');
  const host = cardHostOf([file], {
    probe: () => ({
      id: 'shots',
      caps: ['shots'],
      costMs: 4820,
      records: [{ cap: 'shots', method: { id: 'shots', version: 1 }, confidence: 'exact', m: { times: [3.2, 11.7, 26.4], count: 3 } }],
    }),
  });

  const result = await breakdownCommand(['probe', 'assets/a.mp4', '--shots', '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(result.code, 0, (result.stderr ?? []).join('\n'));
  const value = JSON.parse(result.lines.join('\n'));
  assert.equal(value.ok, true);
  assert.equal(value.command, 'probe');
  assert.equal(value.cached, false);
  assert.equal(value.probe, 'shots');
  assert.equal(value.cost, 'M');
  assert.deepEqual(value.media, { path: 'assets/a.mp4', sha256: 'a'.repeat(64) });
  assert.equal(value.evidence.length, 1);
  assert.equal(value.evidence[0].cap, 'shots');
  assert.equal(value.evidence[0].version, 1);
  assert.equal(value.evidence[0].methodVersion, 1);
  assert.equal(value.evidence[0].confidence, 'exact');
  assert.deepEqual(value.evidence[0].m, { times: [3.2, 11.7, 26.4], count: 3 });
  assert.deepEqual(value.evidence[0].target, { type: 'file' });
  assert.match(value.evidence[0].evidenceId, /^ev_[0-9a-f]{16}$/, 'probe records carry a stable evidence id');
  assert.deepEqual(value.warnings, []);
  assert.equal(host.probeCalls[0].id, 'shots');
  assert.equal(host.probeCalls[0].level, 'M');
  assert.equal(host.probeCalls[0].wallMs, 120_000);
  assert.equal(await readFile(join(root, '.film', 'cards.json'), 'utf8'), before, 'probe does not write the card index');

  const human = await breakdownCommand(['probe', 'assets/a.mp4', '--shots'], { cwd: root, makeHost: host.makeHost });
  assert.match(human.lines.join('\n'), /^probe {2}assets\/a\.mp4 {2}shots {2}M/);
  assert.match(human.lines.join('\n'), /evidence {2}shots v1 {2}exact/);
});

test('probe names the card to build when the file has no current one, because look reads evidence through that index', async (t) => {
  const root = await project(t, { files: ['assets/a.mp4'] });
  const host = cardHostOf([{ ...oneVideo[0], abs: join(root, 'assets/a.mp4') }], {
    probe: () => ({ id: 'shots', caps: ['shots'], costMs: 1, records: [] }),
  });

  const result = await breakdownCommand(['probe', 'assets/a.mp4', '--shots', '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(result.code, 0, (result.stderr ?? []).join('\n'));
  const value = JSON.parse(result.lines.join('\n'));
  assert.deepEqual(value.next, ['openfilm breakdown card assets/a.mp4']);

  const human = await breakdownCommand(['probe', 'assets/a.mp4', '--shots'], { cwd: root, makeHost: host.makeHost });
  assert.match(human.lines.join('\n'), /next {2}openfilm breakdown card assets\/a\.mp4/);
});

test('probe --cap runs any registered capability and keeps md and l', async (t) => {
  const root = await project(t, { files: ['assets/a.mp4'] });
  const host = cardHostOf([{ ...oneVideo[0], abs: join(root, 'assets/a.mp4') }], {
    probe: (id) => ({
      id,
      caps: [id],
      costMs: 12,
      records: [{
        cap: id,
        method: { id, version: 2 },
        confidence: 'estimated',
        m: { pan: 0.2 },
        md: { polynomial: [1, -0.1], r2: 0.94 },
        l: { direction: 'right' },
      }],
    }),
  });

  const result = await breakdownCommand(['probe', 'assets/a.mp4', '--cap', 'motion', '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(result.code, 0, (result.stderr ?? []).join('\n'));
  const value = JSON.parse(result.lines.join('\n'));
  assert.equal(value.probe, 'motion');
  assert.equal(value.evidence.length, 1);
  const motion = value.evidence[0];
  assert.equal(motion.cap, 'motion');
  assert.equal(motion.version, 2);
  assert.equal(motion.methodVersion, 2);
  assert.equal(motion.confidence, 'estimated');
  assert.deepEqual(motion.m, { pan: 0.2 });
  assert.deepEqual(motion.md, { polynomial: [1, -0.1], r2: 0.94 });
  assert.deepEqual(motion.l, { direction: 'right' });
  assert.deepEqual(motion.target, { type: 'file' });
  assert.match(motion.evidenceId, /^ev_[0-9a-f]{16}$/);
  assert.equal(host.probeCalls[0].id, 'motion');

  const unknown = cardHostOf([{ ...oneVideo[0], abs: join(root, 'assets/a.mp4') }], {
    probe: () => {
      throw new Error('unknown capability: nope');
    },
  });
  const failed = await breakdownCommand(['probe', 'assets/a.mp4', '--cap', 'nope', '--json'], { cwd: root, makeHost: unknown.makeHost });
  assert.equal(failed.code, 1);
  assert.equal(JSON.parse(failed.lines.join('\n')).error.code, 'analysis-failed');
});

test('probe refuses a capability the G10 gate vetoed, before the host runs it', async (t) => {
  const root = await project(t, { files: ['assets/a.mp4'] });
  const host = cardHostOf([{ ...oneVideo[0], abs: join(root, 'assets/a.mp4') }], {
    probe: () => ({ id: 'composition', caps: ['composition'], costMs: 1, records: [] }),
  });

  const result = await breakdownCommand(['probe', 'assets/a.mp4', '--cap', 'composition', '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(result.code, 1);
  const value = JSON.parse(result.lines.join('\n'));
  assert.equal(value.ok, false);
  assert.equal(value.error.code, 'vetoed-capability');
  assert.match(value.error.message, /composition/);
  assert.match(value.error.message, /RES-019/);
  assert.equal(host.probeCalls.length, 0, 'the refusal happens before the host is asked to run it');

  const human = await breakdownCommand(['probe', 'assets/a.mp4', '--cap', 'sections'], { cwd: root, makeHost: host.makeHost });
  assert.equal(human.code, 1);
  assert.match((human.stderr ?? []).join('\n'), /sections is vetoed/);
});

test('a missing VAD model is an answer, not an error', async (t) => {
  const root = await project(t, { files: ['assets/a.mp4'] });
  const host = cardHostOf([{ ...oneVideo[0], abs: join(root, 'assets/a.mp4') }], {
    probe: () => ({
      id: 'vad',
      caps: ['vad'],
      costMs: 0,
      records: [{ cap: 'vad', method: { id: 'vad', version: 1 }, confidence: 'unsupported', m: {}, warnings: ['vad-model-missing'] }],
    }),
  });

  const result = await breakdownCommand(['probe', 'assets/a.mp4', '--vad', '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(result.code, 0);
  const value = JSON.parse(result.lines.join('\n'));
  assert.equal(value.ok, true);
  assert.equal(value.evidence[0].confidence, 'unsupported');
  assert.deepEqual(value.warnings, ['vad-model-missing']);
});

test('probe needs exactly one switch, a known budget and a media file', async (t) => {
  const root = await project(t, { files: ['assets/a.mp4'] });
  const host = cardHostOf([{ ...oneVideo[0], abs: join(root, 'assets/a.mp4') }]);
  const fails = async (words) => {
    const result = await breakdownCommand(['probe', ...words], { cwd: root, makeHost: host.makeHost });
    assert.equal(result.code, 2, words.join(' '));
    return (result.stderr ?? []).join('\n');
  };
  assert.match(await fails(['assets/a.mp4']), /--shots, --vad, --music or --cap <id>/);
  assert.match(await fails(['assets/a.mp4', '--shots', '--vad']), /one probe at a time/);
  assert.match(await fails(['assets/a.mp4', '--shots', '--cap', 'motion']), /one probe at a time/);
  assert.match(await fails(['assets/a.mp4', '--shots', '--budget=Z']), /--budget is one of/);
  assert.match(await fails(['assets/a.mp4', '--shots', '--max-seconds=0']), /positive number/);

  const xl = await breakdownCommand(['probe', 'assets/a.mp4', '--shots', '--budget=XL', '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(xl.code, 0);
  assert.equal(JSON.parse(xl.lines.join('\n')).cost, 'XL');
  assert.match((xl.stderr ?? []).join('\n'), /XL probes can take minutes/);
  assert.equal(host.probeCalls.at(-1).level, 'XL');

  const image = cardHostOf([{ path: 'assets/a.png', abs: join(root, 'assets/a.png'), kind: 'image', size: 1, mtime: 1 }]);
  const refused = await breakdownCommand(['probe', 'assets/a.png', '--shots', '--json'], { cwd: root, makeHost: image.makeHost });
  assert.equal(refused.code, 1);
  assert.equal(JSON.parse(refused.lines.join('\n')).error.code, 'not-supported');
});

const threeMedia = [
  { path: 'assets/a.mp4', kind: 'video', size: 10, mtime: 100 },
  { path: 'assets/b.wav', kind: 'audio', size: 20, mtime: 200 },
  { path: 'assets/c.mp4', kind: 'video', size: 30, mtime: 300 },
];
const withAbs = (root) => threeMedia.map((file) => ({ ...file, abs: join(root, file.path) }));

test('index cards the library, used files first, and writes the index state', async (t) => {
  const root = await project(t, { tracks: [{ clips: [{ src: 'assets/c.mp4' }] }], files: threeMedia.map((file) => file.path) });
  const host = cardHostOf(withAbs(root));

  const result = await breakdownCommand(['index', '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(result.code, 0, (result.stderr ?? []).join('\n'));
  const value = JSON.parse(result.lines.join('\n'));
  assert.equal(value.ok, true);
  assert.equal(value.command, 'index');
  assert.equal(value.cached, true);
  assert.deepEqual(value.index, { state: 'done', done: 3, total: 3, by: 'cli' });
  assert.deepEqual(value.coverage, { analyzed: 3, total: 3, unanalyzedUsed: 0 });
  assert.deepEqual(value.counts, { none: 0, running: 0, partial: 0, done: 3, stale: 0, failed: 0 });
  assert.deepEqual(value.used, { clips: 1 });
  assert.deepEqual(host.calls.map((call) => call.id), ['assets/c.mp4', 'assets/a.mp4', 'assets/b.wav'], 'the film comes first');

  const index = JSON.parse(await readFile(join(root, '.film', 'cards.json'), 'utf8'));
  assert.equal(index.index.state, 'done');
  assert.equal(index.media['assets/c.mp4'].state, 'done');
  assert.equal(index.media['assets/b.wav'].audio.speechPct, 62);

  const human = await breakdownCommand(['index'], { cwd: root, makeHost: host.makeHost });
  assert.match(human.lines.join('\n'), /^index {2}done {2}3\/3 {2}· {2}analyzed 3\/3 {2}· {2}cached/);
});

test('index stops at --max-minutes and keeps the entries it wrote', async (t) => {
  const root = await project(t, { files: threeMedia.map((file) => file.path) });
  const host = cardHostOf(withAbs(root));

  const result = await breakdownCommand(['index', '--max-minutes=0', '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(result.code, 0);
  const value = JSON.parse(result.lines.join('\n'));
  assert.equal(value.index.state, 'paused');
  assert.equal(value.index.done, 1);
  assert.equal(value.index.total, 3);
  assert.equal(host.calls.length, 1, 'it stops after the file it was on');

  const index = JSON.parse(await readFile(join(root, '.film', 'cards.json'), 'utf8'));
  assert.equal(index.index.state, 'paused');
  assert.equal(index.media['assets/a.mp4'].state, 'done', 'the entry written before the stop stays');

  const human = await breakdownCommand(['index', '--max-minutes=0'], { cwd: root, makeHost: host.makeHost });
  assert.match(human.lines.join('\n'), /^index {2}paused {2}1\/3/);
  assert.match(human.lines.join('\n'), /next {2}openfilm breakdown index --max-minutes=2 --json/);
});

test('index --wait ignores the cap, and --force rebuilds every card', async (t) => {
  const root = await project(t, { files: threeMedia.map((file) => file.path) });
  const host = cardHostOf(withAbs(root));

  const result = await breakdownCommand(['index', '--wait', '--max-minutes=0', '--force', '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(result.code, 0);
  const value = JSON.parse(result.lines.join('\n'));
  assert.equal(value.index.state, 'done');
  assert.equal(value.index.done, 3);
  assert.equal(host.calls.length, 3);
  assert.ok(host.calls.every((call) => call.force === true));

  const bad = await breakdownCommand(['index', '--max-minutes=-1'], { cwd: root, makeHost: host.makeHost });
  assert.equal(bad.code, 2);
  assert.match((bad.stderr ?? []).join('\n'), /--max-minutes is a number from 0/);
});

// A frame and audio provider that can answer more than the base cards: OCR and VAD tools become planable.
const enrichProviders = { frame: { frames() {}, ocr() {} }, audio: { pcm() {}, vad() {} } };

test('enrich plan prices a gap and asks for the consent it needs', async (t) => {
  const root = await project(t, { files: ['assets/a.mp4'] });
  const host = cardHostOf([{ ...oneVideo[0], abs: join(root, 'assets/a.mp4') }], {
    records: () => [],
    providers: enrichProviders,
  });
  const plan = async (...words) => {
    const result = await breakdownCommand(['enrich', 'plan', 'assets/a.mp4', ...words, '--json'], { cwd: root, makeHost: host.makeHost });
    assert.equal(result.code, 0, (result.stderr ?? []).join('\n'));
    return JSON.parse(result.lines.join('\n'));
  };

  const text = await plan('--gap', 'text');
  assert.equal(text.schema, ENVELOPE_SCHEMA);
  assert.equal(text.command, 'enrich plan');
  assert.equal(text.field, 'text');
  assert.equal(text.plan.consent, 'confirm');
  assert.equal(text.plan.tool.id, 'ocr');
  assert.equal(text.plan.cost.money, null, 'an unknown price is not free');
  assert.equal(text.plan.binding.revision, 1);
  assert.match(text.plan.planId, /^ep_[0-9a-f]{16}$/);
  assert.equal(text.next[0], `openfilm breakdown enrich run ${text.plan.planId} --confirm`);

  const audio = await plan('--gap', 'audio', '--tool', 'vad');
  assert.equal(audio.plan.consent, 'auto', 'a local tool needs no confirmation');
  assert.equal(audio.plan.tool.id, 'vad');
  assert.equal(audio.next[0], `openfilm breakdown enrich run ${audio.plan.planId}`);

  const saved = JSON.parse(await readFile(join(root, '.film', 'enrich-plans.json'), 'utf8'));
  assert.equal(saved.schema, 'enrich-plans/0');
  assert.equal(saved.plans[text.plan.planId].status, 'planned');
  assert.equal(saved.plans[text.plan.planId].source.id, 'assets/a.mp4');
  assert.deepEqual(saved.audit.map((entry) => entry.action), ['plan', 'plan']);
  assert.equal(saved.budget.runs, 0);
});

test('enrich run waits for --confirm, then probes and reprojects the card', async (t) => {
  const root = await project(t, { files: ['assets/a.mp4'] });
  let records = [];
  const host = cardHostOf([{ ...oneVideo[0], abs: join(root, 'assets/a.mp4') }], {
    records: () => records,
    providers: enrichProviders,
    probe: (id) => {
      const evidence = { evidenceId: 'assets/a.mp4:ocr:ph', cap: id, method: { id, version: 1 }, confidence: 'estimated', m: { text: ['HELLO'] } };
      records = [evidence];
      return { id, caps: [id], costMs: 4, records: [evidence] };
    },
  });

  const planned = await breakdownCommand(['enrich', 'plan', 'assets/a.mp4', '--gap', 'text', '--json'], { cwd: root, makeHost: host.makeHost });
  const planId = JSON.parse(planned.lines.join('\n')).plan.planId;

  const refused = await breakdownCommand(['enrich', 'run', planId, '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(refused.code, 2);
  assert.equal(JSON.parse(refused.lines.join('\n')).error.code, 'needs-confirmation');
  assert.equal(host.probeCalls.length, 0, 'nothing runs before a person says yes');

  const ran = await breakdownCommand(['enrich', 'run', planId, '--confirm', '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(ran.code, 0, (ran.stderr ?? []).join('\n'));
  const value = JSON.parse(ran.lines.join('\n'));
  assert.equal(value.command, 'enrich run');
  assert.equal(host.probeCalls[0].id, 'ocr');
  assert.deepEqual(value.revision, { before: 1, after: 2 });
  assert.equal(value.evidence[0].cap, 'ocr');
  assert.equal(value.evidence[0].confidence, 'estimated');
  assert.equal(value.budget.used, 1);
  assert.equal(value.budget.limit, 50);

  const saved = JSON.parse(await readFile(join(root, '.film', 'enrich-plans.json'), 'utf8'));
  assert.equal(saved.plans[planId].status, 'ran');
  assert.equal(saved.plans[planId].actualCostMs, 4);
  assert.deepEqual(saved.audit.map((entry) => entry.action), ['plan', 'refuse', 'run']);

  const again = await breakdownCommand(['enrich', 'run', planId, '--confirm', '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(again.code, 0, 'the same plan is idempotent');
  const cached = JSON.parse(again.lines.join('\n'));
  assert.equal(cached.cached, true);
  assert.equal(cached.budget.used, 1, 'a cached run is not billed twice');
  assert.equal(host.probeCalls.length, 1, 'the provider is not called again');

  const human = await breakdownCommand(['enrich', 'run', planId, '--confirm'], { cwd: root, makeHost: host.makeHost });
  assert.equal(human.code, 0);
  assert.match(human.lines.join('\n'), /^cached {2}ep_[0-9a-f]{16} {2}already ran/m);
});

test('enrich run refuses a plan whose source changed', async (t) => {
  const root = await project(t, { files: ['assets/a.mp4'] });
  let sha = 'a'.repeat(64);
  const host = cardHostOf([{ ...oneVideo[0], abs: join(root, 'assets/a.mp4') }], {
    records: () => [],
    providers: enrichProviders,
    sha: () => sha,
  });
  const planned = await breakdownCommand(['enrich', 'plan', 'assets/a.mp4', '--gap', 'audio', '--tool', 'vad', '--json'], { cwd: root, makeHost: host.makeHost });
  const planId = JSON.parse(planned.lines.join('\n')).plan.planId;

  sha = 'b'.repeat(64);
  const stale = await breakdownCommand(['enrich', 'run', planId, '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(stale.code, 1);
  assert.equal(JSON.parse(stale.lines.join('\n')).error.code, 'plan-stale');
  assert.equal(host.probeCalls.length, 0);

  const saved = JSON.parse(await readFile(join(root, '.film', 'enrich-plans.json'), 'utf8'));
  assert.equal(saved.plans[planId].status, 'stale');
});

test('enrich run reports a spent budget instead of downgrading consent', async (t) => {
  const root = await project(t, { files: ['assets/a.mp4'] });
  const host = cardHostOf([{ ...oneVideo[0], abs: join(root, 'assets/a.mp4') }], { records: () => [], providers: enrichProviders });
  const planned = await breakdownCommand(['enrich', 'plan', 'assets/a.mp4', '--gap', 'audio', '--tool', 'vad', '--json'], { cwd: root, makeHost: host.makeHost });
  const planId = JSON.parse(planned.lines.join('\n')).plan.planId;

  const file = join(root, '.film', 'enrich-plans.json');
  const book = JSON.parse(await readFile(file, 'utf8'));
  book.budget = { day: new Date().toISOString().slice(0, 10), runs: 50, money: {} };
  await writeFile(file, JSON.stringify(book));

  const spent = await breakdownCommand(['enrich', 'run', planId, '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(spent.code, 1);
  assert.equal(JSON.parse(spent.lines.join('\n')).error.code, 'budget-exceeded');
  assert.equal(host.probeCalls.length, 0);
});

test('a money budget refuses a priced plan before the provider is called', async (t) => {
  const root = await project(t, { files: ['assets/a.mp4'] });
  const prices = parsePrices({
    schema: 'enrich-prices/0',
    currency: 'USD',
    entries: [{ tool: 'ocr', perMinute: 1, source: 'vendor 2026-12' }],
  });
  const host = cardHostOf([{ ...oneVideo[0], abs: join(root, 'assets/a.mp4') }], {
    records: () => [],
    providers: enrichProviders,
    prices,
  });
  const planned = await breakdownCommand(['enrich', 'plan', 'assets/a.mp4', '--gap', 'text', '--json'], { cwd: root, makeHost: host.makeHost });
  const plan = JSON.parse(planned.lines.join('\n')).plan;
  assert.equal(plan.cost.money.amount, 0.208333, '12.5 s at 1 USD/min');
  const human = await breakdownCommand(['enrich', 'plan', 'assets/a.mp4', '--gap', 'text'], { cwd: root, makeHost: host.makeHost });
  assert.match(human.lines.join('\n'), /^money {2}0\.208333 USD {2}\(vendor 2026-12\)$/m);

  const file = join(root, '.film', 'enrich-plans.json');
  const book = JSON.parse(await readFile(file, 'utf8'));
  book.limits = { money: { USD: 0.1 } };
  await writeFile(file, JSON.stringify(book));

  const refused = await breakdownCommand(['enrich', 'run', plan.planId, '--confirm', '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(refused.code, 1);
  const failure = JSON.parse(refused.lines.join('\n'));
  assert.equal(failure.error.code, 'budget-exceeded');
  assert.match(failure.error.message, /money budget: 0\.208333 USD would exceed 0\.1 USD \(spent 0 USD\)/);
  assert.equal(host.probeCalls.length, 0, 'a refused run costs nothing');
});

test('a run writes back the money, provider and evidence versions it used', async (t) => {
  const root = await project(t, { files: ['assets/a.mp4'] });
  const prices = parsePrices({
    schema: 'enrich-prices/0',
    currency: 'USD',
    entries: [{ tool: 'ocr', perMinute: 0.05, source: 'vendor 2026-12' }],
  });
  const providers = { frame: { frames() {}, ocr: Object.assign(function ocr() {}, { version: '2.1' }) }, audio: { pcm() {}, vad() {} } };
  let records = [];
  const host = cardHostOf([{ ...oneVideo[0], abs: join(root, 'assets/a.mp4') }], {
    records: () => records,
    providers,
    prices,
    probe: (id) => {
      const evidence = { evidenceId: 'assets/a.mp4:ocr:ph', cap: id, method: { id, version: 2 }, confidence: 'estimated', m: { text: ['HELLO'] } };
      records = [evidence];
      return { id, caps: [id], costMs: 4, records: [evidence] };
    },
  });

  const planned = await breakdownCommand(['enrich', 'plan', 'assets/a.mp4', '--gap', 'text', '--json'], { cwd: root, makeHost: host.makeHost });
  const plan = JSON.parse(planned.lines.join('\n')).plan;
  assert.equal(plan.tool.providerVersion, '2.1');
  const ran = await breakdownCommand(['enrich', 'run', plan.planId, '--confirm', '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(ran.code, 0, (ran.stderr ?? []).join('\n'));
  const value = JSON.parse(ran.lines.join('\n'));
  assert.deepEqual(value.budget.money, { USD: 0.010417 });

  const saved = JSON.parse(await readFile(join(root, '.film', 'enrich-plans.json'), 'utf8'));
  const record = saved.plans[plan.planId];
  assert.equal(record.actualCostMs, 4);
  assert.deepEqual(record.actualMoney, { amount: 0.010417, currency: 'USD', source: 'vendor 2026-12' });
  assert.equal(record.provider, 'frame.ocr');
  assert.equal(record.providerVersion, '2.1');
  const run = saved.audit.find((entry) => entry.action === 'run');
  assert.equal(run.provider, 'frame.ocr');
  assert.equal(run.providerVersion, '2.1');
  assert.deepEqual(run.money, record.actualMoney);
  assert.deepEqual(run.records, [{ cap: 'ocr', version: 2, evidenceId: 'assets/a.mp4:ocr:ph' }]);

  const status = await breakdownCommand(['enrich', 'status', 'assets/a.mp4'], { cwd: root, makeHost: host.makeHost });
  assert.match(status.lines.join('\n'), /^plan {2}ep_[0-9a-f]{16} {2}text ← ocr {2}ran {2}confirm {2}0\.010417 USD → 0\.010417 USD$/m);
});

test('a provider version change makes the plan stale', async (t) => {
  const root = await project(t, { files: ['assets/a.mp4'] });
  const providers = { frame: { frames() {}, ocr: Object.assign(function ocr() {}, { version: '2.1' }) }, audio: { pcm() {}, vad() {} } };
  const host = cardHostOf([{ ...oneVideo[0], abs: join(root, 'assets/a.mp4') }], { records: () => [], providers });
  const planned = await breakdownCommand(['enrich', 'plan', 'assets/a.mp4', '--gap', 'text', '--json'], { cwd: root, makeHost: host.makeHost });
  const planId = JSON.parse(planned.lines.join('\n')).plan.planId;

  providers.frame.ocr.version = '2.2';
  const stale = await breakdownCommand(['enrich', 'run', planId, '--confirm', '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(stale.code, 1);
  assert.match(JSON.parse(stale.lines.join('\n')).error.message, /provider-changed/);
  assert.equal(host.probeCalls.length, 0);
});

test('enrich status lists the card state, its gaps and its plans', async (t) => {
  const root = await project(t, { files: ['assets/a.mp4'] });
  const host = cardHostOf([{ ...oneVideo[0], abs: join(root, 'assets/a.mp4') }], { records: () => [], providers: enrichProviders });
  const planned = await breakdownCommand(['enrich', 'plan', 'assets/a.mp4', '--gap', 'text', '--json'], { cwd: root, makeHost: host.makeHost });
  const planId = JSON.parse(planned.lines.join('\n')).plan.planId;

  const result = await breakdownCommand(['enrich', 'status', 'assets/a.mp4', '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(result.code, 0, (result.stderr ?? []).join('\n'));
  const value = JSON.parse(result.lines.join('\n'));
  assert.equal(value.command, 'enrich status');
  assert.equal(value.cached, true);
  assert.equal(value.summary.total, 10);
  assert.equal(value.tagCard.facts.text.state, 'unknown');
  assert.equal(value.plans[0].planId, planId);
  assert.equal(value.plans[0].status, 'planned');
  assert.deepEqual(value.warnings, []);

  const human = await breakdownCommand(['enrich', 'status', 'assets/a.mp4'], { cwd: root, makeHost: host.makeHost });
  const text = human.lines.join('\n');
  assert.match(text, /^card {2}assets\/a\.mp4 {2}revision 1 {2}· {2}known 0\/10/m);
  assert.match(text, /^gap {3}text {2}unknown {2}not-probed {2}→ ocr \(confirm\)$/m);
  assert.match(text, new RegExp(`^plan {2}${planId} {2}text ← ocr {2}planned {2}confirm$`, 'm'));
});

test('enrich insists on a file, a gap, a tool that can fill it and a known plan', async (t) => {
  const root = await project(t, { files: ['assets/a.mp4'] });
  const host = cardHostOf([{ ...oneVideo[0], abs: join(root, 'assets/a.mp4') }], { providers: enrichProviders });
  const fails = async (words) => {
    const result = await breakdownCommand(['enrich', ...words], { cwd: root, makeHost: host.makeHost });
    assert.equal(result.code, 2, words.join(' '));
    return (result.stderr ?? []).join('\n');
  };
  assert.match(await fails(['nope']), /use plan, run or status/);
  assert.match(await fails(['plan', 'assets/a.mp4']), /--gap/);
  assert.match(await fails(['plan', '--gap', 'text']), /which file/);
  assert.match(await fails(['plan', 'assets/a.mp4', '--gap', 'nope']), /no field called nope/);
  assert.match(await fails(['plan', 'assets/a.mp4', '--gap', 'text', '--tool', 'asr']), /--tool asr cannot fill text/);
  assert.match(await fails(['plan', 'assets/a.mp4', '--gap', 'structure']), /structure is known; there is no gap/);
  assert.match(await fails(['run']), /which plan/);
  assert.match(await fails(['status']), /which file/);

  const missing = await breakdownCommand(['enrich', 'run', 'ep_deadbeefdeadbeef', '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(missing.code, 1);
  assert.equal(JSON.parse(missing.lines.join('\n')).error.code, 'unknown-plan');
});

const rangeAt = (t0, t1, cap, { confidence = 'exact', evidenceId = `${cap}-${t0}-${t1}`, m = {}, warnings } = {}) => ({
  evidenceId,
  cap,
  target: { type: 'range', t0, t1 },
  paramsHash: `${cap}-${t0}-${t1}`,
  method: { id: cap, version: 1 },
  confidence,
  m,
  ...(warnings ? { warnings } : {}),
});

test('probe --range runs a range capability at that span and reports its target and cache state', async (t) => {
  const root = await project(t, { tracks: [{ clips: [{ src: 'assets/a.mp4' }] }], files: ['assets/a.mp4'] });
  const host = cardHostOf([{ ...oneVideo[0], abs: join(root, 'assets/a.mp4') }], {
    probe: (id) => ({
      id,
      records: [rangeAt(3.2, 6.8, id, { m: { frames: { t0: 96, t1: 204 } } })],
      caps: [id],
      costMs: 4,
      cached: true,
    }),
  });

  const result = await breakdownCommand(['probe', 'assets/a.mp4', '--cap', 'range.boundary', '--range', '3.2:6.8', '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(result.code, 0, (result.stderr ?? []).join('\n'));
  const value = JSON.parse(result.lines.join('\n'));
  assert.equal(value.command, 'probe');
  assert.deepEqual(value.target, { type: 'range', t0: 3.2, t1: 6.8 });
  assert.equal(value.cached, true, 'a stored range probe says so');
  assert.deepEqual(host.probeCalls[0].range, { t0: 3.2, t1: 6.8 });
  assert.equal(host.probeCalls[0].id, 'range.boundary');

  const noCap = await breakdownCommand(['probe', 'assets/a.mp4', '--shots', '--range', '1:2'], { cwd: root, makeHost: host.makeHost });
  assert.equal(noCap.code, 2);
  assert.match((noCap.stderr ?? []).join('\n'), /--range needs --cap/);

  const backwards = await breakdownCommand(['probe', 'assets/a.mp4', '--cap', 'range.boundary', '--range', '6.8:3.2'], { cwd: root, makeHost: host.makeHost });
  assert.equal(backwards.code, 2);
  assert.match((backwards.stderr ?? []).join('\n'), /starts after it ends/);

  const same = await breakdownCommand(['probe', 'assets/a.mp4', '--cap', 'range.boundary', '--range', '3.2:3.2'], { cwd: root, makeHost: host.makeHost });
  assert.equal(same.code, 2);
  assert.match((same.stderr ?? []).join('\n'), /end after its start/);
});

test('propose writes a proposal and its evidence; confirm and reject move only its status', async (t) => {
  const root = await project(t, { tracks: [{ clips: [{ src: 'assets/a.mp4' }] }], files: ['assets/a.mp4'] });
  const host = cardHostOf([{ ...oneVideo[0], abs: join(root, 'assets/a.mp4') }]);

  const proposed = await breakdownCommand([
    'propose', 'assets/a.mp4', '--from', '3.2', '--to', '6.8', '--claim', 'usable',
    '--because', 'product visible throughout', '--evidence', 'boundary-1', '--json',
  ], { cwd: root, makeHost: host.makeHost });
  assert.equal(proposed.code, 0, (proposed.stderr ?? []).join('\n'));
  const value = JSON.parse(proposed.lines.join('\n'));
  assert.equal(value.command, 'propose');
  assert.match(value.proposal.id, /^prop_[0-9a-z]+$/);
  assert.equal(value.proposal.status, 'proposed');
  assert.equal(value.proposal.claim, 'usable');
  assert.equal(value.proposal.confidence, 'estimated', 'a usable claim is estimated without exact sub-evidence');
  assert.deepEqual(value.proposal.range, { t0: 3.2, t1: 6.8 });
  assert.deepEqual(value.proposal.evidenceIds, ['boundary-1']);
  assert.equal(value.proposal.createdBy, 'llm');
  assert.equal(host.probeCalls.length, 0, 'a proposal is not a probe');

  const id = value.proposal.id;
  const sha = 'a'.repeat(64);
  const book = JSON.parse(await readFile(join(root, '.film', 'proposals.json'), 'utf8'));
  assert.equal(book.schema, 'range-proposal-index/0');
  assert.equal(book.proposals[id].status, 'proposed');
  assert.deepEqual(await readdir(join(root, '.film', 'analysis', sha, 'range.proposal')), [`${id}.v1.json`]);
  const stored = JSON.parse(await readFile(join(root, '.film', 'analysis', sha, 'range.proposal', `${id}.v1.json`), 'utf8'));
  assert.equal(stored.schema, 'evidence/0');
  assert.equal(stored.records[0].cap, 'range.proposal');
  assert.equal(stored.records[0].l.id, id);
  assert.equal(stored.records[0].l.because, 'product visible throughout');

  const confirmed = await breakdownCommand(['confirm', id, '--json'], { cwd: root });
  assert.equal(confirmed.code, 0, (confirmed.stderr ?? []).join('\n'));
  const done = JSON.parse(confirmed.lines.join('\n'));
  assert.equal(done.command, 'confirm');
  assert.equal(done.proposal.status, 'confirmed');
  const after = JSON.parse(await readFile(join(root, '.film', 'proposals.json'), 'utf8'));
  assert.equal(after.proposals[id].status, 'confirmed');
  assert.equal(after.proposals[id].decidedBy, 'human');

  const again = await breakdownCommand(['reject', id, '--json'], { cwd: root });
  assert.equal(again.code, 1);
  assert.equal(JSON.parse(again.lines.join('\n')).error.code, 'invalid-transition');

  const missing = await breakdownCommand(['confirm', 'prop_nope', '--json'], { cwd: root });
  assert.equal(missing.code, 1);
  assert.equal(JSON.parse(missing.lines.join('\n')).error.code, 'not-found');

  const plain = await breakdownCommand(['propose', 'assets/a.mp4'], { cwd: root, makeHost: host.makeHost });
  assert.equal(plain.code, 2);
  assert.match((plain.stderr ?? []).join('\n'), /--from/);
});

test('ranges reads stored evidence, groups by span, and filters by claim and use', async (t) => {
  const root = await project(t, {
    tracks: [{ clips: [{ src: 'assets/a.mp4', time: [3.2, 6.8] }] }],
    files: ['assets/a.mp4'],
  });
  await cards(root, {
    schema: 'cards-index/0',
    version: 1,
    media: { 'assets/a.mp4': { duration: 12.5, state: 'done', size: 10, mtime: 100, sha256: 'a'.repeat(64), note: 'keep' } },
  });
  const records = [
    rangeAt(3.2, 6.8, 'range.boundary', { evidenceId: 'b-1', m: { frames: { t0: 96, t1: 204 } } }),
    rangeAt(3.2, 6.8, 'range.loudness', { evidenceId: 'l-1', confidence: 'estimated', m: { integratedLufs: -18 }, warnings: ['loudness-approximated'] }),
    rangeAt(8, 9, 'range.boundary', { evidenceId: 'b-2', m: { frames: { t0: 240, t1: 270 } } }),
  ];
  const host = cardHostOf([{ ...oneVideo[0], abs: join(root, 'assets/a.mp4') }], { records: () => records });

  const propose = async (from, to, confirm) => {
    const result = await breakdownCommand(['propose', 'assets/a.mp4', '--from', from, '--to', to, '--claim', 'usable', '--because', 'why', '--json'], { cwd: root, makeHost: host.makeHost });
    assert.equal(result.code, 0, (result.stderr ?? []).join('\n'));
    const id = JSON.parse(result.lines.join('\n')).proposal.id;
    if (confirm) {
      const done = await breakdownCommand(['confirm', id, '--json'], { cwd: root });
      assert.equal(done.code, 0, (done.stderr ?? []).join('\n'));
    }
    return id;
  };
  const used = await propose('3.2', '6.8', true);
  await propose('8', '9', false);

  const warm = await breakdownCommand(['ranges', 'assets/a.mp4', '--json'], { cwd: root, makeHost: host.makeHost });
  assert.equal(warm.code, 0, (warm.stderr ?? []).join('\n'));
  const value = JSON.parse(warm.lines.join('\n'));
  assert.equal(value.command, 'ranges');
  assert.deepEqual(value.media, { path: 'assets/a.mp4', sha256: 'a'.repeat(64), duration: 12.5 });
  assert.equal(value.ranges.length, 2);
  assert.deepEqual(value.ranges[0], {
    t0: 3.2,
    t1: 6.8,
    claim: 'usable',
    status: 'confirmed',
    confidence: 'estimated',
    boundary: 'frame',
    evidenceIds: ['b-1', 'l-1'],
    warnings: ['loudness-approximated'],
    used: 1,
    intersections: [{
      clipId: 'a', track: 0, source: [3.2, 6.8], timeline: [0, 3.6],
      speed: 1, visibility: 'unknown', match: 'direct',
    }],
  });
  assert.equal(value.ranges[1].t0, 8);
  assert.equal(value.ranges[1].claim, null, 'a proposed claim is not shown until it is confirmed');
  assert.equal(value.ranges[1].status, null);
  assert.equal(value.ranges[1].used, 0);
  assert.equal(value.proposals.length, 2);
  assert.equal(value.proposals.find((entry) => entry.id === used).status, 'confirmed');
  assert.deepEqual(value.warnings, []);
  assert.equal(host.probeCalls.length, 0, 'ranges reads stored evidence and probes nothing');

  const claimed = JSON.parse((await breakdownCommand(['ranges', 'assets/a.mp4', '--claimed', 'usable', '--json'], { cwd: root, makeHost: host.makeHost })).lines.join('\n'));
  assert.deepEqual(claimed.ranges.map((row) => row.t0), [3.2]);

  const onlyUsed = JSON.parse((await breakdownCommand(['ranges', 'assets/a.mp4', '--used', '--json'], { cwd: root, makeHost: host.makeHost })).lines.join('\n'));
  assert.deepEqual(onlyUsed.ranges.map((row) => row.t0), [3.2]);

  const withProposed = JSON.parse((await breakdownCommand(['ranges', 'assets/a.mp4', '--include-proposed', '--json'], { cwd: root, makeHost: host.makeHost })).lines.join('\n'));
  assert.equal(withProposed.ranges[1].claim, 'usable');

  const limited = JSON.parse((await breakdownCommand(['ranges', 'assets/a.mp4', '--limit', '1', '--json'], { cwd: root, makeHost: host.makeHost })).lines.join('\n'));
  assert.equal(limited.ranges.length, 1);
  assert.match(limited.next.join('\n'), /--limit 2/);

  const human = await breakdownCommand(['ranges', 'assets/a.mp4'], { cwd: root, makeHost: host.makeHost });
  assert.equal(human.code, 0);
  assert.match(human.lines.join('\n'), /3\.200–6\.800 {2}usable {2}estimated {2}frame {2}used 1/);

  const card = JSON.parse(await readFile(join(root, '.film', 'cards.json'), 'utf8')).media['assets/a.mp4'];
  assert.deepEqual(card.ranges, { confirmed: 1, used: 1, proposed: 1, derived: 0 });
  assert.equal(card.note, 'keep', 'the summary leaves fields it does not own alone');
});

test('derive writes a span once, links a confirmed proposal, and collects only what nothing refers to', async (t) => {
  const root = await project(t, {
    tracks: [{ clips: [{ src: 'assets/a.mp4', time: [3.2, 6.8] }] }],
    files: ['assets/a.mp4'],
  });
  const sha = await sha256OfFile(join(root, 'assets/a.mp4'));
  await cards(root, {
    schema: 'cards-index/0',
    version: 1,
    media: { 'assets/a.mp4': { sha256: sha, duration: 12.5, state: 'done', note: 'keep' } },
  });
  const host = cardHostOf([{ ...oneVideo[0], abs: join(root, 'assets/a.mp4'), size: 0 }], { sha: () => sha });
  const jobs = [];
  const deriveRun = async (job) => {
    jobs.push(job);
    await writeFile(job.output, `derived-${jobs.length}`);
  };

  const proposal = await breakdownCommand(
    ['propose', 'assets/a.mp4', '--from', '3.2', '--to', '6.8', '--claim', 'usable', '--because', 'why', '--json'],
    { cwd: root, makeHost: host.makeHost },
  );
  assert.equal(proposal.code, 0, (proposal.stderr ?? []).join('\n'));
  const proposalId = JSON.parse(proposal.lines.join('\n')).proposal.id;
  assert.equal((await breakdownCommand(['confirm', proposalId, '--json'], { cwd: root })).code, 0);

  const bare = await breakdownCommand(
    ['derive', 'assets/a.mp4', '--from', '3.2', '--to', '6.8', '--recipe', 'trim', '--json'],
    { cwd: root, makeHost: host.makeHost, deriveRun },
  );
  assert.equal(bare.code, 2);
  assert.equal(JSON.parse(bare.lines.join('\n')).error.code, 'needs-confirmation');
  assert.equal(jobs.length, 0);

  const noEvidence = await breakdownCommand(
    ['derive', 'assets/a.mp4', '--from', '3.2', '--to', '6.8', '--recipe', 'trim', '--confirm', '--json'],
    { cwd: root, makeHost: host.makeHost, deriveRun },
  );
  assert.equal(noEvidence.code, 2, 'a confirmation without a proposal or --used is not enough');
  assert.equal(JSON.parse(noEvidence.lines.join('\n')).error.code, 'needs-confirmation');
  assert.equal(jobs.length, 0);

  const other = await breakdownCommand(
    ['propose', 'assets/a.mp4', '--from', '3.5', '--to', '6.8', '--claim', 'usable', '--because', 'other', '--json'],
    { cwd: root, makeHost: host.makeHost },
  );
  const otherId = JSON.parse(other.lines.join('\n')).proposal.id;
  assert.equal((await breakdownCommand(['confirm', otherId, '--json'], { cwd: root })).code, 0);
  const mismatched = await breakdownCommand(
    ['derive', 'assets/a.mp4', '--from', '3.2', '--to', '6.8', '--recipe', 'trim', '--confirm', '--proposal', otherId, '--json'],
    { cwd: root, makeHost: host.makeHost, deriveRun },
  );
  assert.equal(mismatched.code, 1);
  assert.equal(JSON.parse(mismatched.lines.join('\n')).error.code, 'proposal-range-mismatch');
  assert.equal(jobs.length, 0);

  const made = await breakdownCommand(
    ['derive', 'assets/a.mp4', '--from', '3.2', '--to', '6.8', '--recipe', 'trim', '--confirm', '--proposal', proposalId, '--json'],
    { cwd: root, makeHost: host.makeHost, deriveRun },
  );
  assert.equal(made.code, 0, made.lines.join('\n'));
  const value = JSON.parse(made.lines.join('\n'));
  assert.equal(value.command, 'derive');
  assert.equal(value.cached, false);
  assert.equal(value.asset.generation, 1);
  assert.deepEqual(value.range, { t0: 3.2, t1: 6.8 });
  assert.equal(value.derived.length, 1);
  assert.equal((await readFile(join(root, value.asset.path), 'utf8')), 'derived-1');

  const book = JSON.parse(await readFile(join(root, '.film', 'proposals.json'), 'utf8'));
  assert.equal(book.proposals[proposalId].status, 'materialized');
  assert.deepEqual(book.proposals[proposalId].derivedIds, [value.asset.id]);

  const card = JSON.parse(await readFile(join(root, '.film', 'cards.json'), 'utf8')).media['assets/a.mp4'];
  assert.equal(card.ranges.derived, 1);
  assert.equal(card.note, 'keep');

  const again = await breakdownCommand(
    ['derive', 'assets/a.mp4', '--from', '3.2', '--to', '6.8', '--recipe', 'trim', '--confirm', '--proposal', proposalId, '--json'],
    { cwd: root, makeHost: host.makeHost, deriveRun },
  );
  assert.equal(again.code, 0);
  assert.equal(JSON.parse(again.lines.join('\n')).cached, true);
  assert.equal(jobs.length, 1, 'the same derivation runs ffmpeg once');

  const used = await breakdownCommand(
    ['derive', 'assets/a.mp4', '--from', '3.2', '--to', '6.8', '--recipe', 'trim', '--confirm', '--used', '--json'],
    { cwd: root, makeHost: host.makeHost, deriveRun },
  );
  assert.equal(used.code, 0, '--used accepts a span the film already plays');
  assert.equal(JSON.parse(used.lines.join('\n')).cached, true);
  assert.equal(jobs.length, 1);

  const listed = JSON.parse((await breakdownCommand(['derive', '--list', '--json'], { cwd: root })).lines.join('\n'));
  assert.deepEqual(listed.derived.map((asset) => asset.id), [value.asset.id]);
  const shown = JSON.parse((await breakdownCommand(['derive', '--show', value.asset.id, '--json'], { cwd: root })).lines.join('\n'));
  assert.equal(shown.asset.path, value.asset.path);

  const gc = JSON.parse((await breakdownCommand(['derive', '--gc', '--dry-run', '--json'], { cwd: root })).lines.join('\n'));
  assert.deepEqual(gc.derived.collect, [], 'the film and the proposal still refer to it');
  assert.deepEqual(gc.derived.keep, [value.asset.id]);

  const kept = await breakdownCommand(['derive', '--rm', value.asset.id, '--json'], { cwd: root });
  assert.equal(kept.code, 1);
  assert.equal(JSON.parse(kept.lines.join('\n')).error.code, 'in-use');

  const ranges = JSON.parse((await breakdownCommand(['ranges', 'assets/a.mp4', '--json'], { cwd: root, makeHost: host.makeHost })).lines.join('\n'));
  assert.deepEqual(ranges.derived.map((asset) => asset.id), [value.asset.id]);
  assert.equal(ranges.proposals.find((entry) => entry.id === proposalId).status, 'materialized');
});
