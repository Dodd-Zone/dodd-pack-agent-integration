// Attach a harness home to a Dodd workspace (docs/attach.md).
//
// A session whose folder is not the workspace still gets what Dodd provides:
// a short "everywhere" text in the home's own instructions file, the workspace's
// plugins, marketplaces and environment in the home's settings, and links to the
// workspace's skills. The full workspace rules (its CLAUDE.md / AGENTS.md and
// .claude/rules/) stay in the workspace and load only there.
//
// Shared by claude-sync (--attach) and codex-sync (the attach piece). Everything
// written names only the workspace and stable paths, never the core checkout this
// runs from, so a run from a stage worktree writes what the released core would.
//
// What is managed is recorded in <home>/dodd-attach.json, so a later run removes
// what the workspace no longer has and --detach removes exactly what attach added.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { splitFrontmatter } from '../core.mjs';
import { PAUSED_LINE, approvedSkills, coreAtLeast, coreHas } from '../core.mjs';
import { ADDON_FILE, flattenImports } from './codex-agents-md.mjs';
import { definedInline, deleteTableKey, eolOf, lineDiff, readTable, setTableKey, splitLines, tableRange, tomlString, writeFileAtomic } from './codex-toml.mjs';
import { assertUnchanged, readUserJson, readUserText, UserFileError, forReport } from './user-file.mjs';

/** Bumped when the block's format changes. */
export const ATTACH_VERSION = 1;
/** The workspace-owned add-on: workspace-specific text for every session. */
export { ADDON_FILE };
/** The record of what attach manages in a home. */
export const STATE_FILE = 'dodd-attach.json';
/** What the home had under the keys attach set, so detach puts it back. Not in the record: other versions compare and rewrite that as a whole. */
export const BEFORE_FILE = 'dodd-attach-before.json';
const BEGIN_RE = /^<!-- dodd:attach v\d+[^\n]*-->[ \t]*$/;
const END = '<!-- /dodd:attach -->';
const ENV_TABLE = ['shell_environment_policy', 'set'];

export const HARNESSES = {
  'claude-code': { label: 'Claude Code', instructions: 'CLAUDE.md', skills: ['.claude', 'skills'], tool: 'claude-sync.mjs --attach', standard: '.claude' },
  codex: { label: 'Codex', instructions: 'AGENTS.md', skills: ['.agents', 'skills'], tool: 'codex-sync.mjs --only attach', standard: '.codex' },
};

const lf = (s) => String(s ?? '').replace(/\r\n/g, '\n');
const read = (file) => {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
};
const canon = (p) => {
  let r = path.resolve(p);
  try {
    r = fs.realpathSync.native(r);
  } catch {
    /* missing: keep it */
  }
  r = r.replace(/^\\\\\?\\/, '').replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? r.toLowerCase() : r;
};
export const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && canon(a) === canon(b);
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
// One order for every attach, so a run that stops at any write, or fails, can be taken back: the note, the
// record, then the home, then the note without `run`. Until that last write `run` in the note says what the
// run before had written. So a value in the home is Dodd's when the record or `run` names it, and the note
// then holds what the user had there; any other value is the user's own.
/** What Dodd wrote: the record, or, after a run that was cut off, the value of the run before it where `is` finds it still there. */
const written = (rec, run, is) => {
  const last = isObj(run) ? run : {};
  return { ...last, ...(isObj(rec) ? rec : {}), ...Object.fromEntries(Object.entries(last).filter(([k, v]) => is(k, v))) };
};
/** The note while a run is under way: also what it is about to put back. */
const underWay = (old, own, want) => ({ ...Object.fromEntries(Object.entries(old).filter(([k]) => !(k in want))), ...own });

/** Is `home` the harness's standard home (~/.claude, ~/.codex) rather than a separate profile? */
export function isStandardHome(harness, home, userHome = os.homedir()) {
  return samePath(home, path.join(userHome, HARNESSES[harness].standard));
}

/**
 * The core part of the everywhere text, for `harness`. A few hundred tokens: where
 * the workspace is, that its rules load only there, how to reach Dodd, how to log a
 * session, and that lessons arrive through the hooks.
 */
