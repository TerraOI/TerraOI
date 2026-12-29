import { MAX_DECOMPRESSED_BYTES } from "./object-validator";
import { entryText, isOfficeTextPart, readZipEntries, type ZipEntry } from "./ooxml-zip";
import { joinPieces, raise, type TextPiece } from "./superscript";
import { attr, decodeXmlText, elements, elementTexts, NAME_END, PREFIX, START_TAG, withoutElements } from "./xml-text";
import { displayNumber, isSuperscript, readNumberFormats, type XlsxNumberFormats } from "./xlsx-number-format";

/**
 * Bounded XLSX extraction with sheet/row/column + header context (T-212). Formulas are never
 * evaluated: only the cached `<v>` value is read. Macros and external links are notes, not code.
 * Every worksheet is read in workbook order under its real name (`xl/workbook.xml` + its rels).
 * A numeric cell's value is what Excel shows for its style, at Excel's 15-digit precision rather than the
 * shorter text a narrow column shows (`xlsx-number-format.ts`).
 */

export interface XlsxExtractionLimits {
  /** Total cells across all sheets; past it extraction stops with a visible `cell_cap_reached` note. */
  maxCells: number;
  /** Distinct worksheet parts walked; later sheets are dropped with a visible `sheet_cap_reached` note. */
  maxSheets: number;
  /**
   * `<row>`, `<c>` and `<col>` elements visited across all sheets, blank or not, plus the shared strings read to
   * resolve them; past it extraction stops with a visible `scan_cap_reached` note. `maxCells` counts
   * only emitted cells, so it cannot bound this work.
   */
  maxScannedCells: number;
}

/** Sheets walked per workbook. A hostile `<sheet>` list can be far longer than any real one. */
export const MAX_SHEETS = 256;

export const DEFAULT_XLSX_LIMITS: XlsxExtractionLimits = {
  maxCells: 50_000,
  maxSheets: MAX_SHEETS,
  maxScannedCells: 1_000_000,
};

/** Excel's own limit on a sheet name; a longer name in the XML is cut with a note. */
const MAX_SHEET_NAME_CHARS = 31;

export type XlsxExtractOutcome = "extracted" | "parse_failed" | "bomb";

export interface XlsxCell {
  sheet: string;
  /** 1-based row index. */
  row: number;
  /** A1-style column, e.g. `B`. */
  column: string;
  /** Header text from row 1 of the same column, when present. */
  header: string | null;
  value: string;
  /** Excel hides the cell, or the header stored with it: its sheet, row or column is hidden (#463). */
  hidden?: true;
}

export interface XlsxExtractResult {
  outcome: XlsxExtractOutcome;
  cells: XlsxCell[];
  notes: string[];
}

// `r:id` on `<sheet>`; the relationships namespace may be bound to any prefix.
const REL_ID_ATTR = /\s[A-Za-z_][\w.-]*:id\s*=\s*(?:"([^"]*)"|'([^']*)')/;
const WORKSHEET_PART = /^xl\/worksheets\/sheet(\d+)\.xml$/i;
const CELL_START_TAG = new RegExp(`^<${PREFIX}c${NAME_END}[^>]*>`);
const RICH_RUN = new RegExp(`<${PREFIX}r${NAME_END}`);
const FORMULA = new RegExp(`<${PREFIX}f${NAME_END}`);
const CACHED_VALUE = new RegExp(`<${PREFIX}v>([^<]*)<\\/\\1v>`);

/**
 * `_xHHHH_`, SpreadsheetML's escape for a UTF-16 code unit XML cannot hold (ECMA-376 `ST_Xstring`): an
 * escaped surrogate pair first, so the two halves join, then any single unit. Exactly four hex digits,
 * either case, in lowercase `_x`; one left-to-right pass, so `_x005F_x000D_` is the literal `_x000D_`.
 */
