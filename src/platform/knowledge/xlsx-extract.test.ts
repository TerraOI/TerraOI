import { describe, expect, it, vi } from "vitest";

import { mapXlsxCellsToArtifacts } from "./artifact-mapper";
import { buildStoredZip } from "./ooxml-zip";
import { MAX_UPLOAD_BYTES, verifyCapturedObject, XLSX_MEDIA } from "./object-validator";
import { DEFAULT_XLSX_LIMITS, extractXlsx, MAX_SHEETS } from "./xlsx-extract";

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

  it("records macros as data: cells still extract and nothing of the macro reaches the output", async () => {
    const sheet = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Mass</t></is></c></row>
    <row r="2"><c r="A2"><v>5</v></c></row>
  </sheetData></worksheet>`;
    const bytes = buildStoredZip([
      { name: "[Content_Types].xml", body: "<Types/>" },
      { name: "xl/worksheets/sheet1.xml", body: sheet },
      { name: "xl/vbaProject.bin", body: 'Sub AutoOpen(): Shell "synthetic-macro-marker": End Sub' },
    ]);
    const result = await extractXlsx(bytes);
    expect(result.outcome).toBe("extracted");
    expect(result.notes).toContain("macro_package_present_as_data");
    expect(result.cells.map((c) => c.value)).toEqual(["Mass", "5"]);
    const surfaced = JSON.stringify(result);
    expect(surfaced).not.toContain("synthetic-macro-marker");
    expect(surfaced).not.toContain("AutoOpen");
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

const MAIN_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const REL_TYPE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

interface SheetSpec {
  /** Raw `name` attribute text, as written in workbook.xml (already XML-escaped). */
  name: string;
  target: string;
  type?: "worksheet" | "chartsheet" | "dialogsheet";
  state?: string;
  targetMode?: string;
}

function worksheetXml(sheetData: string): string {
  return `<?xml version="1.0"?><worksheet xmlns="${MAIN_NS}"><sheetData>${sheetData}</sheetData></worksheet>`;
}

/** A workbook with xl/workbook.xml + its rels; `parts` are the zip parts the rels may point at. */
function workbookZip(
  sheets: SheetSpec[],
  parts: Record<string, string>,
  shared?: string,
  workbookPr = "",
): Uint8Array {
  const sheetEls = sheets
    .map(
      (s, i) =>
        `<sheet name="${s.name}" sheetId="${i + 1}"${s.state ? ` state="${s.state}"` : ""} r:id="rId${i + 1}"/>`,
    )
    .join("");
  const workbook = `<?xml version="1.0"?><workbook xmlns="${MAIN_NS}" xmlns:r="${REL_NS}">${workbookPr}<sheets>${sheetEls}</sheets></workbook>`;
  const relEls = sheets
    .map(
      (s, i) =>
        `<Relationship Id="rId${i + 1}" Type="${REL_TYPE}/${s.type ?? "worksheet"}" Target="${s.target}"${s.targetMode ? ` TargetMode="${s.targetMode}"` : ""}/>`,
    )
    .join("");
  const rels = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relEls}</Relationships>`;
  return buildStoredZip([
    { name: "[Content_Types].xml", body: "<Types/>" },
    { name: "xl/workbook.xml", body: workbook },
    { name: "xl/_rels/workbook.xml.rels", body: rels },
    ...(shared === undefined
      ? []
      : [{ name: "xl/sharedStrings.xml", body: `<?xml version="1.0"?><sst xmlns="${MAIN_NS}">${shared}</sst>` }]),
    ...Object.entries(parts).map(([name, body]) => ({ name, body })),
  ]);
}

function sharedSheetZip(sharedItems: string, sheetData: string): Uint8Array {
  return buildStoredZip([
    { name: "[Content_Types].xml", body: "<Types/>" },
    { name: "xl/sharedStrings.xml", body: `<?xml version="1.0"?><sst xmlns="${MAIN_NS}">${sharedItems}</sst>` },
    { name: "xl/worksheets/sheet1.xml", body: worksheetXml(sheetData) },
  ]);
}

describe("extractXlsx: every worksheet, named from workbook.xml (T-212)", () => {
  it("cites Sheet2!B7 under header Payload capacity, with a header map per sheet", async () => {
    const result = await extractXlsx(
      workbookZip(
        [
          { name: "Sheet1", target: "worksheets/sheet1.xml" },
          { name: "Sheet2", target: "worksheets/sheet2.xml" },
        ],
        {
          "xl/worksheets/sheet1.xml": worksheetXml(
            `<row r="1"><c r="B1" t="inlineStr"><is><t>Model</t></is></c></row><row r="2"><c r="B2" t="inlineStr"><is><t>M300</t></is></c></row>`,
          ),
          "xl/worksheets/sheet2.xml": worksheetXml(
            `<row r="1"><c r="B1" t="s"><v>0</v></c><c r="C1" t="s"><v>2</v></c></row><row r="7"><c r="B7" t="s"><v>1</v></c></row>`,
          ),
        },
        `<si><t>Payload capacity</t></si><si><t>2.7 kg</t></si><si><t>Range</t></si>`,
      ),
    );
    expect(result.outcome).toBe("extracted");
    expect(result.cells.map((c) => [`${c.sheet}!${c.column}${c.row}`, c.header, c.value])).toEqual([
      ["Sheet1!B1", "Model", "Model"],
      ["Sheet1!B2", "Model", "M300"],
      ["Sheet2!B1", "Payload capacity", "Payload capacity"],
      ["Sheet2!C1", "Range", "Range"],
      ["Sheet2!B7", "Payload capacity", "2.7 kg"],
    ]);

    const artifact = mapXlsxCellsToArtifacts(result.cells).find((a) => a.body_text === "2.7 kg");
    expect(artifact?.locator.table).toContain("Sheet2!B7");
    expect(artifact?.locator.table).toContain("Payload capacity");
  });

  it("does not carry a header from one sheet onto a later sheet that has no header row", async () => {
    const result = await extractXlsx(
      workbookZip(
        [
          { name: "Specs", target: "worksheets/sheet1.xml" },
          { name: "Raw", target: "worksheets/sheet2.xml" },
        ],
        {
          "xl/worksheets/sheet1.xml": worksheetXml(
            `<row r="1"><c r="B1" t="inlineStr"><is><t>Payload capacity</t></is></c></row><row r="2"><c r="B2"><v>2.7</v></c></row>`,
          ),
          "xl/worksheets/sheet2.xml": worksheetXml(`<row r="7"><c r="B7"><v>99</v></c></row>`),
        },
      ),
    );
    expect(result.cells.map((c) => [`${c.sheet}!${c.column}${c.row}`, c.header, c.value])).toEqual([
      ["Specs!B1", "Payload capacity", "Payload capacity"],
      ["Specs!B2", "Payload capacity", "2.7"],
      ["Raw!B7", null, "99"],
    ]);
  });

  it("uses the real (renamed, decoded) sheet name and walks sheets in workbook order, not part order", async () => {
    const result = await extractXlsx(
      workbookZip(
        [
          { name: "Flight &amp; Payload", target: "worksheets/sheet2.xml" },
          { name: "Notes", target: "worksheets/sheet1.xml" },
        ],
        {
          "xl/worksheets/sheet1.xml": worksheetXml(`<row r="1"><c r="A1"><v>1</v></c></row>`),
          "xl/worksheets/sheet2.xml": worksheetXml(`<row r="1"><c r="A1"><v>2</v></c></row>`),
        },
      ),
    );
    expect(result.cells.map((c) => [c.sheet, c.value])).toEqual([
      ["Flight & Payload", "2"],
      ["Notes", "1"],
    ]);
    expect(result.notes).not.toContain("workbook_sheet_list_missing");
  });

  it("reads an x:-prefixed workbook whose relationship prefix is not r:", async () => {
    const workbook = `<?xml version="1.0"?><x:workbook xmlns:x="${MAIN_NS}" xmlns:rel="${REL_NS}"><x:sheets><x:sheet name='Ops' sheetId='1' rel:id='rId7'/></x:sheets></x:workbook>`;
    const rels = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId7" Type="${REL_TYPE}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;
    const result = await extractXlsx(
      buildStoredZip([
        { name: "[Content_Types].xml", body: "<Types/>" },
        { name: "xl/workbook.xml", body: workbook },
        { name: "xl/_rels/workbook.xml.rels", body: rels },
        { name: "xl/worksheets/sheet1.xml", body: worksheetXml(`<row r="1"><c r="A1"><v>3</v></c></row>`) },
      ]),
    );
    expect(result.cells.map((c) => [c.sheet, c.value])).toEqual([["Ops", "3"]]);
  });

  it("accepts a package-absolute target under xl/ (as openpyxl writes it)", async () => {
    const result = await extractXlsx(
      workbookZip([{ name: "Data", target: "/xl/worksheets/sheet1.xml" }], {
        "xl/worksheets/sheet1.xml": worksheetXml(`<row r="1"><c r="A1"><v>4</v></c></row>`),
      }),
    );
    expect(result.cells.map((c) => [c.sheet, c.value])).toEqual([["Data", "4"]]);
  });

  it.each([
    ["a '..' target that leaves xl/", "../docProps/leak.xml", undefined],
    ["a '..' segment inside the path", "worksheets/../../docProps/leak.xml", undefined],
    ["an absolute target outside xl/", "/docProps/leak.xml", undefined],
    ["an external target", "https://evil.example.com/docProps/leak.xml", "External"],
    ["an external-mode target that looks local", "worksheets/sheet1.xml", "External"],
    ["a URI scheme without TargetMode", "file:///docProps/leak.xml", undefined],
    ["an opaque URI without TargetMode", "urn:docProps:leak.xml", undefined],
    ["a backslash path", "..\\docProps\\leak.xml", undefined],
    ["an empty segment", "worksheets//sheet1.xml", undefined],
  ])("refuses %s and still extracts the safe sheet", async (_label, target, targetMode) => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const result = await extractXlsx(
        workbookZip(
          [
            { name: "Safe", target: "worksheets/sheet1.xml" },
            { name: "Escape", target, targetMode },
          ],
          {
            "xl/worksheets/sheet1.xml": worksheetXml(`<row r="1"><c r="A1"><v>5</v></c></row>`),
            "docProps/leak.xml": worksheetXml(`<row r="1"><c r="A1"><v>LEAKED</v></c></row>`),
          },
        ),
      );
      expect(result.outcome).toBe("extracted");
      expect(result.cells.map((c) => [c.sheet, c.value])).toEqual([["Safe", "5"]]);
      expect(result.notes).toContain("sheet_part_refused");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("notes a sheet whose part is missing, and fails when no sheet resolves", async () => {
    const result = await extractXlsx(
      workbookZip([{ name: "Gone", target: "worksheets/sheet9.xml" }], {
        "xl/worksheets/sheet1.xml": worksheetXml(`<row r="1"><c r="A1"><v>6</v></c></row>`),
      }),
    );
    expect(result.outcome).toBe("parse_failed");
    expect(result.cells).toEqual([]);
    expect(result.notes).toContain("sheet_part_missing");
    expect(result.notes).toContain("no_worksheet");
  });

  it.each([
    // The ZIP reader holds only .xml and .rels parts (#614), so this one is in the file and not read.
    ["whose part name does not end in .xml", "worksheets/sheet2.dat", "xl/worksheets/sheet2.dat"],
    ["whose part is not in the file", "worksheets/sheet2.xml", "xl/worksheets/sheet3.xml"],
  ])("refuses the whole file for a listed worksheet %s, never the other sheets alone (#920 N1)", async (_label, target, part) => {
    const row = (value: string) => worksheetXml(`<row r="1"><c r="A1"><v>${value}</v></c></row>`);
    const result = await extractXlsx(
      workbookZip(
        [
          { name: "First", target: "worksheets/sheet1.xml" },
          { name: "Second", target },
        ],
        { "xl/worksheets/sheet1.xml": row("1"), [part]: row("2") },
      ),
    );
    expect(result).toEqual({ outcome: "parse_failed", cells: [], notes: ["sheet_part_missing"] });
  });

  it("an empty second sheet does not fail the first", async () => {
    const result = await extractXlsx(
      workbookZip(
        [
          { name: "Specs", target: "worksheets/sheet1.xml" },
          { name: "Blank", target: "worksheets/sheet2.xml" },
        ],
        {
          "xl/worksheets/sheet1.xml": worksheetXml(`<row r="1"><c r="A1"><v>7</v></c></row>`),
          "xl/worksheets/sheet2.xml": worksheetXml(""),
        },
      ),
    );
    expect(result.outcome).toBe("extracted");
    expect(result.cells.map((c) => [c.sheet, c.value])).toEqual([["Specs", "7"]]);
  });

  it("skips chart and dialog sheets with a note, and extracts a hidden sheet as data with a note", async () => {
    const result = await extractXlsx(
      workbookZip(
        [
          { name: "Chart1", target: "chartsheets/sheet1.xml", type: "chartsheet" },
          { name: "Dialog1", target: "dialogsheets/sheet1.xml", type: "dialogsheet" },
          { name: "Hidden", target: "worksheets/sheet1.xml", state: "hidden" },
          { name: "VeryHidden", target: "worksheets/sheet2.xml", state: "veryHidden" },
        ],
        {
          "xl/chartsheets/sheet1.xml": worksheetXml(`<row r="1"><c r="A1"><v>chart</v></c></row>`),
          "xl/dialogsheets/sheet1.xml": worksheetXml(`<row r="1"><c r="A1"><v>dialog</v></c></row>`),
          "xl/worksheets/sheet1.xml": worksheetXml(`<row r="1"><c r="A1"><v>8</v></c></row>`),
          "xl/worksheets/sheet2.xml": worksheetXml(`<row r="1"><c r="A1"><v>9</v></c></row>`),
        },
      ),
    );
    expect(result.cells.map((c) => [c.sheet, c.value])).toEqual([
      ["Hidden", "8"],
      ["VeryHidden", "9"],
    ]);
    expect(result.notes).toEqual(
      expect.arrayContaining(["chartsheet_skipped", "dialogsheet_skipped", "hidden_sheet_extracted_as_data"]),
    );
  });

  it("replaces control characters in a sheet name and caps it at 31 characters with a note", async () => {
    const result = await extractXlsx(
      workbookZip(
        [
          { name: "Payload&#10;capacity &amp; range per airframe type", target: "worksheets/sheet1.xml" },
          { name: "&#9;", target: "worksheets/sheet2.xml" },
        ],
        {
          "xl/worksheets/sheet1.xml": worksheetXml(`<row r="1"><c r="A1"><v>1</v></c></row>`),
          "xl/worksheets/sheet2.xml": worksheetXml(`<row r="1"><c r="A1"><v>2</v></c></row>`),
        },
      ),
    );
    expect(result.cells.map((c) => c.sheet)).toEqual(["Payload capacity & range per ai", "Sheet2"]);
    expect(result.notes).toEqual(expect.arrayContaining(["sheet_name_truncated", "sheet_name_missing"]));
  });

  it.each([
    ["a real name wins over an earlier position fallback", ["&#9;", "Sheet1"], ["Sheet1 (2)", "Sheet1"]],
    [
      "names that are equal once cut to 31 characters",
      [`${"L".repeat(31)}-one`, `${"L".repeat(31)}-two`, "L".repeat(31)],
      [`${"L".repeat(27)} (2)`, `${"L".repeat(27)} (3)`, "L".repeat(31)],
    ],
    ["a suffix that is itself a real name", ["Data", "Data", "Data (2)"], ["Data", "Data (3)", "Data (2)"]],
    ["names Excel treats as equal", ["Data", "DATA"], ["Data", "DATA (2)"]],
  ])("gives every sheet its own name: %s", async (_, names, expected) => {
    const result = await extractXlsx(
      workbookZip(
        names.map((name, i) => ({ name, target: `worksheets/sheet${i + 1}.xml` })),
        Object.fromEntries(
          names.map((_name, i) => [
            `xl/worksheets/sheet${i + 1}.xml`,
            worksheetXml(`<row r="1"><c r="A1"><v>${i}</v></c></row>`),
          ]),
        ),
      ),
    );
    expect(result.cells.map((c) => [c.sheet, c.value])).toEqual(expected.map((name, i) => [name, String(i)]));
    expect(result.notes).toContain("sheet_name_deduplicated");
  });

  it("gives fallback sheets with one number their own names", async () => {
    const result = await extractXlsx(
      buildStoredZip([
        { name: "[Content_Types].xml", body: "<Types/>" },
        { name: "xl/worksheets/sheet1.xml", body: worksheetXml(`<row r="1"><c r="A1"><v>1</v></c></row>`) },
        { name: "xl/worksheets/sheet01.xml", body: worksheetXml(`<row r="1"><c r="A1"><v>2</v></c></row>`) },
      ]),
    );
    expect(result.cells.map((c) => [c.sheet, c.value])).toEqual([
      ["Sheet1", "1"],
      ["Sheet1 (2)", "2"],
    ]);
    expect(result.notes).toContain("sheet_name_deduplicated");
  });

  it("falls back to every worksheet part, with a note, when workbook.xml is absent", async () => {
    const result = await extractXlsx(
      buildStoredZip([
        { name: "[Content_Types].xml", body: "<Types/>" },
        { name: "xl/worksheets/sheet10.xml", body: worksheetXml(`<row r="1"><c r="A1"><v>10</v></c></row>`) },
        { name: "xl/worksheets/sheet2.xml", body: worksheetXml(`<row r="1"><c r="A1"><v>2</v></c></row>`) },
      ]),
    );
    expect(result.cells.map((c) => [c.sheet, c.value])).toEqual([
      ["Sheet2", "2"],
      ["Sheet10", "10"],
    ]);
    expect(result.notes).toContain("workbook_sheet_list_missing");
  });

  it("stops at the total cell cap across sheets and says so", async () => {
    const result = await extractXlsx(
      workbookZip(
        [
          { name: "A", target: "worksheets/sheet1.xml" },
          { name: "B", target: "worksheets/sheet2.xml" },
        ],
        {
          "xl/worksheets/sheet1.xml": worksheetXml(`<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c></row>`),
          "xl/worksheets/sheet2.xml": worksheetXml(`<row r="1"><c r="A1"><v>3</v></c><c r="B1"><v>4</v></c></row>`),
        },
      ),
      { maxCells: 3 },
    );
    expect(result.outcome).toBe("extracted");
    expect(result.cells.map((c) => [c.sheet, c.value])).toEqual([
      ["A", "1"],
      ["A", "2"],
      ["B", "3"],
    ]);
    expect(result.notes).toContain("cell_cap_reached");
  });

  it("has a finite default total cell cap", () => {
    expect(DEFAULT_XLSX_LIMITS.maxCells).toBeGreaterThan(0);
    expect(Number.isFinite(DEFAULT_XLSX_LIMITS.maxCells)).toBe(true);
  });
});

describe("extractXlsx: XML text decoding and rich-text runs (T-212)", () => {
  it("decodes entities in shared strings so units survive as text", async () => {
    const result = await extractXlsx(
      sharedSheetZip(
        `<si><t>R&amp;D</t></si><si><t>&lt;5 kg</t></si><si><t>&#x2264;3 m</t></si><si><t>&amp;#60;</t></si>`,
        `<row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" t="s"><v>2</v></c><c r="C2" t="s"><v>3</v></c></row>`,
      ),
    );
    expect(result.cells.map((c) => [`${c.column}${c.row}`, c.header, c.value])).toEqual([
      ["A1", "R&D", "R&D"],
      ["A2", "R&D", "<5 kg"],
      ["B2", null, "≤3 m"],
      ["C2", null, "&#60;"],
    ]);
  });

  it('decodes t="str" formula results and inline strings', async () => {
    const result = await extractXlsx(
      sharedSheetZip(
        "",
        `<row r="1"><c r="A1" t="str"><f>"&lt;"&amp;"5 kg"</f><v>&lt;5 kg</v></c><c r="B1" t="inlineStr"><is><t>R&amp;D</t></is></c></row>`,
      ),
    );
    expect(result.cells.map((c) => c.value)).toEqual(["<5 kg", "R&D"]);
  });

  it("joins every rich-text run of an inline string", async () => {
    const result = await extractXlsx(
      sharedSheetZip(
        "",
        `<row r="1"><c r="A1" t="inlineStr"><is><r><t>120</t></r><r><rPr><b/></rPr><t xml:space="preserve"> kg</t></r></is></c></row>`,
      ),
    );
    expect(result.cells.map((c) => c.value)).toEqual(["120 kg"]);
  });

  it("reads CDATA text in shared and inline strings, undecoded", async () => {
    const result = await extractXlsx(
      sharedSheetZip(
        "<si><t><![CDATA[R&D <5 kg]]></t></si>",
        `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>a &amp; <![CDATA[&lt;]]></t></is></c></row>`,
      ),
    );
    expect(result.cells.map((c) => c.value)).toEqual(["R&D <5 kg", "a & &lt;"]);
  });

  // #464 item 7: SpreadsheetML escapes characters XML cannot hold as `_xHHHH_` (ECMA-376 ST_Xstring), one
  // UTF-16 code unit each, and `_x005F_` escapes the underscore that starts one.
  describe("_xHHHH_ escapes in shared and inline strings", () => {
    async function values(...strings: string[]): Promise<string[]> {
      const items = strings.map((text) => `<si><t xml:space="preserve">${text}</t></si>`).join("");
      const cells = strings.map((_, i) => `<c r="${String.fromCharCode(65 + i)}2" t="s"><v>${i}</v></c>`).join("");
      const result = await extractXlsx(sharedSheetZip(items, `<row r="2">${cells}</row>`));
      return result.cells.map((c) => c.value);
    }

    it("drops the CR of a line break, and makes a lone CR a space", async () => {
      expect(await values("Line1_x000D_\nLine2", "a_x000D_b")).toEqual(["Line1\nLine2", "a b"]);
    });

    it("decodes any code unit, upper- or lower-case hex, and leaves _x005F_ as an escaped underscore", async () => {
      expect(await values("tab_x0009_here", "_x0041__x00e9_", "_x005F_x000D_", "a_x005F_b")).toEqual([
        "tab\there",
        "Aé",
        "_x000D_",
        "a_b",
      ]);
    });

    it("joins an escaped surrogate pair, and turns NUL and a lone surrogate into U+FFFD", async () => {
      expect(await values("_xD83D__xDE00_", "a_x0000_b", "_xD83D_x", "_xDE00_")).toEqual(["\u{1F600}", "a\uFFFDb", "\uFFFDx", "\uFFFD"]);
    });

    it("leaves text that only looks like an escape", async () => {
      expect(await values("_x12_", "_x000D", "x000D_", "_X000D_", "_x00G0_")).toEqual(["_x12_", "_x000D", "x000D_", "_X000D_", "_x00G0_"]);
    });

    it("decodes an inline string and a header, so a citation names the real header text", async () => {
      const result = await extractXlsx(
        sharedSheetZip(
          `<si><t>Payload_x000D_\ncapacity</t></si>`,
          `<row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>12_x000D_\nkg</t></is></c></row>`,
        ),
      );
      expect(result.cells.map((c) => [`${c.column}${c.row}`, c.header, c.value])).toEqual([
        ["A1", "Payload\ncapacity", "Payload\ncapacity"],
        ["A2", "Payload\ncapacity", "12\nkg"],
      ]);
    });
  });

  it('decodes _xHHHH_ escapes in a t="str" formula result, and leaves them in other cell types', async () => {
    const strings = ["Line1_x000D_\nLine2", "_x005F_x000D_", "a_x0000_b", "_xD83D_x", "R&amp;D_x0009_&lt;5"];
    const cells = strings.map((text, i) => `<c r="${String.fromCharCode(65 + i)}2" t="str"><f>X1</f><v>${text}</v></c>`);
    const result = await extractXlsx(sharedSheetZip("", `<row r="2">${cells.join("")}<c r="F2" t="d"><v>_x0041_</v></c></row>`));
    expect(result.cells.map((c) => c.value)).toEqual([
      "Line1\nLine2",
      "_x000D_",
      // Postgres refuses NUL and a lone surrogate, so neither may come back out.
      "a\uFFFDb",
      "\uFFFDx",
      "R&D\t<5",
      "_x0041_",
    ]);
  });

  it("leaves a note when a CDATA section never ends", async () => {
    const result = await extractXlsx(
      sharedSheetZip(
        "<si><t><![CDATA[lost</t></si>",
        `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>1</v></c></row>`,
      ),
    );
    expect(result.cells.map((c) => c.value)).toEqual(["1"]);
    expect(result.notes).toContain("unclosed_element");
  });

  it("leaves a note when a string holds more CDATA sections than the cap", async () => {
    const result = await extractXlsx(
      sharedSheetZip(
        `<si><t>${"<![CDATA[]]>".repeat(200_000)}</t></si>`,
        `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>1</v></c></row>`,
      ),
    );
    expect(result.cells.map((c) => c.value)).toEqual(["1"]);
    expect(result.notes).toContain("cdata_cap_reached");
  });

  it("excludes phonetic (rPh) runs from shared and inline strings", async () => {
    const result = await extractXlsx(
      sharedSheetZip(
        `<si><t>東京</t><rPh sb="0" eb="2"><t>トウキョウ</t></rPh><phoneticPr fontId="1"/></si>`,
        `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><r><t>大阪</t></r><x:rPh sb="0" eb="2"><x:t>オオサカ</x:t></x:rPh></is></c></row>`,
      ),
    );
    expect(result.cells.map((c) => c.value)).toEqual(["東京", "大阪"]);
  });
});

describe("extractXlsx: superscripts (#1120)", () => {
  const r = (text: string, align = "") => `<r>${align && `<rPr><b/><vertAlign val="${align}"/></rPr>`}<t xml:space="preserve">${text}</t></r>`;
  const sup = (text: string) => r(text, "superscript");
  const fonts = `<fonts count="3"><font/><font><sz val="11"/></font><font><vertAlign val="superscript"/><sz val="11"/></font></fonts>`;
  const styles = `<styleSheet xmlns="${MAIN_NS}">${fonts}<cellXfs><xf numFmtId="0" fontId="0"/><xf numFmtId="0" fontId="2"/><xf numFmtId="14" fontId="2"/></cellXfs></styleSheet>`;

  async function values(items: string, cells: string): Promise<string[]> {
    const sheet = worksheetXml(`<row r="2">${cells}</row>`);
    const zip = workbookZip([{ name: "S", target: "worksheets/sheet1.xml" }], { "xl/worksheets/sheet1.xml": sheet, "xl/styles.xml": styles }, items);
    const result = await extractXlsx(zip);
    expect(result.notes).toEqual([]);
    return result.cells.map((c) => c.value);
  }

  it("keeps digits and signs raised in rich text, joined over runs", async () => {
    const rich = [r("10") + sup("6") + r(" ohm"), r("10") + sup("-") + sup("9"), `<t>20 m</t>${sup("2")}`, r("1") + sup("st") + r(" H") + r("2", "subscript") + r("O")];
    const cells = rich.map((_, i) => `<c r="${"ABCD"[i]}2" t="s"><v>${i}</v></c>`).join("");
    expect(await values(rich.map((x) => `<si>${x}</si>`).join(""), cells)).toEqual(["10⁶ ohm", "10⁻⁹", "20 m²", "1st H2O"]);
    expect(await values("", `<c r="A2" t="inlineStr"><is>${r("m")}${sup("3")}</is></c>`)).toEqual(["m³"]);
  });

  it("raises a whole cell set as superscript, but not a date", async () => {
    const cells = `<c r="A2" s="1" t="s"><v>0</v></c><c r="B2" s="1" t="s"><v>1</v></c><c r="C2" s="1"><v>2</v></c><c r="D2" s="2"><v>45291</v></c><c r="E2" t="s"><v>0</v></c>`;
    expect(await values("<si><t>-3</t></si><si><t>note 1</t></si>", cells)).toEqual(["⁻³", "note 1", "²", "2023-12-31", "-3"]);
  });

  it("stays linear on unclosed formatting", async () => {
    const started = performance.now();
    await values(`<si>${r("a")}${"<r><vertAlign ".repeat(100_000)}</r><t>b</t></si>`, `<c r="A2" t="s"><v>0</v></c>`).catch(() => undefined);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("extractXlsx: number formats from xl/styles.xml (T-212)", () => {
  // cellXfs: 0 General, 1 built-in date (14), 2 built-in percent (9), 3 custom date-time, 4 custom unit text.
  const styles = `<?xml version="1.0"?><styleSheet xmlns="${MAIN_NS}"><numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm"/><numFmt numFmtId="165" formatCode="0.0&quot; kg&quot;"/></numFmts><cellStyleXfs count="1"><xf numFmtId="0"/></cellStyleXfs><cellXfs count="5"><xf numFmtId="0" xfId="0"/><xf numFmtId="14" xfId="0" applyNumberFormat="1"/><xf numFmtId="9" xfId="0" applyNumberFormat="1"/><xf numFmtId="164" xfId="0" applyNumberFormat="1"/><xf numFmtId="165" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`;
  const sheet = worksheetXml(
    `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>4</v></c></row>` +
      `<row r="2"><c r="A2" s="1"><v>45291</v></c><c r="B2" s="2"><v>0.125</v></c><c r="C2" s="3"><f>A2+0.5</f><v>45291.5</v></c><c r="D2" s="4"><v>120</v></c><c r="E2" s="1" t="s"><v>5</v></c></row>`,
  );
  const shared = `<si><t>Inspected</t></si><si><t>Margin</t></si><si><t>Logged</t></si><si><t>Payload capacity</t></si><si><t>Note</t></si><si><t>45291</t></si>`;

  function styledZip(workbookPr = "", stylesPart: string | null = styles): Uint8Array {
    return workbookZip(
      [{ name: "Flights", target: "worksheets/sheet1.xml" }],
      { "xl/worksheets/sheet1.xml": sheet, ...(stylesPart === null ? {} : { "xl/styles.xml": stylesPart }) },
      shared,
      workbookPr,
    );
  }

  it("cites a date serial as its ISO-8601 date and a percent cell as a percentage, under its header", async () => {
    const result = await extractXlsx(styledZip());
    expect(result.outcome).toBe("extracted");
    expect(result.cells.filter((c) => c.row === 2).map((c) => [c.column, c.header, c.value])).toEqual([
      ["A", "Inspected", "2023-12-31"],
      ["B", "Margin", "12.5%"],
      ["C", "Logged", "2023-12-31T12:00:00"],
      ["D", "Payload capacity", "120 kg"],
      // A shared string under a date style is text, never reformatted.
      ["E", "Note", "45291"],
    ]);
    expect(result.notes).not.toContain("number_format_unresolved");

    const artifact = mapXlsxCellsToArtifacts(result.cells).find((a) => a.body_text === "2023-12-31");
    expect(artifact?.locator.table).toContain("Flights!A2");
    expect(artifact?.locator.table).toContain("Inspected");
  });

  it("formats only untyped and t=\"n\" cells: a formula string or a boolean under a date or percent style is not a number", async () => {
    const typed = worksheetXml(
      `<row r="1"><c r="A1" s="1" t="str"><f>TEXT(45291,"0")</f><v>45291</v></c><c r="B1" s="2" t="b"><v>1</v></c><c r="C1" s="1" t="n"><v>45291</v></c></row>`,
    );
    const result = await extractXlsx(
      workbookZip([{ name: "Typed", target: "worksheets/sheet1.xml" }], {
        "xl/worksheets/sheet1.xml": typed,
        "xl/styles.xml": styles,
      }),
    );
    expect(result.cells.map((c) => [c.column, c.value])).toEqual([
      ["A", "45291"],
      ["B", "TRUE"],
      ["C", "2023-12-31"],
    ]);
  });

  it("reads a boolean as Excel shows it, not as 1 or 0, also as a formula's result", async () => {
    const result = await extractXlsx(
      sharedSheetZip("", `<row r="1"><c r="A1" t="b"><v>1</v></c><c r="B1" t="b"><f>A1=2</f><v>0</v></c><c r="C1"><v>1</v></c><c r="D1" t="b"><v>true</v></c></row>`),
    );
    expect(result.cells.map((c) => c.value)).toEqual(["TRUE", "FALSE", "1", "TRUE"]);
  });

  it("cites a stored binary fraction as the number Excel holds, and a serial number unchanged", async () => {
    const numbers = worksheetXml(
      `<row r="1"><c r="A1"><v>4.3499999999999996</v></c><c r="B1" s="4" t="n"><f>A1</f><v>5.0000000000000003E-2</v></c><c r="C1"><v>1234567890123456</v></c><c r="D1" s="9"><v>4.3499999999999996</v></c></row>`,
    );
    const result = await extractXlsx(
      workbookZip([{ name: "Numbers", target: "worksheets/sheet1.xml" }], {
        "xl/worksheets/sheet1.xml": numbers,
        "xl/styles.xml": styles,
      }),
    );
    expect(result.cells.map((c) => c.value)).toEqual(["4.35", "0.05 kg", "1234567890123456", "4.3499999999999996"]);
    expect(result.notes).toContain("number_format_unresolved");
  });

  it("uses the 1904 date system from workbook.xml", async () => {
    const result = await extractXlsx(styledZip(`<workbookPr date1904="1"/>`));
    const a2 = result.cells.find((c) => c.column === "A" && c.row === 2);
    expect(a2?.value).toBe("2028-01-01");
  });

  it("keeps the raw value with a visible note when a styled cell's format cannot be resolved", async () => {
    const result = await extractXlsx(styledZip("", null));
    expect(result.outcome).toBe("extracted");
    expect(result.cells.find((c) => c.column === "A" && c.row === 2)?.value).toBe("45291");
    expect(result.notes).toContain("number_format_unresolved");
  });
});

/** `count` styled blank cells (`<c r="A1" s="1"/>`...) in one row: scan work that emits nothing. */
function blankCells(row: number, count: number): string {
  return Array.from({ length: count }, (_, i) => `<c r="A${row}" s="${i + 1}"/>`).join("");
}

/**
 * Characters walked by `RegExp.exec` and `String.indexOf` while `run` is pending: a count of work, so
 * a re-scan from every open tag fails on any machine. It cannot see backtracking inside one `exec`;
 * the timed cases in xml-text.test.ts cover that.
 */
async function countScannedChars<T>(run: () => Promise<T>): Promise<{ result: T; scanned: number }> {
  let scanned = 0;
  const { exec } = RegExp.prototype;
  const { indexOf } = String.prototype;
  const execSpy = vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (this: RegExp, text: string) {
    const from = this.global ? this.lastIndex : 0;
    const match = exec.call(this, text);
    scanned += (match ? match.index + match[0].length : text.length) - from;
    return match;
  });
  const indexOfSpy = vi.spyOn(String.prototype, "indexOf").mockImplementation(function (
    this: string,
    search: string,
    from = 0,
  ) {
    const at = indexOf.call(this, search, from);
    scanned += (at < 0 ? this.length : at + search.length) - from;
    return at;
  });
  try {
    return { result: await run(), scanned };
  } finally {
    execSpy.mockRestore();
    indexOfSpy.mockRestore();
  }
}

describe("extractXlsx: resource limits on sheets and scan work (T-212)", () => {
  it("parses a worksheet part at most once when several sheets point at it, with a note", async () => {
    const result = await extractXlsx(
      workbookZip(
        [
          { name: "First", target: "worksheets/sheet1.xml" },
          { name: "Again", target: "worksheets/./sheet1.xml" },
          { name: "Absolute", target: "/xl/worksheets/sheet1.xml" },
          { name: "Other", target: "worksheets/sheet2.xml" },
        ],
        {
          "xl/worksheets/sheet1.xml": worksheetXml(`<row r="1"><c r="A1"><v>1</v></c></row>`),
          "xl/worksheets/sheet2.xml": worksheetXml(`<row r="1"><c r="A1"><v>2</v></c></row>`),
        },
      ),
    );
    expect(result.cells.map((c) => [c.sheet, c.value])).toEqual([
      ["First", "1"],
      ["Other", "2"],
    ]);
    expect(result.notes).toContain("duplicate_sheet_part");
  });

  it("does not scan one large part once per <sheet> entry that points at it", async () => {
    const sheets = Array.from({ length: 300 }, (_, i) => ({ name: `S${i + 1}`, target: "worksheets/sheet1.xml" }));
    const result = await extractXlsx(
      workbookZip(sheets, {
        "xl/worksheets/sheet1.xml": worksheetXml(`<row r="1">${blankCells(1, 5)}<c r="B1"><v>7</v></c></row>`),
      }),
      { maxScannedCells: 20 },
    );
    expect(result.cells.map((c) => [c.sheet, c.value])).toEqual([["S1", "7"]]);
    expect(result.notes).toContain("duplicate_sheet_part");
    // Duplicates are dropped before the sheet cap and never reach the scan budget.
    expect(result.notes).not.toContain("sheet_cap_reached");
    expect(result.notes).not.toContain("scan_cap_reached");
  });

  it("reports each note once when nothing is extracted, so failure notes stay bounded", async () => {
    const empty = await extractXlsx(
      workbookZip(
        Array.from({ length: 300 }, (_, i) => ({ name: `S${i + 1}`, target: "worksheets/sheet1.xml" })),
        { "xl/worksheets/sheet1.xml": worksheetXml(`<row r="1"></row>`) },
      ),
    );
    expect(empty.outcome).toBe("parse_failed");
    expect(empty.notes).toContain("duplicate_sheet_part");
    expect(empty.notes).toContain("no_cells");
    expect(empty.notes).toHaveLength(new Set(empty.notes).size);

    const missing = await extractXlsx(
      workbookZip(
        Array.from({ length: 300 }, (_, i) => ({ name: `S${i + 1}`, target: `worksheets/gone${i}.xml` })),
        {},
      ),
    );
    expect(missing.outcome).toBe("parse_failed");
    expect(missing.notes).toContain("no_worksheet");
    expect(missing.notes).toHaveLength(new Set(missing.notes).size);
  });

  it("parses a duplicated zip entry once when workbook.xml is absent", async () => {
    const part = worksheetXml(`<row r="1"><c r="A1"><v>3</v></c></row>`);
    const result = await extractXlsx(
      buildStoredZip([
        { name: "[Content_Types].xml", body: "<Types/>" },
        { name: "xl/worksheets/sheet1.xml", body: part },
        { name: "xl/worksheets/sheet1.xml", body: part },
      ]),
    );
    expect(result.cells.map((c) => [c.sheet, c.value])).toEqual([["Sheet1", "3"]]);
    expect(result.notes).toContain("duplicate_sheet_part");
  });

  it("walks at most maxSheets worksheets and says so", async () => {
    const result = await extractXlsx(
      workbookZip(
        [1, 2, 3, 4].map((n) => ({ name: `S${n}`, target: `worksheets/sheet${n}.xml` })),
        Object.fromEntries(
          [1, 2, 3, 4].map((n) => [
            `xl/worksheets/sheet${n}.xml`,
            worksheetXml(`<row r="1"><c r="A1"><v>${n}</v></c></row>`),
          ]),
        ),
      ),
      { maxSheets: 2 },
    );
    expect(result.cells.map((c) => [c.sheet, c.value])).toEqual([
      ["S1", "1"],
      ["S2", "2"],
    ]);
    expect(result.notes).toContain("sheet_cap_reached");
  });

  it("caps the fallback worksheet list too", async () => {
    const result = await extractXlsx(
      buildStoredZip([
        { name: "[Content_Types].xml", body: "<Types/>" },
        ...[1, 2, 3].map((n) => ({
          name: `xl/worksheets/sheet${n}.xml`,
          body: worksheetXml(`<row r="1"><c r="A1"><v>${n}</v></c></row>`),
        })),
      ]),
      { maxSheets: 2 },
    );
    expect(result.cells.map((c) => [c.sheet, c.value])).toEqual([
      ["Sheet1", "1"],
      ["Sheet2", "2"],
    ]);
    expect(result.notes).toContain("sheet_cap_reached");
  });

  it("counts blank cells against the scan budget and stops with a note", async () => {
    const result = await extractXlsx(
      sharedSheetZip("", `<row r="1"><c r="A1"><v>1</v></c>${blankCells(1, 10)}<c r="B1"><v>2</v></c></row>`),
      { maxScannedCells: 8 },
    );
    expect(result.outcome).toBe("extracted");
    expect(result.cells.map((c) => c.value)).toEqual(["1"]);
    expect(result.notes).toContain("scan_cap_reached");
    expect(result.notes).not.toContain("cell_cap_reached");
  });

  it("counts empty rows against the scan budget", async () => {
    const emptyRows = Array.from({ length: 10 }, (_, i) => `<row r="${i + 2}"/>`).join("");
    const result = await extractXlsx(
      sharedSheetZip(
        "",
        `<row r="1"><c r="A1"><v>1</v></c></row>${emptyRows}<row r="20"><c r="A20"><v>2</v></c></row>`,
      ),
      { maxScannedCells: 8 },
    );
    expect(result.cells.map((c) => c.value)).toEqual(["1"]);
    expect(result.notes).toContain("scan_cap_reached");
  });

  it("shares one scan budget across all sheets", async () => {
    const result = await extractXlsx(
      workbookZip(
        [
          { name: "Wide", target: "worksheets/sheet1.xml" },
          { name: "Next", target: "worksheets/sheet2.xml" },
        ],
        {
          "xl/worksheets/sheet1.xml": worksheetXml(`<row r="1"><c r="A1"><v>1</v></c>${blankCells(1, 6)}</row>`),
          "xl/worksheets/sheet2.xml": worksheetXml(`<row r="1"><c r="A1"><v>2</v></c>${blankCells(1, 6)}</row>`),
        },
      ),
      { maxScannedCells: 10 },
    );
    expect(result.cells.map((c) => [c.sheet, c.value])).toEqual([
      ["Wide", "1"],
      ["Next", "2"],
    ]);
    expect(result.notes).toContain("scan_cap_reached");
  });

  it("counts shared strings against the scan budget and never emits a cell whose string lies past the cut", async () => {
    const bytes = sharedSheetZip(
      [0, 1, 2, 3, 4].map((n) => `<si><t>s${n}</t></si>`).join(""),
      `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>4</v></c><c r="C1"><v>7</v></c></row>`,
    );
    // 9 steps in all: the row, three cells and five strings.
    const cut = await extractXlsx(bytes, { maxScannedCells: 7 });
    expect(cut.cells.map((c) => [`${c.column}${c.row}`, c.value])).toEqual([["A1", "s0"]]);
    expect(cut.notes).toEqual(["workbook_sheet_list_missing", "scan_cap_reached"]);

    const whole = await extractXlsx(bytes, { maxScannedCells: 9 });
    expect(whole.cells.map((c) => c.value)).toEqual(["s0", "s4", "7"]);
    expect(whole.notes).toEqual(["workbook_sheet_list_missing"]);
  });

  it("does not spend the scan budget on shared strings no cell needs", async () => {
    const result = await extractXlsx(
      sharedSheetZip(
        Array.from({ length: 1000 }, (_, n) => `<si><t>s${n}</t></si>`).join(""),
        `<row r="1"><c r="A1" t="s"><v>1</v></c><c r="B1" t="s"><v>0</v></c></row>`,
      ),
      { maxScannedCells: 5 },
    );
    expect(result.cells.map((c) => c.value)).toEqual(["s1", "s0"]);
    expect(result.notes).toEqual(["workbook_sheet_list_missing"]);
  });

  it.each([
    ["an index past the end of the table", "2"],
    ["a negative index", "-1"],
    ["a fractional index", "0.5"],
    ["an empty index, which is not string 0", ""],
  ])("skips a cell with %s and leaves a note", async (_, index) => {
    const result = await extractXlsx(
      sharedSheetZip(
        "<si><t>zero</t></si><si><t>one</t></si>",
        `<row r="1"><c r="A1" t="s"><v>${index}</v></c><c r="B1" t="s"><v>1</v></c></row>`,
      ),
    );
    expect(result.cells.map((c) => [c.column, c.value])).toEqual([["B", "one"]]);
    expect(result.notes).toEqual(["workbook_sheet_list_missing", "shared_string_missing"]);
  });

  it.each([
    ["row", "", `<row r="1"><c r="A1"><v>1</v></c></row><row r="2"><c r="A2"><v>2</v></c>`, []],
    ["cell", "", `<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></row>`, []],
    ["inline string", "", `<row r="1"><c r="A1"><v>1</v></c><c r="B1" t="inlineStr"><is><t>2</t></c></row>`, []],
    [
      "shared string",
      "<si><t>lost</t>",
      `<row r="1"><c r="A1"><v>1</v></c><c r="B1" t="s"><v>0</v></c></row>`,
      ["shared_string_missing"],
    ],
  ])("leaves a note when an unclosed %s loses text", async (_, shared, sheetData, also) => {
    const result = await extractXlsx(sharedSheetZip(shared, sheetData));
    expect(result.cells.map((c) => c.value)).toEqual(["1"]);
    expect(result.notes).toEqual(["workbook_sheet_list_missing", "unclosed_element", ...also]);
  });

  it.each([
    ["rows", "", "<row>".repeat(100_000)],
    ["cells", "", `<row>${"<c>".repeat(150_000)}</row>`],
    ["shared strings", "<si>".repeat(120_000), `<row><c r="B1" t="s"><v>0</v></c></row>`],
  ])("does work linear in the size of 400 KB or more of unclosed %s", async (_, shared, sheetData) => {
    const bytes = sharedSheetZip(shared, `<row r="1"><c r="A1"><v>1</v></c></row>${sheetData}`);
    expect(bytes.length).toBeGreaterThan(400_000);
    const { result, scanned } = await countScannedChars(() => extractXlsx(bytes));
    expect(result.cells.map((c) => c.value)).toEqual(["1"]);
    expect(result.notes).toContain("unclosed_element");
    expect(scanned).toBeLessThan(10 * bytes.length);
  });

  it.each([
    ["CDATA sections that never end", "<t><![CDATA[".repeat(40_000)],
    ["a run of CDATA sections holding open tags", `<t>${"<![CDATA[<t>]]>".repeat(30_000)}`],
    ["open tags that share one > before a run of CDATA sections", `${"<t ".repeat(40_000)}>${"<![CDATA[x]]>".repeat(30_000)}`],
    ["open tags before one long text", `${"<t ".repeat(60_000)}>${"&amp;".repeat(50_000)}<b/>`],
  ])("does work linear in the size of 400 KB or more of %s", async (_, runs) => {
    const bytes = sharedSheetZip(`<si>${runs}</si>`, `<row r="1"><c r="A1"><v>1</v></c><c r="B1" t="s"><v>0</v></c></row>`);
    expect(bytes.length).toBeGreaterThan(400_000);
    const { result, scanned } = await countScannedChars(() => extractXlsx(bytes));
    expect(result.cells.map((c) => c.value)).toEqual(["1"]);
    expect(scanned).toBeLessThan(10 * bytes.length);
  });

  // One `<si>` or `<is>` is one scan step however long it is, so the budget cannot bound the work
  // inside it. The text-run regex took about 4 s locally on each 180 KB input; a linear scan takes ms.
  it.each([
    [
      "a shared string",
      (runs: string) => sharedSheetZip(`<si>${runs}</si>`, `<row r="1"><c r="A1" t="s"><v>0</v></c></row>`),
    ],
    [
      "an inline string",
      (runs: string) => sharedSheetZip("", `<row r="1"><c r="A1" t="inlineStr"><is>${runs}</is></c></row>`),
    ],
  ])("reads the text runs of %s in linear time", async (_, zip) => {
    const bytes = zip(`${"<t ".repeat(60_000)}><t>kept</t>`);
    const started = performance.now();
    const result = await extractXlsx(bytes);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(result.cells.map((c) => c.value)).toEqual(["kept"]);
  });

  it("has finite default sheet and scan caps, with the scan cap above the cell cap", () => {
    expect(MAX_SHEETS).toBe(256);
    expect(DEFAULT_XLSX_LIMITS.maxSheets).toBe(MAX_SHEETS);
    expect(Number.isFinite(DEFAULT_XLSX_LIMITS.maxScannedCells)).toBe(true);
    expect(DEFAULT_XLSX_LIMITS.maxScannedCells).toBeGreaterThan(DEFAULT_XLSX_LIMITS.maxCells);
  });
});

describe("hidden cells (#463)", () => {
  /** `before` is what stands ahead of `<sheetData>`, where a worksheet lists its columns. */
  const sheet = (sheetData: string, before = "") => worksheetXml(sheetData).replace("<sheetData>", () => `${before}<sheetData>`);
  const row = (n: number, columns: string, attributes = "") =>
    `<row r="${n}"${attributes}>${[...columns].map((c) => `<c r="${c}${n}"><v>${n}</v></c>`).join("")}</row>`;
  async function hiddenRefs(sheetXml: string, state?: string): Promise<string[]> {
    const bytes = workbookZip(
      [{ name: "S", target: "worksheets/sheet1.xml", ...(state === undefined ? {} : { state }) }],
      { "xl/worksheets/sheet1.xml": sheetXml },
    );
    const { outcome, cells } = await extractXlsx(bytes);
    expect(outcome).toBe("extracted");
    return cells.filter((c) => c.hidden).map((c) => `${c.column}${c.row}`);
  }

  it.each(["hidden", "veryHidden"])("extracts and marks every cell of a %s sheet", async (state) => {
    expect(await hiddenRefs(sheet(row(2, "AB") + row(3, "A")), state)).toEqual(["A2", "B2", "A3"]);
  });

  it("marks no cell of a visible sheet, and only the cells of the hidden one", async () => {
    expect(await hiddenRefs(sheet(row(2, "AB")))).toEqual([]);
    expect(await hiddenRefs(sheet(row(2, "AB")), "visible")).toEqual([]);
    const { cells } = await extractXlsx(
      workbookZip(
        [{ name: "Notes", target: "worksheets/sheet1.xml", state: "hidden" }, { name: "Specs", target: "worksheets/sheet2.xml" }],
        { "xl/worksheets/sheet1.xml": sheet(row(2, "A")), "xl/worksheets/sheet2.xml": sheet(row(2, "A")) },
      ),
    );
    expect(cells.map((c) => [c.sheet, c.hidden === true])).toEqual([["Notes", true], ["Specs", false]]);
  });

  // Excel writes a row hidden by a filter the same way as one hidden by hand.
  it.each([
    [' hidden="1"', true],
    [" hidden='true'", true],
    [' ht="0" customHeight="1"', true],
    [' hidden="0"', false],
    [' hidden="false" ht="15"', false],
    [' collapsed="1"', false],
  ])("reads a row with%s as hidden: %s", async (attributes, hidden) => {
    expect(await hiddenRefs(sheet(row(2, "AB") + row(3, "AB", attributes) + row(4, "A")))).toEqual(hidden ? ["A3", "B3"] : []);
  });

  it.each([
    ['<cols><col min="2" max="3" hidden="1"/></cols>', ["B2", "C2"]],
    ['<cols><col min="1" max="1" width="9"/><col min="4" max="16384" hidden="true"/></cols>', ["D2"]],
    ['<cols><col min="2" max="2" width="0" customWidth="1"/></cols>', ["B2"]],
    ['<cols><col min="1" max="1" hidden="1"/></cols><cols><col min="3" max="3" hidden="1"/></cols>', ["A2", "C2"]],
    ['<x:cols><x:col min="2" max="2" hidden="1"></x:col></x:cols>', ["B2"]],
    ['<cols><col min="1" max="4" hidden="0"/></cols>', []],
  ])("marks the cells of the hidden columns in %s", async (cols, refs) => {
    expect(await hiddenRefs(sheet(row(2, "ABCD"), cols))).toEqual(refs);
  });

  it("tells a hidden column past Z from the ones beside it", async () => {
    const cells = ["Z", "AA", "AB", "XFD"].map((c) => `<c r="${c}2"><v>1</v></c>`).join("");
    const cols = '<cols><col min="27" max="27" hidden="1"/><col min="16384" max="16384" hidden="1"/></cols>';
    expect(await hiddenRefs(sheet(`<row r="2">${cells}</row>`, cols))).toEqual(["AA2", "XFD2"]);
  });

  it("marks a visible cell that is stored under the text of a hidden header", async () => {
    expect(await hiddenRefs(sheet(row(1, "A", ' hidden="1"') + row(2, "AB")))).toEqual(["A1", "A2"]);
  });

  it("counts column entries against the scan budget", async () => {
    const xml = sheet(row(2, "A"), `<cols>${'<col min="1" max="1"/>'.repeat(20)}</cols>`);
    const bytes = workbookZip([{ name: "S", target: "worksheets/sheet1.xml" }], { "xl/worksheets/sheet1.xml": xml });
    expect((await extractXlsx(bytes, { maxScannedCells: 22 })).outcome).toBe("extracted");
    expect(await extractXlsx(bytes, { maxScannedCells: 10 })).toMatchObject({ outcome: "parse_failed", notes: ["scan_cap_reached", "no_cells"] });
  });

  it("does work linear in the number of column entries, however wide each is", async () => {
    const many = '<col min="1" max="999999999" hidden="1"/>'.repeat(50_000);
    const xml = sheet(row(2, "A"), `<cols>${many}</cols>`);
    const started = performance.now();
    expect(await hiddenRefs(xml)).toEqual(["A2"]);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
