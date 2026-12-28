import type { TenantContext } from "@/contracts/tenant-context";

import {
  DEFAULT_EXACT_LIMIT,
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
 * A full page of exact hits falls through too (#639): a real identifier matches a few chunks, a common
 * word fills the page. A file-name match still answers alone, and the exact hits are kept for when
 * hybrid finds nothing or fails.
 * When the question was rewritten, a document named by the question as asked is looked up first (§8.1
 * step 4): a rewrite puts words around the name, and only the whole text can match a file name.
 * A query with a `hybrid.effectiveOn` date or an authority filter goes to hybrid only: the exact lane has
 * neither.
 */

export type RetrievalLane = "exact" | "hybrid";

/** Why hybrid ran although the exact lookup had hits (#639). */
export type HybridReason = "exact_page_full";

export interface QueryPlanInput {
  context: TenantContext;
  accessToken: string;
  /** Employee question as asked (always recorded). */
  originalQuery: string;
  /**
   * Query actually searched: F30's rewrite of a follow-up (T-216). Without one, `originalQuery`.
   */
  searchedQuery?: string;
  serviceKeys?: readonly string[];
  collectionIds?: readonly string[];
  projectId?: string;
  limit?: number;
  /**
   * Forwarded to hybrid, which runs when exact does not answer. Its scope keys (`serviceKeys`,
   * `collectionIds`, `projectId`, `limit`) also bound the exact lane wherever the top-level key does
   * not. A set `effectiveOn` or a non-empty `authorityFilters` skips the exact lane.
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
      /** Set when the page was full, so hybrid ran first and gave no evidence. */
      hybridReason?: HybridReason;
      /** What hybrid answered in that case: it found nothing, or it failed. */
      hybrid?: SearchCorpusResult;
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
      hybridReason?: HybridReason;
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
    authority: hit.authority,
    savedAnswer: hit.savedAnswer,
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

/** Fewer hits than the limit, or a file-name match, answer without hybrid (#639). */
function exactAnswersAlone(hits: readonly ExactHit[], limit: number): boolean {
  return hits.length < limit || hits.some((hit) => hit.matchKind === "filename");
}

/**
 * Whether the exact hits may stand in for this hybrid result: hybrid found nothing, or it failed.
 *
 * A refusal of the caller or of the call itself is not a failure to work around, so it stays the
 * answer. `database` is on that side because a rejected request (HTTP 4xx) arrives as `database`
 * and an expired session is one of those (`tenant-rpc.ts`): the two cannot be told apart here.
 */
function exactMayStandIn(hybrid: SearchCorpusResult): boolean {
  if (hybrid.ok) return hybrid.evidence.length === 0;
  // No refusal: the search ran and found nothing.
  if (!("refusal" in hybrid)) return true;
  switch (hybrid.refusal.reason) {
    case "unwired":
    case "retryable":
    case "transport":
    case "response_shape":
    case "index":
    case "index_not_active":
    case "dimension_mismatch":
      return true;
    case "tenancy":
    case "scope_claim":
    case "unauthenticated":
    case "database":
    case "query_blank":
    case "query_too_long":
    case "limit_out_of_range":
    case "authority_filter_unknown":
    case "index_identity_missing":
    case "argument_shape":
    case "argument":
      return false;
    default: {
      const _exhaustive: never = hybrid.refusal.reason;
      void _exhaustive;
      return false;
    }
  }
}

type QueryScope = Pick<ExactLookupCall, "serviceKeys" | "collectionIds" | "projectId" | "limit">;

/**
 * The one scope both lanes search under. An exact hit can end the plan before hybrid runs, so a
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
  // Nor does it take an authority filter (#708): a hit could be any kind of source.
  if ((input.hybrid?.authorityFilters?.length ?? 0) > 0) {
    return runHybrid(input, deps, scope, originalQuery, searchedQuery, "authority_filter");
  }

  if (searchedQuery !== originalQuery && originalQuery.length <= MAX_IDENTIFIER_CHARS) {
    const named = await deps.exact.lookup({
      context: input.context,
      accessToken: input.accessToken,
      identifier: originalQuery,
      ...scope,
    });
    // Anything but a file name, a refusal included, is left to the lookup of the rewritten question.
    if (named.ok && named.hits.some((hit) => hit.matchKind === "filename")) {
      return {
        ok: true,
        lane: "exact",
        originalQuery,
        searchedQuery: originalQuery,
        hits: named.hits,
        evidence: exactHitsToEvidence(named.hits),
        exactSkipped: false,
      };
    }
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
    const answer = {
      ok: true,
      lane: "exact",
      originalQuery,
      searchedQuery,
      hits: exact.hits,
      evidence: exactHitsToEvidence(exact.hits),
      exactSkipped: false,
    } as const;
    if (exactAnswersAlone(exact.hits, scope.limit ?? DEFAULT_EXACT_LIMIT)) return answer;

    const hybridReason: HybridReason = "exact_page_full";
    const plan = await runHybrid(input, deps, scope, originalQuery, searchedQuery, undefined);
    return exactMayStandIn(plan.hybrid)
      ? { ...answer, hybridReason, hybrid: plan.hybrid }
      : { ...plan, hybridReason };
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
): Promise<Extract<QueryPlanResult, { lane: "hybrid" }>> {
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
