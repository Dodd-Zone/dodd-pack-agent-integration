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
  statuslineScript,
} from "./claude-sync.mjs";
import { CORE_ROOT, formatShortStatus, recordRateLimits } from "./core.mjs";
import { FOLDER_NAMES, ORDINARY_PATHS, POSIX_SHELL, SCRIPT_FOLDER_NAMES, VALUES, receivedArgs, runInPosixShell, writeArgvStub } from "./lib/command-shells.mjs";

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

  // Ordinary paths and commands: what earlier versions wrote, byte for byte, on every core.
  const earlier = (s, platform) => (/^[A-Za-z0-9_./:@%+=,-]+$/.test(s) ? s : platform === "win32" ? `"${s.split('"').join('\\"')}"` : `'${s.replace(/'/g, "'\\''")}'`);
  const coreAt = (version) => {
    const dir = path.join(tmp, `core-${version}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version }));
    return dir;
  };
  const cores = ["/opt/dodd core", coreAt("0.64.1"), coreAt("0.65.0")];
  const commands = ["npx -y ccstatusline@latest", 'node "C:/Users/a b/line.mjs"', "powershell -NoProfile -File C:/Users/u/.claude/statusline.ps1", "bash ~/.claude/statusline.sh", "C:\\work\\José\\line.cmd --width 50%", "//server/share/line.cmd -x"];
  const changed = [];
  for (const platform of ["win32", "darwin", "linux"]) {
    for (const s of [...commands, ...ORDINARY_PATHS.win32.map((p) => p.replaceAll("\\", "/")), ...ORDINARY_PATHS.posix]) {
      for (const coreDir of cores) {
        const cmd = buildStatuslineCommand({ coreDir, existingCmd: s, platform });
        if (cmd !== `node ${earlier(statuslineScript(coreDir), platform)} --wrap ${earlier(s, platform)}`) changed.push([platform, s, cmd]);
      }
      if (quoteShellArg(s, platform) !== earlier(s, platform)) changed.push([platform, s]);
    }
  }
  check("buildStatuslineCommand: ordinary paths and commands are written as before", changed.length === 0, changed);

  // Before 0.65 the core runs a wrapped command in cmd.exe on Windows, so the shell around it fills in variables there.
  const withVariable = 'bash "$HOME/.claude/line.sh"';
  const wrappedFor = (version) => buildStatuslineCommand({ coreDir: coreAt(version), existingCmd: withVariable, platform: "win32" }).split(" --wrap ")[1];
  check("buildStatuslineCommand: a command with a variable keeps its form on a core before 0.65", wrappedFor("0.64.1") === earlier(withVariable, "win32"), wrappedFor("0.64.1"));
  check("buildStatuslineCommand: a core from 0.65 on receives it as it is", wrappedFor("0.65.0") === `'${withVariable}'`, wrappedFor("0.65.0"));

  // Awkward ones: the shell Claude Code uses runs the command, and the script says what it received.
  if (!POSIX_SHELL) console.log("SKIP the status line command in Git Bash: Git Bash was not found");
  else {
    const wrong = [];
    VALUES.filter(Boolean).forEach((existingCmd, i) => {
      const coreDir = path.join(tmp, "sl-cores", SCRIPT_FOLDER_NAMES[i % SCRIPT_FOLDER_NAMES.length]);
      writeArgvStub(path.join(coreDir, "ops", "scripts", "statusline.mjs"));
      const r = runInPosixShell(buildStatuslineCommand({ coreDir, existingCmd }));
      if (JSON.stringify(receivedArgs(r)) !== JSON.stringify(["--wrap", existingCmd])) wrong.push({ existingCmd, coreDir, out: r.stdout, err: r.stderr });
    });
    check("buildStatuslineCommand: existing commands and core folders with special characters reach statusline.mjs unchanged", wrong.length === 0, wrong);

    // Through the statusline.mjs of the core under test.
    const home = path.join(tmp, "sl-home");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "line.sh"), '#!/bin/sh\necho "line for $(cat)"\n', { mode: 0o755 });
    const run = (command) => runInPosixShell(command, { input: "{}", env: { HOME: home, CLAUDE_CONFIG_DIR: path.join(tmp, "sl-claude") } }).stdout.trim();
    for (const [command, want] of [['node -e "console.log(\\"[line]\\")"', "[line]"], [withVariable, "line for {}"], ["echo plain", "plain"]]) {
      const outputs = [run(command), run(buildStatuslineCommand({ existingCmd: command }))];
      check(`${command} prints the same alone and wrapped`, outputs.every((o) => o === want), outputs);
    }
  }

  // Wrapping twice changes nothing, and a command in the earlier form is still Dodd's: it is kept, checked and undone.
  {
    const again = [];
    const unknown = [];
    for (const platform of ["win32", "darwin", "linux"]) {
      for (const [i, name] of FOLDER_NAMES.entries()) {
        const claudeDir = path.join(tmp, "sl-twice", platform, String(i));
        const file = path.join(claudeDir, "settings.json");
        const opts = { claudeDir, coreDir: `/opt/${name}/core`, platform };
        const existing = { type: "command", command: `tool "C:\\x\\" ${name}` };
        fs.mkdirSync(claudeDir, { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ statusLine: existing }));
        applyStatuslinePlan(planStatuslineChange(opts));
        const once = fs.readFileSync(file, "utf8");
        const plan = planStatuslineChange(opts);
        applyStatuslinePlan(plan);
        if (plan.action !== "noop" || !checkStatusline(opts).configured || !once.includes("--wrap") || fs.readFileSync(file, "utf8") !== once) again.push([platform, name, plan.after]);
        if (!SCRIPT_FOLDER_NAMES.includes(name)) continue;
        const old = `node ${earlier(statuslineScript(opts.coreDir), platform)} --wrap ${earlier(existing.command, platform)}`;
        fs.writeFileSync(file, JSON.stringify({ statusLine: { type: "command", command: old } }));
        const kept = checkStatusline(opts).configured && planStatuslineChange(opts).action === "noop";
        applyStatuslinePlan(planStatuslineChange({ ...opts, undo: true }));
        if (!kept || JSON.parse(fs.readFileSync(file, "utf8")).statusLine.command !== existing.command) unknown.push([platform, name, old]);
      }
    }
    check("planStatuslineChange: a second run keeps the wrapped command as it is", again.length === 0, again);
    check("a status line in the earlier form counts as configured, and undo puts the previous one back", unknown.length === 0, unknown);
  }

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

  // The core moves to another folder: the user's own line stays wrapped, and undo still knows it.
  const lineNow = () => JSON.parse(fs.readFileSync(path.join(c2, "settings.json"), "utf8")).statusLine;
  for (const coreDir of ["/opt/a b/one", "/opt/two"]) applyStatuslinePlan(planStatuslineChange({ claudeDir: c2, coreDir, platform: "linux" }));
  check("a moved core keeps the wrapped status line", lineNow().command === buildStatuslineCommand({ coreDir: "/opt/two", existingCmd: "npx -y ccstatusline@latest", platform: "linux" }), lineNow());
  const onWindows = (coreDir, existingCmd) => buildStatuslineCommand({ coreDir, existingCmd, platform: "win32" });
  check("also between Windows paths, with and without a space", onWindows("C:/two", onWindows("C:/a b/one", "npx -y line")) === onWindows("C:/two", "npx -y line"), onWindows("C:/two", onWindows("C:/a b/one", "npx -y line")));
  applyStatuslinePlan(planStatuslineChange({ claudeDir: c2, coreDir: "/opt/two", undo: true }));
  check("undo after a move gives the user's own status line", lineNow().command === "npx -y ccstatusline@latest", lineNow());

  // Dodd's line inside a command of the user's: nothing is cut out of the middle of it.
  const inside = buildStatuslineCommand({ coreDir: "/opt/two", existingCmd: `bash -c 'node "/opt/one/ops/scripts/statusline.mjs" --wrap "npx line"'`, platform: "linux" });
  check("Dodd's line inside another command leaves no open quote", inside === "node /opt/two/ops/scripts/statusline.mjs", inside);
  const quoted = (coreDir, existingCmd) => buildStatuslineCommand({ coreDir, existingCmd, platform: "linux" });
  check("a core path with a quote in it keeps the wrapped line", quoted("/opt/two", quoted("/opt/it's one", "npx 'my line'")) === quoted("/opt/two", "npx 'my line'"), quoted("/opt/two", quoted("/opt/it's one", "npx 'my line'")));

  // Another status line the user chose after the sync is not taken back.
  fs.rmSync(path.join(c2, "state"), { recursive: true, force: true });
  fs.writeFileSync(path.join(c2, "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "npx -y ccstatusline@latest" } }));
  applyStatuslinePlan(planStatuslineChange({ claudeDir: c2, coreDir: "/opt/two", platform: "linux" }));
  fs.writeFileSync(path.join(c2, "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "~/my-line.sh" } }));
  applyStatuslinePlan(planStatuslineChange({ claudeDir: c2, coreDir: "/opt/two", undo: true }));
  check("undo keeps a status line chosen after the sync", lineNow()?.command === "~/my-line.sh", lineNow() ?? "removed");
  // Removed altogether: undo still brings the earlier one back.
  fs.writeFileSync(path.join(c2, "settings.json"), "{}");
  applyStatuslinePlan(planStatuslineChange({ claudeDir: c2, coreDir: "/opt/two", undo: true }));
  check("undo after the user removed the status line gives the earlier one", lineNow()?.command === "npx -y ccstatusline@latest", lineNow() ?? "none");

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
  const stdio = { transport: "stdio", ws: path.join(tmp, "ws"), coreDir: path.join(tmp, "core"), claudeJson: cj };
  fs.writeFileSync(cj, JSON.stringify({ mcpServers: { dodd: { ...stdioDesired, env: { JARVIS_HOME: stdio.ws } } } }));
  check("checkClaudeMcp: a stdio entry that names the workspace only in JARVIS_HOME is out of date", !checkClaudeMcp(stdio).configured);
  fs.writeFileSync(cj, JSON.stringify({ mcpServers: { dodd: stdioDesired } }));
  check("checkClaudeMcp: the stdio entry sync writes is configured", checkClaudeMcp(stdio).configured);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
