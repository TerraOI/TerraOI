import { describe, expect, it } from "vitest";

import { displayNumber, readNumberFormats } from "./xlsx-number-format";

const escapeXml = (text: string) => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** What a cell that stores `raw` reads as under the format `code`, and the notes. */
function show(raw: string, code: string) {
  const styles =
    `<styleSheet><numFmts><numFmt numFmtId="164" formatCode="${escapeXml(code)}"/></numFmts>` +
    `<cellXfs><xf numFmtId="164"/></cellXfs></styleSheet>`;
  const notes: string[] = [];
  return { value: displayNumber(raw, 0, readNumberFormats(styles, null, []), notes), notes };
}
const kept = (value: string) => ({ value, notes: ["number_format_text_dropped"] });

describe("the text of an Excel number format (#1133)", () => {
  it.each([
    ["120", '0" kg"', "120 kg"],
    ["1200.5", '#,##0.0 "kg"', "1200.5 kg"],
    ["0.5", '"±"0.0', "±0.5"],
    ["0.5", '"±" 0.0 "mm"', "± 0.5 mm"],
    ["120", "0\\ \\k\\g", "120 kg"],
    ["120", 'General" kg"', "120 kg"],
    ["12", '$0" per hour"', "$12 per hour"],
    ["7", '0.0_)" m"', "7 m"],
    ["5", '0"%"', "5%"],
    ["0.45", '0%" RH"', "45% RH"],
    ["4.3499999999999996", '0.0" V"', "4.35 V"],
    // The digits are the number's own, as #863 ruled, not the format's.
    ["120.46", '0.0" kg"', "120.46 kg"],
  ])("shows %s under %s as %s", (raw, code, value) => {
    expect(show(raw, code)).toEqual({ value, notes: [] });
  });

  it("puts a negative number's sign first, as Excel does", () => {
    expect(show("-120", '0" kg"').value).toBe("-120 kg");
    expect(show("-42", '"SN-"00000').value).toBe("-SN-00042");
  });

  it("pads a whole number to the format's zeros", () => {
    expect(show("42", '"SN-"00000')).toEqual({ value: "SN-00042", notes: [] });
    expect(show("1234567", '"SN-"00000').value).toBe("SN-1234567");
    expect(show("42", '"SN-"#000').value).toBe("SN-042");
  });

  it.each([
    ["42.5", '"SN-"00000'],
    ["1E3", '"SN-"00000'],
    ["5", '00.0" kg"'],
    ["42", '0,000" kg"'],
    ["42", '0#" kg"0'],
  ])("keeps %s under %s, with a note, when it cannot be padded exactly", (raw, code) => {
    expect(show(raw, code)).toEqual(kept(raw));
  });

  it.each([
    ["several sections", '0" kg";-0" kg"'],
    ["a condition", '[>=1000]0" t"'],
    ["a scaling comma", '0.0," t"'],
    ["a scaling comma after the decimals", '0.0,," Mt"'],
    ["a fraction", '# ?/?" in"'],
    ["an exponent", '0.00E+00" Pa"'],
    ["text inside the number", '000"-"0000'],
    ["text in place of the number", '"see note"'],
    ["a fill character", '"$"* 0.00'],
    ["a quote that is not closed", '0" kg"" x'],
  ])("keeps the number, with a note, under %s", (_, code) => {
    expect(show("1500", code)).toEqual(kept("1500"));
  });

  it.each(["#,##0.00", "00000", "$#,##0", "[Red]0.00;[Blue]-0.00", "#\\ ##0", '0" "', "0.00E+00"])("changes and notes nothing under %s, which adds no text", (code) => {
    expect(show("1500", code)).toEqual({ value: "1500", notes: [] });
  });

  it("leaves dates and times to their ISO form", () => {
    expect(show("45291", 'yyyy\\-mm\\-dd')).toEqual({ value: "2023-12-31", notes: [] });
    expect(show("45291", '"Due "yyyy')).toEqual({ value: "2023-12-31", notes: [] });
  });

  it("notes nothing for a cell without a number", () => {
    expect(show("", '0" kg"')).toEqual({ value: "", notes: [] });
  });
});
