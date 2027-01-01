// Build, check and write the native Antigravity plugin (<agy-home>/config/plugins/dodd)
// for a Dodd workspace:
//   - plugin.json       manifest
//   - mcp_config.json   shared Streamable HTTP Dodd MCP endpoint (or legacy stdio with --stdio)
//   - hooks.json        SessionStart, PreInvocation, PostInvocation, PreToolUse and Stop wired to agy-hook.mjs
//   - skills/<s/>       every skill from <core>/plugins/dodd/skills (and installed packs), and from
//                       <core>/plugins/dodd-maintainer/skills when the workspace enables that plugin
//   - agents/admin.md   dodd-admin subagent with Antigravity frontmatter
//   - rules/content.md  path-scoped content rule (trigger: glob, globs: "**/content/**")

import { splitFrontmatter } from "../core.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_MCP_PORT, mcpEndpointUrl } from "../core.mjs";
import { catalogAllows, catalogForCore } from "../core.mjs";
import { CORE_ROOT, MAINTAINER_SKILLS, coreAtLeast, fallbackHeldRoots, importCore } from "../core.mjs";
import { quoteCommandArg } from "./command-quote.mjs";

const SCRIPT_CORE = CORE_ROOT;

export const AGY_RULE_CAP_BYTES = 24_000;

function stripFrontmatter(text) {
  const clean = String(text ?? "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const parts = splitFrontmatter(clean);
  return { frontmatter: parts?.yaml ?? "", body: parts?.body ?? clean };
}

function readFrontmatterField(fm, key) {
  const re = new RegExp(`^${key}:\\s*(.+)$`, "m");
  const m = re.exec(fm);
  if (!m) return "";
  return m[1].trim().replace(/^["']|["']$/g, "");
}

function walkFiles(dir, prefix = "") {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(abs, rel));
    else if (ent.isFile()) out.push({ rel, abs });
  }
  return out;
}

// The pack host gate (v0.50 package 2.4) decides which packs may contribute skills and agents. Loaded lazily so a
// missing dependency cannot break the plugin sync; without it, a shared fail-closed fallback holds pack roots.
let packGate = null;
try {
  packGate = await importCore("packages/core-lib/src/pack-gate.mjs");
} catch {
  packGate = null;
}

/**
 * Discover pack roots from dodd.config.yaml moduleRoots (e.g. ../packages/my-pack/modules -> ../packages/my-pack),
 * minus every pack the pack host holds (disabled, incompatible, damaged or of uncertain identity). A held pack
 * contributes no skills or agents.
 */
export function discoverPackRoots(workspace, core, gate = packGate) {
  const cfgPath = path.join(workspace, "dodd.config.yaml");
  if (!fs.existsSync(cfgPath)) return [];
  const found = [];
  try {
    const text = fs.readFileSync(cfgPath, "utf8");
    const m = /^moduleRoots:\s*\r?\n((?:[ \t]+-[^\r\n]+\r?\n?)*)/m.exec(text);
    if (!m) return [];
    for (const line of m[1].split(/\r?\n/)) {
      const item = /^[ \t]*-\s*(?:"([^"]+)"|'([^']+)'|([^#\r\n]+))/.exec(line);
      const raw = (item?.[1] ?? item?.[2] ?? item?.[3] ?? "").trim();
      if (!raw) continue;
      const modDir = path.resolve(workspace, raw);
      const packDir = path.basename(modDir) === "modules" ? path.dirname(modDir) : modDir;
      if (fs.existsSync(packDir) && !found.some((f) => f.packDir === packDir)) found.push({ packDir, modDir });
    }
  } catch {
    return [];
  }
  if (!found.length) return [];
  const held = new Set();
  if (gate) {
    // One candidate per module folder, plus a stand-in for the pack itself, so a pack with no modules is still gated.
    const candidates = [];
    for (const f of found) {
      candidates.push({ name: `agy-plugin:${f.packDir}`, root: f.modDir, pack: f.packDir });
      try {
        for (const e of fs.readdirSync(f.modDir, { withFileTypes: true })) {
          if (e.isDirectory() || e.isSymbolicLink()) {
            // The folder name and the manifest name, as discovery and services see the module.
            const [name, ...aliases] = gate.moduleNamesOfFolder(path.join(f.modDir, e.name));
            candidates.push({ name, aliases, root: f.modDir, pack: f.packDir });
          }
        }
      } catch {
        // a pack whose modules folder is missing has only the stand-in
      }
    }
    let version = null;
    try {
      version = JSON.parse(fs.readFileSync(path.join(core, "package.json"), "utf8")).version ?? null;
    } catch {
      // unknown core version: version-bound packs are held
    }
    const { decisions } = gate.gatePacks({ workspaceRoot: workspace, coreRoot: core, coreVersion: version, modules: candidates.map((c) => ({ name: c.name, root: c.root, aliases: c.aliases })) });
    candidates.forEach((c, i) => {
      // A pack is held when its folder is, or when a module of it is held by name.
      if (decisions[i].held) held.add(c.pack);
    });
  } else {
    const fallback = fallbackHeldRoots(workspace, core, found.map((f) => f.modDir));
    for (const f of found) if (fallback.has(f.modDir)) held.add(f.packDir);
  }
  return found.filter((f) => !held.has(f.packDir)).map((f) => f.packDir);
}

