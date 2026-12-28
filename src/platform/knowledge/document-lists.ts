import { z } from "zod";

import { DataClass } from "@/contracts/data-class";
import { isIngestibleInM1 } from "@/contracts/provider-route";
import type { TenantContext } from "@/contracts/tenant-context";
import { SourceAuthority } from "@/platform/retrieval/source-authority";
import { withTenantRpc, type TenantRpcConfig } from "@/platform/tenancy/tenant-rpc";

/**
 * Typed clients for the two reads behind the document pages (#554, ADR-0019): where the caller may
 * upload, and what waits for a reviewer. The database decides the rows; this file only checks that the
 * answer has the agreed shape, and one row that does not fails the whole read. `p_organisation_id`
 * comes only from `TenantContext` (FAQ-0011).
 */

const IngestibleClass = DataClass.refine(isIngestibleInM1);

const CollectionRow = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1),
  data_class: IngestibleClass,
  project_name: z.string().min(1).nullable(),
});

const QueueRowBase = z.strictObject({
  source_version_id: z.uuid(),
  collection_name: z.string().min(1),
  project_name: z.string().min(1).nullable(),
  kind: z.enum(["upload", "note", "form_submission", "connector"]),
  filename: z.string().min(1).nullable(),
  data_class: IngestibleClass,
  created_at: z.iso.datetime({ offset: true }),
  low_ocr_confidence: z.boolean(),
  approved: z.boolean(),
  may_decide: z.boolean(),
  passage_count: z.int().min(0),
  excerpt: z.string().nullable(),
  has_more: z.boolean(),
  text_missing: z.enum(["certain", "possible"]).nullable(),
  content_may_be_missing: z.boolean(),
  includes_hidden: z.boolean(),
  authority: SourceAuthority,
  authority_choices: z.array(SourceAuthority),
});

const QueueRow = z.union([
  QueueRowBase.extend({ earlier_outcome: z.null(), earlier_at: z.null(), earlier_collection_name: z.null() }),
  QueueRowBase.extend({
    earlier_outcome: z.enum(["rejected", "revoked"]),
    earlier_at: z.iso.datetime({ offset: true }),
    earlier_collection_name: z.string().min(1),
  }),
]);

const PublishedRow = z.strictObject({
  source_id: z.uuid(),
  source_version_id: z.uuid(),
  collection_name: z.string().min(1),
  project_name: z.string().min(1).nullable(),
  kind: QueueRowBase.shape.kind,
  filename: z.string().min(1).nullable(),
  published_at: z.iso.datetime({ offset: true }),
  excerpt: z.string().nullable(),
  authority: SourceAuthority,
  authority_choices: z.array(SourceAuthority),
  has_more: z.boolean(),
});

/** A published document. A reviewer may change its authority (#708), or revoke it by `sourceId` (#865). */
export interface PublishedSource
  extends Pick<ReviewQueueItem, "sourceVersionId" | "collectionName" | "projectName" | "kind" | "filename" | "excerpt" | "authority" | "authorityChoices"> {
  sourceId: string;
  publishedAt: string;
}

export interface UploadCollection {
  id: string;
  name: string;
  dataClass: DataClass;
  /** `null` = the whole workspace can read it. */
  projectName: string | null;
}

export interface ReviewQueueItem {
  sourceVersionId: string;
  collectionName: string;
  projectName: string | null;
  kind: z.infer<typeof QueueRow>["kind"];
  /** The uploader's label. Untrusted text, like `excerpt`: render both as data (AGENTS.md §4.8). */
  filename: string | null;
  dataClass: DataClass;
  createdAt: string;
  /** The #445 ruling, part (a): at least one page was read by OCR with low confidence. */
  lowOcrConfidence: boolean;
  /** Approved, but not published: the publish step still has to run. */
  approved: boolean;
  /** False for the uploader where the collection or the authority requires another reviewer (#8, #708). */
  mayDecide: boolean;
  passageCount: number;
  /** The start of the extracted text, or `null` when there is none. */
  excerpt: string | null;
  /** The latest identical file that was rejected or revoked, where this reviewer may read it (#643). */
  earlierCopy: { outcome: "rejected" | "revoked"; at: string; collectionName: string } | null;
  /** Text the extractor cut (`certain`) or may have cut, by the full-text reader's rule (#971). */
  textMissing: "certain" | "possible" | null;
  /** The extractor noted something else that can mean content was left out (#971). */
  contentMayBeMissing: boolean;
  /** Some of the text comes from cells that are hidden in the workbook (#463). */
  includesHidden: boolean;
  /** What kind of source a reviewer said this is (#708). */
  authority: SourceAuthority;
  /** The values this reviewer may give it; empty when they may give none. */
  authorityChoices: SourceAuthority[];
}

