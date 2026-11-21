# Design Docs Landing — Delivery Report

> Branch: `feat/design-docs-landing` (worktree `.claude/worktrees/feat+design-docs-landing`)
> Base: `715c3a6` (= `origin/main`). The uncommitted fixes in the main checkout were not read, merged, or touched.
> Date: 2026-11-21
> Plan: [`2026-11-21-design-docs-landing.md`](./2026-11-21-design-docs-landing.md)

## What landed (by requirement)

| Requirement | Landed | Where |
| --- | --- | --- |
| R-509 media providers, capability routing | Flat provider contract (`id + api + baseURL + models[] + key`), `toCapabilities`/`match`, ordered routes, visible fallback, accepted guard, `providers.json` v2 with v1 migration | `packages/openfilm/studio/server/providers/media/**`, `keys.mjs`, `providers/index.mjs`, `get.mjs` |
| R-509 CLI / agent surface | `openfilm models list`, `openfilm models explain`, `openfilm get --via/--model/--fallback/--max-cost/--privacy` | `src/models-cli.mjs`, `studio/client.mjs`, `bin/openfilm.mjs` |
| R-502 harness providers in the app | DSH `--dump-config` read, `--patch` overlay write (full provider map), catalog match/apply, sealed keys, launch args/env, `desktop:harness:*` IPC, and a Providers dialog in the readiness panel (read, apply built-in, test, set key) | `apps/desktop/src/harness-{profile,keys,catalog,ipc}.mjs`, `resources/providers.catalog.json`, `main.mjs`, `agents.mjs`, `local-agents-ipc.mjs`, `preload.cjs`, `shell/bridge.ts`, `chat/src/components/HarnessProviders.tsx` |
| R-507 built-in provider one-step setup | `providers.catalog.json`, catalog precedence (`providerId` → `baseURL+model` → default), save with `applyCatalog` | `harness-catalog.mjs`, `harness-ipc.mjs` |
| R-505 key safety | Keys sealed through the app's `seal`/`unseal`, only `keyStatus`/`last4` returned, `redact()` in errors/diagnostics | `harness-keys.mjs`, `harness-profile.mjs` |
| R-506/R-508 multi-harness states | `absent/found/cli-broken/needs-login/profile-missing/provider-missing/key-missing/model-invalid/testing/ready/failed`, each with `stage/cause/evidencePath/nextActions` | `setup-status.mjs`, `harness-profile.mjs` |
| R-501 first run without a tutorial | Readiness panel in the chat empty state: one row per agent, one next action, “Later” persists, no blocking modal | `apps/desktop/chat/src/components/ReadinessPanel.tsx`, `InlineRecovery.tsx`, `App.tsx`, i18n |
| R-504 novice recovery | `what / why / next / where` block reused by the readiness rows | `InlineRecovery.tsx` |
| R-403 setup bundle | `release.json`, `SHA256SUMS.txt`, `setup/`, release notes, bundled catalog; `setup/preflight.ps1` implements the read-only contract | `apps/desktop/scripts/release-bundle.mjs`, `release.mjs`, `setup/` |
| R-503 clip perception P0 | `inspect` (L0/L1), role inference, sha256/duplicates, `manifest --write/--check`, `look --json` with overlap/out-of-range/missing-media/source-audio-dropped/reference-used/music-not-analyzed/synthetic-disclosure | `packages/openfilm/src/{inspect,manifest,look-json}.mjs`, `look.mjs`, `bin/openfilm.mjs` |
| Workspace spec | Specs/research/plans index, frontmatter, link checker, `CLAUDE.md`, `AGENTS.md`, `.gitignore` | `docs/superpowers/**`, `scripts/check-docs.mjs`, `CLAUDE.md`, `AGENTS.md` |

## Verification evidence

Run from a `/tmp` export of the branch (`/mnt/d` is a slow drvfs mount; the same tests are ~3× slower there).

