import { inspect } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import type { ProgressEvent } from "@/contracts/chat";
import type { ProviderKey } from "@/contracts/keys";
import { createInMemoryRunAuditStore, type RunAuditStore } from "@/platform/audit/run-audit";

import {
  createClaudeAdapter,
  createDeepSeekAdapter,
  createLocalBoxAdapter,
  createOpenRouterAdapter,
  createWorkersAiAdapter,
  type AdapterCallRequest,
  type FetchImpl,
  type ProviderAdapter,
} from "./adapters";
import { callModelGateway, type GatewayDeps, type ModelCallInput } from "./call";
import { CircuitBook } from "./circuit";
import {
  allProvidersOn,
  answered,
  CONVERSATION_ID,
  fakeAdapter,
  FULL_COMPOSE_CHAIN,
  M1_ENDPOINTS,
  recordingMeter,
  registryOf,
  RUN_ID,
  syntheticContext,
  testConfiguration,
} from "./gateway-fixtures";

/**
 * T-115 acceptance box 8, first half: "failure: no secrets in logs". `health.test.ts` proves it for
 * the F37 health pass; this file proves it for a failing call. Every provider credential is one
 * sentinel, each failure hands that sentinel back the way a provider or a runtime can (error body,
 * response header, thrown error and its cause, timeout, broken body stream), and the sentinel must
 * then be in no console line, no thrown error and no value the adapter or the gateway returns or
 * hands to a port (progress events, the meter, the circuit book, the run audit).
 */

// Assembled at runtime so the source never holds a token-shaped literal (secrets CI), as in
// health.test.ts and health-config-db.test.ts.
const SENTINEL = ["SYNTH", "CREDENTIAL", "gateway", "failure", "sentinel"].join("-");

const T0 = 1_730_000_000_000;
const PROVIDERS = ["local_box", "workers_ai", "claude", "deepseek", "openrouter"] as const;

/**
 * A value as a log line or a serialized record would carry it. `inspect` at full depth renders an
 * Error's message, stack and cause and any non-enumerable extras; JSON covers `toJSON` shapes.
 */
function rendered(value: unknown): string {
  const inspected =
    typeof value === "string"
      ? value
      : inspect(value, {
          depth: Infinity,
          maxArrayLength: Infinity,
          maxStringLength: Infinity,
          showHidden: true,
          getters: true,
        });
  let json = "";
  try {
    json = JSON.stringify(value) ?? "";
  } catch {
    json = "";
  }
  return `${inspected}\n${json}`;
}

const CONSOLE_METHODS = ["log", "info", "warn", "error", "debug", "trace"] as const;
let consoleSpies: MockInstance[] = [];

beforeEach(() => {
  consoleSpies = CONSOLE_METHODS.map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
});

afterEach(() => {
  for (const spy of consoleSpies) spy.mockRestore();
});

/** Every console line written since the test began, as it would be printed. */
function consoleOutput(): string {
  return consoleSpies
    .flatMap((spy) => spy.mock.calls)
    .map((call) => call.map(rendered).join(" "))
    .join("\n");
}

interface SentRequest {
  url: string;
  headers: Headers;
}

type FailureMode = (sent: SentRequest) => Response | Promise<Response>;

