import { afterEach, describe, expect, it, vi } from "vitest";

import { extractDocx } from "./docx-extract";
import { buildDeflatedZip, OOXML_BOMB_INFLATED_BYTES, sha256Hex, syntheticOoxmlBomb, type DeflatedPart } from "./fixtures";
import { DOCX_MEDIA, MAX_DECOMPRESSED_BYTES, MAX_UPLOAD_BYTES, verifyCapturedObject, XLSX_MEDIA } from "./object-validator";
import * as zip from "./ooxml-zip";
import * as pdf from "./pdf-format";
import { extractXlsx } from "./xlsx-extract";

// #614, ADR-0026: the 64 MiB total still decides what is a decompression bomb, but only the XML and
// relationship parts of a Word or Excel file are ever held, at most 16 MiB of them. What is held is
// read from what the ZIP reader returned and which entries it inflated into a buffer, never from a
// clock or a heap figure.

vi.mock("./ooxml-zip", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ooxml-zip")>();
  return { ...actual, readZipEntries: vi.fn(actual.readZipEntries), scanZipEntries: vi.fn(actual.scanZipEntries) };
});
// `inflateBounded` is the inflate that returns its output; `meterInflate` counts it and drops it.
vi.mock("./pdf-format", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pdf-format")>();
  return { ...actual, inflateBounded: vi.fn(actual.inflateBounded) };
});

// These packages are full size, and a loaded machine needs more than 5 s for one. No assertion here reads a clock.
vi.setConfig({ testTimeout: 30_000 });

afterEach(() => {
  vi.clearAllMocks();
});

const MiB = 1024 * 1024;
const LIMIT = 16 * MiB;
const text = (s: string): Uint8Array => new TextEncoder().encode(s);
/** `head`, then spaces up to `size` bytes: white space after the root element, so still the same XML. */
const padded = (head: string, size: number): Uint8Array => {
  const out = new Uint8Array(size).fill(0x20);
  out.set(text(head));
  return out;
};

const DOCX_TYPES = `<Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;
const XLSX_TYPES = `<Types><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>`;
const DOCUMENT = `<w:document><w:body><w:p><w:r><w:t>Rotor torque is 12 Nm.</w:t></w:r></w:p></w:body></w:document>`;
const RELS = `<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.test/" TargetMode="External"/></Relationships>`;
const SHEET = `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Payload</t></is></c></row></sheetData></worksheet>`;

const types: DeflatedPart = { name: "[Content_Types].xml", data: text(DOCX_TYPES) };
const document: DeflatedPart = { name: "word/document.xml", data: text(DOCUMENT) };
/** A Word file whose XML and relationship parts total exactly `total` bytes, the filler in a part no extractor reads. */
const docxOf = (total: number, more: readonly DeflatedPart[] = []): Promise<Uint8Array> =>
  buildDeflatedZip([types, document, { name: "word/styles.xml", data: padded("<w:styles/>", total - types.data.length - document.data.length) }, ...more]);

const capture = async (bytes: Uint8Array) =>
  verifyCapturedObject({ read: { status: "ok", bytes }, maxBytes: MAX_UPLOAD_BYTES, expectedSha256: await sha256Hex(bytes) });

/** Every entry the last `readZipEntries` call gave its caller, by name and size. */
async function heldByExtraction(): Promise<{ name: string; size: number }[]> {
  const read = await vi.mocked(zip.readZipEntries).mock.results.at(-1)!.value;
  if (!read.ok) return [];
  return read.entries.map((entry: zip.ZipEntry) => ({ name: entry.name, size: entry.data.byteLength }));
}

