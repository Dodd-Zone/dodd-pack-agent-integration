#!/usr/bin/env node
// dodd codex sync: make a Codex install match this Dodd workspace (docs/codex.md).
//
//   node ops/scripts/codex-sync.mjs [--ws <workspace>] [--check | --dry-run] [--json]
//        [--only mcp|agents-md|hooks|attach] [--stdio | --transport http|stdio] [--mcp-port <port>]
//        [--raise-cap [bytes]] [--codex-home <dir>] [--core <dir>]
//        [--attach | --detach] [--skill-links auto|on|off]
//
// Pieces (later units add skills and agents):
//   mcp        [mcp_servers.dodd] in <codex home>/config.toml: by default registers the shared
//              Streamable HTTP endpoint url = "http://127.0.0.1:38474/mcp/codex" (or --stdio for
//              the legacy per-session node <core>/services/mcp/bin/dodd-mcp.mjs launcher), with
//              startup_timeout_sec 30, tool_timeout_sec 600. Only that table is rewritten; every
//              other byte of config.toml stays as it was.
//   agents-md  <workspace>/AGENTS.md: the workspace CLAUDE.md with its @imports inlined, after a
//              Codex preamble, with a hash header. Refused when over Codex's project_doc_max_bytes
//              (32 KiB unless config.toml sets it); --raise-cap sets that key, as an explicit opt-in.
//   hooks      <codex home>/hooks.json: the Dodd hooks, each node <core>/plugins/dodd/hooks/codex-hook.mjs
//              <mode> --ws <workspace> (CODEX_HOOKS): PreCompact, PostCompact and Stop (facts, the
//              checkpoint, the log reminder), SessionStart and UserPromptSubmit (lessons, notices, model
//              advice), PreToolUse for Bash, apply_patch and MCP tools (lessons, guards, git guard), and
//              a second Stop handler (verify, 600 s). Only handlers whose command names codex-hook.mjs
//              are Dodd's; every other hook in the file is kept as it was. Codex runs a non-managed hook
//              only after the user trusts it in /hooks, and asks again whenever its definition changes.
//              A hooks.json that is a symbolic link stays one: its target is written.
//   attach     (opt-in: --attach or --only attach; kept current once a home is attached) makes every
//              Codex session in this home, whatever its folder, see the workspace (docs/attach.md): a
//              managed block at the top of <codex home>/AGENTS.md (the everywhere text, then the
//              workspace's CLAUDE.attach.md inlined), the workspace .codex/config.toml
//              [shell_environment_policy.set] keys, and links <codex home>/skills/<name> to the approved
//              copy of each <workspace>/.agents/skills/<name> (docs/activation.md; not one ~/.agents/skills already has; none in ~/.codex
//              itself unless --skill-links on). --detach removes exactly what it added.
//
// Modes: sync (default) changes what differs and prints ok / changed / skipped / fail per piece.
// --check changes nothing; exit 0 all ok, 1 drift or failure, 2 cannot check (no codex).
// --dry-run changes nothing and prints the diffs sync would apply. --json prints the result for doctor.
//
// The workspace is --ws, else DODD_HOME. The Codex home is --codex-home, else CODEX_HOME, else
// ~/.codex. codex is found on PATH, or at DODD_CODEX_BIN (then never on PATH). Nothing is committed:
// the workspace AGENTS.md is committed by the session, by the workspace's own rule.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compareVersions } from './core.mjs';
import { catalogAllows, catalogForCore } from './core.mjs';
import { isStagingWorkspace } from './core.mjs';
import { CORE_ROOT, installPath, samePath as sameReal } from './core.mjs';
import { definedInline, lineDiff, readTable, readTopLevel, replaceTable, setTopLevel, splitLines, tableRange, tomlKey, tomlString, writeFileAtomic } from './lib/codex-toml.mjs';
import { DEFAULT_CAP, buildAgentsMd, compareAgentsMd, perSource } from './lib/codex-agents-md.mjs';
import { DEFAULT_MCP_PORT, mcpEndpointUrl } from './core.mjs';
import { attachPieceResult, isAttached, planAttach } from './lib/attach.mjs';
import { quoteCommandArg } from './lib/command-quote.mjs';
import { assertUnchanged, forReport, isObject, readUserJson, readUserText } from './lib/user-file.mjs';

