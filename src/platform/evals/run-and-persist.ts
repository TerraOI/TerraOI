import type { ExpertKey, ProviderKey } from "@/contracts/keys";
import type { ClearanceMatrix } from "@/contracts/provider-route";
import type { TenantContext } from "@/contracts/tenant-context";
import type { EvalCase } from "@/contracts/eval-case";

import type { GatewayDeps } from "@/platform/gateway/call";

import { createEvalGatewayAsker, type EvalGatewayAskerConfig } from "./ask-case-gateway";
import { createEvalPipelineAsker, type EvalPipelineAskerConfig } from "./ask-case-pipeline";
import { createEvalAuditSink, wireEvalGateway } from "./eval-audit";
import { caseIdToUuidFromList, listEvalCases } from "./list-eval-cases";
import {
  recordEvalRun,
  SAFE_RECORD_EVAL_RUN_MESSAGE,
  type RecordEvalRunDeps,
  type RecordEvalRunOutcome,
} from "./record-eval-run";
import { EvalClearanceError, runExpertEval, type EvalRunRow, type RunExpertEvalInput } from "./run";

function composeChainFromConfig(chainConfig: Record<string, unknown>): readonly ProviderKey[] | undefined {
  const raw = chainConfig.compose;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const keys: ProviderKey[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return undefined;
    keys.push(item);
  }
  return keys;
}

/** Which asker a run uses (#548). Only the pipeline's run can pass the publication gate. */
export type EvalAskerChoice =
  | {
      /** Chat's own search, compose and verify code, as the user `accessToken` belongs to. */
      pipeline: Pick<EvalPipelineAskerConfig, "dataApi" | "loadRelease" | "loadEvalRelease" | "gateway">;
      gatewayDeps?: undefined;
      gatewayTiming?: undefined;
    }
  | {
      /** The model smoke test: one gateway call per case, no search. */
      gatewayDeps: GatewayDeps;
      gatewayTiming?: Pick<EvalGatewayAskerConfig, "maxOutputUnits" | "callTimeoutMs" | "stageDeadlineMs">;
      pipeline?: undefined;
    };

interface RunExpertEvalAndPersistBase {
  context: TenantContext;
  accessToken: string;
  expertKey: ExpertKey;
  expertVersion: string;
  chainConfig: Record<string, unknown>;
  corpusGeneration: string;
  cases: readonly EvalCase[];
  /**
   * Fixture caseId (case_key) → `eval_cases.id` uuid for this tenant.
   * Optional: when omitted, loaded at runtime via `list_eval_cases_v1` (`p_status: "approved"`).
   * Tests may still supply the map to avoid dialing the list RPC.
   */
  caseIdToUuid?: Readonly<Record<string, string>>;
  recordDeps: RecordEvalRunDeps;
  /** Stable eval run id prefix for gateway metering. */
  evalRunId: string;
  tenantPolicy?: Partial<ClearanceMatrix>;
  platformClearance?: ClearanceMatrix;
}

export type RunExpertEvalAndPersistInput = RunExpertEvalAndPersistBase & EvalAskerChoice;

export interface RunExpertEvalAndPersistResult {
  run: EvalRunRow;
  persist: RecordEvalRunOutcome;
}

/**
 * F35 end-to-end: approved cases → the chosen asker → scored run row → `record_eval_run_v1`.
 *
 * When `caseIdToUuid` is omitted, the map is built from `list_eval_cases_v1` before persist.
 * If that list call fails, the scored `run` is still returned and `persist` fails with the list
 * reason — uuids are never invented locally.
 *
 * A clearance failure always throws its `EvalClearanceError`. Before that, the `failed` run and its
 * recorded attempts are persisted for audit, and `auditPersist` on the error says whether that worked (#875).
 */
export async function runExpertEvalAndPersist(
  input: RunExpertEvalAndPersistInput,
): Promise<RunExpertEvalAndPersistResult> {
  // #832 option 1: the eval run's own audit sink. The production store on `gatewayDeps` is replaced.
  const evalAudit = createEvalAuditSink({
    organisationId: input.context.organisationId,
    evalRunId: input.evalRunId,
  });
  const askCase =
    input.pipeline !== undefined
      ? createEvalPipelineAsker({
          ...input.pipeline,
          context: input.context,
          accessToken: input.accessToken,
          runId: input.evalRunId,
          evalAudit,
        })
      : createEvalGatewayAsker({
          context: input.context,
          runId: input.evalRunId,
          gatewayDeps: wireEvalGateway(input.gatewayDeps, evalAudit),
          evalAudit,
          composeChain: composeChainFromConfig(input.chainConfig),
          tenantPolicy: input.tenantPolicy,
          ...input.gatewayTiming,
        });

  const runInput: RunExpertEvalInput = {
    expertKey: input.expertKey,
    expertVersion: input.expertVersion,
    chainConfig: input.chainConfig,
    corpusGeneration: input.corpusGeneration,
    cases: input.cases,
    askCase,
    tenantPolicy: input.tenantPolicy,
    platformClearance: input.platformClearance,
  };

  const withAudit = (row: EvalRunRow): EvalRunRow => ({ ...row, auditAttempts: [...evalAudit.attempts()] });

  let run: EvalRunRow;
  try {
    run = withAudit(await runExpertEval(runInput));
  } catch (error) {
    if (error instanceof EvalClearanceError) {
      error.failedRun = withAudit(error.failedRun);
      try {
        error.auditPersist = await persistRun(input, error.failedRun);
      } catch {
        // The clearance error must reach the caller even when persisting its audit throws.
        error.auditPersist = {
          ok: false,
          reason: "backend_failure",
          employeeMessage: SAFE_RECORD_EVAL_RUN_MESSAGE.backend_failure,
        };
      }
    }
    throw error;
  }
  return { run, persist: await persistRun(input, run) };
}

/** Records one run, loading the case uuids first when the caller supplied no map. */
async function persistRun(input: RunExpertEvalAndPersistInput, run: EvalRunRow): Promise<RecordEvalRunOutcome> {
  let caseIdToUuid = input.caseIdToUuid;
  if (caseIdToUuid === undefined) {
    const listed = await listEvalCases(input.context, input.accessToken, "approved", input.recordDeps);
    if (!listed.ok) {
      return {
        ok: false,
        reason: listed.reason,
        employeeMessage: listed.employeeMessage,
      };
    }
    // Supervisor round 1 on #277: eval_cases is unique on (organisation, case_key, expert_key), so two
    // experts may share a case key. Map only this run's expert, or first-wins picks another expert's row.
    caseIdToUuid = caseIdToUuidFromList(
      listed.cases.filter((row) => row.expertKey === input.expertKey),
    );
  }

  return recordEvalRun(input.context, input.accessToken, run, caseIdToUuid, input.recordDeps);
}
