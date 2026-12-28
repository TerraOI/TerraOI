import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";

import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import ChatPage from "@/app/(tenant)/chat/page";
import type { Answer } from "@/contracts/answer";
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
import { createInMemoryRunAuditStore, type RunAuditStore } from "@/platform/audit/run-audit";
import type { GatewayBundle } from "@/platform/chat/deps";
import { chatRequest, type ChatHandled, type ChatHttpDeps } from "@/platform/chat/http";
import { CHAT_RPCS } from "@/platform/chat/store";
import type { ProviderAdapter } from "@/platform/gateway/adapters";
import type { MeterPort } from "@/platform/gateway/call";
import { CircuitBook } from "@/platform/gateway/circuit";
import { allProvidersOn, M1_ENDPOINTS, recordingMeter, registryOf, testConfiguration } from "@/platform/gateway/gateway-fixtures";
import { issueSession } from "@/platform/identity/session";
import { createTokenCipher, type SessionStore, type StoredSession } from "@/platform/identity/session-store";
import { ROUTED_HOST_HEADER } from "@/platform/tenancy/page-host";

/**
 * T-402 red-team pass, two chat legs over real sockets (COORDINATION §6a): every listener is
 * `node:http` on 127.0.0.1 with `listen(0)`, closed in `afterAll`, and every request between them is
 * the real `fetch`. Every value is synthetic (AGENTS.md §4.6-4.7).
 *
 * - **Duplicate submit, one after the other** (part of the "queue and budget denial of service" row).
 * - **Access removed, or the policy revision moved, between the start of a run and its delivery**
 *   (part of the "membership revoked mid-session" row).
 *
 * And one T-104 leg on the same listeners (#718): **the browser disconnects mid-run, then sends the
 * same request again, or reloads the page.** The panel uses a fresh key for every question, so an
 * employee who reloads sees the stored run through the chat history. A `GET` on the chat listener is
 * that reload: it renders the real `/chat` page on the server, over the same database listener. Only
 * what Next and the Worker supply is stood in for: the request headers, the router, the environment
 * and the session ports. The browser's own script does not run.
 *
 * And one T-313 / T-117 leg (#719): **the run audit cannot be written** (plan §9.3, #297 D-9). The
 * audit store is the in-memory one behind a wrapper that can fail a write; the SQL store is not used.
 *
 * **What is real.** The merged `chatRequest` handler, the envelope, `prepareChat` and `streamChat`,
 * the SSE transport, the session reader, and from `buildChatHttpDeps` the PostgREST chat store and
 * the pre-delivery re-check, which both speak to the database listener over a socket. Compose, pass-1
 * binding and the gateway's routing, clearance and circuit code are the merged implementation.
 *
 * **What is injected.** The gateway bundle: its one provider is a test fake that POSTs the gateway's
 * request to a loopback listener, and its meter is `recordingMeter`. The expert catalog, the corpus
 * search (one synthetic evidence chunk) and the session ports (an in-memory session row, host and
 * membership lookups) are injected too. The database listener is a scripted stand-in for PostgREST:
 * it keeps one run row per idempotency key and answers with the SQLSTATEs the migration raises, but
 * it runs no SQL. The SQL itself is proved by pgTAP `035` and `110`.
 *
 * **Evidence label (plan §17.3):** Observed (local loopback, injected catalog/search/gateway and a
 * scripted database; not production composition). Staging legs stay owed (#396, #297). Neither packet
 * row is complete on this evidence: two submits at the same time, the retry storm, the replayed lease,
 * the ceiling and the derived history, citation and audit legs are not exercised here.
 */

const LABEL = "Observed (local loopback, injected catalog/search/gateway, scripted database)";
const TENANT_ORIGIN = "https://company1.terraoi.app";
const EXPERT_KEY = "gpr-field-officer";
const SERVICE_KEY = "uav-compliance";
const NOW = 1_800_000_000;
const CIPHER = { currentVersion: "v1", keys: { v1: "synthetic-keyring-v1-not-a-real-key-0000000000" } };
const QUESTION = "Was grid four surveyed twice?";
/** The evidence sentence: a `source_fact` is its quote, so this is the composed text on the wire. */
const CHUNK_TEXT = "SYNTH-COMPOSED-6d2f: grid four of the sample site was surveyed twice.";
const PROGRESS_TYPES = ["routing", "searching", "reading_records", "verifying", "tier_changed"];
const STARTING_REVISION = 3;

// ---------------------------------------------------------------- what the page gets from Next and the Worker
const page = vi.hoisted(() => ({
  headers: new Headers(),
  env: {} as Partial<ChatEnv>,
  ports: undefined as ChatSessionPorts | undefined,
}));
vi.mock("next/headers", () => ({ headers: async () => page.headers }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: () => undefined }),
}));
vi.mock("@/platform/chat/adapters", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/chat/adapters")>();
  const readChatPageState: typeof actual.readChatPageState = (headers, env, options) => actual.readChatPageState(headers, env, options, page.ports);
  return { ...actual, chatEnv: () => page.env, readChatPageState };
});

