import { describe, expect, it } from "vitest";

import { ascii, buildSyntheticPdf, deflateZlib } from "./fixtures";
import { extractPdfTextLayer, tidyShownText } from "./pdf-text-extract";

// What a hostile or merely unusual document must not do to the text a page yields: cost quadratic
// time, lose pages or lines without a note, or put a character no PDF byte can be into a chunk body
// (a citation is checked by an exact `indexOf` there, ADR-0008). Everything is synthetic (./fixtures).

const latin1 = (bytes: Uint8Array): string => Array.from(bytes, (b) => String.fromCharCode(b)).join("");
const fromLatin1 = (text: string): Uint8Array => Uint8Array.from(text, (ch) => ch.charCodeAt(0));
const onePage = async (content: string, compressed = false): ReturnType<typeof extractPdfTextLayer> =>
  extractPdfTextLayer(await buildSyntheticPdf({ pages: [{ content, compressed }] }));

describe("a page's shown text is tidied in one pass", () => {
  /** The expression the extractor used before; the reference for short inputs only (it is quadratic). */
  const legacy = (text: string): string => text.replace(/[ \t]+\n/g, "\n").replace(/\n{2,}/g, "\n").trim();

  it("agrees with the previous expression on every short string over space, tab, newline and a letter", () => {
    const alphabet = [" ", "\t", "\n", "a"];
    const differing: string[] = [];
    let frontier: string[] = [""];
    for (let length = 1; length <= 9; length += 1) {
      const next: string[] = [];
      for (const prefix of frontier) for (const ch of alphabet) next.push(prefix + ch);
      for (const text of next) if (tidyShownText(text) !== legacy(text)) differing.push(JSON.stringify(text));
      frontier = next;
    }
    expect(frontier).toHaveLength(4 ** 9);
    expect(differing.slice(0, 5)).toEqual([]);
    // The other whitespace `trim()` strips, which a PDF string can hold as a byte.
    for (const text of ["", "\r\n a \r\n", "\u00a0a \n\u00a0", "a\f \n\f", " \n\u000b a\t\n\t", "a \r\n b", "a\n \t\n\n b \t"]) {
      expect(tidyShownText(text), JSON.stringify(text)).toBe(legacy(text));
    }
  });

  it("extracts a page whose one shown string is 2,000,000 spaces and a letter", async () => {
    // No clock here: the previous expression retried the run from every space of it, minutes of CPU
    // for this 2 KB file, so the case did not finish inside the test timeout at all.
    const result = await onePage(`BT /F1 12 Tf 72 720 Td (${" ".repeat(2_000_000)}x) Tj ET`, true);
    expect(result).toMatchObject({ outcome: "extracted", notes: [], pages: [{ page: 1, text: "x" }] });
  });

  it("extracts a page of 50,000 lines that each end in a tab and a space", async () => {
    const result = await onePage(`BT /F1 12 Tf 72 720 Td ${"(a\\t ) Tj T* ".repeat(50_000)}ET`, true);
    expect(result).toMatchObject({ outcome: "extracted", notes: [] });
    expect(result.pages[0]?.text).toBe(Array.from({ length: 50_000 }, () => "a").join("\n"));
  });
});

describe("an octal escape is one byte (ISO 32000-1 §7.3.4.2)", () => {
  it("ignores the high-order overflow of \\400 and \\777", async () => {
    const result = await onePage("BT /F1 12 Tf 72 720 Td (a\\400b\\777c) Tj ET");
    expect(result.outcome).toBe("extracted");
    // \400 is the byte 0x00, shown as U+FFFD like every other NUL; \777 is 0xFF.
    expect(result.pages[0]?.text).toBe("a\uFFFDb\u00FFc");
  });

  it("leaves the escapes that fit a byte as they were", async () => {
    const result = await onePage("BT /F1 12 Tf 72 720 Td (\\101\\377\\53\\0053) Tj ET");
    expect(result.pages[0]?.text).toBe("A\u00FF+\u00053");
  });
});

