import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Answer } from "@/contracts/answer";
import type { ProviderKey } from "@/contracts/keys";
import {
  createBoundMeterPortFromBudgetLedger,
  createInMemoryBudgetLedger,
  isBudgetRefusal,
  type BudgetLedgerExec,
} from "@/platform/budgets/meter";
import { createInMemoryRunAuditStore } from "@/platform/audit/run-audit";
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
  provisionalReleases,
  searchReturning,
} from "@/platform/chat/chat-fixtures";
import type { GatewayBundle } from "@/platform/chat/deps";
import { chatRequest, type ChatHandled, type ChatHttpDeps } from "@/platform/chat/http";
import { CHAT_RPCS } from "@/platform/chat/store";
import type { ProviderAdapter } from "@/platform/gateway/adapters";
import { CircuitBook } from "@/platform/gateway/circuit";
import { allProvidersOn, M1_ENDPOINTS, registryOf, testConfiguration } from "@/platform/gateway/gateway-fixtures";
import { issueSession } from "@/platform/identity/session";
import { createTokenCipher, type SessionStore, type StoredSession } from "@/platform/identity/session-store";

/**
 * T-402 red-team pass, the **budget ceiling and retry storm** part of the "queue and budget denial of
 * service" row, over real sockets (COORDINATION §6a): every listener is `node:http` on 127.0.0.1 with
 * `listen(0)`, closed in `afterAll`, and every request between them is the real `fetch`. Every value
 * is synthetic (AGENTS.md §4.6-4.7).
 *
 * One tenant keeps submitting once its budget is at the ceiling. Each of those turns is `unavailable`,
 * no request reaches any provider socket, and the ledger is asked for exactly one reservation per run:
 * the gateway does not walk the chain looking for a provider it can still afford, and a repeat with
 * the same idempotency key asks for nothing.
 *
 * **What is real.** The merged `chatRequest` handler, the envelope, `prepareChat` and `streamChat`,
 * the SSE transport, the session reader, and from `buildChatHttpDeps` the PostgREST chat store and the
 * pre-delivery re-check, which speak to the database listener over a socket. Compose, binding and the
 * gateway's routing and reserve-before-call order are the merged implementation, and so is the meter:
 * `createBoundMeterPortFromBudgetLedger`, the `MeterPort` the budget packet ships.
 *
 * **What is injected.** The ledger behind that meter is `createInMemoryBudgetLedger`, the budget
 * packet's in-memory stand-in for `budget_ledger.reserve_v1`, wrapped only to record what it was
 * asked. It raises the same P0001 refusal at the daily ceiling; the SQL ceiling itself is proved by
 * the budget packet's pgTAP suite, not here. The gateway bundle registers three providers, each a test
 * fake that POSTs to the loopback provider listener, so a gateway that tried the next provider after a
 * refusal would show as a second reservation or a dial. The expert catalog, the corpus search (one
 * synthetic chunk) and the session ports are injected. The database listener is a scripted stand-in
 * for PostgREST that keeps one run row per idempotency key and runs no SQL.
 *
 * **Evidence label (plan §17.3):** Observed (local loopback, injected catalog/search/gateway, an
 * in-memory budget ledger and a scripted database; not production composition). Not exercised here:
 * the SQL ledger over a socket, the concurrent-run cap and the per-user burst limit, a replayed lease,
 * dead-letter and reconciler behaviour, and any staging leg (#396, #297).
 */

const LABEL = "Observed (local loopback, injected catalog/search/gateway, in-memory budget ledger, scripted database)";
const TENANT_ORIGIN = "https://company1.terraoi.app";
const EXPERT_KEY = "gpr-field-officer";
const SERVICE_KEY = "uav-compliance";
const NOW = 1_800_000_000;
const CIPHER = { currentVersion: "v1", keys: { v1: "synthetic-keyring-v1-not-a-real-key-0000000000" } };
const QUESTION = "Was grid four surveyed twice?";
const CHUNK_TEXT = "SYNTH-COMPOSED-7a3e: grid four of the sample site was surveyed twice.";
const VERDICT = JSON.stringify({ verdicts: [{ claimId: "claim-1", status: "supported" }], summary: { status: "supported" } });
const PROGRESS_TYPES = ["routing", "searching", "reading_records", "verifying", "tier_changed"];
const POLICY_REVISION = 3;
const PROVIDERS: readonly ProviderKey[] = ["local_box", "workers_ai", "claude"];
/** What the fake providers report as used, per call. */
const USED = { inputUnits: 40, outputUnits: 12 };
/** An answered run makes two calls, compose and then verify, and spends this much. */
const RUN_UNITS = 2 * (USED.inputUnits + USED.outputUnits);

