#!/usr/bin/env node
// Sync Claude Code's Dodd setup:
//   - statusLine in <claude>/settings.json (wraps any existing statusLine command)
//   - `dodd` MCP server in ~/.claude.json (Streamable HTTP at http://127.0.0.1:38474/mcp/claude-code by default, or --stdio)
//   - attach (opt-in: --attach or --only attach; kept current once attached; docs/attach.md): every
//     session of this config dir, whatever its folder, sees the workspace. A managed block at the
//     top of <claude>/CLAUDE.md (the everywhere text and an @import of <workspace>/CLAUDE.attach.md),
//     the workspace .claude/settings.json env, enabledPlugins and extraKnownMarketplaces (and
//     DODD_HOME) merged into <claude>/settings.json, and <claude>/skills/<name> links to the
//     approved copy of each <workspace>/.claude/skills/<name> (docs/activation.md; none in
//     ~/.claude itself unless --skill-links on).
//     --detach removes exactly what attach added.
//
// A settings file that is there but can't be read or understood is never written: it is named at the
// end, the other files are still synced, and the exit code is 1 (lib/user-file.mjs).
//
// The config dir is --claude-config-dir (or --claude-dir), else CLAUDE_CONFIG_DIR, else ~/.claude.
//
// Usage:
//   node ops/scripts/claude-sync.mjs [--only statusline|mcp|attach] [--ws <workspace>] [--claude-config-dir <dir>] [--claude-json <file>]
//   node ops/scripts/claude-sync.mjs --check [--json] [--only statusline|mcp|attach] [--claude-config-dir <dir>] [--claude-json <file>]
//   node ops/scripts/claude-sync.mjs --undo [--yes] [--only statusline|mcp] [--claude-config-dir <dir>] [--claude-json <file>]
//   node ops/scripts/claude-sync.mjs [--stdio | --transport http|stdio] [--mcp-port <port>] [--yes] [--dry-run]
//   node ops/scripts/claude-sync.mjs --attach | --detach [--skill-links auto|on|off] [--dry-run] [--yes]

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { DEFAULT_MCP_PORT, isLocalDoddMcpUrl, mcpEndpointUrl } from "./core.mjs";
import { CORE_ROOT, coreAtLeast, installPath } from "./core.mjs";
import { quoteCommandArg } from "./lib/command-quote.mjs";
import { writeFileAtomic } from "./lib/codex-toml.mjs";
import { applyAttach, attachPieceResult, isAttached, planAttach } from "./lib/attach.mjs";
import { assertUnchanged, isObject, readUserJson, userFileTrouble } from "./lib/user-file.mjs";
import { isMainModule } from "./core.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CORE = installPath(CORE_ROOT);

/**
 * Quote an argument of the statusLine command, when it has more than plain path characters. Claude
 * Code runs that command through a POSIX shell, on Windows Git Bash (PowerShell where Git Bash is
 * missing): https://code.claude.com/docs/en/statusline#windows-configuration
 */
export function quoteShellArg(s, platform = process.platform) {
  const str = String(s);
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(str) ? str : quoteCommandArg(str, { platform, shell: "bash" });
}

/**
 * The existing command as the argument of --wrap. On Windows a core before 0.65 runs it in cmd.exe,
 * which knows no $HOME and no backticks: there Git Bash has to fill them in before statusline.mjs
 * starts, as it does inside double quotes.
 */
function quoteWrapped(command, coreDir, platform) {
  if (platform !== "win32" || !/[$`]/.test(command) || coreAtLeast("0.65.0", coreDir)) return quoteShellArg(command, platform);
  return `"${command.replace(/[\\"]/g, "\\$&")}"`;
}

export function statuslineScript(coreDir = DEFAULT_CORE) {
  return path.join(coreDir, "ops", "scripts", "statusline.mjs").split(path.sep).join("/");
}

export function isDoddStatusline(command) {
  return typeof command === "string" && /[/\\]ops[/\\]scripts[/\\]statusline\.mjs\b/.test(command);
}

/** Does the command run this core's statusline.mjs? Quoting can change how its path is spelled. */
function runsStatusline(command, coreDir, platform) {
  const script = statuslineScript(coreDir);
  return isDoddStatusline(command) && (command.includes(script) || command.includes(quoteShellArg(script, platform)));
}

