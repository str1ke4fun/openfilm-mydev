---
"openfilm": patch
---

`breakdown probe --range` stores the span the caller asked for, so `look` can match the clip again and the frame-alignment warning survives. `look --json` reads stored `range.shots` evidence for unsafe edges (no re-decode), reports the newest stored evidence of a span rather than whichever file sorts first, and still answers with clips, duration and warnings when the film's picture will not open. `derive` rebuilds a cached derivation whose file went missing, and `trim-audio` now defaults to `pcm` (a `pcm_s16le` WAV analysis copy); other recipes refuse `pcm`.