export function everywhereText({ ws, harness }) {
  const sid = harness === 'codex'
    ? 'Session id: `CODEX_THREAD_ID`, with `harness: "codex"`.'
    : 'Session id: `CLAUDE_CODE_SESSION_ID`; `/dodd:session-summary` does it all.';
  // As the running core words it: its doctor compares this text. Core 0.61.2 moved the session folder.
  const filedUnder = coreAtLeast('0.61.2') ? "mission, else `content/missions/general/sessions/`" : "mission or initiative, else `content/meta/sessions/`";
  const withoutTools = coreHas('ops/scripts/log-write.mjs') ? ' Without the tools: `dodd log write --kind <kind> --file <file> --ws <that folder>`.' : '';
  return [
    '# Dodd (every session)',
    '',
    `Dodd, the owner's workspace for tasks, decisions and session logs, is at \`${path.resolve(ws)}\`. Relative paths in Dodd text (\`content/\`, \`.dodd/\`, \`../dodd-core\`) mean that folder.`,
    '',
    "- Its full rules load only in a session whose folder is the workspace; elsewhere this project's own instructions come first.",
    '- The `dodd` MCP tools work from any folder: `dodd_brief` (today\'s tasks, what needs the owner); `task_list`, `task_get`, `task_create`, `task_update` (read first, pass `if_updated`), `task_comment`, `task_link_session`; `inbox_capture` for a loose note; `decision_ask` for a question that can wait.',
    `- Log meaningful work with \`session_log_write\` (\`kind: "summary"\`, or \`"handoff"\` if unfinished); it files the log under the linked task's ${filedUnder}.${withoutTools} ${sid}`,
    '- Dodd hooks inject short lessons (reference data; their paths are in the workspace): apply them where they fit.',
  ].join('\n');
}

/** The add-on file of a workspace: { file, text } (frontmatter dropped, imports inlined) or null. */
export function readAddon(ws, { home = os.homedir() } = {}) {
  const file = path.join(ws, ADDON_FILE);
  if (!fs.existsSync(file)) return null;
  const flat = flattenImports(file, { home });
  if (flat.issues.length) throw new Error(`${ADDON_FILE}: ${flat.issues[0].file}: ${flat.issues[0].message}`);
  const body = splitFrontmatter(flat.text)?.body ?? flat.text;
  return { file, text: lf(body).replace(/^\n+/, '').replace(/\s+$/, '') };
}

/**
 * The managed block for a home's instructions file. Claude Code imports the add-on
 * (`@<path>`, so an edit to it needs no rerun); Codex has no imports, so it is
 * inlined there, and also for Claude when its path has a space (an @ path cannot).
 */
export function buildBlock({ ws, harness, home = os.homedir() }) {
  const h = HARNESSES[harness];
  const addon = readAddon(ws, { home });
  const parts = [`<!-- dodd:attach v${ATTACH_VERSION}, managed by ${h.tool} (docs/attach.md) -->`, everywhereText({ ws, harness })];
  let addonMode = null;
  if (addon) {
    const importPath = addon.file.split(path.sep).join('/');
    if (harness === 'claude-code' && !/\s/.test(importPath)) {
      parts.push(`@${importPath}`);
      addonMode = 'import';
    } else {
      parts.push(addon.text);
      addonMode = 'inline';
    }
  }
  parts.push(END);
  return { text: parts.join('\n\n').replace(`\n\n${END}`, `\n${END}`), addon: addon ? addon.file : null, addonMode };
}

/** Every managed block in `text`: [{ start, end }] as line indexes (end exclusive). */
function blocksIn(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!BEGIN_RE.test(lines[i].replace(/\r$/, ''))) continue;
    let j = i + 1;
    while (j < lines.length && lines[j].replace(/\r$/, '').trim() !== END) j++;
    // No end marker: the block is not closed, and removing it would take the rest of the file.
    out.push({ start: i, end: Math.min(j + 1, lines.length), open: j >= lines.length });
    i = j;
  }
  return out;
}

/** `text` without any managed block (and the blank lines that followed one). */
export function withoutBlock(text) {
  const src = text ?? '';
  const lines = src.split('\n');
  const blocks = blocksIn(lines);
  if (!blocks.length) return src;
  if (blocks.some((b) => b.open)) throw new Error('a Dodd attach block has no end marker (<!-- /dodd:attach -->); fix it by hand and rerun');
  const keep = [];
  let at = 0;
  for (const b of blocks) {
    keep.push(...lines.slice(at, b.start));
    at = b.end;
    while (at < lines.length - 1 && /^\s*\r?$/.test(lines[at])) at++;
  }
  keep.push(...lines.slice(at));
  return keep.join('\n');
}

