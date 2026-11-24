#!/usr/bin/env node
// Project-wide card init benchmark for @openfilm/breakdown. It is not part of
// the package API and is never run by `node --test`.
//
//   node packages/breakdown/bench/library.mjs --project <dir> [options]
//
//   --out <dir>       evidence store (default: <project>/.film/analysis)
//   --report-dir <d>  report artifacts (default: <tmp>/openfilm-breakdown/library-<stamp>)
//   --scope <s>       all | index  (index = paths listed in .film/media.json; default all)
//   --include <text>  only scan paths containing this substring
//   --limit <n>       only the first n unique sources (pilot runs)
//   --sr <hz>         audio sample rate (default 8000)
//   --max-frames <n>  frames sampled per color card (default 48)
//   --passes <n>      cold + warm passes (default 2)
//   --clean           delete the store before pass 1
//   --json <path>     report JSON (default: <report-dir>/report.json)
//   --csv <path>      per-source rows (default: <report-dir>/sources.csv)
//
// The init semantics mirror SPEC-013 §9.3: walk the project, key on sha256,
// run only S-level card capabilities, sequential (concurrency 1), and report
// every gap instead of fabricating a card.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { createBreakdown, createBudget, createDirectoryStore } from '../src/index.mjs';
import { createFfmpegProviders, techFromFfprobe } from '../src/providers/ffmpeg.mjs';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const flag = (name) => argv.includes(`--${name}`);

const PROJECT = arg('project');
if (!PROJECT) {
  console.error('usage: node bench/library.mjs --project <dir> [--out <dir>] [--scope all|index]');
  process.exit(2);
}
const ROOT = path.resolve(PROJECT);
const STAMP = new Date().toISOString().replace(/[:.]/g, '-');
const REPORT_DIR = path.resolve(arg('report-dir', path.join(os.tmpdir(), 'openfilm-breakdown', `library-${STAMP}`)));
const OUT = path.resolve(arg('out', path.join(ROOT, '.film', 'analysis')));
const SCOPE = String(arg('scope', 'all'));
const INCLUDE = arg('include', '');
const LIMIT = Number(arg('limit', 0));
const SR = Number(arg('sr', 8000));
const MAX_FRAMES = Number(arg('max-frames', 48));
const PASSES = Number(arg('passes', 2));

const VIDEO_EXT = new Set(['.mp4', '.mkv', '.mov', '.webm', '.avi', '.m4v']);
const AUDIO_EXT = new Set(['.mp3', '.m4a', '.flac', '.wav', '.aac', '.ogg', '.opus']);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp']);
const SKIP_DIRS = new Set(['.film', '.git', 'node_modules', '.pnpm-store', '.cache']);

const now = () => performance.now();
const round = (x, digits = 3) => (Number.isFinite(x) ? Math.round(x * 10 ** digits) / 10 ** digits : x);
const relOf = (abs) => path.relative(ROOT, abs).replace(/\\/g, '/');

/** @param {string} file */
async function sha256File(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * @param {string} dir
 * @returns {Promise<{ media: any[], images: any[], other: any[] }>}
 */
async function walk(dir) {
  /** @type {any[]} */
  const media = [];
  /** @type {any[]} */
  const images = [];
  /** @type {any[]} */
  const other = [];
  async function visit(d) {
    let entries;
    try {
      entries = await fs.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        await visit(full);
        continue;
      }
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          isFile = (await fs.stat(full)).isFile();
        } catch {
          isFile = false;
        }
      }
      if (!isFile) continue;
      const ext = path.extname(entry.name).toLowerCase();
      const stat = await fs.stat(full);
      const item = { abs: full, rel: relOf(full), ext, bytes: stat.size };
      if (VIDEO_EXT.has(ext)) media.push({ ...item, kind: 'video' });
      else if (AUDIO_EXT.has(ext)) media.push({ ...item, kind: 'audio' });
      else if (IMAGE_EXT.has(ext)) images.push(item);
      else other.push(item);
    }
  }
  await visit(dir);
  return { media, images, other };
}

/** @param {any} info */
function durationOf(info) {
  const fmt = Number(info?.format?.duration);
  if (Number.isFinite(fmt) && fmt > 0) return fmt;
  for (const stream of info?.streams ?? []) {
    const d = Number(stream.duration);
    if (Number.isFinite(d) && d > 0) return d;
  }
  return 0;
}

/**
 * @param {any} info
 */
