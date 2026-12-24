import { describe, expect, it } from "vitest";

import type { Claim } from "@/contracts/answer";
import type { DataClass } from "@/contracts/data-class";
import type { ProviderKey } from "@/contracts/keys";

import type { AdapterCallOutcome } from "./adapters";
import type { GatewayDeps } from "./call";
import type { RouteDecision } from "./route";
import { CircuitBook } from "./circuit";
import {
  answered,
  fakeAdapter,
  failed,
  M1_ENDPOINTS,
  PROVIDER_ROWS,
  recordingMeter,
  registryOf,
  RUN_ID,
  syntheticContext,
  testConfiguration,
  type FixtureOptions,
  allProvidersOn,
} from "./gateway-fixtures";
import {
  buildPass2Claims,
  buildPass2Messages,
  createSemanticVerifier,
  pass2PayloadIsClaimSpanOnly,
} from "./verifier-pass2";
import type { RunEvidence } from "./verify-binding";

const VERSION = "11111111-1111-4111-8111-111111111101";

function chunkClaim(id: string, text: string, quoted: string): Claim {
  return {
    id,
    text,
    type: "requirement",
    authority: "manual",
    verificationStatus: "binding_passed",
    limitations: [],
    evidence: [
      {
        kind: "chunk",
        chunkId: "chk-0001",
        sourceVersionId: VERSION,
        span: { startChar: 0, endChar: quoted.length },
        quotedText: quoted,
      },
    ],
  };
}

const EVIDENCE: RunEvidence[] = [
  {
    chunkId: "chk-0001",
    sourceVersionId: VERSION,
    text: "Calibrate the antenna before every survey flight.",
    dataClass: "internal",
    authority: "manual",
  },
];

function harness(
  scripts: Partial<Record<ProviderKey, AdapterCallOutcome[]>>,
  fixture: FixtureOptions = {},
): {
  adapters: Map<ProviderKey, ReturnType<typeof fakeAdapter>>;
  deps: GatewayDeps;
} {
  const list = (Object.entries(scripts) as [ProviderKey, AdapterCallOutcome[]][]).map(
    ([key, script]) => fakeAdapter(key, script),
  );
  const adapters = new Map(list.map((a) => [a.providerKey, a]));
  return {
    adapters,
    deps: {
      config: testConfiguration(fixture),
      adapters: registryOf(...list),
      health: new CircuitBook(testConfiguration(fixture).circuit),
      meter: recordingMeter(),
      providerSwitches: allProvidersOn(),
      clock: () => 1_700_000_000_000,
    },
  };
}

const META_BASE = {
  context: syntheticContext(),
  runId: RUN_ID,
  maxOutputUnits: 512,
  callTimeoutMs: 5_000,
  stageDeadlineMs: 30_000,
  minVerifierTier: "large" as const,
  composedWith: { providerKey: "local_box" as const, model: "open-weights-alpha" },
};

/**
 * A verifier route as compose hands it over (#532): its data class is the run's and only its
 * `eligible` providers may be called. Entries other than the provider key are placeholders.
 */
function routeOver(dataClass: DataClass, providers: readonly ProviderKey[]): RouteDecision {
  return {
    task: "verify",
    dataClass,
    eligible: providers.map((providerKey, index) => ({
      providerKey,
      chainPosition: index + 1,
      capabilityTier: "large",
      costRank: index + 1,
      model: "placeholder",
    })),
    skipped: [],
    matrixRevision: 7,
  };
}

// Deliberately wide: these tests exercise the gateway's own clearance, tier and composer rules.
const INTERNAL_ROUTE = routeOver("internal", ["claude", "workers_ai"]);
const CONFIDENTIAL_ROUTE = routeOver("client_confidential", [
  "local_box",
  "claude",
  "workers_ai",
  "deepseek",
  "openrouter",
]);

describe("buildPass2Claims / messages (claim+span only)", () => {
  it("includes only claim text and cited span quotes — never the question or pack", () => {
    const claims = [chunkClaim("c1", "Calibration is required.", "Calibrate the antenna")];
    const built = buildPass2Claims(claims, EVIDENCE);
    expect(built).toEqual([
      {
        claimId: "c1",
        claimText: "Calibration is required.",
        claimType: "requirement",
        spans: [{ chunkId: "chk-0001", quotedText: "Calibrate the antenna" }],
      },
    ]);
    const messages = buildPass2Messages(built);
    expect(pass2PayloadIsClaimSpanOnly(messages)).toBe(true);
    const user = messages.find((m) => m.role === "user")?.text ?? "";
    expect(user).toContain("Calibration is required.");
    expect(user).toContain("Calibrate the antenna");
    expect(user).not.toContain("Question:");
    expect(user).not.toContain("Evidence pack:");
  });
});

