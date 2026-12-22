#!/usr/bin/env node
// CI: migration ordering and immutability (docs/COORDINATION.md §3).
// Usage: BASE_REF=origin/main node scripts/check-migrations.mjs
// On a push to main (CI `migration-order`, #538): BASE_REF=<the push's before SHA> MIGRATION_SCOPE=push,
// so every migration the push adds must sort after everything main already had, several PRs at once.
import { execFileSync } from "node:child_process";
import { checkMigrations, parseNameStatus } from "./migrations.mjs";

const base = process.env.BASE_REF || "origin/main";
const scope = process.env.MIGRATION_SCOPE === "push" ? "push" : "pr";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" });

// A push that creates the branch has no "before" commit; there is nothing on main to compare with.
if (/^0+$/.test(base)) {
  console.log("Migration check skipped: this push has no previous commit on main.");
  process.exit(0);
}
// New timestamps are measured against the commit being checked, so a re-run gives the same answer.
const now = new Date(git("log", "-1", "--format=%cI", "HEAD").trim());

// -z everywhere: NUL-separated git output is never C-quoted, so a non-ASCII name is read as it is.
const baseFiles = git("ls-tree", "-z", "--name-only", `${base}`, "supabase/migrations/")
  .split("\0").filter(Boolean).map((p) => p.slice(p.lastIndexOf("/") + 1)).filter((n) => n.endsWith(".sql"));
const changes = parseNameStatus(
  git("diff", "--no-renames", "-z", "--name-status", `${base}...HEAD`, "--", "supabase/migrations/"),
);

const result = checkMigrations(baseFiles, changes, { now, onePerChange: scope === "pr" });
if (result.ok) {
  console.log(`Migration check passed (${changes.length} migration change(s); ${baseFiles.length} on ${base}).`);
} else {
  console.error("Migration check failed:\n" + result.problems.map((p) => `- ${p}`).join("\n"));
  process.exit(1);
}