function streamsOf(info) {
  const streams = info?.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  const audio = streams.find((s) => s.codec_type === 'audio');
  return { hasVideo: Boolean(video), hasAudio: Boolean(audio) };
}

/**
 * Instrument provider calls so decode cost is separable from DSP cost.
 * @param {import('../src/providers/types.mjs').Providers} providers
 */
function instrument(providers) {
  /** @type {Record<string, { calls: number, ms: number }>} */
  const stats = {};
  const fresh = () => {
    for (const key of ['frames', 'scenes', 'pcm', 'loudness']) stats[key] = { calls: 0, ms: 0 };
    return stats;
  };
  fresh();
  /** @param {any} target @param {string} method @param {string} key */
  const wrap = (target, method, key) => {
    const original = target?.[method];
    if (typeof original !== 'function') return;
    target[method] = async (...args) => {
      const started = now();
      try {
        return await original.apply(target, args);
      } finally {
        stats[key].calls += 1;
        stats[key].ms += now() - started;
      }
    };
  };
  wrap(providers.audio, 'pcm', 'pcm');
  wrap(providers.audio, 'loudness', 'loudness');
  wrap(providers.frame, 'scenes', 'scenes');
  const frameProvider = providers.frame;
  if (frameProvider) {
    const original = frameProvider.frames;
    frameProvider.frames = (...args) =>
      (async function* () {
        const started = now();
        try {
          yield* original.apply(frameProvider, args);
        } finally {
          stats.frames.calls += 1;
          stats.frames.ms += now() - started;
        }
      })();
  }
  return { stats, fresh };
}

/**
 * @param {any} store
 */
function instrumentStore(store) {
  const stats = { get: 0, getHit: 0, put: 0, getCard: 0, getCardHit: 0, putCard: 0 };
  const fresh = () => {
    for (const key of Object.keys(stats)) stats[key] = 0;
    return stats;
  };
  const wrapped = {
    ...store,
    async get(key) {
      stats.get += 1;
      const value = await store.get(key);
      if (value) stats.getHit += 1;
      return value;
    },
    async put(key, set) {
      stats.put += 1;
      return store.put(key, set);
    },
    async getCard(key) {
      stats.getCard += 1;
      const value = await store.getCard(key);
      if (value) stats.getCardHit += 1;
      return value;
    },
    async putCard(key, card) {
      stats.putCard += 1;
      return store.putCard(key, card);
    },
  };
  return { store: wrapped, stats, fresh };
}

/** Card JSON without the run cost, for the cold/warm identity check. */
function stableCard(card) {
  const { costMs: _cost, ...rest } = card ?? {};
  return JSON.stringify(rest);
}

/** @param {any} card */
function colorSummary(card) {
  if (!card) return null;
  const sig = card.signature ?? {};
  return {
    costMs: card.costMs,
    ran: card.coverage?.ran ?? [],
    skipped: card.coverage?.skipped ?? [],
    reasons: card.coverage?.reasons ?? {},
    warnings: card.warnings ?? [],
    shotCount: sig.shotCount ?? null,
    Lp: sig.Lp ?? null,
    chromaMean: sig.chromaMean ?? null,
    palette: (sig.palette ?? []).slice(0, 6).map((/** @type {any} */ p) => p.hex),
    runs: card.runs?.length ?? 0,
  };
}

/** @param {any} card */
function audioSummary(card) {
  if (!card) return null;
  const sig = card.signature ?? {};
  return {
    costMs: card.costMs,
    ran: card.coverage?.ran ?? [],
    skipped: card.coverage?.skipped ?? [],
    reasons: card.coverage?.reasons ?? {},
    warnings: card.warnings ?? [],
    lufs: sig.lufs ?? null,
    truePeak: sig.truePeak ?? null,
    onsetPerMin: sig.onsetPerMin ?? null,
    tempo: sig.tempo ?? null,
    tempoAmbiguous: sig.tempoAmbiguous ?? null,
    musicRatio: sig.musicRatio ?? null,
    shares: card.shares ?? {},
    runs: card.runs?.length ?? 0,
  };
}

/**
 * @param {number[]} values
 */
function spread(values) {
  const xs = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!xs.length) return null;
  const at = (p) => xs[Math.min(xs.length - 1, Math.floor(xs.length * p))];
  return { n: xs.length, min: round(xs[0]), p50: round(at(0.5)), p90: round(at(0.9)), max: round(xs.at(-1)), mean: round(xs.reduce((s, v) => s + v, 0) / xs.length) };
}

