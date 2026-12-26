import { z } from "zod";

import { DataClass } from "@/contracts/data-class";
import { KnowledgeSubmissionKind, KnowledgeSubmissionState } from "@/contracts/knowledge-submission";
import { isIngestibleInM1 } from "@/contracts/provider-route";
import type { TenantContext } from "@/contracts/tenant-context";
import { withTenantRpc } from "@/platform/tenancy/tenant-rpc";

import {
  mapTenantRpcFailure,
  SAFE_SUBMISSION_RPC_MESSAGE,
  type SubmissionRpcDeps,
  type SubmissionRpcFailure,
} from "./submission-rpc";

/**
 * Typed client for `list_knowledge_submissions_v2` (#307, #683, ADR-0017): the reviewer queue (`review`)
 * and a member's own submissions (`own`). The server decides which rows; this file only checks that
 * the answer has the agreed shape. `p_organisation_id` comes only from `TenantContext`.
 */

export const SubmissionListScope = z.enum(["own", "review"]);
export type SubmissionListScope = z.infer<typeof SubmissionListScope>;

/** The SQL's row cap. More rows than this means the two sides have drifted apart. */
const MAX_ROWS = 100;

const RowBase = z.strictObject({
  id: z.uuid(),
  collection_id: z.uuid(),
  collection_name: z.string().min(1),
  project_id: z.uuid().nullable(),
  kind: KnowledgeSubmissionKind,
  proposed_text: z.string().min(1),
  data_class: DataClass.refine(isIngestibleInM1),
  state: KnowledgeSubmissionState,
  cited_source_version_ids: z.array(z.uuid()),
  author_user_id: z.uuid().nullable(),
  created_at: z.iso.datetime({ offset: true }),
  review_reason: z.string().min(1).nullable(),
  has_more: z.boolean(),
});
const Row = z.union([
  RowBase.extend({ earlier_outcome: z.null(), earlier_at: z.null(), earlier_collection_name: z.null() }),
  RowBase.extend({
    earlier_outcome: z.enum(["rejected", "revoked"]),
    earlier_at: z.iso.datetime({ offset: true }),
    earlier_collection_name: z.string().min(1),
  }),
]);
type Row = z.infer<typeof Row>;

const Rows = z
  .array(Row)
  .max(MAX_ROWS)
  .refine((rows) => rows.every((r) => r.has_more === rows[0]?.has_more));

export interface KnowledgeSubmissionItem {
  id: string;
  collectionId: string;
  collectionName: string;
  /** `null` = tenant-wide. */
  projectId: string | null;
  kind: KnowledgeSubmissionKind;
  /** Untrusted text: render it as data (AGENTS.md §4.8). */
  proposedText: string;
  dataClass: DataClass;
  state: KnowledgeSubmissionState;
  citedSourceVersionIds: string[];
  /** Set in the `review` scope only. */
  authorUserId: string | null;
  createdAt: string;
  reviewReason: string | null;
  /**
   * The latest note or document with the same text that was rejected or revoked, where this reviewer may
   * read it (#683). Always `null` in the `own` scope.
   */
  earlierCopy: { outcome: "rejected" | "revoked"; at: string; collectionName: string } | null;
}

export type SubmissionListOutcome =
  | {
      ok: true;
      submissions: KnowledgeSubmissionItem[];
      /** The server cut the list at its size limit: say so, never show it as complete. */
      hasMore: boolean;
    }
  | SubmissionRpcFailure;

export interface ListSubmissionsInput {
  context: TenantContext;
  accessToken: string;
  scope: SubmissionListScope;
}

/** A review row is an open proposal by someone else (#8); an own row names no author and no earlier copy. */
function fitsScope(row: Row, scope: SubmissionListScope, callerId: string): boolean {
  if (scope === "own") return row.author_user_id === null && row.earlier_outcome === null;
  return row.state === "submitted" && row.author_user_id !== null && row.author_user_id !== callerId;
}

/** Fails closed: one row that is malformed or outside the scope fails the whole read. */
export async function listKnowledgeSubmissions(
  input: ListSubmissionsInput,
  deps: SubmissionRpcDeps,
): Promise<SubmissionListOutcome> {
  const scope = SubmissionListScope.safeParse(input.scope);
  if (!scope.success) {
    return { ok: false, kind: "validation", message: SAFE_SUBMISSION_RPC_MESSAGE.validation };
  }
  const outcome = await withTenantRpc(
    input.context,
    "list_knowledge_submissions_v2",
    { p_scope: scope.data },
    input.accessToken,
    deps.fetchImpl === undefined
      ? { postgrestBaseUrl: deps.postgrestBaseUrl, publishableKey: deps.publishableKey }
      : { postgrestBaseUrl: deps.postgrestBaseUrl, publishableKey: deps.publishableKey, fetchImpl: deps.fetchImpl },
  );
  if (!outcome.ok) {
    // The shared mapping words a refused request as a failed change; nothing changes in a read.
    if (outcome.kind === "backend_failure") {
      return { ok: false, kind: "backend_failure", message: SAFE_SUBMISSION_RPC_MESSAGE.backend_failure };
    }
    return mapTenantRpcFailure(outcome);
  }

  const parsed = Rows.safeParse(outcome.data);
  if (!parsed.success || !parsed.data.every((r) => fitsScope(r, scope.data, input.context.userId))) {
    return { ok: false, kind: "backend_failure", message: SAFE_SUBMISSION_RPC_MESSAGE.backend_failure };
  }
  return {
    ok: true,
    hasMore: parsed.data[0]?.has_more ?? false,
    submissions: parsed.data.map((r) => ({
      id: r.id,
      collectionId: r.collection_id,
      collectionName: r.collection_name,
      projectId: r.project_id,
      kind: r.kind,
      proposedText: r.proposed_text,
      dataClass: r.data_class,
      state: r.state,
      citedSourceVersionIds: r.cited_source_version_ids,
      authorUserId: r.author_user_id,
      createdAt: r.created_at,
      reviewReason: r.review_reason,
      earlierCopy:
        r.earlier_outcome === null
          ? null
          : { outcome: r.earlier_outcome, at: r.earlier_at, collectionName: r.earlier_collection_name },
    })),
  };
}
