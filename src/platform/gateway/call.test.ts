import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { ProgressEvent, type TierChangeReason } from "@/contracts/chat";
import type { ProviderKey } from "@/contracts/keys";

import {
  createInMemoryRunAuditStore,
  type RunAuditStore,
} from "@/platform/audit/run-audit";
import {
  createFreeAllowanceBook,
  type FreeAllowanceBook,
} from "@/platform/budgets/free-allowance";
import {
  createBoundMeterPortFromBudgetLedger,
  createInMemoryBudgetLedger,
} from "@/platform/budgets/meter";

import {
  answered,
  CONVERSATION_ID,
  failed,
  fakeAdapter,
  FULL_COMPOSE_CHAIN,
  M1_ENDPOINTS,
  recordingMeter,
  registryOf,
  RUN_ID,
  syntheticContext,
  testConfiguration,
  allProvidersOn,
} from "./gateway-fixtures";
import { CircuitBook } from "./circuit";
import {
  callModelGateway,
  LEDGER_TIMEOUT_MS,
  toRunAttemptAudits,
  UNAVAILABLE_MESSAGE,
  type GatewayCallInput,
  type GatewayDeps,
  type GatewayRunAuditMeta,
  type ModelCallInput,
  type VerifierCallInput,
} from "./call";
import type { AdapterCallOutcome, ProviderFailureKind } from "./adapters";

/**
 * F38 `callProviderChain` inside F20 `callModelGateway` (plan §12.4 chain walking, §12.3
 * reservations). Every provider here is a recorded mock that logs what it received, so "this
 * payload never reached that provider" is a call-count assertion, not a code-reading claim.
 */

const T0 = 1_730_000_000_000;

const echoSchema = z.object({ answer: z.string() });

function baseInput(
  overrides: Partial<ModelCallInput<{ answer: string }>> = {},
): ModelCallInput<{ answer: string }> {
  return {
    context: syntheticContext(),
    runId: RUN_ID,
    conversationId: CONVERSATION_ID,
    task: "compose",
    dataClass: "public",
    messages: [
      { role: "system", text: "Answer only from the supplied evidence." },
      { role: "user", text: "What is the site procedure?" },
    ],
    maxOutputUnits: 600,
    callTimeoutMs: 5_000,
    stageDeadlineMs: 30_000,
    chain: FULL_COMPOSE_CHAIN,
    outputSchema: echoSchema,
    nowMs: T0,
    ...overrides,
  };
}

const RUN_AUDIT_META = {
  expertKey: "uav-expert",
  expertVersions: ["uav-expert@1"],
  corpusGenerations: [2],
  policyRevision: 4,
  policyRevisionDelivered: 4,
} as const;

function harness(
  scripts: Record<string, AdapterCallOutcome[]>,
  options: {
    config?: ReturnType<typeof testConfiguration>;
    book?: CircuitBook;
    freeAllowances?: FreeAllowanceBook;
    runAudit?: RunAuditStore;
  } = {},
): {
  adapters: ReturnType<typeof fakeAdapter>[];
  meter: ReturnType<typeof recordingMeter>;
  book: CircuitBook;
  events: ProgressEvent[];
  deps: GatewayDeps;
} {
  const adapters = Object.entries(scripts).map(([providerKey, script]) =>
    fakeAdapter(providerKey, script),
  );
  const meter = recordingMeter();
  const events: ProgressEvent[] = [];
  const book =
    options.book ??
    new CircuitBook({ openAfterFailures: 2, cooldownMs: 30_000 });
  return {
    adapters,
    meter,
    book,
    events,
    deps: {
      config:
        options.config ??
        testConfiguration({ openAfterFailures: 2, cooldownMs: 30_000 }),
      adapters: registryOf(...adapters),
      health: book,
      meter,
      providerSwitches: allProvidersOn(),
      freeAllowances: options.freeAllowances,
      runAudit: options.runAudit,
      onProgress: (event) => events.push(event),
    },
  };
}

function adapterFor(
  h: { adapters: ReturnType<typeof fakeAdapter>[] },
  providerKey: ProviderKey,
) {
  const found = h.adapters.find(
    (adapter) => adapter.providerKey === providerKey,
  );
  if (!found) throw new Error(`no adapter under test for ${providerKey}`);
  return found;
}

