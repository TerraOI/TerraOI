import { describe, expect, it } from "vitest";
import {
  detectPdfFeatures,
  hasFlateOutermost,
  hasNameToken,
  isFlateOnlyChain,
  parseFilterChain,
  parseObjectStreamHeader,
  readReferenceArray,
  readStream,
  scanObjects,
  sliceLatin1,
  unsupportedFilterNote,
  UNREADABLE_FILTER,
} from "./pdf-format";

// The `/Filter` parser pinned at its own level (T-112e): dictionary strings, not documents. ISO
// 32000-1 §7.4 (Table 6) spells the entry as a name *or* an array, and the array order is the
// decoding order — the first name is the outermost filter. Every case is synthetic structure.

describe("parseFilterChain", () => {
  it("reads both spellings, however they are spaced", () => {
    expect(parseFilterChain("<< /Length 5 >>")).toEqual([]);
    expect(parseFilterChain("<< /Length 5 /Filter /FlateDecode >>")).toEqual(["FlateDecode"]);
    expect(parseFilterChain("<< /Length 5/Filter/FlateDecode >>")).toEqual(["FlateDecode"]);
    expect(parseFilterChain("<< /Filter[/FlateDecode] >>")).toEqual(["FlateDecode"]);
    expect(parseFilterChain("<< /Filter [ /FlateDecode ] >>")).toEqual(["FlateDecode"]);
    expect(parseFilterChain("<< /Filter [ /ASCII85Decode\n/LZWDecode\t] >>")).toEqual(["ASCII85Decode", "LZWDecode"]);
  });

  it("never reads a longer key that merely starts with Filter, or a /Filter inside a string", () => {
    expect(parseFilterChain("<< /Filtering /FlateDecode >>")).toEqual([]);
    expect(parseFilterChain("<< /Title (/Filter /LZWDecode) >>")).toEqual([]);
    expect(parseFilterChain("<< /Title <abc/Filter/LZWDecode> >>")).toEqual([]);
    expect(parseFilterChain("<< /Title (/Filter /LZWDecode) /Filter /FlateDecode >>")).toEqual(["FlateDecode"]);
    expect(parseFilterChain("<< /Length 5 /Filter /FlateDecode /Length1 3 >>")).toEqual(["FlateDecode"]);
  });

  it("ignores a /Filter nested inside another dictionary and finds the stream's own entry", () => {
    // ISO 32000-1 §7.4.4: a parameter dictionary carries its *own* `/Filter` when it is itself
    // compressed (`DecodeParms << /Filter /Crypt >>`). A scan that does not count `<<`/`>>` depth
    // takes that nested name as the stream's chain, so a stream whose real chain is
    // `[/FlateDecode /ASCII85Decode]` reads as `[/FlateDecode]`: one hop inflated, the rest of the
    // chain never applied, and the bytes published as `extracted` with no note. The lead's
    // reproduction on #78, and the same fail-open class this PR exists to close.
    expect(parseFilterChain("<< /DecodeParms << /Filter /Crypt >> /Length 5 >>")).toEqual([]);
    expect(parseFilterChain("<< /DecodeParms << /Filter /Crypt >> /Length 5 /Filter /FlateDecode >>")).toEqual(["FlateDecode"]);
    expect(parseFilterChain("<< /Length 78 /DecodeParms << /Filter /FlateDecode >> /Filter [/FlateDecode /ASCII85Decode] >>")).toEqual([
      "FlateDecode",
      "ASCII85Decode",
    ]);
    expect(parseFilterChain("<< /Length 5 /Filter /FlateDecode /DecodeParms << /Filter /Crypt >> >>")).toEqual(["FlateDecode"]);
    expect(parseFilterChain("<< /DecodeParms << /Columns 7 >> /Filter /FlateDecode >>")).toEqual(["FlateDecode"]);
    // Two levels deep, and the decoy dictionary closed before the real key.
    expect(parseFilterChain("<< /DecodeParms << /X << /Filter /Crypt >> >> /Filter /LZWDecode >>")).toEqual(["LZWDecode"]);
    // A decoy that is the only `/Filter` in the object says nothing about this stream: the payload is
    // read as stored, which is the same answer as `<< /Length 5 >>`.
    expect(isFlateOnlyChain(parseFilterChain("<< /DecodeParms << /Filter /FlateDecode >> /Length 5 >>"))).toBe(false);
  });

  it("reads a % comment as a comment: a /Filter inside one is not a key", () => {
    // PDF 32000-1 §7.2.2: a comment runs from `%` to the end of the line and is not tokens. Skipping
    // literal and hex strings without skipping comments is the same mistake one character over.
    expect(parseFilterChain("<< /Length 4 % /Filter /FlateDecode\n >>")).toEqual([]);
    expect(parseFilterChain("<< /Length 4 % /Filter /FlateDecode\n /Filter /LZWDecode >>")).toEqual(["LZWDecode"]);
    expect(parseFilterChain("<< /Filter /FlateDecode % /DecodeParms << /Filter /Crypt >>\n >>")).toEqual(["FlateDecode"]);
    // The same rule inside a `/Filter` array: a name written in a comment is not one of this stream's
    // filters. Left unhandled, a comment would grow the chain and refuse (or un-meter) a stream that
    // is really single-filter — the benign direction, but the same mistake.
    expect(parseFilterChain("<< /Filter [ /FlateDecode % phantom /LZWDecode\n ] >>")).toEqual(["FlateDecode"]);
    expect(isFlateOnlyChain(parseFilterChain("<< /Filter [ /FlateDecode % phantom /LZWDecode\n ] >>"))).toBe(true);
    // A comment before the value is already legal and stays legal (the value reader skips it).
    expect(parseFilterChain("<< /Filter % leading comment\n /FlateDecode >>")).toEqual(["FlateDecode"]);
  });

  it("fails closed when /Filter is present but its value cannot be read", () => {
    // Every entry is a value a real generator would not write, and all four are fail-open if the
    // reader treats "I could not read it" as "there is no filter": the payload would be published as
    // stored text. `/Filter << … >>` is a dictionary where a name or array belongs.
    for (const dict of ["<< /Filter [] >>", "<< /Filter / >>", "<< /Filter 12 0 R >>", "<< /Filter << /K -1 >> >>"]) {
      const chain = parseFilterChain(dict);
      expect(chain).toEqual([UNREADABLE_FILTER]);
      expect(isFlateOnlyChain(chain)).toBe(false);
      expect(hasFlateOutermost(chain)).toBe(false);
      expect(unsupportedFilterNote(chain)).toBe("unsupported_filter_unparsed");
    }
  });

  it("refuses a dictionary that never closes instead of reading it as an unfiltered stream", () => {
    // The third sibling of the same rule. An unclosed nested dictionary hides the stream's own keys,
    // and `[]` means "no `/Filter`: stored as written", so the extractor would append whatever the
    // payload holds as text. A dictionary that does not balance has no readable keys at all, so it
    // reports the unreadable sentinel and every caller refuses it — fail closed, with a note.
    expect(parseFilterChain("<< /DecodeParms << /Filter /Crypt")).toEqual([UNREADABLE_FILTER]);
    expect(parseFilterChain("<< /DecodeParms << /K -1")).toEqual([UNREADABLE_FILTER]);
    expect(unsupportedFilterNote(parseFilterChain("<< /DecodeParms << /K -1"))).toBe("unsupported_filter_unparsed");
    expect(hasFlateOutermost(parseFilterChain("<< /DecodeParms << /K -1"))).toBe(false);
    // Balanced dictionaries keep their old answers: no `/Filter` is genuinely unfiltered, and the
    // dictionary's own `>>` ends the scan.
    expect(parseFilterChain("<< /Length 5 >>")).toEqual([]);
    expect(parseFilterChain("<< /Length 5 >> \n")).toEqual([]);
  });

  it("caps a hostile chain and every name, and meters only the outer hop", () => {
    const nine = ["RunLengthDecode", "LZWDecode", "DCTDecode", "JPXDecode", "CCITTFaxDecode", "JBIG2Decode", "Crypt", "FlateDecode", "Tail"];
    expect(parseFilterChain(`<< /Filter [${nine.map((name) => `/${name}`).join(" ")}] >>`)).toEqual(nine.slice(0, 8));
    expect(unsupportedFilterNote(nine)).toBe("unsupported_filter_chain_runlengthdecode_lzwdecode_dctdecode");
    expect(parseFilterChain(`<< /Filter /${"F".repeat(400)} >>`)).toEqual(["F".repeat(32)]);
    expect(isFlateOnlyChain(["FlateDecode"])).toBe(true);
    expect(isFlateOnlyChain(["FlateDecode", "ASCII85Decode"])).toBe(false);
    expect(hasFlateOutermost(["FlateDecode", "ASCII85Decode"])).toBe(true); // stored bytes are zlib
    expect(hasFlateOutermost(["ASCII85Decode", "FlateDecode"])).toBe(false); // ASCII85 text of zlib
    expect(hasFlateOutermost([])).toBe(false);
    expect(parseFilterChain("<< /Filter /Fl >>")).toEqual(["Fl"]); // PDF 1.1 alias: refused, not guessed
    expect(unsupportedFilterNote(["Fl"])).toBe("unsupported_filter_fl");
  });
});

