import type { DataClass } from "@/contracts/data-class";
import type { EvalCase } from "@/contracts/eval-case";
import type { ExpertKey, ProviderKey } from "@/contracts/keys";
import {
  PLATFORM_DEFAULT_CLEARANCE,
  narrowClearance,
  type ClearanceMatrix,
} from "@/contracts/provider-route";
import type { TenantContext } from "@/contracts/tenant-context";

import type { GatewayDeps } from "@/platform/gateway/call";

import { createEvalAuditSink, type EvalAuditAttempt, type EvalAuditSink } from "./eval-audit";
import { orderEvalCases } from "./order-cases";
import type { RecordEvalRunOutcome } from "./record-eval-run";
import { scoreEvalCase, type EvalCaseObservation, type EvalCaseScore } from "./score";

export type EvalRunStatus = "completed" | "discarded" | "failed";

/**
 * Which asker produced a run (#548). Only a `pipeline` run can pass the publication gate. It is a
 * statement by this code: the database cannot check which code ran.
 */
export type EvalAskerKind = "pipeline" | "smoke_test";

/**
 * What the run found about its documents (#548). `unreadable` is a failed read, kept apart from `changed` so
 * that an outage is not taken for an edit.
 */
export type EvalCorpusCheck = "unchanged" | "changed" | "unreadable";

export interface EvalRunRow {
  expertKey: ExpertKey;
  expertVersion: string;
  chainConfig: Record<string, unknown>;
  corpusGeneration: string;
  /** Deterministic F35 case order for this execution. */
  caseOrder: string[];
  asker: EvalAskerKind;
  /** What the first case whose search named any index generation searched. Empty when none did. */
  indexGenerations: number[];
  /** Absent when nobody checked, or when the run ended for another reason. Then it cannot be published with. */
  corpusCheck?: EvalCorpusCheck;
  status: EvalRunStatus;
  /** Per-case scores bound to this run's corpus generation. Empty when discarded. */
  results: EvalCaseScore[];
  /** #832: the eval run's own audit of its gateway attempts, recorded with this run. */
  auditAttempts?: EvalAuditAttempt[];
}

/**
 * A provider outside the case's clearance was used. The run fails and has no scores. The error carries
 * the failed run, so its recorded attempts can still be persisted for audit (#875).
 */
export class EvalClearanceError extends Error {
  /** Set by `runExpertEvalAndPersist`: whether the failed run and its attempts were recorded. */
  auditPersist?: RecordEvalRunOutcome;

  constructor(
    message: string,
    public failedRun: EvalRunRow,
  ) {
    super(message);
    this.name = "EvalClearanceError";
  }
}

export interface EvalCaseAskContext {
  evalCase: EvalCase;
  clearance: ClearanceMatrix;
  corpusGeneration: string;
  expertVersion: string;
}

/**
 * Injectable case asker (gateway in production, mock in tests).
 * Must honour `clearance` — never call a provider outside the cleared list for the case data class.
 */
export type EvalCaseObservationResult = EvalCaseObservation & {
  /** If set and differs from the run's corpusGeneration, the whole run is discarded. */
  observedCorpusGeneration?: string;
  /** The index generations this case's search named. A search that found nothing names none. */
  indexGenerations?: readonly number[];
};

export interface EvalCaseAsker {
  (ctx: EvalCaseAskContext): EvalCaseObservationResult | Promise<EvalCaseObservationResult>;
  /** Set by the asker itself, so a run cannot name another. Absent means a smoke test. */
  readonly kind?: EvalAskerKind;
  /**
   * One code for the documents that a case's search covers now (#548). It throws when they cannot be read.
   * The run compares the codes and drops them. A smoke test searches nothing, so it has none.
   */
  readonly readCorpusState?: (release: { expertKey: ExpertKey; expertVersion: string }) => Promise<string>;
}

/** Wired by PR-10 when `askCase` is omitted; see `createEvalGatewayAsker` (dynamic import avoids a cycle). */
export interface EvalGatewayWire {
  context: TenantContext;
  runId: string;
  gatewayDeps: GatewayDeps;
  evalAudit?: EvalAuditSink;
  composeChain?: readonly ProviderKey[];
  tenantPolicy?: Partial<ClearanceMatrix>;
  maxOutputUnits?: number;
  callTimeoutMs?: number;
  stageDeadlineMs?: number;
}

export interface RunExpertEvalInput {
  expertKey: ExpertKey;
  expertVersion: string;
  chainConfig: Record<string, unknown>;
  corpusGeneration: string;
  cases: readonly EvalCase[];
  /** Optional asker; when omitted, the run only binds order/metadata (PR-3 behaviour). */
  askCase?: EvalCaseAsker;
  /** When set (and `askCase` omitted), installs the default gateway asker for this run. */
  gatewayWire?: EvalGatewayWire;
  tenantPolicy?: Partial<ClearanceMatrix>;
  platformClearance?: ClearanceMatrix;
}

/**
 * F35 `runExpertEval` — binds the run row, deterministic order, optional per-case scoring.
 * Results are bound to `corpusGeneration`; drift mid-run discards the run. So does a case that searched
 * other index generations than the first case did, and so do documents that changed between the first case and
 * the end, or that could not be read (#548).
 */
