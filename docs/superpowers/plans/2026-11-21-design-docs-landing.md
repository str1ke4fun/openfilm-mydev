# Design Docs Landing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Land the P0/P1 commitments in `docs/superpowers/specs/*` and `docs/superpowers/specs/2026-11-20-custom-client-design.zh-CN.md` as tested code on the isolated branch `feat/design-docs-landing`, without touching `main` or the uncommitted fixes in the main checkout.

**Architecture:** Five independent vertical slices, each with pure functions first, then thin integration: (1) media provider v2 (flat provider config, capability matching, ordered routes, accepted guard); (2) desktop harness providers (DSH read/overlay/keys/catalog); (3) setup readiness state machine + preflight + release bundle; (4) clip perception P0 (`inspect`/`manifest`/`look --json`); (5) workspace docs reorganization + readiness UI. Existing v1 provider behavior is preserved; v2 is opt-in when v2 fields exist.

**Tech Stack:** Node 24 ESM (`node --test`), Electron main process, React 19 + TypeScript for Studio UI, YAML (`yaml` package), PowerShell (`setup/preflight.ps1`), ffmpeg/ffprobe.

**Spec:** `docs/superpowers/specs/2026-11-20-media-provider-contract-design.zh-CN.md`, `docs/superpowers/specs/2026-11-20-media-providers-design.zh-CN.md`, `docs/superpowers/specs/2026-11-20-harness-providers-design.zh-CN.md`, `docs/superpowers/specs/2026-11-20-install-flow-design.zh-CN.md`, `docs/superpowers/specs/2026-11-20-novice-onboarding-design.zh-CN.md`, `docs/superpowers/specs/2026-11-20-clip-perception-design.zh-CN.md`, `docs/superpowers/specs/2026-11-20-custom-client-design.zh-CN.md` §8, `docs/superpowers/specs/2026-11-20-workspace-reorganization-design.zh-CN.md`, `docs/superpowers/specs/2026-11-20-roadmap.zh-CN.md` §3.3–3.4.

## Global Constraints

- Branch is `feat/design-docs-landing`, created from `715c3a6` (same as `origin/main`). Never merge or cherry-pick the uncommitted fixes from the main checkout.
- Existing tests must keep passing. New behavior is additive; no existing provider id, settings field, or CLI verb may change meaning.
- Keys never appear in logs, receipts, diagnostics, error text, or test fixtures. Only source, `last4`, and `apiKeyEnv` names are shown.
- `baseURL` must be `https:` or loopback `http:`; reject credentials, `file:`, `data:`.
- No paid generation in `probe`/`refresh`; no model calls in tests. Use fetch mocks/local HTTP servers.
- `node --test` for all new Node tests; tests live beside the file (`*.test.mjs`). Use existing patterns.
- Commit after each task passes, with `Co-Authored-By: Claude Code <noreply@anthropic.com>`.
- Do not edit `packages/openfilm/bin/openfilm.mjs` from more than one workstream at a time (Task 5 owns it; the integrator wires Task 9/10 CLI commands).

## Review Focus

- A flat provider whose `api` has no adapter must produce `unsupported-api`, not a crash or a silent skip.
- A video job that has been accepted then loses the connection must never be resubmitted on another candidate.
- `unknown` cost/privacy must never be treated as free/local and must not auto-fallback.
- Settings written by a newer/older OpenFilm must round-trip unknown fields; v1 files must migrate without losing `use`/`model`.
- Reference/example clips must not silently enter the timeline; `look --json` must report it.

---

## Task 1: Media contract — types, capabilities, requirement

**Files:**
- Create: `packages/openfilm/studio/server/providers/media/types.mjs`
- Create: `packages/openfilm/studio/server/providers/media/capabilities.mjs`
- Test: `packages/openfilm/studio/server/providers/media/capabilities.test.mjs`

**Interfaces:**
- Produces: `toCapabilities(model) -> ModelCapabilities` with `inputs:Set`, `outputs:Set`, `maxSeconds`, `maxRefs`, `maxBytes`, `maxChars`, `languages:Set`, `voices`, `firstFrame`, `lastFrame`, `features:Set`.
- Produces: `requirementOf(verb, args) -> MediaRequirement` supporting `image`, `video`, `tts`, `asr`, `music`, `sfx`, `cutout`, `image-search`, `video-search`, `translate`, `web-search`.
- Produces: `match(model, caps, req) -> RouteDiagnostic[]` returning **all** hard failures.
- Produces: `diagnostic(code, { provider, model, detail, next, where }) -> RouteDiagnostic`.