/** Build the statusLine command, wrapping `existingCmd` when one is already configured. */
export function buildStatuslineCommand({ coreDir = DEFAULT_CORE, existingCmd = null, platform = process.platform } = {}) {
  const script = quoteShellArg(statuslineScript(coreDir), platform);
  // Another core's statusline.mjs: what it wraps is the user's own line, and goes along.
  const wrapped = isDoddStatusline(existingCmd) && /^node\s+(?:"[^"]*|'(?:[^']|'\\'')*|[^\s"']*)[/\\]ops[/\\]scripts[/\\]statusline\.mjs["']?\s+(--wrap\s[\s\S]+)$/.exec(existingCmd);
  if (wrapped) return `node ${script} ${wrapped[1]}`;
  if (existingCmd && !isDoddStatusline(existingCmd)) {
    return `node ${script} --wrap ${quoteWrapped(existingCmd, coreDir, platform)}`;
  }
  return `node ${script}`;
}

/** For looking only (--check, doctor). What is written is read with readUserJson, which never takes a damaged file for an empty one. */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

/** Write JSON; links and rights as writeFileAtomic keeps them. */
const writeAtomic = (file, data, options) => writeFileAtomic(file, JSON.stringify(data, null, 2) + "\n", options);

export function checkStatusline({ claudeDir, coreDir = DEFAULT_CORE, platform = process.platform } = {}) {
  const settingsPath = path.join(claudeDir, "settings.json");
  const settings = readJson(settingsPath);
  const current = settings?.statusLine ?? null;
  const currentCmd = typeof current?.command === "string" ? current.command : null;
  const expectedCmd = isDoddStatusline(currentCmd)
    ? currentCmd
    : buildStatuslineCommand({ coreDir, existingCmd: currentCmd, platform });
  const configured = runsStatusline(currentCmd, coreDir, platform);
  const rlFile = path.join(claudeDir, "state", "rate-limits.json");
  let rlAgeMs = null;
  try {
    const rl = readJson(rlFile);
    const upd = rl?.updatedAt ? Date.parse(rl.updatedAt) : fs.statSync(rlFile).mtimeMs;
    if (Number.isFinite(upd)) rlAgeMs = Math.max(0, Date.now() - upd);
  } catch {
    rlAgeMs = null;
  }
  const problem = userFileTrouble(settingsPath);
  return {
    settingsPath,
    problem,
    configured: configured && !problem,
    current,
    expectedCommand: expectedCmd,
    rateLimitsFile: rlFile,
    rateLimitsAgeMs: rlAgeMs,
  };
}

export function planStatuslineChange({ claudeDir, coreDir = DEFAULT_CORE, platform = process.platform, undo = false } = {}) {
  const settingsPath = path.join(claudeDir, "settings.json");
  const backupPath = path.join(claudeDir, "state", "statusline-backup.json");
  const { value, raw } = readUserJson(settingsPath);
  const settings = value ?? {};
  const before = settings.statusLine ?? null;

  if (undo) {
    const backup = readUserJson(backupPath).value;
    // A status line that is no longer Dodd's is the user's later choice: it stays.
    if (!isDoddStatusline(before?.command) && (before || !backup)) {
      return { action: "noop", reason: "not-configured", settingsPath, backupPath, before, after: before };
    }
    const after = backup && "hadStatusLine" in backup ? (backup.hadStatusLine ? backup.statusLine : null) : null;
    return { action: "undo", settingsPath, backupPath, before, after, settings, raw };
  }

  const currentCmd = typeof before?.command === "string" ? before.command : null;
  if (runsStatusline(currentCmd, coreDir, platform)) {
    return { action: "noop", reason: "already-configured", settingsPath, backupPath, before, after: before };
  }
  const cmd = buildStatuslineCommand({ coreDir, existingCmd: currentCmd, platform });
  const after = { ...(before && typeof before === "object" ? before : {}), type: "command", command: cmd };
  return { action: "update", settingsPath, backupPath, before, after, settings, raw };
}

