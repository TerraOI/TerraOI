import { describe, expect, it } from "vitest";

import {
  MAX_BODY_TEXT_CHARS,
  MAX_LOCATOR_HEADER_CHARS,
  mapDocxBlocksToArtifacts,
  mapPdfPagesToArtifacts,
  mapXlsxCellsToArtifacts,
} from "./artifact-mapper";

describe("artifact mapper (#135)", () => {
  it("maps DOCX blocks to section locators", () => {
    const artifacts = mapDocxBlocksToArtifacts([{ sectionPath: "1.2 / Limits", text: "Stay under 120 kg." }]);
    expect(artifacts[0]?.artifact_index).toBe(0);
    expect(artifacts[0]?.locator.section).toBe("1.2 / Limits");
    expect(artifacts[0]?.body_text).toContain("120 kg");
  });

  it("maps XLSX cells to table locators expressible under the SQL CHECK", () => {
    const artifacts = mapXlsxCellsToArtifacts([
      { sheet: "Sheet2", row: 7, column: "B", header: "Payload capacity", value: "80 kg" },
    ]);
    expect(artifacts[0]?.locator.table).toBe("Sheet2!B7 under header Payload capacity");
  });

  it("bounds the table locator when every cell shares one huge header string", () => {
    // 50,000 cells may all reference one shared string; body_text is cut, so the locator must be too.
    const header = "H".repeat(MAX_LOCATOR_HEADER_CHARS * 400);
    const artifacts = mapXlsxCellsToArtifacts(
      [
        { sheet: "Sheet1", row: 2, column: "A", header, value: "1" },
        { sheet: "Sheet1", row: 3, column: "A", header: "Short", value: "2" },
      ],
      ["doc_note"],
    );
    const table = artifacts[0]?.locator.table ?? "";
    expect(table.startsWith("Sheet1!A2 under header H")).toBe(true);
    expect(table.length).toBeLessThanOrEqual("Sheet1!A2 under header ".length + MAX_LOCATOR_HEADER_CHARS);
    expect(artifacts[0]?.notes).toEqual(["doc_note", "header_truncated"]);
    expect(artifacts[1]?.locator.table).toBe("Sheet1!A3 under header Short");
    expect(artifacts[1]?.notes).toEqual(["doc_note"]);
  });

  it("does not split a surrogate pair when it cuts a header", () => {
    const header = `${"x".repeat(MAX_LOCATOR_HEADER_CHARS - 1)}\u{1F600}tail`;
    const [artifact] = mapXlsxCellsToArtifacts([{ sheet: "S", row: 2, column: "B", header, value: "v" }]);
    expect(artifact?.locator.table).toBe(`S!B2 under header ${"x".repeat(MAX_LOCATOR_HEADER_CHARS - 1)}`);
    expect(artifact?.notes).toEqual(["header_truncated"]);
  });

  it("replaces control characters in a header so the table locator stays on one line", () => {
    // Same character class and replacement as cleanSheetName in xlsx-extract.ts.
    const [artifact] = mapXlsxCellsToArtifacts([
      { sheet: "S", row: 2, column: "B", header: "Payload\ncapacity\r\n\t(kg)\u0000\u007f", value: "v" },
    ]);
    expect(artifact?.locator.table).toBe("S!B2 under header Payload capacity   (kg)");
    expect(artifact?.notes).toEqual([]);
    // Both ends of the class: \u001f is replaced, \u0080 is outside it and kept.
    const [edges] = mapXlsxCellsToArtifacts([
      { sheet: "S", row: 2, column: "B", header: "a\u001fb\u0080c", value: "v" },
    ]);
    expect(edges?.locator.table).toBe("S!B2 under header a b\u0080c");
  });

  it("drops a header that is only control characters", () => {
    const [artifact] = mapXlsxCellsToArtifacts([{ sheet: "S", row: 2, column: "B", header: "\n\u0001\t", value: "v" }]);
    expect(artifact?.locator.table).toBe("S!B2");
  });

  it("cleans control characters in a header that is also cut", () => {
    const header = "a\n".repeat(MAX_LOCATOR_HEADER_CHARS);
    const [artifact] = mapXlsxCellsToArtifacts([{ sheet: "S", row: 2, column: "B", header, value: "v" }]);
    expect(artifact?.locator.table).toBe(`S!B2 under header ${"a ".repeat(MAX_LOCATOR_HEADER_CHARS / 2).trimEnd()}`);
    expect(artifact?.notes).toEqual(["header_truncated"]);
  });

  it("trims a header before it cuts it, as cleanSheetName does", () => {
    const max = MAX_LOCATOR_HEADER_CHARS;
    const [padded, spaced] = mapXlsxCellsToArtifacts([
      { sheet: "S", row: 2, column: "A", header: ` \n${"x".repeat(max + 10)}`, value: "v" },
      { sheet: "S", row: 3, column: "A", header: `${" ".repeat(max - 1)}\u{1F600}${"z".repeat(10)}`, value: "v" },
    ]);
    expect(padded?.locator.table).toBe(`S!A2 under header ${"x".repeat(max)}`);
    expect(padded?.notes).toEqual(["header_truncated"]);
    // Leading padding is not header text: the cleaned header fits, so nothing is lost or noted.
    expect(spaced?.locator.table).toBe(`S!A3 under header \u{1F600}${"z".repeat(10)}`);
    expect(spaced?.notes).toEqual([]);
  });

  it("does not note a cut header when the header is blank after cleaning", () => {
    const [artifact] = mapXlsxCellsToArtifacts([
      { sheet: "S", row: 2, column: "A", header: "\n".repeat(MAX_LOCATOR_HEADER_CHARS + 44), value: "v" },
    ]);
    expect(artifact?.locator.table).toBe("S!A2");
    expect(artifact?.notes).toEqual([]);
  });

  it("cuts body_text in every mapper without splitting a surrogate pair", () => {
    // A lone surrogate is not valid UTF-8, so Postgres would reject the artifact's jsonb.
    const text = `${"x".repeat(MAX_BODY_TEXT_CHARS - 1)}\u{1F600}tail`;
    const expected = "x".repeat(MAX_BODY_TEXT_CHARS - 1);
    const bodies = [
      mapDocxBlocksToArtifacts([{ sectionPath: "1", text }])[0]?.body_text,
      mapXlsxCellsToArtifacts([{ sheet: "S", row: 2, column: "A", header: null, value: text }])[0]?.body_text,
      mapPdfPagesToArtifacts([{ pageNumber: 1, text }])[0]?.body_text,
    ];
    expect(bodies.map((b) => b?.charCodeAt(b.length - 1).toString(16))).toEqual(["78", "78", "78"]);
    expect(bodies).toEqual([expected, expected, expected]);
  });

  it("keeps a whole surrogate pair that ends exactly at the body_text cap", () => {
    const text = `${"x".repeat(MAX_BODY_TEXT_CHARS - 2)}\u{1F600}tail`;
    const [artifact] = mapPdfPagesToArtifacts([{ pageNumber: 1, text }]);
    expect(artifact?.body_text).toBe(`${"x".repeat(MAX_BODY_TEXT_CHARS - 2)}\u{1F600}`);
  });

  it("notes body_text_truncated on every mapper's artifact when it cuts the body", () => {
    // A silent cut would let a reviewer trust an artifact that lost text past the DB CHECK cap.
    const long = "y".repeat(MAX_BODY_TEXT_CHARS + 1);
    const notes = [
      mapDocxBlocksToArtifacts([{ sectionPath: "1", text: long }], ["doc_note"])[0]?.notes,
      mapXlsxCellsToArtifacts([{ sheet: "S", row: 2, column: "A", header: null, value: long }], ["doc_note"])[0]?.notes,
      mapPdfPagesToArtifacts([{ pageNumber: 1, text: long }], ["doc_note"])[0]?.notes,
    ];
    expect(notes).toEqual([
      ["doc_note", "body_text_truncated"],
      ["doc_note", "body_text_truncated"],
      ["doc_note", "body_text_truncated"],
    ]);
  });

  it("does not note a body that fits the cap exactly", () => {
    const exact = "y".repeat(MAX_BODY_TEXT_CHARS);
    expect(mapPdfPagesToArtifacts([{ pageNumber: 1, text: exact }])[0]?.notes).toEqual([]);
    expect(mapDocxBlocksToArtifacts([{ sectionPath: "1", text: exact }])[0]?.notes).toEqual([]);
  });

  it("notes both cuts when an XLSX cell loses header and body text", () => {
    const [artifact] = mapXlsxCellsToArtifacts([
      {
        sheet: "S",
        row: 2,
        column: "A",
        header: "H".repeat(MAX_LOCATOR_HEADER_CHARS + 1),
        value: "v".repeat(MAX_BODY_TEXT_CHARS + 1),
      },
    ]);
    expect(artifact?.notes).toEqual(["header_truncated", "body_text_truncated"]);
  });

  it("maps PDF pages to page locators", () => {
    const artifacts = mapPdfPagesToArtifacts([{ pageNumber: 3, text: "Synthetic note." }]);
    expect(artifacts[0]?.locator.page).toBe(3);
  });
});

