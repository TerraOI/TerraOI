import type { Answer } from "@/contracts/answer";
import { maxDataClass, type DataClass } from "@/contracts/data-class";
import type { ExpertKey } from "@/contracts/keys";
import { narrowClearance } from "@/contracts/provider-route";
import type { TenantContext } from "@/contracts/tenant-context";

import type { LoadExpertRelease } from "@/platform/agents/expert-release-db";
import { runAnswerPipeline, type AnswerPipelineDeps } from "@/platform/chat/answer-pipeline";
import { QUESTION_DATA_CLASS } from "@/platform/chat/deps";
import { createChatExpertCatalog, type ChatExpertCatalogConfig } from "@/platform/chat/expert-catalog";
import { composePolicy, resolveExpertAccess, type ExpertAccess } from "@/platform/chat/experts";
import { createChatCorpusSearch } from "@/platform/chat/search";

import { providerKeysFromAttempts } from "./ask-case-gateway";
import type { EvalAuditSink } from "./eval-audit";
import { EVAL_CORPUS_STATE_UNREADABLE, readEvalCorpusState } from "./eval-corpus-state";
import type { LoadEvalRelease } from "./eval-release";
import type { EvalCaseAsker } from "./run";
import type { EvalCaseObservation, EvalPassage } from "./score";

export interface EvalPipelineAskerConfig {
  /** The signed-in eval user's context. */
  context: TenantContext;
  /** That user's own token. Grants and search are read with it, so RLS decides what a case may see. */
  accessToken: string;
  dataApi: ChatExpertCatalogConfig;
  /** The CONFIG_DB release reader chat uses. It serves published releases only. */
  loadRelease: LoadExpertRelease | null;
  /** Reads the run's release when chat does not serve that version to this user yet (#548). */
  loadEvalRelease: LoadEvalRelease | null;
  /** A bundle's own `runAudit` is never read: attempts go to `evalAudit` (#832). */
  gateway: NonNullable<AnswerPipelineDeps["gateway"]>;
  /** The eval run's id (a UUID): reservations and audit attempts are recorded under it. */
  runId: string;
  evalAudit: EvalAuditSink;
}

/**
 * T-312 (#548): asks one case through chat's own search, compose and verify code
 * (`runAnswerPipeline`), as the signed-in eval user. It writes no conversation, message or chat run.
 *
 * The question is asked with no project picked. A case's `projectScope` is the project its expected
 * source belongs to, so narrowing to it would give the search part of the answer.
 */
export function createEvalPipelineAsker(config: EvalPipelineAskerConfig): EvalCaseAsker {
  const { context, accessToken, dataApi, gateway, runId, evalAudit } = config;
  const chatCatalog = createChatExpertCatalog({ accessToken }, dataApi);
  const search = createChatCorpusSearch({ accessToken }, dataApi);

  const openRelease = async (release: { expertKey: ExpertKey; expertVersion: string }): Promise<ExpertAccess> => {
    const access = await resolveExpertAccess({
      context,
      expertKey: release.expertKey,
      projectId: null,
      // Another version's answer must not be scored as this run's.
      catalog: {
        grants: async (ctx) => (await chatCatalog.grants(ctx)).filter((g) => g.expertVersion === release.expertVersion),
      },
      loadRelease: config.loadRelease,
    });
    if (access.ok) return access;
    return (await config.loadEvalRelease?.(context, accessToken, release)) ?? access;
  };

  // The release is opened anew each time, so a change of its collections is noticed too (#548).
  const readCorpusState: EvalCaseAsker["readCorpusState"] = async (release) => {
    const access = await openRelease(release);
    if (!access.ok) throw new Error(EVAL_CORPUS_STATE_UNREADABLE);
    const scope = { serviceKey: access.serviceKey, collectionIds: access.expert.collectionBindings };
    return readEvalCorpusState(context, accessToken, scope, dataApi);
  };

  const ask: EvalCaseAsker = async ({ evalCase, clearance, expertVersion }) => {
    let access: ExpertAccess;
    try {
      access = await openRelease({ expertKey: evalCase.expertKey, expertVersion });
    } catch {
      return NOTHING_MEASURED;
    }
    if (!access.ok) return NOTHING_MEASURED;

    const openCase = (classes: readonly DataClass[]) =>
      evalAudit.beginCase(evalCase.caseId, maxDataClass([evalCase.dataClass, QUESTION_DATA_CLASS, ...classes]));
    openCase([]);

    let retrieved: EvalPassage[] = [];
    const { answer, audit, ledgerFault, corpusGenerations: indexGenerations } = await runAnswerPipeline(
      {
        context,
        // Attempt ids start with this id. One per ask keeps two cases of a run apart.
        runId: crypto.randomUUID(),
        question: evalCase.question,
        questionDataClass: maxDataClass([evalCase.dataClass, QUESTION_DATA_CLASS]),
        expert: access.expert,
        policy: composePolicy(access.expert),
        instruction: access.instruction,
        serviceKey: access.serviceKey,
        projectId: access.projectId,
      },
      {
        search,
        gateway: {
          ...gateway,
          tenantPolicy: narrowClearance(clearance, gateway.tenantPolicy),
          meter: {
            reserve: (input) => gateway.meter.reserve({ ...input, runId }),
            reconcile: (input) => gateway.meter.reconcile(input),
          },
        },
        runAudit: {
          ...evalAudit,
          appendAttempt: (organisationId, _askId, attempt) => evalAudit.appendAttempt(organisationId, runId, attempt),
        },
        now: () => new Date(),
        onRetrieved: (retrieval) => {
          const packs = retrieval?.packs ?? [];
          retrieved = packs.map(passageOf);
          // ADR-0024 rule 5: an attempt carries the highest class among its inputs.
          openCase(packs.map((pack) => pack.dataClass));
        },
      },
    );

    const composeAttempts = audit?.composeAttempts ?? [];
    const providerKeysUsed = providerKeysFromAttempts([...composeAttempts, ...(audit?.verifyAttempts ?? [])]);
    // An outage measures the infrastructure, not the expert, so it is never scored as an answer. That
    // includes a verifier outage: chat then shows quotes only or refuses, and a case may expect either.
    if (answer.status === "unavailable" || ledgerFault !== null || audit?.semanticVerification === "unavailable") {
      return { kind: "infrastructure_failure", providerKeysUsed, ...(indexGenerations.length > 0 && { indexGenerations }) };
    }

    const composedBy = composeAttempts.findLast((attempt) => attempt.outcome === "answered");
    return {
      kind: "answer",
      status: answer.status,
      refusalKey: answer.refusalKey,
      providerKeysUsed,
      retrieved,
      citations: citationsOf(answer),
      answer,
      indexGenerations,
      ...(composedBy === undefined
        ? {}
        : { answeredChainPosition: composedBy.chainPosition, answeredCapabilityTier: composedBy.capabilityTier }),
    };
  };
  return Object.assign(ask, { kind: "pipeline" as const, readCorpusState });
}

const NOTHING_MEASURED: EvalCaseObservation = { kind: "infrastructure_failure", providerKeysUsed: [] };

function passageOf({ sourceVersionId, chunkId }: EvalPassage): EvalPassage {
  return { sourceVersionId, chunkId };
}

/** Each passage the verified answer cites, once. */
function citationsOf(answer: Answer): EvalPassage[] {
  const byChunk = new Map<string, EvalPassage>();
  for (const ref of answer.claims.flatMap((claim) => claim.evidence)) {
    if (ref.kind === "chunk") byChunk.set(ref.chunkId, passageOf(ref));
  }
  return [...byChunk.values()];
}
