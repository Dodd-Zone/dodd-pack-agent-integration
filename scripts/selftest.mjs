#!/usr/bin/env node
// Run every self-test of the pack against the core in DODD_CORE_ROOT.
//
//   DODD_CORE_ROOT=<core checkout> node scripts/selftest.mjs
import { spawn } from 'node:child_process';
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
// Four files at a time. Each prints when it ends, so the output of two never mixes.
const queue = fs.readdirSync(src).filter((f) => f.endsWith('.selftest.mjs')).sort();
const run = (file) => new Promise((resolve) => {
  const child = spawn(process.execPath, [path.join(src, file)], { stdio: ['ignore', 'pipe', 'pipe'], env });
  const output = [];
  child.stdout.on('data', (chunk) => output.push(chunk));
  child.stderr.on('data', (chunk) => output.push(chunk));
  child.on('close', (code) => {
    process.stdout.write(`\n== ${file}\n${Buffer.concat(output)}`);
    if (code !== 0) failed++;
    resolve();
  });
});
await Promise.all(Array.from({ length: 4 }, async () => {
  while (queue.length) await run(queue.shift());
}));
console.log(failed ? `\n${failed} self-test file(s) failed` : '\nall self-tests passed');
process.exit(failed ? 1 : 0);
