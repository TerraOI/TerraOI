import { pathHeading, type DocxBlock } from "./docx-extract";
import { joinRowLocators, tableOfRows } from "./docx-table";
import type { XlsxCell } from "./xlsx-extract";

/**
 * Artifact mapper (#135): pure functions from extractor output to the JSON shape
 * `job_api.complete_parse_job_v1` expects in `p_artifacts`. No DB writes, no RPC calls.
 *
 * Locator keys stay inside the CHECK on `extraction_artifacts.locator` (page / section / table).
 * Sheet/row/column live under `table` as a single string so the SQL CHECK does not need widening.
 * `hidden: true` stands beside it when any cell in the artifact is hidden in Excel (#463).
 */

/**
 * Header text carried into an XLSX `table` locator. Every cell may reference one huge shared
 * string, so an uncut header would multiply it into every locator. 256 matches the contract's
 * `fieldPath` label cap in `src/contracts/answer.ts`; a longer header is cut with a note.
 * Counted in UTF-16 code units, as zod's `.max()` counts that cap, so the bound is on payload size.
 */
export const MAX_LOCATOR_HEADER_CHARS = 256;

/**
 * `body_text` cap, the artifact's `char_length(body_text) between 1 and 100000` CHECK. Cut in UTF-16
 * code units, never more code points than the CHECK counts, and never through a surrogate pair. A cut
 * body carries the `body_text_truncated` note.
 */
export const MAX_BODY_TEXT_CHARS = 100000;

/** Artifacts one set may hold (`complete_parse_job_v1`). Office files are grouped only above it (#534). */
export const MAX_ARTIFACTS = 2000;
/** All `body_text` of one set, the same function's other limit. */
const MAX_TOTAL_BODY_CHARS = 2_000_000;
/** Size of one row artifact, so its passage stays usable for search. One longer cell stands alone. */
const MAX_ROWS_CHARS = 8000;

/** Notes on a grouped artifact (#534), so the coarser citation is visible. */
const GROUPED_BY_ROW_NOTE = "cells_grouped_by_row";
const ROWS_GROUPED_NOTE = "rows_grouped";
const PARAGRAPHS_GROUPED_NOTE = "paragraphs_grouped";

/**
 * Control characters, replaced with a space so a header cannot break the one-line `Sheet!A1`
 * locator. Same class and replacement as `cleanSheetName` in `xlsx-extract.ts`.
 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

/**
 * Whether a `table` locator is a row range such as `Sheet2!A7:J7` (#534), not one cell. A cell's locator
 * may end in its header's text, which can look like a range.
 */
export function isTableRange(table: string | undefined): boolean {
  return table !== undefined && /![A-Z]+\d+:[A-Z]+\d+$/.test(table) && !/![A-Z]+\d+ under header /.test(table);
}

export interface MappedArtifact {
  artifact_index: number;
  locator: {
    page?: number;
    section?: string;
    table?: string;
    hidden?: true;
  };
  body_text: string;
  confidence: number | null;
  notes: unknown[];
}

export function mapDocxBlocksToArtifacts(blocks: readonly DocxBlock[], notes: readonly string[] = []): MappedArtifact[] {
  if (blocks.length > MAX_ARTIFACTS) return mapSectionRuns(blocks, notes);
  return blocks.map((block, i) => ({
    artifact_index: i,
    locator: wordLocator(block.sectionPath, block.table),
    ...body(block.text, notes),
    confidence: null,
  }));
}

function wordLocator(sectionPath: string, table: string | undefined): MappedArtifact["locator"] {
  return { ...(sectionPath.length > 0 ? { section: withoutNul(sectionPath) } : {}), ...(table === undefined ? {} : { table }) };
}

/** Whether a block is the heading its own path ends in, so it opens a section. */
function opensSection({ sectionPath, text }: DocxBlock): boolean {
  const heading = pathHeading(text);
  return sectionPath === heading || sectionPath.endsWith(` / ${heading}`);
}