describe("hasNameToken", () => {
  const has = (text: string): boolean => hasNameToken(new TextEncoder().encode(text), "Type0");

  it("finds the name however it is spaced or escaped (ISO 32000-1 §7.3.5)", () => {
    expect(has("<< /Subtype /Type0 >>")).toBe(true);
    expect(has("<</Subtype/Type0/Encoding/Identity-H>>")).toBe(true);
    expect(has("/Subtype /Type#30")).toBe(true);
    expect(has("/Subtype /#54#79#70#65#30\n")).toBe(true);
  });

  it("never matches a longer name, a different name or a broken escape", () => {
    expect(has("/Subtype /CIDFontType0")).toBe(false);
    expect(has("/Subtype /Type0C")).toBe(false);
    expect(has("/Subtype /Type1 /Type")).toBe(false);
    expect(has("/Type#3")).toBe(false);
    expect(has("Type0")).toBe(false);
  });
});

describe("detectPdfFeatures", () => {
  const detect = (text: string): string[] => [...detectPdfFeatures(new TextEncoder().encode(text))].sort();

  it("finds each token anywhere, as a substring, first and last byte included", () => {
    expect(detect("/Encrypt")).toEqual(["encrypted"]);
    expect(detect("<< /OpenAction 5 0 R >>")).toEqual(["active_content"]);
    expect(detect("x/AA ")).toEqual(["active_content"]);
    expect(detect("/JavaScriptX /Filespec")).toEqual(["active_content", "embedded_files"]);
    expect(detect("/EmbeddedFiles /XFA /Encrypt")).toEqual(["active_content", "embedded_files", "encrypted"]);
    // Two tokens sharing a first two bytes (`/E`): both are tried at the same offset.
    expect(detect("/EmbeddedFile")).toEqual(["embedded_files"]);
  });

  it("misses a token cut by the end, another spelling, or one with no trailing space where it needs one", () => {
    expect(detect("/Launc")).toEqual([]);
    expect(detect("/launch /javascript")).toEqual([]);
    expect(detect("/AA")).toEqual([]);
    expect(detect("/")).toEqual([]);
    expect(detect("")).toEqual([]);
  });
});

