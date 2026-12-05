import { MAX_DECOMPRESSED_BYTES } from "./object-validator";
import { entryText, readZipEntries } from "./ooxml-zip";

/**
 * Bounded XLSX extraction with sheet/row/column + header context (T-212). Formulas are never
 * evaluated: only the cached `<v>` value is read. Macros and external links are notes, not code.
 */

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
}

export interface XlsxExtractResult {
  outcome: XlsxExtractOutcome;
  cells: XlsxCell[];
  notes: string[];
}

// SpreadsheetML elements may carry a namespace prefix (`<x:c>`, as the .NET OpenXML SDK writes them).
// The capture lets a close tag require the same prefix; an unprefixed element captures "".
const PREFIX = "((?:[A-Za-z_][\\w.-]*:)?)";
// A tag name ends at whitespace, `/` or `>`. `\b` would let `<c:chart` pass as a `<c>` cell.
const NAME_END = "(?=[\\s/>])";

/**
 * Matches whole `name` elements. Self-closing first: otherwise a styled blank `<c r="A1" s="3"/>`
 * matches the open-tag alternative and runs on to the next cell's `</c>`, swallowing that cell.
 */
function elementPattern(name: string): RegExp {
  return new RegExp(
    `<${PREFIX}${name}${NAME_END}[^>]*\\/>|<${PREFIX}${name}${NAME_END}[^>]*>[\\s\\S]*?<\\/\\2${name}>`,
    "g",
  );
}

const SHARED_STRING_ELEMENT = elementPattern("si");
const ROW_ELEMENT = elementPattern("row");
const CELL_ELEMENT = elementPattern("c");
const INLINE_STRING_ELEMENT = elementPattern("is");
const TEXT_RUN = new RegExp(`<${PREFIX}t${NAME_END}[^>]*>([^<]*)<\\/\\1t>`, "g");
const CELL_START_TAG = new RegExp(`^<${PREFIX}c${NAME_END}[^>]*>`);
const FORMULA = new RegExp(`<${PREFIX}f${NAME_END}`);
const CACHED_VALUE = new RegExp(`<${PREFIX}v>([^<]*)<\\/\\1v>`);

/** An attribute's value from a start tag: double or single quotes, optional whitespace around `=`. */
function attr(startTag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(startTag);
  return m ? (m[1] ?? m[2]) : undefined;
}

/** Text content of every `<t>` (any prefix) in `xml`, in order. */
function textRuns(xml: string): string[] {
  return [...xml.matchAll(TEXT_RUN)].map((m) => m[2] ?? "");
}

function parseSharedStrings(xml: string): string[] {
  // A self-closing `<si/>` is an empty item: it must still take an index, or every later index shifts.
  return [...xml.matchAll(SHARED_STRING_ELEMENT)].map((m) => textRuns(m[0]).join(""));
}

function cellRefParts(ref: string): { col: string; row: number } | null {
  const m = /^([A-Z]+)(\d+)$/i.exec(ref);
  if (!m) return null;
  return { col: (m[1] ?? "").toUpperCase(), row: Number(m[2]) };
}

export async function extractXlsx(bytes: Uint8Array): Promise<XlsxExtractResult> {
  const notes: string[] = [];
  const unzipped = await readZipEntries(bytes, MAX_DECOMPRESSED_BYTES);
  if (!unzipped.ok) {
    return {
      outcome: unzipped.reason === "bomb" ? "bomb" : "parse_failed",
      cells: [],
      notes: [unzipped.reason === "bomb" ? "decompression_bomb" : "malformed_xlsx"],
    };
  }

  if (unzipped.entries.some((e) => /vbaProject|macros/i.test(e.name))) {
    notes.push("macro_package_present_as_data");
  }
  if (unzipped.entries.some((e) => /externalLinks\//i.test(e.name))) {
    notes.push("external_links_present_as_data");
  }

  const sharedXml = entryText(unzipped.entries, "xl/sharedStrings.xml") ?? "";
  const shared = sharedXml.length > 0 ? parseSharedStrings(sharedXml) : [];

  const sheetEntry =
    unzipped.entries.find((e) => e.name === "xl/worksheets/sheet1.xml") ??
    unzipped.entries.find((e) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.name));
  if (!sheetEntry) {
    return { outcome: "parse_failed", cells: [], notes: [...notes, "no_worksheet"] };
  }

  const sheetName = "Sheet1";
  const sheetXml = new TextDecoder("utf-8").decode(sheetEntry.data);
  const headers = new Map<string, string>();
  const cells: XlsxCell[] = [];

  const rows = sheetXml.match(ROW_ELEMENT) ?? [];
  for (const rowXml of rows) {
    const cellXmls = rowXml.match(CELL_ELEMENT) ?? [];
    for (const cXml of cellXmls) {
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
      let value = "";
      const vMatch = CACHED_VALUE.exec(cXml);
      if (vMatch) {
        const raw = vMatch[2] ?? "";
        if (t === "s") {
          const idx = Number(raw);
          value = Number.isFinite(idx) ? (shared[idx] ?? "") : "";
        } else {
          value = raw;
        }
      } else {
        const isXml = cXml.match(INLINE_STRING_ELEMENT)?.[0];
        const inline = isXml === undefined ? undefined : textRuns(isXml)[0];
        if (inline !== undefined) value = inline;
      }

      if (value.length === 0) continue;

      if (parts.row === 1) {
        headers.set(parts.col, value);
      }

      cells.push({
        sheet: sheetName,
        row: parts.row,
        column: parts.col,
        header: headers.get(parts.col) ?? (parts.row === 1 ? value : null),
        value,
      });
    }
  }

  if (cells.length === 0) {
    return { outcome: "parse_failed", cells: [], notes: [...notes, "no_cells"] };
  }
  return { outcome: "extracted", cells, notes: [...new Set(notes)] };
}
