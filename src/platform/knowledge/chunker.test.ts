import { describe, expect, it } from "vitest";

import { chunkExtractedText, DEFAULT_MAX_CHUNK_CHARS, parseAtxHeading } from "./chunker";

/**
 * T-113 acceptance, written first (packet "Acceptance tests"; plan §7.2 steps 4–5, §6.2).
 *
 * The two properties this file pins are the ones later stages depend on: a chunk's identity must be
 * stable for the same (source version, parser generation) so a re-run is a no-op rather than a second
 * set of rows, and every chunk must carry the **highest** data class among its inputs, because a chunk
 * that quietly dropped to `internal` would become embeddable in an index it was never cleared for.
 */

const VERSION = "11111111-1111-4111-8111-111111111111";

async function chunked(
  text: string,
  options: Parameters<typeof chunkExtractedText>[0] extends infer T ? Partial<T> : never = {},
) {
  const input = {
    sourceVersionId: VERSION,
    parserGeneration: "v1",
    dataClass: "public" as const,
    ...options,
    text,
  };
  return chunkExtractedText(input);
}

describe("chunking keeps the structure that makes a chunk quotable (plan §7.2 step 4)", () => {
  it("attaches the heading to the rows under it, so a locator survives the split", async () => {
    const chunks = await chunked(
      ["## Site procedure", "", "Hold the trigger for two seconds, then release.", ""].join("\n"), { markdown: true },
    );
    expect(chunks).toHaveLength(1);
    const [chunk] = chunks;
    expect(chunk?.headings).toContain("Site procedure");
    expect(chunk?.text).toContain("Hold the trigger");
  });

  it("keeps the heading and the first row in the same chunk when a section is split", async () => {
    const rows = Array.from({ length: 40 }, (_unused, i) => `Row ${i}: gain 4, frequency 400 MHz.`).join("\n\n");
    const chunks = await chunked(`## GPR settings\n\n${rows}`, { maxChars: 240, markdown: true });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.headings).toContain("GPR settings");
    }
  });

  it("carries a table header into every continuation chunk of that table", async () => {
    const header = "| line | depth | result |";
    const separator = "| --- | --- | --- |";
    const rows = Array.from(
      { length: 30 },
      (_unused, i) => `| L${i} | 1.2 m | rebar at ${i} cm |`,
    ).join("\n");
    const chunks = await chunked([header, separator, rows].join("\n"), { maxChars: 200 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.text).toContain("line");
      expect(chunk.text).toContain("depth");
      expect(chunk.text).toContain("result");
    }
  });

  it("does not repeat a table header longer than the packing target: every row once, no copy per row", async () => {
    // Repeated, this 20,000-character header over 5,000 short rows made 100 MB of chunks from 69 KB.
    const header = `| ${"h".repeat(20_000)} |`;
    const rows = Array.from({ length: 5_000 }, (_unused, i) => `| r${i} |`);
    const table = [header, ...rows].join("\n");
    const chunks = await chunked(table);
    expect(chunks.reduce((total, chunk) => total + chunk.text.length, 0)).toBeLessThanOrEqual(2 * table.length);
    expect(chunks.flatMap((chunk) => chunk.text.split("\n"))).toEqual([header, ...rows]);
  });

  it("does not repeat a header and separator that together pass half the packing target", async () => {
    const header = `| ${"h".repeat(50)} |`;
    const separator = `| ${"-".repeat(50)} |`;
    const rows = Array.from({ length: 200 }, (_unused, i) => `| r${i} |`);
    // 54 characters and a newline each: 110, against half of 200.
    const chunks = await chunked([header, separator, ...rows].join("\n"), { maxChars: 200 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.flatMap((chunk) => chunk.text.split("\n"))).toEqual([header, separator, ...rows]);
  });

  it("still repeats a header of exactly half the packing target, and the chunks stay under three times the text", async () => {
    const header = `| ${"h".repeat(95)} |`;
    const rows = Array.from({ length: 500 }, (_unused, i) => `| r${i} |`);
    const table = [header, ...rows].join("\n");
    // 99 characters and a newline: 100, half of 200.
    const chunks = await chunked(table, { maxChars: 200 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.text.startsWith(`${header}\n`)).toBe(true);
    expect(chunks.reduce((total, chunk) => total + chunk.text.length, 0)).toBeLessThanOrEqual(3 * table.length);
    expect(chunks.flatMap((chunk) => chunk.text.split("\n").slice(1))).toEqual(rows);
  });
});

