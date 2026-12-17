import { constants, deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { ascii, ascii85Encode, concatBytes, deflateZlib, longCodeDeflateBlock, tinyDynamicDeflateBlocks } from "./fixtures";
import {
  decodeTextLayer,
  detectPdfFeatures,
  filterReadings,
  MORE_FILTERS,
  readStream,
  type LayerReader,
  type TextLayer,
  hasFlateOutermost,
  inflateBounded,
  inflateLenient,
  layerHints,
  hasNameToken,
  isFlateOnlyChain,
  parseFilterChain,
  parseObjectStreamHeader,
  readReferenceArray,
  scanObjects,
  streamDataStarts,
  isZlibHead,
  textLayerHead,
  textLayerShape,
  textLayerSniffsZlib,
  unsupportedFilterNote,
  UNREADABLE_FILTER,
  zlibDataStart,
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
    // The nested key alone is not the stream's chain either: poppler and pdf.js parse it as the
    // parameter dictionary's key too, so the stream is read as stored.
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

// What a real reader may take for a stream's filter where the strict chain reads none, or another
// (poppler and pdf.js, confirmed with pdftotext): the chain is then unreadable, so the extractor routes
// the stream instead of publishing its stored bytes or one hop of a longer chain.
describe("parseFilterChain routes a filter a reader reads and the strict chain does not", () => {
  it.each([
    ["/F for /Filter", "<< /Length 5 /F /FlateDecode >>"],
    ["/F and an abbreviated name (ISO 32000-1 §8.9.7, Table 94)", "<< /F /Fl >>"],
    ["/F with an array", "<< /F[/Fl] >>"],
    ["/F with a text layer over Flate", "<< /F [ /AHx /Fl /DCT ] >>"],
    ["/F with a filter the extractor cannot decode", "<< /F /LZW >>"],
    ["/F with a text layer alone", "<< /F [/AHx] >>"],
    ["/F with the empty name", "<< /F / >>"],
    ["/F with a name before a stray one", "<< /F /AHx /Fl >>"],
    ["a reference as /Filter", "<< /Filter 6 0 R >>"],
    ["a reference as /F", "<< /F 6 0 R >>"],
    ["a reference in a /Filter array", "<< /Filter [6 0 R] >>"],
    ["a reference after a text layer", "<< /Filter [/AHx 6 0 R] >>"],
    ["an escaped key (§7.3.5)", "<< /Fil#74er /FlateDecode >>"],
    ["escaped keys and names", "<< /#46 /#46#6c >>"],
    ["escaped names in an array", "<< /F [/A#38#35 /F#6C] >>"],
    ["a key past an early >> (a key with no value takes it)", "<< /Foo >> /Filter /FlateDecode /Length 5 >>"],
    ["/F in an unrooted fragment past its >>", "/Length 5 >> /F /Fl"],
    ["a later /Filter with a second hop (readers keep the last)", "<< /Filter /FlateDecode /Filter [/FlateDecode /FlateDecode] >>"],
    ["a later /Filter past an early >>", "<< /Filter /FlateDecode /Foo >> /Filter [/Fl /Fl] >>"],
    ["a later /Filter spelled otherwise", "<< /Filter /FlateDecode /Filter /Fl >>"],
    ["/F after a string with an escaped backslash", "<< /T (a\\\\) /F /D >>"],
    // Where a reader's parse gives up, the strict chain is not taken on trust.
    ["a lone ) where a value belongs", "<< /Filter /FlateDecode /Foo ) >>"],
    ["a lone > where a value belongs", "<< /Filter /FlateDecode /Foo > /Bar 1 >>"],
    ["dictionaries nested past the reader parse's limit", `<< /Filter /FlateDecode /A ${"<< /B ".repeat(70)}1 ${">> ".repeat(70)}>>`],
    ["a last key with no value, which takes the dictionary's own >>", "<< /F [] /F [ 1 /Fl ] /F >>"],
  ])("%s", (_label, dict) => {
    expect(parseFilterChain(dict)).toEqual([UNREADABLE_FILTER]);
    expect(isFlateOnlyChain(parseFilterChain(dict))).toBe(false);
  });

  it("keeps the strict chain where every reader reads it, and [] where none reads a filter", () => {
    expect(parseFilterChain("<< /Filter /FlateDecode /Filter /FlateDecode >>")).toEqual(["FlateDecode"]);
    expect(parseFilterChain("<< /Filter /FlateDecode /F /LZW >>")).toEqual(["FlateDecode"]); // `/F` is not read beside `/Filter`
    expect(parseFilterChain("<< /Filter [/FlateDecode] /X [/Filter /Fl] >>")).toEqual(["FlateDecode"]); // `/Filter` as a value
    expect(parseFilterChain("<< /Filter /FlateDecode /DecodeParms << /Filter /Fl >> >>")).toEqual(["FlateDecode"]);
    for (const dict of [
      "<< /Length 5 >>",
      "<< /Filters /FlateDecode /FFilter /FlateDecode /Fil#74ers /Fl >>",
      "<< /F (synthetic-external.bin) >>", // a file specification string (§7.3.8.2, Table 5)
      "<< /F << /Type /Filespec /F (synthetic-external.bin) >> >>",
      "<< /F [] /F [ 1 /Fl ] >>",
      "<< /Fi /FlateDecode /Filte /Fl /Fil#74 /Fl /FilterX /Fl >>", // prefixes and extensions of Filter
      "<< /Type /Annot /F 4 >>", // annotation flags (Table 165): a number
      "<< /Title (/F /Fl) /T <2F462F466C> >>",
      "<< /Length 5 % /F /Fl\n >>",
      "<< /Subtype /Form#20 /F#2 /Fl >>",
      // Keys of a nested dictionary, and `/F` as a value: readers parse them as such.
      "<< /DecodeParms << /Filter /Fl >> >>",
      "<< /Name /F /Length 4 >>",
      "<< /Resources << /ColorSpace << /F /DeviceRGB >> >> >>",
      "<< /PieceInfo << /App << /Private << /F /Fit >> >> >> >>",
    ]) {
      expect(parseFilterChain(dict), dict).toEqual([]);
    }
  });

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
    expect(parseFilterChain(dict)).toEqual([UNREADABLE_FILTER]);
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
    ["a reference under /F", "<< /Length 5 /F 9 0 R >>"],
    ["a reference inside a /F array", "<< /Length 5 /F [9 0 R] >>"],
    ["the empty name under /F", "<< /Length 5 /F / >>"],
    ["a text layer alone under /F", "<< /Length 5 /F [/AHx] >>"],
  ])("%s is unreadable, never unfiltered", (_label, dict) => {
    expect(parseFilterChain(dict)).toEqual([UNREADABLE_FILTER]);
    expect(unsupportedFilterNote(parseFilterChain(dict))).toBe("unsupported_filter_unparsed");
  });

  it("keeps the strict chain where it has one, and [] where nothing reads a filter", () => {
    expect(parseFilterChain("<< /Filter /Fl >>")).toEqual(["Fl"]);
    expect(parseFilterChain("<< /Filter /Flate#44ecode >>")).toEqual(["Flate#44ecode"]);
    expect(parseFilterChain("<< /Filter /FlateDecode /F /LZW >>")).toEqual(["FlateDecode"]);
    expect(parseFilterChain("<< /Length 5 /F (synthetic-external.bin) >>")).toEqual([]);
    // A fragment without its `<<` is no dictionary a reader parses: routed, however plain.
    expect(parseFilterChain("/Length 5 >>")).toEqual([UNREADABLE_FILTER]);
    expect(parseFilterChain(" /Length 5 /DecodeParms << /K 1 >> /Foo [1 2] >> % done\n")).toEqual([UNREADABLE_FILTER]);
    // A comment before the `<<` (§7.2.3: wherever whitespace may be) leaves the dictionary rooted.
    // Read as a fragment, its own `>>` never closed it, and a plain stream routed.
    expect(parseFilterChain("\n% writer comment\n<< /Length 5 >>\n")).toEqual([]);
    expect(parseFilterChain("%a\r%b\n << /Length 5 /Filter /FlateDecode >>")).toEqual(["FlateDecode"]);
  });
});

