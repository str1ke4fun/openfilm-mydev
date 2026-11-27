#!/usr/bin/env node
// Beat and section bench. Synthetic click trains have known beats, so the
// grid can be scored against truth and against a permutation baseline. The
// real branch reuses the RES-003 17-clip corpus; that corpus has no manual
// beat truth, so it reports BPM self-consistency only and never claims F1.
//
//   node bench/beats.mjs [--json out.json]
//   node bench/beats.mjs --manifest bench/beats-corpus.json
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createBreakdown, createSyntheticAudioProvider, syntheticSource, clickChannels, toneChannels, silenceChannels } from '../src/index.mjs';
import { createFfmpegProviders } from '../src/index.mjs';
import { boundaryF1, round } from './metrics.mjs';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const SR = 8000;
const BEAT_TOLERANCE = 0.07;
const BOUNDARY_TOLERANCE = 1.0;
const MIN_LIFT = 0.15;
const MAX_BPM_ERROR = 3;

/** @param {number[]} beats @param {number[]} truth */
function beatF1(beats, truth, tolerance = BEAT_TOLERANCE) {
  let i = 0;
  let j = 0;
  let matches = 0;
  while (i < beats.length && j < truth.length) {
    const d = beats[i] - truth[j];
    if (Math.abs(d) <= tolerance) {
      matches++;
      i++;
      j++;
    } else if (d < 0) i++;
    else j++;
  }
  const precision = beats.length ? matches / beats.length : 0;
  const recall = truth.length ? matches / truth.length : 0;
  return precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
}

/** @param {Float32Array} samples @param {string} id @param {number} seconds */
function engine(samples, id, seconds) {
  return createBreakdown({
    providers: { audio: createSyntheticAudioProvider({ sr: SR, seconds, build: () => [samples] }) },
  });
}

/** @param {number} seconds @param {number} seed */
function noise(seconds, seed) {
  let s = seed >>> 0;
  const data = new Float32Array(seconds * SR);
  for (let i = 0; i < data.length; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    data[i] = (s / 0x100000000) * 2 - 1;
  }
  return data;
}

/** @param {{ seconds:number, freq?:number }[]} parts */
function sequence(parts) {
  const total = parts.reduce((sum, part) => sum + Math.round(part.seconds * SR), 0);
  const data = new Float32Array(total);
  let offset = 0;
  for (const part of parts) {
    const n = Math.round(part.seconds * SR);
    if (part.freq != null) {
      const [tone] = toneChannels({ seconds: part.seconds, sr: SR, freq: part.freq });
      data.set(tone.subarray(0, n), offset);
    }
    offset += n;
  }
  return data;
}

/**
 * @param {string} manifestPath
 */
async function loadManifest(manifestPath) {
  const abs = path.resolve(manifestPath);
  const dir = path.dirname(abs);
  const manifest = JSON.parse(await fs.readFile(abs, 'utf8'));
  const clips = Array.isArray(manifest.clips) ? manifest.clips : [];
  return Promise.all(
    clips.map(async (clip) => {
      const media = path.resolve(dir, clip.path);
      let present = true;
      try {
        await fs.access(media);
      } catch {
        present = false;
      }
      return {
        name: clip.name ?? clip.path,
        media,
        present,
        duration: Number(clip.duration) || 0,
        referenceBpm: clip.referenceBpm == null ? null : Number(clip.referenceBpm),
        truthBeats: Array.isArray(clip.truth?.beats) ? clip.truth.beats.map(Number) : null,
        source: {
          schema: 'source-ref/0',
          id: clip.path,
          uri: pathToFileURL(media).href,
          sha256: String(clip.sha256 ?? '0'.repeat(64)).toLowerCase(),
          duration: Number(clip.duration) || 0,
          tech: clip.tech ?? {},
        },
      };
    }),
  );
}

