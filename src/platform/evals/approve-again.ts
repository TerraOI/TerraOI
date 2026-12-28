import { z } from "zod";

import { DataClass } from "@/contracts/data-class";
import type { TenantContext } from "@/contracts/tenant-context";
import { SAFE_TENANT_RPC_MESSAGE, withTenantRpc, type TenantRpcFailure } from "@/platform/tenancy/tenant-rpc";

import type { EvalCaseReviewDeps } from "./eval-case-review";
import { isStaleCase } from "./review-eval-case";

/**
 * The way back for a case that takes no evidence, after its source was replaced or its class raised (ADR-0018
 * section 4). The reviewer reads the versions published now, and the approval names exactly those. SQL refuses it
 * when others are published by then, because replacing a source does not change the revision of the case.
 */

const SourceRow = z.strictObject({
  source_version_id: z.uuid(),
  file_name: z.string().nullable(),
  version_number: z.number().int().positive(),
  data_class: DataClass,
});

export interface CurrentCaseSource {
  sourceVersionId: string;
  fileName: string | null;
  versionNumber: number;
  dataClass: DataClass;
}
type Failure = { ok: false; reason: TenantRpcFailure["kind"]; employeeMessage: string };

const failure = (reason: TenantRpcFailure["kind"]): Failure => ({
  ok: false,
  reason,
  employeeMessage: SAFE_TENANT_RPC_MESSAGE[reason],
});

const rpcConfig = ({ postgrestBaseUrl, publishableKey, fetchImpl }: EvalCaseReviewDeps) => ({ postgrestBaseUrl, publishableKey, fetchImpl });

/** Empty when the sources of the case have no published version that this reviewer may read. */
export async function listCurrentCaseSources(
  context: TenantContext,
  accessToken: string,
  caseId: string,
  deps: EvalCaseReviewDeps,
): Promise<{ ok: true; sources: CurrentCaseSource[] } | Failure> {
  const outcome = await withTenantRpc(context, "list_eval_case_current_sources_v1", { p_case_id: caseId }, accessToken, rpcConfig(deps));
  if (!outcome.ok) return failure(outcome.kind);
  const rows = z.array(SourceRow).safeParse(outcome.data);
  if (!rows.success) return failure("backend_failure");
  return {
    ok: true,
    sources: rows.data.map((row) => ({
      sourceVersionId: row.source_version_id,
      fileName: row.file_name,
      versionNumber: row.version_number,
      dataClass: row.data_class,
    })),
  };
}

/** `changed`: the case was decided, or its source replaced, after the reviewer read them. */
export type ApproveAgainOutcome =
  | { ok: true }
  | { ok: false; reason: "changed" | "source_not_current" | "not_accepted" }
  | Failure;

export async function approveEvalCaseAgain(
  context: TenantContext,
  accessToken: string,
  input: { caseId: string; revision: number; sourceVersionIds: ReadonlyArray<string> },
  deps: EvalCaseReviewDeps,
): Promise<ApproveAgainOutcome> {
  const outcome = await withTenantRpc(
    context,
    "approve_eval_case_again_v1",
    { p_case_id: input.caseId, p_revision: input.revision, p_source_version_ids: [...input.sourceVersionIds] },
    accessToken,
    rpcConfig(deps),
  );
  if (!outcome.ok) {
    if (isStaleCase(outcome)) return { ok: false, reason: "changed" };
    if (outcome.kind === "backend_failure" && outcome.sqlstate === "23514") return { ok: false, reason: "source_not_current" };
    if (outcome.kind === "backend_failure" && outcome.sqlstate === "22023") return { ok: false, reason: "not_accepted" };
    return failure(outcome.kind);
  }
  // Void RPC: PostgREST returns 204 or null. Anything else is not a success we recognise.
  return outcome.data === null || outcome.data === undefined ? { ok: true } : failure("backend_failure");
}