describe("filterReadings", () => {
  it("reads every chain the strict scan or a reader takes, names decoded", () => {
    expect(filterReadings("<< /Filter /FlateDecode >>")).toEqual({ strict: ["FlateDecode"], loose: [["FlateDecode"]], parsed: true });
    expect(filterReadings("<< /Foo >> /F [/A#48x /Fl] >>")).toEqual({ strict: [], loose: [["AHx", "Fl"]], parsed: true });
    expect(filterReadings("<< /Filter /DCTDecode /F [/AHx /Fl] >>").loose).toEqual([["DCTDecode"]]); // `/F` is not read beside `/Filter`
    expect(filterReadings("<< /Filter /Fl /Filter [/A85 6 0 R] >>").loose).toEqual([["Fl"], ["A85", UNREADABLE_FILTER]]);
    expect(filterReadings(`<< /Filter [${"/RL ".repeat(9)}] >>`).loose).toEqual([[..."RL".repeat(8).match(/RL/g)!, MORE_FILTERS]]);
    // A dictionary a reader's parse does not close: every such key anywhere, an over-read.
    expect(filterReadings("<< /Filter /Fl /Foo ) /DecodeParms << /Filter [/AHx /Fl] >> >>")).toMatchObject({
      loose: [["Fl"], ["AHx", "Fl"]],
      parsed: false,
    });
  });

});

