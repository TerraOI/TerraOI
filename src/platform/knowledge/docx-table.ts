import { attr } from "./xml-text";

/**
 * Tables of a Word file as rows (#1133). Read as paragraphs, one below the other, a value after an empty
 * cell stood in that cell's place. This file says which cell each part of the markup is in, and writes a
 * row; `docx-extract.ts` reads the text. Pure, and one pass over the tags.
 */

/** Word's own limit on a table's columns. */
const MAX_GRID_COLUMNS = 63;
/** A longer row is a page laid out with a table, not a row of values: such a table stays paragraphs. */
export const MAX_ROW_CHARS = 8000;

export interface TableCell {
  start: number;
  end: number;
  /** Index of the row in the table. */
  row: number;
  /** The first grid column the cell covers. */
  column: number;
  /** Merged into the cell above it; Word does not show what it holds. */
  mergedUp: boolean;
}

export interface WordTable {
  start: number;
  end: number;
  cells: TableCell[];
  /** The grid columns a cell starts in, in order: the columns a reader sees. */
  columns: number[];
  hasHeader: boolean;
}

interface OpenTable {
  start: number;
  cells: TableCell[];
  rows: number;
  /** The grid column of the next cell in the open row; null between rows. */
  next: number | null;
  cell: TableCell | null;
  markedHeader: boolean;
  /** It cannot be written as rows: it holds a table, or its markup does not add up. */
  refused: boolean;
}

const isOn = (tag: string) => !["0", "false", "off"].includes(attr(tag, "w:val") ?? "1");
const columnsOf = (tag: string) => {
  const value = attr(tag, "w:val") ?? "";
  return /^\d{1,2}$/.test(value) ? Number(value) : Number.NaN;
};

/** The tables of `xml` that can be written as rows, in document order. Any other table is not named. */
export function rowTables(xml: string): WordTable[] {
  const names = /<(\/?)w:(tbl|tr|tc|gridSpan|gridBefore|vMerge|tblHeader|tcPrChange|trPrChange)(?=[\s/>])/g;
  const found: WordTable[] = [];
  const open: OpenTable[] = [];
  // Inside the properties from before a tracked change.
  let old = false;
  for (let m = names.exec(xml); m !== null; m = names.exec(xml)) {
    const tagEnd = xml.indexOf(">", names.lastIndex);
    if (tagEnd < 0) break;
    names.lastIndex = tagEnd + 1;
    const [, slash, name] = m;
    const closing = slash === "/";
    const empty = xml.charAt(tagEnd - 1) === "/";
    const top = open.at(-1);
    if (name === "tcPrChange" || name === "trPrChange") {
      old = !closing && !empty;
    } else if (name === "tbl") {
      if (!closing && !empty) {
        if (top !== undefined) top.refused = true;
        open.push({ start: m.index, cells: [], rows: 0, next: null, cell: null, markedHeader: false, refused: top !== undefined });
      } else if (closing && top !== undefined) {
        open.pop();
        const columns = [...new Set(top.cells.map((cell) => cell.column))].sort((a, b) => a - b);
        if (top.refused || top.next !== null || columns.length < 2) continue;
        // Two columns are often labels and values, where the first row is data.
        const hasHeader = top.markedHeader || columns.length > 2;
        found.push({ start: top.start, end: tagEnd + 1, cells: top.cells, columns, hasHeader });
      }
    } else if (top === undefined || old || top.refused) {
      continue;
    } else if (name === "tr") {
      if (empty) top.rows += 1;
      else if (closing !== (top.next !== null) || top.cell !== null) top.refused = true;
      else {
        top.next = closing ? null : 0;
        if (closing) top.rows += 1;
      }
    } else if (name === "tc") {
      if (top.next === null || closing !== (top.cell !== null)) top.refused = true;
      else if (closing && top.cell !== null) {
        top.cell.end = m.index;
        top.cell = null;
      } else {
        const cell: TableCell = { start: tagEnd + 1, end: tagEnd + 1, row: top.rows, column: top.next, mergedUp: false };
        top.cells.push(cell);
        top.next += 1;
        if (!empty) top.cell = cell;
      }
    } else if (closing || top.next === null) {
      continue;
    } else if (name === "gridSpan" && top.cell !== null) {
      top.next = top.cell.column + columnsOf(xml.slice(m.index, tagEnd + 1));
    } else if (name === "gridBefore") {
      top.next += columnsOf(xml.slice(m.index, tagEnd + 1));
    } else if (name === "vMerge" && top.cell !== null) {
      top.cell.mergedUp = attr(xml.slice(m.index, tagEnd + 1), "w:val") !== "restart";
    } else if (name === "tblHeader") {
      top.markedHeader ||= top.rows === 0 && isOn(xml.slice(m.index, tagEnd + 1));
    }
    // Also when the number could not be read.
    if (top !== undefined && top.next !== null && !(top.next <= MAX_GRID_COLUMNS)) top.refused = true;
  }
  return found;
}

