---
type: Fixed
summary: "The support table is exact — the Git checks work with every agent, and WSL is not tested."
---

## What changed

- The table listed the Git checks for Codex only. They are Git hooks and hold for every agent and for a plain terminal.
- CI runs on Linux and Windows, not in WSL.
- Install: `dodd packs install <id> --yes` adds the pack to `moduleRoots` itself since Dodd 0.66.1.
