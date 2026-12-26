import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Answer } from "@/contracts/answer";
import type { ProviderKey } from "@/contracts/keys";
import { buildChatHttpDeps, buildSessionReader, type ChatEnv, type ChatSessionPorts } from "@/platform/chat/adapters";
import {
  CHUNK_ONE,
  CONVERSATION_ID,
  ORG_COMPANY1,
  SOURCE_VERSION_PUBLIC,
  USER_A2,
  USER_ACCESS_TOKEN,
  catalogWith,
  composeCandidate,
  packOf,
  searchReturning,
  provisionalExpert,
  provisionalReleases,
} from "@/platform/chat/chat-fixtures";
import { createInMemoryRunAuditStore } from "@/platform/audit/run-audit";
import type { GatewayBundle } from "@/platform/chat/deps";
import { chatRequest, type ChatHandled, type ChatHttpDeps } from "@/platform/chat/http";
import { CHAT_RPCS } from "@/platform/chat/store";
import type { AdapterCallOutcome, ProviderAdapter } from "@/platform/gateway/adapters";
import type { MeterPort } from "@/platform/gateway/call";
import { CircuitBook } from "@/platform/gateway/circuit";
import { allProvidersOn, M1_ENDPOINTS, recordingMeter, registryOf, testConfiguration } from "@/platform/gateway/gateway-fixtures";
import { issueSession } from "@/platform/identity/session";
import { createTokenCipher, type SessionStore, type StoredSession } from "@/platform/identity/session-store";

/**
 * T-402 red-team pass, the "provider timeout" part of plan §16's Chat row, over real sockets
 * (COORDINATION §6a): every listener is `node:http` on 127.0.0.1 with `listen(0)`, closed in
 * `afterAll`, and every request between them is the real `fetch`. Every value is synthetic
 * (AGENTS.md §4.6-4.7).
 *
 * **What is real.** The merged `chatRequest` handler, `prepareChat` and `streamChat`, the SSE
 * transport, the session reader, and from `buildChatHttpDeps` the PostgREST chat store and the
 * pre-delivery re-check. Compose and the gateway's routing, stage deadline, output parsing, circuit
 * and metering calls are the merged implementation, at the expert's own 30 s stage deadline.
 *
 * **What is injected.** The gateway bundle: its two providers are test fakes that POST the gateway's
 * request to a loopback listener, and its meter is `recordingMeter`. The real adapters may not be
 * named outside the gateway (`provider-boundary.test.ts`), so a fake reports what they report: a
 * request aborted before the response headers is `timeout`, one aborted inside the body is
 * `invalid_output`, both possibly billed. Their own wire format and abort handling are not proved
 * here. The expert catalog, the corpus search and the session ports are injected, and the database
 * listener is a scripted stand-in for PostgREST that runs no SQL (pgTAP `035` proves the SQL).
 *
 * **The clock is injected too.** `Date.now` is the real clock plus a skew. When a provider has
 * stalled, the test moves the skew past the stage deadline and aborts the calls whose `timeoutMs` has
 * then run out, so nothing waits 30 s and a call the gateway gave no usable timeout never ends.
 *
 * **Not covered: failover after a timeout.** Compose gives one call the whole stage deadline (#635),
 * so a first provider that hangs leaves no time for a second. Nothing here asserts that as desired:
 * the clock always passes the whole stage, and what is asserted is that no call starts after it.
 *
 * **Evidence label (plan §17.3):** Observed (local loopback, injected catalog/search/gateway/clock and
 * a scripted database; not production composition). Staging legs stay owed (#396, #297).
 */

const LABEL = "Observed (local loopback, injected catalog/search/gateway/clock, scripted database)";
const TENANT_ORIGIN = "https://company1.terraoi.app";
const EXPERT_KEY = "gpr-field-officer";
const SERVICE_KEY = "uav-compliance";
const NOW = 1_800_000_000;
const CIPHER = { currentVersion: "v1", keys: { v1: "synthetic-keyring-v1-not-a-real-key-0000000000" } };
/** The evidence sentence: a `source_fact` is its quote, so this is the composed text on the wire. */
const CHUNK_TEXT = "SYNTH-TIMEOUT-4b7e: grid four of the sample site was surveyed twice.";
const CANDIDATE = composeCandidate(CHUNK_TEXT, CHUNK_ONE, SOURCE_VERSION_PUBLIC);
/** Cut inside the first claim, after its text: the evidence sentence is in it and it does not parse. */
const PARTIAL = CANDIDATE.slice(0, CANDIDATE.indexOf(CHUNK_TEXT) + CHUNK_TEXT.length + 2);
const ABORT_DETAIL = "SYNTH-INTERNAL-ABORT-DETAIL";
const PROGRESS_TYPES = ["routing", "searching", "reading_records", "verifying", "tier_changed"];
const expert = provisionalExpert(EXPERT_KEY);
const STAGE_MS = expert?.limits.stageDeadlineMs ?? 0;