- [ ] Write failing tests: `spec.refs`/`spec.clip`/`spec.frames`/`spec.voice`/`spec.needs` derive features; explicit `io` wins; stricter of `limits`/`spec` wins; image with 6 refs vs `maxRefs:4` yields `capability-mismatch`; video 12 s vs `maxSeconds:8`; TTS language mismatch; ASR input must be audio/video; `unknown` cost with no `maxCost` yields `costUnknown`; `privacy:local` rejects cloud.
- [ ] Run `node --test .../capabilities.test.mjs`; confirm missing-module failure.
- [ ] Implement `types.mjs` (JSDoc typedefs, `export {}`) and `capabilities.mjs`.
- [ ] Run test; commit `feat(media): capability matching`.

## Task 2: Settings v2 and v1 migration

**Files:**
- Modify: `packages/openfilm/studio/server/keys.mjs`
- Test: `packages/openfilm/studio/server/keys.test.mjs` (extend)

**Interfaces:**
- `readSettings()` returns v1 fields plus `version`, `providers: Record<string, FlatProvider>`, `routes: Record<string, RouteEntry[]>`, `fallback: Record<string, 'manual'|'retryable'|'always'>`.
- `migrateSettings(raw) -> { settings, migrated }` maps `use[verb]`/`model[verb]` to one route entry per verb; `use='auto'` ignored.
- `changeSettings()` writes `routes` **and** legacy `use`/`model` (first route entry) when v2 routes exist; unknown top-level fields preserved.

- [ ] Tests: v1 file → v2 in memory; v2 write keeps `keys/off/custom/accounts/libraryOff`; round-trip unknown field `futureField`; `use:auto` ignored; first route written back to `use/model`; v2 → read → write stable.
- [ ] Implement; run `node --test packages/openfilm/studio/server/keys.test.mjs`; commit.

## Task 3: Catalog, registry, runtime provider

**Files:**
- Create: `packages/openfilm/studio/server/providers/media/catalog.mjs`
- Create: `packages/openfilm/studio/server/providers/media/registry.mjs`
- Create: `packages/openfilm/studio/server/providers/media/runtime.mjs`
- Create: `packages/openfilm/studio/server/providers/media/media.catalog.json`
- Create: `packages/openfilm/studio/server/providers/media/adapters/index.mjs`
- Test: `.../catalog.test.mjs`, `.../registry.test.mjs`, `.../runtime.test.mjs`

**Interfaces:**
- `loadCatalog(file?)` reads and validates `media.catalog.json`; returns `{ version, providers: FlatProvider[], routes, fallback }`.
- `mergeProviders(catalog, userProviders) -> FlatProvider[]` (catalog → user; user fields override, models merge by id, unknown kept).
- `validateBaseURL(url)` throws for non-https/non-loopback/credentials/file/data.
- `createRegistry({ settings, catalog, env })` with `provider(id)`, `model(provider, id)`, `key(provider)`, `runtime(id)`, `adapters`.
- `createRuntimeProvider(flat, adapter, settings, env)` returns a `Provider`-shaped object: `id,name,env,keysUrl,billingUrl,pricingUrl,verbs,models` grouped by capability, `run`, `refresh`, `probe`, plus `mediaProvider`, `adapter`, `modelFor`.
- `media.catalog.json` must include at least: `openai-media` (image, tts, asr), `fal-queue` (image, video), `media-json` (image/tts/asr), `local` (asr/image if available). All models carry `capability`, `io`, `limits`, `cost`, `privacy`.

- [ ] Tests: catalog parses; unknown api rejected by `adapterFor`; baseURL validation (https ok, loopback http ok, `file:`/credentials rejected); user override merges models; runtime `verbs` include `voice` for tts and `web-fetch` for web-search; `models` grouped by capability.
- [ ] Implement; run tests; commit.

## Task 4: Router, executor, errors, adapters

**Files:**
- Create: `.../media/route.mjs`, `.../media/execute.mjs`, `.../media/errors.mjs`, `.../media/health.mjs`
- Create: `.../media/adapters/openai-media.mjs`, `fal-queue.mjs`, `media-json.mjs`, `local.mjs`
- Tests: `route.test.mjs`, `execute.test.mjs`, `errors.test.mjs`, `health.test.mjs`, `adapters/openai-media.test.mjs`, `adapters/fal-queue.test.mjs`

