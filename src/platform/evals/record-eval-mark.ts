import type { TenantContext } from "@/contracts/tenant-context";

import {
  SAFE_TENANT_RPC_MESSAGE,
  withTenantRpc,
  type FetchImpl,
  type TenantRpcFailure,
} from "@/platform/tenancy/tenant-rpc";

export type { FetchImpl };

export interface RecordEvalMarkDeps {
  postgrestBaseUrl?: string;
  /**
   * The project's publishable key, sent as `apikey` (#366 ruling, FAQ-0027). Never a secret or
   * privileged key.
   */
  publishableKey: string | undefined;
  fetchImpl?: FetchImpl;
}

/** What the lead says about one answer of an eval run (#548). */
export interface EvalMark {
  runId: string;
  caseId: string;
  /** Null for every case that is not answerable; SQL refuses any other combination. */
  correct: boolean | null;
  unsupportedClaims: number;
}

/** SQL gives one code for a run that is not a completed pipeline run, or that a release was published with. */
export const RUN_NOT_MARKABLE_MESSAGE =
  "This run cannot be marked. Only a completed run of the real answer pipeline can, and only until a release is published with it.";

export type RecordEvalMarkOutcome =
  | { ok: true }
  | { ok: false; reason: "run_not_markable" | TenantRpcFailure["kind"]; employeeMessage: string };

/**
 * Append-only: records one mark via `record_eval_mark_v1`, as the signed-in lead. The newest mark of an
 * answer is the one the publication gate reads. The tenant comes only from `TenantContext`.
 */
export async function recordEvalMark(
  context: TenantContext,
  accessToken: string,
  mark: EvalMark,
  deps: RecordEvalMarkDeps,
): Promise<RecordEvalMarkOutcome> {
  const outcome = await withTenantRpc(
    context,
    "record_eval_mark_v1",
    {
      p_run_id: mark.runId,
      p_case_id: mark.caseId,
      p_correct: mark.correct,
      p_unsupported_claims: mark.unsupportedClaims,
    },
    accessToken,
    {
      postgrestBaseUrl: deps.postgrestBaseUrl,
      publishableKey: deps.publishableKey,
      fetchImpl: deps.fetchImpl,
    },
  );

  if (!outcome.ok) {
    if (outcome.kind === "backend_failure" && outcome.sqlstate === "23514") {
      return { ok: false, reason: "run_not_markable", employeeMessage: RUN_NOT_MARKABLE_MESSAGE };
    }
    return { ok: false, reason: outcome.kind, employeeMessage: SAFE_TENANT_RPC_MESSAGE[outcome.kind] };
  }
  // Void RPC: PostgREST returns 204/null. Any other payload shape is treated as failure.
  if (outcome.data !== null) {
    return { ok: false, reason: "backend_failure", employeeMessage: SAFE_TENANT_RPC_MESSAGE.backend_failure };
  }
  return { ok: true };
}
