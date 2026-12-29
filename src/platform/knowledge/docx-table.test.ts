import { describe, expect, it } from "vitest";

import { mapDocxBlocksToArtifacts, MAX_ARTIFACTS } from "./artifact-mapper";
import { chunkExtractedText } from "./chunker";
import { documentBlocks } from "./docx-extract";
import { MAX_ROW_CHARS } from "./docx-table";

const run = (text: string) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
const para = (text: string, pPr = "") => `<w:p>${pPr === "" ? "" : `<w:pPr>${pPr}</w:pPr>`}${text === "" ? "" : run(text)}</w:p>`;
const cell = (content: string, tcPr = "") => `<w:tc><w:tcPr>${tcPr}</w:tcPr>${content.startsWith("<") ? content : para(content)}</w:tc>`;
const row = (...cells: string[]) => `<w:tr>${cells.map((c) => (c.startsWith("<w:tc>") ? c : cell(c))).join("")}</w:tr>`;
const table = (...rows: string[]) => `<w:tbl><w:tblPr/>${rows.join("")}</w:tbl>`;
const span = (columns: number) => `<w:gridSpan w:val="${columns}"/>`;
const MERGE_START = `<w:vMerge w:val="restart"/>`;
const HEADER = "<w:trPr><w:tblHeader/></w:trPr>";

function read(body: string) {
  const result = documentBlocks(`<w:document><w:body>${body}</w:body></w:document>`);
  if (!result.ok) throw new Error(result.note);
  return result;
}
const texts = (body: string) => read(body).blocks.map((b) => b.text);

async function chunks(body: string, maxChars?: number) {
  const artifacts = mapDocxBlocksToArtifacts(read(body).blocks);
  const pages = artifacts.map((a) => ({ ...a.locator, text: a.body_text }));
  const base = { sourceVersionId: "v", parserGeneration: "g", dataClass: "public" as const };
  return (await chunkExtractedText({ ...base, pages, ...(maxChars === undefined ? {} : { maxChars }) })).map((c) => c.text);
}

const DRONES = table(row("Drone", "Payload kg", "Max wind m/s"), row("Falcon", "2.5", "12"), row("Heron", "", "8"));
const HEAD = "| Drone | Payload kg | Max wind m/s |\n| --- | --- | --- |";

