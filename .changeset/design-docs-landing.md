---
'openfilm': minor
'@openfilm/desktop': minor
---

Media providers are flat connections (`id + api + baseURL + models[] + key`) with
capability matching, ordered routes and a visible fallback; a task a provider
accepted is never resubmitted elsewhere. `openfilm models list|explain`,
`openfilm inspect`, `openfilm manifest` and `openfilm look --json` expose the
same information to agents. The desktop app reads and writes DSH's providers
through an OpenFilm overlay, keeps its keys sealed, and shows a readiness panel
before the first message when no agent is connected.
