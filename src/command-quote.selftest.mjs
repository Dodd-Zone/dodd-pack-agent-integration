// Selftest for command quoting: DODD_CORE_ROOT=<core checkout> node src/command-quote.selftest.mjs
// Taken from the core's packages/core-lib/src/command-quote.selftest.mjs (v0.65.0), without its
// checks of the package export and of the cost. One table of values goes through the shells that
// really run such commands, every value in every place of the command line and every pair of values
// joined into one, and a child node reports what it received. Windows: cmd.exe as Node's shell
// option starts it, PowerShell as Codex starts it, and Git Bash. The POSIX forms run in sh, on
// Windows the one of Git Bash. Without Git Bash, Windows skips those two and says so.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CORE_ROOT } from "./core.mjs";
import { quoteCommandArg } from "./lib/command-quote.mjs";
import { POSIX_SHELL, POWERSHELLS, VALUES, passesPowerShell51, receivedArgs, runAsCodex, runAsScript, runInPosixShell, runInSystemShell, writeArgvStub } from "./lib/command-shells.mjs";

let pass = 0;
let total = 0;
function check(name, cond, detail = "") {
  total++;
  if (cond) pass++;
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${detail && !cond ? `  (${String(typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 600)})` : ""}`);
}

const WIN = process.platform === "win32";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "command-quote-"));
const echo = writeArgvStub(path.join(tmp, "echo.mjs")).replaceAll("\\", "/");
const ROUTES = [
  WIN && { route: "cmd.exe as Node starts it", run: runInSystemShell, forms: [{ platform: "win32" }, { platform: "win32", bare: true }] },
  ...POWERSHELLS.map((file) => ({ route: `${file} as Codex starts it`, run: (line) => runAsCodex(line, {}, file), forms: [{ platform: "win32", shell: "powershell" }], fits: file === "powershell.exe" ? passesPowerShell51 : undefined })),
  WIN && POSIX_SHELL && { route: "Git Bash", run: runInPosixShell, forms: [{ platform: "win32", shell: "bash" }, { platform: "win32", shell: "bash", bare: true }] },
  POSIX_SHELL && { route: "a POSIX shell", run: WIN ? runAsScript : runInPosixShell, forms: [{ platform: "linux" }, { platform: "darwin", quotes: "double" }, { platform: "linux", quotes: "double", bare: true }] },
].filter(Boolean);
if (WIN && !POWERSHELLS.includes("pwsh.exe")) console.log("SKIP PowerShell 7: pwsh.exe was not found");
if (!POSIX_SHELL) console.log("SKIP Git Bash and the POSIX forms: Git Bash was not found");

/** The first command line whose arguments did not arrive as given, or "". */
function firstWrong(run, lines) {
  for (const items of lines) {
    const line = [`node "${echo}"`, ...items.map(([value, form]) => quoteCommandArg(value, form))].join(" ");
    const r = run(line);
    const want = items.map(([value]) => value);
    const got = receivedArgs(r) ?? [];
    if (JSON.stringify(got) === JSON.stringify(want)) continue;
    const i = want.findIndex((v, n) => v !== got[n]);
    return JSON.stringify({ value: want[i], form: items[i]?.[1], got: got[i], stderr: r.stderr.slice(0, 200) });
  }
  return "";
}

try {
  for (const { route, run, forms, fits = () => true } of ROUTES) {
    const values = VALUES.filter(fits);
    // Line n starts with value n, so every value also comes first and last.
    const rotations = values.map((_, n) => forms.flatMap((form) => [...values.slice(n), ...values.slice(0, n)].map((v) => [v, form])));
    let wrong = firstWrong(run, rotations);
    check(`${route}: every value arrives unchanged in every place`, !wrong, wrong);
    const joined = forms.flatMap((form) => VALUES.flatMap((a) => VALUES.map((b) => a + b)).filter(fits).map((v) => [v, form]));
    const lines = [];
    for (let n = 0; n < joined.length; n += 150) lines.push(joined.slice(n, n + 150));
    wrong = firstWrong(run, lines);
    check(`${route}: every two values joined into one arrive unchanged`, !wrong, wrong);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// The exact text, on every system.
const windowsRule = (arg) => '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&") + '"'; // quote() of the core's claude-runner windows-job.ts
const uncaret = (s) => (s.startsWith("^") ? s.replace(/\^([\s\S])/g, "$1") : s);
let seed = 20261222;
const rand = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
const ALPHABET = ["\\", "\\", '"', " ", "a", "&", "%", "^", "$", "é"];
let bad = "";
let plain = 0;
for (let n = 0; n < 60000 && !bad; n++) {
  let text = "";
  for (let k = (rand() * 12) | 0; k >= 0; k--) text += ALPHABET[(rand() * ALPHABET.length) | 0];
  const out = quoteCommandArg(text, { platform: "win32" });
  if (uncaret(out) !== windowsRule(text)) bad = JSON.stringify([text, out]);
  if (out === windowsRule(text)) plain++;
}
check("Windows: 60,000 random strings follow the argument rule of windows-job.ts once cmd.exe has taken the carets away", !bad, bad);
check("Windows: the random strings include both forms", plain > 3000 && plain < 57000, String(plain));

const EXACT = [
  ["win32", {}, "C:\\Program Files\\x", '"C:\\Program Files\\x"'],
  ["win32", {}, "D:\\", '"D:\\\\"'],
  ["win32", {}, 'say "hi"', '"say \\"hi\\""'],
  ["win32", {}, "50% off", '"50% off"'],
  ["win32", {}, "%A%", '^"^%^A^%^"'],
  ["win32", { bare: true }, "C:/x/y.mjs", "C:/x/y.mjs"],
  ["win32", { bare: true }, "", '""'],
  ["win32", { shell: "bash" }, "npx -y tool@1", '"npx -y tool@1"'],
  ["win32", { shell: "bash" }, "a $HOME", "'a $HOME'"],
  ["win32", { shell: "bash" }, "\\\\srv\\x", "'\\''\\srv\\x'"],
  ["win32", { shell: "powershell" }, "C:\\%A% %B%\\it's", '"C:\\%A% %B%\\it\'s"'],
  ["win32", { shell: "powershell" }, "D:\\", '"D:\\"'],
  ["win32", { shell: "powershell", bare: true }, 'a $b `c "d" \u201ce', '"a `$b ``c `"d`" `\u201ce"'],
  ["linux", {}, "it's $HOME", "'it'\\''s $HOME'"],
  ["darwin", { quotes: "double" }, "/Users/a b", '"/Users/a b"'],
  ["linux", { quotes: "double" }, 'a\\b "$HOME" `x`', '"a\\\\b \\"\\$HOME\\" \\`x\\`"'],
  ["linux", { quotes: "double", bare: true }, "/home/u/dodd", "/home/u/dodd"],
  ["linux", { quotes: "double", bare: true }, "/home/$u", '"/home/\\$u"'],
];
for (const [platform, form, value, want] of EXACT) {
  const got = quoteCommandArg(value, { platform, ...form });
  check(`${platform} ${JSON.stringify(form)}: ${value || "(empty)"} is written ${want}`, got === want, got);
}
check("the platform defaults to this one", quoteCommandArg("a $x") === quoteCommandArg("a $x", { platform: process.platform }));

// The copies in src/lib are the core's files below their first note, on every core that has them. One line
// may differ: from 0.67 the core starts programs through a file of its own, which older cores don't have.
for (const name of ["command-quote.mjs", "command-shells.mjs"]) {
  const file = path.join(CORE_ROOT, "packages", "core-lib", "src", name);
  if (!fs.existsSync(file)) {
    console.log(`SKIP ${name} against the core: this core has no such file`);
    continue;
  }
  const lf = (text) => text.replace(/\r\n/g, "\n");
  const copy = lf(fs.readFileSync(fileURLToPath(new URL(`./lib/${name}`, import.meta.url)), "utf8"));
  check(`${name}: the copy equals the core's file`, copy.slice(copy.indexOf("\n\n") + 2) === lf(fs.readFileSync(file, "utf8")).replace('import { spawnSync } from "./child-process.mjs";', 'import { spawnSync } from "node:child_process";'));
}

console.log(`\n${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