describe("inline images (ISO 32000-1 §8.9.7)", () => {
  const image = (data: string, dict = "/W 2 /H 2 /BPC 8 /CS /G"): string => `q 10 0 0 10 0 0 cm BI ${dict} ID ${data}\nEI Q`;
  const page = (middle: string): string =>
    `BT /F1 10 Tf 72 720 Td (Before image.) Tj ET\n${middle}\nBT 72 700 Td (Torque limit is 12 Nm.) Tj T* (Second line) Tj ET`;
  const THREE_LINES = "Before image.\nTorque limit is 12 Nm.\nSecond line";

  it("skips an image's pixel bytes, an unbalanced ( among them, and reads the text after it", async () => {
    // Tokenised as content, the ( opened a string that swallowed both later lines, with no note.
    const result = await onePage(page(image("\x10(\x20\x30")));
    expect(result).toMatchObject({ outcome: "extracted", notes: [], pages: [{ page: 1, text: THREE_LINES }] });
  });

  it.each([
    ["with no whitespace before it", "\x10EI (\x30"],
    ["with no whitespace or delimiter after it", "\x10 EIx(\x30"],
    ["right after a delimiter", "\x10(EI (\x30"],
  ])("does not end the image at an EI in its data %s", async (_label, data) => {
    const result = await onePage(page(image(data)));
    expect(result).toMatchObject({ outcome: "extracted", notes: [], pages: [{ page: 1, text: THREE_LINES }] });
  });

  it.each([
    ["a delimiter", "EI/Next gs"],
    ["a NUL", "EI\x00Q"],
    ["the end of the stream", "EI"],
  ])("ends the image at an EI followed by %s", async (_label, end) => {
    const content = `BT /F1 10 Tf 72 720 Td (Before image.) Tj ET\nBT 72 700 Td (After.) Tj ET\nBI /W 1 /H 1 /BPC 8 /CS /G ID (\n${end}`;
    const result = await onePage(content);
    expect(result).toMatchObject({ outcome: "extracted", notes: [], pages: [{ page: 1, text: "Before image.\nAfter." }] });
  });

  it("reads an empty image and two images in one stream", async () => {
    const result = await onePage(page(`BI /W 0 /H 0 ID EI\n${image("(((")}\n${image(")")}`));
    expect(result).toMatchObject({ outcome: "extracted", notes: [], pages: [{ page: 1, text: THREE_LINES }] });
  });

  it("a string in the image's dictionary is neither its data nor shown", async () => {
    // An indexed colour space's lookup table is a string, and may hold `ID` and `EI` as bytes.
    const result = await onePage(page(image("\x00\x01", "/W 2 /H 1 /BPC 8 /CS [/I /G 1 (a ID b\nEI (not shown) Tj)]")));
    expect(result).toMatchObject({ outcome: "extracted", notes: [], pages: [{ page: 1, text: THREE_LINES }] });
  });

  it.each([
    ["no EI after its data", "BI /W 2 /H 2 /BPC 8 /CS /G ID \x10(\x20\x30 Q"],
    ["no ID after its dictionary", "BI /W 2 /H 2 /BPC 8 /CS /G"],
  ])("an image with %s routes the document, never publishing the part of the page before it", async (_label, unterminated) => {
    const bytes = await buildSyntheticPdf({ pages: [{ lines: ["A whole first page."] }, { content: page(unterminated) }] });
    const result = await extractPdfTextLayer(bytes);
    expect(result).toMatchObject({ outcome: "no_text_layer", pages: [], text: "" });
    expect(result.notes).toEqual(["content_stream_missing", "no_text_layer"]);
  });
});

