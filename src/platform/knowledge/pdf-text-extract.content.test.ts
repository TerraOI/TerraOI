import { spawnSync } from "node:child_process";
import v8 from "node:v8";
import { describe, expect, it } from "vitest";

import { ascii, buildSyntheticPdf, deflateZlib, type PdfPageSpec } from "./fixtures";
import { DEFAULT_EXTRACTION_LIMITS, extractPdfTextLayer, isWordPiece, PageText } from "./pdf-text-extract";

// What a hostile or merely unusual document must not do to the text a page yields: cost quadratic
// time, lose pages or lines without a note, or put a character no PDF byte can be into a chunk body
// (a citation is checked by an exact `indexOf` there, ADR-0008). Everything is synthetic (./fixtures).

const latin1 = (bytes: Uint8Array): string => Array.from(bytes, (b) => String.fromCharCode(b)).join("");
const fromLatin1 = (text: string): Uint8Array => Uint8Array.from(text, (ch) => ch.charCodeAt(0));
/** A PDF whose page `i` lists the streams `pages[i]` names, by their index in `streams`, in its `/Contents` array. */
const pdfOfStreams = async (streams: PdfPageSpec[], pages: readonly (readonly number[])[]): Promise<Uint8Array> => {
  const refs = (first: number, indexes: readonly number[]): string => indexes.map((index) => `${first + index} 0 R`).join(" ");
  let pdf = latin1(await buildSyntheticPdf({ pages: streams })).replace(/\/Kids \[[^\]]*\]/, `/Kids [${refs(4, [...pages.keys()])}]`);
  const first = 4 + streams.length;
  pages.forEach((indexes, i) => (pdf = pdf.replace(`/Contents ${first + i} 0 R`, `/Contents [ ${refs(first, indexes)} ]`)));
  return fromLatin1(pdf);
};
const onePage = async (content: string, compressed = false): ReturnType<typeof extractPdfTextLayer> =>
  extractPdfTextLayer(await buildSyntheticPdf({ pages: [{ content, compressed }] }));