describe("decodeTextLayer", () => {
  const decode = (text: string, layers: TextLayer[], max = 1000, reader: LayerReader = "poppler"): Uint8Array | "budget" => {
    let data = ascii(text);
    for (const layer of layers) {
      const decoded = decodeTextLayer(data, 0, layer, reader, max);
      if (decoded.over) return "budget";
      data = decoded.data;
    }
    return data;
  };
  const asText = (result: Uint8Array | "budget"): string => (result instanceof Uint8Array ? String.fromCharCode(...result) : result);
  const diverged = (text: string, layer: TextLayer): boolean => decodeTextLayer(ascii(text), 0, layer, "poppler", 1000).diverged;

  it("undoes ASCIIHex (§7.4.2): whitespace skipped, an odd last digit padded with 0, > ends it", () => {
    expect(asText(decode("48 65\n6c6C\v6f>ignored", ["ASCIIHexDecode"]))).toBe("Hello");
    expect(asText(decode("4865 7", ["ASCIIHexDecode"]))).toBe("Hep");
    expect(diverged("48 65\n6c6C\v6f>ignored", "ASCIIHexDecode")).toBe(false);
  });

  it("undoes ASCII85 (§7.4.3): z, a short last group padded with u, ~> ends it", () => {
    expect(asText(decode("87cURD]i,\"Ebo80~>", ["ASCII85Decode"]))).toBe("Hello World!");
    expect(asText(decode("87cUR\nD]i,\"Ebo80", ["ASCII85Decode"]))).toBe("Hello World!");
    expect(Array.from(decode("z!!~>", ["ASCII85Decode"]) as Uint8Array)).toEqual([0, 0, 0, 0, 0]);
    // A last group of 2, 3 and 4 digits gives back 1, 2 and 3 bytes, byte for byte.
    for (const text of ["Hello", "Hello W", "Hello Wo", "Hello Wor"]) {
      expect(asText(decode(String.fromCharCode(...ascii85Encode(ascii(text))), ["ASCII85Decode"]))).toBe(text);
    }
  });

  it("undoes RunLength (§7.4.5)", () => {
    expect(asText(decode("\x02abc\xfeZ\x80junk", ["RunLengthDecode"]))).toBe("abcZZZ");
    expect(asText(decode("\x05ab", ["RunLengthDecode"]))).toBe("ab"); // a literal run cut short
  });

  it("says where it stopped: at the end-of-data marker, or where the input ran out", () => {
    expect(decodeTextLayer(ascii("xx4142>43"), 2, "ASCIIHexDecode", "poppler", 100)).toMatchObject({ consumed: 5, ended: true, over: false });
    expect(decodeTextLayer(ascii("4142"), 0, "ASCIIHexDecode", "poppler", 100)).toMatchObject({ consumed: 4, ended: false });
    expect(decodeTextLayer(ascii("87cUR~>!!"), 0, "ASCII85Decode", "poppler", 100)).toMatchObject({ consumed: 7, ended: true });
    expect(decodeTextLayer(ascii("\x01ab\x80cd"), 0, "RunLengthDecode", "poppler", 100)).toMatchObject({ consumed: 4, ended: true });
  });

  it("decodes junk each reader's way and says so, so a stray byte cannot hide what either inflates", () => {
    // ASCIIHex: poppler takes a byte that is neither a hex digit nor whitespace as a 0 digit (NUL
    // too: it is not C whitespace); pdf.js skips it.
    expect(asText(decode("48 6g5>", ["ASCIIHexDecode"]))).toBe("H`P");
    expect(asText(decode("48 6g5>", ["ASCIIHexDecode"], 1000, "pdfjs"))).toBe("He");
    expect(Array.from(decode("48\x0065", ["ASCIIHexDecode"]) as Uint8Array)).toEqual([0x48, 0x06, 0x50]);
    expect(diverged("48 6g5>", "ASCIIHexDecode")).toBe(true);
    // ASCII85: poppler skips NUL and form feed as whitespace; pdf.js takes them as digits (-33 and
    // -21), and both keep the low 32 bits of a group.
    expect(asText(decode("87cUR\x00D]i,\"\fEbo80~>", ["ASCII85Decode"]))).toBe("Hello World!");
    expect(Array.from(decode("!!!!\x00~>", ["ASCII85Decode"], 1000, "pdfjs") as Uint8Array)).toEqual([0xff, 0xff, 0xff, 0xdf]);
    expect(Array.from(decode("!!!!\x00~>", ["ASCII85Decode"]) as Uint8Array)).toEqual([0, 0, 0]);
    expect(diverged("!!!!\x0c~>", "ASCII85Decode")).toBe(true);
    expect(diverged("87cURD]i,\"Ebo80~>", "ASCII85Decode")).toBe(false);
    // Both readers: any other byte is a digit (`z` too, inside a group), and a group wraps at 2^32.
    expect(asText(decode("87cUR!~>", ["ASCII85Decode"]))).toBe("Hell"); // a one-character last group
    expect(Array.from(decode("uuuuu~>", ["ASCII85Decode"]) as Uint8Array)).toEqual([0x08, 0x78, 0x0e, 0xc4]);
    expect(Array.from(decode("!!!!z~>", ["ASCII85Decode"]) as Uint8Array)).toEqual([0x00, 0x00, 0x00, 0x59]);
    expect(Array.from(decode("!!!!\x01~>", ["ASCII85Decode"]) as Uint8Array)).toEqual([0xff, 0xff, 0xff, 0xe0]);
  });

  it("applies the layers outermost first, and stops past the cap", () => {
    expect(asText(decode("383763555 27E3E>", ["ASCIIHexDecode", "ASCII85Decode"]))).toBe("Hell");
    expect(decode("zzzz", ["ASCII85Decode"], 15)).toBe("budget");
    expect(decode("zzzz", ["ASCII85Decode"], 16)).toHaveLength(16);
    expect(decode("\x81Z", ["RunLengthDecode"], 127)).toBe("budget"); // 128 bytes from two
    expect(decode("\x81Z", ["RunLengthDecode"], 128)).toHaveLength(128);
    expect(decode("4142>", ["ASCIIHexDecode"], 1)).toBe("budget");
  });

  it("stays linear on 19 MB of stacked layers", () => {
    let data: Uint8Array = new Uint8Array(19_000_000).fill(0x75); // `u`: every group wraps to 0xff bytes
    const started = performance.now();
    for (let k = 0; k < 7; k += 1) {
      const decoded = decodeTextLayer(data, 0, "ASCII85Decode", "pdfjs", 64 * 1024 * 1024);
      if (decoded.over) break;
      data = decoded.data;
    }
    expect(performance.now() - started).toBeLessThan(750);
  });
});

