#!/usr/bin/env node
// Dodd's Git checks on real repositories (the core's agent-integration fixture): an existing
// hook manager stays in control and still runs, a plain hook is chained and restored byte for
// byte, the checks refuse a staged secret and a protected-branch push, the workspace gets the
// checks by default (and keeps them off once turned off), and a project repo only by opt-in.
// Every commit and push goes through Git's own hook runner. Temporary folders only.
//
//   DODD_CORE_ROOT=<core checkout> node src/git-checks.selftest.mjs
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CORE_ROOT, importCore, protectedBranches, pushRepos } from './core.mjs';
import { protectedUpdates, secretFindings } from '../bin/git-check.mjs';
import { MARK, applyGitChecks, planGitChecks, runGitChecks } from './git-checks.mjs';
import { secretRules } from './secret-rules.mjs';
import crypto from 'node:crypto';

const PACK = fileURLToPath(new URL('..', import.meta.url));
const BIN = path.join(PACK, 'bin', 'agent-sync.mjs');
const CHECKER = path.join(PACK, 'bin', 'git-check.mjs');
const { buildAgentIntegrationFixture, digest, git } = await importCore('ops/scripts/fixtures/agent-integration.mjs');

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? '  ok  ' : 'FAIL  '} ${name}${ok || !detail ? '' : `\n        ${String(detail).slice(0, 1500)}`}`);
}

const tmp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'dodd-git-checks-'));
const fx = buildAgentIntegrationFixture(tmp);
const env = { ...process.env, DODD_CODEX_BIN: fx.fakeCodex, DODD_NO_BROWSER: '1', DODD_CORE_ROOT: CORE_ROOT };
for (const k of ['CODEX_HOME', 'DODD_HOME', 'JARVIS_HOME', 'DODD_WORKSPACE_ROOT', 'DODD_GIT_CHECKS', 'DODD_PROTECTED_BRANCHES']) delete env[k];
const agent = (args, extra = {}) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { ...env, ...extra } });
const checks = (args, extra) => agent(['git-checks', '--ws', fx.ws, ...args], extra);
const json = (r) => {
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
};
/** git with the fixture's hermetic config, but hooks on and the test's environment (the hook needs node). */
function gitRun(cwd, args, { input, extra = {} } = {}) {
  return spawnSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=fixture', '-c', 'user.email=noreply', '-c', 'commit.gpgsign=false', ...args], {
    cwd, input, encoding: 'utf8', env: { ...env, ...extra, GIT_CONFIG_GLOBAL: path.join(cwd, '.no-global'), GIT_CONFIG_NOSYSTEM: '1' },
  });
}
const commit = (repo, name, text, extra) => {
  fs.writeFileSync(path.join(repo, name), text);
  gitRun(repo, ['add', name], { extra });
  return gitRun(repo, ['commit', '-q', '-m', name], { extra });
};
const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : []);
const hooksDir = (repo) => path.join(repo, '.git', 'hooks');
// A secret-shaped string built at run time, so this file itself holds none.
const TOKEN = ['gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');

try {
  // ---------------------------------------------------------------- the checks themselves
  const rules = secretRules((await importCore('ops/scripts/lib/leak-rules.mjs')).GENERIC);
  const diff = ['diff --git a/x b/x', '+++ b/conf.txt', '@@ -0,0 +1,2 @@', '+name = 1', `+token = ${TOKEN}`].join('\n');
  const found = secretFindings(diff, rules);
  check('secretFindings: a token shape in an added line is found, masked, with its file and line', found.length === 1 && found[0].file === 'conf.txt' && found[0].line === 2 && !found[0].shown.includes(TOKEN), JSON.stringify(found));
  check('secretFindings: a removed or unchanged line is not read', secretFindings(diff.replace(`+token`, `-token`), rules).length === 0);
  const list = protectedBranches({ env: { DODD_PROTECTED_BRANCHES: 'acme/widget:release' } });
  const sha = 'a'.repeat(40);
  const release = `refs/heads/x ${sha} refs/heads/release ${sha}`;
  check('protectedUpdates: main of the core repository is protected', protectedUpdates(`refs/heads/main ${sha} refs/heads/main ${sha}`, 'git@github.com:Dodd-Zone/dodd.git', list, pushRepos).length === 1);
  check('protectedUpdates: a DODD_PROTECTED_BRANCHES entry is protected; a feature branch and a tag are not', protectedUpdates(release, 'https://github.com/acme/widget', list, pushRepos).length === 1
    && protectedUpdates(`refs/heads/f ${sha} refs/heads/feature ${sha}\nrefs/tags/v1 ${sha} refs/tags/v1 ${sha}`, 'git@github.com:Dodd-Zone/dodd.git', list, pushRepos).length === 0);
  check("protectedUpdates: every core reads an address as its own git guard does", protectedUpdates(release, 'https://mirror.example/github.com/acme/widget.git', list, pushRepos).length === 1);
  const pp = spawnSync(process.execPath, [CHECKER, 'pre-push', 'origin', 'git@github.com:Dodd-Zone/dodd.git', '--ws', fx.ws], { input: `refs/heads/main ${sha} refs/heads/main ${sha}\n`, encoding: 'utf8', env });
  check('git-check pre-push refuses main of the core repository (exit 1, reason on stderr)', pp.status === 1 && /protected/.test(pp.stderr), pp.stdout + pp.stderr);
  const ppOff = spawnSync(process.execPath, [CHECKER, 'pre-push', 'origin', 'git@github.com:Dodd-Zone/dodd.git'], { input: `refs/heads/main ${sha} refs/heads/main ${sha}\n`, encoding: 'utf8', env: { ...env, DODD_GIT_CHECKS: '0' } });
  check('DODD_GIT_CHECKS=0 skips the checks', ppOff.status === 0);
  const noCore = spawnSync(process.execPath, [CHECKER, 'pre-commit'], { encoding: 'utf8', cwd: fx.repos.plain, env: { ...env, DODD_CORE_ROOT: path.join(tmp, 'no-core') } });
  check('with no core to load, the checker lets the operation through with a note (fails open)', noCore.status === 0 && /did not run/.test(noCore.stderr), noCore.stdout + noCore.stderr);

  // The pack's own secret shapes: each found when real-looking, each placeholder let through.
  // Every value is built here at run time; the repository holds none.
  const pick = (set, n) => Array.from(crypto.randomBytes(n), (b) => set[b % set.length]).join('');
  const r = (n) => pick('ABCDEFGHJKLMNPQRSTVWZ23456789abcdefghijkmnpqstvwz', n);
  const R = (n) => pick('ABCDEFGHJKLMNPQRSTVWZ23456789', n);
  const shapes = {
    'token-anthropic': (f) => ['sk-', 'ant-', 'api03-', f(48)].join(''),
    'token-openai': (f) => ['sk-', 'proj-', f(48)].join(''),
    'token-openai-legacy': (f) => ['sk-', f(20), 'T3Blbk', 'FJ', f(20)].join(''),
    'token-google': (f) => ['AI', 'za', f(35)].join(''),
    'token-stripe': (f) => ['sk', '_live_', f(24)].join(''),
    'token-gitlab': (f) => ['glpat', '-', f(20)].join(''),
    'token-npm': (f) => ['npm', '_', f(36)].join(''),
    'token-huggingface': (f) => ['hf', '_', f(34)].join(''),
    'token-telegram': (f) => ['12345', '6789:', 'AA', f(33)].join(''),
    'webhook-slack': (f) => ['https://hooks.', 'slack.com/services/', 'T', R(8), '/B', R(8), '/', f(24)].join(''),
    'token-aws-session': () => ['AS', 'IA', R(16)].join(''),
  };
  const asDiff = (text) => ['diff --git a/k b/k', '+++ b/k.env', '@@ -0,0 +1 @@', `+KEY=${text}`].join('\n');
  for (const [id, make] of Object.entries(shapes)) {
    const hit = secretFindings(asDiff(make(r)), rules);
    const fake = id === 'token-aws-session' ? ['AS', 'IA', 'X'.repeat(16)].join('') : make((n) => 'x'.repeat(n));
    // By no rule of the pack or of any supported core: the core has its own shapes for some of these keys.
    const refused = secretFindings(asDiff(fake), rules);
    check(`secret shape ${id}: found once, and its placeholder by no rule`, hit.length === 1 && hit[0].rule === id && !refused.length, JSON.stringify({ hit, refused }));
  }
  check('secret shape private-key-pgp: found', secretFindings(asDiff(['-----BEGIN PGP ', 'PRIVATE KEY BLOCK-----'].join('')), rules).some((f) => f.rule === 'private-key-pgp'));
  // The word stands beside a whole key and not in it. The core's shapes read on over "-", "_" and letters.
  const beside = {
    ...Object.fromEntries(Object.entries(shapes).map(([id, make]) => [id, make(r)])),
    'token-jwt': ['ey', 'J', r(20), '.', r(30), '.', r(43)].join(''),
    'token-slack': ['xo', 'xb-', r(12), '-', r(12), '-', r(24)].join(''),
    'token-github': TOKEN,
  };
  const through = Object.entries(beside).filter(([, key]) => !secretFindings(asDiff(`${key}-example`), rules).length).map(([id]) => id);
  check('a whole key with a placeholder word right behind it is refused', !through.length, through.join());
  const bothKeys = secretFindings(asDiff(`${shapes['token-npm'](r)} ${shapes['token-gitlab'](r)}`), rules);
  check('two secrets in one line are both named', bothKeys.map((f) => f.rule).sort().join() === 'token-gitlab,token-npm', JSON.stringify(bothKeys));
  const plusPlus = ['diff --git a/n b/n', '--- a/n', '+++ b/n.txt', '@@ -0,0 +1 @@', `+++ ${TOKEN}`].join('\n');
  const pp2 = secretFindings(plusPlus, rules);
  check('an added line that starts with "++ " is read, not taken as a file header', pp2.length === 1 && pp2[0].file === 'n.txt', JSON.stringify(pp2));

  // ---------------------------------------------------------------- the installed hook fails open on its own
  {
    const repo2 = path.join(tmp, 'gone-repo');
    git(tmp, 'init', '-q', '-b', 'main', repo2);
    const mark2 = path.join(tmp, 'gone-prior.log');
    fs.mkdirSync(hooksDir(repo2), { recursive: true });
    fs.writeFileSync(path.join(hooksDir(repo2), 'pre-commit'), `#!/bin/sh\necho ran >> "${mark2.replace(/\\/g, '/')}"\n`, { mode: 0o755 });
    // A checker that always refuses stands in, then is removed, as if the pack folder were deleted.
    const fakeChecker = path.join(tmp, 'gone-pack', 'bin', 'git-check.mjs');
    fs.mkdirSync(path.dirname(fakeChecker), { recursive: true });
    fs.writeFileSync(fakeChecker, "process.stderr.write('refused by the stand-in checker\\n'); process.exit(1);\n");
    const plan = planGitChecks({ repo: repo2, ws: fx.ws, core: CORE_ROOT, checker: fakeChecker });
    applyGitChecks(plan, { core: CORE_ROOT, ws: fx.ws, checker: fakeChecker });
    const refused = commit(repo2, 'a.txt', 'a\n');
    check('hook: a checker that refuses refuses the commit', refused.status !== 0 && /stand-in/.test(refused.stderr), refused.stdout + refused.stderr);
    const skipped = gitRun(repo2, ['commit', '-q', '-m', 'a'], { extra: { DODD_GIT_CHECKS: '0' } });
    check('hook: DODD_GIT_CHECKS=0 is honoured by the hook itself (the checker is not even started)', skipped.status === 0 && !/stand-in/.test(skipped.stderr) && lines(mark2).length === 1, skipped.stdout + skipped.stderr);
    fs.rmSync(path.join(tmp, 'gone-pack'), { recursive: true, force: true });
    const gone = commit(repo2, 'b.txt', 'b\n');
    check('hook: with the pack folder gone the commit goes through with a note, and the earlier hook still runs', gone.status === 0 && /is gone/.test(gone.stderr) && lines(mark2).length === 2, gone.stdout + gone.stderr);
  }

  // ---------------------------------------------------------------- a hook manager keeps control and still runs
  const managedBefore = digest(path.join(fx.repos.managed, '.husky'));
  const m = checks(['--repo', fx.repos.managed, '--json']);
  const mp = json(m)?.repos?.[0];
  check('managed repo: nothing is installed, with the reason and how to call the checks from the manager', m.status === 0 && mp?.state === 'skipped' && mp.reason === 'hook-manager' && /core\.hooksPath/.test(mp.detail) && /git-check\.mjs/.test(mp.detail), m.stdout + m.stderr);
  check('managed repo: the manager\'s folder is untouched', digest(path.join(fx.repos.managed, '.husky')) === managedBefore && !fs.existsSync(path.join(hooksDir(fx.repos.managed), 'pre-commit')));
  const marks = lines(fx.managerMark).length;
  const mc = commit(fx.repos.managed, 'a.txt', 'a\n');
  check('managed repo: git still runs the manager\'s pre-commit hook', mc.status === 0 && lines(fx.managerMark).length === marks + 1, mc.stdout + mc.stderr);
  const mu = checks(['--repo', fx.repos.managed, '--uninstall']);
  check('managed repo: uninstall leaves the manager alone', mu.status === 0 && digest(path.join(fx.repos.managed, '.husky')) === managedBefore);

  // ---------------------------------------------------------------- a plain hook is chained, then restored
  const repo = fx.repos.plain;
  const priorMark = path.join(tmp, 'prior-ran.log');
  const priorCommit = `#!/bin/sh\necho "pre-commit $#" >> "${priorMark.replace(/\\/g, '/')}"\n`;
  const pushLog = path.join(tmp, 'prior-push.log');
  const priorPush = `#!/bin/sh\ncat >> "${pushLog.replace(/\\/g, '/')}"\n`;
  fs.mkdirSync(hooksDir(repo), { recursive: true });
  fs.writeFileSync(path.join(hooksDir(repo), 'pre-commit'), priorCommit, { mode: 0o755 });
  fs.writeFileSync(path.join(hooksDir(repo), 'pre-push'), priorPush, { mode: 0o755 });
  const hooksBefore = digest(hooksDir(repo));
  const dry = checks(['--repo', repo, '--dry-run', '--json']);
  check('plain repo: dry-run shows the chain and writes nothing', dry.status === 0 && json(dry)?.repos[0].state === 'would change' && /chain/.test(json(dry).repos[0].detail) && digest(hooksDir(repo)) === hooksBefore, dry.stdout);
  const pc = checks(['--repo', repo, '--check']);
  check('plain repo: check before opting in reports drift (exit 1)', pc.status === 1, pc.stdout);
  const on = checks(['--repo', repo, '--json']);
  check('plain repo: opting in installs both hooks and keeps the old ones beside them', on.status === 0 && json(on)?.repos[0].state === 'changed'
    && fs.readFileSync(path.join(hooksDir(repo), 'pre-commit'), 'utf8').includes(MARK)
    && fs.readFileSync(path.join(hooksDir(repo), 'pre-commit.dodd-prior'), 'utf8') === priorCommit, on.stdout + on.stderr);
  check('plain repo: check after opting in exits 0', checks(['--repo', repo, '--check']).status === 0);
  const clean = commit(repo, 'b.txt', 'nothing secret\n');
  check('plain repo: a clean commit passes the checks and the earlier hook still runs (with its arguments)', clean.status === 0 && lines(priorMark).length === 1, clean.stdout + clean.stderr);
  const secret = commit(repo, 'c.txt', `token = ${TOKEN}\n`);
  check('plain repo: a staged secret refuses the commit, masked, before the earlier hook runs', secret.status !== 0 && /looks like a secret/.test(secret.stderr) && !secret.stderr.includes(TOKEN) && lines(priorMark).length === 1, secret.stdout + secret.stderr);
  const forced = gitRun(repo, ['commit', '-q', '-m', 'c'], { extra: { DODD_GIT_CHECKS: '0' } });
  check('plain repo: DODD_GIT_CHECKS=0 lets that commit through, and the earlier hook runs', forced.status === 0 && lines(priorMark).length === 2, forced.stdout + forced.stderr);
  commit(repo, 'long.txt', 'a line of this file\n'.repeat(40));
  gitRun(repo, ['mv', 'long.txt', 'renamed.txt']);
  const renamed = commit(repo, 'renamed.txt', `${'a line of this file\n'.repeat(40)}token = ${TOKEN}\n`);
  check('plain repo: a renamed file is read too', renamed.status !== 0 && /renamed\.txt/.test(renamed.stderr), renamed.stdout + renamed.stderr);
  gitRun(repo, ['reset', '-q', '--hard']);
  // pre-push: the refs reach the earlier hook too.
  const bare = path.join(tmp, 'remote.git');
  git(tmp, 'init', '-q', '--bare', bare);
  // A relative remote: the hook sees it as the URL, and DODD_PROTECTED_BRANCHES can name it.
  gitRun(repo, ['remote', 'add', 'origin', '../remote.git']);
  const push = gitRun(repo, ['push', '-q', 'origin', 'main:feature']);
  check('plain repo: a push passes the checks and the earlier pre-push hook gets the refs on stdin', push.status === 0 && /refs\/heads\/main [0-9a-f]{40} refs\/heads\/feature /.test(fs.existsSync(pushLog) ? fs.readFileSync(pushLog, 'utf8') : ''), push.stdout + push.stderr);
  const prot = gitRun(repo, ['push', '-q', 'origin', 'main:release'], { extra: { DODD_PROTECTED_BRANCHES: '../remote.git:release' } });
  check('plain repo: a push to a protected branch is refused by the hook', prot.status !== 0 && /protected/.test(prot.stderr), prot.stdout + prot.stderr);
  // A changed hook shows as drift and apply rewrites it.
  fs.appendFileSync(path.join(hooksDir(repo), 'pre-commit'), '# edited\n');
  check('plain repo: an edited Dodd hook is drift', checks(['--repo', repo, '--check']).status === 1);
  check('plain repo: and apply rewrites it', checks(['--repo', repo]).status === 0 && checks(['--repo', repo, '--check']).status === 0);
  const off = checks(['--repo', repo, '--uninstall', '--json']);
  check('plain repo: uninstall puts the earlier hooks back byte for byte', off.status === 0 && digest(hooksDir(repo)) === hooksBefore, off.stdout + off.stderr);
  const rec = JSON.parse(fs.readFileSync(path.join(fx.ws, '.dodd', 'packs', 'agent-integration', 'registrations.json'), 'utf8'));
  check('plain repo: its opt-in is dropped from the record', !(rec.git.repos ?? []).length, JSON.stringify(rec.git));

  // Two repositories opted in at once: the second run starts and ends after the first read the record.
  const pair = ['first', 'second'].map((n) => path.join(tmp, `${n}-at-once`));
  for (const r of pair) git(tmp, 'init', '-q', '-b', 'main', r);
  const opt = (r, uninstall = false) => runGitChecks({ ws: fx.ws, core: CORE_ROOT, repo: r, uninstall });
  const open = fs.openSync;
  fs.openSync = (f, ...rest) => {
    if (String(f).endsWith('registrations.json.lock')) {
      fs.openSync = open;
      opt(pair[1]);
    }
    return open(f, ...rest);
  };
  opt(pair[0]);
  fs.openSync = open;
  const both = JSON.parse(fs.readFileSync(path.join(fx.ws, '.dodd', 'packs', 'agent-integration', 'registrations.json'), 'utf8')).git.repos ?? [];
  check('two repositories opted in at once: the record keeps both', both.length === 2, JSON.stringify(both));
  for (const r of pair) opt(r, true);

  // Two runs on one repository: the second starts between the first one's plan and its rename.
  const own = '#!/bin/sh\n# the user\'s own\nexit 0\n';
  const shared = (name) => {
    const dir = path.join(tmp, name);
    git(tmp, 'init', '-q', '-b', 'main', dir);
    const hook = path.join(hooksDir(dir), 'pre-commit');
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, own, { mode: 0o755 });
    const kept = () => fs.existsSync(`${hook}.dodd-prior`) && fs.readFileSync(`${hook}.dodd-prior`, 'utf8') === own && fs.readFileSync(hook, 'utf8').includes(MARK);
    return { dir, hook, kept };
  };
  const one = shared('shared repo');
  let other;
  const rename = fs.renameSync;
  fs.renameSync = (...a) => {
    fs.renameSync = rename;
    const child = spawn(process.execPath, [BIN, 'git-checks', '--ws', fx.ws, '--repo', one.dir], { env, stdio: 'ignore' });
    other = new Promise((resolve) => child.on('close', resolve));
    // It ends now, or it waits for this run.
    for (let n = 0; n < 40 && !(fs.existsSync(path.join(hooksDir(one.dir), 'pre-push')) && fs.existsSync(`${one.hook}.dodd-prior`)); n++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    return rename(...a);
  };
  const first = opt(one.dir);
  fs.renameSync = rename;
  await other;
  check("two runs on one repository: the user's own hook is kept, and Dodd's calls it", one.kept(), JSON.stringify(first));
  // From another workspace, which has a lock of its own: the plan is no longer true, and nothing is written.
  const two = shared('shared by two workspaces');
  const otherWs = path.join(tmp, 'other-workspace');
  fs.mkdirSync(path.join(otherWs, 'content'), { recursive: true });
  const plan = planGitChecks({ repo: two.dir, ws: fx.ws, core: CORE_ROOT });
  runGitChecks({ ws: otherWs, core: CORE_ROOT, repo: two.dir });
  let stopped = '';
  try {
    applyGitChecks(plan, { core: CORE_ROOT, ws: fx.ws });
  } catch (e) {
    stopped = e.message;
  }
  check("two workspaces on one repository: a plan that is no longer true stops, and the user's hook is kept", two.kept() && /run this again/.test(stopped), stopped);

  // ---------------------------------------------------------------- the workspace: on by default, off stays off, projects only by opt-in
  git(fx.ws, 'init', '-q', '-b', 'main');
  const project = path.join(tmp, 'project-repo');
  git(tmp, 'init', '-q', '-b', 'main', project);
  const sync = agent(['codex', '--ws', fx.ws, '--core', CORE_ROOT, '--codex-home', fx.homes.one]);
  check('workspace: a full sync sets up the checks in the workspace repository (one line on stderr)', sync.status === 0 && fs.readFileSync(path.join(hooksDir(fx.ws), 'pre-commit'), 'utf8').includes(MARK) && /Git checks: set up/.test(sync.stderr), sync.stdout + sync.stderr);
  check('workspace: a project repository gets nothing without its opt-in', !fs.existsSync(path.join(hooksDir(project), 'pre-commit')));
  const only = agent(['codex', '--ws', fx.ws, '--core', CORE_ROOT, '--codex-home', fx.homes.one, '--only', 'mcp']);
  check('workspace: a partial sync (--only) does not touch Git hooks', only.status === 0 && !/Git checks/.test(only.stderr));
  const wsOff = checks(['--uninstall']);
  check('workspace: git-checks --uninstall removes them', wsOff.status === 0 && !fs.existsSync(path.join(hooksDir(fx.ws), 'pre-commit')), wsOff.stdout + wsOff.stderr);
  agent(['codex', '--ws', fx.ws, '--core', CORE_ROOT, '--codex-home', fx.homes.one]);
  check('workspace: once turned off, a later sync leaves them off', !fs.existsSync(path.join(hooksDir(fx.ws), 'pre-commit')));
  const wsOn = checks([]);
  check('workspace: git-checks turns them on again', wsOn.status === 0 && fs.existsSync(path.join(hooksDir(fx.ws), 'pre-commit')));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`\ngit-checks selftest: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
