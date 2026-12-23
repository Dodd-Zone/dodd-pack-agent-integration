// Copied unchanged below this note from the Dodd core, packages/core-lib/src/command-quote.mjs in
// v0.65.0: the pack also runs on core 0.60 to 0.64, which have no such file. Change it in the core
// first, then copy it again. command-quote.selftest.mjs compares the two.

// Quotes one argument of a command line that Dodd writes into another tool's settings and a shell
// runs later: the program must receive exactly the value. An argument for a program Dodd starts
// itself needs none of this: pass an argument list, without a shell.
//
// Windows has two readers. The program splits its command line by the Microsoft C rules (Node and
// most programs do; packages/claude-runner/src/windows-job.ts writes the same form), and before
// that cmd.exe reads it by its own rules, which Git Bash replaces with those of a POSIX shell.
// PowerShell reads its own quotes and writes the program's command line itself.
//
// Not covered: a line break under cmd.exe, which ends the command there; a program that reads its
// command line by other rules (a .cmd or .bat file); and what Windows PowerShell 5.1 hands on
// wrongly however it is quoted: an empty argument, a double quote, a backslash after a space at the end.

/** The value in double quotes, by the Microsoft C rules: only a quote and the backslashes before one are escaped. */
function programArg(text) {
  let out = '"';
  let backslashes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") {
      backslashes++;
      continue;
    }
    out += "\\".repeat(c === '"' ? backslashes * 2 + 1 : backslashes) + c;
    backslashes = 0;
  }
  return `${out}${"\\".repeat(backslashes * 2)}"`;
}

/**
 * The program form as cmd.exe has to be given it. cmd.exe does not know \" and takes every quote
 * as the start or end of quoted text, and it replaces %NAME% inside quotes too. Where one of the
 * two would change the argument, ^ takes the meaning from every special character, and from the one
 * after a %, so that no variable of that name exists.
 */
function cmdArg(text) {
  const arg = programArg(text);
  const quotes = text.split('"').length - 1;
  const readAsWritten = text.indexOf("%") === text.lastIndexOf("%") && (quotes === 0 || (quotes % 2 === 0 && !/[&|<>^()]/.test(text)));
  return readAsWritten ? arg : arg.replace(/[&|<>^()"%]|(?<=%)./g, "^$&");
}

const single = (text) => `'${text.replace(/'/g, "'\\''")}'`;
const double = (text) => `"${text.replace(/[\\"$`]/g, "\\$&")}"`;

/**
 * The program form where Git Bash reads it as the value, as it does an ordinary path or command;
 * else single quotes, closed and opened again inside a run of backslashes: Git Bash takes \\ in
 * the command line it is started with as one backslash, before it reads any quotes.
 */
function gitBashArg(text) {
  const arg = programArg(text);
  const read = arg.slice(1, -1).replace(/\\([\\"$`\n])/g, (_, c) => (c === "\n" ? "" : c));
  return read === text && !/[$`]/.test(text) ? arg : single(text).replace(/\\(?=\\)/g, "\\''");
}

/**
 * In double quotes PowerShell acts on $, on ` and on a double quote, curly ones included. A
 * backslash means nothing to it, so one at the end is not doubled. cmd.exe would read a name with
 * $, ` or two % differently in this form: accepted, since Codex uses it only without PowerShell.
 */
const powerShellArg = (text) => `"${text.replace(/[$`"\u201c-\u201e]/g, "`$&")}"`;

// What a shell does not take literally outside quotes, a few harmless characters included.
const CMD_SPECIAL = /[\s&|<>()^;,"']/;
const SH_SPECIAL = /[\s&|<>()^;,"'$`\\*?[\]{}]|^[~#]|[=:]~/;

/**
 * One quoted argument.
 *   platform  the system that runs the command, as in process.platform
 *   shell     on Windows: "cmd" (cmd.exe), "bash" (Git Bash) or "powershell" (always quoted)
 *   quotes    elsewhere: "single" or "double"; both are exact, and "double" keeps commands
 *             written that way the same
 *   bare      true leaves a value that the shell takes literally without quotes
 */
export function quoteCommandArg(value, { platform = process.platform, shell = "cmd", quotes = "single", bare = false } = {}) {
  const text = String(value);
  const windows = platform === "win32";
  if (windows && shell === "powershell") return powerShellArg(text);
  const cmd = windows && shell !== "bash";
  const quoted = cmd ? cmdArg(text) : windows ? gitBashArg(text) : quotes === "double" ? double(text) : single(text);
  if (!bare || !text || (cmd ? CMD_SPECIAL : SH_SPECIAL).test(text)) return quoted;
  return quoted.startsWith("^") ? quoted : text;
}
