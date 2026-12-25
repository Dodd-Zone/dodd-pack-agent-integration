---
type: Fixed
summary: "Your own settings under Dodd's keys survive: Codex's config.toml stays valid, and detach puts back what was there before"
---

## What changed

- **Codex, `config.toml`:** when `mcp_servers` or `shell_environment_policy` is written on one line (`mcp_servers = { ... }`), sync added a second table and Codex could no longer read the file. Sync now stops and says how to write it.
- **Codex, your own keys under `[mcp_servers.dodd]`:** a list over several lines, for example `enabled_tools`, is kept whole, and so is the approval of each tool (`[mcp_servers.dodd.tools.<name>]`).
- **Detach and uninstall:** a variable, plugin or marketplace of your own that attach had replaced comes back. Attach keeps the earlier values in `dodd-attach-before.json` in the same home, readable for you alone. Homes that were attached with an earlier version have no such note: there the key is removed, as before.
- An attach that was cut off halfway can be taken back: the record is written first, and removed last on detach.
- The check before a commit reads renamed files, too.