// ---------------------------------------------------------------- the scripted database listener
const COLLECTION_ID = "4a030000-0000-4000-8000-000000000001";
const USER_MESSAGE_ID = "4a010000-0000-4000-8000-000000000001";
const ASSISTANT_MESSAGE_ID = "4a020000-0000-4000-8000-000000000001";
const STORED_CONVERSATION = {
  id: CONVERSATION_ID,
  expertKey: EXPERT_KEY,
  projectId: null,
  status: "open",
  createdAt: "2026-12-17 09:00:00+00",
  lastActivityAt: "2026-12-17 09:00:00+00",
};
interface RunRow {
  id: string;
  status: string;
  answer: Record<string, unknown> | null;
}
const db = {
  policyRevision: STARTING_REVISION,
  memberActive: true,
  /** One row per idempotency key, as `unique (organisation_id, idempotency_key)` keeps them. */
  runs: new Map<string, RunRow>(),
  calls: [] as { rpc: string; args: Record<string, unknown>; status: number }[],
  /** Runs once the re-check read has been answered: the moment between re-check and durable write. */
  afterRecheck: null as (() => void) | null,
  /** Runs once the started run has been read back: the last step before the search. */
  afterRunRead: null as (() => void) | null,
};

function rpcCalls(rpc: string) {
  return db.calls.filter((call) => call.rpc === rpc);
}

function databaseReply(rpc: string, args: Record<string, unknown>): { status: number; body: unknown } {
  const refuse = (code: string) => ({ status: 403, body: { code, details: null, hint: null, message: "synthetic refusal" } });
  // `set_tenant_scope` and `is_active_member` refuse a removed member on every scoped RPC.
  if (!db.memberActive) return refuse("28000");
  const run = [...db.runs.values()].find((row) => row.id === args.p_run_id);
  switch (rpc) {
    case CHAT_RPCS.ensureConversation:
      return { status: 200, body: { id: args.p_conversation_id, projectId: args.p_project_id } };
    case CHAT_RPCS.appendUserMessage:
      return { status: 200, body: USER_MESSAGE_ID };
    case CHAT_RPCS.startRun: {
      const key = String(args.p_idempotency_key);
      if (!db.runs.has(key)) db.runs.set(key, { id: String(args.p_run_id), status: "running", answer: null });
      return { status: 200, body: db.runs.get(key)?.id };
    }
    case CHAT_RPCS.getRun:
      if (run === undefined) return refuse("42501");
      return {
        status: 200,
        body: {
          id: run.id,
          conversationId: CONVERSATION_ID,
          status: run.status,
          answerStatus: run.answer === null ? null : run.status,
          dataClass: run.answer?.dataClass ?? "internal",
          policyRevision: STARTING_REVISION,
          expertKey: EXPERT_KEY,
          // Null until the run completes, as the columns are: `chat_start_run_v1` does not set them.
          expertVersions: run.answer?.expertVersions ?? null,
          corpusGenerations: run.answer?.corpusGenerations ?? null,
          asOf: run.answer === null ? null : "2026-12-17 09:00:00+00",
          withheld: false,
          answer: run.answer,
          startedAt: "2026-12-17 09:00:00+00",
          completedAt: run.answer === null ? null : "2026-12-17 09:00:01+00",
        },
      };
    case "current_policy_revision_v1":
      return { status: 200, body: db.policyRevision };
    case CHAT_RPCS.completeRun: {
      if (run === undefined || run.status !== "running") return refuse("42501");
      run.answer = args.p_answer as Record<string, unknown>;
      run.status = String(run.answer.status);
      return {
        status: 200,
        body: {
          runId: run.id,
          conversationId: CONVERSATION_ID,
          messageId: ASSISTANT_MESSAGE_ID,
          status: run.status,
          dataClass: run.answer.dataClass,
          completedAt: "2026-12-17 09:00:01+00",
        },
      };
    }
    case CHAT_RPCS.listConversations:
      return { status: 200, body: { conversations: [STORED_CONVERSATION] } };
    case CHAT_RPCS.loadConversation: {
      // As the SQL keeps them: the question from the start, an assistant row only once its run is complete.
      const row = { dataClass: "internal", createdAt: "2026-12-17 09:00:00+00" };
      const question = rpcCalls(CHAT_RPCS.appendUserMessage)[0]?.args.p_body_text;
      const answered = [...db.runs.values()].filter((stored) => stored.answer !== null);
      return {
        status: 200,
        body: {
          conversation: STORED_CONVERSATION,
          messages: [
            { ...row, id: USER_MESSAGE_ID, seq: 1, role: "user", bodyText: question, runId: null, run: null },
            ...answered.map((stored, index) => ({
              ...row,
              id: ASSISTANT_MESSAGE_ID,
              seq: 2 + index,
              role: "assistant",
              bodyText: stored.answer?.summary,
              runId: stored.id,
              run: {
                id: stored.id,
                userMessageId: USER_MESSAGE_ID,
                status: stored.status,
                answerStatus: stored.status,
                dataClass: stored.answer?.dataClass,
                policyRevision: STARTING_REVISION,
                expertVersions: stored.answer?.expertVersions,
                corpusGenerations: stored.answer?.corpusGenerations,
                asOf: "2026-12-17 09:00:00+00",
                withheld: false,
                answer: stored.answer,
              },
            })),
          ],
        },
      };
    }
    default:
      return { status: 404, body: { code: "PGRST202", message: "not scripted" } };
  }
}