describe("chunk identity is a function of (source version, parser generation, position, content)", () => {
  it("is a uuid, because knowledge_chunks.id is a uuid primary key", async () => {
    const chunks = await chunked("One.\n");
    expect(chunks[0]?.chunkId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("is stable across runs for the same version and parser generation", async () => {
    const text = "## A\n\nOne.\n\n## B\n\nTwo.\n";
    const first = await chunked(text, { markdown: true });
    const second = await chunked(text, { markdown: true });
    expect(first.map((chunk) => chunk.chunkId)).toEqual(second.map((chunk) => chunk.chunkId));
    expect(first.map((chunk) => chunk.ordinal)).toEqual([0, 1]);
  });

  it("changes when the parser generation changes, so a re-parse is a new set, not an update", async () => {
    const text = "One.\n";
    const v1 = await chunked(text, { parserGeneration: "v1" });
    const v2 = await chunked(text, { parserGeneration: "v2" });
    expect(v1[0]?.chunkId).not.toBe(v2[0]?.chunkId);
  });

  it("changes when the source version changes, and when the text changes", async () => {
    const a = await chunked("One.\n", { sourceVersionId: VERSION });
    const b = await chunked("One.\n", { sourceVersionId: "22222222-2222-4222-8222-222222222222" });
    const c = await chunked("One changed.\n", { sourceVersionId: VERSION });
    expect(a[0]?.chunkId).not.toBe(b[0]?.chunkId);
    expect(a[0]?.chunkId).not.toBe(c[0]?.chunkId);
  });

  it("assigns distinct ids to identical text at different positions", async () => {
    // maxChars keeps the two identical paragraphs in separate chunks: with the default cap they
    // pack into one chunk, which would satisfy "different positions" trivially and test nothing.
    const chunks = await chunked("Same.\n\nSame.\n", { maxChars: 7 });
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.text).toBe("Same.");
    expect(chunks[1]?.text).toBe("Same.");
    expect(chunks[0]?.chunkId).not.toBe(chunks[1]?.chunkId);
  });
});

describe("page locators survive the split (F12, knowledge_chunks.locator)", () => {
  it("attributes each chunk to the page its text came from", async () => {
    const chunks = await chunkExtractedText({
      sourceVersionId: VERSION,
      parserGeneration: "ocr-2026-10",
      dataClass: "public",
      markdown: true,
      pages: [
        { page: 1, text: "## Cover\n\nSite survey of plot 12, executed 2026-10-04." },
        { page: 2, text: "## Findings\n\nRebar at 12 cm along line L1." },
      ],
    });
    expect(chunks.map((chunk) => chunk.page)).toEqual([1, 2]);
    expect(chunks.map((chunk) => chunk.headings)).toEqual([["Cover"], ["Findings"]]);
  });

  it("splits a page-sized block without losing the page it belongs to", async () => {
    const rows = Array.from({ length: 20 }, (_unused, i) => `Line L${i}: rebar response.`).join("\n");
    const chunks = await chunkExtractedText({
      sourceVersionId: VERSION,
      parserGeneration: "v1",
      dataClass: "internal",
      maxChars: 120,
      pages: [{ page: 7, text: rows }],
    });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.page).toBe(7);
  });

  it("refuses an input that carries neither text nor pages rather than publishing an empty source", async () => {
    await expect(
      chunkExtractedText({ sourceVersionId: VERSION, parserGeneration: "v1", dataClass: "public" }),
    ).rejects.toThrow(/no extracted text/i);
  });
});

describe("the size cap stops short of what the schema would reject", () => {
  it("refuses one run-on line longer than body_text's limit rather than failing in the database", async () => {
    await expect(chunked("x".repeat(100_001), { maxChars: 200 })).rejects.toThrow(/body_text limit/);
  });

  it("keeps one long quotable line rather than quoting a fragment of the document", async () => {
    const long = `signal ${"y".repeat(5_000)}`;
    const chunks = await chunked(long, { maxChars: 200 });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.text).toBe(long);
  });
});

