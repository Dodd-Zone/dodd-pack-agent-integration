#!/usr/bin/env node
// Self-test for attach (ops/scripts/lib/attach.mjs, docs/attach.md): the managed block,
// the settings and shell-environment merges, skill links, the record, detach, the
// codex-sync attach piece, claude-sync --attach, and writes through a symlinked file.
// Temp folders only: every run passes its own homes and a synthetic workspace; the
// real ~/.claude and ~/.codex are never written.
//
//   node ops/scripts/attach.selftest.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { applyAttach, blockOf, buildBlock, everywhereText, isAttached, planAttach, readAttachState, withBlock, withoutBlock } from './lib/attach.mjs';
import { readTable, resolveWriteTarget, writeFileAtomic } from './lib/codex-toml.mjs';
import { buildAgentsMd } from './lib/codex-agents-md.mjs';
import { runCodexSync } from './codex-sync.mjs';
import { CORE_ROOT, importCore } from './core.mjs';
const { approveCurrentGroups, approveGroup, currentSetPreview, outDir, pendingGroups } = await importCore('packages/activation/src/index.mjs');

const CORE = CORE_ROOT;
let passed = 0;
let failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) passed++;
  else {
    failed++;
    console.log(`FAIL ${name}${detail ? `\n     ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  }
};
const real = ['.claude', '.codex'].map((d) => path.join(os.homedir(), d, d === '.claude' ? 'settings.json' : 'config.toml'));
const realBefore = real.map((f) => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : null));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dodd-attach-'));
const put = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const read = (file) => fs.readFileSync(file, 'utf8');
const MARK = '<!-- shared instructions, appended by another tool -->';
const isLink = (p) => {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};
const changes = (plan) => plan.steps.filter((s) => s.state === 'change');
/** Remove a directory link (symlink or junction) without touching its target. */
const unlinkDir = (p) => {
  try {
    fs.unlinkSync(p);
  } catch {
    fs.rmdirSync(p);
  }
};

// A synthetic workspace and user home.
const ws = path.join(tmp, 'org', 'ws');
const user = path.join(tmp, 'user');
put(path.join(ws, 'content', 'README.md'), '# content\n');
put(path.join(ws, 'CLAUDE.md'), '# Workspace\n\n@../core/CLAUDE.core.md\n\nWorkspace rules.\n');
put(path.join(tmp, 'org', 'core', 'CLAUDE.core.md'), '# Core rules\n');
put(path.join(tmp, 'org', 'core', 'Codex.core.md'), '# Codex preamble\n\nUse what the host has.\n');
put(path.join(ws, 'CLAUDE.attach.md'), '## Everywhere add-on\n\nThe add-on text.\n');
put(path.join(ws, '.claude', 'settings.json'), JSON.stringify({
  env: { TEAMS: '1' },
  enabledPlugins: { 'dodd@dodd': true, 'off@m': false, 'extra@extras': true },
  extraKnownMarketplaces: { dodd: { source: { source: 'directory', path: path.join(tmp, 'org', 'core') } }, extras: { source: { source: 'directory', path: path.join(tmp, 'm') } } },
  permissions: { allow: ['Bash(ls)'] },
}, null, 2));
put(path.join(ws, '.codex', 'config.toml'), '[shell_environment_policy]\ninherit = "core"\n\n[shell_environment_policy.set]\nTEAMS = "1"\n');
for (const s of ['alpha', 'beta']) put(path.join(ws, '.claude', 'skills', s, 'SKILL.md'), `---\nname: ${s}\n---\n`);
for (const s of ['alpha', 'gamma', 'dup']) put(path.join(ws, '.agents', 'skills', s, 'SKILL.md'), `---\nname: ${s}\n---\n`);
put(path.join(ws, '.agents', 'skills', 'nofile', 'README.md'), 'not a skill\n');
put(path.join(user, '.agents', 'skills', 'dup', 'SKILL.md'), '---\nname: dup\n---\n');
// Sync delivers approved copies only (docs/activation.md): approve the current set once, as the owner would.
const approveSet = (w) => approveCurrentGroups(w, { expected: Object.fromEntries(currentSetPreview(w).approve.map((a) => [a.group, a.digest])) });
const approvePending = (w, key) => {
  const r = pendingGroups(w).groups.find((g) => g.group === key && g.state !== 'restore');
  return approveGroup(w, { group: key, expectedCurrentDigest: r.current?.digest ?? null, expectedApprovedDigest: r.approved?.effectiveDigest ?? null });
};
approveSet(ws);

