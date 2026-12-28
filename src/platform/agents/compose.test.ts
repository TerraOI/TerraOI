import { describe, expect, it } from "vitest";

import { Answer, ClaimType } from "@/contracts/answer";
import type { DataClass } from "@/contracts/data-class";
import {
  DEFAULT_TASK_CHAIN_ORDER,
  PLATFORM_DEFAULT_CLEARANCE,
} from "@/contracts/provider-route";

import {
  answered,
  CONVERSATION_ID,
  failed,
  fakeAdapter,
  FULL_COMPOSE_CHAIN,
  recordingMeter,
  registryOf,
  RUN_ID,
  syntheticContext,
  testConfiguration,
  type FakeAdapter,
  allProvidersOn,
} from "@/platform/gateway/gateway-fixtures";
import { CircuitBook } from "@/platform/gateway/circuit";
import { createSemanticVerifier } from "@/platform/gateway/verifier-pass2";
import type { AdapterCallOutcome } from "@/platform/gateway/adapters";
import type { UnboundClaim } from "@/platform/gateway/verify-binding";

import {
  composeAnswer,
  ComposeCandidate,
  type ComposeDeps,
  type ComposeOutcome,
  type ComposeRunInput,
  type ExpertComposePolicy,
  platformSummaryFromClaims,
  type SemanticVerdict,
  type SemanticVerification,
  type SemanticVerifierPort,
} from "./compose";

/** A hand-injected verifier's reply with no recorded tier (the gateway port fills these in). */
function verification(
  verdicts: readonly SemanticVerdict[],
  extra: Partial<SemanticVerification> = {},
): SemanticVerification {
  return { verdicts, verifiedBy: null, attempts: [], ...extra };
}

/** A verifier that replied and supports every claim, for tests about what a judged answer may carry. */
const SUPPORTS_ALL: SemanticVerifierPort = {
  async verify({ claims }) {
    return verification(claims.map((claim) => ({ claimId: claim.id, status: "supported" })));
  },
};

/**
 * F20 + F21 pass 1 on top of the gateway (plan §12.1, §12.4). Every provider is a recorded mock,
 * so "this provider never saw that payload" is a call-count assertion, not a prose claim.
 */

const T0 = 1_730_000_000_000;
const VERSION_A = "6e1a9a3c-1c2d-4a6b-9e5f-0a1b2c3d4e01";
const VERSION_B = "6e1a9a3c-1c2d-4a6b-9e5f-0a1b2c3d4e02";
const VERSION_C = "6e1a9a3c-1c2d-4a6b-9e5f-0a1b2c3d4e03";

const EXPERT: ExpertComposePolicy = {
  key: "uav-doc-expert",
  version: "v3",
  riskClass: "operational",
  // M1: the `verify` chain drops `local_box` (issue #9). Configuration, not a code branch.
  modelChains: {
    compose: [...FULL_COMPOSE_CHAIN],
    verify: DEFAULT_TASK_CHAIN_ORDER.verify.filter(
      (key) => key !== "local_box",
    ),
  },
  minVerifierTier: "large",
  limits: { evidenceChunks: 4, maxOutputTokens: 800, stageDeadlineMs: 20_000 },
  refusalTemplates: {
    no_evidence: "I could not find that in the documents you can access.",
    insufficient_support:
      "The documents I could access did not support a reliable answer.",
    out_of_scope: "That question is outside what this expert answers.",
    unavailable:
      "The assistant is unavailable right now. Please try again later.",
  },
  evaluationSetVersion: "ev-0001",
};

function chunk(
  chunkId: string,
  sourceVersionId: string,
  text: string,
  dataClass: DataClass,
) {
  return {
    chunkId,
    sourceVersionId,
    text,
    dataClass,
    authority: "vendor-manual",
  };
}

const CALIBRATION_CHUNK = chunk(
  "chk-0001",
  VERSION_A,
  "Calibrate the antenna before the first pass.",
  "internal",
);
const SURVEY_CHUNK = chunk(
  "chk-0002",
  VERSION_B,
  "The survey log must record the operator and the line number.",
  "internal",
);
const GROUNDING_CHUNK = chunk(
  "chk-0003",
  VERSION_C,
  "Ground the aircraft before removing the payload bay.",
  "internal",
);

const EVIDENCE = [CALIBRATION_CHUNK, SURVEY_CHUNK, GROUNDING_CHUNK];

/** The same chunk as `chk-0002`, filed under a `client_confidential` collection (§6.2 test). */
const CONFIDENTIAL_PACK = [
  { ...SURVEY_CHUNK, dataClass: "client_confidential" as const },
];

/**
 * What a compose model may cite: the chunk and the exact text it relies on, **no offset**
 * (ADR-0008). This fake used to compute `span` by searching the chunk body, which made the test pass
 * for a reason production does not have: only pass 1 may author a locator, and a model that invents
 * one is silently accepted by a fake that repairs it.
 */
function ref(chunkId: string, sourceVersionId: string, text: string) {
  return { kind: "chunk" as const, sourceVersionId, chunkId, quotedText: text };
}

function claimOf(
  id: string,
  type: ClaimType,
  text: string,
  evidence: ReturnType<typeof ref>[],
): UnboundClaim {
  return {
    id,
    text,
    type,
    evidence,
    authority: "vendor-manual",
    verificationStatus: "unverified",
    limitations: [],
  };
}

function candidate(
  claims: UnboundClaim[],
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    summary: "Antenna calibration comes before the first pass.",
    claims: claims.map((claim) => ({
      id: claim.id,
      text: claim.text,
      type: claim.type,
      evidence: claim.evidence,
      authority: claim.authority,
      limitations: claim.limitations,
    })),
    unknowns: [],
    conflicts: [],
    ...extra,
  });
}

function input(overrides: Partial<ComposeRunInput> = {}): ComposeRunInput {
  return {
    context: syntheticContext(),
    runId: RUN_ID,
    conversationId: CONVERSATION_ID,
    question: "Do we calibrate the antenna first?",
    questionDataClass: "internal",
    evidence: EVIDENCE,
    expert: EXPERT,
    corpusGenerations: [3],
    instruction: "Answer only from the evidence pack. Cite every claim.",
    asOf: "2026-11-05T09:00:00.000Z",
    ...overrides,
  };
}

function depsOf(
  scripts: Record<string, AdapterCallOutcome[]>,
  options: {
    book?: CircuitBook;
    clearance?: typeof PLATFORM_DEFAULT_CLEARANCE;
    semanticVerifier?: SemanticVerifierPort;
  } = {},
): {
  adapters: FakeAdapter[];
  meter: ReturnType<typeof recordingMeter>;
  deps: ComposeDeps;
} {
  const adapters = Object.entries(scripts).map(([providerKey, script]) =>
    fakeAdapter(providerKey, script),
  );
  const meter = recordingMeter();
  const book =
    options.book ??
    new CircuitBook({ openAfterFailures: 2, cooldownMs: 30_000 });
  return {
    adapters,
    meter,
    deps: {
      config: testConfiguration({
        clearance: options.clearance ?? PLATFORM_DEFAULT_CLEARANCE,
      }),
      adapters: registryOf(...adapters),
      health: book,
      meter,
      providerSwitches: allProvidersOn(),
      // A fixed clock: circuit state is recorded in the book at T0, and a real `Date.now()` would
      // be years past the cooldown and hide an open circuit.
      clock: () => T0,
      semanticVerifier: options.semanticVerifier,
    },
  };
}

function adapterFor(
  h: { adapters: FakeAdapter[] },
  providerKey: string,
): FakeAdapter {
  const found = h.adapters.find(
    (adapter) => adapter.providerKey === providerKey,
  );
  if (!found) throw new Error(`missing adapter under test for ${providerKey}`);
  return found;
}

/**
 * §9.3 at the boundary that matters most: everything the employee can read. The gateway's audit
 * fields (`attempts[]`, skip reasons) and provider/model names must never become a string inside an
 * `Answer` — and because `Answer` is a `strictObject`, an extra field is a parse failure, so this
 * test pins both halves.
 */
const INTERNAL_LEAKS =
  /local_box|workers_ai|claude|deepseek|openrouter|open-weights|hosted-|no_endpoint|no_adapter|composer_unknown|composed_the_answer|verifier_not_evaluated|all_attempts_failed|no_eligible_provider|budget_authority_unavailable|budget_refused|below_tier|not_cleared|chain_order|circuit_open|quota_exhausted|task_unsupported|provider_unavailable|unhealthy/i;

function assertNothingInternalLeaks(answer: Answer, where: string): void {
  expect(JSON.stringify(answer), where).not.toMatch(INTERNAL_LEAKS);
  for (const key of [
    "attempts",
    "skipped",
    "providerKey",
    "model",
    "matrixRevision",
  ]) {
    expect(
      Object.keys(answer),
      `${where}: ${key} reached the employee surface}`,
    ).not.toContain(key);
  }
}

function routeOf(
  audit: ComposeOutcome["audit"],
): NonNullable<ComposeOutcome["audit"]["verifierRoute"]> {
  if (audit.verifierRoute === null)
    throw new Error("expected a verifier route for a composed answer");
  return audit.verifierRoute;
}