/**
 * @param {Record<string, { calls: number, ms: number }>} stats
 */
function providerReport(stats) {
  return Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, { calls: v.calls, ms: round(v.ms) }]));
}

async function main() {
  await fs.mkdir(REPORT_DIR, { recursive: true });
  const report = {
    tool: 'breakdown-library-bench',
    date: new Date().toISOString(),
    env: {
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      cpus: os.cpus().length,
      sr: SR,
      maxFrames: MAX_FRAMES,
      concurrency: 1,
    },
    project: { root: ROOT, store: OUT, scope: SCOPE, include: INCLUDE || null, limit: LIMIT || null },
    scan: {},
    sources: {},
    pass1: {},
    pass2: {},
    tiers: {},
    cost: {},
    provider: {},
    coverage: {},
    store: {},
    memory: {},
    slowest: [],
    failures: [],
    rows: [],
  };

  const scanStart = now();
  const walkResult = await walk(ROOT);
  report.scan = {
    ms: round(now() - scanStart),
    media: walkResult.media.length,
    video: walkResult.media.filter((m) => m.kind === 'video').length,
    audio: walkResult.media.filter((m) => m.kind === 'audio').length,
    images: walkResult.images.length,
    other: walkResult.other.length,
    bytes: walkResult.media.reduce((s, m) => s + m.bytes, 0),
    byExt: countBy(walkResult.media, (m) => m.ext),
  };

  // The host's own media index, if present. Entries are paths relative to root.
  /** @type {Map<string, any>} */
  const indexKinds = new Map();
  let indexEntries = [];
  try {
    const mediaJson = JSON.parse(await fs.readFile(path.join(ROOT, '.film', 'media.json'), 'utf8'));
    indexEntries = Object.keys(mediaJson.files ?? {});
    for (const [rel, meta] of Object.entries(mediaJson.files ?? {})) indexKinds.set(rel.replace(/\\/g, '/'), meta);
    for (const rel of indexEntries) {
      try {
        await fs.access(path.join(ROOT, rel));
      } catch {
        report.scan.indexMissing = [...(report.scan.indexMissing ?? []), rel];
      }
    }
    report.scan.indexEntries = indexEntries.length;
  } catch {
    report.scan.indexEntries = null;
  }

  let candidates = walkResult.media;
  if (SCOPE === 'index') candidates = candidates.filter((m) => indexKinds.has(m.rel));
  if (INCLUDE) candidates = candidates.filter((m) => m.rel.includes(INCLUDE));
  candidates.sort((a, b) => Number(Boolean(indexKinds.get(b.rel))) - Number(Boolean(indexKinds.get(a.rel))) || a.rel.localeCompare(b.rel));
  if (LIMIT > 0) candidates = candidates.slice(0, LIMIT);

  if (flag('clean')) await fs.rm(OUT, { recursive: true, force: true });
  else {
    try {
      const existing = await fs.readdir(OUT);
      report.scan.storePreexisting = existing.length;
    } catch {
      report.scan.storePreexisting = 0;
    }
  }
  await fs.mkdir(OUT, { recursive: true });

  const providers = createFfmpegProviders({ width: 96, height: 54, fps: 1 });
  const baseProbe = providers.probe;
  const probeCache = new Map();
  const cachedProbe = {
    full: (source) => baseProbe.full(source),
    probe: async (source) => probeCache.get(source.sha256) ?? baseProbe.probe(source),
  };
  providers.probe = cachedProbe;
  if (providers.audio) providers.audio.probe = cachedProbe.probe;
  const providerTimer = instrument(providers);

  const directoryStore = createDirectoryStore({ dir: OUT });
  const storeTimer = instrumentStore(directoryStore);
  const breakdown = createBreakdown({
    providers,
    store: storeTimer.store,
    budget: createBudget({ level: 'L' }),
  });

  // Hash and probe once; both passes reuse the same SourceRef.
  const hashStart = now();
  const seen = new Map();
  const duplicates = [];
  const sources = [];
  for (const file of candidates) {
    let sha;
    try {
      sha = await sha256File(file.abs);
    } catch (error) {
      report.failures.push({ path: file.rel, stage: 'hash', error: messageOf(error) });
      continue;
    }
    if (seen.has(sha)) {
      duplicates.push({ path: file.rel, sameAs: seen.get(sha) });
      continue;
    }
    seen.set(sha, file.rel);
    sources.push({ ...file, sha, inIndex: indexKinds.has(file.rel) });
  }
  const hashMs = now() - hashStart;

  const probeStart = now();
  /** @type {any[]} */
  const usable = [];
  for (const file of sources) {
    const source = {
      schema: 'source-ref/0',
      id: file.rel,
      uri: file.abs.replace(/\\/g, '/'),
      sha256: file.sha,
      bytes: file.bytes,
      duration: 0,
      tech: {},
    };
    try {
      const info = await baseProbe.full(source);
      const tech = techFromFfprobe(info);
      source.duration = durationOf(info);
      source.tech = tech;
      const { hasVideo, hasAudio } = streamsOf(info);
      probeCache.set(file.sha, Promise.resolve(tech));
      const kinds = [];
      if (file.kind === 'video' && hasVideo) {
        kinds.push('color');
        if (hasAudio) kinds.push('audio');
      } else if (file.kind === 'audio' && hasAudio) {
        kinds.push('audio');
      }
      usable.push({ ...file, source, kinds, hasVideo, hasAudio, tech });
      if (!kinds.length) report.failures.push({ path: file.rel, stage: 'streams', error: 'no usable audio/video stream' });
    } catch (error) {
      report.failures.push({ path: file.rel, stage: 'probe', error: messageOf(error) });
    }
  }
  const probeMs = now() - probeStart;

  const totalSeconds = usable.reduce((s, f) => s + (Number.isFinite(f.source.duration) ? f.source.duration : 0), 0);
  report.sources = {
    candidates: candidates.length,
    unique: sources.length,
    usable: usable.length,
    duplicates: duplicates.length,
    duplicatePaths: duplicates.slice(0, 20),
    byKind: { video: usable.filter((s) => s.kind === 'video').length, audio: usable.filter((s) => s.kind === 'audio').length },
    indexed: usable.filter((s) => s.inIndex).length,
    uniqueBytes: usable.reduce((s, f) => s + f.bytes, 0),
    totalSeconds: round(totalSeconds),
    videoSeconds: round(usable.filter((s) => s.kinds.includes('color')).reduce((s, f) => s + f.source.duration, 0)),
    audioSeconds: round(usable.filter((s) => s.kinds.includes('audio')).reduce((s, f) => s + f.source.duration, 0)),
    zeroDuration: usable.filter((s) => !(s.source.duration > 0)).map((s) => s.rel),
    hashMs: round(hashMs),
    probeMs: round(probeMs),
  };

  const pass1 = await runPass('cold', usable, breakdown, providerTimer, storeTimer);
  report.pass1 = pass1.meta;
  report.rows = pass1.rows;
  report.provider = providerReport(providerTimer.stats);

  if (PASSES > 1) {
    const pass2 = await runPass('warm', usable, breakdown, providerTimer, storeTimer);
    const first = new Map(pass1.rows.map((r) => [`${r.sha}:${r.kind}`, r]));
    let identical = 0;
    /** @type {any[]} */
    const mismatched = [];
    for (const row of pass2.rows) {
      const before = first.get(`${row.sha}:${row.kind}`);
      if (before && before.cardHash && before.cardHash === row.cardHash) identical += 1;
      else mismatched.push({ path: row.path, kind: row.kind, error: row.error ?? null });
    }
    report.pass2 = {
      ...pass2.meta,
      identicalCards: identical,
      mismatched: mismatched.slice(0, 20),
      mismatchCount: mismatched.length,
    };
  }

  report.tiers = Object.fromEntries(
    ['index', 'extra'].map((tier) => {
      const rows = pass1.rows.filter((r) => r.tier === tier);
      return [tier, {
        sources: new Set(rows.map((r) => r.sha)).size,
        cards: rows.length,
        wallMs: round(rows.reduce((s, r) => s + r.wallMs, 0)),
        mediaSeconds: round(new Set(rows.map((r) => r.sha)).size ? [...new Map(rows.map((r) => [r.sha, r.duration])).values()].reduce((s, d) => s + d, 0) : 0),
        cardCostMs: round(rows.reduce((s, r) => s + (r.card?.costMs ?? 0), 0)),
      }];
    }),
  );

  const colorRows = pass1.rows.filter((r) => r.kind === 'color');
  const audioRows = pass1.rows.filter((r) => r.kind === 'audio');
  const colorWall = colorRows.reduce((s, r) => s + r.wallMs, 0);
  const audioWall = audioRows.reduce((s, r) => s + r.wallMs, 0);
  const colorSeconds = new Set(colorRows.map((r) => r.sha)).size
    ? [...new Map(colorRows.map((r) => [r.sha, r.duration])).values()].reduce((s, d) => s + d, 0)
    : 0;
  const audioSeconds = new Set(audioRows.map((r) => r.sha)).size
    ? [...new Map(audioRows.map((r) => [r.sha, r.duration])).values()].reduce((s, d) => s + d, 0)
    : 0;
  report.cost = {
    colorMs: round(colorWall),
    audioMs: round(audioWall),
    colorSeconds: round(colorSeconds),
    audioSeconds: round(audioSeconds),
    colorSPerMediaMin: round(colorSeconds ? (colorWall / 1000) * 60 / colorSeconds : null),
    audioSPerMediaMin: round(audioSeconds ? (audioWall / 1000) * 60 / audioSeconds : null),
    allSPerMediaMin: round(totalSeconds ? (pass1.meta.wallMs / 1000) * 60 / totalSeconds : null),
    hashProbeMs: round(hashMs + probeMs),
    initMs: round(hashMs + probeMs + pass1.meta.wallMs),
  };

  report.coverage = summarizeCoverage(colorRows, audioRows);
  report.store = await storeReport(OUT);
  report.memory = { rssMb: round(process.memoryUsage().rss / 1024 / 1024, 1) };
  report.slowest = [...pass1.rows]
    .sort((a, b) => b.wallMs - a.wallMs)
    .slice(0, 10)
    .map((r) => ({ path: r.path, kind: r.kind, duration: r.duration, wallMs: r.wallMs, cardMs: r.card?.costMs ?? null }));
  report.failures = report.failures.concat(pass1.rows.filter((r) => r.error).map((r) => ({ path: r.path, stage: `${r.kind}:run`, error: r.error })));

  const jsonPath = path.resolve(arg('json', path.join(REPORT_DIR, 'report.json')));
  const csvPath = path.resolve(arg('csv', path.join(REPORT_DIR, 'sources.csv')));
  await fs.writeFile(jsonPath, JSON.stringify(report, null, 2));
  await fs.writeFile(csvPath, toCsv(pass1.rows));
  report.paths = { json: jsonPath, csv: csvPath };
  print(report);
}

