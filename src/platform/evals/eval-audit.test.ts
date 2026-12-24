import { describe, expect, it, vi } from "vitest";

import type { EvalCase } from "@/contracts/eval-case";
import { ExpertKey } from "@/contracts/keys";

import { createInMemoryRunAuditStore, type RunAuditStore } from "@/platform/audit/run-audit";
import { ANSWER } from "@/platform/audit/run-audit-fixtures";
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
  type FakeAdapter,
} from "@/platform/gateway/gateway-fixtures";
import type { FetchImpl } from "@/platform/tenancy/tenant-rpc";

import { createEvalAuditSink, wireEvalGateway } from "./eval-audit";
import { runExpertEvalAndPersist } from "./run-and-persist";

const ORG = "0f9fd6dd-0f0a-4b02-9b45-2fda5e6d1e01";
const OTHER_ORG = "1a9fd6dd-0f0a-4b02-9b45-2fda5e6d1e02";
const CASE_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CASE_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TOKEN =
  "eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIwMDAwMDAwMC0wMDAwLTQwMDAtODAwMC0wMDAwMDAwMDAwMDEiLCJleHAiOjE4MDAwMDM2MDB9.c2ln";
const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";

function approvedFixture(caseId: string, overrides: Partial<EvalCase> = {}): EvalCase {
  return {
    schemaVersion: 1,
    caseId,
    expertKey: ExpertKey.parse("uav-expert"),
    status: "approved",
    origin: "expert_written",
    caseType: "answerable",
    question: "Synthetic eval audit question.",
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
    ...overrides,
  };
}

function deps(adapters: FakeAdapter[], runAudit?: RunAuditStore): GatewayDeps {
  return {
    config: testConfiguration(),
    adapters: registryOf(...adapters),
    health: new CircuitBook({ openAfterFailures: 2, cooldownMs: 30_000 }),
    meter: recordingMeter(),
    providerSwitches: allProvidersOn(),
    ...(runAudit === undefined ? {} : { runAudit }),
  };
}

/** A stand-in for the production store: it refuses every run, as the durable store refuses a run with no agent_runs row. */
function strictProductionStore(): RunAuditStore & { touched: () => number } {
  let touched = 0;
  const refuse = async () => {
    touched += 1;
    throw new Error("run audit: run_not_found");
  };
  return {
    touched: () => touched,
    appendAttempt: refuse,
    listAttempts: refuse,
    commit: async () => {
      touched += 1;
      return { ok: false, reason: "persist_failed" };
    },
    isCommitted: refuse,
    recordOutcome: async () => {
      touched += 1;
      return { ok: false, reason: "persist_failed" };
    },
  };
}