// ---------------------------------------------------------------- the budget ledger, recorded
interface ReserveAttempt {
  organisationId: string;
  runId: string;
  attemptId: string;
  providerKey: string;
  units: number;
  outcome: "reserved" | "refused_by_ceiling" | "failed";
}
const budget = {
  /** The daily ceiling, given the size of the first reservation asked for. */
  ceilingFor: (() => Number.MAX_SAFE_INTEGER) as (firstReservationUnits: number) => number,
  ledger: null as ReturnType<typeof createInMemoryBudgetLedger> | null,
  attempts: [] as ReserveAttempt[],
  reconciles: [] as { attemptId: string; outcome: string }[],
};

const recordedLedger: BudgetLedgerExec = {
  async reserve(args) {
    const units = args.maxInputUnits + args.maxOutputUnits;
    budget.ledger ??= createInMemoryBudgetLedger({ dailyCeiling: budget.ceilingFor(units) });
    const attempt = { organisationId: args.organisationId, runId: args.runId, attemptId: args.attemptId, providerKey: args.providerKey, units };
    try {
      const reservationId = await budget.ledger.reserve(args);
      budget.attempts.push({ ...attempt, outcome: "reserved" });
      return reservationId;
    } catch (error) {
      budget.attempts.push({ ...attempt, outcome: isBudgetRefusal(error) ? "refused_by_ceiling" : "failed" });
      throw error;
    }
  },
  async reconcile(args) {
    budget.reconciles.push({ attemptId: args.attemptId, outcome: args.outcome });
    if (budget.ledger === null) throw new Error("reconcile before any reserve");
    await budget.ledger.reconcile(args);
  },
};

// ---------------------------------------------------------------- the scripted database listener
interface RunRow {
  id: string;
  status: string;
  answer: Record<string, unknown> | null;
}
const db = {
  runs: new Map<string, RunRow>(),
  calls: [] as { rpc: string; args: Record<string, unknown>; status: number }[],
};

function rpcCalls(rpc: string) {
  return db.calls.filter((call) => call.rpc === rpc);
}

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
      return {
        status: 200,
        body: {
          id: run.id,
          conversationId: CONVERSATION_ID,
          status: run.status,
          answerStatus: run.answer === null ? null : run.status,
          dataClass: run.answer?.dataClass ?? "internal",
          policyRevision: POLICY_REVISION,
          expertKey: EXPERT_KEY,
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
      return { status: 200, body: POLICY_REVISION };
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
          completedAt: "2026-12-17 09:00:01+00",
        },
      };
    }
    default:
      return { status: 404, body: { code: "PGRST202", message: "not scripted" } };
  }
}

// ---------------------------------------------------------------- the provider listener
/** One entry per request that reached the provider socket: which provider's adapter sent it. */
const provider = { calls: [] as { path: string; raw: string }[] };

