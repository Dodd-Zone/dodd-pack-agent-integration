# Agent integration

This pack sets up Claude Code, Codex and Antigravity homes for a Dodd workspace. It owns
three things:

- **Sync.** `dodd sync <claude-code|codex|antigravity>` and the core's sync scripts run this
  pack's `agent-sync` command while the pack is active. With the pack off
  or absent, the core's built-in copy runs. The two copies are the same code, so the home
  looks the same either way.
- **Uninstall.** `dodd sync <host> --uninstall` puts back what a home had before this pack
  first changed it.
- **Git checks.** Real Git hooks that hold for every harness and for a plain terminal.

## Sync

`src/codex-sync.mjs`, `src/claude-sync.mjs` and `src/agy-sync.mjs` are copies of the core's
scripts, with their libraries in `src/lib/`; the pack owns them now. Imports of core modules go
through `src/core.mjs`, which loads them from `DODD_CORE_ROOT`. Every flag, piece, exit code and
`--json` shape is the core's, documented in the core's `docs/codex.md`, `docs/antigravity.md`,
`docs/attach.md` and `docs/setup.md`.

The hooks that sync registers still run from the core (`plugins/dodd/hooks/`). The pack owns
their registration, not their code: the registered commands are byte for byte what the core
writes, so a Codex trust given to them stands.

