import type { EvalCase } from "@/contracts/eval-case";
import type { ExpertKey } from "@/contracts/keys";
import type { ClearanceMatrix } from "@/contracts/provider-route";
import type { TenantContext } from "@/contracts/tenant-context";

import type { GatewayDeps } from "@/platform/gateway/call";

import type { RecordEvalRunDeps } from "./record-eval-run";
import { runExpertEvalAndPersist } from "./run-and-persist";
import { evaluatePublishGate, type ThresholdCheck } from "./thresholds";

/**
 * T-312 (#474 ruling §1): the eval-only live runner. It calls `runExpertEvalAndPersist` once per
 * expert. Each expert's `GatewayDeps` is supplied by the caller; `runExpertEvalAndPersist` swaps in the
 * eval run's own audit sink (#832), so no eval call reaches the production run-audit store.
 *
 * Building the staging `GatewayDeps` is T-116 PR-5b's production bundle (#825), which is not on `main`,
 * and the nightly job carries no staging credentials. `scripts/eval-nightly.mjs` therefore keeps
 * `LIVE_ASKER_WIRED = false` and reports `unavailable`.
 */

export interface LiveEvalExpert {
  expertKey: ExpertKey;
  expertVersion: string;
  chainConfig: Record<string, unknown>;
  corpusGeneration: string;
  cases: readonly EvalCase[];
  caseIdToUuid?: Readonly<Record<string, string>>;
  evalRunId: string;
  gatewayDeps: GatewayDeps;
  tenantPolicy?: Partial<ClearanceMatrix>;
}

export interface LiveEvalRunnerInput {
  context: TenantContext;
  accessToken: string;
  experts: readonly LiveEvalExpert[];
  recordDeps: RecordEvalRunDeps;
}

export interface LiveEvalExpertResult {
  expertKey: ExpertKey;
  runId: string;
  persisted: boolean;
  checks: ThresholdCheck[];
  failureClasses: (string | null)[];
}

/** Checks the eval asker does not measure today, so a value of 0 would claim a measurement that did not happen. */
const UNMEASURED = new Set(["unsupported_normative_claims", "recall_at_10"]);

export async function runLiveEvalExperts(input: LiveEvalRunnerInput): Promise<LiveEvalExpertResult[]> {
  for (const expert of input.experts) {
    if (!expert.cases.some((c) => c.status === "approved" && c.approvedBy !== null)) {
      throw new Error(`no approved cases for ${expert.expertKey}`);
    }
  }

  const results: LiveEvalExpertResult[] = [];
  for (const expert of input.experts) {
    const { run, persist } = await runExpertEvalAndPersist({
      context: input.context,
      accessToken: input.accessToken,
      expertKey: expert.expertKey,
      expertVersion: expert.expertVersion,
      chainConfig: expert.chainConfig,
      corpusGeneration: expert.corpusGeneration,
      cases: expert.cases,
      caseIdToUuid: expert.caseIdToUuid,
      gatewayDeps: expert.gatewayDeps,
      recordDeps: input.recordDeps,
      evalRunId: expert.evalRunId,
      tenantPolicy: expert.tenantPolicy,
    });
    if (!persist.ok) {
      throw new Error(`the ${expert.expertKey} eval run was not recorded (${persist.reason})`);
    }
    const verdict = evaluatePublishGate({
      approvedCases: expert.cases,
      results: run.results,
      unsupportedNormativeClaimsDisplayed: 0,
    });
    results.push({
      expertKey: expert.expertKey,
      runId: persist.runId,
      persisted: true,
      checks: verdict.checks.map((check) =>
        UNMEASURED.has(check.id) ? { ...check, actual: "unavailable", passed: false } : check,
      ),
      failureClasses: run.results.map((row) => row.failureClass),
    });
  }
  return results;
}