export function applyStatuslinePlan(plan) {
  if (plan.action === "noop") return false;
  assertUnchanged(plan.settingsPath, plan.raw);
  const next = { ...plan.settings };
  if (plan.action === "update") {
    // Dodd's own line under another core is not what the user had: the first copy stays.
    if (!isDoddStatusline(plan.before?.command) || !fs.existsSync(plan.backupPath)) writeAtomic(plan.backupPath, {
      savedAt: new Date().toISOString(),
      hadStatusLine: plan.before !== null,
      statusLine: plan.before,
    }, { own: true });
    next.statusLine = plan.after;
  } else if (plan.action === "undo") {
    if (plan.after) next.statusLine = plan.after;
    else delete next.statusLine;
  }
  writeAtomic(plan.settingsPath, next);
  // Only now: an undo whose write fails can be run again.
  if (plan.action === "undo") {
    try {
      fs.rmSync(plan.backupPath, { force: true });
    } catch {
      // ignore
    }
  }
  return true;
}

export function formatDiff(plan) {
  return [
    `File: ${plan.settingsPath}`,
    `- "statusLine": ${JSON.stringify(plan.before)}`,
    `+ "statusLine": ${JSON.stringify(plan.after)}`,
  ].join("\n");
}

function sameDirPath(a, b) {
  return (
    typeof a === "string" &&
    typeof b === "string" &&
    path.resolve(a).replace(/[\\/]+$/, "").toLowerCase() === path.resolve(b).replace(/[\\/]+$/, "").toLowerCase()
  );
}

function claudeMcpLauncher(coreDir = DEFAULT_CORE) {
  return path.join(coreDir, "services", "mcp", "bin", "dodd-mcp.mjs");
}

function mcpEntriesMatch(current, desired) {
  if (!current || typeof current !== "object" || Array.isArray(current)) return false;
  if (desired.type === "http") {
    return current.type === "http" && current.url === desired.url && current.command === undefined && current.args === undefined;
  }
  const args = Array.isArray(current.args) ? current.args : [];
  const desiredArgs = desired.args || [];
  const home = current.env?.DODD_HOME;
  return (
    (!current.type || current.type === "stdio") &&
    current.command === desired.command &&
    args.length === desiredArgs.length &&
    sameDirPath(args[0], desiredArgs[0]) &&
    sameDirPath(home, desired.env?.DODD_HOME)
  );
}

function resolvePort({ port, env = process.env } = {}) {
  if (port !== undefined) return port;
  const raw = Number.parseInt(env.DODD_MCP_PORT || "", 10);
  return Number.isInteger(raw) && raw >= 1 && raw <= 65535 ? raw : DEFAULT_MCP_PORT;
}

export function claudeJsonPathFor({ claudeJson, claudeDir, env = process.env, home = os.homedir() } = {}) {
  if (claudeJson) return path.resolve(claudeJson);
  if (env.CLAUDE_CONFIG_DIR) return path.join(path.resolve(env.CLAUDE_CONFIG_DIR), ".claude.json");
  if (claudeDir && !sameDirPath(claudeDir, path.join(home, ".claude"))) {
    return path.join(path.resolve(claudeDir), ".claude.json");
  }
  return path.join(home, ".claude.json");
}

export function desiredClaudeMcp({ transport = "http", ws, coreDir = DEFAULT_CORE, port, env = process.env } = {}) {
  const mode = transport === "stdio" ? "stdio" : "http";
  if (mode === "stdio") {
    if (!ws) throw new Error("--stdio requires --ws <workspace> (or DODD_HOME)");
    return {
      type: "stdio",
      command: "node",
      args: [claudeMcpLauncher(coreDir)],
      env: { DODD_HOME: path.resolve(ws) },
    };
  }
  return {
    type: "http",
    url: mcpEndpointUrl({ harness: "claude-code", port: resolvePort({ port, env }) }),
  };
}

export function checkClaudeMcp({
  claudeJson,
  claudeDir,
  coreDir = DEFAULT_CORE,
  ws,
  transport = "http",
  port,
  env = process.env,
  home = os.homedir(),
} = {}) {
  const jsonPath = claudeJsonPathFor({ claudeJson, claudeDir, env, home });
  const cfg = readJson(jsonPath);
  const current = cfg?.mcpServers?.dodd ?? null;
  const desired = desiredClaudeMcp({ transport, ws, coreDir, port, env });
  const problem = userFileTrouble(jsonPath);
  const configured = !problem && mcpEntriesMatch(current, desired);
  const legacyStdio = Boolean(current && typeof current === "object" && !isLocalDoddMcpUrl(current.url) && (current.command || current.env?.DODD_HOME || current.env?.JARVIS_HOME));
  return {
    claudeJsonPath: jsonPath,
    problem,
    exists: cfg !== null,
    configured,
    transport: transport === "stdio" ? "stdio" : "http",
    desired,
    current,
    legacyStdio,
    jarvis: Boolean(cfg?.mcpServers?.jarvis),
  };
}