describe("createSemanticVerifier", () => {
  it("delivers a supported verdict from claim text + cited spans only", async () => {
    const h = harness({
      claude: [
        answered(
          JSON.stringify({
            verdicts: [{ claimId: "c1", status: "supported", reason: "Span states it." }],
          }),
          "hosted-gamma",
        ),
      ],
    });
    const port = createSemanticVerifier(h.deps, {
      ...META_BASE,
      verifyChain: ["claude"],
    });

    const { verdicts } = await port.verify({
      claims: [chunkClaim("c1", "Calibration is required.", "Calibrate the antenna")],
      evidence: EVIDENCE,
      route: INTERNAL_ROUTE,
      tenantPolicy: undefined,
      composedWith: META_BASE.composedWith,
    });

    const claude = h.adapters.get("claude")!;
    expect(claude.calls).toHaveLength(1);
    const blob = claude.calls[0]!.messages.map((m) => m.text).join("\n");
    expect(blob).not.toContain("Question:");
    expect(blob).not.toContain("Evidence pack:");
    expect(verdicts).toEqual([
      { claimId: "c1", status: "supported", reason: "Span states it." },
    ]);
  });

  it("for verify on client_confidential, a failing Claude never falls through to DeepSeek, OpenRouter or the box", async () => {
    // Claude fails, so the chain *would* reach the later providers if clearance or #9 let it.
    const h = harness({
      claude: [failed("connection"), failed("connection")],
      deepseek: [answered(JSON.stringify({ verdicts: [{ claimId: "c1", status: "supported" }] }), "hosted-delta")],
      openrouter: [answered(JSON.stringify({ verdicts: [{ claimId: "c1", status: "supported" }] }), "hosted-epsilon")],
      local_box: [answered(JSON.stringify({ verdicts: [{ claimId: "c1", status: "supported" }] }), "open-weights-alpha")],
    });

    const port = createSemanticVerifier(h.deps, {
      ...META_BASE,
      composedWith: { providerKey: "workers_ai", model: "hosted-beta" },
      verifyChain: ["local_box", "claude", "workers_ai", "deepseek", "openrouter"],
    });

    const { verdicts, notRun } = await port.verify({
      claims: [chunkClaim("c1", "Calibration is required.", "Calibrate the antenna")],
      evidence: EVIDENCE,
      route: CONFIDENTIAL_ROUTE,
      tenantPolicy: undefined,
      composedWith: { providerKey: "workers_ai", model: "hosted-beta" },
    });

    expect(h.adapters.get("claude")!.calls.length).toBeGreaterThanOrEqual(1);
    expect(h.adapters.get("deepseek")!.calls).toHaveLength(0);
    expect(h.adapters.get("openrouter")!.calls).toHaveLength(0);
    // Issue #9: the box has no F35-recorded verifier model, so it never verifies.
    expect(h.adapters.get("local_box")!.calls).toHaveLength(0);
    expect(verdicts).toEqual([]);
    expect(notRun).toBe("verifier_unavailable");
  });

  it("the composing model is never its own verifier: Claude composed, so nothing verifies", async () => {
    const h = harness({
      claude: [answered(JSON.stringify({ verdicts: [{ claimId: "c1", status: "supported" }] }), "hosted-gamma")],
    });
    const port = createSemanticVerifier(h.deps, {
      ...META_BASE,
      composedWith: { providerKey: "claude", model: "hosted-gamma" },
      verifyChain: ["claude"],
    });
    const { verdicts, notRun } = await port.verify({
      claims: [chunkClaim("c1", "Calibration is required.", "Calibrate the antenna")],
      evidence: EVIDENCE,
      route: INTERNAL_ROUTE,
      tenantPolicy: undefined,
      composedWith: { providerKey: "claude", model: "hosted-gamma" },
    });
    expect(h.adapters.get("claude")!.calls).toHaveLength(0);
    expect(verdicts).toEqual([]);
    expect(notRun).toBe("verifier_unavailable");
  });

  it("the composer named on the call wins over the one fixed at construction (supervisor round 1 on #284)", async () => {
    // Built while local_box composed; the retry composed with Claude, so Claude must not verify it.
    const h = harness({
      claude: [answered(JSON.stringify({ verdicts: [{ claimId: "c1", status: "supported" }] }), "hosted-gamma")],
    });
    const port = createSemanticVerifier(h.deps, {
      ...META_BASE,
      verifyChain: ["claude"],
    });
    const { verdicts, notRun } = await port.verify({
      claims: [chunkClaim("c1", "Calibration is required.", "Calibrate the antenna")],
      evidence: EVIDENCE,
      route: INTERNAL_ROUTE,
      tenantPolicy: undefined,
      composedWith: { providerKey: "claude", model: "hosted-gamma" },
      composePass: 2,
    });
    expect(h.adapters.get("claude")!.calls).toHaveLength(0);
    expect(verdicts).toEqual([]);
    expect(notRun).toBe("verifier_unavailable");
  });

  it("a verifier below minVerifierTier is skipped rather than trusted", async () => {
    const h = harness(
      {
        claude: [answered(JSON.stringify({ verdicts: [{ claimId: "c1", status: "supported" }] }), "hosted-gamma")],
      },
      {
        providers: PROVIDER_ROWS.map((row) =>
          row.providerKey === "claude" ? { ...row, capabilityTier: "medium" as const } : row,
        ),
      },
    );
    const port = createSemanticVerifier(h.deps, {
      ...META_BASE,
      minVerifierTier: "large",
      verifyChain: ["claude"],
    });
    const { verdicts, notRun } = await port.verify({
      claims: [chunkClaim("c1", "Calibration is required.", "Calibrate the antenna")],
      evidence: EVIDENCE,
      route: INTERNAL_ROUTE,
      tenantPolicy: undefined,
      composedWith: META_BASE.composedWith,
    });
    expect(h.adapters.get("claude")!.calls).toHaveLength(0);
    expect(verdicts).toEqual([]);
    expect(notRun).toBe("verifier_unavailable");
  });

  it("a claim whose cited spans resolve to nothing is unsupported without asking a model", async () => {
    const h = harness({
      claude: [answered(JSON.stringify({ verdicts: [{ claimId: "c1", status: "supported" }] }), "hosted-gamma")],
    });
    const port = createSemanticVerifier(h.deps, {
      ...META_BASE,
      verifyChain: ["claude"],
    });
    const { verdicts } = await port.verify({
      claims: [chunkClaim("c1", "Calibration is required.", "Calibrate the antenna")],
      evidence: [],
      route: INTERNAL_ROUTE,
      tenantPolicy: undefined,
      composedWith: META_BASE.composedWith,
    });
    expect(h.adapters.get("claude")!.calls).toHaveLength(0);
    expect(verdicts).toEqual([{ claimId: "c1", status: "unsupported", reason: "no_cited_span" }]);
  });

  it("malformed verifier output is an outage, not a verdict (does not crash)", async () => {
    const h = harness({
      claude: [answered("not-json-at-all", "hosted-gamma")],
    });
    const port = createSemanticVerifier(h.deps, {
      ...META_BASE,
      verifyChain: ["claude"],
    });

    const { verdicts, notRun } = await port.verify({
      claims: [chunkClaim("c1", "Calibration is required.", "Calibrate the antenna")],
      evidence: EVIDENCE,
      route: INTERNAL_ROUTE,
      tenantPolicy: undefined,
      composedWith: META_BASE.composedWith,
    });
    expect(verdicts).toEqual([]);
    expect(notRun).toBe("verifier_unavailable");
  });
});