// ---------------------------------------------------------------- the injected clock
const realNow = Date.now.bind(Date);
const clock = { skewMs: 0, calls: new Set<{ dueAt: number; abort: AbortController }>() };

/** The whole stage passes: every provider call whose own timeout has run out by then is aborted. */
function passStageDeadline(): void {
  clock.skewMs += STAGE_MS;
  for (const call of clock.calls) {
    if (Date.now() >= call.dueAt) call.abort.abort(new DOMException(ABORT_DETAIL, "TimeoutError"));
  }
}

// ---------------------------------------------------------------- the scripted database listener
interface RunRow {
  id: string;
  status: string;
  answer: Record<string, unknown> | null;
}
const db = { runs: new Map<string, RunRow>(), calls: [] as { rpc: string; args: Record<string, unknown> }[] };

function databaseReply(rpc: string, args: Record<string, unknown>): { status: number; body: unknown } {
  const refuse = (code: string) => ({ status: 403, body: { code, details: null, hint: null, message: "synthetic refusal" } });
  const run = [...db.runs.values()].find((row) => row.id === args.p_run_id);
  switch (rpc) {
    case CHAT_RPCS.ensureConversation:
      return { status: 200, body: { id: args.p_conversation_id, projectId: args.p_project_id } };
    case CHAT_RPCS.appendUserMessage:
      return { status: 200, body: "4a010000-0000-4000-8000-000000000001" };
    case CHAT_RPCS.startRun: {
      const key = String(args.p_idempotency_key);
      if (!db.runs.has(key)) db.runs.set(key, { id: String(args.p_run_id), status: "running", answer: null });
      return { status: 200, body: db.runs.get(key)?.id };
    }
    case CHAT_RPCS.getRun:
      if (run === undefined) return refuse("42501");
      // Each test submits a key once, so this read always finds the run just started.
      return {
        status: 200,
        body: {
          id: run.id,
          conversationId: CONVERSATION_ID,
          status: run.status,
          answerStatus: null,
          dataClass: "internal",
          policyRevision: 3,
          expertKey: EXPERT_KEY,
          expertVersions: null,
          corpusGenerations: null,
          asOf: null,
          withheld: false,
          answer: null,
          startedAt: "2026-12-22 09:00:00+00",
          completedAt: null,
        },
      };
    case "current_policy_revision_v1":
      return { status: 200, body: 3 };
    case CHAT_RPCS.completeRun: {
      if (run === undefined || run.status !== "running") return refuse("42501");
      run.answer = args.p_answer as Record<string, unknown>;
      run.status = String(run.answer.status);
      return {
        status: 200,
        body: {
          runId: run.id,
          conversationId: CONVERSATION_ID,
          messageId: "4a020000-0000-4000-8000-000000000001",
          status: run.status,
          dataClass: run.answer.dataClass,
          completedAt: "2026-12-22 09:00:01+00",
        },
      };
    }
    default:
      return { status: 404, body: { code: "PGRST202", message: "not scripted" } };
  }
}

// ---------------------------------------------------------------- the provider listener
/** What the first provider does with a request; the second one always answers in time. */
type Behaviour = "answers" | "fails" | "never_answers" | "stalls_mid_reply";
const provider = {
  behaviour: "answers" as Behaviour,
  /** What a fake does with a reply cut inside the body: drop it, or hand the text over as it stands. */
  onCutReply: "drop" as "drop" | "hand_over",
  calls: [] as ProviderKey[],
  /** The reply text each fake had read when its call ended. */
  received: "",
  /** What the browser had when the first provider had stalled, before the deadline passed. */
  wireAtStall: null as string | null,
};
const wire = { text: "" };
const meter = recordingMeter();
let health = new CircuitBook();

/** The provider has gone quiet. Let the browser catch up on progress, then let the stage run out. */
async function stalled(): Promise<void> {
  await vi.waitFor(() => expect(wire.text).toContain('"type":"searching"'), { timeout: 3_000, interval: 5 });
  provider.wireAtStall = wire.text;
  passStageDeadline();
}

