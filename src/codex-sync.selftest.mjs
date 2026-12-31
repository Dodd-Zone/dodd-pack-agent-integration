#!/usr/bin/env node
// Self-test for codex-sync (ops/scripts/codex-sync.mjs, docs/codex.md): the
// config.toml table editor, the mcp piece, the AGENTS.md flattener and the modes.
// Temp folders only: every run passes its own Codex home, and a fake codex
// (DODD_CODEX_BIN) stands in for the CLI. The real ~/.codex is never written;
// the last check proves its config.toml is untouched.
//
//   node ops/scripts/codex-sync.selftest.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runCodexSync, withDoddHooks, hookStatus, CODEX_HOOKS, CODEX_HOOKS_V1 } from './codex-sync.mjs';
import { deleteTableKey, readTable, readTopLevel, replaceTable, setTableKey, setTopLevel, tableRange, tomlHeaders, splitLines } from './lib/codex-toml.mjs';
import { buildAgentsMd, flattenImports, readHeader } from './lib/codex-agents-md.mjs';
import { CORE_ROOT, importCore, inspectInstructionImports } from './core.mjs';
import { FOLDER_NAMES, ORDINARY_PATHS, POWERSHELLS, SCRIPT_FOLDER_NAMES, receivedArgs, runAsCodex, writeArgvStub } from './lib/command-shells.mjs';
import { restoreHooks } from './registrations.mjs';

const CORE = CORE_ROOT;
const SCRIPT = path.join(CORE, 'ops', 'scripts', 'codex-sync.mjs');
let passed = 0;
let failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) passed++;
  else {
    failed++;
    console.log(`FAIL ${name}${detail ? `\n     ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  }
};

const realConfig = path.join(os.homedir(), '.codex', 'config.toml');
const realBefore = fs.existsSync(realConfig) ? fs.statSync(realConfig).mtimeMs : null;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-codex-sync-'));
const put = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const fake = path.join(tmp, 'fake-codex.mjs');
put(fake, "console.log('codex-cli 0.166.0');\n");

// A config.toml shaped like a real one (synthetic: nothing is copied from a real file).
const FIXTURE = [
  'model = "gpt-x"',
  'model_reasoning_effort = "high"',
  '',
  '[mcp_servers.alpha]',
  'command = "npx"',
  'args = ["-y", "alpha-mcp"]',
  '',
  '[mcp_servers.alpha.env]',
  'ALPHA_TOKEN = "not-a-real-token"',
  '',
  '[mcp_servers.beta]',
  'url = "https://example.invalid/mcp"',
  "bearer_token_env_var = 'BETA'",
  '',
  "[projects.'C:\\Work\\one']",
  'trust_level = "trusted"',
  '',
  '[projects."c:\\\\work\\\\two"]',
  'trust_level = "trusted"',
  '',
  '[plugins."browser@openai-bundled"]',
  'enabled = true',
  '',
  '[notice]',
  'text = """',
  '[mcp_servers.dodd]',
  'command = "not a header, inside a multi-line string"',
  '"""',
  '',
  '[[profiles_list]]',
  'name = "a"',
  '',
  '# hook trust',
  '[hooks.state."postman:hooks/codex-hooks.json:session_start:0:0"]',
  'trusted_hash = "sha256:0000"',
  '',
].join('\n');

const ws = path.join(tmp, 'ws');
const core = path.join(tmp, 'core');
const home = path.join(tmp, 'codex-home');
put(path.join(ws, 'content', 'README.md'), '# content\n');
put(path.join(core, 'Codex.core.md'), '# Codex preamble\n\nRead `CLAUDE.core.md` in this checkout.\nThe filename is historical.\n\nUse what the host has.\n');
// Lines joined with LF (keeps "\n@file" out of the source, which the leak scan reads as an address).
const L = (...lines) => `${lines.join('\n')}\n`;
put(path.join(core, 'CLAUDE.core.md'), L('# Core', '', 'Core rules.', '', '@nested/inner.md'));
put(path.join(core, 'nested', 'inner.md'), '---\ntitle: inner\n---\n\n## Inner\n\nInner rules.\n');
put(path.join(ws, 'CLAUDE.md'), L('<!-- TOOL:START -->', '# Managed block', '<!-- TOOL:END -->', '', '# Workspace', '', '@../core/CLAUDE.core.md', '', '```text', '@not-an-import.md', '```', '', 'Workspace notes.'));
const config = path.join(home, 'config.toml');
const env = { ...process.env, DODD_CODEX_BIN: fake, CODEX_HOME: home };
const run = (mode, extra = {}) => runCodexSync({ ws, core, codexHome: home, mode, env, home: tmp, ...extra });
const piece = (res, name) => res.pieces.find((p) => p.piece === name);