describe("every chunk carries the highest data class among its inputs (plan §6.2)", () => {
  it("raises a chunk derived from a client_confidential input above the source's own label", async () => {
    const chunks = await chunked("Measured on site.\n", {
      dataClass: "internal",
      inputClasses: ["client_confidential"],
    });
    expect(chunks[0]?.dataClass).toBe("client_confidential");
  });

  it("can never be lowered by the caller asking for a smaller class", async () => {
    const chunks = await chunked("Restricted annex.\n", {
      dataClass: "restricted",
      inputClasses: ["internal"],
    });
    expect(chunks[0]?.dataClass).toBe("restricted");
  });

  it("carries the class through a multi-chunk document on every chunk", async () => {
    const rows = Array.from({ length: 30 }, (_unused, i) => `Row ${i} text.`).join("\n\n");
    const chunks = await chunked(rows, { maxChars: 160, dataClass: "client_confidential" });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.dataClass).toBe("client_confidential");
    }
  });
});

describe("a chunk never carries a locator its text did not come from (F12, plan §7.2 steps 3-4)", () => {
  const base = { sourceVersionId: VERSION, parserGeneration: "v1", dataClass: "public" as const };

  it("does not pack two heading-less pages into one chunk labelled with the first page", async () => {
    const chunks = await chunkExtractedText({
      ...base,
      pages: [
        { page: 1, text: "Trace spacing a quarter metre." },
        { page: 2, text: "Rebar at 12 cm along line L1." },
      ],
    });
    expect(chunks.map((chunk) => [chunk.page, chunk.text])).toEqual([
      [1, "Trace spacing a quarter metre."],
      [2, "Rebar at 12 cm along line L1."],
    ]);
  });

  it("ends a chunk when the section locator changes, and keeps the section on each chunk", async () => {
    const chunks = await chunkExtractedText({
      ...base,
      pages: [
        { section: "Scope > Rebar", text: "Rebar cover is 40 mm." },
        { section: "Scope > Rebar", text: "Laps are 50 diameters." },
        { section: "Scope > Concrete", text: "Grade C30/37." },
      ],
    });
    expect(chunks.map((chunk) => [chunk.section, chunk.text])).toEqual([
      ["Scope > Rebar", "Rebar cover is 40 mm.\nLaps are 50 diameters."],
      ["Scope > Concrete", "Grade C30/37."],
    ]);
    for (const chunk of chunks) expect(chunk).not.toHaveProperty("page");
  });

  it("keeps the locator of a cell that is cited more than once", async () => {
    const uniform = await chunkExtractedText({
      ...base,
      pages: [
        { table: "Sheet1!B3 under header Depth", text: "1.4 m" },
        { table: "Sheet1!B3 under header Depth", text: "1.6 m" },
      ],
    });
    expect(uniform.map((chunk) => chunk.table)).toEqual(["Sheet1!B3 under header Depth"]);
  });

  it("carries the block's locators onto every piece of an over-long block", async () => {
    const rows = Array.from({ length: 20 }, (_unused, i) => `Line L${i}: rebar response.`).join("\n");
    const chunks = await chunkExtractedText({
      ...base,
      maxChars: 120,
      pages: [{ section: "Findings", table: "Sheet1!A1 under header Line", text: rows }],
    });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.section).toBe("Findings");
      expect(chunk.table).toBe("Sheet1!A1 under header Line");
      expect(chunk).not.toHaveProperty("page");
    }
  });

  it("keeps a row-range artifact whole and alone, so its header and its range stay true (#534)", async () => {
    // A header over half the target is not repeated into the pieces of an ordinary table.
    const row = `| Depth | ${"h".repeat(DEFAULT_MAX_CHUNK_CHARS)} |\n| --- | --- |\n| 1.4 m | note |`;
    const chunks = await chunkExtractedText({
      ...base,
      pages: [
        { table: "Sheet1!A2:B2", text: "| Depth |\n| --- |\n| 1.2 m |" },
        { table: "Sheet1!A3:B3", text: row },
        { table: "Sheet1!A4:B4", text: "| # not a heading |" },
        { table: "Sheet1!C5", text: "cell" },
      ],
    });
    expect(chunks.map((chunk) => [chunk.table, chunk.text])).toEqual([
      ["Sheet1!A2:B2", "| Depth |\n| --- |\n| 1.2 m |"],
      ["Sheet1!A3:B3", row],
      ["Sheet1!A4:B4", "| # not a heading |"],
      ["Sheet1!C5", "cell"],
    ]);
  });

  it("invents no page, section or table when the input had none", async () => {
    const chunks = await chunkExtractedText({
      ...base,
      pages: [{ text: "First." }, { text: "Second." }],
    });
    expect(chunks.map((chunk) => chunk.text)).toEqual(["First.\nSecond."]);
    for (const chunk of chunks) {
      expect(chunk).not.toHaveProperty("page");
      expect(chunk).not.toHaveProperty("section");
      expect(chunk).not.toHaveProperty("table");
    }
  });
});

