// Repository structure rules (docs/REPO-STRUCTURE.md). Adding a top-level entry or platform
// module means editing this file in a PR the supervisor reviews; that is the point.

export const TOP_LEVEL = new Set([
  // config and entry docs
  ".claude", ".cursor", ".github", ".gitattributes", ".gitignore", ".nvmrc",
  "AGENTS.md", "CLAUDE.md", "README.md",
  "package.json", "pnpm-lock.yaml", "tsconfig.json", "eslint.config.mjs", "vitest.config.ts",
  "next.config.ts", "open-next.config.ts", "wrangler.jsonc",
  // source and assets
  "src", "supabase", "scripts", "docs", "brand", "public",
  // planned by plan §3.3 (allowed before they exist)
  "workers", "localbox", "evals",
]);

export const PLATFORM_MODULES = new Set([
  "tenancy", "identity", "policy", "branding", "services", "chat", "forms", "notifications", "approvals",
  "knowledge", "retrieval", "agents", "gateway", "evals", "budgets", "audit", "connectors", "site",
]);

export const REQUIRED_FILES = [
  "README.md", "AGENTS.md", "CLAUDE.md",
  "docs/README.md", "docs/COORDINATION.md", "docs/REPO-STRUCTURE.md", "docs/FAQ.md",
  "brand/README.md", "scripts/README.md",
  // REPO-STRUCTURE.md: every top-level folder that people browse has a README (housekeeping 2026-W49 H7).
  "src/README.md", "supabase/README.md", "workers/README.md", "localbox/README.md", "evals/README.md",
  ".github/CODEOWNERS", ".github/pull_request_template.md",
];

// Files allowed directly under `src/` (not in a folder). Next.js reserves a handful of root-level
// source names; today TerraOI uses exactly one. ADR-0006 rule 1 puts the trusted-host proxy at
// `src/proxy.ts`, and naming it here is what keeps a second root-level entry — or the Next 15 name
// `src/middleware.ts`, which Next 16 no longer treats as the proxy — from arriving unnoticed.
export const SRC_ROOT_FILES = new Set(["README.md", "proxy.ts", "proxy.test.ts", "proxy.loopback.test.ts"]);

// Folders allowed directly under `src/` (docs/REPO-STRUCTURE.md, "Inside src/"). A path in any other
// folder belongs to no lane and no protected path, so it would merge as shared work.
export const SRC_FOLDERS = new Set(["app", "components", "contracts", "platform", "modules"]);

const MIGRATIONS_DIR = "supabase/migrations/";

const NAMING = [
  { dir: "docs/tasks/", re: /^(_TEMPLATE|T-\d{3}[a-z]?-[a-z0-9-]+)\.md$/, hint: "T-123-short-name.md or T-123b-short-name.md (a split packet)" },
  { dir: "docs/decisions/", re: /^(README|\d{4}-[a-z0-9-]+)\.md$/, hint: "0001-short-name.md" },
  { dir: "docs/status/", re: /^\d{4}-W\d{2}\.md$/, hint: "YYYY-Www.md (ISO week)" },
  { dir: "docs/plan/", re: /^TerraOI-plan-v\d+(\.\d+)*\.md$/, hint: "TerraOI-plan-vX.Y.md", skip: "docs/plan/archive/" },
];