describe("chain walking in cost order (plan §12.4, F38)", () => {
  it("a public compose walks the local box to Workers AI and reports which tier answered", async () => {
    const h = harness({
      local_box: [failed("connection")],
      workers_ai: [
        answered(
          JSON.stringify({ answer: "Step 1: hold the trigger." }),
          "hosted-beta",
        ),
      ],
    });
    const result = await callModelGateway(
      baseInput({ chain: ["local_box", "workers_ai"] }),
      h.deps,
    );
    if (!result.ok) throw new Error(`expected an answer, got ${result.reason}`);
    expect(result.providerKey).toBe("workers_ai");
    expect(result.chainPosition).toBe(2);
    expect(result.capabilityTier).toBe("medium");
    expect(result.parsed).toEqual({ answer: "Step 1: hold the trigger." });
    expect(result.attempts.map((attempt) => attempt.providerKey)).toEqual([
      "local_box",
      "workers_ai",
    ]);
    expect(adapterFor(h, "local_box").calls).toHaveLength(1);
    expect(adapterFor(h, "workers_ai").calls).toHaveLength(1);
    expect(result.matrixRevision).toBe(7);
  });

  const advanceOn: ProviderFailureKind[] = [
    "connection",
    "timeout",
    "rate_limited",
    "server_error",
    "context_overflow",
    "invalid_output",
  ];
  for (const kind of advanceOn) {
    it(`advances to the next provider on ${kind}`, async () => {
      const h = harness({
        local_box: [
          failed(kind, kind === "timeout" || kind === "invalid_output"),
        ],
        workers_ai: [answered(JSON.stringify({ answer: "ok" }), "hosted-beta")],
      });
      const result = await callModelGateway(
        baseInput({ chain: ["local_box", "workers_ai"] }),
        h.deps,
      );
      if (!result.ok)
        throw new Error(`expected an answer, got ${result.reason}`);
      expect(result.providerKey).toBe("workers_ai");
      expect(result.attempts[0]).toMatchObject({
        providerKey: "local_box",
        outcome: kind,
      });
    });
  }

  it("an answer body that fails the output schema is an invalid_output advance, not a delivered answer", async () => {
    const h = harness({
      local_box: [
        answered(
          "<html>a model that ignored the schema</html>",
          "open-weights-alpha",
        ),
      ],
      workers_ai: [answered(JSON.stringify({ answer: "ok" }), "hosted-beta")],
    });
    const result = await callModelGateway(
      baseInput({ chain: ["local_box", "workers_ai"] }),
      h.deps,
    );
    if (!result.ok) throw new Error(`expected an answer, got ${result.reason}`);
    expect(result.attempts[0]?.outcome).toBe("invalid_output");
    expect(result.providerKey).toBe("workers_ai");
  });

  it("an empty eligible chain returns unavailable without calling anything", async () => {
    const h = harness({ local_box: [answered("never", "open-weights-alpha")] });
    const result = await callModelGateway(
      baseInput({ chain: ["openrouter"] }),
      {
        ...h.deps,
        adapters: registryOf(),
      },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("no_eligible_provider");
    expect(result.attempts).toEqual([]);
    expect(result.skipped).toEqual([
      { providerKey: "openrouter", reason: "no_adapter" },
    ]);
  });
});

describe("a reply that repeats a key in one object is invalid_output (issue #634)", () => {
  async function run(reply: string) {
    const h = harness({
      local_box: [answered(reply, "open-weights-alpha")],
      workers_ai: [answered(JSON.stringify({ answer: "ok" }), "hosted-beta")],
    });
    const result = await callModelGateway(
      baseInput({ chain: ["local_box", "workers_ai"] }),
      h.deps,
    );
    if (!result.ok) throw new Error(`expected an answer, got ${result.reason}`);
    return result;
  }

  it.each([
    ["at the top level", '{"answer":"no","answer":"yes"}'],
    ["inside an array element", '{"answer":"x","items":[{"a":1,"a":2}]}'],
    ["written with an escape", '{"answer":"x","a":1,"\\u0061":2}'],
    ["inside a code fence", '```json\n{"answer":"no","answer":"yes"}\n```'],
  ])("a key repeated %s advances to the next provider", async (_where, reply) => {
    const result = await run(reply);
    expect(result.providerKey).toBe("workers_ai");
    expect(result.parsed).toEqual({ answer: "ok" });
    expect(result.attempts[0]).toMatchObject({
      providerKey: "local_box",
      outcome: "invalid_output",
    });
  });

  it("the same key in two sibling objects is accepted", async () => {
    const result = await run(
      '{"answer":"first","x":{"a":1},"y":{"a":1},"items":[{"a":1},{"a":2}]}',
    );
    expect(result.providerKey).toBe("local_box");
    expect(result.parsed).toEqual({ answer: "first" });
  });
});

describe("a payload-caused failure never opens the shared circuit (issue #606)", () => {
  const cases: Array<[string, AdapterCallOutcome]> = [
    ["context overflow", failed("context_overflow")],
    ["schema-failing answer", answered("not JSON", "open-weights-alpha")],
    [
      "cut-off answer",
      answered("{", "open-weights-alpha", { finishReason: "length" }),
    ],
  ];
  for (const [what, outcome] of cases) {
    it(`three calls ending in a ${what} leave the provider available to the next caller`, async () => {
      const h = harness({
        local_box: [
          outcome,
          outcome,
          outcome,
          answered(JSON.stringify({ answer: "ok" }), "open-weights-alpha"),
        ],
      });
      const call = () =>
        callModelGateway(
          baseInput({ dataClass: "restricted", chain: ["local_box"] }),
          h.deps,
        );
      for (let i = 0; i < 3; i += 1) expect((await call()).ok).toBe(false);

      const next = await call();
      if (!next.ok) throw new Error(`expected an answer, got ${next.reason}`);
      expect(next.providerKey).toBe("local_box");
      expect(next.skipped).toEqual([]);
    });
  }
});

describe("an attempt is cut short only while another provider can still be tried (issue #635)", () => {
  const STAGE_MS = 20_000;
  const ok = (model: string) => answered(JSON.stringify({ answer: "ok" }), model);
  const timing = {
    callTimeoutMs: STAGE_MS,
    failoverTimeoutMs: STAGE_MS / 2,
    stageDeadlineMs: STAGE_MS,
  };

  it("a hung first provider gets the shorter limit and the last one gets all the time left", async () => {
    let now = T0;
    const h = harness({ local_box: [], workers_ai: [ok("hosted-beta")] });
    const box = adapterFor(h, "local_box");
    const seen: number[] = [];
    box.complete = async (request) => {
      seen.push(request.timeoutMs);
      now += request.timeoutMs;
      return failed("timeout", true);
    };
    const result = await callModelGateway(
      baseInput({ ...timing, chain: ["local_box", "workers_ai"] }),
      { ...h.deps, clock: () => now },
    );
    if (!result.ok) throw new Error(`expected an answer, got ${result.reason}`);
    expect(result.providerKey).toBe("workers_ai");
    expect(seen).toEqual([10_000]);
    expect(adapterFor(h, "workers_ai").calls.map((c) => c.timeoutMs)).toEqual([10_000]);
  });

  it("when the first provider refuses at once, the last one gets the whole remaining stage", async () => {
    let now = T0;
    const h = harness({ local_box: [], workers_ai: [ok("hosted-beta")] });
    adapterFor(h, "local_box").complete = async () => {
      now += 100;
      return failed("connection");
    };
    await callModelGateway(
      baseInput({ ...timing, chain: ["local_box", "workers_ai"] }),
      { ...h.deps, clock: () => now },
    );
    expect(adapterFor(h, "workers_ai").calls.map((c) => c.timeoutMs)).toEqual([19_900]);
  });

  it("a later provider this payload may not reach does not shorten the only one that can answer", async () => {
    const h = harness({ local_box: [ok("open-weights-alpha")], workers_ai: [] });
    await callModelGateway(
      baseInput({ ...timing, dataClass: "restricted", chain: ["local_box"] }),
      { ...h.deps, clock: () => T0 },
    );
    const mixed = harness({ local_box: [ok("open-weights-alpha")], workers_ai: [] });
    await callModelGateway(
      baseInput({ ...timing, dataClass: "restricted", chain: ["local_box", "workers_ai"] }),
      { ...mixed.deps, clock: () => T0 },
    );
    expect(adapterFor(h, "local_box").calls[0]?.timeoutMs).toBe(STAGE_MS);
    expect(adapterFor(mixed, "local_box").calls[0]?.timeoutMs).toBe(STAGE_MS);
  });

  it("a later free provider that is out of allowance does not count, and nothing is held for it", async () => {
    const book = createFreeAllowanceBook({ allowances: { workers_ai: 1 } });
    const h = harness(
      { local_box: [ok("open-weights-alpha")], workers_ai: [] },
      { freeAllowances: book },
    );
    await callModelGateway(
      baseInput({ ...timing, chain: ["local_box", "workers_ai"] }),
      { ...h.deps, clock: () => T0 },
    );
    expect(adapterFor(h, "local_box").calls[0]?.timeoutMs).toBe(STAGE_MS);
    expect(book.remaining("workers_ai")).toBe(1);
  });

  it("a later free provider that still has allowance does count", async () => {
    const h = harness(
      { local_box: [ok("open-weights-alpha")], workers_ai: [] },
      { freeAllowances: createFreeAllowanceBook({ allowances: { workers_ai: 1_000_000 } }) },
    );
    await callModelGateway(
      baseInput({ ...timing, chain: ["local_box", "workers_ai"] }),
      { ...h.deps, clock: () => T0 },
    );
    expect(adapterFor(h, "local_box").calls[0]?.timeoutMs).toBe(STAGE_MS / 2);
  });

  it("without the shorter limit every attempt keeps the call timeout", async () => {
    const h = harness({ local_box: [ok("open-weights-alpha")], workers_ai: [] });
    await callModelGateway(baseInput({ chain: ["local_box", "workers_ai"] }), {
      ...h.deps,
      clock: () => T0,
    });
    expect(adapterFor(h, "local_box").calls[0]?.timeoutMs).toBe(5_000);
  });
});

describe("clearance is never relaxed to find a provider (AGENTS.md §4.3)", () => {
  it("a client_confidential payload produces zero calls to DeepSeek, OpenRouter and Workers AI", async () => {
    const h = harness({
      local_box: [failed("connection")],
      workers_ai: [
        answered(
          JSON.stringify({ answer: "must not be reached" }),
          "hosted-beta",
        ),
      ],
      claude: [failed("connection")],
      deepseek: [
        answered(
          JSON.stringify({ answer: "must not be reached" }),
          "hosted-delta",
        ),
      ],
      openrouter: [
        answered(
          JSON.stringify({ answer: "must not be reached" }),
          "hosted-epsilon",
        ),
      ],
    });
    const result = await callModelGateway(
      baseInput({
        dataClass: "client_confidential",
        tenantPolicy: { client_confidential: [...FULL_COMPOSE_CHAIN] },
      }),
      h.deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // The two cleared providers were both tried and both failed; the chain never widened.
    expect(result.reason).toBe("all_attempts_failed");
    for (const providerKey of ["workers_ai", "deepseek", "openrouter"]) {
      expect(
        adapterFor(h, providerKey).calls,
        `${providerKey} received the payload`,
      ).toHaveLength(0);
    }
    expect(
      result.skipped
        .filter((skip) => skip.reason === "not_cleared")
        .map((skip) => skip.providerKey),
    ).toEqual(["workers_ai", "deepseek", "openrouter"]);
    expect(adapterFor(h, "local_box").calls).toHaveLength(1);
    expect(adapterFor(h, "claude").calls).toHaveLength(1);
  });

  it("a restricted payload with the local box offline returns unavailable and never falls through to the cloud", async () => {
    const book = new CircuitBook({ openAfterFailures: 1, cooldownMs: 60_000 });
    book.recordFailure("local_box", T0, "server_error");
    const h = harness(
      {
        local_box: [answered("never", "open-weights-alpha")],
        workers_ai: [
          answered(JSON.stringify({ answer: "never" }), "hosted-beta"),
        ],
        claude: [answered(JSON.stringify({ answer: "never" }), "hosted-gamma")],
        deepseek: [
          answered(JSON.stringify({ answer: "never" }), "hosted-delta"),
        ],
        openrouter: [
          answered(JSON.stringify({ answer: "never" }), "hosted-epsilon"),
        ],
      },
      { book },
    );
    const result = await callModelGateway(
      baseInput({ dataClass: "restricted" }),
      h.deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("no_eligible_provider");
    for (const adapter of h.adapters)
      expect(adapter.calls, `${adapter.providerKey} was called`).toHaveLength(
        0,
      );
    expect(result.skipped).toContainEqual({
      providerKey: "local_box",
      reason: "circuit_open",
    });
  });

  it("a restricted payload is answered by the local box when the box is up", async () => {
    const h = harness({
      local_box: [
        answered(
          JSON.stringify({ answer: "restricted ok" }),
          "open-weights-alpha",
        ),
      ],
    });
    const result = await callModelGateway(
      baseInput({ dataClass: "restricted", chain: ["local_box"] }),
      h.deps,
    );
    if (!result.ok) throw new Error(`expected an answer, got ${result.reason}`);
    expect(result.chainPosition).toBe(1);
  });
});

describe("metering every attempt (plan §12.3, F19 reserve-only)", () => {
  it("each attempt is reserved before the call and reconciled after, including the free local box", async () => {
    const h = harness({
      local_box: [failed("connection")],
      workers_ai: [answered(JSON.stringify({ answer: "ok" }), "hosted-beta")],
    });
    const result = await callModelGateway(
      baseInput({ chain: ["local_box", "workers_ai"] }),
      h.deps,
    );
    if (!result.ok) throw new Error(`expected an answer, got ${result.reason}`);
    const [first, second] = result.attempts;
    if (!first || !second) throw new Error("expected two attempts");
    expect(h.meter.events).toEqual([
      `reserve:local_box:${first.attemptId}`,
      `reconcile:released:${first.attemptId}`,
      `reserve:workers_ai:${second.attemptId}`,
      `reconcile:settled:${second.attemptId}`,
    ]);
    expect(first.reservedUnits).toEqual({
      maxInputUnits: expect.any(Number),
      maxOutputUnits: 600,
    });
    expect(second.reservedUnits).toEqual({
      maxInputUnits: expect.any(Number),
      maxOutputUnits: 600,
    });
    expect(result.usage).toEqual({ inputUnits: 40, outputUnits: 12 });
  });

  it("an ambiguous attempt is reconciled as potentially billed, never released", async () => {
    for (const kind of ["timeout", "invalid_output", "server_error"] as const) {
      const h = harness({
        local_box: [failed(kind, true)],
        workers_ai: [answered(JSON.stringify({ answer: "ok" }), "hosted-beta")],
      });
      const result = await callModelGateway(
        baseInput({ chain: ["local_box", "workers_ai"] }),
        h.deps,
      );
      if (!result.ok)
        throw new Error(`expected an answer, got ${result.reason}`);
      const [first] = result.attempts;
      if (!first) throw new Error("expected an attempt");
      expect(h.meter.byAttempt.get(first.attemptId)?.reconciled, kind).toBe(
        "ambiguous",
      );
      expect(h.meter.byAttempt.get(first.attemptId)?.reserved, kind).toBe(true);
    }
  });

  // #616 ruling part 2 (2026-12-22): the gateway never commits a run result. These replace the
  // final-commit tests, as that ruling authorizes under FAQ-0007.
  it("appends its attempts before returning an answer and commits nothing (#616 part 2)", async () => {
    const runAudit = createInMemoryRunAuditStore();
    const h = harness(
      { local_box: [answered(JSON.stringify({ answer: "ok" }), "open-weights-alpha")] },
      { runAudit },
    );
    const result = await callModelGateway(
      baseInput({ chain: ["local_box"], runAuditMeta: RUN_AUDIT_META }),
      h.deps,
    );
    expect(result.ok).toBe(true);
    expect(runAudit.commits()).toHaveLength(0);
    const ledger = await runAudit.listAttempts(syntheticContext().organisationId, RUN_ID);
    expect(ledger.map((attempt) => [attempt.providerKey, attempt.outcome])).toEqual([
      ["local_box", "answered"],
    ]);
  });

  it("fails closed with audit_persist_failed when an attempt cannot be appended, and returns no answer text", async () => {
    const runAudit: RunAuditStore = {
      ...createInMemoryRunAuditStore(),
      appendAttempt: async () => {
        throw new Error("synthetic ledger outage");
      },
    };
    const h = harness(
      { local_box: [answered(JSON.stringify({ answer: "secret" }), "open-weights-alpha")] },
      { runAudit },
    );
    const result = await callModelGateway(
      baseInput({ chain: ["local_box"], runAuditMeta: RUN_AUDIT_META }),
      h.deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected unavailable");
    expect(result.reason).toBe("audit_persist_failed");
    expect(result).not.toHaveProperty("text");
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("refuses a missing runAuditMeta before any provider is called (round 1 on #261)", async () => {
    const runAudit = createInMemoryRunAuditStore();
    const h = harness(
      { local_box: [answered(JSON.stringify({ answer: "ok" }), "open-weights-alpha")] },
      { runAudit },
    );
    const result = await callModelGateway(baseInput({ chain: ["local_box"] }), h.deps);
    expect(result.ok).toBe(false);
    expect(h.adapters[0]?.calls).toHaveLength(0);
  });

  it("every call of a run only appends: two calls leave two attempts and no commit (#616 part 2)", async () => {
    const runAudit = createInMemoryRunAuditStore();
    const h = harness(
      {
        local_box: [
          answered(JSON.stringify({ answer: "draft" }), "open-weights-alpha"),
          answered(JSON.stringify({ answer: "final" }), "open-weights-alpha"),
        ],
      },
      { runAudit },
    );
    for (const passTag of ["compose-1", "compose-2"]) {
      const result = await callModelGateway(
        baseInput({ chain: ["local_box"], passTag, runAuditMeta: RUN_AUDIT_META }),
        h.deps,
      );
      expect(result.ok).toBe(true);
    }
    expect(runAudit.commits()).toHaveLength(0);
    expect(await runAudit.listAttempts(syntheticContext().organisationId, RUN_ID)).toHaveLength(2);
  });

  it("has no setting that makes a call commit the run (#616 part 2)", () => {
    // @ts-expect-error `finalForRun` is removed: no caller can ask the gateway for a run commit.
    const meta: GatewayRunAuditMeta = { ...RUN_AUDIT_META, finalForRun: true };
    expect(meta.expertKey).toBe(RUN_AUDIT_META.expertKey);
  });

  it("refuses a runAudit binding without runAuditMeta rather than inventing expert stamps", async () => {
    const runAudit = createInMemoryRunAuditStore();
    const h = harness(
      { local_box: [answered(JSON.stringify({ answer: "ok" }), "open-weights-alpha")] },
      { runAudit },
    );
    const result = await callModelGateway(baseInput({ chain: ["local_box"] }), h.deps);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected unavailable");
    expect(result.reason).toBe("misconfigured_call");
    expect(runAudit.commits()).toHaveLength(0);
  });

  it("predicted free-tier exhaustion skips the free call and reserves the paid tier before it runs", async () => {
    const freeAllowances = createFreeAllowanceBook({
      allowances: { local_box: 0, workers_ai: 0 },
    });
    const h = harness(
      {
        local_box: [answered("should-not-run", "open-weights-alpha")],
        workers_ai: [answered("should-not-run", "hosted-beta")],
        claude: [answered(JSON.stringify({ answer: "paid" }), "claude-sonnet")],
      },
      { freeAllowances },
    );
    const result = await callModelGateway(
      baseInput({ chain: ["local_box", "workers_ai", "claude"] }),
      h.deps,
    );
    if (!result.ok) throw new Error(`expected an answer, got ${result.reason}`);
    expect(result.providerKey).toBe("claude");
    expect(adapterFor(h, "local_box").calls).toHaveLength(0);
    expect(adapterFor(h, "workers_ai").calls).toHaveLength(0);
    expect(adapterFor(h, "claude").calls).toHaveLength(1);
    expect(h.meter.events).toEqual([
      expect.stringMatching(/^reserve:claude:/),
      expect.stringMatching(/^reconcile:settled:/),
    ]);
    expect(h.book.quotaExhausted("local_box", Date.now())).toBe(true);
    expect(h.book.quotaExhausted("workers_ai", Date.now())).toBe(true);
    expect(freeAllowances.snapshot("local_box").cashCost).toBe(0);
  });

  describe("a rate-limited provider comes back after its window (issue #533)", () => {
    const OK = JSON.stringify({ answer: "ok" });
    const limited = (quotaHoldMs?: number): AdapterCallOutcome => ({
      ok: false,
      kind: "rate_limited",
      possiblyBilled: false,
      statusCode: 429,
      ...(quotaHoldMs === undefined ? {} : { quotaHoldMs }),
    });

    it.each([
      ["the configured cooldown (30 s here) when no window is named", undefined, 30_000],
      ["the window the provider named", 5_000, 5_000],
      ["one hour at most", 86_400_000, 3_600_000],
    ])("is skipped for %s, then called again", async (_name, quotaHoldMs, windowMs) => {
      let now = T0;
      const h = harness({
        workers_ai: [limited(quotaHoldMs), answered(OK, "hosted-beta")],
        claude: [answered(OK, "hosted-gamma")],
      });
      const ask = async (at: number) => {
        now = at;
        const result = await callModelGateway(
          baseInput({ chain: ["workers_ai", "claude"], nowMs: at }),
          { ...h.deps, clock: () => now },
        );
        if (!result.ok) throw new Error(`expected an answer, got ${result.reason}`);
        return result;
      };
      expect((await ask(T0)).providerKey).toBe("claude");
      const inside = await ask(T0 + windowMs - 1);
      expect(inside.providerKey).toBe("claude");
      expect(inside.skipped).toContainEqual({ providerKey: "workers_ai", reason: "quota_exhausted" });
      expect(adapterFor(h, "workers_ai").calls).toHaveLength(1);
      expect((await ask(T0 + windowMs)).providerKey).toBe("workers_ai");
    });

    it("units held by a call in flight skip the free provider for this call only", async () => {
      const freeAllowances = createFreeAllowanceBook({ allowances: { workers_ai: 1_000 } });
      const h = harness(
        { workers_ai: [answered(OK, "hosted-beta")], claude: [answered(OK, "hosted-gamma")] },
        { freeAllowances },
      );
      const ask = () =>
        callModelGateway(baseInput({ chain: ["workers_ai", "claude"] }), { ...h.deps, clock: () => T0 });
      freeAllowances.hold("workers_ai", 900, []);
      expect(await ask()).toMatchObject({ ok: true, providerKey: "claude" });
      expect(h.book.quotaExhausted("workers_ai", T0)).toBe(false);
      freeAllowances.finish("workers_ai", 900, 0);
      expect(await ask()).toMatchObject({ ok: true, providerKey: "workers_ai" });
    });
  });

  it("a free attempt that fails cleanly gives its held units back; a success settles what it used", async () => {
    const freeAllowances = createFreeAllowanceBook({
      allowances: { local_box: 10_000, workers_ai: 10_000 },
    });
    const h = harness(
      {
        local_box: [failed("connection")],
        workers_ai: [
          answered(JSON.stringify({ answer: "free" }), "hosted-beta"),
        ],
      },
      { freeAllowances },
    );
    const result = await callModelGateway(
      baseInput({ chain: ["local_box", "workers_ai", "claude"] }),
      h.deps,
    );
    if (!result.ok) throw new Error(`expected an answer, got ${result.reason}`);
    expect(result.providerKey).toBe("workers_ai");
    expect(freeAllowances.snapshot("local_box")).toMatchObject({
      remainingUnits: 10_000,
      settledUnits: 0,
    });
    // answered() reports 40 + 12 units.
    expect(freeAllowances.snapshot("workers_ai")).toMatchObject({
      remainingUnits: 10_000 - 52,
      settledUnits: 52,
    });
  });

  it("a free attempt that may have been billed keeps its whole hold", async () => {
    const freeAllowances = createFreeAllowanceBook({
      allowances: { local_box: 10_000 },
    });
    const h = harness(
      {
        local_box: [failed("connection", true)],
        claude: [answered(JSON.stringify({ answer: "paid" }), "claude-sonnet")],
      },
      { freeAllowances },
    );
    const result = await callModelGateway(
      baseInput({ chain: ["local_box", "claude"] }),
      h.deps,
    );
    if (!result.ok) throw new Error(`expected an answer, got ${result.reason}`);
    const snap = freeAllowances.snapshot("local_box");
    expect(snap.settledUnits).toBeGreaterThan(0);
    expect(snap.remainingUnits + snap.settledUnits).toBe(10_000);
  });

  it("fails closed when the reservation authority is unavailable: no provider is called at all", async () => {
    const h = harness({ local_box: [answered("never", "open-weights-alpha")] });
    h.meter.reserveThrows = true;
    const result = await callModelGateway(baseInput(), h.deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("budget_authority_unavailable");
    for (const adapter of h.adapters) expect(adapter.calls).toHaveLength(0);
  });

  it("the stage deadline stops the walk instead of letting it run on (plan §8.3)", async () => {
    const h = harness({ local_box: [failed("connection")] });
    const result = await callModelGateway(
      baseInput({ stageDeadlineMs: 0 }),
      h.deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("deadline");
    expect(adapterFor(h, "local_box").calls).toHaveLength(0);
  });
});

describe("verify through the gateway: rule (e) is not the caller's job (plan §12.4 (e))", () => {
  it("skips the model that composed the answer and asks the next eligible one", async () => {
    const h = harness(
      {
        local_box: [
          answered(
            JSON.stringify({ answer: "must not verify its own work" }),
            "open-weights-alpha",
          ),
        ],
        claude: [
          answered(JSON.stringify({ answer: "supported" }), "hosted-gamma"),
        ],
      },
      {
        // A box verifier model is recorded (issue #9 option B, later decision) and it is the same
        // model that just composed this answer, so rule (e) is what removes it - not the tier.
        config: testConfiguration({
          endpoints: M1_ENDPOINTS.map((endpoint) =>
            endpoint.providerKey === "local_box"
              ? {
                  ...endpoint,
                  verifierModel: {
                    model: "open-weights-alpha",
                    evalSetVersion: "ev-0002",
                  },
                }
              : endpoint,
          ),
        }),
      },
    );
    const result = await callModelGateway(
      {
        ...baseInput({ chain: ["local_box", "claude"], dataClass: "internal" }),
        task: "verify",
        minTier: "medium",
        composedWith: { providerKey: "local_box", model: "open-weights-alpha" },
        passTag: "pass-1",
      },
      h.deps,
    );
    if (!result.ok)
      throw new Error(`expected a verifier, got ${result.reason}`);
    expect(result.providerKey).toBe("claude");
    expect(result.chainPosition).toBe(2);
    expect(result.skipped).toContainEqual({
      providerKey: "local_box",
      reason: "composed_the_answer",
    });
    expect(adapterFor(h, "local_box").calls).toHaveLength(0);
    expect(result.attempts.map((attempt) => attempt.providerKey)).toEqual([
      "claude",
    ]);
  });
});

describe("the selected model reaches the provider, and the attempt identity says which call it was", () => {
  it("a verify call asks the adapter for the evaluated verifier model, not the endpoint's composing model (plan §12.4 rule (e) on the wire)", async () => {
    const h = harness(
      {
        claude: [
          answered(
            JSON.stringify({ answer: "supported" }),
            "hosted-gamma-verifier",
          ),
        ],
      },
      {
        config: testConfiguration({
          endpoints: M1_ENDPOINTS.map((endpoint) =>
            endpoint.providerKey === "claude"
              ? {
                  ...endpoint,
                  verifierModel: {
                    model: "hosted-gamma-verifier",
                    evalSetVersion: "ev-0003",
                  },
                }
              : endpoint,
          ),
        }),
      },
    );
    const result = await callModelGateway(
      {
        ...baseInput({ chain: ["claude"], dataClass: "internal" }),
        task: "verify",
        minTier: "medium",
        composedWith: { providerKey: "local_box", model: "open-weights-alpha" },
        passTag: "pass-1",
      },
      h.deps,
    );
    if (!result.ok)
      throw new Error(`expected a verifier, got ${result.reason}`);
    const [request] = adapterFor(h, "claude").calls;
    // Selecting a verifier is worthless if the call then asks the provider for `endpoint.model`,
    // which is the model that composed the answer. The request itself is the assertion.
    expect(request?.model).toBe("hosted-gamma-verifier");
    expect(result.attempts[0]?.model).toBe(request?.model);
  });

  it("a compose and a verify at one chain position are separate attempts, and the same call retried keeps one id (§12.3)", async () => {
    const composeInput = baseInput({
      chain: ["claude"],
      runId: "run-identity",
    });
    const verifyInput = {
      ...baseInput({
        chain: ["claude"],
        runId: "run-identity",
        dataClass: "internal",
      }),
      task: "verify" as const,
      minTier: "medium" as const,
      composedWith: {
        providerKey: "local_box" as const,
        model: "open-weights-alpha",
      },
      passTag: "pass-1" as const,
    };

    const firstCompose = await callModelGateway(
      composeInput,
      harness({
        claude: [answered(JSON.stringify({ answer: "a" }), "hosted-gamma")],
      }).deps,
    );
    const verify = await callModelGateway(
      verifyInput,
      harness({
        claude: [
          answered(JSON.stringify({ answer: "supported" }), "hosted-gamma"),
        ],
      }).deps,
    );
    const retryOfCompose = await callModelGateway(
      composeInput,
      harness({
        claude: [answered(JSON.stringify({ answer: "a" }), "hosted-gamma")],
      }).deps,
    );

    for (const outcome of [firstCompose, verify, retryOfCompose]) {
      if (!outcome.ok)
        throw new Error(`expected an answer, got ${outcome.reason}`);
    }
    const composeId = firstCompose.attempts[0]?.attemptId;
    const verifyId = verify.attempts[0]?.attemptId;
    const retryId = retryOfCompose.attempts[0]?.attemptId;
    // Same run, same chain position, different calls: one id for both would let a verify reservation
    // satisfy (or double-book) the compose that sits at the same position.
    expect(composeId).toBeTruthy();
    expect(verifyId).toBeTruthy();
    expect(composeId).not.toBe(verifyId);
    // And the dedupe property the comment on attemptIdOf promises: a replayed call is the same attempt.
    expect(retryId).toBe(composeId);
  });
});

describe("a call that is the gateway's own bug is refused, not charged to the provider (plan §12.3, §12.4)", () => {
  const verifyBase = () => ({
    ...baseInput({
      chain: ["claude"],
      runId: "run-pass",
      dataClass: "internal",
    }),
    task: "verify" as const,
    minTier: "medium" as const,
    composedWith: {
      providerKey: "local_box" as const,
      model: "open-weights-alpha",
    },
  });

  /** `undefined` here is a *runtime* case: a replay or a queue payload can arrive without a tag. */
  function verifyCall(
    tag: string | undefined,
  ): GatewayCallInput<{ answer: string }> {
    const base = verifyBase();
    return (
      tag === undefined ? base : { ...base, passTag: tag }
    ) as GatewayCallInput<{ answer: string }>;
  }

  it("two per-claim verifies at one chain position get different attempt ids, and a replay of one keeps its own", async () => {
    const first = await callModelGateway(
      verifyCall("claim-1"),
      harness({
        claude: [
          answered(JSON.stringify({ answer: "supported" }), "hosted-gamma"),
        ],
      }).deps,
    );
    const second = await callModelGateway(
      verifyCall("claim-2"),
      harness({
        claude: [
          answered(JSON.stringify({ answer: "supported" }), "hosted-gamma"),
        ],
      }).deps,
    );
    const replay = await callModelGateway(
      verifyCall("claim-1"),
      harness({
        claude: [
          answered(JSON.stringify({ answer: "supported" }), "hosted-gamma"),
        ],
      }).deps,
    );
    for (const outcome of [first, second, replay]) {
      if (!outcome.ok)
        throw new Error(`expected a verifier, got ${outcome.reason}`);
    }
    const firstId = first.attempts[0]?.attemptId;
    // Two claims verified at the same position are two calls: one id for both lets one reservation
    // satisfy, or double-book, the other (§12.3).
    expect(firstId).toBeTruthy();
    expect(second.attempts[0]?.attemptId).toBeTruthy();
    expect(second.attempts[0]?.attemptId).not.toBe(firstId);
    expect(replay.attempts[0]?.attemptId).toBe(firstId);
  });

  it("a verify call that names no pass is refused before anything is reserved or called (§12.3)", async () => {
    const h = harness({
      claude: [
        answered(JSON.stringify({ answer: "supported" }), "hosted-gamma"),
      ],
    });
    const result = await callModelGateway(verifyCall(undefined), h.deps);
    if (result.ok)
      throw new Error(
        `expected a refusal, got an answer from ${result.providerKey}`,
      );
    // `verify:single` was the old fallback: every untagged claim in a run shared one metering key.
    expect(result.reason).toBe("misconfigured_call");
    expect(result.attempts).toHaveLength(0);
    expect(h.meter.reserveCalls).toHaveLength(0);
    expect(adapterFor(h, "claude").calls).toHaveLength(0);
    // Our bug must not be counted against the provider: one such call must not nudge the circuit.
    expect(h.book.snapshot("claude").consecutiveFailures).toBe(0);
    expect(h.book.snapshot("claude").state).toBe("closed");
    expect(h.events).toHaveLength(0);
  });

  it("a blank pass tag is the same bug as no pass tag", async () => {
    const h = harness({
      claude: [
        answered(JSON.stringify({ answer: "supported" }), "hosted-gamma"),
      ],
    });
    const result = await callModelGateway(verifyCall("   "), h.deps);
    if (result.ok) throw new Error("expected a refusal for a blank pass tag");
    expect(result.reason).toBe("misconfigured_call");
    expect(h.meter.reserveCalls).toHaveLength(0);
  });

  it("a verify input that does not name its pass does not compile: the type is the enforcement", () => {
    const base = baseInput({ dataClass: "internal" });
    // `tsc --noEmit` fails while this directive is unused, i.e. the moment `passTag` is optional again.
    // @ts-expect-error plan §12.3 — a verify call without its pass tag must not typecheck.
    const untagged: VerifierCallInput<{ answer: string }> = {
      ...base,
      task: "verify",
      minTier: "medium",
      composedWith: { providerKey: "local_box", model: "open-weights-alpha" },
    };
    expect(untagged.task).toBe("verify");
  });

  it("a provider that reports our request as invalid stops the walk instead of failing over the chain (§12.4)", async () => {
    const h = harness({
      local_box: [failed("invalid_request")],
      claude: [
        answered(JSON.stringify({ answer: "supported" }), "hosted-gamma"),
      ],
    });
    const result = await callModelGateway(
      baseInput({ chain: ["local_box", "claude"], dataClass: "internal" }),
      h.deps,
    );
    if (result.ok)
      throw new Error(
        `expected the walk to stop, got an answer from ${result.providerKey}`,
      );
    expect(result.reason).toBe("misconfigured_call");
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]?.outcome).toBe("invalid_request");
    // The audit keeps the outcome apart from an outage: the misconfigured-call alert counts it (#636).
    expect(toRunAttemptAudits(result.attempts, result.matrixRevision, "2026-12-24T00:00:00.000Z")[0]?.outcome).toBe("invalid_request");
    // The bug is in the request, so the next provider would refuse it too: it must never see the
    // payload, and the provider we did ask must not be scored as unhealthy for our mistake.
    expect(adapterFor(h, "claude").calls).toHaveLength(0);
    expect(h.book.snapshot("local_box").consecutiveFailures).toBe(0);
    expect(h.book.snapshot("local_box").state).toBe("closed");
    expect(h.events).toHaveLength(0);
    // Nothing was sent, so the reservation is released rather than held as ambiguous (§12.3).
    const attemptId = result.attempts[0]?.attemptId;
    expect(h.meter.events).toContain(`reserve:local_box:${attemptId}`);
    expect(h.meter.events).toContain(`reconcile:released:${attemptId}`);
    expect(h.meter.byAttempt.get(String(attemptId))?.reconciled).toBe(
      "released",
    );
  });
  it("a success that reports no usage still keeps its reservation settled — pinned behaviour, not an improvement (§12.3)", async () => {
    // Some routes answer without a usage block. The ledger then has no measured amount, and this is the
    // decision this test pins: the model demonstrably ran, so the reservation is `settled` and never
    // `released`, and the record shape is identical to a usage-known settle. Changing that to
    // `ambiguous` — or to a release when a provider starts reporting nothing — must come with this
    // test being edited on purpose, not by accident in a PR about something else.
    const h = harness({
      claude: [
        {
          ok: true,
          text: JSON.stringify({ answer: "No usage block came back." }),
          model: "hosted-gamma",
          finishReason: "stop",
        },
      ],
    });
    const result = await callModelGateway(
      baseInput({
        chain: ["claude"],
        runId: "run-unmeasured",
        dataClass: "internal",
      }),
      h.deps,
    );
    if (!result.ok) throw new Error(`expected an answer, got ${result.reason}`);
    const attemptId = result.attempts[0]?.attemptId;
    expect(result.usage).toBeNull();
    expect(h.meter.events).toContain(`reserve:claude:${attemptId}`);
    expect(h.meter.events).toContain(`reconcile:settled:${attemptId}`);
    expect(h.meter.byAttempt.get(String(attemptId))?.reconciled).toBe(
      "settled",
    );
    // And the ledger cannot tell this apart from a measured settle: the reconcile record carries no
    // usage field at all. That is the finding, recorded here so a later F19 slice changes it on purpose.
    expect(
      h.meter.events.filter((event) => event.startsWith("reconcile:")),
    ).toEqual([`reconcile:settled:${attemptId}`]);
  });
});

describe("configuration error and deployment gap are different findings (F40 replay)", () => {
  it("no endpoint row in the reviewed configuration skips with no_endpoint, and nothing is called", async () => {
    const h = harness(
      {
        local_box: [failed("connection")],
        claude: [answered(JSON.stringify({ answer: "never" }), "hosted-gamma")],
      },
      {
        config: testConfiguration({
          endpoints: M1_ENDPOINTS.filter(
            (entry) => entry.providerKey !== "claude",
          ),
        }),
      },
    );
    const result = await callModelGateway(
      baseInput({ chain: ["local_box", "claude"], dataClass: "internal" }),
      h.deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.skipped).toEqual([
      { providerKey: "claude", reason: "no_endpoint" },
    ]);
    expect(result.attempts.map((attempt) => attempt.providerKey)).toEqual([
      "local_box",
    ]);
    expect(adapterFor(h, "claude").calls).toHaveLength(0);
  });

  it("no adapter registered in this deployment skips with no_adapter (issue #46: Claude lands in T-215)", async () => {
    const h = harness({ local_box: [failed("connection")] });
    const result = await callModelGateway(
      baseInput({ chain: ["local_box", "claude"], dataClass: "internal" }),
      h.deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.skipped).toEqual([
      { providerKey: "claude", reason: "no_adapter" },
    ]);
    expect(result.attempts.map((attempt) => attempt.providerKey)).toEqual([
      "local_box",
    ]);
  });
});

describe("progress events and employee-visible output (plan §9.3, issue #16 N5)", () => {
  it("advances emit chain positions with a closed reason set, never provider names", async () => {
    const h = harness({
      local_box: [failed("rate_limited")],
      workers_ai: [failed("connection")],
      claude: [answered(JSON.stringify({ answer: "ok" }), "hosted-gamma")],
    });
    const result = await callModelGateway(
      baseInput({ chain: ["local_box", "workers_ai", "claude"] }),
      h.deps,
    );
    if (!result.ok) throw new Error(`expected an answer, got ${result.reason}`);
    expect(h.events).toHaveLength(2);
    for (const event of h.events) {
      ProgressEvent.parse(event);
      expect(event.type).toBe("tier_changed");
    }
    const reasons: TierChangeReason[] = [
      "quota_exhausted",
      "provider_unavailable",
    ];
    expect(
      h.events.map((event) =>
        event.type === "tier_changed" ? event.reason : null,
      ),
    ).toEqual(reasons);
    expect(
      h.events.map((event) =>
        event.type === "tier_changed" ? [event.fromTier, event.toTier] : null,
      ),
    ).toEqual([
      [1, 2],
      [2, 3],
    ]);
    const serialized = JSON.stringify(h.events);
    for (const name of [
      "local_box",
      "workers_ai",
      "claude",
      "deepseek",
      "openrouter",
      "hosted-",
    ]) {
      expect(serialized).not.toContain(name);
    }
  });

  for (const kind of ["invalid_output", "context_overflow"] as const) {
    it(`a ${kind} advance emits tier_changed with reason output_rejected`, async () => {
      const h = harness({
        local_box: [failed(kind)],
        workers_ai: [answered(JSON.stringify({ answer: "ok" }), "hosted-beta")],
      });
      const result = await callModelGateway(
        baseInput({ chain: ["local_box", "workers_ai"] }),
        h.deps,
      );
      if (!result.ok)
        throw new Error(`expected an answer, got ${result.reason}`);
      expect(result.attempts[0]?.outcome).toBe(kind);
      expect(h.events).toHaveLength(1);
      const [event] = h.events;
      ProgressEvent.parse(event);
      expect(event).toMatchObject({
        type: "tier_changed",
        fromTier: 1,
        toTier: 2,
        reason: "output_rejected",
      });
    });
  }

  it("a 200 with a body that fails the output schema emits tier_changed with reason output_rejected", async () => {
    const h = harness({
      local_box: [
        answered("<html>ignored the schema</html>", "open-weights-alpha"),
      ],
      workers_ai: [answered(JSON.stringify({ answer: "ok" }), "hosted-beta")],
    });
    const result = await callModelGateway(
      baseInput({ chain: ["local_box", "workers_ai"] }),
      h.deps,
    );
    if (!result.ok) throw new Error(`expected an answer, got ${result.reason}`);
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({
      type: "tier_changed",
      reason: "output_rejected",
    });
  });

  it("no provider name or model id reaches the employee-visible unavailable message", async () => {
    const h = harness({ local_box: [failed("connection")] });
    const result = await callModelGateway(
      baseInput({ dataClass: "restricted", chain: ["local_box"] }),
      h.deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(UNAVAILABLE_MESSAGE).not.toMatch(
      /local_box|workers_ai|claude|deepseek|openrouter|hosted-/i,
    );
    expect(result.reason).toBe("all_attempts_failed");
    // `attempts` and `skipped` are run-audit content (F40); the chat layer renders `reason` only.
    expect(
      JSON.stringify({ rendered: UNAVAILABLE_MESSAGE, reason: result.reason }),
    ).not.toMatch(/local_box|hosted-|open-weights/i);
  });

  it("organisation and run come from TenantContext and the run, not from a free parameter (AGENTS.md §4.1)", async () => {
    const context = syntheticContext();
    const h = harness({
      local_box: [
        answered(JSON.stringify({ answer: "ok" }), "open-weights-alpha"),
      ],
    });
    await callModelGateway(
      baseInput({ context, chain: ["local_box"] }),
      h.deps,
    );
    expect(h.meter.reserveCalls.map((call) => call.organisationId)).toEqual([
      context.organisationId,
    ]);
    expect(h.meter.reserveCalls.map((call) => call.runId)).toEqual([RUN_ID]);
  });
});

describe('finishReason "unknown" is possibly truncated (issue #87 ruling, plan §12.4, F38, F40)', () => {
  const OK = JSON.stringify({ answer: "ok" });
  const CAP = baseInput().maxOutputUnits;

  for (const outputUnits of [CAP, CAP + 1]) {
    it(`"unknown" with ${outputUnits} output units against a cap of ${CAP} is handled as "length": no parse, context_overflow, advance`, async () => {
      const h = harness({
        local_box: [
          answered(OK, "open-weights-alpha", {
            finishReason: "unknown",
            usage: { inputUnits: 40, outputUnits },
          }),
        ],
        workers_ai: [answered(OK, "hosted-beta")],
      });
      const result = await callModelGateway(
        baseInput({ chain: ["local_box", "workers_ai"] }),
        h.deps,
      );
      if (!result.ok) throw new Error(`expected an answer, got ${result.reason}`);
      expect(result.providerKey).toBe("workers_ai");
      // A body that would parse is still not used: at the cap the provider may have cut it off.
      expect(result.attempts[0]).toMatchObject({
        providerKey: "local_box",
        outcome: "context_overflow",
        reconciled: "settled",
        truncationReported: false,
      });
      expect(h.events[0]).toMatchObject({ type: "tier_changed", reason: "output_rejected" });
    });
  }

  it('"unknown" under the cap that parses is used, and the attempt says no finish signal was reported', async () => {
    const h = harness({
      local_box: [
        answered(OK, "open-weights-alpha", {
          finishReason: "unknown",
          usage: { inputUnits: 40, outputUnits: CAP - 1 },
        }),
      ],
    });
    const result = await callModelGateway(baseInput({ chain: ["local_box"] }), h.deps);
    if (!result.ok) throw new Error(`expected an answer, got ${result.reason}`);
    expect(result.parsed).toEqual({ answer: "ok" });
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]).toMatchObject({ outcome: "answered", truncationReported: false });
  });

  it('"unknown" with no usage that parses is used: nothing says it reached the cap', async () => {
    const h = harness({
      local_box: [answered(OK, "open-weights-alpha", { finishReason: "unknown", usage: null })],
    });
    const result = await callModelGateway(baseInput({ chain: ["local_box"] }), h.deps);
    if (!result.ok) throw new Error(`expected an answer, got ${result.reason}`);
    expect(result.attempts[0]).toMatchObject({ outcome: "answered", truncationReported: false });
  });

  it('"unknown" under the cap that fails to parse is possibly_truncated, not invalid_output, and advances', async () => {
    const h = harness({
      local_box: [
        answered('{"answer":"cut off mid-', "open-weights-alpha", {
          finishReason: "unknown",
          usage: { inputUnits: 40, outputUnits: 120 },
        }),
      ],
      workers_ai: [answered(OK, "hosted-beta")],
    });
    const result = await callModelGateway(
      baseInput({ chain: ["local_box", "workers_ai"] }),
      h.deps,
    );
    if (!result.ok) throw new Error(`expected an answer, got ${result.reason}`);
    expect(result.providerKey).toBe("workers_ai");
    expect(result.attempts[0]).toMatchObject({
      providerKey: "local_box",
      outcome: "possibly_truncated",
      reconciled: "settled",
      truncationReported: false,
    });
    expect(h.events).toHaveLength(1);
    ProgressEvent.parse(h.events[0]);
    expect(h.events[0]).toMatchObject({ type: "tier_changed", reason: "output_rejected" });
  });

  it("a possibly_truncated attempt with no usage keeps its reservation as ambiguous (spend unchanged, §12.3)", async () => {
    const h = harness({
      local_box: [
        answered("not json", "open-weights-alpha", { finishReason: "unknown", usage: null }),
      ],
    });
    const result = await callModelGateway(baseInput({ chain: ["local_box"] }), h.deps);
    expect(result.ok).toBe(false);
    expect(result.attempts[0]).toMatchObject({
      outcome: "possibly_truncated",
      reconciled: "ambiguous",
    });
  });

  it("a stop or length finish is a reported signal; a failed attempt with no outcome is not", async () => {
    const h = harness({
      local_box: [failed("server_error", true)],
      workers_ai: [answered('{"answer":"cut', "hosted-beta", { finishReason: "length" })],
      claude: [answered(OK, "hosted-gamma", { finishReason: "stop" })],
    });
    const result = await callModelGateway(
      baseInput({ chain: ["local_box", "workers_ai", "claude"] }),
      h.deps,
    );
    if (!result.ok) throw new Error(`expected an answer, got ${result.reason}`);
    expect(
      result.attempts.map((attempt) => [attempt.outcome, attempt.truncationReported]),
    ).toEqual([
      ["server_error", false],
      ["context_overflow", true],
      ["answered", true],
    ]);
  });

  it("the run audit records possibly_truncated as invalid_output until T-313 carries the new kind", async () => {
    const runAudit = createInMemoryRunAuditStore();
    const h = harness(
      {
        local_box: [answered("not json", "open-weights-alpha", { finishReason: "unknown" })],
        workers_ai: [answered(OK, "hosted-beta")],
      },
      { runAudit },
    );
    const result = await callModelGateway(
      baseInput({ chain: ["local_box", "workers_ai"], runAuditMeta: RUN_AUDIT_META }),
      h.deps,
    );
    expect(result.ok).toBe(true);
    const ledger = await runAudit.listAttempts(syntheticContext().organisationId, RUN_ID);
    expect(ledger.map((attempt) => attempt.outcome)).toEqual(["invalid_output", "answered"]);
  });
});

describe("provider and ledger faults stay inside the gateway (issue #605 ruling (b) 2)", () => {
  const OK = JSON.stringify({ answer: "ok" });
  const FAULT = "synthetic fault text";

  for (const [how, complete] of [
    ["rejects", () => Promise.reject(new Error(FAULT))],
    [
      "throws synchronously",
      () => {
        throw new Error(FAULT);
      },
    ],
  ] as const) {
    it(`an adapter that ${how} is an ambiguous connection attempt, and the chain advances`, async () => {
      const book = createFreeAllowanceBook({
        allowances: { local_box: 10_000 },
      });
      const finishes: Array<number | null> = [];
      const h = harness(
        { local_box: [], workers_ai: [answered(OK, "hosted-beta")] },
        {
          freeAllowances: {
            ...book,
            finish: (providerKey, held, used) => {
              if (providerKey === "local_box") finishes.push(used);
              return book.finish(providerKey, held, used);
            },
          },
        },
      );
      adapterFor(h, "local_box").complete = complete;
      const result = await callModelGateway(
        baseInput({ chain: ["local_box", "workers_ai"] }),
        h.deps,
      );
      if (!result.ok) throw new Error(`expected an answer, got ${result.reason}`);
      expect(result.providerKey).toBe("workers_ai");
      expect(result.attempts[0]).toMatchObject({
        providerKey: "local_box",
        outcome: "connection",
        reconciled: "ambiguous",
        model: null,
      });
      expect(h.book.snapshot("local_box").consecutiveFailures).toBe(1);
      // Closed once, with no reported units: the whole hold counts as used.
      expect(finishes).toEqual([null]);
      expect(JSON.stringify(result)).not.toContain(FAULT);
    });
  }

  it("resolves all_attempts_failed when the only provider throws", async () => {
    const h = harness({ local_box: [] });
    adapterFor(h, "local_box").complete = () => Promise.reject(new Error(FAULT));
    const result = await callModelGateway(
      baseInput({ chain: ["local_box"] }),
      h.deps,
    );
    expect(result).toMatchObject({ ok: false, reason: "all_attempts_failed" });
  });

  const failReconcile = (h: ReturnType<typeof harness>): void => {
    h.meter.reconcile = () => Promise.reject(new Error(FAULT));
  };

  const paths: Array<[string, AdapterCallOutcome]> = [
    ["a good answer", answered(OK, "open-weights-alpha")],
    ["an unusable answer", answered("unusable provider prose", "open-weights-alpha")],
    ["an invalid_request", failed("invalid_request")],
    ["a provider failure", failed("rate_limited", true)],
  ];
  for (const [path, outcome] of paths) {
    it(`a failed reconcile after ${path} stops the walk, with the free hold and health as without the fault`, async () => {
      const run = async (ledgerDown: boolean) => {
        const book = createFreeAllowanceBook({
          allowances: { local_box: 10_000 },
        });
        const finishes: Array<[number, number | null]> = [];
        const runAudit = createInMemoryRunAuditStore();
        const h = harness(
          { local_box: [outcome], claude: [answered(OK, "hosted-gamma")] },
          {
            runAudit,
            freeAllowances: {
              ...book,
              finish: (providerKey, held, used) => {
                finishes.push([held, used]);
                return book.finish(providerKey, held, used);
              },
            },
          },
        );
        // One earlier failure, so that a success is visible as a reset.
        h.book.recordFailure("local_box", T0, "server_error");
        if (ledgerDown) failReconcile(h);
        const result = await callModelGateway(
          baseInput({ chain: ["local_box", "claude"], runAuditMeta: RUN_AUDIT_META }),
          h.deps,
        );
        const { state, consecutiveFailures } = h.book.snapshot("local_box");
        return {
          h,
          runAudit,
          result,
          finishes,
          health: {
            state,
            consecutiveFailures,
            quotaExhausted: h.book.quotaExhausted("local_box", Date.now()),
          },
        };
      };
      const healthy = await run(false);
      const faulted = await run(true);

      expect(faulted.result).toMatchObject({
        ok: false,
        reason: "budget_authority_unavailable",
        attempts: [{ providerKey: "local_box", reconciled: null }],
      });
      expect(faulted.result.attempts).toHaveLength(1);
      expect(adapterFor(faulted.h, "claude").calls).toHaveLength(0);
      expect(faulted.runAudit.commits()).toHaveLength(0);
      expect(
        await faulted.runAudit.listAttempts(syntheticContext().organisationId, RUN_ID),
      ).toHaveLength(0);
      const serialized = JSON.stringify(faulted.result);
      expect(serialized).not.toContain(FAULT);
      expect(serialized).not.toContain("unusable provider prose");
      expect(faulted.result).not.toHaveProperty("text");
      expect(faulted.finishes).toHaveLength(1);
      expect(faulted.finishes).toEqual(healthy.finishes);
      expect(faulted.health).toEqual(healthy.health);
    });
  }
});

describe("the input estimate covers text that is not English prose (issue #637 ruling)", () => {
  const OK = JSON.stringify({ answer: "ok" });
  const CHINESE = "起飞前请检查电池电量与螺旋桨，并记录现场风速。".repeat(50);
  const TABLE = "| 12.50 | 0.0375 | 1,204 | 98.6% |\n".repeat(40);
  const nonSpace = (text: string) => text.replace(/\s/g, "").length;
  const asking = (text: string, chain: ProviderKey[] = ["claude"]) =>
    baseInput({ chain, messages: [{ role: "user", text }] });

  // One unit a character is the ruled rate. No provider's reported usage is recorded in this
  // repository yet, so the comparison with a real figure is still owed (#637).
  it.each([
    ["Chinese", CHINESE],
    ["a numeric table", TABLE],
  ])("reserves at least one unit for each character of %s", async (_name, text) => {
    const h = harness({ claude: [answered(OK, "hosted-gamma")] });
    const result = await callModelGateway(asking(text), h.deps);
    expect(result.attempts[0]?.reservedUnits.maxInputUnits).toBeGreaterThanOrEqual(nonSpace(text));
  });

  it("refuses a call that would pass the daily ceiling before it is sent", async () => {
    // The old estimate reserved 317 + 600 units for this text, which fits.
    const ledger = createInMemoryBudgetLedger({ dailyCeiling: 1_500 });
    const h = harness({ claude: [answered(OK, "hosted-gamma")] });
    const result = await callModelGateway(asking(CHINESE), {
      ...h.deps,
      meter: createBoundMeterPortFromBudgetLedger(ledger),
    });
    expect(result).toMatchObject({ ok: false, reason: "budget_refused" });
    expect(adapterFor(h, "claude").calls).toHaveLength(0);
    expect(ledger.reservedUnits()).toBe(0);
  });

  it("gives back the units the call did not use", async () => {
    const ledger = createInMemoryBudgetLedger({ dailyCeiling: 10_000 });
    const h = harness({
      claude: [answered(OK, "hosted-gamma", { usage: { inputUnits: 700, outputUnits: 12 } })],
    });
    const result = await callModelGateway(asking(CHINESE), {
      ...h.deps,
      meter: createBoundMeterPortFromBudgetLedger(ledger),
    });
    expect(result.ok).toBe(true);
    expect(ledger.reservedUnits()).toBe(0);
    expect(ledger.settledUnits()).toBe(712);
  });

  it("predicts that a free allowance is too small for it", async () => {
    const h = harness(
      { workers_ai: [answered(OK, "hosted-beta")], claude: [answered(OK, "hosted-gamma")] },
      { freeAllowances: createFreeAllowanceBook({ allowances: { workers_ai: 1_500 } }) },
    );
    const result = await callModelGateway(asking(CHINESE, ["workers_ai", "claude"]), h.deps);
    expect(result).toMatchObject({ ok: true, providerKey: "claude" });
    expect(adapterFor(h, "workers_ai").calls).toHaveLength(0);
  });

  describe("a provider that reports more input than was reserved", () => {
    const PROMPT = "synthetic prompt text";
    const REPLY = JSON.stringify({ answer: "synthetic reply text" });
    const RESERVED = 6;

    const linesFor = async (outcome: AdapterCallOutcome, ledgerDown = false): Promise<unknown[][]> => {
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const h = harness({ claude: [outcome] });
        if (ledgerDown) h.meter.reconcile = () => Promise.reject(new Error("synthetic"));
        const result = await callModelGateway(asking(PROMPT), h.deps);
        expect(result.attempts[0]?.reservedUnits.maxInputUnits).toBe(RESERVED);
        return error.mock.calls;
      } finally {
        error.mockRestore();
      }
    };
    const reporting = (inputUnits: number, text = REPLY) =>
      answered(text, "hosted-gamma", { usage: { inputUnits, outputUnits: 12 } });
    const LINE = [
      "gateway input estimate too low",
      { providerKey: "claude", model: "hosted-gamma", reservedInputUnits: RESERVED, reportedInputUnits: RESERVED + 1 },
    ];

    it("is logged once, with the provider, the model and both numbers and nothing else", async () => {
      expect(await linesFor(reporting(RESERVED + 1))).toEqual([LINE]);
    });

    it("is logged when the answer is unusable, and when the ledger cannot be reached", async () => {
      expect(await linesFor(reporting(RESERVED + 1, "not the asked JSON"))).toEqual([LINE]);
      expect(await linesFor(reporting(RESERVED + 1), true)).toEqual([LINE]);
    });

    it.each([
      ["as much as was reserved", reporting(RESERVED)],
      ["no usage", answered(REPLY, "hosted-gamma", { usage: null })],
    ])("nothing is logged for %s", async (_name, outcome) => {
      expect(await linesFor(outcome)).toEqual([]);
    });
  });
});

describe("a budget ledger that is slow or never answers (§12.3, §8.3)", () => {
  const good = () => answered(JSON.stringify({ answer: "Hold the trigger." }), "open-weights-alpha");
  const never = () => new Promise<never>(() => undefined);
  const after = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

  beforeEach(() => void vi.useFakeTimers({ now: T0 }));
  afterEach(() => void vi.useRealTimers());

  /** What the call gave after `ms`, or `"waiting"`. */
  async function resultAfter<T>(call: Promise<T>, ms: number): Promise<T | "waiting"> {
    let result: T | "waiting" = "waiting";
    void call.then((value) => (result = value));
    await vi.advanceTimersByTimeAsync(ms);
    return result;
  }

  it("a reservation that is never answered ends the call, and nothing is sent", async () => {
    const h = harness({ local_box: [good()], workers_ai: [good()] });
    h.meter.reserve = never;
    const result = await resultAfter(callModelGateway(baseInput(), h.deps), LEDGER_TIMEOUT_MS);
    expect(result).toMatchObject({ ok: false, reason: "budget_authority_unavailable", attempts: [] });
    for (const adapter of h.adapters) expect(adapter.calls).toHaveLength(0);
  });

  it("the stage deadline ends the wait when it comes first", async () => {
    const h = harness({ local_box: [good()] });
    h.meter.reserve = never;
    const result = await resultAfter(callModelGateway(baseInput({ stageDeadlineMs: 1_000 }), h.deps), 1_000);
    expect(result).toMatchObject({ ok: false, reason: "budget_authority_unavailable" });
  });

  it("a reservation that arrives after that is given back", async () => {
    const h = harness({ local_box: [good()] });
    h.meter.reserve = () => after(LEDGER_TIMEOUT_MS + 500, { reservationId: "late" });
    const reconcile = vi.spyOn(h.meter, "reconcile");
    await resultAfter(callModelGateway(baseInput(), h.deps), LEDGER_TIMEOUT_MS);
    expect(reconcile).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(reconcile.mock.calls).toEqual([[{ attemptId: `${RUN_ID}:1:compose`, reservationId: "late", outcome: "released" }]]);
    expect(adapterFor(h, "local_box").calls).toHaveLength(0);
  });

  it("a reservation that uses up the stage is given back: the provider is neither called nor blamed", async () => {
    let now = T0;
    const book = new CircuitBook({ openAfterFailures: 1, cooldownMs: 30_000 });
    const freeAllowances = createFreeAllowanceBook({ allowances: { local_box: 5_000 } });
    const h = harness({ local_box: [failed("timeout", true)] }, { book, freeAllowances });
    const reserve = h.meter.reserve;
    h.meter.reserve = async (input) => {
      now += 30_000;
      return reserve(input);
    };
    const result = await callModelGateway(baseInput({ chain: ["local_box"] }), { ...h.deps, clock: () => now });
    expect(result).toMatchObject({ ok: false, reason: "deadline", attempts: [] });
    expect(adapterFor(h, "local_box").calls).toHaveLength(0);
    expect(book.availability("local_box", now)).toBe("available");
    expect(h.meter.events.at(-1)).toBe(`reconcile:released:${RUN_ID}:1:compose`);
    expect(freeAllowances.remaining("local_box")).toBe(5_000);
  });

  it("a reconcile that is never answered ends the call, and the unmetered answer is not returned", async () => {
    const h = harness({ local_box: [good()], workers_ai: [good()] });
    h.meter.reconcile = never;
    const result = await resultAfter(callModelGateway(baseInput(), h.deps), LEDGER_TIMEOUT_MS);
    expect(result).toMatchObject({ ok: false, reason: "budget_authority_unavailable" });
    expect(adapterFor(h, "workers_ai").calls).toHaveLength(0);
  });

  it("a ledger that is only slow changes nothing", async () => {
    const h = harness({ local_box: [good()] });
    h.meter.reserve = () => after(LEDGER_TIMEOUT_MS - 1, { reservationId: "slow" });
    const result = await resultAfter(callModelGateway(baseInput(), h.deps), LEDGER_TIMEOUT_MS);
    expect(result).toMatchObject({ ok: true, text: JSON.stringify({ answer: "Hold the trigger." }) });
  });
});