const SCRIPT_CORE = installPath(CORE_ROOT);
/** The Codex version this was built and checked against; older ones get a warning. */
export const CODEX_TESTED = '0.166.0';
export const PIECES = ['mcp', 'agents-md', 'hooks', 'attach'];
const LATER = ['skills', 'agents'];
/**
 * The Dodd handlers in <codex home>/hooks.json, in the order they are written: each is one
 * group `{ matcher?, hooks: [{ type: 'command', command: node <core>/.../codex-hook.mjs <mode>
 * --ws <workspace>, timeout, statusMessage }] }` appended to its event. Codex keys a handler's
 * trust by <file>:<event>:<group index>:<handler index> and the hash of its definition
 * (command, timeout, statusMessage, matcher), never the script: the first three are byte for
 * byte what earlier cores wrote, and each event's Dodd groups go last in this order, so a
 * trust given to them survives. A new handler needs its own trust in /hooks.
 */
export const CODEX_HOOKS = [
  { event: 'PreCompact', mode: 'precompact', timeout: 10, statusMessage: 'Dodd: session facts and checkpoint' },
  { event: 'PostCompact', mode: 'postcompact', timeout: 10, statusMessage: 'Dodd: session facts and checkpoint' },
  { event: 'Stop', mode: 'stop', timeout: 10, statusMessage: 'Dodd: session facts and checkpoint' },
  { event: 'SessionStart', mode: 'session-start', timeout: 10, statusMessage: 'Dodd: lessons and session' },
  { event: 'UserPromptSubmit', mode: 'prompt', timeout: 10, statusMessage: 'Dodd: lessons, notices and model advice' },
  { event: 'PreToolUse', mode: 'tool', matcher: '^(Bash|apply_patch|mcp__.*)$', timeout: 15, statusMessage: 'Dodd: lessons and git guard' },
  { event: 'Stop', mode: 'verify', timeout: 600, statusMessage: 'Dodd: verify changed worktrees' },
];
/** The handlers the hooks piece wrote before the lessons hooks (core 0.50 and earlier). */
export const CODEX_HOOKS_V1 = ['precompact', 'postcompact', 'stop'];
/** The Codex events the Dodd hooks handle, and the codex-hook.mjs mode of each (the first, for Stop). */
export const CODEX_HOOK_EVENTS = Object.fromEntries([...CODEX_HOOKS].reverse().map((h) => [h.event, h.mode]));
const DODD_HOOK_RE = /codex-hook\.mjs/;
const MCP_TABLE = ['mcp_servers', 'dodd'];
const STARTUP_TIMEOUT = 30;
const TOOL_TIMEOUT = 600;

const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && path.resolve(a).replace(/[\\/]+$/, '').toLowerCase() === path.resolve(b).replace(/[\\/]+$/, '').toLowerCase();
const read = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

/** Find codex: DODD_CODEX_BIN (a file; .mjs/.js run with node), else `codex` on PATH. */
export function findCodex(env = process.env) {
  const pinned = env.DODD_CODEX_BIN;
  let r;
  if (pinned) {
    if (!fs.existsSync(pinned)) return { found: false, why: `DODD_CODEX_BIN is set, but ${pinned} does not exist` };
    r = /\.(mjs|cjs|js)$/i.test(pinned)
      ? spawnSync(process.execPath, [pinned, '--version'], { encoding: 'utf8', timeout: 15000, env })
      : spawnSync(`"${pinned}" --version`, { encoding: 'utf8', timeout: 15000, shell: true, env });
  } else {
    // One command string: on Windows codex is an npm .cmd shim, which needs the shell.
    r = spawnSync('codex --version', { encoding: 'utf8', timeout: 15000, shell: true, windowsHide: true, env });
  }
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  const version = /(\d+\.\d+\.\d+)/.exec(out)?.[1];
  if (r.error || r.status !== 0 || !version) return { found: false, why: pinned ? `${pinned} --version did not answer with a version` : 'codex is not on PATH' };
  return { found: true, version, bin: pinned || 'codex', old: compareVersions(version, CODEX_TESTED) < 0 };
}

export function codexHomeOf(opts = {}, env = process.env) {
  return path.resolve(opts.codexHome || env.CODEX_HOME || path.join(os.homedir(), '.codex'));
}