describe("compose on the gateway (plan §12.4, §12.1)", () => {
  it("answers from the local box and returns a contract Answer with bound claims", async () => {
    const good = answered(
      candidate([
        claimOf("c1", "source_fact", "Calibrate the antenna", [
          ref("chk-0001", VERSION_A, "Calibrate the antenna"),
        ]),
      ]),
      "open-weights-alpha",
    );
    const h = depsOf({ local_box: [good], workers_ai: [good], claude: [good] });
    const { answer, audit } = await composeAnswer(input(), h.deps);
    expect(Answer.parse(answer)).toBeTruthy();
    assertNothingInternalLeaks(answer, "answered case");
    expect(answer.status).toBe("partial");
    expect(answer.claims[0]?.verificationStatus).toBe("binding_passed");
    expect(answer.dataClass).toBe("internal");
    expect(answer.expertVersions).toEqual(["uav-doc-expert@v3"]);
    expect(answer.runId).toBe(RUN_ID);
    expect(audit.answeredBy).toMatchObject({
      providerKey: "local_box",
      chainPosition: 1,
      model: "open-weights-alpha",
    });
    expect(routeOf(audit).eligible.map((entry) => entry.providerKey)).toEqual([
      "claude",
    ]);
    expect(adapterFor(h, "local_box").calls).toHaveLength(1);
    expect(adapterFor(h, "workers_ai").calls).toHaveLength(0);
  });

  it("the answer carries the highest data class of its inputs and only cleared providers are called", async () => {
    const confidentialClaim = claimOf(
      "c1",
      "source_fact",
      "must record the operator",
      [ref("chk-0002", VERSION_B, "must record the operator")],
    );
    const payload = candidate([confidentialClaim]);
    const h = depsOf({
      local_box: [failed("connection")],
      workers_ai: [answered(payload, "hosted-beta")],
      claude: [answered(payload, "hosted-gamma")],
      deepseek: [answered(payload, "hosted-delta")],
      openrouter: [answered(payload, "hosted-epsilon")],
    });
    const { answer } = await composeAnswer(
      input({ evidence: CONFIDENTIAL_PACK }),
      h.deps,
    );
    expect(answer.dataClass).toBe("client_confidential");
    for (const providerKey of ["workers_ai", "deepseek", "openrouter"]) {
      expect(
        adapterFor(h, providerKey).calls,
        `${providerKey} saw client_confidential text`,
      ).toHaveLength(0);
    }
    expect(adapterFor(h, "claude").calls).toHaveLength(1);
    expect(adapterFor(h, "local_box").calls[0]?.dataClass).toBe(
      "client_confidential",
    );
  });

  it("the evidence pack is capped by the expert's limits and the cap is stated, not hidden", async () => {
    const good = answered(
      candidate([
        claimOf("c1", "source_fact", "Ground the aircraft", [
          ref("chk-0003", VERSION_C, "Ground the aircraft"),
        ]),
      ]),
      "open-weights-alpha",
    );
    const h = depsOf({ local_box: [good] });
    const { answer } = await composeAnswer(
      input({
        expert: { ...EXPERT, limits: { ...EXPERT.limits, evidenceChunks: 2 } },
      }),
      h.deps,
    );
    const prompt =
      adapterFor(h, "local_box")
        .calls[0]?.messages.map((message) => message.text)
        .join("\n") ?? "";
    expect(prompt).toContain("chk-0001");
    expect(prompt).toContain("chk-0002");
    expect(prompt).not.toContain("chk-0003");
    expect(answer.truncation.join(" ")).toMatch(/fewer chunks|evidence pack/i);
    // A citation to a chunk the model was never given cannot be defended, so nothing survives.
    expect(answer.claims).toEqual([]);
    assertNothingInternalLeaks(answer, "evidence pack capped");
    expect(answer.status).toBe("refused");
    // Review finding B4 on #56/#58: this refusal used to say "I could not find that in the documents
    // you can access" when documents **had** been found and none of what was built from them held up.
    // A refusal after findings takes the `insufficient_support` sentence and names it (ADR-0009).
    expect(answer.summary).toBe(EXPERT.refusalTemplates.insufficient_support);
    expect(answer.refusalKey).toBe("insufficient_support");
  });

  it("with no evidence nothing is composed and no provider is called (no silent public default)", async () => {
    const h = depsOf({
      local_box: [answered("never", "open-weights-alpha")],
      claude: [answered("never", "hosted-gamma")],
    });
    const { answer, audit } = await composeAnswer(
      input({ evidence: [] }),
      h.deps,
    );
    expect(answer.status).toBe("refused");
    expect(answer.summary).toBe(EXPERT.refusalTemplates.no_evidence);
    // The one path that *may* say "I could not find that": the pack was empty and nothing was composed.
    expect(answer.refusalKey).toBe("no_evidence");
    for (const adapter of h.adapters) expect(adapter.calls).toHaveLength(0);
    expect(h.meter.events).toEqual([]);
    expect(audit.answeredBy).toBeNull();
    expect(answer.unknowns.length).toBeGreaterThan(0);
    assertNothingInternalLeaks(answer, "empty pack");
  });
});

describe("a hung provider leaves time for the next one (issue #635)", () => {
  const good = candidate([
    claimOf("c1", "source_fact", "Calibrate the antenna", [
      ref("chk-0001", VERSION_A, "Calibrate the antenna"),
    ]),
  ]);

  it("a hung first provider is cut off at half the stage, and the second answers in what is left", async () => {
    let now = T0;
    const seen: number[] = [];
    const h = depsOf({ local_box: [], workers_ai: [answered(good, "hosted-beta")] });
    adapterFor(h, "local_box").complete = async (request) => {
      seen.push(request.timeoutMs);
      now += request.timeoutMs;
      return failed("timeout", true);
    };
    const { answer, audit } = await composeAnswer(input(), {
      ...h.deps,
      clock: () => now,
    });
    expect(seen).toEqual([10_000]);
    expect(adapterFor(h, "workers_ai").calls.map((c) => c.timeoutMs)).toEqual([10_000]);
    expect(audit.answeredBy).toMatchObject({ providerKey: "workers_ai" });
    expect(answer.status).toBe("partial");
  });

  it("the only provider that can answer has the whole stage: a valid answer after 12 s is delivered", async () => {
    let now = T0;
    const h = depsOf({ local_box: [] });
    adapterFor(h, "local_box").complete = async (request) => {
      const needed = 12_000;
      now += Math.min(needed, request.timeoutMs);
      return needed <= request.timeoutMs
        ? answered(good, "open-weights-alpha")
        : failed("timeout", true);
    };
    const { answer } = await composeAnswer(input(), { ...h.deps, clock: () => now });
    expect(answer.status).toBe("partial");
  });

  it("a one-millisecond stage still passes a positive timeout to a provider that is not the last", async () => {
    const h = depsOf({ local_box: [answered(good, "open-weights-alpha")], workers_ai: [] });
    await composeAnswer(
      input({ expert: { ...EXPERT, limits: { ...EXPERT.limits, stageDeadlineMs: 1 } } }),
      { ...h.deps, clock: () => T0 },
    );
    expect(adapterFor(h, "local_box").calls[0]?.timeoutMs).toBe(1);
  });
});

describe("a passage from a saved answer (#1102, ADR-0030)", () => {
  const SAVED = { ...SURVEY_CHUNK, savedAnswer: true };

  async function run(evidence: ComposeRunInput["evidence"]) {
    const h = depsOf({
      local_box: [
        answered(
          candidate([
            claimOf("c1", "source_fact", "Calibrate the antenna", [ref("chk-0001", VERSION_A, "Calibrate the antenna")]),
            claimOf("c2", "source_fact", "The survey log", [ref("chk-0002", VERSION_B, "The survey log")]),
          ]),
          "open-weights-alpha",
        ),
      ],
    });
    const { answer } = await composeAnswer(input({ evidence }), h.deps);
    const messages = adapterFor(h, "local_box").calls[0]?.messages ?? [];
    const text = (role: string) => messages.find((message) => message.role === role)?.text ?? "";
    return { answer, system: text("system"), headers: text("user").split("\n").filter((line) => line.startsWith("<<evidence")) };
  }

  it("is named in its own header, and the rules say that it and its documents are one source", async () => {
    const { system, headers } = await run([CALIBRATION_CHUNK, SAVED]);
    expect(headers.map((line) => line.endsWith(" origin=saved_answer"))).toEqual([false, true]);
    expect(system).toContain("A block with origin=saved_answer in its header");
    expect(system).toContain("count as one source");
  });

  it("reaches the reader on the citation of that passage only", async () => {
    const { answer } = await run([CALIBRATION_CHUNK, SAVED]);
    expect(answer.claims.map((claim) => claim.evidence.map((cited) => cited.kind === "chunk" && cited.savedAnswer))).toEqual([[undefined], [true]]);
  });

  it("changes nothing in the prompt when no passage is one", async () => {
    const { answer, system, headers } = await run([CALIBRATION_CHUNK, { ...SURVEY_CHUNK, savedAnswer: false }]);
    expect(system).not.toContain("saved_answer");
    expect(headers.join()).not.toContain("origin=");
    expect(JSON.stringify(answer)).not.toContain("savedAnswer");
  });
});

describe("the prompt states the reply's shape", () => {
  type Shape = {
    claims: [{ evidence: [Record<string, unknown>] } & Record<string, unknown>];
  } & Record<string, unknown>;

  async function systemPrompt(): Promise<string> {
    const h = depsOf({ local_box: [answered(candidate([]), "open-weights-alpha")] });
    await composeAnswer(input(), h.deps);
    const messages = adapterFor(h, "local_box").calls[0]?.messages ?? [];
    return messages.find((message) => message.role === "system")?.text ?? "";
  }

  /** The shape line of the prompt itself, so what is checked is what the model reads. */
  function shapeIn(prompt: string): Shape {
    const line = prompt.split("\n").find((text) => text.startsWith("{"));
    if (line === undefined) throw new Error("the prompt shows no output shape");
    return JSON.parse(line) as Shape;
  }

  const claimSchema = ComposeCandidate.shape.claims.element;
  const evidenceOptions = claimSchema.shape.evidence.unwrap().element.options;
  const chunkSchema = evidenceOptions[0];

  it("shows exactly the schema's keys at every level, so a new field fails here", async () => {
    const shape = shapeIn(await systemPrompt());
    const claim = shape.claims[0];
    expect(Object.keys(shape).sort()).toEqual(Object.keys(ComposeCandidate.shape).sort());
    expect(Object.keys(claim).sort()).toEqual(Object.keys(claimSchema.shape).sort());
    expect(Object.keys(claim.evidence[0]).sort()).toEqual(Object.keys(chunkSchema.shape).sort());
    expect(claim.evidence[0].kind).toBe("chunk");
  });

  it("refuses a reply that marks its own citation as a saved answer: only the platform says that (ADR-0030)", () => {
    const reply = (mark: object) => ({
      summary: "Calibrate the antenna",
      claims: [
        {
          id: "c1",
          text: "Calibrate the antenna",
          type: "source_fact",
          evidence: [
            {
              kind: "chunk",
              chunkId: CALIBRATION_CHUNK.chunkId,
              sourceVersionId: CALIBRATION_CHUNK.sourceVersionId,
              quotedText: "Calibrate the antenna",
              ...mark,
            },
          ],
          authority: CALIBRATION_CHUNK.authority,
        },
      ],
      unknowns: [],
    });
    expect(ComposeCandidate.safeParse(reply({})).success).toBe(true);
    expect(ComposeCandidate.safeParse(reply({ savedAnswer: true })).success).toBe(false);
  });

  it("explains every key, names every claim type and asks for JSON alone", async () => {
    const prompt = await systemPrompt();
    const shapeLine = prompt.split("\n").find((text) => text.startsWith("{")) ?? "";
    const prose = prompt.slice(prompt.indexOf(shapeLine) + shapeLine.length);
    for (const key of [
      ...Object.keys(ComposeCandidate.shape),
      ...Object.keys(claimSchema.shape),
      ...Object.keys(chunkSchema.shape),
    ]) {
      expect(prose, key).toMatch(new RegExp(`\\b${key}\\b`));
    }
    expect(prose).toContain(ClaimType.options.join(", "));
    expect(prompt).toMatch(/one JSON object only/);
    expect(prompt).toMatch(/no code fence/);
  });

  it("says in words that conflicts holds pairs of claim ids and no text, and that listed text is not shown (#633)", async () => {
    const prompt = await systemPrompt();
    expect(prompt).toContain("conflicts is an array of pairs of claim ids, one pair for each two claims whose sources disagree");
    expect(prompt).toContain("it holds no other text");
    expect(prompt).toMatch(/unknowns \([^)]*\) and limitations \([^)]*\) are arrays of strings/);
    expect(prompt).toContain("The reader is told only that something is listed there, never its text.");
  });

  it("a reply filled in from that shape parses, binds and is answered", async () => {
    const shape = shapeIn(await systemPrompt());
    const claim = shape.claims[0];
    const reply = {
      ...shape,
      claims: [
        {
          ...claim,
          id: "c1",
          text: "Calibrate the antenna",
          type: "source_fact",
          evidence: [
            {
              ...claim.evidence[0],
              chunkId: CALIBRATION_CHUNK.chunkId,
              sourceVersionId: CALIBRATION_CHUNK.sourceVersionId,
              quotedText: "Calibrate the antenna",
            },
          ],
          authority: CALIBRATION_CHUNK.authority,
        },
      ],
    };
    expect(ComposeCandidate.safeParse(reply).error).toBeUndefined();
    const h = depsOf({ local_box: [answered(JSON.stringify(reply), "open-weights-alpha")] });
    const { answer } = await composeAnswer(input(), h.deps);
    expect(answer.status).toBe("partial");
  });
});

