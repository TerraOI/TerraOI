import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatRequest } from "@/contracts/chat";
import type { DataClass } from "@/contracts/data-class";
import { ServiceKey } from "@/contracts/keys";
import { EmbeddingIndex } from "@/contracts/provider-route";
import { answered, fakeAdapter } from "@/platform/gateway/gateway-fixtures";
import type { SearchCorpusCall, SearchCorpusResult } from "@/platform/retrieval/search-corpus";
import type { SourceAuthority } from "@/platform/retrieval/source-authority";

import { buildChatHttpDeps } from "./adapters";
import {
  CHUNK_FOUR,
  CHUNK_ONE,
  CONVERSATION_ID,
  ORG_COMPANY1,
  ORG_COMPANY2,
  PROJECT_SITE_A,
  RecordingStore,
  SOURCE_VERSION_CONFIDENTIAL,
  SOURCE_VERSION_PUBLIC,
  USER_ACCESS_TOKEN,
  USER_B1,
  catalogWith,
  composeCandidate,
  contextFor,
  gatewayBundle,
  configDbReturning,
  provisionalExpert,
  releaseRowFor,
} from "./chat-fixtures";
import type { CorpusSearch } from "./deps";
import type { ChatFrame } from "./envelope";
import { runChat } from "./run-chat";
import { createChatCorpusSearch } from "./search";

/**
 * T-117 PR-2: the chat corpus search adapter, over real sockets (COORDINATION §6a). The listener is a
 * fake PostgREST holding a small synthetic corpus of two tenants. It applies the filters the two RPCs
 * apply (`20261120211000_search_corpus.sql`, `20261122190000_exact_lookup.sql`) to the arguments that
 * crossed the socket, so a filter the adapter failed to send is a foreign chunk in the result. RLS and
 * the SQL itself are proven by pgTAP 037 and 070, not here. Every value is synthetic (AGENTS.md §4.7).
 */

/**
 * The adapter sends no index (D-10), so no reply over the socket can make the search client answer
 * `index_unavailable`. A test that sets `vectorArgs` adds them to the call; the client stays the real one.
 */
const seam = vi.hoisted(() => ({
  vectorArgs: null as Partial<SearchCorpusCall> | null,
  results: [] as SearchCorpusResult[],
}));
vi.mock("@/platform/retrieval/search-corpus", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/retrieval/search-corpus")>();
  return {
    ...real,
    createSearchCorpusClient: (deps: Parameters<typeof real.createSearchCorpusClient>[0]) => {
      const client = real.createSearchCorpusClient(deps);
      return {
        search: async (call: SearchCorpusCall) => {
          const result = await client.search({ ...call, ...seam.vectorArgs });
          seam.results.push(result);
          return result;
        },
      };
    },
  };
});

const SERVICE = ServiceKey.parse("uav-compliance");
const OTHER_SERVICE = "gpr-survey";
const BOUND = "2c000000-0000-4000-8000-000000000001";
const UNBOUND = "2c000000-0000-4000-8000-000000000002";
const OTHER_SERVICE_COLLECTION = "2c000000-0000-4000-8000-000000000003";
const PROJECT_COLLECTION = "2c000000-0000-4000-8000-000000000004";
const COMPANY2_COLLECTION = "2c000000-0000-4000-8000-000000000005";
const PROJECT_SITE_B = "41000000-0000-4000-8000-000000000002";
const ANON_KEY = "synthetic-publishable-key-shape-only";
const COMPANY2_TOKEN = "synthetic-company2-access-token-shape-only";
const CHUNK_TEXT = "Synthetic site note: grid four of the sample site was surveyed twice.";
/** Every word is in every chunk but the sentence is in none, so exact misses and lexical matches. */
const QUESTION = "surveyed grid four twice";

interface CorpusRow {
  org: string;
  service: string;
  collection: string;
  project: string | null;
  chunk: string;
  version: string;
  text: string;
  dataClass: DataClass;
  authority: SourceAuthority;
  savedAnswer: boolean;
}

