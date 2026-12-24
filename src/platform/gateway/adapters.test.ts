import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { describe, expect, it } from "vitest";

import {
  createDeepSeekAdapter,
  createLocalBoxAdapter,
  createWorkersAiAdapter,
  type AdapterCallRequest,
  type FetchImpl,
} from "./adapters";

/**
 * The two M1 adapters are plain `fetch` calls (AGENTS.md §4.3: no provider SDK anywhere, so the
 * dependency count stays zero). Everything here runs against an injected `fetch`, and a real
 * response body never travels out of the adapter: it is the seam where a provider's own error
 * text — which can carry a key, a model id or an internal URL — is dropped (plan §12.2, §9.3).
 */

const ENDPOINT = { providerKey: "local_box", model: "open-weights-alpha" } as const;
const WORKERS_ENDPOINT = { providerKey: "workers_ai", model: "hosted-beta" } as const;

function capturingFetch(responses: Array<() => Response>): { fetch: FetchImpl; requests: Array<{ url: string; init: RequestInit }> } {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  let index = 0;
  const fetchImpl: FetchImpl = async (url, init) => {
    requests.push({ url: String(url), init: init ?? {} });
    const next = responses[Math.min(index, responses.length - 1)] ?? responses[0];
    index += 1;
    return next ? next() : Response.json({ error: "unreachable" }, { status: 503 });
  };
  return { fetch: fetchImpl, requests };
}

const localBox = (fetchImpl: FetchImpl, secrets = { tokenId: "synthetic-id", tokenSecret: "synthetic-secret" }) =>
  createLocalBoxAdapter({
    endpoint: ENDPOINT,
    baseUrl: "https://box-tunnel.example.internal",
    secrets: () => secrets,
    fetchImpl,
  });

const REQUEST: AdapterCallRequest = {
  attemptId: "attempt-1",
  model: "open-weights-alpha",
  task: "compose",
  dataClass: "internal",
  messages: [{ role: "user", text: "Q?" }],
  maxOutputUnits: 400,
  timeoutMs: 5_000,
};

