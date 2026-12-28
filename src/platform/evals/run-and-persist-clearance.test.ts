import { afterEach, describe, expect, it, vi } from "vitest";

import type { EvalCase } from "@/contracts/eval-case";
import { ExpertKey } from "@/contracts/keys";
import { PLATFORM_DEFAULT_CLEARANCE, type ClearanceMatrix } from "@/contracts/provider-route";

import { gatewayBundle } from "@/platform/chat/chat-fixtures";
import type { GatewayDeps } from "@/platform/gateway/call";
import { CircuitBook } from "@/platform/gateway/circuit";
import {
  allProvidersOn,
  answered,
  failed,
  fakeAdapter,
  FULL_COMPOSE_CHAIN,
  recordingMeter,
  registryOf,
  RUN_ID,
  syntheticContext,
  testConfiguration,
} from "@/platform/gateway/gateway-fixtures";
import type { FetchImpl } from "@/platform/tenancy/tenant-rpc";

import { runLiveEvalExperts } from "./live-eval-runner";
import { runExpertEvalAndPersist } from "./run-and-persist";
import { EvalClearanceError, runExpertEval } from "./run";

// A gateway asker with a clearance defect: it routes under the platform default instead of the run's
// narrower clearance, so the real gateway calls (and records) a provider this run did not clear.
vi.mock("./ask-case-gateway", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ask-case-gateway")>();
  return {
    ...actual,
    createEvalGatewayAsker: (config: Parameters<typeof actual.createEvalGatewayAsker>[0]) => {
      const ask = actual.createEvalGatewayAsker(config);
      return (ctx: Parameters<typeof ask>[0]) => ask({ ...ctx, clearance: PLATFORM_DEFAULT_CLEARANCE });
    },
  };
});

// A pipeline with the same defect. The real one narrows its gateway by the run's clearance, so it cannot do this.
vi.mock("./ask-case-pipeline", () => ({
  createEvalPipelineAsker: () =>
    Object.assign(() => ({ kind: "answer", status: "answered", providerKeysUsed: ["workers_ai"] }), { kind: "pipeline" }),
}));

const ORG = "0f9fd6dd-0f0a-4b02-9b45-2fda5e6d1e01";
const CASE_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CASE_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TOKEN =
  "eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIwMDAwMDAwMC0wMDAwLTQwMDAtODAwMC0wMDAwMDAwMDAwMDEiLCJleHAiOjE4MDAwMDM2MDB9.c2ln";
const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";
const UAV = ExpertKey.parse("uav-expert");
const BOX_ONLY: ClearanceMatrix = { ...PLATFORM_DEFAULT_CLEARANCE, internal: ["local_box"] };
const CLEARANCE_MESSAGE =
  "runExpertEval: provider 'workers_ai' is not cleared for data class 'internal' (never widen clearance)";

function approvedFixture(caseId: string): EvalCase {
  return {
    schemaVersion: 1,
    caseId,
    expertKey: UAV,
    status: "approved",
    origin: "expert_written",
    caseType: "answerable",
    question: "Synthetic clearance question.",
    expectedAnswerPoints: ["States the synthetic check."],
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
    approvedBy: "00000000-0000-4000-8000-0000000000a2",
    approvedAt: "2026-11-21T12:00:00.000Z",
    draftedBy: "builder-agent",
    draftedOn: "2026-11-21",
  };
}

