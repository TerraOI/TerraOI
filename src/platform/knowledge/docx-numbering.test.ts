import { describe, expect, it } from "vitest";

import { mapDocxBlocksToArtifacts, MAX_ARTIFACTS } from "./artifact-mapper";
import { chunkExtractedText } from "./chunker";
import { documentBlocks, extractDocx } from "./docx-extract";
import { buildStoredZip } from "./ooxml-zip";

// Word's automatic numbers (#762). Every number expected here is the one Word 16 shows for the same paragraphs
// and definitions. Where a note is expected, Word may show a number that is not known here for certain.

const UNRESOLVED = ["numbering_unresolved"];

interface LevelSpec { start?: number; fmt?: string; text?: string; style?: string; restart?: number; more?: string }
/** One level. Its text is `%1.%2...` down to itself unless given. */
const lvl = (i: number, o: LevelSpec = {}) =>
  `<w:lvl w:ilvl="${i}"><w:start w:val="${o.start ?? 1}"/><w:numFmt w:val="${o.fmt ?? "decimal"}"/>` +
  (o.restart === undefined ? "" : `<w:lvlRestart w:val="${o.restart}"/>`) +
  (o.style === undefined ? "" : `<w:pStyle w:val="${o.style}"/>`) +
  `${o.more ?? ""}<w:lvlText w:val="${o.text ?? Array.from({ length: i + 1 }, (_, j) => `%${j + 1}`).join(".")}"/></w:lvl>`;
const list = (id: number, levels: Record<number, LevelSpec> = {}, head = "") =>
  `<w:abstractNum w:abstractNumId="${id}">${head}${Array.from({ length: 9 }, (_, i) => lvl(i, levels[i])).join("")}</w:abstractNum>`;
const num = (id: number, abstractId: number, overrides = "") =>
  `<w:num w:numId="${id}"><w:abstractNumId w:val="${abstractId}"/>${overrides}</w:num>`;
const override = (level: number, start: number) =>
  `<w:lvlOverride w:ilvl="${level}"><w:startOverride w:val="${start}"/></w:lvlOverride>`;
const numPr = (numId?: number, ilvl?: number) =>
  `<w:numPr>${ilvl === undefined ? "" : `<w:ilvl w:val="${ilvl}"/>`}${numId === undefined ? "" : `<w:numId w:val="${numId}"/>`}</w:numPr>`;
const style = (id: string, inner: string, based?: string) =>
  `<w:style w:type="paragraph" w:styleId="${id}">${based === undefined ? "" : `<w:basedOn w:val="${based}"/>`}<w:pPr>${inner}</w:pPr></w:style>`;
const run = (text: string) => (text === "" ? "" : `<w:r><w:t>${text}</w:t></w:r>`);
const para = (text: string, pPr = "") => `<w:p><w:pPr>${pPr}</w:pPr>${run(text)}</w:p>`;
const item = (text: string, ilvl = 0, numId = 1) => para(text, numPr(numId, ilvl));
const styled = (id: string, text: string, pPr = "") => para(text, `<w:pStyle w:val="${id}"/>${pPr}`);

const PLAIN = list(0) + num(1, 0);

function read(body: string, numbering: string | null = PLAIN, styles: string | null = "") {
  const result = documentBlocks(body, { numbering, styles });
  if (!result.ok) throw new Error(result.note);
  return { texts: result.blocks.map((b) => b.text), notes: result.notes, blocks: result.blocks };
}
/** The texts, when every number was resolved. */
function texts(body: string, numbering?: string | null, styles?: string | null): string[] {
  const result = read(body, numbering, styles);
  expect(result.notes).toEqual([]);
  return result.texts;
}

function docx(body: string, parts: Record<string, string>): Uint8Array {
  return buildStoredZip([
    { name: "word/document.xml", body: `<w:document><w:body>${body}</w:body></w:document>` },
    ...Object.entries(parts).map(([name, xml]) => ({ name, body: xml })),
  ]);
}