function chunkClaimOn(id: string, chunkId: string, quoted: string): Claim {
  const claim = chunkClaim(id, `Claim ${id}.`, quoted);
  return { ...claim, evidence: claim.evidence.map((ref) => ({ ...ref, chunkId })) };
}

const TWO_CHUNKS: RunEvidence[] = [
  ...EVIDENCE,
  {
    chunkId: "chk-0002",
    sourceVersionId: VERSION,
    text: "Ground the aircraft before removing the payload bay.",
    dataClass: "internal",
    authority: "manual",
  },
];

describe("pass 2 verifies the summary (#457 ruling §1.2)", () => {
  const SUMMARY = "Calibrate the antenna and ground the aircraft.";
  const claims = [
    chunkClaimOn("c1", "chk-0001", "Calibrate the antenna"),
    chunkClaimOn("c2", "chk-0002", "Ground the aircraft"),
    // Same span as c1: the summary's span list is a de-duplicated union.
    chunkClaimOn("c3", "chk-0001", "Calibrate the antenna"),
  ];

  it("sends the summary with only the union of the claims' cited spans, in the same call", async () => {
    const h = harness({
      claude: [
        answered(
          JSON.stringify({
            verdicts: ["c1", "c2", "c3"].map((claimId) => ({ claimId, status: "supported" })),
            summary: { status: "supported", reason: "Both spans state it." },
          }),
          "hosted-gamma",
        ),
      ],
    });
    const port = createSemanticVerifier(h.deps, { ...META_BASE, verifyChain: ["claude"] });
    const result = await port.verify({
      claims,
      evidence: TWO_CHUNKS,
      route: INTERNAL_ROUTE,
      tenantPolicy: undefined,
      composedWith: META_BASE.composedWith,
      summary: SUMMARY,
    });

    const calls = h.adapters.get("claude")!.calls;
    expect(calls).toHaveLength(1);
    expect(pass2PayloadIsClaimSpanOnly(calls[0]!.messages)).toBe(true);
    const user = JSON.parse(calls[0]!.messages.find((m) => m.role === "user")!.text) as Record<string, unknown>;
    expect(Object.keys(user).sort()).toEqual(["claims", "summary"]);
    expect(user.summary).toEqual({
      text: SUMMARY,
      spans: [
        { chunkId: "chk-0001", quotedText: "Calibrate the antenna" },
        { chunkId: "chk-0002", quotedText: "Ground the aircraft" },
      ],
    });
    expect(result.summaryVerdict).toEqual({ status: "supported", reason: "Both spans state it." });
    expect(result.verifiedBy).toEqual({
      providerKey: "claude",
      model: "hosted-gamma",
      chainPosition: 1,
      capabilityTier: "large",
    });
    expect(result.attempts).toHaveLength(1);
  });

  it("a summary sent but left out of the verifier's reply fails closed as unsupported", async () => {
    const h = harness({
      claude: [answered(JSON.stringify({ verdicts: [{ claimId: "c1", status: "supported" }] }), "hosted-gamma")],
    });
    const port = createSemanticVerifier(h.deps, { ...META_BASE, verifyChain: ["claude"] });
    const result = await port.verify({
      claims: [claims[0]!],
      evidence: TWO_CHUNKS,
      route: INTERNAL_ROUTE,
      tenantPolicy: undefined,
      composedWith: META_BASE.composedWith,
      summary: SUMMARY,
    });
    expect(result.verdicts).toEqual([{ claimId: "c1", status: "supported" }]);
    expect(result.summaryVerdict).toEqual({ status: "unsupported", reason: "missing_verdict" });
  });

  it("without a summary nothing extra is sent and no summary verdict is returned", async () => {
    const h = harness({
      claude: [answered(JSON.stringify({ verdicts: [{ claimId: "c1", status: "supported" }] }), "hosted-gamma")],
    });
    const port = createSemanticVerifier(h.deps, { ...META_BASE, verifyChain: ["claude"] });
    const result = await port.verify({
      claims: [claims[0]!],
      evidence: TWO_CHUNKS,
      route: INTERNAL_ROUTE,
      tenantPolicy: undefined,
      composedWith: META_BASE.composedWith,
    });
    const user = JSON.parse(h.adapters.get("claude")!.calls[0]!.messages.find((m) => m.role === "user")!.text);
    expect(Object.keys(user)).toEqual(["claims"]);
    expect(result.summaryVerdict).toBeUndefined();
  });

  it("an unavailable verifier gives the summary no verdict, like the claims (#549)", async () => {
    const h = harness({ claude: [failed("connection")] });
    const port = createSemanticVerifier(h.deps, { ...META_BASE, verifyChain: ["claude"] });
    const result = await port.verify({
      claims: [claims[0]!],
      evidence: TWO_CHUNKS,
      route: INTERNAL_ROUTE,
      tenantPolicy: undefined,
      composedWith: META_BASE.composedWith,
      summary: SUMMARY,
    });
    expect(result.notRun).toBe("verifier_unavailable");
    expect(result.verdicts).toEqual([]);
    expect(result.summaryVerdict).toBeUndefined();
    expect(result.verifiedBy).toBeNull();
  });
});