// ------------------------------------------------------------ toml editor
{
  const lines = splitLines(FIXTURE);
  const headers = tomlHeaders(lines).map((h) => h.path.join('.'));
  check('headers skip a [table] line inside a multi-line string', !headers.includes('mcp_servers.dodd'), headers);
  check('quoted keys parse (literal and basic, with dots and @)', headers.includes('projects.C:\\Work\\one') && headers.includes('projects.c:\\work\\two') && headers.includes('plugins.browser@openai-bundled'), headers);
  check('array-of-tables headers are seen', tomlHeaders(lines).some((h) => h.array && h.path[0] === 'profiles_list'));
  const alpha = readTable(FIXTURE, ['mcp_servers', 'alpha']);
  check('readTable reads values and the env sub-table', alpha.values.command === 'npx' && alpha.values.args.length === 2 && alpha.values.env.ALPHA_TOKEN === 'not-a-real-token', alpha.values);
  const r = tableRange(lines, ['mcp_servers', 'alpha']);
  check('a table range covers its sub-tables and stops before the next table', lines[r.start] === '[mcp_servers.alpha]' && lines[r.end - 1].startsWith('ALPHA_TOKEN'), r);
  check('readTopLevel reads a key before the first table', readTopLevel(FIXTURE, 'model') === 'gpt-x' && readTopLevel(FIXTURE, 'project_doc_max_bytes') === undefined);
  const capped = setTopLevel(FIXTURE, 'project_doc_max_bytes', '65536');
  check('setTopLevel inserts above the first table, rest unchanged', readTopLevel(capped, 'project_doc_max_bytes') === 65536 && capped.endsWith(FIXTURE.slice(FIXTURE.indexOf('[mcp_servers.alpha]'))), capped.slice(0, 120));
  const recapped = setTopLevel(capped, 'project_doc_max_bytes', '81920');
  check('setTopLevel replaces the existing line only', recapped === capped.replace('project_doc_max_bytes = 65536', 'project_doc_max_bytes = 81920'));
  check('setTopLevel on a file that starts with a table keeps a blank line', setTopLevel('[a]\nx = 1\n', 'k', '1') === 'k = 1\n\n[a]\nx = 1\n', setTopLevel('[a]\nx = 1\n', 'k', '1'));
  const crlf = FIXTURE.replace(/\n/g, '\r\n');
  const replaced = replaceTable(crlf, ['mcp_servers', 'beta'], ['[mcp_servers.beta]', 'url = "https://example.invalid/other"']);
  const outside = (t) => t.replace(/\[mcp_servers\.beta\][\s\S]*?(?=\r?\n\r?\n\[projects)/, '<beta>');
  check('replaceTable keeps CRLF and every byte outside the table', outside(replaced) === outside(crlf) && replaced.includes('url = "https://example.invalid/other"\r\n'), outside(replaced).slice(0, 200));
  // Windows line endings and no final newline: a '\r' without its '\n' at the end is no valid TOML.
  const T = ['t'];
  const open = '[t]\r\na = "1"\r\nz = "z"';
  const added = setTableKey(open, T, 'k', '"2"');
  const ends = { added, changed: setTableKey(open, T, 'z', '"2"'), removed: deleteTableKey(added, T, 'k'), putBack: deleteTableKey(setTableKey(open, T, 'z', '"2"'), T, 'z', ['z = "z"']), table: replaceTable(open, T, ['[t]', 'b = 1']), newTable: replaceTable(open, ['u'], ['[u]', 'b = 1']), top: setTopLevel('a = 1\r\nb = 2', 'c', '3') };
  check('CRLF without a final newline: no edit leaves a lone line ending', Object.values(ends).every((x) => !/\r(?!\n)|[^\r]\n/.test(x)), ends);
  check('CRLF without a final newline: a key added and removed, or set and put back, gives the same bytes', ends.removed === open && ends.putBack === open, ends);
}

// ------------------------------------------------------------ mcp piece
{
  put(config, FIXTURE);
  const before = fs.readFileSync(config, 'utf8');
  const mtime = fs.statSync(config).mtimeMs;
  const dry = run('dry-run', { only: 'mcp' });
  check('dry-run writes nothing', fs.readFileSync(config, 'utf8') === before && fs.statSync(config).mtimeMs === mtime && piece(dry, 'mcp').state === 'would change');
  check('dry-run shows only the dodd table', piece(dry, 'mcp').diff.every((l) => !/alpha|beta|ALPHA_TOKEN|trusted_hash/.test(l)) && piece(dry, 'mcp').diff.some((l) => l.includes('[mcp_servers.dodd]')), piece(dry, 'mcp').diff);
  const chk = run('check', { only: 'mcp' });
  check('check reports a missing registration as drift, exit 1', chk.exit === 1 && piece(chk, 'mcp').reason === 'missing' && fs.readFileSync(config, 'utf8') === before);
  const s1 = run('sync', { only: 'mcp' });
  const after = fs.readFileSync(config, 'utf8');
  check('sync registers dodd', s1.exit === 0 && piece(s1, 'mcp').state === 'changed', s1.pieces);
  check('sync appends: every byte of the old file is kept', after.startsWith(before) && after.slice(before.length).trimStart().startsWith('[mcp_servers.dodd]'), after.slice(before.length));
  const t = readTable(after, ['mcp_servers', 'dodd']);
  const launcher = path.join(core, 'services', 'mcp', 'bin', 'dodd-mcp.mjs');
  check('the dodd table defaults to Streamable HTTP url and timeouts', t.values.url === 'http://127.0.0.1:38474/mcp/codex' && t.values.command === undefined && t.values.args === undefined && t.values.env === undefined && t.values.startup_timeout_sec === 30 && t.values.tool_timeout_sec === 600, t.values);
  const s2 = run('sync', { only: 'mcp' });
  check('a second sync is a no-op', piece(s2, 'mcp').state === 'ok' && fs.readFileSync(config, 'utf8') === after);

  // A legacy stdio dodd table in the middle, pointing elsewhere,
  // with an extra env var, an extra key and a larger startup timeout.
  const mid = FIXTURE.replace('[mcp_servers.beta]', '[mcp_servers.dodd]\ncommand = "node"\nargs = ["C:/old/core/services/mcp/bin/dodd-mcp.mjs"]\nstartup_timeout_sec = 45\nenabled = true\n\n[mcp_servers.dodd.env]\nDODD_HOME = "C:/old/ws"\nEXTRA = "keep-me"\n\n[mcp_servers.beta]');
  put(config, mid);
  const dry2 = run('dry-run', { only: 'mcp' });
  check('dry-run masks the values of keys it does not manage', piece(dry2, 'mcp').diff.some((l) => /EXTRA = <not shown>/.test(l)) && !piece(dry2, 'mcp').diff.some((l) => l.includes('keep-me')), piece(dry2, 'mcp').diff);
  const s3 = run('sync', { only: 'mcp' });
  const fixed = fs.readFileSync(config, 'utf8');
  const t3 = readTable(fixed, ['mcp_servers', 'dodd']);
  check('sync migrates a legacy stdio table to HTTP in place', piece(s3, 'mcp').reason === 'differs' && t3.values.url === 'http://127.0.0.1:38474/mcp/codex' && t3.values.command === undefined && t3.values.args === undefined && t3.values.env === undefined, t3.values);
  check('sync keeps unmanaged keys and a larger timeout when migrating to HTTP', t3.values.enabled === true && t3.values.startup_timeout_sec === 45 && t3.values.tool_timeout_sec === 600, t3.values);
  const strip = (s) => s.replace(/\[mcp_servers\.dodd\][\s\S]*?(?=\n\n\[mcp_servers\.beta\])/, '<dodd>');
  check('sync changes nothing outside the dodd table', strip(fixed) === strip(mid), strip(fixed).slice(0, 300));
  check('a second sync after a rewrite is a no-op', piece(run('sync', { only: 'mcp' }), 'mcp').state === 'ok' && fs.readFileSync(config, 'utf8') === fixed);

  const stdioRun = run('sync', { only: 'mcp', transport: 'stdio' });
  const tStdio = readTable(fs.readFileSync(config, 'utf8'), ['mcp_servers', 'dodd']);
  check('stdio opt-in restores launcher, DODD_HOME, timeouts and keeps enabled', piece(stdioRun, 'mcp').state === 'changed' && tStdio.values.url === undefined && tStdio.values.command === 'node' && tStdio.values.args[0] === launcher && tStdio.values.env.DODD_HOME === ws && tStdio.values.enabled === true, tStdio.values);

  const portRun = run('sync', { only: 'mcp', mcpPort: 39474 });
  const tPort = readTable(fs.readFileSync(config, 'utf8'), ['mcp_servers', 'dodd']);
  check('--mcp-port overrides HTTP port and strips stdio keys again', piece(portRun, 'mcp').state === 'changed' && tPort.values.url === 'http://127.0.0.1:39474/mcp/codex' && tPort.values.command === undefined && tPort.values.env === undefined, tPort.values);

  put(config, '[mcp_servers]\ndodd = { command = "node" }\n');
  const inline = run('sync', { only: 'mcp' });
  check('an inline dodd definition is refused, not duplicated', piece(inline, 'mcp').state === 'fail' && fs.readFileSync(config, 'utf8') === '[mcp_servers]\ndodd = { command = "node" }\n', inline.pieces);

  const parent = 'names = [\n  "x",\n]\nmcp_servers = { other = { command = "x" } }\n';
  put(config, parent);
  const inlineParent = run('sync', { only: 'mcp' });
  check('an inline mcp_servers is refused: a table beside it is not valid TOML', piece(inlineParent, 'mcp').state === 'fail' && inlineParent.exit === 1 && fs.readFileSync(config, 'utf8') === parent, inlineParent.pieces);
  check('--check does not call an inline mcp_servers fine', run('check', { only: 'mcp' }).exit === 1);
  put(config, 'note = """\nmcp_servers = 1\n"""\n');
  check('a line in a long string is not taken for a definition', piece(run('sync', { only: 'mcp' }), 'mcp').state === 'changed');

  // The user's own keys and sub-tables of the dodd table: a list over several lines, an approval per tool.
  const list = 'enabled_tools = [\n  "task_list", # [\n  "task_get"\n]';
  const approvals = ['[mcp_servers.dodd.tools.task_list]\napproval_mode = "approve"', '[mcp_servers.dodd.tools.task_get]\napproval_mode = "prompt"'];
  const rest = '[x]\ny = [\n  ["a"]\n]\n';
  put(config, `model = "m"\n\n[mcp_servers.dodd]\nurl = "http://127.0.0.1:1111/mcp/codex"\n${list}\n\n${approvals.join('\n\n')}\n\n${rest}`);
  run('sync', { only: 'mcp' });
  const own = fs.readFileSync(config, 'utf8');
  check('a rewrite keeps a list over several lines whole', own.includes(list), own);
  check('a rewrite keeps the approval of each tool', approvals.every((a) => own.includes(a)), own);
  check('a rewrite changes nothing after the dodd table', own.endsWith(`\n\n${rest}`) && tomlHeaders(splitLines(own)).length === 4, own);
  run('sync', { only: 'mcp', mcpPort: 39474 });
  run('sync', { only: 'mcp' });
  check('two more rewrites give the same file', fs.readFileSync(config, 'utf8') === own, fs.readFileSync(config, 'utf8'));

  fs.rmSync(home, { recursive: true, force: true });
  const fresh = run('sync', { only: 'mcp' });
  check('sync creates config.toml when there is none', piece(fresh, 'mcp').state === 'changed' && readTable(fs.readFileSync(config, 'utf8'), ['mcp_servers', 'dodd']).values.url === 'http://127.0.0.1:38474/mcp/codex');
}

// ------------------------------------------------------------ flattener
{
  const built = buildAgentsMd(ws, core, { home: tmp });
  const t = built.text;
  check('no import issues on the fixture', built.issues.length === 0, built.issues);
  check('the header names the sources, relative, with both hashes', /^<!-- GENERATED by dodd codex sync from \.\.\/core\/Codex\.core\.md, CLAUDE\.md, \.\.\/core\/CLAUDE\.core\.md, \.\.\/core\/nested\/inner\.md; sources sha256:[0-9a-f]{16}; body sha256:[0-9a-f]{16}\./.test(t), t.split('\n')[0]);
  check('the header holds no absolute path', !t.split('\n')[0].includes(tmp));
  check('the preamble drops its CLAUDE.core.md bridge paragraph only', t.includes('# Codex preamble') && t.includes('Use what the host has.') && !t.includes('Read `CLAUDE.core.md`') && !t.includes('The filename is historical'));
  const order = ['# Codex preamble', '<!-- TOOL:START -->', '<!-- TOOL:END -->','# Workspace', '# Core', 'Core rules.', '## Inner', 'Inner rules.', '@not-an-import.md', 'Workspace notes.'].map((s) => t.indexOf(s));
  check('nested imports are inlined in order, managed-block markers kept', order.every((n, i) => n >= 0 && (i === 0 || n > order[i - 1])), order);
  check('an imported file loses its frontmatter', !t.includes('title: inner'));
  check('no @import line is left outside fences, fenced ones untouched', !/^@\.\.\/core/m.test(t) && !/^@nested/m.test(t) && t.includes(L('```text', '@not-an-import.md', '```')));
  check('two builds are byte-identical', buildAgentsMd(ws, core, { home: tmp }).text === t);

  // Cycle, missing target, depth limit, duplicate import.
  const fx = path.join(tmp, 'fx');
  put(path.join(fx, 'a.md'), L('A', '@b.md'));
  put(path.join(fx, 'b.md'), L('B', '@a.md'));
  const cyc = flattenImports(path.join(fx, 'a.md'));
  check('a cycle is reported', cyc.issues.some((i) => i.kind === 'cycle'), cyc.issues);
  put(path.join(fx, 'm.md'), '@gone.md\n');
  check('a missing target is reported with its source line', flattenImports(path.join(fx, 'm.md')).issues.some((i) => i.kind === 'missing' && i.line === 1));
  for (let n = 0; n < 8; n++) put(path.join(fx, `d${n}.md`), `D${n}\n${n < 7 ? `@d${n + 1}.md` : ''}\n`);
  check('imports deeper than 5 levels are reported', flattenImports(path.join(fx, 'd0.md')).issues.some((i) => i.kind === 'limit'));
  put(path.join(fx, 'dup.md'), L('@once.md', '@once.md'));
  put(path.join(fx, 'once.md'), 'ONCE\n');
  const dup = flattenImports(path.join(fx, 'dup.md'));
  check('a file imported twice is inlined once', dup.text.split('ONCE').length === 2 && dup.text.includes('already included above'), dup.text);
}

// ------------------------------------------------------------ agents-md piece
{
  const agents = path.join(ws, 'AGENTS.md');
  fs.rmSync(home, { recursive: true, force: true });
  const dry = run('dry-run', { only: 'agents-md' });
  check('dry-run does not create AGENTS.md', !fs.existsSync(agents) && piece(dry, 'agents-md').state === 'would change');
  const s1 = run('sync', { only: 'agents-md' });
  const first = fs.readFileSync(agents, 'utf8');
  check('sync writes AGENTS.md and reminds about the workspace commit', piece(s1, 'agents-md').state === 'changed' && /commit AGENTS\.md/.test(piece(s1, 'agents-md').detail));
  const s2 = run('sync', { only: 'agents-md' });
  check('a second sync is byte-identical and ok', piece(s2, 'agents-md').state === 'ok' && fs.readFileSync(agents, 'utf8') === first);
  fs.writeFileSync(agents, first.replace(/\n/g, '\r\n'));
  check('a CRLF checkout of the same file is still current', piece(run('check', { only: 'agents-md' }), 'agents-md').state === 'ok');
  fs.writeFileSync(agents, first.replace('Workspace notes.', 'Workspace notes, edited.'));
  check('a hand edit is detected', piece(run('check', { only: 'agents-md' }), 'agents-md').reason === 'hand-edited');
  fs.writeFileSync(agents, first);
  fs.appendFileSync(path.join(core, 'nested', 'inner.md'), '\nMore inner rules.\n');
  const stale = run('check', { only: 'agents-md' });
  check('a changed source makes it stale (exit 1)', piece(stale, 'agents-md').reason === 'stale' && stale.exit === 1, stale.pieces);
  run('sync', { only: 'agents-md' });
  check('sync refreshes a stale file', readHeader(fs.readFileSync(agents, 'utf8')).bodyMatches && piece(run('check', { only: 'agents-md' }), 'agents-md').state === 'ok');

  fs.writeFileSync(agents, '# Hand-written AGENTS.md\n');
  const own = run('sync', { only: 'agents-md' });
  check('a hand-written AGENTS.md is never overwritten', piece(own, 'agents-md').state === 'fail' && piece(own, 'agents-md').reason === 'not-generated' && fs.readFileSync(agents, 'utf8') === '# Hand-written AGENTS.md\n', own.pieces);
  fs.rmSync(agents);

  // Over budget: a 40 KB pack fragment. Refused with per-source bytes until --raise-cap.
  put(path.join(tmp, 'pack', 'CLAUDE.fragment.md'), `# Pack\n\n${'Pack rule line that takes space.\n'.repeat(1300)}`);
  const PACK_IMPORT = L('', '@../pack/CLAUDE.fragment.md');
  fs.appendFileSync(path.join(ws, 'CLAUDE.md'), PACK_IMPORT);
  put(config, FIXTURE);
  const before = fs.readFileSync(config, 'utf8');
  const over = run('sync', { only: 'agents-md' });
  const p = piece(over, 'agents-md');
  check('over budget: sync refuses, writes nothing, exit 1', p.state === 'fail' && p.reason === 'over-budget' && !fs.existsSync(agents) && over.exit === 1, over.pieces);
  check('over budget: the detail lists bytes per source', /CLAUDE\.md \d[\d,]* B/.test(p.detail) && /\.\.\/pack\/CLAUDE\.fragment\.md [\d,]+ B/.test(p.detail) && p.cap === 32768, p.detail);
  const overCheck = run('check', { only: 'agents-md' });
  check('over budget: check is drift (exit 1), computed with no AGENTS.md', piece(overCheck, 'agents-md').reason === 'over-budget' && overCheck.exit === 1 && piece(overCheck, 'agents-md').exists === false);
  const dryCap = run('dry-run', { only: 'agents-md', raiseCap: true });
  check('--raise-cap with --dry-run writes nothing', fs.readFileSync(config, 'utf8') === before && !fs.existsSync(agents) && piece(dryCap, 'agents-md').diff[0].startsWith('config.toml: project_doc_max_bytes = '), piece(dryCap, 'agents-md'));
  const raised = run('sync', { only: 'agents-md', raiseCap: true });
  const cfgAfter = fs.readFileSync(config, 'utf8');
  const cap = readTopLevel(cfgAfter, 'project_doc_max_bytes');
  check('--raise-cap sets project_doc_max_bytes above the size and writes AGENTS.md', piece(raised, 'agents-md').state === 'changed' && cap >= piece(raised, 'agents-md').bytes && cap % 16384 === 0 && fs.existsSync(agents), { cap, p: piece(raised, 'agents-md') });
  check('--raise-cap changes config.toml by one line only', cfgAfter.replace(/^project_doc_max_bytes = \d+\n/m, '') === before, cfgAfter.slice(0, 200));
  check('after --raise-cap, check is ok', piece(run('check', { only: 'agents-md' }), 'agents-md').state === 'ok');
  const again = run('sync', { only: 'agents-md', raiseCap: true });
  check('--raise-cap never touches a cap that is already enough', piece(again, 'agents-md').state === 'ok' && fs.readFileSync(config, 'utf8') === cfgAfter);

  // Pack-less, the same workspace fits the default cap.
  fs.writeFileSync(path.join(ws, 'CLAUDE.md'), fs.readFileSync(path.join(ws, 'CLAUDE.md'), 'utf8').replace(PACK_IMPORT, ''));
  check('a pack-less workspace fits 32 KiB', buildAgentsMd(ws, core, { home: tmp }).bytes < 32768);
}

// ------------------------------------------------------------ the CLI and exit codes
{
  fs.rmSync(path.join(ws, 'AGENTS.md'), { force: true });
  fs.rmSync(home, { recursive: true, force: true });
  const cli = (args, extraEnv = {}) => spawnSync(process.execPath, [SCRIPT, '--ws', ws, '--core', core, '--codex-home', home, ...args], { encoding: 'utf8', env: { ...env, ...extraEnv } });
  const none = cli(['--check', '--json'], { DODD_CODEX_BIN: path.join(tmp, 'no-such-codex.exe') });
  const noneJson = JSON.parse(none.stdout);
  check('--check with no codex exits 2 and never looks on PATH', none.status === 2 && noneJson.codex.found === false && noneJson.pieces.every((x) => x.state === 'skipped'), none.stdout);
  check('no codex: nothing is created', !fs.existsSync(home) && !fs.existsSync(path.join(ws, 'AGENTS.md')));
  const drift = cli(['--check']);
  check('--check with drift exits 1 and writes nothing', drift.status === 1 && !fs.existsSync(home) && !fs.existsSync(path.join(ws, 'AGENTS.md')), drift.stdout);
  const sync = cli([]);
  check('sync exits 0 and prints the commit reminder', sync.status === 0 && /commit it in the workspace/.test(sync.stdout), sync.stdout + sync.stderr);
  const ok = cli(['--check', '--json']);
  check('--check after sync exits 0, all pieces ok (attach is opt-in: skipped)', ok.status === 0 && JSON.parse(ok.stdout).pieces.every((x) => x.state === 'ok' || (x.piece === 'attach' && x.reason === 'not-attached')), ok.stdout);
  check('--only of a later piece is refused (exit 2)', cli(['--only', 'skills']).status === 2);
  check('--raise-cap with --check is refused (exit 2)', cli(['--check', '--raise-cap']).status === 2);
}

// ------------------------------------------------------------ hooks piece: the Dodd checkpoint and facts hooks (T-0118)
{
  const core = path.join(tmp, 'hcore');
  const ws = path.join(tmp, 'hws');
  const own = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'python3 mine.py' }] }], PreToolUse: [{ matcher: 'shell', hooks: [{ type: 'command', command: 'x' }] }] } };
  const once = withDoddHooks(own, { core, ws });
  const doddIn = (doc, event) => (doc.hooks[event] ?? []).flatMap((g) => g.hooks).filter((h) => /codex-hook\.mjs/.test(h.command));
  check('hooks: every Dodd handler is set once in its event, naming codex-hook.mjs <mode> --ws', CODEX_HOOKS.every((s) => doddIn(once, s.event).filter((h) => h.command.includes(` ${s.mode} --ws `)).length === 1) && doddIn(once, 'Stop').length === 2, JSON.stringify(once));
  check('hooks: the new handlers are SessionStart, UserPromptSubmit, PreToolUse (Bash, apply_patch, MCP) and a 600 s Stop verify', ['SessionStart:session-start', 'UserPromptSubmit:prompt', 'PreToolUse:tool', 'Stop:verify'].every((id) => CODEX_HOOKS.some((s) => `${s.event}:${s.mode}` === id)) && CODEX_HOOKS.length === 7 && once.hooks.PreToolUse.at(-1).matcher === '^(Bash|apply_patch|mcp__.*)$' && doddIn(once, 'Stop').at(-1).timeout === 600);
  check('hooks: the user\'s own hooks are kept', once.hooks.Stop.some((g) => g.hooks.some((h) => h.command === 'python3 mine.py')) && once.hooks.PreToolUse[0].matcher === 'shell' && once.hooks.PreToolUse[0].hooks[0].command === 'x');
  const twice = withDoddHooks(once, { core, ws });
  check('hooks: setting them again changes nothing (no duplicates)', JSON.stringify(twice) === JSON.stringify(once));
  const moved = withDoddHooks(once, { core: path.join(tmp, 'other-core'), ws });
  check('hooks: a new core path replaces the old Dodd handler', moved.hooks.PreCompact.flatMap((g) => g.hooks).filter((h) => /codex-hook/.test(h.command)).length === 1 && moved.hooks.PreCompact.flatMap((g) => g.hooks).some((h) => h.command.includes('other-core')));
  check('hooks: no file or garbage starts from an empty object', withDoddHooks(null, { core, ws }).hooks.Stop.length === 2 && withDoddHooks([], { core, ws }).hooks.PostCompact.length === 1 && withDoddHooks({ hooks: [] }, { core, ws }).hooks.SessionStart.length === 1);

  // The three handlers earlier cores wrote: byte for byte what the old withDoddHooks wrote, so a
  // trust Codex holds for them (hash of the definition, keyed by event, group and handler index) stands.
  const script = path.join(core, 'plugins', 'dodd', 'hooks', 'codex-hook.mjs');
  const v1Group = (mode) => ({ hooks: [{ type: 'command', command: `node "${script}" ${mode} --ws "${ws}"`, timeout: 10, statusMessage: 'Dodd: session facts and checkpoint' }] });
  const v1 = { hooks: { PreCompact: [v1Group('precompact')], PostCompact: [v1Group('postcompact')], Stop: [v1Group('stop')] } };
  const up = withDoddHooks(v1, { core, ws });
  check('hooks: upgrading a v1 file keeps the three handlers byte-identical at the same group and handler index', CODEX_HOOKS_V1.every((m) => {
    const ev = { precompact: 'PreCompact', postcompact: 'PostCompact', stop: 'Stop' }[m];
    return JSON.stringify(up.hooks[ev][0]) === JSON.stringify(v1.hooks[ev][0]);
  }), JSON.stringify(up.hooks.Stop));
  check('hooks: the verify handler is its own group after the facts Stop group', up.hooks.Stop.length === 2 && /\sverify --ws /.test(up.hooks.Stop[1].hooks[0].command) && up.hooks.Stop[1].hooks.length === 1);
  const st = hookStatus(v1, { core, ws });
  check('hooks: status of a v1 file: the four new handlers are missing, the three old ones current', st.missing.join() === 'SessionStart:session-start,UserPromptSubmit:prompt,PreToolUse:tool,Stop:verify' && st.changed.length === 0 && st.current.length === 3 && st.extra.length === 0, JSON.stringify(st));
  const edited = JSON.parse(JSON.stringify(up));
  edited.hooks.Stop[0].hooks[0].timeout = 30;
  // A user group after Dodd's: sync moves Dodd's to the end, a new index for Codex's trust.
  edited.hooks.SessionStart.push({ hooks: [{ type: 'command', command: 'echo mine' }] });
  edited.hooks.Interrupt = [{ hooks: [{ type: 'command', command: `node "${script}" interrupt --ws "${ws}"` }] }];
  const st2 = hookStatus(edited, { core, ws });
  check('hooks: status names a changed definition, a moved group and a Dodd handler this core no longer writes', st2.changed.includes('Stop:stop') && st2.changed.includes('SessionStart:session-start') && st2.extra.includes('Interrupt:interrupt') && st2.missing.length === 0, JSON.stringify(st2));
  const cleaned = withDoddHooks(edited, { core, ws });
  check('hooks: sync drops a Dodd handler no longer written and the event it leaves empty', !cleaned.hooks.Interrupt && cleaned.hooks.SessionStart[0].hooks[0].command === 'echo mine');
}