// ---------------------------------------------------------------- the block
{
  const b = buildBlock({ ws, harness: 'claude-code', home: user }).text;
  const core = everywhereText({ ws, harness: 'claude-code' });
  check('the everywhere text names the workspace, the rules split, the MCP tools, logging and lessons',
    core.includes(path.resolve(ws)) && /rules load only/.test(core) && /dodd_brief/.test(core) && /session_log_write/.test(core) && /lessons/.test(core), core);
  check('the everywhere text stays short (under 1,400 bytes)', Buffer.byteLength(core) < 1400, Buffer.byteLength(core));
  const running = await importCore('ops/scripts/lib/attach.mjs');
  check("the everywhere text is the running core's, whose doctor compares it", ['claude-code', 'codex'].every((harness) => everywhereText({ ws, harness }) === running.everywhereText({ ws, harness })), core);
  check('Claude imports the add-on by absolute path', b.includes(`@${path.join(ws, 'CLAUDE.attach.md').split(path.sep).join('/')}`) && !b.includes('The add-on text.'), b);
  const cx = buildBlock({ ws, harness: 'codex', home: user }).text;
  check('Codex inlines the add-on', cx.includes('The add-on text.') && !/^@/m.test(cx), cx);
  check('the block names no core checkout', !b.includes(CORE) && !cx.includes(CORE) && !b.includes(path.join(tmp, 'org', 'core')));

  const own = '# My notes\n\nKeep me.\n';
  const inserted = withBlock(own, b);
  check('insert: block first, the rest kept byte for byte', inserted.startsWith(b) && inserted.endsWith(own) && blockOf(inserted) === b, inserted);
  check('insert into an empty file', withBlock('', b) === `${b}\n`);
  check('insert is idempotent', withBlock(inserted, b) === inserted);
  const b2 = b.replace('# Dodd (every session)', '# Dodd (every session, v2)');
  const updated = withBlock(inserted, b2);
  check('update replaces the block in place, nothing else', updated === inserted.replace(b, b2), updated);
  check('remove restores the original text exactly', withoutBlock(inserted) === own, withoutBlock(inserted));

  const synced = `# Own part\n\n${MARK}\nShared text from another tool.\n`;
  const withMark = withBlock(synced, b);
  check('with a shared-instructions marker, the block sits above it, in the own part', withMark.indexOf(b) === 0 && withMark.indexOf(MARK) > b.length && withMark.split(MARK)[0].includes(b), withMark);
  check('the marker and the text below it are kept', withMark.endsWith(synced));
  const below = `# Own part\n\n${MARK}\n${b}\nShared.\n`;
  const moved = withBlock(below, b);
  check('a block found below the marker is moved above it', moved.startsWith(b) && moved.split(MARK)[1] === '\nShared.\n', moved);
  const crlf = '# Own\r\n\r\nLine two.\r\n';
  const c2 = withBlock(crlf, b);
  check('a CRLF file keeps CRLF, block included, rest byte for byte', c2.endsWith(crlf) && !/[^\r]\n/.test(c2), JSON.stringify(c2.slice(0, 80)));
  check('remove from a CRLF file restores it', withoutBlock(c2) === crlf);
  const open = `${b.split('\n')[0]}\nhalf a block\n\n# Own text after it\n`;
  let threw = false;
  try {
    withoutBlock(open);
  } catch {
    threw = true;
  }
  check('a block with no end marker is refused, never cut to the end of the file', threw);
  const openHome = path.join(tmp, 'open-home');
  put(path.join(openHome, 'CLAUDE.md'), open);
  check('a plan over such a file fails and changes nothing', !!planAttach({ harness: 'claude-code', ws, home: openHome, userHome: user }).fail && read(path.join(openHome, 'CLAUDE.md')) === open);
}

