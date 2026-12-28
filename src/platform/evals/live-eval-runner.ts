import type { EvalCase } from "@/contracts/eval-case";
import type { ExpertKey } from "@/contracts/keys";
import type { ClearanceMatrix } from "@/contracts/provider-route";
import type { TenantContext } from "@/contracts/tenant-context";

import type { RecordEvalRunDeps } from "./record-eval-run";
import type { EvalRunRow } from "./run";
import { runExpertEvalAndPersist, type EvalAskerChoice } from "./run-and-persist";
import type { EvalCaseScore } from "./score";
import { evaluatePublishGate, type ThresholdCheck } from "./thresholds";

/**
 * T-312 (#474 ruling §1): runs and records one eval per expert through chat's own pipeline, because §14.1 scores
 * come from nothing else (#548). `runExpertEvalAndPersist` swaps in the eval run's own audit sink (#832), so no
 * eval call reaches the production run-audit store.
 *
 * The caller brings the gateway and a signed-in eval user. The nightly job has neither, so
 * `scripts/eval-nightly.mjs` keeps `LIVE_ASKER_WIRED = false` and reports `unavailable`.
 */

type EvalPipeline = NonNullable<EvalAskerChoice["pipeline"]>;

export interface LiveEvalExpert {
  expertKey: ExpertKey;
  expertVersion: string;
  chainConfig: Record<string, unknown>;
  corpusGeneration: string;
  cases: readonly EvalCase[];
  caseIdToUuid?: Readonly<Record<string, string>>;
  evalRunId: string;
  tenantPolicy?: Partial<ClearanceMatrix>;
}

export interface LiveEvalRunnerInput {
  context: TenantContext;
  accessToken: string;
  pipeline: EvalPipeline;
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

export async function runLiveEvalExperts(input: LiveEvalRunnerInput): Promise<LiveEvalExpertResult[]> {
  for (const expert of input.experts) {
    if (!expert.cases.some((c) => c.status === "approved" && c.approvedBy !== null)) {
      throw new Error(`no approved cases for ${expert.expertKey}`);
    }
  }

  const results: LiveEvalExpertResult[] = [];
  for (const expert of input.experts) {
    const { run, persist } = await runExpertEvalAndPersist({
      ...expert,
      context: input.context,
      accessToken: input.accessToken,
      pipeline: input.pipeline,
      recordDeps: input.recordDeps,
    });
    if (!persist.ok) {
      throw new Error(`the ${expert.expertKey} eval run was not recorded (${persist.reason})`);
    }
    // It has no results, so its table would read as a measurement of zero.
    if (run.status !== "completed") {
      throw new Error(`the ${expert.expertKey} eval run was ${run.status}: ${whyNotCompleted(run)}`);
    }
    results.push({
      expertKey: expert.expertKey,
      runId: persist.runId,
      persisted: true,
      checks: measuredChecks(expert.cases, run.results),
      failureClasses: run.results.map((row) => row.failureClass),
    });
  }
  return results;
}

function whyNotCompleted({ corpusCheck }: EvalRunRow): string {
  if (corpusCheck === "changed") return "its documents changed while it ran";
  if (corpusCheck === "unreadable") return "its documents could not be read";
  return "the corpus or its index changed while it ran";
}

/** The §14.1 table before the lead has marked the answers. The gate itself is `expert_publish_gate_v1`. */
function measuredChecks(cases: readonly EvalCase[], results: readonly EvalCaseScore[]): ThresholdCheck[] {
  const { checks } = evaluatePublishGate({
    approvedCases: cases,
    results,
    recallAt10: recallAt10(cases, results),
    unsupportedNormativeClaimsDisplayed: 0,
  });
  return checks.map((check) => {
    // Only the lead's marks can say these two (#1009), so neither is met yet.
    if (check.id === "unsupported_normative_claims") return { ...check, actual: "unavailable", passed: false };
    if (check.id === "answerable_correct_rate") {
      return { ...check, actual: `${check.actual}, not yet marked by the lead`, passed: false };
    }
    return check;
  });
}

/** As `eval_run_recall_at_10_v1`: the average over the answerable cases, or nothing when one was not measured. */
function recallAt10(cases: readonly EvalCase[], results: readonly EvalCaseScore[]): number | undefined {
  const answerable = cases.filter((c) => c.status === "approved" && c.origin !== "pilot" && c.caseType === "answerable");
  const shares: number[] = [];
  for (const { caseId } of answerable) {
    const ranks = results.find((row) => row.caseId === caseId)?.expectedPassages?.ranks;
    if (ranks === undefined) return undefined;
    shares.push(ranks.filter((rank) => rank !== null && rank <= 10).length / ranks.length);
  }
  return shares.length === 0 ? undefined : shares.reduce((sum, share) => sum + share, 0) / shares.length;
}