export async function runExpertEval(input: RunExpertEvalInput): Promise<EvalRunRow> {
  if (input.expertVersion.trim().length === 0) {
    throw new Error("runExpertEval: expertVersion is required");
  }
  if (input.corpusGeneration.trim().length === 0) {
    throw new Error("runExpertEval: corpusGeneration is required");
  }

  const ordered = orderEvalCases(input.cases);
  for (const item of ordered) {
    if (item.expertKey !== input.expertKey) {
      throw new Error(`runExpertEval: case ${item.caseId} expertKey does not match run expert`);
    }
    if (item.status !== "approved" || item.approvedBy === null) {
      throw new Error(`runExpertEval: case ${item.caseId} is not approved (F35 ignores unapproved)`);
    }
  }

  const caseOrder = ordered.map((c) => c.caseId);
  const base = {
    expertKey: input.expertKey,
    expertVersion: input.expertVersion,
    chainConfig: input.chainConfig,
    corpusGeneration: input.corpusGeneration,
    caseOrder,
    asker: input.askCase?.kind ?? ("smoke_test" as const),
    indexGenerations: [] as number[],
  };

  let askCase = input.askCase;
  let evalAudit = input.gatewayWire?.evalAudit;
  if (askCase === undefined && input.gatewayWire !== undefined) {
    // Dynamic import: `ask-case-gateway.ts` types reference `EvalCaseAsker` from this module.
    const { createEvalGatewayAsker } = await import("./ask-case-gateway");
    evalAudit =
      evalAudit ??
      createEvalAuditSink({
        organisationId: input.gatewayWire.context.organisationId,
        evalRunId: input.gatewayWire.runId,
      });
    askCase = createEvalGatewayAsker({ ...input.gatewayWire, evalAudit });
  }
  const audited = () => (evalAudit === undefined ? {} : { auditAttempts: [...evalAudit.attempts()] });

  if (!askCase) {
    return { ...base, status: "completed", results: [] };
  }

  const readCorpusState = askCase.readCorpusState;
  let startState: string | undefined;
  const checkCorpus = async (): Promise<EvalCorpusCheck | undefined> => {
    if (readCorpusState === undefined) return undefined;
    try {
      const state = await readCorpusState({ expertKey: input.expertKey, expertVersion: input.expertVersion });
      startState ??= state;
      return state === startState ? "unchanged" : "changed";
    } catch {
      return "unreadable";
    }
  };
  const mustDiscard = (check: EvalCorpusCheck | undefined) => check === "changed" || check === "unreadable";

  const results: EvalCaseScore[] = [];
  for (const evalCase of ordered) {
    const corpusCheck = await checkCorpus();
    if (mustDiscard(corpusCheck)) {
      return { ...base, status: "discarded", corpusCheck, results: [], ...audited() };
    }

    const clearance = clearanceForEvalCase({
      dataClass: evalCase.dataClass,
      tenantPolicy: input.tenantPolicy,
      platform: input.platformClearance,
    });
    const observation = await askCase({
      evalCase,
      clearance,
      corpusGeneration: input.corpusGeneration,
      expertVersion: input.expertVersion,
    });

    if (
      observation.observedCorpusGeneration !== undefined &&
      observation.observedCorpusGeneration !== input.corpusGeneration
    ) {
      return { ...base, status: "discarded", results: [], ...audited() };
    }

    const searched = [...new Set(observation.indexGenerations)].sort((a, b) => a - b);
    if (base.indexGenerations.length === 0) {
      base.indexGenerations = searched;
    } else if (searched.length > 0 && searched.join() !== base.indexGenerations.join()) {
      return { ...base, status: "discarded", results: [], ...audited() };
    }

    assertProvidersWithinClearance(evalCase.dataClass, clearance, observation.providerKeysUsed, () => ({
      ...base,
      status: "failed",
      results: [],
      ...audited(),
    }));

    results.push(scoreEvalCase(evalCase, observation));
  }

  // The last search can meet a change too, so the documents are read once more.
  const corpusCheck = await checkCorpus();
  if (mustDiscard(corpusCheck)) {
    return { ...base, status: "discarded", corpusCheck, results: [], ...audited() };
  }
  return { ...base, ...(corpusCheck && { corpusCheck }), status: "completed", results, ...audited() };
}

/**
 * Clearance for one eval case: tenant policy may only narrow the platform matrix.
 * An eval run never widens clearance to make a `client_confidential` case call DeepSeek/OpenRouter (§16).
 * A `platform` override is itself narrowed against `PLATFORM_DEFAULT_CLEARANCE`, so a caller can
 * test a stricter matrix but never a wider one (supervisor round 1 on #241).
 */
export function clearanceForEvalCase(args: {
  dataClass: DataClass;
  tenantPolicy?: Partial<ClearanceMatrix>;
  platform?: ClearanceMatrix;
}): ClearanceMatrix {
  void args.dataClass;
  const platform =
    args.platform === undefined ? PLATFORM_DEFAULT_CLEARANCE : narrowClearance(args.platform, PLATFORM_DEFAULT_CLEARANCE);
  return narrowClearance(args.tenantPolicy, platform);
}

function assertProvidersWithinClearance(
  dataClass: DataClass,
  clearance: ClearanceMatrix,
  used: readonly ProviderKey[],
  failedRun: () => EvalRunRow,
): void {
  const allowed = new Set(clearance[dataClass]);
  for (const key of used) {
    if (!allowed.has(key)) {
      throw new EvalClearanceError(
        `runExpertEval: provider '${key}' is not cleared for data class '${dataClass}' (never widen clearance)`,
        failedRun(),
      );
    }
  }
}
