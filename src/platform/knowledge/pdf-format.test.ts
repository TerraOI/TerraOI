import { describe, expect, it } from "vitest";
import { ascii, deflateZlib } from "./fixtures";
import {
  decodeTextLayers,
  detectPdfFeatures,
  hasFlateOutermost,
  inflateBounded,
  MAX_INFLATABLE_READINGS,
  plausibleFilterReadings,
  hasNameToken,
  isFlateOnlyChain,
  parseFilterChain,
  parseObjectStreamHeader,
  readReferenceArray,
  scanObjects,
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
    // The nested key alone is not the stream's chain either; but it is not "no filter" any more: a
    // key with no value eats the next `>>` in poppler and pdf.js, so which level a `/Filter` sits at
    // is a guess, and a stream some reading calls filtered is never published as stored
    // (`plausibleFilterReadings`).
    expect(parseFilterChain("<< /DecodeParms << /Filter /Crypt >> /Length 5 >>")).toEqual([UNREADABLE_FILTER]);
    expect(parseFilterChain("<< /DecodeParms << /Filter /Crypt >> /Length 5 /Filter /FlateDecode >>")).toEqual(["FlateDecode"]);
    expect(parseFilterChain("<< /Length 78 /DecodeParms << /Filter /FlateDecode >> /Filter [/FlateDecode /ASCII85Decode] >>")).toEqual([
      "FlateDecode",
      "ASCII85Decode",
    ]);
    expect(parseFilterChain("<< /Length 5 /Filter /FlateDecode /DecodeParms << /Filter /Crypt >> >>")).toEqual(["FlateDecode"]);
    expect(parseFilterChain("<< /DecodeParms << /Columns 7 >> /Filter /FlateDecode >>")).toEqual(["FlateDecode"]);
    // Two levels deep, and the decoy dictionary closed before the real key.
    expect(parseFilterChain("<< /DecodeParms << /X << /Filter /Crypt >> >> /Filter /LZWDecode >>")).toEqual(["LZWDecode"]);
    // A decoy that is the only `/Filter` in the object is never inflated as this stream's chain.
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

// What a real reader might take for a stream's filter (poppler and pdf.js, confirmed with
// pdftotext): the strict chain stays what the extractor decodes, and these readings decide what
// capture meters and when `[]` ("stored as written") may be answered at all.
describe("plausibleFilterReadings", () => {
  const inflatable = (dict: string): string[][] => plausibleFilterReadings(dict).inflatable;

  it("reads /F for /Filter and the abbreviated names (ISO 32000-1 §8.9.7, Table 94)", () => {
    expect(inflatable("<< /Length 5 /F /FlateDecode >>")).toEqual([["FlateDecode"]]);
    expect(inflatable("<< /F /Fl >>")).toEqual([["FlateDecode"]]);
    expect(inflatable("<< /F[/Fl] >>")).toEqual([["FlateDecode"]]);
    expect(inflatable("<< /F [ /AHx /Fl /DCT ] >>")).toEqual([["ASCIIHexDecode", "FlateDecode"]]);
    expect(inflatable("<< /Filter [/A85 % c\n /A85 /Fl] >>")).toEqual([["ASCII85Decode", "ASCII85Decode", "FlateDecode"]]);
    expect(plausibleFilterReadings("<< /F /LZW >>")).toEqual({ any: true, inflatable: [], overflow: false });
    expect(plausibleFilterReadings("<< /F [/RL /Fl] >>")).toEqual({ any: true, inflatable: [], overflow: false });
  });

  it("decodes #xx escapes in the key and the value (§7.3.5)", () => {
    expect(inflatable("<< /Fil#74er /FlateDecode >>")).toEqual([["FlateDecode"]]);
    expect(inflatable("<< /Filter /Flate#44ecode >>")).toEqual([["FlateDecode"]]);
    expect(inflatable("<< /#46 /#46#6c >>")).toEqual([["FlateDecode"]]);
    expect(inflatable("<< /F [/A#38#35 /F#6C] >>")).toEqual([["ASCII85Decode", "FlateDecode"]]);
  });

  it("finds a key at any depth and past an early >>, where a reader keeps reading", () => {
    // A key with no value takes the next token, `>>` included, in poppler and pdf.js.
    expect(inflatable("<< /Foo >> /Filter /FlateDecode /Length 5 >>")).toEqual([["FlateDecode"]]);
    expect(inflatable("<< /DecodeParms << /Filter /Fl >> >>")).toEqual([["FlateDecode"]]);
    expect(inflatable("/Length 5 >> /F /Fl")).toEqual([["FlateDecode"]]);
  });

  it("is not fooled by a longer key, a string, a comment or a value that is not a name", () => {
    for (const dict of [
      "<< /Length 5 >>",
      "<< /Filters /FlateDecode /FFilter /FlateDecode /Fil#74ers /Fl >>",
      "<< /F (synthetic-external.bin) >>", // a file specification string (§7.3.8.2, Table 5)
      "<< /F << /Type /Filespec /F (synthetic-external.bin) >> >>",
      "<< /F 9 0 R >>",
      "<< /F [] /F [ 1 /Fl ] /F >>",
      "<< /Title (/F /Fl) /T <2F462F466C> >>",
      "<< /Length 5 % /F /Fl\n >>",
      "<< /Subtype /Form#20 /F#2 /Fl >>",
    ]) {
      expect(plausibleFilterReadings(dict), dict).toEqual({ any: false, inflatable: [], overflow: false });
    }
  });

  it("keeps each distinct inflatable reading once, and says when there are more than it keeps", () => {
    expect(inflatable("<< /F /Fl /Filter /FlateDecode /F [/Fl /LZW] /Fil#74er /Fl >>")).toEqual([["FlateDecode"]]);
    const prefixes = ["/Fl", "[/AHx /Fl]", "[/A85 /Fl]", "[/AHx /AHx /Fl]", "[/A85 /A85 /Fl]"];
    const dict = (n: number): string => `<< ${prefixes.slice(0, n).map((value) => `/F ${value}`).join(" ")} >>`;
    expect(plausibleFilterReadings(dict(MAX_INFLATABLE_READINGS))).toMatchObject({ overflow: false });
    expect(plausibleFilterReadings(dict(MAX_INFLATABLE_READINGS + 1))).toMatchObject({ overflow: true });
    expect(inflatable(dict(MAX_INFLATABLE_READINGS + 1))).toHaveLength(MAX_INFLATABLE_READINGS);
  });

  // `parseFilterChain` takes both passes here (the strict chain is `[]`, so the readings decide).
  it("stays linear on a 19 MB dictionary of #xx escapes", () => {
    const unit = "/Fil#74e#72s /F#69lter#41 #46#69#6C#74#65#72 ";
    const dict = `<< /Length 4 ${unit.repeat(Math.floor(19_000_000 / unit.length))}>>`;
    const started = performance.now();
    expect(parseFilterChain(dict)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(750);
  });

  it.each([
    ["bare /F keys", "/F /F "],
    ["full arrays", "/F [/A85 /A85 /A85 /A85 /A85 /A85 /A85 /Fl] "],
    ["keys inside an array", "/Filter [/F /F /F /F /F /F /F /F /F "],
    ["one long escaped name", `/F [/${"#41".repeat(1000)} `],
    ["comments between keys and values", "/F %c\n /F %c\n "],
  ])("stays linear on 4 MB of %s", (_label, unit) => {
    const dict = `<< /Length 4 ${unit.repeat(Math.floor(4_000_000 / unit.length))}>>`;
    const started = performance.now();
    expect(parseFilterChain(dict)).toEqual(unit.startsWith("/Filter") ? ["F", "F", "F", "F", "F", "F", "F", "F"] : [UNREADABLE_FILTER]);
    plausibleFilterReadings(dict);
    expect(performance.now() - started).toBeLessThan(750);
  });
});

describe("parseFilterChain reads [] only when no reading finds a filter", () => {
  it.each([
    ["the abbreviated key", "<< /Length 5 /F /FlateDecode >>"],
    ["an abbreviated key and name", "<< /Length 5 /F /Fl >>"],
    ["an escaped key", "<< /Length 5 /Fil#74er /FlateDecode >>"],
    ["a key past an early >>", "<< /Foo >> /Filter /FlateDecode /Length 5 >>"],
    ["a filter the extractor cannot decode under /F", "<< /Length 5 /F /LZW >>"],
    ["a later /Filter in an unrooted fragment", "/Length 5 >> /Filter /FlateDecode"],
    ["a nested /Filter in an unrooted fragment", "/Length 5 /DecodeParms << /Filter /Crypt >> >>"],
    ["an unrooted fragment that never closes", "/Length 5 /DecodeParms << /K 1 >>"],
    ["an unrooted fragment with an open [", "/Length 5 /Foo [1 2 >>"],
    ["an unrooted fragment with a stray ]", "/Length 5 /Foo 1 2] >>"],
    ["an unrooted fragment with text past its >>", "/Length 5 >> junk"],
    ["an unrooted fragment closed twice", "/Length 5 >> >>"],
    ["an empty fragment", "\n"],
  ])("%s is unreadable, never unfiltered", (_label, dict) => {
    expect(parseFilterChain(dict)).toEqual([UNREADABLE_FILTER]);
    expect(unsupportedFilterNote(parseFilterChain(dict))).toBe("unsupported_filter_unparsed");
  });

  it("keeps the strict chain where it has one, and [] where nothing reads a filter", () => {
    expect(parseFilterChain("<< /Filter /Fl >>")).toEqual(["Fl"]);
    expect(parseFilterChain("<< /Filter /Flate#44ecode >>")).toEqual(["Flate#44ecode"]);
    expect(parseFilterChain("<< /Filter /FlateDecode /F /LZW >>")).toEqual(["FlateDecode"]);
    expect(parseFilterChain("<< /Length 5 /F (synthetic-external.bin) >>")).toEqual([]);
    expect(parseFilterChain("/Length 5 >>")).toEqual([]);
    expect(parseFilterChain(" /Length 5 /DecodeParms << /K 1 >> /Foo [1 2] >> % done\n")).toEqual([]);
  });
});

describe("decodeTextLayers", () => {
  const decode = (text: string, layers: string[], max = 1000): Uint8Array | "budget" => decodeTextLayers(ascii(text), layers, max);
  const asText = (result: Uint8Array | "budget"): string => (result instanceof Uint8Array ? String.fromCharCode(...result) : result);

  it("undoes ASCIIHex (§7.4.2): whitespace skipped, an odd last digit padded with 0, > ends it", () => {
    expect(asText(decode("48 65\n6c6C 6f>ignored", ["ASCIIHexDecode"]))).toBe("Hello");
    expect(asText(decode("4865 7", ["ASCIIHexDecode"]))).toBe("Hep");
  });

  it("undoes ASCII85 (§7.4.3): z, a short last group, ~> ends it", () => {
    expect(asText(decode("87cURD]i,\"Ebo80~>", ["ASCII85Decode"]))).toBe("Hello World!");
    expect(asText(decode("87cUR\nD]i,\"Ebo80", ["ASCII85Decode"]))).toBe("Hello World!");
    expect(Array.from(decode("z!!~>", ["ASCII85Decode"]) as Uint8Array)).toEqual([0, 0, 0, 0, 0]);
  });

  it("reads oddities the way a lenient reader does, so a stray byte cannot hide the data", () => {
    // pdf.js skips a character that is not a hex digit; for ASCII85 both readers take any byte as a
    // digit (`z` included, inside a group) and keep the low 32 bits of a group.
    expect(asText(decode("48 6g5>", ["ASCIIHexDecode"]))).toBe("He");
    expect(asText(decode("87cUR!~>", ["ASCII85Decode"]))).toBe("Hell"); // a one-character last group
    expect(Array.from(decode("uuuuu~>", ["ASCII85Decode"]) as Uint8Array)).toEqual([0x08, 0x78, 0x0e, 0xc4]);
    expect(Array.from(decode("!!!!z~>", ["ASCII85Decode"]) as Uint8Array)).toEqual([0x00, 0x00, 0x00, 0x59]);
    expect(Array.from(decode("!!!!\x01~>", ["ASCII85Decode"]) as Uint8Array)).toEqual([0xff, 0xff, 0xff, 0xe0]);
  });

  it("applies the layers outermost first, and stops at the cap", () => {
    expect(asText(decode("383763555 27E3E>", ["ASCIIHexDecode", "ASCII85Decode"]))).toBe("Hell");
    expect(decode("zzzz", ["ASCII85Decode"], 15)).toBe("budget");
    expect(decode("zzzz", ["ASCII85Decode"], 16)).toHaveLength(16);
  });
});

describe("inflateBounded", () => {
  it("reports what a failed inflate decoded before it failed", async () => {
    const zlib = await deflateZlib(ascii("A".repeat(50_000)));
    expect(await inflateBounded(zlib.subarray(0, zlib.length - 4), 100_000)).toEqual({ ok: false, reason: "corrupt", produced: 50_000 });
    expect(await inflateBounded(ascii("not zlib"), 100_000)).toEqual({ ok: false, reason: "corrupt", produced: 0 });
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