const XSTRING_ESCAPE = /_x([Dd][89ABab][0-9A-Fa-f]{2})__x([Dd][C-Fc-f][0-9A-Fa-f]{2})_|_x([0-9A-Fa-f]{4})_/g;
/** What Excel shows for a boolean cell's stored value (ECMA-376 `xsd:boolean`). Any other text is kept. */
const BOOLEANS = new Map([["1", "TRUE"], ["true", "TRUE"], ["0", "FALSE"], ["false", "FALSE"]]);
const LINE_FEED_NEXT = /^(?:\n|_x000[Aa]_)/;

/**
 * Decodes `_xHHHH_` escapes (#464 item 7). Excel writes `_x000D_` before the newline of a line break
 * inside a cell; that CR is dropped, and a CR with no newline after it becomes a space. NUL and a lone
 * surrogate become U+FFFD, as `xml-text.ts`'s `codePoint` does: Postgres `jsonb` refuses both.
 */
function decodeXString(text: string): string {
  return text.replace(XSTRING_ESCAPE, (match: string, high?: string, low?: string, unit?: string, offset = 0) => {
    if (high !== undefined && low !== undefined) return String.fromCharCode(Number.parseInt(high, 16), Number.parseInt(low, 16));
    const code = Number.parseInt(unit ?? "", 16);
    if (code === 0 || (code >= 0xd800 && code <= 0xdfff)) return "\uFFFD";
    if (code === 0x0d) return LINE_FEED_NEXT.test(text.slice(offset + match.length, offset + match.length + 7)) ? "" : " ";
    return String.fromCharCode(code);
  });
}

/** A shared or inline string item: every `<t>` run (any prefix), decoded and joined, phonetic runs excluded. */
function stringItemText(xml: string, onUnclosed: () => void, onCdataCap: () => void): string {
  // Phonetic guide text (`<rPh>`, e.g. furigana) is a reading aid, not the cell's value.
  const item = withoutElements(xml, "rPh");
  const read = (part: string) => Array.from(elementTexts(part, "t", onUnclosed, onCdataCap)).join("");
  const firstRun = item.includes("vertAlign") ? item.search(RICH_RUN) : -1;
  if (firstRun < 0) return decodeXString(read(item));
  // Rich text: each run has its own format. Text that is in no run comes before them.
  const pieces: TextPiece[] = [{ text: read(item.slice(0, firstRun)), superscript: false }];
  for (const run of elements(item, "r", onUnclosed)) pieces.push({ text: read(run), superscript: isSuperscript(run) });
  return decodeXString(joinPieces(pieces));
}

/** The text of the shared string a cell's `<v>` points at; `undefined` when it was not found. */
type SharedStrings = (raw: string) => string | undefined;

/**
 * Reads the shared-string table only as far as a cell needs, in order, each `<si>` spending one step of
 * `scan`. When that runs out (`scan.left < 0`) the caller must stop: the string was not reached, which
 * is not the same as an empty or a missing one.
 */
function readSharedStrings(xml: string, scan: ScanBudget, notes: string[]): SharedStrings {
  // A self-closing `<si/>` is an empty item: it must still take an index, or every later index shifts.
  const onUnclosed = () => notes.push("unclosed_element");
  const onCdataCap = () => notes.push("cdata_cap_reached");
  const items = elements(xml, "si", onUnclosed);
  const texts: string[] = [];
  return (raw) => {
    const index = raw.trim() === "" ? Number.NaN : Number(raw);
    if (!Number.isInteger(index) || index < 0) return undefined;
    while (texts.length <= index) {
      const item = items.next();
      if (item.done || --scan.left < 0) return undefined;
      texts.push(stringItemText(item.value, onUnclosed, onCdataCap));
    }
    return texts[index];
  };
}

interface SheetRef {
  name: string;
  part: string;
  hidden: boolean;
}

/** A sheet before `uniqueSheetNames`; `exact` when its name is the workbook's own, not cut or made up. */
interface NamedSheet extends SheetRef {
  exact: boolean;
}

type SheetPart = { part: string } | { note: "sheet_part_refused" | "sheet_part_missing" };