describe("heading detection is linear on hostile extracted text (audit: ReDoS)", () => {
  /** The pattern the chunker used before; kept here only as the reference for short inputs. */
  const LEGACY_HEADING = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/;

  function legacy(line: string): { level: number; title: string } | null {
    const match = LEGACY_HEADING.exec(line);
    return match ? { level: (match[1] as string).length, title: (match[2] as string).trim() } : null;
  }

  it("agrees with the previous pattern on every short line over the heading alphabet", () => {
    const alphabet = ["#", " ", "\t", "a", "b"];
    const lines: string[] = [""];
    let frontier: string[] = [""];
    for (let length = 1; length <= 7; length += 1) {
      const next: string[] = [];
      for (const prefix of frontier) for (const ch of alphabet) next.push(prefix + ch);
      lines.push(...next);
      frontier = next;
    }
    lines.push("# Title ##", "## Site procedure", "####### seven", "# a #b", "#\u2028x", "# x\u2028");
    for (const line of lines) {
      expect(parseAtxHeading(line), JSON.stringify(line)).toEqual(legacy(line));
    }
  });

  it("chunks a heading line padded with 50,000 spaces and keeps its title, cut in the trail (#652)", async () => {
    const title = `a${" ".repeat(50_000)}b`;
    expect(parseAtxHeading(`# ${title}`)).toEqual({ level: 1, title });
    const chunks = await chunked(`# ${title}\n\nBody.`, { markdown: true });
    // The cut falls inside the spaces, which are then trimmed as in a DOCX section path.
    expect(chunks.map((chunk) => chunk.headings)).toEqual([["a"], ["a"]]);
  });

  it("chunks a heading line holding a ~100,000-character run of # (just under the line cap)", async () => {
    const title = `a${"#".repeat(99_990)}b`;
    expect(parseAtxHeading(`# ${title}`)).toEqual({ level: 1, title });
    const chunks = await chunked(`# ${title}\n\nBody.`, { markdown: true });
    const cut = `a${"#".repeat(255)}`;
    expect(chunks.map((chunk) => chunk.headings)).toEqual([[cut], [cut]]);
  });
});