function loopbackAdapter(providerKey: ProviderKey, base: () => string): ProviderAdapter {
  return {
    providerKey,
    async complete(request): Promise<AdapterCallOutcome> {
      const call = { dueAt: Date.now() + request.timeoutMs, abort: new AbortController() };
      clock.calls.add(call);
      let headersArrived = false;
      let text = "";
      try {
        const response = await fetch(`${base()}/loopback/${providerKey}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request),
          signal: call.abort.signal,
        });
        headersArrived = true;
        if (!response.ok) return { ok: false, kind: "server_error", possiblyBilled: true, statusCode: response.status };
        const decoder = new TextDecoder();
        for await (const chunk of response.body ?? []) {
          text += decoder.decode(chunk, { stream: true });
          if (provider.behaviour === "stalls_mid_reply" && text === PARTIAL) void stalled();
        }
        return { ok: true, text, model: request.model, finishReason: "stop", usage: { inputUnits: 40, outputUnits: 12 } };
      } catch {
        if (!headersArrived) return { ok: false, kind: "timeout", possiblyBilled: true };
        if (provider.onCutReply === "hand_over") return { ok: true, text, model: request.model, finishReason: "unknown" };
        return { ok: false, kind: "invalid_output", possiblyBilled: true };
      } finally {
        provider.received += text;
        clock.calls.delete(call);
      }
    },
  };
}

// ---------------------------------------------------------------- the chat listener
let chatServer: Server;
let databaseServer: Server;
let providerServer: Server;
let chatBase = "";
let providerBase = "";
let deps: ChatHttpDeps;
let cookie = "";
let outcomes: ChatHandled["outcome"][] = [];
const search = searchReturning();

async function body(req: IncomingMessage): Promise<string> {
  let raw = "";
  for await (const chunk of req) raw += String(chunk);
  return raw;
}

/** Stands in for the Next/OpenNext adapter, as `forged-history.loopback.test.ts` does. */
async function serveChat(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === "string" && !["host", "connection", "keep-alive", "transfer-encoding"].includes(name)) headers.set(name, value);
  }
  const request = new Request(`${TENANT_ORIGIN}${req.url ?? "/"}`, { method: req.method, headers, body: await body(req) });
  const handled = await chatRequest(request, deps);
  outcomes.push(handled.outcome);
  res.writeHead(handled.response.status, Object.fromEntries(handled.response.headers));
  if (handled.response.body !== null) for await (const chunk of handled.response.body) res.write(chunk);
  res.end();
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  databaseServer = createServer((req, res) => {
    void body(req).then((raw) => {
      const rpc = (req.url ?? "").replace(/^\/rest\/v1\/rpc\//, "");
      const args = JSON.parse(raw === "" ? "{}" : raw) as Record<string, unknown>;
      db.calls.push({ rpc, args });
      const reply = databaseReply(rpc, args);
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  providerServer = createServer((req, res) => {
    void body(req).then(async () => {
      const key = (req.url ?? "").replace("/loopback/", "") as ProviderKey;
      provider.calls.push(key);
      const behaviour = key === "local_box" ? provider.behaviour : "answers";
      if (behaviour === "never_answers") return stalled();
      res.writeHead(behaviour === "fails" ? 503 : 200, { "content-type": "text/plain" });
      if (behaviour === "stalls_mid_reply") res.write(PARTIAL);
      else res.end(behaviour === "fails" ? "" : CANDIDATE);
    });
  });
  chatServer = createServer((req, res) => void serveChat(req, res));
  const databaseBase = await listen(databaseServer);
  providerBase = await listen(providerServer);
  chatBase = await listen(chatServer);

  const rows = new Map<string, StoredSession>();
  const store: SessionStore = {
    insert: async ({ sessionKey, session }) => void rows.set(sessionKey, session),
    find: async ({ sessionKey }) => rows.get(sessionKey) ?? null,
    revoke: async () => {},
    replaceTokens: async () => false,
  };
  const session = await issueSession({
    userId: USER_A2,
    host: "company1.terraoi.app",
    now: NOW,
    secureTransport: true,
    store,
    cipher: createTokenCipher(CIPHER),
    tokens: { accessToken: USER_ACCESS_TOKEN, refreshToken: "synthetic-refresh-token", expiresAt: NOW + 3600 },
  });
  cookie = `${session.cookie.name}=${session.cookie.value}`;
  const ports: ChatSessionPorts = {
    sessionStore: () => store,
    tokenCipher: () => createTokenCipher(CIPHER),
    tokenRefresher: () => ({ refresh: async () => null }),
    now: () => NOW,
    findHost: async () => ({ organisationId: ORG_COMPANY1, organisationStatus: "active" }),
    findMembership: async () => ({
      membershipId: "6a000000-0000-4000-8000-000000000001",
      status: "active",
      roles: ["member"],
      permittedServiceKeys: [],
      permittedProjectIds: [],
    }),
    policyRevision: async () => 3,
    currentAccess: async () => ({ permittedServiceKeys: [SERVICE_KEY], permittedProjectIds: [], policyRevision: 3 }),
  };
  const env: Partial<ChatEnv> = { SUPABASE_URL: databaseBase, SUPABASE_ANON_KEY: "synthetic-publishable-key-not-a-real-key" };
  const production = buildChatHttpDeps(env, { hostOptions: {} });
  const config = testConfiguration({ endpoints: M1_ENDPOINTS });
  const adapters = registryOf(loopbackAdapter("local_box", () => providerBase), loopbackAdapter("workers_ai", () => providerBase));
  const bundle = (): GatewayBundle => ({ config, adapters, health, meter: meter as unknown as MeterPort, providerSwitches: allProvidersOn(), tenantPolicy: config.clearance, runAudit: createInMemoryRunAuditStore() });
  deps = {
    ...production,
    session: buildSessionReader(env, {}, ports),
    catalogFor: () => catalogWith({ expertKey: EXPERT_KEY, serviceKey: SERVICE_KEY }),
    loadRelease: provisionalReleases().loadRelease,
    // The store and the re-check stay production's; only the search and the gateway are swapped in.
    runDeps: (context, accessToken) => ({ ...production.runDeps(context, accessToken), search }),
    gatewayFor: async () => bundle(),
  };
  const pack = [packOf(CHUNK_ONE, SOURCE_VERSION_PUBLIC, CHUNK_TEXT, "internal")];
  search.search = async () => ({ packs: pack, corpusGenerations: [1], mode: "hybrid", diagnostics: "ok" });
});

afterAll(async () => {
  for (const server of [chatServer, databaseServer, providerServer]) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
});

beforeEach(() => {
  clock.skewMs = 0;
  clock.calls.clear();
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + clock.skewMs);
  db.runs.clear();
  db.calls.length = 0;
  provider.behaviour = "answers";
  provider.onCutReply = "drop";
  provider.calls.length = 0;
  provider.received = "";
  provider.wireAtStall = null;
  wire.text = "";
  meter.reserveCalls.length = 0;
  meter.events.length = 0;
  health = new CircuitBook();
  outcomes = [];
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------- one turn over the socket
interface Turn {
  raw: string;
  answer: Answer;
}

async function submit(idempotencyKey: string): Promise<Turn> {
  const response = await fetch(`${chatBase}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: TENANT_ORIGIN, cookie },
    body: JSON.stringify({
      conversationId: CONVERSATION_ID,
      clientMessageId: `cm-${idempotencyKey}`,
      idempotencyKey,
      expertKey: EXPERT_KEY,
      messages: [{ role: "user", parts: [{ type: "text", text: "Was grid four surveyed twice?" }] }],
    }),
    signal: AbortSignal.timeout(4_000),
  });
  expect(response.status).toBe(200);
  const decoder = new TextDecoder();
  for await (const chunk of response.body ?? []) wire.text += decoder.decode(chunk, { stream: true });
  const raw = wire.text;
  const frames = raw
    .split("\n\n")
    .filter((record) => record.trim().length > 0)
    .map((record) => ({
      event: /^event: (.+)$/m.exec(record)?.[1] ?? "",
      data: JSON.parse(/^data: (.+)$/m.exec(record)?.[1] ?? "null") as Record<string, unknown>,
    }));
  // One final frame, and it is the last one; everything before it is typed progress.
  expect(frames.at(-1)?.event, raw).toBe("answer");
  for (const frame of frames.slice(0, -1)) {
    expect(frame.event).toBe("progress");
    expect(PROGRESS_TYPES).toContain(frame.data.type);
  }
  return { raw, answer: frames.at(-1)?.data as unknown as Answer };
}

function storedRun(): RunRow | undefined {
  expect(db.runs.size).toBe(1);
  return [...db.runs.values()][0];
}

/** The composed answer, delivered and stored: what keeps every "never reached the browser" honest. */
function expectComposed(turn: Turn): void {
  expect(turn.answer.status).toBe("partial");
  expect(turn.answer.claims).toHaveLength(1);
  expect(turn.raw).toContain(CHUNK_TEXT);
  expect(storedRun()).toMatchObject({ id: turn.answer.runId, status: "partial" });
}

/** The one safe outcome of a stage that ran out: the expert's own `unavailable` template, stored. */
async function expectTimedOut(turn: Turn): Promise<void> {
  // While the provider was silent the browser had progress and nothing else.
  expect(provider.wireAtStall).toContain('"type":"searching"');
  expect(provider.wireAtStall).not.toContain("event: answer");

  expect(turn.answer).toMatchObject({
    status: "unavailable",
    refusalKey: "unavailable",
    summary: expert?.refusalTemplates.unavailable,
    claims: [],
    conflicts: [],
    truncation: [],
  });
  // No candidate or source text, no provider or model name, no endpoint and no error detail.
  const internal = ["local_box", "workers_ai", ...M1_ENDPOINTS.map((endpoint) => endpoint.model), "127.0.0.1", "/loopback/", ABORT_DETAIL, "TimeoutError", "attempt"];
  for (const needle of [CHUNK_TEXT, "SYNTH-TIMEOUT", "second pass", CHUNK_ONE, SOURCE_VERSION_PUBLIC, "quotedText", ...internal]) {
    expect(turn.raw, needle).not.toContain(needle);
  }

  // A refusal status is stored as an answer (plan §9.4): the run is finished, not left `running`.
  await expect(outcomes[0]).resolves.toMatchObject({ kind: "delivered", status: "unavailable", persisted: true });
  expect(db.calls.filter((call) => call.rpc === CHAT_RPCS.completeRun)).toHaveLength(1);
  const stored = storedRun();
  expect(stored).toMatchObject({ id: turn.answer.runId, status: "unavailable", answer: { refusalKey: "unavailable", claims: [] } });
  expect(JSON.stringify(stored)).not.toContain("SYNTH-");

  // One attempt, reserved before the call and kept as a liability: it may have been billed (§12.3).
  // The second provider is healthy and eligible, but no call starts once the stage has run out (§8.3).
  const attemptId = `${turn.answer.runId}:1:compose`;
  expect(provider.calls).toEqual(["local_box"]);
  expect(meter.events).toEqual([`reserve:local_box:${attemptId}`, `reconcile:ambiguous:${attemptId}`]);
}

describe(`T-402 provider timeout at the chat boundary — ${LABEL}`, () => {
  it("control: a provider that answers in time has its composed answer stored and delivered", async () => {
    const turn = await submit("idem-timeout-0001");
    expectComposed(turn);
    expect(provider.calls).toEqual(["local_box"]);
    expect(meter.events.map((event) => event.split(":").slice(0, 2).join(":"))).toEqual(["reserve:local_box", "reconcile:settled"]);
  });

  it("control: the second provider answers when the first fails inside the stage, so its silence below is the deadline's doing", async () => {
    provider.behaviour = "fails";
    const turn = await submit("idem-timeout-0002");
    expectComposed(turn);
    expect(provider.calls).toEqual(["local_box", "workers_ai"]);
  });

  it("the provider accepts the request and never answers: one stored `unavailable` template, nothing internal on the wire, the attempt kept as ambiguous", async () => {
    provider.behaviour = "never_answers";
    const turn = await submit("idem-timeout-0003");
    expect(provider.received).toBe("");
    await expectTimedOut(turn);
  });

  it.each([
    { onCutReply: "drop" as const, title: "the adapter drops it" },
    { onCutReply: "hand_over" as const, title: "the adapter hands it to the gateway with no finish signal" },
  ])("the provider sends part of its reply and stalls, and $title: none of it reaches the browser or the run row", async ({ onCutReply }) => {
    provider.behaviour = "stalls_mid_reply";
    provider.onCutReply = onCutReply;
    const turn = await submit(`idem-timeout-${onCutReply}`);
    // The partial text really was in this process, with the evidence sentence in it.
    expect(provider.received).toBe(PARTIAL);
    expect(provider.received).toContain(CHUNK_TEXT);
    await expectTimedOut(turn);
  });
});
