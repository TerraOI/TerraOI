import type { TenantContext } from "@/contracts/tenant-context";

import {
  MAX_IDENTIFIER_CHARS,
  type ExactHit,
  type ExactLookupCall,
  type ExactLookupClient,
  type ExactLookupResult,
} from "./exact-lookup";
import type {
  RetrievedChunk,
  SearchCorpusCall,
  SearchCorpusClient,
  SearchCorpusResult,
} from "./search-corpus";

/**
 * T-216 PR-2: query planning — exact identifier lookup before hybrid search (plan §8.1 steps 4–5).
 * Callers pass `searchedQuery` from F30 `condenseQuery` (PR-3); history stays with F17 / Lane 1.
 *
 * Both the original question and the searched query are recorded on every result so audit / eval
 * can see what ran. Exact hits short-circuit hybrid; a miss or a soft exact failure falls through.
 * A query with a `hybrid.effectiveOn` date goes to hybrid only: the exact lane has no date bound.
 */

export type RetrievalLane = "exact" | "hybrid";

export interface QueryPlanInput {
  context: TenantContext;
  accessToken: string;
  /** Employee question as asked (always recorded). */
  originalQuery: string;
  /**
   * Query actually searched. Until F30 lands this equals `originalQuery`; condensation may rewrite
   * it later without changing the original.
   */
  searchedQuery?: string;
  serviceKeys?: readonly string[];
  collectionIds?: readonly string[];
  projectId?: string;
  limit?: number;
  /**
   * Forwarded to hybrid, which runs when exact does not answer. Its scope keys (`serviceKeys`,
   * `collectionIds`, `projectId`, `limit`) also bound the exact lane wherever the top-level key does
   * not. A set `effectiveOn` skips the exact lane.
   */
  hybrid?: Omit<SearchCorpusCall, "context" | "accessToken" | "queryText">;
}

export type QueryPlanResult =
  | {
      ok: true;
      lane: "exact";
      originalQuery: string;
      searchedQuery: string;
      hits: ExactHit[];
      evidence: RetrievedChunk[];
      exactSkipped: false;
    }
  | {
      ok: true;
      lane: "hybrid";
      originalQuery: string;
      searchedQuery: string;
      hits: [];
      hybrid: SearchCorpusResult;
      exactSkipped: boolean;
      exactSkipReason?: string;
    }
  | {
      ok: false;
      originalQuery: string;
      searchedQuery: string;
      exact: ExactLookupResult;
      exactSkipped: false;
    };

export interface QueryPlanDeps {
  exact: ExactLookupClient;
  hybrid: SearchCorpusClient;
}

function exactHitsToEvidence(hits: ExactHit[]): RetrievedChunk[] {
  return hits.map((hit) => ({
    organisationId: hit.organisationId,
    collectionId: hit.collectionId,
    projectId: hit.projectId,
    sourceId: hit.sourceId,
    sourceVersionId: hit.sourceVersionId,
    chunkId: hit.chunkId,
    chunkIndex: hit.chunkIndex,
    bodyText: hit.bodyText,
    locator: hit.locator,
    dataClass: hit.dataClass,
    contentHash: hit.contentHash,
    publishedAt: hit.publishedAt,
    serviceKey: hit.serviceKey,
    indexGeneration: null,
    lane: null,
    rank: hit.rank,
    lexicalRank: null,
    vectorRank: null,
    exactMatch: true,
    rrfScore: null,
  }));
}

/**
 * Soft exact failures (transport / unwired / retryable) fall through to hybrid so a down exact
 * path is not a dead end. Hard tenancy refusals stop the plan — empty hybrid would hide the deny.
 */
function shouldFallThrough(
  exact: ExactLookupResult,
): exact is Extract<ExactLookupResult, { ok: false }> {
  if (exact.ok) return false;
  switch (exact.refusal.reason) {
    case "unwired":
    case "retryable":
    case "transport":
    case "response_shape":
    case "database":
      return true;
    case "tenancy":
    case "scope_claim":
    case "unauthenticated":
    case "identifier_blank":
    case "identifier_too_long":
    case "limit_out_of_range":
    case "argument_shape":
    case "argument":
      return false;
    default: {
      const _exhaustive: never = exact.refusal.reason;
      void _exhaustive;
      return false;
    }
  }
}