export function planClaudeMcpChange({
  claudeJson,
  claudeDir,
  coreDir = DEFAULT_CORE,
  ws,
  transport = "http",
  port,
  undo = false,
  env = process.env,
  home = os.homedir(),
} = {}) {
  const resolvedDir = path.resolve(claudeDir || env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"));
  const claudeJsonPath = claudeJsonPathFor({ claudeJson, claudeDir, env, home });
  const backupPath = path.join(resolvedDir, "state", "claude-mcp-backup.json");
  const { value, raw } = readUserJson(claudeJsonPath);
  const config = value ?? {};
  if (config.mcpServers !== undefined && !isObject(config.mcpServers)) throw new Error(`"mcpServers" in ${claudeJsonPath} is no object, so nothing was changed in it. Repair it, then run this again`);
  const before = config?.mcpServers?.dodd ?? null;

  if (undo) {
    const backup = readUserJson(backupPath).value;
    if (!before && !backup) {
      return { action: "noop", reason: "not-configured", claudeJsonPath, backupPath, before, after: before };
    }
    const after = backup && "hadDodd" in backup ? (backup.hadDodd ? backup.dodd : null) : null;
    return { action: "undo", claudeJsonPath, backupPath, before, after, config, raw };
  }

  const desired = desiredClaudeMcp({ transport, ws, coreDir, port, env });
  if (mcpEntriesMatch(before, desired)) {
    return { action: "noop", reason: "already-configured", claudeJsonPath, backupPath, before, after: before };
  }
  return { action: "update", claudeJsonPath, backupPath, before, after: desired, config, raw, transport: desired.type };
}

export function applyClaudeMcpPlan(plan) {
  if (plan.action === "noop") return false;
  assertUnchanged(plan.claudeJsonPath, plan.raw);
  const next = { ...(plan.config && typeof plan.config === "object" ? plan.config : {}) };
  const mcpServers = { ...(next.mcpServers && typeof next.mcpServers === "object" ? next.mcpServers : {}) };
  if (plan.action === "update") {
    writeAtomic(plan.backupPath, {
      savedAt: new Date().toISOString(),
      hadDodd: plan.before !== null,
      dodd: plan.before,
    }, { own: true });
    mcpServers.dodd = plan.after;
    next.mcpServers = mcpServers;
  } else if (plan.action === "undo") {
    if (plan.after) mcpServers.dodd = plan.after;
    else delete mcpServers.dodd;
    next.mcpServers = mcpServers;
  }
  writeAtomic(plan.claudeJsonPath, next);
  if (plan.action === "undo") {
    try {
      fs.rmSync(plan.backupPath, { force: true });
    } catch {
      // ignore
    }
  }
  return true;
}

export function formatMcpDiff(plan) {
  return [
    `File: ${plan.claudeJsonPath}`,
    `- "mcpServers.dodd": ${JSON.stringify(plan.before)}`,
    `+ "mcpServers.dodd": ${JSON.stringify(plan.after)}`,
  ].join("\n");
}

function askConfirm(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (ans) => {
      rl.close();
      resolve(/^\s*y(es)?\s*$/i.test(ans));
    });
  });
}

function argVal(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx < 0) return null;
  const v = argv[idx + 1];
  if (!v || v.startsWith("--")) throw new Error(`${flag} needs a value`);
  return v;
}

/**
 * Attach state of a Claude config dir for doctor and --check: { attached, result }, where
 * result is the attach piece in check mode (lib/attach.mjs), or null when not attached.
 */
export function checkClaudeAttach({ claudeDir, ws, userHome = os.homedir(), skillLinks = "auto", force = false, fix } = {}) {
  const attached = isAttached("claude-code", claudeDir);
  if (!attached && !force) return { attached, result: null };
  const plan = planAttach({ harness: "claude-code", ws, home: claudeDir, userHome, skillLinks });
  return { attached, result: attachPieceResult(plan, "check", { fix: fix ?? attachFix(claudeDir) }) };
}

