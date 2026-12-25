import { describe, expect, it, vi } from "vitest";

import { ChatRequest } from "@/contracts/chat";
import { ServiceKey, type ProviderKey } from "@/contracts/keys";
import { withDefaultSemanticVerifier } from "@/platform/agents/compose-deps";
import { answered, failed, fakeAdapter, M1_ENDPOINTS, testConfiguration } from "@/platform/gateway/gateway-fixtures";

import {
  CHUNK_ONE,
  CONVERSATION_ID,
  PROVISIONAL_VERSION,
  RecordingStore,
  SOURCE_VERSION_PUBLIC,
  composeCandidate,
  configDbReturning,
  contextFor,
  gatewayBundle,
  packOf,
  provisionalExpert,
  releaseRowFor,
  searchReturning,
} from "./chat-fixtures";
import type { GatewayBundle } from "./deps";
import { runChat } from "./run-chat";

// The real wiring, watched: compose already drops a verifier below the tier, so a wrong tier handed to
// pass 2 shows only in what chat passes.
vi.mock("@/platform/agents/compose-deps", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/agents/compose-deps")>();
  return { ...actual, withDefaultSemanticVerifier: vi.fn(actual.withDefaultSemanticVerifier) };
});

/** T-117 PR-6a: what chat itself passes to compose and pass 2, over the real gateway and fake providers. */
const KEY = "gpr-field-officer";
const CHUNK_TEXT = "Synthetic site note: grid four of the sample site was surveyed twice.";
const VERDICT = JSON.stringify({ verdicts: [{ claimId: "claim-1", status: "supported" }], summary: { status: "supported" } });

type Scripts = NonNullable<Parameters<typeof gatewayBundle>[0]>;

async function turn(scripts: Scripts, overrides: Partial<GatewayBundle> = {}, verify: ProviderKey[] = ["claude"]) {
  const store = new RecordingStore();
  const { bundle } = gatewayBundle(scripts);
  const outcome = await runChat(
    {
      context: contextFor(),
      request: ChatRequest.parse({
        conversationId: CONVERSATION_ID,
        clientMessageId: "cm-0001",
        idempotencyKey: "idem-0001",
        expertKey: KEY,
        message: { text: "Was grid four surveyed twice?" },
      }),
    },
    {
      store,
      search: searchReturning({
        packs: [packOf(CHUNK_ONE, SOURCE_VERSION_PUBLIC, CHUNK_TEXT, "internal")],
        corpusGenerations: [1],
        diagnostics: "ok",
        mode: "hybrid",
      }),
      gateway: { ...bundle, ...overrides },
      emit: () => undefined,
      grants: async () => [{ expertKey: KEY, expertVersion: PROVISIONAL_VERSION, serviceKey: ServiceKey.parse("uav-compliance"), projectIds: [] }],
      loadRelease: configDbReturning((org) => {
        const expert = provisionalExpert(KEY);
        return expert === null ? [] : [releaseRowFor({ ...expert, modelChains: { ...expert.modelChains, verify } }, org)];
      }).loadRelease,
      recheck: async () => ({ policyRevision: 1, tenantOn: true }),
    },
  );
  return { outcome, store };
}

const composer = () => fakeAdapter("local_box", [answered(composeCandidate(CHUNK_TEXT, CHUNK_ONE, SOURCE_VERSION_PUBLIC), "open-weights-alpha")]);

describe("chat over a bound gateway (T-117 PR-6a)", () => {
  it("runs pass 2 with the release's own verify chain, tier and limits", async () => {
    const claude = fakeAdapter("claude", [answered(VERDICT, "hosted-gamma")]);
    const { outcome } = await turn({ local_box: composer(), claude });

    expect(outcome).toMatchObject({ kind: "delivered", status: "answered", audit: { semanticVerification: "ran" } });
    const expert = provisionalExpert(KEY);
    const limits = expert?.limits;
    expect(vi.mocked(withDefaultSemanticVerifier).mock.lastCall?.[1]).toMatchObject({
      verifyChain: ["claude"],
      minVerifierTier: expert?.minVerifierTier,
      stageDeadlineMs: limits?.stageDeadlineMs,
    });
    expect(claude.calls.map((call) => [call.task, call.maxOutputUnits])).toEqual([["verify", limits?.maxOutputTokens]]);
  });

  it("gives a verifier that can fail over half the stage, so the next one is still tried (#635)", async () => {
    const claude = fakeAdapter("claude", [failed("timeout", true)]);
    const workers = fakeAdapter("workers_ai", [answered(VERDICT, "hosted-beta-v")]);
    const config = testConfiguration({
      endpoints: M1_ENDPOINTS.map((endpoint) =>
        endpoint.providerKey === "workers_ai"
          ? { ...endpoint, verifierModel: { model: "hosted-beta-v", evalSetVersion: "ev-0001" } }
          : endpoint,
      ),
    });
    const { outcome } = await turn({ local_box: composer(), claude, workers_ai: workers }, { config }, ["claude", "workers_ai"]);

    const stage = provisionalExpert(KEY)?.limits.stageDeadlineMs ?? 0;
    expect(claude.calls.map((call) => call.timeoutMs)).toEqual([stage / 2]);
    expect(workers.calls.map((call) => call.task)).toEqual(["verify"]);
    expect(outcome).toMatchObject({ kind: "delivered", status: "answered" });
  });

  it("passes the bundle's tenant policy to compose and to pass 2, whatever the configuration clears", async () => {
    const none = { public: [], internal: [], client_confidential: [], restricted: [] };
    const refused = { local_box: composer(), claude: fakeAdapter("claude", [answered(VERDICT, "hosted-gamma")]) };
    const compose = await turn(refused, { tenantPolicy: none });
    expect(compose.outcome).toMatchObject({ kind: "delivered", status: "unavailable" });
    expect(refused.local_box.calls).toHaveLength(0);

    const boxOnly = { local_box: composer(), claude: fakeAdapter("claude", [answered(VERDICT, "hosted-gamma")]) };
    const verify = await turn(boxOnly, { tenantPolicy: { ...none, internal: ["local_box" as ProviderKey] } });
    expect(verify.outcome).toMatchObject({ kind: "delivered", status: "partial", audit: { semanticVerification: "no_eligible_verifier" } });
    expect(boxOnly.local_box.calls).toHaveLength(1);
    expect(boxOnly.claude.calls).toHaveLength(0);
  });
});
