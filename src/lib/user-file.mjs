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
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return { raw: null, text: null, bom: "" };
    throw new UserFileError(`cannot read ${file} (${e.code}): nothing was changed in it. Make it readable, then run this again`);
  }
  const bom = raw.charCodeAt(0) === 0xfeff ? "﻿" : "";
  return { raw, text: raw.slice(bom.length), bom };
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

/** Right before a write: the program that owns the file may have written it since it was read. */
export function assertUnchanged(file, raw) {
  if (readUserText(file).raw !== raw) throw new UserFileError(`${file} changed while this ran, so nothing was written to it. Run this again`);
}
