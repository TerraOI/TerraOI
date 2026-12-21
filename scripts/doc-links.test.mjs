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
});