// ---------------------------------------------------------------- Claude: plan, apply, idempotence, detach
const ch = path.join(tmp, 'profiles', 'claude');
{
  put(path.join(ch, 'CLAUDE.md'), `# Own part\n\n${MARK}\nShared.\n`);
  put(path.join(ch, 'settings.json'), JSON.stringify({ model: 'x', env: { KEEP: 'me', DODD_HOME: ws.split(path.sep).join('/') }, enabledPlugins: { 'other@m': true }, hooks: { Stop: [] } }, null, 2));
  // A link the user made by hand to the same approved copy is adopted; one to elsewhere is kept.
  fs.mkdirSync(path.join(ch, 'skills'), { recursive: true });
  fs.symlinkSync(outDir(ws, 'claude', 'alpha'), path.join(ch, 'skills', 'alpha'), 'junction');
  const plan = planAttach({ harness: 'claude-code', ws, home: ch, userHome: user });
  check('a fresh home plans changes', !plan.fail && changes(plan).length >= 3, plan);
  check('not attached before', !plan.attached && !isAttached('claude-code', ch));
  const before = read(path.join(ch, 'CLAUDE.md'));
  applyAttach(plan);
  const s = JSON.parse(read(path.join(ch, 'settings.json')));
  check('settings: managed keys merged', s.env.TEAMS === '1' && s.enabledPlugins['dodd@dodd'] === true && s.enabledPlugins['extra@extras'] === true && s.extraKnownMarketplaces.dodd.source.path === path.join(tmp, 'org', 'core'), s);
  check('settings: unmanaged keys kept', s.model === 'x' && s.env.KEEP === 'me' && s.enabledPlugins['other@m'] === true && Array.isArray(s.hooks.Stop) && s.permissions === undefined, s);
  check('settings: a disabled workspace plugin is not copied', !('off@m' in s.enabledPlugins));
  check('settings: DODD_HOME written another way is not a change', s.env.DODD_HOME === ws.split(path.sep).join('/'), s.env);
  check('instructions: block at the top, marker and own text kept', read(path.join(ch, 'CLAUDE.md')).endsWith(before) && read(path.join(ch, 'CLAUDE.md')).startsWith('<!-- dodd:attach v1'));
  check('skills: beta linked, alpha (same target) adopted', isLink(path.join(ch, 'skills', 'beta')) && fs.existsSync(path.join(ch, 'skills', 'beta', 'SKILL.md')) && isLink(path.join(ch, 'skills', 'alpha')));
  const st = readAttachState(ch);
  check('the record lists what attach manages', st.workspace === path.resolve(ws) && st.skills.alpha && st.skills.beta && st.settings.env.TEAMS === '1' && !JSON.stringify(st).includes(CORE), st);
  check('attached after', isAttached('claude-code', ch));
  const again = planAttach({ harness: 'claude-code', ws, home: ch, userHome: user });
  check('second run: nothing to change (idempotent)', changes(again).length === 0, changes(again));

  // The workspace drops a plugin and a skill: a later run removes what attach had added.
  const wsSettings = JSON.parse(read(path.join(ws, '.claude', 'settings.json')));
  delete wsSettings.enabledPlugins['extra@extras'];
  put(path.join(ws, '.claude', 'settings.json'), JSON.stringify(wsSettings, null, 2));
  fs.renameSync(path.join(ws, '.claude', 'skills', 'beta'), path.join(tmp, 'beta-away'));
  const shrink = planAttach({ harness: 'claude-code', ws, home: ch, userHome: user });
  applyAttach(shrink);
  const s2 = JSON.parse(read(path.join(ch, 'settings.json')));
  check('stale: a plugin the workspace dropped is removed', !('extra@extras' in s2.enabledPlugins) && s2.enabledPlugins['dodd@dodd'] === true, s2.enabledPlugins);
  check('Y4 a skill the workspace dropped keeps its approved copy until the removal is approved', isLink(path.join(ch, 'skills', 'beta')) && fs.existsSync(path.join(ch, 'skills', 'beta', 'SKILL.md')));
  approvePending(ws, 'skill:claude/beta');
  applyAttach(planAttach({ harness: 'claude-code', ws, home: ch, userHome: user }));
  check('stale: after the removal is approved the link is removed', !fs.existsSync(path.join(ch, 'skills', 'beta')) && fs.existsSync(path.join(tmp, 'beta-away', 'SKILL.md')));
  fs.renameSync(path.join(tmp, 'beta-away'), path.join(ws, '.claude', 'skills', 'beta'));
  approvePending(ws, 'skill:claude/beta');

  // A foreign link of the same name is kept.
  unlinkDir(path.join(ch, 'skills', 'alpha'));
  fs.mkdirSync(path.join(tmp, 'elsewhere', 'alpha'), { recursive: true });
  fs.symlinkSync(path.join(tmp, 'elsewhere', 'alpha'), path.join(ch, 'skills', 'alpha'), 'junction');
  const foreign = planAttach({ harness: 'claude-code', ws, home: ch, userHome: user });
  check('a link the user pointed elsewhere is kept, not replaced', foreign.steps.some((s) => s.what === 'skill alpha' && s.state === 'skip'), foreign.steps.map((s) => `${s.what}:${s.state}`));
  applyAttach(foreign);
  check('the foreign link still points elsewhere', fs.realpathSync.native(path.join(ch, 'skills', 'alpha')).toLowerCase() === fs.realpathSync.native(path.join(tmp, 'elsewhere', 'alpha')).toLowerCase());

  // Drift is found by a plan in check mode; a hand edit inside the block is replaced.
  const hand = read(path.join(ch, 'CLAUDE.md')).replace('# Dodd (every session)', '# edited');
  put(path.join(ch, 'CLAUDE.md'), hand);
  const drift = planAttach({ harness: 'claude-code', ws, home: ch, userHome: user });
  check('a hand edit inside the block is drift', changes(drift).some((s) => s.what === 'CLAUDE.md'), drift.steps);
  applyAttach(drift);

  // A managed key the user changed since is kept on detach; the rest goes.
  const s3 = JSON.parse(read(path.join(ch, 'settings.json')));
  s3.env.TEAMS = 'user-choice';
  put(path.join(ch, 'settings.json'), JSON.stringify(s3, null, 2));
  applyAttach(planAttach({ harness: 'claude-code', ws, home: ch, userHome: user }));
  const s3b = JSON.parse(read(path.join(ch, 'settings.json')));
  check('attach sets a managed key back to the workspace value', s3b.env.TEAMS === '1');
  s3b.env.TEAMS = 'user-choice';
  put(path.join(ch, 'settings.json'), JSON.stringify(s3b, null, 2));
  const det = planAttach({ harness: 'claude-code', ws, home: ch, userHome: user, detach: true });
  applyAttach(det);
  const s4 = JSON.parse(read(path.join(ch, 'settings.json')));
  check('detach: the block is gone and the file is as before', read(path.join(ch, 'CLAUDE.md')) === before, read(path.join(ch, 'CLAUDE.md')));
  check('detach: managed keys removed, unmanaged and user-changed kept', !('dodd@dodd' in s4.enabledPlugins) && !s4.extraKnownMarketplaces?.dodd && s4.env.KEEP === 'me' && s4.env.TEAMS === 'user-choice' && s4.enabledPlugins['other@m'] === true && s4.model === 'x', s4);
  check('detach: links attach made are removed, workspace skills untouched', !fs.existsSync(path.join(ch, 'skills', 'beta')) && fs.existsSync(path.join(ws, '.claude', 'skills', 'beta', 'SKILL.md')) && fs.existsSync(path.join(ws, '.claude', 'skills', 'alpha', 'SKILL.md')));
  check('detach: the record is removed', !fs.existsSync(path.join(ch, 'dodd-attach.json')) && !isAttached('claude-code', ch));
  check('detach twice: nothing to do', changes(planAttach({ harness: 'claude-code', ws, home: ch, userHome: user, detach: true })).length === 0);
  check('another workspace is refused while attached elsewhere', (() => {
    applyAttach(planAttach({ harness: 'claude-code', ws, home: ch, userHome: user }));
    const other = path.join(tmp, 'other-ws');
    put(path.join(other, 'content', 'x.md'), 'x');
    return !!planAttach({ harness: 'claude-code', ws: other, home: ch, userHome: user }).fail;
  })());
}

