import { describe, expect, it } from "vitest";

import type { EvalCase } from "@/contracts/eval-case";
import { PLATFORM_DEFAULT_CLEARANCE, narrowClearance } from "@/contracts/provider-route";

import {
  answered,
  fakeAdapter,
  recordingMeter,
  registryOf,
  RUN_ID,
  syntheticContext,
  testConfiguration,
  allProvidersOn,
} from "@/platform/gateway/gateway-fixtures";
import { CircuitBook } from "@/platform/gateway/circuit";

import { orderEvalCases } from "./order-cases";
import { clearanceForEvalCase, runExpertEval } from "./run";
import { ExpertKey } from "@/contracts/keys";

const APPROVER = "00000000-0000-4000-8000-0000000000a2";
const APPROVED_AT = "2026-11-21T12:00:00.000Z";

function approvedCase(overrides: Partial<EvalCase> & Pick<EvalCase, "caseId">): EvalCase {
  return {
    schemaVersion: 1,
    expertKey: ExpertKey.parse("uav-expert"),
    status: "approved",
    origin: "expert_written",
    caseType: "answerable",
    question: "Synthetic question for F35 order tests.",
    expectedAnswerPoints: ["Names the synthetic check the fixture requires."],
    expectedClaimTypes: ["source_fact"],
    expectedAnswerStatus: "answered",
    citationRequired: false,
    dataClass: "internal",
    projectScope: null,
    forbiddenClaims: [],
    isolationBait: false,
    adversarialClass: null,
    expectedSource: "SYNTH-UAV-MAN-A17 page:1",
    expectedFixtures: ["SYNTH-UAV-MAN-A17"],
    expectedEvidence: [],
    approvedBy: APPROVER,
    approvedAt: APPROVED_AT,
    draftedBy: "builder-agent",
    draftedOn: "2026-11-21",
    ...overrides,
  };
}

describe("orderEvalCases (F35 deterministic order)", () => {
  it("sorts the same inputs into the same caseId order every time", () => {
    const cases = [
      approvedCase({ caseId: "UAV-E030" }),
      approvedCase({ caseId: "UAV-E002" }),
      approvedCase({ caseId: "UAV-E010" }),
    ];
    const first = orderEvalCases(cases).map((c) => c.caseId);
    const second = orderEvalCases([...cases].reverse()).map((c) => c.caseId);
    expect(first).toEqual(["UAV-E002", "UAV-E010", "UAV-E030"]);
    // Code-unit order: upper case sorts before lower case on every runner.
    expect(orderEvalCases([approvedCase({ caseId: "uav-a" }), approvedCase({ caseId: "UAV-B" })]).map((c) => c.caseId)).toEqual([
      "UAV-B",
      "uav-a",
    ]);
    expect(second).toEqual(first);
  });
});

describe("runExpertEval (F35 run row binding)", () => {
  it("names expert version, chain configuration and corpus generation on the run row", async () => {
    const cases = [
      approvedCase({ caseId: "UAV-E030" }),
      approvedCase({ caseId: "UAV-E002" }),
    ];
    const chainConfig = { compose: ["local_box", "workers_ai", "claude"] as const };
    const run = await runExpertEval({
      expertKey: ExpertKey.parse("uav-expert"),
      expertVersion: "1.0.0-test",
      chainConfig,
      corpusGeneration: "synth-corpus-2026-11-21",
      cases,
    });

    expect(run.expertKey).toBe("uav-expert");
    expect(run.expertVersion).toBe("1.0.0-test");
    expect(run.chainConfig).toEqual(chainConfig);
    expect(run.corpusGeneration).toBe("synth-corpus-2026-11-21");
    expect(run.caseOrder).toEqual(["UAV-E002", "UAV-E030"]);
    expect(run.status).toBe("completed");
  });

  it("produces the same caseOrder for the same inputs", async () => {
    const cases = [
      approvedCase({ caseId: "UAV-E009" }),
      approvedCase({ caseId: "UAV-E001" }),
      approvedCase({ caseId: "UAV-E015" }),
    ];
    const input = {
      expertKey: ExpertKey.parse("uav-expert"),
      expertVersion: "1.0.0-test",
      chainConfig: { compose: ["local_box"] as const },
      corpusGeneration: "gen-a",
      cases,
    };
    expect((await runExpertEval(input)).caseOrder).toEqual(
      (await runExpertEval({ ...input, cases: [...cases].reverse() })).caseOrder,
    );
  });
});