describe("malformed or off-schema verifier output advances to the next verify provider (T-215 acceptance)", () => {
  // Workers AI given an evaluated verifier model so the verify chain has a second eligible tier;
  // the chain follows DEFAULT_TASK_CHAIN_ORDER.verify (Claude before Workers AI).
  const TWO_VERIFIERS: FixtureOptions = {
    endpoints: [
      { providerKey: "local_box", model: "open-weights-alpha" },
      {
        providerKey: "workers_ai",
        model: "hosted-beta",
        verifierModel: { model: "hosted-beta-v", evalSetVersion: "ev-0001" },
      },
      {
        providerKey: "claude",
        model: "hosted-gamma",
        verifierModel: { model: "hosted-gamma", evalSetVersion: "ev-0001" },
      },
      { providerKey: "deepseek", model: "hosted-delta" },
      { providerKey: "openrouter", model: "hosted-epsilon" },
    ],
  };
  const SUPPORTED = JSON.stringify({ verdicts: [{ claimId: "c1", status: "supported" }] });

  async function run(claudeReply: string, workersReply: string) {
    const h = harness(
      {
        claude: [answered(claudeReply, "hosted-gamma")],
        workers_ai: [answered(workersReply, "hosted-beta-v")],
      },
      TWO_VERIFIERS,
    );
    const port = createSemanticVerifier(h.deps, {
      ...META_BASE,
      minVerifierTier: "medium",
      verifyChain: ["claude", "workers_ai"],
    });
    const result = await port.verify({
      claims: [chunkClaim("c1", "Calibration is required.", "Calibrate the antenna")],
      evidence: EVIDENCE,
      route: INTERNAL_ROUTE,
      tenantPolicy: undefined,
      composedWith: META_BASE.composedWith,
    });
    return { h, result };
  }

  it.each([
    ["not JSON at all", "not-json-at-all"],
    ["an off-schema status", JSON.stringify({ verdicts: [{ claimId: "c1", status: "probably" }] })],
    ["an extra key", JSON.stringify({ verdicts: [{ claimId: "c1", status: "supported" }], note: "x" })],
  ])("%s from Claude advances to Workers AI, whose verdict is used", async (_label, claudeReply) => {
    const { h, result } = await run(claudeReply, SUPPORTED);
    expect(h.adapters.get("claude")!.calls).toHaveLength(1);
    expect(h.adapters.get("workers_ai")!.calls).toHaveLength(1);
    expect(result.verdicts).toEqual([{ claimId: "c1", status: "supported" }]);
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts[0]?.outcome).toBe("invalid_output");
    expect(result.attempts[1]?.outcome).toBe("answered");
    expect(result.verifiedBy?.providerKey).toBe("workers_ai");
    expect(result.verifiedBy?.model).toBe("hosted-beta-v");
  });

  it("both providers malformed → no verdicts, no verifier recorded, no throw", async () => {
    const { result } = await run("not-json-at-all", JSON.stringify({ verdicts: "nope" }));
    expect(result.verdicts).toEqual([]);
    expect(result.notRun).toBe("verifier_unavailable");
    expect(result.verifiedBy).toBeNull();
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts.every((attempt) => attempt.outcome === "invalid_output")).toBe(true);
  });
});