// ---------------------------------------------------------------- delivery from approved copies (Y1-Y5)
{
  const w2 = path.join(tmp, 'ws-activation');
  const home = path.join(tmp, 'profiles', 'claude-activation');
  const skillFile = (n) => path.join(w2, '.claude', 'skills', n, 'SKILL.md');
  put(path.join(w2, 'content', 'x.md'), 'x');
  put(skillFile('alpha'), '---\nname: alpha\n---\nversion one\n');
  // Y5: a home an older core linked to the working folder.
  fs.mkdirSync(path.join(home, 'skills'), { recursive: true });
  fs.symlinkSync(path.dirname(skillFile('alpha')), path.join(home, 'skills', 'alpha'), 'junction');
  put(path.join(home, 'dodd-attach.json'), JSON.stringify({ version: 1, harness: 'claude-code', workspace: path.resolve(w2), skills: { alpha: fs.realpathSync.native(path.dirname(skillFile('alpha'))) } }));
  // Y1: no approval state: the link Dodd made is removed, with one line.
  const paused = planAttach({ harness: 'claude-code', ws: w2, home, userHome: user });
  check('Y1 no state: the link Dodd made is removed, with the paused line', paused.steps.some((s) => s.what === 'skill alpha' && s.state === 'change' && /activation paused/.test(s.detail)) && paused.notes.some((n) => /paused until the user approves the current set/.test(n)), [paused.steps.map((s) => s.detail), paused.notes]);
  applyAttach(paused);
  check('Y1 applied: no skill link, the working folder untouched', !fs.existsSync(path.join(home, 'skills', 'alpha')) && fs.existsSync(skillFile('alpha')));
  // Y5: legacy-link in check mode, re-pointed by apply.
  fs.symlinkSync(path.dirname(skillFile('alpha')), path.join(home, 'skills', 'alpha'), 'junction');
  const rec = readAttachState(home);
  put(path.join(home, 'dodd-attach.json'), JSON.stringify({ ...rec, skills: { alpha: fs.realpathSync.native(path.dirname(skillFile('alpha'))) } }));
  approveSet(w2);
  const legacy = planAttach({ harness: 'claude-code', ws: w2, home, userHome: user });
  check('Y5 a link to the working folder is legacy-link', legacy.steps.some((s) => s.what === 'skill alpha' && s.state === 'change' && /^legacy-link/.test(s.detail)), legacy.steps.map((s) => s.detail));
  applyAttach(legacy);
  const linked = () => fs.realpathSync.native(path.join(home, 'skills', 'alpha')).toLowerCase();
  check('Y5 apply re-points it at the approved copy', linked() === fs.realpathSync.native(outDir(w2, 'claude', 'alpha')).toLowerCase());
  // Y2: an edit of an active skill is not delivered until approved.
  put(skillFile('alpha'), '---\nname: alpha\n---\nversion two, unapproved\n');
  applyAttach(planAttach({ harness: 'claude-code', ws: w2, home, userHome: user }));
  check('Y2 an edited skill: the home still reads the approved revision', read(path.join(home, 'skills', 'alpha', 'SKILL.md')).includes('version one'));
  approvePending(w2, 'skill:claude/alpha');
  check('Y2 after the click the home reads the new revision (same link)', read(path.join(home, 'skills', 'alpha', 'SKILL.md')).includes('version two') && changes(planAttach({ harness: 'claude-code', ws: w2, home, userHome: user })).length === 0);
  // Y3: a new folder is not delivered until approved.
  put(skillFile('beta'), '---\nname: beta\n---\n');
  const fresh = planAttach({ harness: 'claude-code', ws: w2, home, userHome: user });
  check('Y3 a new skill is not linked, and the note says so', !fresh.steps.some((s) => s.what === 'skill beta') && fresh.notes.some((n) => /beta \(new\)/.test(n)), fresh.notes);
  approvePending(w2, 'skill:claude/beta');
  applyAttach(planAttach({ harness: 'claude-code', ws: w2, home, userHome: user }));
  check('Y3 once approved it is linked', isLink(path.join(home, 'skills', 'beta')));
  // Another writer holds the lock while a copy needs a rebuild: the links stay, nothing is removed.
  put(skillFile('alpha'), '---\nname: alpha\n---\nversion three\n');
  approvePending(w2, 'skill:claude/alpha');
  fs.rmSync(outDir(w2, 'claude', 'alpha'), { recursive: true });
  const lock = path.join(w2, '.dodd', 'activation', 'state.json.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: 1, token: 'another-writer' }));
  const busy = planAttach({ harness: 'claude-code', ws: w2, home, userHome: user });
  applyAttach(busy);
  check('busy: existing links are kept and the note says why', isLink(path.join(home, 'skills', 'alpha')) && busy.steps.some((x) => x.what === 'skill alpha' && x.state === 'skip') && busy.notes.some((n) => /could not be checked \(busy\)/.test(n)), [busy.steps.map((x) => `${x.what}:${x.state}`), busy.notes]);
  fs.rmSync(lock);
  applyAttach(planAttach({ harness: 'claude-code', ws: w2, home, userHome: user }));
  check('busy: the next sync rebuilds the copy behind the same link', read(path.join(home, 'skills', 'alpha', 'SKILL.md')).includes('version three'));
  // Y5: detach removes exactly what attach added.
  fs.mkdirSync(path.join(home, 'skills', 'own'), { recursive: true });
  applyAttach(planAttach({ harness: 'claude-code', ws: w2, home, userHome: user, detach: true }));
  check('Y5 detach removes exactly the links attach added', !fs.existsSync(path.join(home, 'skills', 'alpha')) && !fs.existsSync(path.join(home, 'skills', 'beta')) && fs.existsSync(path.join(home, 'skills', 'own')) && fs.existsSync(skillFile('alpha')));
}

// ---------------------------------------------------------------- standard homes and --skill-links
{
  const std = path.join(user, '.claude');
  const p = planAttach({ harness: 'claude-code', ws, home: std, userHome: user });
  check('the standard ~/.claude gets no skill links by default, with a note', !p.steps.some((s) => s.what.startsWith('skill ')) && p.notes.some((n) => /standard Claude Code home/.test(n)), p.notes);
  applyAttach(planAttach({ harness: 'claude-code', ws, home: std, userHome: user, skillLinks: 'on' }));
  check('--skill-links on links them anyway', isLink(path.join(std, 'skills', 'alpha')));
  check('--skill-links on is remembered by a later plain run', changes(planAttach({ harness: 'claude-code', ws, home: std, userHome: user })).length === 0 && readAttachState(std).skillLinks === 'on');
}

// ---------------------------------------------------------------- Codex: env merge, skills, duplicate skip
const xh = path.join(tmp, 'profiles', 'codex');
{
  const cfg = '# top comment\nmodel = "m"\n\n[mcp_servers.alpha]\nurl = "https://example.invalid"\nbearer_token = "not-a-real-token"\n\n[shell_environment_policy.set]\nOTHER = "keep"\n';
  put(path.join(xh, 'config.toml'), cfg);
  put(path.join(xh, 'AGENTS.md'), `# Own\n\n${MARK}\nShared.\n`);
  const plan = planAttach({ harness: 'codex', ws, home: xh, userHome: user });
  const diffText = JSON.stringify(plan.steps.map((s) => s.diff || []));
  check('Codex diffs never show unmanaged config values', !diffText.includes('not-a-real-token') && !diffText.includes('keep'), diffText);
  check('a skill already in ~/.agents/skills is skipped', plan.steps.some((s) => s.what === 'skill dup' && s.state === 'skip'), plan.steps.map((s) => `${s.what}:${s.state}`));
  check('a folder without SKILL.md is not a skill', !plan.steps.some((s) => s.what === 'skill nofile'));
  applyAttach(plan);
  const t = read(path.join(xh, 'config.toml'));
  const env = readTable(t, ['shell_environment_policy', 'set']).values;
  check('env: workspace key added, other keys kept', env.TEAMS === '1' && env.OTHER === 'keep', env);
  check('env: every other line of config.toml kept', t.startsWith('# top comment\nmodel = "m"\n\n[mcp_servers.alpha]\nurl = "https://example.invalid"\nbearer_token = "not-a-real-token"\n'), t);
  check('Codex AGENTS.md: block above the marker, add-on inlined', read(path.join(xh, 'AGENTS.md')).split(MARK)[0].includes('The add-on text.'));
  check('Codex skills linked, duplicate not', isLink(path.join(xh, 'skills', 'alpha')) && isLink(path.join(xh, 'skills', 'gamma')) && !fs.existsSync(path.join(xh, 'skills', 'dup')));
  check('Codex second run is a no-op', changes(planAttach({ harness: 'codex', ws, home: xh, userHome: user })).length === 0);
  const fresh = path.join(tmp, 'profiles', 'codex-fresh');
  applyAttach(planAttach({ harness: 'codex', ws, home: fresh, userHome: user }));
  check('a home without config.toml gets the table', readTable(read(path.join(fresh, 'config.toml')), ['shell_environment_policy', 'set']).values.TEAMS === '1');
  const inline = path.join(tmp, 'profiles', 'codex-inline');
  put(path.join(inline, 'config.toml'), '[shell_environment_policy]\nset = { A = "1" }\n');
  check('an inline set table is refused, not duplicated', !!planAttach({ harness: 'codex', ws, home: inline, userHome: user }).fail);
  applyAttach(planAttach({ harness: 'codex', ws, home: xh, userHome: user, detach: true }));
  const env2 = readTable(read(path.join(xh, 'config.toml')), ['shell_environment_policy', 'set']).values;
  check('Codex detach removes only the managed env key', env2.TEAMS === undefined && env2.OTHER === 'keep', env2);
}

// ---------------------------------------------------------------- symlinked files stay links
{
  const target = path.join(tmp, 'std', 'hooks.json');
  put(target, '{}\n');
  const link = path.join(tmp, 'profile-home', 'hooks.json');
  fs.mkdirSync(path.dirname(link), { recursive: true });
  let linked = true;
  try {
    fs.symlinkSync(target, link, 'file');
  } catch (e) {
    linked = false;
    console.log(`skip symlink checks: cannot create a file symlink here (${e.code})`);
  }
  if (linked) {
    check('resolveWriteTarget follows the link', resolveWriteTarget(link) === path.resolve(target));
    writeFileAtomic(link, '{"a":1}\n');
    check('writeFileAtomic writes the target and keeps the link', isLink(link) && read(target) === '{"a":1}\n');
    // The hooks piece through a symlinked hooks.json (the shape a profile home has).
    const fake = path.join(tmp, 'fake-codex.mjs');
    put(fake, "console.log('codex-cli 0.166.0');\n");
    const home = path.dirname(link);
    const r = runCodexSync({ ws, core: CORE, codexHome: home, mode: 'sync', only: 'hooks', env: { ...process.env, DODD_CODEX_BIN: fake } });
    check('the hooks piece writes through a symlinked hooks.json', r.pieces[0].state === 'changed' && isLink(link) && /codex-hook\.mjs/.test(read(target)), r.pieces);
    // Instructions and settings files that are links stay links too.
    const ihome = path.join(tmp, 'linked-home');
    put(path.join(tmp, 'std2', 'CLAUDE.md'), '# shared\n');
    fs.mkdirSync(ihome, { recursive: true });
    fs.symlinkSync(path.join(tmp, 'std2', 'CLAUDE.md'), path.join(ihome, 'CLAUDE.md'), 'file');
    applyAttach(planAttach({ harness: 'claude-code', ws, home: ihome, userHome: user }));
    check('a symlinked CLAUDE.md stays a link; its target holds the block', isLink(path.join(ihome, 'CLAUDE.md')) && read(path.join(tmp, 'std2', 'CLAUDE.md')).startsWith('<!-- dodd:attach'));
  }
}

// ---------------------------------------------------------------- codex-sync piece and --check
{
  const fake = path.join(tmp, 'fake-codex2.mjs');
  put(fake, "console.log('codex-cli 0.166.0');\n");
  const env = { ...process.env, DODD_CODEX_BIN: fake };
  const home = path.join(tmp, 'cx-piece');
  const run = (mode, extra = {}) => runCodexSync({ ws, core: CORE, codexHome: home, mode, env, home: user, ...extra });
  const pieceOf = (r) => r.pieces.find((p) => p.piece === 'attach');
  check('not attached: a plain --check skips the piece (attach is opt-in)', pieceOf(run('check')).reason === 'not-attached' && pieceOf(run('check')).state === 'skipped');
  check('not attached: --check --only attach asks for it, so it is drift (exit 1)', pieceOf(run('check', { only: 'attach' })).state === 'drift' && run('check', { only: 'attach' }).exit === 1);
  const dry = run('dry-run', { only: 'attach', attach: true });
  check('--dry-run writes nothing', pieceOf(dry).state === 'would change' && !fs.existsSync(path.join(home, 'AGENTS.md')) && !fs.existsSync(path.join(home, 'dodd-attach.json')));
  check('--only attach attaches', pieceOf(run('sync', { only: 'attach' })).state === 'changed' && isAttached('codex', home));
  check('--check after attach: ok, exit 0', pieceOf(run('check', { only: 'attach' })).state === 'ok' && run('check', { only: 'attach' }).exit === 0);
  check('a plain run keeps an attached home current (no flag needed)', pieceOf(run('check')).state === 'ok');
  put(path.join(ws, 'CLAUDE.attach.md'), '## Everywhere add-on\n\nChanged text.\n');
  const d = run('check', { only: 'attach' });
  check('--check: a changed add-on is drift, exit 1', pieceOf(d).state === 'drift' && d.exit === 1, pieceOf(d));
  check('sync brings it current', pieceOf(run('sync', { only: 'attach' })).state === 'changed' && pieceOf(run('check', { only: 'attach' })).state === 'ok');
  check('--detach removes it', pieceOf(run('sync', { only: 'attach', detach: true })).state === 'changed' && !isAttached('codex', home));
}

// ---------------------------------------------------------------- the workspace AGENTS.md includes the add-on
{
  const core = path.join(tmp, 'org', 'core');
  const built = buildAgentsMd(ws, core, { home: user });
  check('agents-md appends the add-on after the workspace CLAUDE.md', built.text.indexOf('Workspace rules.') < built.text.indexOf('Changed text.') && built.sources.some((s) => s.rel === 'CLAUDE.attach.md'), built.sources);
  const wsCopy = path.join(tmp, 'org', 'ws2');
  put(path.join(wsCopy, 'CLAUDE.md'), ['# Workspace', '', '@CLAUDE.attach.md', ''].join('\n'));
  put(path.join(wsCopy, 'CLAUDE.attach.md'), '## Add-on once\n');
  const once = buildAgentsMd(wsCopy, core, { home: user });
  check('an add-on CLAUDE.md already imports is not added twice', once.text.split('## Add-on once').length === 2, once.text);
}

// ---------------------------------------------------------------- claude-sync CLI
{
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'claude-sync.mjs');
  const home = path.join(tmp, 'cli-claude');
  fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env, CLAUDE_CONFIG_DIR: '', DODD_HOME: '' };
  delete env.CLAUDE_CONFIG_DIR;
  const cli = (...args) => spawnSync(process.execPath, [script, '--ws', ws, '--claude-config-dir', home, ...args], { encoding: 'utf8', env });
  const chk0 = cli('--only', 'attach', '--check');
  check('claude-sync --check --only attach: drift before, exit 1', chk0.status === 1 && /drift: attach/.test(chk0.stdout), chk0.stdout + chk0.stderr);
  const dry = cli('--only', 'attach', '--dry-run');
  check('claude-sync --dry-run writes nothing', dry.status === 0 && /dry run: nothing written/.test(dry.stdout) && !fs.existsSync(path.join(home, 'CLAUDE.md')), dry.stdout + dry.stderr);
  const go = cli('--only', 'attach', '--yes');
  check('claude-sync --only attach --yes attaches', go.status === 0 && read(path.join(home, 'CLAUDE.md')).startsWith('<!-- dodd:attach v1'), go.stdout + go.stderr);
  const chk1 = cli('--only', 'attach', '--check', '--json');
  check('claude-sync --check --json: ok after', chk1.status === 0 && JSON.parse(chk1.stdout).state === 'ok', chk1.stdout);
  const det = cli('--detach', '--yes');
  check('claude-sync --detach removes it', det.status === 0 && !isAttached('claude-code', home), det.stdout + det.stderr);
}

