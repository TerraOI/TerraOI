import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatRequest } from "@/contracts/chat";
import { answered, failed, fakeAdapter } from "@/platform/gateway/gateway-fixtures";

import {
  CHUNK_ONE,
  CONVERSATION_ID,
  RecordingStore,
  SOURCE_VERSION_PUBLIC,
  USER_ACCESS_TOKEN,
  catalogWith,
  composeCandidate,
  contextFor,
  gatewayBundle,
  packOf,
  provisionalReleases,
  searchReturning,
} from "./chat-fixtures";
import type { CorpusSearch } from "./deps";
import { chatRequest, type ChatHttpDeps } from "./http";
import { chatRunRecord } from "./run-log";

/** T-117 PR-6b: one log record per run, holding only what `chatRunRecord` names (#909). */
const QUESTION = "SENTINEL-QUESTION was grid four surveyed twice?";
const CHUNK_TEXT = "SENTINEL-EVIDENCE: grid four of the sample site was surveyed twice.";
const COMPOSED = composeCandidate(CHUNK_TEXT, CHUNK_ONE, SOURCE_VERSION_PUBLIC);
const REASON = "SENTINEL-VERDICT-REASON";
const VERDICT = JSON.stringify({ verdicts: [{ claimId: "claim-1", status: "supported", reason: REASON }], summary: { status: "supported", reason: REASON } });

const info = vi.spyOn(console, "info");
beforeEach(() => void info.mockReset().mockImplementation(() => undefined));
afterEach(() => vi.clearAllMocks());

const request = ChatRequest.parse({
  conversationId: CONVERSATION_ID,
  clientMessageId: "cm-0001",
  idempotencyKey: "idem-sentinel-key",
  expertKey: "gpr-field-officer",
  message: { text: QUESTION },
});

async function turn(options: { scripts?: Parameters<typeof gatewayBundle>[0]; reserveThrows?: boolean; reserveRefuses?: boolean; store?: RecordingStore; deps?: Partial<ChatHttpDeps> } = {}) {
  const gateway = gatewayBundle(
    options.scripts ?? { local_box: fakeAdapter("local_box", [answered(COMPOSED, "open-weights-alpha")]), claude: fakeAdapter("claude", [answered(VERDICT, "hosted-gamma")]) },
  );
  Object.assign(gateway.meter, { reserveThrows: options.reserveThrows ?? false, reserveRefuses: options.reserveRefuses ?? false });
  const kept: Promise<unknown>[] = [];
  const deps: ChatHttpDeps = {
    session: async () => ({ ok: true, context: contextFor(), accessToken: USER_ACCESS_TOKEN }),
    catalogFor: () => catalogWith({ expertKey: "gpr-field-officer", serviceKey: "uav-compliance" }),
    loadRelease: provisionalReleases().loadRelease,
    gatewayFor: async () => gateway.bundle,
    waitUntil: (task) => void kept.push(task),
    runDeps: () => ({
      store: options.store ?? new RecordingStore(),
      search: searchReturning({ packs: [packOf(CHUNK_ONE, SOURCE_VERSION_PUBLIC, CHUNK_TEXT, "internal")], corpusGenerations: [1], diagnostics: "ok", mode: "hybrid" }),
      recheck: async () => ({ policyRevision: 1, tenantOn: true }),
    }),
    ...options.deps,
  };
  const { message, ...envelope } = request;
  const handled = await chatRequest(
    new Request("https://company1.terraoi.app/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://company1.terraoi.app" },
      body: JSON.stringify({ ...envelope, messages: [{ role: "user", parts: [{ type: "text", text: message.text }] }] }),
    }),
    deps,
  );
  await handled.response.text();
  const outcome = await handled.outcome.catch(() => "rejected" as const);
  await Promise.all(kept);
  const records = info.mock.calls.map(([name, record]) => {
    expect(name).toBe("chat run");
    return record as Record<string, unknown>;
  });
  const logged = JSON.stringify(info.mock.calls);
  // Nothing anyone wrote, and nobody's identity or credential.
  const { organisationId, userId } = contextFor();
  for (const secret of ["SENTINEL", "sentinel", USER_ACCESS_TOKEN, organisationId, userId, CONVERSATION_ID, CHUNK_ONE, SOURCE_VERSION_PUBLIC]) {
    expect(logged).not.toContain(secret);
  }
  return { outcome, records, kept };
}

