import { describe, expect, it } from "vitest";

import {
  isTableRange,
  MAX_ARTIFACTS,
  MAX_BODY_TEXT_CHARS,
  MAX_LOCATOR_HEADER_CHARS,
  mapDocxBlocksToArtifacts,
  mapPdfPagesToArtifacts,
  mapXlsxCellsToArtifacts,
} from "./artifact-mapper";
import type { XlsxCell } from "./xlsx-extract";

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

describe("grouping above the artifact limit (#534)", () => {
  const cell = (row: number, column: string, value: string, header: string | null = null, sheet = "S"): XlsxCell => ({
    sheet,
    row,
    column,
    header,
    value,
  });
  /** Enough one-cell rows on a last sheet to pass the limit. */
  const filler = (count = MAX_ARTIFACTS): XlsxCell[] =>
    Array.from({ length: count }, (_, i) => cell(i + 2, "A", "f", null, "Filler"));
  const tables = (cells: XlsxCell[]) => mapXlsxCellsToArtifacts(cells).map((a) => a.locator.table);

  it("gives a row its headers, a range locator and a note, and row 1 no header", () => {
    const cells = [
      cell(1, "A", "Drone", "Drone"),
      cell(1, "B", "Payload", "Payload"),
      cell(7, "A", "UAV-1", "Drone"),
      cell(7, "B", "80\nkg", "Payload"),
      cell(7, "J", "no header"),
      ...filler(MAX_ARTIFACTS - 4),
    ];
    const artifacts = mapXlsxCellsToArtifacts(cells, ["doc_note"]);
    expect(artifacts.slice(0, 2)).toEqual([
      {
        artifact_index: 0,
        locator: { table: "S!A1:B1" },
        body_text: "| Drone | Payload |",
        confidence: null,
        notes: ["doc_note", "cells_grouped_by_row"],
      },
      {
        artifact_index: 1,
        locator: { table: "S!A7:J7" },
        body_text: "| Drone | Payload |  |\n| --- | --- | --- |\n| UAV-1 | 80 kg | no header |",
        confidence: null,
        notes: ["doc_note", "cells_grouped_by_row"],
      },
    ]);
    expect(artifacts.map((a) => a.artifact_index)).toEqual(artifacts.map((_, i) => i));
  });

  it("groups consecutive rows only when one artifact per row is still too many", () => {
    const rows = (count: number) => Array.from({ length: count }, (_, i) => cell(i + 2, "A", `r${i + 2}`, "H"));
    const perRow = mapXlsxCellsToArtifacts([...rows(MAX_ARTIFACTS), cell(MAX_ARTIFACTS + 1, "B", "x", "H2")]);
    expect(perRow).toHaveLength(MAX_ARTIFACTS);
    expect(perRow.flatMap((a) => a.notes)).not.toContain("rows_grouped");

    const grouped = mapXlsxCellsToArtifacts(rows(MAX_ARTIFACTS + 1));
    expect(grouped.length).toBeLessThanOrEqual(MAX_ARTIFACTS);
    expect(grouped[0]).toMatchObject({
      locator: { table: "S!A2:A3" },
      body_text: "| H |\n| --- |\n| r2 |\n| r3 |",
      notes: ["cells_grouped_by_row", "rows_grouped"],
    });
  });

  it("never puts two sheets, row 1 and a data row, or a row out of order in one group", () => {
    const cells = [
      cell(1, "A", "H", "H"),
      cell(2, "A", "a", "H"),
      cell(3, "A", "b", "H"),
      cell(4, "A", "other sheet", null, "R"),
      cell(5, "A", "one more sheet", null, "Q"),
      cell(1, "A", "H2", "H2", "T"),
      cell(9, "A", "c", "H2", "T"),
      cell(4, "A", "d", "H2", "T"),
      ...filler(MAX_ARTIFACTS + 1),
    ];
    expect(tables(cells).slice(0, 7)).toEqual([
      "S!A1:A1",
      "S!A2:A3",
      "R!A4:A4",
      "Q!A5:A5",
      "T!A1:A1",
      "T!A9:A9",
      "T!A4:A4",
    ]);
  });

  it("splits a very wide row into column ranges, in Excel's column order", () => {
    const wide = [cell(2, "Y", "y".repeat(5000)), cell(2, "Z", "z".repeat(5000)), cell(2, "AA", "last")];
    expect(tables([...wide, ...filler()]).slice(0, 2)).toEqual(["S!Y2:Y2", "S!Z2:AA2"]);
  });

  it("cuts a long header and a long value with their notes", () => {
    const long = cell(2, "A", "v".repeat(MAX_BODY_TEXT_CHARS + 1), "H".repeat(MAX_LOCATOR_HEADER_CHARS + 1));
    const [artifact] = mapXlsxCellsToArtifacts([long, ...filler()]);
    expect(artifact?.body_text).toHaveLength(MAX_BODY_TEXT_CHARS);
    expect(artifact?.body_text.split("\n")[0]).toBe(`| ${"H".repeat(MAX_LOCATOR_HEADER_CHARS)} |`);
    expect(artifact?.notes).toEqual(["header_truncated", "cells_grouped_by_row", "body_text_truncated"]);
  });

  it("repeats long headers less often when they would pass the set's text limit", () => {
    // 1,900 rows of ten 200-character headers are 3.8 million characters at one artifact per row.
    const cells = Array.from({ length: 19_000 }, (_, i) => {
      const column = "ABCDEFGHIJ"[i % 10] ?? "";
      return cell(Math.floor(i / 10) + 2, column, "v", column.repeat(200));
    });
    const artifacts = mapXlsxCellsToArtifacts(cells);
    expect(artifacts.reduce((sum, a) => sum + a.body_text.length, 0)).toBeLessThanOrEqual(2_000_000);
    for (const a of artifacts) expect(a.body_text).toContain("J".repeat(200));
  });

  it("falls back to one artifact per cell, which is refused, when no grouping fits", () => {
    const cells = Array.from({ length: MAX_ARTIFACTS + 1 }, () => cell(2, "A", "same place"));
    expect(mapXlsxCellsToArtifacts(cells)).toHaveLength(MAX_ARTIFACTS + 1);
  });

  it("groups DOCX paragraphs within a section, with a note, and never across two sections of one name", () => {
    const blocks = [
      { sectionPath: "Notes", text: "Notes" },
      { sectionPath: "Notes", text: "first" },
      { sectionPath: "Notes", text: "Notes" },
      { sectionPath: "Notes", text: "second" },
      { sectionPath: "Notes / Alone", text: "Alone" },
      ...Array.from({ length: MAX_ARTIFACTS }, () => ({ sectionPath: "", text: "p" })),
    ];
    const artifacts = mapDocxBlocksToArtifacts(blocks, ["doc_note"]);
    expect(artifacts.slice(0, 3)).toEqual([
      { artifact_index: 0, locator: { section: "Notes" }, body_text: "Notes\n\nfirst", confidence: null, notes: ["doc_note", "paragraphs_grouped"] },
      { artifact_index: 1, locator: { section: "Notes" }, body_text: "Notes\n\nsecond", confidence: null, notes: ["doc_note", "paragraphs_grouped"] },
      { artifact_index: 2, locator: { section: "Notes / Alone" }, body_text: "Alone", confidence: null, notes: ["doc_note"] },
    ]);
    expect(artifacts[3]?.locator).toEqual({});
  });

  it("starts a new DOCX artifact instead of cutting a group at the body_text cap", () => {
    const text = "x".repeat(60);
    const blocks = Array.from({ length: MAX_ARTIFACTS + 1 }, () => ({ sectionPath: "1", text }));
    const artifacts = mapDocxBlocksToArtifacts(blocks);
    expect(artifacts.map((a) => a.body_text).join("\n\n")).toBe(blocks.map((b) => b.text).join("\n\n"));
    expect(artifacts.length).toBe(2);
    expect(artifacts.flatMap((a) => a.notes)).not.toContain("body_text_truncated");
  });

  it("tells a range locator from a cell locator", () => {
    expect(["S!A7:J7", "Flight & Payload!AA2:AB10"].map(isTableRange)).toEqual([true, true]);
    expect(["S!A7", "S!A7 under header Range", "S!A7 under header T!A1:B2", undefined].map(isTableRange)).toEqual([
      false, false, false, false,
    ]);
  });
});

