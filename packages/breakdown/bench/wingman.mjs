#!/usr/bin/env node
// Real-clip benchmark for @openfilm/breakdown. It is not part of the package
// API and is never run by `node --test`.
//
//   node packages/breakdown/bench/wingman.mjs --video <path> [options]
//
//   --out <dir>      store/output dir (default: <tmp>/openfilm-breakdown/wingman)
//   --sr <hz>        audio sample rate requested from the provider (default 8000)
//   --fps <fps>      frame sampling rate (default 1)
//   --width/--height frame size (default 96x54)
//   --max-frames <n> frames per color fit (default 110)
//   --only <kinds>   color,audio (default both)
//   --json <path>    also write the raw report as JSON
//
// Every number printed here comes from the clip itself; the `expect` block is
// ground truth gathered from film.html and the earlier Python research, not
// from this package.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { Registry } from '../src/registry.mjs';
import { createBudget } from '../src/budget.mjs';
import { createFfmpegProviders } from '../src/providers/ffmpeg.mjs';
import { createDirectoryStore } from '../src/store/directory.mjs';
import { referenceEvaluator } from '../src/evaluator/reference.mjs';
import { materialize, runCapabilities } from '../src/materialize.mjs';
import { executeCaps } from '../src/execute.mjs';
import { collectFrames } from '../src/frames.mjs';
import { colorCapabilities } from '../src/caps/color/index.mjs';
import { videoCapabilities } from '../src/caps/video/index.mjs';
import { audioCapabilities } from '../src/caps/audio/index.mjs';
import { buildAnchor, fitTree, evaluateFrames } from '../src/caps/color/common.mjs';
import { crossTransfer } from '../src/caps/color/evaluate.mjs';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const flag = (name) => argv.includes(`--${name}`);

const VIDEO = arg('video');
if (!VIDEO) {
  console.error('usage: node bench/wingman.mjs --video <path> [--out <dir>]');
  process.exit(2);
}
const OUT = arg('out', path.join(os.tmpdir(), 'openfilm-breakdown', 'wingman'));
const SR = Number(arg('sr', 8000));
const FPS = Number(arg('fps', 1));
const WIDTH = Number(arg('width', 96));
const HEIGHT = Number(arg('height', 54));
const MAX_FRAMES = Number(arg('max-frames', 110));
const ONLY = new Set(String(arg('only', 'color,audio')).split(',').map((s) => s.trim()));

const now = () => performance.now();
const round = (x, digits = 3) => (Number.isFinite(x) ? Math.round(x * 10 ** digits) / 10 ** digits : x);

// Edit boundaries from film.html (`at=` attributes), excluding 0 and the end.
const EXPECTED_CUTS = [3.25, 7.75, 14.25, 19.25, 25.25, 27.65, 31.585, 36.585, 41.585, 47.141, 54.141, 60.141, 66.141, 71.201, 76.201, 79.277, 82.277, 86.433, 96.433, 101.433];