/**
 * `text` with the block at the top. Placing it first keeps it in the part of the
 * file the owner writes, above any marker under which another tool appends shared
 * text. The rest of the file is kept byte for byte.
 */
export function withBlock(text, block) {
  const src = text ?? '';
  const eol = src ? eolOf(src) : '\n';
  const rest = withoutBlock(src).replace(/^(\s*\r?\n)+/, '');
  const b = block.replace(/\n/g, eol);
  return rest.length ? `${b}${eol}${eol}${rest}` : `${b}${eol}`;
}

/** The text of the block in `text`, LF, or null. */
export function blockOf(text) {
  const lines = (text ?? '').split('\n');
  const [b] = blocksIn(lines);
  return b ? lines.slice(b.start, b.end).map((l) => l.replace(/\r$/, '')).join('\n') : null;
}

// ---------------------------------------------------------------- settings

/** What the workspace's Claude settings ask for in every session. */
export function desiredClaudeSettings(ws) {
  const file = path.join(ws, '.claude', 'settings.json');
  // Only a missing file counts as empty, or a sync would take its entries out of the user's home.
  const src = readUserJson(file).value ?? {};
  for (const key of ['env', 'enabledPlugins', 'extraKnownMarketplaces']) {
    if (src[key] !== undefined && !isObj(src[key])) throw new UserFileError(`"${key}" in ${file} is no object, so nothing was changed. Repair it, then run this again`);
  }
  const pick = (v, keep = () => true) => Object.fromEntries(Object.entries(isObj(v) ? v : {}).filter(([k, x]) => keep(k, x)));
  return {
    // DODD_HOME lets the plugin's hooks find this workspace from any folder (docs/lessons.md).
    env: { ...pick(src.env, (k, x) => typeof x === 'string'), DODD_HOME: path.resolve(ws) },
    // Only enabled plugins: a plugin the workspace turns off is its own choice, not a user-wide one.
    enabledPlugins: pick(src.enabledPlugins, (k, x) => x === true),
    extraKnownMarketplaces: pick(src.extraKnownMarketplaces, (k, x) => isObj(x)),
  };
}

/** The shell environment the workspace's .codex/config.toml sets. */
export function desiredCodexEnv(ws) {
  const text = readUserText(path.join(ws, '.codex', 'config.toml')).text ?? '';
  const t = readTable(text, ENV_TABLE);
  return Object.fromEntries(Object.entries(t.values).filter(([, v]) => typeof v === 'string'));
}

function planClaudeSettings(home, desired, recorded, detach, before) {
  const file = path.join(home, 'settings.json');
  let was;
  try {
    was = readUserJson(file);
  } catch (e) {
    return { fail: e.message, kind: 'file' };
  }
  const cur = was.value ?? {};
  const next = JSON.parse(JSON.stringify(cur));
  const changes = [];
  const record = {};
  const kept0 = {};
  const during = {};
  const wrote = {};
  for (const group of ['env', 'enabledPlugins', 'extraKnownMarketplaces']) {
    if (cur[group] !== undefined && !isObj(cur[group])) return { fail: `"${group}" in ${file} is no object, so nothing was changed in it. Repair it, then run this again`, kind: 'file' };
    const want = detach ? {} : desired[group];
    const had = written(recorded?.[group], before.run?.settings?.[group], (k, v) => sameJson(cur[group]?.[k], v));
    wrote[group] = had;
    if (!isObj(next[group])) next[group] = {};
    const kept = {};
    const old = isObj(before[group]) ? before[group] : {};
    const own = {};
    for (const [k, v] of Object.entries(want)) {
      // Unchanged since attach wrote it: the note says what was there. Else it is the user's own.
      const from = Object.hasOwn(had, k) && sameJson(next[group][k], had[k]) ? old : next[group];
      if (Object.hasOwn(from, k)) own[k] = from[k];
      // The same folder written another way (slashes, case) is not a change.
      if (group === 'env' && k === 'DODD_HOME' && samePath(next[group][k], v)) {
        kept[k] = next[group][k];
        continue;
      }
      if (!sameJson(next[group][k], v)) changes.push(`${group}.${k}: ${next[group][k] === undefined ? 'add' : 'set'}`);
      next[group][k] = v;
      kept[k] = v;
    }
    for (const [k, v] of Object.entries(had)) {
      if (k in want) continue;
      // Remove only what attach wrote and nobody changed since.
      if (k in next[group] && sameJson(next[group][k], v)) {
        if (Object.hasOwn(old, k)) {
          if (sameJson(old[k], v)) continue;
          next[group][k] = old[k];
          changes.push(`${group}.${k}: put back`);
          continue;
        }
        delete next[group][k];
        changes.push(`${group}.${k}: remove`);
      }
    }
    if (Object.keys(own).length) kept0[group] = own;
    during[group] = underWay(old, own, want);
    if (!Object.keys(next[group]).length && !isObj(cur[group])) delete next[group];
    if (Object.keys(kept).length) record[group] = kept;
  }
  const after = `${JSON.stringify(next, null, 2)}\n`;
  return { file, changes, record, before: kept0, during, wrote, raw: was.raw, write: changes.length ? after : null };
}