describe("textLayerHead and textLayerShape", () => {
  const head = (text: string, layer: TextLayer, reader: LayerReader = "poppler"): number => textLayerHead(ascii(text), 0, layer, reader);
  const first = (text: string, layer: TextLayer, reader: LayerReader = "poppler"): number => {
    const data = decodeTextLayer(ascii(text), 0, layer, reader, 1000).data;
    return data.length >= 2 ? ((data[0] as number) << 8) | (data[1] as number) : -1;
  };

  it("gives the first two decoded bytes, as the decoder would, without decoding the layer", () => {
    const cases: [string, TextLayer][] = [
      ["78 9c 0a>", "ASCIIHexDecode"],
      ["7g9c>", "ASCIIHexDecode"], // poppler's 0 digit, pdf.js's skip
      ["\x00 78\n9C", "ASCIIHexDecode"],
      ["78>", "ASCIIHexDecode"],
      ["87cURD]i", "ASCII85Decode"],
      ["87\x00cU\x0cRD", "ASCII85Decode"],
      ["z!!!!!", "ASCII85Decode"],
      ["8~>", "ASCII85Decode"],
      ["\x02xyz", "RunLengthDecode"],
      ["\xfex", "RunLengthDecode"],
      ["\x00x\x00y", "RunLengthDecode"],
      ["\x80xy", "RunLengthDecode"],
    ];
    for (const [text, layer] of cases) {
      for (const reader of ["poppler", "pdfjs"] as const) {
        // A one-byte first run, a short last group or a lone digit decode to more than the head sees:
        // the head says -1 (no zlib header), never a wrong two bytes.
        const expected = first(text, layer, reader);
        const got = head(text, layer, reader);
        if (got !== -1) expect(got, `${layer} ${reader} ${JSON.stringify(text)}`).toBe(expected);
      }
    }
    expect(head("78 9c", "ASCIIHexDecode")).toBe(0x789c);
    expect(head("7g9c0a>", "ASCIIHexDecode")).toBe(0x709c);
    expect(head("7g9c0a>", "ASCIIHexDecode", "pdfjs")).toBe(0x79c0);
    expect(head("\x02xyz", "RunLengthDecode")).toBe(0x7879);
    expect(head("z!!!!!", "ASCII85Decode")).toBe(-1);
  });

  it("finds the shape of an ASCIIHex or ASCII85 layer up to its marker, inside the bounds only", () => {
    const shape = (text: string, layer: TextLayer, end = text.length) => textLayerShape(ascii(text), 0, end, layer);
    expect(shape("78 9c\n0A>", "ASCIIHexDecode")).toEqual({ shaped: true, scanned: 8, digits: 6, expands: false });
    expect(shape("78 9g>", "ASCIIHexDecode")).toEqual({ shaped: false, scanned: 4, digits: 3, expands: false });
    expect(shape("789c", "ASCIIHexDecode")).toMatchObject({ shaped: false });
    expect(shape("789c>", "ASCIIHexDecode", 4)).toMatchObject({ shaped: false }); // its `>` past the end
    // ASCIIHex with no `>`: a run of hex digits long enough is its shape, whatever ends it.
    expect(shape(`${"78".repeat(15)}9`, "ASCIIHexDecode")).toMatchObject({ shaped: false, scanned: 31 });
    expect(shape(`${"78".repeat(16)}\nQ`, "ASCIIHexDecode")).toMatchObject({ shaped: true, scanned: 33 });
    expect(shape(`${"78".repeat(16)}g`, "ASCIIHexDecode")).toMatchObject({ shaped: true });
    expect(shape("87cUR z\n!!~>", "ASCII85Decode")).toEqual({ shaped: true, scanned: 10, digits: 8, expands: true });
    expect(shape("87cUR~", "ASCII85Decode")).toMatchObject({ shaped: false });
    expect(shape("BT /F1 12 Tf (x) Tj ET", "ASCII85Decode")).toMatchObject({ shaped: false });
    expect(shape("BT /F1 12 Tf (vw) Tj ET~>", "ASCII85Decode")).toMatchObject({ shaped: false });
    // ASCII85 with more `z` than one in sixteen digits decodes to more than it holds.
    expect(shape(`${"!".repeat(15)}z`, "ASCII85Decode")).toMatchObject({ shaped: false, expands: false });
    expect(shape(`${"!".repeat(14)}zz`, "ASCII85Decode")).toMatchObject({ shaped: false, expands: true });
    expect(shape("4142>", "RunLengthDecode")).toEqual({ shaped: false, scanned: 0, digits: 0, expands: false });
  });

  it("sniffs a zlib header under a layer as both readers' heads would, in one pass", () => {
    // Seeded bytes from an alphabet of hex digits, ASCII85 digits, the markers, whitespace, NUL,
    // form feed and junk: every spot where poppler and pdf.js decode a head differently.
    let state = 12345;
    const next = (): number => (state = (state * 1103515245 + 12345) >>> 0) >>> 8;
    const alphabet = Array.from("0123456789abcdefABCDEF78xyz~>!u \n\r\t\f\x00\x01gh", (ch) => ch.charCodeAt(0));
    let sniffed = 0;
    for (let trial = 0; trial < 200_000; trial += 1) {
      const bytes = Uint8Array.from({ length: next() % 12 }, () => (next() % 3 === 0 ? next() & 0xff : (alphabet[next() % alphabet.length] as number)));
      for (const layer of ["ASCIIHexDecode", "ASCII85Decode", "RunLengthDecode"] as const) {
        const expected = isZlibHead(textLayerHead(bytes, 0, layer, "poppler")) || isZlibHead(textLayerHead(bytes, 0, layer, "pdfjs"));
        if (expected) sniffed += 1;
        expect(textLayerSniffsZlib(bytes, 0, layer), `${layer} ${Array.from(bytes).join(",")}`).toBe(expected);
      }
    }
    expect(sniffed).toBeGreaterThan(200);
    expect(textLayerSniffsZlib(ascii("7g9c0a>"), 0, "ASCIIHexDecode")).toBe(false);
    expect(textLayerSniffsZlib(ascii("7g8g9c>"), 0, "ASCIIHexDecode")).toBe(true); // pdf.js's reading: 78 9c
  });

  it("maps a chain's text layers to hint bits, escapes decoded", () => {
    expect(layerHints(["ASCIIHexDecode", "FlateDecode"])).toBe(1);
    expect(layerHints(["A85", "RL"])).toBe(0x110);
    expect(layerHints(["RL", "A85", "RL", "RunLengthDecode"])).toBe(0x310); // a count for each layer
    expect(layerHints(["A#48x", "DCTDecode"])).toBe(1);
    expect(layerHints(["FlateDecode"])).toBe(0);
  });
});

