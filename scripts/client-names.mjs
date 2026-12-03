// Client-name deny list check for `evals/` (FAQ-0019, FAQ-0020).
//
// The names live only in the `EVAL_CLIENT_DENYLIST` secret of the `eval-denylist` GitHub
// environment, never in the repo, because the list itself identifies clients (AGENTS.md §4.7).
// This module runs in the trusted `client-names` workflow, from the base branch, and is
// dependency-free so that job never installs anything.
//
// In CI (summary mode) the output is one overall line, `pass` or `fail: ...`: no file path, count,
// name, entry index or snippet. GitHub masks a secret only as a whole string, so a single name in a
// log would leak, and anything finer than one bit per run would let a PR probe the list faster.
// Local runs against a directory may print paths: the developer supplies their own list there.
//
// Fails closed: a .json file that does not parse or nests too deeply fails the run, and every file
// is also scanned with JSON/JS escapes decoded, so backslash-u style spellings cannot hide a name.
//
// evals/case-validation.ts keeps a TypeScript copy of the parse/match rules for the local opt-in
// vitest check; client-names.test.mjs keeps the two in step.

export const CLIENT_DENYLIST_ENV = "EVAL_CLIENT_DENYLIST";
/** Shorter entries are dropped so a stray fragment (`a`, `co`) cannot flag every file. */
export const MIN_DENYLIST_ENTRY_LENGTH = 3;
/** Most evals/ files one change may add or modify before the check refuses it. */
export const MAX_CHANGED_FILES = 200;
/** Deepest JSON nesting walked; deeper fails the run rather than being skipped. */
export const MAX_JSON_DEPTH = 256;

export const DENYLIST_MISSING =
  `${CLIENT_DENYLIST_ENV} is not set in the eval-denylist environment (FAQ-0020)`;
export const TOO_MANY_FILES =
  `too many evals/ files in one change for the client-name check (max ${MAX_CHANGED_FILES})`;
export const PASS = "pass";
export const FAIL_MATCH = "fail: a client-name deny list entry matched in this change";
export const FAIL_UNREADABLE =
  "fail: a .json file under evals/ in this change does not parse or nests too deeply for the client-name check";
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

