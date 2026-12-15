#!/usr/bin/env node
// Run every self-test of the pack against the core in DODD_CORE_ROOT, one after another.
//
//   DODD_CORE_ROOT=<core checkout> node scripts/selftest.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (!process.env.DODD_CORE_ROOT) {
  console.error('Set DODD_CORE_ROOT to a Dodd core checkout (with its dependencies installed).');
  process.exit(2);
}
const src = fileURLToPath(new URL('../src/', import.meta.url));
const env = { ...process.env, DODD_NO_BROWSER: '1' };
// The lessons tool guard and hook switches of the machine running the tests do not apply here.
for (const k of ['DODD_HOME', 'JARVIS_HOME', 'DODD_LESSONS', 'DODD_LESSONS_TOOL']) delete env[k];
let failed = 0;
for (const file of fs.readdirSync(src).filter((f) => f.endsWith('.selftest.mjs')).sort()) {
  console.log(`\n== ${file}`);
  const r = spawnSync(process.execPath, [path.join(src, file)], { stdio: 'inherit', env });
  if (r.status !== 0) failed++;
}
console.log(failed ? `\n${failed} self-test file(s) failed` : '\nall self-tests passed');
process.exit(failed ? 1 : 0);