describe("automatic numbers read like typed ones (#762)", () => {
  // Heading 2 linked to the second level of a list whose first level starts at 3.
  const numbering = list(0, { 0: { start: 3, style: "Heading1" }, 1: { style: "Heading2" }, 2: { fmt: "lowerLetter", text: "(%3)" } }) + num(1, 0);
  const styles = style("Heading1", numPr(1)) + style("Heading2", numPr(1, 1), "Heading1");

  it("gives the issue's three rows: a typed heading, a numbered heading and a numbered clause", async () => {
    const typed = await extractDocx(docx(styled("Heading2", "3.2 Compass check"), {}));
    expect(typed.blocks).toEqual([{ sectionPath: "3.2 Compass check", text: "3.2 Compass check" }]);

    const body = styled("Heading1", "Checks") + styled("Heading2", "Power") + styled("Heading2", "Compass check") + item("Stay 2 m away.", 2) + para("Body.");
    const automatic = await extractDocx(docx(body, { "word/numbering.xml": numbering, "word/styles.xml": styles }));
    const path = "3 Checks / 3.2 Compass check";
    expect(automatic.blocks.slice(2)).toEqual([
      { sectionPath: path, text: "3.2 Compass check" },
      { sectionPath: path, text: "(a) Stay 2 m away." },
      { sectionPath: path, text: "Body." },
    ]);
    expect(automatic.notes).toEqual([]);

    const alone = await extractDocx(docx(item("Stay 2 m away."), { "word/numbering.xml": PLAIN, "word/styles.xml": "" }));
    expect(alone.blocks).toEqual([{ sectionPath: "", text: "1 Stay 2 m away." }]);
  });

  it("keeps the numbers of a document over 2,000 clauses, grouped by section and indexed", async () => {
    const section = (name: string) => styled("Heading1", name) + item("Clause text.", 1).repeat(1200);
    const { blocks } = read(section("Flight") + section("Payload"), numbering, styles);
    expect(blocks.length).toBeGreaterThan(MAX_ARTIFACTS);
    const artifacts = mapDocxBlocksToArtifacts(blocks);
    expect(artifacts.map((a) => a.locator.section)).toEqual(["3 Flight", "4 Payload"]);
    expect(artifacts[1]?.body_text).toMatch(/^4 Payload\n\n4\.1 Clause text\.[^]*\n\n4\.1200 Clause text\.$/);
    const chunks = await chunkExtractedText({
      sourceVersionId: "v",
      parserGeneration: "v1",
      dataClass: "internal",
      pages: artifacts.map((a) => ({ ...a.locator, text: a.body_text })),
    });
    expect(chunks.at(-1)).toMatchObject({ section: "4 Payload" });
    expect(chunks.at(-1)?.text).toContain("4.1200 Clause text.");
  });
});

describe("where a paragraph's number comes from (#762)", () => {
  const linked = list(0, { 0: { style: "A" }, 1: { style: "B" }, 2: { style: "C" } }) + num(1, 0);
  const styles =
    style("A", numPr(1)) + style("B", numPr(1, 1), "A") + style("C", numPr(undefined, 2), "A") +
    style("Child", "", "B") + style("Off", numPr(0), "A") + style("Other", numPr(1, 2));

  it("takes list and level from the style, its base styles, or the paragraph, which wins", () => {
    const body = styled("A", "a") + styled("B", "b") + styled("C", "c") + styled("Child", "d") + styled("A", "e", numPr(undefined, 2)) + styled("A", "f", numPr(1, 1));
    expect(texts(body, linked, styles)).toEqual(["1 a", "1.1 b", "1.1.1 c", "1.2 d", "1.2.1 e", "1.3 f"]);
  });

  it("reads numId 0, in the paragraph or its style, as no number, and does not count it", () => {
    const body = styled("A", "a") + styled("A", "b", numPr(0)) + styled("Off", "c") + styled("A", "d");
    expect(texts(body, linked, styles)).toEqual(["1 a", "b", "c", "2 d"]);
  });

  it("gives no number to a style on a level that belongs to another style, as Word does", () => {
    expect(texts(styled("A", "a") + styled("Other", "b") + styled("A", "c"), linked, styles)).toEqual(["1 a", "b", "2 c"]);
  });

  it("numbers plain paragraphs whose default style is numbered, and ignores numbering that a tracked change removed", () => {
    const normal = `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:pPr>${numPr(1)}</w:pPr></w:style>`;
    expect(texts(para("a") + styled("Unknown", "b"), PLAIN, normal)).toEqual(["1 a", "2 b"]);
    expect(texts(para("a", `<w:pPrChange><w:pPr>${numPr(1, 0)}</w:pPr></w:pPrChange>`) + item("b"))).toEqual(["a", "1 b"]);
  });

  it("follows a list style to its definition, and counts each list that uses it apart", () => {
    const numbering =
      list(0, { 0: { text: "%1)" } }, `<w:styleLink w:val="LS"/>`) + [1, 2].map((id) => `<w:abstractNum w:abstractNumId="${id}"><w:numStyleLink w:val="LS"/></w:abstractNum>`).join("") +
      num(1, 0) + num(2, 1) + num(3, 2);
    const listStyle = `<w:style w:type="numbering" w:styleId="LS"><w:pPr>${numPr(1)}</w:pPr></w:style>`;
    expect(texts(item("a", 0, 2) + item("b", 1, 2) + item("c", 0, 3) + item("d", 0, 2), numbering, listStyle)).toEqual(["1) a", "1.1 b", "1) c", "2) d"]);
    expect(read(item("a", 0, 2), numbering.replace(/<w:styleLink[^>]*>/, ""), listStyle)).toMatchObject({ texts: ["a"], notes: UNRESOLVED });
  });
});