type QueryScope = Pick<ExactLookupCall, "serviceKeys" | "collectionIds" | "projectId" | "limit">;

/**
 * The one scope both lanes search under. An exact hit ends the plan before hybrid runs, so a
 * narrowing the exact lane did not apply would be dropped without a trace.
 *
 * The top-level scope always wins: a `hybrid` carrying an explicit `collectionIds: undefined` must
 * not erase the caller's narrowing and widen the search. A scope key given only on `hybrid` still
 * applies, so an absent top-level key erases nothing either. An empty `serviceKeys` means the
 * tenant-wide corpus (§8.2), so it is no narrowing and yields to one on `hybrid`. An empty
 * `collectionIds` matches nothing, so it is a narrowing and stands.
 */
function resolveScope(input: QueryPlanInput): QueryScope {
  return {
    serviceKeys: input.serviceKeys?.length ? input.serviceKeys : (input.hybrid?.serviceKeys ?? input.serviceKeys),
    collectionIds: input.collectionIds ?? input.hybrid?.collectionIds,
    projectId: input.projectId ?? input.hybrid?.projectId,
    limit: input.limit ?? input.hybrid?.limit,
  };
}

export async function planCorpusQuery(
  input: QueryPlanInput,
  deps: QueryPlanDeps,
): Promise<QueryPlanResult> {
  const originalQuery = input.originalQuery;
  const searchedQuery = input.searchedQuery ?? originalQuery;
  const scope = resolveScope(input);

  // The exact lookup takes no date, so a hit could return versions published after an "as of" day and
  // would end the plan before hybrid applied it (#638).
  if (input.hybrid?.effectiveOn !== undefined) {
    return runHybrid(input, deps, scope, originalQuery, searchedQuery, "effective_on");
  }

  // An ordinary question longer than an identifier can be is not an identifier: skip the exact lane
  // (no RPC call) and search hybrid, instead of failing a question hybrid would accept (2000 chars).
  if (searchedQuery.length > MAX_IDENTIFIER_CHARS) {
    return runHybrid(
      input,
      deps,
      scope,
      originalQuery,
      searchedQuery,
      "identifier_too_long",
    );
  }

  const exact = await deps.exact.lookup({
    context: input.context,
    accessToken: input.accessToken,
    identifier: searchedQuery,
    ...scope,
  });

  if (exact.ok && exact.hits.length > 0) {
    return {
      ok: true,
      lane: "exact",
      originalQuery,
      searchedQuery,
      hits: exact.hits,
      evidence: exactHitsToEvidence(exact.hits),
      exactSkipped: false,
    };
  }

  if (!exact.ok && !shouldFallThrough(exact)) {
    return {
      ok: false,
      originalQuery,
      searchedQuery,
      exact,
      exactSkipped: false,
    };
  }

  return runHybrid(
    input,
    deps,
    scope,
    originalQuery,
    searchedQuery,
    exact.ok ? undefined : exact.refusal.reason,
  );
}

async function runHybrid(
  input: QueryPlanInput,
  deps: QueryPlanDeps,
  scope: QueryScope,
  originalQuery: string,
  searchedQuery: string,
  exactSkipReason: string | undefined,
): Promise<QueryPlanResult> {
  const exactSkipped = exactSkipReason !== undefined;
  // `hybrid` is spread first and the resolved scope last, so a raw scope key on `hybrid` never stands.
  const hybrid = await deps.hybrid.search({
    ...input.hybrid,
    context: input.context,
    accessToken: input.accessToken,
    queryText: searchedQuery,
    ...scope,
  });

  return {
    ok: true,
    lane: "hybrid",
    originalQuery,
    searchedQuery,
    hits: [],
    hybrid,
    exactSkipped,
    ...(exactSkipReason === undefined ? {} : { exactSkipReason }),
  };
}