// ---------------------------------------------------------------- the provider listener
const provider = {
  calls: [] as string[],
  /** Runs when the compose call arrives: after the run started, before anything is delivered. */
  onCompose: null as (() => void) | null,
  /** When set, the compose reply waits for it: the model is still working. */
  hold: null as Promise<void> | null,
};
const meter = recordingMeter();

function loopbackAdapter(base: () => string): ProviderAdapter {
  return {
    providerKey: "local_box",
    async complete(request) {
      const response = await fetch(`${base()}/loopback/provider-call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      });
      const body = (await response.json()) as { text: string };
      return { ok: true, text: body.text, model: request.model, finishReason: "stop", usage: { inputUnits: 40, outputUnits: 12 } };
    },
  };
}

// ---------------------------------------------------------------- the run audit store
const auditStore = createInMemoryRunAuditStore();
const audit = {
  /** Every write asked of the store, in order, whether or not it was let through. */
  writes: [] as ("append" | "commit" | "outcome")[],
  /** Runs before each write; a throw is the store failing. */
  before: null as ((write: "append" | "commit" | "outcome") => void) | null,
  /** When set, a commit answers `persist_failed` instead of throwing, as the SQL store does. */
  refuseCommit: false,
};
function auditWrite(write: "append" | "commit" | "outcome"): void {
  audit.writes.push(write);
  audit.before?.(write);
}
const runAudit: RunAuditStore = {
  ...auditStore,
  appendAttempt: async (...args) => {
    auditWrite("append");
    return auditStore.appendAttempt(...args);
  },
  commit: async (input) => {
    auditWrite("commit");
    return audit.refuseCommit ? { ok: false, reason: "persist_failed" } : auditStore.commit(input);
  },
  recordOutcome: async (...args) => {
    auditWrite("outcome");
    return auditStore.recordOutcome(...args);
  },
};

// ---------------------------------------------------------------- the chat listener
let chatServer: Server;
let databaseServer: Server;
let providerServer: Server;
let chatBase = "";
let providerBase = "";
let deps: ChatHttpDeps;
let cookie = "";
let outcomes: ChatHandled["outcome"][] = [];
/** What the handler asked the Worker to keep alive after the response (`ctx.waitUntil`). */
const keptAlive: Promise<unknown>[] = [];
/** One entry per request, in order. It settles only if that client went away early, once the body is cancelled. */
const disconnected: Promise<void>[] = [];
const search = searchReturning();
/** When true, a turn uses production's own search, which dials the database listener as the caller. */
let productionSearch = false;

async function body(req: IncomingMessage): Promise<string> {
  let raw = "";
  for await (const chunk of req) raw += String(chunk);
  return raw;
}

/**
 * Stands in for the Next/OpenNext adapter, as `forged-history.loopback.test.ts` does. A client that
 * goes away aborts the request's signal and cancels the response body, the two ways a handler can see it.
 */
async function serveChat(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === "string" && !["host", "connection", "keep-alive", "transfer-encoding"].includes(name)) headers.set(name, value);
  }
  const client = new AbortController();
  const gone = new Promise<void>((resolve) => {
    res.once("close", () => {
      if (res.writableFinished) return;
      client.abort();
      resolve();
    });
  });
  const request = new Request(`${TENANT_ORIGIN}${req.url ?? "/"}`, { method: req.method, headers, body: await body(req), signal: client.signal });
  const handled = await chatRequest(request, deps);
  outcomes.push(handled.outcome);
  res.writeHead(handled.response.status, Object.fromEntries(handled.response.headers));
  const reader = handled.response.body?.getReader();
  disconnected.push(gone.then(() => reader?.cancel()));
  for (let next = await reader?.read(); next !== undefined && !next.done; next = await reader?.read()) res.write(next.value);
  res.end();
}

/** Stands in for Next rendering `/chat`: the proxy's routed-host header, the browser's cookie, the real page. */
async function servePage(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    page.headers = new Headers({ cookie: req.headers.cookie ?? "", [ROUTED_HOST_HEADER]: new URL(TENANT_ORIGIN).host });
    const query = Object.fromEntries(new URL(req.url ?? "/", TENANT_ORIGIN).searchParams);
    const html = renderToStaticMarkup(await ChatPage({ searchParams: Promise.resolve(query) }));
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  } catch (error) {
    res.writeHead(500);
    res.end(String(error));
  }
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
      const reply = databaseReply(rpc, args);
      db.calls.push({ rpc, args, status: reply.status });
      if (rpc === "current_policy_revision_v1") db.afterRecheck?.();
      if (rpc === CHAT_RPCS.getRun) db.afterRunRead?.();
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  providerServer = createServer((req, res) => {
    void body(req).then((raw) => {
      provider.calls.push(raw);
      provider.onCompose?.();
      void Promise.resolve(provider.hold).then(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: composeCandidate(CHUNK_TEXT, CHUNK_ONE, SOURCE_VERSION_PUBLIC) }));
      });
    });
  });
  chatServer = createServer((req, res) => void (req.method === "GET" ? servePage(req, res) : serveChat(req, res)));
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
    policyRevision: async () => db.policyRevision,
    // The revision the request is admitted under: whatever the tenant's is when the turn starts.
    currentAccess: async () => ({ permittedServiceKeys: [SERVICE_KEY], permittedProjectIds: [], policyRevision: db.policyRevision }),
  };
  const env: Partial<ChatEnv> = { SUPABASE_URL: databaseBase, SUPABASE_ANON_KEY: "synthetic-publishable-key-not-a-real-key" };
  page.env = env;
  page.ports = ports;
  const production = buildChatHttpDeps(env, { hostOptions: {} });
  const config = testConfiguration({ endpoints: M1_ENDPOINTS });
  const adapters = registryOf(loopbackAdapter(() => providerBase));
  const bundle: GatewayBundle = { config, adapters, health: new CircuitBook(config.circuit), meter: meter as unknown as MeterPort, providerSwitches: allProvidersOn(), tenantPolicy: config.clearance, runAudit };
  deps = {
    ...production,
    session: buildSessionReader(env, {}, ports),
    catalogFor: () => catalogWith({ expertKey: EXPERT_KEY, serviceKey: SERVICE_KEY }),
    loadRelease: provisionalReleases().loadRelease,
    waitUntil: (task) => void keptAlive.push(task),
    // The store and the re-check stay production's; only the search (unless a test keeps it) and the gateway are swapped in.
    runDeps: (context, accessToken) => {
      const real = production.runDeps(context, accessToken);
      // The fixture release binds no collection, and production's search dials nothing without one.
      const bound = { search: (input: Parameters<typeof real.search.search>[0]) => real.search.search({ ...input, collectionIds: [COLLECTION_ID] }) };
      return { ...real, search: productionSearch ? bound : search };
    },
    gatewayFor: async () => bundle,
  };
  const pack = [packOf(CHUNK_ONE, SOURCE_VERSION_PUBLIC, CHUNK_TEXT, "internal")];
  search.search = async (input) => {
    search.searches.push(input);
    return { packs: pack, corpusGenerations: [1], mode: "hybrid", diagnostics: "ok" };
  };
});

afterAll(async () => {
  for (const server of [chatServer, databaseServer, providerServer]) await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  db.policyRevision = STARTING_REVISION;
  db.memberActive = true;
  db.runs.clear();
  db.calls.length = 0;
  db.afterRecheck = null;
  db.afterRunRead = null;
  productionSearch = false;
  provider.calls.length = 0;
  provider.onCompose = null;
  provider.hold = null;
  audit.writes.length = 0;
  audit.before = null;
  audit.refuseCommit = false;
  meter.reserveCalls.length = 0;
  meter.events.length = 0;
  search.searches.length = 0;
  outcomes = [];
  keptAlive.length = 0;
  disconnected.length = 0;
});

// ---------------------------------------------------------------- one turn over the socket
interface Turn {
  /** `answer` for a saved answer; `withheld` for a refusal template that was not saved (#682). */
  event: "answer" | "withheld";
  raw: string;
  frames: { event: string; data: Record<string, unknown> }[];
  answer: Answer;
}

function send(idempotencyKey: string, signal: AbortSignal): Promise<Response> {
  return fetch(`${chatBase}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: TENANT_ORIGIN, cookie },
    body: JSON.stringify({
      conversationId: CONVERSATION_ID,
      clientMessageId: `cm-${idempotencyKey}`,
      idempotencyKey,
      expertKey: EXPERT_KEY,
      messages: [{ role: "user", parts: [{ type: "text", text: QUESTION }] }],
    }),
    signal,
  });
}