// ---------------------------------------------------------------- what the home had under Dodd's keys comes back
{
  const text = (o) => `${JSON.stringify(o, null, 2)}\n`;
  const mine = text({
    env: { TEAMS: 'mine', OWN: 'x' },
    enabledPlugins: { 'extra@extras': true, 'dodd@dodd': false },
    extraKnownMarketplaces: { extras: { source: { source: 'directory', path: path.join(tmp, 'm') } } },
  });
  const homeNow = (home) => read(path.join(home, 'settings.json')) + read(path.join(home, 'CLAUDE.md'));
  const newHome = (name) => {
    const home = path.join(tmp, 'before', name);
    put(path.join(home, 'settings.json'), mine);
    put(path.join(home, 'CLAUDE.md'), '# Mine\n');
    return home;
  };
  const plan = (home, detach = false) => planAttach({ harness: 'claude-code', ws, home, userHome: user, detach });
  const home = newHome('claude');
  applyAttach(plan(home));
  check('attach sets the workspace value over an earlier one', JSON.parse(read(path.join(home, 'settings.json'))).env.TEAMS === '1');
  check('a second attach is a no-op', changes(plan(home)).length === 0, changes(plan(home)).map((s) => s.what));
  applyAttach(plan(home, true));
  check('Claude detach puts the earlier values back', homeNow(home) === `${mine}# Mine\n`, homeNow(home));
  check('Claude detach leaves no record behind', !fs.readdirSync(home).some((f) => f.startsWith('dodd-attach')), fs.readdirSync(home));
  applyAttach(plan(home));
  put(path.join(home, 'settings.json'), read(path.join(home, 'settings.json')).replace('"TEAMS": "1"', '"TEAMS": "later"'));
  applyAttach(plan(home));
  applyAttach(plan(home, true));
  check('a value set between two attaches is the one that comes back', homeNow(home) === `${mine.replace('"mine"', '"later"')}# Mine\n`, homeNow(home));

  // A run that is killed after any of its writes can be taken back, also when attach ran again after it.
  const writes = changes(plan(newHome('count'))).length;
  for (let n = 1; n < writes; n++) {
    for (const again of [false, true]) {
      const cut = newHome(`cut-${n}-${again}`);
      for (const s of changes(plan(cut)).slice(0, n)) s.apply();
      if (again) applyAttach(plan(cut));
      applyAttach(plan(cut, true));
      check(`attach cut off after write ${n}${again ? ', then attached again' : ''}: detach takes it back`, homeNow(cut) === `${mine}# Mine\n`, homeNow(cut));
    }
  }

  // A home attached before, a new workspace value, and a run that stops after any write (a held file, a kill).
  const wsFile = path.join(ws, '.claude', 'settings.json');
  const wsWas = read(wsFile);
  const wsNew = JSON.parse(wsWas);
  wsNew.env.TEAMS = '2';
  for (let n = 0; n <= 5; n++) {
    const held = newHome(`held-${n}`);
    applyAttach(plan(held));
    put(wsFile, text(wsNew));
    for (const s of changes(plan(held)).slice(0, n)) s.apply();
    applyAttach(plan(held));
    applyAttach(plan(held, true));
    put(wsFile, wsWas);
    check(`re-attach stopped after write ${n}: detach still puts the user's value back`, homeNow(held) === `${mine}# Mine\n`, homeNow(held));
  }

  const codex = path.join(tmp, 'before', 'codex');
  const cfg = 'model = "m"\r\n\r\n[shell_environment_policy.set]\r\nTEAMS = """mine\r\ntoo""" # why\r\nZ = "z"\r\n\r\n[x]\r\ny = [\r\n  ["a"]\r\n]\r\n';
  put(path.join(codex, 'config.toml'), cfg);
  applyAttach(planAttach({ harness: 'codex', ws, home: codex, userHome: user }));
  const set = readTable(read(path.join(codex, 'config.toml')), ['shell_environment_policy', 'set']);
  check('attach replaces a value over several lines as a whole', set.values.TEAMS === '1' && set.values.Z === 'z' && !set.unreadable.length, set);
  applyAttach(planAttach({ harness: 'codex', ws, home: codex, userHome: user, detach: true }));
  check('Codex detach puts the earlier lines back, byte for byte', read(path.join(codex, 'config.toml')) === cfg, read(path.join(codex, 'config.toml')));

  const inline = path.join(tmp, 'before', 'codex-inline');
  put(path.join(inline, 'config.toml'), 'shell_environment_policy = { inherit = "all" }\n');
  check('an inline shell_environment_policy is refused: a table beside it is not valid TOML', /inline/.test(planAttach({ harness: 'codex', ws, home: inline, userHome: user }).fail ?? ''));
}

