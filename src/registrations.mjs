// Uninstall: put back what a home had before this pack first changed it.
//
// Before an apply run of `agent-sync <harness>` writes to a home, recordPrior() saves, once
// per home, the prior state of each unit the sync manages there:
//
//   codex        the [mcp_servers.dodd] table (with its sub-tables) in config.toml, the Dodd
//                handlers in hooks.json (commands naming codex-hook.mjs), and whether the home
//                was attached
//   claude-code  mcpServers.dodd in .claude.json, statusLine in settings.json, and whether the
//                config dir was attached
//   antigravity  the plugin folder <agy home>/config/plugins/dodd (a copy of it, or "absent")
//
// `agent-sync <harness> --uninstall` puts exactly those units back and leaves every other byte
// alone: the user's own tables and keys, third-party hooks, skills and enabled plugins. A home
// the pack attached is detached (attach's own --detach, which removes only what it added); a home
// that was attached before stays attached. The record for the home is then dropped, so a later
// sync records afresh.
//
// The records live in the workspace: <ws>/.dodd/packs/agent-integration/registrations.json
// (version 1), and copies of prior plugin folders under .dodd/packs/agent-integration/prior/.
// The workspace AGENTS.md is the workspace's own file and is not a registration; uninstall
// leaves it. A project_doc_max_bytes set by --raise-cap is an explicit opt-in and stays.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAttached } from './lib/attach.mjs';
import { codexHomeOf } from './codex-sync.mjs';
import { claudeJsonPathFor, isDoddStatusline } from './claude-sync.mjs';
import { assertUnchanged, readUserJson, readUserText } from './lib/user-file.mjs';
import { eolOf, replaceTable, splitLines, tableRange, writeFileAtomic } from './lib/codex-toml.mjs';

const SRC = path.dirname(fileURLToPath(import.meta.url));
export const HARNESSES = ['claude-code', 'codex', 'antigravity'];
const MCP_TABLE = ['mcp_servers', 'dodd'];
const DODD_HOOK_RE = /codex-hook\.mjs/;
const CLAUDE_BACKUPS = ['statusline-backup.json', 'claude-mcp-backup.json'];

export const stateDir = (ws) => path.join(ws, '.dodd', 'packs', 'agent-integration');
const recordFile = (ws) => path.join(stateDir(ws), 'registrations.json');

const argVal = (argv, name) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length && !String(argv[i + 1]).startsWith('--') ? argv[i + 1] : null;
};
// null only for a file that is not there; one that can't be read throws, naming it.
const read = (file) => readUserText(file).text;
const readJson = (file) => {
  const text = read(file);
  if (text === null || !text.trim()) return { exists: text !== null, value: null };
  // Never the parser's words: they quote the file, which can hold tokens.
  return { exists: true, value: readUserJson(file).value };
};
/** A unit of a file that can't be read is left out of the record: the sync leaves that file alone too. */
const ifReadable = (unit) => {
  try {
    return unit();
  } catch (e) {
    if (e.name !== 'UserFileError') throw e;
    return undefined;
  }
};
const writeJson = (file, value, layout) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, renderJson(value, layout));
};

/**
 * How a file is laid out, so a restore writes it back the same way: whether it existed, its line
 * ending, its JSON indent (0 for compact) and the bytes after its last non-blank character. No
 * content is kept: the files can hold tokens.
 */
export function layoutOf(text) {
  if (text === null) return { existed: false };
  const m = /\n([ \t]+)\S/.exec(text);
  return { existed: true, eol: text.includes('\r\n') ? '\r\n' : '\n', indent: m ? (m[1][0] === '\t' ? '\t' : m[1].length) : 0, tail: /\s*$/.exec(text)[0] };
}

/** JSON in a recorded layout (2-space, LF, final newline when there was no file). */
export function renderJson(value, layout) {
  const l = layout?.existed ? layout : { eol: '\n', indent: 2, tail: '\n' };
  const text = JSON.stringify(value, null, l.indent || undefined);
  return `${l.eol === '\r\n' ? text.replace(/\n/g, '\r\n') : text}${l.tail}`;
}
const keyOf = (harness, home) => `${harness}:${process.platform === 'win32' ? path.resolve(home).toLowerCase() : path.resolve(home)}`;

