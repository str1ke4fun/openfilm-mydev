---
'openfilm': minor
---

A project's plan in `.film/plan.json` (`openfilm.plan/0`): the agent writes what it means to do to the film, the
`openfilm plan` command reads, checks, answers and decides it on the host's side, and the desktop chat shows it as a
card above the composer — questions answered in the card, approve / ask for changes / reject recorded as host
decisions, and the agent sent on with the plan's own message once approved (SPEC-023, M1–M2). The card folds to one
line while the running turn asks a question or a permission, warns when the plan no longer matches the film, and
draws nothing with `OPENFILM_PLAN_CARD=0`.