describe("a /Pages node longer than the 4,096-byte dictionary window (ISO 32000-1 §7.7.3.2)", () => {
  const THREE = [{ lines: ["Page one text."] }, { lines: ["Page two text."] }, { lines: ["Page three text."] }];
  const [ONE, TWO, THREE_TEXT] = ["Page one text.", "Page two text.", "Page three text."];
  // 5.3 KB of inline fonts: inheritable /Resources (§7.7.3.4), written before /Kids.
  const FONTS = Array.from({ length: 60 }, (_, i) => `/F${i + 10} << /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>`).join(" ");
  const RESOURCES = `/Resources << /Font << ${FONTS} >> >>`;
  const ROOT = "2 0 obj\n<< /Type /Pages /Kids [4 0 R 5 0 R 6 0 R] /Count 3 >>\nendobj\n";
  const node = (n: number, dict: string): string => `${n} 0 obj\n<< /Type /Pages ${dict} >>\nendobj\n`;
  /** The three-page document with its root /Pages node (object 2) replaced by `objects`. */
  const withTree = async (objects: string, beforeTrailer = ""): Promise<Uint8Array> => {
    const text = latin1(await buildSyntheticPdf({ pages: THREE }));
    expect(text).toContain(ROOT);
    // Functions, not strings: zlib bytes may hold `$&`, which a replacement string expands.
    return fromLatin1(text.replace(ROOT, () => objects).replace("trailer", () => `${beforeTrailer}trailer`));
  };
  const texts = (result: Awaited<ReturnType<typeof extractPdfTextLayer>>): string[] => result.pages.map((p) => `${p.page}: ${p.text}`);

  it("the fixture's inline resources really pass the window", () => {
    expect(RESOURCES.length).toBeGreaterThan(4096);
  });

  it("reads the /Kids of an intermediate node written after long inherited /Resources", async () => {
    // Read through the window, the node gave no kids: page three was published as page 1 of 1.
    const bytes = await withTree(node(2, "/Kids [20 0 R 6 0 R] /Count 3") + node(20, `/Parent 2 0 R ${RESOURCES} /Kids [4 0 R 5 0 R] /Count 2`));
    const result = await extractPdfTextLayer(bytes);
    expect(result).toMatchObject({ outcome: "extracted", notes: [] });
    expect(texts(result)).toEqual([`1: ${ONE}`, `2: ${TWO}`, `3: ${THREE_TEXT}`]);
  });

  it("reads the /Kids of such a root node, in tree order, not through the document-order fallback", async () => {
    const result = await extractPdfTextLayer(await withTree(node(2, `${RESOURCES} /Kids [5 0 R 4 0 R 6 0 R] /Count 3`)));
    expect(result).toMatchObject({ outcome: "extracted", notes: [] });
    expect(texts(result)).toEqual([`1: ${TWO}`, `2: ${ONE}`, `3: ${THREE_TEXT}`]);
  });

  it("reads the /Kids of such a node held in an object stream (§7.5.7)", async () => {
    const body = `<< /Type /Pages ${RESOURCES} /Kids [5 0 R 4 0 R 6 0 R] /Count 3 >>\n`;
    const data = latin1(await deflateZlib(ascii(`2 0 ${body}`)));
    const stream = `60 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Length ${data.length} /Filter /FlateDecode >>\nstream\n${data}\nendstream\nendobj\n`;
    const result = await extractPdfTextLayer(await withTree("", stream));
    expect(result).toMatchObject({ outcome: "extracted", notes: [] });
    expect(texts(result)).toEqual([`1: ${TWO}`, `2: ${ONE}`, `3: ${THREE_TEXT}`]);
  });

  it.each([
    // The fallback finds the pages in file order, and they are still not published.
    ["a root node whose /Kids array never closes", node(2, "/Kids [5 0 R 4 0 R 6 0 R /Count 3"), ["page_tree_fallback", "page_object_missing", "no_text_layer"]],
    ["an intermediate node whose /Kids array never closes", node(2, "/Kids [20 0 R 6 0 R] /Count 3") + node(20, "/Parent 2 0 R /Kids [4 0 R 5 0 R /Count 2"), ["page_object_missing", "no_text_layer"]],
    ["an intermediate node whose /Kids is not an array", node(2, "/Kids [20 0 R 6 0 R] /Count 3") + node(20, "/Parent 2 0 R /Kids (4 0 R) /Count 2"), ["page_object_missing", "no_text_layer"]],
    // Unbalanced, the node is read through the 4,096-byte window, which ends before its /Kids: this
    // published page three as page 1 of 1.
    ["an intermediate node that never balances, its /Kids past the window", node(2, "/Kids [20 0 R 6 0 R] /Count 3") + node(20, `/Parent 2 0 R /Resources << /Font << ${FONTS} >> /Kids [4 0 R 5 0 R] /Count 2`), ["page_object_missing", "no_text_layer"]],
    ["an intermediate node with no /Kids, a required key", node(2, "/Kids [20 0 R 6 0 R] /Count 3") + node(20, "/Parent 2 0 R /Count 2"), ["page_object_missing", "no_text_layer"]],
    ["a root node with no /Kids", node(2, "/Count 3"), ["page_tree_fallback", "page_object_missing", "no_text_layer"]],
  ])("%s routes the document, never publishing a partial page list", async (_label, tree, notes) => {
    const result = await extractPdfTextLayer(await withTree(tree));
    expect(result).toMatchObject({ outcome: "no_text_layer", pages: [], text: "" });
    expect(result.notes).toEqual(notes);
  });

  it("an intermediate node with an empty /Kids array holds no page, and nothing routes", async () => {
    const bytes = await withTree(node(2, "/Kids [20 0 R 4 0 R 5 0 R 6 0 R] /Count 3") + node(20, "/Parent 2 0 R /Kids [ ] /Count 0"));
    const result = await extractPdfTextLayer(bytes);
    expect(result).toMatchObject({ outcome: "extracted", notes: [] });
    expect(texts(result)).toEqual([`1: ${ONE}`, `2: ${TWO}`, `3: ${THREE_TEXT}`]);
  });
});