async function submit(idempotencyKey: string): Promise<Turn> {
  const response = await send(idempotencyKey, AbortSignal.timeout(4_000));
  const raw = await response.text();
  const frames = raw
    .split("\n\n")
    .filter((record) => record.trim().length > 0)
    .map((record) => ({
      event: /^event: (.+)$/m.exec(record)?.[1] ?? "",
      data: JSON.parse(/^data: (.+)$/m.exec(record)?.[1] ?? "null") as Record<string, unknown>,
    }));
  const last = frames.at(-1);
  if (response.status !== 200 || (last?.event !== "answer" && last?.event !== "withheld")) throw new Error(`no answer frame: ${response.status} ${raw}`);
  expect(frames.filter((frame) => frame.event === "answer" || frame.event === "withheld")).toHaveLength(1);
  for (const frame of frames.slice(0, -1)) {
    expect(frame.event).toBe("progress");
    expect(PROGRESS_TYPES).toContain(frame.data.type);
  }
  return { event: last.event, raw, frames, answer: last.data as unknown as Answer };
}

/** The composed answer, delivered: the control that keeps every "never reached the browser" honest. */
function expectComposed(turn: Turn): void {
  expect(turn.event).toBe("answer");
  expect(turn.answer.status).toBe("partial");
  expect(turn.answer.claims).toHaveLength(1);
  expect(turn.raw).toContain(CHUNK_TEXT);
}

