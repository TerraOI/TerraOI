import type { ComposeAudit } from "@/platform/agents/compose";
import type { AttemptRecord } from "@/platform/gateway/call";

import type { ChatRunOutcome } from "./run-chat";

/**
 * T-117 PR-6b: one log record per chat run, for operators (plan §17.1).
 *
 * The record is built field by field from closed values and counts, never by copying the outcome or
 * the audit: both can hold claim ids, a verifier's own words and a database detail. It names no
 * person, tenant, question or answer (#909). `runId` leads to the run row and the run audit, where
 * the rest is held under their own access rules.
 */
export function chatRunRecord(outcome: ChatRunOutcome): Record<string, unknown> {
  switch (outcome.kind) {
    case "delivered":
      return {
        outcome: outcome.kind,
        runId: outcome.runId,
        status: outcome.status,
        persisted: outcome.persisted,
        ...(outcome.notComposed === undefined ? {} : { reason: outcome.notComposed }),
        ...(outcome.searchRewrite === undefined ? {} : { searchRewrite: outcome.searchRewrite }),
        ...(outcome.audit === null ? {} : modelFacts(outcome.audit)),
      };
    case "store_failure":
      return { outcome: outcome.kind, runId: outcome.runId, stage: outcome.stage, failure: outcome.failure };
    case "audit_failure":
      return { outcome: outcome.kind, runId: outcome.runId, reason: outcome.reason };
    case "not_permitted":
      return { outcome: outcome.kind, key: outcome.key };
  }
}

function modelFacts(audit: ComposeAudit) {
  const attempt = ({ providerKey, outcome, reconciled }: AttemptRecord) => ({ providerKey, outcome, reconciled });
  return {
    /** Why no answer could be composed; `null` when one was. */
    reason: audit.composeFailure ?? null,
    budgetRefused: audit.budgetRefused === true,
    semanticVerification: audit.semanticVerification,
    claimsRejected: {
      binding: audit.bindingRejected.length,
      requirement: audit.withheldRequirementClaims,
      verifier: audit.droppedByVerifier.length,
    },
    composeAttempts: audit.composeAttempts.map(attempt),
    verifyAttempts: audit.verifyAttempts.map(attempt),
  };
}

export function logChatRun(outcome: ChatRunOutcome): void {
  console.info("chat run", chatRunRecord(outcome));
}

/** The run threw. The error is not logged: its text can carry connection detail or content. */
export function logChatRunFault(runId: string): void {
  console.info("chat run", { outcome: "fault", runId });
}
