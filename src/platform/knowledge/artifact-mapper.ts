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
 * Counted in UTF-16 code units, as zod's `.max()` counts that cap, so the bound is on payload size
 * and the cut is one O(1) slice per cell rather than a code-point walk of the whole header.
 */
export const MAX_LOCATOR_HEADER_CHARS = 256;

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
    locator: block.sectionPath.length > 0 ? { section: block.sectionPath } : {},
    body_text: block.text.slice(0, 100000),
    confidence: null,
    notes: [...notes],
  }));
}

/** Cuts at the cap without leaving half of a surrogate pair at the end. */
function capHeader(header: string): string {
  const cut = header.slice(0, MAX_LOCATOR_HEADER_CHARS);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

export function mapXlsxCellsToArtifacts(cells: readonly XlsxCell[], notes: readonly string[] = []): MappedArtifact[] {
  return cells.map((cell, i) => {
    const truncated = cell.header !== null && cell.header.length > MAX_LOCATOR_HEADER_CHARS;
    const header = truncated ? capHeader(cell.header ?? "") : cell.header;
    const headerBit = header ? ` under header ${header}` : "";
    const table = `${cell.sheet}!${cell.column}${cell.row}${headerBit}`;
    return {
      artifact_index: i,
      locator: { table },
      body_text: cell.value.slice(0, 100000),
      confidence: null,
      notes: truncated ? [...notes, "header_truncated"] : [...notes],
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
      body_text: p.text.slice(0, 100000),
      confidence: null,
      notes: [...notes],
    }));
}
