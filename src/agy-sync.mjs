#!/usr/bin/env node
// Sync a Dodd workspace with Google Antigravity:
//   plugin     writes <agy-home>/config/plugins/dodd (plugin.json, mcp_config.json,
//              hooks.json, skills/, agents/admin.md, rules/content.md)
//   agents-md  flattens <workspace>/CLAUDE.md (+ imports) into <workspace>/AGENTS.md
//              with the Codex/Antigravity preamble and a 24,000-byte size check
//
// Usage:
//   node ops/scripts/agy-sync.mjs [--ws <workspace>] [--check | --dry-run] [--json]
//                                 [--only plugin,agents-md] [--stdio] [--mcp-port <port>]
//                                 [--agy-home <dir>] [--core <dir>]
//
// Exit codes:
//   0  in sync (or sync/dry-run succeeded)
//   1  --check found drift, or AGENTS.md exceeds the 24,000-byte rule cap
//   2  invalid workspace, core or arguments

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGY_RULE_CAP_BYTES, checkAgyPlugin, syncAgyPlugin } from "./lib/agy-plugin.mjs";
import { buildAgentsMd, compareAgentsMd, perSource } from "./lib/codex-agents-md.mjs";
import { writeFileAtomic } from "./lib/codex-toml.mjs";
import { forReport } from "./lib/user-file.mjs";
import { DEFAULT_MCP_PORT } from "./core.mjs";
import { CORE_ROOT, installPath } from "./core.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CORE = installPath(CORE_ROOT);
const PIECES = new Set(["plugin", "agents-md"]);

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const arg = (n, d) => {
  const i = argv.indexOf(n);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : d;
};

if (flag("--help") || flag("-h")) {
  console.log("usage: node ops/scripts/agy-sync.mjs [--ws <workspace>] [--check | --dry-run] [--json]");
  console.log("                                     [--only plugin,agents-md] [--stdio] [--mcp-port <port>]");
  console.log("                                     [--agy-home <dir>] [--core <dir>]");
  process.exit(0);
}

if (flag("--agy-home") && !arg("--agy-home")) {
  console.error("agy-sync: --agy-home requires a directory");
  process.exit(2);
}

const CHECK = flag("--check");
const DRY = flag("--dry-run");
const FORCE = flag("--force");
const JSON_OUT = flag("--json");
const STDIO = flag("--stdio") || arg("--transport", null) === "stdio";
const TRANSPORT_ARG = arg("--transport", null);
if (TRANSPORT_ARG && TRANSPORT_ARG !== "http" && TRANSPORT_ARG !== "stdio") {
  console.error(`Unknown --transport "${TRANSPORT_ARG}". Use http or stdio.`);
  process.exit(2);
}
if (flag("--stdio") && TRANSPORT_ARG === "http") {
  console.error("Pass either --stdio or --transport http, not both.");
  process.exit(2);
}
const TRANSPORT = STDIO ? "stdio" : "http";
const rawMcpPort = arg("--mcp-port", null);
const envMcpPort = Number.parseInt(process.env.DODD_MCP_PORT || "", 10);
const MCP_PORT =
  rawMcpPort !== null
    ? Number(rawMcpPort)
    : Number.isInteger(envMcpPort) && envMcpPort >= 1024 && envMcpPort <= 65535
      ? envMcpPort
      : DEFAULT_MCP_PORT;
if (!Number.isInteger(MCP_PORT) || MCP_PORT < 1024 || MCP_PORT > 65535) {
  console.error(`Invalid --mcp-port "${rawMcpPort}".`);
  process.exit(2);
}
if (CHECK && DRY) {
  console.error("Pass either --check or --dry-run, not both.");
  process.exit(2);
}

const onlyRaw = arg("--only", "plugin,agents-md");
const want = new Set(
  onlyRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);
for (const p of want) {
  if (!PIECES.has(p)) {
    console.error(`Unknown --only piece "${p}". Valid pieces: ${[...PIECES].join(", ")}.`);
    process.exit(2);
  }
}

function findWorkspace() {
  const explicit = arg("--ws", process.env.DODD_HOME || process.env.JARVIS_HOME);
  if (explicit) return path.resolve(explicit);
  const sib = path.resolve(DEFAULT_CORE, "..", "dodd");
  if (fs.existsSync(path.join(sib, "dodd.config.yaml"))) return sib;
  return null;
}