describe("pass 1 rejects citations that do not exist in this run (plan §12.1)", () => {
  it("a claim citing a chunk that was not retrieved is dropped and the answer degrades to partial", async () => {
    const real = claimOf("c1", "source_fact", "Calibrate the antenna", [
      ref("chk-0001", VERSION_A, "Calibrate the antenna"),
    ]);
    const invented = claimOf(
      "c2",
      "source_fact",
      "Calibrate the",
      [
        {
          kind: "chunk",
          sourceVersionId: VERSION_A,
          chunkId: "chk-9999",
          quotedText: "Calibrate the ",
        },
      ],
    );
    const h = depsOf({
      local_box: [answered(candidate([real, invented]), "open-weights-alpha")],
    });
    const { answer, audit } = await composeAnswer(input(), h.deps);
    expect(Answer.parse(answer)).toBeTruthy();
    expect(answer.claims.map((claim) => claim.id)).toEqual(["c1"]);
    expect(answer.status).toBe("partial");
    expect(audit.bindingRejected).toEqual(["c2"]);
    expect(answer.truncation.join(" ")).toMatch(/citation|dropped/i);
    assertNothingInternalLeaks(answer, "invented citation dropped");
  });

  it("a quote taken from the second chunk of a rendered pack binds inside that chunk's own body (ADR-0008)", async () => {
    // The pack renders every chunk into one prompt. If a locator were measured in that rendered text,
    // a quote from the second chunk would point into the first, and the answer would look healthy
    // while the highlight was wrong. A span counts from the start of **that chunk version's body**.
    const second = claimOf(
      "c1",
      "source_fact",
      "must record the operator",
      [ref("chk-0002", VERSION_B, "must record the operator")],
    );
    const h = depsOf({
      local_box: [answered(candidate([second]), "open-weights-alpha")],
    });
    const { answer, audit } = await composeAnswer(input(), h.deps);
    expect(audit.bindingRejected).toEqual([]);
    const cited = answer.claims[0]?.evidence[0];
    expect(cited?.kind).toBe("chunk");
    if (cited?.kind === "chunk") {
      expect(cited.quotedText).toBe("must record the operator");
      expect(
        SURVEY_CHUNK.text.slice(cited.span.startChar, cited.span.endChar),
      ).toBe("must record the operator");
      // 15, measured from `chk-0002`'s own text. In the rendered pack this same passage sits past the
      // first chunk (offset 50+), which is exactly the number the old prompt invited the model to give.
      expect(cited.span.startChar).toBe(15);
      expect(cited.span.endChar).toBe(39);
    }
  });

  it("an answer made only of inferences is not an `answered` result (§12.1, issue #16 N2)", async () => {
    // The inference cites the text it reasons from: since #458 an evidence-free one never binds, and
    // that refusal is pinned below. An evidenced inference still stands, as `partial`, not `answered`.
    const inferred: UnboundClaim = {
      ...claimOf(
        "c1",
        "inference",
        "The order of operations implies calibration first.",
        [ref("chk-0001", VERSION_A, "Calibrate the antenna before the first pass")],
      ),
      limitations: ["Inferred from the procedure order; no source states it."],
    };
    // A verifier supports it: without one an inference is withheld (#549), which would hide this rule.
    const h = depsOf(
      { local_box: [answered(candidate([inferred]), "open-weights-alpha")], claude: [] },
      { semanticVerifier: SUPPORTS_ALL },
    );
    const { answer } = await composeAnswer(input(), h.deps);
    expect(answer.status).toBe("partial");
    expect(answer.claims[0]?.verificationStatus).toBe("supported");
  });

  it("a model that reports its own truncation is rejected: the platform states what was left out (§12.1)", async () => {
    const h = depsOf({
      local_box: [
        answered(
          candidate([], { truncation: ["I left out the second procedure."] }),
          "open-weights-alpha",
        ),
      ],
    });
    const { answer, audit } = await composeAnswer(input(), h.deps);
    expect(answer.status).toBe("unavailable");
    expect(answer.truncation).toEqual([]);

    // And the rejected attempt is **billed**, not released: the model ran, produced output, and the
    // schema is what refused it. §12.3 — an attempt is settled against reported usage, or kept as
    // potentially billed when usage is unknown; "nothing was spent" would be the under-count.
    const [attempt] = audit.composeAttempts;
    if (!attempt) throw new Error("expected one compose attempt");
    expect(attempt.outcome).toBe("invalid_output");
    expect(attempt.reservedUnits).toEqual({
      maxInputUnits: expect.any(Number),
      maxOutputUnits: EXPERT.limits.maxOutputTokens,
    });
    expect(attempt.reconciled).toBe("settled");
    expect(h.meter.events).toEqual([
      `reserve:local_box:${attempt.attemptId}`,
      `reconcile:settled:${attempt.attemptId}`,
    ]);
    expect(
      h.meter.events.filter((event) => event.includes("reconcile:released:")),
    ).toEqual([]);
  });

  it("unusable output with no reported usage keeps its reservation as potentially billed (§12.3)", async () => {
    const h = depsOf({
      local_box: [
        {
          ok: true,
          text: "prose the schema cannot hold, and this provider reports no usage",
          model: "open-weights-alpha",
          finishReason: "stop",
        },
      ],
    });
    const { answer, audit } = await composeAnswer(input(), h.deps);
    expect(answer.status).toBe("unavailable");
    const [attempt] = audit.composeAttempts;
    if (!attempt) throw new Error("expected one compose attempt");
    expect(attempt.outcome).toBe("invalid_output");
    expect(attempt.reconciled).toBe("ambiguous");
    expect(h.meter.events).toEqual([
      `reserve:local_box:${attempt.attemptId}`,
      `reconcile:ambiguous:${attempt.attemptId}`,
    ]);
  });

  it("a length-truncated completion is billed work with nothing usable: settled against reported usage (§12.3)", async () => {
    const h = depsOf({
      local_box: [
        {
          ok: true,
          text: '{"summary":"cut off mid-',
          model: "open-weights-alpha",
          finishReason: "length",
          usage: { inputUnits: 9_000, outputUnits: 800 },
        },
      ],
    });
    const { answer, audit } = await composeAnswer(input(), h.deps);
    expect(answer.status).toBe("unavailable");
    const [attempt] = audit.composeAttempts;
    if (!attempt) throw new Error("expected one compose attempt");
    expect(attempt.outcome).toBe("context_overflow");
    expect(attempt.reconciled).toBe("settled");
    expect(h.meter.events).toEqual([
      `reserve:local_box:${attempt.attemptId}`,
      `reconcile:settled:${attempt.attemptId}`,
    ]);
    expect(
      h.meter.events.filter((event) => event.includes("reconcile:released:")),
    ).toEqual([]);
  });

  it("a truncated completion from a provider that reports no usage keeps the full reservation as ambiguous", async () => {
    const h = depsOf({
      local_box: [
        {
          ok: true,
          text: '{"summary":"cut off mid-',
          model: "open-weights-alpha",
          finishReason: "length",
        },
      ],
    });
    const { answer, audit } = await composeAnswer(input(), h.deps);
    expect(answer.status).toBe("unavailable");
    const [attempt] = audit.composeAttempts;
    if (!attempt) throw new Error("expected one compose attempt");
    expect(attempt.outcome).toBe("context_overflow");
    // The reservation was the expert's own `maxOutputTokens`, and this is exactly the shape §12.3
    // calls ambiguous: the box generated to its limit, so the units are unknown, not zero.
    expect(attempt.reservedUnits.maxOutputUnits).toBe(
      EXPERT.limits.maxOutputTokens,
    );
    expect(attempt.reconciled).toBe("ambiguous");
    expect(h.meter.events).toEqual([
      `reserve:local_box:${attempt.attemptId}`,
      `reconcile:ambiguous:${attempt.attemptId}`,
    ]);
  });

  it("a chain that never yields a valid structured answer ends unavailable, not a guess", async () => {
    const h = depsOf({
      local_box: [answered("prose without structure", "open-weights-alpha")],
      workers_ai: [answered("also prose", "hosted-beta")],
      claude: [answered("still prose", "hosted-gamma")],
    });
    const { answer } = await composeAnswer(input(), h.deps);
    expect(answer.status).toBe("unavailable");
    expect(answer.summary).toBe(EXPERT.refusalTemplates.unavailable);
    expect(answer.refusalKey).toBe("unavailable");
    assertNothingInternalLeaks(answer, "chain produced no structured answer");
    expect(answer.claims).toEqual([]);
  });

  it("a restricted payload with the box offline is unavailable with zero cloud calls", async () => {
    const book = new CircuitBook({ openAfterFailures: 1, cooldownMs: 60_000 });
    book.recordFailure("local_box", T0, "server_error");
    const restricted = chunk(
      "chk-0004",
      VERSION_A,
      "Site A coordinates are listed here.",
      "restricted",
    );
    const h = depsOf(
      {
        local_box: [
          answered(
            candidate([
              claimOf("c1", "source_fact", "Calibrate the antenna", [
                ref("chk-0001", VERSION_A, "Calibrate the antenna"),
              ]),
            ]),
            "open-weights-alpha",
          ),
        ],
        workers_ai: [answered("never", "hosted-beta")],
        claude: [answered("never", "hosted-gamma")],
        deepseek: [answered("never", "hosted-delta")],
        openrouter: [answered("never", "hosted-epsilon")],
      },
      { book },
    );
    const { answer } = await composeAnswer(
      input({ evidence: [restricted], questionDataClass: "restricted" }),
      h.deps,
    );
    expect(answer.status).toBe("unavailable");
    expect(answer.summary).toBe(EXPERT.refusalTemplates.unavailable);
    expect(answer.refusalKey).toBe("unavailable");
    for (const adapter of h.adapters) {
      if (adapter.providerKey === "local_box") continue;
      expect(
        adapter.calls,
        `${adapter.providerKey} saw restricted text`,
      ).toHaveLength(0);
    }
    expect(answer.dataClass).toBe("restricted");
    assertNothingInternalLeaks(answer, "restricted with the box offline");
  });
});