/** What the provider (or the runtime under it) does with a request that carried the credential. */
const FAILURE_MODES: ReadonlyArray<readonly [string, FailureMode]> = [
  [
    "a 401 that echoes the credential in its body and a header",
    () =>
      Response.json(
        { error: { type: "authentication_error", message: `invalid credential ${SENTINEL}` }, key: SENTINEL },
        { status: 401, headers: { "www-authenticate": `Bearer ${SENTINEL}` } },
      ),
  ],
  [
    "a 429 that echoes the credential",
    () => Response.json({ error: { type: "rate_limit_error", message: `slow down, ${SENTINEL}` } }, { status: 429 }),
  ],
  [
    "a 400 context overflow that echoes the credential",
    () =>
      Response.json(
        { error: { type: "invalid_request_error", message: `context too long for key ${SENTINEL}` } },
        { status: 400 },
      ),
  ],
  [
    "a 500 that echoes every request header as plain text",
    (sent) => new Response(`upstream failed; request headers: ${rendered([...sent.headers])}`, { status: 500 }),
  ],
  [
    "a 502 whose body stream breaks with the credential in the error",
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error(`socket closed while sending Bearer ${SENTINEL}`));
          },
        }),
        { status: 502 },
      ),
  ],
  [
    "a 200 that is not a completion and echoes the credential",
    () => Response.json({ success: false, errors: [{ message: `bad token ${SENTINEL}` }], debug: SENTINEL }),
  ],
  [
    "a 200 whose body is not JSON and echoes the credential",
    () => new Response(`<html>proxy error: Authorization: Bearer ${SENTINEL}</html>`, { status: 200 }),
  ],
  [
    "a fetch that throws with the credential in its message and cause",
    () => {
      throw new Error(`connect ECONNREFUSED (Authorization: Bearer ${SENTINEL})`, {
        cause: new Error(`x-api-key: ${SENTINEL}`),
      });
    },
  ],
  [
    "a timeout whose error carries the credential",
    () => {
      throw new DOMException(`timed out sending Bearer ${SENTINEL}`, "TimeoutError");
    },
  ],
  [
    "an abort whose error carries the credential",
    () => {
      throw new DOMException(`aborted while sending ${SENTINEL}`, "AbortError");
    },
  ],
];

const endpointOf = (providerKey: ProviderKey) => {
  const endpoint = M1_ENDPOINTS.find((candidate) => candidate.providerKey === providerKey);
  if (endpoint === undefined) throw new Error(`no synthetic endpoint for ${providerKey}`);
  return endpoint;
};

/** The five real adapters, each holding the sentinel as its credential, over one failing fetch. */
function realAdapters(mode: FailureMode): { adapters: ProviderAdapter[]; sent: Map<ProviderKey, SentRequest[]> } {
  const sent = new Map<ProviderKey, SentRequest[]>(PROVIDERS.map((providerKey) => [providerKey, []]));
  const fetchFor =
    (providerKey: ProviderKey): FetchImpl =>
    async (url, init) => {
      const request = { url, headers: new Headers(init?.headers) };
      sent.get(providerKey)?.push(request);
      return mode(request);
    };
  const adapters = [
    createLocalBoxAdapter({
      endpoint: endpointOf("local_box"),
      baseUrl: "https://box-tunnel.example.internal",
      secrets: () => ({ tokenId: `${SENTINEL}-id`, tokenSecret: SENTINEL }),
      fetchImpl: fetchFor("local_box"),
    }),
    createWorkersAiAdapter({
      endpoint: endpointOf("workers_ai"),
      accountId: "synthetic-account",
      apiToken: () => SENTINEL,
      fetchImpl: fetchFor("workers_ai"),
    }),
    createClaudeAdapter({
      endpoint: endpointOf("claude"),
      baseUrl: "https://claude.example.internal",
      apiKey: () => SENTINEL,
      fetchImpl: fetchFor("claude"),
    }),
    createDeepSeekAdapter({
      endpoint: endpointOf("deepseek"),
      baseUrl: "https://deepseek.example.internal",
      apiKey: () => SENTINEL,
      fetchImpl: fetchFor("deepseek"),
    }),
    createOpenRouterAdapter({
      endpoint: endpointOf("openrouter"),
      baseUrl: "https://openrouter.example.internal",
      apiKey: () => SENTINEL,
      fetchImpl: fetchFor("openrouter"),
    }),
  ];
  return { adapters, sent };
}

/** The request really carried the credential, so its absence afterwards is not an artefact. */
function expectCredentialOnTheWire(sent: Map<ProviderKey, SentRequest[]>): void {
  for (const providerKey of PROVIDERS) {
    const requests = sent.get(providerKey) ?? [];
    expect(requests, providerKey).toHaveLength(1);
    expect(rendered([...(requests[0]?.headers ?? [])]), providerKey).toContain(SENTINEL);
  }
}

