// A minimal, line-preserving editor for Codex's config.toml (docs/codex.md).
//
// Codex keeps everything in one config.toml: MCP servers, trusted projects,
// plugins, hook trust. codex-sync must change one table (or one top-level key)
// and leave every other byte as it was, so this never parses and reserialises
// the file. It finds table headers line by line (skipping multi-line strings),
// replaces the line range of one table with a rendered block, and reads the
// simple values a table holds (strings, integers, booleans, string arrays,
// inline tables). Anything it cannot read is undefined, never a guess.
import fs from 'node:fs';
import path from 'node:path';

const BARE = /[A-Za-z0-9_-]/;

/** Split keeping every byte: lines keep their '\r', the file is rejoined with '\n'. */
export function splitLines(text) {
  return text.split('\n');
}

export function eolOf(text) {
  return /\r\n/.test(text) ? '\r\n' : '\n';
}

// In a file with Windows line endings and no final newline, a line added at the end would leave a
// '\r' without its '\n', which is no valid TOML. So every line gets its '\r' for the edit, and the
// last one gives it back.
const linesToEdit = (text) => (text === '' ? [] : splitLines(eolOf(text) === '\r\n' && !/[\r\n]$/.test(text) ? `${text}\r` : text));
const joinEdited = (lines) => lines.join('\n').replace(/\r$/, '');

/**
 * Advance the multi-line string state across one line. Returns the state at the
 * end of the line: null (outside strings), '"""' or "'''". Single-line strings
 * and comments end with the line. `count.depth` follows the open brackets.
 */
function scanLine(line, state, count = null) {
  let i = 0;
  while (i < line.length) {
    if (state) {
      const end = line.indexOf(state, i);
      if (end < 0) return state;
      // A basic multi-line string can escape a quote; skip escaped closers.
      if (state === '"""' && isEscaped(line, end)) {
        i = end + 1;
        continue;
      }
      i = end + 3;
      // Up to two extra quotes may close the string (""""" is legal).
      while (line[i] === state[0] && i < line.length) i++;
      state = null;
      continue;
    }
    const c = line[i];
    if (c === '#') return null;
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      state = line.slice(i, i + 3);
      i += 3;
      continue;
    }
    if (c === '"') {
      i++;
      while (i < line.length && !(line[i] === '"' && !isEscaped(line, i))) i++;
      i++;
      continue;
    }
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      i = end < 0 ? line.length : end + 1;
      continue;
    }
    if (count && (c === '[' || c === '{')) count.depth++;
    if (count && (c === ']' || c === '}')) count.depth--;
    i++;
  }
  return state;
}

/** The last line of the value that starts on line `at`: a list or a string can go on over several. */
function lastLineOf(lines, at, to) {
  const count = { depth: 0 };
  let end = at;
  let state = scanLine(lines[at].replace(/\r$/, ''), null, count);
  while ((state || count.depth > 0) && end + 1 < to) state = scanLine(lines[++end].replace(/\r$/, ''), state, count);
  return end;
}

function isEscaped(line, at) {
  let n = 0;
  for (let j = at - 1; j >= 0 && line[j] === '\\'; j--) n++;
  return n % 2 === 1;
}

/** Parse a dotted key starting at s[i]. Returns { path, end } or null. */
function parseKey(s, i) {
  const out = [];
  const ws = () => {
    while (s[i] === ' ' || s[i] === '\t') i++;
  };
  ws();
  for (;;) {
    if (s[i] === '"') {
      const r = parseBasic(s, i);
      if (!r) return null;
      out.push(r.value);
      i = r.end;
    } else if (s[i] === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) return null;
      out.push(s.slice(i + 1, end));
      i = end + 1;
    } else {
      const start = i;
      while (i < s.length && BARE.test(s[i])) i++;
      if (i === start) return null;
      out.push(s.slice(start, i));
    }
    ws();
    if (s[i] !== '.') return { path: out, end: i };
    i++;
    ws();
  }
}