/** @param {string} file */
async function sha256File(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * Time every provider call so decode cost can be separated from DSP cost.
 * @param {import('../src/providers/types.mjs').Providers} providers
 */
function instrument(providers) {
  /** @type {Record<string, { calls: number, ms: number }>} */
  const stats = {
    probe: { calls: 0, ms: 0 },
    frames: { calls: 0, ms: 0 },
    scenes: { calls: 0, ms: 0 },
    pcm: { calls: 0, ms: 0 },
    loudness: { calls: 0, ms: 0 },
  };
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
  wrap(providers.probe, 'probe', 'probe');
  wrap(providers.frame, 'scenes', 'scenes');
  wrap(providers.audio, 'pcm', 'pcm');
  wrap(providers.audio, 'loudness', 'loudness');
  // `frames` is an async generator: keep it lazy and time the whole stream.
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
  return stats;
}

/**
 * Register every capability with a timer around `run`, preserving the
 * descriptor so materialize and the registry keep working unchanged.
 * @param {Registry} registry
 * @param {import('../src/registry.mjs').Capability[]} caps
 */
function registerTimed(registry, caps) {
  /** @type {Map<string, { ms: number, calls: number }>} */
  const times = new Map();
  for (const cap of caps) {
    const descriptor = {
      ...cap,
      run: async (ctx) => {
        const started = now();
        try {
          return await cap.run(ctx);
        } finally {
          const hit = times.get(cap.id) ?? { ms: 0, calls: 0 };
          times.set(cap.id, { ms: hit.ms + now() - started, calls: hit.calls + 1 });
        }
      },
    };
    registry.register(descriptor);
  }
  return times;
}

/** @param {number[]} detected @param {number[]} expected @param {number} tolerance */
function cutScore(detected, expected, tolerance = 0.35) {
  const used = new Set();
  const matches = [];
  for (const t of detected) {
    let best = -1;
    let bestD = Infinity;
    expected.forEach((e, i) => {
      if (used.has(i)) return;
      const d = Math.abs(e - t);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    if (best >= 0 && bestD <= tolerance) {
      used.add(best);
      matches.push({ detected: t, expected: expected[best], delta: round(t - expected[best]) });
    }
  }
  const precision = detected.length ? matches.length / detected.length : 0;
  const recall = expected.length ? used.size / expected.length : 0;
  return {
    tolerance,
    detected: detected.length,
    expected: expected.length,
    matched: matches.length,
    precision: round(precision),
    recall: round(recall),
    f1: round(precision + recall ? (2 * precision * recall) / (precision + recall) : 0),
    meanAbsDelta: matches.length
      ? round(matches.reduce((s, m) => s + Math.abs(m.delta), 0) / matches.length)
      : null,
    missed: expected.filter((_, i) => !used.has(i)),
    extras: detected.filter((t) => !matches.some((m) => m.detected === t)),
  };
}

const source = {
  schema: 'source-ref/0',
  id: 'project_wingman',
  uri: VIDEO.replace(/\\/g, '/'),
  sha256: '',
  duration: 0,
  tech: {},
};

const report = {
  tool: 'breakdown-wingman-bench',
  date: new Date().toISOString(),
  env: {
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    cpus: os.cpus().length,
    sr: SR,
    fps: FPS,
    frameSize: `${WIDTH}x${HEIGHT}`,
    maxFrames: MAX_FRAMES,
  },
  source: { file: path.basename(VIDEO), bytes: 0, sha256: '', duration: null, tech: null },
  cards: {},
  probes: {},
  store: {},
  cost: { provider: {}, caps: {} },
  expect: {},
  checks: [],
};

async function main() {
  await fs.mkdir(OUT, { recursive: true });
  const providers = createFfmpegProviders({ width: WIDTH, height: HEIGHT, fps: FPS });
  const providerStats = instrument(providers);
  const mediaProbe = providers.probe;

  const [sha, stat, info] = await Promise.all([
    sha256File(VIDEO),
    fs.stat(VIDEO),
    mediaProbe.full(source),
  ]);
  source.sha256 = sha;
  source.duration = Number(info.format.duration);
  const tech = (await mediaProbe.probe(source)) ?? {};
  source.tech = tech;
  report.source.bytes = stat.size;
  report.source.sha256 = sha;
  report.source.duration = round(source.duration);
  report.source.tech = tech;

  const analysisDir = path.join(OUT, 'analysis');
  if (!flag('keep')) await fs.rm(analysisDir, { recursive: true, force: true });
  const store = createDirectoryStore({ dir: analysisDir });
  const registry = new Registry();
  const times = registerTimed(registry, [...colorCapabilities, ...videoCapabilities, ...audioCapabilities]);
  /** @type {import('../src/materialize.mjs').Engine} */
  const engine = {
    registry,
    providers,
    evaluator: referenceEvaluator,
    store,
    budget: createBudget(),
  };
  const api = {
    /** @param {any} sources @param {any} opts */
    materialize: (sources, opts) => materialize(engine, sources, opts),
    /** @param {string} id @param {{ params?: Record<string, unknown> }} opts */
    async run(id, opts) {
      const audio = /^(probeAudio|loudness|silence|stereo|hpss|onset|tempo|music_activity|vad|overlap|energy_curve)$/.test(id);
      const { results } = await runCapabilities(engine, [id], source, {
        params: opts.params,
        target: audio ? /** @type {const} */ ({ type: 'file' }) : /** @type {const} */ ({ type: 'clip' }),
      });
      return results.find((r) => r.cap.id === id)?.records ?? [];
    },
  };

  if (ONLY.has('color')) {
    report.cards.color = await cardPass(api, store, 'color', { maxFrames: MAX_FRAMES });
    report.probes.color = await colorProbes(providers, source, api);
  }
  if (ONLY.has('audio')) {
    report.cards.audio = await cardPass(api, store, 'audio', { sr: SR });
    report.probes.audio = await audioProbes(engine, source, { sr: SR });
  }

  report.cost.provider = Object.fromEntries(
    Object.entries(providerStats).map(([k, v]) => [k, { calls: v.calls, ms: round(v.ms) }]),
  );
  report.cost.caps = Object.fromEntries(
    [...times.entries()].map(([id, v]) => [id, { calls: v.calls, ms: round(v.ms) }]),
  );

  const files = await listFiles(analysisDir);
  report.store = {
    dir: analysisDir,
    files,
    bytes: files.reduce((s, f) => s + f.bytes, 0),
  };
  report.memory = { rssMb: round(process.memoryUsage().rss / 1024 / 1024, 1) };

  compare(report);
  const jsonPath = arg('json');
  if (jsonPath) await fs.writeFile(jsonPath, JSON.stringify(report, null, 2));
  print(report);
}

/**
 * Run the product card path twice: cold, then warm (cache only).
 * @param {{ materialize: Function }} api
 * @param {any} store
 * @param {'color' | 'audio'} kind
 * @param {Record<string, unknown>} params
 */
async function cardPass(api, store, kind, params) {
  const coldStart = now();
  const cold = await api.materialize(source, { kind, params });
  const coldMs = now() - coldStart;
  const warmStart = now();
  const warm = await api.materialize(source, { kind, params });
  const warmMs = now() - warmStart;
  const sets = await store.list({ source: source.sha256 });
  /** @type {Record<string, any>} */
  const records = {};
  for (const set of sets) {
    for (const record of set.records) {
      if (record.confidence === 'unsupported') continue;
      records[record.cap] ??= record.m;
    }
  }
  const stripCost = (/** @type {any} */ card) => {
    const { costMs: _ignored, ...rest } = card ?? {};
    return JSON.stringify(rest);
  };
  return {
    costMs: round(coldMs),
    cachedCostMs: round(warmMs),
    coverage: cold.cards[0]?.coverage ?? null,
    skipped: cold.skipped,
    warnings: cold.cards[0]?.warnings ?? [],
    signature: cold.cards[0]?.signature ?? null,
    labels: cold.cards[0]?.labels ?? null,
    shares: cold.cards[0]?.shares ?? null,
    runs: cold.cards[0]?.runs ?? null,
    records,
    cardIdenticalOnRerun: stripCost(cold.cards[0]) === stripCost(warm.cards[0]),
    evidenceSets: sets.length,
    versions: sets.map((s) => ({ caps: [...new Set(s.records.map((r) => r.cap))], version: s.version })),
  };
}

/**
 * @param {import('../src/providers/types.mjs').Providers} providers
 * @param {any} source
 * @param {{ run: Function }} api
 */
async function colorProbes(providers, src, api) {
  const headEnd = src.duration * 0.4;
  const frameOpts = { width: WIDTH, height: HEIGHT, fps: FPS };
  const headStart = now();
  const head = await collectFrames(providers.frame, src, { ...frameOpts, end: headEnd, max: MAX_FRAMES });
  const headMs = now() - headStart;
  const tailStart = now();
  const tail = await collectFrames(providers.frame, src, {
    ...frameOpts,
    start: headEnd,
    max: Math.max(8, Math.round(MAX_FRAMES * 0.6)),
  });
  const tailMs = now() - tailStart;

  const anchor = buildAnchor(head);
  const fitStart = now();
  const tree = fitTree(head, {
    id: `${src.id}/head`,
    source: { type: 'single-clip', sha256: src.sha256, duration: headEnd, frames: head.length },
    anchor,
  });
  const fitMs = now() - fitStart;
  const evalStart = now();
  const headEval = evaluateFrames(head, tree, referenceEvaluator);
  const headEvalMs = now() - evalStart;
  const transferStart = now();
  const transfer = crossTransfer(tail, tree, referenceEvaluator);
  const transferMs = now() - transferStart;

  // The public capability path: sampling, fitting and record validation.
  const capStart = now();
  const [record] = await api.run('fitTree', { params: { maxFrames: MAX_FRAMES } });
  const capMs = now() - capStart;

  // Threshold sensitivity for the scene detector on this mix (hard cuts vs fades).
  const sweep = [];
  for (const threshold of [0.2, 0.15]) {
    const started = now();
    const times = await providers.frame.scenes(src, { threshold });
    sweep.push({
      threshold,
      ms: round(now() - started),
      count: times.length - 1,
      ...cutScore(times.filter((t) => t > 0), EXPECTED_CUTS),
    });
  }

  return {
    frames: { head: head.length, tail: tail.length, headMs: round(headMs), tailMs: round(tailMs) },
    fit: {
      id: tree.id,
      meanDE: headEval.mean,
      p50: headEval.p50,
      p90: headEval.p90,
      p99: headEval.p99,
      maxDE: headEval.max,
      over5: headEval.over5,
      over10: headEval.over10,
      frames: head.length,
      fitMs: round(fitMs),
      evaluateMs: round(headEvalMs),
      anchor: tree.anchor.params,
      ops: tree.ops?.length ?? 0,
    },
    transfer: {
      meanDE: transfer.mean,
      p50: transfer.p50,
      p90: transfer.p90,
      p99: transfer.p99,
      over5: transfer.over5,
      frames: tail.length,
      ms: round(transferMs),
    },
    capability: {
      confidence: record?.confidence,
      m: record?.m ?? null,
      warnings: record?.warnings ?? [],
      ms: round(capMs),
      ops: record?.md?.tree?.ops?.length ?? null,
    },
    shotSweep: sweep,
  };
}

/**
 * One shared-state pass over every audio capability, so PCM is decoded once.
 * @param {any} engine
 * @param {any} src
 * @param {{ sr: number }} opts
 */
async function audioProbes(engine, src, { sr }) {
  const ids = audioCapabilities.map((c) => c.id);
  const started = now();
  const { results } = await executeCaps({
    registry: engine.registry,
    ids,
    source: src,
    target: { type: 'file' },
    paramsFor: () => ({ sr }),
    providers: engine.providers,
    evaluator: engine.evaluator,
    store: engine.store,
    budget: engine.budget,
  });
  const totalMs = now() - started;
  /** @type {Record<string, any>} */
  const out = { totalMs: round(totalMs), caps: {} };
  for (const { cap, records } of results) {
    const record = records[0];
    out.caps[cap.id] = {
      confidence: record?.confidence,
      warnings: record?.warnings ?? [],
      m: record?.m ?? null,
    };
  }
  return out;
}

/** @param {string} dir */
async function listFiles(dir) {
  /** @type {{ path: string, bytes: number }[]} */
  const out = [];
  async function walk(d) {
    let entries;
    try {
      entries = await fs.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) await walk(full);
      else {
        const stat = await fs.stat(full);
        out.push({ path: path.relative(dir, full).replace(/\\/g, '/'), bytes: stat.size });
      }
    }
  }
  await walk(dir);
  return out;
}

/** Ground truth from film.html and the earlier Python run. @param {any} r */
function compare(r) {
  const e = {
    duration: 109.433,
    lufs: -14.3,
    truePeak: -1.7,
    lra: 11.2,
    cuts: EXPECTED_CUTS,
    pythonSceneCuts: 28,
    silence: [{ t0: 0, t1: 0.5 }],
    musicSeconds: 69.5,
    tempo: 123.0,
  };
  r.expect = e;
  const checks = r.checks;
  const add = (name, ok, detail) => checks.push({ name, ok, detail });

  if (r.source.duration != null) add('duration', Math.abs(r.source.duration - e.duration) <= 0.1, `${r.source.duration} vs ${e.duration}`);
  if (r.source.tech) {
    const t = r.source.tech;
    add('tech', t.width === 1920 && t.height === 1080 && Math.abs((t.fps ?? 0) - 30) < 0.01, `${t.width}x${t.height}@${t.fps} ${t.codec}`);
  }

  const audio = r.probes.audio?.caps ?? {};
  if (audio.loudness) {
    const m = audio.loudness.m;
    add('lufs', Math.abs(m.integratedLufs - e.lufs) <= 0.2, `${m.integratedLufs} vs ${e.lufs}`);
    add('truePeak', m.truePeakDbfs == null || Math.abs(m.truePeakDbfs - e.truePeak) <= 0.5, `${m.truePeakDbfs} vs ${e.truePeak}`);
  }
  if (audio.silence) {
    const segs = audio.silence.m.segments ?? [];
    // Python's 0–0.5 s "silence" used an adaptive threshold. At -60 dBFS this
    // mix has no silent second: the opening is a BGM fade-in at -34 dBFS.
    checks.push({
      name: 'silence-60dB',
      ok: null,
      detail: `segments=${JSON.stringify(segs)} ratio=${audio.silence.m.ratio} total=${audio.silence.m.total}s (Python adaptive: 0–0.5)`,
    });
  }
  if (audio.tempo) {
    const bpm = audio.tempo.m.bpm;
    add('tempo', bpm != null && Math.abs(bpm - e.tempo) <= 3, `${bpm} vs ${e.tempo}`);
  }
  if (audio.music_activity) {
    const seconds = audio.music_activity.m.runs?.filter((x) => x.value === 1).reduce((s, x) => s + (x.t1 - x.t0), 0) ?? null;
    add('music-seconds', seconds == null || Math.abs(seconds - e.musicSeconds) <= 20, `${round(seconds, 1)} vs ${e.musicSeconds.toFixed(1)} (heuristic)`);
  }
  if (audio.vad) add('vad-honest', audio.vad.confidence === 'unsupported', audio.vad.confidence);
  if (audio.overlap) add('overlap-honest', audio.overlap.confidence !== 'exact', audio.overlap.confidence);

  const shots = r.cards.color?.records?.shots ?? null;
  if (shots?.times) {
    r.checks.push({ name: 'cuts', ...cutScore(shots.times.filter((t) => t > 0), e.cuts) });
    add('scene-count-python', shots.count - 1 === e.pythonSceneCuts, `${shots.count - 1} vs ${e.pythonSceneCuts}`);
  }
}

/** @param {any} r */
function print(r) {
  const line = (s = '') => console.log(s);
  line(`# breakdown bench: ${r.source.file}`);
  line(`duration ${r.source.duration}s  sha256 ${r.source.sha256.slice(0, 12)}…  ${r.source.bytes} bytes`);
  line(`tech ${JSON.stringify(r.source.tech)}`);
  for (const [kind, card] of Object.entries(r.cards)) {
    line();
    line(`## ${kind} card  cold ${card.costMs} ms  warm ${card.cachedCostMs} ms  identical=${card.cardIdenticalOnRerun}`);
    line(`coverage ${JSON.stringify(card.coverage)}`);
    if (card.skipped?.length) line(`skipped ${JSON.stringify(card.skipped)}`);
    line(`signature ${JSON.stringify(card.signature)}`);
  }
  if (r.probes.color) {
    line();
    line(`## color probes  head ${r.probes.color.frames.head}f  tail ${r.probes.color.frames.tail}f`);
    line(`fit ${JSON.stringify(r.probes.color.fit)}`);
    line(`transfer ${JSON.stringify(r.probes.color.transfer)}`);
    line(`capability ${JSON.stringify(r.probes.color.capability)}`);
    const shots = r.cards.color?.records?.shots;
    if (shots?.times) line(`cuts ${shots.count - 1} internal, times ${JSON.stringify(shots.times.slice(1))}`);
    for (const s of r.probes.color.shotSweep ?? []) {
      line(`sweep@${s.threshold}: ${s.count} cuts, P ${s.precision} R ${s.recall} F1 ${s.f1}, missed ${JSON.stringify(s.missed)}`);
    }
  }
  if (r.probes.audio) {
    line();
    line(`## audio probes  total ${r.probes.audio.totalMs} ms`);
    for (const [id, v] of Object.entries(r.probes.audio.caps)) {
      line(`- ${id} [${v.confidence}] ${JSON.stringify(v.m)?.slice(0, 240)}${v.warnings.length ? ` warn=${v.warnings}` : ''}`);
    }
  }
  line();
  line(`provider cost ${JSON.stringify(r.cost.provider)}`);
  line(`cap cost ${JSON.stringify(Object.fromEntries(Object.entries(r.cost.caps).map(([k, v]) => [k, v.ms])))}`);
  line(`store ${r.store.files.length} files, ${r.store.bytes} bytes`);
  line(`memory rss ${r.memory.rssMb} MB`);
  line();
  for (const c of r.checks) {
    const { name, ok, detail, ...rest } = c;
    const extra = Object.keys(rest).length ? ` ${JSON.stringify(rest)}` : '';
    line(`${ok === false ? 'FAIL' : ok ? 'ok  ' : 'info'} ${name}${detail ? `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}${extra}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
