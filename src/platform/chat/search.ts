import type { EvidencePackEntry } from "@/platform/agents/compose";
import { createExactLookupClient, type ExactLookupDeps } from "@/platform/retrieval/exact-lookup";
import { planCorpusQuery, type QueryPlanResult } from "@/platform/retrieval/query-plan";
import { createSearchCorpusClient, type RetrievedChunk } from "@/platform/retrieval/search-corpus";

import type { CorpusSearch, RetrievalDiagnostics, RetrievalOutcome } from "./deps";

/**
 * T-117 PR-2: chat's `CorpusSearch` over the merged query planner (exact lookup, then
 * `search_corpus_v1`). It decides nothing about access: both RPCs run as the signed-in user under RLS,
 * and the tenant comes from `TenantContext` inside `withTenantRpc`. What it adds:
 *
 * - **The D-13 narrowing is always stated.** The RPC reads an empty service list as "the whole tenant
 *   corpus", so a call without a service or without collections is refused here, before any request.
 * - **A failure never looks like an empty corpus** (plan §8.2, ADR-0009 rule 2): every refusal becomes
 *   a diagnostic for which `run-chat.ts` answers `unavailable`.
 * - **Lexical only** (D-10): no query vector is sent.
 */

/**
 * D-6 (#297 ruling, 2026-12-22): no source authority is stored yet, so no chunk may claim one. The
 * composer sees this label; it must never present a vendor manual or a note as company policy.
 */
export const CORPUS_AUTHORITY = "unclassified";

export type ChatCorpusSearchConfig = Pick<ExactLookupDeps, "postgrestBaseUrl" | "publishableKey" | "fetchImpl">;

type SearchInput = Parameters<CorpusSearch["search"]>[0];

function nothing(diagnostics: Exclude<RetrievalDiagnostics, "ok">): RetrievalOutcome {
  return { packs: [], corpusGenerations: [], mode: "lexical_only", diagnostics };
}

/** Built per request, inside `runDeps`, so the token is this caller's and nobody else's. */
export function createChatCorpusSearch(
  credentials: { accessToken: string | null },
  config: ChatCorpusSearchConfig,
): CorpusSearch {
  const clients = { exact: createExactLookupClient(config), hybrid: createSearchCorpusClient(config) };

  return {
    async search(input) {
      const { context, question, serviceKey, projectId, collectionIds } = input;
      if (serviceKey.trim().length === 0 || collectionIds.length === 0) return nothing("not_wired");
      if (credentials.accessToken === null) return nothing("backend_failure");
      if (projectId !== null && !context.permittedProjectIds.includes(projectId)) return nothing("backend_failure");

      const plan = await planCorpusQuery(
        {
          context,
          accessToken: credentials.accessToken,
          originalQuery: question,
          serviceKeys: [serviceKey],
          collectionIds,
          // No project stated means none is sent, and RLS alone decides which projects are searched.
          // A follow-up arrives here with its conversation's stored project (#680, `prepareChat`).
          ...(projectId === null ? {} : { projectId }),
        },
        clients,
      );
      return outcomeOf(plan, input);
    },
  };
}

function outcomeOf(plan: QueryPlanResult, input: SearchInput): RetrievalOutcome {
  // A hard refusal (tenancy, scope claim, no usable token): the planner stopped, and so do we.
  if (!plan.ok) return nothing("backend_failure");
  if (plan.lane === "exact") return evidenceOf(plan.evidence, "lexical_only", input);

  const { hybrid } = plan;
  if (hybrid.ok) return evidenceOf(hybrid.evidence, hybrid.retrievalMode, input);
  if (hybrid.status === "index_unavailable" || hybrid.status === "backend_failure") {
    return nothing(hybrid.refusal?.reason === "unwired" ? "not_wired" : hybrid.status);
  }
  // The exact lane matches text the word search does not. If it failed, "nothing was found" is not
  // known to be true. Skipping it for length is the planner's choice, not a failure.
  if (plan.exactSkipped && plan.exactSkipReason !== "identifier_too_long") return nothing("backend_failure");
  return nothing(hybrid.status);
}

function evidenceOf(
  chunks: readonly RetrievedChunk[],
  mode: RetrievalOutcome["mode"],
  input: SearchInput,
): RetrievalOutcome {
  // The database already filtered. A row outside the asked scope means it did not, so no row of that
  // answer is trusted.
  if (!chunks.every((chunk) => inScope(chunk, input))) return nothing("backend_failure");
  const generations = chunks.flatMap((chunk) => (chunk.indexGeneration === null ? [] : [chunk.indexGeneration]));
  return { packs: chunks.map(packOf), corpusGenerations: [...new Set(generations)], mode, diagnostics: "ok" };
}

function inScope(chunk: RetrievedChunk, input: SearchInput): boolean {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  return (
    same(chunk.organisationId, input.context.organisationId) &&
    chunk.serviceKey === input.serviceKey &&
    input.collectionIds.some((id) => same(id, chunk.collectionId)) &&
    // A tenant-wide chunk stays in a project's search (§8.1 step 3); another project's does not.
    (input.projectId === null || chunk.projectId === null || same(chunk.projectId, input.projectId))
  );
}

function packOf(chunk: RetrievedChunk): EvidencePackEntry {
  return {
    chunkId: chunk.chunkId,
    sourceVersionId: chunk.sourceVersionId,
    text: chunk.bodyText,
    dataClass: chunk.dataClass,
    authority: CORPUS_AUTHORITY,
  };
}
