import { describe, expect, it } from "vitest";
import { ascii, ascii85Encode, concatBytes, deflateZlib } from "./fixtures";
import {
  dataToEndstream,
  decodeFilterLayer,
  detectPdfFeatures,
  inflatablePrefix,
  readStream,
  type LayerReader,
  type ObjectResolver,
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
    // is a guess, and a stream that a reading this parser knows of calls filtered is never published
    // as stored (`plausibleFilterReadings`).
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
    expect(plausibleFilterReadings("<< /F [/LZW /Fl] >>")).toEqual({ any: true, inflatable: [], overflow: false });
  });

  it("reads through every layer capture decodes to the last FlateDecode of the run", () => {
    // RunLength and Crypt (a pass-through without /Encrypt) over zlib, and a second FlateDecode hop:
    // poppler inflates each, so each is a reading to meter.
    expect(inflatable("<< /F [/RL /Fl] >>")).toEqual([["RunLengthDecode", "FlateDecode"]]);
    expect(inflatable("<< /Filter [/Crypt /FlateDecode] >>")).toEqual([["Crypt", "FlateDecode"]]);
    expect(inflatable("<< /F [/Fl /Fl] >>")).toEqual([["FlateDecode", "FlateDecode"]]);
    expect(inflatable("<< /F [/Fl /A85 /Fl /DCT /Fl] >>")).toEqual([["FlateDecode", "ASCII85Decode", "FlateDecode"]]);
    expect(inflatablePrefix(["A85", "Fl", "RL"])).toEqual(["ASCII85Decode", "FlateDecode"]);
    expect(inflatablePrefix(["AHx", "LZW", "Fl"])).toBeNull();
  });

  it("is a filter but no reading for text layers alone, the empty name, or a text layer outside an array", () => {
    // A reader applies these (poppler reports `Unknown filter ''` for the empty name and shows
    // nothing), so the stored bytes are not the text, but there is no zlib stream to meter.
    for (const dict of ["<< /F [/AHx] >>", "<< /F [/A85] >>", "<< /F / >>", "<< /F /AHx /Fl >>", "<< /F /RL >>"]) {
      expect(plausibleFilterReadings(dict), dict).toEqual({ any: true, inflatable: [], overflow: false });
    }
  });

  it("follows a reference as poppler does, and reads one it cannot follow as FlateDecode", () => {
    // Poppler fetches `/Filter 6 0 R` (to a name or an array) and each referenced array element (to
    // a name); pdftotext inflates a bomb behind every one of these.
    const objects: Record<number, string[]> = {
      6: ["\n/FlateDecode\n"],
      7: ["[/AHx /Fl]"],
      8: ["/LZWDecode"],
      9: ["10 0 R"],
      10: ["/FlateDecode"],
      11: ["/Fl", "/A85"],
    };
    const resolve: ObjectResolver = (n) => objects[n] ?? [];
    const read = (dict: string) => plausibleFilterReadings(dict, resolve);
    expect(read("<< /Filter 6 0 R >>").inflatable).toEqual([["FlateDecode"]]);
    expect(read("<< /F 6 0 R >>").inflatable).toEqual([["FlateDecode"]]);
    expect(read("<< /F 7 0 R >>").inflatable).toEqual([["ASCIIHexDecode", "FlateDecode"]]);
    expect(read("<< /Filter [6 0 R] >>").inflatable).toEqual([["FlateDecode"]]);
    expect(read("<< /Filter [/AHx 6 0 R] >>").inflatable).toEqual([["ASCIIHexDecode", "FlateDecode"]]);
    expect(read("<< /F 8 0 R >>")).toEqual({ any: true, inflatable: [], overflow: false });
    // Unresolvable, a reference to a reference (poppler stops there; FlateDecode is the cheap guess),
    // and an element whose definitions disagree: FlateDecode.
    expect(read("<< /F 99 0 R >>").inflatable).toEqual([["FlateDecode"]]);
    expect(read("<< /F 9 0 R >>").inflatable).toEqual([["FlateDecode"]]);
    expect(read("<< /F [/AHx 11 0 R] >>").inflatable).toEqual([["ASCIIHexDecode", "FlateDecode"]]);
    // Several definitions of the value itself: one reading per definition.
    expect(read("<< /F 11 0 R >>").inflatable).toEqual([["FlateDecode"]]);
    // Without a resolver (the extractor), a reference is a filter, read as FlateDecode.
    expect(plausibleFilterReadings("<< /F 9 0 R >>")).toEqual({ any: true, inflatable: [["FlateDecode"]], overflow: false });
    // Not a reference: a number, or numbers without the `R`.
    expect(plausibleFilterReadings("<< /F 4 /Filter 9 0 >>").any).toBe(false);
  });

  it("resolves each referenced object once, however often the dictionary repeats it", () => {
    let calls = 0;
    const resolve: ObjectResolver = () => {
      calls += 1;
      return ["[/A85 /Fl]"];
    };
    const dict = `<< ${"/F 6 0 R /Filter [6 0 R] ".repeat(160_000)}>>`;
    const started = performance.now();
    expect(plausibleFilterReadings(dict, resolve).inflatable).toEqual([["ASCII85Decode", "FlateDecode"], ["FlateDecode"]]);
    expect(performance.now() - started).toBeLessThan(750);
    expect(calls).toBe(2); // once as a value, once as an element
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
      "<< /F [] /F [ 1 /Fl ] /F >>",
      "<< /Fi /FlateDecode /Filte /Fl /Fil#74 /Fl /FilterX /Fl >>", // prefixes and extensions of Filter
      "<< /Type /Annot /F 4 >>", // annotation flags (Table 165): a number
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
    expect(parseFilterChain("/Length 5 >>")).toEqual([]);
    expect(parseFilterChain(" /Length 5 /DecodeParms << /K 1 >> /Foo [1 2] >> % done\n")).toEqual([]);
    // A comment before the `<<` (§7.2.3: wherever whitespace may be) leaves the dictionary rooted.
    // Read as a fragment, its own `>>` never closed it, and a plain stream routed.
    expect(parseFilterChain("\n% writer comment\n<< /Length 5 >>\n")).toEqual([]);
    expect(parseFilterChain("%a\r%b\n << /Length 5 /Filter /FlateDecode >>")).toEqual(["FlateDecode"]);
  });
});