describe("a verdict that contradicts itself verifies nothing (issue #634)", () => {
  it.each([
    ["unsupported then supported", "unsupported", "supported"],
    ["supported then unsupported", "supported", "unsupported"],
  ])("status given twice, %s, is no verdict at all", async (_order, first, second) => {
    const h = harness({
      claude: [
        answered(
          `{"verdicts":[{"claimId":"c1","status":"${first}","status":"${second}"}]}`,
          "hosted-gamma",
        ),
      ],
    });
    const port = createSemanticVerifier(h.deps, { ...META_BASE, verifyChain: ["claude"] });
    const result = await port.verify({
      claims: [chunkClaim("c1", "Calibration is required.", "Calibrate the antenna")],
      evidence: EVIDENCE,
      route: INTERNAL_ROUTE,
      tenantPolicy: undefined,
      composedWith: META_BASE.composedWith,
    });
    expect(result.verdicts).toEqual([]);
    expect(result.notRun).toBe("verifier_unavailable");
    expect(result.attempts[0]?.outcome).toBe("invalid_output");
  });
});

describe("pass 2 calls only what the run's verifier route made eligible (#532)", () => {
  const TWO_VERIFIERS: FixtureOptions = {
    endpoints: [
      { providerKey: "local_box", model: "open-weights-alpha" },
      {
        providerKey: "workers_ai",
        model: "hosted-beta",
        verifierModel: { model: "hosted-beta-v", evalSetVersion: "ev-0001" },
      },
      {
        providerKey: "claude",
        model: "hosted-gamma",
        verifierModel: { model: "hosted-gamma", evalSetVersion: "ev-0001" },
      },
      { providerKey: "deepseek", model: "hosted-delta" },
      { providerKey: "openrouter", model: "hosted-epsilon" },
    ],
  };
  const SUPPORTED = JSON.stringify({ verdicts: [{ claimId: "c1", status: "supported" }] });

  it("a chain provider absent from route.eligible is never called", async () => {
    const h = harness(
      {
        claude: [answered(SUPPORTED, "hosted-gamma")],
        workers_ai: [answered(SUPPORTED, "hosted-beta-v")],
      },
      TWO_VERIFIERS,
    );
    const port = createSemanticVerifier(h.deps, {
      ...META_BASE,
      minVerifierTier: "medium",
      verifyChain: ["claude", "workers_ai"],
    });
    const result = await port.verify({
      claims: [chunkClaim("c1", "Calibration is required.", "Calibrate the antenna")],
      evidence: EVIDENCE,
      route: routeOver("internal", ["workers_ai"]),
      tenantPolicy: undefined,
      composedWith: META_BASE.composedWith,
    });
    expect(h.adapters.get("claude")!.calls).toHaveLength(0);
    expect(h.adapters.get("workers_ai")!.calls).toHaveLength(1);
    expect(result.verdicts).toEqual([{ claimId: "c1", status: "supported" }]);
  });

  it("nothing eligible left: pass 2 reports that it did not run, with no verdicts and no call", async () => {
    const h = harness({ claude: [answered(SUPPORTED, "hosted-gamma")] });
    const port = createSemanticVerifier(h.deps, { ...META_BASE, verifyChain: ["claude"] });
    const result = await port.verify({
      claims: [chunkClaim("c1", "Calibration is required.", "Calibrate the antenna")],
      evidence: EVIDENCE,
      route: routeOver("internal", []),
      tenantPolicy: undefined,
      composedWith: META_BASE.composedWith,
      summary: "Calibrate first.",
    });
    expect(h.adapters.get("claude")!.calls).toHaveLength(0);
    expect(result.notRun).toBe("no_eligible_verifier");
    expect(result.verdicts).toEqual([]);
    expect(result.summaryVerdict).toBeUndefined();
    expect(result.verifiedBy).toBeNull();
    expect(result.attempts).toEqual([]);
  });

  it("the route's data class is sent to the gateway, not a looser one fixed at wiring", async () => {
    // Wired for internal; the run is client_confidential. Claude fails, so only clearance can stop
    // the gateway falling through to Workers AI (cleared to internal only).
    const h = harness(
      {
        claude: [failed("connection"), failed("connection")],
        workers_ai: [answered(SUPPORTED, "hosted-beta-v")],
      },
      TWO_VERIFIERS,
    );
    const port = createSemanticVerifier(h.deps, {
      ...META_BASE,
      minVerifierTier: "medium",
      verifyChain: ["claude", "workers_ai"],
    });
    const result = await port.verify({
      claims: [chunkClaim("c1", "Calibration is required.", "Calibrate the antenna")],
      evidence: EVIDENCE,
      // An over-wide route: the gateway's own clearance check must still hold.
      route: routeOver("client_confidential", ["claude", "workers_ai"]),
      tenantPolicy: undefined,
      composedWith: META_BASE.composedWith,
    });
    expect(h.adapters.get("workers_ai")!.calls).toHaveLength(0);
    expect(result.verdicts).toEqual([]);
    expect(result.notRun).toBe("verifier_unavailable");
  });

  it("a route below a cited span's data class cannot carry that span to a provider not cleared for it", async () => {
    // The route says internal, but the cited chunk is client_confidential. Claude fails, so only the
    // span's own class can stop the gateway falling through to Workers AI (cleared to internal only).
    const h = harness(
      {
        claude: [failed("connection"), failed("connection")],
        workers_ai: [answered(SUPPORTED, "hosted-beta-v")],
      },
      TWO_VERIFIERS,
    );
    const port = createSemanticVerifier(h.deps, {
      ...META_BASE,
      minVerifierTier: "medium",
      verifyChain: ["claude", "workers_ai"],
    });
    const result = await port.verify({
      claims: [chunkClaim("c1", "Calibration is required.", "Calibrate the antenna")],
      evidence: [{ ...EVIDENCE[0]!, dataClass: "client_confidential" }],
      route: routeOver("internal", ["claude", "workers_ai"]),
      tenantPolicy: undefined,
      composedWith: META_BASE.composedWith,
    });
    expect(h.adapters.get("workers_ai")!.calls).toHaveLength(0);
    expect(result.verdicts).toEqual([]);
    expect(result.notRun).toBe("verifier_unavailable");
    expect(result.verifiedBy).toBeNull();
  });

  it("the tenant policy on the call is enforced by the gateway, not one fixed at wiring", async () => {
    const h = harness(
      {
        claude: [answered(SUPPORTED, "hosted-gamma")],
        workers_ai: [answered(SUPPORTED, "hosted-beta-v")],
      },
      TWO_VERIFIERS,
    );
    const port = createSemanticVerifier(h.deps, {
      ...META_BASE,
      minVerifierTier: "medium",
      verifyChain: ["claude", "workers_ai"],
    });
    const result = await port.verify({
      claims: [chunkClaim("c1", "Calibration is required.", "Calibrate the antenna")],
      evidence: EVIDENCE,
      route: routeOver("internal", ["claude", "workers_ai"]),
      tenantPolicy: { internal: ["local_box", "workers_ai"] },
      composedWith: META_BASE.composedWith,
    });
    expect(h.adapters.get("claude")!.calls).toHaveLength(0);
    expect(result.verifiedBy?.providerKey).toBe("workers_ai");
  });
});