/** The home(s) an `agent-sync <harness>` call with these arguments works on, as the sync scripts find them. */
export function homeOf(harness, argv, env = process.env) {
  if (harness === 'codex') return { home: codexHomeOf({ codexHome: argVal(argv, '--codex-home') }, env) };
  if (harness === 'claude-code') {
    const home = path.resolve(argVal(argv, '--claude-config-dir') || argVal(argv, '--claude-dir') || env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
    return { home, claudeJson: claudeJsonPathFor({ claudeJson: argVal(argv, '--claude-json'), claudeDir: home, env }) };
  }
  if (harness === 'antigravity') {
    return { home: path.resolve(argVal(argv, '--agy-home') || env.AGY_HOME || env.ANTIGRAVITY_HOME || env.GEMINI_HOME || path.join(os.homedir(), '.gemini')) };
  }
  throw new Error(`unknown harness ${harness}`);
}

export function readRecords(ws) {
  const r = readJson(recordFile(ws));
  const v = r.value && typeof r.value === 'object' ? r.value : {};
  if (v.version !== undefined && v.version !== 1) throw new Error(`${recordFile(ws)} has version ${v.version}; this pack reads version 1`);
  return { version: 1, homes: v.homes && typeof v.homes === 'object' ? v.homes : {}, git: v.git && typeof v.git === 'object' ? v.git : {} };
}
export const writeRecords = (ws, records) => writeFileAtomic(recordFile(ws), renderJson(records), { own: true });

function mtimeOf(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** Remove the lock a killed run left: one run at a time, and only while it is still that lock. */
function removeLeftLock(lock, made) {
  const turn = `${lock}.stale`;
  try {
    fs.closeSync(fs.openSync(turn, 'wx'));
  } catch {
    return; // another run removes it
  }
  try {
    if (mtimeOf(lock) === made) fs.rmSync(lock, { force: true });
  } finally {
    fs.rmSync(turn, { force: true });
  }
}

/**
 * Run `fn` while no other sync writes the records: `dodd sync` of two harnesses at once would else
 * lose one home's record, and its uninstall would find nothing to put back. A lock older than 30 s
 * is left from a killed run.
 */
export function withRecordsLock(ws, fn) {
  const lock = `${recordFile(ws)}.lock`;
  fs.mkdirSync(stateDir(ws), { recursive: true });
  for (let n = 0; ; n++) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx'));
      break;
    } catch (e) {
      // Windows answers EPERM while another process removes the file.
      const made = mtimeOf(lock);
      if (!['EEXIST', 'EPERM', 'EBUSY'].includes(e.code) || (!made && n >= 40)) throw e;
      if (n >= 800) throw new Error(`another sync is writing ${recordFile(ws)}; run this again. If none is running, delete ${lock} and ${lock}.stale`);
      if (made && Date.now() - made > 30_000) removeLeftLock(lock, made);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

// ---- the units ----

/** The text of [mcp_servers.dodd] and its sub-tables, or null when config.toml has none. */
function mcpTableText(text) {
  if (!text) return null;
  const lines = splitLines(text);
  const r = tableRange(lines, MCP_TABLE);
  return r ? lines.slice(r.start, r.end).map((l) => l.replace(/\r$/, '')).join('\n') : null;
}

const blank = (l) => /^\s*\r?$/.test(l);

/**
 * config.toml with [mcp_servers.dodd] set back to `prior` (its text), or removed when prior is
 * null. A table at the end of the file (where the sync appends one) goes with the blank lines
 * before it, and the file then ends with the bytes it ended with before (`layout.tail`), so a
 * CRLF file or one without a final newline comes back as it was.
 */
export function restoreMcpTable(text, prior, layout) {
  if (prior !== null) return replaceTable(text ?? '', MCP_TABLE, prior.split('\n'));
  if (!text) return text;
  const lines = splitLines(text);
  const r = tableRange(lines, MCP_TABLE);
  if (!r) return text;
  const atEnd = lines.slice(r.end).every(blank);
  lines.splice(r.start, r.end - r.start);
  if (atEnd) {
    const body = lines.slice(0, r.start).join('\n').replace(/\s+$/, '');
    if (!body) return '';
    return body + (layout?.existed ? layout.tail : eolOf(text));
  }
  // A table in the middle: drop the blank line it leaves between its neighbours.
  if (r.start < lines.length && blank(lines[r.start]) && (r.start === 0 || blank(lines[r.start - 1]))) lines.splice(r.start, 1);
  return lines.join('\n');
}

/** The Dodd handler groups of a hooks.json, per event: [{ event, group }] with only Dodd handlers in each group. */
function doddGroups(doc) {
  const out = [];
  for (const [event, groups] of Object.entries(doc?.hooks && typeof doc.hooks === 'object' ? doc.hooks : {})) {
    for (const g of Array.isArray(groups) ? groups : []) {
      const mine = Array.isArray(g?.hooks) ? g.hooks.filter((h) => DODD_HOOK_RE.test(String(h?.command ?? ''))) : [];
      if (mine.length) out.push({ event, group: { ...g, hooks: mine } });
    }
  }
  return out;
}

/** hooks.json with every Dodd handler removed, then `prior` Dodd groups appended to their events. */
export function restoreHooks(doc, prior) {
  const next = doc && typeof doc === 'object' && !Array.isArray(doc) ? JSON.parse(JSON.stringify(doc)) : {};
  const hooks = next.hooks && typeof next.hooks === 'object' && !Array.isArray(next.hooks) ? next.hooks : {};
  for (const event of Object.keys(hooks)) {
    if (!Array.isArray(hooks[event])) continue;
    hooks[event] = hooks[event]
      .map((g) => (g && Array.isArray(g.hooks) ? { ...g, hooks: g.hooks.filter((h) => !DODD_HOOK_RE.test(String(h?.command ?? ''))) } : g))
      .filter((g) => !g || !Array.isArray(g.hooks) || g.hooks.length);
    if (!hooks[event].length) delete hooks[event];
  }
  for (const { event, group } of prior) (hooks[event] ??= []).push(group);
  next.hooks = hooks;
  return next;
}

function jsonKey(file, key) {
  const { exists, value } = readJson(file);
  const has = !!value && typeof value === 'object' && Object.hasOwn(value, key);
  return { exists, has, value: has ? value[key] : null };
}

/** The prior state of each unit of a home (see the header). */
function capture(ws, harness, where) {
  const { home } = where;
  if (harness === 'codex') {
    const configFile = path.join(home, 'config.toml');
    const hooksFile = path.join(home, 'hooks.json');
    return {
      layout: { config: ifReadable(() => layoutOf(read(configFile))), hooks: ifReadable(() => layoutOf(read(hooksFile))) },
      mcp: ifReadable(() => ({ table: mcpTableText(read(configFile)) })),
      hooks: ifReadable(() => {
        const hooks = readJson(hooksFile);
        return { fileExisted: hooks.exists, groups: doddGroups(hooks.value) };
      }),
      attached: isAttached('codex', home),
    };
  }
  if (harness === 'claude-code') {
    const settingsFile = path.join(home, 'settings.json');
    return {
      layout: { claudeJson: ifReadable(() => layoutOf(read(where.claudeJson))), settings: ifReadable(() => layoutOf(read(settingsFile))) },
      mcp: ifReadable(() => {
        const mcp = readJson(where.claudeJson).value;
        const has = !!mcp?.mcpServers && Object.hasOwn(mcp.mcpServers, 'dodd');
        return { has, value: has ? mcp.mcpServers.dodd : null, serversKey: !!mcp && Object.hasOwn(mcp, 'mcpServers') };
      }),
      statusLine: ifReadable(() => {
        const { has, value } = jsonKey(settingsFile, 'statusLine');
        return { has, value };
      }),
      // claude-sync keeps its own undo copies here; files it made are removed again.
      backups: Object.fromEntries(CLAUDE_BACKUPS.map((f) => [f, fs.existsSync(path.join(home, 'state', f))])),
      stateDir: fs.existsSync(path.join(home, 'state')),
      attached: isAttached('claude-code', home),
    };
  }
  const plugin = path.join(home, 'config', 'plugins', 'dodd');
  if (!fs.existsSync(plugin)) return { plugin: { existed: false } };
  const copy = path.join(stateDir(ws), 'prior', createHash('sha256').update(keyOf(harness, home)).digest('hex').slice(0, 16));
  fs.rmSync(copy, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.cpSync(plugin, copy, { recursive: true, verbatimSymlinks: true });
  return { plugin: { existed: true, copy: path.relative(ws, copy).split(path.sep).join('/') } };
}

/**
 * Record a home's prior state before an apply run, once: a home with a record keeps it (it is
 * what was there before the pack's first write). Returns { key, recorded }.
 */
export function recordPrior(opts) {
  return withRecordsLock(opts.ws, () => recordPriorLocked(opts));
}

function recordPriorLocked({ ws, harness, argv, env = process.env }) {
  const where = homeOf(harness, argv, env);
  const key = keyOf(harness, where.home);
  const records = readRecords(ws);
  const rec = records.homes[key];
  if (rec) {
    // What could not be read at the first sync is recorded once it can be, before it is written.
    const missing = ['mcp', 'hooks', 'statusLine'].filter((u) => harness !== 'antigravity' && u in rec.prior === false);
    if (!missing.length) return { key, recorded: false };
    const now = capture(ws, harness, where);
    for (const u of missing) if (now[u] !== undefined) rec.prior[u] = now[u];
    rec.prior.layout = { ...now.layout, ...rec.prior.layout };
  } else records.homes[key] = { harness, home: where.home, recordedAt: new Date().toISOString(), prior: capture(ws, harness, where) };
  writeRecords(ws, records);
  return { key, recorded: true };
}

/** Run the copied sync script for its own undo (attach's --detach). */
function runScript(script, args, env) {
  const r = spawnSync(process.execPath, [path.join(SRC, script), ...args], { encoding: 'utf8', env });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

/**
 * Put a home's units back as recorded. mode: 'apply' | 'check' | 'dry-run'. Returns
 * { exit, home, recorded, units: [{ unit, state: 'restored'|'would restore'|'ok'|'fail', detail }] }.
 * check: exit 0 when every unit already matches its prior state, 1 otherwise.
 */
export function uninstall({ ws, harness, argv, env = process.env, mode = 'apply' }) {
  const where = homeOf(harness, argv, env);
  const { home } = where;
  const key = keyOf(harness, home);
  const records = readRecords(ws);
  const rec = records.homes[key];
  if (!rec) return { exit: 0, home, recorded: false, units: [{ unit: 'record', state: 'ok', detail: `no record for ${home}: this pack never changed it, so there is nothing to put back` }] };
  const prior = rec.prior;
  const units = [];
  // A home that was attached before stays attached; only an attach the pack made is undone.
  const step = (unit, check, detail, apply) => {
    let same;
    try {
      same = check();
    } catch (e) {
      // It stays a failure, so the record is kept for the next try.
      return units.push({ unit, state: 'fail', detail: `${detail}: ${e.message}` });
    }
    if (same) return units.push({ unit, state: 'ok', detail: `${detail}: ${same === true ? 'already as before' : same}` });
    if (mode !== 'apply') return units.push({ unit, state: 'would restore', detail });
    try {
      apply();
      units.push({ unit, state: 'restored', detail });
    } catch (e) {
      units.push({ unit, state: 'fail', detail: `${detail}: ${e.message}` });
    }
  };
  const scriptArgs = ['--ws', ws, ...(argVal(argv, '--core') ? ['--core', argVal(argv, '--core')] : [])];

  const layout = prior.layout ?? {};
  if (harness === 'codex') {
    const attached = isAttached('codex', home);
    step('attach', () => !(attached && !prior.attached), `attach of ${home}`, () => {
      const r = runScript('codex-sync.mjs', [...scriptArgs, '--codex-home', home, '--only', 'attach', '--detach'], env);
      if (!r.ok) throw new Error(r.out.split('\n').pop());
    });
    const configFile = path.join(home, 'config.toml');
    let config;
    let raw;
    step('mcp', () => {
      ({ text: config, raw } = readUserText(configFile));
      return !prior.mcp || mcpTableText(config) === prior.mcp.table;
    }, `[mcp_servers.dodd] in ${configFile}`, () => {
      assertUnchanged(configFile, raw);
      const next = restoreMcpTable(config ?? '', prior.mcp.table, layout.config);
      if (layout.config && !layout.config.existed && !next.trim()) fs.rmSync(configFile, { force: true });
      else writeFileAtomic(configFile, next);
    });
    const hooksFile = path.join(home, 'hooks.json');
    let next;
    let empty;
    step('hooks', () => {
      if (!prior.hooks) return true;
      const hooks = readJson(hooksFile);
      next = restoreHooks(hooks.value, prior.hooks.groups);
      empty = !Object.keys(next.hooks).length && Object.keys(next).length === 1;
      return JSON.stringify(doddGroups(hooks.value)) === JSON.stringify(prior.hooks.groups) && (prior.hooks.fileExisted || !hooks.exists);
    }, `the Dodd handlers in ${hooksFile}`, () => {
      if (empty && !prior.hooks.fileExisted) fs.rmSync(hooksFile, { force: true });
      else writeJson(hooksFile, next, layout.hooks);
    });
  } else if (harness === 'claude-code') {
    // Attach first: its detach rewrites settings.json, which is then put back in its own layout.
    const attached = isAttached('claude-code', home);
    step('attach', () => !(attached && !prior.attached), `attach of ${home}`, () => {
      const r = runScript('claude-sync.mjs', [...scriptArgs, '--claude-config-dir', home, '--claude-json', where.claudeJson, '--detach', '--yes'], env);
      if (!r.ok) throw new Error(r.out.split('\n').pop());
    });
    /** Write a Claude JSON file back in its layout, or remove it when it did not exist and nothing is left. */
    const putBack = (file, value, l) => {
      if (l && !l.existed && !Object.keys(value).length) fs.rmSync(file, { force: true });
      else writeJson(file, value, l);
    };
    let cfg;
    step('mcp', () => {
      if (!prior.mcp) return true;
      cfg = readJson(where.claudeJson).value;
      const has = !!cfg?.mcpServers && Object.hasOwn(cfg.mcpServers, 'dodd');
      return has === prior.mcp.has && (!has || JSON.stringify(cfg.mcpServers.dodd) === JSON.stringify(prior.mcp.value));
    }, `mcpServers.dodd in ${where.claudeJson}`, () => {
      const next = { ...(cfg ?? {}) };
      const servers = { ...(next.mcpServers ?? {}) };
      if (prior.mcp.has) servers.dodd = prior.mcp.value;
      else delete servers.dodd;
      next.mcpServers = servers;
      if (prior.mcp.serversKey === false && !Object.keys(servers).length) delete next.mcpServers;
      putBack(where.claudeJson, next, layout.claudeJson);
    });
    const settingsFile = path.join(home, 'settings.json');
    let was = prior.statusLine;
    step('statusline', () => {
      if (!was) return true;
      // One chosen after the first sync and wrapped by a later one: claude-sync's copy holds it.
      const copy = ifReadable(() => readJson(path.join(home, 'state', 'statusline-backup.json')).value);
      if (copy?.hadStatusLine && copy.savedAt > rec.recordedAt && !isDoddStatusline(copy.statusLine?.command)) was = { has: true, value: copy.statusLine };
      const sl = jsonKey(settingsFile, 'statusLine');
      if (sl.has === was.has && JSON.stringify(sl.value) === JSON.stringify(was.value)) return true;
      // Another one the user chose after the sync stays.
      return sl.has && !isDoddStatusline(sl.value?.command) && 'kept: you chose it later';
    }, `statusLine in ${settingsFile}`, () => {
      const next = { ...(readJson(settingsFile).value ?? {}) };
      if (was.has) next.statusLine = was.value;
      else delete next.statusLine;
      putBack(settingsFile, next, layout.settings);
    });
    const made = CLAUDE_BACKUPS.filter((f) => !prior.backups?.[f] && fs.existsSync(path.join(home, 'state', f)));
    step('backups', () => !made.length, `claude-sync's undo copies in ${path.join(home, 'state')}`, () => {
      for (const f of made) fs.rmSync(path.join(home, 'state', f), { force: true });
      const dir = path.join(home, 'state');
      if (prior.stateDir === false && fs.existsSync(dir) && !fs.readdirSync(dir).length) fs.rmdirSync(dir);
    });
  } else {
    const plugin = path.join(home, 'config', 'plugins', 'dodd');
    const copy = prior.plugin.existed ? path.join(ws, ...prior.plugin.copy.split('/')) : null;
    const same = prior.plugin.existed ? folderDigest(plugin) === folderDigest(copy) : !fs.existsSync(plugin);
    step('plugin', () => same, `the Dodd plugin folder ${plugin}`, () => {
      if (copy && !fs.existsSync(copy)) throw new Error(`the saved copy ${copy} is missing`);
      if (fs.existsSync(plugin)) {
        // Rename aside first, so a half-removed folder is never left where Antigravity reads it.
        const aside = `${plugin}.dodd-removing-${process.pid}`;
        fs.renameSync(plugin, aside);
        fs.rmSync(aside, { recursive: true, force: true });
      }
      if (copy) fs.cpSync(copy, plugin, { recursive: true, verbatimSymlinks: true });
    });
  }
  const failed = units.some((u) => u.state === 'fail');
  if (mode === 'apply' && !failed) {
    withRecordsLock(ws, () => {
      const now = readRecords(ws);
      delete now.homes[key];
      writeRecords(ws, now);
    });
    if (prior.plugin?.copy) fs.rmSync(path.join(ws, ...prior.plugin.copy.split('/')), { recursive: true, force: true });
  }
  const pending = units.some((u) => u.state === 'would restore');
  return { exit: failed ? 1 : mode === 'check' && pending ? 1 : 0, home, recorded: true, units };
}

/** A folder's names and bytes as one hash (links by their target), or null when absent. */
export function folderDigest(dir) {
  if (!dir || !fs.existsSync(dir)) return null;
  const h = createHash('sha256');
  const walk = (p, rel) => {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) h.update(`${rel}\0link\0${fs.readlinkSync(p)}`);
    else if (st.isDirectory()) for (const n of fs.readdirSync(p).sort()) walk(path.join(p, n), `${rel}/${n}`);
    else h.update(`${rel}\0`).update(fs.readFileSync(p));
  };
  walk(dir, '');
  return h.digest('hex');
}
