#!/usr/bin/env node
// Acceptance for the agent-integration pack (package B), on the core's shared fixture
// (ops/scripts/fixtures/agent-integration.mjs): temporary homes, workspace and repositories only.
//
// - Public preview, apply and check for two Codex homes and a skipped home: through the core's
//   `dodd sync codex` with this pack installed in the workspace (the core shim runs it), or,
//   on a core without the shim, through bin/agent-sync.mjs directly.
// - --uninstall puts back what each home had before the pack's first write, for Codex, Claude
//   Code and Antigravity, without losing the user's own settings, skills or enabled plugins.
// - Skills: attach links only the approved copies (the core's activation store), never the working
//   folders; an unapproved edit is not delivered until the owner approves it.
// - Disabling the pack hands the home back to the core's built-in sync, which finds it current.
//
//   DODD_CORE_ROOT=<core checkout> node src/agent-sync.selftest.mjs
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CORE_ROOT, importCore } from './core.mjs';
import { uninstall, withRecordsLock } from './registrations.mjs';

const PACK = fileURLToPath(new URL('..', import.meta.url));
const BIN = path.join(PACK, 'bin', 'agent-sync.mjs');
const { buildAgentIntegrationFixture, digest, CUSTOM_CONFIG, CUSTOM_HOOKS } = await importCore('ops/scripts/fixtures/agent-integration.mjs');
// The owner's approval, done here by the test itself straight from the core (the pack exposes none).
const { approveCurrentGroups, approveGroup, currentSetPreview, outDir, pendingGroups } = await importCore('packages/activation/src/index.mjs');

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? '  ok  ' : 'FAIL  '} ${name}${ok || !detail ? '' : `\n        ${String(detail).slice(0, 1500)}`}`);
}

const tmp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'dodd-agent-pack-'));
const fx = buildAgentIntegrationFixture(tmp);
const env = { ...process.env, DODD_CODEX_BIN: fx.fakeCodex, DODD_NO_BROWSER: '1', DODD_CORE_ROOT: CORE_ROOT };
for (const k of ['CODEX_HOME', 'DODD_HOME', 'JARVIS_HOME', 'DODD_WORKSPACE_ROOT', 'CLAUDE_CONFIG_DIR', 'AGY_HOME', 'ANTIGRAVITY_HOME', 'GEMINI_HOME', 'DODD_AGENT_SYNC_BUILTIN', 'DODD_LESSONS', 'DODD_LESSONS_TOOL']) delete env[k];
const run = (file, args, extra = {}) => spawnSync(process.execPath, [file, ...args], { encoding: 'utf8', env: { ...env, ...extra } });
const agent = (args, extra) => run(BIN, args, extra);
const json = (r) => {
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
};
const records = () => JSON.parse(fs.readFileSync(path.join(fx.ws, '.dodd', 'packs', 'agent-integration', 'registrations.json'), 'utf8'));
const homeKeys = () => Object.keys(records().homes);

// Install this pack in the fixture workspace the way an owner does: its modules folder in moduleRoots.
fs.writeFileSync(path.join(fx.ws, 'dodd.config.yaml'), `moduleRoots:\n  - ${JSON.stringify(path.join(PACK, 'modules'))}\n`);
/** `dodd sync codex <args>` through the core and its shim, the way a user runs it. */
const syncCodex = (args, extra) => run(path.join(CORE_ROOT, 'ops', 'scripts', 'dodd.mjs'), ['sync', 'codex', '--ws', fx.ws, ...args], extra);

try {
  // ---------------------------------------------------------------- the runtime only reads approvals
  {
    // Every module that runs (bin/, src/ and src/lib/, not the self-tests) is read for the core's
    // functions that approve or restore (activation's approveGroup, approveCurrentGroups,
    // requestRestore, approveRestore); the bridge must not export them either. Approving is the
    // owner's click in the core.
    const APPROVE = /\b(approveGroup|approveCurrentGroups|requestRestore|approveRestore)\b/;
    const runtime = [];
    for (const dir of ['bin', 'src', path.join('src', 'lib')]) {
      for (const n of fs.readdirSync(path.join(PACK, dir))) if (n.endsWith('.mjs') && !n.endsWith('.selftest.mjs')) runtime.push(path.join(dir, n));
    }
    const users = runtime.filter((rel) => APPROVE.test(fs.readFileSync(path.join(PACK, rel), 'utf8')));
    check(`runtime: no module of the pack names an approval function (${runtime.length} files read)`, runtime.length >= 10 && !users.length, users.join(', '));
    const bridge = await import('./core.mjs');
    check('runtime: the core bridge exports no approval function', !Object.keys(bridge).some((k) => APPROVE.test(k)) && typeof bridge.approvedSkills === 'function', Object.keys(bridge).join(', '));
  }

  // ---------------------------------------------------------------- two Codex homes and a skipped home
  const skipped0 = digest(fx.homes.skipped);
  const targets = [
    { name: 'one', args: ['--codex-home', fx.homes.one], extra: {} },
    { name: 'two', args: [], extra: { CODEX_HOME: fx.homes.two } },
  ];
  for (const t of targets) {
    const home = fx.homes[t.name];
    const before = digest(home);
    const preview = syncCodex([...t.args, '--dry-run', '--json'], t.extra);
    const p = json(preview);
    check(`home ${t.name}: preview exits 0 and would change the MCP and hooks`, preview.status === 0 && p?.pieces?.find((x) => x.piece === 'mcp')?.state === 'would change' && p.pieces.find((x) => x.piece === 'hooks')?.state === 'would change', preview.stdout + preview.stderr);
    check(`home ${t.name}: preview writes nothing`, digest(home) === before);
    const apply = syncCodex([...t.args, '--json'], t.extra);
    check(`home ${t.name}: apply exits 0`, apply.status === 0, apply.stdout + apply.stderr);
    const config = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
    check(`home ${t.name}: the user's own tables are kept byte for byte, and dodd is registered`, config.startsWith(CUSTOM_CONFIG) && config.includes('[mcp_servers.dodd]'), config);
    const hooks = JSON.parse(fs.readFileSync(path.join(home, 'hooks.json'), 'utf8'));
    check(`home ${t.name}: the third-party hooks are kept and the Dodd handlers added`, JSON.stringify(hooks.hooks.SessionStart[0]) === JSON.stringify(CUSTOM_HOOKS.hooks.SessionStart[0]) && JSON.stringify(hooks.hooks.Stop[0]) === JSON.stringify(CUSTOM_HOOKS.hooks.Stop[0]) && JSON.stringify(hooks).includes('codex-hook.mjs'));
    check(`home ${t.name}: the user's skill is untouched`, fs.readFileSync(path.join(home, 'skills', 'my-skill', 'SKILL.md'), 'utf8') === '# my skill\n');
    const chk = syncCodex([...t.args, '--check', '--json'], t.extra);
    check(`home ${t.name}: check exits 0 after apply`, chk.status === 0, chk.stdout + chk.stderr);
    const again = digest(home);
    const repeat = syncCodex([...t.args, '--json'], t.extra);
    check(`home ${t.name}: a repeat apply writes nothing`, repeat.status === 0 && digest(home) === again);
  }
  check('the skipped home is byte-identical after both homes were synced', digest(fx.homes.skipped) === skipped0);
  check('a record of the prior state exists for homes one and two only', homeKeys().length === 2 && !homeKeys().some((k) => k.includes('skipped')), homeKeys());
  const noCodex = syncCodex(['--codex-home', fx.homes.skipped, '--check', '--json'], { DODD_CODEX_BIN: fx.missingCodex });
  check('with no codex installed, check skips with exit 2 and the skipped home stays as it was', noCodex.status === 2 && digest(fx.homes.skipped) === skipped0, noCodex.stdout + noCodex.stderr);

  // ---------------------------------------------------------------- uninstall: home one had no Dodd registration
  const preOne = agent(['codex', '--ws', fx.ws, '--codex-home', fx.homes.one, '--uninstall', '--check', '--json']);
  check('uninstall --check reports what it would put back (exit 1)', preOne.status === 1 && json(preOne)?.units.some((u) => u.state === 'would restore'), preOne.stdout + preOne.stderr);
  const unOne = agent(['codex', '--ws', fx.ws, '--codex-home', fx.homes.one, '--uninstall', '--json']);
  check('uninstall of home one exits 0', unOne.status === 0, unOne.stdout + unOne.stderr);
  check('home one: config.toml is the user\'s file again, byte for byte', fs.readFileSync(path.join(fx.homes.one, 'config.toml'), 'utf8') === CUSTOM_CONFIG);
  check('home one: hooks.json is the user\'s file again, byte for byte', fs.readFileSync(path.join(fx.homes.one, 'hooks.json'), 'utf8') === `${JSON.stringify(CUSTOM_HOOKS, null, 2)}\n`);
  check('home one: its record is dropped', !homeKeys().some((k) => k.includes('codex-one')));
  const twice = agent(['codex', '--ws', fx.ws, '--codex-home', fx.homes.one, '--uninstall', '--json']);
  check('a second uninstall finds no record and exits 0', twice.status === 0 && json(twice)?.recorded === false, twice.stdout);

  // ---------------------------------------------------------------- uninstall: a home with an earlier Dodd registration and later edits
  const three = path.join(tmp, 'codex-three');
  fs.mkdirSync(path.join(three, 'skills', 'my-skill'), { recursive: true });
  fs.writeFileSync(path.join(three, 'skills', 'my-skill', 'SKILL.md'), '# my skill\n');
  const oldTable = ['[mcp_servers.dodd]', 'command = "node"', 'args = ["/old/core/services/mcp/bin/dodd-mcp.mjs"]', 'startup_timeout_sec = 45', '', '[mcp_servers.dodd.env]', 'DODD_HOME = "/old/ws"'].join('\n');
  const priorConfig = `${CUSTOM_CONFIG}${oldTable}\n`;
  fs.writeFileSync(path.join(three, 'config.toml'), priorConfig);
  const oldGroup = { hooks: [{ type: 'command', command: 'node "/old/core/plugins/dodd/hooks/codex-hook.mjs" stop --ws "/old/ws"', timeout: 10 }] };
  const priorHooks = { hooks: { ...CUSTOM_HOOKS.hooks, Stop: [...CUSTOM_HOOKS.hooks.Stop, oldGroup] } };
  fs.writeFileSync(path.join(three, 'hooks.json'), `${JSON.stringify(priorHooks, null, 2)}\n`);
  const a3 = syncCodex(['--codex-home', three, '--json']);
  check('home three: apply over an earlier (stdio) registration exits 0 and replaces it', a3.status === 0 && !fs.readFileSync(path.join(three, 'config.toml'), 'utf8').includes('/old/core'), a3.stdout + a3.stderr);
  // The user goes on: a new table of their own, a new skill, a hook of their own.
  const later = '\n[profiles.later]\nmodel = "gpt-y"\n';
  fs.appendFileSync(path.join(three, 'config.toml'), later);
  fs.mkdirSync(path.join(three, 'skills', 'new-skill'), { recursive: true });
  fs.writeFileSync(path.join(three, 'skills', 'new-skill', 'SKILL.md'), '# new\n');
  const h3 = JSON.parse(fs.readFileSync(path.join(three, 'hooks.json'), 'utf8'));
  const laterHook = { hooks: [{ type: 'command', command: 'node ./later.mjs', timeout: 5 }] };
  h3.hooks.UserPromptSubmit.unshift(laterHook);
  fs.writeFileSync(path.join(three, 'hooks.json'), `${JSON.stringify(h3, null, 2)}\n`);
  const u3 = agent(['codex', '--ws', fx.ws, '--codex-home', three, '--uninstall', '--json']);
  check('home three: uninstall exits 0', u3.status === 0, u3.stdout + u3.stderr);
  check('home three: the earlier registration is back, and the later table kept, byte for byte', fs.readFileSync(path.join(three, 'config.toml'), 'utf8') === `${priorConfig}${later}`, fs.readFileSync(path.join(three, 'config.toml'), 'utf8'));
  const after3 = JSON.parse(fs.readFileSync(path.join(three, 'hooks.json'), 'utf8'));
  check('home three: the earlier Dodd handler is back and the user\'s hooks, old and new, are kept', JSON.stringify(after3.hooks.Stop) === JSON.stringify(priorHooks.hooks.Stop) && JSON.stringify(after3.hooks.SessionStart) === JSON.stringify(priorHooks.hooks.SessionStart) && JSON.stringify(after3.hooks.UserPromptSubmit) === JSON.stringify([laterHook]), JSON.stringify(after3));
  check('home three: both skills are there', fs.existsSync(path.join(three, 'skills', 'my-skill', 'SKILL.md')) && fs.existsSync(path.join(three, 'skills', 'new-skill', 'SKILL.md')));

  // ---------------------------------------------------------------- uninstall keeps each file's own layout
  const layouts = {
    crlf: 'model = "x"\r\n\r\n[features]\r\nweb = true\r\n',
    'no-final-newline': 'model = "x"\n\n[features]\nweb = true',
    'trailing-blank': 'model = "x"\n\n[features]\nweb = true\n\n',
  };
  for (const [name, text] of Object.entries(layouts)) {
    const home = path.join(tmp, `codex-layout-${name}`);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'config.toml'), text);
    const s = agent(['codex', '--ws', fx.ws, '--core', CORE_ROOT, '--codex-home', home]);
    const u = agent(['codex', '--ws', fx.ws, '--codex-home', home, '--uninstall']);
    check(`layout ${name}: config.toml comes back byte for byte, and the hooks.json the sync made is gone`, s.status === 0 && u.status === 0 && fs.readFileSync(path.join(home, 'config.toml'), 'utf8') === text && !fs.existsSync(path.join(home, 'hooks.json')), JSON.stringify(fs.readFileSync(path.join(home, 'config.toml'), 'utf8')) + s.stderr + u.stdout);
  }
  {
    const home = path.join(tmp, 'codex-layout-indent4');
    fs.mkdirSync(home, { recursive: true });
    const hooks4 = `${JSON.stringify(CUSTOM_HOOKS, null, 4)}\n`;
    fs.writeFileSync(path.join(home, 'hooks.json'), hooks4);
    agent(['codex', '--ws', fx.ws, '--core', CORE_ROOT, '--codex-home', home]);
    agent(['codex', '--ws', fx.ws, '--codex-home', home, '--uninstall']);
    check('layout: a 4-space hooks.json comes back byte for byte, and the config.toml the sync made is gone', fs.readFileSync(path.join(home, 'hooks.json'), 'utf8') === hooks4 && !fs.existsSync(path.join(home, 'config.toml')));
  }
  {
    const claude = path.join(tmp, 'claude-fresh');
    const claudeJson = path.join(tmp, 'claude-fresh.json');
    fs.mkdirSync(claude, { recursive: true });
    const args = ['--ws', fx.ws, '--core', CORE_ROOT, '--claude-config-dir', claude, '--claude-json', claudeJson];
    agent(['claude-code', ...args, '--yes']);
    const made = fs.existsSync(path.join(claude, 'settings.json')) && fs.existsSync(claudeJson);
    agent(['claude-code', ...args, '--uninstall']);
    check('layout: a fresh Claude home gets no settings.json or .claude.json left behind', made && !fs.existsSync(path.join(claude, 'settings.json')) && !fs.existsSync(claudeJson) && !fs.existsSync(path.join(claude, 'state')));
    const tabs = '{\n\t"model": "opus",\n\t"statusLine": {\n\t\t"type": "command",\n\t\t"command": "node s.mjs"\n\t}\n}';
    const compact = '{"mcpServers":{"alpha":{"command":"a"}},"numStartups":1}\n';
    fs.writeFileSync(path.join(claude, 'settings.json'), tabs);
    fs.writeFileSync(claudeJson, compact);
    agent(['claude-code', ...args, '--yes']);
    agent(['claude-code', ...args, '--uninstall']);
    check('layout: tab-indented settings.json without a final newline and a compact .claude.json come back byte for byte', fs.readFileSync(path.join(claude, 'settings.json'), 'utf8') === tabs && fs.readFileSync(claudeJson, 'utf8') === compact, fs.readFileSync(path.join(claude, 'settings.json'), 'utf8') + fs.readFileSync(claudeJson, 'utf8'));
  }

  // ---------------------------------------------------------------- Claude Code: settings, enabled plugins and another MCP server stay
  // The fixture's Claude config dir: the user's settings keys, a hook, enabled plugins, a status
  // line and a skill, and a .claude.json with another MCP server.
  const { claude, claudeJson } = fx;
  const settings0 = fs.readFileSync(path.join(claude, 'settings.json'), 'utf8');
  const json0 = fs.readFileSync(claudeJson, 'utf8');
  const claudeArgs = ['--ws', fx.ws, '--core', CORE_ROOT, '--claude-config-dir', claude, '--claude-json', claudeJson];
  const ca = agent(['claude-code', ...claudeArgs, '--yes']);
  const cj = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
  const cs = JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8'));
  check('claude: apply registers dodd and wraps the status line', ca.status === 0 && !!cj.mcpServers.dodd && cj.mcpServers.alpha && /statusline\.mjs/.test(cs.statusLine.command), ca.stdout + ca.stderr);
  const cc = agent(['claude-code', ...claudeArgs, '--check']);
  check('claude: check exits 0 after apply', cc.status === 0, cc.stdout + cc.stderr);
  const cu = agent(['claude-code', ...claudeArgs, '--uninstall']);
  check('claude: uninstall exits 0', cu.status === 0, cu.stdout + cu.stderr);
  check('claude: settings.json is as before, enabled plugins and status line included', fs.readFileSync(path.join(claude, 'settings.json'), 'utf8') === settings0, fs.readFileSync(path.join(claude, 'settings.json'), 'utf8'));
  check('claude: .claude.json is as before, the other MCP server included', fs.readFileSync(claudeJson, 'utf8') === json0, fs.readFileSync(claudeJson, 'utf8'));
  check('claude: no undo copies are left in the config dir, and the skill is kept', !fs.existsSync(path.join(claude, 'state')) && fs.existsSync(path.join(claude, 'skills', 'my-skill', 'SKILL.md')));

  // ---------------------------------------------------------------- the user's later choice, and two syncs at once
  {
    agent(['claude-code', ...claudeArgs, '--yes']);
    const file = path.join(claude, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), statusLine: { type: 'command', command: '~/my-line.sh' } }));
    const un = agent(['claude-code', ...claudeArgs, '--uninstall']);
    check('claude: uninstall keeps a status line chosen after the sync', un.status === 0 && JSON.parse(fs.readFileSync(file, 'utf8')).statusLine?.command === '~/my-line.sh', un.stdout + un.stderr);
    check('claude: and says so', /statusline: .*kept: you chose it later/.test(un.stdout + un.stderr), un.stdout + un.stderr);
    fs.writeFileSync(file, settings0);
    fs.writeFileSync(claudeJson, json0);

    // Chosen after the sync and wrapped by the next one: uninstall gives it back, not the one before.
    agent(['claude-code', ...claudeArgs, '--yes']);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), statusLine: { type: 'command', command: '~/my-line.sh' } }));
    agent(['claude-code', ...claudeArgs, '--yes']);
    agent(['claude-code', ...claudeArgs, '--uninstall']);
    check('claude: uninstall gives back a status line that a later sync wrapped', JSON.parse(fs.readFileSync(file, 'utf8')).statusLine?.command === '~/my-line.sh', fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, settings0);
    fs.writeFileSync(claudeJson, json0);

    // Two runs find the same left-over lock: the other one takes it right after this one looked.
    const lockWs = path.join(tmp, 'left-lock');
    const left = path.join(lockWs, '.dodd', 'packs', 'agent-integration', 'registrations.json.lock');
    fs.mkdirSync(path.dirname(left), { recursive: true });
    fs.writeFileSync(left, '');
    fs.utimesSync(left, 1, 1);
    const stat = fs.statSync;
    let looks = 0;
    let released = false;
    fs.statSync = (f, ...rest) => {
      const seen = stat(f, ...rest);
      if (f !== left) return seen;
      looks++;
      if (looks === 1) {
        fs.rmSync(left);
        fs.writeFileSync(left, '');
      } else if (looks === 4) {
        released = true;
        fs.rmSync(left);
      }
      return seen;
    };
    try {
      check('a left-over lock that another run just took is waited for', withRecordsLock(lockWs, () => released));
    } finally {
      fs.statSync = stat;
    }

    // A folder that can't be written is no other sync: the system's own error is named.
    const open = fs.openSync;
    const refused = (code) => {
      fs.openSync = (f, ...rest) => {
        if (f === left) throw Object.assign(new Error(`${code}: not permitted, open '${f}'`), { code });
        return open(f, ...rest);
      };
      try {
        return withRecordsLock(lockWs, () => 'ran');
      } catch (e) {
        return e.message;
      } finally {
        fs.openSync = open;
      }
    };
    check('a records folder that cannot be written is named as that', ['EACCES', 'EPERM'].every((code) => refused(code).startsWith(`${code}: not permitted`)), refused('EPERM'));

    // Another home is recorded while this one's uninstall runs.
    agent(['claude-code', ...claudeArgs, '--yes']);
    const kept = path.join(fx.ws, '.dodd', 'packs', 'agent-integration', 'registrations.json');
    fs.openSync = (f, ...rest) => {
      if (f === `${kept}.lock`) {
        fs.openSync = open;
        const now = records();
        now.homes['codex:meanwhile'] = {};
        fs.writeFileSync(kept, JSON.stringify(now));
      }
      return open(f, ...rest);
    };
    const gone = homeKeys().length;
    try {
      uninstall({ ws: fx.ws, harness: 'claude-code', argv: claudeArgs, env });
    } finally {
      fs.openSync = open;
    }
    check('uninstall keeps the record of a home that was added while it ran', homeKeys().includes('codex:meanwhile') && homeKeys().length === gone, homeKeys().join(', '));
    const { 'codex:meanwhile': _m, ...others } = records().homes;
    fs.writeFileSync(kept, JSON.stringify({ ...records(), homes: others }));
    fs.writeFileSync(file, settings0);
    fs.writeFileSync(claudeJson, json0);

    // Another sync read the records, holds the lock and writes them a moment later.
    const recordFile = path.join(fx.ws, '.dodd', 'packs', 'agent-integration', 'registrations.json');
    const read = records();
    fs.writeFileSync(`${recordFile}.lock`, '');
    const before = homeKeys().length;
    const child = spawn(process.execPath, [BIN, 'claude-code', ...claudeArgs, '--only', 'mcp', '--yes'], { env, stdio: 'ignore' });
    const done = new Promise((resolve) => child.on('close', resolve));
    for (let n = 0; n < 30 && homeKeys().length === before; n++) await new Promise((r) => setTimeout(r, 100));
    read.homes['codex:other'] = {};
    fs.writeFileSync(recordFile, JSON.stringify(read));
    fs.rmSync(`${recordFile}.lock`);
    check('two syncs at once: both homes keep their record', (await done) === 0 && homeKeys().length === before + 2, homeKeys().join(', '));
    const { 'codex:other': _, ...homes } = records().homes;
    fs.writeFileSync(recordFile, JSON.stringify({ ...records(), homes }));
    agent(['claude-code', ...claudeArgs, '--uninstall']);
  }

  // ---------------------------------------------------------------- Antigravity: the plugin folder, another plugin untouched
  for (const hadPlugin of [false, true]) {
    // The fixture's Antigravity home holds another plugin; the second run adds an earlier Dodd plugin.
    const agy = fx.agy;
    if (hadPlugin) {
      fs.mkdirSync(path.join(agy, 'config', 'plugins', 'dodd', 'skills', 'old'), { recursive: true });
      fs.writeFileSync(path.join(agy, 'config', 'plugins', 'dodd', 'plugin.json'), '{"name":"dodd","version":"old"}\n');
      fs.writeFileSync(path.join(agy, 'config', 'plugins', 'dodd', 'skills', 'old', 'SKILL.md'), '# old\n');
    }
    const before = digest(path.join(agy, 'config'));
    const agyArgs = ['--ws', fx.ws, '--core', CORE_ROOT, '--agy-home', agy, '--only', 'plugin'];
    const aa = agent(['antigravity', ...agyArgs]);
    check(`antigravity (${hadPlugin ? 'an earlier plugin' : 'no plugin'} before): apply writes the plugin`, aa.status === 0 && digest(path.join(agy, 'config')) !== before, aa.stdout + aa.stderr);
    const au = agent(['antigravity', ...agyArgs, '--uninstall']);
    check(`antigravity (${hadPlugin ? 'an earlier plugin' : 'no plugin'} before): uninstall puts the plugins folder back exactly`, au.status === 0 && digest(path.join(agy, 'config')) === before, au.stdout + au.stderr);
  }

  // ---------------------------------------------------------------- skills: only approved copies are delivered (the activation store)
  {
    const home = path.join(tmp, 'codex-skills');
    fs.mkdirSync(path.join(home, 'skills', 'my-skill'), { recursive: true });
    fs.writeFileSync(path.join(home, 'skills', 'my-skill', 'SKILL.md'), '# my skill\n');
    const name = 'fx-approved-skill';
    const working = path.join(fx.ws, '.agents', 'skills', name, 'SKILL.md');
    fs.mkdirSync(path.dirname(working), { recursive: true });
    fs.writeFileSync(working, '---\nname: fx-approved-skill\ndescription: A fixture skill.\n---\n# v1\n');
    const link = path.join(home, 'skills', name);
    const linkedText = () => (fs.existsSync(path.join(link, 'SKILL.md')) ? fs.readFileSync(path.join(link, 'SKILL.md'), 'utf8') : null);
    const attach = () => syncCodex(['--codex-home', home, '--only', 'attach', '--json']);
    const before = attach();
    check('skills: with no approval state, attach links no workspace skill and says the skills are paused', before.status === 0 && !fs.existsSync(link) && /paused/i.test(before.stdout + before.stderr), before.stdout + before.stderr);
    const approveSet = () => approveCurrentGroups(fx.ws, { expected: Object.fromEntries(currentSetPreview(fx.ws).approve.map((a) => [a.group, a.digest])) });
    approveSet();
    const a1 = attach();
    const approvedDir = fs.realpathSync.native(outDir(fx.ws, 'agents', name));
    check('skills: after the owner approves the set, the home links the approved copy, never the working folder', a1.status === 0 && fs.existsSync(link) && fs.realpathSync.native(link) === approvedDir && fs.realpathSync.native(link) !== fs.realpathSync.native(path.dirname(working)) && /# v1/.test(linkedText()), a1.stdout + a1.stderr);
    fs.writeFileSync(working, '---\nname: fx-approved-skill\ndescription: A fixture skill.\n---\n# v2 (not approved)\n');
    const a2 = attach();
    check('skills: an unapproved edit of the working skill is not delivered (the approved v1 stays)', a2.status === 0 && /# v1/.test(linkedText()) && !/v2/.test(linkedText()), `${a2.stdout}${a2.stderr}\n${linkedText()}`);
    const waiting = pendingGroups(fx.ws).groups.find((g) => g.group.includes(name));
    check('skills: the edit waits in Review', !!waiting && waiting.state === 'change', JSON.stringify(waiting));
    approveGroup(fx.ws, { group: waiting.group, expectedCurrentDigest: waiting.current?.digest ?? null, expectedApprovedDigest: waiting.approved?.effectiveDigest ?? null });
    const a3 = attach();
    check('skills: once the owner approves the edit, the next sync delivers it', a3.status === 0 && /v2/.test(linkedText()), `${a3.stdout}${a3.stderr}\n${linkedText()}`);
    const un = agent(['codex', '--ws', fx.ws, '--codex-home', home, '--uninstall', '--json']);
    check('skills: uninstall detaches the home the pack attached; the user\'s own skill stays', un.status === 0 && !fs.existsSync(link) && fs.readFileSync(path.join(home, 'skills', 'my-skill', 'SKILL.md'), 'utf8') === '# my skill\n', un.stdout + un.stderr);
  }

  // ---------------------------------------------------------------- disable: the core's built-in sync finds the pack's registration current
  {
    const reg = syncCodex(['--codex-home', fx.homes.two, '--check', '--json']);
    fs.mkdirSync(path.join(fx.ws, '.dodd'), { recursive: true });
    fs.writeFileSync(path.join(fx.ws, '.dodd', 'machine.yaml'), 'packOverrides:\n  agent-integration:\n    enabled: false\n');
    const builtin = syncCodex(['--codex-home', fx.homes.two, '--check', '--json']);
    check('disabled pack: dodd sync codex --check finds home two current', reg.status === 0 && builtin.status === 0 && json(builtin)?.pieces.every((x) => x.state === 'ok' || x.state === 'skipped'), builtin.stdout + builtin.stderr);
    const four = path.join(tmp, 'codex-four');
    const keys = homeKeys().length;
    const off = syncCodex(['--codex-home', four, '--json']);
    check('disabled pack: an apply runs the built-in code (it syncs, and the pack records nothing)', off.status === 0 && fs.existsSync(path.join(four, 'config.toml')) && homeKeys().length === keys, off.stdout + off.stderr);
    fs.rmSync(path.join(fx.ws, '.dodd', 'machine.yaml'));
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`\nagent-sync selftest: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
