// Synthetic byte fixtures for the knowledge tests (AGENTS.md §4.7).
//
// Every pattern here is generated for this repository: no real client document, no real malware,
// no real credential. `buildSyntheticPdf` emits structurally valid digital-PDF bytes (catalog,
// page tree, page objects, uncompressed or FlateDecode content streams) so the in-house extractor
// and the validator are tested against actual PDF structure rather than a mock. The unsafe
// fixtures — a PE header, a standard-security encryption dictionary, a stream that expands far
// past its stored length — exist so the negative tests exercise real signatures instead of file
// names, which is exactly the trap plan §7.2 step 2 warns about.
//
// Test support only: no production module imports this file.

/** Bytes of an ASCII string, one char per byte (all fixtures are ASCII by construction). */
export function ascii(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let size = 0;
  for (const part of parts) size += part.byteLength;
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** zlib-wrapped deflate, the same transform PDF FlateDecode streams use. */
export async function deflateZlib(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new CompressionStream("deflate");
  const writer = stream.writable.getWriter();
  // Not awaited before reading: once the output outgrows the stream's queue, a write that waits
  // for it to drain never settles (input that compresses poorly hung here).
  const written = writer.write(bytes as Uint8Array<ArrayBuffer>).then(() => writer.close());
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  await written;
  return concatBytes(chunks);
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A `MZ` portable-executable header: what a ".pdf" that is really an .exe starts with. */
export function syntheticExecutableBytes(): Uint8Array {
  const header = new Uint8Array(512);
  header.set(ascii("MZ"), 0);
  header.set(ascii("synthetic fixture — not a document, not malware, just a PE header"), 64);
  // e_lfanew at 0x3c: a fake PE header offset, so the bytes look like an executable, not text.
  header[0x3c] = 0x80;
  return header;
}

/** `PK\x03\x04`: a ZIP container (DOCX/XLSX are ZIP; T-212 owns them). */
export function syntheticZipBytes(): Uint8Array {
  return concatBytes([ascii("PK\x03\x04"), ascii("\x14\x00\x00\x00\x08\x00"), ascii("synthetic zip fixture")]);
}

/** A PNG header: an image, which this packet never ingests (scans go to T-211/T-212). */
export function syntheticPngBytes(): Uint8Array {
  const header = new Uint8Array(24);
  header[0] = 0x89;
  header.set(ascii("PNG\r\n\x1a\n"), 1);
  header.set(ascii("IHDR"), 12);
  return header;
}

/**
 * How the `/Filter` entry of a content stream is spelled. ISO 32000-1 §7.4 (Table 6) allows a name
 * *or* an array of names, and real writers emit both, so every spelling has to be testable without
 * hand-writing PDF bytes in the test file.
 */
export type PdfFilterSyntax = "name" | "array" | "array_spaced";

export interface PdfPageSpec {
  /** Text lines shown with `Tj`; each line is escaped for a PDF literal string. */
  lines?: string[];
  /** Raw content-stream operators, for tokenizing and adversarial cases. */
  content?: string;
  /** Store this page's content stream with /Filter /FlateDecode, spelled per `filterSyntax`. */
  compressed?: boolean;
  /**
   * The spelling of the `/Filter` entry: `/Filter /FlateDecode` (the default, and the only spelling
   * this builder emitted before the option existed), `/Filter [/FlateDecode]`, or
   * `/Filter [ /FlateDecode ]`.
   */
  filterSyntax?: PdfFilterSyntax;
  /**
   * The whole filter chain to write instead of the single FlateDecode entry, in the order the spec
   * decodes it — e.g. `["ASCII85Decode", "FlateDecode"]`. One name is written as a name, several as
   * an array (spaced per `filterSyntax`). The payload is zlib-deflated when `compressed` is set or
   * when the chain starts with FlateDecode: the fixture emits what a real writer *claims* in the
   * dictionary, which is exactly what a parser that cannot decode that chain has to cope with.
   */
  filters?: readonly string[];
  /**
   * Inserts this text into the content-stream dictionary immediately after `/Length` and **before**
   * the `/Filter` entry, verbatim: ` /DecodeParms << /Filter /FlateDecode >>` writes a nested
   * parameter dictionary whose own `/Filter` a depth-blind scan takes for the stream's chain. This
   * fixture emits the bytes and interprets nothing — the point is what a parser does with them.
   */
  dictExtra?: string;
}

export interface PdfSpec {
  pages?: PdfPageSpec[];
  /** `/Info << /Title ... >>`: metadata, which must stay data and never become text or a command. */
  title?: string;
  /** Adds a `/JavaScript` action wired through `/OpenAction` and `/AA`. */
  javascript?: string;
  /** Adds a `/Launch` action (an external-program action) to `/AA`. */
  launch?: boolean;
  /** Adds an `/EmbeddedFiles` name tree with a filespec and an attached stream. */
  embeddedFile?: boolean;
  /** Adds a `/Encrypt` reference in the trailer plus a Standard security dictionary. */
  encrypted?: boolean;
  /** Drops the `%%EOF` marker: a truncated or non-PDF-shaped tail. */
  missingEof?: boolean;
  /** Emits one content stream whose literal text expands to this many bytes (bomb fixture). */
  expandContentToBytes?: number;
  /**
   * Emits this many extra FlateDecode objects *after* the pages: filler that a bounded structural
   * scan must count, used with `bombStreamBytes` to place a bomb past the scan cap.
   */
  fillerStreams?: number;
  /** Emits a final FlateDecode object that inflates to this many bytes (past every filler). */
  bombStreamBytes?: number;
}

function pdfLiteral(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 32;
    if (ch === "(" || ch === ")" || ch === "\\") out += `\\${ch}`;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code < 32 || code > 126) out += `\\${code.toString(8).padStart(3, "0")}`;
    else out += ch;
  }
  return `(${out})`;
}

