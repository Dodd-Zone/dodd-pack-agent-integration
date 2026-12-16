<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
  <img src="docs/assets/banner-light.svg" width="100%" alt="Dōdd Agent integration pack: set up Claude Code, Codex and Antigravity for your workspace, and put them back. Install with dodd packs install agent-integration.">
</picture>

<p>
  <a href="https://github.com/Dodd-Zone/dodd"><b>Dōdd core</b></a> ·
  <a href="#install"><b>Install</b></a> ·
  <a href="docs/agent-integration.md"><b>Docs</b></a> ·
  <a href="https://github.com/Dodd-Zone/dodd-pack-agent-integration/tags"><b>Releases</b></a> ·
  <a href="CHANGELOG.md"><b>Changelog</b></a> ·
  <a href="https://dodd.zone"><b>Website</b></a>
</p>

<a href="https://github.com/Dodd-Zone/dodd-pack-agent-integration/actions/workflows/ci.yml"><img alt="CI status" src="https://img.shields.io/github/actions/workflow/status/Dodd-Zone/dodd-pack-agent-integration/ci.yml?branch=main&style=flat-square&label=ci"></a>
<a href="https://github.com/Dodd-Zone/dodd-pack-agent-integration/tags"><img alt="Latest release tag" src="https://img.shields.io/github/v/tag/Dodd-Zone/dodd-pack-agent-integration?sort=semver&style=flat-square&label=release"></a>
<a href="dodd.pack.yaml"><img alt="Supports Dōdd core 0.60 and 0.61" src="https://img.shields.io/badge/core-%3E%3D0.60%20%3C0.62-5f6b69?style=flat-square"></a><!-- core range = host.core in dodd.pack.yaml: update this badge with the range -->
<a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/github/license/Dodd-Zone/dodd-pack-agent-integration?style=flat-square"></a>

</div>

An optional pack for [Dōdd](https://github.com/Dodd-Zone/dodd). It sets up Claude Code, Codex and
Antigravity homes for a Dōdd workspace: the `dodd sync <host>` command, an `--uninstall` that puts
back what each home had before, and Dōdd's Git checks (on by default in the workspace, opt-in per
project repository). See [docs/agent-integration.md](docs/agent-integration.md).

