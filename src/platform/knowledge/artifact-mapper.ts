import { pathHeading, type DocxBlock } from "./docx-extract";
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
    locator: block.sectionPath.length > 0 ? { section: withoutNul(block.sectionPath) } : {},
    ...body(block.text, notes),
    confidence: null,
  }));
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
 */
function mapSectionRuns(blocks: readonly DocxBlock[], notes: readonly string[]): MappedArtifact[] {
  const runs: { sectionPath: string; texts: string[]; chars: number }[] = [];
  for (const block of blocks) {
    const run = runs.at(-1);
    if (
      run !== undefined &&
      run.sectionPath === block.sectionPath &&
      !opensSection(block) &&
      run.chars + 2 + block.text.length <= MAX_BODY_TEXT_CHARS
    ) {
      run.texts.push(block.text);
      run.chars += 2 + block.text.length;
    } else {
      runs.push({ sectionPath: block.sectionPath, texts: [block.text], chars: block.text.length });
    }
  }
  return runs.map(({ sectionPath, texts }, i) => ({
    artifact_index: i,
    locator: sectionPath.length > 0 ? { section: withoutNul(sectionPath) } : {},
    ...body(texts.join("\n\n"), texts.length > 1 ? [...notes, PARAGRAPHS_GROUPED_NOTE] : notes),
    confidence: null,
  }));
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

/** Adds `part` when the group stays within `MAX_ROWS_CHARS`; an empty group takes any part. */
function addPart(group: RowGroup, part: RowPart): boolean {
  const added = part.cells.filter((cell) => !group.columns.has(cell.column));
  const headers = group.headerChars + sum(added.map(headerChars));
  const values = group.valueChars + sum(part.cells.map(valueChars));
  const chars = groupChars(group.parts.length + 1, group.columns.size + added.length, headers + values);
  if (group.parts.length > 0 && chars > MAX_ROWS_CHARS) return false;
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

/** Up to `maxRows` rows of one sheet per group. Row 1 stands alone: it is where the headers come from. */
function groupRows(parts: readonly RowPart[], maxRows: number): RowGroup[] {
  const groups: RowGroup[] = [];
  for (const part of parts) {
    const group = groups.at(-1);
    const last = group?.parts.at(-1);
    if (
      group !== undefined &&
      last !== undefined &&
      group.parts.length < maxRows &&
      last.sheet === part.sheet &&
      last.row !== 1 &&
      last.row < part.row &&
      addPart(group, part)
    ) {
      continue;
    }
    const next: RowGroup = { parts: [], columns: new Set(), headerChars: 0, valueChars: 0 };
    addPart(next, part);
    groups.push(next);
  }
  return groups;
}

/** The smallest groups that keep the set inside both limits, or null when none do. */
function fitRowGroups(cells: readonly XlsxCell[]): RowGroup[] | null {
  const parts = toRowParts(cells);
  for (let maxRows = 1; ; ) {
    const groups = groupRows(parts, maxRows);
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
  const rows = parts.map((part) => {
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