**Interfaces:**
- `expandCandidates(verb, req, sources)` priority CLI > project > global > legacy > none; dedupe by `provider\0model`.
- `evaluateCandidate(c, req, registry, now, position)` checks in order: provider-missing, provider-disabled, key-missing, circuit-open, model-missing, model-unavailable, model-unknown (position>0), capability-mismatch.
- `planRoute({verb,args,settings,registry,now,cli}) -> { req, plan }`; `plan.candidates` usable only; skipped in `diagnostics`.
- `canFallback(plan, err, index)`; `defaultFallbackFor(capability)` matrix.
- `runRoute({ verb, args, plan, registry, run, approve })` returns `{ result, provider, model, attempts, fallbackUsed }`.
- `normalizeMediaError(e)` maps HTTP/status/code to `{ code, message, retryable, accepted }`; `redact(text)`.
- Adapters: `run(provider, verb, args, ctx)`; openai-media supports image/TTS/ASR with `Authorization: Bearer`, fal-queue submit/poll with `checkpoint`, media-json generic POST/GET, local returns `{ code: 'unsupported' }` unless a local command exists.
- Accepted guard: before any fallback, `if (attempt.accepted || err.code === 'job-in-flight') throw recoverable(...)`.

- [ ] Tests: primary 503 → backup ok (`fallbackUsed:true`, 2 attempts); primary 429 + backup 401 → `fallback-exhausted` with both reasons; 6 refs vs 4 → no request; accepted then network error → never tries backup; `privacy:local` failure → no cloud fallback; `manual` never falls back; `unknown` model at position 1 skipped; redaction removes `sk-...`/Bearer.
- [ ] Implement; run tests; commit.

## Task 5: `get` integration and `openfilm models list|explain`

**Files:**
- Modify: `packages/openfilm/studio/server/get.mjs` (extract `runGetOnce`, add route wrapper)
- Modify: `packages/openfilm/studio/server/providers/index.mjs` (register runtime providers; choose via route)
- Create: `packages/openfilm/src/models-cli.mjs`
- Modify: `packages/openfilm/bin/openfilm.mjs` (**Task 5 only**)
- Tests: `packages/openfilm/src/models-cli.test.mjs`, `packages/openfilm/studio/server/get-route.test.mjs`

**Interfaces:**
- When `settings.routes[kind]` has entries, `runGet` plans candidates and calls `runGetOnce` per candidate; falls back per matrix; returns the same string receipt plus a `route` line naming failed candidates/reasons. `recoverOnly`/`via` explicit bypasses planning.
- `openfilm models list [--capability c] [--json]` prints providers/models (no keys).
- `openfilm models explain <capability> [--inputs a,b] [--seconds n] [--refs n] [--ratio r] [--json]` prints candidates + skipped diagnostics; never calls a model.

- [ ] Tests: mock registry with two providers; primary fails 503, backup succeeds → receipt contains `fallback`; accepted error → no second call; models list hides keys and groups; explain shows `capability-mismatch` for 6 refs/4.
- [ ] Implement; run `node --test` for both; commit.

## Task 6: Harness profile pure functions

**Files:**
- Create: `apps/desktop/src/harness-profile.mjs`
- Create: `apps/desktop/src/fixtures/dsh-acp-dump.yml`
- Test: `apps/desktop/src/harness-profile.test.mjs`
- Modify: `apps/desktop/package.json` (add `yaml` dependency)

**Interfaces:**
- `parseProviders(dumpText) -> { providers: HarnessProvider[], defaultModel, acpModel, profileHash }`; `!!js` tag parsed as string.
- `buildOverlay({ providers, defaultModel, acpModel, source, sourceHash }) -> string` containing **all** providers.
- `applyEdits(profile, edits) -> HarnessProfile` (add/rename/delete/change baseURL/models/default).
- `matchCatalog(profile, catalog) -> { matches: [...], ambiguous: [...] }` order: same providerId, same baseURL+model, harness default, none.
- `applyCatalog(profile, catalog, { acceptOverwrite }) -> { next, diff, applied }`; never overwrites an existing provider without `acceptOverwrite`.
- `aggregateState(input) -> 'absent'|'found'|'cli-broken'|'needs-login'|'profile-missing'|'provider-missing'|'key-missing'|'model-invalid'|'testing'|'ready'|'failed'`.
- `redact(text) -> string` removes values matching `/KEY|TOKEN|SECRET|PASSWORD/i` assignments.

- [ ] Tests for every function, including a 3-provider dump edited one provider → overlay still has all 3; `!!js` does not throw; overlay sourceHash; catalog match precedence; state transitions; redaction.
- [ ] Implement; `node --test apps/desktop/src/harness-profile.test.mjs`; commit.

## Task 7: Harness keys, catalog, IPC, launch integration

