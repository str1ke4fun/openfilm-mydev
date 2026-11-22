---
'openfilm': patch
---

Fix five defects found in the dev-commit patrol: a graded copy's source offset surviving into the original file, a
saved bundle's @keyframes rename collision, a recycle-bin item named item.json overwriting itself, a malformed
covers.json failing the cover route, and a cover export silently ignoring a requested bitrate. The public audit also
skips worktrees and symlinked folders again.