/**
 * Over `MAX_ARTIFACTS` blocks (#534): consecutive paragraphs of one section share an artifact, a blank
 * line between them, up to the `body_text` cap. A section never joins the next, even one with the same
 * path. More sections than `MAX_ARTIFACTS` still make too many artifacts, and the set is refused.
 * The rows of one table share an artifact too, one row to a line, and never with the text around them.
 */
function mapSectionRuns(blocks: readonly DocxBlock[], notes: readonly string[]): MappedArtifact[] {
  const runs: { sectionPath: string; texts: string[]; chars: number; rows: string[] }[] = [];
  for (const block of blocks) {
    const run = runs.at(-1);
    if (
      run !== undefined &&
      run.sectionPath === block.sectionPath &&
      tableOfRows(run.rows[0]) === tableOfRows(block.table) &&
      (block.table !== undefined || !opensSection(block)) &&
      run.chars + 2 + block.text.length <= MAX_BODY_TEXT_CHARS
    ) {
      run.texts.push(block.text);
      run.chars += 2 + block.text.length;
      if (block.table !== undefined) run.rows.push(block.table);
    } else {
      const rows = block.table === undefined ? [] : [block.table];
      runs.push({ sectionPath: block.sectionPath, texts: [block.text], chars: block.text.length, rows });
    }
  }
  return runs.map(({ sectionPath, texts, rows }, i) => {
    const grouped = rows.length > 0 ? ROWS_GROUPED_NOTE : PARAGRAPHS_GROUPED_NOTE;
    return {
      artifact_index: i,
      locator: wordLocator(sectionPath, joinRowLocators(rows)),
      ...body(texts.join(rows.length > 0 ? "\n" : "\n\n"), texts.length > 1 ? [...notes, grouped] : notes),
      confidence: null,
    };
  });
}

/**
 * U+0000 as U+FFFD, one for one so lengths and caps are unchanged. Postgres jsonb rejects \u0000
 * (SQLSTATE 22P05), so one NUL from any extractor would fail the parse-job completion on every
 * retry. The PDF and DOCX extractors already map it; this is the defence in depth for every
 * `body_text` and locator string the mapper emits.
 */
function withoutNul(text: string): string {
  return text.includes("\u0000") ? text.replaceAll("\u0000", "\uFFFD") : text;
}

/**
 * Cuts to at most `max` UTF-16 code units without leaving half of a surrogate pair at the end: a lone
 * surrogate is not valid UTF-8, so Postgres would reject the artifact's jsonb. NUL becomes U+FFFD
 * (`withoutNul`), so every `body_text` passes through this one choke point free of it.
 */
