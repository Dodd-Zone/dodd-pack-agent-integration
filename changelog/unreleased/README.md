# Unreleased changelog fragments

Each pull request adds one file here, `<YYYY-MM-DD>-<short-slug>.md`, and never
edits `CHANGELOG.md`. The release step folds every fragment into `CHANGELOG.md`
and `changelog/<version>.md`, then deletes them.

```markdown
---
type: Added # Added | Changed | Fixed | Security | Removed
summary: "One line on the impact for the owner or operator."
---

## What changed
Optional detail for the release notes.

## Upgrade steps
<!-- Optional. Before / Automatic / After / Optional / Verify bullets. -->
```
