// The flattened workspace AGENTS.md for Codex (docs/codex.md, "AGENTS.md").
//
// Codex has no @imports and reads one AGENTS.md per directory, so codex-sync
// writes one file: a short Codex preamble (the core's Codex.core.md without its
// "Read CLAUDE.core.md" bridge paragraph, since that content is now inline),
// then the workspace's copy of Dodd's rules (.claude/rules/dodd-core.md, which Codex
// does not load by itself) unless CLAUDE.md imports it, then the workspace
// CLAUDE.md with every @import inlined, recursively. Nothing
// else is stripped: a block another tool manages between HTML comment markers
// stays as it is, so that tool keeps editing CLAUDE.md, the source.
//
// The first line is a header with two hashes: one over the sources (so a stale
// copy is detected) and one over the body (so a hand edit is detected). Both are
// computed on LF text, so a CRLF checkout of the same file still matches.
import { splitFrontmatter } from '../core.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CORE_RULES_FILE, GENERATED_PREFIX, instructionReferences } from '../core.mjs';
import { readUserText } from './user-file.mjs';

/** Bumped when the output format changes, so every generated file becomes stale. */
export const GENERATOR_VERSION = 1;
export const HEADER_PREFIX = GENERATED_PREFIX;
/** Codex's default project_doc_max_bytes (32 KiB). */
export const DEFAULT_CAP = 32768;
/** Claude Code follows @imports up to five hops; the flattener does the same. */
export const MAX_DEPTH = 5;
/** The workspace's everywhere add-on, shared with lib/attach.mjs (docs/attach.md). */
export const ADDON_FILE = 'CLAUDE.attach.md';

const lf = (s) => s.replace(/\r\n/g, '\n');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
const rel = (ws, file) => path.relative(ws, file).split(path.sep).join('/') || path.basename(file);
const canonical = (file) => {
  let p = path.resolve(file);
  try {
    p = fs.realpathSync.native(p);
  } catch {
    /* a missing file keeps its path */
  }
  return process.platform === 'win32' ? p.toLowerCase() : p;
};

const stripFrontmatter = (text) => splitFrontmatter(text)?.body.replace(/^\n+/, '') ?? text;

/** Does this text carry the generated header (so it is a leaf, never an entry)? */
export const isGenerated = (text) => lf(text || '').startsWith(HEADER_PREFIX);

/**
 * Inline every @import of `entry`, recursively. Returns { text, sources, issues }:
 * `sources` lists each file read, in order, with its bytes; `issues` lists cycles,
 * missing or unreadable targets and the depth limit. A file imported twice is
 * inlined once; the later import becomes a one-line note.
 */