describe("a table in a Word file is one block per row (#1133)", () => {
  it("keeps an empty cell's place, and says which row a block is", () => {
    expect(read(para("Limits") + DRONES + para("End")).blocks).toEqual([
      { sectionPath: "", text: "Limits" },
      { sectionPath: "", text: HEAD, table: "Word table 1 row 1" },
      { sectionPath: "", text: "| Falcon | 2.5 | 12 |", table: "Word table 1 row 2" },
      { sectionPath: "", text: "| Heron |  | 8 |", table: "Word table 1 row 3" },
      { sectionPath: "", text: "End" },
    ]);
  });

  it("gives a merged cell its columns, and leaves the cells under one merged down empty", () => {
    const merged = table(
      row("Drone", "Payload kg", "Max wind m/s"),
      row(cell("Falcon", MERGE_START), "2.5", "12"),
      row(cell("", "<w:vMerge/>"), "3.0", "9"),
      row(cell("not measured", span(2)), "7"),
    );
    expect(texts(merged).slice(1)).toEqual(["| Falcon | 2.5 | 12 |", "|  | 3.0 | 9 |", "| not measured |  | 7 |"]);
  });

  it("counts the columns a reader sees, not the grid lines Word keeps", () => {
    // Two columns, on a grid of five.
    const uneven = table(row(cell("Model", span(2)), cell("UAV-A17", span(3))), row(cell("Mass", span(2)), cell("7.5 kg", span(3))));
    expect(texts(uneven)).toEqual(["| Model | UAV-A17 |", "| Mass | 7.5 kg |"]);
  });

  it("puts a row that starts further right in its own columns", () => {
    const late = `<w:tr><w:trPr><w:gridBefore w:val="1"/></w:trPr>${cell("9")}${cell("4")}</w:tr>`;
    expect(texts(table(row("A", "B", "C"), late)).at(-1)).toBe("|  | 9 | 4 |");
  });

  it("takes the first row of two columns as a header only when Word marks it", () => {
    expect(texts(table(row("Model", "UAV-A17"), row("Mass", "7.5 kg")))).toEqual(["| Model | UAV-A17 |", "| Mass | 7.5 kg |"]);
    const marked = (header: string) => table(`<w:tr>${header}${cell("Item")}${cell("Value")}</w:tr>`, row("Mass", "7.5 kg"));
    expect(texts(marked(HEADER))[0]).toBe("| Item | Value |\n| --- | --- |");
    expect(texts(marked(`<w:trPr><w:tblHeader w:val="0"/></w:trPr>`))[0]).toBe("| Item | Value |");
  });

  it("ignores the cell and row properties from before a tracked change", () => {
    const old = `<w:tcPrChange w:id="1"><w:tcPr>${span(3)}<w:vMerge/></w:tcPr></w:tcPrChange>`;
    const oldRow = `<w:trPr><w:trPrChange w:id="2"><w:trPr><w:tblHeader/></w:trPr></w:trPrChange></w:trPr>`;
    expect(texts(table(`<w:tr>${oldRow}${cell("Mass", old)}${cell("7.5 kg")}</w:tr>`, row("Range", "2 km")))).toEqual([
      "| Mass | 7.5 kg |",
      "| Range | 2 km |",
    ]);
  });

  it("joins the paragraphs of a cell with a space, and skips an empty row", () => {
    expect(texts(table(row(cell(para("Check") + para("") + para("twice")), "x"), row("", ""), row("a", "b")))).toEqual([
      "| Check twice | x |",
      "| a | b |",
    ]);
  });

  it("notes text in a cell merged into the one above, which Word does not show", () => {
    const hidden = table(row(cell("a", MERGE_START), "1"), row(cell("old", "<w:vMerge/>"), "2"));
    expect(read(hidden)).toMatchObject({ blocks: [{ text: "| a | 1 |" }, { text: "|  | 2 |" }], notes: ["merged_cell_text_dropped"] });
  });

  it("numbers tables apart, and files the rows under their section", () => {
    const heading = para("Limits", `<w:pStyle w:val="Heading1"/>`);
    const blocks = read(heading + table(row("a", "b")) + para("") + table(row("c", "d"))).blocks;
    expect(blocks.slice(1)).toEqual([
      { sectionPath: "Limits", text: "| a | b |", table: "Word table 1 row 1" },
      { sectionPath: "Limits", text: "| c | d |", table: "Word table 2 row 1" },
    ]);
  });

  it.each([
    ["one column", table(row("a"), row("b")), ["a", "b"]],
    ["a table inside it", table(row(cell(table(row("a", "b")) + para("c")), "d")), ["a", "b", "c", "d"]],
    ["a heading inside it", table(row("a", cell(para("Title", `<w:pStyle w:val="Heading1"/>`))), row("b", "c")), ["a", "Title", "b", "c"]],
    ["a row that is a page of text", table(row("a", "b".repeat(MAX_ROW_CHARS)), row("c", "d")), ["a", "b".repeat(MAX_ROW_CHARS), "c", "d"]],
    ["more columns than Word allows", table(row(cell("a", span(1_000_000)), "b")), ["a", "b"]],
    ["no end", `<w:tbl>${row("a", "b")}`, ["a", "b"]],
    ["text outside its cells", `<w:tbl>${row("a", "b")}${para("c")}</w:tbl>`, ["a", "b", "c"]],
  ])("leaves a table with %s as paragraphs", (_, body, expected) => {
    expect(texts(body)).toEqual(expected);
  });

  it("takes time in proportion to a hostile table", () => {
    const started = performance.now();
    read(`<w:tbl>${"<w:tr><w:tc>".repeat(60_000)}</w:tbl>`);
    read("<w:tbl ".repeat(60_000));
    read(table(row("a", "b")).repeat(5_000));
    read(table(row(cell(para("a").repeat(40_000)), "b")));
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe("the artifacts of a Word table (#1133)", () => {
  it("are one per row, or several rows of one table when there are too many", () => {
    const map = (body: string) => mapDocxBlocksToArtifacts(read(body).blocks);
    expect(map(table(row("a", "b"), row("c", "d"))).map((a) => [a.locator, a.body_text])).toEqual([
      [{ table: "Word table 1 row 1" }, "| a | b |"],
      [{ table: "Word table 1 row 2" }, "| c | d |"],
    ]);
    const long = table(...Array.from({ length: MAX_ARTIFACTS + 1 }, (_, i) => row(`D${i}`, "8")));
    const grouped = map(long + para("") + table(row("a", "b")) + para("End"));
    expect(grouped.map((a) => a.locator)).toEqual([{ table: `Word table 1 rows 1-${MAX_ARTIFACTS + 1}` }, { table: "Word table 2 row 1" }, {}]);
    expect(grouped[0]?.notes).toEqual(["rows_grouped"]);
    expect(grouped[0]?.body_text.split("\n")).toHaveLength(MAX_ARTIFACTS + 1);
  });
});

describe("the passages of a Word table (#1133)", () => {
  it("hold its rows under the header, beside the text around it", async () => {
    expect(await chunks(para("Limits") + DRONES + para("End"))).toEqual([`Limits\n${HEAD}\n| Falcon | 2.5 | 12 |\n| Heron |  | 8 |\nEnd`]);
  });

  it("repeat the header when the table is cut, and never cut a row", async () => {
    const rows = [["Falcon", "2.5", "12"], ["Heron", "", "8"], ["Kite", "1.1", ""], ["Lark", "0.4", "6"]];
    const body = table(row("Drone", "Payload kg", "Max wind m/s"), ...rows.map((cells) => row(...cells)));
    expect(await chunks(body, 120)).toEqual([
      `${HEAD}\n| Falcon | 2.5 | 12 |\n| Heron |  | 8 |\n| Kite | 1.1 |  |`,
      `${HEAD}\n| Lark | 0.4 | 6 |`,
    ]);
  });

  it("never repeat the first row of a table without a header", async () => {
    const list = table(row("Model", "UAV-A17"), row("Mass", "7.5 kg"), row("Range", "2 km"));
    expect(await chunks(list, 40)).toEqual(["| Model | UAV-A17 |\n| Mass | 7.5 kg |", "| Range | 2 km |"]);
  });

  it("keep a table out of the one before it, whose header is not its own", async () => {
    expect(await chunks(DRONES + para("") + table(row("Mass", "7.5 kg")))).toEqual([
      `${HEAD}\n| Falcon | 2.5 | 12 |\n| Heron |  | 8 |`,
      "| Mass | 7.5 kg |",
    ]);
  });

  it("keep the header in a document with more rows than one set may hold", async () => {
    const rows = Array.from({ length: MAX_ARTIFACTS + 1 }, (_, i) => row(`D${i}`, "", "8"));
    const body = table(row("Drone", "Payload kg", "Max wind m/s"), ...rows) + para("End");
    const artifacts = mapDocxBlocksToArtifacts(read(body).blocks);
    expect(artifacts.map((a) => a.locator)).toEqual([{ table: `Word table 1 rows 1-${MAX_ARTIFACTS + 2}` }, {}]);
    expect(artifacts[0]?.notes).toEqual(["rows_grouped"]);
    const found = await chunks(body);
    expect(found.slice(0, -1).every((text) => text.startsWith(HEAD))).toBe(true);
    expect(found.join("\n").match(/^\| D\d+ \| {2}\| 8 \|$/gm)).toHaveLength(MAX_ARTIFACTS + 1);
  });
});
