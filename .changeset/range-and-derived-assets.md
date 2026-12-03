---
'openfilm': minor
---

Ranges and derived assets for reference footage (SPEC-019). `openfilm breakdown probe
--cap <range.*> --range t0:t1` measures a part of a file and the envelope now says which
`target` it measured and whether it came from cache. New `openfilm breakdown ranges <path>`
lists the spans that were proposed, confirmed or measured, how much the film uses each one,
and the derived files that came from the source; `propose`, `confirm` and `reject` record
range claims in immutable evidence plus `.film/proposals.json`. `openfilm breakdown derive`
materializes a confirmed span with the `trim` or `trim-audio` recipe, records its parent
sha256, recipe and generation in `.film/derived.json` under `assets/derived/`, returns the
same file for the same derivation key, and collects unreferenced files with `--gc` /
`--rm`. Usage reports gain `byRange`, and card entries gain an optional
`ranges{confirmed,used,proposed,derived}` summary.