function planCodexEnv(home, desired, recorded, detach, before) {
  const file = path.join(home, 'config.toml');
  let was;
  try {
    was = readUserText(file);
  } catch (e) {
    return { fail: e.message, kind: 'file' };
  }
  const text = was.text ?? '';
  const { values: cur, raw } = readTable(text, ENV_TABLE);
  const had = written(recorded?.env, before.run?.settings?.env, (k, v) => cur[k] === v);
  // Also on detach: what attach wrote cannot be found there, and dropping the note would lose the earlier values.
  if (text && Object.keys(detach ? had : desired).length && definedInline(text, ['shell_environment_policy'], 'set') && !tableRange(splitLines(text), ENV_TABLE)) {
    return { fail: `shell_environment_policy, or set in it, is defined inline or with dotted keys in ${file}; write them as [shell_environment_policy] and [shell_environment_policy.set] tables and rerun` };
  }
  const want = detach ? {} : desired;
  let next = text;
  const changes = [];
  const old = isObj(before.env) ? before.env : {};
  const own = {};
  for (const [k, v] of Object.entries(want)) {
    // Unchanged since attach wrote it: the note holds the user's lines. Else the lines are the user's own.
    const from = Object.hasOwn(had, k) && cur[k] === had[k] ? old : raw;
    if (Array.isArray(from[k])) own[k] = from[k];
    if (cur[k] === v) continue;
    changes.push(`[shell_environment_policy.set] ${k} = ${tomlString(v)}${cur[k] === undefined ? '' : ' (was a different value)'}`);
    next = setTableKey(next, ENV_TABLE, k, tomlString(v));
  }
  for (const [k, v] of Object.entries(had)) {
    if (k in want || cur[k] !== v) continue;
    const was0 = Array.isArray(old[k]) ? old[k] : [];
    const back = deleteTableKey(next, ENV_TABLE, k, was0);
    if (back === next) continue;
    changes.push(`[shell_environment_policy.set] ${k}: ${was0.length ? 'put back' : 'remove'}`);
    next = back;
  }
  return { file, changes, record: Object.keys(want).length ? { env: want } : {}, before: Object.keys(own).length ? { env: own } : {}, during: { env: underWay(old, own, want) }, wrote: { env: had }, raw: was.raw, write: changes.length ? was.bom + next : null };
}

// ---------------------------------------------------------------- skills

const realOr = (p) => {
  try {
    return fs.realpathSync.native(p).replace(/^\\\\\?\\/, '');
  } catch {
    return p;
  }
};

/**
 * The skills sync delivers for `harness` (docs/activation.md, "Delivery"): the approved
 * copies under .dodd/activation/out, never the working folders. { status, skills: [{ name,
 * target }], held }. With no approval state (none, corrupt) nothing is delivered.
 */
export function deliveredSkills(ws, harness) {
  const a = approvedSkills(ws, { harness });
  // A folder with no SKILL.md is not a skill a harness lists: it is not linked.
  const skills = a.skills.filter((s) => fs.existsSync(path.join(s.dir, 'SKILL.md')));
  return { status: a.status, skills: skills.map((s) => ({ name: s.name, target: realOr(s.dir) })), held: a.held, problems: a.problems };
}

