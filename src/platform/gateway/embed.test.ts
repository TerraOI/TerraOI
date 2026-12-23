import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DataClass } from "@/contracts/data-class";
import type { EmbeddingIndex } from "@/contracts/provider-route";
import type { BudgetLedgerExec, ReconcileBudgetArgs, ReserveBudgetArgs } from "@/platform/budgets/meter";
import type { ChunkToEmbed } from "@/platform/retrieval/embeddings";

import { createWorkersAiEmbeddingAdapter, type FetchImpl } from "./adapters";
import {
  createProductionPinnedEmbedder,
  EMBED_FAILURE_SCOPE,
  embedPinned,
  MAX_BATCH_CHARACTERS,
  MAX_BATCH_TEXTS,
  MAX_BATCH_TRIES,
  type EmbeddingAdapter,
  type PinnedEmbedDeps,
} from "./embed";
import { allProvidersOn } from "./gateway-fixtures";
import type { ProviderSwitchReader } from "./provider-switch";

/**
 * Index-time embedding through the gateway (plan §12.4, TOI-ADR-13, ADR-0007; #552 ruling of
 * 2026-12-18). Everything runs against an injected `fetch`; no provider is contacted.
 */

const DIMENSIONS = 4;
const TOKEN = "synthetic-workers-ai-token";
const ROUTE = {
  providerKey: "workers_ai",
  model: "@cf/synthetic/embedder",
  dimensions: DIMENSIONS,
  metric: "cosine",
} as const;

const INDEX: EmbeddingIndex = {
  indexKey: "corpus",
  ...ROUTE,
  generation: 1,
  status: "active",
  clearedFor: ["public", "internal", "client_confidential"],
};

function chunk(n: number, dataClass: DataClass = "internal", text = `synthetic text ${n}`): ChunkToEmbed {
  return { chunkId: `chunk-${n}`, text, dataClass };
}

/** A vector that names the text it came from, so a swapped pairing is visible. */
function vectorFor(text: string): number[] {
  return [text.length, text.charCodeAt(text.length - 1), 0.5, -0.25];
}

/** The leased job every call is charged to. */
const JOB = {
  organisationId: "11111111-1111-4111-8111-111111111111",
  jobId: "33333333-3333-4333-8333-333333333333",
  fence: 7,
};

/** A ledger that records what it was asked, in the order the requests were made. */
function recordingLedger(overrides: Partial<BudgetLedgerExec> = {}, order: string[] = []) {
  const reserved: ReserveBudgetArgs[] = [];
  const closed: ReconcileBudgetArgs[] = [];
  const ledger: BudgetLedgerExec = {
    async reserve(args) {
      reserved.push(args);
      order.push("reserve");
      return `reservation-${reserved.length}`;
    },
    async reconcile(args) {
      closed.push(args);
      order.push(args.outcome);
    },
    ...overrides,
  };
  return { ledger, reserved, closed, order };
}

/** What Node's `fetch` carries as the cause of a failed connection. */
const withCode = (code: string) => Object.assign(new Error(`synthetic ${code}`), { code });

/** What `postgres` throws for a SQLSTATE the ledger raises. */
const sqlError = (code: string) => Object.assign(new Error("synthetic ledger error"), { code });

type Sent = { url: string; headers: Headers; body: { text: string[] } };

function harness(options: {
  reply?: (sent: Sent, attempt: number) => Response | Promise<Response>;
  switches?: ProviderSwitchReader;
  token?: string | undefined;
  route?: EmbeddingAdapter["route"];
  ledger?: BudgetLedgerExec;
} = {}) {
  const sent: Sent[] = [];
  const reply =
    options.reply ??
    ((request: Sent) =>
      Response.json({
        success: true,
        result: { shape: [request.body.text.length, DIMENSIONS], data: request.body.text.map(vectorFor) },
      }));
  const fetchImpl: FetchImpl = async (url, init) => {
    const request = {
      url: String(url),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)) as { text: string[] },
    };
    sent.push(request);
    return reply(request, sent.length);
  };
  const adapter = createWorkersAiEmbeddingAdapter({
    accountId: "synthetic-account",
    apiToken: () => ("token" in options ? options.token : TOKEN),
    route: options.route ?? ROUTE,
    fetchImpl,
  });
  const sleeps: number[] = [];
  const deps: PinnedEmbedDeps = {
    adapters: new Map([[adapter.route.providerKey, adapter]]),
    providerSwitches: options.switches ?? allProvidersOn(),
    ledger: options.ledger ?? recordingLedger().ledger,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  };
  return { deps, sent, sleeps };
}

