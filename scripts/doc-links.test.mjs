import { describe, expect, it } from "vitest";

import { brokenLinks } from "./doc-links.mjs";

/** The relative-link rule behind `pnpm check:docs`, without the file walk. */

const FILE = "docs/page.md";
const existsOnly = (...present) => (p) => present.some((want) => p.replaceAll("\\", "/").endsWith(want));

describe("brokenLinks", () => {
  it("reports a relative link to a missing file and passes one that exists", () => {
    const text = "See [here](./there.md) and [gone](./gone.md).";
    expect(brokenLinks(FILE, text, existsOnly("docs/there.md"))).toEqual([`${FILE} -> ./gone.md`]);
  });

  it("skips web links, mail links and anchors, and ignores fenced code", () => {
    const text = "[a](https://x.test/y) [b](mailto:a@b.test) [c](#top)\n```\n[d](./missing.md)\n```\n";
    expect(brokenLinks(FILE, text, () => false)).toEqual([]);
  });

  it("decodes percent escapes and drops the fragment before checking", () => {
    const text = "[a](./my%20page.md#part)";
    expect(brokenLinks(FILE, text, existsOnly("docs/my page.md"))).toEqual([]);
  });

  it("reports a malformed percent escape as a broken link instead of throwing", () => {
    const text = "[a](./100%.md) [b](./ok.md)";
    expect(() => brokenLinks(FILE, text, () => true)).not.toThrow();
    expect(brokenLinks(FILE, text, () => true)).toEqual([`${FILE} -> ./100%.md (malformed escape)`]);
  });

  it("keeps one level of balanced parentheses in a target, as route groups need", () => {
    const text = "[panel](../src/app/(tenant)/chat/page.tsx)";
    expect(brokenLinks(FILE, text, existsOnly("src/app/(tenant)/chat/page.tsx"))).toEqual([]);
    expect(brokenLinks(FILE, text, () => false)).toEqual([`${FILE} -> ../src/app/(tenant)/chat/page.tsx`]);
  });

  it("still reads a target with an unbalanced or nested parenthesis, so a missing one is reported", () => {
    // The check must never pass a link it cannot read: these fall back to the target cut at its first `)`.
    const text = "[a](./missing(.md) [c](./a((b)).md) [ok](./ok.md)";
    expect(brokenLinks(FILE, text, () => false)).toEqual([
      `${FILE} -> ./missing(.md`,
      `${FILE} -> ./a((b`,
      `${FILE} -> ./ok.md`,
    ]);
  });

  // Each form below is a link a renderer follows, so its target is checked like a plain inline link.
  const there = existsOnly("docs/there.md", "docs/my page.md");

  it("checks the target of a link with a title, in any of the three title forms", () => {
    const text = '[a](missing.md "title") [b](gone.md \'title\') [c](lost.md (title)) [d](there.md "title")';
    expect(brokenLinks(FILE, text, there)).toEqual([`${FILE} -> missing.md`, `${FILE} -> gone.md`, `${FILE} -> lost.md`]);
  });

  it("checks an angle-bracket target, which may contain spaces", () => {
    const text = '[a](<missing file.md>) [b](<my page.md>) [c](<there.md> "title") [d](<gone.md> "title")';
    expect(brokenLinks(FILE, text, there)).toEqual([`${FILE} -> missing file.md`, `${FILE} -> gone.md`]);
  });

  it("checks a target with spaces around it, including one line break", () => {
    const text = "[a]( missing.md ) [b]( there.md ) [c](\n  gone.md\n) [d](\tthere.md \"title\" )";
    expect(brokenLinks(FILE, text, there)).toEqual([`${FILE} -> missing.md`, `${FILE} -> gone.md`]);
  });

  it("checks a reference definition at the start of a line", () => {
    const text = '[a]: missing.md\n[b]: there.md\n   [c]: <missing file.md> "title"\n[d]: <my page.md>\n[e]: gone.md \'title\'\r\n';
    expect(brokenLinks(FILE, text, there)).toEqual([`${FILE} -> missing.md`, `${FILE} -> missing file.md`, `${FILE} -> gone.md`]);
  });

  it("does not read a footnote, an indented code line or a labelled sentence as a reference definition", () => {
    const text = "[^1]: missing.md\n    [a]: missing.md\n[Note]: this is prose\nSee [a]: missing.md\n";
    expect(brokenLinks(FILE, text, () => false)).toEqual([]);
  });

  it("checks an href in inline HTML, in double or single quotes", () => {
    const text = '<a href="missing.md">a</a> <a class="x" href=\'gone.md\'>b</a> <a\n  href = "there.md">c</a> <a data-href="lost.md">d</a>';
    expect(brokenLinks(FILE, text, there)).toEqual([`${FILE} -> missing.md`, `${FILE} -> gone.md`]);
  });

  it("applies the same skips and the same escape rule to every form", () => {
    const skipped =
      '[a](https://x.test/y "t") [b](<mailto:a@b.test>) [c]( #top )\n[d]: https://x.test/y\n[e]: #top\n' +
      '<a href="https://x.test/y">f</a> <a href="#top">g</a>\n```\n[h]: missing.md\n<a href="missing.md">i</a>\n[j](missing.md "t")\n```\n';
    expect(brokenLinks(FILE, skipped, () => false)).toEqual([]);
    const text = '[a](./100%.md "t")\n[b]: ./100%.md\n<a href="./100%.md">c</a> [d](<my%20page.md#part>)';
    expect(brokenLinks(FILE, text, there)).toEqual([
      `${FILE} -> ./100%.md (malformed escape)`,
      `${FILE} -> ./100%.md (malformed escape)`,
      `${FILE} -> ./100%.md (malformed escape)`,
    ]);
  });

  it("reports the links of every form in the order they appear", () => {
    const text = '<a href="one.md">1</a>\n[2](two.md)\n[3]: three.md\n[4](<four.md>)\n';
    expect(brokenLinks(FILE, text, () => false)).toEqual(["one.md", "two.md", "three.md", "four.md"].map((t) => `${FILE} -> ${t}`));
  });
});