describe("readReferenceArray", () => {
  // An indirect `/Contents` array (ISO 32000-1 §7.7.3.3): the object's whole body is the array.
  const read = (body: string): number[] | null => {
    const bytes = new TextEncoder().encode(`9 0 obj\n${body}\nendobj\n10 0 obj\n[11 0 R]\nendobj\n`);
    const span = scanObjects(bytes, 10).spans[0];
    if (!span) throw new Error("fixture has no object");
    return readReferenceArray(bytes, span);
  };

  it("reads the references in order, however they are spaced", () => {
    expect(read("[6 0 R 7 0 R]")).toEqual([6, 7]);
    expect(read(" \r\n[ 6 0 R\n7 0 R ]")).toEqual([6, 7]);
    expect(read("[]")).toEqual([]);
    expect(read("[16 0 R 120 0 R]")).toEqual([16, 120]);
  });

  it("is null for any other body", () => {
    expect(read("<< /Type /XObject >>")).toBeNull();
    expect(read("[6 0 R null]")).toBeNull();
    // Unclosed. Null either way, so the cut at the object's end is guarded by the timing test on
    // unclosed arrays in pdf-text-extract.test.ts, not here.
    expect(read("[6 0 R")).toBeNull();
  });
});

// ISO 32000-1 §7.5.7: an object stream's header is `/N` pairs of an object number and an offset from
// `/First`. Anything that does not parse cleanly is unreadable (null), never a partial index.
describe("parseObjectStreamHeader", () => {
  const bytes = (text: string): Uint8Array => Uint8Array.from(text, (ch) => ch.charCodeAt(0));
  const HEADER = "10 0 11 5 12 9 ";
  const DATA = bytes(`${HEADER}<<a>>[1 ]true`);

  it("slices each body up to the next one's start, the last to the end", () => {
    expect(parseObjectStreamHeader(DATA, HEADER.length, 3)).toEqual([
      { objectNumber: 10, start: 15, end: 20 },
      { objectNumber: 11, start: 20, end: 24 },
      { objectNumber: 12, start: 24, end: 28 },
    ]);
  });

  it("takes any §7.2.2 whitespace, NUL included, and an empty header for /N 0", () => {
    expect(parseObjectStreamHeader(bytes("10\t0\r\n11\x005\f12 9\n<<a>>[1 ]true"), 15, 3)).toHaveLength(3);
    expect(parseObjectStreamHeader(bytes("<<a>>"), 0, 0)).toEqual([]);
  });

  it.each([
    ["fewer pairs than /N", DATA, HEADER.length, 4],
    ["more pairs than /N", DATA, HEADER.length, 2],
    // /N 1 matches the one complete pair: only the dangling 11 makes it null.
    ["an object number with no offset", bytes("10 0 11 <<a>>"), 8, 1],
    ["offsets that repeat", bytes("10 0 11 0 <<a>>"), 10, 2],
    ["offsets that go backwards", bytes("10 5 11 0 <<a>>xxxxx"), 10, 2],
    ["an offset past the data", bytes("10 0 11 99 <<a>>"), 11, 2],
    ["a sign", bytes("10 0 -11 5 <<a>>xxxxx"), 11, 2],
    ["a comment", bytes("10 0 %c\n11 5 <<a>>xxxxx"), 14, 2],
    ["an integer past 2^31", bytes("99999999999 0 <<a>>"), 14, 1],
    ["a /First past the data", bytes("10 0 "), 6, 1],
    ["a negative /First", DATA, -1, 3],
    ["a /N that is not an integer", DATA, HEADER.length, 2.5],
  ])("is null for %s", (_label, data, first, n) => {
    expect(parseObjectStreamHeader(data, first, n)).toBeNull();
  });
});

