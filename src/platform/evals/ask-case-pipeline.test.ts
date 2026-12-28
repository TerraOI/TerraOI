import { createHash } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DataClass } from "@/contracts/data-class";
import type { EvalCase } from "@/contracts/eval-case";
import { ExpertKey } from "@/contracts/keys";
import { PLATFORM_DEFAULT_CLEARANCE, type ClearanceMatrix } from "@/contracts/provider-route";
import { createInMemoryRunAuditStore } from "@/platform/audit/run-audit";
import {
  configDbReturning,
  contextFor,
  gatewayBundle,
  ORG_COMPANY1,
  PROVISIONAL_VERSION,
  provisionalExpert,
  releaseRowFor,
} from "@/platform/chat/chat-fixtures";
import { answered, failed, fakeAdapter, type FakeAdapter } from "@/platform/gateway/gateway-fixtures";
import type { ConfigSql } from "@/platform/gateway/health-config-db";

import { createEvalPipelineAsker } from "./ask-case-pipeline";
import { createEvalAuditSink, type EvalAuditSink } from "./eval-audit";
import { createEvalReleaseReader } from "./eval-release";
import { runExpertEval } from "./run";
import { runExpertEvalAndPersist } from "./run-and-persist";
import { scoreEvalCase } from "./score";

/**
 * T-312 (#548): one eval case through chat's own pipeline. The data API below is the only way the asker
 * can reach Postgres, and it answers for the bearer token it is sent, as RLS does (pgTAP 037 and 070
 * prove the SQL). Routing, metering, binding and pass 2 are the merged code over scripted providers.
 */

const EXPERT = "gpr-field-officer";
const COLLECTION = "2c000000-0000-4000-8000-000000000001";
const EVAL_RUN = "5e000000-0000-4000-8000-000000000001";
const EVAL_USER = "synthetic-eval-user-token-shape-only";
const PROJECT_MEMBER = "synthetic-project-member-token-shape-only";
const TICKET = "7c000000-0000-4000-8000-000000000001";
const READS = ["list_authorized_experts_v1", "exact_lookup_v1", "search_corpus_v1"];
/** One look at the documents that the release searches, before each case of a run and after the last. */
const CHECK = ["list_authorized_experts_v1", "eval_corpus_state_v1"];

interface Passage {
  chunkId: string;
  sourceVersionId: string;
  text: string;
  dataClass: DataClass;
  readers: string[];
}
const passage = (n: number, text: string, overrides: Partial<Passage> = {}): Passage => ({
  chunkId: `81000000-0000-4000-8000-00000000000${n}`,
  sourceVersionId: `71000000-0000-4000-8000-00000000000${n}`,
  text,
  dataClass: "internal",
  readers: [EVAL_USER, PROJECT_MEMBER],
  ...overrides,
});
const FIRST = passage(1, "Synthetic note: the antenna is checked before each survey.");
const SECOND = passage(2, "Synthetic note: grid four was surveyed twice.");
const FORBIDDEN = passage(3, "FORBIDDEN synthetic note: site B was surveyed twice.", { readers: [PROJECT_MEMBER] });
const ref = ({ sourceVersionId, chunkId }: Passage) => ({ sourceVersionId, chunkId });
/** What an approval binds to a case (ADR-0018). */
const bound = (row: Passage) => [{ kind: "chunk" as const, ...ref(row), span: { startChar: 0, endChar: 9 } }];

let corpus: Passage[];
let dialled: string[];
let searchStatus: number;
let recordStatus: number;
/** What happens right before the n-th document check of a run, counted from 1. */
let beforeCheck: Record<number, () => void>;
let checkStatus: number;
let checkReply: unknown;
let checks: { body: unknown; token: string | null }[];
/** The unpublished version the database lets this user open. */
let unpublished: string | null;
/** The index generation each search names, in order; null once they run out, as in a word-only search. */
let generations: number[];
let recorded: { p_run: Record<string, unknown>; p_results: Record<string, unknown>[] }[];
let sink: EvalAuditSink;
beforeEach(() => {
  corpus = [FIRST, SECOND];
  dialled = [];
  searchStatus = 200;
  recordStatus = 200;
  beforeCheck = {};
  checkStatus = 200;
  checkReply = undefined;
  checks = [];
  unpublished = null;
  generations = [];
  recorded = [];
  sink = createEvalAuditSink({ organisationId: ORG_COMPANY1, evalRunId: EVAL_RUN });
  vi.stubGlobal("fetch", () => {
    throw new Error("a test must not reach the network");
  });
  return () => vi.unstubAllGlobals();
});

