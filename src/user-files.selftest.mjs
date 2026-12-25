#!/usr/bin/env node
// Self-test: no sync ever replaces a file of the user's harness that it can't read. For claude-sync,
// codex-sync and attach: a damaged file, an empty one, an array and one without read rights keep their
// bytes; a byte order mark is read normally; a file written meanwhile is not written over; the rest of a
// run goes on and names what was left. Made-up homes only, under a temp folder.
// Run: node ops/scripts/user-files.selftest.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { applyClaudeMcpPlan, applyStatuslinePlan, checkStatusline, planClaudeMcpChange, planStatuslineChange } from "./claude-sync.mjs";
import { runCodexSync } from "./codex-sync.mjs";
import { applyAttach, planAttach } from "./lib/attach.mjs";
import { writeFileAtomic } from "./lib/codex-toml.mjs";
import { readableByOthers, readUserText } from "./lib/user-file.mjs";
import { compareAgentsMd } from "./lib/codex-agents-md.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dodd-user-files-")));
let pass = 0;
let total = 0;
function check(name, fn) {
  total++;
  let why = "";
  try {
    why = fn() || "";
  } catch (e) {
    why = String(e.message).split("\n")[0].slice(0, 160);
  }
  if (!why) pass++;
  console.log(`${why ? "FAIL" : "OK  "} ${name}${why ? `  (${why})` : ""}`);
}

