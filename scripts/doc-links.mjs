// The relative-link rule behind `pnpm check:docs`, kept pure so it can be tested without a file walk.
import { dirname, resolve } from "node:path";

// Whitespace allowed around a target and before a title: spaces, with at most one line break.
const GAP = String.raw`[ \t]*(?:\r?\n[ \t]*)?`;
const GAP1 = String.raw`(?:[ \t]+(?:\r?\n[ \t]*)?|\r?\n[ \t]*)`;
// A title in double quotes, single quotes or parentheses, kept to one line so a stray quote cannot
// swallow the rest of the file.
const TITLE = String.raw`(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\))`;
// A target in angle brackets, the form that may contain spaces.
const ANGLE = String.raw`<([^<>\n]*)>`;

// An inline link. A bare target is a run of non-space characters with at most one level of balanced
// parentheses inside, so a Next route group such as `src/app/(tenant)/x.tsx` is read whole rather than cut
// at its first `)`. Any other target (an unbalanced or nested `(`) falls back to the old reading, cut at
// its first `)`, so the check still sees it: a link it cannot read must be reported, never skipped.
const LINK_RE = new RegExp(
  String.raw`\]\(${GAP}(?:${ANGLE}|((?:[^()\s]|\([^()\s]*\))+)|([^)\s]+))(?:${GAP1}${TITLE})?${GAP}\)`,
  "g",
);
// A reference definition, `[label]: target` alone on its line. `[^label]:` is a footnote, not a link.
const DEFINITION_RE = new RegExp(
  String.raw`^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*(?:${ANGLE}|(\S+))(?:[ \t]+${TITLE})?[ \t]*\r?$`,
  "gm",
);
// A quoted href attribute of an inline HTML tag.
const HREF_RE = /<[a-z][^<>]*?\shref\s*=\s*(?:"([^"<>\n]*)"|'([^'<>\n]*)')/gi;

/**
 * The broken relative links in one Markdown file, as `<file> -> <target>` lines, in the order they
 * appear. `exists` is given an absolute path. Inline links (with or without a title, bare or in angle
 * brackets), reference definitions and HTML hrefs are all read. Fenced code blocks, web and mail links
 * and bare anchors are skipped. A target whose percent escapes do not decode is reported, not thrown:
 * one stray `%` must not stop the whole check without naming the file.
 */
export function brokenLinks(file, text, exists) {
  const missing = [];
  const body = text.replace(/```[\s\S]*?```/g, "");
  const found = [];
  for (const re of [LINK_RE, DEFINITION_RE, HREF_RE]) {
    for (const m of body.matchAll(re)) found.push({ at: m.index, raw: m.slice(1).find((group) => group !== undefined) });
  }
  found.sort((a, b) => a.at - b.at);
  for (const { raw } of found) {
    if (/^(https?:|mailto:|#)/.test(raw)) continue;
    let target;
    try {
      target = decodeURIComponent(raw.split("#")[0]);
    } catch {
      missing.push(`${file} -> ${raw} (malformed escape)`);
      continue;
    }
    if (target && !exists(resolve(dirname(file), target))) missing.push(`${file} -> ${raw}`);
  }
  return missing;
}