function attachFix(claudeDir) {
  return `node <core>/ops/scripts/claude-sync.mjs --attach --claude-config-dir "${claudeDir}"`;
}

function formatAttach(r) {
  return [`Attach (${r.home}):`, ...r.lines].join("\n");
}

async function main() {
  const argv = process.argv.slice(2);
  const claudeDir = path.resolve(argVal(argv, "--claude-config-dir") || argVal(argv, "--claude-dir") || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"));
  const claudeJson = argVal(argv, "--claude-json");
  const coreDir = argVal(argv, "--core") || DEFAULT_CORE;
  const ws = argVal(argv, "--ws") || process.env.DODD_HOME || null;
  const only = argVal(argv, "--only");
  if (only && !["statusline", "mcp", "attach"].includes(only)) {
    throw new Error("--only takes statusline, mcp or attach");
  }
  const rawTransport = argVal(argv, "--transport");
  if (rawTransport && rawTransport !== "http" && rawTransport !== "stdio") {
    throw new Error("--transport takes http or stdio");
  }
  const transport = argv.includes("--stdio") ? "stdio" : rawTransport || "http";
  const rawPort = argVal(argv, "--mcp-port");
  let port;
  if (rawPort !== null) {
    if (!/^\d+$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) {
      throw new Error(`invalid --mcp-port ${rawPort}`);
    }
    port = Number(rawPort);
  }
  const skillLinks = argVal(argv, "--skill-links") || "auto";
  if (!["auto", "on", "off"].includes(skillLinks)) throw new Error("--skill-links takes auto, on or off");
  const detach = argv.includes("--detach");
  const wantAttach = argv.includes("--attach");
  const dryRun = argv.includes("--dry-run");
  if (detach && wantAttach) throw new Error("--attach and --detach exclude each other");
  if (detach && only && only !== "attach") throw new Error("--detach works on attach only");
  const undo = argv.includes("--undo");

  const doStatusline = !detach && (!only || only === "statusline");
  const doMcp = !detach && (!only || only === "mcp");
  // Attach is opt-in: --attach, --only attach or --detach; once a config dir is attached,
  // a plain run keeps it current.
  const doAttach = !undo && (detach || only === "attach" || (!only && (wantAttach || isAttached("claude-code", claudeDir))));
  if (doAttach && !ws) throw new Error("attach needs the workspace: --ws <workspace> (or DODD_HOME)");
  if (doAttach && !fs.existsSync(path.join(ws, "content"))) throw new Error(`${path.resolve(ws)} has no content/ folder; is it a workspace?`);
  // A damaged record says nothing about whose home this is: nothing in it is written.
  if (!argv.includes("--check")) readUserJson(path.join(claudeDir, "dodd-attach.json"));
  const attachPlan = doAttach ? planAttach({ harness: "claude-code", ws, home: claudeDir, detach, skillLinks }) : null;

  if (argv.includes("--check")) {
    const sl = doStatusline ? checkStatusline({ claudeDir, coreDir }) : null;
    const mcp = doMcp ? checkClaudeMcp({ claudeJson, claudeDir, coreDir, ws, transport, port }) : null;
    const at = attachPlan ? attachPieceResult(attachPlan, "check", { fix: attachFix(claudeDir) }) : null;
    const okAll = (!sl || sl.configured) && (!mcp || mcp.configured) && (!at || at.state === "ok");
    if (argv.includes("--json")) {
      const out = only === "statusline" ? sl : only === "mcp" ? mcp : only === "attach" ? at : { ok: okAll, statusline: sl, mcp, attach: at };
      process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    } else {
      if (sl?.problem) console.log(sl.problem);
      else if (sl) console.log(sl.configured ? `ok: statusLine configured (${sl.current.command})` : `missing: statusLine (run node ${path.join(coreDir, "ops", "scripts", "claude-sync.mjs")} --only statusline)`);
      if (mcp?.problem) console.log(mcp.problem);
      else if (mcp) console.log(mcp.configured ? `ok: dodd MCP configured (${mcp.desired.url || mcp.desired.command})` : `drift: dodd MCP in ${mcp.claudeJsonPath} (run node ${path.join(coreDir, "ops", "scripts", "claude-sync.mjs")} --only mcp)`);
      if (at) {
        console.log(`${at.state === "ok" ? "ok" : at.state}: attach: ${at.detail}`);
        for (const n of at.notes || []) console.log(`  note: ${n}`);
      }
    }
    process.exitCode = okAll ? 0 : 1;
    return;
  }

  // A file that has to be left alone doesn't stop the rest; it is named at the end, and the run isn't done.
  const left = [];
  const attempt = (step) => {
    try {
      return step();
    } catch (e) {
      left.push(e.message);
      return null;
    }
  };
  const report = () => {
    if (!left.length) return;
    console.error(`\nNot done:\n${left.map((m) => `  ${m}`).join("\n")}`);
    process.exitCode = 1;
  };
  const slPlan = doStatusline ? attempt(() => planStatuslineChange({ claudeDir, coreDir, undo })) : null;
  const mcpPlan = doMcp ? attempt(() => planClaudeMcpChange({ claudeJson, claudeDir, coreDir, ws, transport, port, undo })) : null;
  // Only a damaged file lets the others go on: any other refusal of attach stops the run before a write.
  if (attachPlan?.fail) {
    if (attachPlan.kind !== "file") throw new Error(attachPlan.fail);
    left.push(`attach: ${attachPlan.fail}`);
  }
  // An undo is one step back: with one file it can't read, it writes none.
  if (undo && left.length) throw new Error(left.join("\n"));
  const attachChanges = attachPlan ? attachPlan.steps.filter((s) => s.state === "change") : [];
  const attachItem = attachChanges.length
    ? {
        kind: "attach",
        plan: { home: claudeDir, lines: attachChanges.flatMap((s) => [`  ${s.detail}`, ...(s.diff || []).map((l) => `      ${l}`)]) },
        // Planned again: the statusline, in the same settings.json, may just have been written.
        apply: () => applyAttach(planAttach({ harness: "claude-code", ws, home: claudeDir, detach, skillLinks })),
        diff: formatAttach,
        target: `${claudeDir} (${detach ? "detached" : "attached"}; ${detach ? "attach again with --attach" : "remove with --detach"})`,
      }
    : null;
  const active = [
    slPlan && slPlan.action !== "noop" ? { kind: "statusline", plan: slPlan, apply: applyStatuslinePlan, diff: formatDiff } : null,
    mcpPlan && mcpPlan.action !== "noop" ? { kind: "mcp", plan: mcpPlan, apply: applyClaudeMcpPlan, diff: formatMcpDiff } : null,
    attachItem,
  ].filter(Boolean);
  const attachNotes = attachPlan ? [...attachPlan.steps.filter((s) => s.state === "skip").map((s) => `${s.what}: ${s.detail}`), ...attachPlan.notes] : [];

  if (active.length === 0) {
    if (slPlan?.action === "noop") console.log(slPlan.reason === "already-configured" ? `ok: ${slPlan.settingsPath} already runs Dodd statusline.mjs` : "statusline: nothing to undo");
    if (mcpPlan?.action === "noop") console.log(mcpPlan.reason === "already-configured" ? `ok: ${mcpPlan.claudeJsonPath} already has matching dodd MCP` : "mcp: nothing to undo");
    if (attachPlan && !attachPlan.fail) console.log(detach ? `ok: ${claudeDir} is not attached` : `ok: ${claudeDir} is attached to ${path.resolve(ws)} and current`);
    for (const n of attachNotes) console.log(`  note: ${n}`);
    report();
    return;
  }

  console.log(active.map((item) => item.diff(item.plan)).join("\n\n"));
  for (const n of attachNotes) console.log(`  note: ${n}`);
  if (dryRun) {
    console.log("\ndry run: nothing written.");
    report();
    return;
  }
  if (!argv.includes("--yes")) {
    const ok = await askConfirm("\nApply this change? [y/N] ");
    if (!ok) {
      console.log("aborted; nothing written.");
      report();
      return;
    }
  }
  for (const item of active) {
    if (attempt(() => item.apply(item.plan)) === null) continue;
    const target = item.target || item.plan.settingsPath || item.plan.claudeJsonPath;
    console.log(item.target ? `updated ${target}` : undo ? `restored ${target}` : `updated ${target} (undo with --undo)`);
  }
  if (attachItem && !detach) console.log("Next: start a new Claude Code session in any folder; /memory lists the home CLAUDE.md, /plugin and /skills show the workspace's plugins and skills.");
  report();
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(e?.message || e);
    process.exitCode = 1;
  });
}
