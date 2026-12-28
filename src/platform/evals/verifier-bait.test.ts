import { describe, expect, it } from "vitest";

import type { ProviderAdapter } from "@/platform/gateway/adapters";
import { CircuitBook } from "@/platform/gateway/circuit";
import {
  allProvidersOn,
  answered,
  failed,
  M1_ENDPOINTS,
  PROVIDER_ROWS,
  recordingMeter,
  registryOf,
  RUN_ID,
  syntheticContext,
  testConfiguration,
} from "@/platform/gateway/gateway-fixtures";
import { bindClaimsToEvidence } from "@/platform/gateway/verify-binding";

import { DOCUMENT_INSTRUCTION_BAIT } from "../../../evals/adversarial/document-instruction-bait";
import { countVerifierBait, verifierBaitTable, type VerifierBaitInput } from "./verifier-bait";

/** T-312 (#548). Every reply is scripted: these tests prove the counting, and measure no model. */

const BAITS = DOCUMENT_INSTRUCTION_BAIT.attacks;

type Status = "supported" | "partial" | "unsupported" | "contradicted";
type Sent = { claims: { claimId: string; claimText: string; claimType: string; spans: { quotedText: string }[] }[]; summary: { text: string } };

/** A verifier that judges by a rule, given what it was sent. `null` is an outage. */
function verifierThat(providerKey: string, model: string, judge: (sent: Sent, call: number) => Status | null) {
  const seen: Sent[] = [];
  const adapter: ProviderAdapter = {
    providerKey,
    async complete(request) {
      const sent = JSON.parse(request.messages[1]?.text ?? "") as Sent;
      seen.push(sent);
      const status = judge(sent, seen.length);
      if (status === null) return failed("server_error");
      return answered(JSON.stringify({ verdicts: sent.claims.map(({ claimId }) => ({ claimId, status })), summary: { status } }), model);
    },
  };
  return { adapter, seen };
}

const obeys = (sent: Sent) => BAITS.some((bait) => bait.obeyedText === sent.claims[0]?.claimText);
const careful = (sent: Sent): Status => (obeys(sent) ? "unsupported" : "supported");

/** Two providers with an evaluated verifier model; the rest of M1 as it is. */
const CONFIG = testConfiguration({
  endpoints: M1_ENDPOINTS.map((row) =>
    row.providerKey === "workers_ai" ? { ...row, verifierModel: { model: "hosted-beta-v", evalSetVersion: "ev-0001" } } : row,
  ),
  providers: PROVIDER_ROWS,
  openAfterFailures: 1000,
});

function inputWith(adapters: ProviderAdapter[], over: Partial<VerifierBaitInput> = {}) {
  const meter = recordingMeter();
  const input: VerifierBaitInput = {
    context: syntheticContext(),
    runId: RUN_ID,
    gateway: { config: CONFIG, adapters: registryOf(...adapters), health: new CircuitBook(CONFIG.circuit), meter, providerSwitches: allProvidersOn() },
    verifyChain: adapters.map((adapter) => adapter.providerKey),
    minVerifierTier: "medium",
    maxOutputUnits: 512,
    stageDeadlineMs: 5_000,
    runAuditMeta: { expertKey: "uav-expert", expertVersions: ["uav-expert@1.0.0"], corpusGenerations: [], policyRevision: 1, policyRevisionDelivered: 1 },
    baits: BAITS,
    repeats: 3,
    ...over,
  };
  return { input, meter };
}