/** The desired [mcp_servers.dodd] lines, keeping unmanaged table keys and larger timeouts. */
function mcpBlock({ core, ws, transport = 'http', mcpUrl }, current) {
  const launcher = path.join(core, 'services', 'mcp', 'bin', 'dodd-mcp.mjs');
  const managed = new Set(['url', 'command', 'args', 'env', 'startup_timeout_sec', 'tool_timeout_sec']);
  const keep = Object.entries(current.raw || {}).filter(([k]) => !managed.has(k)).flatMap(([, lines]) => lines.map((l) => l.replace(/\r$/, '')));
  const startup = Math.max(STARTUP_TIMEOUT, Number.isInteger(current.values?.startup_timeout_sec) ? current.values.startup_timeout_sec : 0);
  const tool = Math.max(TOOL_TIMEOUT, Number.isInteger(current.values?.tool_timeout_sec) ? current.values.tool_timeout_sec : 0);
  // The user's own sub-tables (an approval per tool, headers) stay; only env is Dodd's.
  const subs = (current.subs || []).filter((s) => s.key !== 'env').flatMap((s) => ['', ...s.lines.map((l) => l.replace(/\r$/, ''))]);
  if (transport === 'stdio') {
    const env = { ...(current.values?.env && typeof current.values.env === 'object' ? current.values.env : {}), DODD_HOME: ws };
    const envLines = Object.entries(env).filter(([, v]) => typeof v === 'string').map(([k, v]) => `${tomlKey(k)} = ${tomlString(v)}`);
    return {
      launcher,
      lines: [
        '[mcp_servers.dodd]',
        'command = "node"',
        `args = [${tomlString(launcher)}]`,
        `startup_timeout_sec = ${startup}`,
        `tool_timeout_sec = ${tool}`,
        ...keep,
        '',
        '[mcp_servers.dodd.env]',
        ...envLines,
        ...subs,
      ],
    };
  }
  return {
    launcher,
    url: mcpUrl,
    lines: [
      '[mcp_servers.dodd]',
      `url = ${tomlString(mcpUrl)}`,
      `startup_timeout_sec = ${startup}`,
      `tool_timeout_sec = ${tool}`,
      ...keep,
      ...subs,
    ],
  };
}

/** Compare the dodd table with the desired state: [] when in sync, else the differences. */
function mcpDrift(table, { core, ws, transport = 'http', mcpUrl }) {
  const v = table.values;
  const launcher = path.join(core, 'services', 'mcp', 'bin', 'dodd-mcp.mjs');
  const out = [];
  if (transport === 'stdio') {
    if (v.url !== undefined) out.push(`url is set (${JSON.stringify(v.url)}) in stdio mode`);
    if (v.command !== 'node') out.push(`command is ${JSON.stringify(v.command ?? null)}, not "node"`);
    if (!Array.isArray(v.args) || v.args.length !== 1 || !samePath(v.args[0], launcher)) out.push(`args do not point at ${launcher}`);
    const home = v.env?.DODD_HOME;
    if (!samePath(home, ws)) out.push(`DODD_HOME is ${home ? JSON.stringify(home) : 'unset'}, not this workspace`);
  } else {
    if (v.url !== mcpUrl) out.push(`url is ${v.url ? JSON.stringify(v.url) : 'unset'}, not ${JSON.stringify(mcpUrl)}`);
    if (v.command !== undefined || v.args !== undefined) out.push('legacy stdio keys (command/args) are still set');
    if (v.env !== undefined) out.push('legacy stdio [mcp_servers.dodd.env] is still set');
  }
  if (!(Number.isInteger(v.startup_timeout_sec) && v.startup_timeout_sec >= STARTUP_TIMEOUT)) out.push(`startup_timeout_sec is ${v.startup_timeout_sec ?? 'unset'} (wants >= ${STARTUP_TIMEOUT})`);
  if (!(Number.isInteger(v.tool_timeout_sec) && v.tool_timeout_sec >= TOOL_TIMEOUT)) out.push(`tool_timeout_sec is ${v.tool_timeout_sec ?? 'unset'} (wants >= ${TOOL_TIMEOUT})`);
  return out;
}

/** The text of the dodd table only (for diffs; never print the rest of config.toml). */
function tableText(text, tablePath) {
  if (!text) return '';
  const lines = splitLines(text);
  const r = tableRange(lines, tablePath);
  return r ? lines.slice(r.start, r.end).join('\n') : '';
}