describe("a reply that judges one claim more than once fails that claim closed", () => {
  const twoClaims = [
    chunkClaimOn("c1", "chk-0001", "Calibrate the antenna"),
    chunkClaimOn("c2", "chk-0002", "Ground the aircraft"),
  ];

  async function verifyWith(reply: unknown) {
    const h = harness({ claude: [answered(JSON.stringify(reply), "hosted-gamma")] });
    const port = createSemanticVerifier(h.deps, { ...META_BASE, verifyChain: ["claude"] });
    return port.verify({
      claims: twoClaims,
      evidence: TWO_CHUNKS,
      route: INTERNAL_ROUTE,
      tenantPolicy: undefined,
      composedWith: META_BASE.composedWith,
      summary: "Calibrate the antenna and ground the aircraft.",
    });
  }

  it.each([
    ["unsupported then supported", ["unsupported", "supported"]],
    ["supported then unsupported", ["supported", "unsupported"]],
    ["contradicted then supported", ["contradicted", "supported"]],
    // Agreeing entries are still a reply that did not follow its contract: neither is trusted.
    ["supported twice", ["supported", "supported"]],
  ] as const)("%s: the claim is unsupported, whichever entry came last", async (_label, statuses) => {
    const result = await verifyWith({
      verdicts: [
        ...statuses.map((status) => ({ claimId: "c1", status, reason: "Span states it." })),
        { claimId: "c2", status: "supported", reason: "Span states it." },
      ],
      summary: { status: "supported", reason: "Both spans state it." },
    });
    expect(result.verdicts).toEqual([
      { claimId: "c1", status: "unsupported", reason: "duplicate_verdict" },
      // The rest of the reply stands: one repeated claim does not void the others.
      { claimId: "c2", status: "supported", reason: "Span states it." },
    ]);
    expect(result.summaryVerdict).toEqual({ status: "supported", reason: "Both spans state it." });
    expect(result.verifiedBy?.providerKey).toBe("claude");
  });

  it("entries for a repeated claim that are not adjacent are still caught", async () => {
    const result = await verifyWith({
      verdicts: [
        { claimId: "c1", status: "unsupported" },
        { claimId: "c2", status: "partial" },
        { claimId: "c1", status: "supported" },
      ],
      summary: { status: "supported" },
    });
    expect(result.verdicts).toEqual([
      { claimId: "c1", status: "unsupported", reason: "duplicate_verdict" },
      { claimId: "c2", status: "partial" },
    ]);
  });

  it("a repeated verdict for a claim that was never sent changes nothing", async () => {
    const result = await verifyWith({
      verdicts: [
        { claimId: "c1", status: "supported" },
        { claimId: "c2", status: "supported" },
        { claimId: "not-sent", status: "unsupported" },
        { claimId: "not-sent", status: "supported" },
      ],
      summary: { status: "supported" },
    });
    expect(result.verdicts).toEqual([
      { claimId: "c1", status: "supported" },
      { claimId: "c2", status: "supported" },
    ]);
  });
});