describe("embedPinned — the pinned route", () => {
  it("asks the pinned model for the chunk texts and pairs each vector with its own chunk", async () => {
    const h = harness();
    const chunks = [chunk(1), chunk(2, "public"), chunk(3, "client_confidential", "a longer synthetic text")];
    const result = await embedPinned({ job: JOB, index: INDEX, chunks }, h.deps);

    expect(result).toEqual({
      outcome: "embedded",
      vectors: new Map(chunks.map((c) => [c.chunkId, vectorFor(c.text)])),
      lexicalOnly: [],
    });
    expect(h.sent).toHaveLength(1);
    // The documented path keeps the model's slashes literal.
    expect(h.sent[0]?.url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/synthetic-account/ai/run/@cf/synthetic/embedder",
    );
    expect(h.sent[0]?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(h.sent[0]?.body).toEqual({ text: chunks.map((c) => c.text) });
  });

  it.each([
    ["model", { model: "@cf/synthetic/other" }],
    ["dimensions", { dimensions: 8 }],
    ["metric", { metric: "ip" as const }],
  ])("sends nothing when the deployed route's %s is not the pinned one", async (_name, change) => {
    const h = harness({ route: { ...ROUTE, ...change } });
    expect(await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, h.deps)).toEqual({
      outcome: "route_unavailable",
      reason: "index_route_mismatch",
      booked: false,
    });
    expect(h.sent).toEqual([]);
  });

  it("never falls back to another provider's adapter", async () => {
    const h = harness();
    const result = await embedPinned({ job: JOB, index: { ...INDEX, providerKey: "local_box" }, chunks: [chunk(1)] }, h.deps);
    expect(result).toEqual({ outcome: "route_unavailable", reason: "no_adapter", booked: false });
    expect(h.sent).toEqual([]);
  });

  it.each(["building", "retired"] as const)("sends nothing for an index that is %s", async (status) => {
    const h = harness();
    expect(await embedPinned({ job: JOB, index: { ...INDEX, status }, chunks: [chunk(1)] }, h.deps)).toEqual({
      outcome: "route_unavailable",
      reason: "index_not_active",
      booked: false,
    });
    expect(h.sent).toEqual([]);
  });
});

describe("embedPinned — clearance comes before the call (ADR-0007)", () => {
  it("never sends a restricted chunk, nor anything else from the same document", async () => {
    const h = harness();
    // Even an index row that wrongly lists `restricted` does not clear it.
    const index: EmbeddingIndex = { ...INDEX, clearedFor: [...INDEX.clearedFor, "restricted"] };
    const result = await embedPinned({ job: JOB, index, chunks: [chunk(1), chunk(2, "restricted", "RESTRICTED-MARK")] }, h.deps);
    expect(result).toEqual({ outcome: "refused", reason: "class_not_ingestible_in_m1" });
    expect(h.sent).toEqual([]);
  });

  it("sends only the chunks the index is cleared for and names the others as lexical only", async () => {
    const h = harness();
    const index: EmbeddingIndex = { ...INDEX, clearedFor: ["public"] };
    const result = await embedPinned(
      { job: JOB, index, chunks: [chunk(1, "public"), chunk(2, "client_confidential", "CLIENT-MARK")] },
      h.deps,
    );
    expect(result).toMatchObject({ outcome: "embedded", lexicalOnly: ["chunk-2"] });
    expect(JSON.stringify(h.sent)).not.toContain("CLIENT-MARK");
  });

  it("answers lexical_only when no chunk is cleared, even if the route is down", async () => {
    const states = vi.fn(async () => {
      throw new Error("not expected");
    });
    const h = harness({ switches: { states } });
    const result = await embedPinned(
      { job: JOB, index: { ...INDEX, providerKey: "local_box", clearedFor: ["public"] }, chunks: [chunk(1), chunk(2)] },
      h.deps,
    );
    expect(result).toEqual({
      outcome: "lexical_only",
      reason: "class_not_cleared_for_index",
      lexicalOnly: ["chunk-1", "chunk-2"],
    });
    expect(states).not.toHaveBeenCalled();
    expect(h.sent).toEqual([]);
  });
});

describe("embedPinned — the provider kill switch (#297 D-14)", () => {
  it("sends nothing while the provider is switched off", async () => {
    const h = harness({ switches: allProvidersOn({ workers_ai: "off" }) });
    expect(await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, h.deps)).toEqual({
      outcome: "route_unavailable",
      reason: "switched_off",
      booked: false,
    });
    expect(h.sent).toEqual([]);
  });

  it.each([
    ["throws", async () => Promise.reject(new Error("postgres://inner-host"))],
    ["leaves the provider out", async () => new Map()],
  ])("sends nothing when the switch reader %s", async (_name, states) => {
    const h = harness({ switches: { states } });
    expect(await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, h.deps)).toEqual({
      outcome: "route_unavailable",
      reason: "provider_switch_unreadable",
      booked: false,
    });
    expect(h.sent).toEqual([]);
  });
});

describe("embedPinned — the switch is read again for each batch", () => {
  const THREE_BATCHES = Array.from({ length: MAX_BATCH_TEXTS * 2 + 1 }, (_, i) => chunk(i));

  it.each<[string, string, ProviderSwitchReader["states"]]>([
    ["off", "switched_off", allProvidersOn({ workers_ai: "off" }).states],
    ["unreadable", "provider_switch_unreadable", async () => Promise.reject(new Error("down"))],
  ])("sends no further batch once it is %s, and returns no vectors", async (_name, reason, later) => {
    // Read before the budget is reserved and again before the first request, then for each batch.
    const on = allProvidersOn().states;
    const states = vi.fn(later).mockImplementationOnce(on).mockImplementationOnce(on);
    const h = harness({ switches: { states } });
    expect(await embedPinned({ job: JOB, index: INDEX, chunks: THREE_BATCHES }, h.deps)).toEqual({
      outcome: "route_unavailable",
      reason,
      booked: true,
    });
    expect(h.sent).toHaveLength(1);
  });
});

