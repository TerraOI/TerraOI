import { beforeAll, describe, expect, it } from "vitest";

import { buildSyntheticPdf, sha256Hex, syntheticExecutableBytes, syntheticPngBytes, syntheticZipBytes, ascii, concatBytes, deflateZlib } from "./fixtures";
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
import { readStream, scanObjects } from "./pdf-format";
import { extractPdfTextLayer } from "./pdf-text-extract";

// T-112 capture verification (plan §7.2 steps 1–2, §9.2.1): the bytes decide everything. A file
// name, a declared size or a declared hash is a claim; the signature, the measured size and the
// recomputed digest are the facts. A failure never produces a source row, and never an empty
// "successful" source either.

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
  ])("a FlateDecode bomb with %s and no endstream anywhere after it passes capture unmeasured, and the extractor never inflates it", async (_label, dict, extra) => {
    // The scan ends the object at its first endobj; readStream finds no endstream inside it and
    // returns no stream, here and in the extractor alike. So capture has nothing to meter (verified,
    // no note), and extraction has nothing to inflate: the page's content is missing and the
    // document routes. Inflated, the bomb would be quarantined here and fail extraction on the budget.
    const bytes = pdf(`4 0 obj\n${dict}\nstream\n${bomb}\nendobj\n`, extra);
    expect(await verify(bytes)).toMatchObject({ ok: true, outcome: "verified", notes: [] });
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
