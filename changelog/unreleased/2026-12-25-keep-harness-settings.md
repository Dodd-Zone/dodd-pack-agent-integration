---
type: Fixed
summary: "The syncs no longer replace a settings file of Claude Code or Codex that they can't read with Dodd's entry alone"
---

## What changed

- `claude-sync`, `codex-sync` and attach count only a missing file as empty. A file that is there and can't be read, is not valid JSON (an empty file too) or holds no JSON object is left as it is; the message names it and what to do. The rest of the run still goes on, and the run ends as not done. `--undo` writes nothing at all in that case.
- A byte order mark at the start of such a file is read normally.
- A file that was written by another program since it was read is not written over.
- A file that isn't UTF-8 is refused too, and so is a value of the wrong type, also in the workspace's `.claude/settings.json`.
- A `config.toml` in which something is left open (a string, a table header, a multi-line string or a list) is refused, named and left alone; with other faults your own lines all stay as they are and only Dodd's entries are added or changed.
- A rewritten file keeps its rights. An earlier sync may have changed them: on Linux and macOS, set `.claude.json` and `config.toml` to `chmod 600` again.
- A damaged `dodd-attach.json` stops every write for that home. Dodd's own backups and record are written for the user alone.