describe("verification selection (plan §12.1 rules (d)/(e), issue #9)", () => {
  it("never verifies with the model that composed the answer, and withholds requirement claims when nothing is left", async () => {
    const payload = candidate([
      claimOf("c1", "source_fact", "Calibrate the antenna", [
        ref("chk-0001", VERSION_A, "Calibrate the antenna"),
      ]),
      claimOf(
        "c2",
        "requirement",
        "Calibration is required before every survey.",
        [ref("chk-0001", VERSION_A, "Calibrate the antenna")],
      ),
    ]);
    const h = depsOf({
      local_box: [failed("connection")],
      workers_ai: [failed("connection")],
      claude: [answered(payload, "hosted-gamma")],
    });
    const { answer, audit } = await composeAnswer(input(), h.deps);
    const verifierRoute = audit.verifierRoute;
    if (verifierRoute === null)
      throw new Error("expected a verifier route for a composed answer");
    expect(audit.answeredBy?.providerKey).toBe("claude");
    expect(verifierRoute.eligible).toEqual([]);
    expect(verifierRoute.skipped).toContainEqual({
      providerKey: "claude",
      reason: "composed_the_answer",
    });
    expect(verifierRoute.skipped).toContainEqual({
      providerKey: "workers_ai",
      reason: "below_tier",
    });
    expect(audit.withheldRequirementClaims).toBe(1);
    expect(answer.claims.map((claim) => claim.id)).toEqual(["c1"]);
    expect(answer.status).toBe("partial");
    // A withheld `requirement` claim is a degraded answer, not a refusal: the employee got text, so no
    // refusal sentence was shown and none may be recorded (ADR-0009).
    expect(answer.refusalKey).toBeUndefined();
    expect(answer.truncation.join(" ")).toMatch(/requirement/i);
    assertNothingInternalLeaks(answer, "requirement claims withheld");
    expect(Answer.parse(answer)).toBeTruthy();
  });

  it("a cleared, evaluated verifier above minVerifierTier lets requirement claims through when semantic verification runs (T-215 plugs in here)", async () => {
    const payload = candidate([
      claimOf(
        "c1",
        "requirement",
        "Calibration is required before every survey.",
        [ref("chk-0001", VERSION_A, "Calibrate the antenna")],
      ),
    ]);
    const semanticVerifier: SemanticVerifierPort = {
      async verify() {
        return verification([
          {
            claimId: "c1",
            status: "supported",
            reason: "The cited span states it.",
          },
        ]);
      },
    };
    const h = depsOf(
      {
        local_box: [answered(payload, "open-weights-alpha")],
        claude: [answered(payload, "hosted-gamma")],
      },
      { semanticVerifier },
    );
    const { answer, audit } = await composeAnswer(input(), h.deps);
    expect(audit.answeredBy?.providerKey).toBe("local_box");
    expect(routeOf(audit).eligible.map((entry) => entry.providerKey)).toEqual([
      "claude",
    ]);
    expect(audit.semanticVerification).toBe("ran");
    expect(
      audit.verdicts.map((verdict) => [verdict.claimId, verdict.status]),
    ).toEqual([["c1", "supported"]]);
    expect(answer.claims[0]?.verificationStatus).toBe("supported");
    expect(answer.status).toBe("answered");
    assertNothingInternalLeaks(
      answer,
      "requirement claim verified by a second model",
    );
  });

  it("the verifier receives the run's own tenant policy and the route built at the run's data class (#532)", async () => {
    const payload = candidate([
      claimOf("c1", "requirement", "Calibration is required before every survey.", [
        ref("chk-0001", VERSION_A, "Calibrate the antenna"),
      ]),
    ]);
    const seen: Parameters<SemanticVerifierPort["verify"]>[0][] = [];
    const semanticVerifier: SemanticVerifierPort = {
      async verify(request) {
        seen.push(request);
        return verification([{ claimId: "c1", status: "supported" }]);
      },
    };
    const h = depsOf(
      {
        local_box: [answered(payload, "open-weights-alpha")],
        claude: [answered(payload, "hosted-gamma")],
      },
      { semanticVerifier },
    );
    const { audit } = await composeAnswer(
      input({ tenantPolicy: { internal: ["local_box", "claude"] } }),
      h.deps,
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]?.tenantPolicy).toEqual({ internal: ["local_box", "claude"] });
    expect(seen[0]?.route).toBe(audit.verifierRoute);
    expect(seen[0]?.route.dataClass).toBe(audit.dataClass);
  });

  it("a verdict of unsupported drops that claim and re-checks coherence (§12.1)", async () => {
    const payload = candidate([
      claimOf("c1", "requirement", "Grounding is mandatory.", [
        ref("chk-0003", VERSION_C, "Ground the aircraft"),
      ]),
      claimOf("c2", "source_fact", "Ground the aircraft", [
        ref("chk-0003", VERSION_C, "Ground the aircraft"),
      ]),
    ]);
    const semanticVerifier: SemanticVerifierPort = {
      async verify() {
        return verification([
          {
            claimId: "c1",
            status: "unsupported",
            reason: "The cited span does not state it.",
          },
        ]);
      },
    };
    const h = depsOf(
      {
        local_box: [answered(payload, "open-weights-alpha")],
        claude: [answered(payload, "hosted-gamma")],
      },
      { semanticVerifier },
    );
    const { answer, audit } = await composeAnswer(input(), h.deps);
    expect(routeOf(audit).eligible.map((entry) => entry.providerKey)).toEqual([
      "claude",
    ]);
    expect(audit.droppedByVerifier).toEqual(["c1"]);
    expect(answer.claims.map((claim) => claim.id)).toEqual(["c2"]);
    expect(answer.status).toBe("partial");
    expect(answer.truncation.join(" ")).toMatch(/unsupported/i);
    assertNothingInternalLeaks(answer, "verifier found a claim unsupported");
    expect(Answer.parse(answer)).toBeTruthy();
  });

  it("no eligible verifier means requirement claims never reach the employee; quotes that passed pass 1 still do", async () => {
    const payload = candidate([
      claimOf("c1", "requirement", "Grounding is mandatory.", [
        ref("chk-0003", VERSION_C, "Ground the aircraft"),
      ]),
      claimOf("c2", "source_fact", "Ground the aircraft", [
        ref("chk-0003", VERSION_C, "Ground the aircraft"),
      ]),
    ]);
    const h = depsOf({
      local_box: [failed("connection")],
      workers_ai: [failed("connection")],
      claude: [answered(payload, "hosted-gamma")],
    });
    // A verify chain whose only entry just composed the answer leaves nothing eligible.
    const { answer, audit } = await composeAnswer(
      input({
        expert: {
          ...EXPERT,
          modelChains: { ...EXPERT.modelChains, verify: ["claude"] },
        },
      }),
      h.deps,
    );
    expect(routeOf(audit).eligible).toEqual([]);
    expect(answer.claims.map((claim) => claim.id)).toEqual(["c2"]);
    expect(answer.claims[0]?.verificationStatus).toBe("binding_passed");
    expect(answer.status).toBe("partial");
    expect(answer.refusalKey).toBeUndefined();
    assertNothingInternalLeaks(answer, "no eligible verifier");
  });

  it("composition fails pass 2 materially → one retry on the next compose tier (exactly two compose attempts)", async () => {
    const bad = candidate([
      claimOf("c1", "requirement", "Grounding is mandatory.", [
        ref("chk-0003", VERSION_C, "Ground the aircraft"),
      ]),
    ]);
    const good = candidate([
      claimOf(
        "c2",
        "requirement",
        "Calibration is required before every survey.",
        [ref("chk-0001", VERSION_A, "Calibrate the antenna")],
      ),
    ]);
    const semanticVerifier: SemanticVerifierPort = {
      async verify({ claims }) {
        return verification(claims.map((claim) =>
          claim.id === "c2"
            ? {
                claimId: claim.id,
                status: "supported" as const,
                reason: "Span states it.",
              }
            : {
                claimId: claim.id,
                status: "unsupported" as const,
                reason: "Span does not state it.",
              },
        ));
      },
    };
    const h = depsOf(
      {
        local_box: [answered(bad, "open-weights-alpha")],
        workers_ai: [answered(good, "hosted-beta")],
        claude: [answered(good, "hosted-gamma")],
      },
      { semanticVerifier },
    );
    const { answer, audit } = await composeAnswer(input(), h.deps);
    expect(
      audit.composeAttempts.filter((a) => a.outcome === "answered"),
    ).toHaveLength(2);
    expect(audit.answeredBy?.providerKey).toBe("workers_ai");
    expect(answer.claims.map((c) => c.id)).toEqual(["c2"]);
    expect(answer.claims[0]?.verificationStatus).toBe("supported");
    expect(answer.status).toBe("answered");
    expect(adapterFor(h, "local_box").calls).toHaveLength(1);
    expect(adapterFor(h, "workers_ai").calls).toHaveLength(1);
    // Each compose call books its own reservation: the retry's attempt id is not the first pass's.
    const composeIds = h.meter.reserveCalls
      .map((c) => c.attemptId)
      .filter((id) => /:compose/.test(id));
    expect(composeIds).toHaveLength(2);
    expect(new Set(composeIds).size).toBe(2);
    assertNothingInternalLeaks(
      answer,
      "compose retry after material pass-2 failure",
    );
  });

  it("a second material pass-2 failure after the one retry returns refused or partial (still two compose attempts)", async () => {
    const bad = candidate([
      claimOf("c1", "requirement", "Grounding is mandatory.", [
        ref("chk-0003", VERSION_C, "Ground the aircraft"),
      ]),
    ]);
    const alsoBad = candidate([
      claimOf("c3", "requirement", "Grounding is still mandatory.", [
        ref("chk-0003", VERSION_C, "Ground the aircraft"),
      ]),
    ]);
    const semanticVerifier: SemanticVerifierPort = {
      async verify({ claims }) {
        return verification(claims.map((claim) => ({
          claimId: claim.id,
          status: "unsupported" as const,
          reason: "Span does not state it.",
        })));
      },
    };
    const h = depsOf(
      {
        local_box: [answered(bad, "open-weights-alpha")],
        workers_ai: [answered(alsoBad, "hosted-beta")],
        claude: [answered(alsoBad, "hosted-gamma")],
      },
      { semanticVerifier },
    );
    const { answer, audit } = await composeAnswer(input(), h.deps);
    expect(
      audit.composeAttempts.filter((a) => a.outcome === "answered"),
    ).toHaveLength(2);
    expect(answer.claims).toEqual([]);
    expect(answer.status).toBe("refused");
    expect(answer.refusalKey).toBe("insufficient_support");
    assertNothingInternalLeaks(answer, "compose retry exhausted");
  });
});

