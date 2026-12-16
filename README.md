# Dodd agent-integration pack

Sets up Claude Code, Codex and Antigravity homes for a Dodd workspace: the `dodd sync <host>` command, an `--uninstall` that puts back what each home had before, and Dodd's Git checks (on by default in the workspace, opt-in per project repository). See [docs/agent-integration.md](docs/agent-integration.md).

## Requirements

Node.js 24 or newer and a Dodd core in `>=0.60.0 <0.62.0` (`dodd.pack.yaml` `host.core`; tested on core 0.60.0 and a core 0.61 development build). The upper bound stays below 0.62 because the copied sync code imports core internals (`x-core-internals`).

## Install

1. Clone this repository beside the workspace (for example `../packages/dodd-pack-agent-integration`:
   `git clone https://github.com/Dodd-Zone/dodd-pack-agent-integration.git`) and check out the release tag `v0.2.0`.
2. Add its `modules` folder to the workspace's `dodd.config.yaml`:

   ```yaml
   moduleRoots:
     - ../packages/dodd-pack-agent-integration/modules
   ```

3. Run `dodd sync codex` (or `claude-code`, `antigravity`) as before. The core hands the work to this pack.

The pack has no dependencies of its own; it uses the core's.

## Remove

1. Remove the Git checks: `DODD_CORE_ROOT=<core> node <pack>/bin/agent-sync.mjs git-checks --uninstall --ws <workspace>` (the workspace and every opted-in repository). If you skip this, the hooks find the checker gone and let every commit through with a note.
2. Run `dodd sync <host> --uninstall` for each home you synced, to put it back as it was before the pack's first sync.
3. Remove the `moduleRoots` line.

Turning the pack off without uninstalling is fine: the core's built-in sync takes over and keeps the same registration.

## Development

```
DODD_CORE_ROOT=<core checkout> node scripts/selftest.mjs
```

## Contributing and security

Contributions are welcome. Read the [contributing guide](https://github.com/Dodd-Zone/.github/blob/main/CONTRIBUTING.md)
first: pull requests go to `main`, small and with one purpose. Report security problems
privately, as described in the [security policy](https://github.com/Dodd-Zone/.github/blob/main/SECURITY.md),
not in a public issue. Everyone taking part follows the
[code of conduct](https://github.com/Dodd-Zone/.github/blob/main/CODE_OF_CONDUCT.md).

## License

MIT. See [LICENSE](LICENSE). Copyright (c) 2026 Dodd contributors.