/**
 * One pass over every source and kind.
 * @param {string} label
 * @param {any[]} usable
 * @param {ReturnType<typeof createBreakdown>} breakdown
 * @param {{ fresh: () => Record<string, { calls: number, ms: number }> }} providerTimer
 * @param {{ fresh: () => Record<string, number> }} storeTimer
 */
async function runPass(label, usable, breakdown, providerTimer, storeTimer) {
  providerTimer.fresh();
  storeTimer.fresh();
  const started = now();
  /** @type {any[]} */
  const rows = [];
  let index = 0;
  for (const file of usable) {
    index += 1;
    for (const kind of file.kinds) {
      const params = kind === 'color' ? { maxFrames: MAX_FRAMES } : { sr: SR };
      const row = {
        path: file.rel,
        sha: file.sha,
        sha12: file.sha.slice(0, 12),
        tier: file.inIndex ? 'index' : 'extra',
        fileKind: file.kind,
        kind,
        duration: round(file.source.duration),
        bytes: file.bytes,
        tech: file.tech,
        wallMs: 0,
        error: null,
        card: null,
        cardHash: null,
      };
      const callStart = now();
      try {
        const result = await breakdown.materialize(file.source, { kind, params });
        const card = result.cards[0] ?? null;
        row.wallMs = round(now() - callStart);
        row.card = kind === 'color' ? colorSummary(card) : audioSummary(card);
        row.cardHash = card ? createHash('sha1').update(stableCard(card)).digest('hex') : null;
        row.skipped = result.skipped;
        row.cardBytes = card ? Buffer.byteLength(JSON.stringify(card)) : 0;
      } catch (error) {
        row.wallMs = round(now() - callStart);
        row.error = messageOf(error);
      }
      rows.push(row);
    }
    console.error(
      `[${label} ${String(index).padStart(String(usable.length).length)}/${usable.length}] ${file.rel} ` +
        `${round(file.source.duration, 1)}s ${file.kinds.join('+')} ${round(rows.at(-1)?.wallMs ?? 0)}ms`,
    );
  }
  const wallMs = round(now() - started);
  return {
    rows,
    meta: {
      wallMs,
      cards: rows.length,
      cardCostMs: round(rows.reduce((s, r) => s + (r.card?.costMs ?? 0), 0)),
      cardBytes: rows.reduce((s, r) => s + (r.cardBytes ?? 0), 0),
      failures: rows.filter((r) => r.error).length,
      provider: providerReport(providerTimer.stats),
      store: { ...storeTimer.stats },
    },
  };
}