describe("a page's shown text is tidied in one pass", () => {
  /** The expression the extractor used before; the reference for short inputs only (it is quadratic). */
  const legacy = (text: string): string => text.replace(/[ \t]+\n/g, "\n").replace(/\n{2,}/g, "\n").trim();

  const tidyShownText = (text: string): string => {
    const page = new PageText(new Uint16Array(text.length));
    page.push(text);
    return page.toString();
  };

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

  it("measures the text it does not hold, however it is cut into runs", () => {
    for (const text of [" ab \t\n\n \u00a0cd  ef \n ", "\u00a0\r\n a\u00a0\u00a0b \u0001\uFFFD\n\u00a0", "a \r\n\r\n b"]) {
      const whole = legacy(text);
      for (let cut = 0; cut <= text.length; cut += 1) {
        const page = new PageText(new Uint16Array(3));
        page.push(text.slice(0, cut));
        page.push(text.slice(cut));
        expect([page.length, page.toString()]).toEqual([whole.length, whole.slice(0, 3)]);
        expect(page.glyphs.shown).toBe(whole.replace(/[ \t-\r]/g, "").length);
      }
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

// Bytes that made a page stale, missing, cut or garbled while the document still
// came out as `extracted` with no note.
type Extraction = Awaited<ReturnType<typeof extractPdfTextLayer>>;
const pageTexts = (result: Extraction): string[] => result.pages.map((p) => `${p.page}: ${p.text}`);
const contentObject = (n: number, text: string, dict = ""): string => {
  const content = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  return `${n} 0 obj\n<< /Length ${content.length}${dict} >>\nstream\n${content}\nendstream\nendobj\n`;
};
const pdfOf = (...objects: string[]): Uint8Array => fromLatin1(`%PDF-1.7\n${objects.join("")}trailer\n<< /Root 1 0 R >>\nstartxref\n0\n%%EOF\n`);
const CATALOG = "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n";
const TREE = "2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n";
const pageObject = (n: number, contents: string, before = ""): string => `${n} 0 obj\n<< /Type /Page /Parent 2 0 R ${before}/Contents ${contents} >>\nendobj\n`;
const TWO_PAGES = [pageObject(3, "5 0 R"), pageObject(4, "6 0 R"), contentObject(5, "Page one."), contentObject(6, "Page two.")];
const BOTH = ["1: Page one.", "2: Page two."];
const expectRouted = (result: Extraction, ...notes: string[]): void => {
  expect(result).toMatchObject({ outcome: "no_text_layer", pages: [], text: "" });
  expect(result.notes).toEqual([...notes, "no_text_layer"]);
};

describe("the bytes `stream` inside a string are not the keyword (ISO 32000-1 §7.3.4, §7.3.8)", () => {
  it("an incremental update after an annotation saying Upstream gauge is read, not the stale page", async () => {
    // The annotation ran on to the next `endstream` in the file: the new page object went into it.
    const bytes = pdfOf(
      CATALOG,
      TREE,
      ...TWO_PAGES,
      "9 0 obj\n<< /Type /Annot /Subtype /Text /Contents (Upstream gauge) >>\nendobj\n",
      pageObject(3, "10 0 R", "/Annots [9 0 R] "),
      contentObject(10, "Page one, NEW."),
    );
    const result = await extractPdfTextLayer(bytes);
    expect(result).toMatchObject({ outcome: "extracted", notes: [] });
    expect(pageTexts(result)).toEqual(["1: Page one, NEW.", "2: Page two."]);
  });

  it.each([
    ["a link to .../upstream", "9 0 obj\n<< /Type /Annot /A << /S /URI /URI (https://example.test/upstream) >> >>\nendobj\n"],
    ["a string object", "9 0 obj\n(Upstream hydrology report)\nendobj\n"],
    ["an array of inline annotations", "9 0 obj\n[<< /Contents (Upstream gauge) >> /Upstream]\nendobj\n"],
    ["a comment", "9 0 obj\n<< /A 1 >> % upstream\nendobj\n"],
    ["a title with no endobj after it", "9 0 obj\n<< /Title (Upstream) >>\n"],
  ])("%s before the page tree keeps both pages, in /Kids order", async (_label, object) => {
    const kids = TREE.replace("[3 0 R 4 0 R]", "[4 0 R 3 0 R]");
    const result = await extractPdfTextLayer(pdfOf(CATALOG, object, kids, ...TWO_PAGES));
    expect(result).toMatchObject({ outcome: "extracted", notes: [] });
    expect(pageTexts(result)).toEqual(["1: Page two.", "2: Page one."]);
  });

  it("an Info title Upstream hydrology report costs no page", async () => {
    const info = "9 0 obj\n<< /Title (Upstream hydrology report) /Producer (synthetic) >>\nendobj\n";
    const result = await extractPdfTextLayer(pdfOf(info, CATALOG, TREE, ...TWO_PAGES));
    expect(result).toMatchObject({ outcome: "extracted", notes: [] });
    expect(pageTexts(result)).toEqual(BOTH);
  });

  it("a page dictionary with an inline link to .../upstream is still read, and so is the page after it", async () => {
    const annotations = "/Annots [<< /Subtype /Link /Rect [0 0 9 9] /A << /S /URI /URI (https://example.test/upstream) >> >>] ";
    const result = await extractPdfTextLayer(pdfOf(CATALOG, TREE, pageObject(3, "5 0 R", annotations), ...TWO_PAGES.slice(1)));
    expect(result).toMatchObject({ outcome: "extracted", notes: [] });
    expect(pageTexts(result)).toEqual(BOTH);
  });

  it("a page cut at an endobj in a string before its /Contents routes, one that closes with no /Contents is blank", async () => {
    // Cut there, the page said nothing of its /Contents: a blank page, with no note.
    const cut = pdfOf(CATALOG, TREE, pageObject(3, "5 0 R", "/T (where endobj goes) "), ...TWO_PAGES.slice(1));
    expectRouted(await extractPdfTextLayer(cut), "content_stream_missing");
    for (const end of [">>", "/Foo >> >>"]) {
      const blank = `3 0 obj\n<< /Type /Page /Parent 2 0 R /T (no more) ${end}\nendobj\n`;
      const result = await extractPdfTextLayer(pdfOf(CATALOG, TREE, blank, ...TWO_PAGES.slice(1)));
      expect(result, end).toMatchObject({ outcome: "extracted", notes: [] });
      expect(pageTexts(result), end).toEqual(["1: ", "2: Page two."]);
    }
  });

  it("a content stream whose dictionary holds stream in a string is read by its own /Length", async () => {
    // The data holds both keywords too: only the /Length after the string places its end.
    const text = "see endstream endobj 7 0 obj";
    const content = contentObject(5, text).replace("<< ", "<< /T (stream) ");
    const result = await extractPdfTextLayer(pdfOf(CATALOG, TREE, TWO_PAGES[0] ?? "", TWO_PAGES[1] ?? "", content, contentObject(6, "Page two.")));
    expect(result).toMatchObject({ outcome: "extracted", notes: [] });
    expect(pageTexts(result)).toEqual([`1: ${text}`, "2: Page two."]);
  });
});

describe("strings and operators are read in runs, with the characters they always had", () => {
  it("a literal of escapes, octal, continuations, nesting and NUL, and a hex string of odd digits and junk", async () => {
    const literal = "(a\\(b\\)c\\\\d(e(f))\\q\\101\\60x\\1019\\\r\nG\\\nH\\\rI\\\r\x00)";
    const result = await onePage(`BT ${literal} Tj T* <4 1 zz42\n4> Tj T* (cut\\) Tj`);
    expect(result.outcome).toBe("extracted");
    expect(result.pages[0]?.text).toBe("a(b)c\\d(e(f))qA0xA9GHI\uFFFD\nAB@");
  });

  it("strings longer than a chunk keep every character", async () => {
    const long = Array.from({ length: 3_000 }, (_, i) => `n${i}\\051\\n`).join("");
    const hex = Array.from({ length: 20_001 }, (_, i) => (0x41 + (i % 26)).toString(16)).join(" ");
    const result = await onePage(`BT (${long}) Tj T* <${hex}> Tj T* ${"q".repeat(20_000)} (end) Tj ET`, true);
    const lines = Array.from({ length: 3_000 }, (_, i) => `n${i})`);
    expect(result.pages[0]?.text).toBe([...lines, Array.from({ length: 20_001 }, (_, i) => String.fromCharCode(0x41 + (i % 26))).join(""), "end"].join("\n"));
  });
});

describe("one string that is the whole of a page's content is held as flat text", () => {
  /** The most heap in use at any collection during `run`, or at its end, over what was live before it. */
  const peakHeapGrowth = async (run: () => Promise<void>): Promise<number> => {
    v8.queryObjects(class {}, { format: "count" }); // a full collection first: no garbage in the baseline
    const before = v8.getHeapStatistics().used_heap_size;
    const profiler = new v8.GCProfiler();
    profiler.start();
    await run();
    const atEnd = v8.getHeapStatistics().used_heap_size;
    const collections = profiler.stop().statistics;
    return Math.max(atEnd, ...collections.map((gc) => gc.beforeGC.heapStatistics.usedHeapSize)) - before;
  };
  const CHARS = 8 * 1024 * 1024;

  // Not a clock and not a heap that runs out: what is held. Built with a `+=` a character, or with
  // `replaceAll` over the NULs, each string kept a node for every character until it was read.
  it.each([
    ["a literal string", `(${"synthetic text. ".repeat(CHARS / 16)})`, "extracted"],
    ["a literal string of NULs", `(${"\0".repeat(CHARS)})`, "no_text_layer"],
    ["a hex string", `<${"73796E7468657469632074657874206F".repeat(CHARS / 16)}>`, "extracted"],
  ])("%s of 8 MB", async (_label, string, outcome) => {
    const bytes = await buildSyntheticPdf({ pages: [{ content: `BT ${string} Tj ET`, compressed: true }] });
    let result: Extraction | undefined;
    const growth = await peakHeapGrowth(async () => {
      // Past the text budget (#865), which would fail the page after the strings this measures were read,
      // and the page stream limit (#614), which the hex string's 16 MiB of digits pass by a few bytes.
      result = await extractPdfTextLayer(bytes, { maxTextChars: 2 * CHARS, maxPageChars: 2 * CHARS, maxPageStreamBytes: 3 * CHARS });
    });
    expect(result?.outcome).toBe(outcome);
    expect(growth).toBeLessThan(200 * 1024 * 1024);
  }, 30_000);
});

describe("a page's text past its limit is counted, not held (#920)", () => {
  const RUN = Math.floor(15.9 * 1024 * 1024);
  const FAILED = { outcome: "parse_failed", pages: [], text: "", notes: ["text_budget_exceeded"] };
  const BLANK = { outcome: "no_text_layer", pages: [{ page: 1, text: "" }], text: "", notes: ["no_text_layer"] };
  const fill = (unit: string): string => unit.repeat(Math.floor(RUN / unit.length));

  // Extracts the PDF on stdin in a process of its own: running its heap out ends that process, not the test
  // runner. The heap is well under a Worker's 128 MB, which must also hold the file, the inflated bytes and the Worker.
  const CHILD = [
    'import { readFileSync } from "node:fs";',
    'import { registerHooks } from "node:module";',
    'registerHooks({ resolve: (name, context, next) => next(name.startsWith("./") ? name + ".ts" : name, context) });',
    "const { extractPdfTextLayer } = await import(process.argv[1]);",
    "console.log(JSON.stringify(await extractPdfTextLayer(new Uint8Array(readFileSync(0)))));",
  ].join("\n");
  const HEAP = ["--max-old-space-size=48", "--max-semi-space-size=1"];
  const inChild = (bytes: Uint8Array) =>
    spawnSync(process.execPath, [...HEAP, "--input-type=module", "-e", CHILD, new URL("./pdf-text-extract.ts", import.meta.url).href], {
      input: bytes,
      encoding: "utf8",
    });

  it.each([
    ["one string", `(${fill("A")}) Tj`, FAILED],
    ["one string with a NUL after every three letters", `(${fill("AAA\\000")}) Tj`, FAILED],
    ["a line for each character", fill("(A)' "), FAILED],
    ["an array of one-character strings", `[${fill("(A)-300")}] TJ`, FAILED],
    ["blank strings", fill("( ) Tj "), BLANK],
    ["strings no operator shows", fill("(A)"), BLANK],
  ])("%s, 15.9 MiB from a file of 33 KB at most, fits a heap of 48 MB", async (_label, content, expected) => {
    const bytes = await buildSyntheticPdf({ pages: [{ content: `BT ${content}`, compressed: true }] });
    expect(bytes.byteLength).toBeLessThan(33 * 1024);
    const { status, stdout, stderr } = inChild(bytes);
    expect(status, stderr.slice(0, 2_000)).toBe(0);
    expect(JSON.parse(stdout)).toEqual(expected);
  }, 60_000);

  it.each([
    ["15.9 MiB each go to the local box", RUN, ["page_stream_too_large", "no_text_layer"], "no_text_layer"],
    ["15.9 MiB together are read", RUN / 4, ["text_budget_exceeded"], "parse_failed"],
  ])("a page of four streams, %s in a heap of 48 MB (#959)", async (_label, size, notes, outcome) => {
    const stream = { content: `(${"A".repeat(Math.floor(size) - 5)}) Tj`, compressed: true };
    const bytes = await pdfOfStreams([stream, stream, stream, stream], [[0, 1, 2, 3]]);
    expect(bytes.byteLength).toBeLessThan(70 * 1024);
    const { status, stdout, stderr } = inChild(bytes);
    expect(status, stderr.slice(0, 2_000)).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ outcome, pages: [], text: "", notes });
  }, 60_000);

  const limited = async (content: string, maxPageChars = 10): ReturnType<typeof extractPdfTextLayer> =>
    extractPdfTextLayer(await buildSyntheticPdf({ pages: [{ content }] }), { maxPageChars });

  it("glyph codes after the limit still decide: half of the page's characters routes it, one fewer fails it", async () => {
    const page = (codes: number): string => `BT (${"A".repeat(20)}${"\\001".repeat(codes)}) Tj ET`;
    expect(await limited(page(20))).toMatchObject({ outcome: "no_text_layer", notes: ["undecoded_glyph_codes", "no_text_layer"] });
    expect(await limited(page(19))).toEqual(FAILED);
  });

  it.each([
    ["blanks before a newline", "(0123456789) Tj ( \\t      \\n) Tj T* (  ) Tj", "0123456789"],
    ["blank lines", "(\\n \\n) Tj (01234) Tj T* T* ( ) Tj T* (6789) Tj T* (\\n\\n) Tj", "01234\n6789"],
    ["white space around the page", "(\\r\\f\\240             0123456789\\240\\240  \\r            ) Tj", "0123456789"],
  ])("%s, not stored, do not count towards the limit", async (_label, shown, text) => {
    expect(await limited(`BT ${shown} ET`)).toMatchObject({ outcome: "extracted", text });
    expect(await limited(`BT ${shown} ET`, 9)).toEqual(FAILED);
  });

  it("white space inside a line counts", async () => {
    expect(await limited("BT (0        9) Tj ET")).toMatchObject({ outcome: "extracted", text: "0        9" });
    expect(await limited("BT (0         9) Tj ET")).toEqual(FAILED);
  });
});

describe("a page content stream with a /Predictor routes (ISO 32000-1 §7.4.4.4)", () => {
  const TEXT = "Ordinary page text.";
  const document = async (parms: string, objects = "", dict = "/Filter /FlateDecode"): Promise<Uint8Array> => {
    const data = latin1(await deflateZlib(ascii(`BT /F1 12 Tf 72 720 Td (${TEXT}) Tj ET`)));
    return pdfOf(CATALOG, TREE.replace(" 4 0 R", ""), pageObject(3, "5 0 R"), `5 0 obj\n<< /Length ${data.length} ${dict} ${parms} >>\nstream\n${data}\nendstream\nendobj\n`, objects);
  };

  it.each([
    ["PNG rows", "/DecodeParms << /Predictor 12 /Columns 4 >>", ""],
    ["TIFF differences", "/DecodeParms << /Columns 4 /Predictor 2 >>", ""],
    ["an array of parameters", "/DecodeParms [<< /Predictor 15 >>]", ""],
    ["the abbreviated key", "/DP << /Predictor 12 >>", ""],
    ["escaped names", "/Decode#50arms << /Predicto#72 12 >>", ""],
    ["a comment before each value", "/DecodeParms %c\n << /Predictor %c\n 12 >>", ""],
    ["an indirect dictionary", "/DecodeParms 8 0 R", "8 0 obj\n<< /Predictor 12 /Columns 4 >>\nendobj\n"],
    ["an indirect dictionary in an array", "/DecodeParms [8 0 R]", "8 0 obj\n<< /Predictor 12 >>\nendobj\n"],
    ["an indirect /Predictor", "/DecodeParms << /Predictor 8 0 R >>", "8 0 obj\n12\nendobj\n"],
    ["parameters not in the file", "/DecodeParms 8 0 R", ""],
    ["parameters that name themselves", "/DecodeParms 8 0 R", "8 0 obj\n[8 0 R]\nendobj\n"],
    ["parameters that are no dictionary", "/DecodeParms (x)", ""],
  ])("%s", async (_label, parms, objects) => {
    expectRouted(await extractPdfTextLayer(await document(parms, objects)), "unsupported_filter_predictor");
  });

  it.each([
    ["no parameters", "", ""],
    ["/Predictor 1, no prediction", "/DecodeParms << /Predictor 1 /Columns 4 >>", ""],
    ["parameters that name no predictor", "/DecodeParms [<< /Columns 72 >>]", ""],
    ["null parameters", "/DecodeParms null", ""],
    ["an array of null", "/DecodeParms [null]", ""],
    ["an indirect dictionary without one", "/DecodeParms 8 0 R", "8 0 obj\n<< /Columns 4 >>\nendobj\n"],
    ["a /Predictor in a string", "/T (/DecodeParms << /Predictor 12 >>)", ""],
  ])("%s: still extracted", async (_label, parms, objects) => {
    const result = await extractPdfTextLayer(await document(parms, objects));
    expect(result).toMatchObject({ outcome: "extracted", text: TEXT, notes: [] });
  });

  it("parameters an object stream redefines route: the revision read may be stale (§7.5.6)", async () => {
    // Read at top level they name no predictor; the revision does, and the page would come out garbled.
    const header = "8 0 ";
    const data = latin1(await deflateZlib(ascii(`${header}<< /Predictor 12 /Columns 4 >>`)));
    const revision = `60 0 obj\n<< /Type /ObjStm /N 1 /First ${header.length} /Length ${data.length} /Filter /FlateDecode >>\nstream\n${data}\nendstream\nendobj\n`;
    const objects = `8 0 obj\n<< /Columns 4 >>\nendobj\n${revision}`;
    expectRouted(await extractPdfTextLayer(await document("/DecodeParms 8 0 R", objects)), "page_object_missing");
  });

  it("reads parameters named many times once", async () => {
    // Read at each reference, these were 100,000 times 100 KB: the case did not finish.
    const objects = `8 0 obj\n<< ${"/A 1 ".repeat(20_000)}>>\nendobj\n9 0 obj\n[${"8 0 R ".repeat(100_000)}]\nendobj\n`;
    expect(await extractPdfTextLayer(await document("/DecodeParms 9 0 R", objects))).toMatchObject({ outcome: "extracted", text: TEXT });
  });
});

describe("an uncompressed page whose /Length no endstream follows routes (ISO 32000-1 §7.3.8.1)", () => {
  const CONTENT = "BT /F1 12 Tf 72 720 Td (First half) Tj T* (second half) Tj ET";
  const document = (length: number, eol = "\n"): Uint8Array =>
    pdfOf(CATALOG, TREE.replace(" 4 0 R", ""), pageObject(3, "5 0 R"), `5 0 obj\n<< /Length ${length} >>\nstream\n${CONTENT}${eol}endstream\nendobj\n`);

  it.each([
    ["cuts the page", 40],
    ["empties it", 0],
    ["runs into endstream", CONTENT.length + 4],
  ])("a /Length that %s", async (_label, length) => {
    expectRouted(await extractPdfTextLayer(document(length)), "content_stream_missing");
  });

  it.each([
    ["LF", "\n"],
    ["CR LF", "\r\n"],
    ["CR", "\r"],
    ["nothing", ""],
    ["CR LF and spaces", "\r\n   "],
    ["a NUL and LF", "\x00\n"],
    ["100 spaces", " ".repeat(100)],
  ])("a right /Length with %s before endstream: extracted", async (_label, eol) => {
    const result = await extractPdfTextLayer(document(CONTENT.length, eol));
    expect(result).toMatchObject({ outcome: "extracted", text: "First half\nsecond half", notes: [] });
  });

  it("a /Length that counts the EOL: extracted", async () => {
    expect(await extractPdfTextLayer(document(CONTENT.length + 1))).toMatchObject({ outcome: "extracted", notes: [] });
  });
});

describe("a comment is white space in /Contents and /Kids (ISO 32000-1 §7.2.3)", () => {
  const kids = (value: string): string => `2 0 obj\n<< /Type /Pages /Kids ${value} /Count 2 >>\nendobj\n`;
  const document = (tree: string, contents: string, objects = ""): Uint8Array => pdfOf(CATALOG, tree, pageObject(3, contents), ...TWO_PAGES.slice(1), objects);

  it.each([
    ["before a /Contents reference", TREE, "% the page\n 5 0 R", ""],
    ["inside a /Contents reference", TREE, "5 %a\n0 %b\rR", ""],
    ["before a /Contents array", TREE, "% [6 0 R]\n[5 0 R]", ""],
    ["in a /Contents array, holding a ] and a reference", TREE, "[ % ] 6 0 R\n 5 0 R %]\n]", ""],
    ["in an indirect /Contents array", TREE, "8 0 R", "8 0 obj\n%[\n[ % ] 6 0 R\n 5 0 R ]\nendobj\n"],
    ["before a /Kids array", kids("% [4 0 R]\n[3 0 R 4 0 R]"), "5 0 R", ""],
    ["in a /Kids array", kids("[3 0 R % ] 9 0 R\n 4 0 R]"), "5 0 R", ""],
  ])("%s: both pages are read", async (_label, tree, contents, objects) => {
    const result = await extractPdfTextLayer(document(tree, contents, objects));
    expect(result).toMatchObject({ outcome: "extracted", notes: [] });
    expect(pageTexts(result)).toEqual(BOTH);
  });

  it.each([
    ["a /Contents that is a string", TREE, "(5 0 R)", "content_stream_missing"],
    ["a /Contents array with an element that is no reference", TREE, "[5 0 R 6 0]", "content_stream_missing"],
    ["a /Kids array with an inline page", kids("[<< /Type /Page /Contents 5 0 R >> 4 0 R]"), "5 0 R", "page_tree_fallback page_object_missing"],
  ])("%s routes, never dropped without a note", async (_label, tree, contents, notes) => {
    expectRouted(await extractPdfTextLayer(document(tree, contents)), ...notes.split(" "));
  });

  it("reads the page's own /Contents past an annotation's, and a null one is a blank page", async () => {
    const annotated = pageObject(3, "[5 0 R]", "/Annots [<< /Contents (a [note] % no comment) /Dest [9 0 R /Fit] >>] ");
    const both = await extractPdfTextLayer(pdfOf(CATALOG, TREE, annotated, ...TWO_PAGES.slice(1)));
    expect(both).toMatchObject({ outcome: "extracted", notes: [] });
    expect(pageTexts(both)).toEqual(BOTH);
    expect(pageTexts(await extractPdfTextLayer(document(TREE, "null")))).toEqual(["1: ", "2: Page two."]);
  });
});

describe("word gaps and baselines (#649)", () => {
  const textOf = async (content: string): Promise<string | undefined> => (await onePage(content)).pages[0]?.text;
  const at = "BT /F1 12 Tf 72 720 Td";

  it.each([
    ["a TeX word gap", "[(The)-333(flight)]TJ", "The flight"],
    ["every gap of an array", "[(The)-333(flight)-333(configuration)]TJ", "The flight configuration"],
    ["a positive kern", "[(Man)30(ual)]TJ", "Manual"],
    ["a small negative kern", "[(cumen)-28(tation)]TJ", "cumentation"],
    ["-199", "[(a)-199(b)]TJ", "ab"],
    ["-200", "[(a)-200(b)]TJ", "a b"],
    ["-199.9", "[(a)-199.9(b)]TJ", "ab"],
    ["two offsets that add up to a gap", "[(a)-150 -150(b)]TJ", "a b"],
    ["a gap after a space", "[(a )-333(b)]TJ", "a b"],
    ["a gap before a space", "[(a)-333( b)]TJ", "a b"],
    ["a gap around an empty string", "[(a)-333()-333(b)]TJ", "a b"],
    ["a gap that opens the next array", "[(a)]TJ [-333(b)]TJ", "a b"],
    ["a gap that ends an array", "[(a)-333]TJ 0 g (b) Tj", "a b"],
    ["numbers that are not in a TJ array", "(a) Tj [-300 -300] -300 d -300 Tc (b) Tj", "ab"],
    ["a gap in hex strings", "[<41>-250<42>]TJ", "A B"],
    ["a gap at the start of a line", "[-333(a)]TJ", "a"],
  ])("TJ offsets: %s", async (_label, shown, expected) => {
    expect(await textOf(`${at} ${shown} ET`)).toBe(expected);
  });

  it.each([
    ["words placed by Td", `${at} (Payload) Tj 50 0 Td (is) Tj 12.5 0 Td (12 kg) Tj ET`, "Payload is 12 kg"],
    ["words placed by Tm", "BT 1 0 0 1 72 700 Tm (Payload) Tj 1 0 0 1 130 700 Tm (is) Tj 1 0 0 1 150 700 Tm (12 kg) Tj ET", "Payload is 12 kg"],
    ["words in a text object each", "BT 1 0 0 1 72 700 Tm (Payload) Tj ET q 0 g BT 1 0 0 1 130 700 Tm (is) Tj ET Q BT 150 700 Td (12 kg) Tj ET", "Payload is 12 kg"],
    ["a move beside a space", `${at} (Payload ) Tj 50 0 Td (is) Tj 12 0 Td ( ok) Tj ET`, "Payload is ok"],
    ["an empty string before the word", `${at} (a) Tj 50 0 Td () Tj (b) Tj ET`, "a b"],
    ["an image drawn between them", `${at} (a) Tj ET q 9 0 0 9 0 0 cm Q BT 90 720 Td (b) Tj ET`, "a b"],
    ["a sheared (oblique) font", "BT 1 0 0.2 1 72 700 Tm (a) Tj 9 0 Td (b) Tj 1 0 0 1 99 700 Tm (c) Tj ET", "a b c"],
    ["steps away and back, in decimals", `${at} (a) Tj 9 0.1 Td 9 0.2 Td 0 -0.3 Td (b) Tj ET`, "a b"],
    ["no move at all", `${at} (Man) Tj /F2 12 Tf (ual) Tj ET`, "Manual"],
  ])("one baseline is one line: %s", async (_label, content, expected) => {
    expect(await textOf(content)).toBe(expected);
  });

  it.each([
    ["Td", `${at} (a) Tj 0 -14 Td (b) Tj ET`],
    ["TD, and T* by the leading it set", `${at} (a) Tj 0 -14 TD (b) Tj ET`],
    ["Tm", "BT 1 0 0 1 72 700 Tm (a) Tj 1 0 0 1 72 686 Tm (b) Tj ET"],
    ["Td under a scaled Tm", "BT 12 0 0 12 72 700 Tm (a) Tj 0 -1.2 Td (b) Tj ET"],
    ["T* with no leading set", `${at} (a) Tj T* (b) Tj ET`],
    ["T* with no leading set, then a move along the line", `${at} (a) Tj T* 9 0 Td (b) Tj ET`],
    ["'", `${at} 14 TL (a) Tj (b) ' ET`],
    ['"', `${at} 14 TL (a) Tj 0 0 (b) " ET`],
    ["another text object", `${at} (a) Tj ET BT 72 706 Td (b) Tj ET`],
    ["a cm between them", `${at} (a) Tj ET 1 0 0 1 0 -14 cm BT 90 720 Td (b) Tj ET`],
    ["a Q that undoes a cm", `q 1 0 0 1 0 -14 cm ${at} (a) Tj ET Q BT 90 720 Td (b) Tj ET`],
    ["a rotation", "BT 1 0 0 1 72 700 Tm (a) Tj 0 1 -1 0 90 700 Tm (b) Tj ET"],
    ["a move along a rotated line", "BT 0 1 -1 0 72 700 Tm (a) Tj 9 0 Td (b) Tj ET"],
    ["text turned upside down", "BT 1 0 0 1 72 700 Tm (a) Tj -1 0 0 -1 90 700 Tm (b) Tj ET"],
    ["text drawn over the text before it", `${at} (a) Tj ET BT 72 720 Td (b) Tj ET`],
    ["a Tm with an operand missing", `${at} (a) Tj 1 0 0 1 720 Tm (b) Tj ET`],
    ["a Td whose number is no number", `${at} (a) Tj 9 --.- Td (b) Tj ET`],
  ])("a new baseline, or one that cannot be compared, is a new line: %s", async (_label, content) => {
    expect(await textOf(content)).toBe("a\nb");
  });

  it("follows the leading: a word placed on the baseline T* or ' moved to stays on that line", async () => {
    expect(await textOf(`${at} 14 TL (a) Tj T* (b) Tj ET BT 90 706 Td (c) Tj ET`)).toBe("a\nb c");
    expect(await textOf(`${at} (a) Tj 0 -14 TD (b) ' ET BT 90 692 Td (c) Tj ET`)).toBe("a\nb c");
    expect(await textOf(`${at} 14 TL q 99 TL Q (a) Tj (b) ' ET BT 90 706 Td (c) Tj ET`)).toBe("a\nb c");
  });

  it("past the graphics states kept, what a Q restores compares with nothing, and a flood of q is read", async () => {
    const nested = (depth: number): string => `${"q ".repeat(depth)}${at} (a) Tj ET Q BT 90 720 Td (b) Tj ET`;
    expect(await textOf(nested(512))).toBe("a b");
    expect(await textOf(nested(513))).toBe("a\nb");
    const flood = await onePage(nested(4_000_000), true);
    expect(flood).toMatchObject({ outcome: "extracted", notes: [], text: "a\nb" });
  });
});

describe("shown bytes are decoded by the encoding the document names (#650)", () => {
  const WIN = "/Encoding /WinAnsiEncoding";
  const MAC = "/Encoding /MacRomanEncoding";
  /** A page showing `shown`, its font dictionary holding `font`, with `objects` added to the file. */
  const shownWith = (font: string, shown: string, objects = ""): Uint8Array => {
    const content = `BT /F1 12 Tf 72 720 Td ${shown} Tj ET`;
    return pdfOf(
      CATALOG,
      TREE.replace(" 4 0 R", ""),
      pageObject(3, "5 0 R"),
      `5 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`,
      `7 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Synthetic ${font} >>\nendobj\n`,
      objects,
    );
  };
  const textOf = async (font: string, shown: string, objects = ""): Promise<string> => {
    const result = await extractPdfTextLayer(shownWith(font, shown, objects));
    expect(result).toMatchObject({ outcome: "extracted", notes: [] });
    return result.text;
  };
  const objectStream = async (inner: string, extra = ""): Promise<string> => {
    const data = latin1(await deflateZlib(ascii(`81 0 ${inner}`)));
    return `80 0 obj\n<< /Type /ObjStm /N 1 /First 5 /Length ${data.length} /Filter /FlateDecode${extra} >>\nstream\n${data}\nendstream\nendobj\n`;
  };

  it.each([
    ["WinAnsi", WIN, "(operator\\222s)", "operator\u2019s"],
    ["Mac Roman", MAC, "(operator\\325s)", "operator\u2019s"],
    ["WinAnsi in a hex string", WIN, "<9361949620>", "\u201Ca\u201D\u2013"],
    ["raw WinAnsi bytes", WIN, "(12 \x80 \xB1 5)", "12 \u20AC \u00B1 5"],
    ["Mac Roman fi and fl as two letters", MAC, "(\\336nal \\337ight)", "final flight"],
    ["Mac Roman bytes that are white space in Latin-1", MAC, "(\\240 note \\205)", "\u2020 note \u00D6"],
    ["an escaped name", "/Encoding /WinAnsi#45ncoding", "(operator\\222s)", "operator\u2019s"],
    ["the second hyphen of WinAnsi, a minus sign here", WIN, "(\\25520 \\260C, HX\\255300)", "-20 \u00B0C, HX-300"],
    ["a byte WinAnsi leaves undefined", WIN, "(a\\201b)", "a\uFFFDb"],
    ["a byte Mac Roman leaves undefined", MAC, "(a\\360b)", "a\uFFFDb"],
  ])("%s", async (_label, font, shown, expected) => {
    expect(await textOf(font, shown)).toBe(expected);
  });

  it.each([
    // PDF's WinAnsi shows a hyphen at 0xAD, where windows-1252 has the invisible soft hyphen.
    ["windows-1252", WIN, { 0x81: "\uFFFD", 0x8d: "\uFFFD", 0x8f: "\uFFFD", 0x90: "\uFFFD", 0x9d: "\uFFFD", 0xad: "-" }],
    // PDF's Mac Roman has the currency sign where Mac OS later put the euro, and no Apple logo.
    ["macintosh", MAC, { 0xdb: "\u00A4", 0xde: "fi", 0xdf: "fl", 0xf0: "\uFFFD" }],
  ] as [string, string, Record<number, string>][])("every byte from 0x80 agrees with the platform's %s, but for those named here", async (label, font, own) => {
    const bytes = Array.from({ length: 128 }, (_, i) => 0x80 + i);
    const hex = bytes.map((byte) => `${byte.toString(16)}7C`).join("");
    const expected = bytes.map((byte) => `${own[byte] ?? new TextDecoder(label).decode(Uint8Array.of(byte))}|`).join("");
    // Letters around it keep the page under the glyph-code check.
    expect(await textOf(font, `<41${hex}>`)).toBe(`A${expected}`);
  });

  it("reads the name from an object stream, as it does /Type0", async () => {
    expect(await textOf("", "(operator\\222s)", await objectStream(`<< /Type /Font ${WIN} >>`))).toBe("operator\u2019s");
  });

  it.each([
    ["both encodings", `${WIN} /Other ${MAC}`],
    ["/Differences", "/Encoding << /BaseEncoding /WinAnsiEncoding /Differences [12 /fi] >>"],
    ["/MacExpertEncoding", "/Encoding /MacExpertEncoding"],
    ["a /Type3 font", `/Kind /Type3 ${WIN}`],
    ["an escaped /Differences", "/Encoding << /Diff#65rences [12 /fi] >>"],
  ])("%s routes the document, plain ASCII or not", async (_label, font) => {
    expectRouted(await extractPdfTextLayer(shownWith(font, "(plain text)")), "undecoded_glyph_codes", "font_encoding_unsupported");
    // The same names in an object stream, the file itself naming nothing.
    const inside = await objectStream(`<< /Type /Font ${font} >>`);
    expectRouted(await extractPdfTextLayer(shownWith("", "(plain text)", inside)), "undecoded_glyph_codes", "font_encoding_unsupported");
  });

  it("one encoding in the file and the other in an object stream routes", async () => {
    const inside = await objectStream(`<< /Type /Font ${MAC} >>`);
    expectRouted(await extractPdfTextLayer(shownWith(WIN, "(plain text)", inside)), "undecoded_glyph_codes", "font_encoding_unsupported");
  });

  it.each([
    ["a high byte", "(operator\\222s)"],
    ["a TeX ligature, 0x0C", "(\\014ight)"],
    ["a TeX ligature at a carriage return, 0x0D", "(\\right)"],
    ["DEL", "(a\\177)"],
    ["a NUL", "(a\\000)"],
    ["a tab", "(a\tb)"],
  ])("with no encoding named, %s routes the document", async (_label, shown) => {
    expectRouted(await extractPdfTextLayer(shownWith("", shown)), "undecoded_glyph_codes", "font_encoding_unverified");
  });

  it("with no encoding named, plain ASCII is extracted, whatever strings it does not show hold", async () => {
    expect(await textOf("", "(\\222 not shown) /Span BDC ( !~) Tj T* (plain)")).toBe("!~\nplain");
  });

  it("an encoding named only in an object stream read after the pages is too late for other bytes, not for ASCII", async () => {
    // Past its share of the budget the stream is inflated after the pages, which were read without it.
    const late = await objectStream(`<< /Type /Font ${WIN} >>${" ".repeat(60_000)}`);
    const small = { maxDecompressedBytes: 100_000 };
    expect(await extractPdfTextLayer(shownWith("", "(plain)", late), small)).toMatchObject({ outcome: "extracted", text: "plain", notes: [] });
    expectRouted(await extractPdfTextLayer(shownWith("", "(operator\\222s)", late), small), "undecoded_glyph_codes", "font_encoding_unverified");
    const differences = await objectStream(`<< /Differences [12 /fi] >>${" ".repeat(60_000)}`);
    expectRouted(await extractPdfTextLayer(shownWith(WIN, "(plain)", differences), small), "undecoded_glyph_codes", "font_encoding_unsupported");
  });
});

describe("text drawn through a Form XObject routes the document (#651)", () => {
  const DIRECT = "BT /F1 12 Tf 72 720 Td (Page text.) Tj ET";
  const DRAWN = "q /Fm1 Do Q";
  const FORM_TEXT = "BT /F1 9 Tf (Form text.) Tj ET";
  const stream = (n: number, dict: string, data: string): string =>
    `${n} 0 obj\n<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n`;
  const form = (data: string, dict = "", n = 20): string => stream(n, `/Type /XObject /Subtype /Form /BBox [0 0 9 9]${dict}`, data);
  /** Two pages of these contents, with `objects` after them. */
  const twoPages = (first: string, second: string, ...objects: string[]): Uint8Array =>
    pdfOf(CATALOG, TREE, pageObject(3, "5 0 R"), pageObject(4, "6 0 R"), stream(5, "", first), stream(6, "", second), ...objects);
  const deflated = async (text: string): Promise<string> => latin1(await deflateZlib(ascii(text)));

  it.each([
    ["page two drawn through a form", DRAWN, form(FORM_TEXT)],
    ["a page with direct and form text", `${DIRECT} ${DRAWN}`, form(FORM_TEXT)],
    ["escaped names, and a dictionary past the 4,096-byte window", DRAWN, form(FORM_TEXT, ` /Pad (${"x".repeat(5_000)})`).replace("/Subtype /Form", "").replace(" /Length", " /Sub#74ype /F#6Frm /Length")],
    ["a form that draws the one with the text", DRAWN, form("/Fm2 Do") + form(FORM_TEXT, "", 21)],
    ["a filter this parser does not decode", DRAWN, form("no text here", " /Filter /LZWDecode")],
    ["data that does not inflate", DRAWN, form("not zlib", " /Filter /FlateDecode")],
    ["a /Length no endstream follows", DRAWN, form(`9 0 0 9 0 0 cm ${FORM_TEXT}`).replace(/\/Length \d+/, "/Length 9")],
    ["an inline image that never ends", DRAWN, form("BI /W 1 /H 1 ID x")],
    // Forms whose data cannot be found at all: they are as unreadable as one that does not inflate (#915 B1).
    ["no /Length and no endstream", DRAWN, form(FORM_TEXT).replace(/ \/Length \d+/, "").replace("endstream\n", "")],
    ["text holding endobj, after a stream object that has no endobj", DRAWN, stream(21, "", "0 0 9 9 re f").replace("endobj\n", "") + form("BT /F1 9 Tf (Form endobj text.) Tj ET")],
    ["a comment before a stream keyword nothing ends", DRAWN, form(FORM_TEXT).replace(/ \/Length \d+/, "").replace(">>\nstream", ">> % data\nstream").replace("endstream\n", "")],
    // §7.3.10: any value may be a reference, and what this one names is not looked up (#915 N1).
    ["an indirect /Subtype", DRAWN, form(FORM_TEXT).replace("/Subtype /Form", "/Subtype 21 0 R") + "21 0 obj\n/Form\nendobj\n"],
    ["an indirect /Subtype with an escaped key", DRAWN, form(FORM_TEXT).replace("/Subtype /Form", "/Sub#74ype 21 0 R") + "21 0 obj\n/Form\nendobj\n"],
  ])("%s", async (_label, content, objects) => {
    expectRouted(await extractPdfTextLayer(twoPages(DIRECT, content, objects)), "form_xobject_text");
  });

  it("a compressed form is inflated, and one with a predictor is not read", async () => {
    const data = await deflated(FORM_TEXT);
    expectRouted(await extractPdfTextLayer(twoPages(DIRECT, DRAWN, form(data, " /Filter /FlateDecode"))), "form_xobject_text");
    const blank = await deflated("0 0 9 9 re f");
    expect((await extractPdfTextLayer(twoPages(DIRECT, DRAWN, form(blank, " /Filter /FlateDecode")))).outcome).toBe("extracted");
    const predicted = form(blank, " /Filter /FlateDecode /DecodeParms << /Predictor 12 >>");
    expectRouted(await extractPdfTextLayer(twoPages(DIRECT, DRAWN, predicted)), "form_xobject_text");
  });

  it("a document whose every page is a form says so too", async () => {
    expectRouted(await extractPdfTextLayer(twoPages(DRAWN, DRAWN, form(FORM_TEXT))), "form_xobject_text");
  });

  it.each([
    ["a form without text", DRAWN, form("0 0 9 9 re f")],
    ["a form that shows an empty string", DRAWN, form("BT () Tj ET")],
    ["an image", "q 9 0 0 9 0 0 cm /Im1 Do Q", stream(20, "/Type /XObject /Subtype /Image /Width 1 /Height 1 /Filter /DCTDecode", "(Tj) Tj")],
    ["a form with text no page draws anything through", DIRECT, form(FORM_TEXT)],
    ["a Do inside a string", "BT (/Fm1 Do) Tj ET", form(FORM_TEXT)],
    ["a superseded revision of the form", DRAWN, form(FORM_TEXT) + form("0 0 9 9 re f")],
    ["an object that names /Form and is no stream", DRAWN, "20 0 obj\n<< /Subtype /Form >>\nendobj\n"],
    ["an object with an indirect /Subtype that is no stream", DRAWN, "20 0 obj\n<< /Subtype 21 0 R >>\nendobj\n21 0 obj\n/Link\nendobj\n"],
    ["a stream whose other entries are indirect", DRAWN, stream(20, "/Type /XObject /Subtype /Image /Width 21 0 R /Filter /DCTDecode", "(Tj) Tj")],
  ])("%s stays extracted", async (_label, content, objects) => {
    const result = await extractPdfTextLayer(twoPages(DIRECT, content, objects));
    expect(result).toMatchObject({ outcome: "extracted", notes: [] });
    expect(result.pages).toHaveLength(2);
    expect(result.pages[0]?.text).toBe("Page text.");
  });

  it("forms inflate out of the budget the pages left: one that does not fit counts as text", async () => {
    const blank = (n: number): Promise<string> => deflated(" ".repeat(60_000)).then((data) => form(data, " /Filter /FlateDecode", n));
    const bytes = twoPages(DIRECT, DRAWN, await blank(20), await blank(21));
    expect((await extractPdfTextLayer(bytes, { maxDecompressedBytes: 130_000 })).outcome).toBe("extracted");
    expectRouted(await extractPdfTextLayer(bytes, { maxDecompressedBytes: 100_000 }), "form_xobject_text");
    const page = await deflated(`${DRAWN}${" ".repeat(60_000)}`);
    const spent = pdfOf(CATALOG, TREE, pageObject(3, "5 0 R"), pageObject(4, "6 0 R"), stream(5, "", DIRECT), stream(6, "/Filter /FlateDecode", page), await blank(20));
    expect((await extractPdfTextLayer(spent, { maxDecompressedBytes: 130_000 })).outcome).toBe("extracted");
    expectRouted(await extractPdfTextLayer(spent, { maxDecompressedBytes: 100_000 }), "form_xobject_text");
  });

  it("an object stream inflated after the pages takes from the same budget", async () => {
    const inner = await deflated(`81 0 << /A 1 >>${" ".repeat(60_000)}`);
    const late = stream(80, "/Type /ObjStm /N 1 /First 5 /Filter /FlateDecode", inner);
    const blank = form(await deflated(" ".repeat(60_000)), " /Filter /FlateDecode");
    expect((await extractPdfTextLayer(twoPages(DIRECT, DRAWN, late, blank), { maxDecompressedBytes: 200_000 })).outcome).toBe("extracted");
    expectRouted(await extractPdfTextLayer(twoPages(DIRECT, DRAWN, late, blank), { maxDecompressedBytes: 100_000 }), "form_xobject_text");
  });

  it("reads at most 1,024 forms; one more counts as text", async () => {
    const forms = (count: number): string[] => Array.from({ length: count }, (_, i) => form("0 0 9 9 re f", "", 100 + i));
    expect((await extractPdfTextLayer(twoPages(DIRECT, DRAWN, ...forms(1_024)))).outcome).toBe("extracted");
    expectRouted(await extractPdfTextLayer(twoPages(DIRECT, DRAWN, ...forms(1_025))), "form_xobject_text");
  });
});

describe("a page whose content streams pass 16 MiB together goes to the local box (#614, #959, ADR-0026)", () => {
  const LIMIT = 4_096;
  const SHOWN = "BT /F1 12 Tf 72 720 Td (Torque limit is 12 Nm.) Tj ET";
  const sized = (size: number): string => SHOWN.padEnd(size, " ");
  const extract = async (sizes: readonly number[], compressed: boolean) =>
    extractPdfTextLayer(await buildSyntheticPdf({ pages: sizes.map((size) => ({ content: sized(size), compressed })) }), { maxPageStreamBytes: LIMIT });

  it("is 16 MiB, inside the 64 MiB total", () => {
    expect(DEFAULT_EXTRACTION_LIMITS).toMatchObject({ maxPageStreamBytes: 16 * 1024 * 1024, maxDecompressedBytes: 64 * 1024 * 1024 });
  });

  it.each([
    ["compressed", true],
    ["uncompressed", false],
  ])("reads a %s stream of exactly the limit and routes one byte more, with no pages", async (_label, compressed) => {
    expect(await extract([LIMIT, LIMIT], compressed)).toMatchObject({ outcome: "extracted", pages: [{ page: 1 }, { page: 2 }] });
    // The page before it was readable, and is not published without it.
    expect(await extract([SHOWN.length, LIMIT + 1], compressed)).toEqual({ outcome: "no_text_layer", pages: [], text: "", notes: ["page_stream_too_large", "no_text_layer"] });
  });

  it("still fails a document whose streams together pass the total", async () => {
    const bytes = await buildSyntheticPdf({ pages: [1, 2, 3].map(() => ({ content: sized(LIMIT), compressed: true })) });
    expect(await extractPdfTextLayer(bytes, { maxPageStreamBytes: LIMIT, maxDecompressedBytes: 2 * LIMIT + 1 })).toMatchObject({ outcome: "parse_failed", pages: [], notes: ["decompression_budget_exceeded"] });
  });

  const TOO_LARGE = { outcome: "no_text_layer", pages: [], text: "", notes: ["page_stream_too_large", "no_text_layer"] };
  const stream = (size: number, compressed: boolean): PdfPageSpec => ({ content: size < SHOWN.length ? " ".repeat(size) : sized(size), compressed });
  const HALF = LIMIT / 2;

  it.each([
    ["compressed", true, true],
    ["uncompressed", false, false],
    ["compressed, then uncompressed", true, false],
    ["uncompressed, then compressed", false, true],
  ])("reads two streams of exactly the limit together and routes one byte more: %s", async (_label, first, second) => {
    const extractPair = async (size: number) =>
      extractPdfTextLayer(await pdfOfStreams([stream(HALF, first), stream(size, second)], [[0, 1]]), { maxPageStreamBytes: LIMIT });
    expect(await extractPair(HALF)).toMatchObject({ outcome: "extracted", text: "Torque limit is 12 Nm.\nTorque limit is 12 Nm.", notes: [] });
    expect(await extractPair(HALF + 1)).toEqual(TOO_LARGE);
  });

  it.each([
    ["compressed", true],
    ["uncompressed", false],
  ])("after a stream that fills the limit, reads an empty %s one and routes one of a single byte", async (_label, compressed) => {
    const after = async (size: number) =>
      extractPdfTextLayer(await pdfOfStreams([stream(LIMIT, true), stream(size, compressed)], [[0, 1]]), { maxPageStreamBytes: LIMIT });
    expect(await after(0)).toMatchObject({ outcome: "extracted", notes: [] });
    expect(await after(1)).toEqual(TOO_LARGE);
  });

  it.each([
    ["compressed", true],
    ["uncompressed", false],
  ])("counts a %s stream each time the page lists it", async (_label, compressed) => {
    const listed = async (times: number) =>
      extractPdfTextLayer(await pdfOfStreams([stream(HALF, compressed)], [Array<number>(times).fill(0)]), { maxPageStreamBytes: LIMIT });
    expect(await listed(2)).toMatchObject({ outcome: "extracted", notes: [] });
    expect(await listed(3)).toEqual(TOO_LARGE);
  });

  it("does not add up the streams of different pages", async () => {
    const streams = Array.from({ length: 40 }, (_, i) => stream(HALF, i % 4 < 2));
    const pages = Array.from({ length: 20 }, (_, i) => [2 * i, 2 * i + 1]);
    const result = await extractPdfTextLayer(await pdfOfStreams(streams, pages), { maxPageStreamBytes: LIMIT });
    expect(result).toMatchObject({ outcome: "extracted", notes: [] });
    expect(result.pages).toHaveLength(20);
  });

  it("does not count a stream the page cannot join", async () => {
    const refused: PdfPageSpec = { content: " ".repeat(LIMIT), filters: ["LZWDecode"] };
    const bytes = await pdfOfStreams([refused, stream(LIMIT, true)], [[0, 1]]);
    expect(await extractPdfTextLayer(bytes, { maxPageStreamBytes: LIMIT })).toEqual({ ...TOO_LARGE, notes: ["unsupported_filter_lzwdecode", "no_text_layer"] });
  });

  it("names the limit that has less left when a stream passes both, and the total when they have the same", async () => {
    const bytes = await pdfOfStreams([stream(HALF, true), stream(LIMIT, true)], [[0, 1]]);
    const total = async (maxDecompressedBytes: number) => extractPdfTextLayer(bytes, { maxPageStreamBytes: LIMIT, maxDecompressedBytes });
    expect(await total(LIMIT + 1)).toEqual(TOO_LARGE);
    expect(await total(LIMIT)).toEqual({ outcome: "parse_failed", pages: [], text: "", notes: ["decompression_budget_exceeded"] });
  });
});

describe("a document whose words come out in pieces goes to the local box (#917)", () => {
  /** Each text after a `cm` of its own, as a Mac's "Save as PDF" writes it: where one ends is unknown, so each is a line. */
  const placed = (texts: readonly string[]): string =>
    texts.map((text, i) => `q 1 0 0 1 ${72 + (i % 40) * 11} ${720 - Math.floor(i / 40) * 14} cm BT /F1 1 Tf 12 0 0 12 0 0 Tm (${text}) Tj ET Q`).join("\n");
  const repeat = (count: number, ...texts: string[]): string[] => Array.from({ length: count }, (_, i) => texts[i % texts.length] as string);
  const PIECES = ["Pa", "yl", "oa", "d", "ca", "p", "ac", "it", "y,"];
  const WORDS = ["Payload", "capacity", "stays under 120 kg"];
  const ROUTED = { outcome: "no_text_layer", pages: [], text: "", notes: ["words_in_pieces", "no_text_layer"] };
  const expectKept = async (content: string, lines: number): Promise<void> => {
    const result = await onePage(content);
    expect(result).toMatchObject({ outcome: "extracted", notes: [] });
    expect(result.text.split("\n")).toHaveLength(lines);
  };

  it("routes the whole document, with a note of its own and no pages", async () => {
    const content = placed(repeat(200, ...PIECES));
    expect(await extractPdfTextLayer(await buildSyntheticPdf({ pages: [{ content }, { content, compressed: true }] }))).toEqual(ROUTED);
  });

  it("routes text cut the way a Mac's files are, with longer bits, digits and full stops between the pieces", async () => {
    // The opening of a real one, as the review of #936 gives it: 11 of these 21 lines are pieces beside a piece.
    const line = "\\251 2 0 2 6 Apple I nc . All rig h t s r e s e r v ed.".split(" ");
    expect(line).toHaveLength(21);
    expect(await onePage(placed(line))).toEqual(ROUTED);
    expect(await onePage(placed(repeat(630, ...line)))).toEqual(ROUTED);
  });

  it("two lines in five are pieces: routed; one fewer: kept", async () => {
    expect(await onePage(placed([...repeat(40, ...PIECES), ...repeat(60, ...WORDS)]))).toEqual(ROUTED);
    await expectKept(placed([...repeat(39, ...PIECES), ...repeat(61, ...WORDS)]), 100);
  });

  it("a piece counts only beside another: pairs do, single ones between longer lines do not", async () => {
    expect(await onePage(placed(repeat(200, "rig", "h", "t", "All", "Apple")))).toEqual(ROUTED);
    await expectKept(placed(repeat(200, "rig", "h", "All", "t")), 200);
  });

  it("a blank string between two pieces does not part them", async () => {
    expect(await onePage(placed(repeat(200, "h", " ", "t", "rig", " ")))).toEqual(ROUTED);
  });

  it("counts the lines of all pages together", async () => {
    const pages = (pieces: number) => [{ content: placed(repeat(pieces, ...PIECES)) }, { content: placed(repeat(100 - pieces, ...WORDS)) }];
    expect(await extractPdfTextLayer(await buildSyntheticPdf({ pages: pages(40) }))).toEqual(ROUTED);
    expect(await extractPdfTextLayer(await buildSyntheticPdf({ pages: pages(39) }))).toMatchObject({ outcome: "extracted", notes: [] });
  });

  it("20 lines are enough to judge by; 19 are not", async () => {
    expect(await onePage(placed(repeat(20, ...PIECES)))).toEqual(ROUTED);
    await expectKept(placed(repeat(19, ...PIECES)), 19);
  });

  it("a line of two characters is a piece; one of three is not", async () => {
    expect(await onePage(placed(repeat(40, "ab")))).toEqual(ROUTED);
    await expectKept(placed(repeat(40, "abc")), 40);
  });

  it("pieces at angles, whose places cannot be compared either, count too", async () => {
    const content = repeat(40, ...PIECES).map((text, i) => `BT /F1 12 Tf 0 1 -1 0 72 ${100 + i * 9} Tm (${text}) Tj ET`).join("\n");
    expect(await onePage(content)).toEqual(ROUTED);
  });

  it.each([
    ["ordinary text, each word placed on its own", repeat(200, ...WORDS)],
    ["a table of short numbers", Array.from({ length: 200 }, (_, i) => String((i * 7) % 100))],
    ["short numbers with signs, units and short headers", [..."NESW", ...repeat(200, "-4", "12", ".5", "7%", "3m", "12", "8", "0")]],
    ["a table where every number has a short unit beside it", repeat(200, "12", "kg")],
    ["a table with one yes/no column", repeat(200, "Check the aircraft", "Y", "Check the rotor", "N")],
    ["short codes that hold a digit", repeat(200, "A1", "B2", "C3")],
    ["ticks and dashes", repeat(200, "-", "*", "x-", "--")],
    ["a short document", ["To", "Al", "Re", "OK"]],
  ])("keeps %s", async (_label, texts) => {
    await expectKept(placed(texts), texts.length);
  });

  it("keeps a column of single letters whose lines are known to be lines", async () => {
    const letters = repeat(80, ..."ABCDEFGH");
    await expectKept(`BT /F1 12 Tf 14 TL 72 720 Td ${letters.map((letter) => `(${letter}) Tj T*`).join(" ")} ET`, 80);
    // As Word writes it: each line placed in a graphics state of its own, under one matrix.
    await expectKept(letters.map((letter, i) => `q BT /F1 12 Tf 1 0 0 1 72 ${2_000 - i * 14} Tm (${letter}) Tj ET Q`).join("\n"), 80);
  });

  it("a script written without spaces is never in pieces", () => {
    // Such a document names a composite font and goes to the local box for that; this rule must not add to it.
    expect(["\u6587", "\u6587\u5b57", "\u30ab\u30bf", "\u0e01"].map(isWordPiece)).toEqual([false, false, false, false]);
    expect(["a", "ab", " ab ", "e,", "\u00e9"].map(isWordPiece)).toEqual([true, true, true, true, true]);
    expect(["", " ", "abc", "1", "A1", "--"].map(isWordPiece)).toEqual([false, false, false, false, false, false]);
  });

  it("a document that routes for another reason keeps that reason", async () => {
    const form = "BT /F1 9 Tf (Form text.) Tj ET";
    const objects = `50 0 obj\n<< /Type /XObject /Subtype /Form /Length ${form.length} >>\nstream\n${form}\nendstream\nendobj\ntrailer`;
    const pdf = latin1(await buildSyntheticPdf({ pages: [{ content: `${placed(repeat(200, ...PIECES))} /Fm1 Do` }] }));
    expect((await extractPdfTextLayer(fromLatin1(pdf.replace("trailer", () => objects)))).notes).toEqual(["form_xobject_text", "no_text_layer"]);
  });
});