function cutCodeUnits(raw: string, max: number): string {
  const text = withoutNul(raw);
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** Note on an artifact whose body was cut at `MAX_BODY_TEXT_CHARS`, so the cut is never silent. */
const BODY_TEXT_TRUNCATED_NOTE = "body_text_truncated";

/**
 * `body_text` capped at `MAX_BODY_TEXT_CHARS`, with its notes: the document notes, plus
 * `body_text_truncated` when the cap cut the text. Length is unchanged by `withoutNul`, so the raw
 * length decides whether anything was cut.
 */
function body(raw: string, notes: readonly string[]): Pick<MappedArtifact, "body_text" | "notes"> {
  const cut = raw.length > MAX_BODY_TEXT_CHARS;
  return {
    body_text: cutCodeUnits(raw, MAX_BODY_TEXT_CHARS),
    notes: cut ? [...notes, BODY_TEXT_TRUNCATED_NOTE] : [...notes],
  };
}

interface LocatorHeader {
  text: string;
  truncated: boolean;
}

/**
 * Header text for the locator, in `cleanSheetName`'s order: control characters replaced with a space,
 * trimmed, capped, then trimmed at the end again. `truncated` means the cleaned header was cut, so a
 * header that is blank after cleaning is never noted. Cells of one column share one header string,
 * so callers cache this per distinct header and a huge shared header is walked once, not per cell.
 */
function locatorHeader(header: string): LocatorHeader {
  const cleaned = header.replace(CONTROL_CHARS, " ").trim();
  if (cleaned.length <= MAX_LOCATOR_HEADER_CHARS) return { text: cleaned, truncated: false };
  return { text: cutCodeUnits(cleaned, MAX_LOCATOR_HEADER_CHARS).trimEnd(), truncated: true };
}

/** Cells of one row, left to right: a whole row, or a part of a very wide one. */
interface RowPart {
  sheet: string;
  row: number;
  cells: XlsxCell[];
}

/** Row parts in one artifact, with what `groupChars` needs to bound its text length. */
interface RowGroup {
  parts: RowPart[];
  columns: Set<string>;
  headerChars: number;
  valueChars: number;
}

/** Excel's column order: `Z` before `AA`. */
function compareColumns(a: string, b: string): number {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

const headerChars = (cell: XlsxCell) => Math.min(cell.header?.length ?? 0, MAX_LOCATOR_HEADER_CHARS);
const valueChars = (cell: XlsxCell) => Math.min(cell.value.length, MAX_BODY_TEXT_CHARS);
const sum = (numbers: readonly number[]) => numbers.reduce((total, n) => total + n, 0);

/** Upper bound of a group's text: headers, a separator and its rows, each written `| a | b |`. */
function groupChars(rows: number, columns: number, textChars: number): number {
  return textChars + (3 * columns + 2) * (rows + 2) + 3 * columns;
}

function charsOf(group: RowGroup): number {
  return groupChars(group.parts.length, group.columns.size, group.headerChars + group.valueChars);
}

/** Adds `part` when the group stays within `maxChars`; an empty group takes any part. */
function addPart(group: RowGroup, part: RowPart, maxChars: number): boolean {
  const added = part.cells.filter((cell) => !group.columns.has(cell.column));
  const headers = group.headerChars + sum(added.map(headerChars));
  const values = group.valueChars + sum(part.cells.map(valueChars));
  const chars = groupChars(group.parts.length + 1, group.columns.size + added.length, headers + values);
  if (group.parts.length > 0 && chars > maxChars) return false;
  group.parts.push(part);
  for (const cell of added) group.columns.add(cell.column);
  group.headerChars = headers;
  group.valueChars = values;
  return true;
}

/** Row parts in file order. A cell out of column order starts a new part, so a range is never reversed. */
function toRowParts(cells: readonly XlsxCell[]): RowPart[] {
  const parts: RowPart[] = [];
  let chars = 0;
  for (const cell of cells) {
    const part = parts.at(-1);
    const last = part?.cells.at(-1);
    const size = groupChars(1, 1, headerChars(cell) + valueChars(cell));
    if (
      part !== undefined &&
      last !== undefined &&
      part.sheet === cell.sheet &&
      part.row === cell.row &&
      compareColumns(last.column, cell.column) < 0 &&
      chars + size <= MAX_ROWS_CHARS
    ) {
      part.cells.push(cell);
      chars += size;
    } else {
      parts.push({ sheet: cell.sheet, row: cell.row, cells: [cell] });
      chars = size;
    }
  }
  return parts;
}

/** The rows one group may hold. `joinHeader`: row 1, where the headers come from, opens a group instead of standing alone. */
interface GroupLimits {
  rows: number;
  chars: number;
  joinHeader: boolean;
}

/** Consecutive rows of one sheet, as many to a group as `limits` allow. */
function groupRows(parts: readonly RowPart[], limits: GroupLimits): RowGroup[] {
  const groups: RowGroup[] = [];
  for (const part of parts) {
    const group = groups.at(-1);
    const last = group?.parts.at(-1);
    if (
      group !== undefined &&
      last !== undefined &&
      group.parts.length < limits.rows &&
      last.sheet === part.sheet &&
      (last.row !== 1 || limits.joinHeader) &&
      last.row < part.row &&
      addPart(group, part, limits.chars)
    ) {
      continue;
    }
    const next: RowGroup = { parts: [], columns: new Set(), headerChars: 0, valueChars: 0 };
    addPart(next, part, limits.chars);
    groups.push(next);
  }
  return groups;
}

/** The smallest groups that keep the set inside both limits, or null when none do. */
function fitRowGroups(cells: readonly XlsxCell[]): RowGroup[] | null {
  const parts = toRowParts(cells);
  for (let maxRows = 1; ; ) {
    const groups = groupRows(parts, { rows: maxRows, chars: MAX_ROWS_CHARS, joinHeader: false });
    const chars = sum(groups.map(charsOf));
    const excess = Math.max(groups.length / MAX_ARTIFACTS, chars / MAX_TOTAL_BODY_CHARS);
    if (excess <= 1) return groups;
    if (maxRows >= parts.length) return null;
    // At least a quarter more each time, so a hostile sheet cannot make this loop long.
    maxRows = Math.ceil(maxRows * Math.max(excess, 1.25));
  }
}

/** One group as an artifact: its headers, when it has any, then one line per row. */
function rowGroupArtifact(
  { parts, columns }: RowGroup,
  index: number,
  notes: readonly string[],
  headerOf: (header: string) => LocatorHeader,
): MappedArtifact {
  const names = [...columns].sort(compareColumns);
  const line = (texts: ReadonlyMap<string, string>) => `| ${names.map((name) => texts.get(name) ?? "").join(" | ")} |`;
  const first = parts[0];
  const headers = new Map<string, string>();
  let truncated = false;
  // Row 1 with other rows below it is their header line, in full; it is not written a second time.
  const headerRow = first?.row === 1 && parts.length > 1 ? parts[0] : undefined;
  for (const cell of headerRow?.cells ?? []) headers.set(cell.column, cell.value.replace(CONTROL_CHARS, " "));
  const rows = parts.filter((part) => part !== headerRow).map((part) => {
    const values = new Map<string, string>();
    for (const cell of part.cells) {
      values.set(cell.column, cutCodeUnits(cell.value, MAX_BODY_TEXT_CHARS).replace(CONTROL_CHARS, " "));
      if (cell.header === null || cell.row === 1 || headers.has(cell.column)) continue;
      const header = headerOf(cell.header);
      headers.set(cell.column, header.text);
      truncated ||= header.truncated;
    }
    return line(values);
  });
  const hasHeader = [...headers.values()].some((text) => text !== "");
  const head = hasHeader ? [line(headers), `| ${names.map(() => "---").join(" | ")} |`] : [];
  const range = `${names[0]}${first?.row}:${names.at(-1)}${parts.at(-1)?.row}`;
  return {
    artifact_index: index,
    locator: {
      table: withoutNul(`${first?.sheet}!${range}`),
      ...(parts.some((part) => part.cells.some((cell) => cell.hidden)) ? { hidden: true } : {}),
    },
    ...body([...head, ...rows].join("\n"), [
      ...notes,
      ...(truncated ? ["header_truncated"] : []),
      GROUPED_BY_ROW_NOTE,
      ...(parts.length > 1 ? [ROWS_GROUPED_NOTE] : []),
    ]),
    confidence: null,
  };
}

/**
 * One artifact per cell. Over `MAX_ARTIFACTS` cells (#534), one per row, under its headers and a range
 * locator such as `Sheet2!A7:J7`, or per few consecutive rows when that is still too much. When no
 * grouping fits, the result is one artifact per cell and the set is refused. That happens to a sheet
 * whose cells are very scattered, and to a dense wide one: every artifact repeats its headers, and
 * `MAX_ROWS_CHARS` keeps wide rows from sharing one, so 200 rows by 200 columns with 30-character
 * headers pass `MAX_TOTAL_BODY_CHARS`.
 */
export function mapXlsxCellsToArtifacts(cells: readonly XlsxCell[], notes: readonly string[] = []): MappedArtifact[] {
  const headers = new Map<string, LocatorHeader>();
  const headerOf = (raw: string): LocatorHeader => {
    const known = headers.get(raw);
    if (known !== undefined) return known;
    const header = locatorHeader(raw);
    headers.set(raw, header);
    return header;
  };
  const groups = cells.length > MAX_ARTIFACTS ? fitRowGroups(cells) : null;
  if (groups !== null) return groups.map((group, i) => rowGroupArtifact(group, i, notes, headerOf));
  return cells.map((cell, i) => {
    const header = cell.header === null ? undefined : headerOf(cell.header);
    const truncated = header?.truncated === true;
    const headerBit = header?.text ? ` under header ${header.text}` : "";
    const table = `${cell.sheet}!${cell.column}${cell.row}${headerBit}`;
    return {
      artifact_index: i,
      locator: { table: withoutNul(table), ...(cell.hidden ? { hidden: true } : {}) },
      ...body(cell.value, truncated ? [...notes, "header_truncated"] : notes),
      confidence: null,
    };
  });
}

/** The `table` locator of one cell. Lazy, because a sheet's own name may look like a cell. */
const CELL_LOCATOR = /^([\s\S]*?)!([A-Z]+)(\d+)(?: under header ([\s\S]*))?$/;

/** What the chunker reads of an artifact that holds one cell or a range. */
export interface TableSegment {
  table?: string;
  hidden?: true;
  text: string;
}

/**
 * The cells of a sheet with one artifact each, as rows under their headers, written like the row artifacts
 * of a larger sheet: about `maxChars` to a group. As bare values one below the other, a value after an
 * empty cell stood in that cell's place, and a wind limit read as a payload. A group of one cell stays the
 * segment it was, and so does anything that is not a cell.
 */
export function cellsAsRows<T extends TableSegment>(segments: readonly T[], maxChars: number): (T | TableSegment)[] {
  const out: (T | TableSegment)[] = [];
  let cells: XlsxCell[] = [];
  const segmentOf = new Map<XlsxCell, T>();
  const flush = () => {
    for (const group of groupRows(toRowParts(cells), { rows: Infinity, chars: maxChars, joinHeader: true })) {
      const [only, second] = group.parts.flatMap((part) => part.cells);
      const alone = only !== undefined && second === undefined ? segmentOf.get(only) : undefined;
      if (alone !== undefined) {
        out.push(alone);
        continue;
      }
      const { locator, body_text } = rowGroupArtifact(group, 0, [], locatorHeader);
      out.push({ ...locator, text: body_text });
    }
    cells = [];
  };
  for (const segment of segments) {
    const [, sheet, column, row, header] = CELL_LOCATOR.exec(segment.table ?? "") ?? [];
    if (sheet === undefined || column === undefined) {
      flush();
      out.push(segment);
      continue;
    }
    const cell: XlsxCell = {
      sheet,
      column,
      row: Number(row),
      header: header ?? null,
      value: segment.text,
      ...(segment.hidden === true ? { hidden: true } : {}),
    };
    cells.push(cell);
    segmentOf.set(cell, segment);
  }
  flush();
  return out;
}

export function mapPdfPagesToArtifacts(
  pages: ReadonlyArray<{ pageNumber: number; text: string }>,
  notes: readonly string[] = [],
): MappedArtifact[] {
  return pages
    .filter((p) => p.text.trim().length > 0)
    .map((p, i) => ({
      artifact_index: i,
      locator: { page: p.pageNumber },
      ...body(p.text, notes),
      confidence: null,
    }));
}
