// Dodd's Git checks: real Git hooks (pre-commit, pre-push) that run bin/git-check.mjs, so the
// same checks hold for Claude Code, Codex (which has no tool guard), Antigravity and a plain
// terminal. pre-commit refuses staged additions that look like a secret (token shapes, private
// keys); pre-push refuses an update of a protected branch (the git guard's list).
//
// On by default in the workspace repository, opt-in per project repository
// (`agent-sync git-checks --repo <dir>`). An existing hook keeps working:
//   - a repository whose core.hooksPath is set belongs to a hook manager (husky and the like).
//     Dodd installs nothing there and says how to call the checks from the manager instead.
//   - a hook already in the hooks folder (a plain script, lefthook, pre-commit.com) is chained:
//     it is renamed to <hook>.dodd-prior and runs after Dodd's checks pass, with the same
//     arguments and input. Uninstall renames it back, byte for byte.
//
// The installed hook carries its paths (the checker, the core and the workspace), so a moved
// core shows as drift in --check and the next apply rewrites it. A hook that cannot find node,
// the checker or the core lets the operation through with a note: hooks fail open.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRecords, withRecordsLock, writeRecords } from './registrations.mjs';

export const HOOKS = ['pre-commit', 'pre-push'];
export const MARK = '# dodd-git-checks 1';
const PRIOR = '.dodd-prior';
const CHECKER = fileURLToPath(new URL('../bin/git-check.mjs', import.meta.url));

function git(repo, ...args) {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** A path for a POSIX shell script: forward slashes, inside double quotes. */
const shq = (p) => `"${String(p).replace(/\\/g, '/').replace(/(["$`\\])/g, '\\$1')}"`;

/**
 * The hook script Dodd installs as `hook`. It decides by itself whether the checks can run, so it
 * fails open without the pack: DODD_GIT_CHECKS=0, a checker file that is gone (the pack moved or
 * was removed) or no node skips the checks with a note, and the earlier hook still runs.
 */
export function hookScript(hook, { core, ws, checker = CHECKER }) {
  const run = `DODD_CORE_ROOT=${shq(core)} node "$checker" ${hook} --ws ${shq(ws)} "$@"`;
  const prior = `"$(dirname "$0")/${hook}${PRIOR}"`;
  const lines = [
    '#!/bin/sh',
    `${MARK}: ${hook} runs Dodd's Git checks (agent-integration pack), then the hook that was here before, if any (${hook}${PRIOR}).`,
    '# DODD_GIT_CHECKS=0 skips the checks for one command; git --no-verify skips every hook.',
    `checker=${shq(checker)}`,
  ];
  const gate = (runLine) => [
    'if [ "${DODD_GIT_CHECKS:-}" = "0" ]; then',
    '  :',
    'elif [ ! -f "$checker" ]; then',
    '  echo "Dodd Git checks: $checker is gone (the agent-integration pack moved or was removed), so the checks did not run. Reinstall them from the pack, or remove these hooks (agent-sync git-checks --uninstall)." >&2',
    'elif ! command -v node >/dev/null 2>&1; then',
    '  echo "Dodd Git checks: node is not on PATH, so the checks did not run." >&2',
    'else',
    `  ${runLine} || exit $?`,
    'fi',
  ];
  if (hook === 'pre-push') {
    // Git gives pre-push the refs on stdin: read them once and give them to both.
    lines.push(
      'input=$(cat)',
      ...gate(`printf '%s\\n' "$input" | ${run}`),
      `if [ -x ${prior} ]; then printf '%s\\n' "$input" | ${prior} "$@"; exit $?; fi`,
      'exit 0',
    );
  } else {
    lines.push(...gate(run), `if [ -x ${prior} ]; then exec ${prior} "$@"; fi`, 'exit 0');
  }
  return `${lines.join('\n')}\n`;
}

const read = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

/**
 * What installing (or with uninstall, removing) the checks in `repo` would do:
 * { repo, state: 'ok'|'change'|'skipped'|'fail', reason, detail, hooks: [{ hook, file, action }] }.
 * action: 'ok' | 'install' | 'update' | 'chain' | 'remove' | 'restore-prior' | 'leave'.
 */