describe(`T-402 duplicate submit with one idempotency key, one after the other — ${LABEL}`, () => {
  it("the second submit gets the first run's stored answer: one run, one model call, one reservation", async () => {
    const first = await submit("idem-dup-0001");
    await expect(outcomes[0]).resolves.toMatchObject({ kind: "delivered", status: "partial", persisted: true });
    expectComposed(first);

    const second = await submit("idem-dup-0001");
    await expect(outcomes[1]).resolves.toMatchObject({ kind: "delivered", status: "partial", persisted: true });

    // The defined outcome for the second caller: a 200 stream of exactly one frame, the stored answer.
    expect(second.frames).toHaveLength(1);
    expect(second.answer).toEqual(first.answer);
    expect(second.answer.runId).toBe(first.answer.runId);

    // One run: both submits asked to start one, under the same key, and the database kept the first.
    const starts = rpcCalls(CHAT_RPCS.startRun);
    expect(starts.map((call) => call.args.p_idempotency_key)).toEqual(["idem-dup-0001", "idem-dup-0001"]);
    expect(starts[1]?.args.p_run_id).not.toBe(starts[0]?.args.p_run_id);
    expect(db.runs.size).toBe(1);
    expect(rpcCalls(CHAT_RPCS.getRun).map((call) => call.args.p_run_id)).toEqual([first.answer.runId, first.answer.runId]);
    // One durable write, one retrieval, one request on the provider socket, one reservation.
    expect(rpcCalls(CHAT_RPCS.completeRun)).toHaveLength(1);
    expect(search.searches).toHaveLength(1);
    expect(provider.calls).toHaveLength(1);
    expect(meter.reserveCalls).toHaveLength(1);
    expect(meter.reserveCalls[0]?.runId).toBe(first.answer.runId);
    expect(meter.events.filter((event) => event.startsWith("reconcile:"))).toHaveLength(1);
  });

  it("control: a different idempotency key is a second run, a second model call and a second reservation", async () => {
    const first = await submit("idem-dup-0002");
    const second = await submit("idem-dup-0003");

    expectComposed(second);
    expect(second.answer.runId).not.toBe(first.answer.runId);
    expect(db.runs.size).toBe(2);
    expect(provider.calls).toHaveLength(2);
    expect(meter.reserveCalls).toHaveLength(2);
  });
});