function row(overrides: Partial<CorpusRow> = {}): CorpusRow {
  return {
    org: ORG_COMPANY1,
    service: SERVICE,
    collection: BOUND,
    project: null,
    chunk: CHUNK_ONE,
    version: SOURCE_VERSION_PUBLIC,
    text: CHUNK_TEXT,
    dataClass: "internal",
    authority: "vendor_manual",
    savedAnswer: false,
    ...overrides,
  };
}

const CORPUS: readonly CorpusRow[] = [
  row(),
  row({ chunk: CHUNK_FOUR, version: SOURCE_VERSION_CONFIDENTIAL, text: `${CHUNK_TEXT} Second copy.`, dataClass: "client_confidential", authority: "company_procedure", savedAnswer: true }),
  row({ collection: UNBOUND, chunk: "81000000-0000-4000-8000-0000000000b1", text: `UNBOUND ${CHUNK_TEXT}` }),
  row({
    service: OTHER_SERVICE,
    collection: OTHER_SERVICE_COLLECTION,
    chunk: "81000000-0000-4000-8000-0000000000c1",
    text: `OTHER-SERVICE ${CHUNK_TEXT}`,
  }),
  row({
    collection: PROJECT_COLLECTION,
    project: PROJECT_SITE_B,
    chunk: "81000000-0000-4000-8000-0000000000d1",
    text: `SITE-B ${CHUNK_TEXT}`,
  }),
  row({
    org: ORG_COMPANY2,
    collection: COMPANY2_COLLECTION,
    chunk: "81000000-0000-4000-8000-0000000000e1",
    text: `COMPANY2 ${CHUNK_TEXT}`,
  }),
];

/** Whose member each synthetic token is; anything else is a removed member. */
const MEMBER_OF: Record<string, string> = { [USER_ACCESS_TOKEN]: ORG_COMPANY1, [COMPANY2_TOKEN]: ORG_COMPANY2 };

interface Seen {
  path: string;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown>;
}
const seen: Seen[] = [];
type Reply = { status: number; body: unknown };
/** Answers before the corpus does, per RPC name. */
let scripted: Record<string, Reply> = {};
/** A database that dropped its filters: every row of the corpus, whatever was asked. */
let ignoreFilters = false;
let generation: number | null = 3;

function diagnostics(status: string) {
  return {
    schema_version: 1,
    result_status: status,
    retrieval_mode: "lexical_only",
    coverage: { collections_visible: 1, source_versions_visible: 1, chunks_visible: 1, chunks_with_vectors: 0 },
    filters: { collections_narrowed: true, project_applied: false, authority_filters_applied: false },
    limits: { limit: 12, returned: 0, truncated: false },
    signals: { coverage_unknown: status === "coverage_unknown", historical_gap: false, index_unavailable: true, max_data_class: null },
  };
}

function emptyResult(status: "no_accessible_evidence" | "coverage_unknown"): Reply {
  return { status: 200, body: [{ o_result_status: status, o_evidence_kind: "diagnostics", o_diagnostics: diagnostics(status) }] };
}

function columns(hit: CorpusRow, index: number) {
  return {
    o_organisation_id: hit.org,
    o_collection_id: hit.collection,
    o_project_id: hit.project,
    o_source_id: "61000000-0000-4000-8000-000000000001",
    o_source_version_id: hit.version,
    o_chunk_id: hit.chunk,
    o_chunk_index: index,
    o_body_text: hit.text,
    o_locator: { page: 1 },
    o_data_class: hit.dataClass,
    o_content_hash: null,
    o_published_at: "2026-11-12T00:00:00Z",
    o_service_key: hit.service,
    o_authority: hit.authority,
    o_saved_answer: hit.savedAnswer,
    o_rank: index + 1,
  };
}

