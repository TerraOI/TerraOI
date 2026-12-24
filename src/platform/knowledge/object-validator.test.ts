import { deflateRawSync, deflateSync, inflateSync } from "node:zlib";
import { beforeAll, describe, expect, it } from "vitest";

import {
  ascii,
  ascii85Encode,
  asciiHexEncode,
  buildSyntheticPdf,
  byteCodeHeaderDeflateBlocks,
  concatBytes,
  deflateRuns,
  deflateZlib,
  misreadStoredZlib,
  oneBitCodeZlib,
  oneBitHeaderDeflateBlocks,
  sha256Hex,
  syntheticExecutableBytes,
  syntheticPdfWithContentStream,
  syntheticPngBytes,
  longCodeDeflateBlock,
  syntheticZipBytes,
  tinyDynamicDeflateBlocks,
} from "./fixtures";
import {
  MAX_DECOMPRESSED_BYTES,
  MAX_FTYP_BYTES,
  MAX_STREAMS_INSPECTED,
  MAX_UPLOAD_BYTES,
  sniffSignature,
  verifyCapturedObject,
  type CaptureOutcome,
  type UploadFailureReason,
} from "./object-validator";
import { inflateLenient, MAX_OBJECTS_SCANNED, readStream, scanObjects } from "./pdf-format";
import { extractPdfTextLayer } from "./pdf-text-extract";

// T-112 capture verification (plan §7.2 steps 1–2, §9.2.1): the bytes decide everything. A file
// name, a declared size or a declared hash is a claim; the signature, the measured size and the
// recomputed digest are the facts. A failure never produces a source row, and never an empty
// "successful" source either.

// The capture cases on 19 to 20 MB hostile files do bounded real work: up to about 500 ms alone on
// an M-series laptop and up to 1.2 s in a loaded full run, so 750 ms failed there. Every case on an
// input that size takes this limit, however fast it runs alone; the cases on small inputs keep 750
// ms. Each says its time alone and with its guard removed. A guard whose removal makes a case
// super-linear, or slows it past this limit, is still caught here; one whose removal costs only a
// constant factor a slow runner could hide is caught by a work, heap or call-count pin instead,
// named in the case.
const HEAVY_TIMING_LIMIT_MS = 3000;

async function expectRefusal(input: Parameters<typeof verifyCapturedObject>[0]): Promise<{
  reason: UploadFailureReason;
  outcome: CaptureOutcome;
}> {
  const result = await verifyCapturedObject(input);
  expect(result.ok, "capture must not be accepted").toBe(false);
  if (result.ok) throw new Error("unreachable");
  expect(result.reason).toBeTruthy();
  return { reason: result.reason as UploadFailureReason, outcome: result.outcome };
}

describe("sniffSignature", () => {
  it("types a PDF by its header, not by its name", () => {
    expect(sniffSignature(ascii("%PDF-1.7\n")).mediaType).toBe("application/pdf");
  });

  it("names the PE header a renamed .exe actually carries", () => {
    const guess = sniffSignature(syntheticExecutableBytes());
    expect(guess.family).toBe("portable_executable");
    expect(guess.mediaType).not.toBe("application/pdf");
  });

  it("recognises a ZIP container (DOCX/XLSX are ZIP; T-212 owns them) and a PNG", () => {
    expect(sniffSignature(syntheticZipBytes()).family).toBe("zip");
    expect(sniffSignature(syntheticPngBytes()).family).toBe("image");
  });

  it("an empty object has no signature at all", () => {
    const guess = sniffSignature(new Uint8Array());
    expect(guess.family).toBe("unknown");
    expect(guess.mediaType).toBeNull();
  });
});

/** An ISO BMFF file: a `ftyp` box (ISO/IEC 14496-12 §4.3) and then an empty `mdat`. */
function bmff(major: string, compatible: string[], options: { minor?: string; boxBytes?: number } = {}): Uint8Array {
  const payload = ascii(`ftyp${major}${options.minor ?? "\0\0\0\0"}${compatible.join("")}`);
  return concatBytes([uint32(options.boxBytes ?? payload.length + 4), payload, uint32(8), ascii("mdat")]);
}

function uint32(value: number): Uint8Array {
  return new Uint8Array([value >>> 24, value >>> 16, value >>> 8, value]);
}

const HEIC = { mediaType: "image/heic", family: "image" };
const UNKNOWN = { mediaType: null, family: "unknown" };

// `ftyp` opens every ISO base media file: HEIC, but also MP4, MOV and AVIF. Only a HEVC still-image
// brand makes it `image/heic` (IANA registration of image/heic; ISO/IEC 23008-12 Annex B).
describe("sniffSignature: ISO base media files (T-212)", () => {
  it.each([
    ["heic", ["mif1", "heic"]],
    ["heix", ["mif1", "heix"]],
    ["heim", ["mif1", "heim"]],
    ["heis", ["mif1", "heis"]],
    ["heic", []], // the major brand alone declares it
    ["mif1", ["mif1", "heic"]],
    ["mif1", ["mif1", "MiHE", "miaf", "MiHB", "heic"]],
    ["msf1", ["msf1", "hevc", "mif1", "heic"]], // a sequence that also conforms as a still
  ])("major %s with compatible %j is HEIC", (major, compatible) => {
    expect(sniffSignature(bmff(major, compatible))).toEqual(HEIC);
  });

  it.each([
    ["mp42", ["mp41", "mp42", "isom"]],
    ["isom", ["isom", "iso2", "avc1", "mp41"]],
    ["isom", ["isom", "hvc1"]], // HEVC video is not a HEIC still
    ["qt  ", ["qt  "]],
    ["M4V ", ["M4V ", "mp42"]],
    ["avif", ["avif", "mif1", "miaf"]],
    ["mif1", ["mif1", "avif", "miaf"]],
    ["mif1", ["mif1", "miaf"]], // HEIF that names no codec brand
    ["hevc", ["msf1", "hevc"]], // image sequence only
  ])("major %s with compatible %j is not HEIC", (major, compatible) => {
    expect(sniffSignature(bmff(major, compatible))).toEqual(UNKNOWN);
  });

  it("reads brands only from brand positions", () => {
    expect(sniffSignature(bmff("mp42", ["mp41"], { minor: "heic" })), "minor_version").toEqual(UNKNOWN);
    expect(sniffSignature(bmff("mp42", ["xxhe", "icxx"])), "across two brands").toEqual(UNKNOWN);
  });

  it("stops at the end of the box", () => {
    // The declared box holds `mp41`; the `heic` bytes after it belong to whatever follows.
    expect(sniffSignature(bmff("mp42", ["mp41", "heic"], { boxBytes: 20 }))).toEqual(UNKNOWN);
  });

  it.each([
    ["0, 'to the end of the file'", 0],
    ["1, a 64-bit length", 1],
    ["shorter than the box header", 4],
    ["too short for a major brand and minor version", 12],
    ["not a whole number of brands", 23],
    ["past the end of the file", 4096],
    ["the largest 32-bit value", 0xffffffff],
  ])("a box length that is %s is not HEIC", (_label, boxBytes) => {
    expect(sniffSignature(bmff("heic", ["mif1", "heic"], { boxBytes }))).toEqual(UNKNOWN);
  });

  it("a file cut anywhere inside the box is not HEIC", () => {
    const whole = bmff("heic", ["mif1", "heic"]);
    for (let length = 0; length < 24; length += 1) {
      expect(sniffSignature(whole.subarray(0, length)), `${length} bytes`).toEqual(UNKNOWN);
    }
    expect(sniffSignature(whole.subarray(0, 24))).toEqual(HEIC);
  });

  it("refuses a brand list longer than its fixed bound instead of scanning it", () => {
    const compatible = (count: number) => [...Array<string>(count - 1).fill("mif1"), "heic"];
    expect(sniffSignature(bmff("mif1", compatible((MAX_FTYP_BYTES - 16) / 4)))).toEqual(HEIC);
    expect(sniffSignature(bmff("mif1", compatible((MAX_FTYP_BYTES - 16) / 4 + 1)))).toEqual(UNKNOWN);
  });

  it("capture quarantines an MP4 as unsupported and accepts a HEIC", async () => {
    const verify = async (bytes: Uint8Array) =>
      verifyCapturedObject({
        read: { status: "ok", bytes },
        maxBytes: MAX_UPLOAD_BYTES,
        expectedSha256: await sha256Hex(bytes),
      });
    expect(await verify(bmff("mp42", ["mp41", "isom"]))).toMatchObject({
      ok: false, outcome: "quarantined", reason: "unsupported_type", mediaType: null,
    });
    expect(await verify(bmff("mif1", ["mif1", "heic"]))).toMatchObject({ ok: true, mediaType: "image/heic" });
  });
});