function parseBasic(s, i) {
  let j = i + 1;
  let value = '';
  while (j < s.length && s[j] !== '"') {
    if (s[j] === '\\') {
      const e = s[j + 1];
      const map = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };
      if (e in map) {
        value += map[e];
        j += 2;
      } else if (e === 'u' || e === 'U') {
        const len = e === 'u' ? 4 : 8;
        const hex = s.slice(j + 2, j + 2 + len);
        if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== len) return null;
        value += String.fromCodePoint(parseInt(hex, 16));
        j += 2 + len;
      } else return null;
    } else value += s[j++];
  }
  if (s[j] !== '"') return null;
  return { value, end: j + 1 };
}

/** Every table header outside multi-line strings and lists: { index, path, array }. */
export function tomlHeaders(lines) {
  const headers = [];
  let state = null;
  const open = { depth: 0 };
  lines.forEach((raw, index) => {
    const line = raw.replace(/\r$/, '');
    if (!state && open.depth <= 0) {
      const m = /^\s*(\[\[?)/.exec(line);
      if (m) {
        const array = m[1] === '[[';
        const key = parseKey(line, m[0].length);
        if (key) {
          let rest = line.slice(key.end);
          const close = array ? ']]' : ']';
          if (rest.startsWith(close) && /^\s*(#.*)?$/.test(rest.slice(close.length))) headers.push({ index, path: key.path, array });
        }
      }
    }
    state = scanLine(line, state, open);
  });
  return headers;
}

const startsWith = (p, prefix) => prefix.every((seg, i) => p[i] === seg);
const samePathArr = (a, b) => a.length === b.length && startsWith(a, b);

/**
 * The line range of table `tablePath` and its sub-tables: { start, end } with
 * `end` exclusive, or null when there is no such header. Trailing blank and
 * comment-only lines before the next header are left outside the range, so a
 * comment above the next table stays with it.
 */
export function tableRange(lines, tablePath) {
  const headers = tomlHeaders(lines);
  const at = headers.findIndex((h) => !h.array && samePathArr(h.path, tablePath));
  if (at < 0) return null;
  const start = headers[at].index;
  let end = lines.length;
  for (const h of headers.slice(at + 1)) {
    if (!startsWith(h.path, tablePath) || h.path.length === tablePath.length) {
      end = h.index;
      break;
    }
  }
  while (end > start + 1 && /^\s*(#.*)?\r?$/.test(lines[end - 1])) end--;
  return { start, end };
}

/** Parse one TOML value at s[i]: { value, end } or null when unsupported. */
function parseValue(s, i) {
  while (s[i] === ' ' || s[i] === '\t') i++;
  const c = s[i];
  if (c === '"' && !s.startsWith('"""', i)) return parseBasic(s, i);
  if (c === "'" && !s.startsWith("'''", i)) {
    const end = s.indexOf("'", i + 1);
    return end < 0 ? null : { value: s.slice(i + 1, end), end: end + 1 };
  }
  if (c === '[') {
    const out = [];
    let j = i + 1;
    for (;;) {
      while (s[j] === ' ' || s[j] === '\t') j++;
      if (s[j] === ']') return { value: out, end: j + 1 };
      const v = parseValue(s, j);
      if (!v) return null;
      out.push(v.value);
      j = v.end;
      while (s[j] === ' ' || s[j] === '\t') j++;
      if (s[j] === ',') j++;
      else if (s[j] !== ']') return null;
    }
  }
  if (c === '{') {
    const out = {};
    let j = i + 1;
    for (;;) {
      while (s[j] === ' ' || s[j] === '\t') j++;
      if (s[j] === '}') return { value: out, end: j + 1 };
      const k = parseKey(s, j);
      if (!k || s[k.end] !== '=') return null;
      const v = parseValue(s, k.end + 1);
      if (!v) return null;
      setPath(out, k.path, v.value);
      j = v.end;
      while (s[j] === ' ' || s[j] === '\t') j++;
      if (s[j] === ',') j++;
      else if (s[j] !== '}') return null;
    }
  }
  const m = /^(true|false|[+-]?\d[\d_]*)/.exec(s.slice(i));
  if (!m) return null;
  const value = m[1] === 'true' ? true : m[1] === 'false' ? false : Number(m[1].replace(/_/g, ''));
  return { value, end: i + m[1].length };
}

function setPath(obj, keys, value) {
  let o = obj;
  for (const k of keys.slice(0, -1)) {
    if (typeof o[k] !== 'object' || o[k] === null || Array.isArray(o[k])) o[k] = {};
    o = o[k];
  }
  o[keys[keys.length - 1]] = value;
}

/**
 * Read the key/value lines of lines[from, to) into an object. `raw` keeps each
 * top-level key's original lines, so keys this tool does not manage can be
 * written back unchanged. Unsupported values are recorded in `unreadable`.
 */
export function readKeyValues(lines, from, to) {
  const values = {};
  const raw = {};
  const unreadable = [];
  for (let i = from; i < to; i++) {
    const line = lines[i].replace(/\r$/, '');
    if (/^\s*(#.*)?$/.test(line)) continue;
    const k = parseKey(line, 0);
    if (!k || line[k.end] !== '=') {
      unreadable.push(line.trim().slice(0, 40));
      continue;
    }
    const v = parseValue(line, k.end + 1);
    const last = lastLineOf(lines, i, to);
    (raw[k.path[0]] ??= []).push(...lines.slice(i, last + 1));
    i = last;
    if (!v || !/^\s*(#.*)?$/.test(line.slice(v.end))) {
      unreadable.push(k.path.join('.'));
      continue;
    }
    setPath(values, k.path, v.value);
  }
  return { values, raw, unreadable };
}

/**
 * Read one table and its sub-tables into a plain object: { found, values, raw,
 * unreadable, range, subs }. Sub-table values are nested under their keys; `subs` holds each
 * sub-table's own lines: [{ key, lines }].
 */
export function readTable(text, tablePath) {
  const lines = splitLines(text);
  const range = tableRange(lines, tablePath);
  if (!range) return { found: false, values: {}, raw: {}, unreadable: [], range: null, subs: [] };
  const headers = tomlHeaders(lines).filter((h) => h.index >= range.start && h.index < range.end);
  const values = {};
  let raw = {};
  const unreadable = [];
  const subs = [];
  headers.forEach((h, n) => {
    const to = n + 1 < headers.length ? headers[n + 1].index : range.end;
    const part = readKeyValues(lines, h.index + 1, to);
    const sub = h.path.slice(tablePath.length);
    if (sub.length) {
      let end = to;
      while (lines[end - 1].trim() === '') end--;
      subs.push({ key: sub[0], lines: lines.slice(h.index, end) });
    }
    if (h.array) {
      unreadable.push(`[[${h.path.join('.')}]]`);
      return;
    }
    if (!sub.length) {
      Object.assign(values, part.values);
      raw = part.raw;
    } else setPath(values, sub, { ...(getPath(values, sub) || {}), ...part.values });
    unreadable.push(...part.unreadable);
  });
  return { found: true, values, raw, unreadable, range, subs };
}

function getPath(obj, keys) {
  return keys.reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
}

/** A TOML basic string. JSON's escaping is a subset TOML accepts. */
export function tomlString(s) {
  return JSON.stringify(String(s));
}

const BARE_KEY = /^[A-Za-z0-9_-]+$/;
export const tomlKey = (k) => (BARE_KEY.test(k) ? k : tomlString(k));

/**
 * Replace (or append) table `tablePath` with `block` (an array of lines without
 * EOL). Everything outside the table's range stays byte-identical. Returns the
 * new text.
 */
export function replaceTable(text, tablePath, block) {
  const eol = eolOf(text);
  const lines = linesToEdit(text);
  const rendered = block.map((l) => l + (eol === '\r\n' ? '\r' : ''));
  const range = lines.length ? tableRange(lines, tablePath) : null;
  if (range) {
    const after = lines.slice(range.end);
    // Keep one blank line between the block and a following header.
    const sep = after.length && after.some((l) => l.trim() !== '') && !/^\s*\r?$/.test(after[0]) ? [eol === '\r\n' ? '\r' : ''] : [];
    return joinEdited([...lines.slice(0, range.start), ...rendered, ...sep, ...after]);
  }
  // Append at the end, after one blank line.
  const body = [...lines];
  if (body.length && body[body.length - 1] === '') body.pop(); // the final newline
  const out = [...body];
  if (out.length && out[out.length - 1].replace(/\r$/, '') !== '') out.push(eol === '\r\n' ? '\r' : '');
  out.push(...rendered, '');
  return out.join('\n');
}

/** The index of the first table header, or lines.length. */
function firstHeader(lines) {
  const h = tomlHeaders(lines)[0];
  return h ? h.index : lines.length;
}

/** Read a top-level key (before the first table header). undefined when absent or unreadable. */
export function readTopLevel(text, key) {
  const lines = splitLines(text);
  const { values } = readKeyValues(lines, 0, firstHeader(lines));
  return values[key];
}

/** Set a top-level key, replacing its line or inserting it before the first table. */
export function setTopLevel(text, key, valueToml) {
  const eol = eolOf(text);
  const cr = eol === '\r\n' ? '\r' : '';
  const lines = linesToEdit(text);
  const h = firstHeader(lines);
  const line = `${tomlKey(key)} = ${valueToml}${cr}`;
  for (let i = 0; i < h; i++) {
    const k = parseKey(lines[i].replace(/\r$/, ''), 0);
    if (k && k.path.length === 1 && k.path[0] === key && lines[i].replace(/\r$/, '')[k.end] === '=') {
      return joinEdited([...lines.slice(0, i), line, ...lines.slice(i + 1)]);
    }
  }
  if (!lines.length) return `${line}\n`;
  // After the last non-blank top-level line, else at the top.
  let at = h;
  while (at > 0 && /^\s*\r?$/.test(lines[at - 1])) at--;
  const insert = at === 0 && h < lines.length ? [line, cr] : [line];
  if (at > 0 && at === h) insert.push(cr); // directly above a header: keep a blank line
  return joinEdited([...lines.slice(0, at), ...insert, ...lines.slice(at)]);
}

/**
 * Is `name` defined in a form replaceTable cannot edit: an inline table or dotted
 * keys in the parent table, a dotted key at the top level, or the parent itself as an inline table?
 */
export function definedInline(text, parentPath, name) {
  const lines = splitLines(text);
  const range = tableRange(lines, parentPath);
  const check = (from, to, prefix) => {
    for (let i = from; i < to; i++) {
      const line = lines[i].replace(/\r$/, '');
      const k = parseKey(line, 0);
      if (!k || line[k.end] !== '=') continue;
      if ([...prefix, name].every((seg, n) => n >= k.path.length || k.path[n] === seg)) return true;
      i = lastLineOf(lines, i, to);
    }
    return false;
  };
  if (range) {
    const sub = tomlHeaders(lines).find((h) => h.index > range.start && h.index < range.end);
    if (check(range.start + 1, sub ? sub.index : range.end, [])) return true;
  }
  return check(0, firstHeader(lines), parentPath);
}

/** The line range of the keys of table `tablePath` itself (before any sub-table): { start, end } or null. */
function ownKeysRange(lines, tablePath) {
  const range = tableRange(lines, tablePath);
  if (!range) return null;
  const sub = tomlHeaders(lines).find((h) => h.index > range.start && h.index < range.end);
  return { header: range.start, start: range.start + 1, end: sub ? sub.index : range.end };
}

const keyLineIndex = (lines, from, to, key) => {
  for (let i = from; i < to; i++) {
    const line = lines[i].replace(/\r$/, '');
    const k = parseKey(line, 0);
    if (!k || line[k.end] !== '=') continue;
    if (k.path.length === 1 && k.path[0] === key) return i;
    i = lastLineOf(lines, i, to);
  }
  return -1;
};

/**
 * Set `key = valueToml` in table `tablePath`, replacing its line or adding it after
 * the table's last key; a missing table is appended. Every other line is kept.
 */
export function setTableKey(text, tablePath, key, valueToml) {
  const cr = eolOf(text) === '\r\n' ? '\r' : '';
  const lines = linesToEdit(text);
  const own = lines.length ? ownKeysRange(lines, tablePath) : null;
  if (!own) return replaceTable(text, tablePath, [`[${tablePath.map(tomlKey).join('.')}]`, `${tomlKey(key)} = ${valueToml}`]);
  const line = `${tomlKey(key)} = ${valueToml}${cr}`;
  const at = keyLineIndex(lines, own.start, own.end, key);
  if (at >= 0) return joinEdited([...lines.slice(0, at), line, ...lines.slice(lastLineOf(lines, at, own.end) + 1)]);
  let end = own.end;
  while (end > own.start && /^\s*(#.*)?\r?$/.test(lines[end - 1])) end--;
  return joinEdited([...lines.slice(0, end), line, ...lines.slice(end)]);
}

/** Remove `key` from table `tablePath` (the header stays), or put `instead` (its earlier lines) there. Unchanged text when it is not there. */
export function deleteTableKey(text, tablePath, key, instead = []) {
  const lines = linesToEdit(text);
  const own = lines.length ? ownKeysRange(lines, tablePath) : null;
  if (!own) return text;
  const at = keyLineIndex(lines, own.start, own.end, key);
  return at < 0 ? text : joinEdited([...lines.slice(0, at), ...instead, ...lines.slice(lastLineOf(lines, at, own.end) + 1)]);
}

/**
 * The file a write to `file` must change: `file` itself, or, when it is a symbolic
 * link, the file it points to (followed through every link). Writing the target
 * keeps the link: an atomic rename over the link itself would replace it with a
 * regular file and cut it off from what it shares.
 */
export function resolveWriteTarget(file) {
  let target = path.resolve(file);
  for (let hop = 0; hop < 32; hop++) {
    let st;
    try {
      st = fs.lstatSync(target);
    } catch {
      return target;
    }
    if (!st.isSymbolicLink()) return target;
    const link = fs.readlinkSync(target).replace(/^\\\\\?\\/, '');
    target = path.resolve(path.dirname(target), link);
  }
  throw new Error(`${file}: too many symbolic links`);
}

/**
 * Write a file atomically (temp file, then rename), retrying a busy rename on Windows.
 * A symbolic link is followed and its target written, so the link stays a link.
 */
export function writeFileAtomic(linkOrFile, data, { shared = false, own = false } = {}) {
  const file = resolveWriteTarget(linkOrFile);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  // A rewritten file keeps its rights. A new one is the user's alone, unless it is `shared`.
  // A file of Dodd's `own` (a backup, a record) is always the user's alone.
  let mode = null;
  try {
    mode = own ? 0o600 : fs.statSync(file).mode & 0o777;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  try {
    fs.writeFileSync(tmp, data, { flag: 'wx', flush: true, ...(mode !== null || !shared ? { mode: 0o600 } : {}) });
    // Some mounted folders refuse chmod: it is called only when the rights differ.
    if (mode !== null && (fs.statSync(tmp).mode & 0o777) !== mode) fs.chmodSync(tmp, mode);
  } catch (e) {
    // A half-written copy can hold access data: it does not stay.
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          /* leave it */
        }
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1));
    }
  }
}

/** A small line diff for --dry-run: lines prefixed "- " / "+ " / "  ". */
export function lineDiff(before, after, { context = 2, max = 60 } = {}) {
  const a = before === '' ? [] : before.replace(/\r/g, '').split('\n');
  const b = after === '' ? [] : after.replace(/\r/g, '').split('\n');
  const n = a.length;
  const m = b.length;
  if (n * m > 4_000_000) return [`  (${n} -> ${m} lines; too large to diff here)`];
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) ops.push(['  ', a[i++], j++]);
    else if (j < m && (i === n || dp[i][j + 1] >= dp[i + 1][j])) ops.push(['+ ', b[j++]]);
    else ops.push(['- ', a[i++]]);
  }
  const keep = ops.map((op, k) => op[0] !== '  ' || ops.slice(Math.max(0, k - context), k + context + 1).some((o) => o[0] !== '  '));
  const out = [];
  let skipped = false;
  ops.forEach((op, k) => {
    if (keep[k]) {
      out.push(`${op[0]}${op[1]}`);
      skipped = false;
    } else if (!skipped) {
      out.push('  ...');
      skipped = true;
    }
  });
  if (out.length > max) return [...out.slice(0, max), `  ... (${out.length - max} more diff lines)`];
  return out;
}