describe("a Word file of mostly images (#614)", () => {
  it("is captured and extracted with 60 MiB of images, none of them held", async () => {
    const image = new Uint8Array(20 * MiB);
    const bytes = await buildDeflatedZip([
      types,
      { name: "word/media/image1.png", data: image },
      document,
      { name: "word/media/image2.emf", data: image },
      { name: "word/_rels/document.xml.rels", data: text(RELS) },
      { name: "word/media/image3.jpeg", data: image },
      { name: "word/vbaProject.bin", data: text("macro") },
    ]);
    expect(await capture(bytes)).toMatchObject({ ok: true, mediaType: DOCX_MEDIA, notes: ["macro_package_present_as_data"] });

    vi.clearAllMocks();
    expect(await extractDocx(bytes)).toEqual({
      outcome: "extracted",
      blocks: [{ sectionPath: "", text: "Rotor torque is 12 Nm." }],
      // The macro part is named in the note although its bytes are not held.
      notes: ["macro_package_present_as_data", "remote_reference_present_as_data"],
    });
    expect((await heldByExtraction()).map((entry) => entry.name)).toEqual(["[Content_Types].xml", "word/document.xml", "word/_rels/document.xml.rels"]);
    // Not even while the package was read: only those three parts were inflated into a buffer.
    expect(vi.mocked(pdf.inflateBounded)).toHaveBeenCalledTimes(3);
  });

  it("an Excel file keeps its XML parts only too", async () => {
    const bytes = await buildDeflatedZip([
      { name: "[Content_Types].xml", data: text(XLSX_TYPES) },
      { name: "xl/media/image1.png", data: new Uint8Array(MiB) },
      { name: "xl/worksheets/sheet1.xml", data: text(SHEET) },
      { name: "xl/vbaProject.bin", data: text("macro") },
    ]);
    const result = await extractXlsx(bytes);
    expect(result).toMatchObject({ outcome: "extracted", cells: [{ value: "Payload" }] });
    expect(result.notes).toContain("macro_package_present_as_data");
    expect((await heldByExtraction()).map((entry) => entry.name)).toEqual(["[Content_Types].xml", "xl/worksheets/sheet1.xml"]);
  });
});

describe("the 16 MiB limit on held text (#614)", () => {
  it("is 16 MiB, inside the 64 MiB total", () => {
    expect(zip.MAX_OFFICE_TEXT_BYTES).toBe(LIMIT);
    expect(MAX_DECOMPRESSED_BYTES).toBe(64 * MiB);
  });

  it("accepts exactly 16 MiB at capture, and the extractor reads that same file", async () => {
    const bytes = await docxOf(LIMIT, [{ name: "word/media/image1.png", data: new Uint8Array(MiB) }, { name: "word/empty.xml", data: new Uint8Array(0) }]);
    expect(await capture(bytes)).toMatchObject({ ok: true, outcome: "verified", reason: null, mediaType: DOCX_MEDIA });
    expect(await extractDocx(bytes)).toMatchObject({ outcome: "extracted", blocks: [{ text: "Rotor torque is 12 Nm." }] });
    const held = await heldByExtraction();
    expect(held.reduce((sum, entry) => sum + entry.size, 0)).toBe(LIMIT);
    // A part with nothing in it still counts as present once the room is used up.
    expect(held.map((entry) => entry.name)).toContain("word/empty.xml");
  });

  it("refuses one byte more at capture as text_too_large, and the extractor counts the same", async () => {
    const bytes = await docxOf(LIMIT + 1);
    expect(await capture(bytes)).toMatchObject({ ok: false, outcome: "quarantined", reason: "text_too_large", contentSha256: null, notes: ["text_too_large"] });
    // A file captured before the limit existed: a visible failure, never part of a document.
    expect(await extractDocx(bytes)).toEqual({ outcome: "parse_failed", blocks: [], notes: ["text_too_large"] });
  });

  it("refuses an Excel file over the limit in both places, and counts relationship parts and any case", async () => {
    const half = LIMIT / 2;
    const bytes = await buildDeflatedZip([
      { name: "[Content_Types].xml", data: text(XLSX_TYPES) },
      { name: "xl/worksheets/sheet1.XML", data: padded(SHEET, half) },
      { name: "xl/worksheets/_rels/sheet1.xml.rels", data: padded("<Relationships/>", half) },
    ]);
    expect(await capture(bytes)).toMatchObject({ ok: false, reason: "text_too_large" });
    expect(await extractXlsx(bytes)).toEqual({ outcome: "parse_failed", cells: [], notes: ["text_too_large"] });
  });

  it("does not hold a large file's text while it finds out", async () => {
    // The part over the limit comes first; the parts after it are counted, not kept.
    await extractDocx(await buildDeflatedZip([types, { name: "word/a.xml", data: new Uint8Array(LIMIT + MiB) }, document, { name: "word/b.xml", data: new Uint8Array(MiB) }]));
    const returned = vi.mocked(pdf.inflateBounded).mock.calls.map((call) => call[1]);
    expect(returned).toHaveLength(2);
    expect(Math.max(...returned)).toBeLessThanOrEqual(LIMIT);
  });

  it("does not hold a stored part that passes the limit, nor a text part after it (#920 N3)", async () => {
    const bytes = zip.buildStoredZip([
      { name: "word/a.xml", body: "a" },
      { name: "word/big.xml", body: " ".repeat(LIMIT) },
      { name: "word/b.xml", body: "b" },
    ]);
    const read = await zip.scanZipEntries(bytes, MAX_DECOMPRESSED_BYTES, () => true);
    expect(read).toMatchObject({ ok: true, textTooLarge: true, names: ["word/a.xml", "word/big.xml", "word/b.xml"] });
    expect(read.ok && read.entries.map((entry) => entry.name)).toEqual(["word/a.xml"]);
  });

  it("leaves a ZIP that is not Word or Excel an unsupported type", async () => {
    const bytes = await buildDeflatedZip([{ name: "export.xml", data: new Uint8Array(LIMIT + 1) }]);
    expect(await capture(bytes)).toMatchObject({ ok: false, reason: "unsupported_type", notes: ["zip_not_ooxml"] });
  });
});