describe("embedPinned — batches", () => {
  /** A provider whose context holds `limit` characters over the whole request. */
  const contextOf = (limit: number) => (request: Sent) =>
    request.body.text.join("").length > limit
      ? Response.json({ success: false, errors: [{ message: "input is too long" }] }, { status: 400 })
      : Response.json({ success: true, result: { data: request.body.text.map(vectorFor) } });

  it("splits a batch that is too long together, and keeps every pairing", async () => {
    const chunks = [1, 2, 3, 4, 5].map((n) => chunk(n, "internal", String(n).repeat(10)));
    const h = harness({ reply: contextOf(20) });
    expect(await embedPinned({ job: JOB, index: INDEX, chunks }, h.deps)).toEqual({
      outcome: "embedded",
      vectors: new Map(chunks.map((c) => [c.chunkId, vectorFor(c.text)])),
      lexicalOnly: [],
    });
    expect(h.sent.map((s) => s.body.text.length)).toEqual([5, 3, 2, 1, 2]);
    expect(h.sleeps).toEqual([]);
  });

  it("refuses the document only when one text alone is too long", async () => {
    const chunks = [chunk(1, "internal", "a"), chunk(2, "internal", "b".repeat(30)), chunk(3, "internal", "c")];
    const h = harness({ reply: contextOf(20) });
    expect(await embedPinned({ job: JOB, index: INDEX, chunks }, h.deps)).toEqual({
      outcome: "refused",
      reason: "input_too_long",
    });
    expect(h.sent.map((s) => s.body.text.length)).toEqual([3, 2, 1, 1]);
  });

  it("stops splitting at a single text, whatever the provider keeps answering", async () => {
    const h = harness({ reply: contextOf(-1) });
    const chunks = Array.from({ length: MAX_BATCH_TEXTS }, (_, i) => chunk(i));
    expect(await embedPinned({ job: JOB, index: INDEX, chunks }, h.deps)).toEqual({
      outcome: "refused",
      reason: "input_too_long",
    });
    expect(h.sent.map((s) => s.body.text.length)).toEqual([50, 25, 13, 7, 4, 2, 1]);
  });

  it("splits by count and keeps every pairing", async () => {
    const h = harness();
    const chunks = Array.from({ length: MAX_BATCH_TEXTS + 3 }, (_, i) => chunk(i));
    const result = await embedPinned({ job: JOB, index: INDEX, chunks }, h.deps);
    expect(h.sent.map((s) => s.body.text.length)).toEqual([MAX_BATCH_TEXTS, 3]);
    expect(result).toMatchObject({ vectors: new Map(chunks.map((c) => [c.chunkId, vectorFor(c.text)])) });
  });

  it("splits by size, and a text over the size limit goes alone", async () => {
    const h = harness();
    const half = "x".repeat(MAX_BATCH_CHARACTERS / 2);
    const chunks = [
      chunk(1, "internal", half),
      chunk(2, "internal", half),
      chunk(3, "internal", "y"),
      chunk(4, "internal", "z".repeat(MAX_BATCH_CHARACTERS + 1)),
    ];
    await embedPinned({ job: JOB, index: INDEX, chunks }, h.deps);
    expect(h.sent.map((s) => s.body.text.length)).toEqual([2, 1, 1]);
  });
});