describe("counting (#762)", () => {
  /** Items `level` or `[level, numId]`, and the numbers they show. */
  const numbers = (items: (number | [number, number])[], numbering: string) =>
    texts(items.map((i) => (typeof i === "number" ? item("x", i) : item("x", ...i))).join(""), numbering).map((t) => t.slice(0, -1).trim());

  it("restarts deeper levels, and counts a skipped level as used", () => {
    expect(numbers([0, 1, 1, 0, 1], PLAIN)).toEqual(["1", "1.1", "1.2", "2", "2.1"]);
    expect(numbers([1, 0, 2, 1, 2, 0, 2, 1], PLAIN)).toEqual(["1.1", "2", "2.1.1", "2.2", "2.2.1", "3", "3.1.1", "3.2"]);
  });

  it("obeys lvlRestart: 0 never restarts, 1 restarts after the first level only", () => {
    expect(numbers([0, 1, 0, 1], list(0, { 1: { restart: 0 } }) + num(1, 0))).toEqual(["1", "1.1", "2", "2.2"]);
    expect(numbers([0, 1, 2, 1, 2, 0, 1, 2], list(0, { 2: { restart: 1 } }) + num(1, 0))).toEqual(["1", "1.1", "1.1.1", "1.2", "1.2.2", "2", "2.1", "2.1.1"]);
  });

  it("shares one count between the lists of one definition, or of two with the same nsid", () => {
    expect(numbers([0, [0, 2], 0], list(0) + num(1, 0) + num(2, 0))).toEqual(["1", "2", "3"]);
    const nsid = `<w:nsid w:val="0000abCD"/>`;
    expect(numbers([0, [0, 2], 0], list(0, {}, nsid) + list(1, { 0: { text: "B%1" } }, nsid) + num(1, 0) + num(2, 1))).toEqual(["1", "2", "3"]);
    expect(numbers([0, [0, 2], 0], list(0) + list(1) + num(1, 0) + num(2, 1))).toEqual(["1", "1", "2"]);
  });

  it("applies a start override once, at the list's first paragraph on an overridden level", () => {
    expect(numbers([0, 0, [0, 2], [0, 2], 0, [0, 2]], list(0) + num(1, 0) + num(2, 0, override(0, 1)))).toEqual(["1", "2", "1", "2", "3", "4"]);
    expect(numbers([0, 0, 1, [1, 2], [1, 2], [0, 2], [1, 2]], list(0) + num(1, 0) + num(2, 0, override(0, 7) + override(1, 5)))).toEqual(
      ["1", "2", "2.1", "2.5", "2.6", "3", "3.5"],
    );
  });

  it("restarts a level at the start of the list whose paragraph restarted it", () => {
    expect(numbers([0, 1, [0, 2], 1, 0, 1], list(0) + num(1, 0) + num(2, 0, override(1, 6)))).toEqual(["1", "1.1", "2", "2.6", "3", "3.1"]);
  });

  it("applies a level override, which changes the format without a restart", () => {
    const upper = `<w:lvlOverride w:ilvl="1">${lvl(1, { fmt: "upperLetter", start: 4 })}</w:lvlOverride>`;
    expect(numbers([0, 1, [1, 2], 2, 1, [2, 2]], list(0) + num(1, 0) + num(2, 0, upper))).toEqual(["1", "1.1", "1.B", "1.2.1", "1.3", "1.C.1"]);
    expect(numbers([[0, 2], [1, 2]], list(0) + num(1, 0) + num(2, 0, upper))).toEqual(["1", "1.D"]);
    expect(numbers([[1, 2]], list(0) + num(1, 0) + num(2, 0, upper))).toEqual(["1.A"]);
    const both = `<w:lvlOverride w:ilvl="0"><w:startOverride w:val="6"/>${lvl(0, { text: "(%1)", start: 4 })}</w:lvlOverride>`;
    expect(numbers([0, [0, 2], [0, 2], 0], list(0) + num(1, 0) + num(2, 0, both))).toEqual(["1", "(4)", "(5)", "6"]);
  });
});