function loopbackAdapter(providerKey: ProviderKey, base: () => string): ProviderAdapter {
  return {
    providerKey,
    async complete(request) {
      const response = await fetch(`${base()}/loopback/provider-call/${providerKey}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      });
      const body = (await response.json()) as { text: string };
      return { ok: true, text: body.text, model: request.model, finishReason: "stop", usage: USED };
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
  const reader = handled.response.body?.getReader();
  for (let next = await reader?.read(); next !== undefined && !next.done; next = await reader?.read()) res.write(next.value);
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
      const reply = databaseReply(rpc, args);
      db.calls.push({ rpc, args, status: reply.status });
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  providerServer = createServer((req, res) => {
    void body(req).then((raw) => {
      provider.calls.push({ path: req.url ?? "", raw });
      res.writeHead(200, { "content-type": "application/json" });
      // Claude is the release's only verifier, and it supports the claim.
      const text = req.url?.endsWith("/claude") ? VERDICT : composeCandidate(CHUNK_TEXT, CHUNK_ONE, SOURCE_VERSION_PUBLIC);
      res.end(JSON.stringify({ text }));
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
    policyRevision: async () => POLICY_REVISION,
    currentAccess: async () => ({ permittedServiceKeys: [SERVICE_KEY], permittedProjectIds: [], policyRevision: POLICY_REVISION }),
  };
  const env: Partial<ChatEnv> = { SUPABASE_URL: databaseBase, SUPABASE_ANON_KEY: "synthetic-publishable-key-not-a-real-key" };
  const production = buildChatHttpDeps(env, { hostOptions: {} });
  const config = testConfiguration({ endpoints: M1_ENDPOINTS });
  const bundle: GatewayBundle = {
    config,
    adapters: registryOf(...PROVIDERS.map((providerKey) => loopbackAdapter(providerKey, () => providerBase))),
    health: new CircuitBook(config.circuit),
    // The budget packet's own MeterPort, one for the isolate, over the recorded in-memory ledger.
    meter: createBoundMeterPortFromBudgetLedger(recordedLedger),
    providerSwitches: allProvidersOn(),
    tenantPolicy: config.clearance,
    runAudit: createInMemoryRunAuditStore(),
  };
  deps = {
    ...production,
    session: buildSessionReader(env, {}, ports),
    catalogFor: () => catalogWith({ expertKey: EXPERT_KEY, serviceKey: SERVICE_KEY }),
    loadRelease: provisionalReleases().loadRelease,
    // The store and the re-check stay production's; only the search and the gateway are swapped in.
    runDeps: (context, accessToken) => ({ ...production.runDeps(context, accessToken), search }),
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
  budget.ceilingFor = () => Number.MAX_SAFE_INTEGER;
  budget.ledger = null;
  budget.attempts.length = 0;
  budget.reconciles.length = 0;
  db.runs.clear();
  db.calls.length = 0;
  provider.calls.length = 0;
  search.searches.length = 0;
  outcomes = [];
});

// ---------------------------------------------------------------- one turn over the socket
interface Turn {
  raw: string;
  frames: { event: string; data: Record<string, unknown> }[];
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
      messages: [{ role: "user", parts: [{ type: "text", text: QUESTION }] }],
    }),
    signal: AbortSignal.timeout(8_000),
  });
  const raw = await response.text();
  const frames = raw
    .split("\n\n")
    .filter((record) => record.trim().length > 0)
    .map((record) => ({
      event: /^event: (.+)$/m.exec(record)?.[1] ?? "",
      data: JSON.parse(/^data: (.+)$/m.exec(record)?.[1] ?? "null") as Record<string, unknown>,
    }));
  const last = frames.at(-1);
  if (response.status !== 200 || last?.event !== "answer") throw new Error(`no answer frame: ${response.status} ${raw}`);
  expect(frames.filter((frame) => frame.event === "answer")).toHaveLength(1);
  for (const frame of frames.slice(0, -1)) {
    expect(frame.event).toBe("progress");
    expect(PROGRESS_TYPES).toContain(frame.data.type);
  }
  return { raw, frames, answer: last.data as unknown as Answer };
}

/** The claim-free `unavailable` reply: nothing composed, and nothing about budgets or providers. */
function expectUnavailable(turn: Turn): void {
  expect(turn.answer.status).toBe("unavailable");
  expect(turn.answer.refusalKey).toBe("unavailable");
  expect(turn.answer.claims).toEqual([]);
  expect(turn.raw).not.toContain(CHUNK_TEXT);
  expect(turn.raw).not.toContain("SYNTH-COMPOSED");
  expect(turn.raw).not.toMatch(/budget|ceiling|quota|reserv|ledger|P0001|local_box|workers_ai|claude|open-weights|hosted-/i);
}

describe(`T-402 budget ceiling and retry storm at the chat boundary — ${LABEL}`, () => {
  it("control: under the ceiling a turn is answered, with one reservation for each of its two provider calls, each settled", async () => {
    const turn = await submit("idem-budget-0001");

    await expect(outcomes[0]).resolves.toMatchObject({ kind: "delivered", status: "answered", persisted: true });
    expect(turn.answer.status).toBe("answered");
    expect(turn.raw).toContain(CHUNK_TEXT);
    expect(provider.calls.map((call) => call.path)).toEqual(["/loopback/provider-call/local_box", "/loopback/provider-call/claude"]);
    const reserved = { organisationId: ORG_COMPANY1, runId: turn.answer.runId, outcome: "reserved" };
    expect(budget.attempts).toMatchObject([{ ...reserved, providerKey: "local_box" }, { ...reserved, providerKey: "claude" }]);
    expect(budget.reconciles).toEqual(budget.attempts.map(({ attemptId }) => ({ attemptId, outcome: "settled" })));
    expect(budget.ledger?.settledUnits()).toBe(RUN_UNITS);
    expect(budget.ledger?.reservedUnits()).toBe(0);
  });

  it("a storm of new submits once the ceiling is reached: each is unavailable, no provider is dialled, and each run asks for one reservation", async () => {
    // The ceiling is exactly one compose reservation: the first run fits, its smaller verify included, and
    // what it spent leaves no room for another compose.
    budget.ceilingFor = (firstReservationUnits) => firstReservationUnits;
    const first = await submit("idem-storm-0000");
    expect(first.answer.status).toBe("answered");
    expect(provider.calls).toHaveLength(2);
    const spent = budget.ledger?.settledUnits();
    expect(spent).toBe(RUN_UNITS);

    // Three one after the other, then eight at once.
    const storm: Turn[] = [];
    for (const n of [1, 2, 3]) storm.push(await submit(`idem-storm-000${n}`));
    storm.push(...(await Promise.all([4, 5, 6, 7, 8, 9, 10, 11].map((n) => submit(`idem-storm-00${String(n).padStart(2, "0")}`)))));

    expect(storm).toHaveLength(11);
    for (const turn of storm) expectUnavailable(turn);
    // Eleven more runs, each its own.
    expect(new Set(storm.map((turn) => turn.answer.runId)).size).toBe(11);
    expect(db.runs.size).toBe(12);

    // Zero provider dials for the storm: the two requests on the provider socket are the first run's.
    expect(provider.calls).toHaveLength(2);

    // One reservation asked per run, each refused by the ceiling, and the chain was not walked.
    const refused = budget.attempts.slice(2);
    expect(refused).toHaveLength(11);
    expect(refused.map((attempt) => attempt.outcome)).toEqual(Array(11).fill("refused_by_ceiling"));
    expect(refused.map((attempt) => attempt.runId).sort()).toEqual(storm.map((turn) => turn.answer.runId).sort());
    expect(new Set(refused.map((attempt) => attempt.providerKey))).toEqual(new Set(["local_box"]));
    expect(new Set(refused.map((attempt) => attempt.organisationId))).toEqual(new Set([ORG_COMPANY1]));

    // The ceiling held: nothing more was reserved or spent, and nothing was reconciled for a refusal.
    expect(budget.ledger?.settledUnits()).toBe(spent);
    expect(budget.ledger?.reservedUnits()).toBe(0);
    expect(budget.reconciles).toHaveLength(2);
    // Each refusal is a stored fact of its run.
    expect(rpcCalls(CHAT_RPCS.completeRun).map((call) => (call.args.p_answer as Answer).status)).toEqual(["answered", ...Array(11).fill("unavailable")]);
  });

  it("a retry storm with one idempotency key at the ceiling: one run, one reservation asked, no provider dialled, and every repeat is unavailable", async () => {
    // Nothing fits: the tenant is already at its ceiling when the storm starts.
    budget.ceilingFor = () => 0;
    const first = await submit("idem-retry-0001");
    expectUnavailable(first);
    await expect(outcomes[0]).resolves.toMatchObject({ kind: "delivered", status: "unavailable", persisted: true });

    const repeats: Turn[] = [];
    for (let n = 0; n < 4; n += 1) repeats.push(await submit("idem-retry-0001"));
    repeats.push(...(await Promise.all(Array.from({ length: 6 }, () => submit("idem-retry-0001")))));

    expect(repeats).toHaveLength(10);
    for (const turn of repeats) {
      expectUnavailable(turn);
      // The stored answer of the one run, and nothing else: no progress frame, so nothing ran again.
      expect(turn.frames).toHaveLength(1);
      expect(turn.answer).toEqual(first.answer);
    }
    expect(db.runs.size).toBe(1);
    expect(rpcCalls(CHAT_RPCS.startRun)).toHaveLength(11);
    expect(rpcCalls(CHAT_RPCS.completeRun)).toHaveLength(1);
    expect(search.searches).toHaveLength(1);

    expect(provider.calls).toHaveLength(0);
    expect(budget.attempts).toMatchObject([{ runId: first.answer.runId, providerKey: "local_box", outcome: "refused_by_ceiling" }]);
    expect(budget.reconciles).toEqual([]);
    expect(budget.ledger?.reservedUnits()).toBe(0);
    expect(budget.ledger?.settledUnits()).toBe(0);
  });

  it("the ceiling is one tenant-wide count: a run that fits is answered, and the storm after it does not spend past the ceiling", async () => {
    // Room for the first run's reservation and for nothing after its spend.
    budget.ceilingFor = (firstReservationUnits) => firstReservationUnits;
    await submit("idem-ceiling-0001");
    const ceiling = budget.attempts[0]?.units ?? 0;
    expect(ceiling).toBeGreaterThan(RUN_UNITS);

    await Promise.all(Array.from({ length: 5 }, (_, n) => submit(`idem-ceiling-10${n}`)));

    const liability = (budget.ledger?.settledUnits() ?? 0) + (budget.ledger?.reservedUnits() ?? 0);
    expect(liability).toBeLessThanOrEqual(ceiling);
    expect(provider.calls).toHaveLength(2);
    expect(budget.attempts.filter((attempt) => attempt.outcome === "reserved")).toHaveLength(2);
    expect(budget.attempts.filter((attempt) => attempt.outcome === "refused_by_ceiling")).toHaveLength(5);
  });
});
