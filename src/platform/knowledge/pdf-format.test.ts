import v8 from "node:v8";
import { constants, deflateRawSync, deflateSync, inflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import {
  ascii,
  ascii85Encode,
  byteCodeHeaderDeflateBlocks,
  concatBytes,
  deflateRuns,
  deflateZlib,
  dynamicDeflateZlib,
  longCodeDeflateBlock,
  misreadStoredZlib,
  oneBitCodeZlib,
  oneBitHeaderDeflateBlocks,
  tinyDynamicDeflateBlocks,
} from "./fixtures";
import {
  candidateChains,
  decodeTextLayer,
  detectPdfFeatures,
  readStream,
  type LayerReader,
  type TextLayer,
  hasFlateOutermost,
  inflateBounded,
  inflateLenient,
  inflateStrict,
  hasNameToken,
  isFlateOnlyChain,
  nameTokensIn,
  parseFilterChain,
  parseObjectStreamHeader,
  readReferenceArray,
  scanObjects,
  sliceLatin1,
  streamDataStarts,
  unsupportedFilterNote,
  UNREADABLE_FILTER,
  zlibDataStart,
} from "./pdf-format";

// The cases on 16 to 20 MB inputs do bounded real work: up to about 370 ms alone on an M-series
// laptop and up to 1.2 s in a loaded full run, so 750 ms failed there. Every case on an input that
// size takes this limit, however fast it runs alone; the cases on small inputs keep 750 ms. Each
// says its time alone and with its guard removed: a super-linear regression (past 45 s) is still
// caught here; a constant-factor one (at most 1.1 s) by a work, heap or call-count pin, named in
// the case.
const HEAVY_TIMING_LIMIT_MS = 3000;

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
    // `/F` is read beside `/Filter`: pdf.js takes it first, and a `/Filter` token where no key belongs
    // (a value, an array element) is no `/Filter` key to poppler, which then takes `/F`.
    ["/F beside /Filter (pdf.js reads /F first)", "<< /Filter /FlateDecode /F [/Fl /Fl] >>"],
    ["/F beside a filter the extractor cannot decode", "<< /Filter /FlateDecode /F /LZW >>"],
    ["/F beside a /Filter that is a value", "<< /F [/Fl /Fl] /Length 9 /K /Filter /FlateDecode /X 1 >>"],
    ["/F beside a /Filter in an array", "<< /F [/Fl /Fl] /K [/Filter /FlateDecode] >>"],
    ["/F beside /Type /Filter", "<< /F [/AHx /Fl] /Length 9 /Type /Filter >>"],
    ["/F after a string with an escaped backslash", "<< /T (a\\\\) /F /D >>"],
    // Where a reader's parse gives up, the strict chain is not taken on trust.
    ["a lone ) where a value belongs", "<< /Filter /FlateDecode /Foo ) >>"],
    ["a lone > where a value belongs", "<< /Filter /FlateDecode /Foo > /Bar 1 >>"],
    ["dictionaries nested past the reader parse's limit", `<< /Filter /FlateDecode /A ${"<< /B ".repeat(70)}1 ${">> ".repeat(70)}>>`],
    ["a last key with no value, which takes the dictionary's own >>", "<< /F [] /F [ 1 /Fl ] /F >>"],
    // An array element that is no name: poppler decodes nothing past it, pdf.js throws.
    ["a number in a later /F array", "<< /F [] /F [ 1 /Fl ] >>"],
    ["a number after a name in a /Filter array", "<< /Filter [/FlateDecode 5] >>"],
    // References spelled as poppler's lexer reads them (a bare sign is 0, a sign ends a number) or
    // as pdf.js's does: object 6 either way, never a file specification.
    ["a reference with a bare minus as /F", "<< /F 6 - R >>"],
    ["a reference with an attached minus as /F", "<< /F 6- R >>"],
    ["a reference with a signed generation as /F", "<< /F 6 +0 R >>"],
    ["a reference with a point as /F", "<< /F 6. 0 R >>"],
    ["a reference with an exponent as /F", "<< /F 6e0 0 R >>"],
    ["a signed reference in a /F array", "<< /F [6- R] >>"],
    ["a signed number as /F", "<< /F -1 >>"],
    // `#` and one hex digit: poppler takes the next byte into the name, a delimiter too, pdf.js does not.
    ["a key that swallows a comment's %", "<< /X#7% 0 /Filter /FlateDecode\n0 >>"],
    ["a name that swallows a key's /", "<< /A /X#7/Filter /FlateDecode 0 >>"],
    ["a name that swallows a string's (", "<< /A /X#7(/Filter /FlateDecode) >>"],
    ["a name that swallows an array's ]", "<< /Filter [/FlateDecode /Cry#7]t /AHx] >>"],
    // More `/Filter` and `/F` keys than a writer writes: none of them is read, none agrees.
    ["nine /Filter keys that agree", `<< ${"/Filter /FlateDecode ".repeat(9)}>>`],
    ["a /Filter and eight /F keys naming files", `<< /Filter /FlateDecode ${"/F (synthetic-external.bin) ".repeat(8)}>>`],
  ])("%s", (_label, dict) => {
    expect(parseFilterChain(dict)).toEqual([UNREADABLE_FILTER]);
    expect(isFlateOnlyChain(parseFilterChain(dict))).toBe(false);
  });

  it("keeps the strict chain where every reader reads it, and [] where none reads a filter", () => {
    expect(parseFilterChain("<< /Filter /FlateDecode /Filter /FlateDecode >>")).toEqual(["FlateDecode"]);
    expect(parseFilterChain(`<< ${"/Filter /FlateDecode ".repeat(8)}>>`)).toEqual(["FlateDecode"]); // MAX_FILTER_KEYS
    expect(parseFilterChain("<< /Filter /FlateDecode /F (synthetic-external.bin) >>")).toEqual(["FlateDecode"]); // `/F` naming a file
    expect(parseFilterChain("<< /Filter [/FlateDecode] /X [/Filter /Fl] >>")).toEqual(["FlateDecode"]); // `/Filter` as a value
    expect(parseFilterChain("<< /Filter /FlateDecode /DecodeParms << /Filter /Fl >> >>")).toEqual(["FlateDecode"]);
    for (const dict of [
      "<< /Length 5 >>",
      "<< /Filters /FlateDecode /FFilter /FlateDecode /Fil#74ers /Fl >>",
      "<< /F (synthetic-external.bin) >>", // a file specification string (§7.3.8.2, Table 5)
      "<< /F << /Type /Filespec /F (synthetic-external.bin) >> >>",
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

  it("holds next to nothing for a 19 MB stream dictionary of /F keys, which it reads as unreadable", () => {
    // Every `/F` value a reader read was kept, an array each: 19 MB of `/F[{]` held 766 MB of heap (the
    // file's 40 times), for an answer the first two values that differ already give.
    const head = ascii("%PDF-1.4\n1 0 obj\n<< ");
    const tail = ascii(" >>\nstream\nabc\nendstream\nendobj\n");
    const unit = ascii("/F[{]");
    const body = new Uint8Array(19_000_000);
    for (let k = 0; k < body.length; k += 1) body[k] = unit[k % unit.length] as number;
    const bytes = concatBytes([head, body, tail]);
    const span = scanObjects(bytes, 16).spans[0]!;
    const before = v8.getHeapStatistics().total_heap_size;
    const stream = readStream(bytes.subarray(0, span.bodyEnd), span);
    expect(v8.getHeapStatistics().total_heap_size - before).toBeLessThan(200 * 1024 * 1024);
    expect(stream?.filters).toEqual([UNREADABLE_FILTER]);
  });

  it("stays linear on a 19 MB dictionary of #xx escapes", () => {
    const unit = "/Fil#74e#72s /F#69lter#41 #46#69#6C#74#65#72 ";
    const dict = `<< /Length 4 ${unit.repeat(Math.floor(19_000_000 / unit.length))}>>`;
    const started = performance.now();
    expect(parseFilterChain(dict)).toEqual([]);
    // Heavy: 110 to 120 ms alone, 325 in a loaded run. No guard removal tried slowed it past 1.5 times.
    expect(performance.now() - started).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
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
    expect(parseFilterChain("<< /Length 5 /F (synthetic-external.bin) >>")).toEqual([]);
    // A fragment without its `<<` is no dictionary a reader parses: routed, however plain.
    expect(parseFilterChain("/Length 5 >>")).toEqual([UNREADABLE_FILTER]);
    expect(parseFilterChain(" /Length 5 /DecodeParms << /K 1 >> /Foo [1 2] >> % done\n")).toEqual([UNREADABLE_FILTER]);
    // A comment before the `<<`: the strict scan reads a fragment, whose nested `/Filter` is no key of
    // its own, so a reader's `/Filter` disagrees and the stream routes; a plain one stays plain.
    expect(parseFilterChain("\n% writer comment\n<< /Length 5 >>\n")).toEqual([]);
    expect(parseFilterChain("%a\r%b\n << /Length 5 /Filter /FlateDecode >>")).toEqual([UNREADABLE_FILTER]);
  });
});

describe("decodeTextLayer", () => {
  const decode = (text: string, layers: TextLayer[], max = 1000, reader: LayerReader = "poppler"): Uint8Array | "budget" => {
    let data = ascii(text);
    for (const layer of layers) {
      const decoded = decodeTextLayer(data, 0, layer, reader, max);
      if (decoded.data.length > max) return "budget";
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

  it("undoes RunLength runs and literals of every length, short runs byte by byte and long ones filled", () => {
    // Every length byte but 128, each with its own byte or bytes, then the end-of-data marker.
    const input: number[] = [];
    const expected: number[] = [];
    for (let length = 0; length < 256; length += 1) {
      if (length === 128) continue;
      input.push(length);
      if (length < 128) {
        for (let k = 0; k <= length; k += 1) {
          input.push((length + 3 * k) & 0xff);
          expected.push((length + 3 * k) & 0xff);
        }
      } else {
        input.push(length ^ 0x5a);
        for (let k = 0; k < 257 - length; k += 1) expected.push(length ^ 0x5a);
      }
    }
    input.push(128, 0x41);
    const decoded = decodeTextLayer(Uint8Array.from(input), 0, "RunLengthDecode", "poppler", 1_000_000);
    expect(decoded).toMatchObject({ size: expected.length, consumed: input.length - 1 });
    expect(Array.from(decoded.data)).toEqual(expected);
  });

  it("says how much it read: up to its end-of-data marker, or to where the input ran out", () => {
    expect(decodeTextLayer(ascii("xx4142>43"), 2, "ASCIIHexDecode", "poppler", 100)).toMatchObject({ consumed: 5 });
    expect(decodeTextLayer(ascii("4142"), 0, "ASCIIHexDecode", "poppler", 100)).toMatchObject({ consumed: 4 });
    expect(decodeTextLayer(ascii("87cUR~>!!"), 0, "ASCII85Decode", "poppler", 100)).toMatchObject({ consumed: 7 });
    expect(decodeTextLayer(ascii("\x01ab\x80cd"), 0, "RunLengthDecode", "poppler", 100)).toMatchObject({ consumed: 4 });
  });

  it("leaves a part pair or group at the end of a cut input for the bytes after it, unless final", () => {
    const bytes = (text: string, layer: TextLayer, final: boolean) => Array.from(decodeTextLayer(ascii(text), 0, layer, "poppler", 100, final).data);
    expect(bytes("41424", "ASCIIHexDecode", true)).toEqual([0x41, 0x42, 0x40]);
    expect(bytes("41424", "ASCIIHexDecode", false)).toEqual([0x41, 0x42]);
    expect(bytes("87cURD]", "ASCII85Decode", true)).toHaveLength(5);
    expect(bytes("87cURD]", "ASCII85Decode", false)).toHaveLength(4);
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
      if (decoded.data.length > 64 * 1024 * 1024) break;
      data = decoded.data;
    }
    // Heavy: 195 to 200 ms alone, 550 in a loaded run; the buffer grown 64 KiB at a time: 740 ms to
    // 1.1 s, caught by the call counts below.
    expect(performance.now() - started).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
  });

  it("stays linear on 19 MB of one-byte RunLength runs, and on ASCII85 over NULs", () => {
    const runs = new Uint8Array(19_000_000);
    for (let i = 0; i < runs.length; i += 2) runs[i + 1] = 0x20; // a literal run of one byte, each
    const nuls = new Uint8Array(19_000_000);
    const started = performance.now();
    expect(decodeTextLayer(runs, 0, "RunLengthDecode", "poppler", 64 * 1024 * 1024).data).toHaveLength(9_500_000);
    expect(decodeTextLayer(nuls, 0, "ASCII85Decode", "pdfjs", 64 * 1024 * 1024).consumed).toBe(19_000_000);
    // Heavy: 105 to 110 ms alone, 340 in a loaded run; a `fill` or `set` a run: 335 to 370 ms, the
    // buffer grown 64 KiB at a time: 340 to 470, both caught by the call counts below.
    expect(performance.now() - started).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
  });

  it("writes RunLength's literals and short runs byte by byte, a long run with one fill", () => {
    // A `set` of a subarray a literal and a `fill` a run cost two to three times the loop over short
    // runs (the 19 MB walk in object-validator.bounds.test.ts: about 830 to 925 ms against 255 to
    // 265), and a buffer grown 64 KiB at a time, not four times (1.7 to 1.8 s there, 16 `set`s here),
    // which no wall-clock limit a slow runner passes can tell apart: counted here instead. The
    // buffer's growth is the only `set` (four times a step).
    const typed = Object.getPrototypeOf(Uint8Array.prototype) as Uint8Array; // %TypedArray%.prototype
    const fill = vi.spyOn(typed, "fill");
    const set = vi.spyOn(typed, "set");
    try {
      const shortRuns = new Uint8Array(1_000_000);
      for (let k = 0; k < shortRuns.length; k += 2) shortRuns[k] = 0xff; // `FF 00`: a 2-byte run
      const literals = new Uint8Array(1_000_000);
      for (let k = 1; k < literals.length; k += 2) literals[k] = 0x20; // `00 20`: a one-byte literal
      for (const [data, reader] of [
        [shortRuns, "poppler"],
        [literals, "pdfjs"],
      ] as const) {
        fill.mockClear();
        set.mockClear();
        expect(decodeTextLayer(data, 0, "RunLengthDecode", reader, 64 * 1024 * 1024).data).toHaveLength(data === shortRuns ? 1_000_000 : 500_000);
        expect(fill).not.toHaveBeenCalled();
        expect(set.mock.calls.length).toBeLessThan(12);
      }
      fill.mockClear();
      expect(Array.from(decodeTextLayer(Uint8Array.of(0x81, 0x5a, 0x80), 0, "RunLengthDecode", "poppler", 1024).data)).toEqual(Array(128).fill(0x5a));
      expect(fill).toHaveBeenCalledTimes(1);
    } finally {
      fill.mockRestore();
      set.mockRestore();
    }
  });

  it("reads no more than maxRead bytes and holds no more than limit and 132, so a caller bounds both before the call", () => {
    const runs = new Uint8Array(1_000_000).fill(0x81); // 128 bytes out for every two in
    for (const [limit, maxRead] of [
      [10_000, 1_000_000],
      [100_000_000, 5_000],
      [0, 1_000_000],
    ] as const) {
      const decoded = decodeTextLayer(runs, 0, "RunLengthDecode", "poppler", limit, true, maxRead);
      expect(decoded.consumed).toBeLessThanOrEqual(maxRead);
      expect(decoded.data.buffer.byteLength).toBeLessThanOrEqual(limit + 132);
      expect(decoded.data.length).toBeLessThanOrEqual(Math.min(limit + 128, 64 * maxRead));
    }
    expect(decodeTextLayer(ascii("41 42 43>"), 0, "ASCIIHexDecode", "pdfjs", 100, true, 5)).toMatchObject({ consumed: 5 });
    expect(Array.from(decodeTextLayer(ascii("87cURD]i,\"Ebo80~>"), 0, "ASCII85Decode", "pdfjs", 100, false, 7).data)).toEqual([0x48, 0x65, 0x6c, 0x6c]);
  });

  it("starts small, so a layer that ends at once holds a kilobyte however much input and room it has", () => {
    const text = concatBytes([ascii("x>"), new Uint8Array(1_000_000).fill(0x41)]);
    for (const keep of [true, false]) {
      const decoded = decodeTextLayer(text, 0, "ASCIIHexDecode", "poppler", 64 * 1024 * 1024, true, Number.POSITIVE_INFINITY, keep);
      expect(decoded).toMatchObject({ consumed: 2, size: 1, diverged: true });
      expect(decoded.data.buffer.byteLength).toBeLessThanOrEqual(1024);
    }
    // And grows to what it puts out: 750,000 bytes of ASCII85 zero groups.
    const zeros = decodeTextLayer(new Uint8Array(187_500).fill(0x7a), 0, "ASCII85Decode", "poppler", 64 * 1024 * 1024);
    expect(zeros.data).toHaveLength(750_000);
    expect(zeros.data.every((byte) => byte === 0)).toBe(true);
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
        expect(inflated.end, `${size} ${JSON.stringify(options)}`).toBe("ended");
        expect(Buffer.from(inflated.data).equals(Buffer.from(raw)), `${size} ${JSON.stringify(options)}`).toBe(true);
      }
    }
  });

  it("says how it ended: past the limit, or where the data, the input or a reader's decoding ended", async () => {
    const zlib = await deflateZlib(ascii("A".repeat(50_000)));
    expect(inflateLenient(zlib, 2, 10_000)).toMatchObject({ end: "over" });
    expect(inflateLenient(zlib.subarray(0, 8), 2, 100_000)).toMatchObject({ end: "ended" });
    expect(inflateLenient(Uint8Array.of(0x78, 0x9c, 0x07), 2, 100)).toMatchObject({ end: "ended" }); // block type 3
    expect(inflateLenient(concatBytes([zlib, ascii("trailing")]), 2, 100_000)).toMatchObject({ end: "ended" });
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
    expect(inflated.end).toBe("ended");
    expect(inflated.data).toHaveLength(3 * 258 + 2);
    expect(inflated.data.subarray(0, 3 * 258).every((byte) => byte === 0)).toBe(true);
    expect(String.fromCharCode(...inflated.data.subarray(3 * 258))).toBe("AB");
    // A stored final block whose NLEN is not LEN's complement: poppler only logs it.
    const stored = Uint8Array.of(0x78, 0x01, 0x01, 0x03, 0x00, 0x00, 0x00, 0x61, 0x62, 0x63);
    expect(await inflateBounded(stored, 100)).toMatchObject({ ok: false });
    expect(inflateLenient(stored, 2, 100)).toMatchObject({ end: "ended" });
    expect(String.fromCharCode(...inflateLenient(stored, 2, 100).data)).toBe("abc");
  });

  // Each stream below is refused by zlib and decoded by poppler (its FlateStream, which pdf.js
  // carries too) to exactly the bytes given, checked with poppler's pdfdetach on an embedded file.
  it.each([
    // Fixed Huffman: `A`, then literal/length codes 286 and 287 at distance 1, which xpdf's table
    // takes as 258-byte matches: 1 + 2 * 258 bytes.
    ["length codes 286 and 287", "7801731c03e30000", "A".repeat(517)],
    // A dynamic block whose code lengths open with a 16 (repeat the previous length): none came
    // before, so it repeats 0; `A` and `B` then have 2-bit codes.
    ["a code length 16 with no length before it", "780105e005010000008020f430fd3f0a3a", "ABA"],
    // Three 1-bit literal/length codes, for `A`, `B` and the end: the third wraps onto the first's
    // code and replaces it, so bit 1 is `B` and bit 0 ends the block.
    ["an over-subscribed code", "780105e00109000000002064d3fea174", "BB"],
    // A dynamic block whose end code is 1 bit long and whose longest code is 15: after it the decoder
    // has bytes buffered, and the stored block after it takes its LEN from past them, so its first
    // stored byte is lost and the bytes after the block come out too.
    ["a stored block after bytes a code lookup read ahead", "789c04e0810d000000c0b0c526e71f1459020300fcff58595a51525354", "AAYZQRST"],
  ])("decodes %s as poppler does", async (_label, hex, expected) => {
    const zlib = Uint8Array.from(Buffer.from(hex, "hex"));
    expect(await inflateBounded(zlib, 1_000)).toMatchObject({ ok: false, reason: "corrupt" });
    expect(String.fromCharCode(...inflateLenient(zlib, 2, 1_000).data)).toBe(expected);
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

  it("decodes a stored block after the Huffman blocks zlib writes from the byte it starts at", () => {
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
        expect(inflated.end).toBe("ended");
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
    expect(inflateLenient(storedBlock, 2, 4096).end).toBe("ended");
    // Four letters, no repeats a match would take: one Huffman block of literals.
    const literals = new Uint8Array(deflateSync(Uint8Array.from({ length: 5000 }, (_, i) => 0x41 + (((i * 7919) >> 3) & 3)), { strategy: constants.Z_HUFFMAN_ONLY }));
    expect(inflateLenient(literals, 2, 5000).end).toBe("ended");
    for (const limit of [0, 1, 100, 4999]) {
      const inflated = inflateLenient(literals, 2, limit);
      expect(inflated.end, String(limit)).toBe("over");
      expect(inflated.data.length).toBeLessThanOrEqual(limit);
    }
  });

  it("stops once its work passes the limit, whatever the blocks cost: code tables, empty blocks, one long block", () => {
    const blocks = concatBytes([Uint8Array.of(0x78, 0x01), tinyDynamicDeflateBlocks(20_000)]);
    expect(inflateLenient(blocks, 2, 1_000).end).toBe("ended");
    // Each block's code tables count, not only its eight bytes.
    expect(inflateLenient(blocks, 2, 1_000).work).toBeGreaterThan(20_000 * 600);
    for (const workLimit of [0, 10_000, 1_000_000]) {
      const inflated = inflateLenient(blocks, 2, 1_000, workLimit);
      expect(inflated.end, String(workLimit)).toBe("work");
      expect(inflated.work, String(workLimit)).toBeLessThan(workLimit + 64);
    }
    // Empty stored blocks, five bytes each: their block weight counts too.
    const stored = concatBytes([Uint8Array.of(0x78, 0x01), ...Array.from({ length: 50_000 }, () => Uint8Array.of(0x00, 0x00, 0x00, 0xff, 0xff))]);
    const storedStop = inflateLenient(stored, 2, 1_000, 10_000);
    expect(storedStop.end).toBe("work");
    expect(storedStop.work).toBeLessThan(10_000 + 64);
    // Inside one long block of 15-bit codes too.
    const long = concatBytes([Uint8Array.of(0x78, 0x01), longCodeDeflateBlock(1_000_000)]);
    const stopped = inflateLenient(long, 2, 10_000_000, 100_000);
    expect(stopped.end).toBe("work");
    expect(stopped.work).toBeLessThan(100_000 + 64);
    expect(stopped.data.length).toBeLessThan(100_000);
    const zlib = new Uint8Array(deflateSync(sample(100_000, 9)));
    expect(inflateLenient(zlib, 2, 1_000_000, 50).end).toBe("work");
    expect(inflateLenient(zlib, 2, 1_000_000, 10_000_000).end).toBe("ended");
  });

  it("charges a dynamic header by the code lengths it reads and the tables it builds, and stops inside one at the work limit", () => {
    // 287 code-length symbols of one bit and two tables for nothing out: 45 bytes a block, about
    // 1.5 us each. Charged 346 units, 5 ns each, they took 20 MiB past the time limit under the work
    // cap; at 992 a block (a unit a symbol), measured 1.5 ns a unit, the cap is about 220 ms of them.
    const blocks = oneBitHeaderDeflateBlocks(8_000);
    const z = concatBytes([Uint8Array.of(0x78, 0x01), blocks, Uint8Array.of(0x03, 0x00, 0x00, 0x00, 0x00, 0x01)]);
    expect(inflateSync(z)).toHaveLength(0); // zlib takes them
    const whole = inflateLenient(z, 2, 1_000);
    expect(whole).toMatchObject({ end: "ended", data: new Uint8Array(0) });
    expect(whole.work / 8_000).toBeGreaterThanOrEqual(990);
    expect(whole.work / blocks.length).toBeGreaterThan(20);
    // A table of 256 8-bit codes for 22 bytes: each code placed and its entry written count, about 2.2 us a block.
    const full = concatBytes([Uint8Array.of(0x78, 0x01), byteCodeHeaderDeflateBlocks(8_000), Uint8Array.of(0x03, 0x00, 0x00, 0x00, 0x00, 0x01)]);
    expect(inflateSync(full)).toHaveLength(0);
    expect(inflateLenient(full, 2, 1_000).work / 8_000).toBeGreaterThanOrEqual(1_200);
    // Checked at each code-length symbol, not only before a table: a limit anywhere in a header stops it there.
    for (let workLimit = 20_000; workLimit < 23_200; workLimit += 7) {
      const stopped = inflateLenient(z, 2, 1_000, workLimit);
      expect(stopped.end, String(workLimit)).toBe("work");
      expect(stopped.work, String(workLimit)).toBeLessThanOrEqual(workLimit + 32); // a block's weight and header bits past it
    }
  });

  it("counts what it puts out as work, so the bytes slowest to put out stop at the work limit", () => {
    // A byte out for each bit in: its input alone was the work, an eighth of what it cost.
    const z = oneBitCodeZlib("literals", 10_000_000, "decoys");
    const whole = inflateLenient(z, 2, 20_000_000);
    expect(whole.end).toBe("ended");
    expect(whole.work).toBeGreaterThan(whole.data.length + z.length - 2);
    const stopped = inflateLenient(z, 2, 20_000_000, 1_000_000);
    expect(stopped.end).toBe("work");
    expect(stopped.work).toBeLessThan(1_000_000 + 64);
    expect(stopped.data.length).toBeLessThan(1_000_000);
    // A stored block and a long match are checked before they are put out, not after.
    const stored = Uint8Array.of(0x78, 0x01, 0x01, 0x00, 0x10, 0xff, 0xef, ...new Uint8Array(4096).fill(0x41));
    expect(inflateLenient(stored, 2, 10_000, 4_000)).toMatchObject({ end: "work", data: new Uint8Array(0) });
    const runs = new Uint8Array(deflateSync(new Uint8Array(100_000))); // 258-byte matches
    for (let workLimit = 10_000; workLimit < 10_300; workLimit += 1) {
      const stopped = inflateLenient(runs, 2, 200_000, workLimit);
      expect(stopped.end).toBe("work");
      expect(stopped.work, String(workLimit)).toBeLessThanOrEqual(workLimit + 16);
    }
  });

  it("given zlib's output, holds nothing while it puts out the same, and a buffer of its own from where it parts", async () => {
    const streams = [
      new Uint8Array(deflateSync(sample(200_000, 3))),
      new Uint8Array(deflateSync(sample(200_000, 4), { level: 0 })), // stored blocks
      oneBitCodeZlib("matches", 3_000_000, "random"),
      oneBitCodeZlib("literals", 3_000_000, "decoys"),
    ];
    for (const zlib of streams) {
      const same = new Uint8Array(inflateSync(zlib));
      const plain = inflateLenient(zlib, 2, 10_000_000);
      const inStep = inflateLenient(zlib, 2, 10, Number.POSITIVE_INFINITY, same); // `limit` is for what parts
      expect(inStep).toMatchObject({ end: "ended", diverged: false, work: plain.work });
      expect(inStep.data.buffer).toBe(same.buffer);
      expect(inStep.data).toHaveLength(same.length);
      // Where `same` runs on past it, its output is the start of `same`; past its end, it parts.
      const longer = concatBytes([same, ascii("more")]);
      expect(inflateLenient(zlib, 2, 10, Number.POSITIVE_INFINITY, longer)).toMatchObject({ diverged: false, data: same });
      const shorter = same.subarray(0, same.length - 1);
      const past = inflateLenient(zlib, 2, 10_000_000, Number.POSITIVE_INFINITY, shorter);
      expect(past.diverged).toBe(true);
      expect(Buffer.from(past.data).equals(Buffer.from(plain.data))).toBe(true);
      // A byte that differs anywhere, in a literal, a match or a stored block: from there it is its own.
      for (const at of [0, 1, 7, 70_000, Math.floor(same.length / 2), same.length - 1]) {
        const changed = same.slice();
        changed[at] = (changed[at] as number) ^ 1;
        const parted = inflateLenient(zlib, 2, 10_000_000, Number.POSITIVE_INFINITY, changed);
        expect(parted.diverged, String(at)).toBe(true);
        expect(Buffer.from(parted.data).equals(Buffer.from(plain.data)), String(at)).toBe(true);
        expect(parted.data.buffer).not.toBe(changed.buffer);
        expect(inflateLenient(zlib, 2, at, Number.POSITIVE_INFINITY, changed).end, String(at)).toBe("over");
      }
    }
    // poppler's reading of a stored block a byte late: zlib's output is 65,537 bytes.
    const misread = misreadStoredZlib(deflateRuns("BT ET\n", 100));
    const zlibOutput = new Uint8Array(inflateSync(misread));
    const parted = inflateLenient(misread, 2, 1_000_000, Number.POSITIVE_INFINITY, zlibOutput);
    expect(parted.diverged).toBe(true);
    expect(Buffer.from(parted.data).equals(Buffer.from(inflateLenient(misread, 2, 1_000_000).data))).toBe(true);
  }, 20_000);

  it("stays linear on 20 MB of empty blocks, and reports the work they cost", () => {
    // A fixed-Huffman block that is only its end code: ten bits in (0, 1, 0, then seven 0s), nothing
    // out. Four of them fill five bytes.
    const bytes = new Uint8Array(20_000_000);
    for (let bit = 17; bit + 9 <= bytes.length * 8; bit += 10) bytes[bit >> 3] = (bytes[bit >> 3] as number) | (1 << (bit & 7));
    bytes[0] = 0x78;
    bytes[1] = 0x9c;
    const started = performance.now();
    const inflated = inflateLenient(bytes, 2, 1_000_000);
    // Heavy: 105 to 110 ms alone, 540 in a loaded run; the fixed tables rebuilt a block: past 45 s.
    expect(performance.now() - started).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
    expect(inflated.data).toHaveLength(0);
    expect(inflated.work).toBeGreaterThan(20_000_000);
  });
});

describe("inflateStrict", () => {
  const inflate = (zlib: Uint8Array): Uint8Array => new Uint8Array(inflateSync(zlib));
  const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, k) => byte === b[k]);
  const sample = (size: number, seed: number, alphabet: number): Uint8Array => {
    let state = seed;
    return Uint8Array.from({ length: size }, () => {
      state = (state * 1103515245 + 12345) >>> 0;
      return 0x20 + ((state >>> 16) % alphabet);
    });
  };
  /** `inflateBounded`'s reading (zlib's `DecompressionStream`, which decided a strict start before) as `inflateStrict`'s `end`. */
  const zlibEnd = async (zlib: Uint8Array, limit = 100_000_000): Promise<string> => {
    const inflated = await inflateBounded(zlib, limit);
    return inflated.ok ? "ok" : inflated.reason === "budget" ? "over" : "corrupt";
  };
  const withAdler = (raw: Uint8Array, output: Uint8Array): Uint8Array => {
    let a = 1;
    let b = 0;
    for (const byte of output) {
      a = (a + byte) % 65521;
      b = (b + a) % 65521;
    }
    return concatBytes([Uint8Array.of(0x78, 0x01), raw, Uint8Array.of(b >>> 8, b & 0xff, a >>> 8, a & 0xff)]);
  };
  /** Several deflate streams' blocks as one, each but the last ended by a sync flush (an empty stored block after its Huffman blocks). */
  const flushed = (parts: readonly Uint8Array[], options: object = {}): [Uint8Array, Uint8Array] => {
    const raw = parts.map((part, k) => new Uint8Array(deflateRawSync(part, k < parts.length - 1 ? { ...options, finishFlush: constants.Z_SYNC_FLUSH } : options)));
    const output = concatBytes(parts);
    return [withAdler(concatBytes(raw), output), output];
  };
  const streams = (): [string, Uint8Array][] => {
    const out: [string, Uint8Array][] = [];
    for (let seed = 1; seed <= 48; seed += 1) {
      const data = sample(seed * 3_000, seed, [4, 40, 224][seed % 3] as number);
      const options = { level: seed % 10, strategy: [0, 1, 2, 3, 4][seed % 5] as number, windowBits: 9 + (seed % 7), memLevel: 1 + (seed % 9) };
      out.push([JSON.stringify(options), new Uint8Array(deflateSync(data, options))]);
      const parts = Array.from({ length: 2 + (seed % 4) }, (_, k) => sample(500 + ((seed * 7919 + k * 104729) % 9_000), seed * 10 + k, [4, 40, 224][(seed + k) % 3] as number));
      out.push([`flushed ${JSON.stringify(options)}`, flushed(parts, { level: options.level, strategy: options.strategy, memLevel: options.memLevel })[0]]);
    }
    return out;
  };

  it("inflates what zlib inflates, byte for byte, over the streams zlib's encoder makes, sync-flushed ones too", () => {
    for (const [label, zlib] of streams()) {
      const inflated = inflateStrict(zlib, 10_000_000);
      expect(inflated.end, label).toBe("ok");
      expect(same(inflated.data, inflate(zlib)), label).toBe(true);
    }
  });

  it("refuses what zlib refuses: its header checks, block type 3, a bad NLEN, bad codes, a match too far back, the Adler-32 and any byte after it", async () => {
    const valid = new Uint8Array(deflateSync(sample(3_000, 5, 40)));
    const raw = new Uint8Array(deflateRawSync(sample(3_000, 5, 40)));
    const badAdler = valid.slice();
    badAdler[badAdler.length - 1] = (badAdler[badAdler.length - 1] as number) ^ 1;
    // A fixed block whose first code is a match: nothing before it to copy.
    const w: number[] = [1, 1, 0];
    const code = (value: number, length: number) => {
      for (let k = length - 1; k >= 0; k -= 1) w.push((value >> k) & 1);
    };
    code(1, 7); // length 3
    code(0, 5); // distance 1
    code(0, 7); // end
    const tooFar = Uint8Array.from({ length: Math.ceil(w.length / 8) }, (_, k) => w.slice(8 * k, 8 * k + 8).reduce((byte, bit, j) => byte | (bit << j), 0));
    const cases: [string, Uint8Array][] = [
      ["no bytes", new Uint8Array(0)],
      ["a header alone", Uint8Array.of(0x78, 0x9c)],
      ["not deflate", Uint8Array.of(0x79, 0x9c, ...valid.subarray(2))],
      ["a broken header checksum", Uint8Array.of(0x78, 0x9d, ...valid.subarray(2))],
      ["a 64K window (CINFO 8)", Uint8Array.of(0x88, 0x98, ...valid.subarray(2))],
      ["a preset dictionary", Uint8Array.of(0x78, 0xbb, 1, 2, 3, 4, ...valid.subarray(2))],
      ["block type 3", Uint8Array.of(0x78, 0x9c, 0x07, 0, 0, 0, 0)],
      ["a stored block's bad NLEN", Uint8Array.of(0x78, 0x01, 0x01, 0x03, 0x00, 0x00, 0x00, 0x61, 0x62, 0x63, 0x02, 0x4d, 0x01, 0x27)],
      ["length codes 286 and 287", Uint8Array.from(Buffer.from("7801731c03e30000", "hex"))],
      ["a code length 16 with no length before it", Uint8Array.from(Buffer.from("780105e005010000008020f430fd3f0a3a", "hex"))],
      ["an over-subscribed code", Uint8Array.from(Buffer.from("780105e00109000000002064d3fea174", "hex"))],
      ["an incomplete code of more than one bit", concatBytes([Uint8Array.of(0x78, 0x01), tinyDynamicDeflateBlocks(1), Uint8Array.of(0x03, 0x00, 0x00, 0x00, 0x00, 0x01)])],
      ["a match before the output's start", withAdler(tooFar, new Uint8Array(0))],
      ["a bad Adler-32", badAdler],
      ["a byte after the stream", concatBytes([valid, Uint8Array.of(0x0a)])],
      ["no Adler-32", Uint8Array.of(0x78, 0x9c, ...raw)],
    ];
    for (const [label, zlib] of cases) {
      expect(await zlibEnd(zlib), label).toBe("corrupt");
      expect(inflateStrict(zlib, 1_000_000).end, label).toBe("corrupt");
    }
    // Cut anywhere: what there is is put out, then refused, as zlib does.
    for (let cut = 0; cut < valid.length; cut += 1) expect(inflateStrict(valid.subarray(0, cut), 1_000_000).end, String(cut)).toBe("corrupt");
    expect(inflateStrict(valid, 1_000_000).end).toBe("ok");
  });

  it("refuses a match from past the window its header names, the safe way, where zlib's own refusal depends on where its output buffers fall", async () => {
    // A 512-byte window (CINFO 1), then a match 1,000 bytes back: zlib's inflate takes it only from
    // output its current call put out, so the same stream passes or fails as its buffers fall.
    const output = concatBytes([sample(1_000, 3, 200), sample(1_000, 3, 200).subarray(0, 258)]);
    const zlib = new Uint8Array(deflateSync(output, { windowBits: 15 }));
    zlib[0] = 0x18;
    zlib[1] = 0x00;
    while (((zlib[0] << 8) | (zlib[1] as number)) % 31 !== 0) zlib[1] = (zlib[1] as number) + 1;
    expect(inflateStrict(zlib, 1_000_000).end).toBe("corrupt");
    expect(inflateLenient(zlib, 2, 1_000_000).data).toHaveLength(output.length); // the readers take it
  });

  it("is over past its limit as inflateBounded is, and stops at its work limit as inflateLenient does", async () => {
    const zlib = await deflateZlib(ascii("A".repeat(50_000)));
    for (const limit of [0, 1, 49_999, 50_000]) {
      expect(inflateStrict(zlib, limit).end, String(limit)).toBe(await zlibEnd(zlib, limit));
      expect(inflateStrict(zlib, limit).data.length).toBeLessThanOrEqual(limit);
    }
    const stored = Uint8Array.of(0x78, 0x01, 0x01, 0x00, 0x10, 0xff, 0xef, ...new Uint8Array(4096).fill(0x41));
    expect(inflateStrict(stored, 4095).end).toBe("over");
    const blocks = concatBytes([Uint8Array.of(0x78, 0x01), oneBitHeaderDeflateBlocks(8_000), Uint8Array.of(0x03, 0x00, 0x00, 0x00, 0x00, 0x01)]);
    for (let workLimit = 20_000; workLimit < 23_200; workLimit += 7) {
      const stopped = inflateStrict(blocks, 1_000, workLimit);
      expect(stopped.end, String(workLimit)).toBe("work");
      expect(stopped.work, String(workLimit)).toBeLessThanOrEqual(workLimit + 32);
    }
    // After bytes put out, a header is checked against the work they cost too.
    const lead = new Uint8Array(deflateRawSync(sample(5_000, 2, 224), { finishFlush: constants.Z_SYNC_FLUSH }));
    const after = concatBytes([Uint8Array.of(0x78, 0x01), lead, oneBitHeaderDeflateBlocks(80)]);
    const before = inflateLenient(after, 2, 100_000, Number.POSITIVE_INFINITY);
    expect(before.data).toHaveLength(5_000);
    for (let workLimit = before.work - 60_000; workLimit < before.work - 50_000; workLimit += 13) {
      for (const stopped of [inflateStrict(after, 100_000, workLimit), inflateLenient(after, 2, 100_000, workLimit)]) {
        expect(stopped.end, String(workLimit)).toBe("work");
        expect(stopped.data.length).toBe(5_000);
        expect(stopped.work, String(workLimit)).toBeLessThanOrEqual(workLimit + 32);
      }
    }
  });

  it("counts work as inflateLenient does, and the Adler-32 a unit every eight bytes", () => {
    const end = Uint8Array.of(0x03, 0x00, 0x00, 0x00, 0x00, 0x01);
    // Pinned: a weight changed here is a decision on what a unit costs (`WORK_PER_FILE_BYTE`).
    const oneBit = concatBytes([Uint8Array.of(0x78, 0x01), oneBitHeaderDeflateBlocks(8_000), end]);
    expect(inflateStrict(oneBit, 1_000)).toMatchObject({ end: "ok", work: 7_938_024 });
    expect(inflateLenient(oneBit, 2, 1_000).work).toBe(7_938_024 - 6); // no header or Adler-32
    const byteCodes = concatBytes([Uint8Array.of(0x78, 0x01), byteCodeHeaderDeflateBlocks(8_000), end]);
    expect(inflateStrict(byteCodes, 1_000)).toMatchObject({ end: "ok", work: 9_759_024 });
    const literals = oneBitCodeZlib("literals", 1_000_000, "decoys");
    const strict = inflateStrict(literals, 2_000_000);
    expect(strict.end).toBe("ok");
    expect(strict.work).toBe(inflateLenient(literals, 2, 2_000_000).work + 6 + (strict.data.length >> 3));
  });

  it("clears a table of no codes whole: a length code with no distance code is refused, whatever an earlier table held", async () => {
    // `A`, then a length code in a block with no distance codes. The tables are shared across calls,
    // so the one before fills the distance table's first entry.
    const filled = dynamicDeflateZlib([{ literals: [...new Array<number>(65).fill(0), 1, ...new Array<number>(190).fill(0), 2, 2], distances: [1, 1], symbols: [65, [257, 0, 0, 0, 0, 0]] }], ascii("AAAA"));
    expect(String.fromCharCode(...inflateStrict(filled, 100).data)).toBe("AAAA");
    expect(inflateStrict(filled, 100).end).toBe("ok");
    const none = dynamicDeflateZlib([{ literals: [...new Array<number>(65).fill(0), 1, ...new Array<number>(190).fill(0), 2, 2], distances: [0], symbols: [65, [257, 0, 0, 0, 0, 0], 65] }], ascii("A"));
    expect(await zlibEnd(none)).toBe("corrupt");
    expect(inflateStrict(none, 100)).toMatchObject({ end: "corrupt", data: ascii("A") });
    inflateStrict(filled, 100);
    expect(inflateLenient(none, 2, 100)).toMatchObject({ end: "ended", data: ascii("A") });
  });

  it("says where xpdf's reading parts from it: a stored block whose LEN xpdf reads past bytes it read ahead", () => {
    const misread = misreadStoredZlib(deflateRuns("BT ET\n", 100));
    const strict = inflateStrict(misread, 1_000_000);
    expect(strict.end).toBe("ok");
    expect(same(strict.data, inflate(misread))).toBe(true);
    expect(strict.parts).not.toBeNull();
    // From there on, as from the start: poppler's reading in step with zlib's, parting at that block.
    const whole = inflateLenient(misread, 2, 1_000_000, Number.POSITIVE_INFINITY, strict.data);
    const resumed = inflateLenient(misread, 0, 1_000_000, Number.POSITIVE_INFINITY, strict.data, strict.parts ?? undefined);
    expect(resumed).toMatchObject({ end: whole.end, diverged: true });
    expect(same(resumed.data, whole.data)).toBe(true);
    expect(resumed.work).toBeLessThan(whole.work);
    // A stored block at the start, or after one, is read from the same byte by both.
    expect(inflateStrict(oneBitCodeZlib("literals", 100_000, "decoys"), 1_000_000).parts).toBeNull();
    expect(inflateStrict(new Uint8Array(deflateSync(sample(200_000, 4, 224), { level: 0 })), 1_000_000).parts).toBeNull();
  });

  it("parts only where inflateLenient's reading may differ, and from there it reads as from the start, over the streams zlib's encoder makes", () => {
    for (const [label, zlib] of streams()) {
      const strict = inflateStrict(zlib, 10_000_000);
      const whole = inflateLenient(zlib, 2, 10_000_000, Number.POSITIVE_INFINITY, strict.data);
      if (!strict.parts) {
        expect(whole, label).toMatchObject({ end: "ended", diverged: false });
        expect(whole.data, label).toHaveLength(strict.data.length);
        continue;
      }
      const resumed = inflateLenient(zlib, 0, 10_000_000, Number.POSITIVE_INFINITY, strict.data, strict.parts);
      expect(resumed, label).toMatchObject({ end: whole.end, diverged: whole.diverged });
      expect(same(resumed.data, whole.data), label).toBe(true);
    }
  });

  it("parts where xpdf's buffer holds a whole byte at a stored block's header, and nowhere else, whatever the bits before it", () => {
    // A dynamic block whose end code is `eob` bits and whose longest code is 15 (xpdf reads 15 bits
    // ahead for each), `pad` literals of each length before it, then a stored block and an empty last block.
    let parts = 0;
    let none = 0;
    for (let eob = 1; eob <= 9; eob += 1) {
      for (let pad = 0; pad < 12; pad += 1) {
        const literals = new Array<number>(257).fill(0);
        for (let length = 1; length <= 15; length += 1) if (length !== eob) literals[64 + length] = length;
        literals[90] = 15;
        literals[256] = eob;
        const coded = literals.flatMap((length, symbol) => (length && symbol < 256 ? [symbol] : []));
        const symbols = Array.from({ length: pad }, (_, k) => coded[(k * 7 + eob) % coded.length] as number);
        const stored = sample(300 + pad, eob * 100 + pad, 224);
        const zlib = dynamicDeflateZlib(
          [{ literals, distances: [0], symbols }, { stored }, { literals, distances: [0], symbols: [] }],
          concatBytes([Uint8Array.from(symbols), stored]),
        );
        const strict = inflateStrict(zlib, 1_000_000);
        expect(strict.end, `${eob} ${pad}`).toBe("ok");
        const whole = inflateLenient(zlib, 2, 1_000_000, Number.POSITIVE_INFINITY, strict.data);
        if (!strict.parts) {
          none += 1;
          expect(whole, `${eob} ${pad}`).toMatchObject({ end: "ended", diverged: false });
          expect(whole.data).toHaveLength(strict.data.length);
          continue;
        }
        parts += 1;
        expect(strict.parts.n, `${eob} ${pad}`).toBe(pad);
        const resumed = inflateLenient(zlib, 0, 1_000_000, Number.POSITIVE_INFINITY, strict.data, strict.parts);
        expect(resumed, `${eob} ${pad}`).toMatchObject({ end: whole.end, diverged: whole.diverged });
        expect(same(resumed.data, whole.data), `${eob} ${pad}`).toBe(true);
      }
    }
    expect(parts).toBeGreaterThan(10);
    expect(none).toBeGreaterThan(10);
  });
});

describe("streamDataStarts", () => {
  const starts = (text: string): number[] => Array.from(streamDataStarts(ascii(text)));

  it("finds every stream keyword a reader could take, wherever it sits, its data on the next line", () => {
    expect(starts("<<>>stream\nDATA")).toEqual([11]);
    expect(starts("<<>> stream\r\nDATA")).toEqual([13]);
    expect(starts("<<>>\nstream\rDATA")).toEqual([12]);
    expect(starts("<<>>stream  % junk\nDATA")).toEqual([19]);
    expect(starts("stream")).toEqual([6]);
    expect(starts("stream stream\nX")).toEqual([14]); // one line, one data start
    // In a string, in another stream's data, past an `endobj`: all of them.
    expect(starts("(x stream\nA) endobj stream\nB")).toEqual([10, 27]);
    // Not part of a longer token.
    expect(starts("endstream /Upstream streams xstream streamx")).toEqual([]);
  });

  it("stays linear on 20 MB of keywords", () => {
    for (const unit of ["stream\n", "stream ", "/A85 stream\n", "/#41#48x"]) {
      const bytes = ascii(unit.repeat(Math.floor(20_000_000 / unit.length)));
      const started = performance.now();
      const found = streamDataStarts(bytes);
      // Heavy: up to 70 ms a unit alone, 360 in a full run; without the skip of keywords on a line
      // already read: past 45 s (and the result check above).
      expect(performance.now() - started, unit).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
      expect(found, unit).toHaveLength(unit === "stream\n" || unit === "/A85 stream\n" ? Math.floor(20_000_000 / unit.length) : unit === "stream " ? 1 : 0);
    }
  });
});

describe("candidateChains", () => {
  const chains = (text: string) => candidateChains(ascii(text))?.map((chain) => chain.join(" "));

  it("reads every array anywhere with a FlateDecode and more, escapes decoded, metered filters only", () => {
    expect(chains("<< /Filter [/AHx /Fl] >>")).toEqual(["ASCIIHexDecode FlateDecode"]);
    // In a string or a comment too, under any key or none; one lone FlateDecode is no chain.
    expect(chains("(/K [/A#385 /F#6c]) % [/FlateDecode /FlateDecode]\n [/Fl] /Filter /Fl")).toEqual([
      "ASCII85Decode FlateDecode",
      "FlateDecode FlateDecode",
    ]);
    // `/Crypt`, image codecs and unknown names pass bytes through; LZW and no FlateDecode: nothing.
    expect(chains("[/Crypt /RL /DCTDecode /Fl] [/LZW /Fl] [/AHx /A85] [/AHx /Fl] [/ASCIIHexDecode /FlateDecode]")).toEqual([
      "RunLengthDecode FlateDecode",
      "ASCIIHexDecode FlateDecode",
    ]);
    expect(chains("[/AHx %c\n /Fl]")).toEqual(["ASCIIHexDecode FlateDecode"]);
    // A last ASCIIHex layer is dropped: it puts out less than it reads, and nothing after it inflates.
    expect(chains("[/Fl /AHx] [/A85 /Fl /AHx /AHx] [/A85 /Fl]")).toEqual(["ASCII85Decode FlateDecode"]);
    // A name that opens with an escape.
    expect(chains("[/#41Hx /Fl] [/AHx /#46l] [/#46lateDecode /#52L]")).toEqual(["ASCIIHexDecode FlateDecode", "FlateDecode RunLengthDecode"]);
  });

  it("charges its work to the counter it is given, and stops past its limit", () => {
    // Pinned: a weight changed here is a decision on what a unit costs (see BRACKET_WORK).
    const counted = (text: string) => {
      const work = { spent: 0, limit: Number.POSITIVE_INFINITY };
      candidateChains(ascii(text), work);
      return work.spent;
    };
    expect(counted("[/AHx /Fl]")).toBe(50);
    expect(counted("[/AHx /Fl] [8 0 R /Fl] 8 0 obj /A85 endobj")).toBe(140); // `/A85`, read for a name object, 4 of it
    expect(counted("[/".repeat(1_000))).toBe(31_000);
    expect(counted("[".repeat(1_000))).toBe(6_000);
    // Past its limit: null, which capture refuses.
    const work = { spent: 0, limit: 10_000 };
    expect(candidateChains(ascii("[/".repeat(1_000)), work)).toBeNull();
    expect(work.spent).toBeLessThan(10_050);
  });

  it.each([
    ["]", "[/AHx /Cry#7]t /Fl]"],
    ["%", "[/AHx /Cry#7%t /Fl]"],
    [")", "[/AHx /Cry#7)t /Fl]"],
    ["[", "[/AHx /Cry#7[t /Fl]"],
    ["a space", "[/AHx /Cry#7 t /Fl]"],
  ])("reads an array on past a name that takes %s in after `#` and one hex digit, as poppler does", (_label, array) => {
    // `/Cry#7]t` is `/Crypt` to poppler (0x70), which passes the bytes through; pdf.js ends the name,
    // and the array, at the `]`. Both readings are kept.
    expect(chains(array)).toEqual(["ASCIIHexDecode FlateDecode"]);
    expect(chains(`[/Fl /AHx#7]] ${array.replace("/Fl", "/RL /Fl")}`)?.sort()).toEqual(["ASCIIHexDecode RunLengthDecode FlateDecode"]);
  });

  it.each([
    ["a bare minus", "[8 - R /Fl]"],
    ["a bare plus", "[8 + R /Fl]"],
    ["an attached minus", "[8- R /Fl]"],
    ["an attached plus", "[8+ R /Fl]"],
    ["a signed generation, attached", "[8-0 R /Fl]"],
    ["a plus generation, attached", "[8+0 R /Fl]"],
    ["a sign on the R", "[8 -R /Fl]"],
    ["a signed number", "[+8 0 R /Fl]"],
    ["a sign and a line break (pdf.js)", "[+\n8 0 R /Fl]"],
    ["a point (pdf.js)", "[8. 0 R /Fl]"],
    ["a point in the generation (pdf.js)", "[8 0. R /Fl]"],
    ["an exponent (pdf.js)", "[8e0 0 R /Fl]"],
  ])("reads a reference spelled with %s as any name object, since a reader may lex it as object 8", (_label, array) => {
    expect(chains(`8 0 obj /AHx endobj ${array}`)).toEqual(["ASCIIHexDecode FlateDecode"]);
    expect(chains(`8 0 obj /AHx endobj 9 0 obj /RL endobj ${array}`)?.sort()).toEqual(["ASCIIHexDecode FlateDecode", "RunLengthDecode FlateDecode"]);
  });

  it("reads a reference after a name however it is spelled, and a plain one as the object it names", () => {
    expect(chains("9 0 obj /RL endobj [/Fl 9 - R]")).toEqual(["FlateDecode RunLengthDecode"]);
    expect(chains("8 0 obj /AHx endobj 9 0 obj /RL endobj [8 0 R /Fl]")).toEqual(["ASCIIHexDecode FlateDecode"]);
    // A number with no `R` after it: no reader applies a chain that holds one.
    expect(chains("8 0 obj /AHx endobj [/AHx 8 /Fl] [/AHx 8 0 /Fl]")).toEqual([]);
  });

  it("takes a name object for each number its header may be read as, an xref offset inside it included", () => {
    // `28 0 obj` read from its `8` is `8 0 obj` to poppler and pdf.js; `08` is 8.
    expect(chains("28 0 obj /AHx endobj [8 0 R /Fl]")).toEqual(["ASCIIHexDecode FlateDecode"]);
    expect(chains("98 0 obj /A85 endobj [8 0 R /Fl] [98 0 R /Fl]")).toEqual(["ASCII85Decode FlateDecode"]);
    expect(chains("108 0 obj /RL endobj [8 0 R /Fl]")).toEqual(["RunLengthDecode FlateDecode"]);
    expect(chains("28 0 obj /AHx endobj [2 0 R /Fl] [7 0 R /Fl]")).toEqual([]);
  });

  it("reads each reference in an array as any `N G obj /Name` object numbered N, or as no filter without one", () => {
    expect(chains("8 0 obj /AHx endobj [8 0 R /Fl]")).toEqual(["ASCIIHexDecode FlateDecode"]);
    expect(chains("8 0obj %c\n/A85 endobj 9 0 obj /Fl endobj [8 0 R 9 0R]")).toEqual(["ASCII85Decode FlateDecode"]);
    // Two objects 8: either may be the one a reader's xref points at.
    expect(chains("8 0 obj /AHx endobj 8 1 obj /RL endobj [8 0 R 8 %c\n 0 R /Fl]")?.sort()).toEqual(
      ["ASCIIHexDecode ASCIIHexDecode FlateDecode", "ASCIIHexDecode RunLengthDecode FlateDecode", "RunLengthDecode ASCIIHexDecode FlateDecode", "RunLengthDecode RunLengthDecode FlateDecode"].sort(),
    );
    // A name a reader passes bytes through may be what it fetches too.
    expect(chains("8 0 obj /AHx endobj 8 1 obj /Crypt endobj [8 0 R /RL /Fl]")?.sort()).toEqual(
      ["ASCIIHexDecode RunLengthDecode FlateDecode", "RunLengthDecode FlateDecode"].sort(),
    );
    // A header that does not read back as `N G` may be any object.
    expect(chains("x 0 obj /AHx endobj [3 0 R /Fl]")).toEqual(["ASCIIHexDecode FlateDecode"]);
    expect(chains("[3 0 R 4 0 R /Fl] 7 0 obj << /Type /Page >> endobj")).toEqual([]);
  });

  it("refuses more than it reads: chains, elements, readings of references", () => {
    const layers = ["/AHx", "/A85", "/RL", "/Fl"];
    const sixteen = Array.from({ length: 16 }, (_, i) => `[${layers[i % 4]} ${layers[i >> 2]} /Fl]`).join(" ");
    expect(chains(sixteen)).toHaveLength(16);
    expect(chains(`${sixteen} [/RL /RL /RL /Fl]`)).toBeUndefined();
    expect(chains(`[${"/AHx ".repeat(7)}/Fl]`)).toHaveLength(1);
    expect(chains(`[${"/AHx ".repeat(8)}/Fl]`)).toBeUndefined();
    expect(chains(`[${"/Kid ".repeat(500)}] [${"9 0 R ".repeat(500)}]`)).toEqual([]);
    expect(chains(`1 0 obj /AHx endobj 1 0 obj /RL endobj ${"[1 0 R 1 0 R /Fl] ".repeat(1000)}`)).toHaveLength(4);
    expect(chains(`1 0 obj /AHx endobj 1 0 obj /RL endobj ${"[1 0 R 1 0 R /Fl] ".repeat(2000)}`)).toBeUndefined();
    // Name objects, and the bytes its scan crosses: arrays opened in a comment read the same elements again.
    const names = (count: number) => Array.from({ length: count }, (_, i) => `${i + 1} 0 obj /AHx endobj`).join(" ");
    expect(chains(`${names(4_096)} [1 0 R /Fl]`)).toEqual(["ASCIIHexDecode FlateDecode"]);
    expect(chains(`${names(4_097)} [1 0 R /Fl]`)).toBeUndefined();
    const elements = (count: number) => `/${"A".repeat(31)}`.repeat(count);
    expect(chains(`[%\n${elements(10_000)}] [/AHx /Fl]`)).toEqual(["ASCIIHexDecode FlateDecode"]);
    expect(chains(`${"[%".repeat(4)}\n${elements(10_000)}] [/AHx /Fl]`)).toBeUndefined();
  });

  it("stays linear on 20 MB of arrays, names, references and comments", () => {
    for (const unit of ["[/AHx /Fl] ", "[/F [/F [/F ", "[/AHx %", "[%", `[/${"#41".repeat(500)} `, "[1 0 R 2 0 R ", "1 0 obj /Kid ", "[/a %[/a\n/a ", "[/A#7]#7]#7] ", "[8 - R 8- R "]) {
      const bytes = ascii(unit.repeat(Math.floor(20_000_000 / unit.length)));
      const started = performance.now();
      candidateChains(bytes);
      // Heavy: up to 370 ms a unit alone, 1.1 s in a full run; with no crossed-comment memo: past 45 s.
      expect(performance.now() - started, unit).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
    }
  }, 20_000);

  it.each([
    ["names", (k: number) => `${"[%".repeat(k)}\n`, `/${"A".repeat(31)}`],
    ["short names", (k: number) => `${"[%".repeat(k)}\n`, "/A"],
    ["references, with a name object", (k: number) => `9 0 obj /AHx endobj ${"[%".repeat(k)}\n`, "1 0 R "],
    ["references, each line opening an array in its comment", () => "9 0 obj /AHx endobj\n", "1 0 R %[\n"],
    ["names, each line opening an array in its comment", () => "", "/X %[\n"],
  ])("refuses 20 MB of %s that arrays opened in comments read again, under the time limit", (_label, head, unit) => {
    // Each `[` in a comment followed by `%` (or each `[` in a comment line) reads the elements after
    // the comment again: past twice the file, the scan refuses.
    for (const k of [16, 128, 2_000]) {
      const top = head(k);
      const bytes = ascii(`${top}${unit.repeat(Math.floor((20_000_000 - top.length) / unit.length))}`);
      const started = performance.now();
      expect(candidateChains(bytes), `${k}`).toBeNull();
      // Heavy: up to 330 ms alone, 1.2 s in a loaded run; with no bound on the elements read past the
      // file: past 45 s.
      expect(performance.now() - started, `${k}`).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
    }
    const name = ascii(`${"[%".repeat(2_000)}\n/${"A".repeat(20_000_000)}`);
    const started = performance.now();
    expect(candidateChains(name)).toBeNull();
    expect(performance.now() - started).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
  }, 20_000);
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
      // Heavy: 65 to 95 ms a unit alone; the dictionary's text read a byte at a time (`+=`): 535 ms,
      // caught by the 19 MB heap pin in parseFilterChain's cases.
      expect(performance.now() - started, unit).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
    }
  });

  it("says when no endstream follows a declared end, across any white space, and reads the same data", () => {
    const readAt = (length: number, eol: string) => {
      const bytes = ascii(`1 0 obj\n<< /Length ${length} >>\nstream\nDATAMORE${eol}endstream\nendobj\n`);
      const span = scanObjects(bytes, 10).spans[0];
      if (!span) throw new Error("fixture has no object");
      const stream = readStream(bytes.subarray(0, span.bodyEnd), span);
      return stream && [String.fromCharCode(...stream.data), stream.noEndstream];
    };
    for (const eol of ["", "\n", "\r\n", "\r", "\x00\n", " ".repeat(100)]) expect(readAt(8, eol), JSON.stringify(eol)).toEqual(["DATAMORE", undefined]);
    expect(readAt(4, "\n")).toEqual(["DATA", true]);
    expect(readAt(12, "\n")).toEqual(["DATAMORE\nend", true]);
  });

  it("reads an indirect /Length to endstream", () => {
    expect(read("<< /Length 6 0 R >>\nstream\nDATAMORE\nendstream")?.data).toBe("DATAMORE");
  });

  it("with firstKeyword, takes the first stream bytes, and keeps the strict chain beside the routed one", () => {
    const bytes = ascii("1 0 obj\n<< /Length 4 /T (x\nstream\nJUNK) /Filter /FlateDecode /Foo ) >>\nstream\nDATA\nendstream\nendobj\n");
    const span = scanObjects(bytes, 10).spans[0];
    if (!span) throw new Error("fixture has no object");
    const first = readStream(bytes.subarray(0, span.bodyEnd), span, true);
    expect(first && String.fromCharCode(...first.data)).toBe("JUNK");
    expect(first?.strictFilters).toEqual([UNREADABLE_FILTER]); // cut inside a string: it does not balance
    const plain = ascii("1 0 obj\n<< /Length 4 /Filter /FlateDecode /Foo ) >>\nstream\nDATA\nendstream\nendobj\n");
    const plainSpan = scanObjects(plain, 10).spans[0];
    if (!plainSpan) throw new Error("fixture has no object");
    expect(readStream(plain.subarray(0, plainSpan.bodyEnd), plainSpan)).toMatchObject({ filters: [UNREADABLE_FILTER], strictFilters: ["FlateDecode"] });
  });
});

