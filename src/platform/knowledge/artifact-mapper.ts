import type { DocxBlock } from "./docx-extract";
import type { XlsxCell } from "./xlsx-extract";

/**
 * Artifact mapper (#135): pure functions from extractor output to the JSON shape
 * `job_api.complete_parse_job_v1` expects in `p_artifacts`. No DB writes, no RPC calls.
 *
 * Locator keys stay inside the CHECK on `extraction_artifacts.locator` (page / section / table).
 * Sheet/row/column live under `table` as a single string so the SQL CHECK does not need widening.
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

/**
 * Control characters, replaced with a space so a header cannot break the one-line `Sheet!A1`
 * locator. Same class and replacement as `cleanSheetName` in `xlsx-extract.ts`.
 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

export interface MappedArtifact {
  artifact_index: number;
  locator: {
    page?: number;
    section?: string;
    table?: string;
  };
  body_text: string;
  confidence: number | null;
  notes: unknown[];
}

export function mapDocxBlocksToArtifacts(blocks: readonly DocxBlock[], notes: readonly string[] = []): MappedArtifact[] {
  return blocks.map((block, i) => ({
    artifact_index: i,
    locator: block.sectionPath.length > 0 ? { section: withoutNul(block.sectionPath) } : {},
    ...body(block.text, notes),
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

export function mapXlsxCellsToArtifacts(cells: readonly XlsxCell[], notes: readonly string[] = []): MappedArtifact[] {
  const headers = new Map<string, LocatorHeader>();
  return cells.map((cell, i) => {
    let header: LocatorHeader | undefined;
    if (cell.header !== null) {
      header = headers.get(cell.header);
      if (header === undefined) {
        header = locatorHeader(cell.header);
        headers.set(cell.header, header);
      }
    }
    const truncated = header?.truncated === true;
    const headerBit = header?.text ? ` under header ${header.text}` : "";
    const table = `${cell.sheet}!${cell.column}${cell.row}${headerBit}`;
    return {
      artifact_index: i,
      locator: { table: withoutNul(table) },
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
