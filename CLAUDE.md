# CLAUDE.md

Guidance for agents working in this repository.

## 1. What this project is

OpenFilm is an open-source AI video agent. This checkout is a custom fork based on OpenFilm 0.4.0 (commit `715c3a6`). It is developed from WSL but packaged on Windows, so some build and release steps must run on the Windows side.

## 2. Common commands

| Command | Purpose |
| --- | --- |
| `pnpm install` | Install workspace dependencies |
| `pnpm dev` | Start OpenFilm Studio in development |
| `pnpm dev:desktop` | Start the desktop app |
| `pnpm test` | Run every workspace test suite |
| `pnpm typecheck` | Type-check every workspace package |
| `pnpm build` | Build Studio UI and the desktop shell |
| `pnpm check:docs` | Check document links, IDs, and index coverage |
| `pnpm audit:public` | Check for public-release risks |
| `pnpm check:pack` | Validate package contents |

Run `node --test <file>` for a single Node ESM test file. Tests live beside the module they cover.

## 3. Directory map

- `apps/desktop/` — Electron main process, shell, setup, and desktop IPC.
- `packages/openfilm/` — the film format, Studio server/UI, and the `openfilm` CLI.
- `packages/shared/` — code shared between the desktop app and the package.
- `skills/openfilm/` — the product skill shipped with the app.
- `patches/` — frozen source patches; build inputs, not documentation.
- `setup/` — delivery scripts (for example `setup/preflight.ps1`); build inputs.
- `docs/superpowers/` — specs, plans, research, and templates; start at `docs/superpowers/README.zh-CN.md`.
- `docs/ops/` — delivery and operations documents: release notes in `docs/ops/releases/`, developer SOP in `docs/ops/dev-sop.zh-CN.md`.
- `docs/assets/` — logos, buttons and preview images referenced by the root READMEs.
- `scripts/` — repository tooling, including `scripts/check-docs.mjs`.

## 4. Superpowers workflow

1. **Brainstorm** the problem, boundaries, and non-goals first.
2. **Spec**: write `docs/superpowers/specs/YYYY-MM-DD-<topic>-design.zh-CN.md` with `id`, `type`, `status`, `date`, and `related` frontmatter. Register any new requirement as `R-xxx` in SPEC-000 §8.
3. **Plan**: write `docs/superpowers/plans/YYYY-MM-DD-<feature>.md` naming the spec, tasks, and verification commands.
4. **Worktree**: create an isolated worktree under `.worktrees/<branch>` before changing code.
5. **TDD**: write the failing test first, then implement, then verify.
6. **Review**: run tests, typecheck, and `pnpm check:docs` before claiming success.

Research and retrospectives go to `docs/superpowers/research/` with an `RES-xxx` ID. Every new document must be registered in `docs/superpowers/README.zh-CN.md`.

## 5. Branches and worktrees

- `origin` is the upstream repository (`openfilm/openfilm`); `mydev` is this fork (`str1ke4fun/openfilm-mydev`). `main` (`715c3a6`) is the upstream 0.4.0 baseline; `dev` is the fork's integration line (use the current `dev` HEAD as the baseline; sync the root checkout to it rather than keeping a stale detached HEAD). Feature branches start from local `dev` and are published to `mydev`.
- Every `feat/R-xxx-*` and `fix/R-xxx-*` branch starts from local `dev`: `git -C <repo> worktree add .worktrees/<branch> -b <branch> dev`.
- One worktree checks out one branch. Confirm with `git -C <worktree> rev-parse --abbrev-ref HEAD` before working; a detached HEAD is not a branch to commit on.
- Merge back with `--no-ff` once the gates pass: `pnpm check:docs`, the touched tests, `pnpm typecheck`, `pnpm check:pack` for packaging changes, and a changeset for user-visible changes.
- Numbering is global. Pick the next free `R-xxx` / `SPEC-xxx` / `RES-xxx` against `dev` before writing. On a collision, renumber the unmerged line first, then merge, updating frontmatter, `related`, the README index, and SPEC-000 §8 together.
- Confirm the baseline tests pass before starting work.

## 6. Release constraints

- `patches/` is a build input; `setup/` is copied into the delivery bundle.
- `.github/workflows/custom-release.yml` reads `docs/ops/releases/`. If those paths move, update the workflow in the same change.
- Keep version numbers consistent across `apps/desktop/package.json`, the git tag, and the release notes.

## 7. Documentation constraints

- Chinese documents use the `*.zh-CN.md` suffix; code and comments are English.
- Never commit keys or secrets.
- `pnpm check:docs` must pass: every internal link resolves, IDs are unique, and every spec/research document is listed in the index.
- Design documents do not change code directly; code changes go through branches or `patches/`.

## 8. Common pitfalls

- pnpm is slower on `/mnt/d`; prefer targeted test commands while iterating.
- Windows packaging and WSL development share the same checkout.
- Do not commit `.dev/`, `.pnpm-store/`, `node_modules/`, or `.tmp-esbuild.exe`.

## 9. Language and audit

`pnpm audit:public` treats Chinese text in files that are not `*.zh-CN.md` as a public-release risk. New navigation and instruction files should be English by default; Chinese content belongs in `*.zh-CN.md` files.