let n = 0;
/** A fresh made-up folder. */
const dir = () => {
  const d = path.join(tmp, `d${++n}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const put = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};
const get = (file) => fs.readFileSync(file, "utf8");
/** As a file without read rights, on every system: reading this one file is refused. */
function unreadable(file, fn) {
  const real = fs.readFileSync;
  fs.readFileSync = (...args) => {
    if (args[0] === file) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    return real(...args);
  };
  try {
    return fn();
  } finally {
    fs.readFileSync = real;
  }
}
/** Runs `fn`, which may refuse; the file must keep its bytes and a refusal must name it. */
function keeps(file, fn) {
  const before = get(file);
  let said = "";
  try {
    said = fn() ?? "";
  } catch (e) {
    said = e.message;
  }
  if (get(file) !== before) return "the file was written";
  return said.includes(path.basename(file)) ? "" : `nothing names the file: ${said.slice(0, 120)}`;
}

const MINE = '{"model":"opus","permissions":{"allow":["Bash(ls)"]}}';
const BROKEN = [["a missing bracket", MINE.slice(0, -1)], ["an empty file", ""], ["an array", "[1,2]"]];
const ws = dir();
put(path.join(ws, "content", "README.md"), "# Content\n");

const statusline = (claudeDir) => applyStatuslinePlan(planStatuslineChange({ claudeDir }));
const mcp = (claudeDir) => applyClaudeMcpPlan(planClaudeMcpChange({ claudeDir, claudeJson: path.join(claudeDir, ".claude.json"), ws }));

try {
  for (const [what, name, run] of [["statusline", "settings.json", statusline], ["mcp", ".claude.json", mcp]]) {
    for (const [kind, text] of BROKEN) {
      const d = dir(), file = put(path.join(d, name), text);
      check(`${what}: ${kind} in ${name} stops the write`, () => keeps(file, () => void run(d)));
    }
    const d = dir(), file = put(path.join(d, name), MINE);
    check(`${what}: ${name} without read rights is not replaced`, () => keeps(file, () => unreadable(file, () => void run(d))));
    check(`${what}: a byte order mark is read, and the user's settings stay`, () => {
      put(file, `﻿${MINE}`);
      run(d);
      return JSON.parse(get(file)).model === "opus" ? "" : "the settings are gone";
    });
    check(`${what}: a file written between the plan and the write is left alone`, () => {
      put(file, MINE);
      const plan = what === "statusline" ? planStatuslineChange({ claudeDir: d }) : planClaudeMcpChange({ claudeDir: d, claudeJson: file, ws });
      put(file, '{"model":"newer"}');
      return keeps(file, () => void (what === "statusline" ? applyStatuslinePlan(plan) : applyClaudeMcpPlan(plan)));
    });
  }

  check("mcp: mcpServers that is no object stops the write", () => {
    const d = dir(), file = put(path.join(d, ".claude.json"), '{"mcpServers":["mine"]}');
    return keeps(file, () => void mcp(d));
  });

  check("undo: a damaged backup of the statusline removes nothing", () => {
    const d = dir(), file = put(path.join(d, "settings.json"), '{"statusLine":{"type":"command","command":"node /x/ops/scripts/statusline.mjs"}}');
    put(path.join(d, "state", "statusline-backup.json"), "{");
    const before = get(file);
    try { applyStatuslinePlan(planStatuslineChange({ claudeDir: d, undo: true })); } catch { /* refused */ }
    return get(file) === before ? "" : "the statusline was removed";
  });

  check("claude-sync: a damaged settings.json leaves the MCP entry to be written, is named, and the run isn't done", () => {
    const d = dir(), home = dir(), settings = put(path.join(d, "settings.json"), MINE.slice(0, -1));
    const env = { ...process.env, CLAUDE_CONFIG_DIR: d, HOME: home, USERPROFILE: home, DODD_HOME: "", DODD_STAGING: "" };
    const r = spawnSync(process.execPath, [path.join(HERE, "claude-sync.mjs"), "--yes"], { env, encoding: "utf8" });
    if (get(settings) !== MINE.slice(0, -1)) return "settings.json was written";
    if (!fs.existsSync(path.join(d, ".claude.json"))) return "the MCP entry was not written";
    return r.status === 1 && /Not done:[\s\S]*settings\.json/.test(r.stderr) ? "" : `exit ${r.status}: ${r.stderr.slice(0, 120)}`;
  });

  // Attach: the instructions file and the settings of a home.
  const attach = (home, harness) => {
    const plan = planAttach({ harness, ws, home, userHome: dir(), skillLinks: "off" });
    if (plan.fail) return plan.fail;
    applyAttach(plan);
    return "";
  };
  for (const [kind, text] of BROKEN) {
    const d = dir(), file = put(path.join(d, "settings.json"), text);
    check(`attach: ${kind} in settings.json stops it`, () => keeps(file, () => attach(d, "claude-code")));
  }
  for (const [harness, name] of [["claude-code", "CLAUDE.md"], ["claude-code", "settings.json"], ["codex", "AGENTS.md"], ["codex", "config.toml"]]) {
    const d = dir(), file = put(path.join(d, name), name.endsWith(".json") ? MINE : "# mine = 1\n");
    if (name === "config.toml") put(path.join(ws, ".codex", "config.toml"), '[shell_environment_policy.set]\nA = "1"\n');
    check(`attach: ${name} without read rights is not replaced`, () => keeps(file, () => unreadable(file, () => attach(d, harness))));
  }
  check("attach: a byte order mark stays at the start of CLAUDE.md and settings.json is read", () => {
    const d = dir(), md = put(path.join(d, "CLAUDE.md"), "﻿# mine\n");
    put(path.join(d, "settings.json"), `﻿${MINE}`);
    const said = attach(d, "claude-code");
    if (said) return said;
    const text = get(md);
    if (!text.startsWith("﻿<!-- dodd:attach") || !text.includes("# mine") || text.lastIndexOf("﻿") !== 0) return "the mark or the text is wrong";
    return JSON.parse(get(path.join(d, "settings.json")).replace(/^﻿/, "")).model === "opus" ? "" : "the settings are gone";
  });
  check("attach: settings.json written after the plan is left alone", () => {
    const d = dir(), file = put(path.join(d, "settings.json"), MINE);
    const plan = planAttach({ harness: "claude-code", ws, home: d, userHome: dir(), skillLinks: "off" });
    put(path.join(ws, ".claude", "settings.json"), '{"env":{"A":"1"}}');
    const again = planAttach({ harness: "claude-code", ws, home: d, userHome: dir(), skillLinks: "off" });
    put(file, '{"model":"newer"}');
    return keeps(file, () => void applyAttach(plan.steps.some((s) => s.what === "settings.json" && s.state === "change") ? plan : again));
  });

  // Codex: config.toml and hooks.json.
  const fake = put(path.join(dir(), "codex.mjs"), 'console.log("codex-cli 0.166.0");\n');
  const codex = (home, only) => {
    const r = runCodexSync({ ws, codexHome: home, only, env: { ...process.env, DODD_CODEX_BIN: fake, DODD_STAGING: "" } });
    return r.pieces.map((p) => `${p.state} ${p.detail}`).join(" ");
  };
  for (const [kind, text] of BROKEN) {
    const d = dir(), file = put(path.join(d, "hooks.json"), text);
    check(`codex hooks: ${kind} in hooks.json stops the write`, () => keeps(file, () => codex(d, "hooks")));
  }
  for (const [name, only, text] of [["hooks.json", "hooks", '{"hooks":{}}'], ["config.toml", "mcp", 'model = "mine"\n']]) {
    const d = dir(), file = put(path.join(d, name), text);
    check(`codex ${only}: ${name} without read rights is not replaced`, () => keeps(file, () => unreadable(file, () => codex(d, only))));
  }
  check("codex mcp: a byte order mark before the dodd table keeps one table", () => {
    const d = dir(), file = put(path.join(d, "config.toml"), '﻿[mcp_servers.dodd]\nurl = "http://old.invalid/"\n');
    codex(d, "mcp");
    const text = get(file);
    return text.startsWith("﻿[mcp_servers.dodd]") && text.match(/\[mcp_servers\.dodd\]/g).length === 1 ? "" : "the mark is gone or there are two tables";
  });
  check("AGENTS.md without read rights has a reason of its own", () => {
    const file = put(path.join(dir(), "AGENTS.md"), "# mine\n");
    const state = unreadable(file, () => compareAgentsMd(file, { text: "x" }));
    return state.reason === "unreadable" ? "" : state.reason;
  });
  // The pack's own record and uninstall (bin/agent-sync.mjs), on made-up homes.
  {
    const bin = path.join(HERE, "..", "bin", "agent-sync.mjs");
    const env = { ...process.env, DODD_HOME: ws, DODD_CORE_ROOT: process.env.DODD_CORE_ROOT };
    const agent = (home, ...args) => spawnSync(process.execPath, [bin, "claude-code", "--ws", ws, "--claude-dir", home, "--claude-json", path.join(home, ".claude.json"), "--stdio", "--yes", ...args], { env: { ...env, HOME: home, USERPROFILE: home }, encoding: "utf8", timeout: 90000, windowsHide: true });
    check("first sync: a damaged settings.json does not stop the readable files, and is not quoted", () => {
      const home = dir(), file = put(path.join(home, "settings.json"), '{"env":{"KEY":made-up-value}}');
      put(path.join(home, ".claude.json"), "{}");
      const r = agent(home);
      const said = `${r.stdout}${r.stderr}`;
      if (said.includes("made-up")) return "the message shows the file";
      if (!said.includes("settings.json")) return `nothing names it: ${said.slice(0, 160)}`;
      return JSON.parse(get(path.join(home, ".claude.json"))).mcpServers?.dodd && get(file).includes("made-up") ? "" : "the MCP entry is missing";
    });
    check("first sync: a settings.json with a byte order mark is synced", () => {
      const home = dir(), file = put(path.join(home, "settings.json"), `\uFEFF${MINE}`);
      const r = agent(home);
      return r.status === 0 && JSON.parse(get(file)).model === "opus" ? "" : `exit ${r.status} ${r.stderr.slice(0, 160)}`;
    });
    for (const [kind, damage] of [["a damaged file", (file) => fs.writeFileSync(file, "{")], ["a file that can't be read", (file) => (fs.rmSync(file), fs.mkdirSync(file))]]) {
      check(`uninstall: ${kind} is a failure, and the record stays`, () => {
        const home = dir(), file = put(path.join(home, "settings.json"), '{"statusLine":{"type":"command","command":"my-line"},"model":"opus"}');
        put(path.join(home, ".claude.json"), "{}");
        if (agent(home).status !== 0) return "the sync failed";
        damage(file);
        const first = agent(home, "--uninstall");
        const again = agent(home, "--uninstall", "--json");
        if (first.status === 0) return "exit 0";
        return JSON.parse(again.stdout).recorded ? "" : "the record is gone";
      });
    }
  }

  for (const [kind, bytes] of [["Latin-1", Buffer.from('{"model":"\xe9"}', "latin1")], ["UTF-16", Buffer.from('\uFEFF{"model":"a"}', "utf16le")]]) {
    for (const name of ["settings.json", "config.toml", "AGENTS.md"]) {
      check(`a ${kind} ${name} is refused, not decoded with replacement characters`, () => {
        const file = put(path.join(dir(), name), bytes);
        try {
          readUserText(file);
          return "it was read";
        } catch (e) {
          return e.message.includes("not UTF-8") ? "" : e.message.slice(0, 100);
        }
      });
    }
  }
  for (const [what, text] of [["an unclosed string", 'model = "m\n'], ["an open multi-line string", 'notes = """\ntext\n'], ["an open table header", '[mcp_servers.dodd\nurl = "x"\n'], ["an open array", 'a = [1,\n']]) {
    check(`codex mcp: ${what} in config.toml stops the write, without an excerpt`, () => {
      const d = dir(), file = put(path.join(d, "config.toml"), `token = "made-up"\n${text}`);
      let said = "";
      const why = keeps(file, () => (said = JSON.stringify(codex(d, "mcp"))));
      return why || (said.includes("made-up") ? "the message shows the file" : "");
    });
  }
  check("a config.toml that is fine is still read", () => {
    const text = '[t]\na = [\n  [1, 2], # ] "\n  "[",\n]\nb = """\n[x\n""""\nc = \'\\\'\nd = { e = "\\"" }\n';
    readUserText(put(path.join(dir(), "config.toml"), text));
    return "";
  });
  for (const [group, value] of [["env", ["MINE=1"]], ["enabledPlugins", ["mine@m"]]]) {
    check(`attach: a "${group}" that is no object is not replaced`, () => {
      const home = dir(), file = put(path.join(home, "settings.json"), JSON.stringify({ [group]: value }));
      return keeps(file, () => planAttach({ harness: "claude-code", ws, home, userHome: dir() }).fail);
    });
  }
  check("codex hooks: an event that is no list is not replaced", () => {
    const d = dir(), file = put(path.join(d, "hooks.json"), '{"hooks":{"Stop":{"hooks":[]}}}');
    return keeps(file, () => JSON.stringify(codex(d, "hooks")));
  });
  check("a rewritten file keeps its rights, and a new one is the user's alone", () => {
    const file = put(path.join(dir(), "a.json"), "{}");
    const backup = put(path.join(dir(), "b.json"), "{}");
    const seen = [];
    const { writeFileSync, chmodSync, statSync } = fs;
    let created = 0o600;
    fs.writeFileSync = (f, data, o) => (seen.push(["write", o?.mode]), writeFileSync(f, data, o));
    fs.chmodSync = (f, mode) => void seen.push(["chmod", mode]);
    fs.statSync = (f) => {
      if (String(f).endsWith(".tmp")) return { mode: created };
      if (!fs.existsSync(f)) throw Object.assign(new Error("no such file"), { code: "ENOENT" });
      return { mode: 0o640 };
    };
    try {
      writeFileAtomic(file, "{}\n");
      writeFileAtomic(path.join(dir(), "new.json"), "{}\n", { shared: true });
      created = 0o640;
      writeFileAtomic(file, "{}\n");
      created = 0o644;
      writeFileAtomic(backup, "{}\n", { own: true });
    } finally {
      Object.assign(fs, { writeFileSync, chmodSync, statSync });
    }
    const want = JSON.stringify([["write", 0o600], ["chmod", 0o640], ["write", null], ["write", 0o600], ["write", 0o600], ["chmod", 0o600]]);
    return JSON.stringify(seen) === want ? "" : JSON.stringify(seen);
  });
  check("another user's reading right is seen where files have rights", () => {
    const file = put(path.join(dir(), "c.json"), "{}");
    const { statSync } = fs;
    try {
      fs.statSync = () => ({ mode: 0o100644 });
      if (!readableByOthers(file, "linux") || readableByOthers(file, "win32")) return "not seen";
      fs.statSync = () => ({ mode: 0o100600 });
      return readableByOthers(file, "linux") ? "named although it is the user's alone" : "";
    } finally {
      fs.statSync = statSync;
    }
  });
  check("--check says why a damaged file can't be read, and offers nothing", () => {
    const d = dir();
    put(path.join(d, "settings.json"), "{");
    const sl = checkStatusline({ claudeDir: d });
    return sl.problem?.startsWith("can't be read") && !/run this again/i.test(sl.problem) && !sl.configured ? "" : JSON.stringify(sl.problem);
  });
  check("a home of another workspace stops the whole run before any write", () => {
    const home = dir(), file = put(path.join(home, ".claude.json"), '{"mcpServers":{}}');
    put(path.join(home, "dodd-attach.json"), JSON.stringify({ workspace: dir(), settings: {}, skills: {} }));
    const run = spawnSync(process.execPath, [path.join(HERE, "claude-sync.mjs"), "--ws", ws, "--claude-dir", home, "--claude-json", file, "--stdio", "--yes"], { env: { ...process.env, HOME: home, USERPROFILE: home, DODD_HOME: ws }, encoding: "utf8", timeout: 60000, windowsHide: true });
    if (run.status === 0) return "exit 0";
    return get(file) === '{"mcpServers":{}}' ? "" : "the MCP entry was changed";
  });
  check("--raise-cap sees a cap behind a byte order mark", () => {
    const w = dir(), home = dir();
    put(path.join(w, "content", "README.md"), "# Content\n");
    put(path.join(w, "CLAUDE.md"), `# W\n${"x".repeat(40000)}\n`);
    const file = put(path.join(home, "config.toml"), "\uFEFFproject_doc_max_bytes = 200000\n");
    runCodexSync({ ws: w, core: process.env.DODD_CORE_ROOT, codexHome: home, mode: "sync", only: "agents-md", raiseCap: true, env: {}, home: dir() });
    return get(file).includes("200000") ? "" : "the cap was lowered";
  });
  check("attach: workspace settings that can't be read remove nothing, and no message shows them", () => {
    const w = dir(), home = dir();
    put(path.join(w, "content", "README.md"), "# Content\n");
    put(path.join(w, ".claude", "settings.json"), '{"env":{"TOKEN_A":made-up-value}}');
    const fail = planAttach({ harness: "claude-code", ws: w, home, userHome: dir() }).fail ?? "";
    return fail.includes("settings.json") && !fail.includes("made-up") ? "" : fail.slice(0, 120) || "it was planned";
  });
  check("attach: a damaged dodd-attach.json stops a detach, and stays", () => {
    const home = dir(), file = put(path.join(home, "dodd-attach.json"), "{");
    return keeps(file, () => planAttach({ harness: "claude-code", ws, home, userHome: dir(), detach: true }).fail);
  });
  check("undo: a failed write keeps the backup", () => {
    const d = dir(), settings = put(path.join(d, "settings.json"), '{"statusLine":{"type":"command","command":"my-line"}}');
    statusline(d);
    const plan = planStatuslineChange({ claudeDir: d, undo: true });
    const { writeFileSync } = fs;
    fs.writeFileSync = () => {
      throw new Error("disk full");
    };
    try {
      applyStatuslinePlan(plan);
    } catch {
      // the failed write
    } finally {
      fs.writeFileSync = writeFileSync;
    }
    return fs.existsSync(plan.backupPath) && get(settings) ? "" : "the backup is gone";
  });
  for (const key of ["env", "enabledPlugins"]) {
    check(`attach: a "${key}" of the wrong type in the workspace's settings is named, not empty`, () => {
      const w = dir();
      put(path.join(w, "content", "README.md"), "# Content\n");
      put(path.join(w, ".claude", "settings.json"), JSON.stringify({ [key]: ["x"] }));
      const fail = planAttach({ harness: "claude-code", ws: w, home: dir(), userHome: dir() }).fail ?? "";
      return fail.includes(`"${key}"`) && fail.includes("settings.json") ? "" : fail.slice(0, 120) || "it was planned";
    });
  }
  check("a write that fails leaves no temporary file", () => {
    const d = dir(), file = put(path.join(d, "a.json"), "{}");
    const { writeFileSync } = fs;
    fs.writeFileSync = (f, data, o) => {
      writeFileSync(f, "half", o);
      throw new Error("disk full");
    };
    try {
      writeFileAtomic(file, "{}\n");
    } catch {
      // the failed write
    } finally {
      fs.writeFileSync = writeFileSync;
    }
    return fs.readdirSync(d).join() === "a.json" ? "" : fs.readdirSync(d).join();
  });
  check("a damaged dodd-attach.json stops the whole run for that home", () => {
    const home = dir(), file = put(path.join(home, ".claude.json"), "{}");
    put(path.join(home, "dodd-attach.json"), "{");
    const run = spawnSync(process.execPath, [path.join(HERE, "claude-sync.mjs"), "--ws", ws, "--claude-dir", home, "--claude-json", file, "--stdio", "--yes"], { env: { ...process.env, HOME: home, USERPROFILE: home, DODD_HOME: ws }, encoding: "utf8", timeout: 60000, windowsHide: true });
    if (run.status === 0 || get(file) !== "{}") return "claude-sync wrote";
    const c = dir(), config = put(path.join(c, "config.toml"), "a = 1\n");
    put(path.join(c, "dodd-attach.json"), "{");
    const said = JSON.stringify(codex(c, "mcp"));
    return get(config) === "a = 1\n" && said.includes("dodd-attach.json") ? "" : said.slice(0, 160);
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