/**
 * Resolves a workbook relationship target to a zip part. Only a relative path, or a package-absolute
 * one (`/xl/...`), that stays under `xl/` and is present in the zip; `..`, empty segments,
 * backslashes, URI schemes and `TargetMode="External"` are refused and nothing is fetched.
 */
function resolveSheetPart(target: string, targetMode: string | undefined, names: ReadonlySet<string>): SheetPart {
  if (targetMode?.toLowerCase() === "external") return { note: "sheet_part_refused" };
  if (/^[a-z][a-z\d+.-]*:/i.test(target) || target.includes("\\")) return { note: "sheet_part_refused" };
  const segments = (target.startsWith("/") ? target.slice(1) : `xl/${target}`).split("/").filter((s) => s !== ".");
  if (segments[0] !== "xl" || segments.some((s) => s === "" || s === "..")) return { note: "sheet_part_refused" };
  const part = segments.join("/");
  return names.has(part) ? { part } : { note: "sheet_part_missing" };
}

function cleanSheetName(raw: string, position: number, notes: string[]): { name: string; exact: boolean } {
  // Control characters (a decoded `&#10;`) would break the one-line `Sheet!A1` locator.
  const decoded = decodeXmlText(raw);
  const chars = Array.from(decoded.replace(/[\u0000-\u001f\u007f]/g, " ").trim());
  if (chars.length === 0) {
    notes.push("sheet_name_missing");
    return { name: `Sheet${position}`, exact: false };
  }
  if (chars.length > MAX_SHEET_NAME_CHARS) notes.push("sheet_name_truncated");
  const name = chars.slice(0, MAX_SHEET_NAME_CHARS).join("").trimEnd();
  return { name, exact: name === decoded };
}

/**
 * One name per sheet, so a `Sheet!A1` locator never points at two cells. The first sheet that really has
 * a name keeps it; any other sheet with that name (cut, made up or repeated) gets ` (2)`, ` (3)`, ...
 * within Excel's length limit, and a note. Like Excel, names that differ only in case are equal.
 */
function uniqueSheetNames(sheets: readonly NamedSheet[], notes: string[]): SheetRef[] {
  const owner = new Map<string, NamedSheet>();
  for (const sheet of sheets) {
    const key = sheet.name.toLowerCase();
    if (sheet.exact && !owner.has(key)) owner.set(key, sheet);
  }
  return sheets.map((sheet) => {
    let name = sheet.name;
    for (let n = 2; (owner.get(name.toLowerCase()) ?? sheet) !== sheet; n += 1) {
      const suffix = ` (${n})`;
      name = `${Array.from(sheet.name).slice(0, MAX_SHEET_NAME_CHARS - suffix.length).join("")}${suffix}`;
    }
    owner.set(name.toLowerCase(), sheet);
    if (name !== sheet.name) notes.push("sheet_name_deduplicated");
    return { name, part: sheet.part, hidden: sheet.hidden };
  });
}

/**
 * Whether a resolved part may be walked as the next sheet. Each part is walked at most once, so many
 * `<sheet>` entries (or duplicate zip entries) naming one large part cannot multiply the scan work.
 */
function admitPart(
  part: string,
  seen: Set<string>,
  maxSheets: number,
): "admit" | "duplicate_sheet_part" | "sheet_cap_reached" {
  if (seen.has(part)) return "duplicate_sheet_part";
  if (seen.size >= maxSheets) return "sheet_cap_reached";
  seen.add(part);
  return "admit";
}