**Files:**
- Create: `apps/desktop/src/harness-keys.mjs`, `apps/desktop/src/harness-catalog.mjs`, `apps/desktop/src/harness-ipc.mjs`
- Create: `apps/desktop/resources/providers.catalog.json`
- Modify: `apps/desktop/src/main.mjs` (register IPC; pass harness runtime)
- Modify: `apps/desktop/src/local-agents-ipc.mjs` (pass overlay args + key env to `AgentSession`)
- Modify: `apps/desktop/src/agents.mjs` (accept `args`/`env` additions for `deepseek`)
- Tests: `harness-keys.test.mjs`, `harness-catalog.test.mjs`, `harness-ipc.test.mjs`

**Interfaces:**
- `harnessKeys({ file, seal, unseal })` with `set(harness, providerId, key)` (empty clears), `get`, `last4`, `redactAll`.
- `catalogFile({ resourcesPath, devPath })` returns packaged path in production, dev fallback.
- `registerHarnessIpc(ipcMain, { harness })` handles `desktop:harness:read|save|probe|key|sync|backup`.
- DSH launch: `harnessLaunchArgs('deepseek')` returns `['--patch', overlayPath]` only when overlay exists; `harnessLaunchEnv('deepseek')` returns `{ OPENFILM_DSH_<ID>_API_KEY: key }` for saved keys.
- Save flow: read dump → apply edits → build overlay atomically with `.bak-<timestamp>` (keep 10) → record sourceHash; on changed sourceHash return `conflict`.

- [ ] Tests: key set/clear/redaction; catalog path; IPC save with fixture dump writes full overlay; conflict detection; launch args/env only when configured; no key in returned profile.
- [ ] Implement; `pnpm --filter @openfilm/desktop test`; commit.

## Task 8: Setup readiness, persistence, preflight, release bundle

**Files:**
- Create: `apps/desktop/src/setup-status.mjs`, `apps/desktop/src/setup-ipc.mjs`
- Create: `setup/preflight.ps1`, `setup/README.md`
- Create: `apps/desktop/scripts/release-bundle.mjs`
- Modify: `apps/desktop/scripts/release.mjs` (assemble bundle after build)
- Modify: `apps/desktop/src/main.mjs` (register setup IPC)
- Tests: `setup-status.test.mjs`, `setup-ipc.test.mjs`, `apps/desktop/scripts/release-bundle.test.mjs`

**Interfaces:**
- `harnessState({ found, versionOk, signedIn, profile, providerCount, keySources, defaultModel })` returns one of the §5 states with `{ state, stage, cause, evidencePath, nextActions }`.
- `readinessFile()` → `%APPDATA%/OpenFilm/readiness.json`; `readReadiness`, `writeReadiness`, `dismiss(id)`, `setDefaultAgent(id)`.
- `aggregate(detections) -> ReadinessPanel` with per-harness independent rows and `defaultAgent`.
- `preflight.ps1`: `-Json`, `-RequireHarness`, `-RequireOpenFilm`; exit codes 0/2/3/4/5/6; no secret values; read-only.
- `releaseBundle({ outDir, installer, setupDir, docsDir, version, commit, builtAt, patches })` writes `release.json`, `SHA256SUMS.txt`, copies `setup/` and `docs/release-notes.md`; returns paths.

- [ ] Tests: every state mapping; state transitions; readiness dismiss/defaultAgent persist; IPC read/check; bundle hashes match files and layout; preflight static checks (no writes, expected exit codes/text).
- [ ] Implement; `pnpm --filter @openfilm/desktop test`; commit.

## Task 9: Clip perception — inspect and manifest

**Files:**
- Create: `packages/openfilm/src/inspect.mjs`, `packages/openfilm/src/manifest.mjs`
- Tests: `packages/openfilm/src/inspect.test.mjs`, `manifest.test.mjs`
- Fixtures: generated with ffmpeg in a temp dir (skip if ffmpeg missing)

**Interfaces:**
- `inspectFile(path, { shots, audio, quality }) -> AssetRecord` (L0: path, sha256, duration, width, height, fps, video/audio codecs, loudness/peak when available; role inferred).
- `inferRole({ path, dir })` → `primary|reference|example|music|sfx|graphic|discard|unknown` from folded dir/file names (`reference`, `参考`, `sample`, `example`, `tutorial`, `demo`, `music`, `bgm`, `sfx`, `discard`).
- `inspectPath(target) -> { assets, duplicates, problems }`.
- `manifestFor(project, { write, check })` reads/writes `<project>/.film/assets.json`; preserves user `role` overrides; `--check` returns problems without writing.
- `lookWarnings` hook: `source-audio-dropped`, `reference-used`, `music-not-analyzed`, `synthetic-disclosure` are computed in Task 10.