describe("a bomb is still a bomb (#614)", () => {
  it("whose one text part passes 64 MiB, at capture and in the extractor", async () => {
    const bytes = await syntheticOoxmlBomb("docx");
    expect(await capture(bytes)).toMatchObject({ ok: false, outcome: "quarantined", reason: "decompression_bomb" });
    expect(await extractDocx(bytes)).toMatchObject({ outcome: "bomb", notes: ["decompression_bomb"] });
  });

  it("whose text passes 16 MiB first and whose images then pass 64 MiB", async () => {
    const bytes = await docxOf(LIMIT + 1, [{ name: "word/media/image1.png", data: new Uint8Array(OOXML_BOMB_INFLATED_BYTES - LIMIT) }]);
    expect(await capture(bytes)).toMatchObject({ ok: false, reason: "decompression_bomb" });
    expect(await extractDocx(bytes)).toMatchObject({ outcome: "bomb", notes: ["decompression_bomb"] });
  });
});

describe("a declared size that lies (#614)", () => {
  const big = LIMIT + 1;

  it("too small is refused as a bomb, as it always was", async () => {
    const bytes = await buildDeflatedZip([types, document, { name: "word/styles.xml", data: new Uint8Array(big), declaredSize: 10 }]);
    expect(await capture(bytes)).toMatchObject({ ok: false, reason: "decompression_bomb" });
    expect(await extractDocx(bytes)).toMatchObject({ outcome: "bomb" });
  });

  it("too large does not count against the file: what inflates is what is counted", async () => {
    const bytes = await buildDeflatedZip([types, { ...document, declaredSize: 0xffffffff }]);
    expect(await capture(bytes)).toMatchObject({ ok: true, mediaType: DOCX_MEDIA });
    expect(await extractDocx(bytes)).toMatchObject({ outcome: "extracted", blocks: [{ text: "Rotor torque is 12 Nm." }] });
  });

  it("too large does not hide text over the limit", async () => {
    const bytes = await buildDeflatedZip([types, document, { name: "word/styles.xml", data: new Uint8Array(big), declaredSize: 0xffffffff }]);
    expect(await capture(bytes)).toMatchObject({ ok: false, reason: "text_too_large" });
    expect(await extractDocx(bytes)).toMatchObject({ outcome: "parse_failed", notes: ["text_too_large"] });
  });

  it("of nothing on a stored part is not believed either", async () => {
    const bytes = zip.buildStoredZip([
      { name: "[Content_Types].xml", body: XLSX_TYPES },
      { name: "xl/worksheets/sheet1.xml", body: SHEET + " ".repeat(LIMIT) },
    ]);
    // Zero the inflated size of the second directory record; its stored bytes are all still there.
    const at = Buffer.from(bytes.buffer).lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    new DataView(bytes.buffer).setUint32(at + 24, 0, true);
    expect(await capture(bytes)).toMatchObject({ ok: false, reason: "text_too_large" });
    expect(await extractXlsx(bytes)).toMatchObject({ outcome: "parse_failed", notes: ["text_too_large"] });
  });
});

it("an Excel file at the limit has the Excel type at capture", async () => {
  const typesPart = text(XLSX_TYPES);
  const bytes = await buildDeflatedZip([{ name: "[Content_Types].xml", data: typesPart }, { name: "xl/worksheets/sheet1.xml", data: padded(SHEET, LIMIT - typesPart.length) }]);
  expect(await capture(bytes)).toMatchObject({ ok: true, mediaType: XLSX_MEDIA });
});
