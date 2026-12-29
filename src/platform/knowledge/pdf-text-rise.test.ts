import { describe, expect, it } from "vitest";

import { buildSyntheticPdf } from "./fixtures";
import { extractPdfTextLayer } from "./pdf-text-extract";

/** The text of a page that shows `operators` in one text object. */
async function read(operators: string): Promise<string> {
  const pages = [{ content: `BT /F1 12 Tf 72 720 Td ${operators} ET`, compressed: true }];
  return (await extractPdfTextLayer(await buildSyntheticPdf({ pages }))).text;
}

describe("a PDF superscript set with text rise (#1133)", () => {
  it.each([
    ["a power", "(Soil 10) Tj 5 Ts /F1 7 Tf (6) Tj 0 Ts /F1 12 Tf ( ohm) Tj", "Soil 10⁶ ohm"],
    ["a sign", "(10) Tj 5 Ts (-9) Tj 0 Ts ( s) Tj", "10⁻⁹ s"],
    ["a sign and a digit apart", "(10) Tj 5 Ts (-) Tj (9) Tj 0 Ts ( s) Tj", "10⁻⁹ s"],
    ["pieces of one array", "(10) Tj 5 Ts [(1) 20 (2)] TJ 0 Ts (.) Tj", "10¹²."],
    ["the last text of a page", "(area in m) Tj 4 Ts (2) Tj", "area in m²"],
    ["a rise that is still on after the text object", "(m) Tj 4 Ts ET BT 72 700 Td (2) Tj", "m\n²"],
  ])("reads %s", async (_, operators, text) => {
    expect(await read(operators)).toBe(text);
  });

  it.each([
    ["letters", "(1) Tj 5 Ts (st) Tj 0 Ts ( flight) Tj", "1st flight"],
    ["a digit whose letters follow raised too", "(note) Tj 5 Ts (1) Tj (st) Tj 0 Ts (.) Tj", "note1st."],
    ["a subscript", "(H) Tj -3 Ts (2) Tj 0 Ts (O) Tj", "H2O"],
    ["text after the rise is back at zero", "(10) Tj 5 Ts 0 Ts (6) Tj", "106"],
    ["a rise without a number", "(10) Tj Ts (6) Tj", "106"],
    // Without the rise there is only a move, which does not say what moved. A known limit (T-212).
    ["a digit that is moved up instead", "(10) Tj 14 5 Td (6) Tj", "10\n6"],
  ])("leaves %s as typed", async (_, operators, text) => {
    expect(await read(operators)).toBe(text);
  });

  it("keeps the rise with the graphics state", async () => {
    expect(await read("(m) Tj q 4 Ts (2) Tj Q (3) Tj")).toBe("m²3");
    expect(await read("(m) Tj 4 Ts q 0 Ts (3) Tj Q (2) Tj")).toBe("m3²");
  });

  it("ends a superscript at a word gap and at a line", async () => {
    expect(await read("(a) Tj 5 Ts [(1) -250 (st)] TJ")).toBe("a¹ st");
    expect(await read("14 TL (a) Tj 5 Ts (1) Tj T* (st) Tj")).toBe("a¹\nst");
  });

  it("does not hold a raised text of any length: a long one stays as typed", async () => {
    const digits = "7".repeat(50_000);
    expect(await read(`(a) Tj 5 Ts (${digits}) Tj 0 Ts (b) Tj`)).toBe(`a${digits}b`);
    expect(await read(`(a) Tj 5 Ts ${"(7) Tj ".repeat(1_000)}0 Ts (b) Tj`)).toBe(`a${"7".repeat(1_000)}b`);
  });
});
