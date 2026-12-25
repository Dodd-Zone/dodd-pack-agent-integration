---
type: Fixed
summary: "Your own settings under Dodd's keys survive: Codex's config.toml stays valid, and detach puts back what was there before"
---

## What changed

- **Codex, `config.toml`:** when `mcp_servers` or `shell_environment_policy` is written on one line (`mcp_servers = { ... }`), sync added a second table and Codex could no longer read the file. Sync now stops and says how to write it.
- **Codex, `config.toml` with Windows line endings and no line break at the end:** after a change at the end of the file, Codex could no longer read it. It can now.
- **Codex, your own keys under `[mcp_servers.dodd]`:** a list over several lines, for example `enabled_tools`, is kept whole, and so is the approval of each tool (`[mcp_servers.dodd.tools.<name>]`).
- **Detach and uninstall:** a variable, plugin or marketplace of your own that attach had replaced comes back. Attach keeps the earlier values in `dodd-attach-before.json` in the same home. On macOS and Linux only you can read it; on Windows it has the rights of its folder, like `settings.json`. Homes that were attached with an earlier version have no such note: there the key is removed, as before.
- **After a rollback:** the detach of an older version doesn't put your own values back. Detach with this version first, or take them from `dodd-attach-before.json` before you attach again.
- An attach that was cut off halfway can be taken back, the first one and every later one. When another program writes your settings at the same moment, attach or detach stops and asks you to run it again.
- Detach stops when it can't find its keys because the table was written another way since. It says how to write it, and your earlier values stay noted.
- The check before a commit reads renamed files, too.