// ---------------------------------------------------------------- a later attach that is cut off, or meets another writer
{
  const w3 = path.join(tmp, 'org', 'ws3');
  // The workspace sets TEAMS to `v` (not at all without one), and NEW too when it is `more`.
  const setWs = (v, more = false) => {
    const env = { K: 'k', ...(v ? { TEAMS: v } : {}), ...(more ? { NEW: 'n' } : {}) };
    put(path.join(w3, '.claude', 'settings.json'), JSON.stringify({ env }));
    put(path.join(w3, '.codex', 'config.toml'), `[shell_environment_policy.set]\n${Object.entries(env).map(([k, x]) => `${k} = "${x}"\n`).join('')}`);
  };
  const files = { 'claude-code': ['settings.json', '{"env":{"TEAMS":"mine"}}'], codex: ['config.toml', '[shell_environment_policy.set]\nTEAMS = "mine"\n'] };
  let nr = 0;
  const attached = (harness, own = 'mine') => {
    const home = path.join(tmp, 'later', String(nr++));
    const file = path.join(home, files[harness][0]);
    put(file, files[harness][1].replace('mine', own));
    setWs('1');
    const p = (more = {}) => planAttach({ harness, ws: w3, home, userHome: user, ...more });
    applyAttach(p());
    return { home, file, p, cut: (n, more) => changes(p(more)).slice(0, n).forEach((s) => s.apply()), back: () => applyAttach(p({ detach: true })) };
  };
  for (const harness of Object.keys(files)) {
    const lost = [];
    // `1`: the user had the very value the workspace sets.
    for (const own of ['mine', '1']) for (const [one, two] of [['2', '3'], ['2', '1'], [null, '2'], ['2', null], [null, null]]) for (let a = 0; a <= 5; a++) for (let b = 1 - (a % 2); b <= 5; b += 2) {
      const h = attached(harness, own);
      setWs(one, true);
      h.cut(a);
      setWs(two);
      h.cut(b);
      if (a % 3) applyAttach(h.p());
      h.back();
      const end = read(h.file);
      if (!end.includes(`"${own}"`) || /NEW|K = |"K"/.test(end) || fs.readdirSync(h.home).some((f) => f.startsWith('dodd-attach'))) lost.push([own, one, two, a, b]);
    }
    check(`${harness}: the workspace changed, dropped and added values, attach cut off once or twice: detach gives back what the user had`, !lost.length, lost);
  }

  const busy = attached('claude-code');
  setWs(null);
  const stale = busy.p();
  put(busy.file, JSON.stringify({ ...JSON.parse(read(busy.file)), model: 'm' }));
  let refused = false;
  try {
    applyAttach(stale);
  } catch {
    refused = true;
  }
  busy.back();
  check('settings.json written by its program between read and write: refused, and nothing is lost', refused && JSON.parse(read(busy.file)).env.TEAMS === 'mine' && JSON.parse(read(busy.file)).model === 'm', read(busy.file));

  // Two runs at once: the second starts after any write of the first, and ends before the first goes on.
  const mixed = [];
  for (const harness of Object.keys(files)) for (const [first, second] of [[false, false], [false, true], [true, false]]) for (let n = 0; n <= 5; n++) {
    const h = attached(harness);
    setWs('2');
    const one = changes(h.p({ detach: first }));
    for (const s of one.splice(0, n)) s.apply();
    setWs('3');
    applyAttach(h.p({ detach: second }));
    try {
      for (const s of one) s.apply();
    } catch {
      // It stops: the other run wrote.
    }
    applyAttach(h.p());
    h.back();
    if (!read(h.file).includes('"mine"') || fs.readdirSync(h.home).some((f) => f.startsWith('dodd-attach'))) mixed.push([harness, first, second, n]);
  }
  check('attach and detach at once, the second between any two writes of the first: nothing is lost', !mixed.length, mixed);

  for (const harness of Object.keys(files)) for (const again of [true, false]) {
    const h = attached(harness);
    fs.rmSync(path.join(h.home, 'dodd-attach.json'));
    if (again) applyAttach(h.p());
    h.back();
    check(`${harness}: a damaged record moved aside, as the message says${again ? ', then attach' : ''}: detach still puts the user's value back`, read(h.file).includes('"mine"') && !/K = |"K"/.test(read(h.file)), read(h.file));
  }

  const dotted = attached('codex');
  put(dotted.file, '[shell_environment_policy]\nset.TEAMS = "1"\n');
  check('detach that cannot find its keys (dotted now) is refused: the note is the only copy of the earlier value', /inline or with dotted/.test(dotted.p({ detach: true }).fail ?? ''));

  const links = path.join(tmp, 'later', 'links');
  const l = (more = {}) => planAttach({ harness: 'claude-code', ws, home: links, userHome: user, ...more });
  applyAttach(l());
  const had = fs.readdirSync(path.join(links, 'skills')).length;
  const off = changes(l({ skillLinks: 'off' }));
  for (const s of off.slice(0, off.findIndex((x) => x.what === 'dodd-attach.json') + 1)) s.apply();
  applyAttach(l());
  check('skill links turned off, cut off after the record: the next attach still removes them', had > 0 && !fs.readdirSync(path.join(links, 'skills')).length, fs.readdirSync(path.join(links, 'skills')));
}

const realAfter = real.map((f) => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : null));
check('the real ~/.claude/settings.json and ~/.codex/config.toml were not touched', realAfter.every((m, i) => m === realBefore[i]));
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`attach selftest: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