/** Resolve the stable core path for mcp_config.json and hooks.json (junction over versions folder). */
function resolveCoreForConfig(ws, explicitCore) {
  if (explicitCore) return path.resolve(explicitCore);
  for (const bat of ["start.bat", "open.bat"]) {
    const p = path.join(ws, bat);
    if (!fs.existsSync(p)) continue;
    const text = fs.readFileSync(p, "utf8");
    const m = /set\s+"?DODD_CORE=([^"\r\n]+)"?/i.exec(text);
    if (!m) continue;
    const expanded = m[1].replace(/%~dp0/gi, `${ws}${path.sep}`);
    const resolved = path.resolve(ws, expanded);
    if (fs.existsSync(path.join(resolved, "services", "mcp", "bin", "dodd-mcp.mjs"))) return resolved;
  }
  const sib = path.resolve(ws, "..", "dodd-core");
  if (fs.existsSync(path.join(sib, "services", "mcp", "bin", "dodd-mcp.mjs"))) return sib;
  return DEFAULT_CORE;
}

const WORKSPACE = findWorkspace();
if (!WORKSPACE || !fs.existsSync(WORKSPACE)) {
  console.error("Workspace not found. Pass --ws <path> or set DODD_HOME.");
  process.exit(2);
}
const CORE = resolveCoreForConfig(WORKSPACE, arg("--core", null));
if (path.resolve(WORKSPACE) === path.resolve(CORE)) {
  console.error(`Refusing to use core checkout (${CORE}) as workspace.`);
  process.exit(2);
}
if (!fs.existsSync(path.join(WORKSPACE, "content")) || !fs.existsSync(path.join(WORKSPACE, "dodd.config.yaml"))) {
  console.error(`Not a Dodd workspace (needs dodd.config.yaml and content/): ${WORKSPACE}`);
  process.exit(2);
}
const mcpEntry = path.join(CORE, "services", "mcp", "bin", "dodd-mcp.mjs");
if (!fs.existsSync(mcpEntry)) {
  console.error(`Dodd MCP entrypoint not found at ${mcpEntry}`);
  process.exit(2);
}

const AGY_HOME = path.resolve(arg("--agy-home", process.env.AGY_HOME || process.env.ANTIGRAVITY_HOME || process.env.GEMINI_HOME || path.join(os.homedir(), ".gemini")));
const NODE_BIN = arg("--node", process.execPath);
const agyInstalled = fs.existsSync(path.join(AGY_HOME, "antigravity")) || fs.existsSync(path.join(AGY_HOME, "config"));

const report = {
  workspace: WORKSPACE,
  core: CORE,
  agyHome: AGY_HOME,
  agyInstalled,
  mode: CHECK ? "check" : DRY ? "dry-run" : "sync",
  pieces: {},
  ok: true,
  issues: [],
};

// ---- Piece 1: plugin (<agy-home>/config/plugins/dodd) ----
if (want.has("plugin")) {
  const check = checkAgyPlugin({
    workspace: WORKSPACE,
    coreRoot: CORE,
    agyHome: AGY_HOME,
    nodePath: NODE_BIN,
    transport: TRANSPORT,
    mcpPort: MCP_PORT,
  });

  if (CHECK || DRY) {
    report.pieces.plugin = {
      pluginDir: check.pluginDir,
      status: CHECK ? check.status : check.ok ? "in-sync" : "would-write",
      skillCount: check.skillCount,
      agentCount: check.agentCount,
      ruleCount: check.ruleCount,
      changedCount: check.changedFiles.length,
      staleCount: check.staleFiles.length,
      changedFiles: check.changedFiles,
      staleFiles: check.staleFiles,
    };
    if (CHECK && !check.ok) {
      report.ok = false;
      const summary =
        check.status === "missing"
          ? `${check.pluginDir} is not installed`
          : `${check.changedFiles.length} file(s) out of date, ${check.staleFiles.length} stale in ${check.pluginDir}`;
      report.issues.push({ piece: "plugin", reason: check.status, detail: summary });
    }
  } else {
    const synced = syncAgyPlugin({
      workspace: WORKSPACE,
      coreRoot: CORE,
      agyHome: AGY_HOME,
      nodePath: NODE_BIN,
      transport: TRANSPORT,
      mcpPort: MCP_PORT,
    });
    report.pieces.plugin = {
      pluginDir: synced.pluginDir,
      status: synced.wrote ? "updated" : "in-sync",
      skillCount: synced.skillCount,
      agentCount: synced.agentCount,
      ruleCount: synced.ruleCount,
      changedCount: synced.changedFiles.length,
      staleCount: synced.staleFiles.length,
    };
  }
}