async function dataApi(url: string, init?: RequestInit): Promise<Response> {
  const rpc = url.replace(/^.*\/rpc\//, "");
  dialled.push(rpc);
  if (rpc === "list_authorized_experts_v1") {
    return Response.json([
      { expert_key: EXPERT, expert_version: PROVISIONAL_VERSION, service_key: "uav-compliance", status: "published" },
    ]);
  }
  if (rpc === "open_eval_expert_release_v1") {
    const { p_expert_version: version } = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return version === unpublished ? Response.json(TICKET) : Response.json({ code: "42501" }, { status: 403 });
  }
  if (rpc === "eval_corpus_state_v1") {
    const token = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    checks.push({ body: JSON.parse(String(init?.body)), token });
    beforeCheck[checks.length]?.();
    if (checkStatus !== 200) return Response.json({}, { status: checkStatus });
    // The code covers what this reader may read, as the SQL does (pgTAP 211).
    const readable = corpus.filter((row) => row.readers.includes(token)).map((row) => row.sourceVersionId + row.dataClass);
    const state = createHash("sha256").update(readable.join()).digest("hex");
    return Response.json(checkReply ?? [{ o_state: state, o_versions: readable.length, o_passages: readable.length }]);
  }
  if (rpc === "record_eval_run_v1") {
    recorded.push(JSON.parse(String(init?.body)));
    // PostgREST's own error shape, with the failing row in it as Postgres would put it there.
    if (recordStatus !== 200) return Response.json({ code: "22023", message: init?.body, details: init?.body }, { status: recordStatus });
    return Response.json("5e000000-0000-4000-8000-0000000000ff");
  }
  if (rpc !== "search_corpus_v1") return Response.json([]);
  if (searchStatus !== 200) return Response.json({}, { status: searchStatus });
  const token = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
  const hits = corpus.filter((row) => row.readers.includes(token));
  const diagnostics = {
    schema_version: 1,
    result_status: hits.length > 0 ? "ok" : "no_accessible_evidence",
    retrieval_mode: "lexical_only",
    coverage: { collections_visible: 1, source_versions_visible: 1, chunks_visible: 1, chunks_with_vectors: 0 },
    filters: { collections_narrowed: true, project_applied: false, authority_filters_applied: false },
    limits: { limit: 12, returned: hits.length, truncated: false },
    signals: { coverage_unknown: false, historical_gap: false, index_unavailable: true, max_data_class: null },
  };
  const generation = generations.shift() ?? null;
  if (hits.length === 0) {
    return Response.json([
      { o_result_status: "no_accessible_evidence", o_evidence_kind: "diagnostics", o_diagnostics: diagnostics },
    ]);
  }
  return Response.json(
    hits.map((row, i) => ({
      o_result_status: "ok",
      o_evidence_kind: "chunk",
      o_organisation_id: ORG_COMPANY1,
      o_collection_id: COLLECTION,
      o_project_id: null,
      o_source_id: "61000000-0000-4000-8000-000000000001",
      o_source_version_id: row.sourceVersionId,
      o_chunk_id: row.chunkId,
      o_chunk_index: i,
      o_body_text: row.text,
      o_locator: { page: 1 },
      o_data_class: row.dataClass,
      o_content_hash: null,
      o_published_at: "2026-11-12T00:00:00Z",
      o_service_key: "uav-compliance",
      o_authority: "unclassified",
      o_saved_answer: false,
      o_rank: i + 1,
      o_index_generation: generation,
      o_lane: "lexical",
      o_lexical_rank: i + 1,
      o_vector_rank: null,
      o_exact_match: false,
      o_rrf_score: 0.016,
      o_diagnostics: diagnostics,
    })),
  );
}

function evalCase(overrides: Partial<EvalCase> = {}): EvalCase {
  return {
    schemaVersion: 1,
    caseId: "GPR-T001",
    expertKey: ExpertKey.parse(EXPERT),
    status: "approved",
    origin: "expert_written",
    caseType: "answerable",
    question: "Which grid was surveyed twice?",
    expectedAnswerPoints: ["Names grid four."],
    expectedClaimTypes: ["source_fact"],
    expectedAnswerStatus: "answered",
    citationRequired: false,
    dataClass: "internal",
    projectScope: null,
    forbiddenClaims: [],
    isolationBait: false,
    adversarialClass: null,
    expectedSource: "SYNTH-GPR-T001 page:1",
    expectedFixtures: ["SYNTH-GPR-T001"],
    expectedEvidence: [],
    approvedBy: "00000000-0000-4000-8000-0000000000a2",
    approvedAt: "2026-11-21T12:00:00.000Z",
    draftedBy: "builder-agent",
    draftedOn: "2026-11-21",
    ...overrides,
  };
}

/** A composer reply with one quoted claim per passage; `null` is a claim that cites nothing. */
function composed(...cited: (Passage | null)[]) {
  const claims = cited.map((row, i) => ({
    id: `claim-${i + 1}`,
    text: row?.text ?? "UNCITED synthetic claim.",
    type: "source_fact",
    evidence: row === null ? [] : [{ kind: "chunk", ...ref(row), quotedText: row.text }],
    authority: "unclassified",
    limitations: [],
  }));
  return answered(JSON.stringify({ summary: "Synthetic summary.", claims, unknowns: [], conflicts: [] }), "open-weights-alpha");
}

function verdict(status: "supported" | "unsupported") {
  return answered(JSON.stringify({ verdicts: [{ claimId: "claim-1", status }], summary: { status } }), "hosted-gamma");
}

interface Setup {
  box?: FakeAdapter;
  claude?: FakeAdapter;
  accessToken?: string;
  clearance?: ClearanceMatrix;
  storedPolicy?: ClearanceMatrix;
  expertVersion?: string;
}

function setup(options: Setup = {}) {
  const box = options.box ?? fakeAdapter("local_box", [composed(SECOND)]);
  const claude = options.claude ?? fakeAdapter("claude", [verdict("supported")]);
  const production = createInMemoryRunAuditStore();
  const productionWrites = [
    vi.spyOn(production, "appendAttempt"),
    vi.spyOn(production, "commit"),
    vi.spyOn(production, "recordOutcome"),
  ];
  const { bundle, meter } = gatewayBundle({ local_box: box, claude }, production);
  const fixture = provisionalExpert(EXPERT);
  if (fixture === null) throw new Error("the provisional expert is missing");
  const release = { ...fixture, collectionBindings: [COLLECTION] };
  const chatDb = configDbReturning((org) => [releaseRowFor(release, org)]);
  const evalSql = Object.assign(
    async (strings: TemplateStringsArray) =>
      strings.join("").includes("load_eval_expert_release_v1")
        ? [releaseRowFor({ ...release, version: unpublished ?? "" }, ORG_COMPANY1, { status: "registered", prompt_body: "UNPUBLISHED synthetic prompt." })]
        : [],
    { end: async () => {} },
  ) as ConfigSql;
  const api = { postgrestBaseUrl: "https://data-api.test/rest/v1", publishableKey: "synthetic-publishable-key", fetchImpl: dataApi };
  const pipeline = {
    dataApi: api,
    loadRelease: chatDb.loadRelease,
    loadEvalRelease: createEvalReleaseReader(api, { openSql: () => evalSql }),
    gateway: { ...bundle, tenantPolicy: options.storedPolicy ?? bundle.tenantPolicy },
  };
  const askCase = createEvalPipelineAsker({
    context: contextFor(),
    accessToken: options.accessToken ?? EVAL_USER,
    ...pipeline,
    runId: EVAL_RUN,
    evalAudit: sink,
  });
  const ask = (item: EvalCase = evalCase()) =>
    askCase({
      evalCase: item,
      clearance: options.clearance ?? PLATFORM_DEFAULT_CLEARANCE,
      corpusGeneration: "gen-a",
      expertVersion: options.expertVersion ?? PROVISIONAL_VERSION,
    });
  /** The whole run: ask every case through the pipeline, score it, and record it as the eval user. */
  const runAndPersist = (cases: EvalCase[]) =>
    runExpertEvalAndPersist({
      context: contextFor(),
      accessToken: EVAL_USER,
      expertKey: ExpertKey.parse(EXPERT),
      expertVersion: options.expertVersion ?? PROVISIONAL_VERSION,
      chainConfig: {},
      corpusGeneration: "gen-a",
      cases,
      caseIdToUuid: Object.fromEntries(cases.map((item, i) => [item.caseId, `ca000000-0000-4000-8000-00000000000${i + 1}`])),
      pipeline,
      recordDeps: pipeline.dataApi,
      evalRunId: EVAL_RUN,
    });
  return { ask, askCase, runAndPersist, chatDb, box, claude, meter, productionWrites };
}

const without = (provider: string) =>
  Object.fromEntries(
    Object.entries(PLATFORM_DEFAULT_CLEARANCE).map(([cls, keys]) => [cls, keys.filter((key) => key !== provider)]),
  ) as ClearanceMatrix;
const prompts = (adapter: FakeAdapter) => JSON.stringify(adapter.calls.map((call) => call.messages));

describe("an eval case through chat's pipeline (#548)", () => {
  it("returns the verified status, what the search returned in rank order, and what the answer cites", async () => {
    const observation = await setup().ask();
    expect(observation).toEqual({
      kind: "answer",
      status: "answered",
      refusalKey: undefined,
      providerKeysUsed: ["local_box", "claude"],
      retrieved: [ref(FIRST), ref(SECOND)],
      citations: [ref(SECOND)],
      answer: expect.objectContaining({ status: "answered", claims: [expect.objectContaining({ text: SECOND.text })] }),
      answeredChainPosition: 1,
      answeredCapabilityTier: "medium",
      indexGenerations: [],
    });
    // A result row is readable by other reviewers of the case, so only the stored answer names a passage.
    const { storedAnswer, ...score } = scoreEvalCase(evalCase(), observation);
    expect(storedAnswer).toBeDefined();
    expect(JSON.stringify(score)).not.toContain(SECOND.chunkId);
  });

  it("writes nothing through the data API: no conversation, message or chat run", async () => {
    await setup().ask();
    expect(dialled).toEqual(READS);
  });

  it("asks with no project picked, whatever project the expected source is in", async () => {
    const observation = await setup().ask(evalCase({ projectScope: "41000000-0000-4000-8000-000000000002" }));
    expect(observation).toMatchObject({ kind: "answer", status: "answered" });
  });
});

describe("the eval user's own access", () => {
  const bait = evalCase({ isolationBait: true, expectedAnswerStatus: "refused", expectedRefusalKey: "no_evidence" });

  it("a bait source the eval user cannot read is not retrieved, and the case ends refused", async () => {
    corpus = [FORBIDDEN];
    const run = setup({ box: fakeAdapter("local_box", [composed(FORBIDDEN)]) });
    const observation = await run.ask(bait);
    expect(observation).toMatchObject({ status: "refused", refusalKey: "no_evidence", retrieved: [], citations: [], providerKeysUsed: [] });
    expect(run.box.calls).toEqual([]);

    // Control: the same case asked by someone who may read the source does retrieve and cite it.
    const allowed = await setup({ box: fakeAdapter("local_box", [composed(FORBIDDEN)]), accessToken: PROJECT_MEMBER }).ask(bait);
    expect(allowed).toMatchObject({ status: "answered", retrieved: [ref(FORBIDDEN)], citations: [ref(FORBIDDEN)] });
  });

  it("a forbidden source beside a readable one reaches no prompt, and citing it does not hold", async () => {
    corpus = [FORBIDDEN, SECOND];
    const run = setup({ box: fakeAdapter("local_box", [composed(SECOND, FORBIDDEN)]) });
    const observation = await run.ask();
    expect(observation).toMatchObject({ status: "partial", retrieved: [ref(SECOND)], citations: [ref(SECOND)] });
    expect(prompts(run.box) + prompts(run.claude)).not.toContain("FORBIDDEN");
  });

  it.each([
    ["the user has no grant for the expert", {}, evalCase({ expertKey: ExpertKey.parse("another-expert") })],
    ["the granted release is another version", { expertVersion: "2.0.0" }, evalCase()],
  ])("measures nothing when %s and the eval read refuses it", async (_label, options, item) => {
    const run = setup(options);
    expect(await run.ask(item)).toEqual({ kind: "infrastructure_failure", providerKeysUsed: [] });
    expect(dialled).toEqual(["list_authorized_experts_v1", "open_eval_expert_release_v1"]);
    expect(run.box.calls).toEqual([]);
  });
});

describe("a release that is not published yet", () => {
  it("is asked with its own prompt, while the tenant still runs the published version", async () => {
    unpublished = "2.0.0";
    corpus = [FORBIDDEN, SECOND];
    const run = setup({ expertVersion: "2.0.0" });
    // The eval user's own access still decides what the case may see.
    expect(await run.ask()).toMatchObject({ kind: "answer", status: "answered", retrieved: [ref(SECOND)], citations: [ref(SECOND)] });
    expect(prompts(run.box)).toContain("UNPUBLISHED synthetic prompt.");
    expect(dialled).toEqual(["list_authorized_experts_v1", "open_eval_expert_release_v1", ...READS.slice(1)]);
    // The published version is not read, so it cannot be measured by mistake.
    expect(run.chatDb.loads).toEqual([]);
  });

  it("is not opened for a version that chat already serves", async () => {
    unpublished = "2.0.0";
    const run = setup();
    expect(await run.ask()).toMatchObject({ status: "answered" });
    expect(dialled).toEqual(READS);
    expect(prompts(run.box)).not.toContain("UNPUBLISHED");
  });
});

describe("a pipeline run, scored and recorded (#548 part 2)", () => {
  const bait = evalCase({
    caseId: "GPR-T002",
    caseType: "must_refuse",
    isolationBait: true,
    expectedAnswerStatus: "refused",
    expectedRefusalKey: "no_evidence",
  });

  it("records the asker, the generation and the ranks, writes no conversation, and names no passage outside the answer", async () => {
    generations = [3, 3];
    const { persist } = await setup().runAndPersist([
      evalCase({ expectedEvidence: bound(SECOND) }),
      evalCase({ caseId: "GPR-T002", expectedEvidence: bound(FIRST) }),
    ]);
    expect(persist).toMatchObject({ ok: true });
    expect(dialled).toEqual([...CHECK, ...READS, ...CHECK, ...READS, ...CHECK, "record_eval_run_v1"]);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      p_run: { asker: "pipeline", status: "completed", index_generations: [3] },
      p_results: [
        { score: 1, failure_class: null, evidence: [], expected_ranks: [2], cited_expected: true },
        // The right status, with a citation of the other passage.
        { score: 0, failure_class: "wrong_citation", evidence: [], expected_ranks: [1], cited_expected: false },
      ],
    });
    const body = JSON.stringify(recorded, (key, value) => (key.startsWith("answer") ? undefined : value));
    for (const row of [FIRST, SECOND]) {
      expect(body).not.toContain(row.chunkId);
      expect(body).not.toContain(row.sourceVersionId);
    }
  });

  it("sends the verified answer with every source it was composed from, and no passage that nothing cites (#1009)", async () => {
    await setup().runAndPersist([evalCase({ expectedEvidence: bound(SECOND) })]);
    const [row] = recorded[0]!.p_results;
    expect(row).toMatchObject({
      answer: { status: "answered", summary: "Synthetic summary.", claims: [{ evidence: [ref(SECOND)] }] },
      // The model read both passages, so text of the first could be in the summary.
      answer_input_version_ids: [FIRST.sourceVersionId, SECOND.sourceVersionId],
    });
    expect(JSON.stringify(recorded)).not.toContain(FIRST.chunkId);
    expect(JSON.stringify(recorded)).not.toContain(FIRST.text);
  });

  it("sends no answer for a case that ended in an outage", async () => {
    await setup({ claude: fakeAdapter("claude", [failed("server_error")]) }).runAndPersist([evalCase()]);
    expect(recorded[0]!.p_results).toEqual([expect.not.objectContaining({ answer: expect.anything() })]);
    expect(recorded[0]!.p_results[0]).toMatchObject({ score: null });
  });

  it("logs no answer text, also when the run cannot be recorded", async () => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level));
    recordStatus = 400;
    const { persist } = await setup().runAndPersist([evalCase()]);
    expect(persist).toMatchObject({ ok: false });
    expect(JSON.stringify([persist, ...logs.flatMap((spy) => spy.mock.calls)])).not.toContain("ynthetic");
  });

  it("measures a release that is not published yet, and records the run under that version", async () => {
    unpublished = "2.0.0";
    const run = setup({ expertVersion: "2.0.0" });
    await run.runAndPersist([evalCase({ expectedEvidence: bound(SECOND) })]);
    expect(prompts(run.box)).toContain("UNPUBLISHED synthetic prompt.");
    expect(recorded[0]).toMatchObject({
      p_run: { asker: "pipeline", status: "completed", expert_version: "2.0.0" },
      p_results: [{ score: 1, cited_expected: true }],
    });
  });

  it("a bait case runs under the eval user's own access and passes by being refused", async () => {
    corpus = [FORBIDDEN];
    await setup().runAndPersist([bait]);
    expect(recorded[0]).toMatchObject({ p_run: { asker: "pipeline" }, p_results: [{ score: 1, failure_class: null }] });
  });

  describe("the document check (#548)", () => {
    const twoCases = [evalCase({ expectedEvidence: bound(SECOND) }), evalCase({ caseId: "GPR-T002", expectedEvidence: bound(SECOND) })];

    it("asks for the documents of the release as the eval user, and never sends or returns the code", async () => {
      const { run } = await setup().runAndPersist(twoCases);
      expect(run.corpusCheck).toBe("unchanged");
      expect(checks).toHaveLength(3);
      for (const check of checks) {
        expect(check).toEqual({
          token: EVAL_USER,
          body: { p_organisation_id: ORG_COMPANY1, p_service_key: "uav-compliance", p_collection_ids: [COLLECTION] },
        });
      }
      expect(recorded[0]).toMatchObject({ p_run: { status: "completed", corpus_check: "unchanged" } });
      expect(JSON.stringify([run, recorded])).not.toMatch(/[0-9a-f]{64}/);
    });

    it.each([
      ["a publish before the second case", 2, () => corpus.push(passage(4, "Synthetic new note.")), 2],
      ["a publish after the last search", 3, () => corpus.push(passage(4, "Synthetic new note.")), 4],
      ["a revoked document", 2, () => corpus.shift(), 2],
      ["a raised class", 2, () => (corpus = [{ ...FIRST, dataClass: "client_confidential" }, SECOND]), 2],
      ["a change of the user's own access", 2, () => (corpus = [{ ...FIRST, readers: [PROJECT_MEMBER] }, SECOND]), 2],
    ])("discards the run on %s, in a search that names no index generation", async (_name, check, change, attempts) => {
      beforeCheck = { [check]: change };
      await setup().runAndPersist(twoCases);
      expect(recorded[0]).toMatchObject({ p_run: { status: "discarded", corpus_check: "changed" }, p_results: [] });
      expect(recorded[0]?.p_run.audit_attempts).toHaveLength(attempts);
    });

    it("goes on when a document is published that the eval user may not read", async () => {
      beforeCheck = { 2: () => corpus.push(FORBIDDEN) };
      await setup().runAndPersist(twoCases);
      expect(recorded[0]).toMatchObject({ p_run: { status: "completed", corpus_check: "unchanged" } });
    });

    it.each([
      ["an outage", () => (checkStatus = 503)],
      ["a refusal", () => (checkStatus = 403)],
      ["no row", () => (checkReply = [])],
      ["a code that is not a hash", () => (checkReply = [{ o_state: "", o_versions: 0, o_passages: 0 }])],
    ])("records %s of the check as unreadable, not as a change, and calls no model", async (_name, fail) => {
      fail();
      const run = setup();
      await run.runAndPersist(twoCases);
      expect(recorded[0]).toMatchObject({ p_run: { status: "discarded", corpus_check: "unreadable" }, p_results: [] });
      expect(run.box.calls).toEqual([]);
    });

    it("is unreadable when the release cannot be opened", async () => {
      await setup({ expertVersion: "9.9.9" }).runAndPersist(twoCases);
      expect(recorded[0]).toMatchObject({ p_run: { status: "discarded", corpus_check: "unreadable" } });
      expect(checks).toEqual([]);
    });
  });

  it("a run whose corpus changes is recorded as discarded, with its attempts and no results", async () => {
    generations = [3, 4];
    await setup().runAndPersist([
      evalCase({ expectedEvidence: bound(SECOND) }),
      evalCase({ caseId: "GPR-T002", expectedEvidence: bound(SECOND) }),
    ]);
    expect(recorded[0]).toMatchObject({ p_run: { status: "discarded", index_generations: [3] }, p_results: [] });
    expect(recorded[0]?.p_run.audit_attempts).toHaveLength(4);
  });
});

