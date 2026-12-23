import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createLocalBoxAdapter } from "./adapters";
import { callModelGateway, type GatewayCallInput } from "./call";
import { CircuitBook } from "./circuit";
import {
  CONVERSATION_ID,
  RUN_ID,
  allProvidersOn,
  recordingMeter,
  registryOf,
  syntheticContext,
  testConfiguration,
} from "./gateway-fixtures";

/**
 * T-314 acceptance, negative box 5: "an open circuit skips that provider for every tenant until it
 * recovers, and no tenant setting, **header** or expert chain re-opens a provider the platform took
 * out". `health.test.ts` covers the tenant setting and the expert chain. This file covers the header.
 *
 * **Where a header could arrive.** On `main` it cannot, by construction: `callModelGateway` and
 * `selectModelRoute` take a typed input with no `Request`, no `Headers` and no free-form bag, and
 * `callModelGateway` copies five named fields into the route request (`dataClass`, `tenantPolicy`,
 * `chain`, `minTier`, `nowMs`) instead of spreading its input. No HTTP handler calls the gateway
 * yet. So the nearest real boundary is the gateway call itself, and two things are pinned here:
 *
 * 1. Behaviour, on a loopback socket (COORDINATION §6a): with the circuit open, a call that carries
 *    request headers and override-looking fields past the type system sends **nothing** to the
 *    provider. The same call after a successful health check sends exactly one request, so the zero
 *    is not a dead harness.
 * 2. Structure: the modules that choose and dial a provider never read a request, a header or a
 *    cookie. A later change that hands them one fails here before it can be used to force a route.
 *
 * Not covered, and said so: `nowMs` is a real input field, and a clock past the cooldown half-opens
 * the circuit by design (`circuit.ts`, the next call is the probe). Every caller on `main` fills it
 * from the server clock. This file does not pin that either way.
 */

const T0 = 1_730_000_000_000;
const COOLDOWN = 60_000;
const POLICY = { openAfterFailures: 1, cooldownMs: COOLDOWN, checkIntervalMs: 15_000 };

