---
type: Fixed
summary: "The syncs no longer replace a settings file of Claude Code or Codex that they can't read with Dodd's entry alone"
---

## What changed

- `claude-sync`, `codex-sync` and attach count only a missing file as empty. A file that is there and can't be read, is not valid JSON (an empty file too) or holds no JSON object is left as it is; the message names it and what to do. The rest of the run still goes on, and the run ends as not done. `--undo` writes nothing at all in that case.
- A byte order mark at the start of such a file is read normally.
- A file that was written by another program since it was read is not written over.