describe("a long heading is cut in the trail, not in the text (#652)", () => {
  it("keeps one 90,000-character heading over 2,000 short ones under 2 million characters in total", async () => {
    // Uncut, the long title was copied into each of the 2,001 chunks: about 180 million characters.
    const long = `# ${"h".repeat(90_000)}`;
    const short = Array.from({ length: 2_000 }, (_unused, i) => `## Part ${i}`);
    const chunks = await chunked([long, ...short].join("\n"), { markdown: true });
    expect(chunks).toHaveLength(2_001);
    expect(chunks.reduce((total, chunk) => total + JSON.stringify(chunk).length, 0)).toBeLessThan(2_000_000);
    expect(chunks[0]?.text === long).toBe(true);
    expect(chunks[2_000]?.headings).toEqual(["h".repeat(256), "Part 1999"]);
  });

  it("leaves a title of exactly 256 characters unchanged, and cuts one of 257", async () => {
    const title = "h".repeat(255);
    const exact = await chunked(`# ${title}x\n\nBody.`, { markdown: true });
    expect(exact.map((chunk) => chunk.headings)).toEqual([[`${title}x`]]);
    const over = await chunked(`# ${title}xy\n\nBody.`, { markdown: true });
    expect(over.map((chunk) => chunk.headings)).toEqual([[`${title}x`]]);
    expect(over[0]?.text).toBe(`# ${title}xy\nBody.`);
  });

  it("does not split a surrogate pair at the limit", async () => {
    const kept = "h".repeat(255);
    const chunks = await chunked(`# ${kept}\u{1F681} tail\n\nBody.`, { markdown: true });
    expect(chunks.map((chunk) => chunk.headings)).toEqual([[kept]]);
    expect(chunks[0]?.text).toBe(`# ${kept}\u{1F681} tail\nBody.`);
  });
});

describe("# headings are read only in text marked as markdown (#865 item 2)", () => {
  const TEXT = "Airframe summary.\n# of rotors: 4\nPayload 2 kg.";

  it("keeps a PDF line such as '# of rotors: 4' as plain text, with no heading and no new chunk", async () => {
    const chunks = await chunkExtractedText({
      sourceVersionId: VERSION,
      parserGeneration: "v1",
      dataClass: "public",
      pages: [{ page: 1, text: TEXT }],
    });
    expect(chunks.map((chunk) => [chunk.page, chunk.headings, chunk.text])).toEqual([[1, [], TEXT]]);
  });

  it("reads none in flat text either, unless it is marked", async () => {
    expect((await chunked(TEXT)).map((chunk) => chunk.headings)).toEqual([[]]);
    expect((await chunked(TEXT, { markdown: false })).map((chunk) => chunk.headings)).toEqual([[]]);
    const marked = await chunked(TEXT, { markdown: true });
    expect(marked.map((chunk) => [chunk.headings, chunk.text])).toEqual([
      [[], "Airframe summary."],
      [["of rotors: 4"], "# of rotors: 4\nPayload 2 kg."],
    ]);
  });

  it("still repeats a table header in text that is not marked", async () => {
    const rows = Array.from({ length: 30 }, (_unused, i) => `| L${i} | 1.2 m |`);
    const chunks = await chunked(["# of lines: 30", "| line | depth |", "| --- | --- |", ...rows].join("\n"), { maxChars: 200 });
    expect(chunks[0]).toMatchObject({ text: "# of lines: 30", headings: [] });
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks.slice(1)) expect(chunk.text.startsWith("| line | depth |\n| --- | --- |\n")).toBe(true);
  });
});

describe("hidden cells (#463)", () => {
  const base = { sourceVersionId: VERSION, parserGeneration: "v1", dataClass: "public" as const };
  const visible = { table: "S!A2", text: "seen" };
  const hidden = { table: "S!A3", text: "unseen", hidden: true as const };

  it.each([
    ["first", [{ ...hidden, table: "S!A2" }, { ...visible, table: "S!A3" }, { ...visible, table: "S!A4" }]],
    ["in the middle", [visible, hidden, { ...visible, table: "S!A4" }]],
    ["last", [visible, { ...visible, table: "S!B2" }, hidden]],
  ])("marks a chunk whose hidden cell comes %s", async (_where, pages) => {
    const chunks = await chunkExtractedText({ ...base, pages });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({ hidden: true });
  });

  it("does not mark the chunk before or after the one with the hidden cell", async () => {
    const long = (text: string) => ({ table: `S!${text}`, text: text.repeat(300) });
    const chunks = await chunkExtractedText({ ...base, pages: [long("AAA"), { ...long("BBB"), hidden: true }, long("CCC")] });
    expect(chunks.map((c) => [c.table, c.hidden])).toEqual([["S!AAA", undefined], ["S!BBB", true], ["S!CCC", undefined]]);
    expect(chunks[0]).not.toHaveProperty("hidden");
  });

  it("marks every piece of a hidden cell that is split", async () => {
    const text = Array.from({ length: 20 }, (_, i) => `Line ${i} of a long cell.`).join("\n");
    const chunks = await chunkExtractedText({ ...base, maxChars: 120, pages: [{ table: "S!A3", text, hidden: true }] });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.hidden === true)).toBe(true);
  });
});

