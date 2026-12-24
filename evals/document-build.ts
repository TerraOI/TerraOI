import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { crc32 } from "node:zlib";

import { DataClass } from "@/contracts/data-class";
import { XLSX_MEDIA } from "@/platform/knowledge/object-validator";

/**
 * T-315: builds the synthetic staging documents from `evals/<expert>/documents/SYNTH-*.md`.
 *
 * Capture takes PDF, DOCX, XLSX and images, never plain text, so the Markdown is the reviewed source
 * and the upload file is built from it. A PDF is the one format whose locators carry a page, a workbook
 * the one that carries a cell. Nothing is compressed and no clock is read, so the same source gives the
 * same bytes on every machine; `manifest.json` pins their SHA-256.
 *
 * A PDF source marks each page that has text with `<!-- page N -->`; the pages between are printed as
 * blank ones, so N is the real page number. A workbook source marks each sheet with `<!-- sheet NAME -->`
 * above a table whose Nth row (the `---` line not counted) is row N of the sheet.
 */

export const BANNER = "SYNTHETIC TEST DOCUMENT. All content is invented: no real company, site, product or rule.";
const BLANK_PAGE = "This page is intentionally blank in this synthetic document.";
const PDF_MEDIA = "application/pdf";
const LINE_CHARS = 92;
/** What fits under the banner on one printed page. */
const MAX_PAGE_LINES = 50;

export interface SyntheticDocument {
  id: string;
  title: string;
  version: string;
  dataClass: DataClass;
  /** A synthetic project key, or null for tenant-wide. */
  project: string | null;
  fileName: string;
  mediaType: string;
  /** Pages of a PDF, sheets of a workbook. */
  parts: number;
  bytes: Uint8Array;
}

export function loadDocuments(dir: string): SyntheticDocument[] {
  return readdirSync(dir)
    .filter((name) => /^SYNTH-.*\.md$/.test(name))
    .sort()
    .map((name) => buildDocument(basename(name, ".md"), readFileSync(join(dir, name), "utf8")));
}

/**
 * The committed `manifest.json`: everything a loader needs except the bytes, which it rebuilds.
 * `countsTowardPilotEntry` is a note to people. The publish gate enforces it another way: any case that names a
 * `SYNTH-*` label or a source marked synthetic is not counted (ADR-0023).
 */
export function manifestJson(documents: readonly SyntheticDocument[]): string {
  const rows = documents.map(({ bytes, ...row }) => ({
    ...row,
    sizeBytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  }));
  return `${JSON.stringify({ synthetic: true, countsTowardPilotEntry: false, documents: rows }, null, 2)}\n`;
}

export function buildDocument(id: string, source: string): SyntheticDocument {
  const fail = (why: string): never => {
    throw new Error(`${id}: ${why}`);
  };
  const front = /^---\n([\s\S]*?)\n---\n/.exec(source);
  if (!front) return fail("no front matter");
  // The built-in PDF fonts and this builder cover printable ASCII only; anything else would be garbled.
  const odd = /[^\n\x20-\x7e]/.exec(source);
  if (odd) return fail(`character ${JSON.stringify(odd[0])} is not printable ASCII`);
  const fields = new Map((front[1] ?? "").split("\n").map((line) => line.split(/:\s+(.*)/, 2) as [string, string]));
  const field = (key: string): string => fields.get(key) ?? fail(`front matter has no ${key}`);
  const project = field("project");

  const [preamble, ...marked] = source.slice(front[0].length).split(/^<!-- (.+) -->$/m);
  if ((preamble ?? "").trim() !== "" || marked.length === 0) fail("text before the first page or sheet marker");
  const sections: [string, string][] = [];
  for (let i = 0; i < marked.length; i += 2) sections.push([marked[i] ?? "", (marked[i + 1] ?? "").trim()]);

  const workbook = sections[0]?.[0].startsWith("sheet ") === true;
  const heading = { id, title: field("title"), version: field("version") };
  const pages = workbook ? [] : readPages(sections, heading, fail);
  return {
    ...heading,
    dataClass: DataClass.parse(field("dataClass")),
    project: project === "tenant-wide" ? null : project,
    fileName: `${id}.${workbook ? "xlsx" : "pdf"}`,
    mediaType: workbook ? XLSX_MEDIA : PDF_MEDIA,
    parts: workbook ? sections.length : pages.length,
    bytes: workbook ? buildXlsx(readSheets(sections, fail)) : buildPdf(pages),
  };
}

function wrap(line: string): string[] {
  const out: string[] = [];
  let current = "";
  for (const word of line.split(" ")) {
    if (current !== "" && current.length + 1 + word.length > LINE_CHARS) {
      out.push(current);
      current = word;
    } else current = current === "" ? word : `${current} ${word}`;
  }
  return [...out, current];
}