Paths and a wrapped status line command are quoted with the rules of core 0.65
(`src/lib/command-quote.mjs`, a copy of the core's file). On an older core that differs from the
core's built-in copy only for a folder or a wrapped command with a special character, such as `$`, a
backtick or two percent signs. One form depends on the core: before 0.65, `statusline.mjs` runs a
wrapped command in `cmd.exe` on Windows, so there a command with `$` or a backtick keeps the
double quotes in which Git Bash fills them in.

## Skills

Attach (`--attach`, or `--only attach`; docs/attach.md in the core) links the workspace's skills
into a harness home: `<workspace>/.claude/skills/<name>` for Claude Code and
`<workspace>/.agents/skills/<name>` for Codex. The links go to the **approved copies**, never
to the working folders. `src/lib/attach.mjs` is a copy of the core's, taken after the
activation store landed; it asks the core's `approvedSkills` (docs/activation.md in the core)
and links each approved copy's folder. The pack checks no digests and approves nothing itself.

- **No approval state, or a damaged one:** no workspace skill is linked. The links Dodd made
  are removed, and one line says the skills are paused until the owner approves the current set.
- **An edit of a working skill:** it waits in Review, and the home keeps the approved version.
  The next sync after the owner approves it delivers it.
- **Uninstall** detaches a home the pack attached, so its skill links go. The user's own skills
  stay.

The Antigravity plugin holds the core's own plugin skills (release bytes), as before; from core 0.67 the
skills of `dodd-maintainer` too, when the workspace enables that plugin.

From core 0.67 a workspace holds its own copy of Dodd's rules, `.claude/rules/dodd-core.md`. Codex and
Antigravity do not load that file by themselves, so the generated `AGENTS.md` includes it.

**Known difference.** A session started *inside* the workspace loads
`.claude/skills` and `.agents/skills` from the working files itself; Dodd does not deliver
those and cannot hold them at the approved version. Dodd reports the difference (session start,
Review, doctor).

## Uninstall

Before the first apply that changes a home, the pack records what the home has:

| Harness | Recorded and put back |
| --- | --- |
| Codex | `[mcp_servers.dodd]` and its sub-tables in `config.toml`; the Dodd handlers in `hooks.json` (commands naming `codex-hook.mjs`); whether the home was attached |
| Claude Code | `mcpServers.dodd` in `.claude.json`; `statusLine` in `settings.json`; claude-sync's undo copies under `state/`; whether the config dir was attached |
| Antigravity | the plugin folder `<home>/config/plugins/dodd` (a copy, or "there was none") |

`dodd sync <host> --uninstall` (or `agent-sync <host> --uninstall`, with the same home flags
as sync: `--codex-home`, `--claude-config-dir`, `--claude-json`, `--agy-home`) puts exactly
those back. A status line that the user chose after the first sync stays. Everything else
stays, too: the user's own tables and keys, third-party hooks, skills, enabled plugins and
edits made since. Each file is written back in its own layout
(line endings, JSON indent, trailing newline), recorded with the prior state. A file that did
not exist before and holds nothing else is removed. A home that the pack attached is detached
(attach's `--detach` removes only what it added, and puts back your own values under the same
keys, kept in `<home>/dodd-attach-before.json` meanwhile). A home that was attached before stays
attached. Add `--check` to see whether anything would change (exit 1 when it would), or
`--dry-run` to list it. A home the pack never changed has no record, and uninstall leaves
it alone.

The records are in `<workspace>/.dodd/packs/agent-integration/registrations.json` (version 1),
with copies of earlier plugin folders beside it under `prior/`. A home's record is kept until
its uninstall: a second sync does not overwrite it.

Not put back:

- the workspace `AGENTS.md`, which is the workspace's own file;
- a `project_doc_max_bytes` set with `--raise-cap`, which is an explicit choice.

**Turning the pack off** needs no uninstall. The core's built-in sync takes over and finds the
same registration current. To put a home back as it was before the pack's first sync, run
`--uninstall` for it before removing the pack. Remove the Git checks too (below): they are
the pack's, not a home's.

## Git checks

Two hooks, `pre-commit` and `pre-push`, run `bin/git-check.mjs`:

- **pre-commit** refuses staged additions that look like a secret. It uses the leak scan's
  secret rules (token shapes, private-key blocks) and the pack's own in
  `src/secret-rules.mjs`: Anthropic, OpenAI, Google, Stripe, GitLab, npm, Hugging Face and
  Telegram keys, Slack webhooks, AWS session keys and PGP private keys. Values that look like
  placeholders (a run of x or 0, "example", "your") pass. Only added lines are read, and the
  finding is shown masked.
- **pre-push** refuses an update or delete of a protected branch. The list is the git guard's:
  `main` of the core repository, profiles' `protectedBranches` and `DODD_PROTECTED_BRANCHES`.
  Tags pass.

`DODD_GIT_CHECKS=0` skips the checks for one command, and `git --no-verify` skips every hook.
The checks fail open, and the installed hook decides this by itself. If the checker file is
gone (the pack moved or was removed), node is missing or the core cannot be loaded, the
operation goes through with a note, and a chained hook still runs. `DODD_GIT_CHECKS=0` is read
by the hook too, so it works without the pack.

**Running the command.** `agent-sync` is the pack's command, not a program on your PATH. Run
it with node, giving it the core:

```
DODD_CORE_ROOT=<core> node <pack>/bin/agent-sync.mjs git-checks [--repo <dir>] [--check | --dry-run] [--uninstall] [--json] --ws <workspace>
```

In PowerShell, set `$env:DODD_CORE_ROOT = "<core>"` first. `<core>` is the core folder that
`start.bat` names (`DODD_CORE`).

**Where they go:**

- **The workspace repository: by default.** A full sync (`dodd sync <host>` with no `--only`)
  sets them up and prints one line on stderr. `agent-sync git-checks --uninstall` turns them
  off; later syncs then leave them off until `agent-sync git-checks` turns them on again.
- **A project repository: only by its opt-in,** `agent-sync git-checks --repo <dir>`.
  `--uninstall --repo <dir>` removes them and drops the opt-in.

**An existing hook keeps working:**

- **A hook manager is left in control.** A repository whose `core.hooksPath` is set (husky
  and the like) gets nothing. The result says why and gives the command to call from the
  manager to run the checks.
- **A hook already in the hooks folder is chained.** This covers a plain script, lefthook or
  pre-commit.com. The hook is renamed to `<hook>.dodd-prior` and runs after the checks pass,
  with the same arguments and input. Uninstall renames it back, byte for byte. A manager that
  later reinstalls itself (`lefthook install` moves a foreign hook to `.old`) shows as a
  conflict in `--check`; after uninstall, remove any `<hook>.dodd-prior` left beside it. If both a
  foreign hook and a `.dodd-prior` file exist, the result is a conflict and nothing is
  changed.

`agent-sync git-checks` with no `--repo` covers the workspace and every opted-in repository.
`--check` exits 1 on drift, for example a moved core or an edited hook. `--dry-run` lists the
changes and `--json` prints the result.

## Support

| | Claude Code | Codex | Antigravity |
| --- | --- | --- | --- |
| Windows | sync, uninstall | sync, uninstall | sync (plugin), uninstall |
| Linux | the same, in CI | the same, in CI | the same, in CI |
| WSL | unverified | unverified | unverified |
| macOS | unverified | unverified | unverified |

Git checks do not depend on the harness. They hold for any process that runs `git`, including
Codex, which has no tool guard. The self-tests use fake hosts: a stand-in `codex` and
temporary homes. Live hosts are not started.
