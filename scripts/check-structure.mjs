#!/usr/bin/env node
// Fails when the repository drifts from docs/REPO-STRUCTURE.md. Checks tracked and new (non-ignored) files.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { checkStructure, parsePathList, splitReadable } from "./structure.mjs";

// -z: NUL-separated output is never C-quoted, so a path with a non-ASCII byte is listed as it is.
const lsFiles = (...flags) => parsePathList(execFileSync("git", ["ls-files", "-z", ...flags], { encoding: "utf8" }));
const canRead = (p) => { try { readFileSync(p); return true; } catch { return false; } };
// Files deleted in the working tree are skipped; any other path that cannot be read is a problem.
const { paths, problems: unreadable } = splitReadable(
  lsFiles("--cached", "--others", "--exclude-standard"),
  lsFiles("--deleted"),
  canRead,
);
const problems = [...unreadable, ...checkStructure(paths, (p) => readFileSync(p, "utf8"))];
if (problems.length) {
  console.error(`Repository structure check failed (${problems.length}):\n` + problems.map((p) => `- ${p}`).join("\n"));
  process.exit(1);
}
console.log(`Repository structure check passed (${paths.length} files).`);
