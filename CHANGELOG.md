# Changelog

Agent-integration pack (`Dodd-Zone/dodd-pack-agent-integration`). Each release has its details and upgrade steps in `changelog/<version>.md`.

## Unreleased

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
