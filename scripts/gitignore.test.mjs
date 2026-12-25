// A .gitignore pattern with no leading slash matches at any depth, so a template entry such as
// `logs/` or `secrets.*` can hide a source file: `git add` skips it, `pnpm verify` still passes on
// the machine that has it, and CI never receives it. These tests ask git what the root file decides.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

/**
 * The root .gitignore pattern that ignores `path`, or null. `--no-index` asks the patterns alone,
 * whether or not the path is tracked. A match from any other source (a nested .gitignore, a
 * developer's global excludes) is not this file's doing, and a `!` pattern un-ignores.
 */
function ignoredBy(path) {
  const run = spawnSync("git", ["check-ignore", "--no-index", "-v", "-n", "--", path], { cwd: root, encoding: "utf8" });
  // 0: a pattern matched · 1: none did · anything else: git could not answer.
  if (run.status !== 0 && run.status !== 1) throw new Error(`git check-ignore ${path}: ${run.stderr || run.error}`);
  const [source, , ...pattern] = run.stdout.slice(0, run.stdout.indexOf("\t")).split(":");
  const rule = pattern.join(":");
  return source === ".gitignore" && !rule.startsWith("!") ? rule : null;
}

describe("the root .gitignore", () => {
  it.each([
    "src/app/(tenant)/admin/logs/page.tsx",
    "src/app/(tenant)/admin/coverage/page.tsx",
    "src/app/api/build/route.ts",
    "src/app/api/out/route.ts",
    "src/components/dist/panel.tsx",
    "workers/bin/run.ts",
    "workers/obj/store.ts",
    ".env.example",
    // A module or page named exactly `secrets` is source (owner ruling on #623, 2026-12-22).
    "src/platform/gateway/secrets.ts",
    "src/components/admin/secrets.tsx",
    "scripts/secrets.mjs",
    "docs/runbooks/secrets.md",
    ".claude/skills/verify-terraoi/SKILL.md",
  ])("does not ignore the source path %s", (path) => {
    expect(ignoredBy(path)).toBeNull();
  });

  it.each([
    ".env",
    ".env.local",
    "src/.env.local",
    ".dev.vars",
    ".dev.vars.staging",
    "workers/.dev.vars",
    "secrets.json",
    "workers/secrets.json",
    "secrets.env",
    "secrets.ini",
    "workers/secrets.local",
    // A dotted name is how a local secrets file is named, so it stays ignored (same ruling).
    "secrets.local.ts",
    "src/platform/gateway/secrets.local.ts",
    "src/components/admin/secrets.local.tsx",
    "workers/secrets.prod.mjs",
    "localbox/credentials.json",
    "workers/signing.key",
    "workers/signing.pem",
    "dist/x.js",
    "build/x.js",
    "out/x.js",
    "coverage/index.html",
    "logs/x.txt",
    "node_modules/x/index.js",
    "workers/node_modules/x/index.js",
    ".claude/skills/someone-elses/SKILL.md",
    ".claude/verify/evidence/x/transcript.txt",
  ])("ignores %s", (path) => {
    expect(ignoredBy(path)).not.toBeNull();
  });
});
