#!/usr/bin/env node
// agent-sync: the agent-integration pack's command (dodd.pack.yaml). From core 0.52, the core's
// sync scripts and `dodd sync <host>` run it as `agent-sync <harness> <the script's arguments>`
// while this pack is active; with the pack off or absent the core's built-in copy runs.
//
//   agent-sync <claude-code|codex|antigravity> [sync arguments]
//       sync a home, exactly as the core scripts do (src/*-sync.mjs are copies of them). Before
//       the first apply that changes a home, what it had is recorded (src/registrations.mjs).
//       A full apply (no --only) also sets up the workspace's Git checks, unless they were
//       turned off; the result is one line on stderr.
//   agent-sync <harness> --uninstall [--check | --dry-run] [--json] [home flags]
//       put back what the home had before this pack first changed it; everything else stays.
//   agent-sync git-checks [--repo <dir>] [--check | --dry-run] [--uninstall] [--json]
//       Dodd's Git checks (src/git-checks.mjs): the workspace by default, a project repository
//       with --repo (its opt-in). --uninstall removes them and restores a chained hook.
//
// The workspace is --ws, else DODD_WORKSPACE_ROOT, else DODD_HOME. The core is DODD_CORE_ROOT
// (the pack host sets it).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const SCRIPTS = { 'claude-code': 'claude-sync.mjs', codex: 'codex-sync.mjs', antigravity: 'agy-sync.mjs' };
const USAGE = `agent-sync <claude-code|codex|antigravity> [sync arguments]
agent-sync <claude-code|codex|antigravity> --uninstall [--check | --dry-run] [--json] [home flags]
agent-sync git-checks [--repo <dir>] [--check | --dry-run] [--uninstall] [--json] [--ws <dir>]`;

const argVal = (argv, name) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length && !String(argv[i + 1]).startsWith('--') ? argv[i + 1] : null;
};
const modeOf = (argv) => (argv.includes('--check') ? 'check' : argv.includes('--dry-run') ? 'dry-run' : 'apply');

function workspaceOf(argv, env) {
  const raw = argVal(argv, '--ws') ?? env.DODD_WORKSPACE_ROOT ?? env.DODD_HOME ?? env.JARVIS_HOME;
  return raw && raw.trim() ? path.resolve(raw.trim()) : null;
}

function print(result, json, lines) {
  if (json) console.log(JSON.stringify(result, null, 2));
  else for (const l of lines) console.log(l);
}

async function gitChecks(argv, env, { auto = false } = {}) {
  const ws = workspaceOf(argv, env);
  if (!ws || !fs.existsSync(ws)) {
    if (auto) return 0;
    console.error('agent-sync git-checks: no workspace (pass --ws or set DODD_HOME).');
    return 2;
  }
  const { installPath, CORE_ROOT } = await import('../src/core.mjs');
  const { runGitChecks } = await import('../src/git-checks.mjs');
  const mode = auto ? 'apply' : modeOf(argv);
  const r = runGitChecks({ ws, core: installPath(CORE_ROOT), repo: auto ? null : argVal(argv, '--repo'), mode, uninstall: !auto && argv.includes('--uninstall'), auto });
  if (auto) {
    // One line on stderr, so a --json caller's stdout stays one document.
    for (const p of r.repos) {
      if (p.state === 'changed') console.error(`Dodd Git checks: set up in ${p.repo} (${p.detail}).`);
      else if (p.state === 'skipped' && p.reason === 'hook-manager') console.error(`Dodd Git checks: not installed in ${p.repo}. ${p.detail}`);
      else if (p.state === 'fail') console.error(`Dodd Git checks: ${p.repo}: ${p.detail}`);
    }
    return 0;
  }
  print(r, argv.includes('--json'), r.repos.length ? r.repos.map((p) => `${p.state.padEnd(12)} ${p.repo}: ${p.detail}`) : ['no repository to check']);
  return r.exit;
}

async function uninstallHome(harness, argv, env) {
  const ws = workspaceOf(argv, env);
  if (!ws || !fs.existsSync(ws)) {
    console.error(`agent-sync ${harness} --uninstall: no workspace (pass --ws or set DODD_HOME); the records of what each home had live there.`);
    return 2;
  }
  const { uninstall } = await import('../src/registrations.mjs');
  const r = uninstall({ ws, harness, argv, env, mode: modeOf(argv) });
  print({ harness, ...r }, argv.includes('--json'), r.units.map((u) => `${u.state.padEnd(14)} ${u.unit}: ${u.detail}`));
  return r.exit;
}

async function syncHome(harness, argv, env) {
  const mode = modeOf(argv);
  const changes = mode === 'apply' && !['--help', '-h', '--undo', '--detach'].some((f) => argv.includes(f));
  const ws = workspaceOf(argv, env);
  if (changes && ws && fs.existsSync(ws)) {
    const { recordPrior } = await import('../src/registrations.mjs');
    try {
      recordPrior({ ws, harness, argv, env });
    } catch (e) {
      // Without the record an uninstall could not put the home back: change nothing.
      console.error(`agent-sync ${harness}: could not record what the home has before changing it (${e.message}); nothing was changed.`);
      return 1;
    }
  }
  const r = spawnSync(process.execPath, [path.join(SRC, SCRIPTS[harness]), ...argv], { stdio: 'inherit', env });
  const code = r.status ?? 1;
  if (code === 0 && changes && !argv.includes('--only')) await gitChecks(argv, env, { auto: true });
  return code;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const [what, ...rest] = argv;
  if (!what || what === '--help' || what === '-h') {
    console.log(USAGE);
    return what ? 0 : 2;
  }
  if (what === 'git-checks') return gitChecks(rest, env);
  if (!Object.hasOwn(SCRIPTS, what)) {
    console.error(`agent-sync: unknown harness or command "${what}".\n${USAGE}`);
    return 2;
  }
  if (rest.includes('--uninstall')) return uninstallHome(what, rest, env);
  return syncHome(what, rest, env);
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(`agent-sync: ${e?.message ?? e}`);
      process.exit(1);
    },
  );
}
