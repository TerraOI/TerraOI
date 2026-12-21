import { deflateRawSync } from "node:zlib";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DOCX_MEDIA, MAX_UPLOAD_BYTES, XLSX_MEDIA, verifyCapturedObject } from "./object-validator";
import * as zip from "./ooxml-zip";

// Capture's OOXML sniff reads entry names and `[Content_Types].xml` only. `scanZipEntries` meters
// every entry against the decompression budget exactly as `readZipEntries` does, but keeps the bytes
// of the entries asked for only, so the app Worker never holds a whole package inflated.

vi.mock("./ooxml-zip", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ooxml-zip")>();
  return { ...actual, readZipEntries: vi.fn(actual.readZipEntries), scanZipEntries: vi.fn(actual.scanZipEntries) };
});

afterEach(() => {
  vi.mocked(zip.readZipEntries).mockClear();
  vi.mocked(zip.scanZipEntries).mockClear();
});

const LOC_SIG = 0x04034b50;
const CEN_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const BUDGET = 1024 * 1024;

interface Part {
  name: string;
  data: Uint8Array;
  /** 0 stored, 8 deflate, anything else an unsupported method. Default 8. */
  method?: number;
  declaredSize?: number;
}

function buildZip(parts: Part[], overlapCopies = 0): Uint8Array {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  const central = (nameBytes: Uint8Array, method: number, compSize: number, size: number, at: number) => {
    const record = new Uint8Array(46 + nameBytes.length);
    const view = new DataView(record.buffer);
    view.setUint32(0, CEN_SIG, true);
    view.setUint16(10, method, true);
    view.setUint32(20, compSize, true);
    view.setUint32(24, size, true);
    view.setUint16(28, nameBytes.length, true);
    view.setUint32(42, at, true);
    record.set(nameBytes, 46);
    return record;
  };
  for (const part of parts) {
    const method = part.method ?? 8;
    const nameBytes = encoder.encode(part.name);
    const stored = method === 8 ? new Uint8Array(deflateRawSync(part.data)) : part.data;
    const local = new Uint8Array(30 + nameBytes.length + stored.length);
    const view = new DataView(local.buffer);
    view.setUint32(0, LOC_SIG, true);
    view.setUint16(8, method, true);
    view.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(stored, 30 + nameBytes.length);
    locals.push(local);
    centrals.push(central(nameBytes, method, stored.length, part.declaredSize ?? part.data.length, offset));
    for (let i = 0; i < overlapCopies && part === parts[0]; i++) {
      centrals.push(central(nameBytes, method, stored.length, part.data.length, offset));
    }
    offset += local.length;
  }
  const centralSize = centrals.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const eview = new DataView(eocd.buffer);
  eview.setUint32(0, EOCD_SIG, true);
  eview.setUint16(8, centrals.length, true);
  eview.setUint16(10, centrals.length, true);
  eview.setUint32(12, centralSize, true);
  eview.setUint32(16, offset, true);
  const out = new Uint8Array(offset + centralSize + 22);
  let at = 0;
  for (const chunk of [...locals, ...centrals, eocd]) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

const text = (s: string) => new TextEncoder().encode(s);
const TYPES_DOCX = text(
  `<Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
);
const keepTypes = (name: string) => name === "[Content_Types].xml";

describe("scanZipEntries", () => {
  it("lists every entry it read but keeps the bytes of the kept entries only", async () => {
    const big = new Uint8Array(BUDGET / 2).fill(0x41);
    const bytes = buildZip([
      { name: "[Content_Types].xml", data: TYPES_DOCX },
      { name: "word/document.xml", data: big },
      { name: "word/media/a.bin", data: big.subarray(0, 1000), method: 0 },
      { name: "word/encrypted.bin", data: text("x"), method: 99 },
    ]);
    const scanned = await zip.scanZipEntries(bytes, BUDGET, keepTypes);
    expect(scanned).toEqual({
      ok: true,
      // Like readZipEntries, an entry in an unsupported method is skipped, so it is not listed.
      names: ["[Content_Types].xml", "word/document.xml", "word/media/a.bin"],
      entries: [{ name: "[Content_Types].xml", data: TYPES_DOCX }],
    });
    const read = await zip.readZipEntries(bytes, BUDGET);
    expect(read.ok && read.entries.map((e) => e.name)).toEqual(scanned.ok && scanned.names);
  });

  it("keeping everything, gives readZipEntries' entries", async () => {
    const bytes = buildZip([
      { name: "[Content_Types].xml", data: TYPES_DOCX },
      { name: "word/document.xml", data: text("<w:document/>") },
      { name: "a.txt", data: text("stored"), method: 0 },
    ]);
    const scanned = await zip.scanZipEntries(bytes, BUDGET, () => true);
    const read = await zip.readZipEntries(bytes, BUDGET);
    expect(read.ok).toBe(true);
    expect(scanned).toEqual({ ok: true, names: ["[Content_Types].xml", "word/document.xml", "a.txt"], entries: read.ok ? read.entries : [] });
  });

  const bomb = new Uint8Array(4 * BUDGET).fill(0x41);
  const quarter = new Uint8Array(BUDGET / 4).fill(0x42);
  it.each([
    ["a ratio bomb in an entry it does not keep", buildZip([{ name: "[Content_Types].xml", data: TYPES_DOCX }, { name: "word/document.xml", data: bomb }])],
    ["a lying small declared size", buildZip([{ name: "word/document.xml", data: bomb, declaredSize: 1 }])],
    ["overlapping records charged to one budget", buildZip([{ name: "word/document.xml", data: quarter }], 15)],
    ["a stored entry past the budget", buildZip([{ name: "x.bin", data: new Uint8Array(BUDGET + 1), method: 0 }])],
    ["a stored entry over what deflated ones left", buildZip([{ name: "a", data: quarter }, { name: "b", data: quarter }, { name: "c", data: quarter }, { name: "d", data: new Uint8Array(BUDGET / 4 + 1), method: 0 }])],
    ["a corrupt deflate entry", (() => {
      const z = buildZip([{ name: "word/document.xml", data: new Uint8Array(4) }]);
      z.fill(0xff, 30 + "word/document.xml".length, 30 + "word/document.xml".length + 2);
      return z;
    })()],
    ["a truncated package", buildZip([{ name: "word/document.xml", data: quarter }]).subarray(0, 40)],
    // An unkept stored entry is charged too: each fits the budget alone, only together do they pass it.
    ["stored entries it does not keep that together pass the budget", buildZip([{ name: "a.bin", data: new Uint8Array((3 * BUDGET) / 4), method: 0 }, { name: "b.bin", data: new Uint8Array(BUDGET / 2), method: 0 }])],
    // An unkept deflate entry is capped at its declared size, not the whole budget: output that fits
    // the budget but not the header is refused, as readZipEntries refuses it.
    ["a lying small declared size whose output still fits the budget", buildZip([{ name: "[Content_Types].xml", data: TYPES_DOCX }, { name: "word/document.xml", data: new Uint8Array(1000).fill(0x43), declaredSize: 10 }])],
  ])("refuses %s exactly as readZipEntries does", async (_label, bytes) => {
    const read = await zip.readZipEntries(bytes, BUDGET);
    expect(read.ok).toBe(false);
    expect(await zip.scanZipEntries(bytes, BUDGET, keepTypes)).toEqual(read);
  });
});

describe("capture's OOXML sniff", () => {
  async function capture(bytes: Uint8Array, maxDecompressedBytes?: number) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
    return verifyCapturedObject({
      read: { status: "ok", bytes },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: [...digest].map((b) => b.toString(16).padStart(2, "0")).join(""),
      ...(maxDecompressedBytes === undefined ? {} : { limits: { maxDecompressedBytes } }),
    });
  }

  it("does not inflate the whole package into memory to name its type", async () => {
    const docx = buildZip([
      { name: "[Content_Types].xml", data: TYPES_DOCX },
      { name: "word/document.xml", data: new Uint8Array(BUDGET / 2).fill(0x41) },
      { name: "word/vbaProject.bin", data: text("macro") },
    ]);
    const result = await capture(docx);
    expect(result).toMatchObject({ ok: true, mediaType: DOCX_MEDIA, notes: ["macro_package_present_as_data"] });
    expect(zip.readZipEntries).not.toHaveBeenCalled();
    // What the sniff held on to: [Content_Types].xml alone, not the half-budget document part.
    const scans = vi.mocked(zip.scanZipEntries).mock.results;
    expect(scans).toHaveLength(1);
    const scanned = await scans[0]!.value;
    expect(scanned.ok && scanned.entries.map((e: zip.ZipEntry) => e.name)).toEqual(["[Content_Types].xml"]);
  });

  it("still names a package by its parts when [Content_Types].xml says nothing", async () => {
    expect(await capture(buildZip([{ name: "word/document.xml", data: text("<w/>") }]))).toMatchObject({ ok: true, mediaType: DOCX_MEDIA });
    expect(await capture(buildZip([{ name: "xl/workbook.xml", data: text("<w/>") }]))).toMatchObject({ ok: true, mediaType: XLSX_MEDIA });
    expect(await capture(buildZip([{ name: "other.txt", data: text("x") }]))).toMatchObject({ ok: false, reason: "unsupported_type", notes: ["zip_not_ooxml"] });
  });

  it("still quarantines a bomb in a part the sniff does not read", async () => {
    const bytes = buildZip([
      { name: "[Content_Types].xml", data: TYPES_DOCX },
      { name: "word/document.xml", data: new Uint8Array(4 * BUDGET).fill(0x41) },
    ]);
    expect(await capture(bytes, BUDGET)).toMatchObject({
      ok: false,
      outcome: "quarantined",
      reason: "decompression_bomb",
      notes: ["decompression_bomb"],
    });
  });
});
