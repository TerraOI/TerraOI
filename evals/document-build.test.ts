import { describe, expect, it } from "vitest";

import { readZipEntries } from "@/platform/knowledge/ooxml-zip";

import { buildDocument } from "./document-build";
import { says } from "./document-checks";

const FRONT = "---\ntitle: Test\nversion: 1\ndataClass: internal\nproject: tenant-wide\n---\n";

describe("synthetic document builder (T-315)", () => {
  it("prints the pages between two markers as blank ones, so a page keeps its number", () => {
    const pdf = buildDocument("SYNTH-T", `${FRONT}<!-- page 2 -->\n## 1 Title (a \\ b)\n`);
    const text = Buffer.from(pdf.bytes).toString("latin1");
    expect(pdf).toMatchObject({ fileName: "SYNTH-T.pdf", parts: 2, project: null });
    expect(text).toContain("/F2 10 Tf (1 Title \\(a \\\\ b\\)) Tj");
    // Every xref offset points at its object, so strict readers open the file too.
    const offsets = [...text.matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
    offsets.forEach((at, i) => expect(text.startsWith(`${i + 1} 0 obj`, at)).toBe(true));
    expect(offsets).toHaveLength(8);
  });

  it("builds a workbook whose table row N is sheet row N", async () => {
    const book = buildDocument("SYNTH-T", `${FRONT}<!-- sheet One -->\n| A | B |\n|---|---|\n| | x < y |\n`);
    const zip = await readZipEntries(book.bytes, 1_000_000);
    const sheet = zip.ok ? zip.entries.find((entry) => entry.name === "xl/worksheets/sheet1.xml") : undefined;
    expect(Buffer.from(sheet?.data ?? []).toString()).toContain('<row r="2"><c r="B2" t="inlineStr"><is><t>x &lt; y</t></is></c></row>');
  });

  it.each([
    ["text outside a marker", "stray\n<!-- page 1 -->\nx"],
    ["pages out of order", "<!-- page 2 -->\nx\n<!-- page 1 -->\ny"],
    ["a character the PDF font cannot show", "<!-- page 1 -->\n\u2265 5"],
    ["more lines than a page holds", `<!-- page 1 -->\n${"x\n".repeat(60)}`],
    ["a sheet with a header and no rows", "<!-- sheet One -->\n| A | B |\n|---|---|"],
    ["a line that is not a table row in a sheet", "<!-- sheet One -->\n| A | B |\n|---|---|\nstray\n| 1 | 2 |"],
  ])("refuses %s", (_, body) => {
    expect(() => buildDocument("SYNTH-T", FRONT + body)).toThrow(/^SYNTH-T: /);
  });
});

describe("the passage check (T-315)", () => {
  it.each([
    ["Nominal trace spacing 0.24 m.", true],
    ["Nominal trace spacing 0.24 m, checked daily", true],
    ["Nominal trace spacing 0.24 mm.", false],
    ["Nominal trace spacing 0.24 m/s.", false],
    ["Nominal trace spacing 10.24 m.", false],
    ["Nominal trace spacing 5.0.24 m.", false],
  ])("reads '0.24 m' in '%s' as a whole value with its unit: %s", (passage, expected) => {
    expect(says(passage, "0.24 m")).toBe(expected);
  });

  it("does not read a longer number as the one expected, and takes the phrase literally", () => {
    expect(says("version 1.2", "version 1.2")).toBe(true);
    expect(says("version 1.2.", "version 1.2")).toBe(true);
    expect(says("version 1.2.5", "version 1.2")).toBe(false);
    expect(says("version 1.25", "version 1.2")).toBe(false);
    expect(says("version 1x2", "version 1.2")).toBe(false);
    expect(says("velocity calibration 0.083 m/ns (line 1)", "0.083 m/ns")).toBe(true);
  });
});