/** The workspace's skill folders for `harness`: [{ name, target }] (target is the real folder). */
export function workspaceSkills(ws, harness) {
  const dir = path.join(ws, ...HARNESSES[harness].skills);
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names.sort()) {
    if (name.startsWith('.')) continue;
    const p = path.join(dir, name);
    if (!fs.existsSync(path.join(p, 'SKILL.md'))) continue;
    let target = p;
    try {
      target = fs.realpathSync.native(p).replace(/^\\\\\?\\/, '');
    } catch {
      /* keep */
    }
    out.push({ name, target });
  }
  return out;
}

function linkInfo(p) {
  let st;
  try {
    st = fs.lstatSync(p);
  } catch {
    return { exists: false };
  }
  if (!st.isSymbolicLink()) return { exists: true, link: false };
  let to = null;
  try {
    to = fs.realpathSync.native(p);
  } catch {
    to = null;
  }
  return { exists: true, link: true, to };
}

function makeLink(target, at) {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
}

function removeLink(at) {
  try {
    fs.unlinkSync(at);
  } catch {
    fs.rmdirSync(at);
  }
}

const within = (p, dir) => {
  const rel = path.relative(dir, p);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
};

function planSkills({ ws, harness, home, userHome, recorded, run, detach, skillLinks }) {
  const skillsDir = path.join(home, 'skills');
  const steps = [];
  const record = {};
  const had = written(recorded?.skills, run, (name, target) => samePath(linkInfo(path.join(skillsDir, name)).to, target));
  const standard = isStandardHome(harness, home, userHome);
  const enabled = skillLinks === 'on' || (skillLinks !== 'off' && !standard);
  const delivered = detach || !enabled ? null : deliveredSkills(ws, harness);
  const wanted = delivered ? delivered.skills : [];
  const notes = [];
  if (delivered && delivered.status !== 'ok') notes.push(`${PAUSED_LINE}: no skill is linked${Object.keys(had).length ? ' and the links Dodd made are removed' : ''} (approve on the dashboard, /review/activation; node ops/scripts/activation.mjs approve --print gives the link)`);
  // A copy that could not be checked or rebuilt (another writer holds the lock, a file held open, a
  // tampered store folder) keeps its existing link: only a skill that is no longer approved loses it.
  const OUTPUT = new Set(['busy', 'error', 'stale-output', 'tampered-output']);
  const unchecked = delivered?.status === 'ok' && (delivered.problems ?? []).some((p) => p.group === '*');
  const keep = new Set(delivered?.status === 'ok' ? delivered.held.filter((h) => unchecked || OUTPUT.has(h.reason)).map((h) => h.name) : []);
  if (unchecked) notes.push(`the approved copies could not be checked (${delivered.problems.map((p) => p.code).join(', ')}): existing skill links are kept; run sync again`);
  const waiting = (delivered?.held ?? []).filter((h) => !keep.has(h.name));
  if (delivered?.status === 'ok' && waiting.length) notes.push(`not linked until approved: ${waiting.map((h) => `${h.name} (${h.reason})`).join(', ')} (/review/activation)`);
  const workingDir = realOr(path.join(ws, ...HARNESSES[harness].skills));
  if (!detach && !enabled) {
    const n = workspaceSkills(ws, harness).length;
    if (n) notes.push(standard
      ? `skill links skipped: ${home} is the standard ${HARNESSES[harness].label} home, whose skills folder other tools may copy into profile homes and refuse links that leave it. Add --skill-links on to link anyway`
      : 'skill links skipped (--skill-links off)');
  }
  const wantedNames = new Set();
  for (const s of wanted) {
    // Codex lists ~/.agents/skills too: a skill the user already has there would show twice.
    if (harness === 'codex' && fs.existsSync(path.join(userHome, '.agents', 'skills', s.name, 'SKILL.md'))) {
      steps.push({ what: `skill ${s.name}`, state: 'skip', detail: `already in ${path.join(userHome, '.agents', 'skills', s.name)} (Codex would list it twice)` });
      continue;
    }
    wantedNames.add(s.name);
    const at = path.join(skillsDir, s.name);
    const cur = linkInfo(at);
    if (cur.link && cur.to && samePath(cur.to, s.target)) {
      record[s.name] = s.target;
      steps.push({ what: `skill ${s.name}`, state: 'ok', detail: `linked to ${s.target}` });
    } else if (!cur.exists || (cur.link && (had[s.name] && (!cur.to || samePath(cur.to, had[s.name]))))) {
      record[s.name] = s.target;
      const legacy = cur.link && cur.to && within(realOr(cur.to), workingDir);
      steps.push({ what: `skill ${s.name}`, state: 'change', detail: `${legacy ? 'legacy-link: re-point' : 'link'} ${at} -> ${s.target}`, apply: () => {
        if (linkInfo(at).exists) removeLink(at);
        makeLink(s.target, at);
      } });
    } else {
      steps.push({ what: `skill ${s.name}`, state: 'skip', detail: `${at} exists and is not attach's link: kept` });
    }
  }
  for (const [name, target] of Object.entries(had)) {
    if (wantedNames.has(name)) continue;
    const at = path.join(skillsDir, name);
    const cur = linkInfo(at);
    if (keep.has(name) && cur.link) {
      record[name] = target;
      steps.push({ what: `skill ${name}`, state: 'skip', detail: `${at} kept: its approved copy could not be checked now` });
      continue;
    }
    if (cur.link && (!cur.to || samePath(cur.to, target))) {
      steps.push({ what: `skill ${name}`, state: 'change', detail: `remove link ${at} (${detach ? 'detach' : delivered && delivered.status !== 'ok' ? 'activation paused' : 'not approved for delivery'})`, apply: () => removeLink(at) });
    }
  }
  return { steps, record, notes, wrote: had };
}