/** @param {any[]} colorRows @param {any[]} audioRows */
function summarizeCoverage(colorRows, audioRows) {
  /** @param {any[]} rows */
  const skippedReasons = (rows) => {
    const counts = {};
    for (const row of rows) {
      for (const [cap, reason] of Object.entries(row.card?.reasons ?? {})) {
        const key = `${cap}:${reason}`;
        counts[key] = (counts[key] ?? 0) + 1;
      }
    }
    return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]));
  };
  /** @param {any[]} rows */
  const warningCounts = (rows) => {
    const counts = {};
    for (const row of rows) for (const w of row.card?.warnings ?? []) counts[w] = (counts[w] ?? 0) + 1;
    return counts;
  };
  const colorOk = colorRows.filter((r) => r.card && r.card.ran.includes('stats'));
  const audioOk = audioRows.filter((r) => r.card && r.card.ran.includes('loudness'));
  return {
    color: {
      rows: colorRows.length,
      withStats: colorOk.length,
      withPalette: colorRows.filter((r) => r.card?.palette?.length).length,
      withShots: colorRows.filter((r) => r.card?.shotCount != null).length,
      empty: colorRows.filter((r) => !r.card?.ran?.length).length,
      skippedReasons: skippedReasons(colorRows),
      warnings: warningCounts(colorRows),
      shotCount: spread(colorRows.map((r) => r.card?.shotCount).filter((v) => v != null)),
      chromaMean: spread(colorRows.map((r) => r.card?.chromaMean).filter((v) => v != null)),
      paletteSize: spread(colorRows.map((r) => r.card?.palette?.length).filter((v) => v != null)),
    },
    audio: {
      rows: audioRows.length,
      withLoudness: audioOk.length,
      withTempo: audioRows.filter((r) => r.card?.tempo != null && r.card.tempo > 0).length,
      tempoAmbiguous: audioRows.filter((r) => r.card?.tempoAmbiguous === true).length,
      withMusic: audioRows.filter((r) => r.card?.musicRatio != null).length,
      empty: audioRows.filter((r) => !r.card?.ran?.length).length,
      skippedReasons: skippedReasons(audioRows),
      warnings: warningCounts(audioRows),
      lufs: spread(audioRows.map((r) => r.card?.lufs).filter((v) => v != null && v > -119)),
      truePeak: spread(audioRows.map((r) => r.card?.truePeak).filter((v) => v != null && v > -119)),
      tempo: spread(audioRows.map((r) => r.card?.tempo).filter((v) => v != null && v > 0)),
      musicRatio: spread(audioRows.map((r) => r.card?.musicRatio).filter((v) => v != null)),
      onsetPerMin: spread(audioRows.map((r) => r.card?.onsetPerMin).filter((v) => v != null)),
    },
  };
}

