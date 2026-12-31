import { isInMergedCell, paragraphNumbers, parseStyles, styleOutline, type NumberingParts, type Styles } from "./docx-numbering";
import { rowLocator, rowTables, tableRows, type TableCell, type WordTable } from "./docx-table";
import { MAX_DECOMPRESSED_BYTES } from "./object-validator";
import { entryText, isOfficeTextPart, readZipEntries } from "./ooxml-zip";
import { joinPieces, type TextPiece } from "./superscript";
import { symbolCharacter } from "./symbol-font";
import { attr, decodeXmlText } from "./xml-text";

/**
 * Bounded DOCX text extraction with section-path locators (T-212). Macros, remote references and
 * instruction text inside the package are never executed — only `word/document.xml` text runs are
 * read (AGENTS.md §4.8), each paragraph after the automatic number Word shows for it (#762). Field
 * instructions (`w:instrText`, `w:fldSimple/@w:instr`) are not text runs, so a HYPERLINK or
 * INCLUDETEXT instruction never reaches a block; its cached result does.
 */

const RELS_PART = /(?:^|\/)_rels\/[^/]+\.rels$/i;
const EXTERNAL_TARGET = /\bTargetMode\s*=\s*["']External["']/;

export type DocxExtractOutcome = "extracted" | "parse_failed" | "bomb";

export interface DocxBlock {
  /** Heading / clause path, e.g. `1.2. Pre-flight`. Empty for body paragraphs under no heading. */
  sectionPath: string;
  text: string;
  /** For a row of a table: which one, such as `Word table 3 row 2` (`docx-table.ts`). */
  table?: string;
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
/** The text of an equation (Office Math). It is not read: on one line, a fraction can state another value (#1120). */
const EQUATION_TEXT = /<m:t[\s>]/;
// A tag name ends at XML whitespace, `/` or `>`, so `<w:rPr>` is not a run and `<w:tabs>` not a tab.
const NAME_END = /[ \t\r\n/>]/;

/**
 * Every `<w:p>` element of `xml`, as the regex `/<w:p(?:\s[^>]*)?\/>|<w:p[\s>][\s\S]*?<\/w:p>/g` would
 * match them, left to right. The first branch is an empty paragraph written as one tag: read as an
 * open one, it swallowed the next paragraph with the cell border between them. Linear: that regex
 * re-scanned the rest of the part from every unclosed `<w:p>`, so 180 KB of them took most of a
 * second. A `</w:p>` is searched for once per paragraph; when there is none, no later paragraph can
 * close either. Every `<w:p` before the next `>` shares that `>`, so the scan resumes after it.
 */
export function paragraphs(xml: string): string[] {
  return paragraphSpans(xml).map(([start, end]) => xml.slice(start, end));
}

function paragraphSpans(xml: string): [number, number][] {
  const found: [number, number][] = [];
  let from = 0;
  let canClose = true;
  for (;;) {
    const start = xml.indexOf("<w:p", from);
    if (start < 0) return found;
    const next = xml.charAt(start + 4);
    const isEmptyTag = xml.startsWith("/>", start + 4);
    if (next !== ">" && !isEmptyTag && !SPACE.test(next)) {
      from = start + 1;
      continue;
    }
    const tagEnd = xml.indexOf(">", start + 4);
    if (tagEnd < 0) return found;
    if (xml.charAt(tagEnd - 1) === "/") {
      found.push([start, tagEnd + 1]);
      from = tagEnd + 1;
      continue;
    }
    const close: number = canClose ? xml.indexOf("</w:p>", start + 5) : -1;
    canClose = close >= 0;
    if (canClose) found.push([start, close + 6]);
    from = canClose ? close + 6 : tagEnd + 1;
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

/** Where a scan through a paragraph's runs is. */
interface RunState {
  depth: number;
  superscript: boolean;
  oldFormat: boolean;
  /** The font the run itself names. One that comes from a style is not looked up. */
  font: string | undefined;
  /** A symbol whose meaning is not known was read. */
  unreadableSymbol: boolean;
}

/** A symbol as text that is still encoded, as the text runs beside it are. One that is not known is noted in `run`. */
function symbolText(font: string | undefined, char: string | undefined, run: RunState): string {
  const character = symbolCharacter(font, char);
  run.unreadableSymbol ||= character === null;
  return (character ?? "\uFFFD").replace("&", "&amp;");
}

const PRIVATE_USE = /^\p{Co}$/u;
const REFERENCE_OR_PRIVATE_USE = /&#(?:[xX][\da-fA-F]{1,6}|\d{1,7});|\p{Co}/gu;

/**
 * A text run's text with its private-use characters read by the run's font. Word also stores a symbol so:
 * U+F0B1 in a run set in Symbol shows `±` (#1120). Without that font the character means nothing.
 */
function readPrivateUse(text: string, run: RunState): string {
  return text.replace(REFERENCE_OR_PRIVATE_USE, (found) => {
    const character = decodeXmlText(found);
    return PRIVATE_USE.test(character) ? symbolText(run.font, character.codePointAt(0)?.toString(16), run) : found;
  });
}

/**
 * Whitespace Word writes as elements, not text, in the markup between two text runs: a `<w:tab/>`,
 * `<w:ptab/>` (absolute position tab), `<w:br/>` or `<w:cr/>` (carriage return) that is a child of a
 * run (`<w:r>`), ECMA-376 Part 1 §17.3.3. A `<w:tab>` tab stop in `<w:pPr><w:tabs>` is not.
 * A run's `<w:noBreakHyphen/>` is a character written the same way: dropped, `10-20 m` read
 * `1020 m`. It is a plain hyphen here. (`<w:softHyphen/>` shows nothing, and stays nothing.)
 * A `<w:sym/>` is a character of a symbol font; one without a known meaning is U+FFFD, and noted in `run`.
 * Runs nest (a ruby's runs sit inside an outer run), so run depth is counted, never below 0.
 * Also notes in `run` its font, and whether it is set as superscript: `w:rPr` comes before the run's text. What
 * `w:rPrChange` holds is how the run was before a tracked change.
 * Linear: each tag's `>` is searched for once and the scan resumes after it.
 */
function runWhitespace(xml: string, from: number, to: number, run: RunState, pieces: TextPiece[]): void {
  const add = (text: string, superscript = false) => pieces.push({ text, superscript });
  let at = from;
  for (;;) {
    const tagStart = xml.indexOf("<", at);
    if (tagStart < 0 || tagStart >= to) return;
    const tagEnd = xml.indexOf(">", tagStart);
    if (tagEnd < 0 || tagEnd >= to) return;
    const isTag = (name: string) =>
      xml.startsWith(name, tagStart) && NAME_END.test(xml.charAt(tagStart + name.length));
    if (isTag("</w:r")) {
      run.depth = Math.max(0, run.depth - 1);
      run.superscript = false;
      run.font = undefined;
    } else if (isTag("<w:r")) {
      run.depth += xml.charAt(tagEnd - 1) !== "/" ? 1 : 0;
      run.superscript = false;
      run.font = undefined;
    } else if (isTag("<w:rPrChange")) run.oldFormat = xml.charAt(tagEnd - 1) !== "/";
    else if (isTag("</w:rPrChange")) run.oldFormat = false;
    else if (run.depth > 0 && !run.oldFormat && isTag("<w:rFonts")) {
      const tag = xml.slice(tagStart, tagEnd + 1);
      run.font = attr(tag, "w:hAnsi") ?? attr(tag, "w:ascii");
    } else if (run.depth > 0 && !run.oldFormat && isTag("<w:vertAlign")) {
      run.superscript = attr(xml.slice(tagStart, tagEnd + 1), "w:val") === "superscript";
    }
    else if (run.depth > 0 && (isTag("<w:tab") || isTag("<w:ptab"))) add("\t");
    else if (run.depth > 0 && (isTag("<w:br") || isTag("<w:cr"))) add("\n");
    else if (run.depth > 0 && isTag("<w:noBreakHyphen")) add("-", run.superscript);
    else if (run.depth > 0 && isTag("<w:sym")) {
      const tag = xml.slice(tagStart, tagEnd + 1);
      add(symbolText(attr(tag, "w:font"), attr(tag, "w:char"), run), run.superscript);
    }
    at = tagEnd + 1;
  }
}

/** A paragraph's text: its text runs, and its runs' tabs and breaks, in document order. */
function paragraphText(pXml: string, notes: Set<string>): string {
  const state: RunState = { depth: 0, superscript: false, oldFormat: false, font: undefined, unreadableSymbol: false };
  const pieces: TextPiece[] = [];
  let from = 0;
  for (const run of textRuns(pXml)) {
    runWhitespace(pXml, from, run.start, state, pieces);
    pieces.push({ text: readPrivateUse(run.text, state), superscript: state.superscript });
    from = run.end;
  }
  runWhitespace(pXml, from, pXml.length, state, pieces);
  if (state.unreadableSymbol) notes.add("symbol_unreadable");
  const raw = joinPieces(pieces, decodeXmlText);
  // One left-to-right pass decodes each reference once, so `&amp;#60;` and `&#x26;#60;` both
  // stay the literal text `&#60;`. Tabs and breaks then collapse to a single space, as all whitespace.
  // A raw NUL (illegal XML, but a broken or hostile package can hold the byte) becomes U+FFFD, as
  // `&#0;` does in `decodeXmlText` and 0x00 does in the PDF path: Postgres jsonb rejects \u0000
  // (SQLSTATE 22P05), and one NUL would fail the parse job on every retry.
  return decodeXmlText(raw).replace(/\s+/g, " ").trim().replaceAll("\u0000", "\uFFFD");
}

/**
 * A paragraph's heading level, 1 to 9, or null for body text. Its own `w:outlineLvl` wins, then the
 * nearest one of its style and that style's bases: 0 to 8 are levels 1 to 9, and 9 is body text
 * (ECMA-376 Part 1 §17.3.1.20). Any other value is undefined there and ignored. Without one, the
 * style's id decides; `Heading0` and `Heading10` are not Word's heading styles.
 */
function headingLevel(pXml: string, styles: Styles | null): number | null {
  const style = pStyleVal(pXml);
  const own = Number(outlineLvlVal(pXml) ?? Number.NaN);
  const outline = own <= 9 ? own : (styleOutline(styles, style) ?? Number.NaN);
  if (outline === 9) return null;
  const level = outline < 9 ? outline + 1 : Number(/^heading\s*(\d+)$/i.exec(style ?? "")?.[1]);
  return level >= 1 && level <= 9 ? level : null;
}

/** Heading text as a path, or a chunk's heading trail, carries it: cut to the cap, never through a surrogate pair. */
export function pathHeading(text: string): string {
  if (text.length <= MAX_PATH_HEADING_CHARS) return text;
  const last = text.charCodeAt(MAX_PATH_HEADING_CHARS - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? MAX_PATH_HEADING_CHARS - 1 : MAX_PATH_HEADING_CHARS;
  return text.slice(0, end).trimEnd();
}

/** Non-space characters of some text runs, as a count and a rolling hash, so two texts join in O(1). */
interface TextDigest {
  chars: number;
  hash: number;
  /** HASH_BASE ** chars, modulo HASH_MODULUS. */
  shift: number;
}

const NO_TEXT: TextDigest = { chars: 0, hash: 0, shift: 1 };
// A prime below 2^26, so a product of two residues stays an exact integer.
const HASH_MODULUS = 67_108_859;
const HASH_BASE = 65_537;

function joinDigests(a: TextDigest, b: TextDigest): TextDigest {
  return {
    chars: a.chars + b.chars,
    hash: (a.hash * b.shift + b.hash) % HASH_MODULUS,
    shift: (a.shift * b.shift) % HASH_MODULUS,
  };
}

function digestText(xml: string): TextDigest {
  let { chars, hash, shift } = NO_TEXT;
  for (const run of textRuns(xml)) {
    const text = run.text.replace(/\s+/g, "");
    for (let i = 0; i < text.length; i += 1) {
      hash = (hash * HASH_BASE + text.charCodeAt(i)) % HASH_MODULUS;
      shift = (shift * HASH_BASE) % HASH_MODULUS;
    }
    chars += text.length;
  }
  return { chars, hash, shift };
}

interface Segment {
  xml: string;
  textBox: boolean;
}

/** An open element of the text-box scan, with the state to restore when it closes. */
type Frame =
  | { name: "w:txbxContent"; out: string[] }
  | { name: "mc:AlternateContent"; kept: TextDigest | null; text: TextDigest | null }
  | { name: "mc:Choice" | "mc:Fallback"; skip: boolean };

/**
 * `xml` with each text box lifted out of the paragraph it is anchored in, and each
 * `mc:AlternateContent` read once. A box's `w:txbxContent` holds paragraphs of its own, so the first
 * `</w:p>` after its host opens is not the host's: the host's later text was lost. Here the host keeps
 * its whole text and the boxes follow it, in the order they open, each as a segment of its own.
 *
 * Word writes a box twice, as DrawingML in `mc:Choice` and as VML in `mc:Fallback`. The first branch
 * that holds text is kept. `differs` says a dropped branch held other text than the kept one.
 *
 * Null when these elements do not nest, which well-formed XML rules out. Linear: one pass over the
 * tags, every slice is copied once, and branch texts are compared by digest.
 */
function liftTextBoxes(xml: string): { segments: Segment[]; differs: boolean } | null {
  const tag = /<(\/?)(w:p|w:txbxContent|mc:AlternateContent|mc:Choice|mc:Fallback)(?=[\s/>])/g;
  const segments: Segment[] = [];
  const open: Frame[] = [];
  const main: string[] = [];
  let boxes: string[][] = [];
  let boxDepth = 0;
  let differs = false;
  let out = main;
  // Inside a dropped branch. The text of the innermost open branch, or null outside any.
  let skip = false;
  let text: TextDigest | null = null;
  let from = 0;
  const take = (to: number) => {
    const slice = xml.slice(from, to);
    if (!skip) out.push(slice);
    if (text !== null) text = joinDigests(text, digestText(slice));
    from = to;
  };
  const flush = () => {
    segments.push({ xml: main.join(""), textBox: false });
    main.length = 0;
    for (const box of boxes) segments.push({ xml: box.join(""), textBox: true });
    boxes = [];
  };

  for (let m = tag.exec(xml); m !== null; m = tag.exec(xml)) {
    const tagEnd = xml.indexOf(">", tag.lastIndex);
    if (tagEnd < 0) break;
    tag.lastIndex = tagEnd + 1;
    const closing = m[1] === "/";
    const name = m[2] as Frame["name"] | "w:p";
    if (name === "w:p") {
      if (closing && boxDepth === 0 && boxes.length > 0) {
        take(tagEnd + 1);
        flush();
      }
      continue;
    }
    if (!closing && xml.charAt(tagEnd - 1) === "/") continue;
    take(m.index);
    const top = open.at(-1);
    if (!closing) {
      if (name === "w:txbxContent") {
        open.push({ name, out });
        out = [];
        if (!skip) boxes.push(out);
        boxDepth += 1;
        from = tagEnd + 1;
      } else if (name === "mc:AlternateContent") {
        open.push({ name, kept: null, text });
        text = null;
      } else {
        if (top?.name !== "mc:AlternateContent") return null;
        open.push({ name, skip });
        skip ||= top.kept !== null;
        text = NO_TEXT;
      }
      continue;
    }
    if (top?.name !== name) return null;
    open.pop();
    if (top.name === "w:txbxContent") {
      out = top.out;
      boxDepth -= 1;
      from = tagEnd + 1;
    } else if (top.name === "mc:AlternateContent") {
      text = top.text === null ? null : joinDigests(top.text, top.kept ?? NO_TEXT);
    } else {
      const parent = open.at(-1);
      const branch: TextDigest = text ?? NO_TEXT;
      skip = top.skip;
      text = null;
      if (parent?.name !== "mc:AlternateContent" || branch.chars === 0) continue;
      if (parent.kept === null) parent.kept = branch;
      else if (!skip) differs ||= parent.kept.chars !== branch.chars || parent.kept.hash !== branch.hash;
    }
  }
  if (open.length > 0) return null;
  take(xml.length);
  flush();
  return { segments, differs };
}

/**
 * `xml` without the text that Track Changes moved away. Word keeps it at its old place too, in
 * `w:moveFrom` (ECMA-376 Part 1 §17.13.5.22), and it is read at its new place, in `w:moveTo`. Unlike
 * deleted text (`w:delText`), it is in ordinary text runs. The empty `<w:moveFrom/>` that marks a
 * paragraph stays: the numbering reads it. A move that does not close is left in, so that broken
 * markup drops no text. Linear: one pass over the tags.
 */
function withoutMovedText(xml: string): string {
  const tag = /<(\/?)w:moveFrom(?=[\s/>])/g;
  let out = "";
  let kept = 0;
  let depth = 0;
  let start = 0;
  for (let m = tag.exec(xml); m !== null; m = tag.exec(xml)) {
    const tagEnd = xml.indexOf(">", tag.lastIndex);
    if (tagEnd < 0) break;
    tag.lastIndex = tagEnd + 1;
    if (m[1] !== "/") {
      if (xml.charAt(tagEnd - 1) === "/") continue;
      if (depth === 0) start = m.index;
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      if (depth > 0) continue;
      out += xml.slice(kept, start);
      kept = tagEnd + 1;
    }
  }
  return out + xml.slice(kept);
}

function hasText(xml: string): boolean {
  return textRuns(xml).some((run) => /\S/.test(run.text));
}

export type DocumentBlocks = { ok: true; blocks: DocxBlock[]; notes: string[] } | { ok: false; note: string };

interface Section {
  /** The open headings, outermost first, levels strictly rising: at most nine. */
  open: { level: number; text: string }[];
  path: string;
}

/** A paragraph that was read, with the cell it is in when its table may be written as rows. */
interface ReadParagraph {
  text: string;
  level: number | null;
  cell: TableCell | undefined;
}

/** The blocks of `word/document.xml`. Synchronous, so a test can run it under a time limit. */
export function documentBlocks(
  xmlAsSaved: string,
  parts: NumberingParts = { numbering: null, styles: null },
): DocumentBlocks {
  const blocks: DocxBlock[] = [];
  const notes = new Set<string>();
  const documentXml = withoutMovedText(xmlAsSaved);
  const lifted = liftTextBoxes(documentXml);
  if (lifted === null) notes.add("unbalanced_text_box_markup");
  if (lifted?.differs === true) notes.add("alternate_content_text_differs");

  const body: Section = { open: [], path: "" };
  const styles = parts.styles === null ? null : parseStyles(parts.styles);
  const numberOf = paragraphNumbers(parts, styles);
  let bodyInMergedCell = false;
  let pathChars = 0;
  let tables = 0;
  const addParagraph = (section: Section, { text, level }: ReadParagraph): boolean => {
    if (level !== null) {
      // By level, not by depth: after a skipped level (1, 3, 3) the second 3 replaces the first.
      while ((section.open.at(-1)?.level ?? 0) >= level) section.open.pop();
      const heading = pathHeading(text);
      if (heading.length < text.length) notes.add("section_path_truncated");
      section.open.push({ level, text: heading });
      section.path = section.open.map((h) => h.text).join(" / ");
      pathChars += section.path.length;
      if (pathChars > MAX_TOTAL_PATH_CHARS) return false;
    }
    blocks.push({ sectionPath: section.path, text });
    return true;
  };
  /** A table whose paragraphs are all read: as rows (#1133), or as paragraphs when a heading in it opens a section. */
  const addTable = (section: Section, table: WordTable, read: readonly ReadParagraph[]): boolean => {
    const cells = new Map<TableCell | undefined, string[]>();
    for (const { text, cell } of read) {
      const texts = cells.get(cell);
      if (texts === undefined) cells.set(cell, [text]);
      else texts.push(text);
    }
    const asRows = !cells.has(undefined) && read.every(({ level }) => level === null);
    const rows = asRows ? tableRows(table, (cell) => (cell.mergedUp ? "" : (cells.get(cell) ?? []).join(" "))) : null;
    if (rows === null) return read.every((paragraph) => addParagraph(section, paragraph));
    if (read.some(({ cell }) => cell?.mergedUp)) notes.add("merged_cell_text_dropped");
    if (rows.length > 0) tables += 1;
    for (const { row, text } of rows) blocks.push({ sectionPath: section.path, text, table: rowLocator(tables, row) });
    return true;
  };
  for (const { xml, textBox } of lifted?.segments ?? [{ xml: documentXml, textBox: false }]) {
    // A box sits in its host's section, but a heading inside it must not relabel the text after it.
    if (EQUATION_TEXT.test(xml)) notes.add("equation_dropped");
    const section: Section = textBox ? { open: [...body.open], path: body.path } : body;
    const waiting = rowTables(xml);
    let nextTable = 0;
    let table: { is: WordTable; read: ReadParagraph[]; at: number } | null = null;
    let from = 0;
    for (const [start, end] of paragraphSpans(xml)) {
      if (table !== null && start >= table.is.end) {
        if (!addTable(section, table.is, table.read)) return { ok: false, note: "section_path_budget_exceeded" };
        table = null;
      }
      const gap = xml.slice(from, start);
      if (hasText(gap)) notes.add("text_outside_paragraph_dropped");
      if (!textBox) bodyInMergedCell = isInMergedCell(gap, bodyInMergedCell);
      from = end;
      const p = xml.slice(start, end);
      const typed = paragraphText(p, notes);
      // Asked for an empty paragraph too: Word counts it. Boxes that were not lifted out can be anywhere.
      const number = numberOf(p, {
        empty: typed.length === 0,
        textBox: textBox || lifted === null,
        mergedCell: bodyInMergedCell,
      });
      if (typed.length === 0) continue;
      if (number === null) notes.add("numbering_unresolved");
      const text = (number ?? "") + typed;
      const level = headingLevel(p, styles);
      while (nextTable < waiting.length && (waiting[nextTable]?.end ?? 0) <= start) nextTable += 1;
      const inside = waiting[nextTable];
      if (table === null && inside !== undefined && inside.start <= start) table = { is: inside, read: [], at: 0 };
      if (table === null) {
        if (!addParagraph(section, { text, level, cell: undefined })) return { ok: false, note: "section_path_budget_exceeded" };
        continue;
      }
      while ((table.is.cells[table.at]?.end ?? Infinity) <= start) table.at += 1;
      const cell = table.is.cells[table.at];
      table.read.push({ text, level, cell: cell !== undefined && cell.start <= start ? cell : undefined });
    }
    if (table !== null && !addTable(section, table.is, table.read)) return { ok: false, note: "section_path_budget_exceeded" };
    if (hasText(xml.slice(from))) notes.add("text_outside_paragraph_dropped");
  }
  return { ok: true, blocks, notes: [...notes] };
}

export async function extractDocx(bytes: Uint8Array): Promise<DocxExtractResult> {
  const notes: string[] = [];
  const unzipped = await readZipEntries(bytes, MAX_DECOMPRESSED_BYTES, isOfficeTextPart);
  if (!unzipped.ok) {
    return {
      outcome: unzipped.reason === "bomb" ? "bomb" : "parse_failed",
      blocks: [],
      notes: [unzipped.reason === "bomb" ? "decompression_bomb" : unzipped.reason === "text_too_large" ? "text_too_large" : "malformed_docx"],
    };
  }

  // Presence of vbaProject / macros is recorded as data, never run.
  if (unzipped.names.some((name) => /vbaProject|macros/i.test(name))) {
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

  const read = documentBlocks(documentXml, {
    numbering: entryText(unzipped.entries, "word/numbering.xml"),
    styles: entryText(unzipped.entries, "word/styles.xml"),
  });
  if (!read.ok) return { outcome: "parse_failed", blocks: [], notes: [...notes, read.note] };
  const { blocks } = read;
  notes.push(...read.notes);
  if (blocks.length === 0) {
    return { outcome: "parse_failed", blocks: [], notes: [...notes, "no_text_runs"] };
  }
  return { outcome: "extracted", blocks, notes };
}