// ---------------------------------------------------------------- the plan

/** Read <home>/dodd-attach.json: the record of what attach manages, or null. */
export function readAttachState(home) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(home, STATE_FILE), 'utf8'));
    return isObj(j) ? j : null;
  } catch {
    return null;
  }
}

/** Is this home attached (a record or a block in its instructions file)? */
export function isAttached(harness, home) {
  return !!readAttachState(home) || blockOf(read(path.join(home, HARNESSES[harness].instructions))) !== null;
}

/**
 * Plan attaching (or with detach, detaching) `home` to workspace `ws`.
 * Returns { harness, home, ws, attached, steps, notes, fail? }: each step is
 * { what, state: 'ok'|'change'|'skip', detail, diff?, apply? }.
 * opts: { harness, ws, home, userHome, detach, skillLinks: 'auto'|'on'|'off' }.
 */
export function planAttach(opts) {
  const { harness, detach = false } = opts;
  const h = HARNESSES[harness];
  if (!h) throw new Error(`unknown harness ${harness}`);
  const ws = path.resolve(opts.ws);
  const home = path.resolve(opts.home);
  const userHome = opts.userHome || os.homedir();
  const attached = isAttached(harness, home);
  const base = { harness, home, ws, attached, steps: [], notes: [] };
  const beforeFile = path.join(home, BEFORE_FILE);
  // Read before anything is planned from them: a later write by another run is then noticed.
  let found;
  try {
    found = [path.join(home, STATE_FILE), beforeFile].map((f) => [f, readUserText(f).raw]);
  } catch (e) {
    return { ...base, fail: e.message };
  }
  const recorded = readAttachState(home);
  if (recorded?.workspace && !samePath(recorded.workspace, ws) && !detach) {
    return { ...base, fail: `${home} is attached to another workspace (${recorded.workspace}); detach it from there first` };
  }

  // A damaged record is not "nothing to take back": a detach would leave Dodd's entries and remove it.
  let before = {};
  try {
    readUserJson(path.join(home, STATE_FILE));
    // Without a record it is left from an earlier attach and says nothing. But with the block still there
    // only the record is gone (a damaged one is moved aside): the note stays the only copy of the earlier values.
    if (recorded || attached) before = readUserJson(beforeFile).value ?? {};
  } catch (e) {
    return { ...base, fail: e.message };
  }

  // 1. The block in the instructions file.
  const instr = path.join(home, h.instructions);
  let own;
  try {
    own = readUserText(instr);
  } catch (e) {
    return { ...base, fail: e.message, kind: 'file' };
  }
  const current = own.text ?? '';
  let block;
  let nextInstr;
  try {
    block = detach ? null : buildBlock({ ws, harness, home: userHome });
    nextInstr = detach ? withoutBlock(current) : withBlock(current, block.text);
  } catch (e) {
    return { ...base, fail: `${instr}: ${e.message}` };
  }
  if (nextInstr === current) base.steps.push({ what: h.instructions, state: 'ok', detail: detach ? 'no Dodd block' : `Dodd block current in ${instr}` });
  else {
    const was = blockOf(current);
    const detail = detach ? `remove the Dodd block from ${instr}` : `${was === null ? 'add' : was === lf(block.text) ? 'move' : 'update'} the Dodd block at the top of ${instr}${block.addon ? ` (add-on ${block.addonMode === 'import' ? 'imported' : 'inlined'})` : ''}`;
    base.steps.push({
      what: h.instructions,
      state: 'change',
      detail,
      diff: lineDiff(was ?? '', detach ? '' : lf(block.text), { context: 2 }),
      apply: () => { assertUnchanged(instr, own.raw); writeFileAtomic(instr, own.bom + nextInstr); },
    });
  }

  // 2. Settings: the Claude settings.json keys, or Codex's shell environment.
  let settings;
  try {
    // The record is gone: a value the workspace asks for is Dodd's when it stands in the home.
    const asked = !recorded && attached && found[1][1] !== null;
    const mine = !asked ? recorded?.settings : harness === 'claude-code' ? desiredClaudeSettings(ws) : { env: desiredCodexEnv(ws) };
    settings = harness === 'claude-code'
      ? planClaudeSettings(home, detach ? {} : desiredClaudeSettings(ws), mine, detach, before)
      : planCodexEnv(home, detach ? {} : desiredCodexEnv(ws), mine, detach, before);
  } catch (e) {
    return { ...base, fail: e.message, kind: e.name === 'UserFileError' ? 'file' : undefined };
  }
  if (settings.fail) return { ...base, fail: settings.fail, kind: settings.kind };
  const sname = path.basename(settings.file);
  if (!settings.changes.length) base.steps.push({ what: sname, state: 'ok', detail: `managed keys current in ${settings.file}` });
  else base.steps.push({ what: sname, state: 'change', detail: `${settings.changes.length} managed key(s) in ${settings.file}`, diff: settings.changes.map((c) => `~ ${c}`), apply: () => { assertUnchanged(settings.file, settings.raw); writeFileAtomic(settings.file, settings.write); } });

  // 3. Skill links.
  // An explicit --skill-links on|off is remembered, so a later plain run keeps that choice.
  const skillLinks = opts.skillLinks && opts.skillLinks !== 'auto' ? opts.skillLinks : ['on', 'off'].includes(recorded?.skillLinks) ? recorded.skillLinks : 'auto';
  const skills = planSkills({ ws, harness, home, userHome, recorded, run: before.run?.skills, detach, skillLinks });
  base.steps.push(...skills.steps);
  base.notes.push(...skills.notes);

  // 4. Plugins Claude Code has not installed yet: it installs an enabled plugin of a
  // known marketplace at its next start, so this is a note, not a step.
  if (harness === 'claude-code' && !detach) {
    const reg = (() => {
      try {
        return JSON.parse(fs.readFileSync(path.join(home, 'plugins', 'installed_plugins.json'), 'utf8'))?.plugins ?? {};
      } catch {
        return {};
      }
    })();
    const missing = Object.keys(settings.record.enabledPlugins ?? {}).filter((id) => !(reg[id] ?? []).some((e) => e?.scope === 'user'));
    if (missing.length) base.notes.push(`not installed at user scope yet: ${missing.join(', ')}; Claude Code installs an enabled plugin from its marketplace at the next start (or: claude plugin install <plugin> --scope user)`);
  }

  // 5. The record.
  const stateFile = path.join(home, STATE_FILE);
  const record = detach ? null : { version: ATTACH_VERSION, harness, workspace: ws, ...(skillLinks === 'auto' ? {} : { skillLinks }), settings: settings.record, skills: skills.record };
  const prev = read(stateFile);
  const nextState = record ? `${JSON.stringify(record, null, 2)}\n` : null;
  const stateChanged = detach ? prev !== null : lf(prev ?? '') !== nextState;
  const noteText = (note) => (!detach && Object.keys(note).length ? `${JSON.stringify(note, null, 2)}\n` : null);
  const lastText = noteText(settings.before);
  // Also when only the record changes: an entry leaves the note after it left the record.
  const redo = recorded && (before.run || stateChanged || base.steps.some((s) => s.state === 'change' && s.what !== h.instructions));
  const beforeStep = (beforeText) => ({
    what: BEFORE_FILE,
    state: 'change',
    detail: beforeText ? `note in ${beforeFile} what the managed keys were before` : `remove ${beforeFile}`,
    leaves: [beforeFile, beforeText],
    apply: () => (beforeText ? writeFileAtomic(beforeFile, beforeText, { own: true }) : fs.rmSync(beforeFile, { force: true })),
  });
  const firstText = redo ? noteText({ ...settings.during, run: { settings: settings.wrote, skills: skills.wrote } }) : lastText;
  // An attach writes its records first and a detach drops them last: a run killed halfway can be taken back.
  const records = [];
  if (!detach && read(beforeFile) !== firstText) records.push(beforeStep(firstText));
  if (stateChanged) {
    records.push({
      what: STATE_FILE,
      state: 'change',
      detail: detach ? `remove ${stateFile}` : `record what attach manages in ${stateFile}`,
      leaves: [stateFile, nextState],
      apply: () => (detach ? fs.rmSync(stateFile, { force: true }) : writeFileAtomic(stateFile, nextState, { own: true })),
    });
  }
  if (detach && read(beforeFile) !== null) records.push(beforeStep(null));
  if (detach) base.steps.push(...records);
  else {
    base.steps.unshift(...records);
    if (firstText !== lastText) base.steps.push(beforeStep(lastText));
  }
  // Another run, or the program itself, wrote since the plan was made: the records would name the wrong values.
  // Asked before every write, not only the first: another attach or detach may start between two of them.
  const now = new Map([...found, [settings.file, settings.raw]]);
  for (const s of base.steps.filter((x) => x.apply)) {
    const { apply } = s;
    s.apply = () => {
      for (const [f, raw] of now) assertUnchanged(f, raw);
      apply();
      if (s.leaves) now.set(...s.leaves);
      if (s.what === sname) now.delete(settings.file);
    };
  }
  return base;
}