/** Every page's printed lines, from page 1. A line starting with `#` is a heading, printed in bold. */
function readPages(
  sections: readonly [string, string][],
  doc: { id: string; title: string; version: string },
  fail: (why: string) => never,
): string[][] {
  const texts = new Map<number, string>();
  let last = 0;
  for (const [marker, text] of sections) {
    const page = Number(/^page (\d+)$/.exec(marker)?.[1] ?? Number.NaN);
    if (!(page > last)) fail(`marker '${marker}' is not a later page`);
    texts.set(page, text);
    last = page;
  }
  return Array.from({ length: last }, (_, i) => {
    const body = (texts.get(i + 1) ?? BLANK_PAGE).split("\n").flatMap(wrap);
    if (body.length > MAX_PAGE_LINES) fail(`page ${i + 1} has ${body.length} lines, over ${MAX_PAGE_LINES}`);
    return [BANNER, `${doc.title} (${doc.id}), version ${doc.version}, page ${i + 1} of ${last}`, "", ...body];
  });
}

function buildPdf(pages: readonly string[][]): Uint8Array {
  const literal = (text: string): string => `(${text.replace(/[\\()]/g, "\\$&")})`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${5 + 2 * i} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
  ];
  pages.forEach((lines, i) => {
    const shown = lines.map((line) => {
      const bold = /^#+ /.exec(line);
      return `/F${bold ? 2 : 1} 10 Tf ${literal(bold ? line.slice(bold[0].length) : line)} Tj T*`;
    });
    const content = `BT 14 TL 50 790 Td\n${shown.join("\n")}\nET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${6 + 2 * i} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    );
  });
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => {
    const at = pdf.length;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return `${String(at).padStart(10, "0")} 00000 n \n`;
  });
  const size = objects.length + 1;
  pdf += `xref\n0 ${size}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

interface Sheet {
  name: string;
  rows: string[][];
}

/** The banner is the last header of every sheet, so no sheet is ever without it. */
function readSheets(sections: readonly [string, string][], fail: (why: string) => never): Sheet[] {
  return sections.map(([marker, text]) => {
    const name = /^sheet ([\w -]{1,31})$/.exec(marker)?.[1] ?? fail(`marker '${marker}' names no sheet`);
    const rows = text
      .split("\n")
      .filter((line) => !/^[|\s:-]+$/.test(line) || !line.includes("-"))
      .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));
    if (rows.length < 2 || rows.some((row) => row.length === 0)) fail(`sheet '${name}' is not a table`);
    return { name, rows: rows.map((row, i) => (i === 0 ? [...row, BANNER] : row)) };
  });
}

function buildXlsx(sheets: readonly Sheet[]): Uint8Array {
  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const officeRels = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const packageNs = "http://schemas.openxmlformats.org/package/2006";
  const type = "application/vnd.openxmlformats-officedocument.spreadsheetml";
  const escape = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const each = (make: (sheet: Sheet, n: number) => string): string => sheets.map((sheet, i) => make(sheet, i + 1)).join("");
  const cells = (row: readonly string[], r: number): string =>
    row
      .map((text, c) => (text === "" ? "" : `<c r="${String.fromCharCode(65 + c)}${r}" t="inlineStr"><is><t>${escape(text)}</t></is></c>`))
      .join("");
  return storedZip([
    [
      "[Content_Types].xml",
      `${xml}<Types xmlns="${packageNs}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${type}.sheet.main+xml"/>${each((_, n) => `<Override PartName="/xl/worksheets/sheet${n}.xml" ContentType="${type}.worksheet+xml"/>`)}</Types>`,
    ],
    [
      "_rels/.rels",
      `${xml}<Relationships xmlns="${packageNs}/relationships"><Relationship Id="rId1" Type="${officeRels}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    ],
    [
      "xl/workbook.xml",
      `${xml}<workbook xmlns="${main}" xmlns:r="${officeRels}"><sheets>${each((s, n) => `<sheet name="${s.name}" sheetId="${n}" r:id="rId${n}"/>`)}</sheets></workbook>`,
    ],
    [
      "xl/_rels/workbook.xml.rels",
      `${xml}<Relationships xmlns="${packageNs}/relationships">${each((_, n) => `<Relationship Id="rId${n}" Type="${officeRels}/worksheet" Target="worksheets/sheet${n}.xml"/>`)}</Relationships>`,
    ],
    ...sheets.map((sheet, i): [string, string] => [
      `xl/worksheets/sheet${i + 1}.xml`,
      `${xml}<worksheet xmlns="${main}"><sheetData>${sheet.rows.map((row, r) => `<row r="${r + 1}">${cells(row, r + 1)}</row>`).join("")}</sheetData></worksheet>`,
    ]),
  ]);
}

/**
 * A ZIP of stored (uncompressed) parts dated 1980-01-01, because deflate output differs between zlib
 * builds. `buildStoredZip` in `ooxml-zip.ts` writes no CRC, and Excel will not open such a file.
 */
function storedZip(parts: readonly [string, string][]): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of parts) {
    const data = Buffer.from(text, "latin1");
    // Version 2.0, no flags, stored, 00:00 on 1980-01-01, CRC, both sizes, name length, no extra field.
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x21, 8);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), common, Buffer.from(name, "latin1"), data]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    centrals.push(Buffer.concat([Buffer.from("PK\x01\x02\x14\x00", "latin1"), common, tail, Buffer.from(name, "latin1")]));
    locals.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", 0, "latin1");
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
