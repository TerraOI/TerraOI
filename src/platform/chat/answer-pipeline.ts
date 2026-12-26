import { Answer, type Answer as AnswerValue, type RefusalKey } from "@/contracts/answer";
import type { ProgressEvent } from "@/contracts/chat";
import type { DataClass } from "@/contracts/data-class";
import type { TenantContext } from "@/contracts/tenant-context";
import { composeAnswer, type ComposeAudit, type EvidencePackEntry } from "@/platform/agents/compose";
import { withDefaultSemanticVerifier } from "@/platform/agents/compose-deps";
import type { RunAuditStore } from "@/platform/audit/run-audit";
import { toRunAttemptAudits, type GatewayRunAuditMeta } from "@/platform/gateway/call";

import type { CorpusSearch, GatewayBundle, RetrievalDiagnostics, RetrievalOutcome } from "./deps";
import type { composePolicy, ExpertAccess } from "./experts";

/**
 * Search, compose and verify for one question: the part of a turn that chat and an eval run share
 * (#548), so an eval score is about the code an employee's answer comes from.
 *
 * It decides no access and stores no answer. The caller has already resolved the expert for this
 * `TenantContext` (`resolveExpertAccess`), and whatever happens to the answer afterwards is the
 * caller's: chat re-checks, commits and stores before it delivers (`run-chat.ts`). The only writes
 * made here are the gateway's reservations and the attempts appended to `runAudit`.
 */

type AllowedExpert = Extract<ExpertAccess, { ok: true }>;

export interface AnswerPipelineInput
  extends Pick<AllowedExpert, "expert" | "instruction" | "serviceKey" | "projectId"> {
  context: TenantContext;
  /** Names the run in attempt ids and reservations, so it must be unique to this question. */
  runId: string;
  /** Without one the gateway emits no progress. */
  conversationId?: string;
  question: string;
  questionDataClass: DataClass;
  policy: ReturnType<typeof composePolicy>;
}

export interface AnswerPipelineDeps {
  search: CorpusSearch;
  /** The bundle's own `runAudit` is not read: attempts go to the `runAudit` below, and only there. */
  gateway: Omit<GatewayBundle, "runAudit"> | null;
  runAudit: RunAuditStore | null;
  now: () => Date;
  /** Called once, after the search and before any model call. `null` when the search threw. */
  onRetrieved?: (retrieval: RetrievalOutcome | null) => void;
  onProgress?: (event: ProgressEvent) => void;
}

/** Why a run stopped before any model call. A search that failed is named first: it alone stops the run. */
export type NotComposedReason = "search_failed" | "gateway_unavailable";

export interface AnswerPipelineResult {
  /** Verified, and not yet authorized for delivery. */
  answer: AnswerValue;
  audit: ComposeAudit | null;
  notComposed: NotComposedReason | undefined;
  /** Set when the ledger may lack a row for this run: then nothing may be committed or stored. */
  ledgerFault: "compose_failed" | "persist_failed" | null;
  corpusGenerations: number[];
}

/**
 * An answer frame whose text is one of the expert's own templates. It carries no claims, so it says
 * nothing factual about the corpus, which is what makes it deliverable even on the paths where the
 * durable write failed (`stream.ts`'s gate).
 */
export function templateAnswer(
  expertKey: string,
  expertVersion: string,
  runId: string,
  status: "refused" | "unavailable",
  refusalKey: RefusalKey,
  summary: string,
  dataClass: DataClass,
  corpusGenerations: number[],
  asOf: string,
): AnswerValue {
  return Answer.parse({
    status,
    // ADR-0009 / #151: persisted with the answer row via completeRun's answer_json (Round-3 B8).
    refusalKey,
    runId,
    expertVersions: [`${expertKey}@${expertVersion}`],
    corpusGenerations,
    asOf,
    summary,
    dataClass,
    claims: [],
    // An empty list would mean "we checked and there is nothing unknown" (contracts/answer.ts:130),
    // which is a claim about coverage this path cannot make.
    unknowns:
      status === "refused"
        ? ["Nothing in the corpus this caller may read answers this question."]
        : ["The assistant could not produce an answer for this question right now."],
    conflicts: [],
    truncation: [],
  });
}

/** The search did not run to an end, so it says nothing about the corpus (ADR-0009 rule 2). */
const SEARCH_FAILED: readonly RetrievalDiagnostics[] = ["backend_failure", "index_unavailable", "not_wired"];