describe("hidden cells (#463)", () => {
  const cell = (row: number, column: string, hidden: boolean): XlsxCell => ({
    sheet: "S",
    row,
    column,
    header: null,
    value: `${column}${row}`,
    ...(hidden ? { hidden: true as const } : {}),
  });

  it("marks the artifact of a hidden cell, and no other", () => {
    const artifacts = mapXlsxCellsToArtifacts([cell(2, "A", false), cell(2, "B", true)]);
    expect(artifacts.map((a) => a.locator)).toEqual([{ table: "S!A2" }, { table: "S!B2", hidden: true }]);
  });

  it("marks a row range that mixes hidden and visible cells, wherever the hidden one stands", () => {
    // Two cells a row, so the sheet passes the limit with one row in each artifact.
    const visible = Array.from({ length: MAX_ARTIFACTS }, (_, i) => cell(10 + (i >> 1), i % 2 === 0 ? "A" : "B", false));
    const mixed = [cell(2, "A", true), cell(2, "B", false), cell(3, "A", false), cell(3, "B", true), cell(4, "A", false)];
    const artifacts = mapXlsxCellsToArtifacts([...mixed, ...visible]);
    expect(artifacts.slice(0, 3).map((a) => a.locator)).toEqual([
      { table: "S!A2:B2", hidden: true },
      { table: "S!A3:B3", hidden: true },
      { table: "S!A4:A4" },
    ]);
    expect(artifacts.filter((a) => a.locator.hidden)).toHaveLength(2);
  });

  it("marks a range of several rows when one of them is hidden", () => {
    const cells = Array.from({ length: 3 * MAX_ARTIFACTS }, (_, i) => cell(i + 2, "A", i === 3001));
    const marked = mapXlsxCellsToArtifacts(cells).filter((a) => a.locator.hidden);
    expect(marked).toHaveLength(1);
    expect(marked[0]?.body_text).toContain("| A3003 |");
    // Not the first row of its group.
    expect(marked[0]?.body_text.split("\n")[0]).not.toContain("A3003");
  });
});
