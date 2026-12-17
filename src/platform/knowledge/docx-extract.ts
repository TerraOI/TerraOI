import { MAX_DECOMPRESSED_BYTES } from "./object-validator";
import { entryText, readZipEntries } from "./ooxml-zip";
import { decodeXmlText } from "./xml-text";

/**
 * Bounded DOCX text extraction with section-path locators (T-212). Macros, remote references and
 * instruction text inside the package are never executed — only `word/document.xml` text runs are
 * read (AGENTS.md §4.8). Field instructions (`w:instrText`, `w:fldSimple/@w:instr`) are not text
 * runs, so a HYPERLINK or INCLUDETEXT instruction never reaches a block; its cached result does.
 */

const RELS_PART = /(?:^|\/)_rels\/[^/]+\.rels$/i;
const EXTERNAL_TARGET = /\bTargetMode\s*=\s*["']External["']/;

export type DocxExtractOutcome = "extracted" | "parse_failed" | "bomb";

export interface DocxBlock {
  /** Heading / clause path, e.g. `1.2. Pre-flight`. Empty for body paragraphs under no heading. */
  sectionPath: string;
  text: string;
}

export interface DocxExtractResult {
  outcome: DocxExtractOutcome;
  blocks: DocxBlock[];
  notes: string[];
}

/**
 * Heading text carried into a section path, in UTF-16 code units. Every block under a heading carries
 * it, so an uncut heading would multiply; with nine levels at most, a path stays under 2,400. The same
 * cap as a header in an XLSX locator (`MAX_LOCATOR_HEADER_CHARS`). The heading's own block is not cut.
 */
export const MAX_PATH_HEADING_CHARS = 256;
/**
 * Section-path text built for one document, each heading's path counted once. The 2,000 artifacts one
 * set may store need less than half of it even when every block is a ninth-level heading.
 */
export const MAX_TOTAL_PATH_CHARS = 10_000_000;

// `\s` and `\w` exactly as the replaced regexes read them (no `u` flag).
const SPACE = /\s/;
const WORD = /\w/;
// A tag name ends at XML whitespace, `/` or `>`, so `<w:rPr>` is not a run and `<w:tabs>` not a tab.
const NAME_END = /[ \t\r\n/>]/;

/**
 * Every `<w:p>` element of `xml`, as the regex `/<w:p[\s>][\s\S]*?<\/w:p>/g` would match them, left
 * to right. Linear: that regex re-scanned the rest of the part from every unclosed `<w:p>`, so 180 KB
 * of them took most of a second. A `</w:p>` is searched for once per paragraph; when there is none,
 * no later paragraph can close either.
 */
export function paragraphs(xml: string): string[] {
  const found: string[] = [];
  let from = 0;
  for (;;) {
    const start = xml.indexOf("<w:p", from);
    if (start < 0) return found;
    const next = xml.charAt(start + 4);
    if (next !== ">" && !SPACE.test(next)) {
      from = start + 1;
      continue;
    }
    const close = xml.indexOf("</w:p>", start + 5);
    if (close < 0) return found;
    found.push(xml.slice(start, close + 6));
    from = close + 6;
  }
}

export interface TextRun {
  start: number;
  end: number;
  /** Raw character data, still encoded. */
  text: string;
}

/**
 * Every `<w:t>` run that holds text and no markup, as the regex `/<w:t\b[^>]*>([^<]*)<\/w:t>/g`
 * would match them, left to right. Linear: that regex re-scanned to the next `>` from every `<w:t `
 * before it, so 180 KB of `<w:t ` took seconds. Every `<w:t` before the next `>` shares that `>`
 * and the `<` after it, so when one fails they all do, and the scan resumes at that `<`.
 */
export function textRuns(xml: string): TextRun[] {
  const runs: TextRun[] = [];
  let from = 0;
  for (;;) {
    const start = xml.indexOf("<w:t", from);
    if (start < 0) return runs;
    if (WORD.test(xml.charAt(start + 4))) {
      from = start + 1;
      continue;
    }
    const tagEnd = xml.indexOf(">", start + 4);
    if (tagEnd < 0) return runs;
    const textEnd = xml.indexOf("<", tagEnd + 1);
    if (textEnd < 0) return runs;
    if (xml.startsWith("</w:t>", textEnd)) {
      runs.push({ start, end: textEnd + 6, text: xml.slice(tagEnd + 1, textEnd) });
      from = textEnd + 6;
    } else {
      from = textEnd;
    }
  }
}

const VAL = 'w:val="';

/**
 * The first `open` start tag's `w:val` value, as the regex `open\b[^>]*w:val="([^"]+)"` (or
 * `(\d+)"` with `digits`) would capture it: `[^>]*` is greedy, so the last `w:val="` before the tag's
 * `>` whose value fits wins. Linear: that regex re-scanned to the next `>` from every `open` before
 * it, so 180 KB of `<w:pStyle ` took a second. Whether a `w:val="` fits does not depend on the tag
 * it sits in, so when a tag fails, every `open` before its `>` fails too and the scan resumes after
 * it. The next `w:val="` is found once and reused; a `[^"]+` value is only searched for once a
 * closing quote is known to follow, and then it is the answer.
 */
function firstVal(xml: string, open: string, digits: boolean): string | undefined {
  const lastQuote = xml.lastIndexOf('"');
  let val = -2;
  let from = 0;
  for (;;) {
    const start = xml.indexOf(open, from);
    if (start < 0) return undefined;
    const nameEnd = start + open.length;
    if (WORD.test(xml.charAt(nameEnd))) {
      from = start + 1;
      continue;
    }
    const tagEnd = xml.indexOf(">", nameEnd);
    const end = tagEnd < 0 ? xml.length : tagEnd;
    if (val !== -1 && val < nameEnd) val = xml.indexOf(VAL, nameEnd);
    const vals: number[] = [];
    while (val !== -1 && val < end) {
      vals.push(val);
      val = xml.indexOf(VAL, val + VAL.length);
    }
    for (let i = vals.length - 1; i >= 0; i -= 1) {
      const value = (vals[i] ?? 0) + VAL.length;
      if (digits) {
        let stop = value;
        while (stop < xml.length && xml.charCodeAt(stop) >= 48 && xml.charCodeAt(stop) <= 57) stop += 1;
        if (stop > value && xml.charAt(stop) === '"') return xml.slice(value, stop);
      } else if (lastQuote > value && xml.charAt(value) !== '"') {
        return xml.slice(value, xml.indexOf('"', value));
      }
    }
    if (tagEnd < 0) return undefined;
    from = tagEnd + 1;
  }
}

export function pStyleVal(pXml: string): string | undefined {
  return firstVal(pXml, "<w:pStyle", false);
}

export function outlineLvlVal(pXml: string): string | undefined {
  return firstVal(pXml, "<w:outlineLvl", true);
}

/**
 * Whitespace Word writes as elements, not text, in the markup between two text runs: a `<w:tab/>`,
 * `<w:ptab/>` (absolute position tab), `<w:br/>` or `<w:cr/>` (carriage return) that is a child of a
 * run (`<w:r>`), ECMA-376 Part 1 §17.3.3. A `<w:tab>` tab stop in `<w:pPr><w:tabs>` is not.
 * Runs nest (a ruby's runs sit inside an outer run), so run depth is counted, never below 0.
 * Linear: each tag's `>` is searched for once and the scan resumes after it.
 */
function runWhitespace(xml: string, from: number, to: number, run: { depth: number }): string {
  let out = "";
  let at = from;
  for (;;) {
    const tagStart = xml.indexOf("<", at);
    if (tagStart < 0 || tagStart >= to) return out;
    const tagEnd = xml.indexOf(">", tagStart);
    if (tagEnd < 0 || tagEnd >= to) return out;
    const isTag = (name: string) =>
      xml.startsWith(name, tagStart) && NAME_END.test(xml.charAt(tagStart + name.length));
    if (isTag("</w:r")) run.depth = Math.max(0, run.depth - 1);
    else if (isTag("<w:r")) run.depth += xml.charAt(tagEnd - 1) !== "/" ? 1 : 0;
    else if (run.depth > 0 && (isTag("<w:tab") || isTag("<w:ptab"))) out += "\t";
    else if (run.depth > 0 && (isTag("<w:br") || isTag("<w:cr"))) out += "\n";
    at = tagEnd + 1;
  }
}

/** A paragraph's text: its text runs, and its runs' tabs and breaks, in document order. */
function paragraphText(pXml: string): string {
  const runDepth = { depth: 0 };
  let raw = "";
  let from = 0;
  for (const run of textRuns(pXml)) {
    raw += runWhitespace(pXml, from, run.start, runDepth) + run.text;
    from = run.end;
  }
  raw += runWhitespace(pXml, from, pXml.length, runDepth);
  // One left-to-right pass decodes each reference once, so `&amp;#60;` and `&#x26;#60;` both
  // stay the literal text `&#60;`. Tabs and breaks then collapse to a single space, as all whitespace.
  return decodeXmlText(raw).replace(/\s+/g, " ").trim();
}

/**
 * A paragraph's heading level, 1 to 9, or null for body text. A `w:outlineLvl` wins over the style:
 * 0 to 8 are levels 1 to 9, and 9 is body text (ECMA-376 Part 1 §17.3.1.20). Any other value is
 * undefined there and ignored. `Heading0` and `Heading10` are not Word's heading styles.
 */
function headingLevel(pXml: string): number | null {
  const outline = Number(outlineLvlVal(pXml) ?? Number.NaN);
  if (outline === 9) return null;
  const level = outline < 9 ? outline + 1 : Number(/^heading\s*(\d+)$/i.exec(pStyleVal(pXml) ?? "")?.[1]);
  return level >= 1 && level <= 9 ? level : null;
}

/** Heading text as a path carries it: cut to the cap, never through a surrogate pair. */
function pathHeading(text: string): string {
  if (text.length <= MAX_PATH_HEADING_CHARS) return text;
  const last = text.charCodeAt(MAX_PATH_HEADING_CHARS - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? MAX_PATH_HEADING_CHARS - 1 : MAX_PATH_HEADING_CHARS;
  return text.slice(0, end).trimEnd();
}

export type DocumentBlocks = { ok: true; blocks: DocxBlock[]; notes: string[] } | { ok: false; note: string };

/** The blocks of `word/document.xml`. Synchronous, so a test can run it under a time limit. */
export function documentBlocks(documentXml: string): DocumentBlocks {
  const blocks: DocxBlock[] = [];
  // The open headings, outermost first, levels strictly rising: at most nine.
  const open: { level: number; text: string }[] = [];
  let sectionPath = "";
  let pathChars = 0;
  let truncated = false;
  for (const p of paragraphs(documentXml)) {
    const text = paragraphText(p);
    if (text.length === 0) continue;
    const level = headingLevel(p);
    if (level !== null) {
      // By level, not by depth: after a skipped level (1, 3, 3) the second 3 replaces the first.
      while ((open.at(-1)?.level ?? 0) >= level) open.pop();
      const heading = pathHeading(text);
      truncated ||= heading.length < text.length;
      open.push({ level, text: heading });
      sectionPath = open.map((h) => h.text).join(" / ");
      pathChars += sectionPath.length;
      if (pathChars > MAX_TOTAL_PATH_CHARS) return { ok: false, note: "section_path_budget_exceeded" };
    }
    blocks.push({ sectionPath, text });
  }
  return { ok: true, blocks, notes: truncated ? ["section_path_truncated"] : [] };
}

export async function extractDocx(bytes: Uint8Array): Promise<DocxExtractResult> {
  const notes: string[] = [];
  const unzipped = await readZipEntries(bytes, MAX_DECOMPRESSED_BYTES);
  if (!unzipped.ok) {
    return {
      outcome: unzipped.reason === "bomb" ? "bomb" : "parse_failed",
      blocks: [],
      notes: [unzipped.reason === "bomb" ? "decompression_bomb" : "malformed_docx"],
    };
  }

  // Presence of vbaProject / macros is recorded as data, never run.
  if (unzipped.entries.some((e) => /vbaProject|macros/i.test(e.name))) {
    notes.push("macro_package_present_as_data");
  }
  // A DOCX's remote references (hyperlinks, an attached template, linked images, ...) are
  // relationships with TargetMode="External" in a part's `_rels/*.rels` — Word puts the attached
  // template in settings.xml.rels, not document.xml.rels. Their presence is recorded; the target is
  // never read out, stored or fetched.
  const decoder = new TextDecoder("utf-8");
  if (
    unzipped.entries.some(
      (e) => RELS_PART.test(e.name) && EXTERNAL_TARGET.test(decoder.decode(e.data)),
    )
  ) {
    notes.push("remote_reference_present_as_data");
  }

  const documentXml = entryText(unzipped.entries, "word/document.xml");
  if (documentXml === null) {
    return { outcome: "parse_failed", blocks: [], notes: [...notes, "missing_document_xml"] };
  }

  const read = documentBlocks(documentXml);
  if (!read.ok) return { outcome: "parse_failed", blocks: [], notes: [...notes, read.note] };
  const { blocks } = read;
  notes.push(...read.notes);
  if (blocks.length === 0) {
    return { outcome: "parse_failed", blocks: [], notes: [...notes, "no_text_runs"] };
  }
  return { outcome: "extracted", blocks, notes };
}
