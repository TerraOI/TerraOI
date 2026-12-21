import { describe, expect, it, vi } from "vitest";

import { decodeXmlText, elements, elementTexts, MAX_CDATA_SECTIONS, withoutElements } from "./xml-text";

describe("decodeXmlText (T-212)", () => {
  it("decodes the five predefined XML entities", () => {
    expect(decodeXmlText("R&amp;D")).toBe("R&D");
    expect(decodeXmlText("&lt;5 kg")).toBe("<5 kg");
    expect(decodeXmlText("&gt;2 m")).toBe(">2 m");
    expect(decodeXmlText("&quot;max&quot; &apos;min&apos;")).toBe(`"max" 'min'`);
  });

  it("decodes hex and decimal character references", () => {
    expect(decodeXmlText("&#x2264;5 kg")).toBe("≤5 kg");
    expect(decodeXmlText("&#X2264;5 kg")).toBe("≤5 kg");
    expect(decodeXmlText("&#8804;5 kg")).toBe("≤5 kg");
    expect(decodeXmlText("&#x1F681;")).toBe("\u{1F681}");
  });

  it("decodes &amp; in the same single pass, so a double-encoded reference stays literal", () => {
    expect(decodeXmlText("&amp;#60;")).toBe("&#60;");
    expect(decodeXmlText("&amp;#x3C;")).toBe("&#x3C;");
    expect(decodeXmlText("&amp;lt;5 kg")).toBe("&lt;5 kg");
    expect(decodeXmlText("&amp;amp;")).toBe("&amp;");
  });

  it("replaces an out-of-range or null character reference with U+FFFD", () => {
    expect(decodeXmlText("a&#0;b")).toBe("a�b");
    expect(decodeXmlText("a&#x110000;b")).toBe("a�b");
    expect(decodeXmlText("a&#9999999;b")).toBe("a�b");
  });

  it("replaces a surrogate character reference with U+FFFD, so no lone surrogate reaches jsonb", () => {
    expect(decodeXmlText("S&#xD800;")).toBe("S\uFFFD");
    expect(decodeXmlText("x&#xDFFF;y")).toBe("x\uFFFDy");
    expect(decodeXmlText("&#55296;&#57343;")).toBe("\uFFFD\uFFFD");
    expect(decodeXmlText("&#xD7FF;&#xE000;")).toBe("\uD7FF\uE000");
    expect(JSON.stringify(decodeXmlText("a&#xDC00;b"))).not.toMatch(/\\ud[89a-f]/i);
  });

  it("decodes each reference once: a numeric reference that yields & is not decoded again", () => {
    expect(decodeXmlText("&#x26;#60;")).toBe("&#60;");
    expect(decodeXmlText("&#38;lt;")).toBe("&lt;");
    expect(decodeXmlText("&#x26;amp;")).toBe("&amp;");
  });

  it("leaves unknown named references and whitespace untouched", () => {
    expect(decodeXmlText("a&nbsp;b")).toBe("a&nbsp;b");
    expect(decodeXmlText("  120\tkg \n")).toBe("  120\tkg \n");
    expect(decodeXmlText("")).toBe("");
  });
});

/** The regex scan `elements` replaces (#407), kept here as the reference for its matching semantics. */
function regexElements(xml: string, name: string): string[] {
  const prefix = "((?:[A-Za-z_][\\w.-]*:)?)";
  const nameEnd = "(?=[\\s/>])";
  const pattern = new RegExp(
    `<${prefix}${name}${nameEnd}[^>]*\\/>|<${prefix}${name}${nameEnd}[^>]*>[\\s\\S]*?<\\/\\2${name}>`,
    "g",
  );
  return [...xml.matchAll(pattern)].map((m) => m[0]);
}