describe("zlibDataStart and inflateLenient", () => {
  const sample = (size: number, seed: number): Uint8Array => {
    // Words and a little noise: dynamic blocks with matches near and far, deterministic.
    let state = seed;
    const words = ["BT", "ET", "Tj", "(text)", "72 720 Td", "q", "Q", "/F1 12 Tf", "\n"];
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) {
      state = (state * 1103515245 + 12345) >>> 0;
      out[i] = state % 7 === 0 ? state >>> 24 : (words[state % words.length] as string).charCodeAt(i % 2);
    }
    return out;
  };

  it("decodes what zlib decodes, byte for byte, through stored, fixed and dynamic blocks", () => {
    for (const [size, seed] of [[0, 1], [10, 2], [300, 3], [70_000, 4], [400_000, 5]] as const) {
      const raw = sample(size, seed);
      for (const options of [{}, { level: 0 }, { level: 1 }, { strategy: constants.Z_FIXED }, { strategy: constants.Z_HUFFMAN_ONLY }, { strategy: constants.Z_RLE }]) {
        const zlib = new Uint8Array(deflateSync(raw, options));
        const start = zlibDataStart(zlib, 0);
        expect(start).toBe(2);
        const inflated = inflateLenient(zlib, start, 1_000_000);
        expect(inflated.end, `${size} ${JSON.stringify(options)}`).toBe("done");
        expect(Buffer.from(inflated.data).equals(Buffer.from(raw)), `${size} ${JSON.stringify(options)}`).toBe(true);
      }
    }
  });

  it("says how it ended: past the limit, out of input, or at data no reader decodes", async () => {
    const zlib = await deflateZlib(ascii("A".repeat(50_000)));
    expect(inflateLenient(zlib, 2, 10_000)).toMatchObject({ end: "over" });
    expect(inflateLenient(zlib.subarray(0, 8), 2, 100_000)).toMatchObject({ end: "truncated" });
    expect(inflateLenient(Uint8Array.of(0x78, 0x9c, 0x07), 2, 100)).toMatchObject({ end: "bad" }); // block type 3
    expect(inflateLenient(concatBytes([zlib, ascii("trailing")]), 2, 100_000)).toMatchObject({ end: "done" });
    expect(inflateLenient(zlib, 2, 100_000).data).toHaveLength(50_000);
  });

  it("decodes what zlib refuses and poppler does not: a match before the output's start, a stored block's bad NLEN", async () => {
    // One final fixed-Huffman block: `matches` copies of length 258 at distance 1 before any byte was
    // written, then `AB`. zlib stops at once ("invalid distance too far back"); poppler and pdf.js
    // copy zeros from their window and go on.
    const bits: number[] = [1, 1, 0];
    const code = (value: number, length: number) => {
      for (let k = length - 1; k >= 0; k -= 1) bits.push((value >> k) & 1);
    };
    for (let k = 0; k < 3; k += 1) {
      code(0xc5, 8); // literal/length 285: length 258
      code(0, 5); // distance code 0: distance 1
    }
    code(0x30 + 0x41, 8);
    code(0x30 + 0x42, 8);
    code(0, 7); // end of block
    const tooFar = new Uint8Array(2 + Math.ceil(bits.length / 8));
    tooFar.set([0x78, 0x01]);
    bits.forEach((bit, k) => {
      tooFar[2 + (k >> 3)] = (tooFar[2 + (k >> 3)] as number) | (bit << (k & 7));
    });
    expect(await inflateBounded(tooFar, 10_000)).toMatchObject({ ok: false, reason: "corrupt" });
    const inflated = inflateLenient(tooFar, 2, 10_000);
    expect(inflated.end).toBe("done");
    expect(inflated.data).toHaveLength(3 * 258 + 2);
    expect(inflated.data.subarray(0, 3 * 258).every((byte) => byte === 0)).toBe(true);
    expect(String.fromCharCode(...inflated.data.subarray(3 * 258))).toBe("AB");
    // A stored final block whose NLEN is not LEN's complement: poppler only logs it.
    const stored = Uint8Array.of(0x78, 0x01, 0x01, 0x03, 0x00, 0x00, 0x00, 0x61, 0x62, 0x63);
    expect(await inflateBounded(stored, 100)).toMatchObject({ ok: false });
    expect(inflateLenient(stored, 2, 100)).toMatchObject({ end: "done" });
    expect(String.fromCharCode(...inflateLenient(stored, 2, 100).data)).toBe("abc");
  });

  it("takes the zlib headers a reader takes: method 8 and a valid checksum, any window, a preset dictionary skipped", async () => {
    expect(zlibDataStart(Uint8Array.of(0x78, 0x9c), 0)).toBe(2);
    expect(zlibDataStart(Uint8Array.of(0x78, 0x01), 0)).toBe(2);
    expect(zlibDataStart(Uint8Array.of(0x88, 0x98), 0)).toBe(2); // CINFO 8: a 64K window, which zlib refuses
    expect(zlibDataStart(Uint8Array.of(0x78, 0xbb, 1, 2, 3, 4), 0)).toBe(6); // FDICT: the DICTID skipped
    expect(zlibDataStart(Uint8Array.of(0x78, 0x9d), 0)).toBe(-1); // a broken checksum
    expect(zlibDataStart(Uint8Array.of(0x79, 0x9c), 0)).toBe(-1); // not deflate
    expect(zlibDataStart(Uint8Array.of(0xff, 0xd8), 0)).toBe(-1); // a JPEG's start
    expect(zlibDataStart(Uint8Array.of(0x78), 0)).toBe(-1);
    expect(zlibDataStart(ascii("xx\x78\x9c"), 2)).toBe(4);
    const zlib = await deflateZlib(ascii("A".repeat(5_000)));
    expect(inflateLenient(zlib, zlibDataStart(zlib, 0), 10_000).data).toHaveLength(5_000);
  });

  it("decodes a stored block after Huffman blocks from the byte it starts at, whole bytes read ahead put back", () => {
    // Random runs (stored blocks) between repetitive ones (Huffman blocks), with small blocks: the
    // decoder reads up to 32 bits ahead for a code, so a stored block after a Huffman block starts
    // behind where it has read to.
    let state = 99;
    const next = (): number => (state = (state * 1103515245 + 12345) >>> 0) >>> 24;
    for (let trial = 0; trial < 60; trial += 1) {
      const parts: Uint8Array[] = [];
      for (let k = 0; k < 12; k += 1) {
        const length = 200 + next() * 20;
        parts.push(k % 2 === 0 ? Uint8Array.from({ length }, next) : new Uint8Array(length).fill(next() % 4));
      }
      const raw = concatBytes(parts);
      for (const options of [{ memLevel: 1 }, { memLevel: 1, strategy: constants.Z_FILTERED }, { level: 1, memLevel: 2 }]) {
        const zlib = new Uint8Array(deflateSync(raw, options));
        const inflated = inflateLenient(zlib, 2, 1_000_000);
        expect(inflated.end).toBe("done");
        expect(Buffer.from(inflated.data).equals(Buffer.from(raw)), `${trial} ${JSON.stringify(options)}`).toBe(true);
      }
    }
  });

  it("ends at the limit without throwing, inside a stored block or a run of literals", () => {
    const storedBlock = Uint8Array.of(0x78, 0x01, 0x01, 0x00, 0x10, 0xff, 0xef, ...new Uint8Array(4096).fill(0x41));
    for (const limit of [0, 1, 4095]) {
      const inflated = inflateLenient(storedBlock, 2, limit);
      expect(inflated.end, String(limit)).toBe("over");
      expect(inflated.data.length).toBeLessThanOrEqual(limit);
    }
    expect(inflateLenient(storedBlock, 2, 4096).end).toBe("done");
    // Four letters, no repeats a match would take: one Huffman block of literals.
    const literals = new Uint8Array(deflateSync(Uint8Array.from({ length: 5000 }, (_, i) => 0x41 + (((i * 7919) >> 3) & 3)), { strategy: constants.Z_HUFFMAN_ONLY }));
    expect(inflateLenient(literals, 2, 5000).end).toBe("done");
    for (const limit of [0, 1, 100, 4999]) {
      const inflated = inflateLenient(literals, 2, limit);
      expect(inflated.end, String(limit)).toBe("over");
      expect(inflated.data.length).toBeLessThanOrEqual(limit);
    }
  });

  it("stops as soon as the work passes its limit, whatever the blocks cost: a code table each, a long code", () => {
    const blocks = concatBytes([Uint8Array.of(0x78, 0x01), tinyDynamicDeflateBlocks(20_000)]);
    expect(inflateLenient(blocks, 2, 1_000).end).toBe("truncated");
    for (const workLimit of [0, 10_000, 1_000_000]) {
      const inflated = inflateLenient(blocks, 2, 1_000, workLimit);
      expect(inflated.end, String(workLimit)).toBe("work");
      // Past it by at most one block's weight: three tables, a block, and its codes.
      expect(inflated.work, String(workLimit)).toBeGreaterThan(workLimit);
      expect(inflated.work, String(workLimit)).toBeLessThan(workLimit + 4 * 1024);
    }
    // Each block's tables count, not only its eight bytes.
    expect(inflateLenient(blocks, 2, 1_000).work).toBeGreaterThan(20_000 * 3 * 1024);
    // Empty stored blocks, five bytes each: their block weight counts, and a stored block stops it too.
    const stored = concatBytes([Uint8Array.of(0x78, 0x01), ...Array.from({ length: 50_000 }, () => Uint8Array.of(0x00, 0x00, 0x00, 0xff, 0xff))]);
    const storedStop = inflateLenient(stored, 2, 1_000, 10_000);
    expect(storedStop.end).toBe("work");
    expect(storedStop.work).toBeLessThan(10_000 + 64);
    // Inside one long block too, a code at a time.
    const long = concatBytes([Uint8Array.of(0x78, 0x01), longCodeDeflateBlock(1_000_000)]);
    const stopped = inflateLenient(long, 2, 10_000_000, 100_000);
    expect(stopped.end).toBe("work");
    expect(stopped.work).toBeLessThan(100_000 + 64);
    expect(stopped.data.length).toBeLessThan(100_000 / 32);
    const zlib = new Uint8Array(deflateSync(sample(100_000, 9)));
    expect(inflateLenient(zlib, 2, 1_000_000, 50).end).toBe("work");
    expect(inflateLenient(zlib, 2, 1_000_000, 10_000_000).end).toBe("done");
  });

  it("stays linear on 20 MB of empty blocks, and reports the work they cost", () => {
    // A fixed-Huffman block that is only its end code: ten bits in (0, 1, 0, then seven 0s), nothing
    // out. Four of them fill five bytes.
    const bytes = new Uint8Array(20_000_000);
    for (let bit = 17; bit + 9 <= bytes.length * 8; bit += 10) bytes[bit >> 3] = (bytes[bit >> 3] as number) | (1 << (bit & 7));
    bytes[0] = 0x78;
    bytes[1] = 0x9c;
    const started = performance.now();
    const inflated = inflateLenient(bytes, 2, 1_000_000);
    expect(performance.now() - started).toBeLessThan(750);
    expect(inflated.data).toHaveLength(0);
    expect(inflated.work).toBeGreaterThan(20_000_000);
  });
});

