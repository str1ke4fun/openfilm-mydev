---
name: breakdown
description: What the footage is. Read it before you choose clips for a timeline, or when the person asks what is in their material.
---

# Breakdown: what the footage is

A material card is a cheap, stored projection of one media file: colour and audio facts, each with its coverage and confidence. It is not a description. It never says "sunset", "person" or "good opening".

Read this before you choose footage for a timeline, and before you answer what the material contains.

## Before you choose

- `openfilm breakdown open --json` once when you enter the material flow. It
  creates `.film/analysis/workspace.json` and reports `analyzed/total`; it
  never analyzes anything and is safe to run during a running analysis.
- If the library has more than about six clips, read cards before writing any clip.
- `openfilm breakdown find --unused --limit=20 --json` lists what no film uses yet.
- Shortlist three to eight clips; read each with `openfilm breakdown card <path> --json`.
- Cards are cheap and cached. Probes are not: `probe --shots`, `probe --vad` and `probe --music` (each `--budget M` by default). Probe only finalists.
- Use `--budget XL` only when the person asked for it.
- Never run `openfilm breakdown index` unless the person asked to analyse the whole library.

## Reading a card

- Prefer `summary`; check `coverage`, `warnings` and each fact's `confidence`.
- `speechPct: null` with `vad-model-missing` means "not measured", never 0%.
- A tempo with `tempoAmbiguous` is a range, not a number.
- `state: "stale"` means the file changed: do not quote its numbers. Rebuild it with `openfilm breakdown card <path> --force --json`.

## When a hit is missed, evidence is incomplete, or a clip repeats

- Separate fields that were searched from material that was never examined. `find` matches stored fields (name, description, transcript, prompt, tags); a missing hit means "not found in those fields", not "not in the footage". Read `coverage`, `warnings` and each fact's confidence to see what was measured; `null` means not measured, never absent or zero.
- When evidence is incomplete or stale, or a cut falls between measured points, observe the neighboring range on demand: `openfilm observe window --timeline a:b --neighbors n --json` for frames, captions, audio and evidence around a moment; `openfilm context material --source assets/door.mp4 --range 11.67:15.27 --neighbors 1 --json` for the source side; and `openfilm breakdown probe <path> --cap <id> --range t0:t1 --json` only for the specific capability and range you need. Never run a full-library analysis to answer one question.
- Before reusing a range, check where it is already used. `openfilm breakdown ranges <path> --json` (or `--used`) lists proposed, confirmed and measured ranges and how the film uses them; `openfilm observe uses --source <path> --range a:b --json` maps a source range into every clip where it appears, including speed changes. Only a complete query with an empty `intersections` list proves a range is unused; when `complete` is false or `uncovered` is not null, say which part was not checked.
- Cite what the host can verify: file identity by its sha256 (first 12 hex), source-to-timeline time mapping with speed, coverage (`complete`, `coveredSec`, `uncovered`, card `coverage`), and evidence freshness (`evidenceId`, method version, `stale` after the file changed). Re-measure stale or estimated evidence before relying on it; do not quote numbers from a stale card.

## When the person asks to analyze

- `openfilm breakdown index --max-minutes=2 --json` (or `--wait` only when
  they asked for the whole library now). It stops with `index.state:"paused"`
  and can be run again.
- Never run `index` to answer "what is in my footage"; use `find` + `card`.
- A UI button or first-open dialog may start the same analysis. Do not start a
  second one; `busy` means one is already running.

## After you place clips

- `openfilm look --json`: overlaps, missing media, dropped source audio.
- `openfilm breakdown status --json`: clips used without cards.
- In your answer, cite the path, the first 12 hex of its sha256 and the confidence, and say what was not measured.