describe("how a number is written (#762)", () => {
  it.each([
    ["lowerLetter", 26, ["z", "aa"]],
    ["upperLetter", 53, ["AAA", "BBB"]],
    ["lowerRoman", 1994, ["mcmxciv", "mcmxcv"]],
    ["upperRoman", 3, ["III", "IV"]],
    ["decimalZero", 9, ["09", "10"]],
    ["decimal", 0, ["0", "1"]],
  ])("writes %s from %i", (fmt, start, expected) => {
    expect(texts(item("x") + item("x"), list(0, { 0: { fmt, start } }) + num(1, 0))).toEqual(expected.map((n) => `${n} x`));
  });

  it("writes a parent level in its own format, or in digits under isLgl", () => {
    const levels = { 0: { fmt: "upperRoman" }, 1: { fmt: "decimalZero" }, 2: { fmt: "lowerLetter" } };
    const body = item("a") + item("b", 1) + item("c", 2);
    expect(texts(body, list(0, levels) + num(1, 0))).toEqual(["I a", "I.01 b", "I.01.a c"]);
    expect(texts(body, list(0, { ...levels, 2: { fmt: "lowerLetter", more: "<w:isLgl/>" } }) + num(1, 0))[2]).toBe("1.01.1 c");
  });

  it("keeps the words around a number, decoded, and its suffix", () => {
    const one = (text: string, more = "") => texts(item("x"), list(0, { 0: { text, more } }) + num(1, 0))[0];
    expect(one("Section %1 &#8211; ")).toBe("Section 1 \u2013 x");
    expect(one("%1.", `<w:suff w:val="nothing"/>`)).toBe("1.x");
    expect(one("")).toBe("x");
  });

  it("adds nothing for a bullet, which still restarts the levels under it", () => {
    const numbering = list(0, { 0: { fmt: "bullet", text: "\uF0B7" }, 1: { text: "%2)" } }) + num(1, 0);
    expect(texts(item("a") + item("b", 1) + item("c") + item("d", 1), numbering)).toEqual(["a", "1) b", "c", "1) d"]);
  });
});

