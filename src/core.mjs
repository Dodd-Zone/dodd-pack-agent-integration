// The Dodd core modules this pack uses, loaded from the running core. The pack host sets
// DODD_CORE_ROOT when it runs `agent-sync` (dodd sync, the sync scripts, doctor), and the
// pack's tests set it to a core checkout. The copied sync code imports these names from
// here instead of from core-relative paths (each import was rewritten to name this file);
// dodd.pack.yaml `x-core-internals` names the same files.
//
// The core version range in dodd.pack.yaml is narrow because these are core internals,
// not a published API.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function coreRoot(env = process.env) {
  const raw = env.DODD_CORE_ROOT;
  if (!raw || !raw.trim()) {
    throw new Error('agent-integration: DODD_CORE_ROOT is not set. Run it through `dodd sync <host>`, or set it to a Dodd core folder.');
  }
  return path.resolve(raw.trim());
}

export const CORE_ROOT = coreRoot();

/** Import a core module by its path inside the core (forward slashes). */
export const importCore = (rel) => import(pathToFileURL(path.join(CORE_ROOT, ...rel.split('/'))).href);

export const { compareVersions } = await importCore('ops/scripts/lib/changelog.mjs');

/** Is the core in `root` at `version` or newer? One whose version cannot be read counts as new. */
export function coreAtLeast(version, root = CORE_ROOT) {
  try {
    return compareVersions(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version, version) >= 0;
  } catch {
    return true;
  }
}

const capabilities = await importCore('ops/parity/capabilities.mjs');
export const { catalogAllows, catalogForCore } = capabilities;
/** Where the core keeps the skills for developing Dodd; null on a core that has them among its other skills. */
export const MAINTAINER_SKILLS = capabilities.MAINTAINER_SKILLS ?? null;
/** Does the running core have this file? What it can do is read from that, not from its version number. */
export const coreHas = (rel) => fs.existsSync(path.join(CORE_ROOT, ...rel.split('/')));
/** The workspace's copy of Dodd's rules, from core 0.67; null on a core that writes none. */
export const CORE_RULES_FILE = coreHas('packages/core-lib/src/core-rules.mjs')
  ? (await importCore('packages/core-lib/src/core-rules.mjs')).CORE_RULES_FILE
  : null;
export const { isStagingWorkspace } = await importCore('ops/scripts/lib/staging.mjs');
export const { installPath, samePath } = await importCore('ops/scripts/lib/versions.mjs');
export const { DEFAULT_MCP_PORT, isLocalDoddMcpUrl, mcpEndpointUrl } = await importCore('ops/scripts/lib/mcp-config.mjs');
// Skill delivery: only the approved copies, through the activation store (docs/activation.md in the
// core). The pack only reads what is approved: approving stays the owner's click in the core, so no
// approval function is exported here (agent-sync.selftest checks that no runtime module uses one).
export const { PAUSED_LINE, approvedSkills } = await importCore('packages/activation/src/index.mjs');
export const { GENERATED_PREFIX, instructionReferences, inspectInstructionImports } = await importCore('ops/scripts/lib/instruction-imports.mjs');
export const { GENERIC } = await importCore('ops/scripts/lib/leak-rules.mjs');
export const { formatShortStatus, recordRateLimits } = await importCore('ops/scripts/statusline.mjs');
export const { isMainModule } = await importCore('packages/core-lib/src/is-main.mjs');
export const { splitFrontmatter } = await importCore('packages/core-lib/src/frontmatter.mjs');
export const { fallbackHeldRoots } = await importCore('packages/core-lib/src/pack-gate-fallback.mjs');
const gitGuard = await importCore('plugins/dodd/hooks/git-guard-lib.mjs');
export const { protectedBranches } = gitGuard;
/** The repos a push to an address may reach, as this core's git guard reads it. Before core 0.65 that is repoOfUrl alone. */
export const pushRepos = gitGuard.pushRepos ?? ((url) => [gitGuard.repoOfUrl(url)].filter(Boolean));