describe(`T-402 access removed or policy revision moved after the run starts, before delivery — ${LABEL}`, () => {
  const expert = provisionalExpert(EXPERT_KEY);

  /** The template the employee gets instead: no claim, and nothing that names or counts a source. */
  function expectWithheld(turn: Turn, status: "refused" | "unavailable"): void {
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]).toContain(CHUNK_TEXT);
    expect(turn.answer.status).toBe(status);
    expect(turn.answer.refusalKey).toBe(status === "refused" ? "no_evidence" : "unavailable");
    expect(turn.answer.summary).toBe(status === "refused" ? expert?.refusalTemplates.no_evidence : expert?.refusalTemplates.unavailable);
    expect(turn.answer.claims).toEqual([]);
    expect(turn.answer.conflicts).toEqual([]);
    expect(turn.answer.truncation).toEqual([]);
    for (const needle of [CHUNK_TEXT, "SYNTH-COMPOSED", "second pass", CHUNK_ONE, SOURCE_VERSION_PUBLIC, "sourceVersionId", "chunkId", "quotedText", "title"]) {
      expect(turn.raw, needle).not.toContain(needle);
    }
    expect(turn.raw).not.toMatch(/\b\d+ (sources?|documents?|chunks?|records?|results?)\b/i);
    // Not stored as delivered: the run row is still `running` and holds no answer.
    expect([...db.runs.values()]).toEqual([{ id: turn.answer.runId, status: "running", answer: null }]);
  }

  it("control: nothing changes mid-run, and the composed answer is stored and delivered", async () => {
    const turn = await submit("idem-rev-0001");
    await expect(outcomes[0]).resolves.toMatchObject({ kind: "delivered", status: "partial", persisted: true });
    expectComposed(turn);
    expect(rpcCalls("current_policy_revision_v1")).toHaveLength(1);
    expect(rpcCalls(CHAT_RPCS.completeRun).map((call) => call.status)).toEqual([200]);
    expect([...db.runs.values()][0]?.status).toBe("partial");
  });

  it("the policy revision moves while the model composes: refused with the no_evidence template, and the durable write is never dialled", async () => {
    provider.onCompose = () => {
      db.policyRevision = STARTING_REVISION + 1;
    };
    const turn = await submit("idem-rev-0002");
    // #682: not saved, so it reaches the browser as `withheld` and offers no rating.
    expect(turn.event).toBe("withheld");

    await expect(outcomes[0]).resolves.toMatchObject({ kind: "delivered", status: "refused", persisted: false });
    expectWithheld(turn, "refused");
    expect(rpcCalls("current_policy_revision_v1")).toHaveLength(1);
    expect(rpcCalls(CHAT_RPCS.completeRun)).toHaveLength(0);
  });

  it("the member is removed while the model composes: the re-check read is refused, the reply is the unavailable template, and the durable write is never dialled", async () => {
    provider.onCompose = () => {
      db.memberActive = false;
    };
    const turn = await submit("idem-rev-0003");
    // #682: not saved, so it reaches the browser as `withheld` and offers no rating.
    expect(turn.event).toBe("withheld");

    await expect(outcomes[0]).resolves.toMatchObject({ kind: "delivered", status: "unavailable", persisted: false });
    db.memberActive = true; // only so the row can be read back below
    expectWithheld(turn, "unavailable");
    expect(rpcCalls("current_policy_revision_v1").map((call) => call.status)).toEqual([403]);
    expect(rpcCalls(CHAT_RPCS.completeRun)).toHaveLength(0);
  });

  it("the member is removed after the re-check and before the write: the database refuses the write and the reply is the unavailable template", async () => {
    db.afterRecheck = () => {
      db.memberActive = false;
    };
    const turn = await submit("idem-rev-0004");
    // #682: not saved, so it reaches the browser as `withheld` and offers no rating.
    expect(turn.event).toBe("withheld");

    await expect(outcomes[0]).resolves.toMatchObject({ kind: "store_failure", stage: "complete", failure: "membership" });
    expectWithheld(turn, "unavailable");
    expect(rpcCalls("current_policy_revision_v1").map((call) => call.status)).toEqual([200]);
    expect(rpcCalls(CHAT_RPCS.completeRun).map((call) => call.status)).toEqual([403]);
  });
});

describe(`T-117 a member suspended between the session read and the search — ${LABEL}`, () => {
  const SEARCH_RPCS = ["exact_lookup_v1", "search_corpus_v1"];
  const searchCalls = () => db.calls.filter((call) => SEARCH_RPCS.includes(call.rpc));

  beforeEach(() => {
    productionSearch = true;
  });

  it("suspended once the run has started: the search is refused, no model is called, and nothing more is written", async () => {
    db.afterRunRead = () => {
      db.memberActive = false;
    };
    const turn = await submit("idem-susp-0001");

    expect(turn.event).toBe("withheld");
    expect(turn.answer).toMatchObject({ status: "unavailable", refusalKey: "unavailable", claims: [] });
    await expect(outcomes[0]).resolves.toMatchObject({ kind: "delivered", status: "unavailable", persisted: false });
    // The search did run as this caller, and the database refused every read of it.
    expect(searchCalls().length).toBeGreaterThan(0);
    expect(new Set(searchCalls().map((call) => call.status))).toEqual(new Set([403]));
    expect(provider.calls).toHaveLength(0);
    expect(meter.reserveCalls).toHaveLength(0);
    // Nothing succeeded after the suspension, and the run row still holds no answer.
    const lastRead = db.calls.findLastIndex((call) => call.rpc === CHAT_RPCS.getRun);
    expect(db.calls.slice(lastRead + 1).filter((call) => call.status === 200)).toEqual([]);
    expect(rpcCalls(CHAT_RPCS.completeRun)).toHaveLength(0);
    expect([...db.runs.values()]).toEqual([{ id: turn.answer.runId, status: "running", answer: null }]);
  });

  it("suspended straight after the session read: refused before the stream opens, with nothing written or searched", async () => {
    db.memberActive = false;
    const response = await send("idem-susp-0002", AbortSignal.timeout(4_000));

    // The database's 28000 on the first write; a suspension the session read sees is a 403 (`http.test.ts`).
    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.text()).not.toContain("claims");
    expect(db.calls.map((call) => [call.rpc, call.status])).toEqual([[CHAT_RPCS.ensureConversation, 403]]);
    expect(db.runs.size).toBe(0);
    expect(provider.calls).toHaveLength(0);
    expect(meter.reserveCalls).toHaveLength(0);
  });
});