export async function runAnswerPipeline(input: AnswerPipelineInput, deps: AnswerPipelineDeps): Promise<AnswerPipelineResult> {
  const { context, runId, conversationId, question, questionDataClass, expert, policy, instruction, serviceKey, projectId } = input;
  const { runAudit, now } = deps;

  // Retrieval through T-114's seam, narrowed to the expert's service and collections (D-13). A
  // search that did not run ends `unavailable`, never as a corpus that cannot answer (ADR-0009).
  let retrieval: RetrievalOutcome | null;
  try {
    retrieval = await deps.search.search({
      context,
      question,
      serviceKey,
      projectId,
      collectionIds: expert.collectionBindings,
    });
  } catch {
    // A search that failed says nothing about the corpus, so it must not end as `no_evidence` (#605).
    // The error is not logged or emitted.
    retrieval = null;
  }
  const searchFailed = retrieval === null || SEARCH_FAILED.includes(retrieval.diagnostics);
  const packs: readonly EvidencePackEntry[] = retrieval?.packs ?? [];
  const corpusGenerations = retrieval?.corpusGenerations ?? [];
  deps.onRetrieved?.(retrieval);

  let answer: AnswerValue;
  let audit: ComposeAudit | null = null;
  let notComposed: NotComposedReason | undefined;
  let ledgerFault: AnswerPipelineResult["ledgerFault"] = null;
  const runAuditMeta: GatewayRunAuditMeta = {
    expertKey: expert.key,
    expertVersions: [`${expert.key}@${expert.version}`],
    corpusGenerations,
    policyRevision: context.policyRevision,
    policyRevisionDelivered: context.policyRevision,
  };

  if (!searchFailed && packs.length === 0 && runAudit !== null) {
    // No evidence: no model is dialled at all. `composeAnswer` makes exactly this choice
    // (compose.ts:247-258) and uses the expert's own `no_evidence` template; the text is therefore
    // the expert's in both cases, and this branch exists so an unwired gateway is never needed to
    // say "nothing here answers this".
    answer = templateAnswer(
      expert.key,
      expert.version,
      runId,
      "refused",
      "no_evidence",
      policy.refusalTemplates.no_evidence,
      questionDataClass,
      corpusGenerations,
      now().toISOString(),
    );
  } else if (searchFailed || deps.gateway === null) {
    // The search failed, or no gateway is bound: evidence exists, or no audit store is bound either and
    // the database would refuse a `refused` answer with no commit (#628). Calling a provider from here is
    // forbidden outright (AGENTS.md §4.3), so the honest answer is that the assistant is unavailable
    // — with whatever retrieval facts there are kept in the run row.
    notComposed = searchFailed ? "search_failed" : "gateway_unavailable";
    answer = templateAnswer(
      expert.key,
      expert.version,
      runId,
      "unavailable",
      "unavailable",
      policy.refusalTemplates.unavailable,
      questionDataClass,
      corpusGenerations,
      now().toISOString(),
    );
  } else {
    try {
      const { stageDeadlineMs, maxOutputTokens } = policy.limits;
      const composed = await composeAnswer(
        {
          context,
          runId,
          conversationId,
          question,
          questionDataClass,
          evidence: packs,
          expert: policy,
          corpusGenerations,
          instruction,
          tenantPolicy: deps.gateway.tenantPolicy,
          asOf: now().toISOString(),
          runAuditMeta,
        },
        // A bound gateway always comes with pass 2 (#458 ruling): without it, an answer that obeys an
        // instruction planted in a document could be delivered.
        withDefaultSemanticVerifier(
          {
            config: deps.gateway.config,
            adapters: deps.gateway.adapters,
            health: deps.gateway.health,
            meter: deps.gateway.meter,
            providerSwitches: deps.gateway.providerSwitches,
            // Every call of the run appends its attempts here; a commit is the caller's.
            runAudit: runAudit ?? undefined,
            onProgress: deps.onProgress,
          },
          {
            context,
            runId,
            conversationId,
            verifyChain: policy.modelChains.verify,
            minVerifierTier: policy.minVerifierTier,
            maxOutputUnits: maxOutputTokens,
            callTimeoutMs: stageDeadlineMs,
            // Half the stage while another verifier can still be tried, as compose does (#635).
            failoverTimeoutMs: Math.max(1, Math.floor(stageDeadlineMs / 2)),
            stageDeadlineMs,
            runAuditMeta,
          },
        ),
      );
      answer = composed.answer;
      audit = composed.audit;
    } catch {
      // A throw out of the pipeline is a fault in our own code or in the meter, never a licence to
      // deliver whatever was in flight: the composed candidate stays undelivered (F22). Its attempts
      // are lost with it, and one may have spent a reservation, so the run ends as a failed audit
      // rather than being committed over a ledger that may lack a row (#810 B2).
      ledgerFault = "compose_failed";
      answer = templateAnswer(
        expert.key,
        expert.version,
        runId,
        "unavailable",
        "unavailable",
        policy.refusalTemplates.unavailable,
        questionDataClass,
        corpusGenerations,
        now().toISOString(),
      );
    }
  }

  // Failed and ambiguous attempts go in the ledger too, so every spent reservation has a row
  // (#297 D-9). The gateway appends only for a call that answered; the store is idempotent on
  // `attemptId`, so the rows it already wrote are not written twice.
  if (runAudit !== null && audit !== null && audit.matrixRevision !== null) {
    try {
      const attempts = [...audit.composeAttempts, ...audit.verifyAttempts];
      for (const row of toRunAttemptAudits(attempts, audit.matrixRevision, now().toISOString())) {
        await runAudit.appendAttempt(context.organisationId, runId, row);
      }
    } catch {
      ledgerFault = "persist_failed";
    }
  }

  return { answer, audit, notComposed, ledgerFault, corpusGenerations };
}
