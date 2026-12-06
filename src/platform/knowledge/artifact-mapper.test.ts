import { describe, expect, it } from "vitest";

import {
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

  it("maps PDF pages to page locators", () => {
    const artifacts = mapPdfPagesToArtifacts([{ pageNumber: 3, text: "Synthetic note." }]);
    expect(artifacts[0]?.locator.page).toBe(3);
  });
});