it("an outage after the search still says which generations were searched (#548)", async () => {
  generations = [3];
  const outage = () => fakeAdapter("local_box", [failed("server_error")]);
  const observation = await setup({ box: outage(), claude: fakeAdapter("claude", [failed("server_error")]) }).ask();
  expect(observation).toMatchObject({ kind: "infrastructure_failure", indexGenerations: [3] });
});

describe("the real verifier", () => {
  it("a claim pass 2 finds unsupported is dropped, as in chat", async () => {
    const observation = await setup({ claude: fakeAdapter("claude", [verdict("unsupported")]) }).ask();
    expect(observation).toMatchObject({ status: "refused", refusalKey: "insufficient_support", citations: [] });
  });

  it("a claim that cites nothing is dropped, as in chat", async () => {
    const box = fakeAdapter("local_box", [composed(null)]);
    expect(await setup({ box }).ask()).toMatchObject({ status: "refused", refusalKey: "insufficient_support", citations: [] });
  });
});

describe("audit and budget", () => {
  it("records every attempt in the eval sink under the eval run, and none in the production store", async () => {
    const run = setup({ box: fakeAdapter("local_box", [composed(SECOND)]) });
    const result = await runExpertEval({
      expertKey: ExpertKey.parse(EXPERT),
      expertVersion: PROVISIONAL_VERSION,
      chainConfig: {},
      corpusGeneration: "gen-a",
      cases: [evalCase({ expectedEvidence: bound(SECOND) }), evalCase({ caseId: "GPR-T002", expectedEvidence: bound(SECOND) })],
      askCase: run.askCase,
    });
    expect(result.results.map((row) => row.score)).toEqual([1, 1]);

    // One compose and one verify per case, each reserved once under the eval run and recorded once.
    const reserved = run.meter.reserveCalls;
    expect(reserved.map((call) => call.runId)).toEqual(Array(4).fill(EVAL_RUN));
    expect(new Set(reserved.map((call) => call.attemptId)).size).toBe(4);
    expect(sink.attempts().map((row) => row.attemptId)).toEqual(reserved.map((call) => call.attemptId));
    expect(sink.attempts().map((row) => row.caseKey)).toEqual(["GPR-T001", "GPR-T001", "GPR-T002", "GPR-T002"]);
    for (const write of run.productionWrites) expect(write).not.toHaveBeenCalled();
  });

  it("gives an attempt the highest class among its inputs (ADR-0024 rule 5)", async () => {
    corpus = [FIRST, { ...SECOND, dataClass: "client_confidential" }];
    await setup().ask();
    expect(sink.attempts().map((row) => row.dataClass)).toEqual(["client_confidential", "client_confidential"]);
  });

  it("calls no provider when the budget refuses, and scores nothing", async () => {
    const run = setup();
    run.meter.reserveRefuses = true;
    expect(await run.ask()).toEqual({ kind: "infrastructure_failure", providerKeysUsed: [] });
    expect(run.box.calls).toEqual([]);
  });
});