describe("local_box adapter (plan §12.4 Local box contract)", () => {
  it("posts an OpenAI-compatible chat request to the tunnel with the Access service token", async () => {
    const capture = capturingFetch([
      () =>
        Response.json({
          choices: [{ message: { content: "Hold the trigger." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 30, completion_tokens: 7 },
        }),
    ]);
    const adapter = localBox(capture.fetch);
    const outcome = await adapter.complete({
      attemptId: "attempt-1",
      model: "open-weights-alpha",
      task: "compose",
      dataClass: "internal",
      messages: [{ role: "user", text: "Q?" }],
      maxOutputUnits: 400,
      timeoutMs: 5_000,
    });
    expect(outcome).toEqual({
      ok: true,
      text: "Hold the trigger.",
      model: "open-weights-alpha",
      finishReason: "stop",
      usage: { inputUnits: 30, outputUnits: 7 },
    });
    const [request] = capture.requests;
    expect(request?.url).toBe("https://box-tunnel.example.internal/v1/chat/completions");
    const headers = new Headers(request?.init.headers);
    // The two header names Cloudflare Access reads a service token from; it reads no others.
    expect(headers.get("CF-Access-Client-Id")).toBe("synthetic-id");
    expect(headers.get("CF-Access-Client-Secret")).toBe("synthetic-secret");
    expect(headers.has("cf-access-key-id")).toBe(false);
    expect(headers.has("cf-access-secret")).toBe(false);
    const body = JSON.parse(String(request?.init.body)) as Record<string, unknown>;
    expect(body.model).toBe("open-weights-alpha");
    expect(body.max_tokens).toBe(400);
    expect(body.messages).toEqual([{ role: "user", content: "Q?" }]);
  });

  it("posts the model named on the request, which for a verify call is the evaluated verifier model (plan §12.4 rule (e) on the wire)", async () => {
    const capture = capturingFetch([
      () =>
        Response.json({
          choices: [{ message: { content: "supported" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 30, completion_tokens: 7 },
        }),
    ]);
    const outcome = await localBox(capture.fetch).complete({
      attemptId: "attempt-verify-1",
      model: "open-weights-beta",
      task: "verify",
      dataClass: "internal",
      messages: [{ role: "user", text: "Is this supported by the evidence?" }],
      maxOutputUnits: 400,
      timeoutMs: 5_000,
    });
    // The endpoint's composing model is `open-weights-alpha`; asking it to verify its own answer is
    // exactly what rule (e) forbids, so the request's model is what must reach the wire.
    expect(outcome).toMatchObject({ ok: true, model: "open-weights-beta" });
    const posted = JSON.parse(String(capture.requests[0]?.init.body)) as Record<string, unknown>;
    expect(posted.model).toBe("open-weights-beta");
  });

  it("refuses a call that names no model instead of quietly sending the endpoint default", async () => {
    const capture = capturingFetch([() => Response.json({ ok: true })]);
    const outcome = await localBox(capture.fetch).complete({
      attemptId: "attempt-no-model",
      task: "verify",
      dataClass: "internal",
      messages: [{ role: "user", text: "Q?" }],
      maxOutputUnits: 400,
      timeoutMs: 5_000,
    } as unknown as AdapterCallRequest);
    // A request this gateway built is the gateway's bug, not the provider's: `provider_denied` would
    // read as an outage and feed the circuit breaker. Nothing was sent, so nothing is billable.
    expect(outcome).toMatchObject({ ok: false, kind: "invalid_request", possiblyBilled: false });
    expect(capture.requests).toHaveLength(0);
  });

  it("sends no request at all when the Access secret is missing (fail closed, no secret in code)", async () => {
    const capture = capturingFetch([() => Response.json({ ok: true })]);
    const adapter = createLocalBoxAdapter({
      endpoint: ENDPOINT,
      baseUrl: "https://box-tunnel.example.internal",
      secrets: () => undefined,
      fetchImpl: capture.fetch,
    });
    const outcome = await adapter.complete({
      attemptId: "attempt-1",
      model: "open-weights-alpha",
      task: "compose",
      dataClass: "internal",
      messages: [{ role: "user", text: "Q?" }],
      maxOutputUnits: 400,
      timeoutMs: 5_000,
    });
    expect(outcome).toMatchObject({ ok: false, kind: "provider_denied", possiblyBilled: false });
    expect(capture.requests).toHaveLength(0);
  });

  it("a 5xx is a server_error that may already be billed, and the provider's body never escapes", async () => {
    const capture = capturingFetch([
      () =>
        Response.json(
          { error: { message: "upstream failed for key sk-synthetic-leak-check on open-weights-alpha" } },
          { status: 500 },
        ),
    ]);
    const outcome = await localBox(capture.fetch).complete({
      attemptId: "attempt-1",
      model: "open-weights-alpha",
      task: "compose",
      dataClass: "internal",
      messages: [{ role: "user", text: "Q?" }],
      maxOutputUnits: 400,
      timeoutMs: 5_000,
    });
    expect(outcome).toMatchObject({ ok: false, kind: "server_error", possiblyBilled: true, statusCode: 500 });
    expect(JSON.stringify(outcome)).not.toMatch(/sk-|upstream|open-weights/);
  });

  it.each([
    ["30", 30_000],
    ["0", 0],
    ["not a time", undefined],
    ["-5", undefined],
    [null, undefined],
  ])("a 429 with Retry-After %s reports a window of %s ms (issue #533)", async (header, quotaHoldMs) => {
    const capture = capturingFetch([
      () => new Response(null, { status: 429, headers: header === null ? {} : { "retry-after": header } }),
    ]);
    const workersAi = createWorkersAiAdapter({
      endpoint: WORKERS_ENDPOINT,
      accountId: "synthetic-account",
      apiToken: () => "synthetic-token",
      fetchImpl: capture.fetch,
    });
    const deepSeek = createDeepSeekAdapter({
      endpoint: { providerKey: "deepseek", model: "hosted-delta" },
      apiKey: () => "synthetic-key",
      fetchImpl: capture.fetch,
    });
    for (const adapter of [localBox(capture.fetch), workersAi, deepSeek]) {
      const outcome = await adapter.complete(REQUEST);
      expect(outcome).toEqual({ ok: false, kind: "rate_limited", possiblyBilled: false, statusCode: 429, quotaHoldMs });
    }
  });

  it("reads a Retry-After date, and ignores the header on any other status", async () => {
    const soon = new Date(Date.now() + 120_000).toUTCString();
    const capture = capturingFetch([
      () => new Response(null, { status: 429, headers: { "retry-after": soon } }),
      () => new Response(null, { status: 503, headers: { "retry-after": "30" } }),
    ]);
    const adapter = localBox(capture.fetch);
    const limited = await adapter.complete(REQUEST);
    const holdMs = limited.ok ? undefined : limited.quotaHoldMs;
    expect(holdMs).toBeGreaterThan(60_000);
    expect(holdMs).toBeLessThanOrEqual(120_000);
    expect(await adapter.complete(REQUEST)).not.toHaveProperty("quotaHoldMs");
  });

  it("429 is rate_limited (not billed) and a hung connection becomes an ambiguous timeout", async () => {
    const capture = capturingFetch([() => new Response(null, { status: 429 })]);
    const rateLimited = await localBox(capture.fetch).complete({
      attemptId: "attempt-1",
      model: "open-weights-alpha",
      task: "compose",
      dataClass: "internal",
      messages: [{ role: "user", text: "Q?" }],
      maxOutputUnits: 400,
      timeoutMs: 5_000,
    });
    expect(rateLimited).toMatchObject({ ok: false, kind: "rate_limited", possiblyBilled: false });

    const hanging: FetchImpl = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted", "TimeoutError"));
        });
      });
    const timeout = await localBox(hanging).complete({
      attemptId: "attempt-2",
      model: "open-weights-alpha",
      task: "compose",
      dataClass: "internal",
      messages: [{ role: "user", text: "Q?" }],
      maxOutputUnits: 400,
      timeoutMs: 20,
    });
    expect(timeout).toMatchObject({ ok: false, kind: "timeout", possiblyBilled: true });
  });

  // #703 E3 (owner, 2026-12-22): a connection error is possibly billed unless it is certain that no
  // connection was made. The chat adapters share the rule with embedding (`classifyThrown`).
  const failingWith = (cause: unknown): FetchImpl => async () => {
    throw new TypeError("fetch failed: tunnel unavailable", cause === undefined ? undefined : { cause });
  };
  const withCode = (code: string) => Object.assign(new Error(`synthetic ${code}`), { code });

  it.each<[string, unknown, boolean]>([
    ["a refused connection", withCode("ECONNREFUSED"), false],
    ["a failed DNS lookup", withCode("ENOTFOUND"), false],
    ["a DNS lookup that timed out", withCode("EAI_AGAIN"), false],
    ["every address refused", new AggregateError([withCode("ECONNREFUSED"), withCode("ECONNREFUSED")]), false],
    ["one address refused and one reset", new AggregateError([withCode("ECONNREFUSED"), withCode("ECONNRESET")]), true],
    ["a reset connection", withCode("ECONNRESET"), true],
    ["a closed socket", withCode("UND_ERR_SOCKET"), true],
    ["an error that does not say", undefined, true],
    ["a cause with no code", new Error("synthetic"), true],
  ])("%s is a connection failure, possibly billed: %s", async (_name, cause, possiblyBilled) => {
    const outcome = await localBox(failingWith(cause)).complete(REQUEST);
    expect(outcome).toEqual({ ok: false, kind: "connection", possiblyBilled });
    expect(JSON.stringify(outcome)).not.toMatch(/tunnel|fetch failed|synthetic/);
  });

  describe("over a real loopback socket", () => {
    const viaLoopback = (port: number) => localBox((_url, init) => fetch(`http://127.0.0.1:${port}/`, init));

    it("a connection cut after the request was sent is possibly billed", async () => {
      const server = createServer((request) => request.socket.destroy());
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const { port } = server.address() as AddressInfo;
        expect(await viaLoopback(port).complete(REQUEST)).toEqual({ ok: false, kind: "connection", possiblyBilled: true });
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it("a refused connection is free", async () => {
      const server = createServer();
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      await new Promise((resolve) => server.close(resolve));
      expect(await viaLoopback(port).complete(REQUEST)).toEqual({ ok: false, kind: "connection", possiblyBilled: false });
    });
  });

  it.each([
    ["stop", "stop"],
    ["length", "length"],
    ["tool_calls", "unknown"],
    ["content_filter", "unknown"],
    ["a_value_added_later", "unknown"],
    [null, "unknown"],
    [undefined, "unknown"],
  ])("finish_reason %s is reported as %s (issue #87)", async (reported, finishReason) => {
    const capture = capturingFetch([
      () => Response.json({ choices: [{ message: { content: "Hold the trigger." }, finish_reason: reported }] }),
    ]);
    const outcome = await localBox(capture.fetch).complete({
      attemptId: "attempt-finish",
      model: "open-weights-alpha",
      task: "compose",
      dataClass: "internal",
      messages: [{ role: "user", text: "Q?" }],
      maxOutputUnits: 400,
      timeoutMs: 5_000,
    });
    expect(outcome).toMatchObject({ ok: true, text: "Hold the trigger.", finishReason });
  });

  it("health is the box's own endpoint, and a non-2xx answer means unhealthy", async () => {
    const capture = capturingFetch([() => Response.json({ ok: true }), () => new Response(null, { status: 503 })]);
    const adapter = localBox(capture.fetch);
    expect(await adapter.health?.()).toBe(true);
    expect(await adapter.health?.()).toBe(false);
    expect(capture.requests[0]?.url).toBe("https://box-tunnel.example.internal/health");
  });

  it("the health probe carries the same Access service token headers as a completion", async () => {
    const capture = capturingFetch([() => Response.json({ ok: true })]);
    await localBox(capture.fetch).health?.();
    const headers = new Headers(capture.requests[0]?.init.headers);
    expect(headers.get("CF-Access-Client-Id")).toBe("synthetic-id");
    expect(headers.get("CF-Access-Client-Secret")).toBe("synthetic-secret");
    expect(headers.has("cf-access-key-id")).toBe(false);
    expect(headers.has("cf-access-secret")).toBe(false);
  });

  // Raw JSON, so a value `Response.json` could not carry (1e999 parses to Infinity) is still sent.
  const completionWithUsage = (usage: string) => () =>
    new Response(
      `{"choices":[{"message":{"content":"Hold the trigger."},"finish_reason":"stop"}],"usage":${usage}}`,
      { status: 200, headers: { "content-type": "application/json" } },
    );
  const COMPLETION_REQUEST: AdapterCallRequest = {
    attemptId: "attempt-usage",
    model: "open-weights-alpha",
    task: "compose",
    dataClass: "internal",
    messages: [{ role: "user", text: "Q?" }],
    maxOutputUnits: 400,
    timeoutMs: 5_000,
  };

  it.each([
    ["a negative count", '{"prompt_tokens":-30,"completion_tokens":7}'],
    ["a fractional count", '{"prompt_tokens":12.5,"completion_tokens":7}'],
    ["an infinite count", '{"prompt_tokens":1e999,"completion_tokens":7}'],
    ["a count past the safe integer range", '{"prompt_tokens":9007199254740993,"completion_tokens":7}'],
    ["one good count beside a bad one", '{"prompt_tokens":30,"completion_tokens":-1}'],
    ["a numeric string", '{"prompt_tokens":"30","completion_tokens":7}'],
  ])("usage with %s is reported as no usage, and the answer is kept", async (_label, usage) => {
    const capture = capturingFetch([completionWithUsage(usage)]);
    const outcome = await localBox(capture.fetch).complete(COMPLETION_REQUEST);
    // No `usage` key at all: the gateway then settles the attempt at its reserved maximum (§12.3).
    expect(outcome).toEqual({
      ok: true,
      text: "Hold the trigger.",
      model: "open-weights-alpha",
      finishReason: "stop",
    });
  });

  it.each([
    ["an ordinary pair", '{"prompt_tokens":30,"completion_tokens":7}', { inputUnits: 30, outputUnits: 7 }],
    ["zero output units", '{"prompt_tokens":30,"completion_tokens":0}', { inputUnits: 30, outputUnits: 0 }],
  ])("usage with %s is passed through", async (_label, usage, expected) => {
    const capture = capturingFetch([completionWithUsage(usage)]);
    const outcome = await localBox(capture.fetch).complete(COMPLETION_REQUEST);
    expect(outcome).toMatchObject({ ok: true, usage: expected });
  });
});

describe("workers_ai adapter (Cloudflare Workers AI REST)", () => {
  const adapterFor = (fetchImpl: FetchImpl) =>
    createWorkersAiAdapter({
      endpoint: WORKERS_ENDPOINT,
      accountId: "synthetic-account",
      apiToken: () => "synthetic-token",
      fetchImpl,
    });

  it("runs the pinned model through the account REST endpoint and reports usage in units", async () => {
    const capture = capturingFetch([
      () =>
        Response.json({
          success: true,
          result: { response: "Set the gain to 4.", usage: { prompt_tokens: 22, completion_tokens: 5 } },
        }),
    ]);
    const outcome = await adapterFor(capture.fetch).complete({
      attemptId: "attempt-1",
      model: "hosted-beta",
      task: "condense",
      dataClass: "public",
      messages: [{ role: "user", text: "Summarise." }],
      maxOutputUnits: 200,
      timeoutMs: 5_000,
    });
    // Issue #87: no Workers AI finish field is verified until a recorded staging response for the
    // pinned model is committed as a fixture (#396), so a success envelope reports "unknown".
    expect(outcome).toEqual({
      ok: true,
      text: "Set the gain to 4.",
      model: "hosted-beta",
      finishReason: "unknown",
      usage: { inputUnits: 22, outputUnits: 5 },
    });
    const [request] = capture.requests;
    expect(request?.url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/synthetic-account/ai/run/hosted-beta",
    );
    expect(new Headers(request?.init.headers).get("authorization")).toBe("Bearer synthetic-token");
  });

  it('reads no guessed finish field: an envelope carrying one still reports "unknown" (issue #87)', async () => {
    const capture = capturingFetch([
      () =>
        Response.json({
          success: true,
          result: { response: "Set the", finish_reason: "stop", stop_reason: "end_turn" },
        }),
    ]);
    const outcome = await adapterFor(capture.fetch).complete({
      attemptId: "attempt-1",
      model: "hosted-beta",
      task: "condense",
      dataClass: "public",
      messages: [{ role: "user", text: "Summarise." }],
      maxOutputUnits: 200,
      timeoutMs: 5_000,
    });
    expect(outcome).toMatchObject({ ok: true, text: "Set the", finishReason: "unknown" });
  });

  it("a context-length rejection is context_overflow, and the body is not carried out", async () => {
    const capture = capturingFetch([
      () => Response.json({ success: false, errors: [{ message: "input exceeds the model context window" }] }, { status: 400 }),
    ]);
    const outcome = await adapterFor(capture.fetch).complete({
      attemptId: "attempt-1",
      model: "hosted-beta",
      task: "condense",
      dataClass: "public",
      messages: [{ role: "user", text: "Summarise." }],
      maxOutputUnits: 200,
      timeoutMs: 5_000,
    });
    expect(outcome).toMatchObject({ ok: false, kind: "context_overflow", possiblyBilled: false });
    expect(JSON.stringify(outcome)).not.toMatch(/context window|exceeds/);
  });

  it("an unparseable success envelope is invalid_output, which is already billed work", async () => {
    const capture = capturingFetch([() => Response.json({ success: true, result: { unexpected: 1 } })]);
    const outcome = await adapterFor(capture.fetch).complete({
      attemptId: "attempt-1",
      model: "hosted-beta",
      task: "condense",
      dataClass: "public",
      messages: [{ role: "user", text: "Summarise." }],
      maxOutputUnits: 200,
      timeoutMs: 5_000,
    });
    expect(outcome).toMatchObject({ ok: false, kind: "invalid_output", possiblyBilled: true });
  });

  it("runs the model named on the request through the account endpoint, not the pinned composing model", async () => {
    const capture = capturingFetch([
      () =>
        Response.json({
          success: true,
          result: { response: "supported", usage: { prompt_tokens: 22, completion_tokens: 5 } },
        }),
    ]);
    const outcome = await adapterFor(capture.fetch).complete({
      attemptId: "attempt-verify-2",
      model: "hosted-gamma-verifier",
      task: "verify",
      dataClass: "internal",
      messages: [{ role: "user", text: "Is this supported?" }],
      maxOutputUnits: 200,
      timeoutMs: 5_000,
    });
    expect(outcome).toMatchObject({ ok: true, model: "hosted-gamma-verifier" });
    const [request] = capture.requests;
    expect(request?.url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/synthetic-account/ai/run/hosted-gamma-verifier",
    );
  });

  it("refuses a request with no model rather than running the endpoint's pinned composing model", async () => {
    const capture = capturingFetch([() => Response.json({ success: true, result: { response: "x" } })]);
    const outcome = await adapterFor(capture.fetch).complete({
      attemptId: "attempt-no-model-ai",
      task: "verify",
      dataClass: "internal",
      messages: [{ role: "user", text: "Is this supported?" }],
      maxOutputUnits: 200,
      timeoutMs: 5_000,
    } as unknown as AdapterCallRequest);
    // Workers AI pins the model in the URL, so a defaulted model is invisible in the request body:
    // the only safe behaviour is to make no request at all and call it our own error.
    expect(outcome).toMatchObject({ ok: false, kind: "invalid_request", possiblyBilled: false });
    expect(capture.requests).toHaveLength(0);
  });

  it("reads the account token per call, so a rotated secret is used and a cold start is not permanent (plan §12.4 Workers AI contract)", async () => {
    // Secret bindings on Workers are per-request. A token captured when the adapter is *built* freezes
    // both halves of the deployment story: a rotation is never seen, and a cold start that raced the
    // binding leaves the provider permanently `provider_denied` for the life of the isolate.
    let token: string | undefined = undefined;
    const capture = capturingFetch([
      () => Response.json({ success: true, result: { response: "answered after the binding landed", usage: { prompt_tokens: 9, completion_tokens: 3 } } }),
    ]);
    const adapter = createWorkersAiAdapter({
      endpoint: WORKERS_ENDPOINT,
      accountId: "synthetic-account",
      apiToken: () => token,
      fetchImpl: capture.fetch,
    });

    const cold = await adapter.complete({
      attemptId: "attempt-cold",
      model: "hosted-beta",
      task: "condense",
      dataClass: "public",
      messages: [{ role: "user", text: "Summarise." }],
      maxOutputUnits: 200,
      timeoutMs: 5_000,
    });
    expect(cold).toMatchObject({ ok: false, kind: "provider_denied", possiblyBilled: false });
    expect(capture.requests).toHaveLength(0);

    // The binding lands after the adapter exists — the case a construction-time read cannot recover from.
    token = "synthetic-token-rotated";
    const warm = await adapter.complete({
      attemptId: "attempt-warm",
      model: "hosted-beta",
      task: "condense",
      dataClass: "public",
      messages: [{ role: "user", text: "Summarise again." }],
      maxOutputUnits: 200,
      timeoutMs: 5_000,
    });
    expect(warm).toMatchObject({ ok: true, text: "answered after the binding landed", model: "hosted-beta" });
    const [request] = capture.requests;
    expect((request?.init.headers as Record<string, string>)?.["authorization"]).toBe("Bearer synthetic-token-rotated");
  });

  it("no token means no request (fail closed)", async () => {
    const capture = capturingFetch([() => Response.json({ ok: true })]);
    const adapter = createWorkersAiAdapter({
      endpoint: WORKERS_ENDPOINT,
      accountId: "synthetic-account",
      apiToken: () => undefined,
      fetchImpl: capture.fetch,
    });
    const outcome = await adapter.complete({
      attemptId: "attempt-1",
      model: "hosted-beta",
      task: "condense",
      dataClass: "public",
      messages: [{ role: "user", text: "Summarise." }],
      maxOutputUnits: 200,
      timeoutMs: 5_000,
    });
    expect(outcome).toMatchObject({ ok: false, kind: "provider_denied", possiblyBilled: false });
    expect(capture.requests).toHaveLength(0);
  });
});
