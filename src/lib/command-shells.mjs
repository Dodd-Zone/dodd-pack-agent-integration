// Copied unchanged below this note from the Dodd core, packages/core-lib/src/command-shells.mjs in
// v0.65.0. Only the self-tests use it.

// For the self-tests of quoted commands: awkward values, and the shells that really run such a
// command, so that a test sees what the program receives. Used by command-quote.selftest.mjs and
// by the self-tests of the sync scripts in ops/scripts.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const WIN = process.platform === "win32";

export const VALUES = [
  "",
  " ",
  "plain",
  "a b",
  'say "hi"',
  '"',
  'a "quoted & joined" b',
  "it's",
  "C:\\dir",
  "C:\\with space\\",
  "D:\\",
  "\\\\server\\share\\\\",
  'back\\"slash',
  'back\\\\"',
  "R&D",
  "a & b | c > d < e",
  "(x) ^ ; , = !",
  "$QUOTE_PROBE",
  "$(echo x) ${QUOTE_PROBE}",
  "`echo x`",
  "100%",
  "%QUOTE_PROBE%",
  "%QUOTE_PROBE:~0,3%%QUOTE_PROBE:E=e%",
  "* ? [a] {a,b}",
  "~/x",
  "x=~/y",
  "#x",
  "é ü",
  "\u201ca\u201d \u201eb",
];

/** Folder names this system allows, each with something a shell could act on. */
export const FOLDER_NAMES = [
  "R&D",
  "a b & c",
  "it's",
  "50% of 100%",
  "%QUOTE_PROBE%",
  "$QUOTE_PROBE",
  "$(echo x) `echo y`",
  "(x) ^ ; , = !",
  "{a,b} [c] #~d",
  "\u201ca\u201d \u201e$(echo x)",
  ...(WIN ? [] : ["%QUOTE_PROBE:~0,3% x", 'say "hi"', 'a "b & c" d', "back\\slash", "* ?"]),
];

/** Those a script can run from: Node loads no module from a path with a backslash in a folder name (ERR_INVALID_MODULE_SPECIFIER). */
export const SCRIPT_FOLDER_NAMES = FOLDER_NAMES.filter((name) => !name.includes("\\"));

/** Paths and names seen on ordinary installs. What the sync scripts write for them must never change. */
export const ORDINARY_PATHS = {
  win32: ["C:\\Users\\u\\dodd", "C:\\work\\First Last\\dodd", "C:\\work\\NAME~1\\dodd", "C:\\work\\José\\dodd", "C:\\work\\R&D (new)\\dodd", "C:\\50% done, it's\\dodd", "D:\\dodd"],
  posix: ["/home/u/dodd", "/srv/First Last/dodd", "/srv/josé/dodd", "/srv/c#/x~1/dodd", "/srv/R&D (new), it's/dodd", "/srv/50%/a=b@c+d:e/dodd"],
};

function findGitBash() {
  const git = spawnSync("git", ["--exec-path"], { encoding: "utf8", windowsHide: true }).stdout?.trim();
  const file = git && path.resolve(git, "..", "..", "..", "bin", "bash.exe");
  return file && fs.existsSync(file) ? file : null;
}
/** The POSIX shell here: on Windows the one of Git Bash, null when it is not installed. */
export const POSIX_SHELL = WIN ? findGitBash() : "/bin/sh";

// Git Bash also rewrites arguments that look like POSIX paths, which is not quoting: turned off.
const ENV = { QUOTE_PROBE: "EXPANDED", MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" };
const start = (file, args, { env, ...rest } = {}) => spawnSync(file, args, { encoding: "utf8", windowsHide: true, ...rest, env: { ...process.env, ...ENV, ...env } });

/** Node's shell option: cmd.exe /d /s /c "<line>", elsewhere sh -c. Antigravity uses the same two shells. */
export const runInSystemShell = (line, options) => start(line, [], { ...options, shell: true });
/** The PowerShells here, in the order Codex looks for one: 7, then the 5.1 every Windows has. */
export const POWERSHELLS = WIN ? ["pwsh.exe", "powershell.exe"].filter((file) => spawnSync("where.exe", [file], { windowsHide: true }).status === 0) : [];
/** What 5.1 hands on as it is. The rest it changes however it is quoted, and no folder is called that. */
export const passesPowerShell51 = (value) => value !== "" && !value.includes('"') && !/\s.*\\$/.test(value);
/** As Codex starts a hook: PowerShell with these lines after the command, elsewhere a POSIX shell (codex-rs/hooks/src/engine/command_runner.rs). */
export const runAsCodex = (line, options, powershell = POWERSHELLS[0]) =>
  WIN ? start(powershell, ["-NoProfile", "-Command", `${line}\nif ($?) { exit 0 }\nif ($LASTEXITCODE) { exit $LASTEXITCODE }\nexit 1`], options) : runInPosixShell(line, options);
/** As Claude Code starts the status line: a POSIX shell, on Windows Git Bash. Node's shell option starts it with -c and the line. */
export const runInPosixShell = (line, options) => start(line, [], { ...options, shell: POSIX_SHELL });
/** A POSIX shell that reads the line as a script, so Git Bash's rule for its own command line plays no part. */
export const runAsScript = (line, options) => start(POSIX_SHELL, [], { ...options, input: line });

/** Write a script that prints the arguments it received, as JSON. */
export function writeArgvStub(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
  return file;
}
/** The arguments a stub printed, or null with the reason on `result`. */
export function receivedArgs(result) {
  try {
    return result.status === 0 ? JSON.parse(result.stdout) : null;
  } catch {
    return null;
  }
}