| Check | Command | Result |
| --- | --- | --- |
| Media/clip/route suites | `node --test` over `providers/media/**`, `providers-flat`, `index`, `keys`, `keys-v2`, `get-route`, `models-cli` | **146/146 pass** |
| Clip perception | `node --test src/{inspect,manifest,look-json}.test.mjs` | **13/13 pass** |
| Existing look | `node --test src/look.test.mjs` | **25/25 pass** (Chromium installed) |
| New desktop tests | `node --test apps/desktop/src/{harness-*,setup-*}*.test.mjs apps/desktop/scripts/release-bundle.test.mjs` | **48/48 pass** |
| Desktop suite | `node --test` all `src/*.test.mjs` and `scripts/*.test.mjs` except the two environment-bound files below | **571/575 pass, 4 skipped, 0 fail** |
| Typecheck | `pnpm --filter openfilm typecheck`; `pnpm --filter @openfilm/desktop typecheck` | both **exit 0** |
| Build | `pnpm --filter openfilm build:ui`; `pnpm --filter @openfilm/desktop build:shell` | both **exit 0** |
| Docs | `node scripts/check-docs.mjs`; `pnpm test:docs` | **11 documents, 28 links, 0 errors**; 8/8 tests |
| CLI smoke | `inspect assets/a.mp4 --json`; `manifest . --write/--check`; `models list`; `models explain image --refs 6`; `look --json` | all ran; JSON shapes as specified |
| End-to-end flat provider | mock HTTP gateway + `openfilm get image --via gateway --model image-v1 --out hero` | exit 0; `assets/image/hero.png` landed; the gateway saw `POST /v1/image` with the key |
| Dev (actual app) | Electron via Playwright, clean `HOME`/`PATH` (no agent CLIs) | project created; readiness panel rendered with OpenFilm/Claude Code/Codex rows; “Set up” opened Settings → Agents; “Later” dismissed and stayed dismissed after reload; “Providers” opened the harness dialog and showed the `no-harness` recovery |

Screenshots: `/tmp/openfilm-shots/01-app.png` (launch), `05-clean-project.png` (readiness panel), `06-settings-agents.png` (Set up), `07-dismissed.png` (after Later).

## Known gaps / deferred (honest list)

1. **Harness provider UI is in the chat, not Settings.** The readiness panel's “Providers” opens a dialog that reads DSH's effective providers, applies the built-in catalog to the OpenFilm overlay, tests a provider and stores a sealed key. Settings → Agents → DSH Providers itself is not added (the existing Settings still handles agent accounts); the backend, IPC and preload are all in place for it.
2. **Provider/model capability UI** (settings capability rows, reorderable candidates, model badges) is not built; the backend and `models list/explain` are.
3. **Project route override** is read (`.film/settings.json` `mediaRoutes`) but there is no Settings control that writes it.
4. **Clip P1/P2**: `inspect --shots/--quality` accept the flags but do not compute shots/quality; no ASR/beat analysis, so `synthetic-disclosure` and `music-not-analyzed` only work from existing manifests/VTTs/caches; coverage is preserved, not computed.
5. **PowerShell** is unavailable in this environment, so `preflight.ps1` is statically tested (switches, read-only cmdlets, exit codes, no secret output) and its logic is mirrored in `setup-status.mjs`; it was not executed on Windows.
6. **Two desktop test files are environment-bound**: `chat-audio-ui.test.mjs` (Vite dep-scan/Playwright server race) and `pi-agent.test.mjs` (sandbox networking). Both also fail/hang on the untouched base commit; neither touches this branch's files.
7. **Full openfilm suite** has two Playwright-heavy flakes under load (`studio/canvas-warm.test.mjs`, `studio/server/clip-export-regressions.test.mjs`); each passes when rerun alone (the caption-position case also fails on the untouched base). On the slow `/mnt/d` mount, `get.test.mjs`'s CLI-listing case fails in its Studio-quit `fetch` for the same reason; the base commit fails identically from `/mnt/d` and passes from `/tmp`.
8. `docs/release-notes.md` is absent, so the bundle omits notes until the release pipeline supplies them (the helper warns).
9. The workspace reorg did not move brand assets (`docs/assets/`) because that would break 24 root README image links outside this branch's scope; research docs that were only in the main checkout were not copied.
10. **Project route override UI** is not built; `.film/settings.json` `mediaRoutes` is read by the resolver.
11. **Model/provider capability UI** (the Settings rows with badges and reorderable candidates) is not built; `models list/explain` covers the same information for agents.

## Commit history caveat

The clip-perception files were staged by their workstream at the same moment another shared-worktree commit ran, so they landed in `d604394` (`feat(desktop): harness keys, catalog, IPC and DSH launch`) rather than a separate `feat(clip)` commit. History was not rewritten; the content and tests are intact.

## How to review / run

```sh
git switch feat/design-docs-landing
pnpm install
pnpm typecheck
pnpm --filter openfilm test        # ~20 min; two known flakes noted above
pnpm --filter @openfilm/desktop test
pnpm build
node scripts/check-docs.mjs
node packages/openfilm/bin/openfilm.mjs models explain image --inputs text,image --refs 6
```

The app: `pnpm dev:desktop` (needs Electron; `node apps/desktop/node_modules/electron/install.js` if `dist/` is missing).