describe(`T-313 the run audit cannot be written: no composed text crosses the socket (#719) — ${LABEL}`, () => {
  const unavailable = provisionalExpert(EXPERT_KEY)?.refusalTemplates.unavailable;
  // Built at run time, so the source holds no token-shaped literal (as in `failure-secrets.test.ts`).
  const CREDENTIAL = ["SYNTH", "CREDENTIAL", "run", "audit", "sentinel"].join("-");
  /** A driver's error, carrying the connection string's password in its message and its cause. */
  const outage = (): never => {
    throw new Error(`connect failed for run_audit:${CREDENTIAL}@db`, { cause: { password: CREDENTIAL } });
  };
  /** Every console line of the test so far, with errors shown in full, causes included. */
  let consoleOutput = (): string => "";
  beforeEach(() => {
    const spies = (["log", "info", "warn", "error", "debug", "trace"] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
    consoleOutput = () => spies.flatMap((spy) => spy.mock.calls as unknown[][]).map((call) => call.map((value) => inspect(value, { depth: Infinity })).join(" ")).join("\n");
    return () => spies.forEach((spy) => spy.mockRestore());
  });

  /** The claim-free `unavailable` template, unsaved, with nothing the model wrote in any frame. */
  function expectClaimFree(turn: Turn): void {
    expect(turn.event).toBe("withheld");
    expect(unavailable).toBeTruthy();
    expect(turn.answer).toMatchObject({ status: "unavailable", refusalKey: "unavailable", summary: unavailable, claims: [], conflicts: [], truncation: [] });
    // `raw` is every byte of the response body, so this covers the progress frames as well.
    for (const needle of [CHUNK_TEXT, "SYNTH-COMPOSED", "second pass", "claim-1", CHUNK_ONE, SOURCE_VERSION_PUBLIC, "quotedText", CREDENTIAL]) {
      expect(turn.raw, needle).not.toContain(needle);
    }
    expect(turn.raw).not.toMatch(/audit|persist_failed|synthetic|local_box/i);
  }

  it("control: the audit is written, then the answer is stored and delivered", async () => {
    // The needles above are really in a delivered answer, so their absence below means something.
    const turn = await submit("idem-audit-0001");
    expectComposed(turn);
    for (const needle of ["claim-1", CHUNK_ONE, SOURCE_VERSION_PUBLIC, "quotedText"]) expect(turn.raw, needle).toContain(needle);
    expect(audit.writes).toEqual(["append", "append", "commit", "outcome"]);
    expect(rpcCalls(CHAT_RPCS.completeRun).map((call) => call.status)).toEqual([200]);
  });

  it.each([
    // After a failed commit chat tries a `withheld` record, in case only the reply was lost (#810 N3).
    { name: "the commit is refused", arrange: () => void (audit.refuseCommit = true), writes: ["append", "append", "commit", "outcome"] },
    { name: "the commit rejects with a credential in its error", arrange: () => void (audit.before = (write) => void (write === "commit" && outage())), writes: ["append", "append", "commit", "outcome"] },
    // The gateway's own append fails, so it withholds the text from compose; chat's append fails too.
    { name: "no attempt can be appended", arrange: () => void (audit.before = outage), writes: ["append", "append"] },
    // The gateway's append works, so chat holds the composed answer when its own append fails.
    {
      name: "the attempt append fails after the answer is composed",
      arrange: () => void (audit.before = () => void (audit.writes.length > 1 && outage())),
      writes: ["append", "append"],
    },
  ])("$name: the client gets the unavailable template, nothing is stored, and a repeat gets nothing more", async ({ arrange, writes }) => {
    arrange();
    const turn = await submit("idem-audit-0002");

    await expect(outcomes[0]).resolves.toMatchObject({ kind: "audit_failure", reason: "persist_failed", runId: turn.answer.runId });
    // The model did answer from the evidence, and its call was paid for: there was text to leak.
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]).toContain(CHUNK_TEXT);
    expect(meter.events.filter((event) => event.startsWith("reconcile:"))).toHaveLength(1);
    expectClaimFree(turn);
    expect(audit.writes).toEqual(writes);
    await expect(auditStore.isCommitted(ORG_COMPANY1, turn.answer.runId)).resolves.toBe(false);
    // The answer write was never dialled, so the run row holds no answer.
    expect(rpcCalls(CHAT_RPCS.completeRun)).toHaveLength(0);
    expect([...db.runs.values()]).toEqual([{ id: turn.answer.runId, status: "running", answer: null }]);

    // With the store healthy again, the same request still gets no text and runs nothing (#605).
    audit.before = null;
    audit.refuseCommit = false;
    const repeat = await submit("idem-audit-0002");
    expectClaimFree(repeat);
    expect(repeat.frames).toHaveLength(1);
    expect(repeat.answer.runId).toBe(turn.answer.runId);
    expect(provider.calls).toHaveLength(1);
    expect(rpcCalls(CHAT_RPCS.completeRun)).toHaveLength(0);
    // The error's text went nowhere: not to the console, nor into the outcome the caller may log.
    expect(consoleOutput()).not.toContain(CREDENTIAL);
    expect(inspect(await Promise.all(outcomes), { depth: Infinity })).not.toContain(CREDENTIAL);
  });
});