describe("streamDataStarts", () => {
  const starts = (text: string): [number, number][] => {
    const found: [number, number][] = [];
    streamDataStarts(ascii(text), (at, hints) => {
      found.push([at, hints]);
      return true;
    });
    return found;
  };

  it("finds every stream keyword a reader could take, wherever it sits, its data on the next line", () => {
    expect(starts("<<>>stream\nDATA")).toEqual([[11, 0]]);
    expect(starts("<<>> stream\r\nDATA")).toEqual([[13, 0]]);
    expect(starts("<<>>\nstream\rDATA")).toEqual([[12, 0]]);
    expect(starts("<<>>stream  % junk\nDATA")).toEqual([[19, 0]]);
    expect(starts("stream")).toEqual([[6, 0]]);
    // In a string, in another stream's data, past an `endobj`: all of them.
    expect(starts("(x stream\nA) endobj stream\nB").map(([at]) => at)).toEqual([10, 27]);
    // Not part of a longer token.
    expect(starts("endstream /Upstream streams xstream streamx")).toEqual([]);
  });

  it("hints at the text layers named, in any spelling, in the 4 KB before the keyword and after the last endstream", () => {
    expect(starts("<< /Filter [/AHx /Fl] >> stream\n")[0]?.[1]).toBe(1);
    expect(starts("<< /Filter [/ASCII85Decode /FlateDecode] >>\nstream\n")[0]?.[1]).toBe(0x10);
    expect(starts("<</F [/A#38#35 /#52L]>>stream\n")[0]?.[1]).toBe(0x110);
    expect(starts("<</F [/RL /A85 /RL /Fl /RL]>>stream\n")[0]?.[1]).toBe(0x310); // counted
    expect(starts(`<</F [${"/RL ".repeat(20)}]>>stream\n`)[0]?.[1]).toBe(0xf00); // up to 15
    expect(starts(`<< /AHx ${" ".repeat(5000)}>> stream\n`)[0]?.[1]).toBe(0);
    expect(starts("<< /AHx >> endstream << >> stream\n")[0]?.[1]).toBe(0);
    expect(starts("<< /AHxx /AH /RLE >> stream\n")[0]?.[1]).toBe(0);
  });

  it("hints only where a dictionary could end just before the keyword, comments between allowed", () => {
    // A reader takes a stream only right after its dictionary's `>>`, whitespace and comments between.
    expect(starts("<< /F /AHx >> % note\n%more\r\n  stream\n")[0]?.[1]).toBe(1);
    expect(starts("<< /F /AHx >>%stream\n")[0]?.[1]).toBe(1); // in the comment: generous
    expect(starts("<< /F /AHx >> x stream\n")[0]?.[1]).toBe(0);
    expect(starts("<< /F /AHx > stream\n")[0]?.[1]).toBe(0);
    // The word `stream` in a content stream's text after a resource named like a layer.
    expect(starts("/RL gs BT (1 stream) Tj\n(2 stream) Tj\nET").map(([, hints]) => hints)).toEqual([0, 0]);
  });

  it("stops when the visitor says so, and stays linear on 20 MB of keywords", () => {
    let seen = 0;
    streamDataStarts(ascii("stream\nstream\nstream\n"), () => (seen += 1) < 2);
    expect(seen).toBe(2);
    for (const unit of ["stream\n", "stream ", "/A85 stream\n", "/#41#48x"]) {
      const bytes = ascii(unit.repeat(Math.floor(20_000_000 / unit.length)));
      let count = 0;
      const started = performance.now();
      streamDataStarts(bytes, () => {
        count += 1;
        return true;
      });
      expect(performance.now() - started, unit).toBeLessThan(750);
      expect(count, unit).toBe(unit.includes("stream") ? Math.floor(20_000_000 / unit.length) : 0);
    }
  });
});