// ------------------------------------------------------------ hooks piece: how paths are quoted in the commands
{
  const commandsOf = (doc) => Object.values(doc.hooks).flat().flatMap((g) => g.hooks).map((h) => h.command);
  // Ordinary paths: what earlier versions wrote, byte for byte, or Codex would ask to trust every hook again.
  const earlier = (p) => `"${p.split('"').join('\\"')}"`;
  const changed = [];
  // On Windows only its own form: path.join puts backslashes in the script path there.
  for (const platform of process.platform === 'win32' ? ['win32'] : ['win32', 'darwin', 'linux']) {
    const paths = platform === 'win32' ? [...ORDINARY_PATHS.win32, 'C:\\100% %TEMP%\\dodd', '\\\\server\\share\\dodd', 'D:\\'] : ORDINARY_PATHS.posix;
    for (const p of paths) {
      const core = p.startsWith('\\\\') || p === 'D:\\' ? paths[0] : p; // The core is read, and a test opens no network share or other drive.
      const script = path.join(core, 'plugins', 'dodd', 'hooks', 'codex-hook.mjs');
      const want = CODEX_HOOKS.map((h) => `node ${earlier(script)} ${h.mode} --ws ${earlier(p)}`).sort();
      const got = commandsOf(withDoddHooks(null, { core, ws: p, platform })).sort();
      if (JSON.stringify(got) !== JSON.stringify(want)) changed.push([platform, p, got[0]]);
    }
  }
  check('hooks: ordinary paths are written as before', changed.length === 0, changed);

  // Awkward ones: the shell Codex uses runs the commands, and the script says what it received.
  const wrong = [];
  const unknown = [];
  const drive = path.parse(tmp).root;
  const shells = process.platform === 'win32' ? POWERSHELLS : [undefined];
  for (const [i, name] of FOLDER_NAMES.entries()) {
    const core = path.join(tmp, 'quoted-cores', SCRIPT_FOLDER_NAMES[i % SCRIPT_FOLDER_NAMES.length]);
    const script = writeArgvStub(path.join(core, 'plugins', 'dodd', 'hooks', 'codex-hook.mjs'));
    for (const ws of i === 0 ? [drive, path.join(tmp, name)] : [path.join(tmp, name)]) {
      const doc = withDoddHooks(null, { core, ws });
      const st = hookStatus(doc, { core, ws });
      if (st.current.length !== CODEX_HOOKS.length || st.missing.length || st.changed.length || st.extra.length) wrong.push({ name, st });
      const spec = CODEX_HOOKS[i % CODEX_HOOKS.length];
      for (const shell of shells) {
        const r = runAsCodex(commandsOf(doc).find((c) => c.includes(` ${spec.mode} --ws `)), {}, shell);
        if (JSON.stringify(receivedArgs(r)) !== JSON.stringify([spec.mode, '--ws', ws])) wrong.push({ name, ws, shell, out: r.stdout, err: r.stderr });
      }
      // The earlier form of the same hooks is still Dodd's: none counts as missing, sync replaces each and uninstall removes them.
      const mine = { hooks: [{ type: 'command', command: 'echo mine' }] };
      const old = { hooks: { SessionStart: [mine] } };
      for (const h of CODEX_HOOKS) (old.hooks[h.event] ??= []).push({ hooks: [{ type: 'command', command: `node ${earlier(script)} ${h.mode} --ws ${earlier(ws)}`, timeout: h.timeout }] });
      const seen = hookStatus(old, { core, ws });
      if (seen.missing.length || seen.extra.length || commandsOf(withDoddHooks(old, { core, ws })).length !== CODEX_HOOKS.length + 1 || JSON.stringify(restoreHooks(old, [])) !== JSON.stringify({ hooks: { SessionStart: [mine] } })) unknown.push({ name, seen });
    }
  }
  check('hooks: core and workspace folders with special characters, and a drive root, reach codex-hook.mjs unchanged and count as set', wrong.length === 0, wrong);
  check('hooks: handlers in the earlier form are recognised, replaced and removed', unknown.length === 0, unknown);
}

