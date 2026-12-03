---
'@openfilm/desktop': minor
---

The first run finds what this computer has: the chat scans for DeepSeek Harness, Claude Code, Codex, WorkBuddy and
Qoder, then opens a setup wizard that takes a baseURL, model and key and writes them where the chosen agent reads
them — DSH's OpenFilm overlay, OpenFilm's own key, or Claude Code's and Codex's own configuration — with a backup,
a conflict check and a test request. The wizard can also ask the provider's address for its model list, so the model
is picked instead of typed, and records whether a DSH model reads pictures. WorkBuddy and Qoder are detected and use
OpenFilm's own key. The scan is also read-only for the branch launcher (`harness-scan.mjs --json`, `OPENFILM_SETUP`).
