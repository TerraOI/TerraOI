import { describe, expect, it } from "vitest";

import { displayNumber, formatKind, readNumberFormats, type XlsxNumberFormats } from "./xlsx-number-format";

const MAIN_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";

/** A styles part whose `cellXfs` index i uses `numFmtIds[i]`; `numFmts` maps custom ids to codes. */
function stylesXml(numFmtIds: number[], numFmts: Record<number, string> = {}): string {
  const fmts = Object.entries(numFmts)
    .map(([id, code]) => `<numFmt numFmtId="${id}" formatCode="${code}"/>`)
    .join("");
  const xfs = numFmtIds.map((id) => `<xf numFmtId="${id}" fontId="0" xfId="0"/>`).join("");
  return `<?xml version="1.0"?><styleSheet xmlns="${MAIN_NS}"><numFmts count="${Object.keys(numFmts).length}">${fmts}</numFmts><cellXfs count="${numFmtIds.length}">${xfs}</cellXfs></styleSheet>`;
}

function formats(numFmtIds: number[], numFmts: Record<number, string> = {}, date1904 = false): XlsxNumberFormats {
  const workbook = date1904 ? `<workbook xmlns="${MAIN_NS}"><workbookPr date1904="1"/></workbook>` : null;
  return readNumberFormats(stylesXml(numFmtIds, numFmts), workbook, []);
}

/** Renders `raw` under a single-xf workbook whose only style uses `numFmtId`. */
function show(raw: string, numFmtId: number, numFmts: Record<number, string> = {}, date1904 = false) {
  const notes: string[] = [];
  const value = displayNumber(raw, 0, formats([numFmtId], numFmts, date1904), notes);
  return { value, notes };
}

describe("formatKind (T-212)", () => {
  it.each([
    ["General", "general"],
    ["0.00", "general"],
    ['#,##0.0 "kg"', "general"],
    ['0 "days"', "general"],
    ["[Red]0.00;[Blue]-0.00", "general"],
    ["@", "general"],
    ["0.00E+00", "general"],
    ["0%", "percent"],
    ["0.0%", "percent"],
    ["yyyy-mm-dd", "date"],
    ["d-mmm-yy", "date"],
    ["mmmm", "date"],
    ["[$-409]d/m/yyyy", "date"],
    ["dd/mm/yyyy;@", "date"],
    ["yyyy-mm-dd hh:mm:ss", "datetime"],
    ["m/d/yy h:mm AM/PM", "datetime"],
    ["h:mm", "time"],
    ["hh:mm:ss AM/PM", "time"],
    ["mm:ss", "time"],
    ["[h]:mm:ss", "elapsed"],
    ["[mm]:ss", "elapsed"],
  ])("classifies %s as %s", (code, kind) => {
    expect(formatKind(code)).toBe(kind);
  });

  it("ignores date letters inside quoted text and escapes", () => {
    expect(formatKind('0 "d"')).toBe("general");
    expect(formatKind("0\\d")).toBe("general");
    expect(formatKind('"%"0')).toBe("general");
  });
});