// ------------------------------------------------------------ hooks piece through the CLI, on a temp Codex home
{
  const core = path.join(tmp, 'hcore2');
  const ws = path.join(tmp, 'hws2');
  fs.mkdirSync(path.join(ws, 'content'), { recursive: true });
  const home = path.join(tmp, 'hhome');
  const script = path.join(core, 'plugins', 'dodd', 'hooks', 'codex-hook.mjs');
  const v1Group = (mode) => ({ hooks: [{ type: 'command', command: `node "${script}" ${mode} --ws "${ws}"`, timeout: 10, statusMessage: 'Dodd: session facts and checkpoint' }] });
  const mine = { type: 'command', command: 'python3 mine.py', timeout: 5 };
  put(path.join(home, 'hooks.json'), `${JSON.stringify({ hooks: { PreCompact: [v1Group('precompact')], PostCompact: [v1Group('postcompact')], Stop: [v1Group('stop')], SessionStart: [{ matcher: 'startup', hooks: [mine] }] } }, null, 2)}\n`);
  const before = fs.readFileSync(path.join(home, 'hooks.json'), 'utf8');
  const cli = (args) => spawnSync(process.execPath, [SCRIPT, '--ws', ws, '--core', core, '--codex-home', home, '--only', 'hooks', ...args], { encoding: 'utf8', env: { ...env } });
  const chk = cli(['--check', '--json']);
  const chkJson = JSON.parse(chk.stdout || '{}');
  check('hooks --check on a v1 file: drift that names the four new handlers, exit 1', chk.status === 1 && chkJson.pieces[0].state === 'drift' && /missing: SessionStart:session-start, UserPromptSubmit:prompt, PreToolUse:tool, Stop:verify/.test(chkJson.pieces[0].detail), chk.stdout);
  const dry = cli(['--dry-run']);
  check('hooks --dry-run: prints the diff and writes nothing', dry.status === 0 && /would change/.test(dry.stdout) && /\+.*session-start --ws/.test(dry.stdout) && fs.readFileSync(path.join(home, 'hooks.json'), 'utf8') === before, dry.stdout);
  const sync = cli([]);
  check('hooks sync: changed, and asks to trust only the four new handlers', sync.status === 0 && /trust the 4 new or changed Dodd hooks \(SessionStart:session-start, UserPromptSubmit:prompt, PreToolUse:tool, Stop:verify\)/.test(sync.stdout) && !/Stop:stop/.test(sync.stdout.split('Next:')[1] ?? ''), sync.stdout);
  const after = JSON.parse(fs.readFileSync(path.join(home, 'hooks.json'), 'utf8'));
  check('hooks sync: the v1 handlers are unchanged and the user\'s SessionStart hook stays first', JSON.stringify(after.hooks.Stop[0]) === JSON.stringify(v1Group('stop')) && JSON.stringify(after.hooks.PreCompact[0]) === JSON.stringify(v1Group('precompact')) && JSON.stringify(after.hooks.SessionStart[0].hooks[0]) === JSON.stringify(mine) && after.hooks.SessionStart.length === 2);
  const again = cli([]);
  const text2 = fs.readFileSync(path.join(home, 'hooks.json'), 'utf8');
  check('hooks sync twice: ok, nothing written, no trust line', again.status === 0 && /hooks\s+ok: Dodd hooks set/.test(again.stdout) && !/Next: in Codex, run \/hooks/.test(again.stdout) && text2 === `${JSON.stringify(after, null, 2)}\n`, again.stdout);
  const ok = JSON.parse(cli(['--check', '--json']).stdout);
  check('hooks --check after sync: ok, listing the seven handlers', ok.exit === 0 && ok.pieces[0].state === 'ok' && ok.pieces[0].handlers.length === 7, JSON.stringify(ok.pieces[0]));
}