- [ ] Tests: temp 2 s video with audio → duration/streams/hasAudio; role inference table; duplicate sha256 grouped; manifest write preserves manual role; check detects missing sha.
- [ ] Implement; run tests; commit.

## Task 10: `look --json` and warnings

**Files:**
- Create: `packages/openfilm/src/look-json.mjs`
- Modify: `packages/openfilm/src/look.mjs` (add `opts.json` output path for project target)
- Tests: `packages/openfilm/src/look-json.test.mjs`

**Interfaces:**
- `structuredLook({ project, film, duration, clips, mix, files, warnings })` returns `{ ok, version, duration, clips, mix, warnings, files }`.
- Warning codes first batch: `overlap`, `out-of-range`, `missing-media`, `source-audio-dropped`, `reference-used`, `music-not-analyzed`, `synthetic-disclosure`.
- `source-audio-dropped`: source video has audio, every video clip is muted, and no `<audio>` with same src.
- `reference-used`: manifest role is reference/example and a clip uses it.
- `look --json` prints only JSON to stdout (human text stays for non-JSON).

- [ ] Tests with fixture film.html: overlap, out-of-range, missing media, muted source with audio, reference use, no beat map. Assert JSON shape and warning codes.
- [ ] Implement; run tests; commit.

## Task 11: Workspace docs reorganization

**Files:**
- Create: `scripts/check-docs.mjs`, `scripts/check-docs.test.mjs`
- Create: `docs/superpowers/README.zh-CN.md`, `docs/superpowers/README.md`, `docs/superpowers/plans/README.md`, `docs/superpowers/templates/requirement-design.zh-CN.md`
- Move per `2026-11-20-workspace-reorganization-design.zh-CN.md` §4 (design docs → specs; research docs → research; assets → `docs/assets`; releases → `docs/ops/releases`)
- Create: `CLAUDE.md`, `AGENTS.md`
- Modify: `.gitignore` (`.worktrees/`, Windows caches), root `package.json` (`check:docs`)

**Interfaces:**
- `docsIndex(root) -> [{ id, path, type, status, links }]`; `checkDocs(root) -> { ok, errors: [{ file, message, line? }] }`.
- Checker validates: every internal Markdown link resolves; every spec has frontmatter `id/type/status`; no duplicate IDs; index lists every spec.
- CLI: `node scripts/check-docs.mjs [--json]`; exit 2 on errors.

- [ ] Tests: good fixture passes; broken link fails; duplicate ID fails; missing index entry fails.
- [ ] Implement moves + index + frontmatter; run `node scripts/check-docs.mjs`; commit.

## Task 12: Studio readiness UI (P1)

**Files:**
- Create: `packages/openfilm/studio/ui/src/components/readiness/ReadinessPanel.tsx`, `AgentStatusRow.tsx`, `InlineRecovery.tsx`, `RiskNotice.tsx`
- Modify: chat empty state component and SettingsModal to mount `ReadinessPanel` (entry points per novice-onboarding §6.2)
- Modify: `packages/openfilm/studio/ui/src/i18n/en.ts`, `zh-CN.ts`
- Tests: existing UI tests plus a component test if the project has one; typecheck.

**Interfaces:**
- `InlineRecovery({ what, why, next[], where })` renders four labeled sections and at least one button.
- `ReadinessPanel({ rows, defaultAgent, onConnect, onDismiss })`; rows have `state`, `label`, `actions`, `diagnostics`.
- No tutorial pages; no blocking modal.

- [ ] Add i18n keys from novice-onboarding §7 (all keys, both languages, placeholders).
- [ ] Implement components and mount in chat empty state; run `pnpm --filter openfilm build:ui` and typecheck.
- [ ] Commit.

## Task 13: Integration verification

- [ ] `pnpm -r --workspace-concurrency=1 --if-present test` (or targeted suites) — all green.
- [ ] `pnpm typecheck` — all green.
- [ ] `pnpm build` — UI + shell build.
- [ ] Start `pnpm dev:desktop` (or Studio plus desktop) and verify with the Run skill / Playwright: Studio loads, Settings → Services shows models, readiness panel renders, no console errors.
- [ ] Run `node scripts/check-docs.mjs`, `openfilm models explain`, `openfilm inspect`, `openfilm manifest` on a synthetic project.
- [ ] Write `docs/superpowers/plans/2026-11-21-design-docs-landing-report.md` with what landed, test evidence, known gaps, and branch commit list.
