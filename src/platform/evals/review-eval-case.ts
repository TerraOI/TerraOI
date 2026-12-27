import type { TenantContext } from "@/contracts/tenant-context";

import {
  SAFE_TENANT_RPC_MESSAGE,
  withTenantRpc,
  type FetchImpl,
  type TenantRpcFailure,
} from "@/platform/tenancy/tenant-rpc";

export type { FetchImpl };

export interface ReviewEvalCaseDeps {
  postgrestBaseUrl?: string;
  /**
   * The project's publishable key, sent as `apikey` (#366 ruling, FAQ-0027). Never a secret or
   * privileged key.
   */
  publishableKey: string | undefined;
  fetchImpl?: FetchImpl;
}

export type ReviewEvalCaseDecision = "approve" | "edit" | "reject";

/** Args for `review_eval_case_v2` besides `p_organisation_id` (injected by withTenantRpc). */
export interface ReviewEvalCaseInput {
  caseId: string;
  /** `EvalCaseReview.revision` of the page the reviewer decided on, never one read again for them (#674). */
  revision: number;
  decision: ReviewEvalCaseDecision;
  /** Optional review edits jsonb; SQL coalesces null to `{}`. */
  edits?: Readonly<Record<string, unknown>> | null;
}

/**
 * SQL refused the approval because the case's source was revoked or superseded (ADR-0016), or its stored
 * evidence no longer holds (ADR-0018). It gives one code for all three, so the message names all three.
 */
export const SOURCE_NOT_CURRENT_MESSAGE =
  "This case cannot be approved here. Its source was revoked or replaced by a newer version, or the evidence attached to it does not hold now.";

/** The case was decided or edited after this reviewer read it. SQL recorded nothing. */
export const STALE_CASE_MESSAGE = "This case was decided or edited after you opened it.";
/** SQL refused an edit because a source of the case was revoked. A replaced source does not stop an edit. */
export const EDIT_SOURCE_REVOKED_MESSAGE = "This case cannot be edited, because a source it names was revoked.";
/** SQL gives one code for every other fault, and records nothing. */
export const DECISION_NOT_ACCEPTED_MESSAGE = "This decision was not accepted. The case may no longer be open for it.";
export const EDIT_NOT_ACCEPTED_MESSAGE =
  "This edit was not accepted. It may change nothing, or its parts may not fit together or be too long.";

/** Did SQL refuse a decision because the case has a newer revision? Both decision functions say it this way. */
export const isStaleCase = (failure: TenantRpcFailure) =>
  failure.kind === "backend_failure" && failure.sqlstate === "22023" && failure.detail === "stale_case";

export type ReviewEvalCaseOutcome =
  | { ok: true }
  | { ok: false; reason: "stale_case" | "not_accepted"; employeeMessage: string }
  | { ok: false; reason: "source_not_current"; employeeMessage: string }
  | { ok: false; reason: TenantRpcFailure["kind"]; employeeMessage: string };

/**
 * Scoped review via `review_eval_case_v2` (#82). Tenant comes only from `TenantContext` through
 * `withTenantRpc`. SQL enforces non-author + `evals.review` write; this client fails closed on
 * transport/tenancy and never invents success from a malformed response.
 */
export async function reviewEvalCase(
  context: TenantContext,
  accessToken: string,
  input: ReviewEvalCaseInput,
  deps: ReviewEvalCaseDeps,
): Promise<ReviewEvalCaseOutcome> {
  const outcome = await withTenantRpc(
    context,
    "review_eval_case_v2",
    {
      p_case_id: input.caseId,
      p_revision: input.revision,
      p_decision: input.decision,
      p_edits: input.edits ?? {},
    },
    accessToken,
    {
      postgrestBaseUrl: deps.postgrestBaseUrl,
      publishableKey: deps.publishableKey,
      fetchImpl: deps.fetchImpl,
    },
  );

  const edit = input.decision === "edit";
  if (!outcome.ok && isStaleCase(outcome)) {
    return { ok: false, reason: "stale_case", employeeMessage: STALE_CASE_MESSAGE };
  }
  if (!outcome.ok && outcome.kind === "backend_failure" && outcome.sqlstate === "22023") {
    return { ok: false, reason: "not_accepted", employeeMessage: edit ? EDIT_NOT_ACCEPTED_MESSAGE : DECISION_NOT_ACCEPTED_MESSAGE };
  }
  if (
    !outcome.ok &&
    input.decision !== "reject" &&
    outcome.kind === "backend_failure" &&
    outcome.sqlstate === "23514"
  ) {
    return { ok: false, reason: "source_not_current", employeeMessage: edit ? EDIT_SOURCE_REVOKED_MESSAGE : SOURCE_NOT_CURRENT_MESSAGE };
  }
  if (!outcome.ok) {
    return {
      ok: false,
      reason: outcome.kind,
      employeeMessage: SAFE_TENANT_RPC_MESSAGE[outcome.kind],
    };
  }

  // Void RPC: PostgREST returns 204/null. Any other payload shape is treated as failure.
  if (outcome.data !== null && outcome.data !== undefined) {
    return {
      ok: false,
      reason: "backend_failure",
      employeeMessage: SAFE_TENANT_RPC_MESSAGE.backend_failure,
    };
  }

  return { ok: true };
}
