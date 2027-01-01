# Changelog

Agent-integration pack (`Dodd-Zone/dodd-pack-agent-integration`). Each release has its details and upgrade steps in `changelog/<version>.md`.

## Unreleased

## 0.3.3 (2027-01-04)

- **Changed:** Works with Dodd core 0.67 — Codex and Antigravity get Dodd's rules and skills the way that core keeps them.
- **Fixed:** The support table is exact — the Git checks work with every agent, and WSL is not tested.
- **Fixed:** The Git check before a commit lets full-length placeholders of keys through with Dodd 0.66.3 too, and names each key once.

### Upgrade notes

See `changelog/0.3.3.md` for the steps (Before, Automatic, After, Optional, Verify).

## 0.3.2 (2026-12-25)

- **Fixed:** The syncs no longer replace a settings file of Claude Code or Codex that they can't read with Dodd's entry alone
- **Fixed:** Your own settings under Dodd's keys survive: Codex's config.toml stays valid, and detach puts back what was there before
- **Fixed:** Your own status line in Claude Code survives an uninstall and a move of the core

### Upgrade notes

None.

## 0.3.1 (2026-12-24)

- **Changed:** Support Dodd 0.66.x — host.core is >=0.60.0 <0.67.0. The minimum core version is unchanged.
- **Changed:** `dodd sync codex` reads a large Codex config faster.

### Upgrade notes

None.

## 0.3.0 (2026-12-23)

- **Changed:** Supports core 0.60 to 0.65, and quotes command arguments with the same rules as core 0.65.
- **Security:** A manual CI run tests only a released core: core-ref must be a vX.Y.Z tag.
- **Security:** Pin CI actions to reviewed commits so moving a version tag cannot change what runs.
- **Changed:** The README is a landing page: banner, how-it-plugs-in diagram, install with dodd packs install, live status badges.
- **Changed:** The README has a new banner with the green and platinum logo, and a version of it for phones.
- **Changed:** The README shows its pictures in dark only, like the app.

### Upgrade notes

See `changelog/0.3.0.md` for the steps (Automatic, After, Optional, Verify).

## 0.2.1 (2026-12-16)

- **Changed:** Supports core 0.61: `host.core` is now `>=0.60.0 <0.62.0` (was `>=0.60.0 <0.61.0`), so the pack stays active on core 0.60.x and 0.61.x. No code changed: of the core modules the pack imports, only `versions.mjs` changed, and the two functions the pack uses from it are unchanged.

### Upgrade notes

See `changelog/0.2.1.md` for the steps (Before, Verify).

## 0.2.0 (2026-12-15)

- **Changed:** First public release, from the Dodd-Zone organization: `host.core` is now `>=0.60.0 <0.61.0` (was `>=0.51.0 <0.53.0`), tested on core v0.60.0. CI uses hosted runners and an anonymous core checkout; the repository starts from one snapshot commit. No command, flag or behaviour changed.
- **Removed:** `scripts/check-moves.mjs` and `scripts/moves.json`: they compared `src/` with the core's old history, which the public repository does not carry.

### Upgrade notes

See `changelog/0.2.0.md` for the steps (Before, After, Verify).

## 0.1.0 (2026-12-14)

- **Added:** Agent integration 0.1.0 — dodd sync runs from this pack, --uninstall puts each home back, and Dodd's Git checks guard the workspace.
- **Added:** Skills from the pack — attach links only the owner-approved copy of each workspace skill, through the core's activation store.

### Upgrade notes

See `changelog/0.1.0.md` for the steps (Before, After, Verify).