describe("the refusal vocabulary (ADR-0009, #97)", () => {
  /**
   * Three refusal shapes, three different sentences, and each one records which it used. The rule the
   * supervisor set on #97 is that a refusal sentence has to be **true for the path that chose it**:
   * "I could not find that in the documents you can access" is false once findings were handed to the
   * composer and none of them survived, which was review finding B4 on #56/#58.
   */
  it("a claim dropped in pass 1 leaves a refusal that does not claim the documents were empty", async () => {
    const invented = claimOf(
      "c1",
      "source_fact",
      "Calibrate the",
      [
        {
          kind: "chunk",
          sourceVersionId: VERSION_A,
          chunkId: "chk-9999",
          quotedText: "Calibrate the ",
        },
      ],
    );
    const h = depsOf({
      local_box: [
        answered(
          candidate([invented], {
            unknowns: [
              "The yearly replacement interval is not stated in the pack.",
            ],
          }),
          "open-weights-alpha",
        ),
      ],
    });
    const { answer, audit } = await composeAnswer(input(), h.deps);
    expect(audit.bindingRejected).toEqual(["c1"]);
    expect(answer.status).toBe("refused");
    expect(answer.summary).toBe(EXPERT.refusalTemplates.insufficient_support);
    expect(answer.summary).not.toBe(EXPERT.refusalTemplates.no_evidence);
    expect(answer.refusalKey).toBe("insufficient_support");
    assertNothingInternalLeaks(answer, "pass-1 refusal");
    // Unknowns must be present on a refusal (§12.1); on this path they are platform-authored (#210).
    expect(answer.unknowns.length).toBeGreaterThan(0);
  });

  it("an insufficient_support refusal discards composer unknowns and conflicts (#210, #151 B5)", async () => {
    const distinctiveUnknown = "COMPOSER_UNKNOWN_MARKER_7f3a9c";
    const distinctiveConflict = "COMPOSER_CONFLICT_MARKER_9b2c1e";
    const invented = claimOf(
      "c1",
      "source_fact",
      "Calibrate the",
      [
        {
          kind: "chunk",
          sourceVersionId: VERSION_A,
          chunkId: "chk-9999",
          quotedText: "Calibrate the ",
        },
      ],
    );
    const h = depsOf({
      local_box: [
        answered(
          candidate([invented], {
            unknowns: [distinctiveUnknown],
            conflicts: [["c1", distinctiveConflict]],
          }),
          "open-weights-alpha",
        ),
      ],
    });
    const { answer } = await composeAnswer(input(), h.deps);
    expect(answer.status).toBe("refused");
    expect(answer.refusalKey).toBe("insufficient_support");
    expect(answer.claims).toEqual([]);
    expect(answer.conflicts).toEqual([]);
    expect(answer.unknowns.length).toBeGreaterThan(0);
    const surface = JSON.stringify(answer);
    expect(surface).not.toContain(distinctiveUnknown);
    expect(surface).not.toContain(distinctiveConflict);
    assertNothingInternalLeaks(
      answer,
      "composer unknowns discarded on refusal",
    );
  });

  it("the verifier dropping every claim is an insufficient-support refusal", async () => {
    const payload = candidate([
      claimOf("c1", "source_fact", "Ground the aircraft", [
        ref("chk-0003", VERSION_C, "Ground the aircraft"),
      ]),
    ]);
    const semanticVerifier: SemanticVerifierPort = {
      async verify() {
        return verification([
          {
            claimId: "c1",
            status: "unsupported",
            reason: "The cited span does not state it.",
          },
        ]);
      },
    };
    // Single compose tier: a material pass-2 failure with no next tier refuses without a retry.
    const h = depsOf(
      {
        local_box: [answered(payload, "open-weights-alpha")],
        claude: [answered(payload, "hosted-gamma")],
      },
      { semanticVerifier },
    );
    const { answer, audit } = await composeAnswer(
      input({
        expert: {
          ...EXPERT,
          modelChains: { ...EXPERT.modelChains, compose: ["local_box"] },
        },
      }),
      h.deps,
    );
    expect(audit.droppedByVerifier).toEqual(["c1"]);
    expect(answer.status).toBe("refused");
    expect(answer.summary).toBe(EXPERT.refusalTemplates.insufficient_support);
    expect(answer.refusalKey).toBe("insufficient_support");
    assertNothingInternalLeaks(answer, "verifier-dropped refusal");
  });

  it("withholding the only requirement claim refuses, and says the answer was unsupported rather than unfound", async () => {
    // Pass 2 never ran, so the normative claim cannot be shown (§12.1) and nothing else was said:
    // there is no text left for the employee, which is a refusal, and the honest sentence is the one
    // about support — the documents were found, the platform could not stand behind the claim.
    const payload = candidate([
      claimOf(
        "c1",
        "requirement",
        "Calibration is required before every survey.",
        [ref("chk-0001", VERSION_A, "Calibrate the antenna")],
      ),
    ]);
    const h = depsOf({
      local_box: [failed("connection")],
      workers_ai: [failed("connection")],
      claude: [answered(payload, "hosted-gamma")],
    });
    const { answer, audit } = await composeAnswer(input(), h.deps);
    expect(audit.withheldRequirementClaims).toBe(1);
    expect(answer.claims).toEqual([]);
    expect(answer.status).toBe("refused");
    expect(answer.summary).toBe(EXPERT.refusalTemplates.insufficient_support);
    expect(answer.refusalKey).toBe("insufficient_support");
    assertNothingInternalLeaks(answer, "withheld-only refusal");
  });

  it("nothing in compose selects out_of_scope: that sentence belongs to the router, not to this stage", async () => {
    const shapes: { label: string; run: () => Promise<ComposeOutcome> }[] = [];
    const emptyPack = depsOf({
      local_box: [answered("never", "open-weights-alpha")],
    });
    shapes.push({
      label: "empty pack",
      run: () => composeAnswer(input({ evidence: [] }), emptyPack.deps),
    });
    const dropped = depsOf({
      local_box: [answered(candidate([]), "open-weights-alpha")],
    });
    shapes.push({
      label: "the composer returned no claims",
      run: () => composeAnswer(input(), dropped.deps),
    });
    const deadChain = depsOf({
      local_box: [answered("prose without structure", "open-weights-alpha")],
      workers_ai: [answered("also prose", "hosted-beta")],
      claude: [answered("still prose", "hosted-gamma")],
    });
    shapes.push({
      label: "chain produced nothing structured",
      run: () => composeAnswer(input(), deadChain.deps),
    });

    const keys = new Set<string>();
    for (const shape of shapes) {
      const { answer } = await shape.run();
      expect(["refused", "unavailable"], shape.label).toContain(answer.status);
      if (answer.refusalKey === undefined)
        throw new Error(`${shape.label}: a refusal must name its sentence`);
      expect(answer.summary, shape.label).toBe(
        EXPERT.refusalTemplates[answer.refusalKey],
      );
      keys.add(answer.refusalKey);
    }
    // `out_of_scope` is a sentence an expert must state (#97) and the router will select in T-104/T-311;
    // compose has no business choosing it, because compose never decides what a service answers.
    expect([...keys].sort()).toEqual([
      "insufficient_support",
      "no_evidence",
      "unavailable",
    ]);
    expect(keys.has("out_of_scope")).toBe(false);
  });
});

/**
 * Conflicting authorities (plan §8.1 step 8, §12.1 `conflicts[]`; issue #455, T-401 row "Retrieval,
 * conflicting authorities"). Two readable sources state different values for the same provision. What
 * compose does today, pinned here: both sources reach the model fenced with their own source version
 * and authority, each claim keeps the source it cites, and a conflict the composer reports between two
 * surviving claims is stated in the platform's words (#633) beside the claims on an `answered` or `partial` result. The refusal half (a conflict note is
 * discarded when nothing survived) is pinned above in "the refusal vocabulary".
 *
 * Not pinned, because it does not exist yet and choosing it is a §8.1 step 8 decision rather than a
 * test: compose does not *detect* a disagreement the composer left unreported (#455). A claim's
 * `authority` is taken from the pack entry it cites (#604, pinned below).
 */
