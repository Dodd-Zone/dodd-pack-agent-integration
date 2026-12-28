// Secret shapes the pre-commit check adds to the leak scan's own secret rules (the core's
// leak-rules.mjs GENERIC, `secret: true`): the keys an AI-agent workspace is most likely to hold.
// Each rule is { id, re (global), ok? } like the core's. `ok` lets obvious placeholders through
// (a run of x or 0, "example", "your", "placeholder"), so docs and templates still commit.
//
// The self-test builds every positive at run time, so this repository holds no key-shaped string.

const PLACEHOLDER = /[-_]*(?:x{6,}|0{12,}|\*{4,}|example|your|placeholder|redacted|dummy)[-_]*/i;
/** The match is a placeholder, and not a whole key with such a word right beside it ("<key>-example"). */
const placeholder = (m, re) => PLACEHOLDER.test(m) && !m.split(PLACEHOLDER).some((part) => new RegExp(re.source, re.flags.replace('g', '')).test(part));

export const EXTRA_SECRETS = [
  { id: 'token-anthropic', re: /\bsk-ant-(?:api|admin|oat)\d{2}-[A-Za-z0-9_-]{20,}/g },
  { id: 'token-openai', re: /\bsk-(?:proj|svcacct|admin|None)-[A-Za-z0-9_-]{20,}/g },
  { id: 'token-openai-legacy', re: /\bsk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}\b/g },
  { id: 'token-google', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: 'token-stripe', re: /\b[rs]k_live_[0-9A-Za-z]{20,}\b/g },
  { id: 'token-gitlab', re: /\bglpat-[0-9A-Za-z_-]{20,}\b/g },
  { id: 'token-npm', re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { id: 'token-huggingface', re: /\bhf_[A-Za-z0-9]{30,}\b/g },
  { id: 'token-telegram', re: /\b\d{8,10}:AA[0-9A-Za-z_-]{33}\b/g },
  { id: 'webhook-slack', re: /https:\/\/hooks\.slack\.com\/services\/T[0-9A-Z]{6,}\/B[0-9A-Z]{6,}\/[0-9A-Za-z]{20,}/g },
  { id: 'token-aws-session', re: /\bASIA[0-9A-Z]{16}\b/g },
  { id: 'private-key-pgp', re: /-----BEGIN PGP PRIVATE KEY BLOCK-----/g },
].map((r) => ({ ...r, secret: true, ok: (m) => placeholder(m, r.re) }));

/**
 * Every rule of the pre-commit check: the pack's, then the core's. The core has its own shapes for some of
 * the same keys, and those must let the placeholders through as well. The pack's come first, because
 * the finding of the first rule is the one that is shown.
 */
export const secretRules = (generic) => [
  ...EXTRA_SECRETS,
  ...generic.filter((r) => r.secret).map((r) => ({ ...r, ok: (m, groups) => placeholder(m, r.re) || !!r.ok?.(m, groups) })),
];
