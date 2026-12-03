// Client-name deny list check for `evals/` (FAQ-0019, FAQ-0020).
//
// The names live only in the `EVAL_CLIENT_DENYLIST` secret of the `eval-denylist` GitHub
// environment, never in the repo, because the list itself identifies clients (AGENTS.md §4.7).
// This module runs in the trusted `client-names` workflow, from the base branch, and is
// dependency-free so that job never installs anything.
//
// Output is pass/fail only. GitHub masks a secret only as a whole string, so a single name in a log
// would leak, and an entry number or a per-entry count would let a PR probe the list one guess at a
// time. Nothing here returns or prints a name, an entry index, a hit count or a context snippet.
//
// evals/case-validation.ts keeps a TypeScript copy of the parse/match rules for the local opt-in
// vitest check; client-names.test.mjs keeps the two in step.

export const CLIENT_DENYLIST_ENV = "EVAL_CLIENT_DENYLIST";
/** Shorter entries are dropped so a stray fragment (`a`, `co`) cannot flag every file. */
export const MIN_DENYLIST_ENTRY_LENGTH = 3;

export const DENYLIST_MISSING =
  `${CLIENT_DENYLIST_ENV} is not set in the eval-denylist environment (FAQ-0020)`;
export const HIT_MESSAGE = "a client-name deny list entry matched";

function escapeRegExp(literal) {
  // Syntax characters only: the pattern uses the `u` flag, which rejects escapes like `\-`.
  return literal.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/**
 * Parses the secret's value: entries separated by commas and/or newlines, trimmed, empty entries
 * dropped, entries under MIN_DENYLIST_ENTRY_LENGTH characters dropped. Each name is matched as a
 * literal (metacharacters escaped), case-insensitively, on whole-word boundaries; inner whitespace
 * matches any whitespace run. Returns bare patterns: their `source` contains the name, so never
 * print or log one.
 */
export function parseClientDenylist(raw) {
  const patterns = [];
  for (const name of String(raw ?? "").split(/[,\r\n]+/)) {
    const trimmed = name.trim();
    if ([...trimmed].length < MIN_DENYLIST_ENTRY_LENGTH) continue;
    const body = trimmed.split(/\s+/).map(escapeRegExp).join("\\s+");
    patterns.push(new RegExp(`(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])`, "iu"));
  }
  return patterns;
}

export function matchesDenylist(text, patterns) {
  return patterns.some((pattern) => pattern.test(text));
}

function collectStrings(value, out) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, out);
  else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      collectStrings(item, out);
    }
  }
}

/**
 * The text scanned for one file: its raw contents, plus, for JSON, every decoded key and string
 * value, so an escaped name (`\n` between words, `A`) cannot slip past the raw scan.
 */
export function scanText(path, contents) {
  if (!path.endsWith(".json")) return contents;
  try {
    const strings = [];
    collectStrings(JSON.parse(contents), strings);
    return `${contents}\n${strings.join("\n")}`;
  } catch {
    return contents;
  }
}

/** A path as printed: JSON-quoted, so a name with a newline cannot start a workflow command. */
function printable(path) {
  return JSON.stringify(path);
}

/**
 * Decides the check. `raw` is the secret's value (or undefined); `files` is `[{ path, contents }]`.
 * Returns `{ ok, lines }`, where `lines` is everything the CLI may print. A hit names the file path
 * only; when the path itself matches, the path is withheld too.
 */
export function checkClientNames(raw, files) {
  const patterns = parseClientDenylist(raw);
  if (patterns.length === 0) return { ok: false, lines: [DENYLIST_MISSING] };
  const lines = [];
  for (const { path, contents } of files) {
    if (matchesDenylist(path, patterns)) lines.push(`(a file whose path matched, path withheld): ${HIT_MESSAGE}`);
    else if (matchesDenylist(scanText(path, contents), patterns)) lines.push(`${printable(path)}: ${HIT_MESSAGE}`);
  }
  if (lines.length > 0) return { ok: false, lines };
  return { ok: true, lines: [`client-name check passed: ${files.length} file(s) scanned, no match`] };
}

/**
 * Parses `git ls-tree -r -z <ref> -- evals/` output into blob entries. Submodules and other
 * non-blob entries are skipped. Paths are taken verbatim (the -z form never quotes them).
 */
export function parseLsTree(output) {
  const entries = [];
  for (const record of output.split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    const [, type, sha] = record.slice(0, tab).split(" ");
    if (type === "blob") entries.push({ sha, path: record.slice(tab + 1) });
  }
  return entries;
}
