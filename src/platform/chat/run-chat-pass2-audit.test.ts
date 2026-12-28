import { beforeEach, describe, expect, it } from "vitest";

import { ChatRequest } from "@/contracts/chat";
import { ServiceKey } from "@/contracts/keys";
import { createInMemoryRunAuditStore } from "@/platform/audit/run-audit";
import { answered, failed, fakeAdapter } from "@/platform/gateway/gateway-fixtures";

import {
  CHUNK_ONE,
  CONVERSATION_ID,
  ORG_COMPANY1,
  SOURCE_VERSION_PUBLIC,
  composeCandidate,
  contextFor,
  gatewayBundle,
  packOf,
  RecordingStore,
  searchReturning,
  PROVISIONAL_VERSION,
  provisionalReleases,
} from "./chat-fixtures";
import type { ChatFrame } from "./envelope";
import { runChat } from "./run-chat";

/**
 * The run audit when verifier pass 2 runs (#810 B2 and N1, #297 D-9), over chat's own wiring.
 */

const CHUNK_TEXT = "Synthetic site note: grid four of the sample site was surveyed twice.";
const VERDICT = JSON.stringify({ verdicts: [{ claimId: "claim-1", status: "supported" }], summary: { status: "supported" } });

let store: RecordingStore;
let frames: ChatFrame[];
let audit: ReturnType<typeof createInMemoryRunAuditStore>;
beforeEach(() => {
  store = new RecordingStore();
  frames = [];
  audit = createInMemoryRunAuditStore();
});

async function run(
  claude: ReturnType<typeof fakeAdapter>,
  breakReconcile = false,
  refuseVerifyBudget = false,
  candidate = composeCandidate(CHUNK_TEXT, CHUNK_ONE, SOURCE_VERSION_PUBLIC),
) {
  const gateway = gatewayBundle({ local_box: fakeAdapter("local_box", [answered(candidate, "open-weights-alpha")]), claude }, audit);
  if (refuseVerifyBudget) {
    const reserve = gateway.meter.reserve;
    gateway.meter.reserve = async (input) => {
      if (input.attemptId.includes(":verify:")) {
        throw Object.assign(new Error("synthetic budget refusal"), { code: "P0001" });
      }
      return reserve(input);
    };
  }
  if (breakReconcile) {
    const reconcile = gateway.meter.reconcile;
    gateway.meter.reconcile = async (input) => {
      if (input.attemptId.includes(":verify:")) throw new Error("synthetic ledger fault");
      return reconcile(input);
    };
  }
  const outcome = await runChat(
    {
      context: contextFor(),
      request: ChatRequest.parse({
        conversationId: CONVERSATION_ID,
        clientMessageId: "cm-0001",
        idempotencyKey: "idem-0001",
        expertKey: "gpr-field-officer",
        message: { text: "Was grid four surveyed twice?" },
      }),
    },
    {
      store,
      recheck: async () => ({ policyRevision: 1, tenantOn: true }),
      search: searchReturning({
        packs: [packOf(CHUNK_ONE, SOURCE_VERSION_PUBLIC, CHUNK_TEXT, "internal")],
        corpusGenerations: [7],
        diagnostics: "ok",
        mode: "hybrid",
      }),
      gateway: gateway.bundle,
      emit: (frame) => frames.push(frame),
      grants: async () => [{ expertKey: "gpr-field-officer", expertVersion: PROVISIONAL_VERSION, serviceKey: ServiceKey.parse("uav-compliance"), projectIds: [] }],
      loadRelease: provisionalReleases().loadRelease,
    },
  );
  return { outcome, reserved: gateway.meter.reserveCalls.map((call) => call.attemptId) };
}

