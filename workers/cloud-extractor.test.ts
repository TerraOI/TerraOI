import { describe, expect, it } from "vitest";

import { IngestionJobPayload } from "@/contracts/ingestion-job";
import {
  buildDeflatedZip,
  buildSyntheticPdf,
  syntheticOoxmlBomb,
  syntheticPngBytes,
  syntheticZipBytes,
} from "@/platform/knowledge/fixtures";
import { buildStoredZip } from "@/platform/knowledge/ooxml-zip";

import { createCloudExtractor } from "./cloud-extractor";
import { artifactSetRejection, type ArtifactInput } from "./ocr-pull";
import { createDefaultIndexChunker } from "./scheduled";

const BASE_PAYLOAD = IngestionJobPayload.parse({
  jobId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  organisationId: "11111111-1111-4111-8111-111111111111",
  sourceVersionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  stage: "extract",
  executor: "cloud_worker",
  dataClass: "internal",
  parserGeneration: "p1",
  indexGeneration: 1,
  attempt: 1,
  issuedAt: "2026-11-21T20:00:00.000Z",
});

const DOCX_TYPES = `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;

function documentXml(body: string): string {
  return `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;
}

function syntheticDocx(paragraphs: string[]): Uint8Array {
  const body = paragraphs
    .map((text, i) => {
      if (i === 0) {
        return `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
      }
      return `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
    })
    .join("");
  return buildStoredZip([
    { name: "[Content_Types].xml", body: DOCX_TYPES },
    { name: "word/document.xml", body: documentXml(body) },
  ]);
}

function syntheticXlsx(): Uint8Array {
  const shared = `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2" uniqueCount="2"><si><t>Payload capacity</t></si><si><t>120 kg</t></si></sst>`;
  const sheet = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
    <row r="1"><c r="B1" t="s"><v>0</v></c></row>
    <row r="7"><c r="B7" t="s"><v>1</v></c><c r="C7"><f>A1+A2</f><v>42</v></c></row>
  </sheetData></worksheet>`;
  const contentTypes = `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>`;
  return buildStoredZip([
    { name: "[Content_Types].xml", body: contentTypes },
    { name: "xl/sharedStrings.xml", body: shared },
    { name: "xl/worksheets/sheet1.xml", body: sheet },
  ]);
}

describe("createCloudExtractor (T-211 × T-212)", () => {
  const extractor = createCloudExtractor();

  it("extracts a digital PDF into page-located artifacts", async () => {
    const bytes = await buildSyntheticPdf({
      pages: [
        {
          lines: [
            "Payload capacity stays under 120 kg on pad Alpha during the pre-flight check.",
          ],
        },
      ],
    });
    const result = await extractor.extract({ payload: BASE_PAYLOAD, bytes });
    expect(result.outcome).toBe("extracted");
    if (result.outcome !== "extracted") return;
    expect(result.artifacts.length).toBeGreaterThan(0);
    expect(result.artifacts[0]?.locator).toMatchObject({ page: 1 });
    expect(result.artifacts[0]?.bodyText).toContain("120 kg");
  });

  it("a NUL in a PDF string reaches the artifact as U+FFFD, never as U+0000 (T-212)", async () => {
    // The fixture writes the NUL as a `\000` escape. Postgres `text`/`jsonb` reject U+0000, so one
    // in `body_text` would fail the whole parse-job completion.
    const bytes = await buildSyntheticPdf({
      pages: [
        {
          lines: [
            "Payload capacity stays under 120\u0000kg on pad Alpha during the pre-flight check.",
          ],
        },
      ],
    });
    const result = await extractor.extract({ payload: BASE_PAYLOAD, bytes });
    expect(result.outcome).toBe("extracted");
    if (result.outcome !== "extracted") return;
    expect(result.artifacts[0]?.bodyText).toContain("120�kg");
    expect(JSON.stringify(result.artifacts)).not.toContain("\\u0000");
  });

  it("an Identity-H PDF whose glyph ids decode to NULs goes to the local box, not into body_text (T-212)", async () => {
    // 2-byte glyph ids `00xx`, with no CMap decoding here: every other character was U+0000. That
    // must not become an `extracted` artifact of U+FFFD and control characters.
    const hello = "<002B0048004F004F0052000300370048005600570003002B0048004F004F0052>";
    const content = `BT /F1 12 Tf 72 720 Td ${hello} Tj T* ${hello} Tj T* ${hello} Tj ET`;
    const result = await extractor.extract({
      payload: BASE_PAYLOAD,
      bytes: await buildSyntheticPdf({ pages: [{ content }] }),
    });
    // Retarget notes are not persisted, so the reason itself must say why: undecoded glyph codes,
    // not a missing text layer.
    expect(result).toMatchObject({ outcome: "needs_local_box", reason: "replacement_ratio_high" });
    expect(result.notes).toContain("undecoded_glyph_codes");
  });

  it("a PDF with one page behind an undecodable filter retargets whole as unsupported_filter (T-212)", async () => {
    const good = "Payload capacity stays under 120 kg on pad Alpha during the pre-flight check.";
    const bytes = await buildSyntheticPdf({
      pages: [{ lines: [good] }, { filters: ["LZWDecode"], lines: [good] }, { lines: [good] }],
    });
    const result = await extractor.extract({ payload: BASE_PAYLOAD, bytes });
    expect(result).toMatchObject({ outcome: "needs_local_box", reason: "unsupported_filter" });
    expect(result.notes).toContain("unsupported_filter_lzwdecode");
  });

  it("a PDF shown with a /Type0 font retargets as replacement_ratio_high (T-212)", async () => {
    const pdf = await buildSyntheticPdf({
      pages: [{ lines: ["Payload capacity stays under 120 kg on pad Alpha during the pre-flight check."] }],
    });
    const bytes = new TextEncoder().encode(
      Array.from(pdf, (b) => String.fromCharCode(b)).join("").replace("/Subtype /Type1", "/Subtype /Type0"),
    );
    const result = await extractor.extract({ payload: BASE_PAYLOAD, bytes });
    expect(result).toMatchObject({ outcome: "needs_local_box", reason: "replacement_ratio_high" });
    expect(result.notes).toContain("composite_font_type0");
  });

  it("extracts DOCX with a section locator and no organisation field", async () => {
    const bytes = syntheticDocx(["3.2 Compass check", "Calibrate within 2 m of the pad."]);
    const result = await extractor.extract({ payload: BASE_PAYLOAD, bytes });
    expect(result.outcome).toBe("extracted");
    if (result.outcome !== "extracted") return;
    expect(result.artifacts.some((a) => a.bodyText.includes("2 m"))).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/organisation|organization/i);
  });

  it("retargets a PNG to the local box", async () => {
    const result = await extractor.extract({ payload: BASE_PAYLOAD, bytes: syntheticPngBytes() });
    expect(result).toMatchObject({
      outcome: "needs_local_box",
      reason: "unsupported_filter",
    });
  });

  it("refuses an empty object as unsupported", async () => {
    const result = await extractor.extract({ payload: BASE_PAYLOAD, bytes: new Uint8Array() });
    expect(result).toMatchObject({
      outcome: "unsupported",
      reason: "unsupported_document",
    });
  });

  it("extracts XLSX with a sheet!cell locator under its header", async () => {
    const result = await extractor.extract({ payload: BASE_PAYLOAD, bytes: syntheticXlsx() });
    expect(result.outcome).toBe("extracted");
    if (result.outcome !== "extracted") return;
    const cell = result.artifacts.find((a) => a.bodyText === "120 kg");
    expect(cell?.locator).toEqual({ table: expect.stringContaining("Sheet1!B7") });
    expect(String(cell?.locator?.table)).toContain("Payload capacity");
    expect(result.notes).toContain("formula_cached_value_only");
  });

  it("extracts both sheets of a workbook, each cell under its own sheet name and header (#464)", async () => {
    const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    const inline = (ref: string, text: string) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;
    const sheet = (header: string, value: string) =>
      `<worksheet xmlns="${MAIN}"><sheetData><row r="1">${inline("B1", header)}</row><row r="2">${inline("B2", value)}</row></sheetData></worksheet>`;
    const bytes = buildStoredZip([
      { name: "[Content_Types].xml", body: "<Types/>" },
      {
        name: "xl/workbook.xml",
        body: `<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets><sheet name="Payload" sheetId="1" r:id="rId1"/><sheet name="Range" sheetId="2" r:id="rId2"/></sheets></workbook>`,
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        body: `<Relationships><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`,
      },
      { name: "xl/worksheets/sheet1.xml", body: sheet("Capacity", "120 kg") },
      { name: "xl/worksheets/sheet2.xml", body: sheet("Distance", "40 km") },
    ]);
    const result = await extractor.extract({ payload: BASE_PAYLOAD, bytes });
    expect(result.outcome).toBe("extracted");
    if (result.outcome !== "extracted") return;
    expect(result.artifacts.map((a) => [a.artifactIndex, a.locator?.table, a.bodyText])).toEqual([
      [0, "Payload!B1 under header Capacity", "Capacity"],
      [1, "Payload!B2 under header Capacity", "120 kg"],
      [2, "Range!B1 under header Distance", "Distance"],
      [3, "Range!B2 under header Distance", "40 km"],
    ]);
    expect(result.notes).toEqual([]);
  });

  // A corrupt DOCX never becomes an empty "successful" source: each failure is `unsupported`
  // with its own safe note. The loop persists only the reason code (`abortWith`, ocr-pull.ts).
  it.each([
    ["a bad zip", () => syntheticZipBytes(), "malformed_zip"],
    [
      "a package without word/document.xml",
      () => buildStoredZip([{ name: "[Content_Types].xml", body: DOCX_TYPES }]),
      "missing_document_xml",
    ],
    [
      "a document with no text runs",
      () =>
        buildStoredZip([
          { name: "[Content_Types].xml", body: DOCX_TYPES },
          { name: "word/document.xml", body: documentXml(`<w:p><w:r><w:t></w:t></w:r></w:p>`) },
        ]),
      "no_text_runs",
    ],
  ])("refuses a corrupt DOCX (%s) as unsupported with a named note", async (_label, build, note) => {
    const result = await extractor.extract({ payload: BASE_PAYLOAD, bytes: build() });
    expect(result).toMatchObject({ outcome: "unsupported", reason: "unsupported_document" });
    expect(result.notes).toContain(note);
    expect(result).not.toHaveProperty("artifacts");
  });

  it.each(["docx", "xlsx"] as const)(
    "refuses a %s decompression bomb as unsupported with decompression_bomb",
    async (kind) => {
      const result = await extractor.extract({
        payload: BASE_PAYLOAD,
        bytes: await syntheticOoxmlBomb(kind),
      });
      expect(result).toMatchObject({ outcome: "unsupported", reason: "unsupported_document" });
      expect(result.notes).toContain("decompression_bomb");
    },
  );

  it("refuses an office file with more than 16 MiB of text, captured before the limit, as unsupported (#614)", async () => {
    const bytes = await buildDeflatedZip([
      { name: "[Content_Types].xml", data: new TextEncoder().encode(DOCX_TYPES) },
      { name: "word/document.xml", data: new Uint8Array(16 * 1024 * 1024).fill(0x20) },
    ]);
    const result = await extractor.extract({ payload: BASE_PAYLOAD, bytes });
    expect(result).toEqual({ outcome: "unsupported", reason: "unsupported_document", notes: ["text_too_large"] });
  }, 30_000);

  it("sends a PDF with a page stream over 16 MiB to the box, with no pages (#614)", async () => {
    const content = `BT /F1 12 Tf 72 720 Td (${"Synthetic page text. ".repeat(10)}) Tj ET`.padEnd(16 * 1024 * 1024 + 1, " ");
    const result = await extractor.extract({ payload: BASE_PAYLOAD, bytes: await buildSyntheticPdf({ pages: [{ content, compressed: true }] }) });
    expect(result).toEqual({ outcome: "needs_local_box", reason: "no_text_layer", notes: ["page_stream_too_large", "no_text_layer"] });
  }, 30_000);

  it("retargets a PDF whose text layer is too sparse to trust as too_few_chars", async () => {
    // Below MIN_CHARS_PER_PAGE (40) non-whitespace characters on its one page.
    const bytes = await buildSyntheticPdf({ pages: [{ lines: ["Pad A"] }] });
    const result = await extractor.extract({ payload: BASE_PAYLOAD, bytes });
    expect(result).toMatchObject({ outcome: "needs_local_box", reason: "too_few_chars" });
  });

  it("retargets a PDF past the page budget as over_page_count", async () => {
    // DEFAULT_EXTRACTION_LIMITS.maxPages is 200; the parser refuses more instead of truncating.
    const pages = Array.from({ length: 201 }, (_, i) => ({
      lines: [`Page ${i + 1}: payload capacity stays under 120 kg on pad Alpha.`],
    }));
    const result = await extractor.extract({
      payload: BASE_PAYLOAD,
      bytes: await buildSyntheticPdf({ pages }),
    });
    expect(result).toMatchObject({ outcome: "needs_local_box", reason: "over_page_count" });
    expect(result.notes).toContain("page_budget_exceeded");
  });

  it.each([
    ["over the text budget", Array.from({ length: 11 }, () => 95_000)],
    ["with one page over 100,000 characters", [80, 100_001, 80]],
  ])("retargets a PDF %s as parse_failed, with no text (#865)", async (_label, sizes) => {
    const pages = sizes.map((size) => ({ lines: ["x".repeat(size)], compressed: true }));
    const result = await extractor.extract({ payload: BASE_PAYLOAD, bytes: await buildSyntheticPdf({ pages }) });
    expect(result).toEqual({ outcome: "needs_local_box", reason: "parse_failed", notes: ["text_budget_exceeded"] });
  });

  it("a PDF whose text is drawn through a form goes to the local box (#651)", async () => {
    const line = "Payload capacity stays under 120 kg on pad Alpha during the pre-flight check.";
    const pdf = Array.from(await buildSyntheticPdf({ pages: [{ lines: [line] }, { content: "/Fm1 Do" }] }), (b) => String.fromCharCode(b)).join("");
    const text = `BT /F1 12 Tf (${line}) Tj ET`;
    const form = `50 0 obj\n<< /Type /XObject /Subtype /Form /Length ${text.length} >>\nstream\n${text}\nendstream\nendobj\ntrailer`;
    const result = await extractor.extract({ payload: BASE_PAYLOAD, bytes: new TextEncoder().encode(pdf.replace("trailer", form)) });
    expect(result).toEqual({ outcome: "needs_local_box", reason: "no_text_layer", notes: ["form_xobject_text", "no_text_layer"] });
  });

  it("a PDF whose words come out in pieces goes to the local box, with no text (#917)", async () => {
    const pieces = Array.from({ length: 100 }, (_, i) => ["Pa", "yl", "oa", "d"][i % 4]);
    const content = pieces.map((text, i) => `q 1 0 0 1 ${72 + i * 4} 720 cm BT /F1 12 Tf (${text}) Tj ET Q`).join("\n");
    const result = await extractor.extract({ payload: BASE_PAYLOAD, bytes: await buildSyntheticPdf({ pages: [{ content }] }) });
    expect(result).toEqual({ outcome: "needs_local_box", reason: "no_text_layer", notes: ["words_in_pieces", "no_text_layer"] });
  });

  // complete_parse_job_v1 and write_chunks_v1 each take 2,000 rows and 2,000,000 characters.
  it.each([
    ["lines that pack into chunks", 200, 70],
    ["lines too long to share a chunk", 200, 610],
    ["ten pages near the page limit, of such lines", 10, 610],
    ["200,000 characters and more, as before cut", 60, 99],
  ])("a full-size PDF of %s stays within what the job functions store, its last page whole (#865)", async (_label, count, width) => {
    const total = count === 60 ? 260_000 : 1_000_000;
    const perPage = Math.min(100_000, Math.floor(total / count)) - 2;
    const pages = Array.from({ length: count }, (_, page) => {
      const lines: string[] = [];
      for (let used = 0; used + width + 1 <= perPage; used += width + 1) lines.push(`p${page + 1} line ${lines.length + 1} `.padEnd(width, "x"));
      return { lines };
    });
    const result = await extractor.extract({ payload: BASE_PAYLOAD, bytes: await buildSyntheticPdf({ pages }) });
    if (result.outcome !== "extracted") throw new Error(JSON.stringify(result));
    expect(result.notes).toEqual([]);
    expect(artifactSetRejection(result.artifacts)).toBeUndefined();
    expect(result.artifacts.map((artifact) => artifact.bodyText)).toEqual(pages.map(({ lines }) => lines.join("\n")));
    const chunks = await createDefaultIndexChunker().chunk({
      sourceVersionId: BASE_PAYLOAD.sourceVersionId,
      parserGeneration: "p1",
      dataClass: "internal",
      artifacts: result.artifacts,
    });
    const characters = chunks.reduce((sum, chunk) => sum + chunk.text.length, 0);
    expect(characters).toBeGreaterThan(total * 0.85);
    expect(characters).toBeLessThanOrEqual(2_000_000);
    expect(chunks.length).toBeLessThanOrEqual(2_000);
    expect(chunks.at(-1)?.text).toContain(pages.at(-1)?.lines.at(-1));
  }, 30_000);
});

// #534: complete_parse_job_v1 stores at most 2,000 artifacts and write_chunks_v1 at most 2,000 chunks.
describe("office files over 2,000 cells or paragraphs extract and index (#534)", () => {
  const LIMIT = 2000;
  const COLUMNS = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"];

  async function extracted(bytes: Uint8Array): Promise<ArtifactInput[]> {
    const result = await createCloudExtractor().extract({ payload: BASE_PAYLOAD, bytes });
    if (result.outcome !== "extracted") throw new Error(JSON.stringify(result));
    expect(artifactSetRejection(result.artifacts)).toBeUndefined();
    return [...result.artifacts];
  }

  async function indexed(artifacts: readonly ArtifactInput[]) {
    const chunks = await createDefaultIndexChunker().chunk({
      sourceVersionId: BASE_PAYLOAD.sourceVersionId,
      parserGeneration: "p1",
      dataClass: "internal",
      artifacts,
    });
    expect(chunks.length).toBeLessThanOrEqual(LIMIT);
    return chunks;
  }

  /** `count` cells, ten to a row, row 1 being the headers; each value names its own cell. `tail` is XML after them. */
  function sheetOf(count: number, tail = "", moreSheets: { name: string; body: string }[] = []): { bytes: Uint8Array; cells: { column: string; row: number; value: string }[] } {
    const cells = Array.from({ length: count }, (_, i) => {
      const column = COLUMNS[i % 10] ?? "";
      const row = Math.floor(i / 10) + 1;
      return { column, row, value: row === 1 ? `Header ${column}` : `v-${column}${row}.` };
    });
    const rows: string[] = [];
    for (let i = 0; i < count; i += 10) {
      const inRow = cells.slice(i, i + 10);
      const xml = inRow.map((c) => `<c r="${c.column}${c.row}" t="inlineStr"><is><t>${c.value}</t></is></c>`).join("");
      rows.push(`<row r="${i / 10 + 1}">${xml}</row>`);
    }
    const bytes = buildStoredZip([
      { name: "[Content_Types].xml", body: "<Types/>" },
      { name: "xl/worksheets/sheet1.xml", body: `<worksheet><sheetData>${rows.join("")}${tail}</sheetData></worksheet>` },
      ...moreSheets,
    ]);
    return { bytes, cells };
  }

  it("keeps one artifact per cell at exactly 2,000 cells", async () => {
    const { bytes, cells } = sheetOf(LIMIT);
    const artifacts = await extracted(bytes);
    expect(artifacts).toEqual(
      cells.map((c, i) => ({
        artifactIndex: i,
        bodyText: c.value,
        locator: { table: `Sheet1!${c.column}${c.row} under header Header ${c.column}` },
        notes: ["workbook_sheet_list_missing"],
      })),
    );
    await indexed(artifacts);
  });

  it.each([LIMIT + 1, 12_000])("a sheet of %i cells keeps every cell under its header, in the range its chunk names", async (count) => {
    const { bytes, cells } = sheetOf(count);
    const chunks = await indexed(await extracted(bytes));
    const byRow = new Map<number, { text: string; header: string }>();
    for (const chunk of chunks) {
      const range = /^Sheet1!A(\d+):[A-J](\d+)$/.exec(chunk.table ?? "");
      expect(range, chunk.table).not.toBeNull();
      for (let row = Number(range?.[1]); row <= Number(range?.[2]); row += 1) {
        expect(byRow.has(row)).toBe(false);
        byRow.set(row, { text: chunk.text, header: chunk.text.split("\n")[0] ?? "" });
      }
    }
    const lost = cells.filter((c) => {
      const found = byRow.get(c.row);
      return !found?.text.includes(c.value) || !found.header.includes(`Header ${c.column}`);
    });
    expect(lost).toEqual([]);
  });

  // A cap that stops the extractor drops cells. Grouping must not turn that into a complete-looking source.
  describe("a workbook the extractor cut short", () => {
    async function extract(bytes: Uint8Array) {
      const result = await createCloudExtractor().extract({ payload: BASE_PAYLOAD, bytes });
      // A count, not the set, so a failure prints a few lines.
      return result.outcome === "extracted" ? { ...result, artifacts: result.artifacts.length } : result;
    }
    const refusedWith = (...notes: string[]) => ({
      outcome: "unsupported",
      reason: "unsupported_document",
      notes: ["workbook_sheet_list_missing", ...notes],
    });
    /** One step of the 1,000,000-element scan budget each, and no cell. */
    const SCANNED_OUT = "<row/>".repeat(1_000_000);
    const LAST_ROW = `<row r="9999"><c r="A9999"><v>1</v></c></row>`;

    it("extracts a workbook of exactly 50,000 cells, every cell kept", async () => {
      const { bytes, cells } = sheetOf(50_000);
      const artifacts = await extracted(bytes);
      const kept = new Set(artifacts.flatMap((a) => a.bodyText.split(/\s*[|\n]\s*/)));
      expect(cells.filter((c) => !kept.has(c.value))).toEqual([]);
      expect(artifacts.flatMap((a) => a.notes ?? [])).not.toContain("cell_cap_reached");
    }, 30_000);

    it("refuses a workbook of 50,001 cells and keeps the note", async () => {
      expect(await extract(sheetOf(50_001).bytes)).toEqual(refusedWith("cell_cap_reached"));
    }, 30_000);

    it("refuses a workbook over 2,000 cells whose scan budget ran out", async () => {
      expect(await extract(sheetOf(LIMIT + 1, SCANNED_OUT + LAST_ROW).bytes)).toEqual(refusedWith("scan_cap_reached"));
    }, 30_000);

    it("still accepts one at 2,000 cells, with the note on every artifact", async () => {
      const artifacts = await extracted(sheetOf(LIMIT, SCANNED_OUT + LAST_ROW).bytes);
      expect(artifacts).toHaveLength(LIMIT);
      expect(artifacts.every((a) => a.notes?.includes("scan_cap_reached"))).toBe(true);
    }, 30_000);

    it("refuses a workbook over 2,000 cells with sheets past the sheet cap", async () => {
      const more = Array.from({ length: 256 }, (_, i) => ({
        name: `xl/worksheets/sheet${i + 2}.xml`,
        body: `<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`,
      }));
      expect(await extract(sheetOf(LIMIT, "", more).bytes)).toEqual(refusedWith("sheet_cap_reached"));
    });

    it("refuses a workbook over 2,000 cells with a cell cut at the CDATA cap", async () => {
      const cut = `<row r="9999"><c r="A9999" t="inlineStr"><is><t>x</t><t>${"<![CDATA[y]]>".repeat(129)}</t></is></c></row>`;
      expect(await extract(sheetOf(LIMIT, cut).bytes)).toEqual(refusedWith("cdata_cap_reached"));
    });
  });

  const heading = (text: string) => `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
  const paragraph = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
  /** `count` blocks, a heading every `every` blocks; each text names its own section. */
  function docOf(count: number, every: number) {
    const blocks = Array.from({ length: count }, (_, i) => {
      const section = `Section ${Math.floor(i / every)}.`;
      return { section, heading: i % every === 0, text: i % every === 0 ? section : `Text ${i} of ${section}` };
    });
    const xml = documentXml(blocks.map((b) => (b.heading ? heading(b.text) : paragraph(b.text))).join(""));
    const bytes = buildStoredZip([
      { name: "[Content_Types].xml", body: DOCX_TYPES },
      { name: "word/document.xml", body: xml },
    ]);
    return { bytes, blocks };
  }

  it("keeps one artifact per paragraph at exactly 2,000 blocks", async () => {
    const { bytes, blocks } = docOf(LIMIT, 50);
    const artifacts = await extracted(bytes);
    expect(artifacts).toEqual(
      blocks.map((b, i) => ({ artifactIndex: i, bodyText: b.text, locator: { section: b.section } })),
    );
    await indexed(artifacts);
  });

  it.each([
    [LIMIT + 1, 50],
    [12_000, 40],
  ])("a document of %i blocks keeps every paragraph under its own section only", async (count, every) => {
    const { bytes, blocks } = docOf(count, every);
    const chunks = await indexed(await extracted(bytes));
    const lines = chunks.flatMap((chunk) => chunk.text.split("\n").map((text) => ({ section: chunk.section, text })));
    expect(lines).toEqual(blocks.map((b) => ({ section: b.section, text: b.text })));
  });
});