describe("embedPinned — failures", () => {
  it.each([
    [429, "rate_limited"],
    [503, "server_error"],
  ])("retries a %i a bounded number of times, then reports the outage", async (status, reason) => {
    const h = harness({ reply: () => new Response("synthetic-internal-detail", { status }) });
    const result = await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, h.deps);
    expect(result).toEqual({ outcome: "route_unavailable", reason, booked: status === 503 });
    expect(h.sent).toHaveLength(MAX_BATCH_TRIES);
    expect(h.sleeps).toHaveLength(MAX_BATCH_TRIES - 1);
  });

  it("recovers when a retry succeeds", async () => {
    const h = harness({
      reply: (request, attempt) =>
        attempt === 1
          ? new Response("", { status: 503 })
          : Response.json({ success: true, result: { data: request.body.text.map(vectorFor) } }),
    });
    expect(await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, h.deps)).toMatchObject({ outcome: "embedded" });
    expect(h.sent).toHaveLength(2);
  });

  it("retries a reply that breaks off part-way", async () => {
    const h = harness({
      reply: (request, attempt) =>
        attempt === 1
          ? new Response(new ReadableStream({ start: (controller) => controller.error(new Error("reset")) }))
          : Response.json({ success: true, result: { data: request.body.text.map(vectorFor) } }),
    });
    expect(await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, h.deps)).toMatchObject({ outcome: "embedded" });
    expect(h.sent).toHaveLength(2);
  });

  it("retries an empty 200, then calls it this document's failure, not an outage", async () => {
    const h = harness({ reply: () => new Response("") });
    expect(await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, h.deps)).toEqual({
      outcome: "route_unavailable",
      reason: "empty_reply",
      booked: true,
    });
    expect(h.sent).toHaveLength(MAX_BATCH_TRIES);
    expect(EMBED_FAILURE_SCOPE.empty_reply).toBe("document");
  });

  it("returns no vectors at all when a later batch fails", async () => {
    const h = harness({
      reply: (request, attempt) =>
        attempt === 1
          ? Response.json({ success: true, result: { data: request.body.text.map(vectorFor) } })
          : new Response("", { status: 401 }),
    });
    const chunks = Array.from({ length: MAX_BATCH_TEXTS + 1 }, (_, i) => chunk(i));
    expect(await embedPinned({ job: JOB, index: INDEX, chunks }, h.deps)).toEqual({
      outcome: "route_unavailable",
      reason: "provider_denied",
      booked: true,
    });
    expect(h.sent).toHaveLength(2);
  });

  it("calls a text the provider finds too long a refusal, not an outage, and does not retry it", async () => {
    const h = harness({
      reply: () => Response.json({ success: false, errors: [{ message: "input is too long" }] }, { status: 400 }),
    });
    expect(await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, h.deps)).toEqual({
      outcome: "refused",
      reason: "input_too_long",
    });
    expect(h.sent).toHaveLength(1);
  });

  it.each([
    [401, "provider_denied"],
    [403, "provider_denied"],
    [400, "request_rejected"],
    [404, "route_not_found"],
    [413, "request_rejected"],
    [422, "request_rejected"],
  ])("tells a refused key or a missing route from a refused request: %i is %s", async (status, reason) => {
    const h = harness({ reply: () => new Response("", { status }) });
    expect(await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, h.deps)).toEqual({
      outcome: "route_unavailable",
      reason,
      booked: false,
    });
    expect(h.sent).toHaveLength(1);
  });

  it("names only a real outage as the route's failure", () => {
    const of = (scope: string) =>
      Object.entries(EMBED_FAILURE_SCOPE)
        .filter(([, value]) => value === scope)
        .map(([reason]) => reason)
        .sort();
    expect(of("route")).toEqual([
      "budget_unavailable",
      "connection",
      "provider_denied",
      "provider_switch_unreadable",
      "rate_limited",
      "route_not_found",
      "server_error",
      "switched_off",
    ]);
    expect(of("tenant")).toEqual(["budget_refused"]);
    expect(of("index")).toEqual(["index_not_active", "index_route_mismatch", "no_adapter"]);
    expect(of("document")).toEqual(expect.arrayContaining(["invalid_output", "request_rejected", "timeout"]));
  });

  const good = vectorFor("synthetic text 1");
  it.each<[string, unknown]>([
    ["not JSON", "<html>"],
    ["an unsuccessful envelope", { success: false, errors: [], result: { data: [good] } }],
    ["no data", { success: true, result: {} }],
    ["too few vectors", { success: true, result: { data: [] } }],
    ["too many vectors", { success: true, result: { data: [good, good] } }],
    ["another model's dimensions", { success: true, result: { data: [[1, 2, 3]] } }],
    ["a value that is not a number", { success: true, result: { data: [[1, 2, 3, null]] } }],
    ["an all-zero vector, which has no direction", { success: true, result: { data: [[0, 0, 0, 0]] } }],
  ])("refuses a reply with %s", async (_name, body) => {
    const h = harness({ reply: () => new Response(typeof body === "string" ? body : JSON.stringify(body)) });
    const result = await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, h.deps);
    expect(result).toMatchObject({ outcome: "route_unavailable" });
    expect(h.sent).toHaveLength(1);
  });

  it("sends nothing without a token", async () => {
    const h = harness({ token: undefined });
    expect(await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, h.deps)).toEqual({
      outcome: "route_unavailable",
      reason: "provider_denied",
      booked: false,
    });
    expect(h.sent).toEqual([]);
  });

  it("carries no token, text or provider wording in a failure", async () => {
    const h = harness({ reply: () => new Response(`leak ${TOKEN} synthetic text 1`, { status: 500 }) });
    const result = await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, h.deps);
    expect(JSON.stringify(result)).not.toMatch(/leak|synthetic/);
  });
});

describe("the embedding adapter — a reply that breaks off, over a real loopback socket", () => {
  /** One request against a local server; the adapter's own `fetch` options, signal included, are used. */
  async function ask(listener: RequestListener, timeoutMs: number) {
    const server = createServer(listener);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const adapter = createWorkersAiEmbeddingAdapter({
        accountId: "synthetic-account",
        apiToken: () => TOKEN,
        route: ROUTE,
        fetchImpl: (_url, init) => fetch(`http://127.0.0.1:${port}/`, init),
      });
      return await adapter.embed({ texts: ["synthetic"], timeoutMs });
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  it("a body that stalls past our own timeout is a timeout", async () => {
    const outcome = await ask((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"success":');
    }, 300);
    expect(outcome).toEqual({ ok: false, kind: "timeout", possiblyBilled: true });
  });

  it("a socket cut mid-body is a connection failure", async () => {
    const outcome = await ask((_request, response) => {
      response.writeHead(200, { "content-type": "application/json", "content-length": "500" });
      response.write('{"success":', () => response.socket?.destroy());
    }, 10_000);
    expect(outcome).toEqual({ ok: false, kind: "connection", possiblyBilled: true });
  });

  // #703 E3: only a connection that was certainly never made is free.
  it("a connection cut after the request was sent, before any reply, is possibly billed", async () => {
    const outcome = await ask((request) => request.socket.destroy(), 10_000);
    expect(outcome).toEqual({ ok: false, kind: "connection", possiblyBilled: true });
  });

  it("a refused connection is free", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    const adapter = createWorkersAiEmbeddingAdapter({
      accountId: "synthetic-account",
      apiToken: () => TOKEN,
      route: ROUTE,
      fetchImpl: (_url, init) => fetch(`http://127.0.0.1:${port}/`, init),
    });
    expect(await adapter.embed({ texts: ["synthetic"], timeoutMs: 10_000 })).toEqual({
      ok: false,
      kind: "connection",
      possiblyBilled: false,
    });
  });

  it("a 503 whose body is cut is still a server error", async () => {
    const outcome = await ask((_request, response) => {
      response.writeHead(503, { "content-length": "500" });
      response.write("x", () => response.socket?.destroy());
    }, 10_000);
    expect(outcome).toEqual({ ok: false, kind: "server_error", possiblyBilled: true });
  });
});