describe("a ledger fault during pass 2 is not a verdict on the claims (issue #605)", () => {
  const TWO_VERIFIERS: FixtureOptions = {
    endpoints: M1_ENDPOINTS.map((endpoint) =>
      endpoint.providerKey === "workers_ai"
        ? { ...endpoint, verifierModel: { model: "hosted-beta-v", evalSetVersion: "ev-0001" } }
        : endpoint,
    ),
  };
  const VERIFY_INPUT = {
    claims: [chunkClaim("c1", "Calibration is required.", "Calibrate the antenna")],
    evidence: EVIDENCE,
    route: INTERNAL_ROUTE,
    tenantPolicy: undefined,
    composedWith: META_BASE.composedWith,
  };

  it("a rejected reconcile makes verify() reject, without the ledger's own text", async () => {
    const h = harness({
      claude: [answered(JSON.stringify({ verdicts: [{ claimId: "c1", status: "supported" }] }), "hosted-gamma")],
    });
    h.deps.meter.reconcile = () => Promise.reject(new Error("synthetic ledger text"));
    const port = createSemanticVerifier(h.deps, { ...META_BASE, verifyChain: ["claude"] });
    const error = await port.verify(VERIFY_INPUT).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain("synthetic ledger text");
  });

  it("a refused reserve is an outage: no verdicts, and the run goes on (#549)", async () => {
    const h = harness({ claude: [failed("connection")] });
    h.deps.meter.reserve = () => Promise.reject(new Error("synthetic refusal"));
    const port = createSemanticVerifier(h.deps, { ...META_BASE, verifyChain: ["claude"] });
    const result = await port.verify(VERIFY_INPUT);
    expect(result.verdicts).toEqual([]);
    expect(result.notRun).toBe("verifier_unavailable");
    expect(result.attempts).toEqual([]);
  });

  it("so does a reserve refused after an earlier verifier attempt failed and was reconciled", async () => {
    const h = harness({ claude: [failed("connection")], workers_ai: [failed("connection")] }, TWO_VERIFIERS);
    const reserve = h.deps.meter.reserve;
    h.deps.meter.reserve = (input) =>
      input.providerKey === "workers_ai" ? Promise.reject(new Error("synthetic refusal")) : reserve(input);
    const port = createSemanticVerifier(h.deps, {
      ...META_BASE,
      minVerifierTier: "medium",
      verifyChain: ["claude", "workers_ai"],
    });
    const result = await port.verify(VERIFY_INPUT);
    expect(result.verdicts).toEqual([]);
    expect(result.notRun).toBe("verifier_unavailable");
    expect(result.attempts).toMatchObject([{ providerKey: "claude", reconciled: "released" }]);
  });
});

