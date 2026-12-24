---
type: Changed
summary: "`dodd sync codex` reads a large Codex config faster."
---

## What changed
The pack's copy of the config reader collects the lines of a table in place, as the core's copy does, instead of
copying the list for every line. What it writes is the same.