function recorder() {
  const sent: Record<string, unknown>[] = [];
  const fetchImpl: FetchImpl = async (_url, init) => {
    sent.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>);
    return new Response(JSON.stringify("cccccccc-cccc-4ccc-8ccc-cccccccccccc"), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { sent, deps: { postgrestBaseUrl: "http://127.0.0.1:1", publishableKey: PUBLISHABLE_KEY, fetchImpl } };
}

async function persistRun(gatewayDeps: GatewayDeps, cases: EvalCase[]) {
  const rec = recorder();
  const result = await runExpertEvalAndPersist({
    context: syntheticContext({ organisationId: ORG }),
    accessToken: TOKEN,
    expertKey: ExpertKey.parse("uav-expert"),
    expertVersion: "1.0.0-test",
    chainConfig: { compose: FULL_COMPOSE_CHAIN },
    corpusGeneration: "gen-audit",
    cases,
    caseIdToUuid: { "UAV-E001": CASE_A, "UAV-E002": CASE_B },
    evalRunId: RUN_ID,
    gatewayDeps,
    recordDeps: rec.deps,
  });
  const body = rec.sent[0] as {
    p_run: { audit_attempts?: Record<string, unknown>[] };
    p_results: Record<string, unknown>[];
  };
  return { result, body };
}

describe("eval audit sink (#832)", () => {
  it("records an eval call with the eval run even when the supplied deps carry the strict production store", async () => {
    const production = strictProductionStore();
    const box = fakeAdapter("local_box", [answered('{"status":"answered"}', "open-weights-alpha")]);
    const { result, body } = await persistRun(deps([box], production), [approvedFixture("UAV-E001")]);

    expect(production.touched()).toBe(0);
    expect(result.run.status).toBe("completed");
    expect(result.run.results[0]?.score).toBe(1);
    expect(result.persist.ok).toBe(true);
    expect(body.p_run.audit_attempts).toHaveLength(1);
    expect(body.p_run.audit_attempts?.[0]).toMatchObject({
      case_id: CASE_A,
      chain_position: 1,
      capability_tier: "medium",
      outcome: "answered",
      data_class: "internal",
      matrix_revision: "7",
    });
  });

  it("records failed attempts of a fallback and of an outage, with the case's data class", async () => {
    const box = fakeAdapter("local_box", [failed("timeout")]);
    const workers = fakeAdapter("workers_ai", [answered('{"status":"answered"}', "hosted-beta"), failed("server_error")]);
    const claude = fakeAdapter("claude", [failed("connection")]);
    const { body } = await persistRun(deps([box, workers, claude]), [
      approvedFixture("UAV-E001", { dataClass: "internal" }),
      approvedFixture("UAV-E002", { dataClass: "client_confidential" }),
    ]);
    const attempts = body.p_run.audit_attempts ?? [];
    const forA = attempts.filter((a) => a.case_id === CASE_A);
    const forB = attempts.filter((a) => a.case_id === CASE_B);
    expect(forA.map((a) => [a.chain_position, a.outcome, a.data_class])).toEqual([
      [1, "timeout", "internal"],
      [2, "answered", "internal"],
    ]);
    expect(forB.map((a) => [a.chain_position, a.outcome, a.data_class])).toEqual([
      [1, "timeout", "client_confidential"],
      [3, "connection", "client_confidential"],
    ]);
  });

  it("never records a provider key, a model or a provider display name in the eval audit", async () => {
    const box = fakeAdapter("local_box", [answered('{"status":"answered"}', "open-weights-alpha")]);
    const { body } = await persistRun(deps([box]), [approvedFixture("UAV-E001")]);
    const serialized = JSON.stringify(body.p_run.audit_attempts);
    expect(serialized).not.toMatch(/local_box|open-weights-alpha|provider_key|"model"/);
    expect(Object.keys(body.p_run.audit_attempts?.[0] ?? {}).sort()).toEqual([
      "attempt_id",
      "capability_tier",
      "case_id",
      "chain_position",
      "data_class",
      "matrix_revision",
      "outcome",
      "reconciled",
      "recorded_at",
      "reserved_input_units",
      "reserved_output_units",
    ]);
  });

  it("replaces whatever audit store the deps carry and never forwards to it", async () => {
    const production = createInMemoryRunAuditStore();
    const append = vi.spyOn(production, "appendAttempt");
    const sink = createEvalAuditSink({ organisationId: ORG, evalRunId: RUN_ID });
    const wired = wireEvalGateway(deps([], production), sink);
    expect(wired.runAudit).toBe(sink);
    sink.beginCase("UAV-E001", "internal");
    await wired.runAudit?.appendAttempt(ORG, RUN_ID, {
      attemptId: `${RUN_ID}:1:compose:case:UAV-E001`,
      providerKey: "local_box",
      chainPosition: 1,
      capabilityTier: "medium",
      outcome: "answered",
      model: "open-weights-alpha",
      matrixRevision: "7",
      reservedUnits: { maxInputUnits: 1, maxOutputUnits: 1 },
      reconciled: "settled",
      recordedAt: "2026-12-23T17:00:00.000Z",
    });
    expect(append).not.toHaveBeenCalled();
    expect(sink.attempts()).toHaveLength(1);
  });

  it("refuses an attempt for another organisation or another run", async () => {
    const sink = createEvalAuditSink({ organisationId: ORG, evalRunId: RUN_ID });
    sink.beginCase("UAV-E001", "internal");
    const attempt = {
      attemptId: `${RUN_ID}:1:compose:case:UAV-E001`,
      providerKey: "local_box" as const,
      chainPosition: 1,
      capabilityTier: "medium" as const,
      outcome: "answered" as const,
      model: null,
      matrixRevision: "7",
      reservedUnits: { maxInputUnits: 1, maxOutputUnits: 1 },
      reconciled: "settled" as const,
      recordedAt: "2026-12-23T17:00:00.000Z",
    };
    await expect(sink.appendAttempt(OTHER_ORG, RUN_ID, attempt)).rejects.toThrow(/run audit/);
    await expect(
      sink.appendAttempt(ORG, "3b1c6f0e-4a5d-4e33-9b0e-7c2f1a5d8e04", attempt),
    ).rejects.toThrow(/run audit/);
    expect(sink.attempts()).toHaveLength(0);
  });

  it("refuses a commit: eval calls are recorded with the eval run, never as a chat run", async () => {
    const sink = createEvalAuditSink({ organisationId: ORG, evalRunId: RUN_ID });
    const outcome = await sink.commit({
      organisationId: ORG,
      runId: RUN_ID,
      conversationId: null,
      expertKey: "uav-expert",
      expertVersions: ["1.0.0-test"],
      corpusGenerations: [],
      policyRevision: 1,
      policyRevisionDelivered: 1,
      dataClass: "internal",
      answerStatus: "answered",
      answer: ANSWER,
      matrixRevision: "7",
      attempts: [],
    });
    expect(outcome).toEqual({ ok: false, reason: "persist_failed" });
  });

  it("keeps clearance: a client_confidential case makes no deepseek call and records only cleared tiers", async () => {
    const box = fakeAdapter("local_box", [failed("timeout")]);
    const deepseek = fakeAdapter("deepseek", [answered('{"status":"answered"}', "hosted-delta")]);
    const { body } = await persistRun(deps([box, deepseek]), [
      approvedFixture("UAV-E001", { dataClass: "client_confidential" }),
    ]);
    expect(deepseek.calls).toHaveLength(0);
    const attempts = body.p_run.audit_attempts ?? [];
    expect(attempts.every((a) => a.data_class === "client_confidential")).toBe(true);
    expect(attempts.map((a) => a.chain_position)).toEqual([1]);
  });
});

describe("which tier answered an eval case (#475)", () => {
  it("persists the chain position and tier label of the tier that answered", async () => {
    const box = fakeAdapter("local_box", [failed("timeout")]);
    const workers = fakeAdapter("workers_ai", [answered('{"status":"answered"}', "hosted-beta")]);
    const { result, body } = await persistRun(deps([box, workers]), [approvedFixture("UAV-E001")]);
    expect(result.run.results[0]).toMatchObject({ answeredChainPosition: 2, answeredCapabilityTier: "medium" });
    expect(body.p_results[0]).toMatchObject({
      answered_chain_position: 2,
      answered_capability_tier: "medium",
    });
  });

  it("persists no tier when no tier answered", async () => {
    const box = fakeAdapter("local_box", [failed("timeout")]);
    const { result, body } = await persistRun(deps([box]), [approvedFixture("UAV-E001")]);
    expect(result.run.results[0]?.answeredChainPosition ?? null).toBeNull();
    expect(result.run.results[0]?.answeredCapabilityTier ?? null).toBeNull();
    expect(body.p_results[0]?.answered_chain_position ?? null).toBeNull();
    expect(body.p_results[0]?.answered_capability_tier ?? null).toBeNull();
  });

  it("stores a tier label, never a provider display name", async () => {
    const box = fakeAdapter("local_box", [answered('{"status":"answered"}', "open-weights-alpha")]);
    const { body } = await persistRun(deps([box]), [approvedFixture("UAV-E001")]);
    const row = body.p_results[0] ?? {};
    expect(row.answered_capability_tier).toBe("medium");
    expect(JSON.stringify(row)).not.toMatch(/local_box|open-weights-alpha/);
  });
});