export type ListFailure = { ok: false; reason: "not_permitted" | "unavailable" };
export type UploadCollectionsOutcome = { ok: true; collections: UploadCollection[] } | ListFailure;
export type ReviewQueueOutcome = { ok: true; items: ReviewQueueItem[]; hasMore: boolean } | ListFailure;

export type PublishedSourcesOutcome = { ok: true; items: PublishedSource[]; hasMore: boolean } | ListFailure;

export interface ListCaller {
  context: TenantContext;
  accessToken: string;
}

async function readRows<Row>(
  rpc: string,
  row: z.ZodType<Row>,
  caller: ListCaller,
  config: TenantRpcConfig,
  args: Record<string, string> = {},
): Promise<{ ok: true; rows: Row[] } | ListFailure> {
  const outcome = await withTenantRpc(caller.context, rpc, args, caller.accessToken, config);
  if (!outcome.ok) return { ok: false, reason: outcome.kind === "tenancy" ? "not_permitted" : "unavailable" };
  const parsed = z.array(row).safeParse(outcome.data);
  return parsed.success ? { ok: true, rows: parsed.data } : { ok: false, reason: "unavailable" };
}

export async function listUploadCollections(
  caller: ListCaller,
  config: TenantRpcConfig,
): Promise<UploadCollectionsOutcome> {
  const read = await readRows("list_upload_collections_v1", CollectionRow, caller, config);
  if (!read.ok) return read;
  return {
    ok: true,
    collections: read.rows.map((r) => ({
      id: r.id,
      name: r.name,
      dataClass: r.data_class,
      projectName: r.project_name,
    })),
  };
}

export async function listReviewQueue(caller: ListCaller, config: TenantRpcConfig): Promise<ReviewQueueOutcome> {
  const read = await readRows("list_knowledge_review_queue_v5", QueueRow, caller, config);
  if (!read.ok) return read;
  return {
    ok: true,
    hasMore: read.rows.some((r) => r.has_more),
    items: read.rows.map((r) => ({
      sourceVersionId: r.source_version_id,
      collectionName: r.collection_name,
      projectName: r.project_name,
      kind: r.kind,
      filename: r.filename,
      dataClass: r.data_class,
      createdAt: r.created_at,
      lowOcrConfidence: r.low_ocr_confidence,
      approved: r.approved,
      mayDecide: r.may_decide,
      passageCount: r.passage_count,
      excerpt: r.excerpt,
      earlierCopy:
        r.earlier_outcome === null
          ? null
          : { outcome: r.earlier_outcome, at: r.earlier_at, collectionName: r.earlier_collection_name },
      textMissing: r.text_missing,
      contentMayBeMissing: r.content_may_be_missing,
      includesHidden: r.includes_hidden,
      authority: r.authority,
      authorityChoices: r.authority_choices,
    })),
  };
}

/** Newest first, one page at a time. `before` is the last version of the page before. */
export async function listPublishedSources(
  caller: ListCaller,
  before: string | null,
  config: TenantRpcConfig,
): Promise<PublishedSourcesOutcome> {
  const args: Record<string, string> = before === null ? {} : { p_before: before };
  const read = await readRows("list_published_sources_v2", PublishedRow, caller, config, args);
  if (!read.ok) return read;
  return {
    ok: true,
    hasMore: read.rows.some((r) => r.has_more),
    items: read.rows.map((r) => ({
      sourceId: r.source_id,
      sourceVersionId: r.source_version_id,
      collectionName: r.collection_name,
      projectName: r.project_name,
      kind: r.kind,
      filename: r.filename,
      publishedAt: r.published_at,
      excerpt: r.excerpt,
      authority: r.authority,
      authorityChoices: r.authority_choices,
    })),
  };
}