describe("embedPinned — one deadline for the whole document", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("a switch read that never settles refuses at the deadline", async () => {
    const h = harness({ switches: { states: () => new Promise(() => undefined) } });
    let result: unknown;
    void embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)], deadlineMs: 1_000 }, h.deps).then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toEqual({ outcome: "route_unavailable", reason: "provider_switch_unreadable", booked: false });
    expect(h.sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  const TWO_BATCHES = Array.from({ length: MAX_BATCH_TEXTS + 1 }, (_, i) => chunk(i));

  it("a document too slow for the deadline is a timeout, not an unreadable switch", async () => {
    const h = harness({
      reply: (request) => {
        vi.setSystemTime(Date.now() + 2_000);
        return Response.json({ success: true, result: { data: request.body.text.map(vectorFor) } });
      },
    });
    const result = await embedPinned({ job: JOB, index: INDEX, chunks: TWO_BATCHES, deadlineMs: 1_000 }, h.deps);
    expect(result).toEqual({ outcome: "route_unavailable", reason: "timeout", booked: true });
    expect(h.sent).toHaveLength(1);
  });

  it.each([
    [1_000, "timeout"],
    [60_000, "provider_switch_unreadable"],
  ])("a later switch read that never settles, with a deadline of %i ms, is %s", async (deadlineMs, reason) => {
    const states = vi
      .fn<ProviderSwitchReader["states"]>(() => new Promise(() => undefined))
      .mockImplementationOnce(allProvidersOn().states)
      .mockImplementationOnce(allProvidersOn().states);
    const h = harness({ switches: { states } });
    let result: unknown;
    void embedPinned({ job: JOB, index: INDEX, chunks: TWO_BATCHES, deadlineMs }, h.deps).then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(result).toEqual({ outcome: "route_unavailable", reason, booked: true });
    expect(h.sent).toHaveLength(1);
  });

  it("splitting shares the document's deadline", async () => {
    const h = harness({
      reply: () => {
        vi.setSystemTime(Date.now() + 600);
        return Response.json({ success: false, errors: [{ message: "input is too long" }] }, { status: 400 });
      },
    });
    const result = await embedPinned({ job: JOB, index: INDEX, chunks: TWO_BATCHES, deadlineMs: 1_000 }, h.deps);
    expect(result).toEqual({ outcome: "route_unavailable", reason: "timeout", booked: false });
    expect(h.sent).toHaveLength(2);
  });

  it("starts no batch and no retry after the deadline", async () => {
    const h = harness({
      reply: () => {
        vi.setSystemTime(Date.now() + 2_000);
        return new Response("", { status: 503 });
      },
    });
    const result = await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)], deadlineMs: 1_000 }, h.deps);
    expect(result).toEqual({ outcome: "route_unavailable", reason: "timeout", booked: true });
    expect(h.sent).toHaveLength(1);
  });
});