/** A small seeded generator (mulberry32), so the differential cases are the same on every run. */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("elements (T-212)", () => {
  it("matches the regex scan on hand-picked cases", () => {
    const cases: [string, string][] = [
      ["c", `<c r="A1" s="3"/><c r="A2"><v>1</v></c>`],
      ["c", `<x:c r="A1"><x:v>1</x:v></x:c><c r="A2"><v>2</v></c>`],
      ["c", `<x:c r="A1"><v>1</v></c></x:c>`],
      ["c", `<c:chart/><cols><col/></cols><c>t</c>`],
      ["c", `<c>open<c r="B1"/></c>`],
      ["c", `<c a="/">x</c><c/ ><c / >`],
      ["row", `<row <row r="1">a</row>`],
      ["row", `<row>a</row ></row>`],
      ["row", `<row r="1"/>`],
      ["row", `<row r="1">`],
      ["row", `<row a="</row>">b</row>`],
      ["row", `<a:row>1</b:row><b:row>2</a:row></b:row>`],
      ["si", `<si/><si><t>x</t><rPh><t>y</t></rPh></si>`],
      ["si", ""],
    ];
    for (const [name, xml] of cases) {
      expect([...elements(xml, name)], `${name}: ${xml}`).toEqual(regexElements(xml, name));
    }
  });

  it("matches the regex scan on seeded random markup", () => {
    const pieces = [
      ...["<row>", "</row>", "<row/>", '<row r="1">', "<row a='/'>", "<x:row>", "</x:row>", "<y:row/>", "</y:row>"],
      ...["<rows>", "</rows>", "<row ", "/", ">", "<", "</", "text", " ", "<c>", "</c>"],
    ];
    const next = seeded(212);
    for (let i = 0; i < 2000; i += 1) {
      let xml = "";
      const length = Math.floor(next() * 12);
      for (let j = 0; j < length; j += 1) xml += pieces[Math.floor(next() * pieces.length)];
      expect([...elements(xml, "row")], xml).toEqual(regexElements(xml, "row"));
    }
  });

  it("removes whole elements and keeps the rest", () => {
    const xml = "<si><t>A</t><rPh><t>a</t></rPh><t>B</t><rPh/></si>";
    expect(withoutElements(xml, "rPh")).toBe("<si><t>A</t><t>B</t></si>");
    expect(withoutElements("<rPh>unclosed", "rPh")).toBe("<rPh>unclosed");
  });

  // The regex scan took 8-37 s locally on each input (0.4-1 MB); a linear one takes milliseconds.
  // The last input also walks a close-tag queue that holds only stale entries for its prefix.
  it.each([
    ["unclosed open tags", "<row>".repeat(200_000)],
    ["start tags with no >", "<row ".repeat(80_000)],
    // One shared `>` at the end: each start tag must reuse that `>` rather than search for it again.
    ["start tags closed by one >", `${"<row ".repeat(200_000)}>`],
    ["unclosed open tags, each with its own prefix", Array.from({ length: 100_000 }, (_, i) => `<p${i}:row>`).join("")],
    ["unclosed open tags after stale close tags", `<row>${"</x:row>".repeat(20_000)}${"<x:row>".repeat(120_000)}`],
  ])("stays linear on %s", (_, xml) => {
    const started = performance.now();
    const found = [...elements(xml, "row")].length;
    expect(performance.now() - started).toBeLessThan(1000);
    expect(found).toBeLessThanOrEqual(1);
  });
});

/** The text-run regex `elementTexts` replaces (`TEXT_RUN` in xlsx-extract.ts), kept as its reference. */
function regexElementTexts(xml: string, name: string): string[] {
  const pattern = new RegExp(`<((?:[A-Za-z_][\\w.-]*:)?)${name}(?=[\\s/>])[^>]*>([^<]*)<\\/\\1${name}>`, "g");
  return [...xml.matchAll(pattern)].map((m) => m[2] ?? "");
}

