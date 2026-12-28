import { describe, expect, it } from "vitest";

import { MAX_SEARCH_CHARS, PassagesAnswer, SearchAnswer } from "@/components/evals/evidence-passages";
import type { ChatSessionRead } from "@/platform/chat/http";
import { contextFor } from "@/platform/chat/chat-fixtures";
import { brokenOff } from "@/platform/identity/request-fixtures";
import type { FetchImpl } from "@/platform/tenancy/tenant-rpc";

import { POST } from "./[caseId]/evidence/passages/route";
import { excerptOf, handlePassagesPost } from "./evidence-http";
import { CASE_ID, ORG, REVIEWER, VERSION_ID, detailRow } from "./review-fixtures";

// The real RPC clients and the real query planner; only the database behind PostgREST is faked.

const ORIGIN = "https://company1.terraoi.app";
const TOKEN = `e30.${Buffer.from(JSON.stringify({ sub: REVIEWER }), "utf8").toString("base64url")}.c2ln`;
const CHUNK = "81000000-0000-4000-8000-000000000004";
const TEXT = "Before any flight, confirm the compass calibration is current.";

type Reply = { status?: number; body: unknown };

const expert = (overrides: Record<string, unknown> = {}) => ({
  expert_key: "uav-expert",
  expert_version: "1",
  service_key: "uav-compliance",
  // Cases are reviewed before their expert is published.
  status: "registered",
  ...overrides,
});
const hit = (overrides: Record<string, unknown> = {}) => ({
  o_organisation_id: ORG,
  o_collection_id: "51000000-0000-4000-8000-000000000001",
  o_project_id: null,
  o_source_id: "61000000-0000-4000-8000-000000000001",
  o_source_version_id: VERSION_ID,
  o_chunk_id: CHUNK,
  o_chunk_index: 3,
  o_body_text: TEXT,
  o_locator: { page: 12, section: "3.2.1" },
  o_data_class: "internal",
  o_content_hash: null,
  o_published_at: null,
  o_service_key: "uav-compliance",
  o_authority: "unclassified",
  o_saved_answer: false,
  o_match_kind: "body_phrase",
  o_rank: 1,
  ...overrides,
});
const diagnostics = (status: string) => ({
  schema_version: 1,
  result_status: status,
  retrieval_mode: "lexical_only",
  coverage: { collections_visible: 1, source_versions_visible: 1, chunks_visible: 1, chunks_with_vectors: 0 },
  filters: { collections_narrowed: false, project_applied: false, authority_filters_applied: false },
  limits: { limit: 12, returned: 0, truncated: false },
  signals: { coverage_unknown: false, historical_gap: false, index_unavailable: true, max_data_class: null },
});
const noWords = [
  { o_result_status: "no_accessible_evidence", o_evidence_kind: "diagnostics", o_diagnostics: diagnostics("no_accessible_evidence") },
];
const byWords = [
  {
    ...hit(),
    o_result_status: "ok",
    o_evidence_kind: "chunk",
    o_index_generation: 1,
    o_lane: "lexical",
    o_lexical_rank: 1,
    o_vector_rank: null,
    o_exact_match: false,
    o_rrf_score: 0.016,
    o_diagnostics: diagnostics("ok"),
  },
];
const chunkRow = (index: number) => ({
  o_file_name: "synthetic-manual.pdf",
  o_version_number: 2,
  o_chunk_id: `81000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  o_chunk_index: index,
  o_next_index: index + 1,
  o_locator: { page: 12, section: "3.2.1" },
  o_body_text: TEXT,
  o_data_class: "internal",
});

function setup(replies: Record<string, Reply> = {}, session?: ChatSessionRead) {
  const calls: { rpc: string; body: Record<string, unknown>; authorization: string | undefined }[] = [];
  const all: Record<string, Reply> = {
    get_eval_case_review_v2: { body: [detailRow()] },
    list_authorized_experts_v1: { body: [expert()] },
    exact_lookup_v1: { body: [hit()] },
    search_corpus_v1: { body: noWords },
    read_eval_source_chunks_v1: { body: [chunkRow(4), chunkRow(5)] },
    ...replies,
  };
  const fetchImpl: FetchImpl = async (input, init) => {
    const rpc = input.split("/rpc/")[1] ?? "";
    calls.push({
      rpc,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      authorization: (init?.headers as Record<string, string>).authorization,
    });
    const reply = all[rpc] ?? { status: 404, body: null };
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  };
  const post = async (body: unknown, options: { headers?: Record<string, string>; caseId?: string; broken?: boolean } = {}) => {
    const request = new Request(`${ORIGIN}/evals/${CASE_ID}/evidence/passages`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json", ...options.headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    const response = await handlePassagesPost(options.broken ? await brokenOff(request) : request, options.caseId ?? CASE_ID, {
      session: async () => session ?? { ok: true, context: contextFor({ userId: REVIEWER }), accessToken: TOKEN },
      rpc: { postgrestBaseUrl: "http://127.0.0.1:1", publishableKey: "synthetic-publishable-key", fetchImpl },
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { post, calls, sent: (rpc: string) => calls.filter((call) => call.rpc === rpc) };
}

const SEARCH = { action: "search", words: "compass calibration" };
const OPEN = { action: "open", sourceVersionId: VERSION_ID, start: { chunkId: CHUNK } };

describe("POST /evals/[caseId]/evidence/passages, search", () => {
  it("finds a phrase as the signed-in user, in the service of the case's expert", async () => {
    const h = setup();
    const { status, body } = await h.post(SEARCH);
    expect(status).toBe(200);
    expect(SearchAnswer.parse(body)).toEqual({
      hits: [
        { sourceVersionId: VERSION_ID, chunkId: CHUNK, page: 12, section: "3.2.1", table: null, excerpt: TEXT, dataClass: "internal", byFileName: false },
      ],
      more: false,
      narrowed: true,
    });
    expect(h.sent("exact_lookup_v1")).toEqual([
      {
        rpc: "exact_lookup_v1",
        body: expect.objectContaining({ p_organisation_id: ORG, p_identifier: "compass calibration", p_service_keys: ["uav-compliance"] }),
        authorization: `Bearer ${TOKEN}`,
      },
    ]);
    expect(h.sent("search_corpus_v1")).toEqual([]);
  });

  it("searches by words when no phrase matches, without a query vector", async () => {
    const h = setup({ exact_lookup_v1: { body: [] }, search_corpus_v1: { body: byWords } });
    const { body } = await h.post(SEARCH);
    expect(SearchAnswer.parse(body).hits).toHaveLength(1);
    expect(h.sent("search_corpus_v1")[0]?.body).toMatchObject({ p_service_keys: ["uav-compliance"], p_query_embedding: null });
  });

  it("says when nothing was found, when the list is full, and when a file name matched", async () => {
    const none = await setup({ exact_lookup_v1: { body: [] } }).post(SEARCH);
    expect(none).toEqual({ status: 200, body: { hits: [], more: false, narrowed: true } });

    const rows = Array.from({ length: 12 }, (_, i) => hit({ o_rank: i + 1, o_match_kind: "filename" }));
    const full = SearchAnswer.parse((await setup({ exact_lookup_v1: { body: rows } }).post(SEARCH)).body);
    expect(full.more).toBe(true);
    expect(full.hits[0]?.byFileName).toBe(true);
  });

  it("searches all the reviewer may read, and says so, when the expert's service is not known", async () => {
    const h = setup({ list_authorized_experts_v1: { body: [expert({ expert_key: "gpr-expert", service_key: "gpr" })] } });
    expect(SearchAnswer.parse((await h.post(SEARCH)).body).narrowed).toBe(false);
    expect(h.sent("exact_lookup_v1")[0]?.body).toMatchObject({ p_service_keys: [] });
  });

  it.each([
    ["the expert list fails", { list_authorized_experts_v1: { status: 500, body: null } }],
    ["both searches fail", { exact_lookup_v1: { status: 500, body: null }, search_corpus_v1: { status: 500, body: null } }],
    ["the phrase search fails and the words find nothing", { exact_lookup_v1: { status: 500, body: null } }],
    ["the word search fails", { exact_lookup_v1: { body: [] }, search_corpus_v1: { status: 500, body: null } }],
    ["the case read fails", { get_eval_case_review_v2: { status: 500, body: null } }],
  ])("never reports an outage as nothing found: %s", async (_what, replies: Record<string, Reply>) => {
    expect(await setup(replies).post(SEARCH)).toMatchObject({ status: 503, body: { ok: false, error: "unavailable" } });
  });

  it("does not search for a case this member cannot review", async () => {
    const h = setup({ get_eval_case_review_v2: { body: [] } });
    expect(await h.post(SEARCH)).toMatchObject({ status: 404, body: { error: "not_available" } });
    expect(h.sent("exact_lookup_v1")).toEqual([]);
    expect(await h.post(SEARCH, { caseId: "nope" })).toMatchObject({ status: 404, body: { error: "not_available" } });
  });

  it("answers a member who lost access with 403", async () => {
    const refused = { status: 403, body: { code: "28000", message: "internal detail" } };
    const { status, body } = await setup({ exact_lookup_v1: refused }).post(SEARCH);
    expect(status).toBe(403);
    expect(JSON.stringify(body)).not.toContain("internal detail");
  });
});

describe("POST /evals/[caseId]/evidence/passages, open", () => {
  it("opens a document at a passage, and returns whole passages", async () => {
    const h = setup();
    const { status, body } = await h.post(OPEN);
    expect(status).toBe(200);
    const answer = PassagesAnswer.parse(body);
    expect(answer).toMatchObject({ fileName: "synthetic-manual.pdf", versionNumber: 2 });
    expect(answer.passages.map((passage) => passage.text)).toEqual([TEXT, TEXT]);
    expect(h.calls.map((call) => call.rpc)).toEqual(["read_eval_source_chunks_v1"]);
    expect(h.calls[0]?.body).toMatchObject({ p_organisation_id: ORG, p_source_version_id: VERSION_ID, p_chunk_id: CHUNK });
  });

  it.each([
    [{ page: 12 }, { p_page: 12, p_from_index: null, p_chunk_id: null }],
    [{ fromIndex: 25 }, { p_page: null, p_from_index: 25, p_chunk_id: null }],
  ])("opens at %j", async (start, sent) => {
    const h = setup();
    expect((await h.post({ ...OPEN, start })).status).toBe(200);
    expect(h.calls[0]?.body).toMatchObject(sent);
  });

  it("gives one answer for a document that is unknown, withheld or replaced, and for a place past its end", async () => {
    const h = setup({ read_eval_source_chunks_v1: { body: [] } });
    expect(await h.post(OPEN)).toMatchObject({ status: 404, body: { error: "passage_unavailable" } });
  });

  it("reports an outage and lost access", async () => {
    expect((await setup({ read_eval_source_chunks_v1: { status: 500, body: null } }).post(OPEN)).status).toBe(503);
    const refused = { status: 403, body: { code: "28000", message: "x" } };
    expect((await setup({ read_eval_source_chunks_v1: refused }).post(OPEN)).status).toBe(403);
  });
});

describe("POST /evals/[caseId]/evidence/passages, what it refuses before any read", () => {
  it.each([
    ["no words", { ...SEARCH, words: "  " }],
    ["too many characters", { ...SEARCH, words: "x".repeat(MAX_SEARCH_CHARS + 1) }],
    ["a named organisation", { ...SEARCH, organisationId: ORG }],
    ["a named service", { ...SEARCH, serviceKey: "gpr" }],
    ["two places to start", { ...OPEN, start: { page: 1, fromIndex: 0 } }],
    ["page 0", { ...OPEN, start: { page: 0 } }],
    ["a version that is no id", { ...OPEN, sourceVersionId: "nope" }],
    ["an unknown action", { action: "approve" }],
    ["no JSON", "{"],
  ])("%s", async (_what, body) => {
    const h = setup();
    expect(await h.post(body)).toMatchObject({ status: 422, body: { ok: false, error: "invalid" } });
    expect(h.calls).toEqual([]);
  });

  it("another origin, another content type, a body too large and one that breaks off", async () => {
    const h = setup();
    expect((await h.post(SEARCH, { headers: { origin: "https://company2.terraoi.app" } })).status).toBe(403);
    expect((await h.post(SEARCH, { headers: { "content-type": "text/plain" } })).status).toBe(415);
    expect((await h.post({ ...SEARCH, words: "x".repeat(20_000) })).status).toBe(413);
    expect((await h.post(SEARCH, { broken: true })).status).toBe(400);
    expect(h.calls).toEqual([]);
  });

  it.each([
    ["no_session", 401],
    ["membership_not_active", 403],
    ["backend_failure", 503],
  ] as const)("a session that is %s", async (reason, status) => {
    const h = setup({}, { ok: false, reason });
    expect((await h.post(SEARCH)).status).toBe(status);
    expect(h.calls).toEqual([]);
  });

  it("a session without a token", async () => {
    const h = setup({}, { ok: true, context: contextFor(), accessToken: null });
    expect((await h.post(OPEN)).status).toBe(503);
  });

  it("a request to the route itself without a session store", async () => {
    const request = new Request(`${ORIGIN}/evals/${CASE_ID}/evidence/passages`, { method: "POST", body: "{}" });
    expect((await POST(request, { params: Promise.resolve({ caseId: CASE_ID }) })).status).toBe(403);
  });
});

describe("excerptOf", () => {
  const long = `${"a ".repeat(400)}Compass Calibration${" b".repeat(400)}`;
  it("shows the phrase in its place, in any case, or else the start", () => {
    expect(excerptOf(long, "compass calibration")).toContain("Compass Calibration");
    expect(excerptOf(long, "compass calibration")).toMatch(/^….*…$/);
    expect(excerptOf(long, "battery")).toMatch(/^a a .*…$/);
    expect(excerptOf("Short text.", "battery")).toBe("Short text.");
  });
  it("finds one of the words when the phrase is not there", () => {
    expect(excerptOf(long, "check calibration")).toContain("Calibration");
  });
  it("cuts no character in half", () => {
    const icons = "\u{1F6E1}".repeat(400);
    expect(excerptOf(`${icons}key${icons}`, "key")).not.toMatch(/\p{Surrogate}/u);
    expect(excerptOf(`a${icons}key${icons}`, "key")).not.toMatch(/\p{Surrogate}/u);
  });
});