// ---- Piece 2: agents-md (<workspace>/AGENTS.md) ----
if (want.has("agents-md")) {
  const agentsPath = path.join(WORKSPACE, "AGENTS.md");
  const agentsCore = fs.existsSync(path.join(CORE, "plugins", "dodd", "hooks", "agy-hook.mjs")) ? CORE : DEFAULT_CORE;
  const built = buildAgentsMd(WORKSPACE, agentsCore);
  const cap = AGY_RULE_CAP_BYTES;
  if (built.issues.length) {
    report.ok = false;
    const detail = built.issues.map((i) => `${i.file}: ${i.message}`).join("; ");
    report.pieces.agentsMd = { file: agentsPath, status: "error", detail, sources: built.sources };
    report.issues.push({ piece: "agents-md", reason: "import-error", detail });
  } else if (built.bytes > cap) {
    report.ok = false;
    const detail = `Generated AGENTS.md is ${built.bytes} B > ${cap} B Antigravity rule cap (${perSource(built.sources)}).`;
    report.pieces.agentsMd = { file: agentsPath, status: "over-cap", bytes: built.bytes, cap, detail, sources: built.sources };
    report.issues.push({ piece: "agents-md", reason: "over-cap", detail });
  } else {
    const cmp = compareAgentsMd(agentsPath, built);
    if (CHECK && cmp.detail) cmp.detail = forReport(cmp.detail);
    if (CHECK) {
      report.pieces.agentsMd = {
        file: agentsPath,
        status: cmp.state === "ok" ? "in-sync" : "drift",
        reason: cmp.reason,
        detail: cmp.detail,
        bytes: built.bytes,
        cap,
        sources: built.sources,
      };
      if (cmp.state !== "ok") {
        report.ok = false;
        report.issues.push({ piece: "agents-md", reason: cmp.reason, detail: cmp.detail });
      }
    } else if (cmp.reason === "unreadable") {
      report.ok = false;
      report.pieces.agentsMd = { file: agentsPath, status: "refused", reason: cmp.reason, detail: cmp.detail, bytes: built.bytes, cap, sources: built.sources };
      report.issues.push({ piece: "agents-md", reason: cmp.reason, detail: cmp.detail });
    } else if ((cmp.reason === "not-generated" || cmp.reason === "hand-edited") && !FORCE) {
      report.ok = false;
      const detail =
        cmp.reason === "not-generated"
          ? `${agentsPath} exists and was not generated by dodd sync (pass --force to overwrite)`
          : `${agentsPath} was edited by hand; move changes to CLAUDE.md or pass --force to overwrite`;
      report.pieces.agentsMd = {
        file: agentsPath,
        status: "refused",
        reason: cmp.reason,
        detail,
        bytes: built.bytes,
        cap,
        sources: built.sources,
      };
      report.issues.push({ piece: "agents-md", reason: cmp.reason, detail });
    } else {
      const same = cmp.state === "ok";
      if (!DRY && !same) writeFileAtomic(agentsPath, built.text, { shared: true });
      report.pieces.agentsMd = {
        file: agentsPath,
        status: same ? "in-sync" : DRY ? "would-write" : "updated",
        bytes: built.bytes,
        cap,
        sources: built.sources,
      };
    }
  }
}

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`Antigravity home: ${report.agyHome}`);
  const p = report.pieces.plugin;
  const a = report.pieces.agentsMd;
  if (p) {
    console.log(
      `plugin     ${p.status.padEnd(11)} ${p.pluginDir} (${p.skillCount} skills, ${p.agentCount} agent, ${p.ruleCount} rule)`,
    );
  }
  if (a) {
    console.log(
      `agents-md  ${a.status.padEnd(11)} ${a.file}${a.bytes != null ? ` (${a.bytes} / ${a.cap} B, ${a.sources?.length ?? 0} sources)` : ""}${a.detail ? ` — ${a.detail}` : ""}${a.error ? ` — ${a.error}` : ""}`,
    );
  }
  if (!report.ok) {
    for (const iss of report.issues) console.error(`  ! ${iss.piece}: ${iss.detail}`);
  }
}

process.exit(report.ok ? 0 : 1);