/** Apply a plan's changes in order. Returns the steps applied. */
export function applyAttach(plan) {
  if (plan.fail) throw new Error(plan.fail);
  fs.mkdirSync(plan.home, { recursive: true });
  const done = [];
  for (const s of plan.steps) {
    if (s.state !== 'change' || !s.apply) continue;
    s.apply();
    done.push(s);
  }
  return done;
}

/** Turn an attach plan (lib/attach.mjs) into a piece result for `mode`. Shared by claude-sync and codex-sync. */
export function attachPieceResult(plan, mode, { piece = 'attach', fix } = {}) {
  if (plan.fail) return { piece, state: 'fail', reason: 'refused', detail: mode === 'check' ? forReport(plan.fail) : plan.fail };
  const changes = plan.steps.filter((s) => s.state === 'change');
  const notes = [...plan.steps.filter((s) => s.state === 'skip').map((s) => `${s.what}: ${s.detail}`), ...plan.notes];
  const what = plan.steps.filter((s) => s.state !== 'skip').map((s) => s.what);
  if (!changes.length) {
    return { piece, state: 'ok', reason: null, detail: plan.attached ? `${plan.home} is attached to the workspace (${what.join(', ')} current)` : `${plan.home} is not attached`, notes };
  }
  const reason = plan.attached ? 'differs' : 'missing';
  const detail = changes.map((s) => s.detail).join('; ');
  if (mode === 'check') return { piece, state: 'drift', reason, detail: `${detail}${fix ? ` (${fix})` : ''}`, notes };
  if (mode === 'dry-run') return { piece, state: 'would change', reason, detail, diff: changes.flatMap((s) => [`${s.what}: ${s.detail}`, ...(s.diff || []).map((l) => `  ${l}`)]), notes };
  applyAttach(plan);
  return { piece, state: 'changed', reason, detail, notes };
}