const main = async () => {
  const jsonPath = arg('json');
  const manifestPath = arg('manifest');
  /** @type {any[]} */
  const cases = [];
  let beatPass = true;

  for (const bpm of [90, 120, 140]) {
    const seconds = bpm === 90 ? 10 : 8;
    const [samples] = clickChannels({ seconds, sr: SR, bpm });
    const id = `click-${bpm}`;
    const src = syntheticSource({ id, duration: seconds });
    const [record] = await engine(samples, id, seconds).run('beatGrid', { source: src });
    const truth = [];
    for (let t = 0; t < seconds; t += 60 / bpm) truth.push(round(t));
    const f1 = beatF1(record.m.beats ?? [], truth);
    const chance = record.m.chanceBaseline?.f1 ?? 0;
    const p = record.m.significance?.p ?? 1;
    const bpmError = record.m.bpm == null ? null : Math.abs(record.m.bpm - bpm);
    const pass = p < 0.05 && f1 >= chance + MIN_LIFT && bpmError != null && bpmError <= MAX_BPM_ERROR;
    if (!pass) beatPass = false;
    cases.push({ name: id, bpm, gridBpm: record.m.bpm, f1: round(f1), chance: round(chance), p, bpmError: bpmError == null ? null : round(bpmError), confidence: record.confidence, pass });
  }

  {
    const seconds = 8;
    const src = syntheticSource({ id: 'noise', duration: seconds });
    const [record] = await engine(noise(seconds, 0x5eed), 'noise', seconds).run('beatGrid', { source: src });
    const significant = record.m.significance?.p < 0.05;
    const pass = !significant && record.confidence === 'hypothesis';
    if (!pass) beatPass = false;
    cases.push({ name: 'white-noise', bpm: null, gridBpm: record.m.bpm, f1: null, chance: record.m.chanceBaseline?.f1 ?? null, p: record.m.significance?.p ?? null, significant, confidence: record.confidence, pass });
  }

  {
    const seconds = 6;
    const [silent] = silenceChannels(seconds, SR);
    const src = syntheticSource({ id: 'silence', duration: seconds });
    const [record] = await engine(silent, 'silence', seconds).run('beatGrid', { source: src });
    const pass = record.m.bpm == null && record.warnings?.includes('no-pulse');
    if (!pass) beatPass = false;
    cases.push({ name: 'silence', bpm: null, gridBpm: null, f1: null, chance: null, p: null, significant: false, confidence: record.confidence, pass });
  }

  const seconds = 10;
  const sectionsSamples = sequence([
    { seconds: 3, freq: 300 },
    { seconds: 3, freq: 3000 },
    { seconds: 4 },
  ]);
  const sectionSrc = syntheticSource({ id: 'sections', duration: seconds });
  const [sectionRecord] = await engine(sectionsSamples, 'sections', seconds).run('sections', { source: sectionSrc });
  const sectionScore = boundaryF1(sectionRecord.m.boundaries, [3, 6], BOUNDARY_TOLERANCE);
  const sectionPass = sectionScore.f1 >= 0.8;
  cases.push({ name: 'low-high-silence', kind: 'sections', boundaries: sectionRecord.m.boundaries, boundaryF1: sectionScore.f1, pass: sectionPass });
  const [noiseSections] = await engine(noise(12, 0x5eed), 'sections-noise', 12).run('sections', {
    source: syntheticSource({ id: 'sections-noise', duration: 12 }),
  });
  const noisePass = noiseSections.m.boundaries.length === 0 && noiseSections.warnings?.includes('no-structure');
  cases.push({ name: 'steady-noise', kind: 'sections', boundaries: [], boundaryF1: 1, pass: noisePass });

  let real = null;
  if (manifestPath) {
    const clips = await loadManifest(manifestPath);
    const ffmpeg = createFfmpegProviders();
    const b = createBreakdown({ providers: ffmpeg });
    let measured = 0;
    let missing = 0;
    let bpmDeltaSum = 0;
    let bpmDeltaN = 0;
    let beatScored = 0;
    let beatF1Sum = 0;
    /** @type {any[]} */
    const rows = [];
    for (const clip of clips) {
      if (!clip.present) {
        missing++;
        continue;
      }
      const [record] = await b.run('beatGrid', { source: clip.source });
      measured++;
      let f1 = null;
      let bpmDelta = null;
      if (clip.referenceBpm != null && record.m.bpm != null) {
        bpmDelta = Math.abs(record.m.bpm - clip.referenceBpm);
        bpmDeltaSum += bpmDelta;
        bpmDeltaN++;
      }
      if (clip.truthBeats?.length) {
        f1 = beatF1(record.m.beats ?? [], clip.truthBeats);
        beatF1Sum += f1;
        beatScored++;
      }
      rows.push({ name: clip.name, bpm: record.m.bpm, referenceBpm: clip.referenceBpm, bpmDelta: bpmDelta == null ? null : round(bpmDelta), p: record.m.significance?.p ?? null, f1: f1 == null ? null : round(f1), confidence: record.confidence });
    }
    real = {
      status: measured ? 'measured' : 'skipped',
      clips: clips.length,
      measured,
      missing,
      bpmDeltaMean: bpmDeltaN ? round(bpmDeltaSum / bpmDeltaN) : null,
      beatF1Mean: beatScored ? round(beatF1Sum / beatScored) : null,
      note: beatScored ? undefined : 'no manual beat truth in this corpus; F1 not claimed',
      rows,
    };
    if (!measured) real.reason = 'missing-media';
  }

  const passed = beatPass && sectionPass && (real?.status === 'measured' ? real.beatF1Mean == null || real.beatF1Mean >= 0.8 : true);
  const report = { mode: manifestPath ? 'manifest' : 'synthetic', cases, real, gates: { maxBpmError: MAX_BPM_ERROR, minLift: MIN_LIFT, p: 0.05, boundaryF1: 0.8 }, passed };

  for (const item of cases) {
    if (item.kind === 'sections') {
      console.log(`${item.name.padEnd(18)} boundaries=${JSON.stringify(item.boundaries)} f1=${item.boundaryF1} -> ${item.pass ? 'PASS' : 'FAIL'}`);
    } else {
      console.log(
        `${item.name.padEnd(18)} bpm=${String(item.gridBpm ?? 'null').padEnd(7)} f1=${item.f1 == null ? '-' : item.f1.toFixed(3)} ` +
          `chance=${item.chance == null ? '-' : item.chance.toFixed(3)} p=${item.p == null ? '-' : item.p} ` +
          `conf=${item.confidence} -> ${item.pass ? 'PASS' : 'FAIL'}`,
      );
    }
  }
  console.log(`synthetic -> ${passed ? 'PASS' : 'FAIL'}`);
  if (real?.status === 'measured') {
    console.log(
      `real: ${real.measured}/${real.clips} clips (${real.missing} missing), ` +
        `bpmDelta ${real.bpmDeltaMean ?? '-'}, beatF1 ${real.beatF1Mean ?? 'not claimed'}`,
    );
  } else if (real) {
    console.log(`real: skipped (${real.reason})`);
  }

  if (jsonPath) {
    const abs = path.resolve(jsonPath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (!passed) process.exitCode = 1;
};

await main();