export function planGitChecks({ repo, ws, core, uninstall = false, checker = CHECKER }) {
  const top = git(repo, 'rev-parse', '--show-toplevel');
  if (!top) return { repo, state: 'skipped', reason: 'not-a-repo', detail: `${repo} is not a Git repository`, hooks: [] };
  const hooksPath = git(repo, 'config', '--get', 'core.hooksPath');
  const fix = `node ${shq(checker)} pre-commit --ws ${shq(ws)} (and pre-push with its arguments and input), with DODD_CORE_ROOT=${shq(core)}`;
  if (hooksPath && !uninstall) {
    return {
      repo: top,
      state: 'skipped',
      reason: 'hook-manager',
      detail: `core.hooksPath is ${hooksPath}: the hook manager that owns it stays in control, so Dodd's checks are not installed here. To run them from the manager, call ${fix}`,
      hooks: [],
    };
  }
  const rel = git(repo, 'rev-parse', '--git-path', 'hooks');
  const dir = path.resolve(repo, rel);
  const hooks = [];
  for (const hook of HOOKS) {
    const file = path.join(dir, hook);
    const priorFile = `${file}${PRIOR}`;
    const text = read(file);
    const ours = text !== null && text.includes(MARK);
    const hasPrior = fs.existsSync(priorFile);
    let action;
    if (uninstall) {
      if (ours) action = hasPrior ? 'restore-prior' : 'remove';
      else action = text === null && hasPrior ? 'restore-prior' : 'ok';
    } else if (ours) {
      action = text === hookScript(hook, { core, ws, checker }) ? 'ok' : 'update';
    } else if (text === null) {
      action = 'install';
    } else if (hasPrior) {
      return { repo: top, state: 'fail', reason: 'conflict', detail: `${file} is not Dodd's and ${priorFile} already exists: move one of them and rerun`, hooks: [] };
    } else {
      action = 'chain';
    }
    hooks.push({ hook, file, action });
  }
  const changing = hooks.filter((h) => h.action !== 'ok');
  return {
    repo: top,
    state: changing.length ? 'change' : 'ok',
    reason: null,
    detail: changing.length ? changing.map((h) => `${h.hook}: ${h.action}`).join(', ') : uninstall ? 'no Dodd hooks here' : `${HOOKS.join(' and ')} run Dodd's checks`,
    hooks,
  };
}

/** Carry out a plan from planGitChecks. */
export function applyGitChecks(plan, { core, ws, checker = CHECKER }) {
  for (const h of plan.hooks) {
    const priorFile = `${h.file}${PRIOR}`;
    if (h.action === 'chain') {
      // Dodd's own hook in the place of the user's would call itself without end.
      if (fs.existsSync(priorFile) || read(h.file)?.includes(MARK)) throw new Error(`another run changed ${h.file} meanwhile; run this again`);
      fs.renameSync(h.file, priorFile);
    }
    if (['install', 'update', 'chain'].includes(h.action)) {
      fs.mkdirSync(path.dirname(h.file), { recursive: true });
      const tmp = `${h.file}.dodd-tmp-${process.pid}`;
      fs.writeFileSync(tmp, hookScript(h.hook, { core, ws, checker }), { mode: 0o755 });
      fs.renameSync(tmp, h.file);
      fs.chmodSync(h.file, 0o755);
    }
    if (h.action === 'remove') fs.rmSync(h.file, { force: true });
    if (h.action === 'restore-prior') {
      fs.rmSync(h.file, { force: true });
      fs.renameSync(priorFile, h.file);
    }
  }
}

const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
const same = (a, b) => norm(a) === norm(b);

/**
 * `agent-sync git-checks`. opts: { ws, core, repo, mode: 'apply'|'check'|'dry-run', uninstall, auto }.
 * Without `repo` it covers the workspace and every project repo opted in before. `auto` is the
 * call a harness sync makes: it installs in the workspace only, and not when the workspace was
 * turned off with --uninstall. Returns { exit, repos: [plan + { state after }] }.
 */
export function runGitChecks({ ws, core, repo = null, mode = 'apply', uninstall = false, auto = false }) {
  const chosen = ({ git }) => ({ workspace: git.workspace ?? 'on', repos: Array.isArray(git.repos) ? git.repos : [] });
  const git = chosen(readRecords(ws));
  if (auto && git.workspace === 'off') return { exit: 0, repos: [] };
  const targets = repo ? [path.resolve(repo)] : auto ? [ws] : [ws, ...git.repos];
  const out = [];
  const install = (target) => {
    const plan = planGitChecks({ repo: target, ws, core, uninstall });
    if (plan.state !== 'change') return plan;
    try {
      applyGitChecks(plan, { core, ws });
      plan.state = 'changed';
    } catch (e) {
      Object.assign(plan, { state: 'fail', reason: 'write', detail: e.message });
    }
    return plan;
  };
  for (const target of targets) {
    // Planned and written under the lock: another run in between would leave a plan that is no longer true.
    const plan = mode === 'apply' ? withRecordsLock(ws, () => install(target)) : planGitChecks({ repo: target, ws, core, uninstall });
    if (mode === 'check' && plan.state === 'change') plan.state = 'drift';
    else if (mode === 'dry-run' && plan.state === 'change') plan.state = 'would change';
    out.push(plan);
  }
  if (mode === 'apply' && !auto) {
    withRecordsLock(ws, () => {
      // Read again: another run may have added a repository or a home meanwhile.
      const records = readRecords(ws);
      const now = chosen(records);
      for (const target of targets) {
        const isWs = same(target, ws);
        if (isWs) now.workspace = uninstall ? 'off' : 'on';
        else if (uninstall) now.repos = now.repos.filter((r) => !same(r, target));
        else if (!now.repos.some((r) => same(r, target))) now.repos.push(path.resolve(target));
      }
      writeRecords(ws, { ...records, git: now });
    });
  }
  const bad = out.some((p) => p.state === 'fail') || (mode === 'check' && out.some((p) => p.state === 'drift'));
  return { exit: bad ? 1 : 0, repos: out };
}