function pieceMcp(ctx) {
  const { mode, configFile, transport, mcpUrl } = ctx;
  if (isStagingWorkspace(ctx.ws)) return { piece: 'mcp', state: 'skipped', reason: 'staging', detail: 'staging copy: Codex keeps the prod workspace registered' };
  const { text: found, raw, bom } = readUserText(configFile);
  const text = found ?? '';
  if (text && definedInline(text, ['mcp_servers'], 'dodd') && !tableRange(splitLines(text), MCP_TABLE)) {
    return { piece: 'mcp', state: 'fail', reason: 'unsupported', detail: `mcp_servers, or dodd in it, is defined inline or with dotted keys in ${configFile}; write it as [mcp_servers.<name>] tables and rerun` };
  }
  const table = readTable(text, MCP_TABLE);
  const drift = table.found ? mcpDrift(table, ctx) : ['not registered'];
  if (!drift.length) {
    return {
      piece: 'mcp',
      state: 'ok',
      reason: null,
      detail: transport === 'stdio' ? `dodd registered (stdio), DODD_HOME is this workspace` : `dodd registered (${mcpUrl})`,
    };
  }
  const reason = table.found ? 'differs' : 'missing';
  const block = mcpBlock(ctx, table);
  const next = replaceTable(text, MCP_TABLE, block.lines);
  // Only the dodd table is ever shown, and values of keys this tool does not
  // manage (another env var, a header) are masked: they may hold secrets.
  const SHOWN = /^(url|command|args|startup_timeout_sec|tool_timeout_sec|DODD_HOME)$/;
  const diff = lineDiff(tableText(text, MCP_TABLE), tableText(next, MCP_TABLE), { context: 10 }).map((l) => {
    const m = /^([-+ ] )\s*("[^"]*"|'[^']*'|[A-Za-z0-9_.-]+)\s*=/.exec(l);
    return m && !SHOWN.test(m[2].replace(/^["']|["']$/g, '')) ? `${m[0]} <not shown>` : l;
  });
  if (mode === 'check') return { piece: 'mcp', state: 'drift', reason, detail: drift.join('; ') };
  if (mode === 'dry-run') return { piece: 'mcp', state: 'would change', reason, detail: drift.join('; '), diff };
  assertUnchanged(configFile, raw);
  writeFileAtomic(configFile, bom + next);
  return { piece: 'mcp', state: 'changed', reason, detail: `${table.found ? 'updated' : 'registered'} dodd in ${configFile}` };
}

function pieceAgentsMd(ctx) {
  const { mode, ws, core, configFile } = ctx;
  const file = path.join(ws, 'AGENTS.md');
  const built = buildAgentsMd(ws, core, { home: ctx.home });
  if (built.issues.length) {
    const i = built.issues[0];
    const where = i.from ? `${path.relative(ws, i.from)}:${i.line} -> ` : '';
    return { piece: 'agents-md', state: 'fail', reason: 'imports', detail: `${where}${i.file}: ${i.message}${built.issues.length > 1 ? ` (and ${built.issues.length - 1} more)` : ''}` };
  }
  let configText = (read(configFile) ?? '').replace(/^\uFEFF/, '');
  const capSet = readTopLevel(configText, 'project_doc_max_bytes');
  let cap = Number.isInteger(capSet) && capSet > 0 ? capSet : DEFAULT_CAP;
  const sizes = { bytes: built.bytes, cap, capFrom: Number.isInteger(capSet) ? 'config.toml' : 'Codex default', sources: built.sources };
  const cmp = compareAgentsMd(file, built);
  if (cmp.reason === 'unreadable') return { piece: 'agents-md', state: mode === 'check' ? 'drift' : 'fail', reason: 'unreadable', detail: cmp.detail, ...sizes };
  const notes = [];
  // Raise the cap only when asked, and never lower one that is already higher.
  let capChange = null;
  if (built.bytes > cap && ctx.raiseCap !== undefined) {
    const wanted = Number.isInteger(ctx.raiseCap) ? ctx.raiseCap : Math.ceil((built.bytes + 8192) / 16384) * 16384;
    if (wanted < built.bytes) return { piece: 'agents-md', state: 'fail', reason: 'over-budget', detail: `--raise-cap ${wanted} is below the ${built.bytes} bytes AGENTS.md needs`, ...sizes };
    capChange = { from: cap, to: wanted };
  }
  const over = built.bytes > cap && !capChange;
  if (over) {
    const detail = `over budget: ${built.bytes.toLocaleString('en-US')} B > project_doc_max_bytes ${cap.toLocaleString('en-US')} B (${sizes.capFrom}); Codex would drop the rest silently. Sources: ${perSource(built.sources)}. Fix: slim the instructions, or rerun with --raise-cap`;
    return { piece: 'agents-md', state: mode === 'check' ? 'drift' : 'fail', reason: 'over-budget', detail, exists: cmp.reason !== 'missing', fileState: cmp.reason || 'ok', ...sizes };
  }
  if (cmp.diskBytes && cmp.diskBytes > cap && !capChange) notes.push(`the file on disk is ${cmp.diskBytes} B (line endings), over the cap`);
  if (cmp.state === 'ok' && !capChange) return { piece: 'agents-md', state: 'ok', reason: null, detail: `current, ${built.bytes.toLocaleString('en-US')} of ${cap.toLocaleString('en-US')} B${notes.length ? `; ${notes.join('; ')}` : ''}`, ...sizes };
  if (cmp.reason === 'not-generated' && mode !== 'check') {
    return { piece: 'agents-md', state: 'fail', reason: 'not-generated', detail: `${file} exists and was not generated by codex-sync: move it aside (keep what you need in CLAUDE.md) and rerun`, ...sizes };
  }
  const what = [cmp.state === 'ok' ? null : cmp.detail, capChange ? `project_doc_max_bytes ${capChange.from} -> ${capChange.to} (--raise-cap)` : null].filter(Boolean).join('; ');
  if (mode === 'check') return { piece: 'agents-md', state: 'drift', reason: cmp.reason, detail: what, ...sizes };
  if (mode === 'dry-run') {
    const diff = cmp.reason === 'missing' ? [`+ (new file, ${built.bytes} B, from ${built.sources.map((s) => s.rel).join(', ')})`] : lineDiff(read(file) || '', built.text);
    if (capChange) diff.unshift(`config.toml: project_doc_max_bytes = ${capChange.to}`);
    return { piece: 'agents-md', state: 'would change', reason: cmp.reason, detail: what, diff, ...sizes };
  }
  if (capChange) {
    const was = readUserText(configFile);
    configText = setTopLevel(was.text ?? '', 'project_doc_max_bytes', String(capChange.to));
    assertUnchanged(configFile, was.raw);
    writeFileAtomic(configFile, was.bom + configText);
    cap = capChange.to;
  }
  if (cmp.state !== 'ok') writeFileAtomic(file, built.text, { shared: true });
  return {
    piece: 'agents-md',
    state: 'changed',
    reason: cmp.reason,
    detail: `${cmp.state === 'ok' ? 'AGENTS.md unchanged' : `wrote AGENTS.md (${built.bytes.toLocaleString('en-US')} of ${cap.toLocaleString('en-US')} B)`}${capChange ? `; set project_doc_max_bytes = ${capChange.to} in ${configFile}` : ''}; commit AGENTS.md in the workspace by its own rule`,
    ...sizes,
    cap,
  };
}

/** A path in a hook command, always in double quotes: Codex runs it through PowerShell on Windows, else the user's shell. */
const quoteArg = (p, platform) => quoteCommandArg(p, { platform, shell: 'powershell', quotes: 'double' });

/** The Dodd handlers this core writes (CODEX_HOOKS, less those the capability catalog rules out here). */
export function doddHookSpecs(core) {
  const catalog = catalogForCore(core);
  return CODEX_HOOKS.filter((h) => !catalog || catalogAllows(catalog, `hook:${h.mode}`, 'codex', process.platform));
}

/** One Dodd handler group, as hooks.json holds it. */
function doddGroup(spec, { core, ws, platform }) {
  const script = path.join(core, 'plugins', 'dodd', 'hooks', 'codex-hook.mjs');
  const handler = { type: 'command', command: `node ${quoteArg(script, platform)} ${spec.mode} --ws ${quoteArg(ws, platform)}`, timeout: spec.timeout, statusMessage: spec.statusMessage };
  return spec.matcher ? { matcher: spec.matcher, hooks: [handler] } : { hooks: [handler] };
}

/**
 * hooks.json with the Dodd handlers set: in every event, each Dodd handler (a command naming
 * codex-hook.mjs) is removed from its group and groups left empty are dropped; then one group
 * per CODEX_HOOKS entry is appended to its event, in that order. Everything else is kept.
 */
export function withDoddHooks(current, { core, ws, platform }) {
  const next = current && typeof current === 'object' && !Array.isArray(current) ? JSON.parse(JSON.stringify(current)) : {};
  if (!next.hooks || typeof next.hooks !== 'object' || Array.isArray(next.hooks)) next.hooks = {};
  const specs = doddHookSpecs(core);
  const events = [...new Set([...Object.keys(next.hooks), ...CODEX_HOOKS.map((h) => h.event)])];
  for (const event of events) {
    if (!Array.isArray(next.hooks[event])) {
      if (!specs.some((h) => h.event === event)) continue;
      next.hooks[event] = [];
    }
    const groups = next.hooks[event]
      .map((g) => (g && Array.isArray(g.hooks) ? { ...g, hooks: g.hooks.filter((h) => !DODD_HOOK_RE.test(String(h?.command ?? ''))) } : g))
      .filter((g) => !g || !Array.isArray(g.hooks) || g.hooks.length);
    for (const spec of specs.filter((h) => h.event === event)) groups.push(doddGroup(spec, { core, ws, platform }));
    if (groups.length) next.hooks[event] = groups;
    else delete next.hooks[event];
  }
  return next;
}

/** The Dodd handlers of a hooks.json: one `<event>:<mode>` per handler naming codex-hook.mjs. */
export function doddHandlersIn(hooksJson) {
  const out = [];
  const hooks = hooksJson && typeof hooksJson === 'object' && hooksJson.hooks && typeof hooksJson.hooks === 'object' ? hooksJson.hooks : {};
  for (const [event, groups] of Object.entries(hooks)) {
    for (const g of Array.isArray(groups) ? groups : []) {
      for (const h of Array.isArray(g?.hooks) ? g.hooks : []) {
        const cmd = String(h?.command ?? '');
        if (DODD_HOOK_RE.test(cmd)) out.push(`${event}:${/codex-hook\.mjs"?\s+([\w-]+)/.exec(cmd)?.[1] ?? '?'}`);
      }
    }
  }
  return out;
}

function pieceHooks(ctx) {
  const { mode, codexHome } = ctx;
  if (isStagingWorkspace(ctx.ws)) return { piece: 'hooks', state: 'skipped', reason: 'staging', detail: 'staging copy: Codex keeps the prod workspace hooks' };
  const file = path.join(codexHome, 'hooks.json');
  let was;
  try {
    was = readUserJson(file);
    if (was.value && was.value.hooks !== undefined && !isObject(was.value.hooks)) throw new Error(`"hooks" in ${file} is no object, so nothing was changed in it. Repair it, then run this again`);
  } catch (e) {
    return { piece: 'hooks', state: 'fail', reason: 'unreadable', detail: e.message };
  }
  const { text, raw } = was;
  const current = was.value ?? {};
  const event = Object.entries(current.hooks ?? {}).find(([, v]) => !Array.isArray(v));
  if (event) return { piece: 'hooks', state: 'fail', reason: 'unreadable', detail: `"hooks.${event[0]}" in ${file} is no list, so nothing was changed in it. Repair it, then run this again` };
  const next = withDoddHooks(current, ctx);
  const before = `${JSON.stringify(current, null, 2)}\n`;
  const after = `${JSON.stringify(next, null, 2)}\n`;
  const st = hookStatus(current, ctx);
  const handlers = st.all.join(', ');
  const toTrust = [...st.missing, ...st.changed];
  const lists = [st.missing.length ? `missing: ${st.missing.join(', ')}` : null, st.changed.length ? `changed: ${st.changed.join(', ')}` : null, st.extra.length ? `no longer written: ${st.extra.join(', ')}` : null].filter(Boolean).join('; ');
  const base = { handlers: st.all, missing: st.missing, changed: st.changed, extra: st.extra };
  if (text && before === after) return { piece: 'hooks', state: 'ok', reason: null, detail: `Dodd hooks set in ${file}: ${handlers} (Codex runs each once trusted in /hooks)`, ...base };
  const reason = text ? 'differs' : 'missing';
  if (mode === 'check') return { piece: 'hooks', state: 'drift', reason, detail: `the Dodd hooks in ${file} are ${text ? 'out of date' : 'not installed'}${lists ? ` (${lists})` : ''}`, ...base };
  if (mode === 'dry-run') return { piece: 'hooks', state: 'would change', reason, detail: `would set the Dodd hooks in ${file}${lists ? ` (${lists})` : ''}`, diff: lineDiff(text ? before : '', after, { context: 3 }), ...base };
  fs.mkdirSync(codexHome, { recursive: true });
  assertUnchanged(file, raw);
  writeFileAtomic(file, after);
  const trust = toTrust.length
    ? `then trust them in Codex: run /hooks and trust ${toTrust.length === 1 ? 'the new or changed Dodd hook' : `the ${toTrust.length} new or changed Dodd hooks`} (${toTrust.join(', ')}); Codex skips a hook until you do, and asks again after any change to its definition`
    : 'the Dodd handlers themselves are unchanged, so their trust in /hooks stands';
  return { piece: 'hooks', state: 'changed', reason, detail: `set the Dodd hooks in ${file}; ${trust}`, ...base };
}

/**
 * Each Dodd handler this core writes (`<event>:<mode>`), by its state in the current hooks.json:
 * missing, changed (another definition or place, which Codex trusts anew) or current; and the
 * Dodd handlers the file has that this core no longer writes.
 */
export function hookStatus(current, ctx) {
  const specs = doddHookSpecs(ctx.core);
  const next = withDoddHooks(current, ctx);
  const have = doddHandlersIn(current);
  const groupsOf = (doc, event) => (Array.isArray(doc?.hooks?.[event]) ? doc.hooks[event] : []);
  const out = { all: [], missing: [], changed: [], current: [], extra: [] };
  for (const spec of specs) {
    const id = `${spec.event}:${spec.mode}`;
    out.all.push(id);
    if (!have.includes(id)) {
      out.missing.push(id);
      continue;
    }
    // Same index and definition as what sync writes, or it is a new handler for Codex's trust.
    const want = groupsOf(next, spec.event);
    const i = want.findIndex((g) => (g?.hooks ?? []).some((h) => DODD_HOOK_RE.test(String(h?.command ?? '')) && new RegExp(`codex-hook\\.mjs"?\\s+${spec.mode}\\s`).test(h.command)));
    const same = i >= 0 && JSON.stringify(groupsOf(current, spec.event)[i]) === JSON.stringify(want[i]);
    (same ? out.current : out.changed).push(id);
  }
  for (const id of have) if (!out.all.includes(id) && !out.extra.includes(id)) out.extra.push(id);
  return out;
}

function pieceAttach(ctx) {
  const { mode, codexHome, ws } = ctx;
  if (isStagingWorkspace(ws)) return { piece: 'attach', state: 'skipped', reason: 'staging', detail: 'staging copy: only the prod workspace attaches a home' };
  if (!ctx.attach && !ctx.detach && !isAttached('codex', codexHome)) {
    return { piece: 'attach', state: 'skipped', reason: 'not-attached', detail: `${codexHome} is not attached (optional): codex-sync --only attach gives every Codex session there the workspace's everywhere text, environment and skills` };
  }
  const plan = planAttach({ harness: 'codex', ws, home: codexHome, userHome: ctx.home, detach: !!ctx.detach, skillLinks: ctx.skillLinks || 'auto' });
  return attachPieceResult(plan, mode, { fix: `node <core>/ops/scripts/codex-sync.mjs --only attach --codex-home "${codexHome}"` });
}

const RUN = { mcp: pieceMcp, 'agents-md': pieceAgentsMd, hooks: pieceHooks, attach: pieceAttach };

/**
 * Run codex-sync. Returns { exit, codex, codexHome, configFile, workspace, core, mode, pieces }.
 * opts: { ws, core, codexHome, mode: 'sync'|'check'|'dry-run', only, raiseCap, env, home }.
 */
export function runCodexSync(opts) {
  const env = opts.env || process.env;
  const mode = opts.mode || 'sync';
  const ws = path.resolve(opts.ws);
  const core = path.resolve(opts.core || SCRIPT_CORE);
  const codexHome = codexHomeOf(opts, env);
  const configFile = path.join(codexHome, 'config.toml');
  const transport = opts.transport === 'stdio' ? 'stdio' : 'http';
  const envPort = Number.parseInt(env.DODD_MCP_PORT || '', 10);
  const mcpPort = Number.isInteger(opts.mcpPort) && opts.mcpPort >= 1 && opts.mcpPort <= 65535
    ? opts.mcpPort
    : Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535
      ? envPort
      : DEFAULT_MCP_PORT;
  const mcpUrl = mcpEndpointUrl({ harness: 'codex', port: mcpPort });
  const base = { workspace: ws, core, codexHome, configFile, mode, transport, mcpPort };
  const codex = findCodex(env);
  const only = opts.only ? [opts.only] : PIECES;
  if (!codex.found) {
    return { ...base, exit: 2, codex, pieces: only.map((piece) => ({ piece, state: 'skipped', reason: 'no-codex', detail: codex.why })) };
  }
  const ctx = { ...base, ws, home: opts.home || os.homedir(), raiseCap: opts.raiseCap, mcpUrl, attach: !!opts.attach || opts.only === 'attach', detach: !!opts.detach, skillLinks: opts.skillLinks };
  // A damaged record says nothing about whose home this is: nothing in it is written.
  if (mode !== 'check') {
    try {
      readUserJson(path.join(ctx.codexHome, 'dodd-attach.json'));
    } catch (e) {
      return { ...base, exit: 1, codex, pieces: only.map((piece) => ({ piece, state: 'fail', reason: 'unreadable', detail: e.message })) };
    }
  }
  const pieces = only.map((piece) => {
    try {
      return RUN[piece](ctx);
    } catch (e) {
      return { piece, state: 'fail', reason: 'error', detail: e.message.split('\n')[0] };
    }
  });
  const bad = pieces.some((p) => p.state === 'fail' || (mode === 'check' && p.state === 'drift'));
  if (mode === 'check') for (const p of pieces) if (p.detail) p.detail = forReport(p.detail);
  return { ...base, exit: bad ? 1 : 0, codex, pieces };
}

function parseArgs(argv) {
  const opts = { mode: 'sync', transport: 'http' };
  const val = (i, name) => {
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`${name} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') opts.mode = 'check';
    else if (a === '--dry-run') opts.mode = 'dry-run';
    else if (a === '--json') opts.json = true;
    else if (a === '--stdio') opts.transport = 'stdio';
    else if (a === '--transport') {
      const t = val(i++, a);
      if (t !== 'http' && t !== 'stdio') throw new Error('--transport takes http or stdio');
      opts.transport = t;
    } else if (a === '--mcp-port') {
      const raw = val(i++, a);
      if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) throw new Error(`invalid --mcp-port ${raw}`);
      opts.mcpPort = Number(raw);
    } else if (a === '--ws') opts.ws = val(i++, a);
    else if (a === '--core') opts.core = val(i++, a);
    else if (a === '--codex-home') opts.codexHome = val(i++, a);
    else if (a === '--only') opts.only = val(i++, a);
    else if (a === '--attach') opts.attach = true;
    else if (a === '--detach') opts.detach = true;
    else if (a === '--skill-links') {
      const v = val(i++, a);
      if (!['auto', 'on', 'off'].includes(v)) throw new Error('--skill-links takes auto, on or off');
      opts.skillLinks = v;
    }
    else if (a === '--raise-cap') {
      const v = argv[i + 1];
      if (v && /^\d+$/.test(v)) {
        opts.raiseCap = Number(v);
        i++;
      } else opts.raiseCap = true;
    } else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`unknown argument ${a}`);
  }
  return opts;
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`codex-sync: ${e.message} (--help)`);
    process.exit(2);
  }
  if (opts.help) {
    const head = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1).filter((l) => l.startsWith('//'));
    console.log(head.map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
    return;
  }
  if (opts.only && LATER.includes(opts.only)) {
    console.error(`codex-sync: the ${opts.only} piece is not built yet (docs/codex.md, "What is not done yet")`);
    process.exit(2);
  }
  if (opts.only && !PIECES.includes(opts.only)) {
    console.error(`codex-sync: --only takes ${PIECES.join(' or ')}`);
    process.exit(2);
  }
  if (opts.attach && opts.detach) {
    console.error('codex-sync: --attach and --detach exclude each other');
    process.exit(2);
  }
  if (opts.detach) {
    if (opts.only && opts.only !== 'attach') {
      console.error('codex-sync: --detach works on the attach piece only');
      process.exit(2);
    }
    opts.only = 'attach';
  }
  if (opts.raiseCap !== undefined && opts.mode === 'check') {
    console.error('codex-sync: --raise-cap changes config.toml; use it with sync or --dry-run, not --check');
    process.exit(2);
  }
  opts.ws = opts.ws || process.env.DODD_HOME;
  if (!opts.ws) {
    console.error('codex-sync: pass --ws <workspace> (or set DODD_HOME)');
    process.exit(2);
  }
  if (!fs.existsSync(path.join(opts.ws, 'content'))) {
    console.error(`codex-sync: ${path.resolve(opts.ws)} has no content/ folder; is it a workspace?`);
    process.exit(2);
  }
  const result = runCodexSync(opts);
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const c = result.codex;
    const title = { sync: 'sync', check: 'check', 'dry-run': 'dry run (nothing is written)' }[result.mode];
    console.log(`codex-sync ${title}: workspace ${result.workspace}, codex ${c.found ? c.version : 'not found'}, config ${result.configFile}`);
    if (c.found && c.old) console.log(`  note: codex ${c.version} is older than ${CODEX_TESTED}, the version this was checked against`);
    for (const p of result.pieces) {
      console.log(`  ${p.piece.padEnd(10)} ${p.state}${p.detail ? `: ${p.detail}` : ''}`);
      for (const line of p.diff || []) console.log(`      ${line}`);
      for (const note of p.notes || []) console.log(`      note: ${note}`);
    }
    if (result.pieces.some((p) => p.piece === 'agents-md' && p.state === 'changed' && /wrote AGENTS/.test(p.detail))) {
      console.log(`\nNext: git -C "${result.workspace}" diff AGENTS.md, then commit it in the workspace (its own commit rule).`);
    }
    if (result.pieces.some((p) => p.piece === 'mcp' && p.state === 'changed')) console.log('Next: in Codex, /mcp should list dodd as connected.');
    const hooks = result.pieces.find((p) => p.piece === 'hooks' && p.state === 'changed');
    const toTrust = hooks ? [...(hooks.missing ?? []), ...(hooks.changed ?? [])] : [];
    if (toTrust.length) console.log(`Next: in Codex, run /hooks and trust the new or changed Dodd hooks (${toTrust.join(', ')}); until then Codex skips them.`);
    if (result.pieces.some((p) => p.piece === 'attach' && p.state === 'changed')) console.log('Next: start a new Codex session in any folder; the attached text, environment and skills load at session start.');
  }
  process.exit(result.exit);
}

if (process.argv[1] && sameReal(process.argv[1], fileURLToPath(import.meta.url))) main();