function contentOperators(page: PdfPageSpec): string {
  if (page.content !== undefined) return page.content;
  const lines = page.lines ?? [];
  const shows = lines.map((line) => `${pdfLiteral(line)} Tj T*`).join(" ");
  return `BT /F1 12 Tf 72 720 Td 12 TL ${shows} ET`;
}

/**
 * The `/Filter` entry for one content stream, in the spelling the spec allows. An empty chain means
 * the stream carries no `/Filter` at all (genuinely uncompressed), which is a different case from
 * "filtered" and must stay distinguishable in tests.
 */
function filterEntry(chain: readonly string[], syntax: PdfFilterSyntax = "name"): string {
  if (chain.length === 0) return "";
  const names = chain.map((name) => `/${name}`).join(" ");
  if (chain.length === 1 && syntax === "name") return ` /Filter ${names}`;
  return syntax === "array_spaced" ? ` /Filter [ ${names} ]` : ` /Filter [${names}]`;
}

/**
 * Builds a small digital PDF. Object numbers are stable (catalog 1, page tree 2, font 3, then
 * pages and their content streams) and the special fixtures live at 90+ so a test can name them.
 * No xref table is written: the extractor walks the page tree from the catalog, and a missing
 * xref must not change what a well-formed document yields.
 */
export async function buildSyntheticPdf(spec: PdfSpec): Promise<Uint8Array> {
  const pages = spec.pages ?? [{ lines: ["Synthetic page one."] }];
  const pageCount = pages.length;
  const firstPage = 4;
  const firstContent = firstPage + pageCount;

  // Optional feature objects live at 90+, so a test can name them without counting pages.
  const jsAction = 90;
  const launchAction = 91;
  const filespec = 92;
  const filespecStream = 93;
  const encryptDict = 94;
  const infoDict = 95;

  const catalogExtras: string[] = [];
  if (spec.javascript !== undefined) {
    catalogExtras.push(`/OpenAction ${jsAction} 0 R`, spec.launch ? `/AA << /O ${jsAction} 0 R /C ${launchAction} 0 R >>` : `/AA << /O ${jsAction} 0 R >>`);
  }
  if (spec.launch && spec.javascript === undefined) {
    catalogExtras.push(`/AA << /C ${launchAction} 0 R >>`);
  }
  if (spec.embeddedFile) catalogExtras.push(`/Names << /EmbeddedFiles << /Names [(synthetic-payload.bin) ${filespec} 0 R] >> >>`);

  const parts: Uint8Array[] = [ascii("%PDF-1.7\n")];
  const add = (body: string): void => {
    parts.push(ascii(body));
  };

  add(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R ${catalogExtras.join(" ")} >>\nendobj\n`);
  const kids = pages.map((_, i) => `${firstPage + i} 0 R`).join(" ");
  add(`2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>\nendobj\n`);
  add("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n");

  for (let i = 0; i < pageCount; i += 1) {
    add(
      `${firstPage + i} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] ` +
        `/Resources << /Font << /F1 3 0 R >> >> /Contents ${firstContent + i} 0 R >>\nendobj\n`,
    );
  }

  if (spec.javascript !== undefined) {
    add(`${jsAction} 0 obj\n<< /S /JavaScript /JS ${pdfLiteral(spec.javascript)} >>\nendobj\n`);
  }
  if (spec.launch) {
    add(
      `${launchAction} 0 obj\n<< /S /Launch /F (synthetic-external-program.exe) ` +
        `/Win << /F (synthetic-external-program.exe) >> >>\nendobj\n`,
    );
  }
  if (spec.embeddedFile) {
    const payload = "synthetic embedded payload: data, never a command";
    add(`${filespec} 0 obj\n<< /Type /Filespec /F (synthetic-payload.bin) /EF << /F ${filespecStream} 0 R >> >>\nendobj\n`);
    add(`${filespecStream} 0 obj\n<< /Length ${payload.length} >>\nstream\n${payload}\nendstream\nendobj\n`);
  }

  for (let i = 0; i < pageCount; i += 1) {
    const page = pages[i] as PdfPageSpec;
    const text =
      spec.expandContentToBytes !== undefined && i === pageCount - 1
        ? // One huge literal string: a tiny compressed stream that blows the decompression budget.
          `BT /F1 12 Tf 72 720 Td ${pdfLiteral("A".repeat(spec.expandContentToBytes))} Tj ET`
        : contentOperators(page);
    const raw = ascii(text);
    const chain = page.filters ?? (page.compressed === true ? ["FlateDecode"] : []);
    const packed = page.compressed === true || chain[0] === "FlateDecode";
    const body = packed ? await deflateZlib(raw) : raw;
    const dict = `<< /Length ${body.byteLength}${page.dictExtra ?? ""}${filterEntry(chain, page.filterSyntax)} >>`;
    parts.push(ascii(`${firstContent + i} 0 obj\n${dict}\nstream\n`));
    parts.push(body);
    parts.push(ascii("\nendstream\nendobj\n"));
  }

  if (spec.fillerStreams !== undefined && spec.fillerStreams > 0) {
    // Unreferenced but structurally valid FlateDecode objects: they force a scanner to walk them.
    const fillerPayload = await deflateZlib(ascii("BT ET"));
    for (let n = 0; n < spec.fillerStreams; n += 1) {
      parts.push(
        ascii(`${500 + n} 0 obj\n<< /Length ${fillerPayload.byteLength} /Filter /FlateDecode >>\nstream\n`),
      );
      parts.push(fillerPayload);
      parts.push(ascii("\nendstream\nendobj\n"));
    }
  }
  if (spec.bombStreamBytes !== undefined && spec.bombStreamBytes > 0) {
    const huge = ascii("A".repeat(spec.bombStreamBytes));
    const packed = await deflateZlib(huge);
    parts.push(ascii(`900 0 obj\n<< /Length ${packed.byteLength} /Filter /FlateDecode >>\nstream\n`));
    parts.push(packed);
    parts.push(ascii("\nendstream\nendobj\n"));
  }

  if (spec.encrypted) {
    add(
      `${encryptDict} 0 obj\n<< /Filter /Standard /V 2 /R 3 /Length 128 /P -3904 ` +
        `/O <61626364656600000000000000000000> /U <6768696a6b6c00000000000000000000> >>\nendobj\n`,
    );
    add(`trailer\n<< /Size ${encryptDict + 1} /Root 1 0 R /Encrypt ${encryptDict} 0 R >>\n`);
  } else if (spec.title !== undefined) {
    add(`${infoDict} 0 obj\n<< /Title ${pdfLiteral(spec.title)} /Producer (synthetic fixture) >>\nendobj\n`);
    add(`trailer\n<< /Size ${infoDict + 1} /Root 1 0 R /Info ${infoDict} 0 R >>\n`);
  } else {
    add(`trailer\n<< /Size ${firstContent + pageCount} /Root 1 0 R >>\n`);
  }

  if (!spec.missingEof) parts.push(ascii("startxref\n0\n%%EOF\n"));
  return concatBytes(parts);
}

/**
 * A one-page synthetic PDF whose page content is object 80, written with exactly `dict` (each
 * `{length}` in it replaced by the stored length) and `body` as its stored bytes: for stream
 * dictionaries `buildSyntheticPdf` would never write, such as the other spellings of `/Filter`.
 */
export async function syntheticPdfWithContentStream(dict: string, body: Uint8Array): Promise<Uint8Array> {
  const pdf = await buildSyntheticPdf({ pages: [{ lines: ["Synthetic visible page."] }] });
  const text = String.fromCharCode(...pdf).replace("/Contents 5 0 R", "/Contents 80 0 R");
  const at = text.indexOf("trailer");
  const object = `80 0 obj\n${dict.replaceAll("{length}", String(body.byteLength))}\nstream\n`;
  return concatBytes([ascii(text.slice(0, at)), ascii(object), body, ascii("\nendstream\nendobj\n"), ascii(text.slice(at))]);
}

/** ASCIIHexDecode's encoding (ISO 32000-1 §7.4.2), `>`-terminated. */
export function asciiHexEncode(bytes: Uint8Array): Uint8Array {
  return ascii(`${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}>`);
}

/** ASCII85Decode's encoding (ISO 32000-1 §7.4.3): `z` for a zero group, a short last group, `~>`. */
export function ascii85Encode(bytes: Uint8Array): Uint8Array {
  let out = "";
  for (let i = 0; i < bytes.length; i += 4) {
    const group = bytes.subarray(i, i + 4);
    let value = 0;
    for (let k = 0; k < 4; k += 1) value = value * 256 + (group[k] ?? 0);
    if (value === 0 && group.length === 4) {
      out += "z";
      continue;
    }
    const digits: string[] = [];
    for (let k = 0; k < 5; k += 1) {
      digits.unshift(String.fromCharCode(0x21 + (value % 85)));
      value = Math.floor(value / 85);
    }
    out += digits.slice(0, group.length + 1).join("");
  }
  return ascii(`${out}~>`);
}

/** Raw DEFLATE (no zlib header): what ZIP method 8 stores, and what Word and Excel write. */
async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** A part of `buildDeflatedZip`'s package. */
export interface DeflatedPart {
  name: string;
  data: Uint8Array;
  /** The inflated size the directory record claims, when it is not the true one. */
  declaredSize?: number;
}

/** One ZIP whose parts are all raw-DEFLATE compressed (method 8), with truthful size headers unless a part says otherwise. */
export async function buildDeflatedZip(parts: readonly DeflatedPart[]): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const part of parts) {
    const nameBytes = encoder.encode(part.name);
    const compressed = await deflateRaw(part.data);
    const local = new Uint8Array(30 + nameBytes.length + compressed.length);
    const lview = new DataView(local.buffer);
    lview.setUint32(0, 0x04034b50, true);
    lview.setUint16(8, 8, true);
    lview.setUint32(18, compressed.length, true);
    lview.setUint32(22, part.data.length, true);
    lview.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(compressed, 30 + nameBytes.length);
    locals.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cview = new DataView(central.buffer);
    cview.setUint32(0, 0x02014b50, true);
    cview.setUint16(10, 8, true);
    cview.setUint32(20, compressed.length, true);
    cview.setUint32(24, part.declaredSize ?? part.data.length, true);
    cview.setUint16(28, nameBytes.length, true);
    cview.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centrals.push(central);
    offset += local.length;
  }
  const centralSize = centrals.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const eview = new DataView(eocd.buffer);
  eview.setUint32(0, 0x06054b50, true);
  eview.setUint16(8, parts.length, true);
  eview.setUint16(10, parts.length, true);
  eview.setUint32(12, centralSize, true);
  eview.setUint32(16, offset, true);
  return concatBytes([...locals, ...centrals, eocd]);
}

/**
 * `count` raw DEFLATE blocks (RFC 1951), none of them final, each only an end code in dynamic Huffman
 * form: 60 bits in, nothing out, and three code tables for a decoder to build per block. The 15
 * bytes this produces for two end on a byte boundary, so they repeat to fill any length.
 */
export function tinyDynamicDeflateBlocks(count: number): Uint8Array {
  const out: number[] = [];
  let acc = 0;
  let used = 0;
  const bits = (value: number, length: number) => {
    for (let k = 0; k < length; k += 1) {
      acc |= ((value >> k) & 1) << used;
      used += 1;
      if (used === 8) {
        out.push(acc);
        acc = 0;
        used = 0;
      }
    }
  };
  const code = (text: string) => {
    for (const ch of text) bits(ch === "1" ? 1 : 0, 1);
  };
  for (let block = 0; block < count; block += 1) {
    bits(0, 1); // not final
    bits(2, 2); // dynamic
    bits(0, 5); // 257 literal/length codes
    bits(0, 5); // 1 distance code
    bits(1, 4); // 5 code length codes, for 16, 17, 18, 0 and 8
    for (const length of [0, 0, 1, 2, 2]) bits(length, 3);
    code("0"); // 18: 127 zero lengths...
    bits(127, 7);
    code("0"); // 18: 117 more, up to symbol 256
    bits(107, 7);
    code("11"); // 8: symbol 256 has an 8-bit code
    code("10"); // 0: the distance code has none
    code("00000000"); // the end code
  }
  if (used) out.push(acc);
  return Uint8Array.from(out);
}

/**
 * `count` raw DEFLATE blocks (RFC 1951), none of them final, each only an end code behind the
 * longest header 1-bit codes make: 257 literal/length and 30 distance code lengths, each a 1-bit
 * code-length code (the literal 0 and the end code one bit long, none else), so a decoder reads 287
 * code-length symbols and builds a 257-entry and a 30-entry table for nothing out. zlib takes them.
 * Eight blocks are 362 bytes, so a multiple of eight repeats to fill any length.
 */
export function oneBitHeaderDeflateBlocks(count: number): Uint8Array {
  const w = deflateBitWriter();
  for (let block = 0; block < count; block += 1) {
    w.bits(0, 1); // not final
    w.bits(2, 2); // dynamic
    w.bits(0, 5); // 257 literal/length codes
    w.bits(29, 5); // 30 distance codes
    w.bits(15, 4); // 19 code length codes, only 0 and 1 used
    for (const symbol of [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]) w.bits(symbol <= 1 ? 1 : 0, 3);
    for (let symbol = 0; symbol < 257 + 30; symbol += 1) w.code(symbol === 0 || symbol === 256 ? 1 : 0, 1);
    w.code(1, 1); // the end code
  }
  return w.done();
}

/**
 * `count` raw DEFLATE blocks (RFC 1951), none of them final, each only an end code behind a short
 * header for a full table of 8-bit codes: the literals 1 to 255 and the end code, their lengths a
 * repeat code each six of them. 175 bits a block, so eight are 175 bytes; zlib takes them.
 */
export function byteCodeHeaderDeflateBlocks(count: number): Uint8Array {
  const w = deflateBitWriter();
  for (let block = 0; block < count; block += 1) {
    w.bits(0, 1); // not final
    w.bits(2, 2); // dynamic
    w.bits(0, 5); // 257 literal/length codes
    w.bits(0, 5); // 1 distance code
    w.bits(1, 4); // 5 code length codes, for 16, 17, 18, 0 and 8
    for (const length of [1, 0, 0, 2, 2]) w.bits(length, 3); // 16: 0, 0: 10, 8: 11
    w.code(2, 2); // literal 0: none
    w.code(3, 2); // literal 1: 8 bits
    for (let run = 0; run < 43; run += 1) {
      w.code(0, 1); // 16: the last length again, 6 (42 times) or 3 times: up to the end code
      w.bits(run < 42 ? 3 : 0, 2);
    }
    w.code(2, 2); // the distance code: none
    w.code(255, 8); // the end code, the last 8-bit code
  }
  return w.done();
}

/**
 * One final dynamic-Huffman raw DEFLATE block (RFC 1951) of about `size` bytes whose 257
 * literal/length codes are all 15 bits long, holding only the literal 255: every code is longer
 * than a decoder's lookup table, so each is decoded bit by bit. It has no end code.
 */
export function longCodeDeflateBlock(size: number): Uint8Array {
  const out: number[] = [];
  let acc = 0;
  let used = 0;
  const bits = (value: number, length: number) => {
    for (let k = 0; k < length; k += 1) {
      acc |= ((value >> k) & 1) << used;
      used += 1;
      if (used === 8) {
        out.push(acc);
        acc = 0;
        used = 0;
      }
    }
  };
  bits(1, 1); // final
  bits(2, 2); // dynamic
  bits(0, 5); // 257 literal/length codes
  bits(1, 5); // 2 distance codes
  bits(15, 4); // all 19 code length codes
  for (const symbol of [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]) bits(symbol === 16 || symbol === 15 ? 1 : 0, 3);
  bits(0, 1); // 15 (code 0), then 16 (code 1) repeating it six times, 43 times: 259 lengths of 15
  for (let k = 0; k < 43; k += 1) {
    bits(1, 1);
    bits(3, 2);
  }
  const literal = 255; // its canonical 15-bit code is 255, sent most significant bit first
  while (out.length < size) for (let k = 14; k >= 0; k -= 1) bits((literal >> k) & 1, 1);
  return Uint8Array.from(out);
}

/** RFC 1951 bits: `bits` least significant first (header fields), `code` most significant first (Huffman codes). */
function deflateBitWriter() {
  const out: number[] = [];
  let acc = 0;
  let used = 0;
  const bit = (value: number) => {
    acc |= (value & 1) << used;
    used += 1;
    if (used === 8) {
      out.push(acc);
      acc = 0;
      used = 0;
    }
  };
  return {
    bits: (value: number, length: number) => {
      for (let k = 0; k < length; k += 1) bit(value >> k);
    },
    code: (value: number, length: number) => {
      for (let k = length - 1; k >= 0; k -= 1) bit(value >> k);
    },
    position: () => out.length * 8 + used,
    bytes: (values: ArrayLike<number>) => {
      if (used) bit(0);
      while (used) bit(0);
      for (let k = 0; k < values.length; k += 1) out.push(values[k] as number);
    },
    done: () => {
      while (used) bit(0);
      return Uint8Array.from(out);
    },
  };
}

/** Canonical Huffman codes for `lengths` (RFC 1951 §3.2.2). */
function canonicalCodes(lengths: readonly number[]): number[] {
  const counts = new Array<number>(16).fill(0);
  for (const length of lengths) if (length) counts[length] = (counts[length] as number) + 1;
  const next = new Array<number>(16).fill(0);
  for (let length = 1, code = 0; length < 16; length += 1) {
    code = (code + (counts[length - 1] as number)) << 1;
    next[length] = code;
  }
  return lengths.map((length) => (length ? (next[length] = (next[length] as number) + 1) - 1 : 0));
}

/**
 * A zlib stream of dynamic and stored blocks (RFC 1951 §3.2.4, §3.2.7), the last one final, for its
 * tests' own shapes. A dynamic block's `literals` and `distances` are its code lengths (257 or more,
 * and 1 or more), sent under a code-length code of 4-bit codes for 0 to 15 (no repeats); `symbols`
 * are written with them: a literal/length symbol, or a match as `[length symbol, its extra bits'
 * value, their count, distance symbol, its extra bits' value, their count]` (a distance with no code
 * is not written). A stored block holds `stored`. `output` is what the blocks put out, for the Adler-32.
 */
export function dynamicDeflateZlib(
  blocks: readonly ({ literals: readonly number[]; distances: readonly number[]; symbols: readonly (number | readonly number[])[] } | { stored: Uint8Array })[],
  output: Uint8Array,
): Uint8Array {
  const w = deflateBitWriter();
  blocks.forEach((block, k) => {
    w.bits(k === blocks.length - 1 ? 1 : 0, 1);
    if ("stored" in block) {
      w.bits(0, 2);
      const length = block.stored.length;
      w.bytes([length & 0xff, length >> 8, ~length & 0xff, (~length >> 8) & 0xff]);
      w.bytes(block.stored);
      return;
    }
    w.bits(2, 2); // dynamic
    w.bits(block.literals.length - 257, 5);
    w.bits(block.distances.length - 1, 5);
    w.bits(15, 4); // 19 code-length codes: 0 to 15 of 4 bits, 16 to 18 none
    for (const symbol of [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]) w.bits(symbol < 16 ? 4 : 0, 3);
    for (const length of [...block.literals, ...block.distances]) w.code(length, 4);
    const literalCodes = canonicalCodes(block.literals);
    const distanceCodes = canonicalCodes(block.distances);
    const put = (symbol: number) => w.code(literalCodes[symbol] as number, block.literals[symbol] as number);
    for (const symbol of [...block.symbols, 256]) {
      if (typeof symbol === "number") {
        put(symbol);
        continue;
      }
      const [length, extra, extraBits, distance, distanceExtra, distanceBits] = symbol as readonly number[];
      put(length as number);
      w.bits(extra as number, extraBits as number);
      w.code(distanceCodes[distance as number] ?? 0, block.distances[distance as number] ?? 0);
      w.bits(distanceExtra as number, distanceBits as number);
    }
  });
  const adler = adler32(output);
  return concatBytes([Uint8Array.of(0x78, 0x01), w.done(), Uint8Array.of(adler >>> 24, (adler >>> 16) & 0xff, (adler >>> 8) & 0xff, adler & 0xff)]);
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  // 5,552 bytes at most between reductions keep both sums exact (zlib's NMAX).
  for (let at = 0; at < bytes.length; at += 5552) {
    for (let k = at, end = Math.min(at + 5552, bytes.length); k < end; k += 1) {
      a += bytes[k] as number;
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * A valid zlib stream that zlib and xpdf's `FlateStream` (poppler's, pdf.js's port of it) inflate
 * differently. A dynamic block whose longest literal code is 15 bits ends in a 1-bit end code on a
 * byte boundary; then a 65,535-byte stored block of spaces holding `hidden` at its 256th byte; then
 * an empty last block. zlib puts out the block's padding spaces and the stored bytes. xpdf, which
 * read 15 bits ahead for the end code and drops them at the stored header, reads LEN one byte late
 * (255: LEN's high byte and NLEN's low one), copies 255 spaces and then inflates `hidden` as deflate
 * blocks.
 */
export function misreadStoredZlib(hidden: Uint8Array): Uint8Array {
  if (hidden.length > 65_535 - 256) throw new Error("hidden data must fit in the stored block");
  const w = deflateBitWriter();
  w.bits(0, 1); // not final
  w.bits(2, 2); // dynamic
  // Literals 32 to 45 have codes of 2 to 15 bits, 46 one of 15, the end code one bit: a full code.
  const literals = new Array<number>(257).fill(0);
  for (let k = 0; k < 14; k += 1) literals[32 + k] = k + 2;
  literals[46] = 15;
  literals[256] = 1;
  const lengths = [...literals, 1]; // and one 1-bit distance code
  // Code length codes: 0 to 14 four bits each, 15 and 18 five: a full code.
  const lengthCodes = new Array<number>(19).fill(0);
  for (let value = 0; value < 15; value += 1) lengthCodes[value] = 4;
  lengthCodes[15] = 5;
  lengthCodes[18] = 5;
  const lengthCodeCodes = canonicalCodes(lengthCodes);
  w.bits(0, 5); // 257 literal/length codes
  w.bits(0, 5); // 1 distance code
  w.bits(15, 4); // 19 code length codes
  for (const symbol of [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]) w.bits(lengthCodes[symbol] as number, 3);
  for (let i = 0; i < lengths.length; ) {
    let zeros = 0;
    while (lengths[i + zeros] === 0 && zeros < 138) zeros += 1;
    if (zeros >= 11) {
      w.code(lengthCodeCodes[18] as number, 5);
      w.bits(zeros - 11, 7);
      i += zeros;
      continue;
    }
    const length = lengths[i] as number;
    w.code(lengthCodeCodes[length] as number, lengthCodes[length] as number);
    i += 1;
  }
  const literalCodes = canonicalCodes(literals);
  let padding = 0;
  for (; w.position() % 8 !== 0; padding += 1) w.code(literalCodes[32] as number, 2); // a space
  w.code(literalCodes[256] as number, 1);
  w.bits(0, 3); // a stored block, not final
  const stored = new Uint8Array(65_535).fill(0x20);
  stored.set(hidden, 256);
  w.bytes([0xff, 0xff, 0x00, 0x00]);
  w.bytes(stored);
  w.bits(1, 1); // final
  w.bits(1, 2); // fixed
  w.code(0, 7); // end code
  const adler = adler32(concatBytes([new Uint8Array(padding).fill(0x20), stored]));
  return concatBytes([Uint8Array.of(0x78, 0x01), w.done(), Uint8Array.of(adler >>> 24, (adler >>> 16) & 0xff, (adler >>> 8) & 0xff, adler & 0xff)]);
}

/**
 * Raw DEFLATE that inflates to `text` and then `matches` copies of its last byte, 258 at a time: a
 * fixed block for the text, then a last dynamic block whose only codes are 1 bit long, so each copy
 * of 258 bytes costs two bits (about 4,100 times smaller than it inflates).
 */
export function deflateRuns(text: string, matches: number): Uint8Array {
  const w = deflateBitWriter();
  w.bits(0, 1);
  w.bits(1, 2); // fixed
  const fixed = (symbol: number) =>
    symbol < 144 ? w.code(0x30 + symbol, 8) : symbol < 256 ? w.code(0x190 + symbol - 144, 9) : symbol < 280 ? w.code(symbol - 256, 7) : w.code(0xc0 + symbol - 280, 8);
  for (const ch of text) fixed(ch.charCodeAt(0));
  fixed(256);
  w.bits(1, 1); // final
  w.bits(2, 2); // dynamic
  w.bits(29, 5); // 286 literal/length codes
  w.bits(0, 5); // 1 distance code
  w.bits(15, 4); // 19 code length codes: 18 one bit, 0 and 1 two
  for (const symbol of [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]) w.bits(symbol === 18 ? 1 : symbol <= 1 ? 2 : 0, 3);
  const zeros = (count: number) => {
    w.code(0, 1);
    w.bits(count - 11, 7);
  };
  const one = () => w.code(3, 2);
  zeros(138);
  zeros(118); // literals 0 to 255: none
  one(); // the end code: 0
  zeros(28); // lengths 257 to 284: none
  one(); // 285, a copy of 258: 1
  one(); // the one distance code, distance 1: 0
  for (let k = 0; k < matches; k += 1) w.code(2, 2);
  w.code(0, 1);
  return w.done();
}

/**
 * A valid zlib stream that costs a reader's inflate (xpdf's `FlateStream`, `inflateLenient`) the most
 * time for each byte it puts out, with a stored block in zlib's reading so that capture runs that
 * inflate too: `lead` blocks, then a last dynamic block whose one 1-bit code is the literal `A`
 * (`literals`: a byte out for each bit in) or a 3-byte match at distance 2 (`matches`: 3 bytes for
 * every 2 bits), to about `total` bytes out. `decoys` leads with a fixed block whose literal codes
 * spell eight LEN/NLEN pairs whose payloads are not in the output (each a search of the output), then
 * a 19-byte stored block; `random` leads with a fixed block of 900,000 random literals, then an empty
 * stored block (a sync flush). The 1-bit codes are all zero bits, so the bulk is zero bytes.
 */
export function oneBitCodeZlib(kind: "literals" | "matches", total: number, lead: "decoys" | "random"): Uint8Array {
  const build = (split: boolean) => {
    const w = deflateBitWriter();
    const out: number[] = [];
    w.bits(0, 1);
    w.bits(1, 2); // fixed
    const fixed = (symbol: number) =>
      symbol < 144 ? w.code(0x30 + symbol, 8) : symbol < 256 ? w.code(0x190 + symbol - 144, 9) : symbol < 280 ? w.code(symbol - 256, 7) : w.code(0xc0 + symbol - 280, 8);
    const literal = (value: number) => {
      fixed(value);
      out.push(value);
    };
    if (lead === "decoys") {
      // Five 9-bit codes put the 8-bit ones on byte boundaries: 0x40 0x50 0x5f 0x4f are stored as
      // 0e 01 f1 fe, a pair (LEN 270), and the 20 zeros after it as 0c bytes, which the output lacks.
      for (let k = 0; k < 5; k += 1) literal(200);
      for (let d = 0; d < 8; d += 1) for (const value of [0x40, 0x50, 0x5f, 0x4f, ...new Array<number>(20).fill(0)]) literal(value);
    } else {
      let state = 12345;
      for (let k = 0; k < 900_000; k += 1) literal((state = (state * 1103515245 + 12345) >>> 0) % 144);
    }
    fixed(256);
    w.bits(0, 3); // stored, not final
    const payload = lead === "decoys" ? Array.from("0123456789abcdefXYZ", (ch) => ch.charCodeAt(0)) : [];
    w.bytes([payload.length, 0, ~payload.length & 0xff, 0xff, ...payload]);
    out.push(...payload);
    w.bits(1, 1); // final
    w.bits(2, 2); // dynamic
    const literals = new Array<number>(258).fill(0);
    if (kind === "literals") [literals[0x41], literals[0x42], literals[256]] = [1, 2, 2];
    else [literals[0x41], literals[256], literals[257]] = [2, 2, 1];
    const distances = [0, 1]; // one 1-bit code: distance 2
    const lengthCodes = new Array<number>(19).fill(0);
    for (const symbol of [0, 1, 2, 18]) lengthCodes[symbol] = 2;
    const lengthCodeCodes = canonicalCodes(lengthCodes);
    w.bits(1, 5); // 258 literal/length codes
    w.bits(1, 5); // 2 distance codes
    w.bits(15, 4);
    for (const symbol of [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]) w.bits(lengthCodes[symbol] as number, 3);
    const lengths = [...literals, ...distances];
    for (let i = 0, runs = 0; i < lengths.length; ) {
      let zeros = 0;
      while (lengths[i + zeros] === 0 && zeros < 138) zeros += 1;
      if (zeros >= 11) {
        // One run cut in two, where that puts the symbols that follow on an even bit.
        const cut = split && (runs += 1) === 1 ? 11 : zeros;
        w.code(lengthCodeCodes[18] as number, 2);
        w.bits(cut - 11, 7);
        i += cut;
        continue;
      }
      w.code(lengthCodeCodes[lengths[i] as number] as number, 2);
      i += 1;
    }
    const codes = canonicalCodes(literals);
    if (kind === "matches") {
      for (let k = 0; k < 2; k += 1) w.code(codes[0x41] as number, 2);
      out.push(0x41, 0x41);
    }
    return { w, out, codes };
  };
  let { w, out, codes } = build(false);
  if (kind === "matches" && w.position() % 2 === 1) ({ w, out, codes } = build(true));
  // The 1-bit code is 0 (and the distance code too): symbols up to a byte boundary, then zero bytes.
  const step = kind === "literals" ? 1 : 3;
  let made = 0;
  while (w.position() % 8 !== 0) {
    w.code(0, kind === "literals" ? 1 : 2);
    made += step;
  }
  const zeros = Math.max(0, Math.floor((total - out.length - made) / (8 * (kind === "literals" ? 1 : 1.5))));
  made += zeros * (kind === "literals" ? 8 : 12);
  const head = w.done();
  const end = deflateBitWriter();
  end.code(codes[256] as number, 2);
  const output = new Uint8Array(out.length + made);
  output.set(out);
  output.fill(0x41, out.length);
  const adler = adler32(output);
  return concatBytes([Uint8Array.of(0x78, 0x01), head, new Uint8Array(zeros), end.done(), Uint8Array.of(adler >>> 24, (adler >>> 16) & 0xff, (adler >>> 8) & 0xff, adler & 0xff)]);
}

/** One MiB past the production decompression budget (`MAX_DECOMPRESSED_BYTES`, 64 MiB). */
export const OOXML_BOMB_INFLATED_BYTES = 65 * 1024 * 1024;

/**
 * A ratio bomb shaped as a DOCX or XLSX: a ~66 KB package whose main part inflates to 65 MiB of one
 * repeated byte. Every size header is truthful, so only the decompression budget can stop it — the
 * production limit, not a test-sized one.
 */
export async function syntheticOoxmlBomb(kind: "docx" | "xlsx"): Promise<Uint8Array> {
  const contentType =
    kind === "docx"
      ? `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>`
      : `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>`;
  return buildDeflatedZip([
    {
      name: "[Content_Types].xml",
      data: new TextEncoder().encode(
        `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${contentType}</Types>`,
      ),
    },
    {
      name: kind === "docx" ? "word/document.xml" : "xl/worksheets/sheet1.xml",
      data: new Uint8Array(OOXML_BOMB_INFLATED_BYTES).fill(0x41),
    },
  ]);
}