describe("the chat run log record (T-117 PR-6b)", () => {
  it("an answered run: one record, written inside waitUntil, with each attempt and the verifier's part", async () => {
    const { outcome, records, kept } = await turn();
    expect(kept).toHaveLength(1);
    expect(outcome).toMatchObject({ kind: "delivered", status: "answered" });
    expect(records).toEqual([
      {
        outcome: "delivered",
        runId: (outcome as { runId: string }).runId,
        status: "answered",
        persisted: true,
        reason: null,
        budgetRefused: false,
        semanticVerification: "ran",
        claimsRejected: { binding: 0, requirement: 0, verifier: 0 },
        composeAttempts: [{ providerKey: "local_box", outcome: "answered", reconciled: "settled" }],
        verifyAttempts: [{ providerKey: "claude", outcome: "answered", reconciled: "settled" }],
      },
    ]);
  });

  it("a budget authority that is unavailable: exactly one record, with the reason", async () => {
    const { records } = await turn({ reserveThrows: true });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ outcome: "delivered", status: "unavailable", reason: "budget_authority_unavailable", composeAttempts: [] });
  });

  it("every provider down: the reason and each failed attempt", async () => {
    const { records } = await turn({ scripts: { local_box: fakeAdapter("local_box", [failed("server_error")]) } });
    expect(records).toEqual([
      expect.objectContaining({ status: "unavailable", reason: "all_attempts_failed", composeAttempts: [expect.objectContaining({ providerKey: "local_box", outcome: "server_error" })] }),
    ]);
  });

  it("a budget refusal is marked as one", async () => {
    const { records } = await turn({ reserveRefuses: true });
    expect(records).toEqual([expect.objectContaining({ status: "unavailable", reason: "budget_refused", budgetRefused: true })]);
  });

  it("a requirement withheld because no verifier judged it is counted", async () => {
    const requirement = COMPOSED.replace('"source_fact"', '"requirement"');
    const { records } = await turn({
      scripts: { local_box: fakeAdapter("local_box", [answered(requirement, "open-weights-alpha")]), claude: fakeAdapter("claude", [failed("timeout", true)]) },
    });
    expect(records).toEqual([expect.objectContaining({ semanticVerification: "unavailable", claimsRejected: { binding: 0, requirement: 1, verifier: 0 } })]);
  });

  describe("a run that called no model has no model facts, and one word says why", () => {
    const searchDeps = (search: CorpusSearch): Partial<ChatHttpDeps> => ({
      runDeps: () => ({ store: new RecordingStore(), search, recheck: async () => ({ policyRevision: 1, tenantOn: true }) }),
    });
    const noGateway: Partial<ChatHttpDeps> = { gatewayFor: async () => null };
    const throwing: CorpusSearch = { search: async () => Promise.reject(new Error("SENTINEL-search")) };

    it.each<[string, Partial<ChatHttpDeps>, string]>([
      ["no gateway", noGateway, "gateway_unavailable"],
      ["a gateway build that throws", { gatewayFor: async () => Promise.reject(new Error("SENTINEL-gateway")) }, "gateway_unavailable"],
      ["a search that reports a failure", searchDeps(searchReturning({ diagnostics: "backend_failure" })), "search_failed"],
      ["a search that throws", searchDeps(throwing), "search_failed"],
      ["both: the search is what stopped the run", { ...searchDeps(throwing), ...noGateway }, "search_failed"],
    ])("%s", async (_name, deps, reason) => {
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { outcome, records } = await turn({ deps });
      expect(JSON.stringify(error.mock.calls)).not.toContain("SENTINEL");
      error.mockRestore();
      expect(records).toEqual([{ outcome: "delivered", runId: (outcome as { runId: string }).runId, status: "unavailable", persisted: true, reason }]);
    });

    it("a search that ran and found nothing is a refusal, not a failure, so it has no reason", async () => {
      const { outcome, records } = await turn({ deps: searchDeps(searchReturning()) });
      expect(records).toEqual([{ outcome: "delivered", runId: (outcome as { runId: string }).runId, status: "refused", persisted: true }]);
    });
  });

  it("a store failure before the stream opens is one record too, with its stage", async () => {
    const store = new RecordingStore();
    store.answers.startRun = { ok: false, kind: "backend", detail: "SENTINEL-detail" };
    const { records } = await turn({ store });
    expect(records).toEqual([expect.objectContaining({ outcome: "store_failure", stage: "run", failure: "backend" })]);
  });

  it("a fault inside the run is one record that says only that and which run, and the kept-alive task does not reject", async () => {
    const store = new RecordingStore();
    const { outcome, records } = await turn({
      deps: {
        runDeps: () => ({
          store: Object.assign(store, { completeRun: async () => Promise.reject(new Error("SENTINEL-fault")) }),
          search: searchReturning({ packs: [] }),
          recheck: async () => ({ policyRevision: 1, tenantOn: true }),
        }),
      },
    });
    expect(outcome).toBe("rejected");
    const started = store.calls.find((call) => call.name === "startRun")?.input as { runId: string };
    expect(records).toEqual([{ outcome: "fault", runId: started.runId }]);
  });

  it("a refused request, which starts no run, leaves no record", async () => {
    const { records } = await turn({ deps: { session: async () => ({ ok: false, reason: "no_session" }) } });
    expect(records).toEqual([]);
  });

  it("an audit failure carries its reason", () => {
    expect(chatRunRecord({ kind: "audit_failure", reason: "persist_failed", runId: "r-1" })).toEqual({ outcome: "audit_failure", runId: "r-1", reason: "persist_failed" });
  });
});