describe("verifyCapturedObject", () => {
  it("accepts a real digital PDF and reports its detected type and measured size", async () => {
    const bytes = await buildSyntheticPdf({ pages: [{ lines: ["Synthetic pre-flight note."] }] });
    const result = await verifyCapturedObject({
      read: { status: "ok", bytes },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: await sha256Hex(bytes),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.mediaType).toBe("application/pdf");
    expect(result.sizeBytes).toBe(bytes.byteLength);
    expect(result.reason).toBeNull();
  });

  it("the declared hash is only a claim: a mismatch is refused (F10)", async () => {
    const bytes = await buildSyntheticPdf({});
    const wrong = await sha256Hex(concatBytes([bytes, ascii("tampered")]));
    const { reason, outcome } = await expectRefusal({
      read: { status: "ok", bytes },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: wrong,
    });
    expect(reason).toBe("hash_mismatch");
    expect(outcome).toBe("failed");
  });

  it("a 0-byte object is refused, never an empty successful source", async () => {
    const { reason, outcome } = await expectRefusal({
      read: { status: "ok", bytes: new Uint8Array() },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: await sha256Hex(new Uint8Array()),
    });
    expect(reason).toBe("empty_object");
    expect(outcome).toBe("failed");
  });

  it("an object larger than the session bound is refused without reading it whole", async () => {
    const { reason, outcome } = await expectRefusal({
      read: { status: "oversize", sizeBytes: MAX_UPLOAD_BYTES + 1 },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: "0".repeat(64),
    });
    expect(reason).toBe("size_exceeded");
    expect(outcome).toBe("failed");
  });

  it("a .pdf that is really an .exe is quarantined by its signature", async () => {
    const bytes = syntheticExecutableBytes();
    const { reason, outcome } = await expectRefusal({
      read: { status: "ok", bytes },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: await sha256Hex(bytes),
    });
    expect(reason).toBe("signature_mismatch");
    expect(outcome).toBe("quarantined");
  });

  it("a bare ZIP that is not OOXML stays quarantined; a PNG is capturable (T-212)", async () => {
    const zip = syntheticZipBytes();
    const zipRefusal = await expectRefusal({
      read: { status: "ok", bytes: zip },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: await sha256Hex(zip),
    });
    expect(zipRefusal.reason).toBe("unsupported_type");
    expect(zipRefusal.outcome).toBe("quarantined");

    const png = syntheticPngBytes();
    const pngResult = await verifyCapturedObject({
      read: { status: "ok", bytes: png },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: await sha256Hex(png),
    });
    expect(pngResult.ok).toBe(true);
    expect(pngResult.mediaType).toBe("image/png");
  });

  it("an encrypted PDF is quarantined rather than decrypted or indexed", async () => {
    const bytes = await buildSyntheticPdf({ encrypted: true, pages: [{ lines: ["Sealed synthetic text."] }] });
    const { reason, outcome } = await expectRefusal({
      read: { status: "ok", bytes },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: await sha256Hex(bytes),
    });
    expect(reason).toBe("encrypted_pdf");
    expect(outcome).toBe("quarantined");
  });

  it("an encrypted PDF whose /Encrypt is spelled with a #xx escape is still quarantined (#653)", async () => {
    const plain = await buildSyntheticPdf({ encrypted: true, pages: [{ lines: ["Sealed synthetic text."] }] });
    const latin1 = Array.from(plain, (b) => String.fromCharCode(b)).join("");
    expect(latin1).toContain("/Encrypt");
    const bytes = Uint8Array.from(latin1.replaceAll("/Encrypt", "/Encr#79pt"), (ch) => ch.charCodeAt(0));
    const { reason, outcome } = await expectRefusal({
      read: { status: "ok", bytes },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: await sha256Hex(bytes),
    });
    expect(reason).toBe("encrypted_pdf");
    expect(outcome).toBe("quarantined");
  });

  it("a stream that expands past the decompression budget is quarantined (plan §7.2 step 2)", async () => {
    const bytes = await buildSyntheticPdf({
      pages: [{ lines: ["Synthetic ordinary page."] }, { compressed: true, lines: ["Synthetic exploding page."] }],
      expandContentToBytes: 2_000_000,
    });
    expect(bytes.byteLength).toBeLessThan(200_000); // small file, enormous expansion
    const { reason, outcome } = await expectRefusal({
      read: { status: "ok", bytes },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: await sha256Hex(bytes),
      limits: { maxDecompressedBytes: 200_000 },
    });
    expect(reason).toBe("decompression_bomb");
    expect(outcome).toBe("quarantined");
  });

  // T-112 follow-up, found in lead review of #54: the budget loop only recognised `/Filter` written
  // as a name, so `/Filter [/FlateDecode]` — legal, and emitted by real writers — escaped the
  // decompression budget entirely (plan §7.2 step 2, the ZIP-bomb bound).

  it("a bomb in an array-form FlateDecode stream is quarantined too", async () => {
    const bytes = await buildSyntheticPdf({
      pages: [
        { lines: ["Synthetic ordinary page."] },
        { compressed: true, filterSyntax: "array", lines: ["Synthetic exploding page."] },
      ],
      expandContentToBytes: 2_000_000,
    });
    expect(bytes.byteLength).toBeLessThan(200_000);
    const { reason, outcome } = await expectRefusal({
      read: { status: "ok", bytes },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: await sha256Hex(bytes),
      limits: { maxDecompressedBytes: 200_000 },
    });
    expect(reason).toBe("decompression_bomb");
    expect(outcome).toBe("quarantined");
  });

  it("a multi-filter chain whose outermost filter is FlateDecode is metered as well", async () => {
    // The first name in a `/Filter` array is the outermost filter, i.e. the one applied first when
    // decoding, so these bytes really are a zlib stream and really can explode — whether or not the
    // rest of the chain is ever decoded.
    const bytes = await buildSyntheticPdf({
      pages: [
        { lines: ["Synthetic ordinary page."] },
        { compressed: true, filters: ["FlateDecode", "ASCII85Decode"], lines: ["Synthetic exploding page."] },
      ],
      expandContentToBytes: 2_000_000,
    });
    const { reason, outcome } = await expectRefusal({
      read: { status: "ok", bytes },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: await sha256Hex(bytes),
      limits: { maxDecompressedBytes: 200_000 },
    });
    expect(reason).toBe("decompression_bomb");
    expect(outcome).toBe("quarantined");
  });

  it("a bomb parked behind a DecodeParms decoy is metered, not skipped", async () => {
    // `<< /Length N /DecodeParms << /Filter /Crypt >> /Filter [/FlateDecode /ASCII85Decode] >>`: the
    // stored bytes are a zlib stream (the chain's outermost hop), so the decompression budget applies
    // whether or not the second hop is ever decoded. A scan that takes the first `/Filter` in text
    // order reports the chain as ["Crypt"], calls the stream un-inflatable, notes it, and leaves a
    // 2 MB expansion uncounted (plan §7.2 step 2).
    const bytes = await buildSyntheticPdf({
      pages: [
        { lines: ["Synthetic ordinary page."] },
        {
          compressed: true,
          filters: ["FlateDecode", "ASCII85Decode"],
          filterSyntax: "array",
          dictExtra: " /DecodeParms << /Filter /Crypt >>",
          lines: ["Synthetic exploding page."],
        },
      ],
      expandContentToBytes: 2_000_000,
    });
    const { reason, outcome } = await expectRefusal({
      read: { status: "ok", bytes },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: await sha256Hex(bytes),
      limits: { maxDecompressedBytes: 200_000 },
    });
    expect(reason).toBe("decompression_bomb");
    expect(outcome).toBe("quarantined");
  });

  it("an array-form FlateDecode stream within the budget still verifies", async () => {
    const bytes = await buildSyntheticPdf({
      pages: [{ compressed: true, filterSyntax: "array_spaced", lines: ["Synthetic compressed page."] }],
    });
    const result = await verifyCapturedObject({
      read: { status: "ok", bytes },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: await sha256Hex(bytes),
    });
    expect(result.ok).toBe(true);
    expect(result.notes.filter((note) => note.startsWith("unsupported_filter_"))).toEqual([]);
  });

  it("a filter chain nothing here can inflate is named, never silently uncounted", async () => {
    // `/Filter [/ASCII85Decode /FlateDecode]`: the stored bytes are ASCII85 text of a zlib stream, so
    // no inflation is possible at capture and the volume cannot be metered. The object is still an
    // ordinary PDF, so it is accepted — but with a note that says which part was never measured.
    const bytes = await buildSyntheticPdf({
      pages: [{ compressed: true, filters: ["ASCII85Decode", "FlateDecode"], lines: ["Synthetic chain-encoded page."] }],
    });
    const result = await verifyCapturedObject({
      read: { status: "ok", bytes },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: await sha256Hex(bytes),
    });
    expect(result.ok).toBe(true);
    expect(result.notes).toContain("unsupported_filter_chain_ascii85decode_flatedecode");
  });

  it("a single filter this parser does not implement is named in the notes too", async () => {
    const bytes = await buildSyntheticPdf({
      pages: [{ filters: ["LZWDecode"], lines: ["Synthetic page with an LZW content stream."] }],
    });
    const result = await verifyCapturedObject({
      read: { status: "ok", bytes },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: await sha256Hex(bytes),
    });
    expect(result.ok).toBe(true);
    expect(result.notes).toContain("unsupported_filter_lzwdecode");
  });

  it("a bomb placed past the structural scan cap is refused, not half-checked (fail-closed scan)", async () => {
    // The budget here is *larger* than the payload, so the byte budget alone would pass this file:
    // the only thing that can refuse it is knowing that the scan stopped before the last object.
    const bytes = await buildSyntheticPdf({
      pages: [{ lines: ["Synthetic ordinary page."] }],
      fillerStreams: MAX_STREAMS_INSPECTED,
      bombStreamBytes: 4_000_000,
    });
    expect(bytes.byteLength).toBeLessThan(2_000_000);
    const { reason, outcome } = await expectRefusal({
      read: { status: "ok", bytes },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: await sha256Hex(bytes),
      limits: { maxDecompressedBytes: 8_000_000 },
    });
    expect(reason).toBe("scan_truncated");
    expect(outcome).toBe("quarantined");
  });

  it("the budgets are finite and metered to the pilot goal, never unlimited", () => {
    expect(MAX_UPLOAD_BYTES).toBeGreaterThan(0);
    expect(MAX_UPLOAD_BYTES).toBeLessThanOrEqual(25 * 1024 * 1024); // plan §7.5: 20 MB pilot document
    expect(MAX_DECOMPRESSED_BYTES).toBeGreaterThan(MAX_UPLOAD_BYTES); // a real PDF inflates, a bomb explodes
  });

  it("a truncated tail is a malformed PDF, not an empty one", async () => {
    const bytes = await buildSyntheticPdf({ missingEof: true });
    const { reason, outcome } = await expectRefusal({
      read: { status: "ok", bytes },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: await sha256Hex(bytes),
    });
    expect(reason).toBe("malformed_pdf");
    expect(outcome).toBe("quarantined");
  });

  it("a missing object is a conflict, not a capture", async () => {
    const { reason } = await expectRefusal({
      read: { status: "missing" },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: "0".repeat(64),
    });
    expect(reason).toBe("object_missing");
  });

  it("active content is noted as refused, and the object still captures (AGENTS.md §4.8)", async () => {
    const bytes = await buildSyntheticPdf({
      javascript: "app.alert('TerraOI_CANARY');",
      launch: true,
      embeddedFile: true,
      pages: [{ lines: ["Synthetic manual with a script action."] }],
    });
    const result = await verifyCapturedObject({
      read: { status: "ok", bytes },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: await sha256Hex(bytes),
    });
    expect(result.ok).toBe(true);
    expect(result.notes).toContain("active_content_refused");
    expect(result.notes).toContain("embedded_files_refused");
    // Nothing in the file decides the type or the key; only the bytes and the server do.
    expect(result.mediaType).toBe("application/pdf");
  });

  // An indirect `/Length` (§7.3.10, pdfTeX and Ghostscript write them) leaves `endstream` as the
  // only end: the EOL before it is not data (§7.3.8.1), and a zlib stream read with it fails to
  // inflate, which quarantined the whole upload as malformed_pdf. A last data byte of 0x0D before a
  // plain LF is the ambiguous case.
  const indirectLengthPdf = async (content: string, eol: string): Promise<Uint8Array> => {
    const zlib = await deflateZlib(ascii(content));
    const object = `80 0 obj\n<< /Length 81 0 R /Filter /FlateDecode >>\nstream\n${String.fromCharCode(...zlib)}${eol}endstream\nendobj\n81 0 obj\n${zlib.length}\nendobj\n`;
    const pdf = await buildSyntheticPdf({ pages: [{ lines: ["One."] }] });
    let text = String.fromCharCode(...pdf).replace("/Contents 5 0 R", "/Contents 80 0 R");
    text = text.replace("trailer", `${object}trailer`);
    return ascii(text);
  };
  const crEnding = async (): Promise<string> => {
    // Tabs add 9 to the Adler-32's low sum, so one of the first 256 paddings ends the stream in 0x0D.
    for (let pad = 0; pad < 512; pad += 1) {
      const content = `BT /F1 12 Tf 72 720 Td (Checksum ends in CR.) Tj ET${"\t".repeat(pad)}`;
      const zlib = await deflateZlib(ascii(content));
      if (zlib[zlib.length - 1] === 0x0d) return content;
    }
    throw new Error("no padding gave a zlib stream ending in 0x0D");
  };
  it.each([
    ["LF", "\n", false],
    ["CRLF", "\r\n", false],
    ["LF after a final 0x0D data byte", "\n", true],
    ["CRLF after a final 0x0D data byte", "\r\n", true],
  ])("an indirect-/Length FlateDecode stream ending in %s before endstream verifies", async (_label, eol, cr) => {
    const bytes = await indirectLengthPdf(cr ? await crEnding() : "BT /F1 12 Tf 72 720 Td (Indirect.) Tj ET", eol);
    const result = await verifyCapturedObject({ read: { status: "ok", bytes }, maxBytes: MAX_UPLOAD_BYTES, expectedSha256: await sha256Hex(bytes) });
    expect(result).toMatchObject({ ok: true, outcome: "verified" });
  });

  it("an indirect-/Length FlateDecode stream is still metered by the decompression budget", async () => {
    const bytes = await indirectLengthPdf(`BT (${"x".repeat(50_000)}) Tj ET`, "\n");
    const { reason, outcome } = await expectRefusal({
      read: { status: "ok", bytes },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: await sha256Hex(bytes),
      limits: { maxDecompressedBytes: 10_000 },
    });
    expect({ reason, outcome }).toEqual({ reason: "decompression_bomb", outcome: "quarantined" });
  });

  it("stays fast on many stream-less objects followed by padding", async () => {
    // readStream searched for `stream` from each object to the end of the file: 4,000 objects ahead
    // of 900 KB of padding took about 3 s.
    const objects = Array.from({ length: 4000 }, (_, i) => `${i + 1} 0 obj\n1\nendobj\n`).join("");
    const bytes = ascii(`%PDF-1.7\n${objects}${" ".repeat(900_000)}\n%%EOF\n`);
    const started = performance.now();
    await verifyCapturedObject({ read: { status: "ok", bytes }, maxBytes: MAX_UPLOAD_BYTES, expectedSha256: await sha256Hex(bytes) });
    expect(performance.now() - started).toBeLessThan(750);
  });

  it("the byte budget is the session bound, whatever the client declared", async () => {
    const bytes = await buildSyntheticPdf({ pages: [{ lines: ["Small but over this session's bound."] }] });
    const { reason } = await expectRefusal({
      read: { status: "ok", bytes },
      maxBytes: 32, // a tiny session bound: the stored object is bigger than what this session may hold
      expectedSha256: await sha256Hex(bytes),
    });
    expect(reason).toBe("size_exceeded");
  });
});

// A real reader decodes more spellings of `/Filter` than the spec writes, and inflates what it
// decodes (poppler and pdf.js, checked with pdftotext): the abbreviated `/F` key and abbreviated
// names (ISO 32000-1 §8.9.7, Table 94), `#xx` escapes (§7.3.5), a key read past an early `>>`, a
// dictionary whose leading `<<` is missing, and ASCIIHex/ASCII85 text over a zlib stream. Each is
// a way to hand capture a bomb it never measured, so each is metered under the same budget.
describe("verifyCapturedObject meters the readings a real reader takes of a stream's filter", () => {
  const BOMB_LIMIT = { maxDecompressedBytes: 200_000 };
  const content = (size: number): Uint8Array => ascii(`BT /F1 12 Tf 72 720 Td (${"A".repeat(size)}) Tj ET`);
  const verify = async (bytes: Uint8Array, limits?: { maxDecompressedBytes: number }) =>
    verifyCapturedObject({ read: { status: "ok", bytes }, maxBytes: MAX_UPLOAD_BYTES, expectedSha256: await sha256Hex(bytes), limits });
  const flate = async (size: number): Promise<Uint8Array> => deflateZlib(content(size));
  const encoded = {
    zlib: flate,
    hex: async (size: number) => asciiHexEncode(await flate(size)),
    a85: async (size: number) => ascii85Encode(await flate(size)),
  };

  it.each([
    ["the abbreviated key", "<< /Length {length} /F /FlateDecode >>", "zlib", "unsupported_filter_unparsed"],
    ["the abbreviated key and name", "<< /Length {length} /F /Fl >>", "zlib", "unsupported_filter_unparsed"],
    ["the abbreviated name", "<< /Length {length} /Filter /Fl >>", "zlib", "unsupported_filter_fl"],
    ["an abbreviated array", "<< /Length {length} /F [/Fl] >>", "zlib", "unsupported_filter_unparsed"],
    ["an escaped key", "<< /Length {length} /Fil#74er /FlateDecode >>", "zlib", "unsupported_filter_unparsed"],
    ["an escaped name", "<< /Length {length} /Filter /Flate#44ecode >>", "zlib", "unsupported_filter_flate#44ecode"],
    ["a key past an early >>", "<< /Foo >> /Filter /FlateDecode /Length {length} >>", "zlib", "unsupported_filter_unparsed"],
    ["a later /Filter in a fragment with no <<", "/Length {length} >> /Filter /FlateDecode", "zlib", "unsupported_filter_unparsed"],
    ["a nested /Filter in a fragment with no <<", "/Length {length} /DecodeParms << /Filter /FlateDecode >> >>", "zlib", "unsupported_filter_unparsed"],
    ["ASCII85 over Flate", "<< /Length {length} /Filter [/ASCII85Decode /FlateDecode] >>", "a85", "unsupported_filter_chain_ascii85decode_flatedecode"],
    ["ASCIIHex over Flate, abbreviated", "<< /Length {length} /Filter [/AHx /Fl] >>", "hex", "unsupported_filter_chain_ahx_fl"],
    ["ASCII85 over Flate under /F", "<< /Length {length} /F [/A85 /Fl] >>", "a85", "unsupported_filter_unparsed"],
  ] as const)("%s: a bomb is quarantined, a small stream verifies with its note", async (_label, dict, encoding, note) => {
    const bomb = await syntheticPdfWithContentStream(dict, await encoded[encoding](2_000_000));
    expect(await verify(bomb, BOMB_LIMIT)).toMatchObject({ ok: false, outcome: "quarantined", reason: "decompression_bomb" });
    const small = await syntheticPdfWithContentStream(dict, await encoded[encoding](100));
    const result = await verify(small, BOMB_LIMIT);
    expect(result).toMatchObject({ ok: true, outcome: "verified" });
    expect(result.notes).toContain(note);
  });

  it.each([
    ["a file specification string", "<< /Length {length} /F (synthetic-external.bin) >>"],
    ["a file specification dictionary", "<< /Length {length} /F << /Type /Filespec /F (synthetic-external.bin) >> >>"],
    ["an external-file filter (/FFilter)", "<< /Length {length} /F (synthetic-external.bin) /FFilter /FlateDecode >>"],
  ])("a /F that is %s names no filter of the stored bytes: no note, but zlib bytes there are still metered", async (_label, dict) => {
    // §7.3.8.2 (Table 5): such a /F says the data lives in an external file, so no reading of this
    // dictionary decodes the stored bytes. Capture still inflates zlib bytes at any data start, since
    // which dictionary a reader pairs with them is not decided here (`StreamMeter`'s known false positive).
    const result = await verify(await syntheticPdfWithContentStream(dict, await flate(100)), BOMB_LIMIT);
    expect(result).toMatchObject({ ok: true, outcome: "verified" });
    expect(result.notes.filter((n) => n.startsWith("unsupported_filter_"))).toEqual([]);
    expect(await verify(await syntheticPdfWithContentStream(dict, await flate(2_000_000)), BOMB_LIMIT)).toMatchObject({ ok: false, reason: "decompression_bomb" });
  });

  it("a reading whose bytes have no zlib header was a guess: noted, not malformed_pdf", async () => {
    // Under the strict chain a zlib stream that does not inflate is a damaged document; here only a
    // reader's leniency calls the bytes zlib at all, and no reader inflates bytes without a header.
    for (const dict of ["<< /Length {length} /F /Fl >>", "<< /Length {length} /F [/A85 /Fl] >>", "<< /Length {length} /F [/AHx /Fl] >>"]) {
      const result = await verify(await syntheticPdfWithContentStream(dict, content(100)));
      expect(result, dict).toMatchObject({ ok: true, outcome: "verified" });
      expect(result.notes).toContain("unsupported_filter_unparsed");
    }
  });

  it("what a failed reading inflated before it failed is charged to the budget", async () => {
    // A zlib stream cut before its checksum inflates all of itself, then fails. 150 KB of it and an
    // honest 100 KB stream do not fit 200 KB together: uncharged, any number of such streams would.
    const zlib = await flate(150_000);
    const failing = await syntheticPdfWithContentStream("<< /Length {length} /F /Fl >>", zlib.subarray(0, zlib.length - 4));
    const payload = await flate(100_000);
    const honest = concatBytes([
      ascii(`81 0 obj\n<< /Length ${payload.length} /Filter /FlateDecode >>\nstream\n`),
      payload,
      ascii("\nendstream\nendobj\n"),
    ]);
    const text = String.fromCharCode(...failing);
    const at = text.indexOf("trailer");
    const bytes = concatBytes([ascii(text.slice(0, at)), honest, ascii(text.slice(at))]);
    expect(await verify(bytes, BOMB_LIMIT)).toMatchObject({ ok: false, reason: "decompression_bomb" });
    expect(await verify(bytes, { maxDecompressedBytes: 300_000 })).toMatchObject({ ok: true, outcome: "verified" });
  });

  it("any number of readings of a dictionary costs nothing more: what is metered is the bytes", async () => {
    // Capture used to meter each reading of the dictionary, and refuse past two. Now a data start that
    // opens with a zlib header is inflated once whatever the dictionary says, and the one candidate chain
    // with more than a FlateDecode (`[/AHx /Fl]`, `[/A85 /Fl]`) is applied there once each: plain
    // text, nothing to refuse; a bomb, refused.
    const dict = "<< /Length {length} /F /Fl /DecodeParms << /F [/AHx /Fl] >> /Filter /LZW /X [/F [/A85 /Fl]] >>";
    expect(await verify(await syntheticPdfWithContentStream(dict, content(100)))).toMatchObject({ ok: true });
    expect(await verify(await syntheticPdfWithContentStream(dict, await flate(2_000_000)), BOMB_LIMIT)).toMatchObject({
      ok: false,
      reason: "decompression_bomb",
    });
  });

  it("junk after the text cannot hide a bomb a reader still inflates", async () => {
    // pdftotext decodes both of these (the junk becomes bytes after the zlib stream's end, which a
    // reader ignores), so a decoder that gave up on the junk would leave the bomb unmetered.
    const a85 = ascii85Encode(await flate(2_000_000));
    const hex = asciiHexEncode(await flate(2_000_000));
    const cases: [string, Uint8Array][] = [
      ["<< /Length {length} /Filter [/A85 /Fl] >>", concatBytes([a85.subarray(0, a85.length - 2), ascii("uuuuu{|}~>")])],
      ["<< /Length {length} /Filter [/AHx /Fl] >>", concatBytes([hex.subarray(0, hex.length - 1), ascii("zz q>")])],
    ];
    for (const [dict, body] of cases) {
      expect(await verify(await syntheticPdfWithContentStream(dict, body), BOMB_LIMIT), dict).toMatchObject({ reason: "decompression_bomb" });
    }
  });

  it("an ASCII85 layer is decoded only as far as the zlib header a reader checks first", async () => {
    // `z` is four zero bytes from one character: 300,000 of them decode to 1.2 MB, but a reader's
    // FlateDecode reads its two header bytes, finds none, and decodes no further; nor does capture.
    const bytes = await syntheticPdfWithContentStream("<< /Length {length} /Filter [/A85 /Fl] >>", ascii(`${"z".repeat(300_000)}~>`));
    expect(await verify(bytes, BOMB_LIMIT)).toMatchObject({ ok: true, outcome: "verified" });
    // Behind a zlib header, every byte the layer decodes is charged.
    const headed = await syntheticPdfWithContentStream("<< /Length {length} /Filter [/A85 /Fl] >>", ascii(`Gana6${"z".repeat(300_000)}~>`));
    expect(await verify(headed, BOMB_LIMIT)).toMatchObject({ ok: false, reason: "decompression_bomb" });
  });

  it("stays linear on 2,000 streams that each carry many /F and /Filter keys", async () => {
    // Each stream's bytes are a zlib header and an empty final stored block (`x^`, then 1, LEN 0 and
    // NLEN), inflated by the backstop, and ASCIIHex hinted by the `/AHx` names: two readers' decodes
    // too, since its junk reads differently to each. Half the object cap, for headroom on a busy CI.
    const dict = `<< ${"/F /Fl /Filter /Fl#20 /F [/AHx /Fl] /Fil#74er /LZW ".repeat(40)}>>`;
    const objects = Array.from({ length: 2000 }, (_, i) => `${100 + i} 0 obj\n${dict}\nstream\nx^\x01\x00\x00\xff\xff\r\nendstream\nendobj\n`).join("");
    const bytes = ascii(`%PDF-1.7\n${objects}trailer\n<< /Root 1 0 R >>\n%%EOF\n`);
    const started = performance.now();
    const result = await verify(bytes);
    // Heavy: 75 to 85 ms alone. No guard removal tried slowed it by a third.
    expect(performance.now() - started).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
    expect(result).toMatchObject({ ok: true, outcome: "verified" });
  });

  it("stays linear on a 4 MB dictionary of escaped keys and abbreviated readings", async () => {
    // The 19 MB case is pinned on the dictionary readers themselves (pdf-format.test.ts): end to end,
    // the object scan's own cost on 19 MB is near the limit before any filter is read.
    const dict = `<< /Length 4 ${"/Fil#74e#72s /F#69lter#41 /F /F /F [/A85 /AHx /Fl] ".repeat(4_000_000 / 50)}>>`;
    const bytes = ascii(`%PDF-1.7\n1 0 obj\n${dict}\nstream\nBT E\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`);
    const started = performance.now();
    const result = await verify(bytes);
    // Heavy: 75 to 90 ms alone; the dictionary's text read a byte at a time (`+=`): 360 ms, caught by
    // the 19 MB heap pin in pdf-format.test.ts.
    expect(performance.now() - started).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
    expect(result).toMatchObject({ ok: true, outcome: "verified" });
  });
});

// What a real reader inflates where this parser used to meter nothing, each confirmed with pdftotext
// (poppler) on a fixture with a correct xref: it decodes the page's text and the whole 2 MB bomb.
// Each case is a bomb quarantined at capture and a small stream that still verifies.
describe("verifyCapturedObject meters what a reader inflates", () => {
  const LIMIT = { maxDecompressedBytes: 200_000 };
  const verify = async (bytes: Uint8Array, limits?: { maxDecompressedBytes: number }) =>
    verifyCapturedObject({ read: { status: "ok", bytes }, maxBytes: MAX_UPLOAD_BYTES, expectedSha256: await sha256Hex(bytes), limits });
  const content = (size: number): Uint8Array => ascii(`BT /F1 12 Tf 72 720 Td (${"A".repeat(size)}) Tj ET`);
  const latin1 = (bytes: Uint8Array): string => Array.from(bytes, (b) => String.fromCharCode(b)).join("");
  const fromLatin1 = (text: string): Uint8Array => Uint8Array.from(text, (ch) => ch.charCodeAt(0));

  /** A poppler-accepted zlib header with a 64K window (CINFO 8), which zlib itself refuses. */
  const wideWindow = (zlib: Uint8Array): Uint8Array => {
    const out = zlib.slice();
    out[0] = 0x88;
    let flg = (out[1] as number) & 0xc0;
    while (((0x88 << 8) | flg) % 31 !== 0) flg += 1;
    out[1] = flg;
    return out;
  };
  /** RunLengthDecode literal runs (§7.4.5). */
  const runLength = (bytes: Uint8Array): Uint8Array => {
    const out: number[] = [];
    for (let i = 0; i < bytes.length; i += 128) {
      const run = bytes.subarray(i, i + 128);
      out.push(run.length - 1, ...run);
    }
    out.push(128);
    return Uint8Array.from(out);
  };
  /** ASCIIHex with its first `0` digit past the header made a `g`: a 0 digit to poppler. */
  const hexJunk = (bytes: Uint8Array): Uint8Array => {
    const text = latin1(asciiHexEncode(bytes));
    const at = text.indexOf("0", 4);
    return ascii(`${text.slice(0, at)}g${text.slice(at + 1)}`);
  };
  /**
   * A zlib stream whose one fixed-Huffman block opens with `matches` copies of length 258 at
   * distance 1, before any byte was written. zlib stops at once ("invalid distance too far back");
   * poppler copies them from its zeroed window and goes on.
   */
  const zeroWindow = (matches: number, lengthCode = 285): Uint8Array => {
    const out: number[] = [0x78, 0x01];
    let acc = 0;
    let used = 0;
    const bit = (value: number) => {
      acc |= value << used;
      used += 1;
      if (used === 8) {
        out.push(acc);
        acc = 0;
        used = 0;
      }
    };
    const code = (value: number, length: number) => {
      for (let k = length - 1; k >= 0; k -= 1) bit((value >> k) & 1);
    };
    const symbol = (s: number) => (s < 144 ? code(0x30 + s, 8) : s < 256 ? code(0x190 + s - 144, 9) : s < 280 ? code(s - 256, 7) : code(0xc0 + s - 280, 8));
    bit(1);
    bit(1);
    bit(0); // final block, fixed Huffman
    for (let k = 0; k < matches; k += 1) {
      symbol(lengthCode);
      code(0, 5);
    }
    for (const ch of "BT ET") symbol(ch.charCodeAt(0));
    symbol(256);
    if (used) out.push(acc);
    return Uint8Array.from(out);
  };

  type Encoding = (size: number) => Promise<Uint8Array>;
  const zlib: Encoding = (size) => deflateZlib(content(size));
  const encodings = {
    zlib,
    hex: async (size) => asciiHexEncode(await zlib(size)),
    a85: async (size) => ascii85Encode(await zlib(size)),
    wide: async (size) => wideWindow(await zlib(size)),
    rl: async (size) => runLength(await zlib(size)),
    twice: async (size) => deflateZlib(await zlib(size)),
    hexJunk: async (size) => hexJunk(await zlib(size)),
    hexJunkHeader: async (size) => {
      const hex = latin1(asciiHexEncode(await zlib(size)));
      return ascii(`${hex.slice(0, 2)}g${hex.slice(2)}`);
    },
  } satisfies Record<string, Encoding>;
  const FLATE = "90 0 obj\n/FlateDecode\nendobj\n";

  /** The content-stream PDF, with `extra` objects added and, when `noEndstream`, its `endstream` dropped. */
  const build = async (dict: string, body: Uint8Array, extra = "", noEndstream = false): Promise<Uint8Array> => {
    let pdf = latin1(await syntheticPdfWithContentStream(dict, body));
    if (noEndstream) pdf = pdf.replace(/\nendstream\nendobj\n(?=trailer)/, "\n\nendobj\n");
    const at = pdf.indexOf("trailer");
    return fromLatin1(`${pdf.slice(0, at)}${extra.replaceAll("{length}", String(body.length))}${pdf.slice(at)}`);
  };

  it.each([
    // An indirect filter: poppler fetches `/Filter` and `/F` values and array elements.
    ["/Filter as a reference", "<< /Length {length} /Filter 90 0 R >>", "zlib", FLATE],
    ["a reference in a /Filter array", "<< /Length {length} /Filter [90 0 R] >>", "zlib", FLATE],
    ["/F as a reference", "<< /Length {length} /F 90 0 R >>", "zlib", FLATE],
    ["a reference to a filter array", "<< /Length {length} /Filter 91 0 R >>", "zlib", "91 0 obj\n[/FlateDecode]\nendobj\n"],
    ["a reference to an abbreviation", "<< /Length {length} /Filter 92 0 R >>", "zlib", "92 0 obj\n/Fl\nendobj\n"],
    // `stream` bytes inside the dictionary, before its real end.
    ["`stream` in a string", "<< /Length {length} /T (stream) /Filter /FlateDecode >>", "zlib", ""],
    ["`stream` in a name", "<< /Length {length} /Upstream 1 /Filter /FlateDecode >>", "zlib", ""],
    ["`stream` in a comment", "<< /Length {length} %stream\n /Filter /FlateDecode >>", "zlib", ""],
    ["`stream` in a hex string", "<< /Length {length} /T <stream> /Filter /FlateDecode >>", "zlib", ""],
    ["`stream` in a string, under /F", "<< /T (stream) /F /Fl /Length {length} >>", "zlib", ""],
    // The same past an early `>>` (a key with no value takes it, so the dictionary goes on).
    ["`stream` in a string past an early >>", "<< /Length {length} /Foo >> /T (stream) /Filter /FlateDecode >>", "zlib", ""],
    ["`stream` in a name past an early >>", "<< /Length {length} /Foo >> /Filter /FlateDecode /Upstream 1 >>", "zlib", ""],
    ["`stream` in a comment past an early >>, under /F", "<< /Length {length} /Foo >> %stream\n /F /Fl >>", "zlib", ""],
    ["a `stream` token past an early >>, which a reader skips as no key", "<< /Length {length} /Foo >>\nstream\n/F /Fl >>", "zlib", ""],
    // The `/Length` a reader takes: the last one of the dictionary's own level.
    ["a /Length in a string", "<< /T (/Length 20) /F /Fl /Length {length} >>", "zlib", ""],
    ["a /Length in a nested dictionary", "<< /DecodeParms << /Length 20 >> /F /Fl /Length {length} >>", "zlib", ""],
    ["an earlier /Length under /F", "<< /Length 20 /F /Fl /Length {length} >>", "zlib", ""],
    ["an earlier /Length under an abbreviation", "<< /Length 20 /Filter /Fl /Length {length} >>", "zlib", ""],
    ["an earlier /Length over ASCII85", "<< /Length 20 /Filter [/A85 /FlateDecode] /Length {length} >>", "a85", ""],
    // A `/Length` short of the data: poppler finds `endstream` and reads to it.
    ["a /Length shorter than the data", "<< /Length 20 /F /Fl >>", "zlib", ""],
    // One too short to hold a zlib header: poppler, finding no `endstream` there, reads on.
    ["a /Length of 0 under /F", "<< /Length 0 /F /Fl >>", "zlib", ""],
    ["a /Length of 1 under /F", "<< /Length 1 /F /Fl >>", "zlib", ""],
    ["a /Length of 0 over ASCII85", "<< /Length 0 /Filter [/A85 /FlateDecode] >>", "a85", ""],
    // A later `/Filter` replaces the first one the strict chain reads (poppler and pdf.js keep the last).
    ["a later /Filter with a second Flate hop", "<< /Length {length} /Filter /FlateDecode /Filter [/FlateDecode /FlateDecode] >>", "twice", ""],
    ["a later /Filter past an early >>", "<< /Length {length} /Filter /FlateDecode /Foo >> /Filter [/Fl /Fl] >>", "twice", ""],
    // What zlib refuses and poppler does not: a 64K window.
    ["a 64K window under /F", "<< /Length {length} /F /Fl >>", "wide", ""],
    // Layers poppler decodes on the way to the zlib stream, and a second FlateDecode hop.
    ["RunLength over Flate", "<< /Length {length} /Filter [/RunLengthDecode /FlateDecode] >>", "rl", ""],
    ["RunLength over Flate under /F", "<< /Length {length} /F [/RL /Fl] >>", "rl", ""],
    ["Crypt over Flate without /Encrypt", "<< /Length {length} /Filter [/Crypt /FlateDecode] >>", "zlib", ""],
    ["Flate over Flate", "<< /Length {length} /Filter [/FlateDecode /FlateDecode] >>", "twice", ""],
    ["Flate over Flate under /F", "<< /Length {length} /F [/Fl /Fl] >>", "twice", ""],
    // ASCIIHex junk, read poppler's way (a 0 digit) as well as pdf.js's (skipped).
    ["ASCIIHex junk over Flate", "<< /Length {length} /Filter [/ASCIIHexDecode /FlateDecode] >>", "hexJunk", ""],
    ["ASCIIHex junk over Flate under /F", "<< /Length {length} /F [/AHx /Fl] >>", "hexJunk", ""],
    // Junk in the zlib header's digits: poppler's reading has no header, pdf.js's inflates.
    ["ASCIIHex junk in the header, pdf.js's reading", "<< /Length {length} /F [/AHx /Fl] >>", "hexJunkHeader", ""],
    // A `/Filter` token where no key belongs: poppler, finding no `/Filter` key, takes `/F`.
    ["a /F beside a /Filter value", "<< /F [/Fl /Fl] /Length {length} /K /Filter /FlateDecode /X 1 >>", "twice", ""],
    ["a /F beside a /Filter in an array", "<< /F [/Fl /Fl] /Length {length} /K [/Filter /FlateDecode] >>", "twice", ""],
    ["a /F beside a /Filter key, pdf.js's reading", "<< /Filter /FlateDecode /F [/Fl /Fl] /Length {length} >>", "twice", ""],
    // Dictionaries a reader-style parse gives up on, and `stream` bytes before their keyword.
    ["an error token before a candidate chain", "<< /Length {length} /T (stream) /X ) /F [/AHx /Fl] >>", "hex", ""],
    ["a candidate chain past nesting the reader parse follows", `<< /Length {length} /A ${"<< /B ".repeat(70)}1 ${">> ".repeat(70)}/F [/AHx /Fl] >>`, "hex", ""],
    // A direct `/Length` that cuts a text layer short: readers decode it to its end-of-data marker.
    ["a /Length of 3 over ASCIIHex", "<< /Length 3 /Filter [/AHx /Fl] >>", "hex", ""],
    ["a /Length of 4 over ASCII85", "<< /Length 4 /Filter [/A85 /Fl] >>", "a85", ""],
    // `/Crypt` passes an unencrypted file's bytes through to the next filter.
    ["Crypt ahead of ASCIIHex", "<< /Length {length} /Filter [/Crypt /AHx /Fl] >>", "hex", ""],
    ["Crypt ahead of ASCII85 under /F", "<< /Length {length} /F [/Crypt /A85 /Fl] >>", "a85", ""],
    // A dictionary `scanObjects` ends early, at an `endobj` in one of its strings.
    ["a candidate chain before an endobj in a string", "<< /Length {length} /Filter [/AHx /Fl] /T (endobj) >>", "hex", ""],
  ] as const)("%s: a bomb is quarantined, a small stream verifies", async (_label, dict, encoding, extra) => {
    const bomb = await build(dict, await encodings[encoding](2_000_000), extra);
    expect(await verify(bomb, LIMIT)).toMatchObject({ ok: false, outcome: "quarantined", reason: "decompression_bomb" });
    expect(await verify(await build(dict, await encodings[encoding](100), extra), LIMIT)).toMatchObject({ ok: true, outcome: "verified" });
  });

  it.each([
    ["the strict spelling", "<< /Length 6 0 R /Filter /FlateDecode >>"],
    ["/F and an abbreviation", "<< /Length 6 0 R /F /Fl >>"],
  ])("an indirect /Length and no endstream (%s): a bomb is quarantined all the same", async (_label, dict) => {
    // `readStream` finds no stream here (no direct length, no `endstream`); poppler reads it through
    // the xref. Its data start is metered with every other one.
    const length = (body: Uint8Array) => `6 0 obj\n${body.length}\nendobj\n`;
    const bombBody = await zlib(2_000_000);
    const bomb = await build(dict, bombBody, length(bombBody), true);
    expect(latin1(bomb)).not.toContain("endstream\nendobj\ntrailer");
    expect(await verify(bomb, LIMIT)).toMatchObject({ ok: false, reason: "decompression_bomb" });
    const smallBody = await zlib(100);
    expect(await verify(await build(dict, smallBody, length(smallBody), true), LIMIT)).toMatchObject({ ok: true });
  });

  it("an object stream is metered under the same readings", async () => {
    // Poppler loads the page's objects from such a stream, so it inflates it.
    for (const dict of ["<< /Type /ObjStm /N 1 /First 4 /Length {length} /F 90 0 R >>", "<< /Type /ObjStm /T (stream) /N 1 /First 4 /Length {length} /F /Fl >>"]) {
      const object = async (size: number) => {
        const body = await zlib(size);
        return concatBytes([ascii(`95 0 obj\n${dict.replace("{length}", String(body.length))}\nstream\n`), body, ascii(`\nendstream\nendobj\n${FLATE}`)]);
      };
      const withObject = async (size: number) => {
        const pdf = await buildSyntheticPdf({ pages: [{ lines: ["Synthetic visible page."] }] });
        const at = latin1(pdf).indexOf("trailer");
        return concatBytes([pdf.subarray(0, at), await object(size), pdf.subarray(at)]);
      };
      expect(await verify(await withObject(2_000_000), LIMIT), dict).toMatchObject({ ok: false, reason: "decompression_bomb" });
      expect(await verify(await withObject(100), LIMIT), dict).toMatchObject({ ok: true });
    }
  });

  it("a zlib stream that zlib stops in and poppler does not is inflated as poppler does", async () => {
    // Matches before any output: zlib refuses at once (produced 0), poppler copies them from its
    // zeroed window. Under the strict spelling the extractor's zlib cannot read it (malformed_pdf);
    // under any other, capture meters what poppler inflates: 2 MB, a bomb, while a few such
    // matches are an ordinary stream.
    expect(await verify(await build("<< /Length {length} /Filter /FlateDecode >>", zeroWindow(8_000)), LIMIT)).toMatchObject({ ok: false, reason: "malformed_pdf" });
    for (const dict of ["<< /Length {length} /F /Fl >>", "<< /Length {length} /Filter /Fl >>"]) {
      expect(await verify(await build(dict, zeroWindow(8_000)), LIMIT), dict).toMatchObject({ ok: false, reason: "decompression_bomb" });
      expect(await verify(await build(dict, zeroWindow(10)), LIMIT), dict).toMatchObject({ ok: true });
    }
  });

  it.each([
    ["286", 286],
    ["287", 287],
  ])("inflates literal/length code %s as poppler does: a 258-byte match", async (_label, code) => {
    // zlib refuses codes 286 and 287; xpdf's `lengthDecode` table reads both as 258 bytes.
    expect(await verify(await build("<< /Length {length} /F /Fl >>", zeroWindow(8_000, code)), LIMIT)).toMatchObject({ ok: false, reason: "decompression_bomb" });
    expect(await verify(await build("<< /Length {length} /F /Fl >>", zeroWindow(10, code)), LIMIT)).toMatchObject({ ok: true });
  });

  it.each([
    ["a lone `)` where a value belongs", "<< /Filter /FlateDecode /Foo ) /Length {length} >>"],
    ["a later /Filter that is a reference", "<< /Filter /FlateDecode /Filter 9 0 R /Length {length} >>"],
    ["nesting deeper than the reader parse follows", `<< /Filter /FlateDecode /A ${"<< /B ".repeat(70)}1 ${">> ".repeat(70)}/Length {length} >>`],
  ])("a dictionary the extractor routes (%s) is still metered on its strict chain", async (_label, dict) => {
    // `parseFilterChain` says `[UNREADABLE_FILTER]` for each; the strict chain still says FlateDecode,
    // and capture meters that, as it did before: a bomb refused, bad zlib data malformed.
    const corrupt = Uint8Array.of(0x78, 0x9c, 0xff, 0xff, 0xff, 0xff);
    expect(await verify(await build(dict, corrupt), LIMIT)).toMatchObject({ ok: false, reason: "malformed_pdf" });
    expect(await verify(await build(dict, await zlib(2_000_000)), LIMIT)).toMatchObject({ ok: false, reason: "decompression_bomb" });
  });

  it.each([
    ["a name", "<< /Length {length} /Filter /FlateDecode /Upstream 1 >>"],
    ["a string", "<< /Length {length} /Filter /FlateDecode /T (xstream) >>"],
    ["a comment", "<< /Length {length} /Filter /FlateDecode %stream\n>>"],
  ])("`stream` bytes in %s after a strict /Filter cut the data where they always did: malformed", async (_label, dict) => {
    // Capture's strict metering reads the stream from the first `stream` bytes, as it did before this
    // reading of the dictionary existed, so no file it refused is now passed.
    expect(await verify(await build(dict, await zlib(100)), LIMIT)).toMatchObject({ ok: false, reason: "malformed_pdf" });
  });

  it("charges every inflate and each text layer's growth, and refuses exactly at the budget", async () => {
    // 1,000 bytes of content under ASCIIHex: the hex digits shrink to the zlib stream (nothing to
    // charge: what a layer reads is charged already, here as the file), which inflates to the content.
    const zlibbed = await zlib(1_000 - "BT /F1 12 Tf 72 720 Td () Tj ET".length);
    const pdf = await build("<< /Length {length} /F [/AHx /Fl] >>", asciiHexEncode(zlibbed));
    expect(await verify(pdf, { maxDecompressedBytes: 1_000 })).toMatchObject({ ok: false, reason: "decompression_bomb" });
    expect(await verify(pdf, { maxDecompressedBytes: 1_001 })).toMatchObject({ ok: true });
    // RunLength after an inflate: 100 runs of 128 copies, 201 bytes inflated (charged), then grown
    // by 12,800 - 201. ASCII85 after one: 1,002 bytes inflated, 1,000 `z`s of them grown to 4 bytes each.
    const runs = Uint8Array.from([...Array.from({ length: 100 }, () => [0x81, 0x41]).flat(), 0x80]);
    const zeros = ascii(`${"z".repeat(1_000)}~>`);
    for (const [chain, stored, total] of [
      ["[/Fl /RL]", runs, 12_800],
      ["[/Fl /A85]", zeros, 4_000],
    ] as const) {
      const layered = await build(`<< /Length {length} /F ${chain} >>`, deflateSync(stored));
      expect(await verify(layered, { maxDecompressedBytes: total }), chain).toMatchObject({ ok: false, reason: "decompression_bomb" });
      expect(await verify(layered, { maxDecompressedBytes: total + 1 }), chain).toMatchObject({ ok: true });
    }
  });

  it("keeps the strict reading's verdict on an embedded file with `stream` bytes in its /Subtype", async () => {
    // `/Subtype /application#2Foctet-stream`: the strict scan cuts at those bytes, so its data starts
    // mid-dictionary and its FlateDecode stream fails to inflate. Capture meters the strict reading
    // exactly as it did, so everything it refused stays refused: malformed, as before.
    const payload = await deflateZlib(ascii("embedded payload ".repeat(20)));
    const pdf = await buildSyntheticPdf({ pages: [{ lines: ["Synthetic visible page."] }] });
    const at = latin1(pdf).indexOf("trailer");
    const dict = `<< /Type /EmbeddedFile /Filter /FlateDecode /Length ${payload.length} /Subtype /application#2Foctet-stream /Params << /Size 340 >> >>`;
    const object = concatBytes([ascii(`90 0 obj\n${dict}\nstream\n`), payload, ascii("\nendstream\nendobj\n")]);
    const result = await verify(concatBytes([pdf.subarray(0, at), object, pdf.subarray(at)]));
    expect(result).toMatchObject({ ok: false, outcome: "quarantined", reason: "malformed_pdf", notes: ["embedded_files_refused"] });
  });

  it("stays linear on a 19 MB stream of stacked ASCII85 layers under /Filter and /F", async () => {
    // Every layer's output is charged, so `z` (four bytes from one) and stacked layers draw down the
    // same budget a bomb does; each layer is one pass.
    for (const [byte, dict] of [
      [0x75, "<< /Length {length} /Filter [/A85 /A85 /A85 /A85 /A85 /A85 /A85 /Fl] /F [/A85 /A85 /A85 /A85 /A85 /A85 /Fl] >>"],
      [0x7a, "<< /Length {length} /Filter [/A85 /A85 /Fl] /F [/A85 /A85 /A85 /Fl] >>"],
    ] as const) {
      const pdf = await build(dict, new Uint8Array(19_000_000).fill(byte));
      const started = performance.now();
      await verify(pdf);
      // Heavy: 50 to 100 ms a dictionary alone; a layer's buffer grown 64 KiB at a time: 330 ms, caught
      // by decodeTextLayer's call counts (pdf-format.test.ts).
      expect(performance.now() - started, dict).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
    }
  }, 20_000);
});

// Capture's metering backstop: at every place a reader could start a stream's data (the line after a
// `stream` keyword, whatever the bytes sit inside), data that opens with a zlib header is inflated;
// a text layer over one is decoded only where a `/Filter` or `/F` key names it (`StreamMeter` has the
// residual). Data that opens with no zlib header and no name for a layer is no refusal.
describe("verifyCapturedObject's metering backstop", () => {
  const LIMIT = { maxDecompressedBytes: 200_000 };
  const verify = async (bytes: Uint8Array, limits?: { maxDecompressedBytes: number }) =>
    verifyCapturedObject({ read: { status: "ok", bytes }, maxBytes: MAX_UPLOAD_BYTES, expectedSha256: await sha256Hex(bytes), limits });
  const content = (size: number): Uint8Array => ascii(`BT /F1 12 Tf 72 720 Td (${"A".repeat(size)}) Tj ET`);
  const zlib = (size: number): Promise<Uint8Array> => deflateZlib(content(size));
  const latin1 = (bytes: Uint8Array): string => Array.from(bytes, (b) => String.fromCharCode(b)).join("");
  /** A one-page PDF with `objects` (raw bytes, whole objects or anything else) before its trailer. */
  const withObjects = async (...objects: Uint8Array[]): Promise<Uint8Array> => {
    const pdf = await buildSyntheticPdf({ pages: [{ lines: ["Synthetic visible page."] }] });
    const at = latin1(pdf).indexOf("trailer");
    return concatBytes([pdf.subarray(0, at), ...objects, pdf.subarray(at)]);
  };
  /** The zlib stream for `size` bytes of content, its header made `cmf`/`flg` (and a DICTID after an FDICT header). */
  const withHeader = async (size: number, cmf: number, flg: number): Promise<Uint8Array> => {
    const raw = new Uint8Array(deflateRawSync(content(size)));
    return concatBytes([Uint8Array.of(cmf, flg), flg & 0x20 ? Uint8Array.of(1, 2, 3, 4) : new Uint8Array(0), raw]);
  };
  /** A zlib stream that opens with a stored block holding `stored`, then `size` bytes of content. */
  const storedFirst = (stored: Uint8Array, size: number): Uint8Array => {
    const raw = new Uint8Array(deflateRawSync(content(size)));
    const length = stored.length;
    return concatBytes([Uint8Array.of(0x78, 0x01, 0x00, length & 0xff, length >> 8, ~length & 0xff, (~length >> 8) & 0xff), stored, raw]);
  };
  /** Bytes a seeded generator makes up, so an image's data is the same on every run. */
  const noise = (size: number, seed: number): Uint8Array => {
    let state = seed;
    return Uint8Array.from({ length: size }, () => {
      state = (state * 1103515245 + 12345) >>> 0;
      return state >>> 24;
    });
  };
  const object = (number: number, dict: string, body: Uint8Array, tail = "\nendstream\nendobj\n"): Uint8Array =>
    concatBytes([ascii(`${number} 0 obj\n${dict.replaceAll("{length}", String(body.length))}\nstream\n`), body, ascii(tail)]);

  it("meters a bomb inside a string, inside another stream's data, and past an endobj in a dictionary string", async () => {
    const bomb = await zlib(2_000_000);
    const cases: [string, Uint8Array][] = [
      ["a string", concatBytes([ascii("90 0 obj\n<< /T (x stream\n"), bomb, ascii(") >>\nendobj\n")])],
      ["an unfiltered stream's data", object(90, "<< /Length {length} >>", concatBytes([ascii("q\nstream\n"), bomb, ascii("\nQ")]))],
      // `scanObjects` ends the object at the `endobj` in its string, so no span holds the stream.
      ["a dictionary string's endobj", object(90, "<< /Length {length} /Filter /FlateDecode /T (endobj) >>", bomb)],
      ["the same under /F", object(90, "<< /Length {length} /F /Fl /T (endobj) >>", bomb)],
    ];
    for (const [label, bytes] of cases) {
      expect(await verify(await withObjects(bytes), LIMIT), label).toMatchObject({ ok: false, outcome: "quarantined", reason: "decompression_bomb" });
    }
    expect(await verify(await withObjects(object(90, "<< /Length {length} >>", concatBytes([ascii("q\nstream\n"), await zlib(100), ascii("\nQ")]))), LIMIT)).toMatchObject({
      ok: true,
    });
  });

  it("takes any zlib header a reader takes, a 64K window (CINFO 8) and a preset dictionary (FDICT) included", async () => {
    // FDICT: poppler and pdf.js refuse it, but a reader that skips the DICTID inflates the rest, so
    // it is metered: more metering only ever costs budget.
    for (const [cmf, flg] of [[0x78, 0x9c], [0x88, 0x98], [0x78, 0xbb]] as const) {
      for (const dict of ["<< /Length {length} /F /Fl >>", "<< /Length {length} /Filter /DCTDecode >>"]) {
        const bomb = await withObjects(object(90, dict, await withHeader(2_000_000, cmf, flg)));
        expect(await verify(bomb, LIMIT), `${cmf} ${flg} ${dict}`).toMatchObject({ ok: false, reason: "decompression_bomb" });
      }
    }
  });

  it.each([
    ["ASCIIHex spelled with escapes", "<< /Length {length} /Filter [/A#48x /F#6C] >>", "hex"],
    ["ASCII85 spelled with escapes", "<< /Length {length} /F [/ASCII#38#35Decode /FlateDecode] >>", "a85"],
    ["ASCIIHex twice, its names 5 KB away", `<< /Filter [/AHx /AHx /Fl] /Pad (${"x".repeat(5_000)}) /Length {length} >>`, "hex2"],
    ["RunLength over ASCII85, named", "<< /Length {length} /Filter [/RL /A85 /Fl] >>", "rla85"],
    ["RunLength twice, named", "<< /Length {length} /F [/RunLength#44ecode /RL /Fl] >>", "rl2"],
  ] as const)("meters a text layer over a bomb: %s", async (_label, dict, encoding) => {
    const runLength = (bytes: Uint8Array): Uint8Array => {
      const out: number[] = [];
      for (let i = 0; i < bytes.length; i += 128) out.push(Math.min(128, bytes.length - i) - 1, ...bytes.subarray(i, i + 128));
      out.push(128);
      return Uint8Array.from(out);
    };
    const encode = async (size: number): Promise<Uint8Array> => {
      const z = await zlib(size);
      if (encoding === "hex") return asciiHexEncode(z);
      if (encoding === "a85") return ascii85Encode(z);
      if (encoding === "hex2") return asciiHexEncode(asciiHexEncode(z));
      if (encoding === "rla85") return runLength(ascii85Encode(z));
      return runLength(runLength(z));
    };
    expect(await verify(await withObjects(object(90, dict, await encode(2_000_000))), LIMIT)).toMatchObject({ ok: false, reason: "decompression_bomb" });
    expect(await verify(await withObjects(object(90, dict, await encode(100))), LIMIT)).toMatchObject({ ok: true });
  });

  it("reads past endstream bytes inside a stream's data, as a reader with an indirect /Length does", async () => {
    // pdftotext inflates this whole bomb: its `/Length` is indirect (and right), so the `endstream`
    // and `endobj` held in the first stored block are data to it.
    const length = (body: Uint8Array) => ascii(`6 0 obj\n${body.length}\nendobj\n`);
    const bomb = storedFirst(ascii("\nendstream\nendobj\n"), 2_000_000);
    expect(await verify(await withObjects(object(90, "<< /Length 6 0 R /F /Fl >>", bomb), length(bomb)), LIMIT)).toMatchObject({
      ok: false,
      reason: "decompression_bomb",
    });
    // The same under ASCIIHex, in pdf.js's reading: the letters of `endstream` that are no hex digit
    // are skipped, and `e d e a` twice are the stored block's four bytes.
    const hex = latin1(asciiHexEncode(storedFirst(Uint8Array.of(0xed, 0xea, 0xed, 0xea), 2_000_000)));
    const text = ascii(hex.replace("edeaedea", "endstreamendstream"));
    expect(await verify(await withObjects(object(90, "<< /Length 6 0 R /Filter [/AHx /Fl] >>", text), length(text)), LIMIT)).toMatchObject({
      ok: false,
      reason: "decompression_bomb",
    });
    const small = storedFirst(ascii("\nendstream\nendobj\n"), 100);
    expect(await verify(await withObjects(object(90, "<< /Length 6 0 R /F /Fl >>", small), length(small)), LIMIT)).toMatchObject({ ok: true });
  });

  it("meters a bomb whatever its /Length says", async () => {
    const bomb = await zlib(2_000_000);
    for (const dict of ["<< /Length 20 /F /Fl >>", "<< /Length 99999999 /F /Fl >>", "<< /Length 0 /F /Fl >>", "<< /Length -5 /Filter /Fl >>", "<< /F /Fl >>"]) {
      expect(await verify(await withObjects(object(90, dict, bomb)), LIMIT), dict).toMatchObject({ ok: false, reason: "decompression_bomb" });
    }
  });

  it("an image whose data happens to start with a zlib header is no bomb and no refusal", async () => {
    // Not zlib after its first two bytes: inflated junk, charged, but nowhere near the budget.
    for (const filter of ["/DCTDecode", "/JPXDecode", "[/FlateDecode /DCTDecode]"]) {
      const data = concatBytes([Uint8Array.of(0x78, 0x9c), noise(300_000, 7)]);
      const dict = `<< /Type /XObject /Subtype /Image /Width 200 /Height 500 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter ${filter} /Length {length} >>`;
      const body = filter.startsWith("[") ? await deflateZlib(data) : data;
      const result = await verify(await withObjects(object(90, dict, body)));
      expect(result, filter).toMatchObject({ ok: true, outcome: "verified" });
    }
  });

  it("an ordinary document under the budget verifies: each stream is charged once, not by both meters", async () => {
    // Twelve 120 KB content streams under a 2 MB budget: 1.44 MB charged once fits, twice would not.
    const streams = await Promise.all(Array.from({ length: 12 }, async (_, i) => object(90 + i, "<< /Length {length} /Filter /FlateDecode >>", await zlib(120_000))));
    expect(await verify(await withObjects(...streams), { maxDecompressedBytes: 2_000_000 })).toMatchObject({ ok: true, outcome: "verified" });
    // And charged at all: eighteen of them do not fit.
    const more = await Promise.all(Array.from({ length: 18 }, async (_, i) => object(90 + i, "<< /Length {length} /Filter /FlateDecode >>", await zlib(120_000))));
    expect(await verify(await withObjects(...more), { maxDecompressedBytes: 2_000_000 })).toMatchObject({ ok: false, reason: "decompression_bomb" });
  });

  it("stays under the time limit on 20 MB of stream keywords, each with a zlib stream, and refuses at the inflate cap", async () => {
    // A complete, empty zlib stream (a final fixed block of only its end code) behind every keyword:
    // the cap on inflates, not the budget, is what stops it.
    const unit = "stream\nx\x9c\x03\x00\n";
    const bytes = ascii(`%PDF-1.7\n${unit.repeat(Math.floor(20_000_000 / unit.length))}%%EOF\n`);
    const started = performance.now();
    const result = await verify(bytes);
    // Heavy: 95 to 110 ms alone, 575 in a loaded run; with no cap on inflates 290 ms, caught by the
    // result of "caps the inflates".
    expect(performance.now() - started).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
    expect(result).toMatchObject({ ok: false, outcome: "quarantined", reason: "scan_truncated" });
    expect(Math.floor(20_000_000 / unit.length)).toBeGreaterThan(MAX_STREAMS_INSPECTED);
  });

  it.each([
    ["keywords on their own lines", "stream\n"],
    ["keywords on one line", "stream "],
    ["keywords before bytes no layer takes", "stream\n\x01\x01\n"],
    ["keywords before hex text", "stream\n4142>\n"],
    ["keywords under every text layer's name", "/RL/AHx/A85 stream\n!!!!!\n"],
  ])("stays under the time limit on 20 MB of %s with no zlib stream", async (_label, unit) => {
    const bytes = ascii(`%PDF-1.7\n${unit.repeat(Math.floor(20_000_000 / unit.length))}%%EOF\n`);
    const started = performance.now();
    const result = await verify(bytes);
    // Heavy: 80 to 175 ms alone, 765 in a loaded run. Keywords on one line read again for each one:
    // past 45 s (and streamDataStarts' own result check); every other guard removed: at most 450 ms,
    // caught by its own pin.
    expect(performance.now() - started).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
    // Verified, or refused as unbounded work: never a bomb, which there is none of.
    expect(result.reason === null || result.reason === "scan_truncated", String(result.reason)).toBe(true);
  });

  /** `unit` repeated to `size` bytes (whole units). */
  const repeated = (unit: Uint8Array, size: number): Uint8Array => {
    const out = new Uint8Array(Math.floor(size / unit.length) * unit.length);
    for (let at = 0; at < out.length; at += unit.length) out.set(unit, at);
    return out;
  };
  const timed = async (bytes: Uint8Array, limits?: { maxDecompressedBytes: number }) => {
    const started = performance.now();
    const result = await verify(bytes, limits);
    return { result, ms: performance.now() - started };
  };

  it("stays under the time limit on tiny dynamic blocks, a code table each, stored or inflated from a small stream", async () => {
    // Two blocks of only an end code in 15 bytes: each block's three code tables cost far more than
    // its bytes, so the inflate stops once that work passes its limit, not after the whole input.
    const blocks = concatBytes([Uint8Array.of(0x78, 0x01), repeated(tinyDynamicDeflateBlocks(2), 19_000_000)]);
    // ... and 60 MB of them inflated from a 120 KB stream a chain names a second FlateDecode hop for:
    // work counts at every hop.
    const inner = concatBytes([Uint8Array.of(0x78, 0x01), repeated(tinyDynamicDeflateBlocks(2), 60_000_000)]);
    const outer = new Uint8Array(deflateSync(inner));
    for (const [label, dict, body] of [
      ["stored, under an abbreviation", "<< /Length {length} /Filter /Fl >>", blocks],
      ["stored, under /F", "<< /Length {length} /F /Fl >>", blocks],
      ["inflated, FlateDecode twice", "<< /Length {length} /Filter [/FlateDecode /FlateDecode] >>", outer],
      ["inflated, twice under /F", "<< /Length {length} /F [/Fl /Fl] >>", outer],
    ] as const) {
      const { result, ms } = await timed(await withObjects(object(90, dict, body)));
      // Heavy: 105 to 265 ms alone, 605 in a full run; with no work cap 7.5 s (and the bounds pins).
      // Fixed tables rebuilt a block: 950 ms here, past 45 s on pdf-format.test.ts' empty blocks.
      expect(ms, label).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
      // No bomb (they put nothing out), but work no reader-sized document needs: refused, not passed.
      expect(result, label).toMatchObject({ ok: false, outcome: "quarantined", reason: "scan_truncated" });
    }
  }, 20_000);

  it.each([
    ["at a strict FlateDecode start led by a stored block", "<< /Length {length} /Filter /FlateDecode >>"],
    ["with no /Filter", "<< /Length {length} >>"],
  ])("stays under the time limit on 20 MiB of dynamic headers of 1-bit code-length codes, %s", async (label, dict) => {
    // 287 code-length symbols and two tables a block, nothing out. Charged far less than they cost,
    // poppler's inflate ran 650 ms under the work cap, after zlib's own 300 ms at the strict start
    // (where the empty stored block made capture run poppler's too): 1,000 ms, and 700 with no
    // filter. zlib's inflate there is capture's own now, and work: measured on an M-series laptop,
    // about 240 ms each (the work pins are in object-validator.bounds.test.ts).
    const body = concatBytes([
      Uint8Array.of(0x78, 0x01, 0x00, 0x00, 0x00, 0xff, 0xff), // an empty stored block
      repeated(oneBitHeaderDeflateBlocks(8), MAX_UPLOAD_BYTES - 64 * 1024),
      Uint8Array.of(0x03, 0x00, 0x00, 0x00, 0x00, 0x01), // an empty last block, and the Adler-32 of nothing
    ]);
    const pdf = await withObjects(object(90, dict, body));
    expect(pdf.length).toBeLessThanOrEqual(MAX_UPLOAD_BYTES);
    const { result, ms } = await timed(pdf);
    // Heavy: 250 to 280 ms alone, 620 in a full run; with no work cap 790 to 850 ms, caught by the
    // bounds pins.
    expect(ms, label).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
    // Nothing out, but work no reader-sized document needs: refused, not passed.
    expect(result, label).toMatchObject({ ok: false, outcome: "quarantined", reason: "scan_truncated" });
  });

  it("stays under the time limit on one dynamic block of 19 MB of 15-bit codes", async () => {
    // Each code is one lookup in a table of 2^15 entries: about 10 MB out, charged like any stream.
    const block = concatBytes([Uint8Array.of(0x78, 0x01), longCodeDeflateBlock(19_000_000)]);
    const { result, ms } = await timed(await withObjects(object(90, "<< /Length {length} /F /Fl >>", block)));
    // Heavy: 110 ms alone, 295 in a full run. No guard removal tried slowed it past 190 ms.
    expect(ms).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
    expect(result).toMatchObject({ ok: true, outcome: "verified" });
    expect((await timed(await withObjects(object(90, "<< /Length {length} /F /Fl >>", block)), LIMIT)).result).toMatchObject({ reason: "decompression_bomb" });
  });

  it("counts every inflate's work against one cap, so many streams of tiny blocks are refused under the time limit", async () => {
    // Each 40 KB stream alone is well under the cap; together they are not.
    const body = concatBytes([Uint8Array.of(0x78, 0x01), repeated(tinyDynamicDeflateBlocks(2), 40_000)]);
    const streams = Array.from({ length: 120 }, (_, i) => object(90 + i, "<< /Length {length} /F /Fl >>", body));
    const { result, ms } = await timed(await withObjects(...streams));
    // Heavy: 160 ms alone; with no work cap 535 ms, caught by the bounds pins; fixed tables rebuilt a
    // block: 680 ms, past 45 s on pdf-format.test.ts' empty blocks.
    expect(ms).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
    expect(result).toMatchObject({ ok: false, outcome: "quarantined", reason: "scan_truncated" });
  });

  it("reads a file that is nothing but stream keywords once, under the time limit", async () => {
    const { result, ms } = await timed(ascii(`%PDF-1.7\n${"stream\n".repeat(2_850_000)}%%EOF\n`));
    // Heavy: 145 to 165 ms alone, 460 in a full run. No guard removal tried slowed it past 320 ms.
    expect(ms).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
    expect(result).toMatchObject({ ok: true, outcome: "verified" });
  });

  it("verifies a large uncompressed content stream whose text says `stream`, near a resource named like a layer", async () => {
    // Every `stream` in the text is a data start, but no line after one is a zlib header, and `/RL`
    // in the text names no filter: only a dictionary's own `/Filter` does.
    const points = Array.from({ length: 2_000 }, (_, point) => `${(point * 37) % 600}.5 ${(point * 53) % 800}.25 l\n`).join("");
    for (const head of ["", "/RL gs "]) {
      let text = `${head}BT /F1 8 Tf 10 TL 40 780 Td\n`;
      for (let row = 0; row < 40; row += 1) text += `(stream ${row}) Tj T*\n${points.repeat(8)}`;
      const pdf = await syntheticPdfWithContentStream("<< /Length {length} >>", ascii(`${text}S ET\n`));
      expect(pdf.length).toBeGreaterThan(8_000_000);
      const { result, ms } = await timed(pdf);
      expect(result, head).toMatchObject({ ok: true, outcome: "verified" });
      expect(ms, head).toBeLessThan(750);
    }
  });

  it("meters a bomb behind up to eight named filters, and refuses a chain that names more", async () => {
    // Every layer's output is charged; a chain longer than the names read is refused, never passed
    // half-metered (no real writer chains that many).
    const layered = async (size: number, layers: number): Promise<Uint8Array> => {
      let data = await zlib(size);
      for (let k = 0; k < layers; k += 1) data = ascii85Encode(data);
      return data;
    };
    for (const layers of [3, 5, 7]) {
      for (const dict of [`<< /Length {length} /Filter [${"/A85 ".repeat(layers)}/Fl] >>`, `<< /Length {length} /F [${"/A#385 ".repeat(layers)}/F#6c] >>`]) {
        expect(await verify(await withObjects(object(90, dict, await layered(2_000_000, layers))), LIMIT), `${layers} ${dict}`).toMatchObject({
          ok: false,
          reason: "decompression_bomb",
        });
        expect(await verify(await withObjects(object(90, dict, await layered(100, layers))), LIMIT), `${layers} ${dict}`).toMatchObject({ ok: true });
      }
    }
    expect(await verify(await withObjects(object(90, `<< /Length {length} /Filter [${"/A85 ".repeat(8)}/Fl] >>`, await layered(100, 8))), LIMIT)).toMatchObject({
      ok: false,
      outcome: "quarantined",
      reason: "scan_truncated",
    });
  });

  it("meters a RunLength layer a name puts behind a FlateDecode hop", async () => {
    // RunLength has no shape: what the zlib stream inflates to is decoded as RunLength only because
    // the chain names it there. 2-byte runs of 128 copies expand 64 times.
    const expanding = (size: number): Uint8Array => Uint8Array.from({ length: 2 * Math.ceil(size / 128) }, (_, i) => (i % 2 === 0 ? 0x81 : 0x41));
    for (const dict of ["<< /Length {length} /Filter [/FlateDecode /RunLengthDecode] >>", "<< /Length {length} /F [/Fl /RL] >>"]) {
      expect(await verify(await withObjects(object(90, dict, deflateSync(expanding(3_000_000)))), LIMIT), dict).toMatchObject({
        ok: false,
        reason: "decompression_bomb",
      });
      expect(await verify(await withObjects(object(90, dict, deflateSync(expanding(10_000)))), LIMIT), dict).toMatchObject({ ok: true });
    }
  });

  it("meters ASCIIHex with no `>` and ASCII85 with no `~>`, which readers decode to the end of the data", async () => {
    const unmarked = (bytes: Uint8Array, layer: "hex" | "a85"): Uint8Array => {
      const text = latin1(layer === "hex" ? asciiHexEncode(bytes) : ascii85Encode(bytes));
      return ascii(text.slice(0, text.lastIndexOf(layer === "hex" ? ">" : "~>")));
    };
    for (const [chain, build] of [
      ["/AHx /Fl", async (size: number) => unmarked(await zlib(size), "hex")],
      ["/AHx /A85 /Fl", async (size: number) => asciiHexEncode(unmarked(await zlib(size), "a85"))],
      ["/AHx /A85 /Fl", async (size: number) => unmarked(unmarked(await zlib(size), "a85"), "hex")],
      ["/AHx /A85 /AHx /Fl", async (size: number) => asciiHexEncode(unmarked(asciiHexEncode(await zlib(size)), "a85"))],
    ] as const) {
      const dict = `<< /Length {length} /Filter [${chain}] >>`;
      expect(await verify(await withObjects(object(90, dict, await build(2_000_000))), LIMIT), chain).toMatchObject({ ok: false, reason: "decompression_bomb" });
      expect(await verify(await withObjects(object(90, dict, await build(100))), LIMIT), chain).toMatchObject({ ok: true });
    }
  });

  it("meters a chain a reader fetches through references, one level for the value and one for each element", async () => {
    // pdftotext decodes each of these bombs: `/Filter 93 0 R` fetches the array, and each reference in
    // an array fetches a name.
    const hex = asciiHexEncode(await zlib(2_000_000));
    for (const [dict, extra] of [
      ["<< /Length {length} /Filter 93 0 R >>", "93 0 obj\n[/AHx /Fl]\nendobj\n"],
      ["<< /Length {length} /Filter [/AHx 94 0 R] >>", "94 0 obj\n/FlateDecode\nendobj\n"],
      ["<< /Length {length} /F [95 0 R /Fl] >>", "95 0 obj %c\n/AHx\nendobj\n"],
      ["<< /Length {length} /Filter 93 0 R >>", "93 0 obj\n[95 0 R 94 0 R]\nendobj\n94 0 obj /Fl endobj\n95 0 obj /ASCIIHexDecode endobj\n"],
    ] as const) {
      expect(await verify(await withObjects(object(90, dict, hex), ascii(extra)), LIMIT), dict).toMatchObject({ ok: false, reason: "decompression_bomb" });
    }
  });

  it.each([
    // Poppler's lexer reads a bare sign as 0 and ends a number at a sign; pdf.js reads a point, an
    // exponent and a sign before a line break too. Any reference not spelled `N G R` may be any name object.
    ["a bare minus", "[93 - R /Fl]", "93 0 obj /AHx endobj\n"],
    ["an attached minus", "[93- R /Fl]", "93 0 obj /AHx endobj\n"],
    ["an attached generation", "[93+0 R /Fl]", "93 0 obj /AHx endobj\n"],
    ["a signed number", "[+93 0 R /Fl]", "93 0 obj /AHx endobj\n"],
    ["a point (pdf.js)", "[93. 0 R /Fl]", "93 0 obj /AHx endobj\n"],
    ["a sign after a text layer", "[/AHx 94 - R]", "94 0 obj /Fl endobj\n"],
    // An xref entry may point inside a longer header: `98 0 obj` read from its `8` is object 8.
    ["an xref offset inside a longer header", "[8 0 R /Fl]", "98 0 obj /AHx endobj\n"],
    // `#` and one hex digit: poppler takes the next byte into the name (`/Crypt`, which passes bytes
    // through), a delimiter too, and reads the array on.
    ["a name that takes in ]", "[/AHx /Cry#7]t /Fl]", ""],
    ["a name that takes in %", "[/AHx /Cry#7%t /Fl]", ""],
    ["a name that takes in )", "[/AHx /Cry#7)t /Fl]", ""],
    ["a name that takes in [", "[/AHx /Cry#7[t /Fl]", ""],
    ["an escaped first letter", "[/#41Hx /Fl]", ""],
    ["an escaped FlateDecode", "[/AHx /#46l]", ""],
  ])("meters a chain spelled with %s, which pdftotext decodes", async (_label, filter, extra) => {
    const hex = asciiHexEncode(await zlib(2_000_000));
    expect(await verify(await withObjects(object(90, `<< /Length {length} /Filter ${filter} >>`, hex), ascii(extra)), LIMIT)).toMatchObject({
      ok: false,
      reason: "decompression_bomb",
    });
    expect(await verify(await withObjects(object(90, `<< /Length {length} /Filter ${filter} >>`, asciiHexEncode(await zlib(100))), ascii(extra)), LIMIT)).toMatchObject({
      ok: true,
    });
  });

  it.each([
    ["62 spaces", "[/AHx /AHx /Fl]", 62],
    ["300 spaces", "[/AHx /AHx /Fl]", 300],
    ["63 spaces, an ASCII85 group cut", "[/AHx /A85 /Fl]", 63],
  ])("meters a chain whose inner text layer opens with %s, growing the prefix it decodes", async (_label, filter, spaces) => {
    // The first prefix of the outer layer decodes to spaces and a part of the zlib header's digits:
    // too short, or cut mid pair or group, to tell, so the prefix grows until it does.
    const bomb = await deflateZlib(new Uint8Array(4_000_000));
    const inner = latin1(filter.includes("A85") ? ascii85Encode(bomb) : asciiHexEncode(bomb));
    const stored = asciiHexEncode(ascii(`${" ".repeat(spaces)}${inner}`));
    expect(await verify(await withObjects(object(90, `<< /Length {length} /Filter ${filter} >>`, stored)), { maxDecompressedBytes: 1_000_000 })).toMatchObject({
      ok: false,
      reason: "decompression_bomb",
    });
  });

  it("refuses a chain whose zlib header lies past the work cap, never passes it", async () => {
    // Three ASCIIHex layers over 3.5 million spaces: each prefix grows four times and is decoded
    // again, through every layer, until the work cap; the file is refused, not passed unread.
    const bomb = await deflateZlib(new Uint8Array(4_000_000));
    let text = latin1(ascii(`${" ".repeat(3_500_000)}${latin1(asciiHexEncode(bomb))}`));
    for (let k = 0; k < 2; k += 1) text = latin1(asciiHexEncode(ascii(text)));
    const { result, ms } = await timed(await withObjects(object(90, "<< /Length {length} /Filter [/AHx /AHx /AHx /Fl] >>", ascii(text))), { maxDecompressedBytes: 1_000_000 });
    expect(ms).toBeLessThan(750);
    expect(result).toMatchObject({ ok: false, outcome: "quarantined", reason: "scan_truncated" });
  }, 20_000);

  it("caps the tries of candidate chains at data starts, so they are refused under the time limit", async () => {
    // Sixteen chains at 4,200 data starts are 67,200 tries, past 16 times MAX_STREAMS_INSPECTED; each
    // decodes a byte or a few and finds no zlib header. At 4,000 data starts they are all tried: a
    // RunLength layer that runs on to the end of the file under an ASCIIHex layer that ended at its
    // `>` is decoded no further.
    const layers = ["/AHx", "/A85", "/RL", "/Fl"];
    const arrays = Array.from({ length: 16 }, (_, i) => `[${layers[i % 4]} ${layers[i >> 2]} /Fl]`).join(" ");
    const starts = (count: number) => ascii(`90 0 obj\n<< /K ${arrays} >>\nendobj\n${"stream\n~>\n".repeat(count)}`);
    const { result, ms } = await timed(await withObjects(starts(4_200)));
    expect(ms).toBeLessThan(750);
    expect(result).toMatchObject({ ok: false, outcome: "quarantined", reason: "scan_truncated" });
    expect((await timed(await withObjects(starts(4_000)))).result).toMatchObject({ ok: true });
  });

  it("verifies a document under the budget whatever chain after a FlateDecode an array names: a text layer is charged its growth only", async () => {
    // Three content streams inflate to 2.4 MB of the 3 MB; each output is decoded again as ASCII85,
    // since `[/FlateDecode /ASCII85Decode]` is in the file. That shrinks it: charged in full, as it was,
    // the document came to 1.8 times its volume. `[/Fl /AHx]` is not decoded at all (a last ASCIIHex
    // layer never grows): decoded too, it took the work past its cap.
    const streams = [0, 1, 2].map((i) => object(91 + i, "<< /Length {length} /Filter /FlateDecode >>", deflateSync(content(800_000 - i))));
    const small = object(94, "<< /Length {length} /Filter [/FlateDecode /ASCII85Decode] >>", deflateSync(ascii85Encode(ascii("hello world ".repeat(100)))));
    const bytes = await withObjects(...streams, small, ascii("95 0 obj\n<< /T ([/Fl /AHx]) >>\nendobj\n"));
    expect(await verify(bytes, { maxDecompressedBytes: 3_000_000 })).toMatchObject({ ok: true, outcome: "verified" });
  });

  it("does not meter a text layer over a bomb that no name says is there (the documented residual)", async () => {
    // `StreamMeter`'s residual: the stored bytes are ASCIIHex, not a zlib header, and no array in the
    // file names a text layer before a FlateDecode. The extractor routes such a stream (it never
    // decodes it); only a third-party reader on the box could, and its parsers are isolated (plan §7).
    // Pinned so that a change here is a decision, not an accident.
    const hex = asciiHexEncode(await zlib(2_000_000));
    expect(await verify(await withObjects(object(90, "<< /Length {length} >>", hex)), LIMIT)).toMatchObject({ ok: true, outcome: "verified" });
  });

  it.each([
    ["a comment", "%stream"],
    ["a string", "(stream)"],
    ["a keyword", "stream"],
  ])("meters a chain whose key and data sit in different objects, %s between them", async (_label, between) => {
    // A dictionary left open before an `endobj`, and an unfiltered-looking object after it: a reader
    // may pair the key with the later data (pdftotext decodes each bomb), however the objects scan.
    for (const [filter, encode] of [
      ["/Filter /FlateDecode", async (size: number) => zlib(size)],
      ["/Filter [/AHx /Fl]", async (size: number) => asciiHexEncode(await zlib(size))],
      ["/Filter [/A85 /Fl]", async (size: number) => ascii85Encode(await zlib(size))],
    ] as const) {
      const data = await encode(2_000_000);
      const text = concatBytes([ascii(`90 0 obj\n<< ${filter} /Length ${data.length}\nendobj\n${between}\n91 0 obj\n<< /Type /XObject >>\nstream\n`), data, ascii("\nendstream\nendobj\n")]);
      expect(await verify(await withObjects(text), LIMIT), filter).toMatchObject({ ok: false, reason: "decompression_bomb" });
    }
  });

  it("refuses more candidate chains than it tries", async () => {
    // Seventeen distinct chains of a FlateDecode and more, spelled as arrays anywhere.
    const layers = ["/AHx", "/A85", "/RL", "/Fl"];
    const arrays = Array.from({ length: 17 }, (_, i) => `[${layers[i % 4]} ${layers[Math.floor(i / 4) % 4]} ${i >= 16 ? "/RL /RL " : ""}/Fl]`).join(" ");
    const bytes = await withObjects(ascii(`90 0 obj\n<< /K ${arrays} >>\nendobj\n`));
    expect(await verify(bytes)).toMatchObject({ ok: false, outcome: "quarantined", reason: "scan_truncated" });
    expect(await verify(await withObjects(ascii(`90 0 obj\n<< /K ${arrays.slice(0, arrays.lastIndexOf("["))} >>\nendobj\n`)))).toMatchObject({ ok: true });
  });

  it("charges what a zlib stream put out before it went bad, across streams", async () => {
    // Each inflates 80 KB, then meets a block type no reader decodes: 240 KB together, past 200 KB.
    const failing = concatBytes([Uint8Array.of(0x78, 0x01), new Uint8Array(deflateRawSync(content(80_000), { finishFlush: 2 })), Uint8Array.of(0x07)]);
    const streams = (count: number) => Array.from({ length: count }, (_, i) => object(90 + i, "<< /Length {length} /F /Fl >>", failing));
    expect(await verify(await withObjects(...streams(3)), LIMIT)).toMatchObject({ ok: false, reason: "decompression_bomb" });
    expect(await verify(await withObjects(...streams(2)), LIMIT)).toMatchObject({ ok: true });
  });

  it("caps the inflates, so thousands of tiny candidate chains are refused under the time limit", async () => {
    // Each data start is one ASCIIHex decode and one inflate of an empty zlib stream: 4,200 of them
    // (two in each object) pass `MAX_STREAMS_INSPECTED`; 4,000 do not.
    const tiny = ascii("78 9c 03 00 00 00 00 01>");
    const objects = (count: number) =>
      Array.from({ length: count }, (_, i) => object(100 + i, "<< /Length {length} /Filter [/AHx /Fl] >>", concatBytes([tiny, ascii("\nstream\n"), tiny])));
    const { result, ms } = await timed(await withObjects(...objects(2_100)));
    expect(ms).toBeLessThan(750);
    expect(result).toMatchObject({ ok: false, outcome: "quarantined", reason: "scan_truncated" });
    expect((await timed(await withObjects(...objects(2_000)))).result).toMatchObject({ ok: true });
  });

  it("verifies thousands of FlateDecode streams with FlateDecode-first arrays in a string: a chain's walk is not an inflate", async () => {
    // Each array is tried from every strict stream's output: 2 x 2,101 walks, more than
    // `MAX_STREAMS_INSPECTED`, each a few bytes of work. They used to count against it.
    const stream = deflateSync(content(40));
    const streams = Array.from({ length: 2_100 }, (_, i) => object(100 + i, "<< /Length {length} /Filter /FlateDecode >>", stream));
    const arrays = ascii("95 0 obj\n<< /T ([/FlateDecode /ASCII85Decode] [/FlateDecode /RunLengthDecode]) >>\nendobj\n");
    const { result, ms } = await timed(await withObjects(...streams, arrays));
    expect(ms).toBeLessThan(750);
    expect(result).toMatchObject({ ok: true, outcome: "verified" });
  });

  it("refuses 20 MiB of runs under text layers within the time limit, each decode bounded by the work left before it runs", async () => {
    // Each RunLength pair is 128 bytes out: the prefix a layer decodes grows four times a round, and a
    // round decoded and held up to three times the work cap (900 ms, 1.3 GB) before it was charged.
    for (const [chain, pair] of [
      ["[/RL /RL /AHx /Fl]", [0x81, 0x81]],
      ["[/RL /AHx /Fl]", [0x81, 0x20]],
    ] as const) {
      const head = ascii(`%PDF-1.7\n1 0 obj\n<< /Filter ${chain} >>\nstream\n`);
      const tail = ascii("\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n");
      const body = repeated(Uint8Array.from(pair), MAX_UPLOAD_BYTES - head.length - tail.length);
      const { result, ms } = await timed(concatBytes([head, body, tail]));
      // Heavy: 90 to 115 ms alone; a layer's buffer grown 64 KiB at a time: 560 to 930 ms, caught by
      // decodeTextLayer's call counts; a prefix past the work left by "decodes no prefix the work left
      // cannot pay for" (bounds).
      expect(ms, chain).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
      expect(result.ok || result.reason === "scan_truncated", `${chain}: ${result.reason}`).toBe(true);
    }
  });

  it.each([
    ["/Filter /FlateDecode and its /Length", (z: Uint8Array) => object(90, "<< /Filter /FlateDecode /Length {length} >>", z)],
    ["/Filter [/FlateDecode]", (z: Uint8Array) => object(90, "<< /Length {length} /Filter [/FlateDecode] >>", z)],
    ["no /Length", (z: Uint8Array) => concatBytes([ascii("90 0 obj\n<< /Filter /FlateDecode >>\nstream\n"), z, ascii("\nendstream\nendobj\n")])],
  ])("meters what poppler inflates where it reads a valid stream's stored block late, at the default budget: %s", async (_label, wrap) => {
    // zlib inflates 65,537 bytes, and that was all the strict metering charged; pdftotext inflates
    // 67.2 MB from the same 66 KB, past the 64 MiB budget. The same shape inflating 258 KB passes.
    const misread = misreadStoredZlib(deflateRuns("BT /F1 24 Tf 72 700 Td (x) Tj ET\n", 260_500));
    expect(inflateSync(misread)).toHaveLength(65_537);
    expect(await verify(await withObjects(wrap(misread)))).toMatchObject({ ok: false, outcome: "quarantined", reason: "decompression_bomb" });
    expect(await verify(await withObjects(wrap(misreadStoredZlib(deflateRuns("BT ET\n", 1_000)))))).toMatchObject({ ok: true, outcome: "verified" });
  });

  it("charges what poppler inflates where it reads a stored block late, not only what zlib does, toward the file's budget", async () => {
    // Each stream alone is within the budget, either way; poppler's two outputs together are not.
    const misread = misreadStoredZlib(deflateRuns("BT ET\n", 450));
    const plain = await zlib(100_000);
    const both = await withObjects(object(90, "<< /Length {length} /Filter /FlateDecode >>", misread), object(91, "<< /Length {length} /Filter /FlateDecode >>", plain));
    expect(await verify(both, LIMIT)).toMatchObject({ ok: false, outcome: "quarantined", reason: "decompression_bomb" });
    expect(await verify(await withObjects(object(90, "<< /Length {length} /Filter /FlateDecode >>", misread)), LIMIT)).toMatchObject({ ok: true });
    expect(await verify(await withObjects(object(91, "<< /Length {length} /Filter /FlateDecode >>", plain)), LIMIT)).toMatchObject({ ok: true });
  });

  it("meters a chain after a FlateDecode from what poppler inflates where it reads a stored block late", async () => {
    // poppler's inflate is ASCIIHex of a zlib bomb, which `[/Fl /AHx /Fl]` in a string decodes; zlib's
    // is spaces and the hidden blocks' bytes, which it does not.
    const hidden = async (size: number) => misreadStoredZlib(new Uint8Array(deflateRawSync(asciiHexEncode(await zlib(size)))));
    const chain = ascii("95 0 obj\n<< /T ([/Fl /AHx /Fl]) >>\nendobj\n");
    expect(await verify(await withObjects(object(90, "<< /Length {length} /Filter /FlateDecode >>", await hidden(2_000_000)), chain), LIMIT)).toMatchObject({
      ok: false,
      outcome: "quarantined",
      reason: "decompression_bomb",
    });
    expect(await verify(await withObjects(object(90, "<< /Length {length} /Filter /FlateDecode >>", await hidden(100)), chain), LIMIT)).toMatchObject({ ok: true });
  });

  it("meters a chain after a FlateDecode from zlib's inflate too, where poppler's differs from it", async () => {
    // zlib's inflate is spaces, then ASCIIHex of a zlib bomb, which `[/Fl /AHx /Fl]` in a string
    // decodes; poppler reads the stored block late, takes the hex text for deflate blocks and stops,
    // so its output does not. A reader that inflates with zlib reads the first.
    const hidden = async (size: number) => misreadStoredZlib(asciiHexEncode(await zlib(size)));
    const chain = ascii("95 0 obj\n<< /T ([/Fl /AHx /Fl]) >>\nendobj\n");
    expect(await verify(await withObjects(object(90, "<< /Length {length} /Filter /FlateDecode >>", await hidden(2_000_000)), chain), LIMIT)).toMatchObject({
      ok: false,
      outcome: "quarantined",
      reason: "decompression_bomb",
    });
    expect(await verify(await withObjects(object(90, "<< /Length {length} /Filter /FlateDecode >>", await hidden(100)), chain), LIMIT)).toMatchObject({ ok: true });
  });

  it.each([
    ["1-bit literals after eight decoy stored-block headers and a stored block", "literals", "decoys"],
    ["1-bit 3-byte matches after eight decoy stored-block headers and a stored block", "matches", "decoys"],
    ["1-bit 3-byte matches after random literals and a sync flush", "matches", "random"],
  ] as const)("stays under the time limit where poppler's inflate runs at a strict start too, on %s, alone and before 20 MiB of text-layer work", async (_label, kind, lead) => {
    // zlib inflates the stream to just under the 64 MiB budget, and the stored block in its reading
    // made capture run poppler's inflate as well, on the bytes slowest to put out. Its output, the
    // stored-block search and a compare of the two outputs were no work, and both were held: 780 to
    // 1,070 ms, and twice the budget, on top of the work cap's filler. Capture's own zlib inflate now
    // says where poppler's could part from it, and is work itself.
    const z = oneBitCodeZlib(kind, MAX_DECOMPRESSED_BYTES - 100_000, lead);
    const strict = ascii(`%PDF-1.7\n1 0 obj\n<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n`);
    const tail = ascii("trailer\n<< /Root 1 0 R >>\n%%EOF\n");
    const alone = await timed(concatBytes([strict, z, ascii("\nendstream\nendobj\n"), tail]));
    // Heavy: 230 to 450 ms alone, 600 in a loaded run; zlib's inflate here charged nothing fails the
    // filled result below and "counts zlib's inflate at a strict start as work" (bounds).
    expect(alone.ms).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
    expect(alone.result).toMatchObject({ ok: true, outcome: "verified" });
    const head = concatBytes([strict, z, ascii("\nendstream\nendobj\n2 0 obj\n<< /Filter [/AHx /AHx /AHx /Fl] >>\nstream\n")]);
    const end = ascii("\nendstream\nendobj\n");
    const filled = await timed(concatBytes([head, repeated(ascii("20"), MAX_UPLOAD_BYTES - head.length - end.length - tail.length), end, tail]));
    expect(filled.ms).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
    // What poppler's inflate puts out is work: with it, the filler's text layers pass the work cap.
    expect(filled.result).toMatchObject({ ok: false, reason: "scan_truncated" });
  });

  it("stays under the time limit on many candidate-chain tries that read nothing, beside a stream zlib inflates slowly", async () => {
    // 16 arrays of eight filters and 4,095 data starts whose `\0~>` both readers take: about 14
    // calls a try that read next to nothing, each 600 ns and no work, after 9 MB of zlib's slowest
    // blocks at a strict start, which were not work either: 880 ms.
    const L = ["/A85", "/RL", "/AHx"];
    const chains = Array.from({ length: 16 }, (_, c) => `[/A85 ${Array.from({ length: 6 }, (_, k) => L[Math.floor(c / 3 ** k) % 3]).join(" ")} /Fl]`);
    const slow = concatBytes([Uint8Array.of(0x78, 0x01), byteCodeHeaderDeflateBlocks(8 * 52_000), Uint8Array.of(0x03, 0x00, 0x00, 0x00, 0x00, 0x01)]);
    for (const [label, z] of [
      ["alone", new Uint8Array(0)],
      ["beside 9 MB of slow zlib", slow],
    ] as const) {
      const bytes = concatBytes([
        ascii(`%PDF-1.7\n2 0 obj\n<< /X ${chains.join(" ")} >>\nendobj\n`),
        z.length ? concatBytes([ascii(`3 0 obj\n<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n`), z, ascii("\nendstream\nendobj\n")]) : z,
        ascii("stream\n\x00~>\n".repeat(4_095)),
        ascii("trailer\n<< /Root 1 0 R >>\n%%EOF\n"),
      ]);
      const { result, ms } = await timed(bytes);
      // Heavy: 160 to 255 ms alone; with no work cap 1.3 s, and a try charged nothing, both caught by
      // the bounds pins.
      expect(ms, label).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
      expect(result.reason === null || result.reason === "scan_truncated", `${label}: ${String(result.reason)}`).toBe(true);
    }
  });

  it.each([
    ["two strict streams: 11 MB zlib inflates slowly, then 1-bit literals to 60 MB", 11_000_000, 60_000_000],
    ["one strict stream: a stored block, 1-bit literals to 60 MB, then slow blocks to 16 MB", 0, 60_000_000],
  ])("stays under the time limit where zlib's own inflate at a strict start is slow: %s", async (label, slowBytes, literals) => {
    // zlib's inflate at a strict start ran outside the work cap: 640 ms of these, and 850 to 900 with
    // poppler's beside it. It is capture's own now, metered as poppler's is.
    const slowBlocks = (size: number) => byteCodeHeaderDeflateBlocks(8 * Math.floor(size / 175));
    const lits = oneBitCodeZlib("literals", literals, "decoys");
    const streams = slowBytes
      ? [concatBytes([Uint8Array.of(0x78, 0x01), slowBlocks(slowBytes), Uint8Array.of(0x03, 0x00, 0x00, 0x00, 0x00, 0x01)]), lits]
      : [
          // The literal stream's blocks, not final, then the slow ones and an empty last block.
          concatBytes([
            Uint8Array.of(0x78, 0x01, 0x00, 0x00, 0x00, 0xff, 0xff),
            new Uint8Array(deflateRawSync(inflateSync(lits), { level: 1, finishFlush: 2 })),
            slowBlocks(16_000_000),
            Uint8Array.of(0x03, 0x00),
            lits.subarray(lits.length - 4),
          ]),
        ];
    const parts: Uint8Array[] = [ascii("%PDF-1.7\n")];
    streams.forEach((z, k) => parts.push(ascii(`${k + 1} 0 obj\n<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n`), z, ascii("\nendstream\nendobj\n")));
    parts.push(ascii("trailer\n<< /Root 1 0 R >>\n%%EOF\n"));
    const bytes = concatBytes(parts);
    expect(bytes.length, label).toBeLessThanOrEqual(MAX_UPLOAD_BYTES);
    const { result, ms } = await timed(bytes);
    // Heavy: 250 to 310 ms alone; with no work cap 1.4 to 1.8 s, and zlib's inflate here charged
    // nothing, both caught by the bounds pins.
    expect(ms, label).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
    expect(result.reason === null || result.reason === "scan_truncated", `${label}: ${String(result.reason)}`).toBe(true);
  });

  it.each([
    ["[/", "[/"],
    ["[0", "[0"],
    ["obj /Foo", "\nobj /Foo"],
    ["ooo", "o"],
  ])("stays under the time limit on 20 MiB of %s, which the candidate scan reads", async (_label, unit) => {
    // Each array walked and name object read cost 40 to 80 ns and was no work: 20 MiB of `[/` took
    // 550 to 600 ms before any inflate, and past 1.2 s beside a slow stream.
    const head = ascii("%PDF-1.7\n");
    const tail = ascii("\n%%EOF\n");
    const { result, ms } = await timed(concatBytes([head, repeated(ascii(unit), MAX_UPLOAD_BYTES - head.length - tail.length), tail]));
    // Heavy: 120 to 355 ms alone, 480 in a loaded run; walks charged nothing: 610 to 700 ms, caught by
    // "charges the candidate scan against the cap" (bounds).
    expect(ms).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
    expect(result.reason === null || result.reason === "scan_truncated", String(result.reason)).toBe(true);
  });

  it.each([
    ["#333333", 0x33],
    ["#444444", 0x44],
    ["#666666", 0x66],
  ])("verifies a solid %s image, whose pixels are hex digits: inflated data is not decoded for its look", async (_label, pixel) => {
    // A solid #333333 image inflates to `333333...`, which is ASCIIHex text by its look alone. Only a
    // name makes a layer, so the image is charged once, as what it inflates to.
    const pixels = new Uint8Array(600 * 400 * 3).fill(pixel);
    for (const filter of ["/Filter /FlateDecode", "/F /Fl", "/Filter [/FlateDecode]"]) {
      const dict = `<< /Type /XObject /Subtype /Image /Width 600 /Height 400 /ColorSpace /DeviceRGB /BitsPerComponent 8 ${filter} /Length {length} >>`;
      expect(await verify(await withObjects(object(90, dict, await deflateZlib(pixels))), { maxDecompressedBytes: 2_000_000 }), filter).toMatchObject({
        ok: true,
        outcome: "verified",
      });
    }
  });

  it("refuses a large uncompressed solid image whose first two bytes happen to form a zlib header (the known false positive)", async () => {
    // #18950A: 0x18 0x95 is CM 8 with a valid checksum, and the pixels after it inflate past 64 MB.
    // Every reading of the image's own dictionary stores them, but a reader that pairs this data with
    // another object's filter would inflate it, and capture decides on the bytes alone (`StreamMeter`).
    // Pinned so that a change here is a decision, not an accident.
    const pixels = new Uint8Array(800 * 600 * 3);
    for (let i = 0; i < pixels.length; i += 3) pixels.set([0x18, 0x95, 0x0a], i);
    const dict = "<< /Type /XObject /Subtype /Image /Width 800 /Height 600 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length {length} >>";
    expect(await verify(await withObjects(object(90, dict, pixels)))).toMatchObject({ ok: false, reason: "decompression_bomb" });
    // The same pixels Flate-compressed, with a `[/Fl /Fl]` anywhere: a reader that applies that chain
    // inflates them again, so they are.
    const flate = dict.replace("/Length", "/Filter /FlateDecode /Length");
    expect(await verify(await withObjects(object(90, flate, deflateSync(pixels))))).toMatchObject({ ok: true });
    expect(await verify(await withObjects(object(90, flate, deflateSync(pixels)), ascii("91 0 obj\n<< /T ([/Fl /Fl]) >>\nendobj\n")))).toMatchObject({
      ok: false,
      reason: "decompression_bomb",
    });
  });

  it.each([
    ["ASCII85 over 19 MB of spaces", "[/A85 /Fl]", "Ga", 0x20],
    ["ASCII85 over 19 MB of NULs", "[/A85 /Fl]", "Ga", 0x00],
    ["ASCIIHex over 19 MB of spaces", "[/AHx /Fl]", "78", 0x20],
    ["RunLength over 19 MB of one-byte runs", "[/RL /Fl]", "\x01", -1],
  ])("stays under the time limit on 200 short candidate chains, each decoded on through %s", async (_label, chain, data, fill) => {
    // No end-of-data marker anywhere: every chain decodes to the end of the file, and the work cap
    // (the input each decode reads) or the budget (the spaces RunLength puts out) is what stops them.
    const head = concatBytes(Array.from({ length: 200 }, (_, i) => object(100 + i, `<< /Filter ${chain} /Length {length} >>`, ascii(data))));
    const filler = fill < 0 ? repeated(Uint8Array.of(0x00, 0x20), 19_000_000) : new Uint8Array(19_000_000).fill(fill);
    const { result, ms } = await timed(concatBytes([ascii("%PDF-1.7\n"), head, filler, ascii("\n%%EOF\n")]));
    expect(ms).toBeLessThan(750);
    expect([null, "scan_truncated", "decompression_bomb"]).toContain(result.reason);
  });

  it.each([
    // The candidate scan's walks of 9.6 million names were 134.6 million units of the cap's 140.5
    // already; the dictionaries' parse (to each object's end: they never close) is the rest.
    ["names in unclosed arrays", (k: number) => `${k} 0 obj\n<< /A [${"/x".repeat(2400)}\nstream\nx\nendstream\nendobj\n`, "scan_truncated"],
    ["/F keys in unclosed dictionaries", (k: number) => `${k} 0 obj\n<< ${"/F/x".repeat(1200)}\nstream\nx\nendstream\nendobj\n`, null],
    ["/Filter keys in closed dictionaries", (k: number) => `${k} 0 obj\n<<${"/Filter/Fl".repeat(480)}>>\nstream\nx\nendstream\nendobj\n`, null],
  ])("stays under the time limit on 4,000 objects of dense %s", async (_label, make, reason) => {
    const bytes = ascii(`%PDF-1.7\n${Array.from({ length: 4_000 }, (_, k) => make(k + 2)).join("")}trailer\n<< /Root 1 0 R >>\n%%EOF\n`);
    expect(bytes.length).toBeGreaterThan(18_000_000);
    const { result, ms } = await timed(bytes);
    // Heavy: 230 to 375 ms alone, 440 in a loaded run; with no bound on elements read past the file:
    // 380 to 610 ms, caught by "refuses more than it reads" (pdf-format.test.ts).
    expect(ms).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
    expect(result.reason).toBe(reason);
  });

  it.each([
    // The first `stream` bytes in a string, a reader's keyword past a 20 MB /Filter array (base reads
    // the short dictionary before the string): head parsed it whole, 16 to 23 ns a byte charged
    // nothing, then the walks spent the cap: 1,046 to 1,072 ms (base 93 to 99).
    ["a 20 MB /Filter array of `{ ////...` after a (stream) string", "<< /X (stream) /Filter [ { ", "/", " ] >>\nstream\nabc\nendstream"],
    ["a 20 MB /Filter array of `{`", "<< /X (stream) /Filter [ ", "{", " ] >>\nstream\nabc\nendstream"],
    // An object with no stream: both readings were parsed in full and found none (837 to 846 ms).
    ["a stream-less 20 MB dictionary of /F/a keys", "<< ", "/F/a", " >>"],
    ["a stream-less 20 MB array of /", "<< /A [ ", "/", " ] >>"],
  ])("stays under the time limit on %s, under seven [/A85 /Fl ...] chains walking the file", async (_label, open, unit, close) => {
    // Seven chains walk the file from a data start at its top (`Ganj9` is ASCII85 for a zlib stream's
    // first four bytes, with no end-of-data marker): they spend the cap, and the dictionary's parse
    // is charged before it runs, under the same cap. About 300 to 475 ms here alone, best of two, and
    // 605 in a loaded run (base: 90 to 130): the heavy limit. The parse charged nothing (about 1,060
    // ms) is caught by "charges a stream dictionary's reader parse" (bounds); a layer's buffer grown
    // 64 KiB at a time (1.6 s) by decodeTextLayer's call counts; the dictionary's text read a byte at
    // a time (970 ms) by the 19 MB heap pin (pdf-format.test.ts); with no work cap (870 ms), by the
    // bounds pins.
    const tails = ["", "/A85", "/RL", "/Fl", "/A85 /A85", "/RL /RL", "/A85 /RL"];
    const top = ascii(`%PDF-1.4\n%${tails.map((tail) => `[/A85 /Fl ${tail}]`).join(" ")}\nstream\nGanj9\n1 0 obj\n${open}`);
    const end = ascii(`${close}\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`);
    const pattern = ascii(unit);
    const body = new Uint8Array(19_999_000 - top.length - end.length);
    for (let k = 0; k < body.length; k += 1) body[k] = pattern[k % pattern.length] as number;
    const bytes = concatBytes([top, body, end]);
    const times: number[] = [];
    for (let run = 0; run < 2; run += 1) {
      const { result, ms } = await timed(bytes);
      expect([null, "scan_truncated"]).toContain(result.reason);
      times.push(ms);
    }
    expect(Math.min(...times)).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
  }, 20_000);

  it("starts a RunLength chain at the line after its keyword, past bytes on the keyword's own line", async () => {
    // `stream  \n`: a reader's lexer skips to the next line; a run length read from the spaces
    // would decode another stream.
    const rl = (bytes: Uint8Array): Uint8Array => {
      const out: number[] = [];
      for (let i = 0; i < bytes.length; i += 128) out.push(Math.min(128, bytes.length - i) - 1, ...bytes.subarray(i, i + 128));
      out.push(128);
      return Uint8Array.from(out);
    };
    const bomb = rl(await zlib(2_000_000));
    const text = concatBytes([ascii("90 0 obj\n<< /Filter [/RL /Fl] /Length "), ascii(String(bomb.length)), ascii(" >>\nstream  \n"), bomb, ascii("\nendstream\nendobj\n")]);
    expect(await verify(await withObjects(text), LIMIT)).toMatchObject({ ok: false, reason: "decompression_bomb" });
  });

  it.each([
    ["/F and a comment", "/F%"],
    ["an escaped /F and a comment", "/#46%"],
    ["/F, an array and a comment", "/F [/AHx %"],
    ["/Filter and a comment", "/Filter%"],
    ["arrays of references in comments", "[8 0 R %[9 0 R\n"],
  ])("stays under the time limit on 20 MB of %s, one line", async (_label, unit) => {
    // Each key or bracket is followed by a comment that runs to the end of the file: crossed once.
    const { result, ms } = await timed(ascii(`%PDF-1.7\n${unit.repeat(Math.floor(20_000_000 / unit.length))}\n%%EOF\n`));
    // Heavy: 50 to 275 ms alone, 415 in a loaded run; with no bound on elements read past the file: up
    // to 470 ms, caught by "refuses more than it reads"; with no crossed-comment memo: by the result.
    expect(ms).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
    expect(result).toMatchObject({ ok: true, outcome: "verified" });
  });

  it("stays under the time limit on 20 MB of name objects and arrays that reference them", async () => {
    for (const unit of ["1 0 obj /AHx endobj ", "[1 0 R 2 0 R /Fl] ", "[/AHx /Fl]\nstream\n78\n"]) {
      const { result, ms } = await timed(ascii(`%PDF-1.7\n${unit.repeat(Math.floor(20_000_000 / unit.length))}%%EOF\n`));
      // Heavy: 35 to 280 ms alone, 450 in a loaded run; with no cap on tries 525 ms, caught by the
      // result of "caps the tries of candidate chains".
      expect(ms, unit).toBeLessThan(HEAVY_TIMING_LIMIT_MS);
      expect([null, "scan_truncated"], unit).toContain(result.reason);
    }
  });

  it("stays under the time limit on 4,000 small streams the backstop inflates", async () => {
    const body = await zlib(200);
    const objects = Array.from({ length: 4_000 }, (_, i) => object(100 + i, "<< /Length {length} /F /Fl >>", body));
    const bytes = await withObjects(...objects);
    const started = performance.now();
    const result = await verify(bytes);
    expect(performance.now() - started).toBeLessThan(750);
    expect(result).toMatchObject({ ok: true, outcome: "verified" });
  });
});

// What capture does with a stream the object scan has to delimit on its own (pdf-format.ts
// `scanObjects`): no endstream, no endobj, or a header in front of it. The invariant is the
// validator's: everything the extractor can inflate was metered here first, and the two read streams
// the same way (`readStream`, cut at each object's span).
describe("verifyCapturedObject on a stream the scan has to delimit: no endstream, no endobj, or a header in front of it", () => {
  const LIMIT = 200_000;
  const fromLatin1 = (text: string): Uint8Array => Uint8Array.from(text, (ch) => ch.charCodeAt(0));
  const latin1 = (bytes: Uint8Array): string => Array.from(bytes, (b) => String.fromCharCode(b)).join("");
  const pdf = (...objects: string[]): Uint8Array =>
    fromLatin1(
      [
        "%PDF-1.4\n",
        "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        "3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n",
        ...objects,
        "trailer\n<< /Root 1 0 R /Size 10 >>\n%%EOF\n",
      ].join(""),
    );
  const verify = async (bytes: Uint8Array) =>
    verifyCapturedObject({ read: { status: "ok", bytes }, maxBytes: MAX_UPLOAD_BYTES, expectedSha256: await sha256Hex(bytes), limits: { maxDecompressedBytes: LIMIT } });
  // Ten times the budget once inflated; 2 KB stored.
  let bomb = "";
  let small = "";
  beforeAll(async () => {
    bomb = latin1(await deflateZlib(new Uint8Array(10 * LIMIT)));
    small = latin1(await deflateZlib(ascii("BT (Small.) Tj ET")));
  });

  it.each([
    ["no /Length", "<< /Filter /FlateDecode >>", ""],
    ["an indirect /Length", "<< /Length 9 0 R /Filter /FlateDecode >>", "9 0 obj\n2000\nendobj\n"],
  ])("a FlateDecode bomb with %s and no endstream anywhere after it is quarantined by the zlib-start meter, and the extractor never inflates it", async (_label, dict, extra) => {
    // The scan ends the object at its first endobj; readStream finds no endstream inside it and
    // returns no stream, here and in the extractor alike. The strict chain has nothing to meter, but
    // the StreamMeter inflates every data start that opens with a zlib header, whichever dictionary a
    // reader pairs with it, so the bomb is quarantined. Extraction has nothing to inflate: the page's
    // content is missing and the document routes.
    const bytes = pdf(`4 0 obj\n${dict}\nstream\n${bomb}\nendobj\n`, extra);
    expect(await verify(bytes)).toMatchObject({ ok: false, outcome: "quarantined", reason: "decompression_bomb" });
    const extracted = await extractPdfTextLayer(bytes, { maxDecompressedBytes: LIMIT });
    expect(extracted).toMatchObject({ outcome: "no_text_layer", notes: ["content_stream_missing", "no_text_layer"] });
  });

  it("the same stream ahead of another stream's endstream is metered with what follows it: a bomb is quarantined, anything else is malformed", async () => {
    // No usable /Length, so the data runs to the first endstream, which is the next stream's: the
    // scan cannot tell a missing endstream from an endobj inside the data (an uncompressed page may
    // well show the word). What it reads is the zlib stream with the next object after it.
    const later = "6 0 obj\n<< /Length 3 >>\nstream\nabc\nendstream\nendobj\n";
    expect(await verify(pdf(`4 0 obj\n<< /Filter /FlateDecode >>\nstream\n${bomb}\nendobj\n`, later))).toMatchObject({ outcome: "quarantined", reason: "decompression_bomb" });
    expect(await verify(pdf(`4 0 obj\n<< /Filter /FlateDecode >>\nstream\n${small}\nendobj\n`, later))).toMatchObject({ outcome: "quarantined", reason: "malformed_pdf" });
  });

  it.each([
    ["a direct /Length", (data: string) => `/Length ${data.length}`, ""],
    ["no /Length", () => "", ""],
    ["an indirect /Length", () => "/Length 9 0 R", "9 0 obj\n2000\nendobj\n"],
    ["a /Length too long, into a later object", (data: string) => `/Length ${data.length + 150}`, `9 0 obj\n(${"x".repeat(300)})\nendobj\n`],
  ])("a bomb in a stream with %s whose writer left out endobj is still quarantined", async (_label, length, extra) => {
    const bytes = pdf(`4 0 obj\n<< ${length(bomb)} /Filter /FlateDecode >>\nstream\n${bomb}\nendstream\n`, "8 0 obj\n<< /Type /Font >>\nendobj\n", extra);
    expect(await verify(bytes)).toMatchObject({ outcome: "quarantined", reason: "decompression_bomb" });
  });

  // Ending a stream object early (just after endstream, with no endobj) exposes bytes the object
  // would otherwise have kept, up to the next endobj. A stream object found there must not run past
  // that endobj: if it did, it would swallow a later bomb object (here object 6) that capture meters
  // on its own and an xref reader inflates at its own offset.
  const bombObject = (): string => `6 0 obj\n<< /Filter /FlateDecode /Length ${bomb.length} >>\nstream\n${bomb}\nendstream\nendobj\n`;
  it.each([
    ["no /Length, so its data runs to the bomb's endstream", () => `9 0 obj\n<< >>\nstream\nxx\nendobj\n${bombObject()}`],
    [
      "a direct /Length that ends just before the bomb's endstream",
      () => {
        const whole = bombObject();
        const tail = `xx\nendobj\n${whole.slice(0, whole.lastIndexOf("\nendstream"))}`;
        return `9 0 obj\n<< /Length ${tail.length} >>\nstream\n${tail}\nendstream\nendobj\n`;
      },
    ],
  ])("a stream object after one whose writer left out endobj, with %s, does not hide the bomb after it: quarantined", async (_label, after) => {
    const bytes = pdf(`4 0 obj\n<< /Filter /FlateDecode /Length ${small.length} >>\nstream\n${small}\nendstream\n`, after());
    expect(scanObjects(bytes, 100).spans.map((span) => span.objectNumber)).toContain(6);
    expect(await verify(bytes)).toMatchObject({ outcome: "quarantined", reason: "decompression_bomb" });
  });

  it.each([
    ["a byte that is no header in front of that endobj, then a stream with no /Length", "x\n", "\n<< >>\nstream\n"],
    ["a comment in front of that endobj, then a stream with no /Length", "%c\n", "\n<< >>\nstream\n"],
    ["a byte that is no header in front of that endobj, then a /Length that lands in the bomb's data", "x\n", "LENGTH"],
  ])("the bound a missing endobj sets is gone once the scan passes it (%s): the next stream with no endobj bounds what follows it, and the bomb is quarantined", async (_label, junk, middle) => {
    // The `obj` inside that endobj is read as a keyword and skipped. The bound was kept past it, so
    // object 6 (no endobj either) set none of its own, and object 7 ran on over the bomb.
    const bombTail = `${bombObject().replace("6 0 obj", "8 0 obj")}`;
    const lengthInto = (): string => {
      const after = `endobj\n${bombTail.slice(0, bombTail.indexOf("stream\n") + "stream\n".length)}`;
      return `\n<< /Length ${after.length + 10} >>\nstream\n`;
    };
    const seven = `7 0 obj${middle === "LENGTH" ? lengthInto() : middle}endobj\n`;
    const bytes = pdf(`4 0 obj\n<< /Length 3 >>\nstream\nabc\nendstream\n${junk}endobj\n`, "6 0 obj\n<< /Length 3 >>\nstream\ndef\nendstream\n", seven, bombTail);
    expect(scanObjects(bytes, 100).spans.map((span) => span.objectNumber)).toEqual([1, 2, 3, 4, 6, 7, 8]);
    expect(await verify(bytes)).toMatchObject({ outcome: "quarantined", reason: "decompression_bomb" });
  });

  it("a stream with no endobj inside the bytes another one's missing endobj exposes, whose data runs on past them, does not hide a bomb with no endobj after it", async () => {
    const bomb8 = bombObject().replace("6 0 obj", "8 0 obj").replace(/endobj\n$/, "");
    const bytes = pdf("6 0 obj\n<< /Length 3 >>\nstream\nabc\nendstream\n", "7 0 obj\n<< >>\nstream\nendobj\n", bomb8, "9 0 obj\n<< >>\nendobj\n");
    expect(scanObjects(bytes, 100).spans.map((span) => span.objectNumber)).toEqual([1, 2, 3, 6, 7, 8, 9]);
    expect(await verify(bytes)).toMatchObject({ outcome: "quarantined", reason: "decompression_bomb" });
  });

  it("a FlateDecode stream whose /Length runs just past the end of the file, with no endobj after its endstream, is read to the end of the file: malformed", async () => {
    // No /Length that fits places this endstream, so the object runs to the end of the file, as it
    // always did, and readStream reads the data by that /Length, which takes in the trailer.
    const build = (length: number): string =>
      `%PDF-1.7\n1 0 obj<</Filter/FlateDecode/Length ${length}>>stream\n${small}\nendstream\ntrailer << /Root 1 0 R /Size 2 /Info 3 0 R /ID [<00><00>] >> startxref 0\n%%EOF\n`;
    const dataStart = build(100).indexOf("stream\n") + "stream\n".length;
    const length = build(100).length - dataStart + 5;
    const text = build(length);
    expect(text.length).toBe(build(100).length);
    expect(await verify(fromLatin1(text))).toMatchObject({ outcome: "quarantined", reason: "malformed_pdf" });
  });

  it.each([
    ["endobj right after the data", () => `\nendobj\n${bombObject()}`],
    ["endobj after more than 64 whitespace bytes", () => `\n${" ".repeat(70)}endobj\n${bombObject()}`],
    ["the bomb object inside the data a later endstream would close", () => `\nendobj\n${bombObject()}\nendstream\nendobj\n`],
  ])("a direct /Length that fits with no endstream after it (%s) ends the object at the first endobj after the data: the bomb after it is quarantined", async (_label, after) => {
    // Letting the data run on to the first endstream instead took object 6 into object 4, whose
    // /Length still reads only the small stream, so the bomb went unmetered.
    const bytes = pdf(`4 0 obj\n<< /Filter /FlateDecode /Length ${small.length} >>\nstream\n${small}${after()}`);
    expect(scanObjects(bytes, 100).spans.map((span) => span.objectNumber)).toContain(6);
    expect(await verify(bytes)).toMatchObject({ outcome: "quarantined", reason: "decompression_bomb" });
  });

  it("a bomb with endobj inside its compressed bytes, a direct /Length and no endstream is measured by its /Length: quarantined", async () => {
    // A zlib stream that starts with a stored block holding the word, then the bomb's own blocks.
    // Ended at that first endobj, the object would be too short for its /Length and readStream would
    // find no stream, so nothing was metered while a reader going by /Length inflates the bomb.
    const word = "xx endobj xx";
    const raw = bomb.slice(2, -4);
    let a = 1;
    let b = 0;
    for (const ch of `${word}${"\0".repeat(10 * LIMIT)}`) {
      a = (a + ch.charCodeAt(0)) % 65521;
      b = (b + a) % 65521;
    }
    const adler = String.fromCharCode(b >> 8, b & 0xff, a >> 8, a & 0xff);
    const stored = `\x00${String.fromCharCode(word.length, 0, ~word.length & 0xff, 0xff)}${word}`;
    const data = `${bomb.slice(0, 2)}${stored}${raw}${adler}`;
    expect(data.indexOf("endobj")).toBeLessThan(data.length - 64);
    expect(data).not.toContain("endstream");
    const bytes = pdf(`4 0 obj\n<< /Filter /FlateDecode /Length ${data.length} >>\nstream\n${data}\nendobj\n`);
    expect(await verify(bytes)).toMatchObject({ outcome: "quarantined", reason: "decompression_bomb" });
  });

  it("a /Length too long for a small FlateDecode stream reads the bytes after it as data: quarantined as malformed", async () => {
    // As before endstream placement was checked: a direct /Length that fits is the data's length
    // whenever no endstream follows it, so the zlib stream carries trailing bytes and capture refuses
    // it. Over-cautious (readers that go by endstream read the page), and never lets a bomb past.
    const bytes = pdf(`4 0 obj\n<< /Length ${small.length + 150} /Filter /FlateDecode >>\nstream\n${small}\nendstream\nendobj\n`, `9 0 obj\n(${"x".repeat(300)})\nendobj\n`);
    expect(await verify(bytes)).toMatchObject({ outcome: "quarantined", reason: "malformed_pdf" });
  });

  it.each([
    ["after /Filter, with a direct /Length", (n: number) => `<< /Filter /FlateDecode /Length ${n} 99 0 obj >>`],
    ["after /Filter, with no /Length", () => "<< /Filter /FlateDecode 99 0 obj >>"],
    ["in an array", (n: number) => `<< /Filter [/FlateDecode] /DecodeParms [ 99 0 obj ] /Length ${n} >>`],
    ["in a nested dictionary", (n: number) => `<< /Filter /FlateDecode /DecodeParms << /X 99 0 obj >> /Length ${n} >>`],
    ["after a stray ]", (n: number) => `<< /Filter /FlateDecode /Length ${n} ] 99 0 obj >>`],
  ])("a header written inside a bomb's dictionary (%s) does not hide it: quarantined", async (_label, dict) => {
    // Cut at that header, the data would be a filter-less object 99's, stored as written and never
    // metered, while a reader going by the xref skips the bad key, keeps /Filter and inflates it.
    const bytes = pdf(`4 0 obj\n${dict(bomb.length)}\nstream\n${bomb}\nendstream\nendobj\n`);
    expect(await verify(bytes)).toMatchObject({ outcome: "quarantined", reason: "decompression_bomb" });
  });

  it("a header inside the dictionary of a bomb no page uses does not hide it: quarantined", async () => {
    const bytes = pdf(
      `4 0 obj\n<< /Length 25 >>\nstream\nBT /F1 12 Tf (Hi) Tj ET\n\nendstream\nendobj\n`,
      `6 0 obj\n<< /Type /XObject /Subtype /Image /Filter /FlateDecode /Length ${bomb.length} 7 0 obj >>\nstream\n${bomb}\nendstream\nendobj\n`,
    );
    expect(await verify(bytes)).toMatchObject({ outcome: "quarantined", reason: "decompression_bomb" });
  });

  it.each([
    ["with a direct /Length", (n: number) => `<< /Filter /FlateDecode /Foo >>\n99 0 obj\n/Length ${n} >>`],
    ["with no /Length", () => "<< /Filter /FlateDecode /Foo >>\n99 0 obj\n>>"],
  ])("a header after a key with no value (%s) does not hide the bomb: quarantined", async (_label, dict) => {
    // `/Foo >>`: a lenient reader (poppler, pdf.js) takes `>>` as /Foo's value, reads on through the
    // header-shaped bytes and inflates the data with object 4's /Filter. Cut at that header, the
    // stream would be a filter-less object 99's and never metered.
    const bytes = pdf(`4 0 obj\n${dict(bomb.length)}\nstream\n${bomb}\nendstream\nendobj\n`);
    expect(await verify(bytes)).toMatchObject({ outcome: "quarantined", reason: "decompression_bomb" });
  });

  it.each([
    ["/F, the abbreviation", "/F /FlateDecode"],
    ["/Filter spelled with an escape", "/Fil#74er /FlateDecode"],
  ])("a header after %s and a key with no value leaves the name in the stream's dictionary, judged as without the header", async (_label, filter) => {
    // Capture does not read these two spellings yet (a pre-existing gap in `parseFilterChain`, fixed
    // apart), so neither shape is quarantined today. What this pins: the header never moves the name
    // out of the dictionary capture reads, so once the filter check reads it, the bomb is metered.
    const objectWith = (between: string): string => `4 0 obj\n<< ${filter} /Foo >>${between}/Length ${bomb.length} >>\nstream\n${bomb}\nendstream\nendobj\n`;
    const bytes = pdf(objectWith("\n99 0 obj\n"));
    const scan = scanObjects(bytes, 100);
    expect(scan.spans.map((span) => span.objectNumber)).toEqual([1, 2, 3, 4]);
    const span = scan.spans[3];
    if (!span) throw new Error("no span for object 4");
    expect(readStream(bytes.subarray(0, span.bodyEnd), span)?.dict).toContain(filter);
    const without = pdf(objectWith("\n"));
    expect((await verify(bytes)).outcome).toBe((await verify(without)).outcome);
  });

  it("a header after a closed dictionary does not cut the object in front of its stream: a /Filter before the header still meters it", async () => {
    // Read without a dangling key, object 4 is a plain dictionary (the token after its `>>` is `99`,
    // not `stream`) and object 99 declares no filter, so pdf.js, MuPDF and PDFium inflate nothing
    // here, and this quarantine is over-cautious. It is kept: telling this shape from the one above
    // with `/Foo >>` is a reader's call, and the scan never cuts in front of a stream.
    const bytes = pdf(`4 0 obj\n<< /Filter /FlateDecode >>\n99 0 obj\n<< /Length ${bomb.length} >>\nstream\n${bomb}\nendstream\nendobj\n`);
    expect(await verify(bytes)).toMatchObject({ outcome: "quarantined", reason: "decompression_bomb" });
  });

  it("the bytes stream in a string give no false note, and hide no stream after them", async () => {
    // Read up to the next endstream, the title was a stream with an unreadable dictionary.
    const strings = "4 0 obj\n<< /Title (Upstream hydrology report) >>\nendobj\n5 0 obj\n<< /Contents (the stream and endstream) >>\nendobj\n";
    const plain = "6 0 obj\n<< /Length 5 >>\nstream\nHello\nendstream\nendobj\n";
    expect(await verify(pdf(strings + plain))).toMatchObject({ ok: true, outcome: "verified", notes: [] });
    const hidden = `6 0 obj\n<< /Filter /FlateDecode /Length ${bomb.length} >>\nstream\n${bomb}\nendstream\nendobj\n`;
    expect(await verify(pdf(strings + hidden))).toMatchObject({ outcome: "quarantined", reason: "decompression_bomb" });
  });

  it("still meters a zlib stream after stream bytes that are no keyword, in an object with no stream", async () => {
    // Metered before only because the object ran on to an endstream past its endobj.
    const bytes = pdf(`4 0 obj\n<< /Filter /FlateDecode\nendstream\n${bomb} /T 1 >>\nendobj\n6 0 obj\n<< /Length 5 >>\nstream\nHello\nendstream\nendobj\n`);
    expect(await verify(bytes)).toMatchObject({ outcome: "quarantined", reason: "decompression_bomb" });
  });

  // A zlib stream only zlib reads whole: `more` bytes to it, 257 in all to the lenient reading.
  const zlibOnly = async (more: number): Promise<string> => {
    // The empty last block and the checksum of `misreadStoredZlib` give way to more blocks.
    const head = misreadStoredZlib(Uint8Array.of(3, 0));
    const rest = new Uint8Array(more).fill(65);
    const whole = concatBytes([new Uint8Array(inflateSync(head)), rest]);
    const z = concatBytes([head.subarray(0, head.length - 6), new Uint8Array(deflateRawSync(rest)), (await deflateZlib(whole)).slice(-4)]);
    expect(inflateSync(z).length).toBe(whole.length);
    expect(inflateLenient(z, 2, 1e9).data.length).toBe(257);
    return latin1(z);
  };

  it.each([
    ["an endobj in a string ends the object, and the next one is the bomb's", (z: string) => `4 0 obj\n(endobj x\n5 0 obj\n<< /Filter /FlateDecode /Length ${z.length} >>\nstream\n${z}\nendstream\n) endobj\n`],
    ["it follows stream bytes in a string of an object with no stream", (z: string) => `4 0 obj\n<< /Filter /FlateDecode /T (stream\n${z}) >>\nendobj\n6 0 obj\n<< /Length 5 >>\nstream\nHello\nendstream\nendobj\n`],
    ["the same, placed by a /Length", (z: string) => `4 0 obj\n<< /Filter /FlateDecode /Length ${z.length} /T (stream\n${z}) >>\nendobj\n`],
    // Read as text, `(Upstream)` frees object 5, which then runs on over the bomb it was ahead of.
    ["it is in an object of its own only where a title saying Upstream is a stream", (z: string) => `4 0 obj\n<< /T (Upstream) >>\nendobj\n5 0 obj\n<<\nendstream\nendobj\n6 0 obj\n<< /Filter /FlateDecode /Length ${z.length} >>\nstream\n${z}\nendstream\nendobj\n`],
    // Metered at the first `stream` bytes only, the stream itself went unmeasured by zlib.
    ["it is the stream of an object with stream in a string before it", (z: string) => `4 0 obj\n<< /T (stream) /Filter /FlateDecode /Length ${z.length} >>\nstream\n${z}\nendstream\nendobj\n`],
    ["it is the stream of an object with stream in a name before it", (z: string) => `4 0 obj\n<< /Upstream 1 /Filter /FlateDecode /Length ${z.length} >>\nstream\n${z}\nendstream\nendobj\n`],
  ])("a bomb only zlib inflates, 257 bytes to the lenient reading, is quarantined: %s", async (_label, build) => {
    expect(await verify(pdf(build(await zlibOnly(10 * LIMIT))))).toMatchObject({ outcome: "quarantined", reason: "decompression_bomb" });
  });

  it("a sound stream with stream bytes in its dictionary after /Filter is verified and read, a corrupt one is malformed", async () => {
    // The bytes after `/Upstream` were inflated as its data. By the first `stream` bytes the title takes
    // this object into its own, which passed; alone, the object stays malformed (above).
    const build = (data: string): Uint8Array =>
      pdf("5 0 obj\n<< /T (Upstream) >>\nendobj\n", `4 0 obj\n<< /Filter /FlateDecode /Length ${data.length} /Upstream 1 >>\nstream\n${data}\nendstream\nendobj\n`);
    expect(await verify(build(small))).toMatchObject({ ok: true, outcome: "verified", notes: [] });
    expect(await extractPdfTextLayer(build(small))).toMatchObject({ outcome: "extracted", text: "Small." });
    const corrupt = `${small.slice(0, -1)}${small.endsWith("x") ? "y" : "x"}`;
    expect(await verify(build(corrupt))).toMatchObject({ outcome: "quarantined", reason: "malformed_pdf" });
  });

  it("a second reading of the objects cut short at the object cap is no pass", async () => {
    // Object 6 is one stream to a reader; by its first `stream` bytes it ends early, and its data is
    // more objects than the cap, the bomb after them.
    const z = await zlibOnly(10 * LIMIT);
    const data = `${"7 0 obj 1 endobj\n".repeat(MAX_OBJECTS_SCANNED)}9 0 obj\n<< /Filter /FlateDecode /Length ${z.length} >>\nstream\n${z}\nendstream\nendobj\n`;
    const bytes = pdf(`5 0 obj\n<< /T (Upstream) >>\nendobj\n6 0 obj\n<< /T (endstream) /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n`);
    expect(scanObjects(bytes, MAX_OBJECTS_SCANNED).truncated).toBe(false);
    expect(await verify(bytes)).toMatchObject({ outcome: "quarantined", reason: "scan_truncated" });
  });

  it.each([
    ["in objects with no stream", (z: string) => `4 0 obj\n<< /Filter /FlateDecode /T (stream\n${z}) >>\nendobj\n6 0 obj\n<< /Length 5 >>\nstream\nHello\nendstream\nendobj\n`],
    ["before the stream of their objects", (z: string) => `5 0 obj\n<< /T (Upstream) >>\nendobj\n4 0 obj\n<< /Filter /FlateDecode /T (stream\n${z}\nendstream) >>\nstream\n${small}\nendstream\nendobj\n`],
  ])("what zlib puts out before it finds a stream corrupt counts against the budget: two in strings, %s, are refused, one is not", async (_label, build) => {
    // Each puts out 0.8 of the budget, then fails its checksum; the lenient reading sees 257 bytes.
    const z = await zlibOnly(0.8 * LIMIT - 65_537);
    const bad = `${z.slice(0, -1)}${z.endsWith("x") ? "y" : "x"}`;
    expect(await verify(pdf(build(bad)))).toMatchObject({ ok: true, outcome: "verified" });
    expect(await verify(pdf(build(bad), build(bad)))).toMatchObject({ outcome: "quarantined", reason: "decompression_bomb" });
  });

  it("stays fast on many stream objects that never write endstream", async () => {
    // Each one's search for endstream ran to the end of the file: 4,000 ahead of 900 KB took 3 s.
    const objects = Array.from({ length: 4000 }, (_, i) => `${i + 10} 0 obj\n<< /Filter /FlateDecode >>\nstream\nabc\nendobj\n`).join("");
    const bytes = fromLatin1(`%PDF-1.7\n${objects}${" ".repeat(900_000)}\n%%EOF\n`);
    const started = performance.now();
    const result = await verify(bytes);
    expect(performance.now() - started).toBeLessThan(750);
    expect(result).toMatchObject({ ok: true, outcome: "verified" });
  });
});