/** Case A is answered by the cleared box; for case B the box times out and an uncleared tier answers. */
function breachingGateway(): GatewayDeps {
  return {
    config: testConfiguration(),
    adapters: registryOf(
      fakeAdapter("local_box", [answered('{"status":"answered"}', "open-weights-alpha"), failed("timeout")]),
      fakeAdapter("workers_ai", [answered('{"status":"answered"}', "hosted-beta")]),
    ),
    health: new CircuitBook({ openAfterFailures: 2, cooldownMs: 30_000 }),
    meter: recordingMeter(),
    providerSwitches: allProvidersOn(),
  };
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

interface RecordBody {
  p_run: { status: string; audit_attempts: Record<string, unknown>[] };
  p_results: unknown[];
}

function backend(respond: (url: string) => Response) {
  const sent: { url: string; body: RecordBody }[] = [];
  const fetchImpl: FetchImpl = async (url, init) => {
    sent.push({ url, body: JSON.parse(typeof init?.body === "string" ? init.body : "{}") as RecordBody });
    return respond(url);
  };
  return { sent, deps: { postgrestBaseUrl: "http://127.0.0.1:1", publishableKey: PUBLISHABLE_KEY, fetchImpl } };
}

const recorded = () => backend(() => json("cccccccc-cccc-4ccc-8ccc-cccccccccccc"));

const baseRun = {
  expertKey: UAV,
  expertVersion: "1.0.0-test",
  chainConfig: { compose: FULL_COMPOSE_CHAIN },
  corpusGeneration: "gen-clearance",
};

async function breach(
  recordDeps: ReturnType<typeof backend>["deps"],
  caseIdToUuid: Record<string, string> | undefined = { "UAV-E001": CASE_A, "UAV-E002": CASE_B },
): Promise<EvalClearanceError> {
  const thrown: unknown = await runExpertEvalAndPersist({
    ...baseRun,
    context: syntheticContext({ organisationId: ORG }),
    accessToken: TOKEN,
    cases: [approvedFixture("UAV-E001"), approvedFixture("UAV-E002")],
    caseIdToUuid,
    evalRunId: RUN_ID,
    gatewayDeps: breachingGateway(),
    recordDeps,
    platformClearance: BOX_ONLY,
  }).then(
    () => {
      throw new Error("the breaching run did not fail");
    },
    (error: unknown) => error,
  );
  // The original clearance error, unwrapped and unchanged.
  expect(thrown).toBeInstanceOf(EvalClearanceError);
  expect((thrown as Error).message).toBe(CLEARANCE_MESSAGE);
  return thrown as EvalClearanceError;
}

afterEach(() => vi.restoreAllMocks());

describe("a clearance failure keeps the run's audit (#875)", () => {
  it("records every attempt with a failed run that has no results, then throws the clearance error", async () => {
    const rec = recorded();
    const error = await breach(rec.deps);

    expect(rec.sent.map((call) => call.url)).toEqual([expect.stringMatching(/\/rpc\/record_eval_run_v1$/)]);
    const body = rec.sent[0]!.body;
    // Only a `completed` run can support publication; case A's score is not kept either.
    expect(body.p_run.status).toBe("failed");
    expect(body.p_results).toEqual([]);
    expect(body.p_run.audit_attempts.map((a) => [a.case_id, a.chain_position, a.outcome])).toEqual([
      [CASE_A, 1, "answered"],
      [CASE_B, 1, "timeout"],
      [CASE_B, 2, "answered"],
    ]);
    // §9.3, ADR-0024: the audit still names no provider.
    expect(JSON.stringify(body.p_run.audit_attempts)).not.toMatch(/workers_ai|local_box|hosted-beta/);
    expect(error.auditPersist).toEqual({ ok: true, runId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" });
  });

  it("loads the case ids when no map is supplied", async () => {
    const rec = backend((url) =>
      url.endsWith("/rpc/list_eval_cases_v1")
        ? json([
            { id: CASE_A, case_key: "UAV-E001", expert_key: "uav-expert", status: "approved" },
            { id: CASE_B, case_key: "UAV-E002", expert_key: "uav-expert", status: "approved" },
          ])
        : json("cccccccc-cccc-4ccc-8ccc-cccccccccccc"),
    );
    const thrown: unknown = await runExpertEvalAndPersist({
      ...baseRun,
      context: syntheticContext({ organisationId: ORG }),
      accessToken: TOKEN,
      cases: [approvedFixture("UAV-E001"), approvedFixture("UAV-E002")],
      evalRunId: RUN_ID,
      gatewayDeps: breachingGateway(),
      recordDeps: rec.deps,
      platformClearance: BOX_ONLY,
    }).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(EvalClearanceError);
    expect(rec.sent.map((call) => call.url)).toEqual([
      expect.stringMatching(/\/rpc\/list_eval_cases_v1$/),
      expect.stringMatching(/\/rpc\/record_eval_run_v1$/),
    ]);
    expect(rec.sent[1]!.body.p_run.audit_attempts).toHaveLength(3);
  });

  it("still throws the clearance error, naming the lost audit, when the backend refuses it", async () => {
    const rec = backend(() => json({}, 500));
    const error = await breach(rec.deps);
    expect(rec.sent).toHaveLength(1);
    expect(error.auditPersist).toMatchObject({ ok: false, reason: "backend_failure" });
    expect(error.failedRun.auditAttempts).toHaveLength(3);
  });

  it("still throws the clearance error when persisting the audit itself throws", async () => {
    const recordModule = await import("./record-eval-run");
    vi.spyOn(recordModule, "recordEvalRun").mockRejectedValue(new Error("synthetic persist crash"));
    const error = await breach(recorded().deps);
    expect(error.auditPersist).toMatchObject({ ok: false, reason: "backend_failure" });
    expect(error.failedRun.auditAttempts).toHaveLength(3);
  });

  it("carries the attempts on the error when runExpertEval wires the gateway itself", async () => {
    const thrown: unknown = await runExpertEval({
      ...baseRun,
      cases: [approvedFixture("UAV-E001"), approvedFixture("UAV-E002")],
      platformClearance: BOX_ONLY,
      gatewayWire: {
        context: syntheticContext({ organisationId: ORG }),
        runId: RUN_ID,
        gatewayDeps: breachingGateway(),
        composeChain: FULL_COMPOSE_CHAIN,
      },
    }).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(EvalClearanceError);
    const { failedRun, auditPersist } = thrown as EvalClearanceError;
    expect(failedRun).toMatchObject({ status: "failed", results: [] });
    expect(failedRun.auditAttempts).toHaveLength(3);
    expect(auditPersist).toBeUndefined();
  });

  it("stops the live runner: a clearance failure never becomes an expert result", async () => {
    const rec = recorded();
    const outcome = runLiveEvalExperts({
      context: syntheticContext({ organisationId: ORG }),
      accessToken: TOKEN,
      experts: [
        {
          ...baseRun,
          cases: [approvedFixture("UAV-E001"), approvedFixture("UAV-E002")],
          caseIdToUuid: { "UAV-E001": CASE_A, "UAV-E002": CASE_B },
          evalRunId: RUN_ID,
          tenantPolicy: { internal: ["local_box"] },
        },
      ],
      pipeline: { dataApi: rec.deps, loadRelease: null, loadEvalRelease: null, gateway: gatewayBundle().bundle },
      recordDeps: rec.deps,
    });
    await expect(outcome).rejects.toThrow(CLEARANCE_MESSAGE);
    expect(rec.sent.map((call) => call.body.p_run.status)).toEqual(["failed"]);
  });
});