// ------------------------------------------------------------ codex-hook.mjs: facts and the checkpoint from a Codex rollout
{
  const { runCodexHook } = await importCore('plugins/dodd/hooks/codex-hook.mjs');
  const ws = path.join(tmp, 'cxws');
  fs.mkdirSync(path.join(ws, 'content'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'dodd.config.yaml'), '{}\n');
  const sid = '019a0000-1111-2222-3333-444455556666';
  const rollout = path.join(tmp, 'rollout.jsonl');
  const ri = (payload) => JSON.stringify({ timestamp: '2026-11-20T00:00:00Z', type: 'response_item', payload });
  fs.writeFileSync(rollout, [
    ri({ type: 'custom_tool_call', name: 'exec', call_id: 'c1', input: '*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch' }),
    ri({ type: 'custom_tool_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'Script failed\nScript error:\napply_patch verification failed: T-0118' }] }),
    JSON.stringify({ type: 'compacted', payload: { message: 'Decided: keep the hook small. Open: the trust step.' } }),
  ].join('\n') + '\n');
  const input = { session_id: sid, transcript_path: rollout, cwd: ws, hook_event_name: 'PreCompact', trigger: 'auto', turn_id: 't1', model: 'm' };
  check('codex-hook: PreCompact prints nothing (Codex ignores text; continue:false would stop it)', runCodexHook('precompact', input, { ws, env: {} }) === '');
  const shapes = JSON.parse(fs.readFileSync(path.join(ws, '.dodd', 'codex', 'hook-payloads.json'), 'utf8'));
  check('codex-hook: the payload field names and types are recorded, never values', shapes.precompact.fields.trigger === 'string' && !JSON.stringify(shapes).includes('auto') && !JSON.stringify(shapes).includes(sid));
  const facts = fs.readFileSync(path.join(ws, '.dodd', 'sessions', sid, 'facts.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  check('codex-hook: facts from a Codex rollout (calls, a failure with its signature, a compaction)', facts[0].harness === 'codex' && facts[0].tools.exec === 1 && /apply_patch verification failed/.test(facts[0].errors[0]?.sig ?? '') && facts[0].compactions.length === 1, JSON.stringify(facts[0]));
  check('codex-hook: PostCompact prints nothing', runCodexHook('postcompact', { ...input, hook_event_name: 'PostCompact' }, { ws, env: {} }) === '');
  const cp = fs.readFileSync(path.join(ws, '.dodd', 'sessions', sid, 'checkpoint.md'), 'utf8');
  check('codex-hook: the checkpoint has the rollout\'s compaction summary and the patched file', cp.includes('harness: codex') && cp.includes('keep the hook small') && cp.includes('src/a.ts'), cp);
  check('codex-hook: Stop prints {} (Codex wants JSON there)', runCodexHook('stop', { ...input, hook_event_name: 'Stop' }, { ws, env: {} }) === '{}');
  check('codex-hook: DODD_CHECKPOINT=0 still answers Stop with {} and writes nothing new', runCodexHook('stop', input, { ws, env: { DODD_CHECKPOINT: '0' } }) === '{}');
  const r = spawnSync(process.execPath, [path.join(CORE_ROOT, 'plugins', 'dodd', 'hooks', 'codex-hook.mjs'), 'stop', '--ws', ws], { input: 'not json', encoding: 'utf8' });
  check('codex-hook CLI: bad stdin, exit 0, stdout {} and nothing on stderr', r.status === 0 && r.stdout === '{}' && r.stderr === '', JSON.stringify({ s: r.status, o: r.stdout, e: r.stderr }));
}

// ------------------------------------------------------------ AGENTS.md is the one this core writes
{
  // With the workspace's copy of Dodd's rules, which a core from 0.67 writes and Codex would not load by itself.
  const rws = path.join(tmp, 'rules-ws');
  put(path.join(rws, '.claude', 'rules', 'dodd-core.md'), '# The copy of the rules\n');
  const own = await importCore('ops/scripts/lib/codex-agents-md.mjs');
  for (const [what, claude] of [['alone', '# ws\n'], ['imported by CLAUDE.md', '# ws\n\n@.claude/rules/dodd-core.md\n']]) {
    put(path.join(rws, 'CLAUDE.md'), claude);
    const mine = buildAgentsMd(rws, CORE, { home: tmp }).text;
    check(`AGENTS.md is the one this core writes, the rules file ${what}`, mine === own.buildAgentsMd(rws, CORE, { home: tmp }).text, mine);
  }
}

// ------------------------------------------------------------ instruction-imports: generated files are leaves
{
  const iws = path.join(tmp, 'iws');
  put(path.join(iws, 'CLAUDE.md'), '# ws\n');
  put(path.join(iws, 'AGENTS.md'), L('<!-- GENERATED by dodd codex sync from CLAUDE.md; sources sha256:0; body sha256:0. -->', '', 'Read `CLAUDE.core.md` for more.', '@missing.md'));
  const res = inspectInstructionImports(iws, { home: tmp });
  check('a generated AGENTS.md is a leaf: its inlined text is not followed', res.issues.length === 0 && res.files.find((f) => f.file === path.join(iws, 'AGENTS.md'))?.generated === true, res.issues);
}

fs.rmSync(tmp, { recursive: true, force: true });
if (realBefore !== null) check('the real ~/.codex/config.toml was not touched', fs.statSync(realConfig).mtimeMs === realBefore);

console.log(`codex-sync selftest: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
