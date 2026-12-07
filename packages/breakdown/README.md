# @openfilm/breakdown

Portable reference-clip breakdown capabilities for Node: color and audio. The
package is built to be copied into another project — it imports no host module,
never reads `.film/` or `film.html`, and talks to media only through injected
providers.

- Contracts: `source-ref/0`, `evidence/0`, `material-card/0`, `openfilm.look/1`,
  `audio-map/0`, `annotation/0`, `intent/0` (zod + JSON Schema).
- Color: `stats`, `palette`, `anchor`, `fitTree`, `evaluate`, `annotate`,
  `bakeLut`, `coverage`, `stability`, `shots`.
- Audio: `probeAudio`, `loudness`, `silence`, `stereo`, `hpss`, `onset`, `tempo`,
  `music_activity`, `vad`, `overlap`, `energy_curve`, `chords`, `melody`.
- Audio map: `buildAudioMap` projects audio evidence into `audio-map/0`;
  `queryAudioMap`, `segmentAt` and `joinAudioVisual` read it without merging cards.

ESM `.mjs`, JSDoc types, no build step. The only runtime dependency is `zod`.
`ffmpeg`/`ffprobe` are optional system dependencies of the reference provider.

## Quick start

```js
import { createBreakdown, createSyntheticFrameProvider, createSyntheticAudioProvider, syntheticSource }
  from '@openfilm/breakdown';

const breakdown = createBreakdown({
  providers: {
    frame: createSyntheticFrameProvider({ width: 48, height: 27, frames: 8 }),
    audio: createSyntheticAudioProvider({ sr: 8000, seconds: 4 }),
  },
});

const source = syntheticSource({ id: 'clip-a', duration: 4 });
const { cards, skipped } = await breakdown.materialize(source);
// cards: one 'color' and one 'audio' MaterialCard; skipped lists honest gaps.

const [fit] = await breakdown.run('fitTree', { source });
console.log(fit.md.tree, fit.m.meanDE);
```

With real files, use the reference providers:

```js
import { createFfmpegProviders } from '@openfilm/breakdown/providers/ffmpeg';

const breakdown = createBreakdown({ providers: createFfmpegProviders() });
await breakdown.card({ schema: 'source-ref/0', id: 'a', uri: 'file:///videos/a.mp4',
  sha256: '<64 hex>', duration: 374.2, tech: {} }, { kind: 'color' });
```

`source.uri` is only used by providers; caching keys on `sha256`, never on paths.

## Cards vs probes

A card is the cheap, stored projection of a clip (`cost: 'S'` capabilities only).
Probes are explicit, task-triggered runs (M/XL). `materialize` is idempotent and
incremental:

```js
await breakdown.materialize(sources, { kind: 'audio', force: false });
```

The cache key is `sha256 × cap.id × paramsHash × inputFingerprint`; `paramsHash`
includes the capability version, so algorithm changes invalidate old entries.
Results are immutable: a rerun writes a new version, old versions stay in the
store. Cards carry `coverage.ran` / `coverage.skipped` plus reasons (`budget`,
`unsupported`, `error: …`, `no-provider`) — never a fabricated result.

## Stores

```js
import { createMemoryStore } from '@openfilm/breakdown/store/memory';
import { createDirectoryStore } from '@openfilm/breakdown/store/directory';

const store = createDirectoryStore({ dir: '.film/analysis' });
```

The directory store writes
`<dir>/<sha256>/<cap>/<paramsHash>.v<n>.json` and `<dir>/cards/<sha256>.<kind>.json`.
The memory store is the default and is what the tests use.

## Replacing interfaces

Four seams, all plain objects:

| Seam | Method(s) | Reference |
| --- | --- | --- |
| `FrameProvider` | `frames(src, opts)` (async iterable), optional `scenes(src)` | `providers/ffmpeg.mjs`, `providers/synthetic.mjs` |
| `AudioProvider` | `pcm`, `probe`, optional `loudness`, `vad`, `transcribe` | same |
| `Evaluator` | `apply(tree, rgb)`, `annotate(tree)`, `compile(tree, target)` | `evaluator/reference.mjs` |
| `EvidenceStore` | `get`, `put`, `list`, optional `versions`, `getCard`, `putCard` | `store/*.mjs` |

Capabilities only see `Frame` / `Float32Array` / plain trees. Swapping a store or
a provider does not change capability code.

## Adding a capability

1. Add `src/caps/<area>/<name>.mjs` exporting a descriptor:

```js
export const hueShareCapability = {
  id: 'hueShare', version: 1,
  inputs: ['frame'], outputs: ['hue-share'],
  cost: 'S', confidenceCap: 'exact', failureModes: [], deps: [],
  async run(ctx) {
    const frames = await ctx.sampleFrames();
    return [makeRecord(ctx, { cap: hueShareCapability, confidence: 'exact', m: { frames: frames.length } })];
  },
};
```

2. Register it in `src/caps/<area>/index.mjs` (or call `breakdown.register(...)`
   on a host instance).
3. Add a test. `materialize` needs no change: S capabilities join the card path
   through the registered card set, and unknown card fields are simply absent on
   older cards.

`ctx` = `{ source, target, params, paramsHash, providers, evaluator, store,
budget, sampleFrames, pcm, probe, derived }`. `derived` is shared across all
capabilities of one materialize pass (frames and trees are computed once).

## Real-clip bench

`bench/wingman.mjs` runs both cards, the probe set and the public `fitTree`
capability against one real clip, then compares the result with known ground
truth (duration, tech tags, loudness, cut points, tempo). It writes only to a
temporary output directory; no footage or analysis output is committed.

```sh
node bench/wingman.mjs --video /path/to/clip.mp4 --json "$TEMP/report.json"
node bench/wingman.mjs --video /path/to/clip.mp4 --only audio --sr 16000
```

Useful flags: `--out`, `--sr` (default 8000), `--fps` (1), `--width/--height`
(96x54), `--max-frames` (110), `--only color,audio`, `--keep`. The run clears
`<out>/analysis` first unless `--keep` is passed, so the first card pass is a
true cold run. The comparison tolerances are specific to the clip this harness
was written for; adjust the `compare()` block for other footage.

## Project library init

`bench/library.mjs` walks a project, hashes and dedupes media by sha256, probes
it, and runs the S-level card path for every video/audio source. It prints cold
and warm init time, cost per media minute, card coverage, and every skipped
reason; per-source rows go to CSV.

```sh
node bench/library.mjs --project /path/to/project --scope index --passes 2
node bench/library.mjs --project /path/to/project --scope all --out "$TEMP/lib" --clean
```

`--scope index` uses the host's `.film/media.json`; `--scope all` scans every
video/audio file outside `.film/`. The default store is
`<project>/.film/analysis`. Still images are counted but not carded in this
tier. `--include` and `--limit` are for pilot runs.

## Status and honesty

- Color is sRGB 8-bit. 10-bit / HDR / ACEScct are listed in `untested`.
- `vad` requires an injected model; without one it returns `unsupported` with
  `vad-model-missing`, and `overlap` degrades to `unverified`.
- `stems`, `events`, `chords`, `melody` are deliberately absent in this tier.
- `music_activity` is a tonal-energy heuristic; `tempo` reports octave
  ambiguity instead of hiding it.
- The type gate is `tsc --noEmit` (`strict`, `noImplicitAny` currently off for
  the ported DSP code). Runtime contracts are enforced with zod regardless.

## Verification

```sh
pnpm --filter @openfilm/breakdown test
pnpm --filter @openfilm/breakdown typecheck
```

Tests use synthetic providers and need no ffmpeg, no footage and no network.
