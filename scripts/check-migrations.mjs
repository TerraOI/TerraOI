#!/usr/bin/env node
// CI: migration ordering and immutability (docs/COORDINATION.md §3).
// Usage: BASE_REF=origin/main node scripts/check-migrations.mjs
import { execFileSync } from "node:child_process";
import { checkMigrations, parseNameStatus } from "./migrations.mjs";

const base = process.env.BASE_REF || "origin/main";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" });

// -z everywhere: NUL-separated git output is never C-quoted, so a non-ASCII name is read as it is.
const baseFiles = git("ls-tree", "-z", "--name-only", `${base}`, "supabase/migrations/")
  .split("\0").filter(Boolean).map((p) => p.slice(p.lastIndexOf("/") + 1)).filter((n) => n.endsWith(".sql"));
const changes = parseNameStatus(
  git("diff", "--no-renames", "-z", "--name-status", `${base}...HEAD`, "--", "supabase/migrations/"),
);

const result = checkMigrations(baseFiles, changes);
if (result.ok) {
  console.log(`Migration check passed (${changes.length} migration change(s); ${baseFiles.length} on ${base}).`);
} else {
  console.error("Migration check failed:\n" + result.problems.map((p) => `- ${p}`).join("\n"));
  process.exit(1);
}