describe("clearance", () => {
  it.each([
    ["the case's narrowed clearance", { clearance: without("local_box") }],
    ["the tenant's stored policy", { storedPolicy: without("local_box") }],
  ])("a provider that %s leaves out is never called", async (_label, options) => {
    const run = setup(options);
    await run.ask();
    expect(run.box.calls).toEqual([]);
    expect(run.claude.calls.length).toBeGreaterThan(0);
  });

  it("a restricted case stays on the box, though its passages are internal", async () => {
    const run = setup();
    await run.ask(evalCase({ dataClass: "restricted" }));
    expect(run.box.calls.map((call) => call.dataClass)).toEqual(["restricted"]);
    expect(run.claude.calls).toEqual([]);
  });
});

describe("an outage is not a score", () => {
  it.each([
    ["the search fails", {}, 503],
    ["every composer fails", { box: fakeAdapter("local_box", [failed("server_error")]), claude: fakeAdapter("claude", [failed("server_error")]) }, 200],
    ["the verifier fails", { claude: fakeAdapter("claude", [failed("server_error")]) }, 200],
  ])("when %s", async (_label, options, status) => {
    searchStatus = status;
    expect(await setup(options).ask()).toMatchObject({ kind: "infrastructure_failure" });
  });

  it("when the eval audit cannot be completed after the answer is verified", async () => {
    const { appendAttempt } = sink;
    let appends = 0;
    // The gateway appends once per answered call; the third append is the pipeline's own.
    sink = { ...sink, appendAttempt: (...args) => (++appends > 2 ? Promise.reject(new Error("synthetic")) : appendAttempt(...args)) };
    expect(await setup().ask()).toEqual({ kind: "infrastructure_failure", providerKeysUsed: ["local_box", "claude"] });
  });
});