const SIMPLE_ESCAPES = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", 0: "\0" };
const ESCAPE = /\\u\{([0-9a-fA-F]{1,6})\}|\\u([0-9a-fA-F]{4})|\\x([0-9a-fA-F]{2})|\\([nrtbfv0'"\\/`])/g;

/**
 * Decodes JSON/JS string escapes (`\uXXXX`, `\u{X}`, `\xXX`, `\n` and the other common ones),
 * repeatedly until stable (at most 4 passes), so a double-escaped spelling is decoded too.
 */
export function decodeEscapes(text) {
  let current = text;
  for (let pass = 0; pass < 4; pass += 1) {
    const next = current.replace(ESCAPE, (whole, braced, u4, x2, simple) => {
      if (braced !== undefined) {
        const code = parseInt(braced, 16);
        return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      }
      if (u4 !== undefined) return String.fromCharCode(parseInt(u4, 16));
      if (x2 !== undefined) return String.fromCharCode(parseInt(x2, 16));
      return SIMPLE_ESCAPES[simple] ?? simple;
    });
    if (next === current) break;
    current = next;
  }
  return current;
}

/** Every key and string in a parsed JSON value, walked with an explicit stack; null if too deep. */
export function collectJsonStrings(root, maxDepth = MAX_JSON_DEPTH) {
  const out = [];
  const stack = [[root, 0]];
  while (stack.length > 0) {
    const [value, depth] = stack.pop();
    if (typeof value === "string") out.push(value);
    else if (value !== null && typeof value === "object") {
      if (depth >= maxDepth) return null;
      if (Array.isArray(value)) for (const item of value) stack.push([item, depth + 1]);
      else {
        for (const [key, item] of Object.entries(value)) {
          out.push(key);
          stack.push([item, depth + 1]);
        }
      }
    }
  }
  return out;
}

/**
 * The text scanned for one file: raw contents, the same with escapes decoded, and for `.json`
 * (any case) every decoded key and string. Returns `{ ok: true, text }`, or `{ ok: false }` for a
 * .json file that does not parse or nests deeper than MAX_JSON_DEPTH: that fails the run.
 */
export function prepareFile(path, contents) {
  const parts = [contents, decodeEscapes(contents)];
  if (path.toLowerCase().endsWith(".json")) {
    let parsed;
    try {
      parsed = JSON.parse(contents);
    } catch {
      return { ok: false };
    }
    const strings = collectJsonStrings(parsed);
    if (strings === null) return { ok: false };
    parts.push(...strings);
  }
  return { ok: true, text: parts.join("\n") };
}

/** A path as printed locally: JSON-quoted, so a name with a newline cannot start a workflow command. */
function printable(path) {
  return JSON.stringify(path);
}

/**
 * Decides the check. `raw` is the secret's value (or undefined); `files` is `[{ path, contents }]`.
 * `summary: true` (CI) gives exactly one line, `pass` or `fail: ...`; otherwise (local) failing paths
 * are listed. `cap` (default: same as summary) refuses more than MAX_CHANGED_FILES files: on for a
 * PR's changed files, off for the full-tree scan on push to main. Order: cap, file readability,
 * list present, matches; so the cap and unreadable files fail before any match is computed.
 */
export function checkClientNames(raw, files, { summary = true, cap = summary } = {}) {
  if (cap && files.length > MAX_CHANGED_FILES) return { ok: false, lines: [TOO_MANY_FILES] };

  const prepared = files.map(({ path, contents }) => ({ path, ...prepareFile(path, contents) }));
  const unreadable = prepared.filter((file) => !file.ok);
  if (unreadable.length > 0) {
    if (summary) return { ok: false, lines: [FAIL_UNREADABLE] };
    return { ok: false, lines: unreadable.map(({ path }) => `${printable(path)}: does not parse or nests too deeply`) };
  }

  const patterns = parseClientDenylist(raw);
  if (patterns.length === 0) return { ok: false, lines: [DENYLIST_MISSING] };

  const hits = [];
  for (const { path, text } of prepared) {
    if (matchesDenylist(decodeEscapes(path), patterns)) hits.push(`(a file whose path matched, path withheld): ${HIT_MESSAGE}`);
    else if (matchesDenylist(text, patterns)) hits.push(`${printable(path)}: ${HIT_MESSAGE}`);
  }
  if (summary) return hits.length > 0 ? { ok: false, lines: [FAIL_MATCH] } : { ok: true, lines: [PASS] };
  if (hits.length > 0) return { ok: false, lines: hits };
  return { ok: true, lines: [`${PASS}: ${files.length} file(s) scanned, no match`] };
}

/**
 * Parses `git diff --raw -z --no-abbrev --no-renames --diff-filter=d <base> <head> -- evals/`
 * into the new blobs: `[{ sha, path }]`. Fails closed: it throws on any record it does not fully
 * understand, on a status other than A (added), M (modified) or T (type changed, e.g. symlink to
 * file), and on a new entry that is not a regular file, executable or symlink blob (a gitlink).
 */
export function parseRawDiff(output) {
  const fields = output.split("\0");
  if (fields.at(-1) === "") fields.pop();
  if (fields.length % 2 !== 0) throw new Error("unexpected git diff --raw output");
  const entries = [];
  for (let i = 0; i < fields.length; i += 2) {
    const meta = fields[i];
    const path = fields[i + 1];
    const parts = meta.startsWith(":") ? meta.slice(1).split(" ") : [];
    if (parts.length !== 5) throw new Error("unexpected git diff --raw record");
    const [, newMode, , newSha, status] = parts;
    if (!HANDLED_STATUSES.has(status)) throw new Error("unhandled git diff status");
    if (!BLOB_MODES.has(newMode) || !/^[0-9a-f]{40,64}$/.test(newSha)) throw new Error("unhandled git diff entry");
    entries.push({ sha: newSha, path });
  }
  return entries;
}

const HANDLED_STATUSES = new Set(["A", "M", "T"]);
const BLOB_MODES = new Set(["100644", "100755", "120000"]);