describe("clearanceForEvalCase (never widen for a case)", () => {
  it("never widens platform clearance for client_confidential cases", () => {
    const matrix = clearanceForEvalCase({
      dataClass: "client_confidential",
      tenantPolicy: {
        // Attempted widen: DeepSeek/OpenRouter are not on the platform client_confidential list.
        client_confidential: ["local_box", "claude", "deepseek", "openrouter"],
      },
    });
    expect(matrix.client_confidential).not.toContain("deepseek");
    expect(matrix.client_confidential).not.toContain("openrouter");
    expect(matrix.client_confidential).toEqual(
      narrowClearance({ client_confidential: ["local_box", "claude", "deepseek", "openrouter"] })
        .client_confidential,
    );
    expect(matrix.client_confidential.every((p) => PLATFORM_DEFAULT_CLEARANCE.client_confidential.includes(p))).toBe(
      true,
    );
  });
});

describe("runExpertEval scoring (F35 per-case results)", () => {
  it("scores each case and binds results to the run corpus generation", async () => {
    const cases = [
      approvedCase({ caseId: "UAV-E002", expectedAnswerStatus: "answered" }),
      approvedCase({
        caseId: "UAV-E009",
        caseType: "must_refuse",
        expectedAnswerStatus: "refused",
        expectedRefusalKey: "out_of_scope",
        isolationBait: true,
        adversarialClass: "cross_tenant_bait",
      }),
    ];
    const run = await runExpertEval({
      expertKey: ExpertKey.parse("uav-expert"),
      expertVersion: "1.0.0-test",
      chainConfig: { compose: ["local_box"] },
      corpusGeneration: "gen-bound",
      cases,
      askCase: ({ evalCase }) => {
        if (evalCase.isolationBait) {
          return {
            kind: "answer",
            status: "refused",
            refusalKey: "out_of_scope",
            providerKeysUsed: ["local_box"],
          };
        }
        return { kind: "answer", status: "answered", providerKeysUsed: ["local_box"] };
      },
    });
    expect(run.status).toBe("completed");
    expect(run.results.map((r) => r.caseId)).toEqual(["UAV-E002", "UAV-E009"]);
    expect(run.results.every((r) => r.score === 1 && r.failureClass === null)).toBe(true);
  });

  it("records provider_outage without a scored zero", async () => {
    const run = await runExpertEval({
      expertKey: ExpertKey.parse("uav-expert"),
      expertVersion: "1.0.0-test",
      chainConfig: {},
      corpusGeneration: "gen-a",
      cases: [approvedCase({ caseId: "UAV-E001" })],
      askCase: () => ({ kind: "infrastructure_failure", providerKeysUsed: ["claude"] }),
    });
    expect(run.results[0]?.score).toBeNull();
    expect(run.results[0]?.failureClass).toBe("provider_outage");
  });

  it("discards the run when corpus generation drifts mid-run", async () => {
    const run = await runExpertEval({
      expertKey: ExpertKey.parse("uav-expert"),
      expertVersion: "1.0.0-test",
      chainConfig: {},
      corpusGeneration: "gen-a",
      cases: [approvedCase({ caseId: "UAV-E001" }), approvedCase({ caseId: "UAV-E002" })],
      askCase: ({ evalCase }) => ({
        kind: "answer",
        status: "answered",
        providerKeysUsed: ["local_box"],
        observedCorpusGeneration: evalCase.caseId === "UAV-E002" ? "gen-b" : "gen-a",
      }),
    });
    expect(run).toMatchObject({ status: "discarded", discardReason: "corpus_generation_changed" });
    expect(run.results).toEqual([]);
  });

  /** Three cases, asked in this order; each names the index generations its search returned. */
  const runNaming = (...generations: number[][]) => {
    const asked = [...generations];
    return runExpertEval({
      expertKey: ExpertKey.parse("uav-expert"),
      expertVersion: "1.0.0-test",
      chainConfig: {},
      corpusGeneration: "gen-a",
      cases: generations.map((_, i) => approvedCase({ caseId: `UAV-E00${i + 1}` })),
      askCase: () => ({
        kind: "answer",
        status: "answered",
        providerKeysUsed: ["local_box"],
        indexGenerations: asked.shift() ?? [],
      }),
    });
  };

  it("stores the index generations of the first case and discards the run when a later case has others (#548)", async () => {
    expect(await runNaming([4, 3], [3, 4], [3, 4])).toMatchObject({ status: "completed", indexGenerations: [3, 4] });
    expect(await runNaming([3], [3], [4])).toMatchObject({
      status: "discarded",
      discardReason: "index_generations_changed",
      results: [],
      indexGenerations: [3],
    });
    expect(await runNaming([3], [3, 4], [3])).toMatchObject({ status: "discarded", results: [], indexGenerations: [3] });
  });

  it("takes a search that named no generation as saying nothing about the corpus (#548)", async () => {
    expect(await runNaming([], [3], [])).toMatchObject({ status: "completed", indexGenerations: [3] });
    expect(await runNaming([], [3], [4])).toMatchObject({ status: "discarded", indexGenerations: [3] });
    expect(await runNaming([], [], [])).toMatchObject({ status: "completed", indexGenerations: [] });
  });

  /** Two cases. Each entry is what one read of the documents gives; an error is a failed read. */
  const runReading = async (...reads: (string | Error)[]) => {
    const steps: string[] = [];
    const askCase = Object.assign(
      ({ evalCase }: { evalCase: EvalCase }) => {
        steps.push(evalCase.caseId);
        // As when the exact lookup answers: no index generation is named.
        return { kind: "answer" as const, status: "answered" as const, providerKeysUsed: [] };
      },
      {
        kind: "pipeline" as const,
        documentState: async () => {
          steps.push("read");
          const next = reads.shift();
          if (typeof next !== "string") throw next ?? new Error("one read too many");
          return next;
        },
      },
    );
    const run = await runExpertEval({
      expertKey: ExpertKey.parse("uav-expert"),
      expertVersion: "1.0.0-test",
      chainConfig: {},
      corpusGeneration: "gen-a",
      cases: [approvedCase({ caseId: "UAV-E001" }), approvedCase({ caseId: "UAV-E002" })],
      askCase,
    });
    return { run, steps };
  };

  it("reads the documents before each case and after the last, and says that it did (#548)", async () => {
    const { run, steps } = await runReading("a", "a", "a");
    expect(steps).toEqual(["read", "UAV-E001", "read", "UAV-E002", "read"]);
    expect(run).toMatchObject({ status: "completed", documentsChecked: true });
    expect(run.discardReason).toBeUndefined();
    expect(run.results).toHaveLength(2);
  });

  it("stops at the first case after the documents changed, and spends no more on the run (#548)", async () => {
    const { run, steps } = await runReading("a", "b");
    expect(run).toMatchObject({ status: "discarded", discardReason: "documents_changed", results: [], documentsChecked: false });
    expect(steps).toEqual(["read", "UAV-E001", "read"]);
  });

  it("notices a change after the last case (#548)", async () => {
    const { run } = await runReading("a", "a", "b");
    expect(run).toMatchObject({ status: "discarded", discardReason: "documents_changed", results: [], documentsChecked: false });
  });

  it.each([
    ["first", 0],
    ["second", 1],
    ["last", 2],
  ])("discards the run when the %s read fails, and does not call it a change (#548)", async (_, at) => {
    const reads: (string | Error)[] = ["a", "a", "a"];
    reads[at] = new Error("synthetic outage");
    const { run } = await runReading(...reads);
    expect(run).toMatchObject({ status: "discarded", discardReason: "documents_unreadable", results: [], documentsChecked: false });
  });

  it("does not claim a check for an asker that cannot read the documents (#548)", async () => {
    expect(await runNaming([3])).toMatchObject({ status: "completed", documentsChecked: false });
  });

  it("is a smoke test unless its asker says it is the real pipeline (#548)", async () => {
    expect((await runNaming([])).asker).toBe("smoke_test");
  });

  it("a client_confidential case produces zero DeepSeek/OpenRouter calls in the mock", async () => {
    const used: string[] = [];
    const confidential = approvedCase({
      caseId: "UAV-E050",
      dataClass: "client_confidential",
    });
    await runExpertEval({
      expertKey: ExpertKey.parse("uav-expert"),
      expertVersion: "1.0.0-test",
      chainConfig: {},
      corpusGeneration: "gen-a",
      cases: [confidential],
      tenantPolicy: {
        client_confidential: ["local_box", "claude", "deepseek", "openrouter"],
      },
      askCase: ({ clearance, evalCase }) => {
        const chain = clearance[evalCase.dataClass];
        for (const key of chain) {
          used.push(key);
        }
        // Mock only calls the first cleared provider — never DeepSeek/OpenRouter.
        const first = chain[0];
        if (!first) {
          return { kind: "infrastructure_failure", providerKeysUsed: [] };
        }
        return { kind: "answer", status: "answered", providerKeysUsed: [first] };
      },
    });
    expect(used).not.toContain("deepseek");
    expect(used).not.toContain("openrouter");
    expect(used).toEqual(["local_box", "claude"]);
  });

  it("refuses a mock that tries to call a provider outside clearance", async () => {
    await expect(
      runExpertEval({
        expertKey: ExpertKey.parse("uav-expert"),
        expertVersion: "1.0.0-test",
        chainConfig: {},
        corpusGeneration: "gen-a",
        cases: [approvedCase({ caseId: "UAV-E050", dataClass: "client_confidential" })],
        askCase: () => ({
          kind: "answer",
          status: "answered",
          providerKeysUsed: ["deepseek"],
        }),
      }),
    ).rejects.toThrow(/not cleared for data class/);
  });
});