/** Worksheets in workbook order, or `null` when the package has no `xl/workbook.xml`. */
function listSheets(
  entries: readonly ZipEntry[],
  workbookXml: string | null,
  maxSheets: number,
  notes: string[],
): SheetRef[] | null {
  if (workbookXml === null) return null;
  const rels = new Map<string, { type: string; target: string; mode: string | undefined }>();
  for (const relXml of elements(entryText(entries, "xl/_rels/workbook.xml.rels") ?? "", "Relationship")) {
    const tag = START_TAG.exec(relXml)?.[0] ?? "";
    const id = attr(tag, "Id");
    if (id !== undefined) {
      rels.set(id, {
        type: attr(tag, "Type") ?? "",
        target: decodeXmlText(attr(tag, "Target") ?? ""),
        mode: attr(tag, "TargetMode"),
      });
    }
  }

  const names = new Set(entries.map((e) => e.name));
  const sheets: NamedSheet[] = [];
  const seen = new Set<string>();
  let position = 0;
  for (const sheetElement of elements(workbookXml, "sheet")) {
    position += 1;
    const tag = START_TAG.exec(sheetElement)?.[0] ?? "";
    const relIdMatch = REL_ID_ATTR.exec(tag);
    const rel = relIdMatch ? rels.get(relIdMatch[1] ?? relIdMatch[2] ?? "") : undefined;
    if (!rel) {
      notes.push("sheet_part_missing");
      continue;
    }
    const kind = rel.type.slice(rel.type.lastIndexOf("/") + 1);
    if (kind !== "worksheet") {
      notes.push(kind === "chartsheet" || kind === "dialogsheet" ? `${kind}_skipped` : "non_worksheet_sheet_skipped");
      continue;
    }
    const resolved = resolveSheetPart(rel.target, rel.mode, names);
    if ("note" in resolved) {
      notes.push(resolved.note);
      continue;
    }
    const admitted = admitPart(resolved.part, seen, maxSheets);
    if (admitted !== "admit") {
      notes.push(admitted);
      if (admitted === "sheet_cap_reached") break;
      continue;
    }
    const state = attr(tag, "state");
    const hidden = state === "hidden" || state === "veryHidden";
    if (hidden) notes.push("hidden_sheet_extracted_as_data");
    sheets.push({ ...cleanSheetName(attr(tag, "name") ?? "", position, notes), part: resolved.part, hidden });
  }
  return uniqueSheetNames(sheets, notes);
}

/** No workbook.xml: every `xl/worksheets/sheetN.xml` in N order, named `SheetN`, with a note. */
function fallbackSheets(entries: readonly ZipEntry[], maxSheets: number, notes: string[]): SheetRef[] {
  const parts = entries
    .map((e) => ({ part: e.name, n: Number(WORKSHEET_PART.exec(e.name)?.[1] ?? Number.NaN) }))
    .filter((p) => Number.isFinite(p.n))
    .sort((a, b) => a.n - b.n);
  if (parts.length > 0) notes.push("workbook_sheet_list_missing");
  const sheets: NamedSheet[] = [];
  const seen = new Set<string>();
  for (const p of parts) {
    const admitted = admitPart(p.part, seen, maxSheets);
    if (admitted !== "admit") {
      notes.push(admitted);
      if (admitted === "sheet_cap_reached") break;
      continue;
    }
    sheets.push({ name: `Sheet${p.n}`, part: p.part, exact: true, hidden: false });
  }
  return uniqueSheetNames(sheets, notes);
}

function cellRefParts(ref: string): { col: string; row: number } | null {
  const m = /^([A-Z]+)(\d+)$/i.exec(ref);
  if (!m) return null;
  return { col: (m[1] ?? "").toUpperCase(), row: Number(m[2]) };
}

/** The last column a sheet can have, `XFD`. */
const MAX_COLUMNS = 16_384;

/** `A` is 1, `AA` is 27. */
function columnNumber(column: string): number {
  let n = 0;
  for (let i = 0; i < column.length; i += 1) n = n * 26 + column.charCodeAt(i) - 64;
  return n;
}

/**
 * Whether a `<row>` or `<col>` start tag hides it: `hidden` (a filter sets it too), or no height or
 * width, which Excel shows the same way.
 */
function isHidden(startTag: string, size: "ht" | "width"): boolean {
  const hidden = attr(startTag, "hidden");
  if (hidden === "1" || hidden === "true") return true;
  const value = attr(startTag, size);
  return value !== undefined && Number(value) === 0;
}