describe("embedPinned — every request is reserved and closed (plan §12.3; #703)", () => {
  it("reserves before it sends, and settles after the answer", async () => {
    const m = recordingLedger();
    const h = harness({
      ledger: m.ledger,
      reply: (request) => {
        m.order.push("send");
        return Response.json({ success: true, result: { data: request.body.text.map(vectorFor) } });
      },
    });
    expect(await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, h.deps)).toMatchObject({ outcome: "embedded" });
    expect(m.order).toEqual(["reserve", "send", "settled"]);
    expect(m.reserved[0]).toEqual({
      organisationId: JOB.organisationId,
      runId: JOB.jobId,
      attemptId: `ingest:${JOB.jobId}:7:1`,
      userId: null,
      task: "ingest",
      providerKey: "workers_ai",
      maxInputUnits: 6, // 15 letters and spaces at four a unit, one digit at one, plus a tenth
      maxOutputUnits: 0,
    });
    expect(m.closed[0]).toEqual({
      organisationId: JOB.organisationId,
      attemptId: `ingest:${JOB.jobId}:7:1`,
      reservationId: "reservation-1",
      outcome: "settled",
      usedUnits: null,
    });
  });

  it.each([
    ["text outside ASCII", "地".repeat(100), 110],
    ["numbers and symbols", "12.5;".repeat(20), 110],
    ["one letter", "a", 1],
    ["nothing", "", 1],
  ])("reserves enough for %s", async (_name, text, least) => {
    const m = recordingLedger();
    await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1, "internal", text)] }, harness({ ledger: m.ledger }).deps);
    expect(m.reserved[0]?.maxInputUnits).toBeGreaterThanOrEqual(least);
  });

  it("gives every batch, retry and split its own reservation, and closes each one", async () => {
    const m = recordingLedger();
    const h = harness({
      ledger: m.ledger,
      reply: (request, attempt) => {
        if (attempt === 1) return new Response("", { status: 503 });
        if (request.body.text.length > 1) {
          return Response.json({ success: false, errors: [{ message: "input is too long" }] }, { status: 400 });
        }
        return Response.json({ success: true, result: { data: request.body.text.map(vectorFor) } });
      },
    });
    expect(await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1), chunk(2)] }, h.deps)).toMatchObject({ outcome: "embedded" });
    expect(h.sent).toHaveLength(4);
    expect(m.reserved.map((r) => r.attemptId)).toEqual([1, 2, 3, 4].map((n) => `ingest:${JOB.jobId}:7:${n}`));
    expect(m.closed.map((c) => c.outcome)).toEqual(["ambiguous", "released", "settled", "settled"]);
    expect(m.closed.map((c) => c.reservationId)).toEqual([1, 2, 3, 4].map((n) => `reservation-${n}`));
  });

  it.each<[string, () => Response | Promise<Response>, "released" | "ambiguous"]>([
    ["a refused key", () => new Response("", { status: 401 }), "released"],
    ["a rejected request", () => new Response("", { status: 422 }), "released"],
    ["a missing route", () => new Response("", { status: 404 }), "released"],
    ["a rate limit", () => new Response("", { status: 429 }), "released"],
    ["a refused connection", () => Promise.reject(new TypeError("synthetic", { cause: withCode("ECONNREFUSED") })), "released"],
    ["a failed DNS lookup", () => Promise.reject(new TypeError("synthetic", { cause: withCode("ENOTFOUND") })), "released"],
    ["a connection error that does not say whether anything was sent", () => Promise.reject(new TypeError("synthetic")), "ambiguous"],
    ["a reset connection", () => Promise.reject(new TypeError("synthetic", { cause: withCode("ECONNRESET") })), "ambiguous"],
    ["a server error", () => new Response("", { status: 500 }), "ambiguous"],
    ["an empty 200", () => new Response(""), "ambiguous"],
    ["an unusable 200", () => new Response("<html>"), "ambiguous"],
    ["a timeout", () => Promise.reject(new DOMException("synthetic", "TimeoutError")), "ambiguous"],
  ])("%s closes its reservation", async (_name, reply, outcome) => {
    const m = recordingLedger();
    const h = harness({ ledger: m.ledger, reply });
    expect(await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, h.deps)).toMatchObject({ outcome: "route_unavailable" });
    expect(m.closed).toHaveLength(m.reserved.length);
    expect(new Set(m.closed.map((c) => c.outcome))).toEqual(new Set([outcome]));
  });

  it.each([
    ["P0001", "budget_refused"],
    ["55000", "budget_refused"],
    ["23505", "budget_unavailable"],
    ["08006", "budget_unavailable"],
    [undefined, "budget_unavailable"],
  ])("a reservation refused with %s sends nothing and is %s", async (code, reason) => {
    const m = recordingLedger({
      reserve: async () => {
        throw code === undefined ? new Error("synthetic") : sqlError(code);
      },
    });
    const h = harness({ ledger: m.ledger });
    expect(await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, h.deps)).toEqual({ outcome: "route_unavailable", reason, booked: false });
    expect(h.sent).toHaveLength(0);
    expect(m.closed).toHaveLength(0);
  });

  const LONG = Array.from({ length: 2 * MAX_BATCH_TEXTS + 1 }, (_, i) => chunk(i));

  // #703 E2: `booked` tells the worker whether this try may have cost anything, because only such a
  // try has to count towards the cap.
  describe("says whether the try booked any spend", () => {
    const tooMany = () => new Response("", { status: 429 });
    const vectors = (request: Sent) => Response.json({ success: true, result: { data: request.body.text.map(vectorFor) } });

    it.each<[string, () => Response | Promise<Response>, string, boolean]>([
      ["a server error", () => new Response("", { status: 503 }), "server_error", true],
      ["a cut connection", () => Promise.reject(new TypeError("synthetic")), "connection", true],
      ["a timeout", () => Promise.reject(new DOMException("synthetic", "TimeoutError")), "timeout", true],
      ["a refused connection", () => Promise.reject(new TypeError("synthetic", { cause: withCode("ECONNREFUSED") })), "connection", false],
      ["a rate limit", tooMany, "rate_limited", false],
      ["a refused key", () => new Response("", { status: 401 }), "provider_denied", false],
    ])("%s on the first request: %s, booked %s", async (_name, reply, reason, booked) => {
      const h = harness({ reply });
      expect(await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, h.deps)).toEqual({ outcome: "route_unavailable", reason, booked });
    });

    it("a rate limit after an earlier batch was paid for is booked", async () => {
      const m = recordingLedger();
      const h = harness({ ledger: m.ledger, reply: (request, attempt) => (attempt === 1 ? vectors(request) : tooMany()) });
      expect(await embedPinned({ job: JOB, index: INDEX, chunks: LONG }, h.deps)).toEqual({
        outcome: "route_unavailable",
        reason: "rate_limited",
        booked: true,
      });
      expect(m.closed.map((c) => c.outcome).sort()).toEqual(["released", "released", "released", "released", "settled"]);
    });

    it("the provider switched off after an earlier batch was paid for is booked", async () => {
      let reads = 0;
      const h = harness({ switches: { states: async (keys) => new Map(keys.map((key) => [key, (reads += 1) > 2 ? "off" : "on"])) } });
      expect(await embedPinned({ job: JOB, index: INDEX, chunks: LONG }, h.deps)).toEqual({
        outcome: "route_unavailable",
        reason: "switched_off",
        booked: true,
      });
      expect(h.sent).toHaveLength(1);
    });

    it("a release the ledger does not confirm is booked, because the ledger keeps it in full", async () => {
      const m = recordingLedger({
        reconcile: async () => {
          throw new Error("synthetic");
        },
      });
      const h = harness({ ledger: m.ledger, reply: tooMany });
      expect(await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, h.deps)).toEqual({
        outcome: "route_unavailable",
        reason: "rate_limited",
        booked: true,
      });
    });

    it("an unsent batch whose release the ledger does not confirm is booked too", async () => {
      const m = recordingLedger();
      const reconcile = m.ledger.reconcile;
      m.ledger.reconcile = async (args) => {
        if (args.reservationId === "reservation-3") throw new Error("synthetic");
        return reconcile(args);
      };
      const h = harness({ ledger: m.ledger, reply: tooMany });
      expect(await embedPinned({ job: JOB, index: INDEX, chunks: LONG }, h.deps)).toMatchObject({ reason: "rate_limited", booked: true });
    });
  });

  it("reserves the whole document before sending any of it", async () => {
    const m = recordingLedger();
    const h = harness({
      ledger: m.ledger,
      reply: (request) => {
        m.order.push("send");
        return Response.json({ success: true, result: { data: request.body.text.map(vectorFor) } });
      },
    });
    expect(await embedPinned({ job: JOB, index: INDEX, chunks: LONG }, h.deps)).toMatchObject({ outcome: "embedded" });
    expect(m.order).toEqual(["reserve", "reserve", "reserve", "send", "settled", "send", "settled", "send", "settled"]);
  });

  it("a document that does not fit the budget costs nothing", async () => {
    const m = recordingLedger();
    const reserve = m.ledger.reserve;
    m.ledger.reserve = async (args) => {
      if (m.reserved.length === 2) throw sqlError("P0001");
      return reserve(args);
    };
    const h = harness({ ledger: m.ledger });
    expect(await embedPinned({ job: JOB, index: INDEX, chunks: LONG }, h.deps)).toEqual({ outcome: "route_unavailable", reason: "budget_refused", booked: false });
    expect(h.sent).toHaveLength(0);
    expect(m.closed.map((c) => [c.reservationId, c.outcome])).toEqual([["reservation-1", "released"], ["reservation-2", "released"]]);
  });

  it("releases the batches it did not send when one fails", async () => {
    const m = recordingLedger();
    const h = harness({ ledger: m.ledger, reply: () => new Response("", { status: 422 }) });
    expect(await embedPinned({ job: JOB, index: INDEX, chunks: LONG }, h.deps)).toMatchObject({ reason: "request_rejected" });
    expect(h.sent).toHaveLength(1);
    expect(m.closed.map((c) => c.outcome)).toEqual(["released", "released", "released"]);
    expect(new Set(m.closed.map((c) => c.reservationId)).size).toBe(3);
  });

  it("a retry the budget refuses ends with the failure that caused it, so paid work is not repeated without limit", async () => {
    const m = recordingLedger();
    const reserve = m.ledger.reserve;
    m.ledger.reserve = async (args) => {
      if (m.reserved.length === 1) throw sqlError("P0001");
      return reserve(args);
    };
    const h = harness({ ledger: m.ledger, reply: () => new Response("") });
    expect(await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, h.deps)).toEqual({ outcome: "route_unavailable", reason: "empty_reply", booked: true });
    expect(h.sent).toHaveLength(1);
  });

  it("a half the budget refuses after a split is the document's failure, not a wait without limit", async () => {
    const m = recordingLedger();
    const reserve = m.ledger.reserve;
    m.ledger.reserve = async (args) => {
      if (m.reserved.length === 1) throw sqlError("P0001");
      return reserve(args);
    };
    const h = harness({
      ledger: m.ledger,
      reply: () => Response.json({ success: false, errors: [{ message: "input is too long" }] }, { status: 400 }),
    });
    const result = await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1), chunk(2)] }, h.deps);
    expect(result).toEqual({ outcome: "route_unavailable", reason: "context_overflow", booked: false });
    expect(EMBED_FAILURE_SCOPE.context_overflow).toBe("document");
  });

  it("one failed release does not leave the others booked", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const m = recordingLedger();
    const reconcile = m.ledger.reconcile;
    let calls = 0;
    m.ledger.reconcile = async (args) => {
      calls += 1;
      if (calls === 2) throw new Error("synthetic");
      return reconcile(args);
    };
    const h = harness({ ledger: m.ledger, reply: () => new Response("", { status: 422 }) });
    await embedPinned({ job: JOB, index: INDEX, chunks: LONG }, h.deps);
    error.mockRestore();
    expect(m.closed.map((c) => c.reservationId)).toEqual(["reservation-1", "reservation-3"]);
  });

  it("a switch turned off while the document is reserved stops the first request too", async () => {
    let off = false;
    const m = recordingLedger();
    const reserve = m.ledger.reserve;
    m.ledger.reserve = async (args) => {
      off = true;
      return reserve(args);
    };
    const switches: ProviderSwitchReader = {
      states: (keys) => allProvidersOn(off ? { workers_ai: "off" } : {}).states(keys),
    };
    const h = harness({ ledger: m.ledger, switches });
    expect(await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, h.deps)).toMatchObject({ reason: "switched_off" });
    expect(h.sent).toHaveLength(0);
    expect(m.closed.map((c) => c.outcome)).toEqual(["released"]);
  });

  describe("time", () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());
    const after = <T,>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

    it("a document that runs out of time while a retry is reserved is a timeout, not a ledger outage", async () => {
      const m = recordingLedger();
      const reserve = m.ledger.reserve;
      m.ledger.reserve = async (args) => (m.reserved.length === 0 ? reserve(args) : reserve(args).then((id) => after(400, id)));
      const h = harness({ ledger: m.ledger, reply: () => after(850, new Response("", { status: 503 })) });
      const result = embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)], deadlineMs: 1_000 }, h.deps);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await result).toEqual({ outcome: "route_unavailable", reason: "timeout", booked: true });
      expect(h.sent).toHaveLength(1);
      expect(m.closed.map((c) => c.outcome)).toEqual(["ambiguous", "released"]);
    });

    it("a reservation that arrives after we stopped waiting is released", async () => {
      const m = recordingLedger({ reserve: () => after(10_500, "late-reservation") });
      const h = harness({ ledger: m.ledger });
      const result = embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, h.deps);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(await result).toMatchObject({ reason: "budget_unavailable" });
      expect(m.closed).toMatchObject([{ reservationId: "late-reservation", outcome: "released" }]);
    });

    it("a ledger too slow for the document's time sends nothing", async () => {
      const m = recordingLedger();
      const reserve = m.ledger.reserve;
      m.ledger.reserve = (args) => reserve(args).then((id) => after(400, id));
      const h = harness({ ledger: m.ledger });
      const result = embedPinned({ job: JOB, index: INDEX, chunks: LONG, deadlineMs: 1_000 }, h.deps);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await result).toEqual({ outcome: "route_unavailable", reason: "budget_unavailable", booked: false });
      expect(h.sent).toHaveLength(0);
      expect(m.closed.map((c) => c.outcome)).toEqual(["released", "released", "released"]);
    });

    it("a reservation is waited for no longer than the document has left", async () => {
      const h = harness({ ledger: recordingLedger({ reserve: () => new Promise<string>(() => {}) }).ledger });
      let result: unknown;
      void embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)], deadlineMs: 1_000 }, h.deps).then((r) => {
        result = r;
      });
      await vi.advanceTimersByTimeAsync(1_100);
      expect(result).toEqual({ outcome: "route_unavailable", reason: "budget_unavailable", booked: false });
    });

    it("a ledger that hangs while closing cannot hold the document past its lease", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const m = recordingLedger({ reconcile: () => new Promise<void>(() => {}) });
      const h = harness({ ledger: m.ledger, reply: () => new Response("", { status: 422 }) });
      const started = Date.now();
      let took = -1;
      void embedPinned({ job: JOB, index: INDEX, chunks: LONG }, h.deps).then(() => {
        took = Date.now() - started;
      });
      await vi.advanceTimersByTimeAsync(200_000);
      error.mockRestore();
      expect(took).toBeGreaterThan(0);
      expect(took).toBeLessThanOrEqual(80_000);
    });
  });

  it("a ledger that never answers is unavailable, not waited for", async () => {
    vi.useFakeTimers();
    try {
      const m = recordingLedger({ reserve: () => new Promise<string>(() => {}) });
      const h = harness({ ledger: m.ledger });
      const result = embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, h.deps);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await result).toEqual({ outcome: "route_unavailable", reason: "budget_unavailable", booked: false });
      expect(h.sent).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a paid answer when closing fails: the ledger still holds the full reservation", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const m = recordingLedger({ reconcile: async () => Promise.reject(new Error("secret detail")) });
      const h = harness({ ledger: m.ledger });
      expect(await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, h.deps)).toMatchObject({ outcome: "embedded" });
      expect(error).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(error.mock.calls)).not.toContain("secret detail");
    } finally {
      error.mockRestore();
    }
  });

  it("reserves nothing for a document that is never sent", async () => {
    const m = recordingLedger();
    const off = harness({ ledger: m.ledger, switches: allProvidersOn({ workers_ai: "off" }) });
    await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1)] }, off.deps);
    await embedPinned({ job: JOB, index: INDEX, chunks: [chunk(1, "restricted")] }, harness({ ledger: m.ledger }).deps);
    expect(m.reserved).toHaveLength(0);
  });
});