describe("readStream", () => {
  const read = (body: string) => {
    const bytes = ascii(`1 0 obj\n${body}\nendobj\n`);
    const span = scanObjects(bytes, 10).spans[0];
    if (!span) throw new Error("fixture has no object");
    const stream = readStream(bytes.subarray(0, span.bodyEnd), span);
    return stream && { filters: stream.filters, data: String.fromCharCode(...stream.data) };
  };

  it.each([
    ["a string", "<< /Length 4 /T (stream) /Filter /FlateDecode >>"],
    ["a name", "<< /Length 4 /Upstream 1 /Filter /FlateDecode >>"],
    ["a comment", "<< /Length 4 %stream\n /Filter /FlateDecode >>"],
    ["a hex string", "<< /Length 4 /T <stream> /Filter /FlateDecode >>"],
    ["a name after /Filter", "<< /Length 4 /Filter /FlateDecode /Mainstream true >>"],
  ])("takes the stream keyword after the dictionary's own >>, not inside %s", (_label, dict) => {
    // The first `stream` bytes cut the dictionary before its `/Filter` (or the data mid-dictionary);
    // poppler reads past them.
    expect(read(`${dict}\nstream\nDATA\nendstream`)).toMatchObject({ filters: ["FlateDecode"], data: "DATA" });
  });

  it.each([
    ["a string", "<< /Length 4 /Foo >> /T (stream) /Filter /FlateDecode >>"],
    ["a name", "<< /Length 4 /Foo >> /Filter /FlateDecode /Upstream 1 >>"],
    ["a comment", "<< /Length 4 /Foo >> %stream\n /Filter /FlateDecode >>"],
    ["a token the reader skips as no key", "<< /Length 4 /Foo >> stream /Filter /FlateDecode >>"],
  ])("past an early >> (a key with no value), takes the stream keyword token, not the bytes in %s", (_label, dict) => {
    // `/Foo` takes the first `>>` as its value, so to a reader the dictionary goes on to the second.
    expect(read(`${dict}\nstream\nDATA\nendstream`)).toMatchObject({ filters: [UNREADABLE_FILTER], data: "DATA" });
  });

  it("stays linear on a 16 MB dictionary of keys with no value, skipped tokens and strings", () => {
    const span = (bytes: Uint8Array) => {
      const found = scanObjects(bytes, 10).spans[0];
      if (!found) throw new Error("fixture has no object");
      return found;
    };
    for (const unit of ["/a >> stream x ", "/K [ >> ] (s) <00> ", "/K " + "[".repeat(70)]) {
      const bytes = ascii(`1 0 obj\n<< ${unit.repeat(Math.floor(16_000_000 / unit.length))}>>\nstream\nDATA\nendstream\nendobj\n`);
      const object = span(bytes);
      const started = performance.now();
      expect(readStream(bytes.subarray(0, object.bodyEnd), object)).not.toBeNull();
      expect(performance.now() - started, unit).toBeLessThan(750);
    }
  });

  it("takes the last /Length of the dictionary's own level", () => {
    for (const dict of [
      "<< /Length 2 /F /Fl /Length 4 >>",
      "<< /T (/Length 2) /Length 4 >>",
      "<< /DecodeParms << /Length 2 >> /Length 4 >>",
      "<< /Length1 2 /Length 4 /Length2 2 >>",
      "<< /Length 4 /DecodeParms << /Length 2 >> /T (/Length 2) % /Length 2\n >>",
      "% c\n<< /Length 4 >>",
    ]) {
      expect(read(`${dict}\nstream\nDATAMORE\nendstream`)?.data, dict).toBe("DATA");
    }
    // The last one indirect: no number here, so the data runs to `endstream`.
    expect(read("<< /Length 4 /Length 6 0 R >>\nstream\nDATAMORE\nendstream")?.data).toBe("DATAMORE");
  });

  it("reads an indirect /Length to endstream, and without endstream to the object's end", () => {
    expect(read("<< /Length 6 0 R >>\nstream\nDATAMORE\nendstream")?.data).toBe("DATAMORE");
    // No `endstream` at all: up to `endobj`, less the whitespace before it. It used to be dropped.
    expect(read("<< /Length 9 0 R >>\nstream\nDATAMORE\n\n")?.data).toBe("DATAMORE");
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
