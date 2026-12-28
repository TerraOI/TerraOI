import { beforeEach, describe, expect, it, vi } from "vitest";

import type { EvalCase } from "@/contracts/eval-case";
import { ExpertKey } from "@/contracts/keys";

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
import { answered, failed, fakeAdapter } from "@/platform/gateway/gateway-fixtures";

import { runLiveEvalExperts, type LiveEvalExpert } from "./live-eval-runner";

const TOKEN = "synthetic-eval-user-token-shape-only";
const COLLECTION = "2c000000-0000-4000-8000-000000000001";
const TEXT = "Synthetic note: grid four was surveyed twice.";
const versionOf = (n: number) => `71000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
const chunkOf = (n: number) => `81000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
/** The answer cites the first passage of the results. */
const cite = { kind: "chunk", sourceVersionId: versionOf(1), chunkId: chunkOf(1) };

let recorded: { p_run: Record<string, unknown>; p_results: Record<string, unknown>[] }[];
let recordStatus: number;
/** What each read of the documents answers, in order. The last one repeats; null is a failed read. */
let states: (string | null)[];
let generations: number[];
beforeEach(() => {
  recorded = [];
  recordStatus = 200;
  states = ["a"];
  generations = [];
  vi.stubGlobal("fetch", () => {
    throw new Error("a test must not reach the network");
  });
  return () => vi.unstubAllGlobals();
});

/** Twelve passages, best first, for every search. */
function searchRows() {
  const generation = generations.shift() ?? null;
  const diagnostics = {
    schema_version: 1,
    result_status: "ok",
    retrieval_mode: "lexical_only",
    coverage: { collections_visible: 1, source_versions_visible: 12, chunks_visible: 12, chunks_with_vectors: 0 },
    filters: { collections_narrowed: true, project_applied: false, authority_filters_applied: false },
    limits: { limit: 12, returned: 12, truncated: false },
    signals: { coverage_unknown: false, historical_gap: false, index_unavailable: true, max_data_class: null },
  };
  return Array.from({ length: 12 }, (_, i) => ({
    o_result_status: "ok",
    o_evidence_kind: "chunk",
    o_organisation_id: ORG_COMPANY1,
    o_collection_id: COLLECTION,
    o_project_id: null,
    o_source_id: "61000000-0000-4000-8000-000000000001",
    o_source_version_id: versionOf(i + 1),
    o_chunk_id: chunkOf(i + 1),
    o_chunk_index: i,
    o_body_text: TEXT,
    o_locator: { page: 1 },
    o_data_class: "internal",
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
  }));
}

