import { z } from "zod";

import { DataClass } from "@/contracts/data-class";
import { isIngestibleInM1 } from "@/contracts/provider-route";
import { withTenantRpc, type TenantRpcConfig } from "@/platform/tenancy/tenant-rpc";

import type { ListCaller } from "./document-lists";

/**
 * Typed client for `read_knowledge_review_text_v2` (#848, ADR-0022): one reading page of the full
 * extracted text of a waiting document. The database decides whether the caller may read it; this file
 * checks the shape. `p_organisation_id` comes only from `TenantContext` (FAQ-0011).
 */

const IngestibleClass = DataClass.refine(isIngestibleInM1);

const LowPage = z.strictObject({
  reading_page: z.int().min(0).nullable(),
  page: z.int().min(0).nullable(),
});

/** Where text was cut, or, when not `certain`, may have been (#876). */
const TextCut = z.strictObject({
  reading_page: z.int().min(0).nullable(),
  page: z.int().min(0).nullable(),
  certain: z.boolean(),
});

const Row = z.strictObject({
  reading_page: z.int().min(0),
  reading_page_count: z.int().min(1),
  unit_index: z.int().min(0).nullable(),
  page: z.int().min(0).nullable(),
  section: z.string().nullable(),
  table_ref: z.string().nullable(),
  body_text: z.string().nullable(),
  low_ocr_confidence: z.boolean(),
  includes_hidden: z.boolean(),
  data_class: IngestibleClass,
  text_source: z.enum(["artifacts", "passages", "version_text", "none"]),
  low_confidence_pages: z.array(LowPage),
  text_cuts: z.array(TextCut),
});

export const ReviewTextRequest = z.strictObject({
  sourceVersionId: z.uuid(),
  readingPage: z.int().min(0).max(100_000),
});
export type ReviewTextRequest = z.infer<typeof ReviewTextRequest>;

export interface ReviewTextUnit {
  unitIndex: number;
  page: number | null;
  section: string | null;
  table: string | null;
  /** Untrusted extracted text: render as data (AGENTS.md §4.8). */
  text: string;
  lowOcrConfidence: boolean;
  /** Some of this text comes from cells that are hidden in the workbook (#463). */
  includesHidden: boolean;
}

export interface ReviewText {
  readingPage: number;
  readingPageCount: number;
  dataClass: DataClass;
  textSource: z.infer<typeof Row>["text_source"];
  /** Reading pages that had low OCR confidence. `readingPage: null` = a flagged unit that names no page. */
  lowConfidencePages: { readingPage: number | null; page: number | null }[];
  /**
   * Where text of the document is missing (#876), the same on every reading page. `certain: false` = nothing
   * stored says whether it was cut. `readingPage: null` = where is not recorded.
   */
  textCuts: { readingPage: number | null; page: number | null; certain: boolean }[];
  units: ReviewTextUnit[];
}

export type ReviewTextOutcome =
  | { ok: true; text: ReviewText }
  | { ok: false; reason: "invalid" | "not_found" | "not_permitted" | "unavailable" };

export async function readReviewText(
  caller: ListCaller,
  request: ReviewTextRequest,
  config: TenantRpcConfig,
): Promise<ReviewTextOutcome> {
  const asked = ReviewTextRequest.safeParse(request);
  if (!asked.success) return { ok: false, reason: "invalid" };
  const outcome = await withTenantRpc(
    caller.context,
    "read_knowledge_review_text_v2",
    { p_source_version_id: asked.data.sourceVersionId, p_reading_page: asked.data.readingPage },
    caller.accessToken,
    config,
  );
  if (!outcome.ok) {
    if (outcome.kind === "tenancy") return { ok: false, reason: "not_permitted" };
    if (outcome.kind === "backend_failure" && outcome.sqlstate === "22023") return { ok: false, reason: "invalid" };
    return { ok: false, reason: "unavailable" };
  }
  const parsed = z.array(Row).safeParse(outcome.data);
  if (!parsed.success) return { ok: false, reason: "unavailable" };
  const rows = parsed.data;
  if (rows.length === 0) return { ok: false, reason: "not_found" };
  const first = rows[0]!;
  if (first.reading_page !== asked.data.readingPage) return { ok: false, reason: "unavailable" };
  if (rows.some((r) => r.reading_page !== first.reading_page || r.reading_page_count !== first.reading_page_count)) {
    return { ok: false, reason: "unavailable" };
  }
  const units: ReviewTextUnit[] = [];
  for (const r of rows) {
    if (r.unit_index === null) {
      if (rows.length !== 1 || r.body_text !== null) return { ok: false, reason: "unavailable" };
      continue;
    }
    if (r.body_text === null) return { ok: false, reason: "unavailable" };
    const previous = units[units.length - 1];
    if (previous !== undefined && r.unit_index !== previous.unitIndex + 1) return { ok: false, reason: "unavailable" };
    units.push({
      unitIndex: r.unit_index,
      page: r.page,
      section: r.section,
      table: r.table_ref,
      text: r.body_text,
      lowOcrConfidence: r.low_ocr_confidence,
      includesHidden: r.includes_hidden,
    });
  }
  return {
    ok: true,
    text: {
      readingPage: first.reading_page,
      readingPageCount: first.reading_page_count,
      dataClass: first.data_class,
      textSource: first.text_source,
      lowConfidencePages: first.low_confidence_pages.map((p) => ({ readingPage: p.reading_page, page: p.page })),
      textCuts: first.text_cuts.map((c) => ({ readingPage: c.reading_page, page: c.page, certain: c.certain })),
      units,
    },
  };
}