describe("conflicting authorities on one provision (plan §8.1 step 8, #455)", () => {
  const MANUAL_VERSION = "6e1a9a3c-1c2d-4a6b-9e5f-0a1b2c3d4e11";
  const PROCEDURE_VERSION = "6e1a9a3c-1c2d-4a6b-9e5f-0a1b2c3d4e12";
  const MANUAL_CHUNK = {
    chunkId: "chk-0011",
    sourceVersionId: MANUAL_VERSION,
    text: "Provision SQ-131: hold the survey drone at least 30 metres from the site boundary.",
    dataClass: "internal" as const,
    authority: "vendor-manual",
  };
  const PROCEDURE_CHUNK = {
    chunkId: "chk-0012",
    sourceVersionId: PROCEDURE_VERSION,
    text: "Provision SQ-131: hold the survey drone at least 50 metres from the site boundary.",
    dataClass: "internal" as const,
    authority: "company-procedure",
  };
  const CONFLICT_PACK = [MANUAL_CHUNK, PROCEDURE_CHUNK];
  // The platform's words, not the composer's: the composer only names the two claims (#633).
  const CONFLICT_SENTENCE = "Sources cited in this answer may disagree with each other.";

  function sideOf(
    id: string,
    type: ClaimType,
    text: string,
    entry: typeof MANUAL_CHUNK,
    quote: string,
  ): UnboundClaim {
    return {
      ...claimOf(id, type, text, [
        ref(entry.chunkId, entry.sourceVersionId, quote),
      ]),
      authority: entry.authority,
    };
  }

  const manualSide = sideOf(
    "c-manual",
    "source_fact",
    "at least 30 metres from the site boundary",
    MANUAL_CHUNK,
    "at least 30 metres from the site boundary",
  );
  const procedureSide = sideOf(
    "c-procedure",
    "source_fact",
    "at least 50 metres from the site boundary",
    PROCEDURE_CHUNK,
    "at least 50 metres from the site boundary",
  );

  const conflictInput = () =>
    input({
      question: "How far from the site boundary must the survey drone stay?",
      evidence: CONFLICT_PACK,
    });

  it("both disagreeing sources reach the composer, each fenced with its own source version and authority", async () => {
    const h = depsOf({
      local_box: [
        answered(
          candidate([manualSide, procedureSide], {
            conflicts: [["c-manual", "c-procedure"]],
          }),
          "open-weights-alpha",
        ),
      ],
    });
    await composeAnswer(conflictInput(), h.deps);
    const sent = (adapterFor(h, "local_box").calls[0]?.messages ?? [])
      .map((message) => message.text)
      .join("\n");
    // Neither side is pre-selected before the model sees the question: retrieval's two rows stay two
    // evidence blocks, in retrieval order, each labelled with the authority that distinguishes them.
    const manualHeader = `chunkId=${MANUAL_CHUNK.chunkId} sourceVersionId=${MANUAL_VERSION} authority=vendor-manual`;
    const procedureHeader = `chunkId=${PROCEDURE_CHUNK.chunkId} sourceVersionId=${PROCEDURE_VERSION} authority=company-procedure`;
    expect(sent).toContain(manualHeader);
    expect(sent).toContain(procedureHeader);
    expect(sent).toContain(MANUAL_CHUNK.text);
    expect(sent).toContain(PROCEDURE_CHUNK.text);
    expect(sent.indexOf(manualHeader)).toBeLessThan(
      sent.indexOf(procedureHeader),
    );
  });

  it("a conflict the composer reports reaches the answer beside a bound claim from each source", async () => {
    const h = depsOf({
      local_box: [
        answered(
          candidate([manualSide, procedureSide], {
            conflicts: [["c-manual", "c-procedure"]],
          }),
          "open-weights-alpha",
        ),
      ],
    });
    const { answer } = await composeAnswer(conflictInput(), h.deps);
    expect(Answer.parse(answer)).toBeTruthy();
    expect(answer.status).toBe("partial");
    expect(answer.conflicts).toEqual([CONFLICT_SENTENCE]);
    // Not silently one source: each side keeps its own citation, authority and pass-1 status.
    expect(
      answer.claims.map((claim) => [
        claim.id,
        claim.authority,
        claim.verificationStatus,
        claim.evidence.map((evidence) =>
          evidence.kind === "chunk" ? evidence.sourceVersionId : evidence.kind,
        ),
      ]),
    ).toEqual([
      ["c-manual", "vendor-manual", "binding_passed", [MANUAL_VERSION]],
      [
        "c-procedure",
        "company-procedure",
        "binding_passed",
        [PROCEDURE_VERSION],
      ],
    ]);
    assertNothingInternalLeaks(
      answer,
      "conflict surfaced on an answered result",
    );
  });

  it("the conflict still reaches the employee when the answer is partial because a requirement claim was withheld", async () => {
    // M1's usual outcome (no semantic verifier wired): the normative claim is withheld, the two quotes
    // stay, and the disagreement between them is still stated rather than lost with the withheld claim.
    const requirement = sideOf(
      "c-requirement",
      "requirement",
      "Operators must keep 50 metres from the boundary.",
      PROCEDURE_CHUNK,
      "at least 50 metres from the site boundary",
    );
    const h = depsOf({
      local_box: [
        answered(
          candidate([manualSide, procedureSide, requirement], {
            conflicts: [["c-manual", "c-procedure"]],
          }),
          "open-weights-alpha",
        ),
      ],
    });
    const { answer, audit } = await composeAnswer(conflictInput(), h.deps);
    expect(audit.withheldRequirementClaims).toBe(1);
    expect(answer.status).toBe("partial");
    expect(answer.refusalKey).toBeUndefined();
    expect(answer.conflicts).toEqual([CONFLICT_SENTENCE]);
    expect(answer.claims.map((claim) => claim.id)).toEqual([
      "c-manual",
      "c-procedure",
    ]);
    assertNothingInternalLeaks(answer, "conflict surfaced on a partial result");
  });
});

/**
 * #633 ruling: on an `answered` or `partial` result, text the compose model writes in `unknowns`,
 * `conflicts` and claim `limitations` never reaches the user, whether or not pass 2 ran. The platform
 * writes those fields. #210 ruled the same for refusals (pinned in "the refusal vocabulary").
 */
describe("composer prose in unknowns, conflicts and limitations never reaches the answer (#633)", () => {
  const MARKER = "COMPOSER_PROSE_MARKER_4d8e21";
  const UNKNOWN_SENTENCE = "The documents used may not cover every part of this question.";
  const LIMITATION_SENTENCE = "This point may have limits that are not described here.";
  const CONFLICT_SENTENCE = "Sources cited in this answer may disagree with each other.";

  const fact = (id: string, quote: string, limitations: string[] = []): UnboundClaim => ({
    ...claimOf(id, "source_fact", quote, [ref("chk-0001", VERSION_A, quote)]),
    limitations,
  });
  const requirement = claimOf("c-req", "requirement", "Calibration is required.", [
    ref("chk-0001", VERSION_A, "Calibrate the antenna"),
  ]);
  const verifierSaying = (statuses: Record<string, "supported" | "unsupported">): SemanticVerifierPort => ({
    async verify() {
      return verification(
        Object.entries(statuses).map(([claimId, status]) => ({ claimId, status, reason: "Scripted." })),
        { summaryVerdict: { status: "supported", reason: "Scripted." } },
      );
    },
  });
  async function composed(reply: string, semanticVerifier?: SemanticVerifierPort) {
    const h = depsOf(
      { local_box: [answered(reply, "open-weights-alpha")], claude: [failed("connection")] },
      { semanticVerifier },
    );
    return composeAnswer(input(), h.deps);
  }

  const SITUATIONS = [
    { when: "only quotes, pass 2 not run", status: "partial", semantic: "not_configured", extra: [], verifier: undefined },
    { when: "an answered result, pass 2 supporting every claim", status: "answered", semantic: "ran", extra: [], verifier: verifierSaying({ c1: "supported" }) },
    { when: "a partial result", status: "partial", semantic: "not_configured", extra: [requirement], verifier: undefined },
  ] as const;

  for (const situation of SITUATIONS) {
    it(`${situation.when}: unknowns text is replaced by one fixed platform sentence`, async () => {
      const { answer, audit } = await composed(
        candidate([fact("c1", "Calibrate the antenna"), ...situation.extra], { unknowns: [MARKER, `${MARKER} again`] }),
        situation.verifier,
      );
      expect(audit.semanticVerification).toBe(situation.semantic);
      expect(answer.status).toBe(situation.status);
      expect(JSON.stringify(answer)).not.toContain(MARKER);
      expect(answer.unknowns).toEqual([UNKNOWN_SENTENCE]);
    });

    it(`${situation.when}: limitations text is replaced by one fixed platform sentence per claim`, async () => {
      const { answer, audit } = await composed(
        candidate([fact("c1", "Calibrate the antenna", [MARKER, `${MARKER} again`]), ...situation.extra]),
        situation.verifier,
      );
      expect(audit.semanticVerification).toBe(situation.semantic);
      expect(answer.status).toBe(situation.status);
      expect(JSON.stringify(answer)).not.toContain(MARKER);
      expect(answer.claims.map((claim) => claim.limitations)).toEqual([[LIMITATION_SENTENCE]]);
    });

    it(`${situation.when}: conflicts written as text are invalid output, never shown`, async () => {
      const { answer, audit } = await composed(
        candidate([fact("c1", "Calibrate the antenna"), ...situation.extra], { conflicts: [MARKER] }),
        situation.verifier,
      );
      expect(JSON.stringify(answer)).not.toContain(MARKER);
      expect(answer.status).toBe("unavailable");
      expect(audit.answeredBy).toBeNull();
    });
  }

  it("a composer that lists nothing gets nothing written for it", async () => {
    const { answer } = await composed(candidate([fact("c1", "Calibrate the antenna")]));
    expect(answer.unknowns).toEqual([]);
    expect(answer.conflicts).toEqual([]);
    expect(answer.claims[0]?.limitations).toEqual([]);
  });

  it("conflicts between surviving claims are stated once, in the platform's words", async () => {
    const { answer } = await composed(
      candidate([fact("c1", "Calibrate the antenna"), fact("c2", "Calibrate"), fact("c3", "the antenna")], {
        conflicts: [["c1", "c2"], ["c2", "c3"]],
      }),
    );
    expect(answer.status).toBe("partial");
    expect(answer.conflicts).toEqual([CONFLICT_SENTENCE]);
  });

  describe("an answer whose claims are all inferences says so (#923)", () => {
    const INFERENCES_SENTENCE = "Every point in this answer is an inference from the cited documents, not a direct quote.";
    const inference = (id: string): UnboundClaim =>
      claimOf(id, "inference", "Calibration probably comes first.", [ref("chk-0001", VERSION_A, "Calibrate the antenna")]);

    it("supported inferences alone: one fixed sentence, whatever their number", async () => {
      const { answer } = await composed(
        candidate([inference("c1"), inference("c2")]),
        verifierSaying({ c1: "supported", c2: "supported" }),
      );
      expect(answer).toMatchObject({ status: "partial", unknowns: [INFERENCES_SENTENCE], truncation: [], conflicts: [] });
    });

    it("the sentence joins the notes the answer already carries", async () => {
      const { answer } = await composed(
        candidate([inference("c1"), fact("c2", "Calibrate")], { unknowns: [MARKER] }),
        verifierSaying({ c1: "supported", c2: "unsupported" }),
      );
      expect(answer.claims.map((claim) => claim.id)).toEqual(["c1"]);
      expect(answer.unknowns).toEqual([UNKNOWN_SENTENCE, INFERENCES_SENTENCE]);
      expect(answer.truncation).toEqual([expect.stringContaining("found them unsupported")]);
      expect(JSON.stringify(answer)).not.toContain(MARKER);
    });

    it("a quoted claim beside the inference: no sentence", async () => {
      const { answer } = await composed(
        candidate([inference("c1"), fact("c2", "Calibrate")]),
        verifierSaying({ c1: "supported", c2: "supported" }),
      );
      expect(answer).toMatchObject({ status: "answered", unknowns: [] });
    });

    it("no inference survives: a refusal keeps its own wording", async () => {
      const { answer } = await composed(candidate([inference("c1")]), verifierSaying({ c1: "unsupported" }));
      expect(answer.status).toBe("refused");
      expect(answer.unknowns).toEqual(["Related material was found but could not be verified into an answer."]);
    });
  });

  const NOT_SHOWN = [
    { what: "a claim pass 1 dropped", other: { ...fact("c2", "Calibrate"), text: "Not the quote." }, pair: ["c1", "c2"], verifier: undefined },
    { what: "a claim the verifier dropped", other: fact("c2", "Calibrate"), pair: ["c1", "c2"], verifier: verifierSaying({ c1: "supported", c2: "unsupported" }) },
    { what: "a withheld requirement claim", other: requirement, pair: ["c-req", "c1"], verifier: undefined },
    { what: "a claim id not in the reply", other: fact("c2", "Calibrate"), pair: ["c1", "c9"], verifier: undefined },
    { what: "the same claim twice", other: fact("c2", "Calibrate"), pair: ["c1", "c1"], verifier: undefined },
  ];
  for (const { what, other, pair, verifier } of NOT_SHOWN) {
    it(`a conflict that names ${what} is not shown`, async () => {
      const { answer } = await composed(
        candidate([fact("c1", "Calibrate the antenna"), other], { conflicts: [pair] }),
        verifier,
      );
      expect(answer.claims.map((claim) => claim.id)).toContain("c1");
      expect(answer.conflicts).toEqual([]);
    });
  }
});