describe("elementTexts (T-212)", () => {
  it("matches the text-run regex on hand-picked cases", () => {
    const cases = [
      `<t>A</t><t xml:space="preserve"> B </t><x:t>C</x:t>`,
      `<t>a<b/>c</t><t>d</t>`,
      `<t/><t></t><t/></t>`,
      `<x:t>a</t><t>b</x:t><y:t>c</y:t>`,
      `<t <t>a</t>`,
      `<t a="<t>">b</t>`,
      `<ts>a</ts><t:t>b</t:t><tab/><t
>c</t>`,
      `<t>a</t ><t>b`,
      `<t>unclosed`,
      `<t `,
      "",
    ];
    for (const xml of cases) expect([...elementTexts(xml, "t")], xml).toEqual(regexElementTexts(xml, "t"));
  });

  it("matches the text-run regex on seeded random markup", () => {
    const pieces = [
      ...["<t>", "</t>", "<t/>", '<t a="1">', "<t a='/'>", "<x:t>", "</x:t>", "<y:t/>", "</y:t>", "<ts>"],
      ...["</ts>", "<t ", "/", ">", "<", "</", "text", " ", "<r>", "</r>"],
    ];
    const next = seeded(59);
    for (let i = 0; i < 2000; i += 1) {
      let xml = "";
      const length = Math.floor(next() * 12);
      for (let j = 0; j < length; j += 1) xml += pieces[Math.floor(next() * pieces.length)];
      expect([...elementTexts(xml, "t")], xml).toEqual(regexElementTexts(xml, "t"));
    }
  });

  it("decodes references outside CDATA sections and keeps CDATA content literal", () => {
    const xml = "<t>A &amp; <![CDATA[<B> &amp; </t>]]> C</t><t><![CDATA[]]></t><t><![CDATA[x]]]></t>";
    expect([...elementTexts(xml, "t")]).toEqual(["A & <B> &amp; </t> C", "", "x]"]);
  });

  it("does not read a tag inside a CDATA section as an element", () => {
    expect([...elementTexts("<x:t><![CDATA[<t>b]]></t><t>c</t>", "t")]).toEqual(["c"]);
  });

  it("still tries a later start tag that shares the > of one whose close tag did not match", () => {
    expect([...elementTexts("<x:t <t><![CDATA[a]]></t>", "t")]).toEqual(["a"]);
  });

  it("reports a CDATA section that never ends, once", () => {
    const onUnclosed = vi.fn();
    expect([...elementTexts("<t>a</t><t><![CDATA[b</t><t><![CDATA[c</t>", "t", onUnclosed)]).toEqual(["a"]);
    expect(onUnclosed).toHaveBeenCalledTimes(1);
  });

  // Each CDATA section in a text element is held as a run until its close tag matches, so the runs
  // are capped: 60 MiB of `<![CDATA[]]>` (about 119 KB deflated) otherwise held ~824 MB of heap.
  it(`reads up to ${MAX_CDATA_SECTIONS} CDATA sections in one text element`, () => {
    const onCap = vi.fn();
    const xml = `<t>${"<![CDATA[x]]>".repeat(MAX_CDATA_SECTIONS)}</t>`;
    expect([...elementTexts(xml, "t", undefined, onCap)]).toEqual(["x".repeat(MAX_CDATA_SECTIONS)]);
    expect(onCap).not.toHaveBeenCalled();
  });

  it("stops at one CDATA section past the cap, reports it once, and reads nothing after", () => {
    const onCap = vi.fn();
    const onUnclosed = vi.fn();
    const xml = `<t>a</t><t>${"<![CDATA[x]]>".repeat(MAX_CDATA_SECTIONS + 1)}</t><t>b</t>`;
    expect([...elementTexts(xml, "t", onUnclosed, onCap)]).toEqual(["a"]);
    expect(onCap).toHaveBeenCalledTimes(1);
    expect(onUnclosed).not.toHaveBeenCalled();
  });

  it("stops on a million empty CDATA sections without walking them all", () => {
    const onCap = vi.fn();
    const xml = `<t>${"<![CDATA[]]>".repeat(1_000_000)}</t>`;
    expect([...elementTexts(xml, "t", undefined, onCap)]).toEqual([]);
    expect(onCap).toHaveBeenCalledTimes(1);
  });

  // The regex re-scanned to the next `>` from every `<t `, so it was quadratic: 4 s locally at 180 KB,
  // minutes on each of the first three inputs (0.9-1 MB). A linear scan takes milliseconds.
  it.each([
    ["start tags with no >", "<t ".repeat(300_000)],
    ["start tags closed by one >", `${"<t ".repeat(300_000)}>`],
    ["prefixed start tags closed by one >", `${"<x:t ".repeat(200_000)}>`],
    ["text runs with the wrong close tag", "<t>a</x:t>".repeat(100_000)],
    // A `<` after the shared `>` keeps the scan going, so each `<t ` must reuse the cached `>`.
    ["start tags closed by one > and followed by <", `${"<t ".repeat(300_000)}><`],
  ])("stays linear on %s", (_, xml) => {
    const started = performance.now();
    const found = [...elementTexts(xml, "t")].length;
    expect(performance.now() - started).toBeLessThan(1000);
    expect(found).toBe(0);
  });
});
