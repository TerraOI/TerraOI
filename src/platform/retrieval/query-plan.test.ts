import { describe, expect, it, vi } from "vitest";

import {
  createTenantContext,
  type TenantContext,
} from "@/contracts/tenant-context";

import {
  DEFAULT_EXACT_LIMIT,
  type ExactHit,
  type ExactLookupClient,
  type ExactLookupResult,
} from "./exact-lookup";
import { planCorpusQuery } from "./query-plan";
import type {
  RefusalReason,
  RetrievedChunk,
  SearchCorpusClient,
  SearchCorpusResult,
} from "./search-corpus";

const ORG = "0f9fd6dd-0f0a-4b02-9b45-2fda5e6d1e01";
const USER = "6f0a1e6a-8f4a-4b57-9e30-1d6b9a0e4a11";
const PROJECT = "3d3f1a5d-4a5d-4e33-9b0e-7c2f1a5d8e02";

function context(overrides: Partial<TenantContext> = {}): TenantContext {
  return createTenantContext({
    organisationId: ORG,
    host: "company1.terraoi.app",
    userId: USER,
    membershipId: "b1d1e0a6-1a5c-4d7e-9c47-2c1e6a5b0f22",
    membershipStatus: "active",
    roles: ["member"],
    permittedServiceKeys: ["uav", "gpr"],
    permittedProjectIds: [PROJECT],
    policyRevision: 4,
    resolvedAt: "2026-11-10T09:00:00.000Z",
    ...overrides,
  });
}

const HIT: ExactHit = {
  organisationId: ORG,
  collectionId: "2c2f1a5d-4a5d-4e33-9b0e-7c2f1a5d8e01",
  projectId: PROJECT,
  sourceId: "4e4f1a5d-4a5d-4e33-9b0e-7c2f1a5d8e03",
  sourceVersionId: "5f5f1a5d-4a5d-4e33-9b0e-7c2f1a5d8e04",
  chunkId: "6a6a1a5d-4a5d-4e33-9b0e-7c2f1a5d8e05",
  chunkIndex: 0,
  bodyText: "Provision 4.2.1: keep the rotor clear of personnel.",
  locator: { page: 12 },
  dataClass: "internal",
  contentHash: "abc",
  publishedAt: "2026-11-01T00:00:00.000Z",
  serviceKey: "uav",
  authority: "company_procedure",
  savedAnswer: false,
  matchKind: "body_phrase",
  rank: 1,
};

function exactClient(
  impl: (identifier: string) => Promise<ExactLookupResult>,
): ExactLookupClient {
  return {
    lookup: async (call) => impl(call.identifier),
  };
}

function hybridClient(
  search: SearchCorpusClient["search"],
): SearchCorpusClient {
  return { search };
}

const HYBRID_OK: SearchCorpusResult = {
  ok: true,
  status: "ok",
  evidence: [],
  dataClass: "public",
  retrievalMode: "hybrid",
  caveats: [],
  diagnostics: {
    schemaVersion: 1,
    resultStatus: "ok",
    retrievalMode: "hybrid",
    coverage: {
      collectionsVisible: 1,
      sourceVersionsVisible: 1,
      chunksVisible: 1,
      chunksWithVectors: 1,
    },
    filters: {
      collectionsNarrowed: false,
      projectApplied: false,
      authorityFiltersApplied: false,
    },
    limits: { limit: 12, returned: 0, truncated: false },
    signals: {
      coverageUnknown: false,
      historicalGap: false,
      indexUnavailable: false,
      maxDataClass: null,
    },
  },
};