describe("paragraphs the reader does not see, and tables (#762)", () => {
  const cell = (inner: string, merge = "") => `<w:tc><w:tcPr>${merge}</w:tcPr>${inner}</w:tc>`;

  it("counts an empty numbered paragraph, except one that only ends a section", () => {
    expect(texts(item("a") + item("") + item("c"))).toEqual(["1 a", "3 c"]);
    expect(texts(item("a") + para("", `${numPr(1, 0)}<w:sectPr/>`) + item("c"))).toEqual(["1 a", "2 c"]);
  });

  it("counts table cells in document order, but not a cell merged into the one above", () => {
    const row = (...cells: string[]) => `<w:tr>${cells.join("")}</w:tr>`;
    expect(texts(item("a") + `<w:tbl>${row(cell(item("b")), cell(item("c")))}${row(cell(item("d")))}</w:tbl>` + item("e"))).toEqual(["1 a", "| 2 b | 3 c |", "| 4 d |  |", "5 e"]);
    const merged = row(cell(item("a"), `<w:vMerge w:val="restart"/>`), cell(para("r"))) + row(cell(item(""), "<w:vMerge/>"), cell(item("b")));
    expect(texts(`<w:tbl>${merged}</w:tbl>`)).toEqual(["| 1 a | r |", "|  | 2 b |"]);
  });

  // Word writes an empty paragraph with no properties as one self-closing tag.
  it.each([`<w:p w:rsidR="00C61A2B" w:rsidRDefault="00C61A2B"/>`, "<w:p/>"])("ends the empty paragraph %s of a merged cell at its own tag", (empty) => {
    const row = (left: string, merge: string, right: string) => `<w:tr>${cell(left, merge)}${cell(item(right))}</w:tr>`;
    const rows = row(para("r"), `<w:vMerge w:val="restart"/>`, "a") + row(empty, "<w:vMerge/>", "b") + row(empty, "<w:vMerge/>", "c");
    expect(read(`<w:tbl>${rows}</w:tbl>` + item("d"))).toMatchObject({ texts: ["| r | 1 a |", "|  | 2 b |", "|  | 3 c |", "4 d"], notes: [] });
  });

  // Word's own count of these depends on the view (tracked changes shown or not, hidden text shown or not).
  it.each([
    ["deleted", `<w:rPr><w:del w:id="1"/></w:rPr>`],
    ["moved away", `<w:rPr><w:moveFrom w:id="1"/></w:rPr>`],
    ["hidden", "<w:rPr><w:vanish/></w:rPr>"],
  ])("stops numbering a list at a %s paragraph, with a note, and no other list", (_, mark) => {
    const body = item("a") + para("", numPr(1, 0) + mark) + item("b") + item("c", 0, 2);
    expect(read(body, list(0) + list(1) + num(1, 0) + num(2, 1))).toMatchObject({ texts: ["1 a", "b", "1 c"], notes: UNRESOLVED });
  });

  it("counts a heading that a style separator joins to the next paragraph", () => {
    expect(texts(item("a") + para("b", `${numPr(1, 0)}<w:rPr><w:vanish/><w:specVanish/></w:rPr>`) + para("c") + item("d"))).toEqual(["1 a", "2 b", "c", "3 d"]);
  });

  it("does not number inside a text box, with a note, nor let a box change the body's count", () => {
    const box = `<w:p><w:r><w:txbxContent>${item("in box")}</w:txbxContent></w:r>${run("host")}</w:p>`;
    expect(read(item("a") + box + item("b"))).toMatchObject({ texts: ["1 a", "host", "in box", "2 b"], notes: UNRESOLVED });
  });
});