/** @param {string} dir */
async function storeReport(dir) {
  /** @type {{ path: string, bytes: number }[]} */
  const files = [];
  async function visit(d) {
    let entries;
    try {
      entries = await fs.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) await visit(full);
      else {
        const stat = await fs.stat(full);
        files.push({ path: path.relative(dir, full).replace(/\\/g, '/'), bytes: stat.size });
      }
    }
  }
  await visit(dir);
  return {
    dir,
    files: files.length,
    bytes: files.reduce((s, f) => s + f.bytes, 0),
    evidence: files.filter((f) => !f.path.startsWith('cards/')).length,
    cards: files.filter((f) => f.path.startsWith('cards/')).length,
  };
}

/** @param {any[]} rows */
function toCsv(rows) {
  const head = [
    'path', 'sha12', 'tier', 'fileKind', 'kind', 'duration', 'bytes', 'wallMs',
    'costMs', 'ran', 'skippedCaps', 'skippedReasons', 'warnings',
    'Lp', 'chromaMean', 'shotCount', 'lufs', 'truePeak', 'tempo', 'tempoAmbiguous',
    'musicRatio', 'onsetPerMin', 'error',
  ];
  const esc = (v) => {
    if (v == null) return '';
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [head.join(',')];
  for (const r of rows) {
    const c = r.card ?? {};
    lines.push([
      r.path, r.sha12, r.tier, r.fileKind, r.kind, r.duration, r.bytes, r.wallMs,
      c.costMs, c.ran, c.skipped, c.reasons, c.warnings,
      c.Lp, c.chromaMean, c.shotCount, c.lufs, c.truePeak, c.tempo, c.tempoAmbiguous,
      c.musicRatio, c.onsetPerMin, r.error,
    ].map(esc).join(','));
  }
  return `${lines.join('\n')}\n`;
}

/** @param {any[]} items @param {(item: any) => string} key */
function countBy(items, key) {
  const out = {};
  for (const item of items) out[key(item)] = (out[key(item)] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]));
}

