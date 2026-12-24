import { describe, expect, it, vi } from "vitest";

import type { EvalCase } from "@/contracts/eval-case";
import { ExpertKey } from "@/contracts/keys";

import type { RunAuditStore } from "@/platform/audit/run-audit";
import type { GatewayDeps } from "@/platform/gateway/call";
import { CircuitBook } from "@/platform/gateway/circuit";
import {
  allProvidersOn,
  answered,
  fakeAdapter,
  FULL_COMPOSE_CHAIN,
  recordingMeter,
  registryOf,
  syntheticContext,
  testConfiguration,
} from "@/platform/gateway/gateway-fixtures";
import type { FetchImpl } from "@/platform/tenancy/tenant-rpc";

import { runLiveEvalExperts, type LiveEvalExpert } from "./live-eval-runner";

const ORG = "0f9fd6dd-0f0a-4b02-9b45-2fda5e6d1e01";
const TOKEN =
  "eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIwMDAwMDAwMC0wMDAwLTQwMDAtODAwMC0wMDAwMDAwMDAwMDEiLCJleHAiOjE4MDAwMDM2MDB9.c2ln";
const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";

function approvedFixture(expertKey: string, caseId: string): EvalCase {
  return {
    schemaVersion: 1,
    caseId,
    expertKey: ExpertKey.parse(expertKey),
    status: "approved",
    origin: "expert_written",
    caseType: "answerable",
    question: "Synthetic live eval question.",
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

function gateway(runAudit?: RunAuditStore): GatewayDeps {
  return {
    config: testConfiguration(),
    adapters: registryOf(fakeAdapter("local_box", [answered('{"status":"answered"}', "open-weights-alpha")])),
    health: new CircuitBook({ openAfterFailures: 2, cooldownMs: 30_000 }),
    meter: recordingMeter(),
    providerSwitches: allProvidersOn(),
    ...(runAudit === undefined ? {} : { runAudit }),
  };
}

function recorder() {
  const bodies: { p_run: Record<string, unknown> }[] = [];
  const fetchImpl: FetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}"));
    return new Response(JSON.stringify(crypto.randomUUID()), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { bodies, deps: { postgrestBaseUrl: "http://127.0.0.1:1", publishableKey: PUBLISHABLE_KEY, fetchImpl } };
}

function experts(): LiveEvalExpert[] {
  return [
    {
      expertKey: ExpertKey.parse("uav-expert"),
      expertVersion: "1.0.0-test",
      chainConfig: { compose: FULL_COMPOSE_CHAIN },
      corpusGeneration: "gen-live",
      cases: [approvedFixture("uav-expert", "UAV-E001")],
      caseIdToUuid: { "UAV-E001": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
      evalRunId: "2b1c6f0e-4a5d-4e33-9b0e-7c2f1a5d8e04",
      gatewayDeps: gateway(),
    },
    {
      expertKey: ExpertKey.parse("gpr-expert"),
      expertVersion: "1.0.0-test",
      chainConfig: { compose: FULL_COMPOSE_CHAIN },
      corpusGeneration: "gen-live",
      cases: [approvedFixture("gpr-expert", "GPR-E001")],
      caseIdToUuid: { "GPR-E001": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
      evalRunId: "3b1c6f0e-4a5d-4e33-9b0e-7c2f1a5d8e04",
      gatewayDeps: gateway(),
    },
  ];
}

describe("runLiveEvalExperts (#474)", () => {
  it("runs and persists once per expert, through the eval audit sink", async () => {
    const production: RunAuditStore = {
      appendAttempt: vi.fn(async () => {
        throw new Error("production store");
      }),
      listAttempts: vi.fn(async () => []),
      commit: vi.fn(async () => ({ ok: false as const, reason: "persist_failed" as const })),
      isCommitted: vi.fn(async () => false),
      recordOutcome: vi.fn(async () => ({ ok: false as const, reason: "persist_failed" as const })),
    };
    const rec = recorder();
    const list = experts().map((expert) => ({ ...expert, gatewayDeps: gateway(production) }));
    const outcome = await runLiveEvalExperts({
      context: syntheticContext({ organisationId: ORG }),
      accessToken: TOKEN,
      experts: list,
      recordDeps: rec.deps,
    });

    expect(outcome.map((row) => row.expertKey)).toEqual(["uav-expert", "gpr-expert"]);
    expect(rec.bodies.map((body) => body.p_run.expert_key)).toEqual(["uav-expert", "gpr-expert"]);
    expect(rec.bodies.every((body) => Array.isArray(body.p_run.audit_attempts))).toBe(true);
    expect(production.appendAttempt).not.toHaveBeenCalled();
    expect(outcome.every((row) => row.persisted)).toBe(true);
    expect(outcome[0]?.checks.length).toBeGreaterThan(0);
  });

  it("refuses to run an expert with no approved case", async () => {
    const rec = recorder();
    const [uav] = experts();
    await expect(
      runLiveEvalExperts({
        context: syntheticContext({ organisationId: ORG }),
        accessToken: TOKEN,
        experts: [{ ...uav!, cases: [] }],
        recordDeps: rec.deps,
      }),
    ).rejects.toThrow(/uav-expert/);
    expect(rec.bodies).toHaveLength(0);
  });

  it("reports a harness error when an expert's run cannot be persisted", async () => {
    const fetchImpl: FetchImpl = async () => new Response("{}", { status: 500 });
    await expect(
      runLiveEvalExperts({
        context: syntheticContext({ organisationId: ORG }),
        accessToken: TOKEN,
        experts: experts(),
        recordDeps: { postgrestBaseUrl: "http://127.0.0.1:1", publishableKey: PUBLISHABLE_KEY, fetchImpl },
      }),
    ).rejects.toThrow(/uav-expert/);
  });
});