export function flattenImports(entry, { home = os.homedir(), maxDepth = MAX_DEPTH } = {}) {
  const sources = [];
  const issues = [];
  const done = new Set();
  const visit = (file, stack, from) => {
    const key = canonical(file);
    if (stack.includes(key)) {
      issues.push({ kind: 'cycle', file, ...from, message: `import cycle: ${[...stack.map((k) => path.basename(k)), path.basename(key)].join(' -> ')}` });
      return '';
    }
    if (stack.length > maxDepth) {
      issues.push({ kind: 'limit', file, ...from, message: `imports nest deeper than ${maxDepth} levels` });
      return '';
    }
    if (done.has(key)) return null;
    let text;
    try {
      text = lf(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      issues.push({ kind: e.code === 'ENOENT' ? 'missing' : 'unreadable', file, ...from, message: e.code === 'ENOENT' ? 'does not exist' : `cannot be read (${e.code})` });
      return '';
    }
    done.add(key);
    sources.push({ file: path.resolve(file), bytes: Buffer.byteLength(text), text });
    const body = stack.length ? stripFrontmatter(text) : text;
    const imports = new Map(instructionReferences(body).filter((r) => r.kind === 'import').map((r) => [r.line, r.target]));
    const lines = body.split('\n');
    const out = [];
    lines.forEach((line, i) => {
      const target = imports.get(i + 1);
      if (target === undefined) return out.push(line);
      const abs = path.resolve(path.dirname(file), target.replace(/^~(?=[\\/])/, home));
      const inner = visit(abs, [...stack, key], { from: path.resolve(file), line: i + 1 });
      if (inner === null) out.push(`<!-- ${target}: already included above -->`);
      else out.push(inner.replace(/\n+$/, ''));
    });
    return out.join('\n');
  };
  const text = visit(entry, [], {});
  return { text: text ?? '', sources, issues };
}

/**
 * The Codex preamble: Codex.core.md without the paragraph(s) that bridge to
 * CLAUDE.core.md (a "Read `CLAUDE.core.md`" line), which the flattened file
 * already contains.
 */
export function codexPreamble(text) {
  const paragraphs = lf(text).replace(/\n+$/, '').split(/\n{2,}/);
  return paragraphs.filter((p) => !instructionReferences(p).some((r) => r.kind === 'bridge')).join('\n\n');
}

function header(sourceList, sourcesHash, bodyHash) {
  return `${HEADER_PREFIX} from ${sourceList.join(', ')}; sources sha256:${sourcesHash}; body sha256:${bodyHash}. Do not edit: change the sources and rerun node <core>/ops/scripts/codex-sync.mjs. -->`;
}

function sourcesHashOf(ws, sources) {
  const h = crypto.createHash('sha256').update(`dodd-codex-agents-md v${GENERATOR_VERSION}\0`);
  for (const s of sources) h.update(`${rel(ws, s.file)}\0${s.text}\0`);
  return h.digest('hex').slice(0, 16);
}

/**
 * Build the AGENTS.md text for a workspace. Returns { text, bytes, sources,
 * issues, sourcesHash }. `issues` non-empty means the output must not be written.
 */
export function buildAgentsMd(ws, core, { home = os.homedir(), maxDepth = MAX_DEPTH } = {}) {
  const entry = path.join(ws, 'CLAUDE.md');
  const flat = flattenImports(entry, { home, maxDepth });
  const preambleFile = path.join(core, 'Codex.core.md');
  let preambleText = '';
  const sources = [];
  const issues = [...flat.issues];
  try {
    preambleText = lf(fs.readFileSync(preambleFile, 'utf8'));
    sources.push({ file: preambleFile, bytes: Buffer.byteLength(preambleText), text: preambleText });
  } catch (e) {
    issues.push({ kind: 'missing', file: preambleFile, message: `the Codex preamble ${e.code === 'ENOENT' ? 'does not exist' : `cannot be read (${e.code})`}` });
  }
  const has = (file) => flat.sources.some((s) => canonical(s.file) === canonical(file));
  let rulesText = '';
  const rulesFile = CORE_RULES_FILE && path.join(ws, CORE_RULES_FILE);
  if (rulesFile && fs.existsSync(rulesFile) && !has(rulesFile)) {
    const rules = flattenImports(rulesFile, { home, maxDepth });
    issues.push(...rules.issues);
    sources.push(...rules.sources);
    rulesText = `${rules.text.replace(/\n+$/, '')}\n\n`;
  }
  sources.push(...flat.sources);
  // The workspace's everywhere add-on (docs/attach.md): attach puts it in every session's
  // home instructions; a session in the workspace that reads only this file gets it too.
  // Appended unless CLAUDE.md already imports it.
  let addonText = '';
  const addonFile = path.join(ws, ADDON_FILE);
  if (fs.existsSync(addonFile) && !has(addonFile)) {
    const addon = flattenImports(addonFile, { home, maxDepth });
    issues.push(...addon.issues);
    sources.push(...addon.sources);
    addonText = `\n\n${stripFrontmatter(addon.text).replace(/\n+$/, '')}`;
  }
  const body = `\n${codexPreamble(preambleText)}\n\n${rulesText}${flat.text.replace(/\n+$/, '')}${addonText}\n`;
  const sourcesHash = sourcesHashOf(ws, sources);
  const text = `${header(sources.map((s) => rel(ws, s.file)), sourcesHash, sha(body))}\n${body}`;
  return { text, bytes: Buffer.byteLength(text), sources: sources.map(({ file, bytes }) => ({ file, rel: rel(ws, file), bytes })), issues, sourcesHash };
}

/** Parse the header of an existing AGENTS.md: { sourcesHash, bodyHash, bodyMatches } or null. */
export function readHeader(text) {
  const t = lf(text);
  if (!t.startsWith(HEADER_PREFIX)) return null;
  const nl = t.indexOf('\n');
  const first = nl < 0 ? t : t.slice(0, nl);
  const body = nl < 0 ? '' : t.slice(nl + 1);
  const sourcesHash = /sources sha256:([0-9a-f]+)/.exec(first)?.[1] || null;
  const bodyHash = /body sha256:([0-9a-f]+)/.exec(first)?.[1] || null;
  return { sourcesHash, bodyHash, bodyMatches: !!bodyHash && sha(body) === bodyHash };
}

/**
 * Compare the file on disk with the built text. Returns { state, reason, detail }:
 * state 'ok' or 'drift'; reason one of missing, not-generated, hand-edited, stale,
 * differs, unreadable.
 */
export function compareAgentsMd(file, built) {
  let current;
  try {
    current = readUserText(file).raw;
  } catch (e) {
    // There, but nobody could look at it: no sync writes over it, --force neither.
    return { state: 'drift', reason: 'unreadable', detail: `AGENTS.md can't be read: ${e.message}` };
  }
  if (current === null) return { state: 'drift', reason: 'missing', detail: 'AGENTS.md does not exist' };
  if (lf(current) === built.text) return { state: 'ok', reason: null, detail: 'current', diskBytes: Buffer.byteLength(current) };
  const h = readHeader(current);
  if (!h) return { state: 'drift', reason: 'not-generated', detail: 'AGENTS.md exists but was not generated by codex-sync (no GENERATED header)', diskBytes: Buffer.byteLength(current) };
  if (!h.bodyMatches) return { state: 'drift', reason: 'hand-edited', detail: 'AGENTS.md was edited by hand after it was generated', diskBytes: Buffer.byteLength(current) };
  if (h.sourcesHash !== built.sourcesHash) return { state: 'drift', reason: 'stale', detail: 'stale: CLAUDE.md or a file it imports changed since AGENTS.md was generated', diskBytes: Buffer.byteLength(current) };
  return { state: 'drift', reason: 'differs', detail: 'AGENTS.md differs from what codex-sync generates', diskBytes: Buffer.byteLength(current) };
}

/** "CLAUDE.md 9,721 B, ../dodd-core/CLAUDE.core.md 15,066 B, ..." */
export const perSource = (sources) => sources.map((s) => `${s.rel} ${s.bytes.toLocaleString('en-US')} B`).join(', ');
