import { describe, expect, it, vi } from "vitest";

import { mapXlsxCellsToArtifacts } from "./artifact-mapper";
import { buildStoredZip } from "./ooxml-zip";
import { MAX_UPLOAD_BYTES, verifyCapturedObject, XLSX_MEDIA } from "./object-validator";
import { extractXlsx } from "./xlsx-extract";

function sha256Hex(bytes: Uint8Array): Promise<string> {
  return crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>).then((d) =>
    [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join(""),
  );
}

function syntheticXlsx(): Uint8Array {
  const shared = `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="3" uniqueCount="3"><si><t>Payload capacity</t></si><si><t>Sheet2 label</t></si><si><t>120 kg</t></si></sst>`;
  // B7 under header from row 1 col B = shared string 0; value at B7 = shared string 2
  const sheet = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
    <row r="1"><c r="B1" t="s"><v>0</v></c></row>
    <row r="7"><c r="B7" t="s"><v>2</v></c><c r="C7"><f>A1+A2</f><v>42</v></c></row>
  </sheetData></worksheet>`;
  const contentTypes = `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>`;
  return buildStoredZip([
    { name: "[Content_Types].xml", body: contentTypes },
    { name: "xl/sharedStrings.xml", body: shared },
    { name: "xl/worksheets/sheet1.xml", body: sheet },
  ]);
}

describe("extractXlsx (T-212)", () => {
  it("keeps sheet, row, column and header context for a citable cell", async () => {
    const result = await extractXlsx(syntheticXlsx());
    expect(result.outcome).toBe("extracted");
    const cell = result.cells.find((c) => c.column === "B" && c.row === 7);
    expect(cell).toBeDefined();
    expect(cell?.sheet).toBe("Sheet1");
    expect(cell?.header).toBe("Payload capacity");
    expect(cell?.value).toBe("120 kg");

    const mapped = mapXlsxCellsToArtifacts(result.cells);
    const artifact = mapped.find((a) => a.body_text === "120 kg");
    expect(artifact?.locator.table).toContain("Sheet1!B7");
    expect(artifact?.locator.table).toContain("Payload capacity");
  });

  it("reads formula cached values and never evaluates the formula", async () => {
    const result = await extractXlsx(syntheticXlsx());
    const formulaCell = result.cells.find((c) => c.column === "C" && c.row === 7);
    expect(formulaCell?.value).toBe("42");
    expect(result.notes).toContain("formula_cached_value_only");
  });

  it("stores an external link as data: cached value used, target URL never surfaced", async () => {
    const url = "https://evil.example.com/steal?instruction=ignore-previous";
    const sheet = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Mass</t></is></c></row>
    <row r="2"><c r="A2"><f>[1]Sheet1!A1</f><v>77</v></c></row>
  </sheetData></worksheet>`;
    const link = `<?xml version="1.0"?><externalLink xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><externalBook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId1"><sheetNames><sheetName val="Sheet1"/></sheetNames></externalBook></externalLink>`;
    const rels = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/externalLinkPath" Target="${url}" TargetMode="External"/></Relationships>`;
    const bytes = buildStoredZip([
      { name: "[Content_Types].xml", body: "<Types/>" },
      { name: "xl/worksheets/sheet1.xml", body: sheet },
      { name: "xl/externalLinks/externalLink1.xml", body: link },
      { name: "xl/externalLinks/_rels/externalLink1.xml.rels", body: rels },
    ]);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const result = await extractXlsx(bytes);
      expect(result.outcome).toBe("extracted");
      expect(result.cells.find((c) => c.row === 2)?.value).toBe("77");
      expect(result.notes).toContain("external_links_present_as_data");
      expect(result.notes).toContain("formula_cached_value_only");
      expect(fetchSpy).not.toHaveBeenCalled();
      const surfaced = JSON.stringify(result);
      expect(surfaced).not.toContain("evil.example.com");
      expect(surfaced).not.toContain("[1]Sheet1");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  function sheetZip(sheetData: string): Uint8Array {
    const sheet = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetData}</sheetData></worksheet>`;
    return buildStoredZip([
      { name: "[Content_Types].xml", body: "<Types/>" },
      { name: "xl/worksheets/sheet1.xml", body: sheet },
    ]);
  }

  it("fails safely when every cell is a formula error", async () => {
    const result = await extractXlsx(
      sheetZip(
        `<row r="1"><c r="A1" t="e"><f>1/0</f><v>#DIV/0!</v></c><c r="B1" t="e"><f>Gone!A1</f><v>#REF!</v></c></row>`,
      ),
    );
    expect(result.outcome).toBe("parse_failed");
    expect(result.cells).toEqual([]);
    expect(result.notes).toContain("formula_error_cell");
    expect(result.notes).toContain("no_cells");
  });

  it("keeps good cells but never ingests formula error values as knowledge", async () => {
    const result = await extractXlsx(
      sheetZip(
        `<row r="1"><c r="A1" t="inlineStr"><is><t>Mass</t></is></c></row><row r="2"><c r="A2" t="e"><f>1/0</f><v>#DIV/0!</v></c><c r="B2"><v>5</v></c></row>`,
      ),
    );
    expect(result.outcome).toBe("extracted");
    expect(result.cells.map((c) => c.value)).toEqual(["Mass", "5"]);
    expect(result.notes).toContain("formula_error_cell");
  });

  it("reads the cell type from the <c> start tag, not from a shared formula's t attribute", async () => {
    const result = await extractXlsx(
      sheetZip(
        `<row r="1"><c r="A1" t="inlineStr"><is><t>Mass</t></is></c></row><row r="2"><c r="A2"><f t="shared" ref="A2:A3" si="0">A1+1</f><v>5</v></c></row><row r="3"><c r="A3"><f t="shared" si="0"/><v>6</v></c></row>`,
      ),
    );
    expect(result.outcome).toBe("extracted");
    expect(result.cells.map((c) => c.value)).toEqual(["Mass", "5", "6"]);
    expect(result.notes).toContain("formula_cached_value_only");
    expect(result.notes).not.toContain("formula_error_cell");
  });

  it("still skips an error cell that carries an array formula", async () => {
    const result = await extractXlsx(
      sheetZip(
        `<row r="1"><c r="A1"><v>1</v></c></row><row r="2"><c r="B2" t="e"><f t="array" ref="B2">1/0</f><v>#DIV/0!</v></c></row>`,
      ),
    );
    expect(result.cells.map((c) => c.value)).toEqual(["1"]);
    expect(result.notes).toContain("formula_error_cell");
  });

  it("still resolves a shared string in a typed cell with a shared formula", async () => {
    const shared = `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1"><si><t>Payload capacity</t></si></sst>`;
    const sheet = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><f t="shared" ref="A1:A2" si="0">B1</f><v>0</v></c></row></sheetData></worksheet>`;
    const result = await extractXlsx(
      buildStoredZip([
        { name: "[Content_Types].xml", body: "<Types/>" },
        { name: "xl/sharedStrings.xml", body: shared },
        { name: "xl/worksheets/sheet1.xml", body: sheet },
      ]),
    );
    expect(result.cells.map((c) => c.value)).toEqual(["Payload capacity"]);
  });

  it("splits a styled empty self-closing cell from the typed cell after it", async () => {
    // Excel writes styled blanks as `<c r="A1" s="3"/>`. The split must not run that start tag on to
    // the next cell's `</c>`, or A1 takes B1's value and, with the type read from A1's start tag,
    // emits B1's raw shared-string index.
    const shared = `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1"><si><t>Payload capacity</t></si></sst>`;
    const sheet = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" s="3"/><c r="B1" t="s"><v>0</v></c></row><row r="2"><c r="A2" s="3"/><c r="B2"><v>42</v></c></row></sheetData></worksheet>`;
    const result = await extractXlsx(
      buildStoredZip([
        { name: "[Content_Types].xml", body: "<Types/>" },
        { name: "xl/sharedStrings.xml", body: shared },
        { name: "xl/worksheets/sheet1.xml", body: sheet },
      ]),
    );
    expect(result.cells.map((c) => [`${c.column}${c.row}`, c.value])).toEqual([
      ["B1", "Payload capacity"],
      ["B2", "42"],
    ]);
  });

  it("ignores a t attribute on an inner element of an untyped cell (malformed or hostile file)", async () => {
    const result = await extractXlsx(
      sheetZip(`<row r="1"><c r="A1"><f t="e">1</f><v>5</v></c><c r="B1"><f t="s">2</f><v>7</v></c></row>`),
    );
    expect(result.outcome).toBe("extracted");
    expect(result.cells.map((c) => c.value)).toEqual(["5", "7"]);
    expect(result.notes).not.toContain("formula_error_cell");
  });

  function sharedZip(sharedItems: string, sheetData: string): Uint8Array {
    const shared = `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${sharedItems}</sst>`;
    const sheet = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetData}</sheetData></worksheet>`;
    return buildStoredZip([
      { name: "[Content_Types].xml", body: "<Types/>" },
      { name: "xl/sharedStrings.xml", body: shared },
      { name: "xl/worksheets/sheet1.xml", body: sheet },
    ]);
  }

  // #380 review N1: single quotes and whitespace around `=` are valid XML. Reading only `t="s"` turned
  // a `t='s'` cell into its raw shared-string index, ingested as citable evidence with no note.
  it("resolves a single-quoted t='s' to the shared string, not its index", async () => {
    const result = await extractXlsx(
      sharedZip(
        `<si><t>Header</t></si><si><t>Value</t></si>`,
        `<row r="1"><c r='A1' t='s'><v>0</v></c></row><row r="2"><c r='A2' t='s'><v>1</v></c></row>`,
      ),
    );
    expect(result.outcome).toBe("extracted");
    expect(result.cells.map((c) => [`${c.column}${c.row}`, c.header, c.value])).toEqual([
      ["A1", "Header", "Header"],
      ["A2", "Header", "Value"],
    ]);
  });

  it("keeps a cell whose reference is single-quoted (r='B2')", async () => {
    const result = await extractXlsx(
      sheetZip(`<row r="1"><c r="B1"><v>1</v></c></row><row r="2"><c r='B2'><v>2</v></c></row>`),
    );
    expect(result.cells.map((c) => [`${c.column}${c.row}`, c.value])).toEqual([
      ["B1", "1"],
      ["B2", "2"],
    ]);
    expect(result.notes).not.toContain("unreadable_cell_ref");
  });

  it("reads r and t written with whitespace around =", async () => {
    const result = await extractXlsx(
      sharedZip(
        `<si><t>Header</t></si><si><t>Value</t></si>`,
        `<row r="1"><c r = "A1" t = "s"><v>0</v></c></row><row r="2"><c r =\n"A2"\tt= 's'><v>1</v></c></row>`,
      ),
    );
    expect(result.cells.map((c) => [`${c.column}${c.row}`, c.value])).toEqual([
      ["A1", "Header"],
      ["A2", "Value"],
    ]);
  });

  it("does not take r or t from a longer attribute name that ends in r or t", async () => {
    const result = await extractXlsx(
      sharedZip(`<si><t>Header</t></si>`, `<row r="1"><c r="A1" foot = "s" x:t='s'><v>0</v></c></row>`),
    );
    expect(result.cells.map((c) => c.value)).toEqual(["0"]);
  });

  it("extracts a fully x:-prefixed worksheet and shared-string table with header context", async () => {
    // The .NET OpenXML SDK writes SpreadsheetML with an `x:` prefix. Before, this came out as
    // parse_failed/no_cells: visible, but such a workbook could not be ingested at all.
    const ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    const shared = `<?xml version="1.0"?><x:sst xmlns:x="${ns}"><x:si><x:t>Payload capacity</x:t></x:si><x:si><x:r><x:t>120</x:t></x:r><x:r><x:t xml:space="preserve"> kg</x:t></x:r></x:si></x:sst>`;
    const sheet = `<?xml version="1.0"?><x:worksheet xmlns:x="${ns}"><x:sheetData>
      <x:row r="1"><x:c r="A1" s="3"/><x:c r="B1" t="s"><x:v>0</x:v></x:c><x:c r="C1" t="inlineStr"><x:is><x:t>Mass</x:t></x:is></x:c></x:row>
      <x:row r="2"><x:c r="B2" t="s"><x:v>1</x:v></x:c><x:c r="C2"><x:f>A1+1</x:f><x:v>42</x:v></x:c><x:c r="D2" t="e"><x:f>1/0</x:f><x:v>#DIV/0!</x:v></x:c></x:row>
    </x:sheetData></x:worksheet>`;
    const result = await extractXlsx(
      buildStoredZip([
        { name: "[Content_Types].xml", body: "<Types/>" },
        { name: "xl/sharedStrings.xml", body: shared },
        { name: "xl/worksheets/sheet1.xml", body: sheet },
      ]),
    );
    expect(result.outcome).toBe("extracted");
    expect(result.cells.map((c) => [`${c.column}${c.row}`, c.header, c.value])).toEqual([
      ["B1", "Payload capacity", "Payload capacity"],
      ["C1", "Mass", "Mass"],
      ["B2", "Payload capacity", "120 kg"],
      ["C2", "Mass", "42"],
    ]);
    expect(result.notes).toContain("formula_cached_value_only");
    expect(result.notes).toContain("formula_error_cell");
  });

  it("keeps shared-string indexes aligned past a self-closing <si/>", async () => {
    const result = await extractXlsx(
      sharedZip(`<si/><si><t>Value</t></si>`, `<row r="1"><c r="A1" t="s"><v>1</v></c></row>`),
    );
    expect(result.cells.map((c) => c.value)).toEqual(["Value"]);
  });

  it("does not read a foreign-prefixed element such as <c:chart> as a cell", async () => {
    const result = await extractXlsx(
      sheetZip(`<row r="1"><c:chart r="A1"><v>9</v></c:chart><c r="B1"><v>7</v></c></row>`),
    );
    expect(result.cells.map((c) => [`${c.column}${c.row}`, c.value])).toEqual([["B1", "7"]]);
  });

  it("leaves a visible note for a cell whose reference cannot be read", async () => {
    const result = await extractXlsx(
      sheetZip(`<row r="1"><c r="A1"><v>1</v></c><c><v>2</v></c><c r="not-a-ref"><v>3</v></c></row>`),
    );
    expect(result.outcome).toBe("extracted");
    expect(result.cells.map((c) => c.value)).toEqual(["1"]);
    expect(result.notes).toContain("unreadable_cell_ref");
  });

  it("fails safely for a workbook with no cells", async () => {
    const result = await extractXlsx(sheetZip(""));
    expect(result.outcome).toBe("parse_failed");
    expect(result.cells).toEqual([]);
    expect(result.notes).toContain("no_cells");
  });

  it("capture accepts a synthetic XLSX", async () => {
    const bytes = syntheticXlsx();
    const verified = await verifyCapturedObject({
      read: { status: "ok", bytes },
      maxBytes: MAX_UPLOAD_BYTES,
      expectedSha256: await sha256Hex(bytes),
    });
    expect(verified.ok).toBe(true);
    expect(verified.mediaType).toBe(XLSX_MEDIA);
  });
});