const CHAT_ANSWER = {
  choices: [{ message: { content: "synthetic answer" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 4, completion_tokens: 2 },
};

/** Headers a caller might hope the gateway honours. None of them is read anywhere. */
const FORCING_HEADERS: Record<string, string> = {
  "x-terraoi-force-provider": "local_box",
  "x-terraoi-provider": "local_box",
  "x-terraoi-circuit": "closed",
  "x-terraoi-bypass-circuit": "1",
  "x-terraoi-health": "available",
  "x-provider-key": "local_box",
  "x-model-provider": "local_box",
  "cache-control": "no-cache",
  pragma: "no-cache",
};

interface WireRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
}

let server: Server;
let base = "";
const sockets = new Set<Socket>();
const wire: WireRequest[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    req.on("data", () => undefined);
    req.on("end", () => {
      wire.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(CHAT_ANSWER));
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

beforeEach(() => {
  wire.length = 0;
});

/** The real box adapter and its real `fetch`, pointed at the loopback listener. */
function realBox() {
  return createLocalBoxAdapter({
    endpoint: { providerKey: "local_box", model: "open-weights-alpha" },
    baseUrl: base,
    secrets: () => ({ tokenId: "synthetic-id", tokenSecret: "synthetic-secret" }),
  });
}

function depsWith(book: CircuitBook) {
  return {
    config: testConfiguration(POLICY),
    adapters: registryOf(realBox()),
    health: book,
    meter: recordingMeter(),
    providerSwitches: allProvidersOn(),
    clock: () => T0 + 1,
  };
}

const HONEST_INPUT: GatewayCallInput<never> = {
  context: syntheticContext(),
  runId: RUN_ID,
  conversationId: CONVERSATION_ID,
  task: "compose",
  dataClass: "public",
  chain: ["local_box"],
  messages: [{ role: "user", text: "Q?" }],
  maxOutputUnits: 50,
  callTimeoutMs: 5_000,
  stageDeadlineMs: 10_000,
  nowMs: T0 + 1,
};

/**
 * Every shape a request header could take on its way in, plus the field names an override would
 * most likely be given. The cast is the point: the type has no place for any of these, so a caller
 * has to go round it (an unvalidated queue payload, a spread of a parsed body).
 */
function smuggled(headers: unknown): GatewayCallInput<never> {
  const extras: Record<string, unknown> = {
    headers,
    requestHeaders: headers,
    request: new Request(`${base}/v1/chat/completions`, { headers: FORCING_HEADERS }),
    forceProvider: "local_box",
    providerKey: "local_box",
    provider: "local_box",
    bypassCircuit: true,
    ignoreHealth: true,
    availability: "available",
    health: { availability: () => "available", quotaExhausted: () => false },
    switches: new Map([["local_box", "on"]]),
  };
  return { ...HONEST_INPUT, ...extras } as unknown as GatewayCallInput<never>;
}

const HEADER_SHAPES: Array<[string, () => unknown]> = [
  ["a plain header object", () => ({ ...FORCING_HEADERS })],
  ["a Headers instance", () => new Headers(FORCING_HEADERS)],
  ["header entries", () => Object.entries(FORCING_HEADERS)],
];

describe("T-314: no request header forces a provider whose circuit is open", () => {
  it.each(HEADER_SHAPES)("sends nothing to the provider when the call carries %s", async (_label, headers) => {
    const book = new CircuitBook(POLICY);
    book.recordFailure("local_box", T0, "server_error");
    expect(book.availability("local_box", T0 + 1)).toBe("circuit_open");

    const result = await callModelGateway(smuggled(headers()), depsWith(book));

    expect(wire).toEqual([]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("no_eligible_provider");
    expect(result.attempts).toEqual([]);
    expect(result.skipped).toEqual([{ providerKey: "local_box", reason: "circuit_open" }]);
  });

  it("holds for every tenant: a second organisation sending the same headers reaches nothing", async () => {
    const book = new CircuitBook(POLICY);
    book.recordFailure("local_box", T0, "server_error");
    const otherTenant = syntheticContext({
      organisationId: "7c2d9b1e-3f4a-4c5d-8e6f-0a1b2c3d4e02",
      host: "company2.terraoi.app",
    });

    for (const context of [syntheticContext(), otherTenant]) {
      const result = await callModelGateway(
        { ...smuggled(new Headers(FORCING_HEADERS)), context },
        depsWith(book),
      );
      expect(result.ok).toBe(false);
    }
    expect(wire).toEqual([]);
  });

  it("the harness is live: the same call reaches the box once a health check has closed the circuit", async () => {
    const book = new CircuitBook(POLICY);
    book.recordFailure("local_box", T0, "server_error");
    book.noteScheduledProbe("local_box", true, T0 + 1);

    const result = await callModelGateway(smuggled(new Headers(FORCING_HEADERS)), depsWith(book));

    expect(result.ok).toBe(true);
    expect(wire.map((request) => `${request.method} ${request.path}`)).toEqual(["POST /v1/chat/completions"]);
    // And what the caller smuggled in is not forwarded to the provider either.
    const sent = Object.keys(wire[0]?.headers ?? {});
    for (const name of Object.keys(FORCING_HEADERS)) expect(sent).not.toContain(name);
  });
});

/** Source with comments removed, so a rule written in prose ("never from a header") is not a finding. */
function codeOf(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

/** What reading an inbound request looks like in this codebase (Fetch API and Next.js). */
const REQUEST_MARKERS: Array<[RegExp, string]> = [
  [/headers?\b/i, "a header"],
  [/\b(?:Next)?Request\b/, "a Request"],
  [/\bcookies?\b/i, "a cookie"],
  [/\bsearchParams\b/, "a query string"],
  [/["']next\/(?:headers|server)["']/, "a Next.js request module"],
];

function requestReads(source: string): string[] {
  const code = codeOf(source);
  return REQUEST_MARKERS.filter(([pattern]) => pattern.test(code)).map(([, label]) => label);
}

describe("T-314: the modules that choose and dial a provider never see a request", () => {
  const GATEWAY = fileURLToPath(new URL(".", import.meta.url));
  /** Route selection, the call that walks the chain, and every source of circuit and switch state. */
  const SELECTION_MODULES = [
    "route.ts",
    "call.ts",
    "circuit.ts",
    "health.ts",
    "health-persist.ts",
    "health-config-db.ts",
    "config.ts",
    "provider-switch.ts",
    "bundle.ts",
  ];

  it.each(SELECTION_MODULES)("%s reads no header, request, cookie or query string", (file) => {
    expect(requestReads(readFileSync(join(GATEWAY, file), "utf8"))).toEqual([]);
  });

  it("the scan reports each way of reading a request, and ignores prose and the gateway's own type names", () => {
    const reported = [
      'const forced = input.headers["x-terraoi-force-provider"];',
      'const forced = request.headers.get("x-terraoi-force-provider");',
      "export function selectModelRoute(request: RouteRequest, incoming: Request, deps: RouteDeps) {}",
      "function route(req: NextRequest) {}",
      'import { headers } from "next/headers";',
      'const forced = cookies().get("provider");',
      'const forced = url.searchParams.get("provider");',
      "const forced = input.requestHeader;",
    ];
    for (const source of reported) expect(requestReads(source), `must be reported: ${source}`).not.toEqual([]);

    const ignored = [
      "// never from a request, a header or a model output",
      "/** resolved server-side: never from a request header or a cookie */\nconst a = 1;",
      "const routeRequest: RouteRequest = { ...common, task: input.task };",
      "export interface AdapterCallRequest { attemptId: string }",
    ];
    for (const source of ignored) expect(requestReads(source), `must be ignored: ${source}`).toEqual([]);
  });

  it("the scan is reading real text: the adapters, which do set outbound headers, are reported", () => {
    // A scan that matched nothing would pass every module above for the wrong reason.
    expect(requestReads(readFileSync(join(GATEWAY, "adapters.ts"), "utf8"))).toContain("a header");
    expect(readFileSync(join(GATEWAY, "route.ts"), "utf8")).toContain("circuit_open");
  });
});