**Contents:** [What you get](#what-you-get) · [Install](#install) · [How it plugs in](#how-it-plugs-in) ·
[Remove](#remove) · [Development](#development) · [Contributing](#contributing-and-security)

## What you get

<table>
<tr>
<td width="50%" valign="top">
<img src="docs/assets/icons/sync.svg" width="40" alt=""><br>
<b><code>dodd sync &lt;host&gt;</code></b><br>
<sub>Registers the Dōdd MCP server, hooks and skills in a Claude Code, Codex or Antigravity home. With the pack off, the core's built-in copy of the same code runs.</sub>
</td>
<td width="50%" valign="top">
<img src="docs/assets/icons/undo.svg" width="40" alt=""><br>
<b>Put it back</b><br>
<sub><code>dodd sync &lt;host&gt; --uninstall</code> restores what a home had before the pack first changed it.</sub>
</td>
</tr>
<tr>
<td width="50%" valign="top">
<img src="docs/assets/icons/shield.svg" width="40" alt=""><br>
<b>Git checks</b><br>
<sub>Real Git hooks that hold for every harness and for a plain terminal: on in the workspace, opt-in per project repository.</sub>
</td>
<td width="50%" valign="top">
<img src="docs/assets/icons/agents.svg" width="40" alt=""><br>
<b>Approved skills only</b><br>
<sub>Attaching a home links the approved copies of the workspace's skills, never the working folders.</sub>
</td>
</tr>
</table>

## Install

> [!IMPORTANT]
> You need Node.js 24 or newer and a Dōdd core in `>=0.60.0 <0.62.0` (`host.core` in
> [`dodd.pack.yaml`](dodd.pack.yaml); tested on core 0.60.0 and on a 0.61 build before the 0.61.0 release). The
> upper bound stays below 0.62 because the copied sync code imports core internals
> (`x-core-internals`).

Pick it when `setup` offers the catalog packs (`--packs agent-integration`), or add it later. With
the dashboard stopped:

```bash
dodd packs install agent-integration         # shows what it would install; changes nothing
dodd packs install agent-integration --yes   # installs its newest release that fits the core
```

Add the line it prints to `moduleRoots` in the workspace's `dodd.config.yaml`
(`- ../packages/dodd-pack-agent-integration/modules`). Then run `dodd sync codex` (or `claude-code`,
`antigravity`) as before: the core hands the work to this pack. The pack has no dependencies of its
own; it uses the core's.

<details>
<summary><b>Install from a clone</b></summary>

<br>

1. Clone this repository beside the workspace (for example `../packages/dodd-pack-agent-integration`:
   `git clone https://github.com/Dodd-Zone/dodd-pack-agent-integration.git`) and check out the release
   tag `v0.2.1`.
2. Add its `modules` folder to the workspace's `dodd.config.yaml`:

   ```yaml
   moduleRoots:
     - ../packages/dodd-pack-agent-integration/modules
   ```

3. Run `dodd sync codex` (or `claude-code`, `antigravity`) as before. The core hands the work to this pack.

</details>

## How it plugs in

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/pack-dark.png">
  <img src="docs/assets/pack-light.png" width="100%" alt="Agent integration pack: dodd packs install agent-integration --yes, the core's gate, then its one contribution, the agent-sync command, and where it shows: dodd sync for claude-code, codex and antigravity, and, through its git-checks subcommand, Dōdd's Git checks in the workspace and opted-in repositories.">
</picture>

The pack has one contribution, the `agent-sync` command (`bin/agent-sync.mjs`). `dodd sync <host>`
and the core's sync scripts hand their work to it while the pack is active. It reads and writes the
harness homes and, through its `git-checks` subcommand, the workspace's Git hooks, with the local trust of a command you run, and loads
the core modules it needs through `src/core.mjs` (`DODD_CORE_ROOT`).

## Remove

1. Remove the Git checks: `DODD_CORE_ROOT=<core> node <pack>/bin/agent-sync.mjs git-checks --uninstall --ws <workspace>`
   (the workspace and every opted-in repository). If you skip this, the hooks find the checker gone
   and let every commit through with a note.
2. Run `dodd sync <host> --uninstall` for each home you synced, to put it back as it was before the
   pack's first sync.
3. Remove the `moduleRoots` line.

> [!TIP]
> Turning the pack off without uninstalling is fine: the core's built-in sync takes over and keeps
> the same registration.

## Development

```
DODD_CORE_ROOT=<core checkout> node scripts/selftest.mjs
```

Each pull request adds a changelog fragment, `changelog/unreleased/<YYYY-MM-DD>-<slug>.md` (see
`changelog/unreleased/README.md`), and never edits `CHANGELOG.md`. The images in this README are
built from [docs/assets/src](docs/assets/src/README.md).

## Contributing and security

Contributions are welcome. Read the [contributing guide](https://github.com/Dodd-Zone/.github/blob/main/CONTRIBUTING.md)
first: pull requests go to `stage`, small and with one purpose. Report security problems
privately, as described in the [security policy](https://github.com/Dodd-Zone/.github/blob/main/SECURITY.md),
not in a public issue. Everyone taking part follows the
[code of conduct](https://github.com/Dodd-Zone/.github/blob/main/CODE_OF_CONDUCT.md).
Questions and bugs go to [issues](https://github.com/Dodd-Zone/dodd-pack-agent-integration/issues).

## License

MIT. See [LICENSE](LICENSE). Copyright (c) 2026 Dodd contributors.

<div align="center">
<br>
<sub><a href="https://dodd.zone">dodd.zone</a> · A pack for the <a href="https://github.com/Dodd-Zone/dodd">Dōdd core</a> · Works with Claude Code, Codex and Antigravity · MIT licensed</sub>
</div>