/** Does the workspace enable the plugin for developing Dodd (enabledPlugins in its .claude settings, as for Claude Code)? */
function maintainerPluginOn(ws) {
  const id = "dodd-maintainer@dodd";
  const set = ["settings.local.json", "settings.json"].map((name) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(ws, ".claude", name), "utf8").replace(/^\uFEFF/, ""))?.enabledPlugins?.[id];
    } catch {
      return undefined; // no file, or one that can't be read
    }
  });
  return (set[0] ?? set[1]) === true;
}

/** A path in a hook command, with forward slashes. Antigravity runs it through cmd.exe on Windows, else sh. */
const quoteCmd = (p) => quoteCommandArg(p.split(path.sep).join("/"), { quotes: "double", bare: true });

/** Build the expected map of relative path -> UTF-8 content for <agy-home>/config/plugins/dodd. */
export function buildAgyPluginFiles({
  workspace,
  coreRoot,
  nodePath = process.execPath,
  transport = "http",
  mcpPort = DEFAULT_MCP_PORT,
}) {
  const ws = path.resolve(workspace);
  const core = path.resolve(coreRoot);
  const files = new Map();
  const catalog = catalogForCore(core);
  const allows = (id) => !catalog || catalogAllows(catalog, id, "antigravity", process.platform);

  let version = "0.1.0";
  try {
    const p = JSON.parse(fs.readFileSync(path.join(core, "plugins", "dodd", ".claude-plugin", "plugin.json"), "utf8"));
    if (typeof p.version === "string" && p.version) version = p.version;
  } catch {
    // fallback version
  }

  files.set(
    "plugin.json",
    `${JSON.stringify(
      {
        name: "dodd",
        displayName: "Dodd",
        version,
        description: "Dodd workspace integration for Antigravity: MCP server, hooks, skills, agents and content rules.",
      },
      null,
      2,
    )}\n`,
  );

  const mcpBin = path.join(core, "services", "mcp", "bin", "dodd-mcp.mjs");
  const doddMcpEntry =
    transport === "stdio"
      ? {
          command: nodePath,
          args: [mcpBin],
          env: {
            DODD_HOME: ws,
            DODD_HARNESS: "antigravity",
          },
        }
      : {
          url: mcpEndpointUrl({ harness: "antigravity", port: mcpPort }),
        };
  files.set(
    "mcp_config.json",
    `${JSON.stringify(
      {
        mcpServers: {
          dodd: doddMcpEntry,
        },
      },
      null,
      2,
    )}\n`,
  );

  const coreHook = path.join(core, "plugins", "dodd", "hooks", "agy-hook.mjs");
  const hookScript = fs.existsSync(coreHook) ? coreHook : path.join(SCRIPT_CORE, "plugins", "dodd", "hooks", "agy-hook.mjs");
  const hookCmd = (mode) => `node ${quoteCmd(hookScript)} ${mode} --ws ${quoteCmd(ws)}`;
  const hooks = {};
  const events = {
    SessionStart: "session-start",
    PreInvocation: "pre-invocation",
    PostInvocation: "post-invocation",
    PreToolUse: "pre-tool-use",
    Stop: "stop",
  };
  for (const [event, mode] of Object.entries(events)) {
    if (!allows("hook:" + mode)) continue;
    const command = { type: "command", command: hookCmd(mode), timeout: event === "Stop" ? 30 : 10 };
    hooks[event] = event === "PreToolUse"
      ? [{ matcher: "^(run_command|edit_file|multi_edit_file|write_file|call_mcp_tool|mcp_.*)$", hooks: [command] }]
      : [command];
  }
  files.set("hooks.json", JSON.stringify({ hooks }, null, 2) + "\n");

  // Skills from core + packs
  const packRoots = discoverPackRoots(ws, core);
  const coreSkillRoot = path.join(core, "plugins", "dodd", "skills");
  const coreSkillRoots = [coreSkillRoot, ...(MAINTAINER_SKILLS && maintainerPluginOn(ws) ? [path.join(core, MAINTAINER_SKILLS)] : [])];
  const skillRoots = [...coreSkillRoots];
  for (const pack of packRoots) {
    const pluginsDir = path.join(pack, "plugins");
    if (fs.existsSync(pluginsDir)) {
      for (const ent of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
        if (ent.isDirectory()) {
          const sk = path.join(pluginsDir, ent.name, "skills");
          if (fs.existsSync(sk)) skillRoots.push(sk);
        }
      }
    }
  }
  let skillCount = 0;
  for (const sr of skillRoots) {
    const catalogManaged = coreSkillRoots.includes(sr);
    if (!fs.existsSync(sr)) continue;
    for (const ent of fs.readdirSync(sr, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      if (catalogManaged && !allows(`skill:${ent.name}`)) continue;
      const skillDir = path.join(sr, ent.name);
      if (!fs.existsSync(path.join(skillDir, "SKILL.md"))) continue;
      skillCount++;
      for (const f of walkFiles(skillDir)) {
        const text = fs.readFileSync(f.abs, "utf8").replace(/\r\n/g, "\n");
        files.set(`skills/${ent.name}/${f.rel}`, text);
      }
    }
  }

  // Agents: convert plugins/*/agents/*.md (core + packs) to Antigravity subagent frontmatter
  const coreAgentRoot = path.join(core, "plugins", "dodd", "agents");
  const agentRoots = [coreAgentRoot];
  for (const pack of packRoots) {
    const pluginsDir = path.join(pack, "plugins");
    if (fs.existsSync(pluginsDir)) {
      for (const ent of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
        if (ent.isDirectory()) {
          const ag = path.join(pluginsDir, ent.name, "agents");
          if (fs.existsSync(ag)) agentRoots.push(ag);
        }
      }
    }
  }
  let agentCount = 0;
  for (const agentsDir of agentRoots) {
    const catalogManaged = agentsDir === coreAgentRoot;
    if (!fs.existsSync(agentsDir)) continue;
    for (const ent of fs.readdirSync(agentsDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith(".md")) continue;
      const raw = fs.readFileSync(path.join(agentsDir, ent.name), "utf8");
      const { frontmatter, body } = stripFrontmatter(raw);
      const baseName = path.basename(ent.name, ".md");
      if (catalogManaged && !allows(`agent:${baseName}`)) continue;
      const name = baseName === "admin" ? "dodd-admin" : `dodd-${baseName}`;
      const desc = readFrontmatterField(frontmatter, "description") || `Dodd ${baseName} subagent.`;
      const agyMd = [
        "---",
        `name: ${name}`,
        `description: ${JSON.stringify(desc)}`,
        "subagent: true",
        "mainAgent: false",
        "tools:",
        "  - read_file",
        "  - edit_file",
        "  - write_file",
        "  - run_command",
        "  - manage_task",
        "  - search_web",
        "---",
        "",
        // As the running core writes it: Antigravity fills in no plugin placeholder, so a core that uses one
        // (it is the one with a separate maintainer plugin) names its own folder here.
        (catalogManaged && MAINTAINER_SKILLS ? body.replaceAll("${CLAUDE_PLUGIN_ROOT}", () => path.join(core, "plugins", "dodd")) : body).trimStart(),
      ].join("\n");
      files.set(`agents/${ent.name}`, agyMd.endsWith("\n") ? agyMd : `${agyMd}\n`);
      agentCount++;
    }
  }

  // Rules: convert <workspace>/.claude/rules/content.md to Antigravity glob rule
  let ruleCount = 0;
  const contentRule = path.join(ws, ".claude", "rules", "content.md");
  if (fs.existsSync(contentRule)) {
    const raw = fs.readFileSync(contentRule, "utf8");
    const { body } = stripFrontmatter(raw);
    const ruleMd = [
      "---",
      "trigger: glob",
      'globs: "**/content/**"',
      // As this core's own copy words it, or doctor would report the file as outdated.
      `description: "Dodd content folder conventions and ${coreAtLeast("0.61.2", core) ? "mission" : "mission/initiative"} lifecycle"`,
      "---",
      "",
      body.trimStart(),
    ].join("\n");
    files.set("rules/content.md", ruleMd.endsWith("\n") ? ruleMd : `${ruleMd}\n`);
    ruleCount++;
  }

  return { files, skillCount, agentCount, ruleCount, mcpBin, hookScript };
}

export function pluginDirFor(agyHome) {
  return path.join(path.resolve(agyHome), "config", "plugins", "dodd");
}

/** Check whether <agy-home>/config/plugins/dodd matches the expected plugin files. */
export function checkAgyPlugin({ workspace, coreRoot, agyHome, nodePath = process.execPath, transport = "http", mcpPort = DEFAULT_MCP_PORT }) {
  const pluginDir = pluginDirFor(agyHome);
  const built = buildAgyPluginFiles({ workspace, coreRoot, nodePath, transport, mcpPort });
  const exists = fs.existsSync(pluginDir);
  const changedFiles = [];
  const staleFiles = [];

  for (const [rel, expected] of built.files.entries()) {
    const abs = path.join(pluginDir, ...rel.split("/"));
    if (!fs.existsSync(abs)) {
      changedFiles.push({ file: rel, reason: "missing" });
      continue;
    }
    const current = fs.readFileSync(abs, "utf8").replace(/\r\n/g, "\n");
    if (current !== expected) {
      changedFiles.push({ file: rel, reason: "outdated" });
    }
  }

  if (exists) {
    for (const f of walkFiles(pluginDir)) {
      if (!built.files.has(f.rel)) {
        staleFiles.push(f.rel);
      }
    }
  }

  const ok = exists && changedFiles.length === 0 && staleFiles.length === 0;
  const status = !exists ? "missing" : ok ? "in-sync" : "drift";
  return {
    ok,
    status,
    pluginDir,
    skillCount: built.skillCount,
    agentCount: built.agentCount,
    ruleCount: built.ruleCount,
    changedFiles,
    staleFiles,
  };
}

/** Write <agy-home>/config/plugins/dodd atomically and remove any stale files. */
export function syncAgyPlugin({ workspace, coreRoot, agyHome, nodePath = process.execPath, transport = "http", mcpPort = DEFAULT_MCP_PORT }) {
  const pluginDir = pluginDirFor(agyHome);
  const built = buildAgyPluginFiles({ workspace, coreRoot, nodePath, transport, mcpPort });
  const before = checkAgyPlugin({ workspace, coreRoot, agyHome, nodePath, transport, mcpPort });

  for (const [rel, content] of built.files.entries()) {
    const abs = path.join(pluginDir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = `${abs}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, abs);
  }

  for (const rel of before.staleFiles) {
    const abs = path.join(pluginDir, ...rel.split("/"));
    fs.rmSync(abs, { force: true });
    let dir = path.dirname(abs);
    while (dir && dir !== pluginDir && dir.startsWith(pluginDir)) {
      try {
        if (fs.readdirSync(dir).length === 0) {
          fs.rmdirSync(dir);
          dir = path.dirname(dir);
        } else break;
      } catch {
        break;
      }
    }
  }

  return {
    ...before,
    ok: true,
    status: "in-sync",
    wrote: before.changedFiles.length > 0 || before.staleFiles.length > 0 || !fs.existsSync(pluginDir),
  };
}