describe("an outage is not a verdict (#549 ruling)", () => {
  const verifyWith = (claude: AdapterCallOutcome) => {
    const h = harness({ claude: [claude] });
    return createSemanticVerifier(h.deps, { ...META_BASE, verifyChain: ["claude"] }).verify({
      claims: [chunkClaimOn("c1", "chk-0001", "Calibrate the antenna"), chunkClaimOn("c2", "chk-gone", "Calibrate the antenna")],
      evidence: EVIDENCE,
      route: INTERNAL_ROUTE,
      tenantPolicy: undefined,
      composedWith: META_BASE.composedWith,
      summary: "Calibrate first.",
    });
  };

  it("during an outage only a claim with no cited span has a verdict: it never needed a model", async () => {
    const result = await verifyWith(failed("connection"));
    expect(result.notRun).toBe("verifier_unavailable");
    expect(result.verdicts).toEqual([{ claimId: "c2", status: "unsupported", reason: "no_cited_span" }]);
    expect(result.summaryVerdict).toBeUndefined();
    expect(result.attempts).toHaveLength(1);
  });

  it("a real reply that leaves out a verdict still fails that claim and the summary closed", async () => {
    const result = await verifyWith(answered(JSON.stringify({ verdicts: [] }), "hosted-gamma"));
    expect(result.notRun).toBeUndefined();
    expect(result.verdicts).toEqual([
      { claimId: "c1", status: "unsupported", reason: "missing_verdict" },
      { claimId: "c2", status: "unsupported", reason: "no_cited_span" },
    ]);
    expect(result.summaryVerdict).toEqual({ status: "unsupported", reason: "missing_verdict" });
  });
});

describe("a hung verifier leaves time for the next one (T-117 PR-6a, #635)", () => {
  const TWO_VERIFIERS: FixtureOptions = {
    endpoints: M1_ENDPOINTS.map((endpoint) =>
      endpoint.providerKey === "workers_ai"
        ? { ...endpoint, verifierModel: { model: "hosted-beta-v", evalSetVersion: "ev-0001" } }
        : endpoint,
    ),
  };
  const STAGE_MS = 20_000;

  async function verifyWithHungClaude(limits: { failoverTimeoutMs?: number }) {
    const h = harness(
      { claude: [], workers_ai: [answered(JSON.stringify({ verdicts: [{ claimId: "c1", status: "supported" }] }), "hosted-beta-v")] },
      TWO_VERIFIERS,
    );
    let now = 1_700_000_000_000;
    const given: number[] = [];
    h.adapters.get("claude")!.complete = async (request) => {
      given.push(request.timeoutMs);
      now += request.timeoutMs;
      return failed("timeout", true);
    };
    const port = createSemanticVerifier(
      { ...h.deps, clock: () => now },
      { ...META_BASE, minVerifierTier: "medium", verifyChain: ["claude", "workers_ai"], callTimeoutMs: STAGE_MS, stageDeadlineMs: STAGE_MS, ...limits },
    );
    const result = await port.verify({
      claims: [chunkClaim("c1", "Calibration is required.", "Calibrate the antenna")],
      evidence: EVIDENCE,
      route: INTERNAL_ROUTE,
      tenantPolicy: undefined,
      composedWith: META_BASE.composedWith,
    });
    return { given, result, second: h.adapters.get("workers_ai")!.calls };
  }

  it("with a failover limit the second verifier is tried, and its verdict is used", async () => {
    const { given, result, second } = await verifyWithHungClaude({ failoverTimeoutMs: STAGE_MS / 2 });
    expect(given).toEqual([STAGE_MS / 2]);
    expect(second.map((call) => call.timeoutMs)).toEqual([STAGE_MS / 2]);
    expect(result).toMatchObject({ verdicts: [{ claimId: "c1", status: "supported" }], verifiedBy: { providerKey: "workers_ai" } });
  });

  it("control: without one the hung verifier uses the whole stage and pass 2 does not run", async () => {
    const { given, result, second } = await verifyWithHungClaude({});
    expect(given).toEqual([STAGE_MS]);
    expect(second).toHaveLength(0);
    expect(result.notRun).toBe("verifier_unavailable");
  });
});