function adapterRequest(providerKey: ProviderKey): AdapterCallRequest {
  return {
    attemptId: `${RUN_ID}:0:compose`,
    model: endpointOf(providerKey).model,
    task: "compose",
    dataClass: "public",
    messages: [{ role: "user", text: "What is the site procedure?" }],
    maxOutputUnits: 600,
    timeoutMs: 5_000,
  };
}

function gatewayInput(overrides: Partial<ModelCallInput<unknown>> = {}): ModelCallInput<unknown> {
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
    nowMs: T0,
    ...overrides,
  };
}

function gatewayDeps(adapters: ProviderAdapter[], overrides: Partial<GatewayDeps> = {}) {
  const meter = recordingMeter();
  const events: ProgressEvent[] = [];
  const book = new CircuitBook({ openAfterFailures: 2, cooldownMs: 30_000 });
  const deps: GatewayDeps = {
    config: testConfiguration({ openAfterFailures: 2, cooldownMs: 30_000 }),
    adapters: registryOf(...adapters),
    health: book,
    meter,
    providerSwitches: allProvidersOn(),
    onProgress: (event) => events.push(event),
    ...overrides,
  };
  return { deps, meter, events, book };
}

describe("T-115 box 8: a failing provider call puts no credential in what the adapter returns or logs", () => {
  describe.each(FAILURE_MODES)("%s", (_label, mode) => {
    it.each(PROVIDERS)("%s: resolves to a closed failure with no credential in it, and logs none", async (providerKey) => {
      const { adapters, sent } = realAdapters(mode);
      const adapter = adapters.find((candidate) => candidate.providerKey === providerKey);
      if (adapter === undefined) throw new Error(`no adapter under test for ${providerKey}`);

      // Awaited bare: a rejection here is a thrown error, and the box allows none.
      const outcome = await adapter.complete(adapterRequest(providerKey));

      const requests = sent.get(providerKey) ?? [];
      expect(requests).toHaveLength(1);
      expect(rendered([...(requests[0]?.headers ?? [])])).toContain(SENTINEL);

      expect(outcome.ok).toBe(false);
      expect(rendered(outcome)).not.toContain(SENTINEL);
      // Rule 1 of adapters.ts: a closed kind and at most the status code travel out.
      expect(Object.keys(outcome).filter((key) => !["ok", "kind", "possiblyBilled", "statusCode"].includes(key))).toEqual([]);
      expect(consoleOutput()).not.toContain(SENTINEL);
    });
  });
});