describe("decodeFilterLayer", () => {
  const decode = (text: string, layers: string[], max = 1000, reader: LayerReader = "poppler"): Uint8Array | "budget" => {
    let data = ascii(text);
    for (const layer of layers) {
      const decoded = decodeFilterLayer(data, layer, max, reader);
      if (decoded === "budget") return "budget";
      data = decoded.data;
    }
    return data;
  };
  const asText = (result: Uint8Array | "budget"): string => (result instanceof Uint8Array ? String.fromCharCode(...result) : result);
  const diverged = (text: string, layer: string): boolean => (decodeFilterLayer(ascii(text), layer, 1000, "poppler") as { diverged: boolean }).diverged;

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

  it("undoes RunLength (§7.4.5) and passes Crypt through", () => {
    expect(asText(decode("\x02abc\xfeZ\x80junk", ["RunLengthDecode"]))).toBe("abcZZZ");
    expect(asText(decode("\x05ab", ["RunLengthDecode"]))).toBe("ab"); // a literal run cut short
    expect(asText(decode("anything", ["Crypt"]))).toBe("anything");
    expect(() => decodeFilterLayer(ascii("x"), "LZWDecode", 10, "poppler")).toThrow();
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

  it("applies the layers outermost first, and stops at the cap", () => {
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
      const decoded = decodeFilterLayer(data, "ASCII85Decode", 64 * 1024 * 1024, "pdfjs");
      if (decoded === "budget") break;
      data = decoded.data;
    }
    expect(performance.now() - started).toBeLessThan(750);
  });
});

describe("inflateBounded", () => {
  it("reports what a failed inflate decoded before it failed, and how it failed", async () => {
    const zlib = await deflateZlib(ascii("A".repeat(50_000)));
    expect(await inflateBounded(zlib.subarray(0, zlib.length - 4), 100_000)).toEqual({
      ok: false,
      reason: "corrupt",
      produced: 50_000,
      damage: "truncated",
    });
    expect(await inflateBounded(ascii("not zlib"), 100_000)).toEqual({ ok: false, reason: "corrupt", produced: 0, damage: "header" });
    expect(await inflateBounded(concatBytes([zlib, ascii("\n")]), 100_000)).toMatchObject({ ok: false, damage: "trailing" });
    const bad = zlib.slice();
    bad[2] = 0xff; // a reserved block type
    expect(await inflateBounded(bad, 100_000)).toMatchObject({ ok: false, damage: "data" });
  });

  it("takes a header with a window over 32K, as poppler does, and decodes the same bytes", async () => {
    // RFC 1950 CINFO 8: zlib and DecompressionStream refuse it; poppler checks only the method, the
    // header checksum and the preset-dictionary bit, and pdftotext inflates a bomb behind it.
    const zlib = await deflateZlib(ascii("A".repeat(50_000)));
    const wide = zlib.slice();
    wide[0] = 0x88;
    let flg = (wide[1] as number) & 0xc0;
    while (((0x88 << 8) | flg) % 31 !== 0) flg += 1;
    wide[1] = flg;
    const inflated = await inflateBounded(wide, 100_000);
    expect(inflated.ok && inflated.data.length).toBe(50_000);
    expect(await inflateBounded(wide, 10_000)).toMatchObject({ ok: false, reason: "budget" });
    // A broken checksum, a preset dictionary, or another method are still no zlib stream.
    for (const header of [[0x88, flg ^ 1], [0x78, 0xbb], [0x79, 0x9c]]) {
      expect(await inflateBounded(concatBytes([Uint8Array.from(header), zlib.subarray(2)]), 100_000)).toMatchObject({ damage: "header" });
    }
  });
});

describe("readStream", () => {
  const read = (body: string, resolve?: ObjectResolver) => {
    const bytes = ascii(`1 0 obj\n${body}\nendobj\n`);
    const span = scanObjects(bytes, 10).spans[0];
    if (!span) throw new Error("fixture has no object");
    const stream = readStream(bytes.subarray(0, span.bodyEnd), span, resolve);
    return stream && { filters: stream.filters, data: String.fromCharCode(...stream.data), longer: dataToEndstream(bytes.subarray(0, span.bodyEnd), span, stream) };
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
      "<< /Length 2 /Length 6 0 R >>",
      "% c\n<< /Length 4 >>",
    ]) {
      expect(read(`${dict}\nstream\nDATAMORE\nendstream`, (n) => (n === 6 ? ["4"] : []))?.data, dict).toBe("DATA");
    }
  });

  it("reads an indirect /Length through the resolver, and without endstream runs to the object's end", () => {
    const resolve: ObjectResolver = (n) => (n === 6 ? [" 4 "] : n === 7 ? ["4", "5"] : []);
    expect(read("<< /Length 6 0 R >>\nstream\nDATAMORE\nendstream", resolve)?.data).toBe("DATA");
    // Unresolved, or defined twice with different values: up to `endstream`, as before.
    expect(read("<< /Length 7 0 R >>\nstream\nDATAMORE\nendstream", resolve)?.data).toBe("DATAMORE");
    expect(read("<< /Length 6 0 R >>\nstream\nDATAMORE\nendstream")?.data).toBe("DATAMORE");
    // No `endstream` at all: up to `endobj`, less the whitespace before it. It used to be dropped.
    expect(read("<< /Length 9 0 R >>\nstream\nDATAMORE\n\n")?.data).toBe("DATAMORE");
  });

  it("gives the longer extent to endstream when /Length stopped short of it", () => {
    expect(read("<< /Length 4 >>\nstream\nDATAMORE\r\nendstream")).toMatchObject({ data: "DATA" });
    expect(String.fromCharCode(...(read("<< /Length 4 >>\nstream\nDATAMORE\r\nendstream")?.longer ?? []))).toBe("DATAMORE");
    expect(read("<< /Length 8 >>\nstream\nDATAMORE\nendstream")?.longer).toBeNull();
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
