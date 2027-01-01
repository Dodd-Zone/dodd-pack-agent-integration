#!/usr/bin/env node
// The checks behind Dodd's Git hooks (src/git-checks.mjs installs them).
//
//   git-check.mjs pre-commit --ws <workspace>
//       refuse staged additions that look like a secret: the leak scan's secret rules (token
//       shapes, private-key blocks) and the pack's own (src/secret-rules.mjs: Anthropic, OpenAI,
//       Google, Stripe, GitLab, npm, Hugging Face, Telegram, Slack webhooks, AWS session keys,
//       PGP private keys). Only added lines are read; the finding is masked.
//   git-check.mjs pre-push <remote> <url> --ws <workspace>   (refs on stdin, as Git gives them)
//       refuse an update or delete of a protected branch: the git guard's list (main of the
//       core repository, profiles' protectedBranches, DODD_PROTECTED_BRANCHES). Tags pass.
//
// Exit 1 refuses the commit or push, with the reason on stderr. DODD_GIT_CHECKS=0 skips the
// checks. Fails open: a missing core, an unreadable diff or any other error exits 0 with a note.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { secretRules } from '../src/secret-rules.mjs';

const say = (s) => process.stderr.write(`Dodd Git checks: ${s}\n`);

function argVal(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** Secret-looking additions in a unified diff: [{ file, line, rule, shown }]. One that two rules find is named once. */
export function secretFindings(diff, rules) {
  const out = [];
  let file = null;
  let line = 0;
  // A file's header runs from `diff --git` to its first hunk; only there is `+++ ` the file
  // name. Inside a hunk, `+++ x` is an added line that starts with `++ `, and is read.
  let header = true;
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      header = true;
      continue;
    }
    if (header && raw.startsWith('+++ ')) {
      file = raw.slice(4).replace(/^b\//, '');
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw);
    if (hunk) {
      header = false;
      line = Number(hunk[1]);
      continue;
    }
    if (header || !raw.startsWith('+')) continue;
    const text = raw.slice(1);
    const seen = [];
    for (const rule of rules) {
      for (const m of text.matchAll(new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`))) {
        if (rule.ok?.(m[0], m)) continue;
        const end = m.index + m[0].length;
        if (seen.some((s) => m.index < s.end && s.start < end)) continue;
        seen.push({ start: m.index, end });
        out.push({ file, line, rule: rule.id, shown: `${m[0].slice(0, 6)}…(${m[0].length} chars)` });
      }
    }
    line += 1;
  }
  return out;
}

/** Protected-branch updates among pre-push stdin lines: [{ branch, repo, source }]. */
export function protectedUpdates(stdin, url, list, pushRepos) {
  const repos = pushRepos(url);
  if (!repos.length) repos.push(String(url ?? '').toLowerCase()); // A local folder or another host, listed as it is written.
  const hits = [];
  for (const l of stdin.split('\n')) {
    const [, , remoteRef] = l.trim().split(/\s+/);
    const m = /^refs\/heads\/(.+)$/.exec(remoteRef ?? '');
    if (!m) continue;
    const hit = list.find((p) => repos.includes(p.repo) && p.branch === m[1]);
    if (hit) hits.push({ branch: m[1], repo: hit.repo, source: hit.source });
  }
  return hits;
}

async function main(argv) {
  if (process.env.DODD_GIT_CHECKS === '0') return 0;
  const hook = argv[0];
  const ws = argVal(argv, '--ws');
  let core;
  try {
    core = await import('../src/core.mjs');
  } catch (e) {
    say(`the Dodd core could not be loaded (${e.message.split('\n')[0]}), so the checks did not run.`);
    return 0;
  }
  if (hook === 'pre-commit') {
    // --no-renames: a renamed file is read like a new one, or what was added to it would not be seen.
    const r = spawnSync('git', ['diff', '--cached', '--no-color', '--no-ext-diff', '--no-renames', '-U0', '--diff-filter=AM'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    if (r.status !== 0) {
      say('could not read the staged changes, so the secret check did not run.');
      return 0;
    }
    const found = secretFindings(r.stdout, secretRules(core.GENERIC));
    if (!found.length) return 0;
    for (const f of found.slice(0, 10)) say(`${f.file}:${f.line} looks like a secret (${f.rule}: ${f.shown}).`);
    say('commit refused. Remove the secret from the staged changes; if it is not one, commit with DODD_GIT_CHECKS=0.');
    return 1;
  }
  if (hook === 'pre-push') {
    const positional = argv.slice(1).filter((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--ws');
    const url = positional[1] ?? positional[0];
    let stdin = '';
    for await (const chunk of process.stdin) stdin += chunk;
    const list = core.protectedBranches({ home: ws ? path.resolve(ws) : undefined, env: process.env });
    const hits = protectedUpdates(stdin, url, list, core.pushRepos);
    if (!hits.length) return 0;
    for (const h of hits) say(`${h.branch} of ${h.repo} is protected (${h.source}).`);
    say('push refused. Push a branch and open a pull request instead.');
    return 1;
  }
  return 0;
}

const isMain = !!process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (isMain) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      say(`an error stopped the checks (${String(e?.message ?? e).split('\n')[0]}); letting the operation through.`);
      process.exit(0);
    },
  );
}
