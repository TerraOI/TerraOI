import { DataClass } from "@/contracts/data-class";
import { CapabilityTier } from "@/contracts/provider-route";

import {
  assertAttemptRecordable,
  RunAuditError,
  type AttemptOutcome,
  type RunAttemptAudit,
  type RunAuditStore,
} from "@/platform/audit/run-audit";
import type { GatewayDeps } from "@/platform/gateway/call";

/**
 * T-312 (#832 option 1): the eval-only audit sink.
 *
 * An eval run has no `agent_runs` row, and the production run-audit store refuses any run without
 * one. Eval runs therefore use this separate sink. It holds the attempts of one eval run in memory
 * while the run is in progress, and `record_eval_run_v1` writes them with the eval run into
 * `eval_audit_attempts`. Nothing here reaches `run_audit`, conversations, history or production
 * metrics.
 *
 * Each attempt keeps the chain position and the capability tier label only: no provider key, model
 * or provider display name (#475, plan §9.3). The data class is the case's (§6.2).
 */

export interface EvalAuditAttempt {
  /** The eval case key (`eval_cases.case_key`) the attempt served. */
  caseKey: string;
  attemptId: string;
  chainPosition: number;
  capabilityTier: CapabilityTier;
  outcome: AttemptOutcome;
  dataClass: DataClass;
  matrixRevision: string;
  reservedInputUnits: number;
  reservedOutputUnits: number;
  reconciled: "settled" | "released" | "ambiguous" | null;
  recordedAt: string;
}

export interface EvalAuditSink extends RunAuditStore {
  /** Names the case the following attempts belong to. */
  beginCase(caseKey: string, dataClass: DataClass): void;
  /** The attempts recorded so far, in recorded order. */
  attempts(): readonly EvalAuditAttempt[];
}

function facts(attempt: EvalAuditAttempt): string {
  return JSON.stringify([
    attempt.caseKey,
    attempt.chainPosition,
    attempt.capabilityTier,
    attempt.outcome,
    attempt.dataClass,
    attempt.matrixRevision,
    attempt.reservedInputUnits,
    attempt.reservedOutputUnits,
    attempt.reconciled,
  ]);
}

/**
 * A sink for one eval run of one organisation. It accepts attempts only for that pair, and only
 * while a case is open. It never commits: an eval run is recorded with its eval run, not as a chat run.
 */
export function createEvalAuditSink(input: { organisationId: string; evalRunId: string }): EvalAuditSink {
  const ledger: EvalAuditAttempt[] = [];
  const byId = new Map<string, EvalAuditAttempt>();
  let current: { caseKey: string; dataClass: DataClass } | null = null;

  const bound = (organisationId: string, runId: string) => {
    if (organisationId !== input.organisationId || runId !== input.evalRunId) {
      throw new RunAuditError("run_not_found", "eval audit sink serves one eval run");
    }
  };

  return {
    beginCase(caseKey, dataClass) {
      current = { caseKey, dataClass: DataClass.parse(dataClass) };
    },
    attempts: () => ledger.map((row) => ({ ...row })),
    async appendAttempt(organisationId, runId, attempt: RunAttemptAudit) {
      bound(organisationId, runId);
      assertAttemptRecordable(attempt);
      if (current === null) throw new RunAuditError("invalid_input", "no eval case is open");
      const row: EvalAuditAttempt = {
        caseKey: current.caseKey,
        attemptId: attempt.attemptId,
        chainPosition: attempt.chainPosition,
        capabilityTier: CapabilityTier.parse(attempt.capabilityTier),
        outcome: attempt.outcome,
        dataClass: current.dataClass,
        matrixRevision: attempt.matrixRevision,
        reservedInputUnits: attempt.reservedUnits.maxInputUnits,
        reservedOutputUnits: attempt.reservedUnits.maxOutputUnits,
        reconciled: attempt.reconciled,
        recordedAt: attempt.recordedAt,
      };
      const known = byId.get(row.attemptId);
      if (known !== undefined) {
        if (facts(known) !== facts(row)) throw new RunAuditError("attempt_conflict");
        return;
      }
      byId.set(row.attemptId, row);
      ledger.push(row);
    },
    async listAttempts(organisationId, runId) {
      bound(organisationId, runId);
      // The sink keeps no provider key or model, so it cannot restate a full RunAttemptAudit.
      throw new RunAuditError("unavailable", "eval audit attempts are read from the sink's own ledger");
    },
    async commit() {
      return { ok: false, reason: "persist_failed" };
    },
    async isCommitted(organisationId, runId) {
      bound(organisationId, runId);
      return false;
    },
    async recordOutcome() {
      return { ok: false, reason: "not_committed" };
    },
  };
}

/**
 * Eval-only gateway wiring (#832 option 1). The deps are copied and `runAudit` is always the eval
 * sink, so a production store handed in by the caller is never written to.
 */
export function wireEvalGateway(deps: GatewayDeps, sink: EvalAuditSink): GatewayDeps {
  return { ...deps, runAudit: sink };
}