async function dataApi(url: string, init?: RequestInit): Promise<Response> {
  const rpc = url.replace(/^.*\/rpc\//, "");
  expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
  switch (rpc) {
    case "list_authorized_experts_v1":
      return Response.json(
        ["uav-expert", "gpr-expert"].map((key) => ({
          expert_key: key, expert_version: PROVISIONAL_VERSION, service_key: "uav-compliance", status: "published",
        })),
      );
    case "eval_corpus_state_v1": {
      const state = states.length > 1 ? states.shift() : states[0];
      if (state === null) return Response.json({}, { status: 500 });
      return Response.json([{ o_state: String(state).repeat(64), o_versions: 12, o_passages: 12 }]);
    }
    case "search_corpus_v1":
      return Response.json(searchRows());
    case "record_eval_run_v1":
      recorded.push(JSON.parse(String(init?.body)));
      if (recordStatus !== 200) return Response.json({}, { status: recordStatus });
      return Response.json(`5e000000-0000-4000-8000-0000000000f${recorded.length}`);
    default:
      return Response.json([]);
  }
}

/** One approved case. Its expected passages are named by their place in the search results; 99 is never found. */
function evalCase(expertKey: string, caseId: string, places: number[], overrides: Partial<EvalCase> = {}): EvalCase {
  return {
    schemaVersion: 1,
    caseId,
    expertKey: ExpertKey.parse(expertKey),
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
    expectedEvidence: places.map((n) => ({
      kind: "chunk", sourceVersionId: versionOf(n), chunkId: chunkOf(n), span: { startChar: 0, endChar: 9 },
    })),
    approvedBy: "00000000-0000-4000-8000-0000000000a2",
    approvedAt: "2026-11-21T12:00:00.000Z",
    draftedBy: "builder-agent",
    draftedOn: "2026-11-21",
    ...overrides,
  };
}

function expert(key: string, cases: EvalCase[], run = "1"): LiveEvalExpert {
  return {
    expertKey: ExpertKey.parse(key),
    expertVersion: PROVISIONAL_VERSION,
    chainConfig: {},
    corpusGeneration: "gen-live",
    cases,
    caseIdToUuid: Object.fromEntries(cases.map((c, i) => [c.caseId, `ca000000-0000-4000-8000-00000000000${i + 1}`])),
    evalRunId: `2b1c6f0e-4a5d-4e33-9b0e-7c2f1a5d8e0${run}`,
  };
}
const uav = (...cases: EvalCase[]) => expert("uav-expert", cases);

function setup(providerFails = false) {
  const reply = answered(
    JSON.stringify({
      summary: "Synthetic summary.",
      claims: [{ id: "claim-1", text: TEXT, type: "source_fact", evidence: [{ ...cite, quotedText: TEXT }], authority: "unclassified", limitations: [] }],
      unknowns: [],
      conflicts: [],
    }),
    "open-weights-alpha",
  );
  const verdict = answered(
    JSON.stringify({ verdicts: [{ claimId: "claim-1", status: "supported" }], summary: { status: "supported" } }),
    "hosted-gamma",
  );
  const box = fakeAdapter("local_box", providerFails ? Array(4).fill(failed("server_error")) : Array(4).fill(reply));
  const production = createInMemoryRunAuditStore();
  const productionWrite = vi.spyOn(production, "appendAttempt");
  const { bundle } = gatewayBundle({ local_box: box, claude: fakeAdapter("claude", Array(4).fill(verdict)) }, production);
  const definition = provisionalExpert("gpr-field-officer");
  if (definition === null) throw new Error("the provisional expert is missing");
  const releases = configDbReturning((org, key) => [
    releaseRowFor(
      {
        ...definition,
        key: ExpertKey.parse(key),
        collectionBindings: [COLLECTION],
        // As the seeded experts: all twelve results are read. With fewer, the answer is only `partial`.
        limits: { ...definition.limits, evidenceChunks: 12 },
      },
      org,
    ),
  ]);
  const api = { postgrestBaseUrl: "https://data-api.test/rest/v1", publishableKey: "synthetic-publishable-key", fetchImpl: dataApi };
  const run = (...experts: LiveEvalExpert[]) =>
    runLiveEvalExperts({
      context: contextFor(),
      accessToken: TOKEN,
      pipeline: { dataApi: api, loadRelease: releases.loadRelease, loadEvalRelease: null, gateway: bundle },
      experts,
      recordDeps: api,
    });
  return { run, box, productionWrite };
}

const checkOf = (rows: Awaited<ReturnType<typeof runLiveEvalExperts>>, id: string) => rows[0]?.checks.find((c) => c.id === id);

describe("runLiveEvalExperts (#474)", () => {
  it("runs each expert once through chat's pipeline and records both, with the eval audit only", async () => {
    const { run, productionWrite } = setup();
    const rows = await run(
      uav(evalCase("uav-expert", "UAV-E001", [1])),
      expert("gpr-expert", [evalCase("gpr-expert", "GPR-E001", [1])], "2"),
    );
    expect(rows.map((row) => row.expertKey)).toEqual(["uav-expert", "gpr-expert"]);
    expect(recorded.map(({ p_run }) => p_run)).toMatchObject([
      { expert_key: "uav-expert", asker: "pipeline", status: "completed", corpus_check: "unchanged" },
      { expert_key: "gpr-expert", asker: "pipeline", status: "completed", corpus_check: "unchanged" },
    ]);
    expect(recorded.map(({ p_results }) => p_results[0])).toMatchObject([{ score: 1 }, { score: 1 }]);
    expect(recorded.every(({ p_run }) => (p_run.audit_attempts as unknown[]).length > 0)).toBe(true);
    expect(rows.every((row) => row.persisted)).toBe(true);
    expect(productionWrite).not.toHaveBeenCalled();
  });

  it("reports Recall@10 as the average share of each case's passages in the first ten results", async () => {
    // 1 of 2 found (rank 11 does not count), then 1 of 1.
    const rows = await setup().run(uav(evalCase("uav-expert", "UAV-E001", [1, 11]), evalCase("uav-expert", "UAV-E002", [10])));
    expect(checkOf(rows, "recall_at_10")).toMatchObject({ actual: "75.0%", passed: false });
  });

  it("counts a passage that was not found as missed, and leaves pilot cases out", async () => {
    const pilot = evalCase("uav-expert", "UAV-P001", [99], { origin: "pilot" });
    const found = evalCase("uav-expert", "UAV-E001", [1]);
    expect(checkOf(await setup().run(uav(found, pilot)), "recall_at_10")).toMatchObject({ actual: "100.0%", passed: true });
    const missed = evalCase("uav-expert", "UAV-E002", [99]);
    expect(checkOf(await setup().run(uav(found, missed)), "recall_at_10")).toMatchObject({ actual: "50.0%", passed: false });
  });

  it("reports no Recall@10 when one answerable case was not measured", async () => {
    const rows = await setup().run(uav(evalCase("uav-expert", "UAV-E001", [1]), evalCase("uav-expert", "UAV-E002", [])));
    expect(checkOf(rows, "recall_at_10")).toMatchObject({ actual: "unavailable", passed: false });
  });

  it("never shows as met what only the lead's marks can say", async () => {
    const rows = await setup().run(uav(evalCase("uav-expert", "UAV-E001", [1])));
    expect(checkOf(rows, "unsupported_normative_claims")).toMatchObject({ actual: "unavailable", passed: false });
    expect(checkOf(rows, "answerable_correct_rate")).toMatchObject({
      actual: "1/1 (100.0%), not yet marked by the lead",
      passed: false,
    });
  });

  it.each([
    ["its documents changed while it ran", ["a", "b"], []],
    ["its documents could not be read", ["a", null], []],
    ["the corpus or its index changed while it ran", ["a"], [3, 4]],
  ])("a discarded run is an error that says why, never a table of zeros: %s", async (reason, reads, searched) => {
    states = [...reads];
    generations = [...searched];
    const cases = [evalCase("uav-expert", "UAV-E001", [1]), evalCase("uav-expert", "UAV-E002", [1])];
    await expect(setup().run(uav(...cases))).rejects.toThrow(`the uav-expert eval run was discarded: ${reason}`);
    expect(recorded).toMatchObject([{ p_run: { status: "discarded" }, p_results: [] }]);
  });

  it("names a provider outage in the failure classes, which the nightly reports as failed", async () => {
    const rows = await setup(true).run(uav(evalCase("uav-expert", "UAV-E001", [1])));
    expect(rows[0]?.failureClasses).toEqual(["provider_outage"]);
  });

  it("refuses to run an expert with no approved case", async () => {
    const { run, box } = setup();
    await expect(run(uav())).rejects.toThrow(/uav-expert/);
    expect(recorded).toHaveLength(0);
    expect(box.calls).toEqual([]);
  });

  it("reports a harness error when an expert's run cannot be persisted", async () => {
    recordStatus = 500;
    await expect(setup().run(uav(evalCase("uav-expert", "UAV-E001", [1])))).rejects.toThrow(/uav-expert .* not recorded/);
  });
});