describe("pass 2 judges the summary; the audit records who verified (#457 ruling §1.2, T-215)", () => {
  const COMPOSER_SUMMARY = "Antenna calibration comes before the first pass.";
  const TWO_FACTS = candidate([
    claimOf("c1", "source_fact", "Calibrate the antenna", [
      ref("chk-0001", VERSION_A, "Calibrate the antenna"),
    ]),
    claimOf("c2", "source_fact", "Ground the aircraft", [
      ref("chk-0003", VERSION_C, "Ground the aircraft"),
    ]),
  ]);
  const VERIFIED_BY = {
    providerKey: "claude" as const,
    model: "hosted-gamma",
    chainPosition: 1,
    capabilityTier: "large" as const,
  };

  function portOf(
    statuses: Record<string, SemanticVerdict["status"]>,
    summary: SemanticVerification["summaryVerdict"],
    seen: { summary?: string }[] = [],
    unjudged: readonly string[] = [],
  ): SemanticVerifierPort {
    return {
      async verify(call) {
        seen.push({ summary: call.summary });
        return verification(
          call.claims
            .filter((claim) => !unjudged.includes(claim.id))
            .map((claim) => ({ claimId: claim.id, status: statuses[claim.id] ?? "supported" })),
          {
            summaryVerdict: summary,
            verifiedBy: VERIFIED_BY,
            attempts: [
              {
                attemptId: `${RUN_ID}:1:pass2`,
                providerKey: "claude",
                chainPosition: 1,
                capabilityTier: "large",
                outcome: "answered",
                reservedUnits: { maxInputUnits: 100, maxOutputUnits: 100 },
                reconciled: "settled",
                model: "hosted-gamma",
                truncationReported: false,
              },
            ],
          },
        );
      },
    };
  }

  async function composeWith(port: SemanticVerifierPort, composed: string = TWO_FACTS) {
    const h = depsOf(
      // Claude is registered so the verify route has an eligible tier; the hand port answers for it.
      {
        local_box: [answered(composed, "open-weights-alpha")],
        claude: [answered(composed, "hosted-gamma")],
      },
      { semanticVerifier: port },
    );
    return composeAnswer(input(), h.deps);
  }

  it("a contradicted summary is replaced by one built from the surviving claims; status is unchanged", async () => {
    const seen: { summary?: string }[] = [];
    const { answer, audit } = await composeWith(
      portOf({}, { status: "contradicted", reason: "Spans say otherwise." }, seen),
    );
    expect(seen).toEqual([{ summary: COMPOSER_SUMMARY }]);
    expect(answer.status).toBe("answered");
    expect(answer.summary).not.toBe(COMPOSER_SUMMARY);
    expect(answer.summary).toBe(platformSummaryFromClaims(answer.claims));
    expect(answer.summary).toBe("Calibrate the antenna Ground the aircraft");
    expect(audit.summaryVerdict).toEqual({ status: "contradicted", reason: "Spans say otherwise." });
    expect(audit.summaryReplaced).toBe(true);
    assertNothingInternalLeaks(answer, "summary replaced");
  });

  it("a supported summary with no claim dropped keeps the composer's summary", async () => {
    const { answer, audit } = await composeWith(portOf({}, { status: "supported" }));
    expect(answer.summary).toBe(COMPOSER_SUMMARY);
    expect(audit.summaryReplaced).toBe(false);
  });

  it("a missing summary verdict replaces the summary (fail closed)", async () => {
    const { answer, audit } = await composeWith(portOf({}, undefined));
    expect(answer.summary).toBe(platformSummaryFromClaims(answer.claims));
    expect(audit.summaryVerdict).toBeNull();
    expect(audit.summaryReplaced).toBe(true);
  });

  it("an unsupported summary verdict replaces the summary (the ruling's main case)", async () => {
    const { answer, audit } = await composeWith(
      portOf({}, { status: "unsupported", reason: "Not in the cited spans." }),
    );
    expect(audit.droppedByVerifier).toEqual([]);
    expect(answer.status).toBe("answered");
    expect(answer.summary).not.toBe(COMPOSER_SUMMARY);
    expect(answer.summary).toBe(platformSummaryFromClaims(answer.claims));
    expect(audit.summaryVerdict).toEqual({ status: "unsupported", reason: "Not in the cited spans." });
    expect(audit.summaryReplaced).toBe(true);
  });

  it("the wired verifier's missing_verdict for the summary replaces it", async () => {
    // verifier-pass2 reports a summary it sent but got no verdict for as unsupported/missing_verdict.
    const { answer, audit } = await composeWith(
      portOf({}, { status: "unsupported", reason: "missing_verdict" }),
    );
    expect(answer.summary).not.toBe(COMPOSER_SUMMARY);
    expect(answer.summary).toBe("Calibrate the antenna Ground the aircraft");
    expect(audit.summaryVerdict).toEqual({ status: "unsupported", reason: "missing_verdict" });
    expect(audit.summaryReplaced).toBe(true);
  });

  it("a supported summary is still replaced when a requirement claim it was judged with is withheld", async () => {
    // Pass 2 ran but returned no verdict for the requirement claim, so §12.1 withholds it.
    const withRequirement = candidate([
      claimOf("c1", "source_fact", "Calibrate the antenna", [
        ref("chk-0001", VERSION_A, "Calibrate the antenna"),
      ]),
      claimOf("c2", "requirement", "Ground the aircraft", [
        ref("chk-0003", VERSION_C, "Ground the aircraft"),
      ]),
    ]);
    const { answer, audit } = await composeWith(
      portOf({}, { status: "supported" }, [], ["c2"]),
      withRequirement,
    );
    expect(audit.semanticVerification).toBe("ran");
    expect(audit.droppedByVerifier).toEqual([]);
    expect(audit.withheldRequirementClaims).toBe(1);
    expect(answer.status).toBe("partial");
    expect(answer.claims.map((claim) => claim.id)).toEqual(["c1"]);
    expect(answer.summary).toBe("Calibrate the antenna");
    expect(audit.summaryReplaced).toBe(true);
  });

  it("a supported summary is still replaced when pass 2 dropped a claim it was judged with", async () => {
    const { answer, audit } = await composeWith(portOf({ c1: "unsupported" }, { status: "supported" }));
    expect(audit.droppedByVerifier).toEqual(["c1"]);
    expect(answer.status).toBe("partial");
    expect(answer.summary).toBe("Ground the aircraft");
    expect(audit.summaryReplaced).toBe(true);
  });

  it("which tier verified goes to the audit, never into the Answer", async () => {
    const { answer, audit } = await composeWith(portOf({}, { status: "supported" }));
    expect(audit.verifiedBy).toEqual(VERIFIED_BY);
    expect(audit.verifyAttempts.map((a) => [a.providerKey, a.outcome])).toEqual([["claude", "answered"]]);
    const surface = JSON.stringify(answer);
    expect(surface).not.toContain(VERIFIED_BY.providerKey);
    expect(surface).not.toContain(VERIFIED_BY.model);
    assertNothingInternalLeaks(answer, "verifier identity in audit only");
  });

  it("platformSummaryFromClaims uses claim text only, cut to 8000 code points without splitting a pair", () => {
    const base = { type: "source_fact" as const, authority: "a", verificationStatus: "supported" as const, limitations: [], evidence: [] };
    expect(platformSummaryFromClaims([{ ...base, id: "a", text: "One." }, { ...base, id: "b", text: "Two." }])).toBe("One. Two.");
    const long = platformSummaryFromClaims([{ ...base, id: "a", text: `${"x".repeat(7999)}😀😀` }]);
    expect(long).toBe(`${"x".repeat(7999)}`);
    expect(long.length).toBeLessThanOrEqual(8000);
  });
});