const line = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;

/**
 * The rows that hold text, each with its number in the table, or null when one is too long. The header row
 * has the `---` line under it, by which the chunker knows it. `textOf` gives a cell's text.
 */
export function tableRows(table: WordTable, textOf: (cell: TableCell) => string): { row: number; text: string }[] | null {
  const placeOf = new Map(table.columns.map((column, i) => [column, i]));
  const rows = new Map<number, string[]>();
  for (const cell of table.cells) {
    const text = textOf(cell);
    if (text === "") continue;
    const row = rows.get(cell.row) ?? table.columns.map(() => "");
    row[placeOf.get(cell.column) ?? 0] = text;
    rows.set(cell.row, row);
  }
  const written = [...rows].map(([row, cells]) => ({ row: row + 1, text: line(cells) }));
  if (written.some(({ text }) => text.length > MAX_ROW_CHARS)) return null;
  const [first] = written;
  if (table.hasHeader && first?.row === 1 && written.length > 1) first.text += `\n${line(table.columns.map(() => "---"))}`;
  return written;
}

const ROW_LOCATOR = /^(Word table \d+) rows? (\d+)(?:-\d+)?$/;

/** The locator of one row. */
export function rowLocator(table: number, row: number): string {
  return `Word table ${table} row ${row}`;
}

/** The locator of several rows of one table that share an artifact, given theirs in order. */
export function joinRowLocators(rows: readonly string[]): string | undefined {
  const first = ROW_LOCATOR.exec(rows[0] ?? "");
  const last = ROW_LOCATOR.exec(rows.at(-1) ?? "");
  return first === null || last === null || rows.length < 2 ? rows[0] : `${first[1]} rows ${first[2]}-${last[2]}`;
}

/** The table a row's locator names, such as `Word table 3`, or null for any other locator. */
export function tableOfRows(locator: string | undefined): string | null {
  return ROW_LOCATOR.exec(locator ?? "")?.[1] ?? null;
}

/** Artifacts or blocks of the same table, one after another, as one: `Word table 3`, a row to a line. */
export function joinTableRows<T extends { section?: string; table?: string; text: string }>(segments: readonly T[]): T[] {
  const out: { segment: T; lines: string[] }[] = [];
  for (const segment of segments) {
    const table = tableOfRows(segment.table);
    const last = out.at(-1);
    if (table !== null && last?.segment.table === table && last.segment.section === segment.section) last.lines.push(segment.text);
    else out.push({ segment: table === null ? segment : { ...segment, table }, lines: [segment.text] });
  }
  return out.map(({ segment, lines }) => (lines.length > 1 ? { ...segment, text: lines.join("\n") } : segment));
}

/** Whether a locator is a whole table's, as `joinTableRows` gives it. */
export function isWordTable(table: string | undefined): boolean {
  return /^Word table \d+$/.test(table ?? "");
}

/** Whether a line of a table is the one under its header. */
export function isHeaderRule(text: string | undefined): boolean {
  return text !== undefined && /^\|(?: --- \|)+$/.test(text);
}