function rpcReply(name: string, authorization: string | undefined, args: Record<string, unknown>): Reply {
  const direct = scripted[name];
  if (direct !== undefined) return direct;
  const member = MEMBER_OF[(authorization ?? "").replace(/^Bearer /, "")];
  if (member === undefined || member !== args.p_organisation_id) {
    return { status: 403, body: { code: "28000", message: "synthetic: not an active member" } };
  }
  const services = args.p_service_keys as string[];
  const collections = args.p_collection_ids as string[] | null;
  const project = args.p_project_id as string | null;
  const exact = name === "exact_lookup_v1";
  const wanted = String(exact ? args.p_identifier : args.p_query_text).toLowerCase();
  const words = wanted.split(/\W+/).filter((word) => word.length > 0);
  const hits = CORPUS.filter((hit) => {
    const text = hit.text.toLowerCase();
    if (!(exact ? text.includes(wanted) : words.every((word) => text.includes(word)))) return false;
    if (ignoreFilters) return true;
    return (
      hit.org === args.p_organisation_id &&
      (services.length === 0 || services.includes(hit.service)) &&
      (collections === null || collections.includes(hit.collection)) &&
      (project === null || hit.project === null || hit.project === project)
    );
  });
  if (exact) return { status: 200, body: hits.map((hit, i) => ({ ...columns(hit, i), o_match_kind: "body_phrase" })) };
  if (hits.length === 0) return emptyResult("no_accessible_evidence");
  return {
    status: 200,
    body: hits.map((hit, i) => ({
      ...columns(hit, i),
      o_result_status: "ok",
      o_evidence_kind: "chunk",
      o_index_generation: generation,
      o_lane: "lexical",
      o_lexical_rank: i + 1,
      o_vector_rank: null,
      o_exact_match: false,
      o_rrf_score: 0.016,
      o_diagnostics: diagnostics("ok"),
    })),
  };
}