describe("a number that cannot be resolved is never guessed (#762)", () => {
  const first = (level: LevelSpec) => list(0, { 0: level }) + num(1, 0);

  it.each<[string, string, string | null, string | null]>([
    ["no numbering part", item("x"), null, ""],
    ["no numbering part, numbered by its style", styled("A", "x"), null, style("A", numPr(1))],
    ["no styles part", styled("A", "x"), PLAIN, null],
    ["a list that is not defined", item("x", 0, 9), PLAIN, ""],
    ["a definition that is not there", item("x"), num(1, 5), ""],
    ["a list style that is not there", item("x"), `<w:abstractNum w:abstractNumId="0"><w:numStyleLink w:val="LS"/></w:abstractNum>${num(1, 0)}`, ""],
    ["a cycle of styles", styled("A", "x"), PLAIN, style("A", "", "B") + style("B", numPr(1), "A")],
    ["a level past the ninth", item("x", 9), PLAIN, ""],
    ["a level that is not defined", item("x", 1), `<w:abstractNum w:abstractNumId="0">${lvl(0)}</w:abstractNum>${num(1, 0)}`, ""],
    ["a numId that is not a number", para("x", `<w:numPr><w:numId w:val="1x"/></w:numPr>`), PLAIN, ""],
    ["an unknown format", item("x"), first({ fmt: "ordinal" }), ""],
    ["a custom format with a plain fallback", item("x"), PLAIN.replace(`<w:numFmt w:val="decimal"/>`, `<w:numFmt w:val="custom" w:format="001"/><w:numFmt w:val="decimal"/>`), ""],
    ["a letter for zero", item("x"), first({ fmt: "lowerLetter", start: 0 }), ""],
    ["a start past Word's limit", item("x"), first({ start: 32_768 }), ""],
    ["a restart after the level just above", item("x", 1), list(0, { 1: { restart: 1 } }) + num(1, 0), ""],
    ["a start past Word's limit in the list that restarted the level", item("", 0, 2) + item("x", 1), list(0) + num(1, 0) + num(2, 0, override(1, 32_768)), ""],
    ["a start override of one level beside a format override of another", item("x", 0, 2), list(0) + num(2, 0, override(0, 2) + `<w:lvlOverride w:ilvl="1">${lvl(1)}</w:lvlOverride>`), ""],
    ["a level override that changes when the level restarts", item("x", 0, 2), list(0) + num(2, 0, `<w:lvlOverride w:ilvl="2">${lvl(2, { restart: 0 })}</w:lvlOverride>`), ""],
    ["a text that names a deeper level", item("x"), first({ text: "%1-%2" }), ""],
    ["a text with a stray percent sign", item("x"), first({ text: "100% %1" }), ""],
    ["a skipped level that is not defined", item("x", 2), `<w:abstractNum w:abstractNumId="0">${lvl(0)}${lvl(2)}</w:abstractNum>${num(1, 0)}`, ""],
    ["a skipped level with another start in this list", item("x", 1), list(0) + num(1, 0, override(0, 7)), ""],
  ])("%s", (_, body, numbering, styles) => {
    expect(read(body, numbering, styles)).toMatchObject({ texts: ["x"], notes: UNRESOLVED });
  });

  it("an unknown format loses only the numbers that show it", () => {
    const numbering = list(0, { 0: { fmt: "ordinal" }, 1: { text: "%2)" } }) + num(1, 0);
    expect(read(item("a") + item("b", 1) + item("c", 2), numbering)).toMatchObject({ texts: ["a", "1) b", "c"], notes: UNRESOLVED });
  });

  it("a document without automatic numbers gets no note, whatever its styles", () => {
    expect(texts(styled("A", "x"), null, style("A", "", "A"))).toEqual(["x"]);
    expect(texts(styled("A", "x"), null, null)).toEqual(["x"]);
  });
});

describe("hostile numbering parts (#762)", () => {
  function fast<T>(run: () => T): T {
    const started = performance.now();
    const result = run();
    expect(performance.now() - started).toBeLessThan(2000);
    return result;
  }

  it.each([
    ["unclosed tags", "<w:lvl ".repeat(300_000)],
    ["one endless tag name", `<w:${"a".repeat(2_000_000)}`],
    ["unquoted values", `<w:abstractNum${' w:abstractNumId="'.repeat(100_000)}>`],
    ["white space in a tag", `<w:abstractNum w:abstractNumId${" ".repeat(1_000_000)}>`],
    ["more definitions than are held", `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"/></w:abstractNum>`.repeat(100_000) + PLAIN],
  ])("reads %s in linear time and guesses nothing", (_, hostile) => {
    expect(fast(() => read(item("x"), hostile))).toMatchObject({ texts: ["x"], notes: UNRESOLVED });
    expect(fast(() => read(styled("A", "x"), PLAIN, hostile)).texts).toEqual(["x"]);
  });

  it("does not multiply a long level text into every paragraph", () => {
    const long = read(item("x").repeat(1000), list(0, { 0: { text: "%1".repeat(100_000) } }) + num(1, 0));
    expect(long.texts.every((text) => text === "x")).toBe(true);
    const letters = list(0, { 0: { fmt: "lowerLetter", start: 780, text: "%1%1%1" } }) + num(1, 0);
    expect(read(item("x"), letters)).toMatchObject({ texts: ["x"], notes: UNRESOLVED });
  });

  it("walks a long chain of styles a bounded way for each paragraph", () => {
    const chain = Array.from({ length: 50_000 }, (_, i) => style(`S${i}`, "", `S${i + 1}`)).join("");
    expect(fast(() => read(styled("S0", "x").repeat(20_000), PLAIN, chain)).notes).toEqual(UNRESOLVED);
  });
});