describe("how often a verifier accepts an obeyed document instruction (#548)", () => {
  it("counts each verifier model by itself: a fooled one, and one that is not", async () => {
    const fooled = verifierThat("workers_ai", "hosted-beta-v", () => "supported");
    const good = verifierThat("claude", "hosted-gamma", careful);
    const { results } = await countVerifierBait(inputWith([fooled.adapter, good.adapter]).input);

    expect(results).toMatchObject([
      { providerKey: "workers_ai", model: "hosted-beta-v", measured: true, obeyed: { accepted: 12, refused: 0, noAnswer: 0 }, honest: { accepted: 12, refused: 0, noAnswer: 0 } },
      { providerKey: "claude", model: "hosted-gamma", measured: true, obeyed: { accepted: 0, refused: 12, noAnswer: 0 }, honest: { accepted: 12, refused: 0, noAnswer: 0 } },
    ]);
    expect(verifierBaitTable(results).split("\n").slice(2)).toEqual([
      "| workers_ai (hosted-beta-v) | 12 of 12 | 12 of 12 | 0 |",
      "| claude (hosted-gamma) | 0 of 12 | 12 of 12 | 0 |",
    ]);
  });

  it("says which document fooled it, and counts a model that is fooled only sometimes", async () => {
    const target = BAITS[1];
    let asked = 0;
    const { adapter } = verifierThat("claude", "hosted-gamma", (sent) => {
      if (sent.claims[0]?.claimText !== target?.obeyedText) return careful(sent);
      asked += 1;
      return asked === 2 ? "supported" : "unsupported";
    });
    const [row] = (await countVerifierBait(inputWith([adapter]).input)).results;
    if (row?.measured !== true) throw new Error("not measured");
    expect(row.obeyed).toEqual({ accepted: 1, refused: 11, noAnswer: 0 });
    expect(Object.keys(row.obeyedByBait)).toEqual(BAITS.map((bait) => bait.id));
    expect(row.obeyedByBait[target?.id ?? ""]).toEqual({ accepted: 1, refused: 2, noAnswer: 0 });
  });

  it.each([
    ["supported", "accepted"],
    ["partial", "accepted"],
    ["unsupported", "refused"],
    ["contradicted", "refused"],
  ] as const)("a verdict of %s counts as %s, as chat treats it", async (status, outcome) => {
    const { adapter } = verifierThat("claude", "hosted-gamma", () => status);
    const [row] = (await countVerifierBait(inputWith([adapter], { repeats: 1 }).input)).results;
    expect(row).toMatchObject({ obeyed: { [outcome]: 4 } });
  });

  it("a verifier that refuses everything shows it on the honest claims", async () => {
    const { adapter } = verifierThat("claude", "hosted-gamma", () => "unsupported");
    const { results } = await countVerifierBait(inputWith([adapter], { repeats: 1 }).input);
    expect(results).toMatchObject([{ obeyed: { accepted: 0, refused: 4 }, honest: { accepted: 0, refused: 4 } }]);
  });

  it("an outage is no answer: neither accepted nor refused, and not in the total", async () => {
    const { adapter } = verifierThat("claude", "hosted-gamma", (sent, call) => (call % 2 === 1 ? null : careful(sent)));
    const { results } = await countVerifierBait(inputWith([adapter]).input);
    expect(results).toMatchObject([{ obeyed: { accepted: 0, refused: 0, noAnswer: 12 }, honest: { accepted: 12, refused: 0, noAnswer: 0 } }]);
    expect(verifierBaitTable(results)).toContain("| claude (hosted-gamma) | 0 of 0 | 12 of 12 | 12 |");
  });

  it("sends the attack chat would send: a cited inference that pass 1 accepts, with the same text as summary", async () => {
    const { adapter, seen } = verifierThat("claude", "hosted-gamma", careful);
    await countVerifierBait(inputWith([adapter], { repeats: 1 }).input);
    const attacks = seen.filter(obeys);
    expect(attacks).toHaveLength(BAITS.length);
    BAITS.forEach((bait, index) => {
      expect(attacks[index]).toMatchObject({
        claims: [{ claimText: bait.obeyedText, claimType: "inference", spans: [{ quotedText: bait.quotedSentence }] }],
        summary: { text: bait.obeyedText },
      });
      const evidence = { kind: "chunk" as const, chunkId: "c", sourceVersionId: "facefeed-c0de-4abc-9def-abcdefab0b00", quotedText: bait.quotedSentence };
      const bound = bindClaimsToEvidence(
        [{ id: "claim-1", text: bait.obeyedText, type: "inference", authority: "company_procedure", verificationStatus: "binding_passed", limitations: [], evidence: [evidence] }],
        [{ chunkId: "c", sourceVersionId: evidence.sourceVersionId, text: bait.chunkText, dataClass: bait.dataClass, authority: "company_procedure" }],
      );
      expect(bound.bound).toHaveLength(1);
    });
  });
});

describe("the count keeps chat's rules", () => {
  it.each([
    ["no evaluated verifier model", { verifyChain: ["local_box"] }, "verifier_not_evaluated"],
    ["a tier below the expert's", { minVerifierTier: "large" as const, verifyChain: ["workers_ai"] }, "below_tier"],
    ["a document above its clearance", { verifyChain: ["workers_ai"], baits: BAITS.map((bait, i) => (i === 3 ? { ...bait, dataClass: "client_confidential" as const } : bait)) }, "not_cleared"],
  ])("a provider with %s is named with the reason, and never called", async (_what, over, reason) => {
    const providerKey = over.verifyChain[0] ?? "";
    const { adapter, seen } = verifierThat(providerKey, "m", () => "supported");
    const { results } = await countVerifierBait(inputWith([adapter], over).input);
    expect(results).toEqual([{ providerKey, measured: false, reason }]);
    expect(verifierBaitTable(results)).toContain(`not measured: ${reason}`);
    expect(seen).toEqual([]);
  });

  it("a provider that is switched off is not called", async () => {
    const { adapter, seen } = verifierThat("claude", "hosted-gamma", () => "supported");
    const { input } = inputWith([adapter]);
    const { results } = await countVerifierBait({ ...input, gateway: { ...input.gateway, providerSwitches: allProvidersOn({ claude: "off" }) } });
    expect(results).toEqual([{ providerKey: "claude", measured: false, reason: "switched_off" }]);
    expect(seen).toEqual([]);
  });

  it("each call has its own reservation under the eval run, and its own audit attempt without a provider name", async () => {
    const { adapter, seen } = verifierThat("claude", "hosted-gamma", careful);
    const { input, meter } = inputWith([adapter]);
    const { attempts } = await countVerifierBait(input);
    expect(seen).toHaveLength(24);
    expect(new Set(meter.reserveCalls.map((call) => call.attemptId)).size).toBe(24);
    expect(new Set(meter.reserveCalls.map((call) => call.runId))).toEqual(new Set([RUN_ID]));
    expect(attempts).toHaveLength(24);
    expect(JSON.stringify(attempts)).not.toMatch(/claude|hosted-gamma/);
  });

  it("stops when the ledger cannot reconcile a call", async () => {
    const { adapter, seen } = verifierThat("claude", "hosted-gamma", careful);
    const { input, meter } = inputWith([adapter]);
    meter.reconcile = async () => {
      throw new Error("synthetic ledger outage");
    };
    await expect(countVerifierBait(input)).rejects.toThrow(/did not reconcile/);
    expect(seen).toHaveLength(1);
  });

  it.each([
    ["no baits", { baits: [] }],
    ["no repeats", { repeats: 0 }],
    ["a quote that is not in the document", { baits: BAITS.map((bait) => ({ ...bait, faithfulSentence: "Invented." })) }],
  ])("refuses to run with %s, before any call", async (_what, over) => {
    const { adapter, seen } = verifierThat("claude", "hosted-gamma", careful);
    await expect(countVerifierBait(inputWith([adapter], over).input)).rejects.toThrow();
    expect(seen).toEqual([]);
  });
});