/** @param {unknown} error */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/** @param {any} r */
function print(r) {
  const line = (s = '') => console.log(s);
  line(`# breakdown library init: ${r.project.root}`);
  line(`store ${r.project.store}`);
  line(`scan ${r.scan.media} media (${r.scan.video} video, ${r.scan.audio} audio), ${r.scan.images} images, ${r.scan.ms} ms`);
  if (r.scan.indexEntries != null) line(`host index: ${r.scan.indexEntries} entries, missing ${(r.scan.indexMissing ?? []).length}`);
  line(`unique ${r.sources.usable}/${r.sources.unique} sources (${r.sources.duplicates} duplicates), ${r.sources.totalSeconds}s media`);
  line();
  line(`cold  ${r.pass1.wallMs} ms  ${r.pass1.cards} cards  card cost ${r.pass1.cardCostMs} ms  failures ${r.pass1.failures}`);
  line(`hash ${r.sources.hashMs} ms  probe ${r.sources.probeMs} ms  init ${r.cost.initMs} ms`);
  if (r.pass2.wallMs != null) {
    line(`warm  ${r.pass2.wallMs} ms  identical ${r.pass2.identicalCards}/${r.pass2.cards}  mismatches ${r.pass2.mismatchCount}  store ${JSON.stringify(r.pass2.store)}`);
  }
  line(`cost  color ${r.cost.colorSPerMediaMin} s/min (${r.cost.colorSeconds}s)  audio ${r.cost.audioSPerMediaMin} s/min (${r.cost.audioSeconds}s)  all ${r.cost.allSPerMediaMin} s/min`);
  line();
  for (const [tier, t] of Object.entries(r.tiers)) {
    line(`tier ${tier}: ${t.sources} sources, ${t.cards} cards, ${t.wallMs} ms, media ${t.mediaSeconds}s`);
  }
  line();
  for (const kind of ['color', 'audio']) {
    const c = r.coverage[kind];
    const parts = Object.entries(c).filter(([, v]) => typeof v === 'number').map(([k, v]) => `${k}=${v}`);
    line(`${kind}: ${parts.join(' ')}`);
    if (c.lufs) line(`  lufs ${JSON.stringify(c.lufs)}`);
    if (c.tempo) line(`  tempo ${JSON.stringify(c.tempo)}`);
    if (c.shotCount) line(`  shots ${JSON.stringify(c.shotCount)}`);
    if (Object.keys(c.skippedReasons ?? {}).length) line(`  skips ${JSON.stringify(c.skippedReasons)}`);
    if (Object.keys(c.warnings ?? {}).length) line(`  warnings ${JSON.stringify(c.warnings)}`);
  }
  line();
  line(`provider ${JSON.stringify(r.provider)}`);
  line(`store ${r.store.files} files, ${r.store.bytes} bytes (${r.store.evidence} evidence, ${r.store.cards} cards)`);
  line(`memory rss ${r.memory.rssMb} MB`);
  if (r.failures.length) {
    line();
    line(`failures ${r.failures.length}`);
    for (const f of r.failures.slice(0, 20)) line(`- ${f.stage} ${f.path}: ${f.error}`);
  }
  line();
  line('slowest');
  for (const s of r.slowest) line(`- ${s.path} ${s.duration}s ${s.kind} ${s.wallMs}ms`);
  line();
  line(`report ${r.paths.json}`);
  line(`csv ${r.paths.csv}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