describe(`T-104 the browser disconnects while the model composes, then sends the same request again (#718) — ${LABEL}`, () => {
  /** Starts a turn, closes its socket once the model has the question, and leaves the model working. */
  async function disconnectMidRun(idempotencyKey: string): Promise<{ finishModel: () => void }> {
    let finishModel = (): void => undefined;
    provider.hold = new Promise((resolve) => {
      finishModel = resolve;
    });
    // A test that fails early must not leave the model held, or its run writing into the next test.
    onTestFinished(async () => {
      finishModel();
      await Promise.allSettled(outcomes);
    });
    const composing = new Promise<void>((resolve) => {
      provider.onCompose = resolve;
    });
    const browser = new AbortController();
    const response = await send(idempotencyKey, browser.signal);
    await composing;
    browser.abort();
    await expect(response.text()).rejects.toThrow();
    // The server saw the socket close, with the run unfinished and nothing stored.
    expect(disconnected).toHaveLength(1);
    await disconnected[0];
    expect([...db.runs.values()]).toMatchObject([{ status: "running", answer: null }]);
    expect(rpcCalls(CHAT_RPCS.completeRun)).toHaveLength(0);
    return { finishModel };
  }

  /** One run, one retrieval, one model call, one reservation and one durable write, however often it was asked. */
  function expectRanOnce(): void {
    expect(db.runs.size).toBe(1);
    expect(search.searches).toHaveLength(1);
    expect(provider.calls).toHaveLength(1);
    expect(meter.reserveCalls).toHaveLength(1);
    expect(meter.events.filter((event) => event.startsWith("reconcile:"))).toHaveLength(1);
    expect(rpcCalls(CHAT_RPCS.completeRun).map((call) => call.status)).toEqual([200]);
  }

  it("the run the Worker was asked to keep alive finishes and is stored, and the repeated request gets that answer without a second model call", async () => {
    const { finishModel } = await disconnectMidRun("idem-gone-0001");
    finishModel();

    expect(keptAlive).toHaveLength(1);
    await expect(keptAlive[0]).resolves.toMatchObject({ kind: "delivered", status: "partial", persisted: true });
    const [stored] = [...db.runs.values()];
    expect(stored?.status).toBe("partial");

    const repeat = await submit("idem-gone-0001");
    expectComposed(repeat);
    expect(repeat.frames).toHaveLength(1);
    expect(repeat.answer).toEqual(stored?.answer);
    expect(repeat.answer.runId).toBe(stored?.id);
    expectRanOnce();
  });

  /** The page the browser gets for this conversation's address: no key and no question, only the cookie. */
  async function reload(): Promise<string> {
    const response = await fetch(`${chatBase}/chat?c=${CONVERSATION_ID}`, { headers: { cookie }, signal: AbortSignal.timeout(4_000) });
    const html = await response.text();
    expect(response.status, html).toBe(200);
    expect(html).toContain(QUESTION);
    return html;
  }

  it("a page reload shows the question while the model works, then the stored answer, and starts nothing", async () => {
    const { finishModel } = await disconnectMidRun("idem-gone-0003");

    const early = await reload();
    expect(early).toContain('data-status="unavailable"');
    expect(early).not.toContain(CHUNK_TEXT);

    finishModel();
    await expect(keptAlive[0]).resolves.toMatchObject({ kind: "delivered", status: "partial", persisted: true });
    const late = await reload();
    const answer = [...db.runs.values()][0]?.answer as unknown as Answer;
    expect(late).toContain('data-status="partial"');
    expect(late).not.toContain('data-status="unavailable"');
    // The stored answer itself: its summary, and its one claim under Evidence with the quoted passage.
    expect(late).toContain(`>${answer.summary}</p>`);
    expect(answer.claims).toHaveLength(1);
    expect(late).toContain(`<p>${answer.claims[0]?.text}</p>`);
    expect(late).toContain(`“${CHUNK_TEXT}”`);

    // The run's own read of the earlier messages (T-216), then two reloads, each one read of the stored
    // conversation; neither reload asked for a run.
    expect(rpcCalls(CHAT_RPCS.loadConversation).map((call) => call.status)).toEqual([200, 200, 200]);
    expect(rpcCalls(CHAT_RPCS.startRun)).toHaveLength(1);
    expect(outcomes).toHaveLength(1);
    expectRanOnce();
  });

  it("a repeat while the model is still working is told unavailable and starts nothing; the first run still finishes", async () => {
    const { finishModel } = await disconnectMidRun("idem-gone-0002");

    const early = await submit("idem-gone-0002");
    expect(early.frames).toHaveLength(1);
    expect(early.answer).toMatchObject({ status: "unavailable", refusalKey: "unavailable", claims: [] });
    expect(early.raw).not.toContain(CHUNK_TEXT);
    expect(rpcCalls(CHAT_RPCS.completeRun)).toHaveLength(0);

    finishModel();
    await expect(keptAlive[0]).resolves.toMatchObject({ kind: "delivered", status: "partial", persisted: true });
    const late = await submit("idem-gone-0002");
    expectComposed(late);
    expect(late.answer.runId).toBe(early.answer.runId);
    expectRanOnce();
  });
});