/**
 * The hidden columns of a sheet by number, or `null` when the scan budget ran out. Each `<col>` covers a
 * range, so its two ends are counted first and the columns once at the end, however many ranges overlap.
 */
function hiddenColumns(sheetXml: string, scan: ScanBudget, onUnclosed: () => void): ReadonlySet<number> | null {
  const ends = new Map<number, number>();
  for (const colXml of elements(sheetXml, "col", onUnclosed)) {
    if (--scan.left < 0) return null;
    const tag = START_TAG.exec(colXml)?.[0] ?? "";
    if (!isHidden(tag, "width")) continue;
    const min = Number(attr(tag, "min"));
    const after = Number(attr(tag, "max")) + 1;
    if (!(min < after)) continue;
    ends.set(min, (ends.get(min) ?? 0) + 1);
    ends.set(after, (ends.get(after) ?? 0) - 1);
  }
  const columns = new Set<number>();
  if (ends.size === 0) return columns;
  let open = 0;
  for (let n = 0; n <= MAX_COLUMNS; n += 1) {
    open += ends.get(n) ?? 0;
    if (open > 0) columns.add(n);
  }
  return columns;
}

export async function extractXlsx(
  bytes: Uint8Array,
  limits?: Partial<XlsxExtractionLimits>,
): Promise<XlsxExtractResult> {
  const budget: XlsxExtractionLimits = { ...DEFAULT_XLSX_LIMITS, ...limits };
  const notes: string[] = [];
  const unzipped = await readZipEntries(bytes, MAX_DECOMPRESSED_BYTES, isOfficeTextPart);
  if (!unzipped.ok) {
    return {
      outcome: unzipped.reason === "bomb" ? "bomb" : "parse_failed",
      cells: [],
      notes: [unzipped.reason === "bomb" ? "decompression_bomb" : unzipped.reason === "text_too_large" ? "text_too_large" : "malformed_xlsx"],
    };
  }

  if (unzipped.names.some((name) => /vbaProject|macros/i.test(name))) {
    notes.push("macro_package_present_as_data");
  }
  if (unzipped.names.some((name) => /externalLinks\//i.test(name))) {
    notes.push("external_links_present_as_data");
  }

  const workbookXml = entryText(unzipped.entries, "xl/workbook.xml");
  const sheets =
    listSheets(unzipped.entries, workbookXml, budget.maxSheets, notes) ??
    fallbackSheets(unzipped.entries, budget.maxSheets, notes);
  if (sheets.length === 0) {
    return { outcome: "parse_failed", cells: [], notes: [...new Set([...notes, "no_worksheet"])] };
  }
  // A listed sheet with no part to read, such as one the ZIP reader did not hold: the other sheets alone
  // would pass for the whole workbook (#920 N1).
  if (notes.includes("sheet_part_missing")) {
    return { outcome: "parse_failed", cells: [], notes: [...new Set(notes)] };
  }

  const formats = readNumberFormats(entryText(unzipped.entries, "xl/styles.xml"), workbookXml, notes);
  const cells: XlsxCell[] = [];
  const scan: ScanBudget = { left: budget.maxScannedCells };
  const shared = readSharedStrings(entryText(unzipped.entries, "xl/sharedStrings.xml") ?? "", scan, notes);
  for (const sheet of sheets) {
    const sheetXml = entryText(unzipped.entries, sheet.part) ?? "";
    const stop = readSheetCells(sheet, sheetXml, shared, formats, budget.maxCells, scan, cells, notes);
    if (stop !== null) {
      notes.push(stop);
      break;
    }
  }

  if (cells.length === 0) {
    return { outcome: "parse_failed", cells: [], notes: [...new Set([...notes, "no_cells"])] };
  }
  return { outcome: "extracted", cells, notes: [...new Set(notes)] };
}

/** `<row>`, `<c>`, `<col>` and shared-string `<si>` visits left, shared by every sheet of one extraction. */
interface ScanBudget {
  left: number;
}

/**
 * Appends one sheet's cells (with its own row-1 header map) to `cells`. Returns the note to stop
 * with once a cap is hit, or `null`. Elements are matched lazily, so stopping also stops the scan.
 */
function readSheetCells(
  sheet: SheetRef,
  sheetXml: string,
  shared: SharedStrings,
  formats: XlsxNumberFormats,
  maxCells: number,
  scan: ScanBudget,
  cells: XlsxCell[],
  notes: string[],
): "cell_cap_reached" | "scan_cap_reached" | null {
  const headers = new Map<string, { text: string; hidden: boolean }>();
  const onUnclosed = () => notes.push("unclosed_element");
  const onCdataCap = () => notes.push("cdata_cap_reached");
  const hiddenCols = hiddenColumns(sheetXml, scan, onUnclosed);
  if (hiddenCols === null) return "scan_cap_reached";
  for (const rowXml of elements(sheetXml, "row", onUnclosed)) {
    if (--scan.left < 0) return "scan_cap_reached";
    const rowHidden = sheet.hidden || isHidden(START_TAG.exec(rowXml)?.[0] ?? "", "ht");
    for (const cXml of elements(rowXml, "c", onUnclosed)) {
      if (--scan.left < 0) return "scan_cap_reached";
      // Read `r` and `t` from the `<c>` start tag only: inner elements such as `<f t="shared">`
      // carry their own `t`, which is not the cell type. `[^>]*` also takes a self-closing `/`.
      const startTag = CELL_START_TAG.exec(cXml)?.[0] ?? "";
      const ref = attr(startTag, "r");
      const parts = ref === undefined ? null : cellRefParts(ref);
      if (!parts) {
        notes.push("unreadable_cell_ref");
        continue;
      }

      // Formula present: keep only the cached value. Never evaluate `<f>`.
      if (FORMULA.test(cXml)) {
        notes.push("formula_cached_value_only");
      }

      const t = attr(startTag, "t") ?? "";
      // Error cells (`#REF!`, `#DIV/0!`, ...) carry no knowledge: skip them, leave a visible note.
      if (t === "e") {
        notes.push("formula_error_cell");
        continue;
      }
      const isNumber = t === "" || t === "n";
      let value = "";
      const vMatch = CACHED_VALUE.exec(cXml);
      if (vMatch) {
        const raw = vMatch[2] ?? "";
        if (t === "s") {
          const text = shared(raw);
          if (scan.left < 0) return "scan_cap_reached";
          if (text === undefined) {
            notes.push("shared_string_missing");
            continue;
          }
          value = text;
        } else if (isNumber) {
          // A number's evidence text is what Excel shows: a date, time or percent, not the raw serial.
          value = displayNumber(decodeXmlText(raw), Number(attr(startTag, "s") ?? "0"), formats, notes);
        } else {
          // A formula's text result is escaped like any other string.
          value = t === "str" ? decodeXString(decodeXmlText(raw)) : decodeXmlText(raw);
          if (t === "b") value = BOOLEANS.get(value.trim()) ?? value;
        }
      } else {
        const isXml = elements(cXml, "is", onUnclosed).next().value;
        if (isXml !== undefined) value = stringItemText(isXml, onUnclosed, onCdataCap);
      }

      if (value.length === 0) continue;
      // A whole cell set as superscript. A number shown as a date, time or percent is not one.
      if (formats.superscriptXfs.has(Number(attr(startTag, "s") ?? "0")) && !(isNumber && value !== vMatch?.[2])) {
        value = raise(value);
      }
      if (cells.length >= maxCells) return "cell_cap_reached";

      const hidden = rowHidden || hiddenCols.has(columnNumber(parts.col));
      if (parts.row === 1) {
        headers.set(parts.col, { text: value, hidden });
      }

      const header = headers.get(parts.col);
      cells.push({
        sheet: sheet.name,
        row: parts.row,
        column: parts.col,
        header: header?.text ?? null,
        value,
        // The header's text is stored with this cell, so a hidden header marks it too.
        ...(hidden || header?.hidden === true ? { hidden: true } : {}),
      });
    }
  }
  return null;
}
