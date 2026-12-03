#!/usr/bin/env node
// Trusted pre-merge check: no file under evals/ names a client on the deny list (FAQ-0020).
// Usage:
//   node scripts/check-client-names.mjs --git-ref <head> --base <base>
//       CI, PR: scan the evals/ files the head adds or modifies against base, read as git blobs
//       (data only). Capped at 200 files. Prints one line: `pass` or `fail: ...`.
//   node scripts/check-client-names.mjs --dir <path> [--summary]
//       Scan a directory on disk. CI on push to main passes --summary (one line, no cap); a local
//       run without it lists failing paths, since the developer supplies their own list there.
// Env: EVAL_CLIENT_DENYLIST (from the eval-denylist environment). Missing or unusable fails closed.
//
// The PR's files are never checked out, installed, imported or run: only `git diff --raw` and
// `git cat-file blob` touch them. Never prints a name, an entry index or a count.
import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CLIENT_DENYLIST_ENV, MAX_CHANGED_FILES, TOO_MANY_FILES, checkClientNames, parseRawDiff } from "./client-names.mjs";

// Read the list, then drop it from this process's environment so no child process inherits it.
const raw = process.env[CLIENT_DENYLIST_ENV];
delete process.env[CLIENT_DENYLIST_ENV];

// git's stderr is discarded: it could name a path, and summary mode prints one line only.
const git = (args) =>
  execFileSync("git", args, { maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });

function changedEntries(base, head) {
  const diff = git(["diff", "--raw", "-z", "--no-abbrev", "--no-renames", "--diff-filter=AM", base, head, "--", "evals/"]);
  return parseRawDiff(diff.toString("utf8"));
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

const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const head = option("--git-ref");
const base = option("--base");
const dir = option("--dir");

function finish(result) {
  for (const line of result.lines) (result.ok ? console.log : console.error)(line);
  process.exit(result.ok ? 0 : 1);
}

if (head && base) {
  let entries;
  try {
    entries = changedEntries(base, head);
  } catch {
    finish({ ok: false, lines: ["fail: could not list the change's evals/ files for the client-name check"] });
  }
  // The cap applies before any blob is read or matched.
  if (entries.length > MAX_CHANGED_FILES) finish({ ok: false, lines: [TOO_MANY_FILES] });
  let files;
  try {
    files = entries.map(({ sha, path }) => ({ path, contents: git(["cat-file", "blob", sha]).toString("utf8") }));
  } catch {
    finish({ ok: false, lines: ["fail: could not read the change's evals/ files for the client-name check"] });
  }
  finish(checkClientNames(raw, files, { summary: true, cap: true }));
} else if (dir) {
  let files;
  try {
    files = filesFromDir(dir);
  } catch (error) {
    finish({ ok: false, lines: [`could not read ${dir}; failing closed: ${error.message}`] });
  }
  const summary = args.includes("--summary");
  finish(checkClientNames(raw, files, { summary, cap: false }));
} else {
  console.error("usage: check-client-names.mjs --git-ref <head> --base <base> | --dir <path> [--summary]");
  process.exit(2);
}