const JUNK = [/(^|\/)\.DS_Store$/, /(^|\/)Thumbs\.db$/, /\.log$/, /(^|\/)\.env(\.|$)(?!example)/, /(^|\/)\.dev\.vars/, /(^|\/)node_modules\//];

const PACKET_STATUS = /Status: (ready|in progress|in review|blocked|done)\b/;

/** Paths from `git ls-files -z`. NUL-separated output is never C-quoted, so a non-ASCII path is read as it is. */
export function parsePathList(out) {
  return out.split("\0").filter(Boolean);
}

/**
 * Separates the listed paths the check can read from those it cannot. A tracked file deleted in
 * the working tree (`git ls-files -z --deleted`) is dropped quietly; any other unreadable path is
 * a problem, because skipping it would exempt it from every rule below.
 * canRead(path) -> boolean. Returns { paths, problems }.
 */
export function splitReadable(listed, deleted, canRead) {
  const gone = new Set(deleted);
  const paths = [];
  const problems = [];
  for (const p of listed) {
    if (canRead(p)) paths.push(p);
    else if (!gone.has(p)) problems.push(`${p}: listed by git but cannot be read, so it cannot be checked`);
  }
  return { paths, problems };
}

/** paths: repo-relative file paths. read(path) -> string. Returns problems[]. */
export function checkStructure(paths, read) {
  const problems = [];
  const set = new Set(paths);

  for (const top of new Set(paths.map((p) => p.split("/")[0]))) {
    if (!TOP_LEVEL.has(top)) problems.push(`${top}: not an allowed top-level entry (see docs/REPO-STRUCTURE.md; new ones need supervisor approval)`);
  }
  for (const f of REQUIRED_FILES) if (!set.has(f)) problems.push(`${f}: required file is missing`);

  for (const p of paths) {
    if (JUNK.some((re) => re.test(p))) problems.push(`${p}: must not be committed`);
    // #118 / FAQ-0008: scripts/copy-brand-kit.mjs writes public/brand/ at build; the kit is the source.
    if (p.startsWith("public/brand/")) {
      problems.push(`${p}: public/brand/ is generated at build from brand/ and must not be committed (FAQ-0008)`);
    }
    // Dotfiles under src/ (.env.example and friends) are governed by JUNK above, not here.
    const srcRoot = /^src\/([^/]+)$/.exec(p);
    if (srcRoot && !srcRoot[1].startsWith(".") && !SRC_ROOT_FILES.has(srcRoot[1])) {
      problems.push(`${p}: only ${[...SRC_ROOT_FILES].join(", ")} may sit directly under src/ (see docs/REPO-STRUCTURE.md)`);
    }
    const srcFolder = /^src\/([^/]+)\//.exec(p)?.[1];
    if (srcFolder && !SRC_FOLDERS.has(srcFolder)) {
      problems.push(`${p}: '${srcFolder}' is not an allowed folder under src/ (${[...SRC_FOLDERS].join(", ")}; see docs/REPO-STRUCTURE.md)`);
    }
    if (/^src\/platform\/[^/]+$/.test(p)) {
      problems.push(`${p}: a file may not sit directly under src/platform/; it belongs in a module folder (see docs/REPO-STRUCTURE.md)`);
    }
    const mod = /^src\/platform\/([^/]+)\//.exec(p)?.[1];
    if (mod && !PLATFORM_MODULES.has(mod)) problems.push(`${p}: unknown platform module '${mod}' (plan §3.3)`);
    // Migrations are one flat, timestamp-ordered folder; a nested file sits outside the order the checks and reviewers read.
    if (p.startsWith(MIGRATIONS_DIR) && p.slice(MIGRATIONS_DIR.length).includes("/") && /\.sql$/i.test(p)) {
      problems.push(`${p}: a migration must sit directly in supabase/migrations/, not in a sub-folder`);
    }
    for (const rule of NAMING) {
      if (!p.startsWith(rule.dir) || (rule.skip && p.startsWith(rule.skip))) continue;
      const rest = p.slice(rule.dir.length);
      if (rest.includes("/") || !rule.re.test(rest)) problems.push(`${p}: name must match ${rule.hint}`);
    }
    if (/^docs\/tasks\/T-\d{3}[a-z]?-/.test(p) && !PACKET_STATUS.test(read(p))) {
      problems.push(`${p}: packet needs a 'Status: ready|in progress|in review|blocked|done' line`);
    }
    // ADR-0012 (#193 E1): CONTROL_PLANE_DB is an operator-machine DSN only — never a Worker /
    // Hyperdrive binding. Refuse the literal name anywhere in wrangler.jsonc (root or workers/).
    if (/(^|\/)wrangler\.jsonc$/.test(p) && /\bCONTROL_PLANE_DB\b/.test(read(p))) {
      problems.push(`${p}: CONTROL_PLANE_DB must not appear in wrangler config (ADR-0012: operator script only, no Worker binding)`);
    }
  }
  return problems;
}