describe("the run audit when pass 2 runs", () => {
  it("control: a supported verdict delivers, with one ledger row per reservation", async () => {
    const { outcome, reserved } = await run(fakeAdapter("claude", [answered(VERDICT, "hosted-gamma")]));
    expect(outcome).toMatchObject({ kind: "delivered", status: "answered", persisted: true });
    if (outcome.kind !== "delivered") return;
    expect(reserved).toHaveLength(2);
    expect((await audit.listAttempts(ORG_COMPANY1, outcome.runId)).map((row) => row.attemptId)).toEqual(reserved);
  });

  it("the ledger and the commit say who composed and who verified, at which place and tier, and the answer does not (T-215, T-313)", async () => {
    const { outcome } = await run(fakeAdapter("claude", [answered(VERDICT, "hosted-gamma")]));
    if (outcome.kind !== "delivered") throw new Error("expected a delivered run");
    const ledger = await audit.listAttempts(ORG_COMPANY1, outcome.runId);
    expect(ledger.map((row) => [row.attemptId.split(":")[2], row.providerKey, row.chainPosition, row.capabilityTier])).toEqual([
      ["compose", "local_box", 1, "medium"],
      ["verify", "claude", 1, "large"],
    ]);
    expect(audit.commits()).toEqual([
      expect.objectContaining({ expertVersions: [`gpr-field-officer@${PROVISIONAL_VERSION}`], corpusGenerations: [7], matrixRevision: "7" }),
    ]);
    const wire = JSON.stringify(frames);
    for (const row of ledger) {
      expect(wire).not.toContain(row.providerKey);
      expect(wire).not.toContain(row.model);
    }
  });

  it("a verify attempt that failed is in the ledger too: the gateway appends only for a call that answered", async () => {
    const { outcome, reserved } = await run(fakeAdapter("claude", [failed("timeout", true)]));
    expect(outcome.kind).toBe("delivered");
    if (outcome.kind !== "delivered") return;
    // Compose and the verify that timed out: an outage does not pay for a second compose (#549).
    expect(reserved).toHaveLength(2);
    const ledger = await audit.listAttempts(ORG_COMPANY1, outcome.runId);
    expect(ledger.map((row) => row.attemptId).sort()).toEqual([...reserved].sort());
    expect(ledger.filter((row) => row.attemptId.includes(":verify:")).map((row) => row.outcome)).toEqual(["timeout"]);
  });

  it("a budget refusal on the verifier that leaves nothing to show is committed as budget_exhausted (#810 E2)", async () => {
    // An inference is withheld without a verifier, so the run ends refused (#549).
    const inference = composeCandidate(CHUNK_TEXT, CHUNK_ONE, SOURCE_VERSION_PUBLIC).replace('"source_fact"', '"inference"');
    const { outcome } = await run(fakeAdapter("claude", [answered(VERDICT, "hosted-gamma")]), false, true, inference);
    expect(outcome).toMatchObject({ kind: "delivered", status: "refused" });
    expect(audit.commits()).toEqual([expect.objectContaining({ refusalMarker: "budget_exhausted" })]);
    expect(JSON.stringify(frames)).not.toContain(CHUNK_TEXT);
  });

  it("a budget refusal on the verifier that leaves a quote is committed as partial with budget_exhausted (#922)", async () => {
    const { outcome } = await run(fakeAdapter("claude", [answered(VERDICT, "hosted-gamma")]), false, true);
    expect(outcome).toMatchObject({ kind: "delivered", status: "partial", audit: { budgetRefused: true } });
    expect(audit.commits()).toEqual([
      expect.objectContaining({ answerStatus: "partial", refusalMarker: "budget_exhausted" }),
    ]);
  });

  it.each(["timeout", "server_error"] as const)("a partial run after a verifier %s carries no marker (#922)", async (outage) => {
    const { outcome } = await run(fakeAdapter("claude", [failed(outage, true)]));
    expect(outcome).toMatchObject({ kind: "delivered", status: "partial" });
    expect(audit.commits()).toEqual([expect.objectContaining({ answerStatus: "partial", refusalMarker: null })]);
  });

  it("a throw out of compose is a failed audit: a spent reservation may have no row, so the run is never committed", async () => {
    const { outcome, reserved } = await run(fakeAdapter("claude", [answered(VERDICT, "hosted-gamma")]), true);

    expect(outcome).toMatchObject({ kind: "audit_failure", reason: "compose_failed" });
    if (outcome.kind !== "audit_failure") return;
    // The hole is real: two reservations were spent and only the compose attempt has a row.
    expect(reserved).toHaveLength(2);
    expect(await audit.listAttempts(ORG_COMPANY1, outcome.runId)).toHaveLength(1);
    expect(audit.commits()).toEqual([]);
    expect(store.completed).toEqual([]);
    const last = frames.at(-1);
    expect(last).toMatchObject({ kind: "answer", persisted: false, answer: { status: "unavailable", claims: [] } });
    expect(JSON.stringify(frames)).not.toContain(CHUNK_TEXT);
  });
});
