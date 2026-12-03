#!/usr/bin/env node
// Trusted pre-merge check: no file under evals/ names a client on the deny list (FAQ-0020).
// Usage:
//   node scripts/check-client-names.mjs --git-ref <ref>   scan evals/ in a fetched commit, as data
//   node scripts/check-client-names.mjs --dir <path>      scan a directory on disk (push to main, local)
// Env: EVAL_CLIENT_DENYLIST (from the eval-denylist environment). Missing or unusable fails closed.
//
// --git-ref reads blobs with `git ls-tree` / `git cat-file` only: the PR's files are never checked
// out, installed, imported or run. Prints pass/fail and file paths only, never a name or an index.
import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CLIENT_DENYLIST_ENV, checkClientNames, parseLsTree } from "./client-names.mjs";

// Read the list, then drop it from this process's environment so no child process inherits it.
const raw = process.env[CLIENT_DENYLIST_ENV];
delete process.env[CLIENT_DENYLIST_ENV];

function filesFromGit(ref) {
  const git = (args) => execFileSync("git", args, { maxBuffer: 256 * 1024 * 1024 });
  const listing = git(["ls-tree", "-r", "-z", "--full-tree", ref, "--", "evals/"]).toString("utf8");
  return parseLsTree(listing).map(({ sha, path }) => ({
    path,
    contents: git(["cat-file", "blob", sha]).toString("utf8"),
  }));
}

function filesFromDir(dir) {
  const out = [];
  const walk = (current) => {
    for (const name of readdirSync(current).sort()) {
      const full = join(current, name);
      const stat = lstatSync(full); // never follow symlinks
      if (stat.isDirectory()) walk(full);
      else if (stat.isFile()) out.push({ path: full, contents: readFileSync(full, "utf8") });
    }
  };
  walk(dir);
  return out;
}

const [mode, target] = process.argv.slice(2);
let files;
try {
  if (mode === "--git-ref" && target) files = filesFromGit(target);
  else if (mode === "--dir" && target) files = filesFromDir(target);
  else {
    console.error("usage: check-client-names.mjs --git-ref <ref> | --dir <path>");
    process.exit(2);
  }
} catch (error) {
  console.error(`could not read the files to scan; failing closed: ${error.message}`);
  process.exit(1);
}

const result = checkClientNames(raw, files);
for (const line of result.lines) (result.ok ? console.log : console.error)(line);
process.exit(result.ok ? 0 : 1);