describe("displayNumber: dates (T-212)", () => {
  it("renders built-in date ids 14-17 as an ISO-8601 date", () => {
    for (const id of [14, 15, 16, 17]) {
      expect(show("45291", id)).toEqual({ value: "2023-12-31", notes: [] });
    }
  });

  it("renders built-in date-time id 22 and time ids 18-21, 45, 47 in ISO-8601", () => {
    expect(show("45291.5", 22).value).toBe("2023-12-31T12:00:00");
    for (const id of [18, 19, 20, 21, 45, 47]) {
      expect(show("0.75", id).value).toBe("18:00:00");
    }
    // A time format on a date-time serial shows the time of day only.
    expect(show("45291.25", 20).value).toBe("06:00:00");
  });

  it("renders elapsed time (id 46, [h]:mm:ss) as total hours, not a time of day", () => {
    expect(show("1.5", 46).value).toBe("36:00:00");
    expect(show("0.0006944444444444445", 46).value).toBe("0:01:00");
  });

  it("renders [mm]:ss and [ss] as h:mm:ss too, so minutes or seconds are never read as hours", () => {
    // Excel shows 2160:00 and 129600; the duration is the same, and h:mm:ss needs no format to read.
    expect(show("1.5", 164, { 164: "[mm]:ss" })).toEqual({ value: "36:00:00", notes: [] });
    expect(show("1.5", 164, { 164: "[ss]" })).toEqual({ value: "36:00:00", notes: [] });
  });

  it("renders a 1900 date-time serial under 1 as its time of day, with a note that it has no date", () => {
    // Excel shows "1900-01-00 18:00", a day that does not exist.
    expect(show("0.75", 22)).toEqual({ value: "18:00:00", notes: ["excel_1900_day_zero"] });
    expect(show("0", 22)).toEqual({ value: "00:00:00", notes: ["excel_1900_day_zero"] });
    expect(show("0.999999999", 22)).toEqual({ value: "1900-01-01T00:00:00", notes: [] });
    expect(show("0.75", 22, {}, true)).toEqual({ value: "1904-01-01T18:00:00", notes: [] });
    // A date-only format has nothing left to show, so it stays raw.
    expect(show("0.75", 14)).toEqual({ value: "0.75", notes: ["date_serial_out_of_range"] });
  });

  it("rounds to the nearest second and carries into the next day", () => {
    expect(show("45291.99999999", 22).value).toBe("2024-01-01T00:00:00");
  });

  it("renders a custom date and date-time format", () => {
    expect(show("45291", 164, { 164: "yyyy-mm-dd" }).value).toBe("2023-12-31");
    expect(show("45291.5", 165, { 165: "dd/mm/yyyy hh:mm" }).value).toBe("2023-12-31T12:00:00");
  });

  it("handles the 1900 leap-year bug at serial 60 with a note", () => {
    expect(show("1", 14)).toEqual({ value: "1900-01-01", notes: [] });
    expect(show("59", 14)).toEqual({ value: "1900-02-28", notes: [] });
    expect(show("60", 14)).toEqual({ value: "1900-02-29", notes: ["excel_1900_leap_day"] });
    expect(show("61", 14)).toEqual({ value: "1900-03-01", notes: [] });
  });

  it("uses the 1904 date system when workbookPr sets date1904", () => {
    expect(show("0", 14, {}, true).value).toBe("1904-01-01");
    expect(show("43829", 14, {}, true).value).toBe("2023-12-31");
    expect(show("60", 14, {}, true)).toEqual({ value: "1904-03-01", notes: [] });
  });

  it("reads date1904 from a prefixed workbookPr and from date1904='true'", () => {
    const prefixed = `<x:workbook xmlns:x="${MAIN_NS}"><x:workbookPr date1904='true'/></x:workbook>`;
    expect(readNumberFormats(stylesXml([14]), prefixed, []).date1904).toBe(true);
    const off = `<workbook xmlns="${MAIN_NS}"><workbookPr date1904="0" defaultThemeVersion="1"/></workbook>`;
    expect(readNumberFormats(stylesXml([14]), off, []).date1904).toBe(false);
  });

  it("keeps the raw value with a note for a date serial Excel cannot show as a date", () => {
    expect(show("0", 14)).toEqual({ value: "0", notes: ["date_serial_out_of_range"] });
    expect(show("-1", 14)).toEqual({ value: "-1", notes: ["date_serial_out_of_range"] });
    expect(show("2958466", 14)).toEqual({ value: "2958466", notes: ["date_serial_out_of_range"] });
    expect(show("2958465", 14).value).toBe("9999-12-31");
  });

  it("leaves a non-numeric value under a date format unchanged", () => {
    expect(show("TBD", 14)).toEqual({ value: "TBD", notes: [] });
    expect(show("", 14)).toEqual({ value: "", notes: [] });
  });
});

describe("displayNumber: percent and general (T-212)", () => {
  it("renders built-in percent ids 9 and 10 with full precision", () => {
    expect(show("0.125", 9).value).toBe("12.5%");
    expect(show("0.07", 10).value).toBe("7%");
    expect(show("1", 9).value).toBe("100%");
    expect(show("-0.035", 166, { 166: "0.0%" }).value).toBe("-3.5%");
  });

  it("writes very large and very small percents in plain digits, never with an exponent", () => {
    expect(show("1e19", 9).value).toBe(`1${"0".repeat(21)}%`);
    expect(show("-1.25e20", 9).value).toBe(`-125${"0".repeat(20)}%`);
    expect(show("1e-9", 9).value).toBe("0.0000001%");
    expect(show("1e307", 9).value).toBe(`1${"0".repeat(309)}%`);
    expect(show("0", 9).value).toBe("0%");
    expect(show("0.333333333333333", 9).value).toBe("33.3333333333333%");
  });

  it("keeps a general or plain number of up to 15 digits as stored, with no note", () => {
    expect(show("45291", 0)).toEqual({ value: "45291", notes: [] });
    expect(show("120.5", 4)).toEqual({ value: "120.5", notes: [] });
    expect(show("120.5", 167, { 167: '0.0 "kg"' })).toEqual({ value: "120.5", notes: [] });
    // Zeros that only place the decimal point, or follow the last digit, are not significant.
    for (const stored of ["1.23456789012345", "0.000123456789012345", "1.23456789012345E-3", "4.3500000000000000", "5E-2", "0"]) {
      expect(show(stored, 0)).toEqual({ value: stored, notes: [] });
    }
  });
});