describe("T-115 box 8: a failing gateway call puts no credential in its result, its ports or the console", () => {
  it.each(FAILURE_MODES)("every provider fails with %s", async (_label, mode) => {
    const { adapters, sent } = realAdapters(mode);
    const { deps, meter, events, book } = gatewayDeps(adapters);

    const result = await callModelGateway(gatewayInput(), deps);

    expectCredentialOnTheWire(sent);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected unavailable");
    expect(result.reason).toBe("all_attempts_failed");
    expect(result.attempts.map((attempt) => attempt.providerKey)).toEqual([...PROVIDERS]);

    expect(rendered(result)).not.toContain(SENTINEL);
    expect(rendered(events)).not.toContain(SENTINEL);
    expect(rendered(meter)).not.toContain(SENTINEL);
    expect(rendered(book)).not.toContain(SENTINEL);
    expect(consoleOutput()).not.toContain(SENTINEL);
  });

  it("an adapter that throws with the credential in its error is an attempt, not a throw or a log line", async () => {
    // The 2026-12-22 ruling (#605): `callModelGateway` does not throw when `adapter.complete` does.
    const calls: ProviderKey[] = [];
    const throwing = PROVIDERS.map(
      (providerKey): ProviderAdapter => ({
        providerKey,
        complete: async () => {
          calls.push(providerKey);
          throw new Error(`request failed: Authorization: Bearer ${SENTINEL}`, {
            cause: { headers: { authorization: `Bearer ${SENTINEL}` } },
          });
        },
      }),
    );
    const { deps, meter, events, book } = gatewayDeps(throwing);

    const result = await callModelGateway(gatewayInput(), deps);

    expect(calls).toEqual([...PROVIDERS]);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected unavailable");
    expect(result.reason).toBe("all_attempts_failed");
    expect(result.attempts).toHaveLength(PROVIDERS.length);
    for (const value of [result, events, meter, book]) expect(rendered(value)).not.toContain(SENTINEL);
    expect(consoleOutput()).not.toContain(SENTINEL);
  });

  // The connection-string shape is assembled at runtime too, so the source holds no DSN literal.
  const leakingError = () =>
    new Error(`${["postgres:", "", ["budget", SENTINEL].join(":")].join("/")}@db.example.internal/budget refused`, {
      cause: new Error(`password ${SENTINEL}`),
    });

  it("a reservation that fails with a credential in its error refuses the call and repeats none of it", async () => {
    const adapter = fakeAdapter("local_box", [answered("unused", "open-weights-alpha")]);
    const { deps, events, book } = gatewayDeps([adapter], {
      meter: {
        reserve: async () => Promise.reject(leakingError()),
        reconcile: async () => undefined,
      },
    });

    const result = await callModelGateway(gatewayInput({ chain: ["local_box"] }), deps);

    expect(adapter.calls).toHaveLength(0);
    expect(result).toMatchObject({ ok: false, reason: "budget_authority_unavailable" });
    for (const value of [result, events, book]) expect(rendered(value)).not.toContain(SENTINEL);
    expect(consoleOutput()).not.toContain(SENTINEL);
  });

  it("a reconciliation that fails with a credential in its error delivers nothing and repeats none of it", async () => {
    const adapter = fakeAdapter("local_box", [answered("the answer", "open-weights-alpha")]);
    const { deps, events, book } = gatewayDeps([adapter], {
      meter: {
        reserve: async (input) => ({ reservationId: `res-${input.attemptId}` }),
        reconcile: async () => Promise.reject(leakingError()),
      },
    });

    const result = await callModelGateway(gatewayInput({ chain: ["local_box"] }), deps);

    expect(adapter.calls).toHaveLength(1);
    expect(result).toMatchObject({ ok: false, reason: "budget_authority_unavailable" });
    for (const value of [result, events, book]) expect(rendered(value)).not.toContain(SENTINEL);
    expect(consoleOutput()).not.toContain(SENTINEL);
  });

  it("a provider switch read that fails with a credential in its error refuses the call and repeats none of it", async () => {
    const adapter = fakeAdapter("local_box", [answered("unused", "open-weights-alpha")]);
    const { deps, meter, events, book } = gatewayDeps([adapter], {
      providerSwitches: { states: async () => Promise.reject(leakingError()) },
    });

    const result = await callModelGateway(gatewayInput({ chain: ["local_box"] }), deps);

    expect(adapter.calls).toHaveLength(0);
    expect(result).toMatchObject({ ok: false, reason: "provider_switch_unreadable" });
    for (const value of [result, events, meter, book]) expect(rendered(value)).not.toContain(SENTINEL);
    expect(consoleOutput()).not.toContain(SENTINEL);
  });

  it("an audit append that fails with a credential in its error delivers nothing and repeats none of it", async () => {
    const adapter = fakeAdapter("local_box", [answered("the answer", "open-weights-alpha")]);
    const runAudit: RunAuditStore = {
      ...createInMemoryRunAuditStore(),
      // The gateway only appends (#616 ruling part 2); chat makes the commit.
      appendAttempt: async () => Promise.reject(leakingError()),
    };
    const { deps, meter, events, book } = gatewayDeps([adapter], { runAudit });

    const result = await callModelGateway(
      gatewayInput({
        chain: ["local_box"],
        runAuditMeta: {
          expertKey: "uav-expert",
          expertVersions: ["uav-expert@1"],
          corpusGenerations: [2],
          policyRevision: 4,
          policyRevisionDelivered: 4,
        },
      }),
      deps,
    );

    expect(adapter.calls).toHaveLength(1);
    expect(result).toMatchObject({ ok: false, reason: "audit_persist_failed" });
    for (const value of [result, events, meter, book]) expect(rendered(value)).not.toContain(SENTINEL);
    expect(consoleOutput()).not.toContain(SENTINEL);
  });
});