describe("artifact mapper keeps U+0000 out of every artifact (audit: jsonb rejects \\u0000)", () => {
  it("replaces NUL with U+FFFD in DOCX body text and section locators, one for one", () => {
    const [artifact] = mapDocxBlocksToArtifacts([{ sectionPath: "Se\u0000ction", text: "a\u0000b" }]);
    expect(artifact?.body_text).toBe("a\uFFFDb");
    expect(artifact?.locator.section).toBe("Se\uFFFDction");
  });

  it("replaces NUL with U+FFFD in XLSX cell values and table locators", () => {
    const [artifact] = mapXlsxCellsToArtifacts([
      { sheet: "S\u0000", row: 1, column: "A", header: null, value: "x\u0000y" },
    ]);
    expect(artifact?.body_text).toBe("x\uFFFDy");
    expect(artifact?.locator.table).not.toContain("\u0000");
  });

  it("replaces NUL with U+FFFD in PDF page text", () => {
    const [artifact] = mapPdfPagesToArtifacts([{ pageNumber: 1, text: "p\u0000q" }]);
    expect(artifact?.body_text).toBe("p\uFFFDq");
  });

  it("still cuts at the cap after replacing, without changing length", () => {
    const [artifact] = mapPdfPagesToArtifacts([{ pageNumber: 1, text: "\u0000".repeat(MAX_BODY_TEXT_CHARS + 5) }]);
    expect(artifact?.body_text).toBe("\uFFFD".repeat(MAX_BODY_TEXT_CHARS));
  });
});
