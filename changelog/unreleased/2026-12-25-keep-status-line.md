---
type: Fixed
summary: "Your own status line in Claude Code survives an uninstall and a move of the core"
---

## What changed

- `--uninstall` and `--undo` leave a status line alone that you chose after the sync. Only Dodd's own is taken back. That also holds when a later sync has wrapped your new one.
- When the core moves to another folder, the status line that Dodd's one wraps goes along, and the copy for `--undo` stays the one of yours.
- Two syncs that run at the same time no longer lose the record of one home, which its uninstall needs. The same goes for two repositories that you opt in to the commit checks at once.
- Two runs that set up the commit checks in one repository at the same time could replace your own Git hook with Dodd's, and a commit then never ended. Your hook is kept now.