describe("planCorpusQuery (T-216 PR-2: exact before hybrid)", () => {
  it("returns exact hits and never calls hybrid", async () => {
    const hybridSearch = vi.fn(async () => HYBRID_OK);
    const result = await planCorpusQuery(
      {
        context: context(),
        accessToken: "synth-token",
        originalQuery: "4.2.1",
      },
      {
        exact: exactClient(async () => ({
          ok: true,
          hits: [HIT],
          dataClass: "internal",
        })),
        hybrid: hybridClient(hybridSearch),
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok || result.lane !== "exact")
      throw new Error("expected exact lane");
    expect(result.hits).toHaveLength(1);
    expect(result.evidence[0]?.exactMatch).toBe(true);
    expect(result.originalQuery).toBe("4.2.1");
    expect(result.searchedQuery).toBe("4.2.1");
    expect(hybridSearch).not.toHaveBeenCalled();
  });

  it("falls through to hybrid when exact finds nothing and records both query strings", async () => {
    const seenQueries: string[] = [];
    const hybridSearch = vi.fn(async (call: { queryText: string }) => {
      seenQueries.push(call.queryText);
      return HYBRID_OK;
    });
    const result = await planCorpusQuery(
      {
        context: context(),
        accessToken: "synth-token",
        originalQuery: "and the 120 m one?",
        searchedQuery: "site clearance for the 120 m tower",
      },
      {
        exact: exactClient(async () => ({
          ok: true,
          hits: [],
          dataClass: null,
        })),
        hybrid: hybridClient(hybridSearch),
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok || result.lane !== "hybrid")
      throw new Error("expected hybrid lane");
    expect(result.exactSkipped).toBe(false);
    expect(result.originalQuery).toBe("and the 120 m one?");
    expect(result.searchedQuery).toBe("site clearance for the 120 m tower");
    expect(hybridSearch).toHaveBeenCalledOnce();
    expect(seenQueries).toEqual(["site clearance for the 120 m tower"]);
  });

  it("finds a document named in the question as asked, whatever the rewrite made of it", async () => {
    const run = async (matchKind: "filename" | "body_phrase") => {
      const asked: string[] = [];
      const hybridSearch = vi.fn(async () => HYBRID_OK);
      const result = await planCorpusQuery(
        { context: context(), accessToken: "synth-token", originalQuery: "mast-plan.pdf", searchedQuery: "What does mast-plan.pdf say?" },
        {
          exact: exactClient(async (identifier) => {
            asked.push(identifier);
            return identifier === "mast-plan.pdf"
              ? { ok: true, hits: [{ ...HIT, matchKind }], dataClass: "internal" }
              : { ok: true, hits: [], dataClass: null };
          }),
          hybrid: hybridClient(hybridSearch),
        },
      );
      return { asked, result, hybridCalls: hybridSearch.mock.calls.length };
    };
    expect(await run("filename")).toMatchObject({ asked: ["mast-plan.pdf"], hybridCalls: 0, result: { ok: true, lane: "exact" } });
    // Words that only occur in a text are not a name: the follow-up "the mast" needs its context.
    expect(await run("body_phrase")).toMatchObject({
      asked: ["mast-plan.pdf", "What does mast-plan.pdf say?"],
      hybridCalls: 1,
      result: { ok: true, lane: "hybrid" },
    });
  });

  it("stops on a tenancy refusal instead of masking it as an empty hybrid result", async () => {
    const hybridSearch = vi.fn(async () => HYBRID_OK);
    const result = await planCorpusQuery(
      {
        context: context({
          organisationId: "11111111-1111-4111-8111-111111111111",
        }),
        accessToken: "synth-token",
        originalQuery: "SYNTH-UAV-MAN-A17",
      },
      {
        exact: exactClient(async () => ({
          ok: false,
          status: "backend_failure",
          refusal: {
            origin: "database",
            reason: "tenancy",
            sqlState: "28000",
            detail: "tenant scope refused this caller (28000)",
            reachedDatabase: true,
          },
        })),
        hybrid: hybridClient(hybridSearch),
      },
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected refusal");
    expect(result.exact.ok).toBe(false);
    expect(hybridSearch).not.toHaveBeenCalled();
  });

  it("falls through to hybrid when exact transport fails, recording exactSkipped", async () => {
    const hybridSearch = vi.fn(async () => HYBRID_OK);
    const result = await planCorpusQuery(
      {
        context: context(),
        accessToken: "synth-token",
        originalQuery: "rotor clearance",
      },
      {
        exact: exactClient(async () => ({
          ok: false,
          status: "backend_failure",
          refusal: {
            origin: "transport",
            reason: "transport",
            sqlState: null,
            detail: "the Data API request did not complete",
            reachedDatabase: true,
          },
        })),
        hybrid: hybridClient(hybridSearch),
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok || result.lane !== "hybrid")
      throw new Error("expected hybrid lane");
    expect(result.exactSkipped).toBe(true);
    expect(result.exactSkipReason).toBe("transport");
    expect(hybridSearch).toHaveBeenCalledOnce();
  });

  it("skips exact lookup for a question longer than an identifier and still searches hybrid", async () => {
    const lookup = vi.fn(async () => ({
      ok: true as const,
      hits: [],
      dataClass: null,
    }));
    const hybridSearch = vi.fn(async () => HYBRID_OK);
    const longQuestion = `What does the manual say about ${"rotor clearance and ".repeat(15)}personnel?`;
    expect(longQuestion.length).toBeGreaterThan(200);
    const result = await planCorpusQuery(
      {
        context: context(),
        accessToken: "synth-token",
        originalQuery: longQuestion,
      },
      { exact: { lookup }, hybrid: hybridClient(hybridSearch) },
    );
    expect(lookup).not.toHaveBeenCalled();
    expect(hybridSearch).toHaveBeenCalledOnce();
    if (!result.ok || result.lane !== "hybrid")
      throw new Error("expected hybrid lane");
    expect(result.exactSkipped).toBe(true);
    expect(result.exactSkipReason).toBe("identifier_too_long");
  });

  it("a hybrid option with an explicit undefined scope key never erases the top-level scope narrowing", async () => {
    const COLLECTION = "2c2f1a5d-4a5d-4e33-9b0e-7c2f1a5d8e01";
    const hybridSearch = vi.fn<SearchCorpusClient["search"]>(
      async () => HYBRID_OK,
    );
    await planCorpusQuery(
      {
        context: context(),
        accessToken: "synth-token",
        originalQuery: "rotor clearance",
        serviceKeys: ["uav"],
        collectionIds: [COLLECTION],
        projectId: PROJECT,
        limit: 5,
        hybrid: {
          serviceKeys: undefined,
          collectionIds: undefined,
          projectId: undefined,
          limit: undefined,
          effectiveOn: "2026-11-01",
        },
      },
      {
        exact: exactClient(async () => ({
          ok: true,
          hits: [],
          dataClass: null,
        })),
        hybrid: hybridClient(hybridSearch),
      },
    );

    expect(hybridSearch).toHaveBeenCalledOnce();
    const call = hybridSearch.mock.calls[0]?.[0];
    expect(call?.collectionIds).toEqual([COLLECTION]);
    expect(call?.serviceKeys).toEqual(["uav"]);
    expect(call?.projectId).toBe(PROJECT);
    expect(call?.limit).toBe(5);
    // Non-scope hybrid options are still forwarded.
    expect(call?.effectiveOn).toBe("2026-11-01");
  });

  it("top-level scope wins over a conflicting hybrid scope, and a hybrid-only scope is still forwarded", async () => {
    const TOP = "2c2f1a5d-4a5d-4e33-9b0e-7c2f1a5d8e01";
    const OTHER = "7b7b1a5d-4a5d-4e33-9b0e-7c2f1a5d8e06";
    const hybridSearch = vi.fn<SearchCorpusClient["search"]>(
      async () => HYBRID_OK,
    );
    const deps = {
      exact: exactClient(async () => ({
        ok: true as const,
        hits: [],
        dataClass: null,
      })),
      hybrid: hybridClient(hybridSearch),
    };

    await planCorpusQuery(
      {
        context: context(),
        accessToken: "synth-token",
        originalQuery: "rotor clearance",
        collectionIds: [TOP],
        hybrid: { collectionIds: [OTHER] },
      },
      deps,
    );
    expect(hybridSearch.mock.calls[0]?.[0].collectionIds).toEqual([TOP]);

    // No top-level scope: an absent top-level key must not erase the hybrid narrowing either.
    await planCorpusQuery(
      {
        context: context(),
        accessToken: "synth-token",
        originalQuery: "rotor clearance",
        hybrid: { collectionIds: [OTHER] },
      },
      deps,
    );
    expect(hybridSearch.mock.calls[1]?.[0].collectionIds).toEqual([OTHER]);
  });

  it.each([
    ["an empty top-level serviceKeys (tenant-wide) does not erase a hybrid narrowing", { serviceKeys: [] }, { serviceKeys: ["gpr"] }, "serviceKeys", ["gpr"]],
    ["a stated top-level serviceKeys wins over hybrid's", { serviceKeys: ["uav"] }, { serviceKeys: ["gpr"] }, "serviceKeys", ["uav"]],
    ["an empty serviceKeys with no hybrid narrowing stays tenant-wide", { serviceKeys: [] }, {}, "serviceKeys", []],
    ["an empty top-level collectionIds (matches nothing) is not widened by hybrid's", { collectionIds: [] }, { collectionIds: ["7b7b1a5d-4a5d-4e33-9b0e-7c2f1a5d8e06"] }, "collectionIds", []],
    ["a stated top-level projectId wins over hybrid's", { projectId: PROJECT }, { projectId: "7b7b1a5d-4a5d-4e33-9b0e-7c2f1a5d8e06" }, "projectId", PROJECT],
  ] as const)("%s", async (_name, top, hybrid, key, expected) => {
    const hybridSearch = vi.fn<SearchCorpusClient["search"]>(async () => HYBRID_OK);
    await planCorpusQuery(
      { context: context(), accessToken: "synth-token", originalQuery: "rotor clearance", ...top, hybrid },
      {
        exact: exactClient(async () => ({ ok: true, hits: [], dataClass: null })),
        hybrid: hybridClient(hybridSearch),
      },
    );
    expect(hybridSearch.mock.calls[0]?.[0][key]).toEqual(expected);
  });
});

describe("planCorpusQuery: the exact lane searches under the same scope as hybrid", () => {
  const COLLECTION = "2c2f1a5d-4a5d-4e33-9b0e-7c2f1a5d8e01";
  const OTHER = "7b7b1a5d-4a5d-4e33-9b0e-7c2f1a5d8e06";
  const MISS: ExactLookupResult = { ok: true, hits: [], dataClass: null };

  it("a scope given only on hybrid narrows the exact lookup, which would otherwise answer unscoped", async () => {
    // An exact hit ends the plan, so hybrid never gets the chance to apply the narrowing itself.
    const lookup = vi.fn<ExactLookupClient["lookup"]>(async () => ({
      ok: true,
      hits: [HIT],
      dataClass: "internal",
    }));
    const hybridSearch = vi.fn<SearchCorpusClient["search"]>(async () => HYBRID_OK);
    const result = await planCorpusQuery(
      {
        context: context(),
        accessToken: "synth-token",
        originalQuery: "4.2.1",
        hybrid: { serviceKeys: ["gpr"], collectionIds: [COLLECTION], projectId: PROJECT, limit: 5 },
      },
      { exact: { lookup }, hybrid: hybridClient(hybridSearch) },
    );

    expect(result.ok && result.lane).toBe("exact");
    expect(hybridSearch).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledOnce();
    const call = lookup.mock.calls[0]?.[0];
    expect(call?.collectionIds).toEqual([COLLECTION]);
    expect(call?.projectId).toBe(PROJECT);
    expect(call?.serviceKeys).toEqual(["gpr"]);
    expect(call?.limit).toBe(5);
  });

  it.each([
    ["a scope given only on hybrid", {}, { serviceKeys: ["gpr"], collectionIds: [OTHER], projectId: PROJECT, limit: 5 }],
    ["a top-level scope beside a conflicting hybrid one", { serviceKeys: ["uav"], collectionIds: [COLLECTION], projectId: PROJECT, limit: 3 }, { serviceKeys: ["gpr"], collectionIds: [OTHER], projectId: OTHER, limit: 9 }],
    ["an empty top-level serviceKeys beside a hybrid narrowing", { serviceKeys: [] }, { serviceKeys: ["gpr"] }],
    ["an empty top-level collectionIds beside a hybrid one", { collectionIds: [] }, { collectionIds: [OTHER] }],
    ["no scope at all", {}, {}],
  ] as const)("on an exact miss both lanes receive one resolved scope: %s", async (_name, top, hybrid) => {
    const lookup = vi.fn<ExactLookupClient["lookup"]>(async () => MISS);
    const hybridSearch = vi.fn<SearchCorpusClient["search"]>(async () => HYBRID_OK);
    await planCorpusQuery(
      { context: context(), accessToken: "synth-token", originalQuery: "rotor clearance", ...top, hybrid },
      { exact: { lookup }, hybrid: hybridClient(hybridSearch) },
    );
    const exactCall = lookup.mock.calls[0]?.[0];
    const hybridCall = hybridSearch.mock.calls[0]?.[0];
    expect(exactCall).toBeDefined();
    expect(hybridCall).toBeDefined();
    for (const key of ["serviceKeys", "collectionIds", "projectId", "limit"] as const) {
      expect(exactCall?.[key]).toEqual(hybridCall?.[key]);
    }
  });

  it("top-level scope wins on the exact lane too, with the same empty-list rules as hybrid", async () => {
    const lookup = vi.fn<ExactLookupClient["lookup"]>(async () => MISS);
    const deps = { exact: { lookup }, hybrid: hybridClient(vi.fn(async () => HYBRID_OK)) };
    const base = { context: context(), accessToken: "synth-token", originalQuery: "rotor clearance" };

    await planCorpusQuery(
      {
        ...base,
        serviceKeys: ["uav"],
        collectionIds: [COLLECTION],
        projectId: PROJECT,
        limit: 3,
        hybrid: { serviceKeys: ["gpr"], collectionIds: [OTHER], projectId: OTHER, limit: 9 },
      },
      deps,
    );
    expect(lookup.mock.calls[0]?.[0]).toMatchObject({
      serviceKeys: ["uav"],
      collectionIds: [COLLECTION],
      projectId: PROJECT,
      limit: 3,
    });

    // Empty serviceKeys is tenant-wide, so it yields; empty collectionIds matches nothing, so it stands.
    await planCorpusQuery(
      { ...base, serviceKeys: [], collectionIds: [], hybrid: { serviceKeys: ["gpr"], collectionIds: [OTHER] } },
      deps,
    );
    expect(lookup.mock.calls[1]?.[0].serviceKeys).toEqual(["gpr"]);
    expect(lookup.mock.calls[1]?.[0].collectionIds).toEqual([]);
  });
});

describe("planCorpusQuery: an as-of date skips the exact lane, which has no date bound (#638)", () => {
  function deps() {
    const lookup = vi.fn<ExactLookupClient["lookup"]>(async () => ({
      ok: true,
      hits: [HIT],
      dataClass: "internal",
    }));
    const search = vi.fn<SearchCorpusClient["search"]>(async () => HYBRID_OK);
    return { lookup, search, clients: { exact: { lookup }, hybrid: hybridClient(search) } };
  }

  const BASE = { context: context(), accessToken: "synth-token", originalQuery: "4.2.1" };

  it("never calls exact even when it would hit, sends hybrid the date and records why", async () => {
    const { lookup, search, clients } = deps();
    const result = await planCorpusQuery(
      { ...BASE, hybrid: { effectiveOn: "2026-10-01" } },
      clients,
    );

    expect(lookup).not.toHaveBeenCalled();
    expect(search).toHaveBeenCalledOnce();
    expect(search.mock.calls[0]?.[0].effectiveOn).toBe("2026-10-01");
    if (!result.ok || result.lane !== "hybrid")
      throw new Error("expected hybrid lane");
    expect(result.exactSkipped).toBe(true);
    expect(result.exactSkipReason).toBe("effective_on");
  });

  it("skips the exact lane for an authority filter too, because it cannot apply one (#708)", async () => {
    const { lookup, search, clients } = deps();
    const result = await planCorpusQuery({ ...BASE, hybrid: { authorityFilters: ["regulation"] } }, clients);

    expect(lookup).not.toHaveBeenCalled();
    expect(search.mock.calls[0]?.[0].authorityFilters).toEqual(["regulation"]);
    if (!result.ok || result.lane !== "hybrid") throw new Error("expected hybrid lane");
    expect(result.exactSkipReason).toBe("authority_filter");
  });

  it("an empty authority filter is no filter, so the exact lane still answers", async () => {
    const { lookup, clients } = deps();
    const result = await planCorpusQuery({ ...BASE, hybrid: { authorityFilters: [] } }, clients);

    expect(lookup).toHaveBeenCalledOnce();
    expect(result.ok && result.lane === "exact" && result.evidence.map((chunk) => chunk.authority)).toEqual(["company_procedure"]);
  });

  it("records the date, not the length, for a dated query longer than an identifier", async () => {
    const { lookup, search, clients } = deps();
    const longQuestion = "rotor clearance ".repeat(20);
    expect(longQuestion.length).toBeGreaterThan(200);
    const result = await planCorpusQuery(
      { ...BASE, originalQuery: longQuestion, hybrid: { effectiveOn: "2026-10-01" } },
      clients,
    );

    expect(lookup).not.toHaveBeenCalled();
    expect(search.mock.calls[0]?.[0].effectiveOn).toBe("2026-10-01");
    if (!result.ok || result.lane !== "hybrid")
      throw new Error("expected hybrid lane");
    expect(result.exactSkipReason).toBe("effective_on");
  });

  it("without a date, an exact hit still answers alone when other hybrid options are given", async () => {
    const { lookup, search, clients } = deps();
    const result = await planCorpusQuery(
      { ...BASE, hybrid: { limit: 5, effectiveOn: undefined } },
      clients,
    );

    expect(result.ok && result.lane).toBe("exact");
    expect(lookup).toHaveBeenCalledOnce();
    expect(search).not.toHaveBeenCalled();
  });
});

describe("planCorpusQuery: a full page of exact hits goes on to hybrid (#639)", () => {
  const BASE = { context: context(), accessToken: "synth-token", originalQuery: "overtime" };

  function page(size: number, first: Partial<ExactHit> = {}): ExactHit[] {
    return Array.from({ length: size }, (_, i) => ({
      ...HIT,
      chunkId: `6a6a1a5d-4a5d-4e33-9b0e-${String(i).padStart(12, "0")}`,
      rank: i + 1,
      ...(i === 0 ? first : {}),
    }));
  }

  const RANKED: RetrievedChunk = {
    organisationId: ORG,
    collectionId: HIT.collectionId,
    projectId: PROJECT,
    sourceId: HIT.sourceId,
    sourceVersionId: HIT.sourceVersionId,
    chunkId: "9c9c1a5d-4a5d-4e33-9b0e-7c2f1a5d8e09",
    chunkIndex: 40,
    bodyText: "Overtime is approved by the site lead.",
    locator: { page: 31 },
    dataClass: "internal",
    contentHash: "def",
    publishedAt: "2026-11-01T00:00:00.000Z",
    serviceKey: "uav",
    authority: "vendor_manual",
    savedAnswer: false,
    indexGeneration: null,
    lane: "lexical",
    rank: 1,
    lexicalRank: 1,
    vectorRank: null,
    exactMatch: false,
    rrfScore: 0.016,
  };
  const HYBRID_RANKED = { ...HYBRID_OK, evidence: [RANKED] } as SearchCorpusResult;

  function empty(status: "no_accessible_evidence" | "coverage_unknown"): SearchCorpusResult {
    if (!HYBRID_OK.ok) throw new Error("fixture");
    return {
      ok: false,
      status,
      evidence: [],
      retrievalMode: "lexical_only",
      caveats: [],
      diagnostics: { ...HYBRID_OK.diagnostics, resultStatus: status },
    };
  }

  function refused(
    reason: RefusalReason,
    status: "backend_failure" | "index_unavailable" = "backend_failure",
  ): SearchCorpusResult {
    return {
      ok: false,
      status,
      evidence: [],
      caveats: [],
      diagnostics: null,
      refusal: { origin: "database", reason, sqlState: null, detail: "synthetic", reachedDatabase: true },
    };
  }

  async function plan(hits: ExactHit[], hybrid: SearchCorpusResult, limit?: number) {
    const search = vi.fn<SearchCorpusClient["search"]>(async () => hybrid);
    const result = await planCorpusQuery(
      { ...BASE, ...(limit === undefined ? {} : { limit }) },
      {
        exact: exactClient(async () => ({ ok: true, hits, dataClass: "internal" })),
        hybrid: hybridClient(search),
      },
    );
    return { result, search };
  }

  it.each([
    ["the default limit", undefined, DEFAULT_EXACT_LIMIT],
    ["a stated limit", 3, 3],
  ])("returns hybrid's ranking and records why, at %s", async (_name, limit, size) => {
    const { result, search } = await plan(page(size), HYBRID_RANKED, limit);

    expect(search).toHaveBeenCalledOnce();
    if (!result.ok || result.lane !== "hybrid") throw new Error("expected hybrid lane");
    expect(result.hybrid.evidence).toEqual([RANKED]);
    expect(result.hybridReason).toBe("exact_page_full");
    // The exact lane ran and answered; it was not skipped.
    expect(result.exactSkipped).toBe(false);
  });

  it.each([
    ["the default limit", undefined, DEFAULT_EXACT_LIMIT - 1],
    ["a stated limit", 3, 2],
  ])("one hit fewer than %s answers alone and never calls hybrid", async (_name, limit, size) => {
    const { result, search } = await plan(page(size), HYBRID_RANKED, limit);

    expect(search).not.toHaveBeenCalled();
    if (!result.ok || result.lane !== "exact") throw new Error("expected exact lane");
    expect(result.hits).toHaveLength(size);
    expect(result.hybridReason).toBeUndefined();
  });

  it("a file-name match on a full page answers alone and never calls hybrid", async () => {
    const hits = page(DEFAULT_EXACT_LIMIT, { matchKind: "filename" });
    const { result, search } = await plan(hits, HYBRID_RANKED);

    expect(search).not.toHaveBeenCalled();
    if (!result.ok || result.lane !== "exact") throw new Error("expected exact lane");
    expect(result.hits).toEqual(hits);
    expect(result.hybridReason).toBeUndefined();
  });

  it.each([
    ["no accessible evidence", empty("no_accessible_evidence")],
    ["unknown coverage", empty("coverage_unknown")],
    ["an ok result with no rows", HYBRID_OK],
    ["an outage", refused("retryable")],
    ["a transport failure", refused("transport")],
    ["a malformed reply", refused("response_shape")],
    ["an unwired client", refused("unwired")],
    ["an inactive index", refused("index_not_active", "index_unavailable")],
    ["a dimension mismatch", refused("dimension_mismatch", "index_unavailable")],
    ["an unavailable index", refused("index", "index_unavailable")],
  ])("uses the exact hits when hybrid gives %s, and records what hybrid did", async (_name, hybrid) => {
    const hits = page(DEFAULT_EXACT_LIMIT);
    const { result, search } = await plan(hits, hybrid);

    expect(search).toHaveBeenCalledOnce();
    if (!result.ok || result.lane !== "exact") throw new Error("expected exact lane");
    expect(result.hits).toEqual(hits);
    expect(result.evidence.map((chunk) => chunk.chunkId)).toEqual(hits.map((hit) => hit.chunkId));
    expect(result.hybridReason).toBe("exact_page_full");
    expect(result.hybrid).toEqual(hybrid);
  });

  it.each([
    "tenancy",
    "scope_claim",
    "unauthenticated",
    // A rejected request (HTTP 4xx) reads as `database`, and an expired session is one of those.
    "database",
    "query_blank",
    "query_too_long",
    "limit_out_of_range",
    "authority_filter_unknown",
    "index_identity_missing",
    "argument_shape",
    "argument",
  ] as const)("a hybrid refusal for %s is never turned into exact hits", async (reason) => {
    const { result } = await plan(page(DEFAULT_EXACT_LIMIT), refused(reason));

    if (!result.ok || result.lane !== "hybrid") throw new Error("expected hybrid lane");
    expect(result.hits).toEqual([]);
    expect(result.hybrid).toMatchObject({ ok: false, evidence: [], refusal: { reason } });
    expect(result.hybridReason).toBe("exact_page_full");
  });

  it("an exact miss that goes to hybrid does not claim a full page", async () => {
    const { result } = await plan([], empty("no_accessible_evidence"));

    if (!result.ok || result.lane !== "hybrid") throw new Error("expected hybrid lane");
    expect(result.hybridReason).toBeUndefined();
  });
});