describe("createProductionPinnedEmbedder", () => {
  const ENV = {
    CONFIG_DB: { connectionString: "postgres://synthetic" },
    TOI_WORKERS_AI_ACCOUNT_ID: "synthetic-account",
    TOI_WORKERS_AI_TOKEN: TOKEN,
    BUDGET_DB: { connectionString: "postgres://synthetic" },
  };
  const PINNED: EmbeddingIndex = { ...INDEX, model: "@cf/baai/bge-m3", dimensions: 1024 };

  it.each(["CONFIG_DB", "BUDGET_DB", "TOI_WORKERS_AI_ACCOUNT_ID", "TOI_WORKERS_AI_TOKEN"] as const)(
    "is absent without %s, so index jobs stay queued",
    (name) => {
      expect(createProductionPinnedEmbedder({ ...ENV, [name]: undefined })).toBeNull();
      if (!name.endsWith("_DB")) expect(createProductionPinnedEmbedder({ ...ENV, [name]: "" })).toBeNull();
    },
  );

  it("serves the ADR-0007 pin", async () => {
    const urls: string[] = [];
    const embedder = createProductionPinnedEmbedder(ENV, {
      providerSwitches: allProvidersOn(),
      ledger: recordingLedger().ledger,
      fetchImpl: async (url) => {
        urls.push(url);
        return Response.json({ success: true, result: { data: [Array.from({ length: 1024 }, () => 0.5)] } });
      },
    });
    expect(await embedder?.embed({ job: JOB, index: PINNED, chunks: [chunk(1)] })).toMatchObject({ outcome: "embedded" });
    expect(urls[0]).toMatch(/\/ai\/run\/@cf\/baai\/bge-m3$/);
  });

  it.each([
    ["on", allProvidersOn(), true],
    ["off", allProvidersOn({ workers_ai: "off" }), false],
    ["unreadable", { states: async () => Promise.reject(new Error("down")) }, false],
  ] as const)("routeOpen with the switch %s", async (_name, providerSwitches, open) => {
    expect(await createProductionPinnedEmbedder(ENV, { providerSwitches })?.routeOpen()).toBe(open);
  });
});
