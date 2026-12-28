import { z } from "zod";

import { Answer } from "@/contracts/answer";
import { DataClass } from "@/contracts/data-class";
import { CaseType } from "@/contracts/eval-case";
import { ExpertKey } from "@/contracts/keys";
import type { TenantContext } from "@/contracts/tenant-context";

import { SAFE_TENANT_RPC_MESSAGE, withTenantRpc, type TenantRpcArgs, type TenantRpcFailure } from "@/platform/tenancy/tenant-rpc";

import type { EvalCaseReviewDeps } from "./eval-case-review";

/**
 * What a lead marks (T-303, #548): the finished pipeline runs, the cases of one run with their current
 * marks, and one stored answer. SQL decides what the caller may read (#1009, ADR-0027). These clients never
 * say why something is missing, and never log what they read.
 */

const Timestamp = z.iso.datetime({ offset: true });
const Count = z.number().int().nonnegative();

const RunRow = z
  .strictObject({
    run_id: z.uuid(),
    expert_key: ExpertKey,
    expert_version: z.string().min(1),
    finished_at: Timestamp,
    case_count: Count,
    unmarked_count: Count,
  })
  .transform((row) => ({
    runId: row.run_id,
    expertKey: row.expert_key,
    expertVersion: row.expert_version,
    finishedAt: row.finished_at,
    caseCount: row.case_count,
    unmarkedCount: row.unmarked_count,
  }));
export type EvalMarkingRun = z.infer<typeof RunRow>;

const caseColumns = { case_id: z.uuid(), case_key: z.string().min(1), case_type: CaseType, question: z.string().min(1) };
/** The mark columns are all set or all null, except that only an answerable case is marked correct or not. */
const CaseRow = z
  .union([
    z.strictObject({
      ...caseColumns,
      marked_correct: z.null(),
      unsupported_claims: z.null(),
      marked_at: z.null(),
      marked_by_caller: z.null(),
    }),
    z.strictObject({
      ...caseColumns,
      marked_correct: z.boolean().nullable(),
      unsupported_claims: Count,
      marked_at: Timestamp,
      marked_by_caller: z.boolean(),
    }),
  ])
  .transform((row) => ({
    caseId: row.case_id,
    caseKey: row.case_key,
    caseType: row.case_type,
    question: row.question,
    mark:
      row.unsupported_claims === null
        ? null
        : {
            correct: row.marked_correct,
            unsupportedClaims: row.unsupported_claims,
            markedAt: row.marked_at,
            markedByCaller: row.marked_by_caller,
          },
  }));
export type EvalMarkingCase = z.infer<typeof CaseRow>;

const AnswerRow = z.strictObject({ answer: Answer, data_class: DataClass });

type Failure = { ok: false; reason: TenantRpcFailure["kind"]; employeeMessage: string };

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
  const reason = outcome.ok ? "backend_failure" : outcome.kind;
  const rows = outcome.ok ? z.array(row).safeParse(outcome.data) : null;
  // The parse error is dropped on purpose: it could quote the answer.
  return rows?.success ? { ok: true, rows: rows.data } : { ok: false, reason, employeeMessage: SAFE_TENANT_RPC_MESSAGE[reason] };
}

/** The newest finished pipeline runs, with how many of the cases this member may read still need a mark. */
export async function listEvalMarkingRuns(
  context: TenantContext,
  accessToken: string,
  deps: EvalCaseReviewDeps,
): Promise<{ ok: true; runs: EvalMarkingRun[] } | Failure> {
  const read = await readRows(context, accessToken, "list_eval_marking_runs_v1", {}, RunRow, deps);
  return read.ok ? { ok: true, runs: read.rows } : read;
}

/** The cases of one run. Empty for an unknown run, another tenant's, and one with no readable case. */
export async function listEvalMarkingCases(
  context: TenantContext,
  accessToken: string,
  runId: string,
  deps: EvalCaseReviewDeps,
): Promise<{ ok: true; cases: EvalMarkingCase[] } | Failure> {
  if (!z.uuid().safeParse(runId).success) return { ok: true, cases: [] };
  const read = await readRows(context, accessToken, "list_eval_marking_cases_v1", { p_run_id: runId }, CaseRow, deps);
  return read.ok ? { ok: true, cases: read.rows } : read;
}

/**
 * The stored answer of one case in one run. `answer: null` is the single result for an answer that is
 * withheld, past its time or was never stored, so show one fixed sentence for all of them.
 */
export async function readEvalAnswer(
  context: TenantContext,
  accessToken: string,
  target: { runId: string; caseId: string },
  deps: EvalCaseReviewDeps,
): Promise<{ ok: true; answer: Answer | null } | Failure> {
  const args = { p_run_id: target.runId, p_case_id: target.caseId };
  const read = await readRows(context, accessToken, "get_eval_answer_v1", args, AnswerRow, deps);
  return read.ok ? { ok: true, answer: read.rows[0]?.answer ?? null } : read;
}
