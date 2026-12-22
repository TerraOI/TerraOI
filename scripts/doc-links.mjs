// The relative-link rule behind `pnpm check:docs`, kept pure so it can be tested without a file walk.
import { dirname, resolve } from "node:path";

// A target is a run of non-space characters with at most one level of balanced parentheses inside, so
// a Next route group such as `src/app/(tenant)/x.tsx` is read whole rather than cut at its first `)`.
// Any other target (an unbalanced or nested `(`) falls back to the old reading, cut at its first `)`,
// so the check still sees it: a link it cannot read must be reported, never skipped.
const LINK_RE = /\]\(((?:[^()\s]|\([^()\s]*\))+)\)|\]\(([^)\s]+)\)/g;

/**
 * The broken relative links in one Markdown file, as `<file> -> <target>` lines. `exists` is given an
 * absolute path. Fenced code blocks, web and mail links and bare anchors are skipped. A target whose
 * percent escapes do not decode is reported, not thrown: one stray `%` must not stop the whole check
 * without naming the file.
 */
export function brokenLinks(file, text, exists) {
  const missing = [];
  const body = text.replace(/```[\s\S]*?```/g, "");
  for (const [, balanced, fallback] of body.matchAll(LINK_RE)) {
    const raw = balanced ?? fallback;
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
