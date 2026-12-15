// Selftest for ops/scripts/statusline.mjs and ops/scripts/claude-sync.mjs:
//   node ops/scripts/claude-sync.selftest.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  applyClaudeMcpPlan,
  applyStatuslinePlan,
  buildStatuslineCommand,
  checkClaudeMcp,
  checkStatusline,
  claudeJsonPathFor,
  desiredClaudeMcp,
  planClaudeMcpChange,
  planStatuslineChange,
  quoteShellArg,
} from "./claude-sync.mjs";
import { CORE_ROOT, formatShortStatus, recordRateLimits } from "./core.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATUSLINE = path.join(CORE_ROOT, "ops", "scripts", "statusline.mjs");

let pass = 0;
let total = 0;
function check(name, cond, detail = "") {
  total++;
  if (cond) pass++;
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${detail && !cond ? `  (${String(typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 400)})` : ""}`);
}

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dodd-claude-sync-")));

try {
  // 1. Cross-platform quoting and command building
  check("quoteShellArg: quotes spaces on Windows and POSIX", quoteShellArg("C:/Program Files/a.mjs", "win32") === '"C:/Program Files/a.mjs"' && quoteShellArg("/Users/a b/a.mjs", "darwin") === "'/Users/a b/a.mjs'");
  const cmdWrap = buildStatuslineCommand({ coreDir: "/opt/dodd core", existingCmd: "npx -y ccstatusline@latest", platform: "linux" });
  check("buildStatuslineCommand: wraps existing command on Linux/macOS", cmdWrap === "node '/opt/dodd core/ops/scripts/statusline.mjs' --wrap 'npx -y ccstatusline@latest'", cmdWrap);

  // 2. statusline.mjs writes rate-limits.json atomically and chains stdout
  const claude = path.join(tmp, "claude");
  const payload = {
    session_id: "s-1",
    model: { id: "claude-opus-5-5", display_name: "Opus 5.5" },
    workspace: { current_dir: "/w" },
    context_window: { used_percentage: 20 },
    rate_limits: { five_hour: { used_percentage: 15 }, seven_day: { used_percentage: 40 } },
  };
  recordRateLimits(JSON.stringify(payload), { env: { CLAUDE_CONFIG_DIR: claude }, now: "2026-11-19T00:00:00Z" });
  const written = JSON.parse(fs.readFileSync(path.join(claude, "state", "rate-limits.json"), "utf8"));
  check("recordRateLimits: writes rate-limits.json atomically", written.session_id === "s-1" && written.rate_limits.five_hour.used_percentage === 15);
  check("formatShortStatus: formats model, ctx, 5h, 7d", formatShortStatus(payload, "/home/u") === "Opus 5.5 /w ctx:20% 5h:15% 7d:40%");

  const wrapScript = path.join(tmp, "wrap.mjs");
  fs.writeFileSync(wrapScript, "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>process.stdout.write('WRAPPED:'+JSON.parse(d).model.display_name));");
  const rWrap = spawnSync(process.execPath, [STATUSLINE, "--wrap", `node "${wrapScript}"`], {
    input: JSON.stringify(payload),
    env: { ...process.env, CLAUDE_CONFIG_DIR: claude },
    encoding: "utf8",
    windowsHide: true,
  });
  check("statusline.mjs: chains existing command output and exits 0", rWrap.status === 0 && rWrap.stdout === "WRAPPED:Opus 5.5", rWrap);

  // 3. claude-sync.mjs plan / apply / idempotent / undo
  const c2 = path.join(tmp, "claude2");
  fs.mkdirSync(c2, { recursive: true });
  fs.writeFileSync(path.join(c2, "settings.json"), JSON.stringify({ model: "sonnet", statusLine: { type: "command", command: "npx -y ccstatusline@latest", padding: 0 } }, null, 2));

  const p1 = planStatuslineChange({ claudeDir: c2, coreDir: "/opt/dodd-core", platform: "darwin" });
  check("planStatuslineChange: wraps existing statusLine and preserves padding", p1.action === "update" && p1.after.command.includes("--wrap") && p1.after.padding === 0, p1);
  applyStatuslinePlan(p1);
  check("checkStatusline: reports configured after apply", checkStatusline({ claudeDir: c2, coreDir: "/opt/dodd-core" }).configured === true);

  const p2 = planStatuslineChange({ claudeDir: c2, coreDir: "/opt/dodd-core", platform: "darwin" });
  check("planStatuslineChange: idempotent on second run", p2.action === "noop" && p2.reason === "already-configured", p2);

  const pUndo = planStatuslineChange({ claudeDir: c2, coreDir: "/opt/dodd-core", undo: true });
  applyStatuslinePlan(pUndo);
  const restored = JSON.parse(fs.readFileSync(path.join(c2, "settings.json"), "utf8"));
  check("undo: restores exact previous statusLine", restored.statusLine.command === "npx -y ccstatusline@latest" && restored.statusLine.padding === 0, restored);

  // 4. claude-sync.mjs MCP registration: HTTP default, preserves other servers, stdio->HTTP migration, undo, --stdio
  const c3 = path.join(tmp, "claude3");
  const cj = path.join(tmp, "claude3.json");
  fs.mkdirSync(c3, { recursive: true });
  fs.writeFileSync(
    cj,
    JSON.stringify({ mcpServers: { other: { type: "http", url: "https://example.invalid/mcp" } } }, null, 2),
  );
  check(
    "claudeJsonPathFor: uses CLAUDE_CONFIG_DIR when set and falls back to home/.claude.json",
    claudeJsonPathFor({ env: { CLAUDE_CONFIG_DIR: c3 }, home: tmp }) === path.join(c3, ".claude.json") &&
      claudeJsonPathFor({ env: {}, home: tmp }) === path.join(tmp, ".claude.json"),
  );
  check("checkClaudeMcp: reports missing when dodd not registered", checkClaudeMcp({ claudeJson: cj, claudeDir: c3 }).configured === false);

  const mPlan = planClaudeMcpChange({ claudeJson: cj, claudeDir: c3 });
  check(
    "planClaudeMcpChange: defaults to HTTP /mcp/claude-code",
    mPlan.action === "update" && mPlan.after.type === "http" && mPlan.after.url === "http://127.0.0.1:38474/mcp/claude-code",
    mPlan,
  );
  applyClaudeMcpPlan(mPlan);
  const afterMcp = JSON.parse(fs.readFileSync(cj, "utf8"));
  check(
    "applyClaudeMcpPlan: writes dodd HTTP entry and keeps other mcpServers",
    afterMcp.mcpServers.dodd.url === "http://127.0.0.1:38474/mcp/claude-code" &&
      afterMcp.mcpServers.other.url === "https://example.invalid/mcp" &&
      checkClaudeMcp({ claudeJson: cj, claudeDir: c3 }).configured === true,
    afterMcp,
  );
  check("planClaudeMcpChange: idempotent on second run", planClaudeMcpChange({ claudeJson: cj, claudeDir: c3 }).action === "noop");

  // Legacy stdio -> HTTP migration and undo
  fs.writeFileSync(
    cj,
    JSON.stringify({
      mcpServers: {
        other: { type: "http", url: "https://example.invalid/mcp" },
        dodd: { command: "node", args: ["/old/dodd-mcp.mjs"], env: { DODD_HOME: "/old/ws" } },
      },
    }),
  );
  const legacyChk = checkClaudeMcp({ claudeJson: cj, claudeDir: c3 });
  check("checkClaudeMcp: detects legacy stdio entry", legacyChk.configured === false && legacyChk.legacyStdio === true, legacyChk);
  const migPlan = planClaudeMcpChange({ claudeJson: cj, claudeDir: c3 });
  applyClaudeMcpPlan(migPlan);
  const migrated = JSON.parse(fs.readFileSync(cj, "utf8"));
  check("applyClaudeMcpPlan: migrates stdio to HTTP and removes command/args/env", migrated.mcpServers.dodd.type === "http" && migrated.mcpServers.dodd.command === undefined && migrated.mcpServers.dodd.env === undefined, migrated);
  applyClaudeMcpPlan(planClaudeMcpChange({ claudeJson: cj, claudeDir: c3, undo: true }));
  const rolledBack = JSON.parse(fs.readFileSync(cj, "utf8"));
  check("applyClaudeMcpPlan: undo restores prior stdio dodd entry", rolledBack.mcpServers.dodd.command === "node" && rolledBack.mcpServers.dodd.env.DODD_HOME === "/old/ws", rolledBack);

  const stdioDesired = desiredClaudeMcp({ transport: "stdio", ws: path.join(tmp, "ws"), coreDir: path.join(tmp, "core") });
  check("desiredClaudeMcp: --stdio emits node launcher + DODD_HOME", stdioDesired.type === "stdio" && stdioDesired.command === "node" && stdioDesired.env.DODD_HOME === path.join(tmp, "ws"), stdioDesired);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