// #863. Except where a test says otherwise, the expected text is what Excel 16.0 shows in the formula bar.
describe("displayNumber: a general number at Excel's 15 digits (T-212)", () => {
  it.each([
    ["4.3499999999999996", "4.35"],
    ["-4.3499999999999996", "-4.35"],
    ["5.0000000000000003E-2", "0.05"],
    ["-5.0000000000000003e-2", "-0.05"],
    ["1.2345678901234567E+3", "1234.56789012346"],
    ["12345678901234.567", "12345678901234.6"],
    ["+4.3499999999999996", "4.35"],
    [".34999999999999998", "0.35"],
    ["0.12345678901234567", "0.123456789012346"],
  ])("shows %s as %s", (stored, shown) => {
    expect(show(stored, 0)).toEqual({ value: shown, notes: [] });
  });

  it("covers every format that is not a date, time or percent, and a workbook with no styles", () => {
    expect(show("4.3499999999999996", 2).value).toBe("4.35");
    expect(show("4.3499999999999996", 49).value).toBe("4.35");
    expect(show("4.3499999999999996", 167, { 167: '0.0 "kg"' }).value).toBe("4.35");
    expect(displayNumber("4.3499999999999996", 0, readNumberFormats(null, null, []), [])).toBe("4.35");
  });

  it("never changes a whole number, which may be a serial number", () => {
    // The double nearest to 9007199254740993 is 9007199254740992; the last four are whole in value.
    for (const stored of [
      "1234567890123456",
      "-1234567890123456",
      "9007199254740993",
      "12345678901234567890",
      "0012345678901234567",
      "1.2345678901234567E+20",
      "1.2345678901234567E16",
      "1234567890123456.0",
      "12345678901234567000E-3",
    ]) {
      expect(show(stored, 0)).toEqual({ value: stored, notes: [] });
    }
  });

  it("carries, so a value that is not whole can be shown as a whole number", () => {
    expect(show("9.9999999999999995", 0).value).toBe("10");
    expect(show("0.99999999999999989", 0).value).toBe("1");
    expect(show("-99.999999999999986", 0).value).toBe("-100");
    expect(show("123456789012345.67", 0).value).toBe("123456789012346");
    expect(show("999999999999999.88", 0).value).toBe("1000000000000000");
  });

  it("rounds the number Excel holds, not the text, and an exact half towards zero", () => {
    // The double nearest to this text is just under the half.
    expect(show("1.234567890123455", 0).value).toBe("1.23456789012345");
    expect(show("883366444340582.5", 0).value).toBe("883366444340582");
    expect(show("883366444340582.62", 0).value).toBe("883366444340583");
  });

  it("keeps the stored text when the result would need an exponent", () => {
    // Excel writes up to 21 characters without an exponent.
    expect(show("1.2345678901234567E-5", 0).value).toBe("0.0000123456789012346");
    expect(show("-1.2345678901234567E-5", 0).value).toBe("-0.0000123456789012346");
    expect(show("1.2000000000000001E-7", 0).value).toBe("0.00000012");
    for (const stored of ["1.2345678901234567E-6", "0.0000012345678901234567", "1.2345678901234567E-300", "1.2345678901234567E-400"]) {
      expect(show(stored, 0)).toEqual({ value: stored, notes: [] });
    }
  });

  it("keeps a number with more than 15 digits before the point: rounding would change its whole part", () => {
    // Excel's formula bar shows 1234567890123460.
    expect(show("1234567890123456.7", 0)).toEqual({ value: "1234567890123456.7", notes: [] });
  });

  it("keeps the stored value and its note when the style is unresolved", () => {
    expect(show("4.3499999999999996", 200)).toEqual({ value: "4.3499999999999996", notes: ["number_format_unresolved"] });
    const notes: string[] = [];
    expect(displayNumber("4.3499999999999996", 5, formats([0]), notes)).toBe("4.3499999999999996");
    expect(notes).toEqual(["number_format_unresolved"]);
  });

  it("keeps text that is not a decimal number, however long", () => {
    for (const stored of ["", " ", "TBD", "1.2345678901234567.8", "0x1234567890ABCDEF1", "Infinity", "."]) {
      expect(show(stored, 0)).toEqual({ value: stored, notes: [] });
    }
    const started = performance.now();
    for (const stored of [`${"1".repeat(1_000_000)}x`, `0.${"10".repeat(500_000)}x`, `1${"0".repeat(1_000_000)}1`]) {
      expect(show(stored, 0).value === stored).toBe(true);
    }
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("readNumberFormats: unresolved and bounded (T-212)", () => {
  it("keeps the raw value with a note when the style index is not in cellXfs", () => {
    const notes: string[] = [];
    expect(displayNumber("45291", 5, formats([0, 14]), notes)).toBe("45291");
    expect(notes).toEqual(["number_format_unresolved"]);
  });

  it("keeps the raw value with a note for a custom or locale-specific id with no numFmt entry", () => {
    expect(show("45291", 200)).toEqual({ value: "45291", notes: ["number_format_unresolved"] });
    expect(show("45291", 27)).toEqual({ value: "45291", notes: ["number_format_unresolved"] });
  });

  it("indexes cellXfs only, not cellStyleXfs, and decodes formatCode entities", () => {
    // Excel writes quotes as `&quot;`: undecoded, the `;` in `&quot;` would end the first section before `yyyy`.
    const xml = `<styleSheet xmlns="${MAIN_NS}"><numFmts><numFmt numFmtId="164" formatCode="0.0&quot;kg&quot;"/><numFmt numFmtId="165" formatCode="&quot;Due &quot;yyyy&quot;-&quot;mm&quot;-&quot;dd"/></numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="164"><alignment horizontal="left"/></xf><xf numFmtId="165"/></cellXfs><dxfs><dxf><numFmt numFmtId="164" formatCode="yyyy"/></dxf></dxfs></styleSheet>`;
    const parsed = readNumberFormats(xml, null, []);
    const notes: string[] = [];
    expect(displayNumber("45291", 0, parsed, notes)).toBe("45291");
    expect(displayNumber("45291", 1, parsed, notes)).toBe("45291kg");
    expect(displayNumber("45291", 2, parsed, notes)).toBe("2023-12-31");
    expect(notes).toEqual([]);
  });

  it("treats a missing styles part as general for unstyled cells and notes a styled one", () => {
    const parsed = readNumberFormats(null, null, []);
    const notes: string[] = [];
    expect(displayNumber("45291", 0, parsed, notes)).toBe("45291");
    expect(notes).toEqual([]);
    expect(displayNumber("45291", 3, parsed, notes)).toBe("45291");
    expect(notes).toEqual(["number_format_unresolved"]);
  });

  it("reads prefixed styles and stays linear on a part full of unclosed tags", () => {
    const prefixed = `<x:styleSheet xmlns:x="${MAIN_NS}"><x:cellXfs><x:xf numFmtId="0"/><x:xf numFmtId="10"/></x:cellXfs></x:styleSheet>`;
    expect(displayNumber("0.5", 1, readNumberFormats(prefixed, null, []), [])).toBe("50%");

    const hostile = `<styleSheet>${"<numFmts ".repeat(100_000)}<cellXfs>${"<xf ".repeat(200_000)}</cellXfs>${"<cellXfs ".repeat(100_000)}`;
    const started = performance.now();
    const parsed = readNumberFormats(hostile, `<workbook>${"<workbookPr ".repeat(100_000)}`, []);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(parsed.xfKinds).toHaveLength(1);
  });

  it("does not classify a format code over 255 characters, and classifies each custom id once", () => {
    // Excel caps codes at 255 characters. An unclosed-bracket code is quadratic to strip, and before
    // the cap it was re-classified for every <xf> pointing at it: these 4,000 xfs took about 13 s.
    const longCode = "[".repeat(3_000);
    const xml = stylesXml([...Array<number>(4_000).fill(164), 165], { 164: longCode, 165: "0.0%" });
    const started = performance.now();
    const parsed = readNumberFormats(xml, null, []);
    expect(performance.now() - started).toBeLessThan(2_000);

    const notes: string[] = [];
    expect(displayNumber("45291", 0, parsed, notes)).toBe("45291");
    expect(notes).toEqual(["number_format_unresolved"]);
    expect(displayNumber("0.125", 4_000, parsed, [])).toBe("12.5%");
    // A code of exactly 255 characters is still classified.
    const edge = "0%" + " ".repeat(253);
    expect(displayNumber("0.5", 0, formats([166], { 166: edge }), [])).toBe("50%");
    expect(displayNumber("0.5", 0, formats([167], { 167: edge + " " }), [])).toBe("0.5");
  });

  it("refuses a styles part over the size cap with a note and keeps raw values", () => {
    const notes: string[] = [];
    const parsed = readNumberFormats(stylesXml([14]), null, notes, 64);
    expect(notes).toEqual(["styles_too_large"]);
    const cellNotes: string[] = [];
    expect(displayNumber("45291", 0, parsed, cellNotes)).toBe("45291");
  });
});