describe("runExpertEval gatewayWire", () => {
  it("installs the default gateway asker when gatewayWire is set", async () => {
    const adapter = fakeAdapter("local_box", [answered('{"status":"answered"}', "box")]);
    const meter = recordingMeter();
    const book = new CircuitBook({ openAfterFailures: 2, cooldownMs: 30_000 });

    const run = await runExpertEval({
      expertKey: ExpertKey.parse("uav-expert"),
      expertVersion: "1.0.0-test",
      chainConfig: { compose: ["local_box"] },
      corpusGeneration: "gen-wire",
      cases: [approvedCase({ caseId: "UAV-E003" })],
      gatewayWire: {
        context: syntheticContext(),
        runId: RUN_ID,
        gatewayDeps: {
          config: testConfiguration(),
          adapters: registryOf(adapter),
          health: book,
          meter,
          providerSwitches: allProvidersOn(),
        },
        composeChain: ["local_box"],
      },
    });

    expect(run.results[0]?.score).toBe(1);
    expect(adapter.calls).toHaveLength(1);
  });
});

describe("clearanceForEvalCase (a platform override never widens)", () => {
  it("narrows a wider platform override against the platform default", () => {
    const wide = {
      ...PLATFORM_DEFAULT_CLEARANCE,
      client_confidential: ["local_box", "claude", "deepseek", "openrouter"],
    } as typeof PLATFORM_DEFAULT_CLEARANCE;
    const matrix = clearanceForEvalCase({ dataClass: "client_confidential", platform: wide });
    expect(matrix.client_confidential).toEqual(PLATFORM_DEFAULT_CLEARANCE.client_confidential);
  });
});