describe("hasNameToken", () => {
  /** By both scans: `nameTokensIn` finds what `hasNameToken` does, several names in one pass. */
  const has = (text: string): boolean => {
    const bytes = new TextEncoder().encode(text);
    const found = hasNameToken(bytes, "Type0");
    expect(nameTokensIn(bytes, ["Differences", "Type0", "Type3"]).has("Type0")).toBe(found);
    return found;
  };

  it("nameTokensIn returns every name it finds, and only those", () => {
    const bytes = new TextEncoder().encode("/Differences [1 /a] /Type#33 /Type0X /T/Type1/");
    expect([...nameTokensIn(bytes, ["Type0", "Type3", "Differences", "MacRomanEncoding"])].sort()).toEqual(["Differences", "Type3"]);
  });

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

  // ISO 32000-1 §7.3.5: `#xx` in a name is the byte xx, so `/Encr#79pt` is `/Encrypt` (#653).
  const TOKENS: [string, string][] = [
    ["/Encrypt", "encrypted"],
    ["/JavaScript", "active_content"],
    ["/OpenAction", "active_content"],
    ["/AA ", "active_content"],
    ["/Launch", "active_content"],
    ["/XFA", "active_content"],
    ["/EmbeddedFile", "embedded_files"],
    ["/Filespec", "embedded_files"],
  ];
  const escapeAt = (token: string, at: number, hex: (code: number) => string): string =>
    `${token.slice(0, at)}#${hex(token.charCodeAt(at))}${token.slice(at + 1)}`;
  const upper = (code: number) => code.toString(16).toUpperCase().padStart(2, "0");
  const lower = (code: number) => code.toString(16).padStart(2, "0");

  it.each(TOKENS)("finds %s with any one name byte escaped, the byte after the slash included", (token, feature) => {
    const nameEnd = token.trimEnd().length;
    for (let at = 1; at < nameEnd; at += 1) {
      for (const hex of [upper, lower]) {
        const spelled = escapeAt(token, at, hex);
        expect({ spelled, found: detect(`<< ${spelled} 5 0 R >>`) }).toEqual({ spelled, found: [feature] });
      }
    }
  });

  it("finds a token with every name byte escaped, and still matches as a substring", () => {
    expect(detect("/#45#6E#63#72#79#70#74")).toEqual(["encrypted"]);
    expect(detect("/Embedded#46iles")).toEqual(["embedded_files"]);
  });

  it("misses an escape that decodes to another byte, a broken escape, and an escaped trailing space", () => {
    expect(detect("/Encr#78pt")).toEqual([]);
    expect(detect("/Encr#7")).toEqual([]);
    expect(detect("/Encr#7gpt")).toEqual([]);
    expect(detect("/#")).toEqual([]);
    // `/AA ` needs the space that ends the name; `#20` is a space inside the name, a different name.
    expect(detect("/AA#20")).toEqual([]);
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

  it.each([
    ["a string", "<< /T (Upstream report) >>"],
    ["a name", "<< /Upstream 1 >>"],
    ["a hex string", "<< /T <stream> >>"],
    ["a comment", "<< /A 1 >> % stream"],
    ["a string object", "(Upstream (nested) \\) stream)"],
  ])("the bytes in %s are no keyword: the object has no stream and ends at its own endobj", (_label, value) => {
    const result = scan(`1 0 obj\n${value}\nendobj\n${PAGES}3 0 obj\n<< /Length 3 >>\nstream\nabc\nendstream\nendobj\n`);
    expect(result.numbers).toEqual([1, 2, 3]);
    expect(result.body(0)).toBe(`\n${value}\n`);
    expect(result.data(0)).toBeNull();
    expect(result.data(2)).toBe("abc");
  });

  it("the stream keyword after a string that holds stream places the data, by the /Length after that string", () => {
    const content = "ab endstream endobj 9 0 obj cd";
    const result = scan(`1 0 obj\n<< /T (stream) /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n${PAGES}`);
    expect(result.numbers).toEqual([1, 2]);
    expect(result.data(0)).toBe(content);
  });

  it("the first endobj ends the object, in a string too, as after a string left open", () => {
    // The two look the same, and reading on would take the objects after an unclosed string.
    const result = scan(`1 0 obj\n<< /T (left open >>\nendobj\n${PAGES}3 0 obj\n<< /T (closes it) ) >>\nendobj\n`);
    expect(result.numbers).toEqual([1, 2, 3]);
  });

  it("an endobj that is a token of an open dictionary ends the object, whatever follows it", () => {
    const result = scan(`1 0 obj\n<< /A 1\nendobj\n(stream)\n${PAGES}`);
    expect(result.numbers).toEqual([1, 2]);
    expect(result.body(0)).toBe("\n<< /A 1\n");
  });

  it.each([
    ["dictionaries left open before a far endobj", (n: number) => `${n} 0 obj<</Length 0\nstream\n\nendstream `, "endobj\n"],
    ["keys that take the >> before the next header, ahead of one far endobj", (n: number) => `${n} 0 obj<</F>> `, "(stream)endobj "],
  ])("stays linear on 20,000 objects and 2 MB: %s", (_label, object, tail) => {
    // Without the allowance `readObject` works under, each object of the first row reads on to the end
    // of the file (7 s at a fifth of the size); the second pins a shape that is linear without it.
    const objects = Array.from({ length: 20_000 }, (_, i) => object(i + 1)).join("");
    const bytes = bytesOf(`%PDF-1.7\n${objects}${"/A ".repeat(700_000)}${tail}`);
    const started = performance.now();
    scanObjects(bytes, 20_001);
    expect(performance.now() - started).toBeLessThan(TIMING_LIMIT_MS);
  });

  it("stays linear where a closed value with no stream after it is cut at a header, ahead of 4 MB with no stream", () => {
    // Each object's value closes just before the far endobj. Looking for `stream` past that endobj read
    // the padding once per object (20 s).
    const size = 4_000_000;
    const count = Math.floor(0.98 * Math.sqrt((2 * size) / 13));
    const bytes = bytesOf(`%PDF-1.7\n${"1 0 obj<</F>>".repeat(count)}<</G(stream)>>X endobj\n${"s".repeat(size)}\n%%EOF\n`);
    const started = performance.now();
    scanObjects(bytes, count + 1);
    expect(performance.now() - started).toBeLessThan(TIMING_LIMIT_MS);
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