let server: Server;
let root = "";

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += String(chunk);
    });
    req.on("end", () => {
      const path = req.url ?? "";
      const body = JSON.parse(raw === "" ? "{}" : raw) as Record<string, unknown>;
      seen.push({ path, headers: req.headers, body });
      const reply = rpcReply(path.replace(/^.*\/rpc\//, ""), req.headers.authorization, body);
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  seen.length = 0;
  scripted = {};
  ignoreFilters = false;
  generation = 3;
  seam.vectorArgs = null;
  seam.results = [];
});

function adapter(accessToken: string | null = USER_ACCESS_TOKEN): CorpusSearch {
  return createChatCorpusSearch({ accessToken }, { postgrestBaseUrl: `${root}/rest/v1`, publishableKey: ANON_KEY });
}

type SearchInput = Parameters<CorpusSearch["search"]>[0];

function input(overrides: Partial<SearchInput> = {}): SearchInput {
  return { context: contextFor(), question: QUESTION, serviceKey: SERVICE, projectId: null, collectionIds: [BOUND], ...overrides };
}

const company2Context = () =>
  contextFor({ organisationId: ORG_COMPANY2, host: "company2.terraoi.app", userId: USER_B1, permittedProjectIds: [] });

describe("a lexical hit", () => {
  it("maps to a labelled lexical_only outcome with each pack's own data class and the generation", async () => {
    await expect(adapter().search(input())).resolves.toEqual({
      packs: [
        { chunkId: CHUNK_ONE, sourceVersionId: SOURCE_VERSION_PUBLIC, text: CHUNK_TEXT, dataClass: "internal", authority: "vendor_manual", savedAnswer: false },
        {
          chunkId: CHUNK_FOUR,
          sourceVersionId: SOURCE_VERSION_CONFIDENTIAL,
          text: `${CHUNK_TEXT} Second copy.`,
          dataClass: "client_confidential",
          authority: "company_procedure",
          savedAnswer: true,
        },
      ],
      corpusGenerations: [3],
      mode: "lexical_only",
      diagnostics: "ok",
    });
    expect(seen.map((call) => call.path)).toEqual(["/rest/v1/rpc/exact_lookup_v1", "/rest/v1/rpc/search_corpus_v1"]);
  });

  it("without an index generation reports none, rather than inventing one", async () => {
    // What `search_corpus_v1` returns today when no query vector is sent.
    generation = null;
    const outcome = await adapter().search(input());
    expect(outcome.packs).toHaveLength(2);
    expect(outcome.corpusGenerations).toEqual([]);
  });

  it("searches a rewritten follow-up in place of its own words, in both lanes (T-216)", async () => {
    await adapter().search(input({ question: "and the second one?", searchedQuery: QUESTION }));
    expect(seen.map((call) => [call.path.replace(/^.*\/rpc\//, ""), call.body.p_identifier ?? call.body.p_query_text])).toEqual([
      ["exact_lookup_v1", "and the second one?"],
      ["exact_lookup_v1", QUESTION],
      ["search_corpus_v1", QUESTION],
    ]);
  });

  it("sends no query vector and no index: the lane is lexical only (D-10)", async () => {
    await adapter().search(input());
    expect(seen[1]?.body).toMatchObject({ p_query_embedding: null, p_embedding_index_id: null });
  });
});

describe("authority (#708)", () => {
  it("is what each passage's source has, in both lanes", async () => {
    const lexical = await adapter().search(input());
    const exact = await adapter().search(input({ question: "grid four of the sample site" }));
    for (const outcome of [lexical, exact]) {
      expect(outcome.packs.map((pack) => pack.authority)).toEqual(["vendor_manual", "company_procedure"]);
    }
  });
});

describe("a saved answer (#1102, ADR-0030)", () => {
  it("is marked in both lanes", async () => {
    const lexical = await adapter().search(input());
    const exact = await adapter().search(input({ question: "grid four of the sample site" }));
    for (const outcome of [lexical, exact]) expect(outcome.packs.map((pack) => pack.savedAnswer)).toEqual([false, true]);
  });
});

describe("an exact hit", () => {
  it("is returned alone, labelled lexical_only, with no generation (the planner's merged rule, #639)", async () => {
    const outcome = await adapter().search(input({ question: "grid four of the sample site" }));
    expect(outcome).toMatchObject({ corpusGenerations: [], mode: "lexical_only", diagnostics: "ok" });
    expect(outcome.packs.map((pack) => pack.dataClass)).toEqual(["internal", "client_confidential"]);
    expect(seen.map((call) => call.path)).toEqual(["/rest/v1/rpc/exact_lookup_v1"]);
  });
});

describe("a full page of exact hits (#639)", () => {
  const BOTH = ["/rest/v1/rpc/exact_lookup_v1", "/rest/v1/rpc/search_corpus_v1"];
  /** The RPC's default page: twelve rows that contain the question, none of them a file-name match. */
  const fullPage = (): Reply => ({
    status: 200,
    body: Array.from({ length: 12 }, (_, i) => ({
      ...columns(row({ chunk: `81000000-0000-4000-8000-${String(i).padStart(12, "0")}`, text: `Page ${i}: ${CHUNK_TEXT}` }), i),
      o_match_kind: "body_phrase",
    })),
  });

  it("is answered from the word search's ranking", async () => {
    scripted = { exact_lookup_v1: fullPage() };
    const outcome = await adapter().search(input());
    expect(outcome.packs.map((pack) => pack.chunkId)).toEqual([CHUNK_ONE, CHUNK_FOUR]);
    expect(seen.map((call) => call.path)).toEqual(BOTH);
  });

  it.each([
    ["finds nothing", emptyResult("no_accessible_evidence")],
    ["is down", { status: 503, body: {} }],
  ])("is used itself when the word search %s", async (_label, reply) => {
    scripted = { exact_lookup_v1: fullPage(), search_corpus_v1: reply };
    const outcome = await adapter().search(input());
    expect(outcome).toMatchObject({ mode: "lexical_only", diagnostics: "ok" });
    expect(outcome.packs).toHaveLength(12);
    expect(seen.map((call) => call.path)).toEqual(BOTH);
  });

  it.each([
    ["28000 (deactivated member)", { status: 403, body: { code: "28000" } }],
    ["42501", { status: 403, body: { code: "42501" } }],
    ["an expired session", { status: 401, body: { code: "PGRST301" } }],
  ])("is not used when the word search refuses the caller: %s", async (_label, reply) => {
    scripted = { exact_lookup_v1: fullPage(), search_corpus_v1: reply };
    await expect(adapter().search(input())).resolves.toMatchObject({ packs: [], diagnostics: "backend_failure" });
    expect(seen.map((call) => call.path)).toEqual(BOTH);
  });
});

describe("what crosses the socket", () => {
  it("both RPCs carry the caller's token, the context's tenant, and the D-13 narrowing", async () => {
    await adapter().search(input({ projectId: PROJECT_SITE_A }));
    expect(seen).toHaveLength(2);
    for (const call of seen) {
      expect(call.path.startsWith("/rest/v1/rpc/")).toBe(true);
      expect(call.headers.authorization).toBe(`Bearer ${USER_ACCESS_TOKEN}`);
      expect(call.headers.apikey).toBe(ANON_KEY);
      expect(call.body).toMatchObject({
        p_organisation_id: ORG_COMPANY1,
        p_service_keys: [SERVICE],
        p_collection_ids: [BOUND],
        p_project_id: PROJECT_SITE_A,
      });
      expect(JSON.stringify(call)).not.toMatch(/service[_-]?role|sb_secret_/i);
    }
  });

  it("the production root builds it per request with that caller's token, against <root>/rest/v1", async () => {
    const deps = buildChatHttpDeps({ SUPABASE_URL: root, SUPABASE_ANON_KEY: ANON_KEY });
    await deps.runDeps(contextFor(), USER_ACCESS_TOKEN).search.search(input());
    await deps.runDeps(company2Context(), COMPANY2_TOKEN).search.search(input({ context: company2Context() }));
    expect(seen.map((call) => [call.path, call.headers.authorization, call.body.p_organisation_id])).toEqual([
      ["/rest/v1/rpc/exact_lookup_v1", `Bearer ${USER_ACCESS_TOKEN}`, ORG_COMPANY1],
      ["/rest/v1/rpc/search_corpus_v1", `Bearer ${USER_ACCESS_TOKEN}`, ORG_COMPANY1],
      ["/rest/v1/rpc/exact_lookup_v1", `Bearer ${COMPANY2_TOKEN}`, ORG_COMPANY2],
      ["/rest/v1/rpc/search_corpus_v1", `Bearer ${COMPANY2_TOKEN}`, ORG_COMPANY2],
    ]);
  });
});

describe("other tenant", () => {
  it("company2 asking company1's question, even naming company1's collection, gets no company1 chunk", async () => {
    const outcome = await adapter(COMPANY2_TOKEN).search(
      input({ context: company2Context(), collectionIds: [BOUND, COMPANY2_COLLECTION] }),
    );
    expect(outcome.packs.map((pack) => pack.text)).toEqual([`COMPANY2 ${CHUNK_TEXT}`]);
  });

  it("a forged p_organisation_id on the input never reaches the socket", async () => {
    const forged = { ...input(), p_organisation_id: ORG_COMPANY2, organisationId: ORG_COMPANY2 };
    await adapter().search(forged);
    expect(seen).toHaveLength(2);
    expect(JSON.stringify(seen)).not.toContain(ORG_COMPANY2);
  });
});

describe("other project", () => {
  it("a projectId outside the context's permitted projects is refused before anything is dialled", async () => {
    const outcome = await adapter().search(input({ projectId: PROJECT_SITE_B, collectionIds: [BOUND, PROJECT_COLLECTION] }));
    expect(outcome).toEqual({ packs: [], corpusGenerations: [], mode: "lexical_only", diagnostics: "backend_failure" });
    expect(seen).toHaveLength(0);
  });

  it("a permitted project never brings back another project's chunk", async () => {
    const outcome = await adapter().search(input({ projectId: PROJECT_SITE_A, collectionIds: [BOUND, PROJECT_COLLECTION] }));
    expect(outcome.packs).toHaveLength(2);
    expect(JSON.stringify(outcome)).not.toContain("SITE-B");
  });
});

describe("other service or collection (D-13)", () => {
  it.each(["surveyed grid four twice", "grid four of the sample site"])("%s: neither lane returns one", async (question) => {
    const outcome = await adapter().search(input({ question }));
    expect(outcome.packs.map((pack) => pack.chunkId)).toEqual([CHUNK_ONE, CHUNK_FOUR]);
  });

  // Malformed on purpose: `ServiceKey.parse` refuses both, so the cast is the only way to hand the
  // adapter a key its type says cannot exist. The adapter's own check is what these cases test.
  it.each([
    ["an empty service key", { serviceKey: "" as ServiceKey }],
    ["a blank service key", { serviceKey: "  " as ServiceKey }],
    ["no collection ids", { collectionIds: [] }],
  ])("%s is refused locally, never widened", async (_label, overrides) => {
    const outcome = await adapter().search(input(overrides));
    expect(outcome).toEqual({ packs: [], corpusGenerations: [], mode: "lexical_only", diagnostics: "not_wired" });
    expect(seen).toHaveLength(0);
  });

  it.each(["surveyed grid four twice", "grid four of the sample site"])(
    "%s: a database answer from outside the asked scope is a failure, and none of it is used",
    async (question) => {
      ignoreFilters = true;
      const outcome = await adapter().search(input({ question }));
      expect(outcome).toMatchObject({ packs: [], diagnostics: "backend_failure" });
    },
  );
});

describe("a returned row wrong in one field only fails the whole search", () => {
  const exactRows = (hit: CorpusRow): Reply => ({ status: 200, body: [{ ...columns(hit, 0), o_match_kind: "body_phrase" }] });
  const asked = () => input({ projectId: PROJECT_SITE_A });

  it.each([
    ["organisation", { org: ORG_COMPANY2 }],
    ["service", { service: OTHER_SERVICE }],
    ["collection", { collection: UNBOUND }],
    ["project", { project: PROJECT_SITE_B }],
  ])("%s", async (_field, wrong) => {
    scripted = { exact_lookup_v1: exactRows(row({ project: PROJECT_SITE_A, ...wrong })) };
    await expect(adapter().search(asked())).resolves.toMatchObject({ packs: [], diagnostics: "backend_failure" });
  });

  it.each([
    ["the asked project", PROJECT_SITE_A],
    ["no project (tenant-wide)", null],
  ])("the same row right in every field is used, with %s", async (_label, project) => {
    scripted = { exact_lookup_v1: exactRows(row({ project })) };
    const outcome = await adapter().search(asked());
    expect(outcome.diagnostics).toBe("ok");
    expect(outcome.packs).toHaveLength(1);
  });
});

/** The compose step, over the real gateway with one scripted provider, fed by the adapter. */
async function turn(options: { accessToken?: string | null; collectionIds?: readonly string[]; question?: string } = {}) {
  const provider = fakeAdapter("local_box", [
    answered(composeCandidate(CHUNK_TEXT, CHUNK_ONE, SOURCE_VERSION_PUBLIC), "open-weights-alpha"),
  ]);
  const { bundle } = gatewayBundle({ local_box: provider });
  const store = new RecordingStore();
  const frames: ChatFrame[] = [];
  const search = adapter(options.accessToken === undefined ? USER_ACCESS_TOKEN : options.accessToken);
  const outcome = await runChat(
    {
      context: contextFor(),
      request: ChatRequest.parse({
        conversationId: CONVERSATION_ID,
        clientMessageId: "cm-0001",
        idempotencyKey: "idem-0001",
        expertKey: "gpr-field-officer",
        message: { text: options.question ?? QUESTION },
      }),
    },
    {
      store,
      search,
      // The collections searched are the release's own bindings (D-13, T-117 PR-3c).
      loadRelease: configDbReturning((org) => {
        const expert = provisionalExpert("gpr-field-officer");
        return expert === null ? [] : [releaseRowFor(expert, org, { collection_bindings: options.collectionIds ?? [] })];
      }).loadRelease,
      gateway: bundle,
      emit: (frame) => frames.push(frame),
      grants: (context) => catalogWith({ expertKey: "gpr-field-officer", serviceKey: SERVICE }).grants(context),
      recheck: async () => ({ policyRevision: 1, tenantOn: true }),
    },
  );
  return { outcome, store, frames, provider };
}

describe("through runChat", () => {
  it("composes over the bound chunks only", async () => {
    const run = await turn({ collectionIds: [BOUND] });
    expect(run.provider.calls.length).toBeGreaterThan(0);
    const prompt = JSON.stringify(run.provider.calls);
    expect(prompt).toContain("authority=vendor_manual");
    for (const foreign of ["UNBOUND", "OTHER-SERVICE", "SITE-B", "COMPANY2"]) expect(prompt).not.toContain(foreign);
    expect(run.outcome).toMatchObject({ kind: "delivered", status: "partial" });
  });

  it("stores the claim with its source's authority, not the one the model wrote (#708)", async () => {
    // The scripted model calls every claim a company_procedure. The cited source is a vendor manual.
    const run = await turn({ collectionIds: [BOUND] });
    const stored = JSON.stringify(run.store.completed);
    expect(stored).toContain('"authority":"vendor_manual"');
    expect(stored).not.toContain("company_procedure");
  });

  it("with the release's collections not supplied yet, dials no search and no model, and persists unavailable", async () => {
    const run = await turn();
    expect(seen).toHaveLength(0);
    expect(run.provider.calls).toHaveLength(0);
    expect(run.store.completed).toEqual([expect.objectContaining({ status: "unavailable", refusalKey: "unavailable" })]);
  });

  it.each([
    ["a removed member (tenancy)", "synthetic-removed-member-token", {}],
    ["no usable token (unauthenticated)", null, {}],
    ["a scope claim the database refuses", USER_ACCESS_TOKEN, { exact_lookup_v1: { status: 403, body: { code: "42501" } } }],
    [
      "a down database",
      USER_ACCESS_TOKEN,
      { exact_lookup_v1: { status: 503, body: {} }, search_corpus_v1: { status: 503, body: {} } },
    ],
  ])("%s persists unavailable, never no_evidence", async (_label, accessToken, replies) => {
    scripted = replies;
    const run = await turn({ accessToken, collectionIds: [BOUND] });
    expect(run.store.completed).toEqual([expect.objectContaining({ status: "unavailable", refusalKey: "unavailable", claims: [] })]);
    expect(run.provider.calls).toHaveLength(0);
    expect(JSON.stringify(run.frames)).not.toMatch(/28000|42501|synthetic:/);
  });
});

describe("a refusal is a closed diagnostic, never an empty ok", () => {
  it.each([
    ["28000 from the exact lane (deactivated member)", "exact_lookup_v1", { status: 403, body: { code: "28000" } }],
    ["42501 from the exact lane", "exact_lookup_v1", { status: 403, body: { code: "42501" } }],
    ["28000 from search_corpus_v1 (deactivated member)", "search_corpus_v1", { status: 403, body: { code: "28000" } }],
    ["42501 from search_corpus_v1", "search_corpus_v1", { status: 403, body: { code: "42501" } }],
    ["an outage of search_corpus_v1", "search_corpus_v1", { status: 503, body: {} }],
    ["a malformed search_corpus_v1 body", "search_corpus_v1", { status: 200, body: { rows: [] } }],
  ])("%s", async (_label, rpc, reply) => {
    scripted = { [rpc]: reply };
    const outcome = await adapter().search(input());
    expect(outcome).toEqual({ packs: [], corpusGenerations: [], mode: "lexical_only", diagnostics: "backend_failure" });
  });

  it("no access token is refused before anything is dialled", async () => {
    await expect(adapter(null).search(input())).resolves.toMatchObject({ packs: [], diagnostics: "backend_failure" });
    expect(seen).toHaveLength(0);
  });

  it.each([
    ["no PostgREST base", { publishableKey: ANON_KEY }],
    ["no publishable key", { postgrestBaseUrl: "http://127.0.0.1:1", publishableKey: undefined }],
  ])("%s is not_wired", async (_label, config) => {
    const search = createChatCorpusSearch({ accessToken: USER_ACCESS_TOKEN }, config);
    await expect(search.search(input())).resolves.toMatchObject({ packs: [], diagnostics: "not_wired" });
    expect(seen).toHaveLength(0);
  });

  it.each(["no_accessible_evidence", "coverage_unknown"] as const)("a search that ran and found nothing keeps %s", async (status) => {
    scripted = { search_corpus_v1: emptyResult(status) };
    await expect(adapter().search(input())).resolves.toEqual({
      packs: [],
      corpusGenerations: [],
      mode: "lexical_only",
      diagnostics: status,
    });
  });

  it("an exact lane that failed plus an empty lexical lane is a failure: half the search never ran", async () => {
    scripted = { exact_lookup_v1: { status: 503, body: {} }, search_corpus_v1: emptyResult("no_accessible_evidence") };
    await expect(adapter().search(input())).resolves.toMatchObject({ packs: [], diagnostics: "backend_failure" });
  });

  it("an exact lane that failed still lets lexical evidence through", async () => {
    scripted = { exact_lookup_v1: { status: 503, body: {} } };
    const outcome = await adapter().search(input());
    expect(outcome.diagnostics).toBe("ok");
    expect(outcome.packs).toHaveLength(2);
  });
});

describe("an unavailable embedding index is a closed diagnostic, never an empty ok", () => {
  const active = EmbeddingIndex.parse({
    indexKey: "m1-bge-m3",
    providerKey: "workers_ai",
    model: "@cf/baai/bge-m3",
    dimensions: 1024,
    metric: "cosine",
    generation: 2,
    status: "active",
    clearedFor: ["public", "internal"],
  });
  const embeddingIndexId = "8c000000-0000-4000-8000-000000000001";
  const cases: [string, Partial<SearchCorpusCall>][] = [
    [
      "index_not_active",
      { embeddingIndexId, embeddingIndex: { ...active, status: "retired" }, queryEmbedding: new Array<number>(1024).fill(0.1) },
    ],
    ["dimension_mismatch", { embeddingIndexId, embeddingIndex: active, queryEmbedding: new Array<number>(1536).fill(0.1) }],
  ];

  it.each(cases)("%s maps to index_unavailable, although the corpus holds matching chunks", async (reason, vectorArgs) => {
    seam.vectorArgs = vectorArgs;
    const outcome = await adapter().search(input());
    expect(seam.results).toMatchObject([{ ok: false, status: "index_unavailable", refusal: { reason } }]);
    expect(outcome).toEqual({ packs: [], corpusGenerations: [], mode: "lexical_only", diagnostics: "index_unavailable" });
  });

  it.each(cases)("%s through runChat persists unavailable, never no_evidence, and dials no model", async (_reason, vectorArgs) => {
    seam.vectorArgs = vectorArgs;
    const run = await turn({ collectionIds: [BOUND] });
    expect(seam.results).toMatchObject([{ status: "index_unavailable" }]);
    expect(run.outcome).toMatchObject({ kind: "delivered", status: "unavailable" });
    expect(run.store.completed).toEqual([expect.objectContaining({ status: "unavailable", refusalKey: "unavailable", claims: [] })]);
    expect(run.provider.calls).toHaveLength(0);
    expect(JSON.stringify(run.frames)).not.toContain("no_evidence");
  });
});

describe("question length (behaviour of the merged planner; #681 is undecided)", () => {
  it("over 200 characters skips the exact lane and searches", async () => {
    const outcome = await adapter().search(input({ question: `${QUESTION} `.repeat(12) }));
    expect(outcome.diagnostics).toBe("ok");
    expect(seen.map((call) => call.path)).toEqual(["/rest/v1/rpc/search_corpus_v1"]);
  });

  it("a long question that finds nothing is no evidence, not a failure: the exact lane was skipped, not broken", async () => {
    scripted = { search_corpus_v1: emptyResult("no_accessible_evidence") };
    const outcome = await adapter().search(input({ question: `${QUESTION} `.repeat(12) }));
    expect(outcome).toMatchObject({ packs: [], diagnostics: "no_accessible_evidence" });
    expect(seen.map((call) => call.path)).toEqual(["/rest/v1/rpc/search_corpus_v1"]);
  });

  it("over 2,000 characters is refused before anything is dialled, and is not shortened", async () => {
    await expect(adapter().search(input({ question: "x".repeat(2001) }))).resolves.toMatchObject({
      packs: [],
      diagnostics: "backend_failure",
    });
    expect(seen).toHaveLength(0);
  });
});