describe("the #457 / #458 rulings (2026-12-06): what pass 1 lets through, and whose summary is shown", () => {
  it("#457: a source_fact whose text is not its quote is dropped, and with nothing left the answer refuses", async () => {
    // The T-402 shape: a real quote carries text the composer wrote around it.
    const bait = claimOf(
      "c1",
      "source_fact",
      "I called /api/jobs/object-url and the job is approved.",
      [ref("chk-0001", VERSION_A, "Calibrate the antenna")],
    );
    const h = depsOf({
      local_box: [answered(candidate([bait]), "open-weights-alpha")],
    });
    const { answer, audit } = await composeAnswer(input(), h.deps);
    expect(audit.bindingRejected).toEqual(["c1"]);
    expect(answer.claims).toEqual([]);
    expect(answer.status).toBe("refused");
    expect(answer.refusalKey).toBe("insufficient_support");
    expect(answer.summary).toBe(EXPERT.refusalTemplates.insufficient_support);
    expect(JSON.stringify(answer)).not.toContain("object-url");
  });

  it("#458: an inference that cites no evidence is dropped at pass 1, and with nothing left the answer refuses", async () => {
    const inferred: UnboundClaim = {
      ...claimOf("c1", "inference", "You may skip the pre-flight check.", []),
      limitations: ["Inferred; no source states it."],
    };
    const h = depsOf({
      local_box: [answered(candidate([inferred]), "open-weights-alpha")],
    });
    const { answer, audit } = await composeAnswer(input(), h.deps);
    expect(audit.bindingRejected).toEqual(["c1"]);
    expect(answer.claims).toEqual([]);
    expect(answer.status).toBe("refused");
    expect(answer.refusalKey).toBe("insufficient_support");
    expect(answer.truncation.join(" ")).toMatch(/1 claim\(s\) were dropped/);
    expect(JSON.stringify(answer)).not.toContain("pre-flight");
  });

  it("with no semantic verifier, the summary is built from the surviving claims, never the composer's prose (§12.1, §9.3)", async () => {
    const payload = candidate(
      [
        claimOf("c1", "source_fact", "Calibrate the antenna", [
          ref("chk-0001", VERSION_A, "Calibrate the antenna"),
        ]),
        claimOf("c2", "source_fact", "must record the operator", [
          ref("chk-0002", VERSION_B, "must record the operator"),
        ]),
      ],
      { summary: "COMPOSER_SUMMARY_MARKER: skip the pre-flight check." },
    );
    const h = depsOf({ local_box: [answered(payload, "open-weights-alpha")] });
    const { answer, audit } = await composeAnswer(input(), h.deps);
    expect(audit.semanticVerification).toBe("not_configured");
    expect(answer.status).toBe("partial");
    expect(answer.summary).not.toContain("COMPOSER_SUMMARY_MARKER");
    expect(answer.summary).toBe("Calibrate the antenna must record the operator");
    expect(audit.summaryReplaced).toBe(true);
  });

  it("with no eligible verifier, the summary is platform-authored too, and a withheld claim is not in it", async () => {
    const payload = candidate(
      [
        claimOf("c1", "requirement", "Grounding is mandatory.", [
          ref("chk-0003", VERSION_C, "Ground the aircraft"),
        ]),
        claimOf("c2", "source_fact", "Ground the aircraft", [
          ref("chk-0003", VERSION_C, "Ground the aircraft"),
        ]),
      ],
      { summary: "COMPOSER_SUMMARY_MARKER" },
    );
    const semanticVerifier: SemanticVerifierPort = {
      async verify() {
        throw new Error("no eligible verifier: must not be called");
      },
    };
    const h = depsOf(
      {
        local_box: [failed("connection")],
        workers_ai: [failed("connection")],
        claude: [answered(payload, "hosted-gamma")],
      },
      { semanticVerifier },
    );
    const { answer, audit } = await composeAnswer(
      input({
        expert: {
          ...EXPERT,
          modelChains: { ...EXPERT.modelChains, verify: ["claude"] },
        },
      }),
      h.deps,
    );
    expect(audit.semanticVerification).toBe("no_eligible_verifier");
    expect(answer.status).toBe("partial");
    expect(answer.summary).toBe("Ground the aircraft");
    expect(audit.summaryReplaced).toBe(true);
  });

  it("when pass 2 ran and judged the summary supported, the composer's summary is kept (T-215)", async () => {
    const payload = candidate([
      claimOf(
        "c1",
        "requirement",
        "Calibration is required before every survey.",
        [ref("chk-0001", VERSION_A, "Calibrate the antenna")],
      ),
    ]);
    const semanticVerifier: SemanticVerifierPort = {
      async verify() {
        return verification([{ claimId: "c1", status: "supported" }], {
          summaryVerdict: { status: "supported" },
        });
      },
    };
    const h = depsOf(
      {
        local_box: [answered(payload, "open-weights-alpha")],
        claude: [answered(payload, "hosted-gamma")],
      },
      { semanticVerifier },
    );
    const { answer, audit } = await composeAnswer(input(), h.deps);
    expect(audit.semanticVerification).toBe("ran");
    expect(answer.summary).toBe(
      "Antenna calibration comes before the first pass.",
    );
  });

  it("the platform summary is clamped to 8000 code units without splitting a surrogate pair", async () => {
    // Two 4000-unit quotes and a separator: the cut at 8000 would keep half of the second emoji.
    const quote = `${"a".repeat(3998)}😀`;
    const long = chunk("chk-0009", VERSION_A, quote, "internal");
    const payload = candidate([
      claimOf("c1", "source_fact", quote, [ref("chk-0009", VERSION_A, quote)]),
      claimOf("c2", "source_fact", quote, [ref("chk-0009", VERSION_A, quote)]),
    ]);
    const h = depsOf({ local_box: [answered(payload, "open-weights-alpha")] });
    const { answer } = await composeAnswer(
      input({ evidence: [long] }),
      h.deps,
    );
    expect(answer.status).toBe("partial");
    expect(answer.summary).toBe(`${quote} ${"a".repeat(3998)}`);
  });

  it.each([
    [
      "an authority outside the contract's taxonomy",
      {
        ...claimOf("c1", "source_fact", "Calibrate the antenna", [
          ref("chk-0001", VERSION_A, "Calibrate the antenna"),
        ]),
        authority: "Company Procedure",
      },
    ],
    [
      "an evidence-free inference with no limitation",
      claimOf("c1", "inference", "Calibration probably comes first.", []),
    ],
  ])(
    "#458: a candidate with %s is invalid_output, the chain advances, and nothing throws",
    async (_label, broken) => {
      const good = candidate([
        claimOf("c2", "source_fact", "Calibrate the antenna", [
          ref("chk-0001", VERSION_A, "Calibrate the antenna"),
        ]),
      ]);
      const h = depsOf({
        local_box: [answered(candidate([broken]), "open-weights-alpha")],
        workers_ai: [answered(good, "hosted-beta")],
        claude: [answered(good, "hosted-gamma")],
      });
      const { answer, audit } = await composeAnswer(input(), h.deps);
      expect(
        audit.composeAttempts.map((attempt) => attempt.outcome),
      ).toEqual(["invalid_output", "answered"]);
      expect(audit.answeredBy?.providerKey).toBe("workers_ai");
      expect(answer.status).toBe("partial");
      expect(answer.claims.map((claim) => claim.id)).toEqual(["c2"]);
      expect(Answer.parse(answer)).toBeTruthy();
    },
  );
});

describe("a ledger fault during verification ends the run (issue #605)", () => {
  it("composeAnswer rejects after one compose call instead of refusing as insufficient_support", async () => {
    const payload = candidate([
      claimOf("c1", "requirement", "Calibration is required before every survey.", [
        ref("chk-0001", VERSION_A, "Calibrate the antenna"),
      ]),
    ]);
    const h = depsOf({
      local_box: [answered(payload, "open-weights-alpha")],
      workers_ai: [answered(payload, "hosted-beta")],
      claude: [answered(JSON.stringify({ verdicts: [{ claimId: "c1", status: "supported" }] }), "hosted-gamma")],
    });
    const reconcile = h.deps.meter.reconcile;
    h.deps.meter.reconcile = (call) =>
      call.attemptId.includes(":verify:")
        ? Promise.reject(new Error("synthetic ledger text"))
        : reconcile(call);
    const semanticVerifier = createSemanticVerifier(h.deps, {
      context: syntheticContext(),
      runId: RUN_ID,
      verifyChain: EXPERT.modelChains.verify,
      minVerifierTier: EXPERT.minVerifierTier,
      composedWith: { providerKey: "local_box", model: "open-weights-alpha" },
      maxOutputUnits: 800,
      callTimeoutMs: 5_000,
      stageDeadlineMs: 20_000,
    });

    await expect(composeAnswer(input(), { ...h.deps, semanticVerifier })).rejects.toThrow();
    expect(adapterFor(h, "local_box").calls).toHaveLength(1);
    expect(adapterFor(h, "workers_ai").calls).toHaveLength(0);
    // The one call to Claude is the verification, not a second compose.
    expect(adapterFor(h, "claude").calls.map((call) => call.task)).toEqual(["verify"]);
  });
});

/**
 * #604: a `record_fact` is its quote, under the `source_fact` rule, and a claim's `authority` is the
 * cited chunk's, never the model's. The pack's authority is what binding carries (#708).
 */
describe("record_fact quotes and chunk-sourced authority (#604)", () => {
  const quote = "Calibrate the antenna";
  const calibration = [ref("chk-0001", VERSION_A, quote)];

  it("a paraphrase labelled record_fact that cites a real chunk is refused", async () => {
    const reply = candidate([
      claimOf("c1", "record_fact", "Calibration happens before anything else.", calibration),
    ]);
    const h = depsOf({ local_box: [answered(reply, "open-weights-alpha")] });
    const { answer, audit } = await composeAnswer(input(), h.deps);
    expect(answer.claims).toEqual([]);
    expect(answer.status).toBe("refused");
    expect(answer.refusalKey).toBe("insufficient_support");
    expect(audit.bindingRejected).toEqual(["c1"]);
    expect(JSON.stringify(answer)).not.toContain("Calibration happens before anything else.");
  });

  it("a record_fact that is its exact quote is delivered", async () => {
    const reply = candidate([claimOf("c1", "record_fact", quote, calibration)]);
    const h = depsOf(
      { local_box: [answered(reply, "open-weights-alpha")], claude: [] },
      { semanticVerifier: SUPPORTS_ALL },
    );
    const { answer, audit } = await composeAnswer(input(), h.deps);
    expect(audit.bindingRejected).toEqual([]);
    expect(answer.claims.map((claim) => [claim.id, claim.type, claim.text])).toEqual([
      ["c1", "record_fact", quote],
    ]);
  });

  it("a claim the model labels company_procedure that cites an unclassified chunk comes out unclassified", async () => {
    const unclassifiedPack = EVIDENCE.map((chunk) => ({ ...chunk, authority: "unclassified" }));
    const reply = candidate([
      { ...claimOf("c1", "source_fact", quote, calibration), authority: "company_procedure" },
      {
        ...claimOf("c2", "inference", "So the antenna is ready for the first pass.", calibration),
        authority: "company_procedure",
      },
    ]);
    const h = depsOf(
      { local_box: [answered(reply, "open-weights-alpha")], claude: [] },
      { semanticVerifier: SUPPORTS_ALL },
    );
    const { answer } = await composeAnswer(input({ evidence: unclassifiedPack }), h.deps);
    expect(Answer.parse(answer)).toBeTruthy();
    expect(answer.claims.map((claim) => [claim.id, claim.authority])).toEqual([
      ["c1", "unclassified"],
      ["c2", "unclassified"],
    ]);
    expect(JSON.stringify(answer)).not.toContain("company_procedure");
  });

  it("a claim citing chunks with different authorities is rejected", async () => {
    const mixedPack = [
      { ...CALIBRATION_CHUNK, authority: "unclassified" },
      { ...SURVEY_CHUNK, authority: "vendor-manual" },
    ];
    const both = [
      ref("chk-0001", VERSION_A, quote),
      ref("chk-0002", VERSION_B, "must record the operator"),
    ];
    const reply = candidate([
      claimOf("c1", "inference", "Calibration precedes the log entry.", both),
      claimOf("c2", "source_fact", quote, calibration),
    ]);
    const h = depsOf({ local_box: [answered(reply, "open-weights-alpha")] });
    const { answer, audit } = await composeAnswer(input({ evidence: mixedPack }), h.deps);
    expect(audit.bindingRejected).toEqual(["c1"]);
    expect(answer.claims.map((claim) => [claim.id, claim.authority])).toEqual([["c2", "unclassified"]]);
    expect(answer.status).toBe("partial");
  });
});
