import { z } from "zod";

import { ChunkEvidence } from "@/contracts/answer";
import { DataClass } from "@/contracts/data-class";
import { CaseType, EvalCase, EvalCaseOrigin, EvalCaseStatus, EvalChunkEvidence } from "@/contracts/eval-case";
import { ExpertKey } from "@/contracts/keys";
import type { TenantContext } from "@/contracts/tenant-context";

import {
  SAFE_TENANT_RPC_MESSAGE,
  withTenantRpc,
  type FetchImpl,
  type TenantRpcArgs,
  type TenantRpcFailure,
} from "@/platform/tenancy/tenant-rpc";

/**
 * The review reads for T-303 (#306, ADR-0016): the queue (`list_eval_cases_v1`, every column) and one
 * case with its reviewed payload and latest review (`get_eval_case_review_v2`). SQL returns only cases
 * whose expected source the caller may read. These clients never say why a case is missing. A case whose
 * source was revoked or superseded, or whose evidence no longer holds, is returned as drafted, and
 * `sourceState` says why.
 * Do not read `eval_cases` directly instead: the stored row keeps its old `approved` status.
 */

export interface EvalCaseReviewDeps {
  postgrestBaseUrl?: string;
  /**
   * The project's publishable key, sent as `apikey` (#366 ruling, FAQ-0027). Never a secret or
   * privileged key.
   */
  publishableKey: string | undefined;
  fetchImpl?: FetchImpl;
}

/** A stored entry may carry the quote (eval-case-format.md §3); an `EvalCase` may not. */
const StoredEvidence = EvalChunkEvidence.extend({ quotedText: ChunkEvidence.shape.quotedText.optional() });

/**
 * What `eval_cases.payload` may hold: any `EvalCase` body key, plus the two keys a pilot draft carries
 * (#102). Every key is optional because drafts are stored as given. An unknown key fails the read:
 * a reviewer must not approve content the page never showed them.
 */
const ReviewedPayload = z
  .strictObject({
    ...EvalCase.shape,
    expectedEvidence: z.array(StoredEvidence),
    rating: z.string(),
    correction: z.string(),
  })
  .partial();
export type ReviewedEvalCasePayload = z.infer<typeof ReviewedPayload>;

const Timestamp = z.iso.datetime({ offset: true });

/**
 * Whether the source versions a case names are still current, and its stored evidence still holds.
 * `none`: the case names no source. `evidence_outdated`: every source is current but the evidence does
 * not hold, normally because a source's data class was raised above the case's (ADR-0018).
 * `review_eval_case_v2` approves, and the export includes, only `none` and `current`.
 */
export const EvalCaseSourceState = z.enum(["none", "current", "superseded", "revoked", "evidence_outdated"]);
export type EvalCaseSourceState = z.infer<typeof EvalCaseSourceState>;

const listColumns = {
  id: z.uuid(),
  case_key: z.string().min(1),
  expert_key: ExpertKey,
  status: EvalCaseStatus,
  origin: EvalCaseOrigin,
  case_type: CaseType,
  question: z.string().min(1),
  data_class: DataClass,
  approved_by: z.uuid().nullable(),
  approved_at: Timestamp.nullable(),
  created_by: z.uuid(),
  source_state: EvalCaseSourceState,
};
const ListRow = z.strictObject(listColumns);

const reviewColumns = {
  last_review_decision: z.enum(["approve", "edit", "reject"]),
  last_review_edits: z.record(z.string(), z.unknown()),
  last_reviewer_id: z.uuid(),
  last_reviewed_at: Timestamp,
};
const detailColumns = {
  ...listColumns,
  // Parsed on its own, so a stored payload we do not recognise is not reported as an outage.
  payload: z.record(z.string(), z.unknown()),
  expected_source_version_ids: z.array(z.uuid()),
  revision: z.number().int().positive(),
};
/** The four review columns are all set or all null; a mix is a malformed row. */
const DetailRow = z.union([
  z.strictObject({ ...detailColumns, ...reviewColumns }),
  z.strictObject({
    ...detailColumns,
    last_review_decision: z.null(),
    last_review_edits: z.null(),
    last_reviewer_id: z.null(),
    last_reviewed_at: z.null(),
  }),
]);

