#!/usr/bin/env node
// Self-test for ops/scripts/agy-sync.mjs and ops/scripts/lib/agy-plugin.mjs.
// Uses a temp workspace and a temp Antigravity home — never touches ~/.gemini.
//
//   node ops/scripts/agy-sync.selftest.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FOLDER_NAMES, ORDINARY_PATHS, SCRIPT_FOLDER_NAMES, receivedArgs, runInSystemShell, writeArgvStub } from "./lib/command-shells.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CORE = path.resolve(process.env.DODD_CORE_ROOT);
const SCRIPT = path.join(HERE, "agy-sync.mjs");

let pass = 0;
let fail = 0;
function check(label, ok, detail = "") {
  if (ok) {
    pass++;
    console.log(`  ok   ${label}`);
  } else {
    fail++;
    console.error(`  FAIL ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

function run(args, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dodd-agy-sync-test-"));
try {
  const ws = path.join(tmp, "dodd");
  const pack = path.join(tmp, "packages", "my-pack");
  const agyHome = path.join(tmp, "gemini-home");
  fs.mkdirSync(path.join(ws, "content", "meta"), { recursive: true });
  fs.mkdirSync(path.join(ws, ".claude", "rules"), { recursive: true });
  fs.mkdirSync(path.join(pack, "modules"), { recursive: true });
  fs.mkdirSync(path.join(pack, "plugins", "my-pack", "skills", "pack-skill"), { recursive: true });
  fs.mkdirSync(path.join(agyHome, "antigravity"), { recursive: true });

  fs.writeFileSync(
    path.join(ws, "dodd.config.yaml"),
    ["identity:", "  name: Test", "moduleRoots:", "  - ../packages/my-pack/modules", ""].join("\n"),
  );
  fs.writeFileSync(path.join(pack, "CLAUDE.fragment.md"), "# Pack fragment\n\nPack rules here.\n");
  fs.writeFileSync(
    path.join(pack, "plugins", "my-pack", "skills", "pack-skill", "SKILL.md"),
    "---\nname: pack-skill\ndescription: Pack skill description\n---\nPack skill body.\n",
  );
  fs.writeFileSync(
    path.join(ws, ".claude", "rules", "content.md"),
    "---\npaths:\n  - content/**\n---\n# Content rules\n\nFolder-first table.\n",
  );

  const relCore = path.relative(ws, CORE).replace(/\\/g, "/");
  fs.writeFileSync(
    path.join(ws, "CLAUDE.md"),
    [
      "# Workspace",
      "",
      `@${relCore}/CLAUDE.core.md`,
      "@../packages/my-pack/CLAUDE.fragment.md",
      "",
      "## Workspace notes",
      "",
      "Local workspace text.",
      "",
    ].join("\n"),
  );

  // 1. --check on fresh workspace -> exit 1 (missing plugin and AGENTS.md)
  {
    const r = run(["--ws", ws, "--core", CORE, "--agy-home", agyHome, "--check", "--json"]);
    const out = JSON.parse(r.stdout);
    check(
      "--check exits 1 when plugin and AGENTS.md are missing",
      r.status === 1 && !out.ok && out.issues.length === 2 && out.agyInstalled === true,
      r.stdout,
    );
  }

  // 2. --dry-run writes nothing
  {
    const r = run(["--ws", ws, "--core", CORE, "--agy-home", agyHome, "--dry-run", "--json"]);
    const out = JSON.parse(r.stdout);
    const pluginDir = path.join(agyHome, "config", "plugins", "dodd");
    check(
      "--dry-run exits 0 without writing plugin or AGENTS.md",
      r.status === 0 && !fs.existsSync(pluginDir) && !fs.existsSync(path.join(ws, "AGENTS.md")) && out.pieces.agentsMd.status === "would-write",
      r.stdout,
    );
  }

  // 3. Full sync writes plugin.json, mcp_config.json, hooks.json, skills, agents, rules and AGENTS.md
  {
    const r = run(["--ws", ws, "--core", CORE, "--agy-home", agyHome, "--json"]);
    const out = JSON.parse(r.stdout);
    const pluginDir = path.join(agyHome, "config", "plugins", "dodd");
    const mcp = JSON.parse(fs.readFileSync(path.join(pluginDir, "mcp_config.json"), "utf8"));
    const hooks = JSON.parse(fs.readFileSync(path.join(pluginDir, "hooks.json"), "utf8"));
    const adminMd = fs.readFileSync(path.join(pluginDir, "agents", "admin.md"), "utf8");
    const ruleMd = fs.readFileSync(path.join(pluginDir, "rules", "content.md"), "utf8");
    const agentsMd = fs.readFileSync(path.join(ws, "AGENTS.md"), "utf8");
    check(
      "sync writes plugin, MCP config, hooks, core + pack skills, admin subagent, content rule and AGENTS.md",
      r.status === 0 &&
        out.ok &&
        mcp.mcpServers?.dodd?.url === "http://127.0.0.1:38474/mcp/antigravity" &&
        mcp.mcpServers?.dodd?.command === undefined &&
        Array.isArray(hooks.hooks?.SessionStart) &&
        Array.isArray(hooks.hooks?.PreInvocation) &&
        Array.isArray(hooks.hooks?.PostInvocation) &&
        Array.isArray(hooks.hooks?.PreToolUse) &&
        Array.isArray(hooks.hooks?.Stop) &&
        fs.existsSync(path.join(pluginDir, "skills", "session-summary", "SKILL.md")) &&
        fs.existsSync(path.join(pluginDir, "skills", "pack-skill", "SKILL.md")) &&
        adminMd.includes("name: dodd-admin") &&
        adminMd.includes("subagent: true") &&
        ruleMd.includes("trigger: glob") &&
        ruleMd.includes('globs: "**/content/**"') &&
        agentsMd.includes("## In an Antigravity session") &&
        agentsMd.includes("# Pack fragment"),
      r.stdout,
    );
  }

  // 4. --check after sync exits 0 (idempotent)
  {
    const r = run(["--ws", ws, "--core", CORE, "--agy-home", agyHome, "--check", "--json"]);
    const out = JSON.parse(r.stdout);
    check("--check exits 0 after sync", r.status === 0 && out.ok && out.pieces.plugin.status === "in-sync" && out.pieces.agentsMd.status === "in-sync", r.stdout);
  }

  // 5. Stale file inside pluginDir is detected by --check and cleaned up by sync
  {
    const stalePath = path.join(agyHome, "config", "plugins", "dodd", "skills", "old-skill", "SKILL.md");
    fs.mkdirSync(path.dirname(stalePath), { recursive: true });
    fs.writeFileSync(stalePath, "stale\n");
    const rCheck = run(["--ws", ws, "--core", CORE, "--agy-home", agyHome, "--check", "--json"]);
    const outCheck = JSON.parse(rCheck.stdout);
    const rSync = run(["--ws", ws, "--core", CORE, "--agy-home", agyHome, "--json"]);
    check(
      "stale plugin file is flagged by --check and removed on sync",
      rCheck.status === 1 && outCheck.pieces.plugin.staleCount === 1 && rSync.status === 0 && !fs.existsSync(stalePath) && !fs.existsSync(path.dirname(stalePath)),
      rCheck.stdout,
    );
  }

  // 6. Compatibility with codex-sync: codex-sync --check accepts AGENTS.md written by agy-sync
  {
    const rCodex = spawnSync(process.execPath, [path.join(HERE, "codex-sync.mjs"), "--ws", ws, "--core", CORE, "--only", "agents-md", "--check", "--json"], {
      encoding: "utf8",
      env: { ...process.env, DODD_CODEX_BIN: process.execPath },
    });
    const outCodex = JSON.parse(rCodex.stdout);
    check("codex-sync --check accepts AGENTS.md written by agy-sync", rCodex.status === 0 && outCodex.exit === 0 && outCodex.pieces?.[0]?.state === "ok", rCodex.stdout);
  }

  // 7. Hand-edited AGENTS.md is refused without --force and overwritten with --force
  {
    const agentsFile = path.join(ws, "AGENTS.md");
    fs.appendFileSync(agentsFile, "\n<!-- hand edit -->\n");
    const rRefused = run(["--ws", ws, "--core", CORE, "--agy-home", agyHome, "--json"]);
    const outRefused = JSON.parse(rRefused.stdout);
    const rForced = run(["--ws", ws, "--core", CORE, "--agy-home", agyHome, "--force", "--json"]);
    const outForced = JSON.parse(rForced.stdout);
    check(
      "hand-edited AGENTS.md is refused without --force and updated with --force",
      rRefused.status === 1 &&
        outRefused.pieces.agentsMd.status === "refused" &&
        outRefused.pieces.agentsMd.reason === "hand-edited" &&
        rForced.status === 0 &&
        outForced.pieces.agentsMd.status === "updated",
      rRefused.stdout,
    );
  }

  // 8. --mcp-port overrides the HTTP port and --stdio switches to legacy stdio config
  {
    const pluginDir = path.join(agyHome, "config", "plugins", "dodd");
    const rPort = run(["--ws", ws, "--core", CORE, "--agy-home", agyHome, "--mcp-port", "39474", "--json"]);
    const mcpPort = JSON.parse(fs.readFileSync(path.join(pluginDir, "mcp_config.json"), "utf8"));
    const rStdio = run(["--ws", ws, "--core", CORE, "--agy-home", agyHome, "--stdio", "--json"]);
    const mcpStdio = JSON.parse(fs.readFileSync(path.join(pluginDir, "mcp_config.json"), "utf8"));
    check(
      "--mcp-port and --stdio switch mcp_config.json between HTTP and legacy stdio",
      rPort.status === 0 &&
        mcpPort.mcpServers?.dodd?.url === "http://127.0.0.1:39474/mcp/antigravity" &&
        rStdio.status === 0 &&
        mcpStdio.mcpServers?.dodd?.command === process.execPath &&
        mcpStdio.mcpServers?.dodd?.env?.DODD_HOME === ws &&
        mcpStdio.mcpServers?.dodd?.env?.DODD_HARNESS === "antigravity",
      JSON.stringify({ mcpPort, mcpStdio }),
    );
  }

  // B2: skills and agents of a pack the pack host holds are not copied into the Antigravity plugin.
  {
    const { buildAgyPluginFiles } = await import("./lib/agy-plugin.mjs");
    const base = path.join(tmp, "held");
    const w = (rel, text) => {
      fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
      fs.writeFileSync(path.join(base, rel), text);
    };
    const manifest = (core) => ["schema: dodd.pack/1", "id: acme", "version: 1.0.0", "packApi: 1", `host: { core: "${core}" }`, "contributions:", "  - { id: main, type: job }", ""].join("\n");
    w("core/package.json", JSON.stringify({ name: "core", version: "0.41.1" }));
    w("pack/package.json", "{}");
    w("pack/modules/m/dodd.module.yaml", "name: m\n");
    w("pack/plugins/p/skills/packskill/SKILL.md", "---\nname: packskill\ndescription: x\n---\nbody\n");
    w("pack/plugins/p/agents/packagent.md", "---\nname: packagent\ndescription: x\n---\nbody\n");
    w("ws/dodd.config.yaml", "moduleRoots:\n  - ../pack/modules\n");
    const build = () => { const r = buildAgyPluginFiles({ workspace: path.join(base, "ws"), coreRoot: path.join(base, "core") }); return [...(r.files ?? r).keys()]; };
    const copied = () => build().filter((k) => k.includes("packskill") || k.includes("packagent"));
    w("pack/dodd.pack.yaml", manifest(">=0.41.0 <1.0.0"));
    check("B2 contract pack active: its skill and agent are copied", copied().length >= 2, JSON.stringify(copied()));
    w("ws/.dodd/machine.yaml", "version: 1\npackOverrides:\n  acme: { enabled: false }\n");
    check("B2 contract pack turned off by packOverrides: nothing copied", copied().length === 0, JSON.stringify(copied()));
    fs.rmSync(path.join(base, "ws/.dodd/machine.yaml"));
    w("pack/dodd.pack.yaml", manifest(">=9.0.0 <10.0.0"));
    check("B2 contract pack outside the core range: nothing copied", copied().length === 0, JSON.stringify(copied()));
    w("pack/dodd.pack.yaml", "");
    check("B2 contract pack with an emptied manifest: nothing copied", copied().length === 0, JSON.stringify(copied()));
    fs.rmSync(path.join(base, "pack/dodd.pack.yaml"));
    check("B2 released-style pack (no manifest, no lock): copied as before", copied().length >= 2, JSON.stringify(copied()));
  }

  // Round 4: the sync uses the module identity discovery and services use, and is gated when it has no modules.
  {
    const { buildAgyPluginFiles, discoverPackRoots } = await import("./lib/agy-plugin.mjs");
    const base = path.join(tmp, "held2");
    const w = (rel, text) => {
      fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
      fs.writeFileSync(path.join(base, rel), text);
    };
    const art = { algorithm: "sha256", digest: "0".repeat(64), bytes: 1 };
    const lock = (modules) => w("ws/dodd.packs.lock.json", JSON.stringify({ schema: "dodd.packs.lock/1", packs: { foo: { version: "1.0.0", source: "synthetic", ...(modules ? { modules } : {}), artifact: art } } }));
    const sk = (pack) => w(`${pack}/plugins/p/skills/sk/SKILL.md`, "---\nname: sk\ndescription: x\n---\nbody\n");
    const copied = () => { const r = buildAgyPluginFiles({ workspace: path.join(base, "ws"), coreRoot: path.join(base, "core") }); return [...(r.files ?? r).keys()].filter((k) => k.includes("skills/sk")); };
    w("core/package.json", JSON.stringify({ name: "core", version: "0.41.1" }));
    // A8: a lost-manifest folder whose module folder is `baz` but whose manifest name is the recorded `Bar`.
    w("lost/package.json", "{}");
    w("lost/modules/baz/dodd.module.yaml", "name: Bar\n");
    sk("lost");
    w("ws/dodd.config.yaml", "moduleRoots:\n  - ../lost/modules\n");
    check("A8 no lock: the folder's skill is copied", copied().length === 1, JSON.stringify(copied()));
    lock(["bar"]);
    check("A8 lost-manifest folder whose manifest name is the recorded module: not copied", copied().length === 0, JSON.stringify(copied()));
    fs.rmSync(path.join(base, "ws/dodd.packs.lock.json"));
    // A skills-only pack has no module folders; a stand-in candidate still gates it.
    fs.rmSync(path.join(base, "lost"), { recursive: true, force: true });
    w("only/dodd.pack.yaml", ["schema: dodd.pack/1", "id: only", "version: 1.0.0", "packApi: 1", 'host: { core: ">=0.41.0 <1.0.0" }', "contributions:", "  - { id: main, type: job }", ""].join("\n"));
    w("only/package.json", "{}");
    fs.mkdirSync(path.join(base, "only/modules"), { recursive: true });
    sk("only");
    w("ws/dodd.config.yaml", "moduleRoots:\n  - ../only/modules\n");
    check("a skills-only contract pack, active: its skill is copied", copied().length === 1, JSON.stringify(copied()));
    w("ws/.dodd/machine.yaml", "version: 1\npackOverrides:\n  only: { enabled: false }\n");
    check("a skills-only contract pack, turned off: not copied", copied().length === 0, JSON.stringify(copied()));
    fs.rmSync(path.join(base, "ws/.dodd/machine.yaml"));
    // Without the gate module the sync fails closed: any pack manifest, lock or override holds the pack.
    check("fallback: discoverPackRoots is exported for it", typeof discoverPackRoots === "function");
    if (typeof discoverPackRoots === "function") {
      const ws = path.join(base, "ws");
      const core = path.join(base, "core");
      const only = path.join(base, "only");
      check("fallback: a pack folder with a dodd.pack.yaml is held", discoverPackRoots(ws, core, null).length === 0);
      fs.rmSync(path.join(only, "dodd.pack.yaml"));
      check("fallback: a pack with no manifest, no lock and no overrides is kept", discoverPackRoots(ws, core, null).length === 1);
      lock(null);
      check("fallback: with a lock every pack is held", discoverPackRoots(ws, core, null).length === 0);
      fs.rmSync(path.join(base, "ws/dodd.packs.lock.json"));
    }
  }

  // The core's own copy writes the home while the pack is not used, and doctor compares the two.
  {
    const own = await import(pathToFileURL(path.join(CORE, "ops", "scripts", "lib", "agy-plugin.mjs")).href);
    const { buildAgyPluginFiles } = await import("./lib/agy-plugin.mjs");
    const workspace = path.join(tmp, "same-as-core");
    fs.mkdirSync(path.join(workspace, ".claude", "rules"), { recursive: true });
    fs.writeFileSync(path.join(workspace, ".claude", "rules", "content.md"), "---\npaths: content/**\n---\n\nA rule.\n");
    const [mine, core] = [buildAgyPluginFiles, own.buildAgyPluginFiles].map((build) => build({ workspace, coreRoot: CORE }).files);
    const differ = [...new Set([...mine.keys(), ...core.keys()])].filter((name) => mine.get(name) !== core.get(name));
    check("every plugin file is the one this core writes", mine.has("rules/content.md") && differ.length === 0, differ.join(", "));
    // The same with the plugin for developing Dodd enabled, whose skills a core from 0.67 keeps apart.
    fs.writeFileSync(path.join(workspace, ".claude", "settings.local.json"), JSON.stringify({ enabledPlugins: { "dodd-maintainer@dodd": true } }));
    const [withMine, withCore] = [buildAgyPluginFiles, own.buildAgyPluginFiles].map((build) => build({ workspace, coreRoot: CORE }).files);
    const apart = [...new Set([...withMine.keys(), ...withCore.keys()])].filter((name) => withMine.get(name) !== withCore.get(name));
    check("with the maintainer plugin enabled, every plugin file is the one this core writes", withMine.has("skills/ship/SKILL.md") && apart.length === 0, apart.join(", "));
  }

  // How paths are quoted in the hook commands
  {
    const { buildAgyPluginFiles } = await import("./lib/agy-plugin.mjs");
    const hooksOf = (coreRoot, workspace) => Object.values(JSON.parse(buildAgyPluginFiles({ workspace, coreRoot }).files.get("hooks.json")).hooks).flat().flatMap((h) => h.hooks ?? [h]).map((h) => h.command);
    const slashes = (p) => p.split(path.sep).join("/");
    // Ordinary paths: what earlier versions wrote, byte for byte, or doctor would report every plugin as outdated.
    const earlier = (p) => { const s = p.replace(/\\/g, "/"); return /[\s&|<>()^;,"']/.test(s) ? `"${s}"` : s; };
    const plainCore = path.join(tmp, "plain-core");
    const hook = writeArgvStub(path.join(plainCore, "plugins", "dodd", "hooks", "agy-hook.mjs"));
    const changed = [];
    for (const p of ORDINARY_PATHS[process.platform === "win32" ? "win32" : "posix"]) {
      const got = hooksOf(plainCore, p);
      if (got.length !== 5 || !got.every((c) => c.startsWith(`node ${earlier(hook)} `) && c.endsWith(` --ws ${earlier(p)}`))) changed.push(got[0]);
    }
    check("hook commands: ordinary paths are written as before", changed.length === 0, JSON.stringify(changed));

    // Awkward ones: the system's shell runs the commands, and the script says what it received.
    const wrong = [];
    for (const [i, name] of FOLDER_NAMES.entries()) {
      const coreRoot = path.join(tmp, "quoted-cores", SCRIPT_FOLDER_NAMES[i % SCRIPT_FOLDER_NAMES.length]);
      writeArgvStub(path.join(coreRoot, "plugins", "dodd", "hooks", "agy-hook.mjs"));
      const workspace = path.join(tmp, name);
      const r = runInSystemShell(hooksOf(coreRoot, workspace)[i % 5]);
      const got = receivedArgs(r);
      if (got?.length !== 3 || got[1] !== "--ws" || got[2] !== slashes(workspace)) wrong.push({ coreRoot, workspace, out: r.stdout, err: r.stderr });
    }
    check("hook commands: core and workspace folders with special characters reach agy-hook.mjs unchanged", wrong.length === 0, JSON.stringify(wrong));
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nagy-sync selftest: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
