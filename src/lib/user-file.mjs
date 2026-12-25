// Reading a file of the user's harness before writing it (claude-sync, codex-sync, attach).
// Only a file that isn't there counts as empty. One that is there and can't be read or understood
// stops the write, or everything the user had in it would be replaced by Dodd's entry alone.
import fs from "node:fs";

/** A file that was left alone. The message is one line that names the file and what to do. */
export class UserFileError extends Error {
  name = "UserFileError";
}

/**
 * { raw, text, bom }: `raw` as on the disk, `text` without a byte order mark. All text is null when
 * there is no such file. Throws when the file is there and can't be read.
 */
export function readUserText(file) {
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (e) {
    if (e.code === "ENOENT") return { raw: null, text: null, bom: "" };
    throw new UserFileError(`cannot read ${file} (${e.code}): nothing was changed in it. Make it readable, then run this again`);
  }
  // Strictly: replacement characters written back would destroy what the user wrote.
  let raw = null;
  try {
    raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    // named below
  }
  if (raw === null || raw.includes("\0")) throw new UserFileError(`${file} is not UTF-8 text, so nothing was changed in it. Save it as UTF-8, then run this again`);
  const bom = raw.charCodeAt(0) === 0xfeff ? "﻿" : "";
  const text = raw.slice(bom.length);
  if (file.endsWith(".toml")) {
    const line = brokenTomlLine(text);
    // The line number only: an excerpt could show access data.
    if (line) throw new UserFileError(`${file} is not valid TOML (line ${line}), so nothing was changed in it. Repair it or move it aside, then run this again`);
  }
  return { raw, text, bom };
}

/**
 * The line of an unclosed string, table header or bracket, or 0. Not a parser: it finds what would
 * make a table added at the end land inside something of the user's.
 */
function brokenTomlLine(text) {
  let quote = "";
  let depth = 0;
  let opened = 0;
  const lines = text.split("\n");
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    const header = !quote && !depth && line.trimStart().startsWith("[");
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quote) {
        if (c === "\\" && quote[0] === '"') i++;
        else if (line.startsWith(quote, i)) {
          // Up to two more quotes may stand before the closing three.
          if (quote.length === 3) while (line[i + 3] === quote[0]) i++;
          i += quote.length - 1;
          quote = "";
        }
      } else if (c === "#") break;
      else if (c === '"' || c === "'") {
        quote = line.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
        i += quote.length - 1;
        opened = n + 1;
      } else if (c === "[" || c === "{") {
        if (!depth++) opened = n + 1;
      } else if (c === "]" || c === "}") {
        if (--depth < 0) return n + 1;
      }
    }
    if (quote.length === 1 || (header && depth)) return n + 1;
  }
  return quote || depth ? opened : 0;
}

export const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** readUserText plus `value`, the JSON object the file holds (null when there is no file). */
export function readUserJson(file) {
  const read = readUserText(file);
  if (read.text === null) return { ...read, value: null };
  let value;
  try {
    value = JSON.parse(read.text);
  } catch {
    throw new UserFileError(`${file} is not valid JSON, so nothing was changed in it. Repair it or move it aside, then run this again`);
  }
  if (!isObject(value)) throw new UserFileError(`${file} holds no JSON object, so nothing was changed in it. Repair it or move it aside, then run this again`);
  return { ...read, value };
}

/** A report says what is wrong; only a sync can be run again. */
export const forReport = (text) => text.replace(/, then run this again|\. Run this again/g, "");

/** Can other users of this computer read `file`? Only where a file has such rights. */
export function readableByOthers(file, platform = process.platform) {
  if (platform === "win32") return false;
  try {
    return (fs.statSync(file).mode & 0o044) !== 0;
  } catch {
    return false;
  }
}

/** For a report: why a file that is there must not be written, or null (also for no file). */
export function userFileTrouble(file, { json = true } = {}) {
  try {
    (json ? readUserJson : readUserText)(file);
    return null;
  } catch (e) {
    return `can't be read: ${forReport(e.message)}`;
  }
}

/** Right before a write: the program that owns the file may have written it since it was read. */
export function assertUnchanged(file, raw) {
  if (readUserText(file).raw !== raw) throw new UserFileError(`${file} changed while this ran, so nothing was written to it. Run this again`);
}