function toQueueItem(row: z.infer<typeof ListRow>) {
  return {
    id: row.id,
    caseKey: row.case_key,
    expertKey: row.expert_key,
    status: row.status,
    origin: row.origin,
    caseType: row.case_type,
    question: row.question,
    dataClass: row.data_class,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at,
    createdBy: row.created_by,
    sourceState: row.source_state,
  };
}
export type EvalCaseQueueItem = ReturnType<typeof toQueueItem>;

export interface EvalCaseReview extends EvalCaseQueueItem {
  payload: ReviewedEvalCasePayload;
  /** Goes up by 1 with every decision. A decision names the one its reviewer read (#674). */
  revision: number;
  /** Every source version the case names, as SQL read them. Empty when it names none. */
  expectedSourceVersionIds: string[];
  latestReview: {
    decision: "approve" | "edit" | "reject";
    edits: Record<string, unknown>;
    reviewerId: string;
    reviewedAt: string;
  } | null;
}

type Failure = { ok: false; reason: TenantRpcFailure["kind"]; employeeMessage: string };
/**
 * The case exists and the caller may read it, but its stored payload is not one this client knows, so
 * none of it is returned. Retrying does not help: someone has to correct the stored case.
 */
export type UnrecognisedPayload = { ok: false; reason: "payload_unrecognised"; employeeMessage: string };
export const UNRECOGNISED_PAYLOAD_MESSAGE =
  "This case cannot be shown because its stored content is not in the expected format.";

export type EvalCaseReviewOutcome = { ok: true; case: EvalCaseReview | null } | Failure | UnrecognisedPayload;
export type EvalCaseQueueOutcome = { ok: true; cases: ReadonlyArray<EvalCaseQueueItem> } | Failure;

function failure(reason: TenantRpcFailure["kind"]): Failure {
  return { ok: false, reason, employeeMessage: SAFE_TENANT_RPC_MESSAGE[reason] };
}

async function readRows<Row>(
  context: TenantContext,
  accessToken: string,
  rpc: string,
  args: TenantRpcArgs,
  row: z.ZodType<Row>,
  deps: EvalCaseReviewDeps,
): Promise<{ ok: true; rows: Row[] } | Failure> {
  const outcome = await withTenantRpc(context, rpc, args, accessToken, {
    postgrestBaseUrl: deps.postgrestBaseUrl,
    publishableKey: deps.publishableKey,
    fetchImpl: deps.fetchImpl,
  });
  if (!outcome.ok) return failure(outcome.kind);
  const rows = z.array(row).safeParse(outcome.data);
  return rows.success ? { ok: true, rows: rows.data } : failure("backend_failure");
}

/** The review queue. One malformed row fails the whole read, so a case is never dropped silently. */
export async function listEvalCasesForReview(
  context: TenantContext,
  accessToken: string,
  status: EvalCaseStatus | null,
  deps: EvalCaseReviewDeps,
): Promise<EvalCaseQueueOutcome> {
  const read = await readRows(context, accessToken, "list_eval_cases_v1", { p_status: status }, ListRow, deps);
  return read.ok ? { ok: true, cases: read.rows.map(toQueueItem) } : read;
}

/**
 * One case for review. `case: null` is the single answer for an unknown id, another tenant's case and
 * a case whose source the caller may not read, so show one "not available" page for all of them.
 */
export async function getEvalCaseReview(
  context: TenantContext,
  accessToken: string,
  caseId: string,
  deps: EvalCaseReviewDeps,
): Promise<EvalCaseReviewOutcome> {
  if (!z.uuid().safeParse(caseId).success) return { ok: true, case: null };

  const read = await readRows(context, accessToken, "get_eval_case_review_v2", { p_case_id: caseId }, DetailRow, deps);
  if (!read.ok) return read;
  const row = read.rows[0];
  if (row === undefined) return { ok: true, case: null };
  if (read.rows.length > 1 || row.id !== caseId.toLowerCase()) return failure("backend_failure");
  const payload = ReviewedPayload.safeParse(row.payload);
  if (!payload.success) {
    return { ok: false, reason: "payload_unrecognised", employeeMessage: UNRECOGNISED_PAYLOAD_MESSAGE };
  }

  return {
    ok: true,
    case: {
      ...toQueueItem(row),
      payload: payload.data,
      revision: row.revision,
      expectedSourceVersionIds: row.expected_source_version_ids,
      latestReview:
        row.last_review_decision === null
          ? null
          : {
              decision: row.last_review_decision,
              edits: row.last_review_edits,
              reviewerId: row.last_reviewer_id,
              reviewedAt: row.last_reviewed_at,
            },
    },
  };
}