describe("the cells of a small sheet, one artifact each, are chunked as rows (T-212)", () => {
  const base = { sourceVersionId: VERSION, parserGeneration: "v1", dataClass: "public" as const };
  const cell = (ref: string, text: string, header?: string) => ({
    table: `Fleet!${ref}${header === undefined ? "" : ` under header ${header}`}`,
    text,
  });
  const drones = [
    cell("A1", "Drone", "Drone"),
    cell("B1", "Payload kg", "Payload kg"),
    cell("C1", "Max wind m/s", "Max wind m/s"),
    cell("A2", "Falcon", "Drone"),
    cell("B2", "2.5", "Payload kg"),
    cell("C2", "12", "Max wind m/s"),
    cell("A3", "Heron", "Drone"),
    // B3 is empty in the file, so it has no artifact.
    cell("C3", "8", "Max wind m/s"),
  ];
  const read = async (pages: { table: string; text: string }[], maxChars?: number) =>
    (await chunkExtractedText({ ...base, pages, ...(maxChars === undefined ? {} : { maxChars }) })).map((c) => [c.table, c.text]);

  it("keeps an empty cell's place, so the next value does not stand under the wrong header", async () => {
    expect(await read(drones)).toEqual([
      ["Fleet!A1:C3", "| Drone | Payload kg | Max wind m/s |\n| --- | --- | --- |\n| Falcon | 2.5 | 12 |\n| Heron |  | 8 |"],
    ]);
  });

  it("repeats the headers in every chunk, and never cuts a row", async () => {
    const chunks = await read(drones, 60);
    expect(chunks).toEqual([
      ["Fleet!A1:C1", "| Drone | Payload kg | Max wind m/s |"],
      ["Fleet!A2:C2", "| Drone | Payload kg | Max wind m/s |\n| --- | --- | --- |\n| Falcon | 2.5 | 12 |"],
      ["Fleet!A3:C3", "| Drone | Max wind m/s |\n| --- | --- |\n| Heron | 8 |"],
    ]);
  });

  it("keeps every header of a header row too wide for one chunk", async () => {
    const wide = [cell("A1", "a".repeat(5000), "A"), cell("B1", "b".repeat(5000), "B"), cell("A2", "1", "A"), cell("B2", "2", "B")];
    expect((await read(wide)).at(-1)).toEqual(["Fleet!A2:B2", "| A | B |\n| --- | --- |\n| 1 | 2 |"]);
  });

  it("does not join two sheets, and reads a sheet name that looks like a cell", async () => {
    const other = (ref: string, text: string) => ({ table: `A!B2!${ref}`, text });
    expect(await read([cell("A2", "Falcon"), cell("B2", "2.5"), other("A2", "Heron"), other("B2", "8")])).toEqual([
      ["Fleet!A2:B2", "| Falcon | 2.5 |"],
      ["A!B2!A2:B2", "| Heron | 8 |"],
    ]);
  });

  it("keeps the locator and the lines of a cell that stands alone, however long it is", async () => {
    expect(await read([cell("B7", "120 kg", "Payload capacity")])).toEqual([["Fleet!B7 under header Payload capacity", "120 kg"]]);
    const steps = Array.from({ length: 900 }, (_, i) => `Step ${i} of it.`).join("\n");
    const chunks = await read([cell("A2", steps), cell("B2", "short")]);
    expect(chunks.slice(0, -1).map(([, text]) => text).join("\n")).toBe(steps);
    expect(chunks.at(-1)).toEqual(["Fleet!B2", "short"]);
  });
});