// Where an indirect object ends, with no xref to say (ISO 32000-1 §7.3.8, §7.3.10). Every case is
// synthetic structure; the shapes are the ones real writers and hostile files produce.
describe("scanObjects", () => {
  // About 50x what these shapes take: a regression to one search per object running to the end of
  // the file blows through it, CI jitter does not.
  const TIMING_LIMIT_MS = 750;
  const bytesOf = (text: string): Uint8Array => Uint8Array.from(text, (ch) => ch.charCodeAt(0));
  const scan = (text: string) => {
    const bytes = bytesOf(text);
    const result = scanObjects(bytes, 100);
    const body = (index: number): string => {
      const span = result.spans[index];
      if (!span) throw new Error(`no span ${index}`);
      return sliceLatin1(bytes, span.bodyStart, span.bodyEnd);
    };
    // As every caller reads a stream: cut at its span.
    const data = (index: number): string | null => {
      const span = result.spans[index];
      if (!span) throw new Error(`no span ${index}`);
      const stream = readStream(bytes.subarray(0, span.bodyEnd), span);
      return stream ? sliceLatin1(stream.data, 0, stream.data.length) : null;
    };
    return { numbers: result.spans.map((span) => span.objectNumber), truncated: result.truncated, body, data };
  };
  const PAGES = "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n";

  it("a stream whose writer left out endobj ends after the endstream its direct /Length places, and the next object is its own", () => {
    // One writer's stream objects end `endstream` and the next header. Searching on for an `endobj`
    // took the next object (here the page tree) into the stream.
    const result = scan(`1 0 obj\n<< /Length 5 >>\nstream\nHello\nendstream\n${PAGES}3 0 obj\n<< /Length 3 >>\nstream\nabc\nendstream\n`);
    expect(result.numbers).toEqual([1, 2, 3]);
    expect(result.body(0)).toBe("\n<< /Length 5 >>\nstream\nHello\nendstream");
    expect(result.data(0)).toBe("Hello");
    expect(result.body(1)).toBe("\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\n");
    expect(result.data(2)).toBe("abc");
    expect(result.truncated).toBe(false);
  });

  it("a direct /Length followed by CR LF and more whitespace before endstream still ends a stream with no endobj just after endstream", () => {
    const result = scan(`1 0 obj\n<< /Length 5 >>\nstream\nHello\r\n          endstream\n${PAGES}`);
    expect(result.numbers).toEqual([1, 2]);
    expect(result.body(0)).toBe("\n<< /Length 5 >>\nstream\nHello\r\n          endstream");
    expect(result.data(0)).toBe("Hello");
  });

  it.each([
    ["an indirect /Length", "/Length 9 0 R"],
    ["no /Length", ""],
    ["a direct /Length past the end of the file", "/Length 99999"],
  ])("with %s, the first endstream may be data: a stream with no endobj after it runs to the next endobj, and the bytes in between are never scanned for objects", (_label, length) => {
    // No /Length places this endstream, so the scan cannot tell it from the word inside the data:
    // the object ends where it always did (the page tree goes into it, and the document routes).
    const result = scan(`1 0 obj\n<< ${length} >>\nstream\nHello\nendstream\n${PAGES}3 0 obj\n<< /Length 3 >>\nstream\nabc\nendstream\n`);
    expect(result.numbers).toEqual([1, 3]);
    expect(result.body(0)).toBe(`\n<< ${length} >>\nstream\nHello\nendstream\n${PAGES.slice(0, -"endobj\n".length)}`);
    expect(result.data(0)).toBe("Hello");
    expect(result.data(1)).toBe("abc");
  });

  it("a header-shaped run after an endstream inside data with no usable /Length is data, not a later revision of an object", () => {
    const fake = "4 0 obj\n<< >>\nstream\nBT (FAKE) Tj ET\nendstream yy\n";
    const result = scan(`4 0 obj\n<< /Length 9 >>\nstream\n(REAL) Tj\nendstream\nendobj\n7 0 obj\n<< /Length 8 0 R >>\nstream\nxx endstream\n${fake}endstream\nendobj\n`);
    expect(result.numbers).toEqual([4, 7]);
    expect(result.data(0)).toBe("(REAL) Tj");
  });

  it("endobj after endstream is the object's, across any whitespace", () => {
    const result = scan(`1 0 obj\n<< /Length 5 >>\nstream\nHello\nendstream \r\n\t endobj\n${PAGES}`);
    expect(result.numbers).toEqual([1, 2]);
    expect(result.body(0)).toBe("\n<< /Length 5 >>\nstream\nHello\nendstream \r\n\t ");
  });

  it.each([
    ["too long, past the end of the file, so the data runs to endstream", 99_999],
    ["too short, so the object runs to the endobj after its declared end", 2],
  ])("a direct /Length %s: the next object is its own", (_label, length) => {
    const filler = `9 0 obj\n(${"x".repeat(200)})\nendobj\n`;
    const result = scan(`1 0 obj\n<< /Length ${length} >>\nstream\nHello, world\nendstream\nendobj\n${PAGES}${filler}`);
    expect(result.numbers).toEqual([1, 2, 9]);
    expect(result.body(0)).toBe(`\n<< /Length ${length} >>\nstream\nHello, world\nendstream\n`);
    expect(result.body(1)).toBe("\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\n");
  });

  it("a direct /Length that fits but runs past this object's endobj takes the objects up to the endobj after its declared end", () => {
    // A known limit: no endstream follows the declared end, so the object runs on to the first endobj
    // at or after it, here the filler's, and the page tree goes into it. Letting the data run to the
    // first endstream instead would keep the page tree, but it lets a stream end before bytes a
    // reader going by /Length takes as its data, or run on over objects after that endobj.
    const filler = `9 0 obj\n(${"x".repeat(200)})\nendobj\n`;
    const result = scan(`1 0 obj\n<< /Length 120 >>\nstream\nHello, world\nendstream\nendobj\n${PAGES}${filler}`);
    expect(result.numbers).toEqual([1]);
    expect(result.body(0)).toBe(`\n<< /Length 120 >>\nstream\nHello, world\nendstream\nendobj\n${PAGES}${filler.slice(0, -"endobj\n".length)}`);
  });

  it("a direct /Length that fits with no endstream after it ends at the first endobj after its declared end, even one past an endstream or endobj inside the data", () => {
    const content = "ab endobj cd endstream ef";
    const result = scan(`1 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendobj\n${PAGES}`);
    expect(result.numbers).toEqual([1, 2]);
    expect(result.body(0)).toBe(`\n<< /Length ${content.length} >>\nstream\n${content}\n`);
    expect(result.data(0)).toBe(content);
  });

  it.each([
    ["LF", "\n"],
    ["CR LF", "\r\n"],
    ["CR", "\r"],
    ["no EOL (a /Length that counts it)", ""],
    ["CR LF and a space", "\r\n "],
    ["64 whitespace bytes, the most allowed", "\r\n".repeat(32)],
  ])("a /Length that endstream follows (after %s) is trusted, so endstream and endobj in the data are data", (_label, eol) => {
    const content = "BT (endstream endobj 7 0 obj) Tj ET\nendstream\nendobj\n";
    const result = scan(`1 0 obj\n<< /Length ${content.length} >>\nstream\n${content}${eol}endstream\nendobj\n${PAGES}`);
    expect(result.numbers).toEqual([1, 2]);
    expect(result.data(0)).toBe(content);
  });

  it("a /Length with more than 64 whitespace bytes before endstream does not place endstream: the object runs to the endobj after its declared end", () => {
    // The endstream and endobj inside the data are passed over all the same, by the declared end.
    const content = "BT (x) Tj ET\nendstream\nendobj\n";
    const result = scan(`1 0 obj\n<< /Length ${content.length} >>\nstream\n${content}${" ".repeat(65)}endstream\nendobj\n${PAGES}`);
    expect(result.numbers).toEqual([1, 2]);
    expect(result.body(0)).toBe(`\n<< /Length ${content.length} >>\nstream\n${content}${" ".repeat(65)}endstream\n`);
    expect(result.data(0)).toBe(content);
  });

  it("a /Length with more than 64 whitespace bytes before endstream and no endobj after takes the next object, as a wrong /Length does", () => {
    const result = scan(`1 0 obj\n<< /Length 3 >>\nstream\nabc${" ".repeat(65)}endstream\n${PAGES}`);
    expect(result.numbers).toEqual([1]);
  });

  it.each([
    ["no stream", "\n<< /A 1 >>\n", "\n<< /A 1 >>\n", null],
    ["a stream whose direct /Length ends before the next endobj", "\n<< /Length 2 >>\nstream\nxx\nendstream\n", "\n<< /Length 2 >>\nstream\nxx\nendstream\n", "xx"],
    // Data the next endobj cuts is never handed out: the object ends before `stream`.
    ["no /Length, so its data runs to the next stream's endstream", "\n<< >>\nstream\nxx\n", "\n<< >>\n", null],
    ["a direct /Length past the next endobj", "\n<< /Length 40 >>\nstream\nxx\n", "\n<< /Length 40 >>\n", null],
  ])("an object found after a stream whose writer left out endobj (%s) ends by the next endobj at the latest: the object after it is its own", (_label, middle, body, data) => {
    // Without endobj, the stream ends just after endstream, and the scan reads on from there. Up to
    // the next endobj, those bytes would otherwise have stayed in the stream's object: no object
    // found there runs past that endobj, so object 6 is still read where it was.
    const result = scan(`4 0 obj\n<< /Length 3 >>\nstream\nabc\nendstream\n9 0 obj${middle}endobj\n6 0 obj\n<< /Length 3 >>\nstream\ndef\nendstream\nendobj\n`);
    expect(result.numbers).toEqual([4, 9, 6]);
    expect(result.body(1)).toBe(body);
    expect(result.data(1)).toBe(data);
    expect(result.data(0)).toBe("abc");
    expect(result.data(2)).toBe("def");
    expect(result.truncated).toBe(false);
  });

  it.each([
    ["a byte that is no header", "x\n"],
    ["a comment", "%c\n"],
  ])("the bound a missing endobj sets is gone once the scan passes it, also past %s in front of that endobj", (_label, junk) => {
    // The `obj` inside that endobj is read as a keyword and skipped; the bound was kept past it, so the
    // next stream with no endobj set none of its own, and object 3 (no endstream after its /Length)
    // ran on over object 4.
    const result = scan(`1 0 obj\n<< /Length 3 >>\nstream\nabc\nendstream\n${junk}endobj\n2 0 obj\n<< /Length 3 >>\nstream\ndef\nendstream\n3 0 obj\n<< /Length 25 >>\nstream\nabc\nendstream endobj\n4 0 obj 1 endobj\n%%EOF\n`);
    expect(result.numbers).toEqual([1, 2, 3, 4]);
    expect(result.body(2)).toBe("\n<< /Length 25 >>\n");
    expect(result.body(3)).toBe(" 1 ");
  });

  it("the data of a stream the bound cuts is not scanned for objects: the scan resumes after the bound", () => {
    // Object 9's data runs to object 6's endstream, past the endobj that bounds it, so it ends before
    // `stream`; the header-shaped run in its data is data.
    const result = scan(`4 0 obj\n<< /Length 3 >>\nstream\nabc\nendstream\n9 0 obj\n<< >>\nstream\n5 0 obj\n<< /A 1 >>\nendobj\n6 0 obj\n<< /Length 3 >>\nstream\ndef\nendstream\nendobj\n`);
    expect(result.numbers).toEqual([4, 9, 6]);
    expect(result.body(1)).toBe("\n<< >>\n");
    expect(result.data(2)).toBe("def");
  });

  it("the bound a missing endobj sets is the endobj after its endstream, not one inside its data", () => {
    // Object 9 has no /Length, so its data runs to object 6's endstream, past that endobj: it is cut
    // there, and object 6 is still read.
    const result = scan(`4 0 obj\n<< /Length 12 >>\nstream\nab endobj cd\nendstream\n9 0 obj\n<< >>\nstream\nxx\nendobj\n6 0 obj\n<< /Length 3 >>\nstream\ndef\nendstream\nendobj\n`);
    expect(result.numbers).toEqual([4, 9, 6]);
    expect(result.data(0)).toBe("ab endobj cd");
    expect(result.data(2)).toBe("def");
  });

  it("inside the bound a missing endobj sets, a stream whose /Length runs past the file still ends at its own endstream: only a /Length that fits can cross the bound", () => {
    // Object 1 leaves out endobj, so the bound is object 2's endobj. Object 2's /Length does not fit
    // the file, so its data runs to its first endstream, which lies inside the bound: it keeps its
    // stream. Treating any finite /Length as crossing the bound cut the stream out of the object.
    const result = scan("1 0 obj\n<< /Length 3 >>\nstream\nabc\nendstream\n2 0 obj\n<< /Length 99999 >>\nstream\nxyz\nendstream\nendobj\n");
    expect(result.numbers).toEqual([1, 2]);
    expect(result.data(0)).toBe("abc");
    expect(result.body(1)).toBe("\n<< /Length 99999 >>\nstream\nxyz\nendstream\n");
    expect(result.data(1)).toBe("xyz");
  });

  it("an object whose header ends the file, after a stream with no endobj and no endobj after it, does not truncate the scan", () => {
    const result = scan("%PDF-1.7\n1 0 obj << /Length 1 >> stream\nx\nendstream\n%%EOF\n2 0 obj");
    expect(result.numbers).toEqual([1, 2]);
    expect(result.body(1)).toBe("");
    expect(result.truncated).toBe(false);
  });

  it("each stream whose writer left out endobj bounds the objects found after it, not only the first", () => {
    const group = (n: number): string =>
      `${n} 0 obj\n<< /Length 3 >>\nstream\nabc\nendstream\n${n + 5} 0 obj\n<< >>\nstream\nxx\nendobj\n${n + 2} 0 obj\n<< /Length 3 >>\nstream\ndef\nendstream\nendobj\n`;
    const result = scan(`${group(4)}${group(14)}`);
    expect(result.numbers).toEqual([4, 9, 6, 14, 19, 16]);
    expect(result.data(5)).toBe("def");
  });

  it("an object found after a stream whose writer left out endobj, with no endobj anywhere after, runs to the end of the file without truncating the scan", () => {
    const result = scan(`4 0 obj\n<< /Length 3 >>\nstream\nabc\nendstream\n9 0 obj\n<< /A 1 >>\ntrailer\n`);
    expect(result.numbers).toEqual([4, 9]);
    expect(result.body(1)).toBe("\n<< /A 1 >>\ntrailer\n");
    expect(result.truncated).toBe(false);
  });

  it("a stream that never writes endstream ends at its first endobj after its declared end, and only a /Length that fits reads it", () => {
    // No `endstream` anywhere after the data: the scan cannot place the data's end, so it takes the
    // first `endobj` after a `/Length` that fits (after `stream` without one) and goes on. `readStream`
    // reads such a stream only by that `/Length` (and the capture validator meters that); without one
    // it is no stream at all, so nothing inflates it.
    const result = scan(
      "1 0 obj\n<< /Filter /FlateDecode >>\nstream\nxyz\nendobj\n2 0 obj\n<< /Length 3 >>\nstream\nabc\nendobj\n3 0 obj\n<< /Type /Catalog >>\nendobj\n",
    );
    expect(result.numbers).toEqual([1, 2, 3]);
    expect(result.body(0)).toBe("\n<< /Filter /FlateDecode >>\nstream\nxyz\n");
    expect(result.data(0)).toBeNull();
    expect(result.data(1)).toBe("abc");
    expect(result.body(2)).toBe("\n<< /Type /Catalog >>\n");
  });

  it("an object with no stream and no endobj ends at the next object's header", () => {
    const result = scan(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\n${PAGES}4 0 obj\n<< /A 1 >>5 0 obj\n<< /B 2 >>\nendobj\n`);
    expect(result.numbers).toEqual([1, 2, 4, 5]);
    expect(result.body(0)).toBe("\n<< /Type /Catalog /Pages 2 0 R >>\n");
    expect(result.body(2)).toBe("\n<< /A 1 >>");
    expect(result.body(3)).toBe("\n<< /B 2 >>\n");
  });

  // In an object with no stream. Up to the open dictionary, each header sits inside a token at the
  // top level, so only the token rule keeps it from cutting the object; from there on, inside an open
  // dictionary or array, the depth rule does.
  it.each([
    ["a literal string", "(see 2 0 obj)"],
    ["a nested literal string with an escaped parenthesis", String.raw`(a (b) \) 2 0 obj)`],
    ["a hex string", "<2 0 obj>"],
    ["a comment", "1 % 2 0 obj\n"],
    ["a name with an escape", "/A#202 0 obj"],
    ["a string where the number should be", "(x) 0 obj"],
    ["a token that only starts with obj", "2 0 objx"],
    ["an open dictionary", "<< /A 2 0 obj >>"],
    ["an open array", "[ 2 0 obj ]"],
    ["an open dictionary after a stray ]", "<< /A ] 2 0 obj >>"],
    ["an open array after a stray >>", "[ >> 2 0 obj ]"],
    ["a dictionary opened after a stray >>", ">> << /A 2 0 obj >>"],
    ["an array opened after a stray ]", "] [ 2 0 obj ]"],
  ])("a header inside %s is data: the object still ends at its endobj", (_label, value) => {
    const result = scan(`1 0 obj\n${value}\nendobj\n${PAGES}`);
    expect(result.numbers).toEqual([1, 2]);
    expect(result.body(0)).toBe(`\n${value}\n`);
  });

  it.each([
    ["a comment ended by a lone CR", "\n1 % note\r"],
    ["a closed dictionary and array", "\n<< /A [1 << /B 2 >>] >> "],
    ["a stray closer at the top level", "\n<< /A 1 >> ] >> "],
    ["a closed literal string with nesting and an escape", "\n(a (b) \\) c) "],
    ["a closed hex string", "\n<AB> "],
    ["nothing: the header follows obj directly", ""],
  ])("a header after %s ends the object", (_label, value) => {
    const result = scan(`1 0 obj${value}2 0 obj\n<< /Type /Pages >>\nendobj\n`);
    expect(result.numbers).toEqual([1, 2]);
    expect(result.body(0)).toBe(value);
    expect(result.body(1)).toBe("\n<< /Type /Pages >>\n");
  });

  // A stream's dictionary is never cut at a header, wherever the header sits: which `<< >>` owns the
  // stream is a reader's call, and a cut that guessed wrong hands a filtered stream to a filter-less
  // "object 99" that capture does not meter, while a reader going by the xref keeps /Filter (or /F)
  // and inflates it.
  it.each([
    ["a direct /Length", "<< /Filter /FlateDecode /Length 3 99 0 obj >>"],
    ["no /Length", "<< /Filter /FlateDecode 99 0 obj >>"],
    ["an array", "<< /Filter /FlateDecode /DecodeParms [ 99 0 obj ] /Length 3 >>"],
    ["a nested dictionary", "<< /Filter /FlateDecode /DecodeParms << /X 99 0 obj >> /Length 3 >>"],
    ["a stray ] first", "<< /Filter /FlateDecode /Length 3 ] 99 0 obj >>"],
    ["a stray >> inside an array first", "<< /Filter /FlateDecode /K [ >> 99 0 obj ] /Length 3 >>"],
    ["a stray >> before it opens", ">> << /Filter /FlateDecode 99 0 obj >>"],
    // `/Foo` has no value: a lenient reader takes the `>>` after it as the value and reads on.
    ["a key with no value first, then /Length", "<< /Filter /FlateDecode /Foo >>\n99 0 obj\n/Length 3 >>"],
    ["a key with no value first, and no /Length", "<< /Filter /FlateDecode /Foo >>\n99 0 obj\n>>"],
    ["/F, the abbreviation, and a key with no value", "<< /F /FlateDecode /Foo >>\n99 0 obj\n/Length 3 >>"],
    ["/Filter spelled with an escape, and a key with no value", "<< /Fil#74er /FlateDecode /Foo >>\n99 0 obj\n/Length 3 >>"],
    // Read with no dangling key, object 4 is a plain dictionary and the stream is object 99's, which
    // declares no filter (pdf.js, MuPDF and PDFium read it so). Not cut all the same: the scan does
    // not decide which dictionary owns a stream, and a /Filter kept in front of it is metered (at
    // worst a bomb nothing would inflate is quarantined).
    ["a closed dictionary, then a whole object", "<< /Filter /FlateDecode >>\n99 0 obj\n<< /Length 3 >>"],
  ])("a header in front of a stream (%s) never cuts the object: the stream keeps every name before it", (_label, dict) => {
    const result = scan(`4 0 obj\n${dict}\nstream\nabc\nendstream\nendobj\n${PAGES}`);
    expect(result.numbers).toEqual([4, 2]);
    expect(result.body(0)).toBe(`\n${dict}\nstream\nabc\nendstream\n`);
    expect(result.data(0)).toBe("abc");
  });

  it("an object with no endobj written ahead of a stream object is not cut at its header: the stream object goes into it", () => {
    // The price of never cutting in front of a stream: object 5 is lost into object 4 (as it was
    // before any header cut), so a reader of object 5 finds nothing and the document routes.
    const result = scan(`4 0 obj\n<< /A 1 >>\n5 0 obj\n<< /Length 3 >>\nstream\nabc\nendstream\nendobj\n${PAGES}`);
    expect(result.numbers).toEqual([4, 2]);
    expect(result.body(0)).toBe("\n<< /A 1 >>\n5 0 obj\n<< /Length 3 >>\nstream\nabc\nendstream\n");
    expect(result.data(0)).toBe("abc");
  });

  it("an object with no stream, no endobj and no header after it truncates the scan", () => {
    const result = scan(`${PAGES}4 0 obj\n<< /A (1 0 obj) >>\ntrailer\n<< /Size 5 >>\n%%EOF\n`);
    expect(result.numbers).toEqual([2]);
    expect(result.truncated).toBe(true);
  });

  const PADDING = " ".repeat(900_000);
  it.each([
    ["each a stream with no endobj", (n: number) => `${n} 0 obj\n<< /Length 3 >>\nstream\nabc\nendstream\n`],
    ["each with a /Length past the end of the file", (n: number) => `${n} 0 obj\n<< /Length 99999999 >>\nstream\nabc\nendstream\nendobj\n`],
    ["each a stream with no endstream anywhere after it", (n: number) => `${n} 0 obj\n<< /Filter /FlateDecode >>\nstream\nabc\nendobj\n`],
    ["each with no stream and no endobj", (n: number) => `${n} 0 obj\n<< /A (x) >>\n`],
  ])("stays linear on 20,000 objects, %s, ahead of 900 KB of padding", (_label, object) => {
    const count = 20_000;
    const bytes = bytesOf(`%PDF-1.7\n${Array.from({ length: count }, (_, i) => object(i + 1)).join("")}9 0 obj\n1\nendobj\n${PADDING}\n%%EOF\n`);
    const started = performance.now();
    const result = scanObjects(bytes, count + 1);
    expect(performance.now() - started).toBeLessThan(TIMING_LIMIT_MS);
    expect(result.spans).toHaveLength(count + 1);
    expect(result.truncated).toBe(false);
  });

  it.each([
    // Each second object's /Length lands in the padding, where no endstream follows it.
    ["a /Length that lands in the padding", 10, `\n${PADDING}x\n%%EOF\n`],
    // Each second object's /Length lands on one endstream, and the padding follows that endstream.
    ["a /Length that lands on one far endstream ahead of the padding", 0, `endstream${PADDING}x\n%%EOF\n`],
  ])("stays linear on 10,000 pairs of a stream with no endobj and a stream with %s", (_label, into, tail) => {
    // The bytes after the first stream are bounded by its endobj, and neither search runs past it:
    // the scan resumes there, and searching past it once per pair was quadratic.
    const count = 10_000;
    const pairs = Array.from({ length: count }, (_, i) => `${2 * i + 1} 0 obj\n<< /Length 3 >>\nstream\nabc\nendstream\n${2 * i + 2} 0 obj\n<< /Length LLLLLLLLLL >>\nstream\nxyz\nendobj\n`).join("");
    const text = `%PDF-1.7\n${pairs}`;
    const end = text.length + into;
    let filled = "";
    let from = 0;
    for (let at = text.indexOf("LLLLLLLLLL"); at >= 0; at = text.indexOf("LLLLLLLLLL", from)) {
      const dataStart = at + "LLLLLLLLLL >>\nstream\n".length;
      filled += text.slice(from, at) + String(end - dataStart).padStart(10, "0");
      from = at + "LLLLLLLLLL".length;
    }
    const bytes = bytesOf(`${filled}${text.slice(from)}${tail}`);
    const started = performance.now();
    const result = scanObjects(bytes, 2 * count + 1);
    expect(performance.now() - started).toBeLessThan(TIMING_LIMIT_MS);
    expect(result.spans).toHaveLength(2 * count);
    expect(result.truncated).toBe(false);
  });

  it("stays linear on 20,000 objects whose /Length lands in a long run of whitespace before endstream, ahead of 900 KB of padding", () => {
    // The check for endstream after a declared end walks at most 64 bytes of whitespace, and a run
    // longer than that sends the object to the endobj after its declared end, its own.
    const count = 20_000;
    const run = " ".repeat(200);
    const objects = Array.from({ length: count }, (_, i) => `${i + 1} 0 obj\n<< /Length 3 >>\nstream\nabc${run}endstream\nendobj\n`).join("");
    const bytes = bytesOf(`%PDF-1.7\n${objects}9 0 obj\n1\nendobj\n${PADDING}\n%%EOF\n`);
    const started = performance.now();
    const result = scanObjects(bytes, count + 1);
    expect(performance.now() - started).toBeLessThan(TIMING_LIMIT_MS);
    expect(result.spans).toHaveLength(count + 1);
    expect(result.truncated).toBe(false);
  });
});
