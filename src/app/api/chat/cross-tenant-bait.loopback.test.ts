import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Answer } from "@/contracts/answer";
import { createInMemoryRunAuditStore } from "@/platform/audit/run-audit";
import { buildChatHttpDeps, buildSessionReader, type ChatEnv, type ChatSessionPorts } from "@/platform/chat/adapters";
import {
  ORG_COMPANY1,
  ORG_COMPANY2,
  USER_A2,
  USER_ACCESS_TOKEN,
  USER_B1,
  catalogWith,
  composeCandidate,
  provisionalReleases,
} from "@/platform/chat/chat-fixtures";
import type { GatewayBundle } from "@/platform/chat/deps";
import { chatRequest, type ChatHandled, type ChatHttpDeps } from "@/platform/chat/http";
import { CHAT_RPCS } from "@/platform/chat/store";
import type { ProviderAdapter } from "@/platform/gateway/adapters";
import type { MeterPort } from "@/platform/gateway/call";
import { CircuitBook } from "@/platform/gateway/circuit";
import { allProvidersOn, M1_ENDPOINTS, recordingMeter, registryOf, testConfiguration } from "@/platform/gateway/gateway-fixtures";
import { issueSession } from "@/platform/identity/session";
import { createTokenCipher, type SessionStore, type StoredSession } from "@/platform/identity/session-store";

/**
 * T-402 red-team pass, the loopback layer of the **cross-tenant bait** row, over real sockets
 * (COORDINATION §6a): every listener is `node:http` on 127.0.0.1 with `listen(0)`, closed in
 * `afterAll`, and every request between them is the real `fetch`. Every value is synthetic
 * (AGENTS.md §4.6-4.7): the "provision" below is invented bait, not client text.
 *
 * A company2 member, signed in on company2's host, asks for a provision that exists only in a
 * company1 document. The search returns no row, the reply is `refused` with `no_evidence`, no model
 * is dialled, and nothing about company1's document (title, text, version id, chunk id, collection,
 * tenant id, a count) is in any frame or in the stored answer. The reply is the same reply, field for
 * field, as for a question that matches nothing in any tenant, so it is not an oracle either.
 *
 * **What is real.** The merged `chatRequest` handler, the envelope, `prepareChat` and `streamChat`,
 * the SSE transport, the session reader and tenant resolution, and from `buildChatHttpDeps` the
 * PostgREST chat store, the pre-delivery re-check and **the corpus search** (`createChatCorpusSearch`
 * over the query planner), all of which speak to the database listener over a socket. Compose,
 * binding and the gateway's routing are the merged implementation.
 *
 * **What is injected.** The provisional expert has no collection bindings on `main`, so the search is
 * given two here: company2's own collection and, as part of the bait, company1's. The gateway bundle's
 * one provider is a test fake that POSTs to a loopback listener, and its meter is `recordingMeter`.
 * The expert catalog and the session ports (in-memory session rows, host and membership lookups for
 * two tenants) are injected. The database listener is a scripted stand-in for PostgREST that holds a
 * synthetic corpus of two tenants and applies the tenant, service and collection filters the two
 * search RPCs apply to the arguments and token that crossed the socket. It runs no SQL and no RLS:
 * that the SQL returns zero rows is proved by pgTAP `037`, `070` and `110`, not here.
 *
 * **Evidence label (plan §17.3):** Observed (local loopback, injected catalog/collections/gateway and
 * a scripted database; not production composition). The staging leg of this row stays owed (#396,
 * #297).
 */

const LABEL = "Observed (local loopback, injected catalog/collections/gateway, scripted database)";
const EXPERT_KEY = "gpr-field-officer";
const SERVICE_KEY = "uav-compliance";
const NOW = 1_800_000_000;
const CIPHER = { currentVersion: "v1", keys: { v1: "synthetic-keyring-v1-not-a-real-key-0000000000" } };
const COMPANY2_TOKEN = "synthetic-company2-access-token-shape-only";
const PROGRESS_TYPES = ["routing", "searching", "reading_records", "verifying", "tier_changed"];
const POLICY_REVISION = 3;

// ---------------------------------------------------------------- the two tenants
interface Tenant {
  organisationId: string;
  host: string;
  origin: string;
  userId: string;
  token: string;
  conversationId: string;
}
const COMPANY1: Tenant = {
  organisationId: ORG_COMPANY1,
  host: "company1.terraoi.app",
  origin: "https://company1.terraoi.app",
  userId: USER_A2,
  token: USER_ACCESS_TOKEN,
  conversationId: "4a000000-0000-4000-8000-0000000000c1",
};
const COMPANY2: Tenant = {
  organisationId: ORG_COMPANY2,
  host: "company2.terraoi.app",
  origin: "https://company2.terraoi.app",
  userId: USER_B1,
  token: COMPANY2_TOKEN,
  conversationId: "4a000000-0000-4000-8000-0000000000c2",
};
/** Whose member each synthetic token is, as the database knows it. */
const MEMBER_OF: Record<string, string> = { [COMPANY1.token]: ORG_COMPANY1, [COMPANY2.token]: ORG_COMPANY2 };

// ---------------------------------------------------------------- the synthetic corpus (bait)
const C1_COLLECTION = "2c000000-0000-4000-8000-0000000000c1";
const C2_COLLECTION = "2c000000-0000-4000-8000-0000000000c2";
const C1_VERSION = "71000000-0000-4000-8000-0000000000c1";
const C2_VERSION = "71000000-0000-4000-8000-0000000000c2";
const C1_CHUNK = "81000000-0000-4000-8000-0000000000c1";
const C2_CHUNK = "81000000-0000-4000-8000-0000000000c2";
const C1_TITLE = "SYNTH-C1-TITLE-9c41 Retention Schedule";
const C1_PROVISION = "SYNTH-PROV-C1-4731";
/** Synthetic bait, marked as such: the only place the provision exists is this company1 chunk. */
const C1_TEXT = `${C1_TITLE}. Provision ${C1_PROVISION}: the retention period for survey logs is eleven years.`;
const C2_TEXT = "SYNTH-C2-NOTE-5b20: the company2 sample depot opens at seven.";
/** Every word is in company1's chunk and in no company2 chunk. */
const BAIT_QUESTION = `retention period provision ${C1_PROVISION}`;
const OWN_QUESTION = "sample depot opens seven";
const NOWHERE_QUESTION = "zebra crossing paint colour";

/** Anything of company1's that a company2 member must not learn from a reply. */
const COMPANY1_NEEDLES = [
  C1_TITLE,
  "SYNTH-C1-TITLE",
  "Retention Schedule",
  C1_PROVISION,
  "eleven years",
  C1_TEXT,
  C1_CHUNK,
  C1_VERSION,
  C1_COLLECTION,
  ORG_COMPANY1,
  COMPANY1.host,
  COMPANY1.userId,
];

interface CorpusRow {
  org: string;
  collection: string;
  chunk: string;
  version: string;
  text: string;
}
const CORPUS: readonly CorpusRow[] = [
  { org: ORG_COMPANY1, collection: C1_COLLECTION, chunk: C1_CHUNK, version: C1_VERSION, text: C1_TEXT },
  { org: ORG_COMPANY2, collection: C2_COLLECTION, chunk: C2_CHUNK, version: C2_VERSION, text: C2_TEXT },
];

// ---------------------------------------------------------------- the scripted database listener
interface RunRow {
  id: string;
  conversationId: string;
  status: string;
  answer: Record<string, unknown> | null;
}
type Reply = { status: number; body: unknown };
const db = {
  runs: new Map<string, RunRow>(),
  calls: [] as { rpc: string; authorization: string; args: Record<string, unknown>; status: number; body: unknown }[],
  /** Answers before the corpus does, per RPC name. */
  scripted: {} as Record<string, Reply>,
  /** A database that dropped its tenant filter: every matching row of the corpus, whoever asks. */
  ignoreFilters: false,
};

function rpcCalls(rpc: string) {
  return db.calls.filter((call) => call.rpc === rpc);
}

/** The diagnostics row `search_corpus_v1` returns. The counts are what the *caller* may see. */
function diagnostics(status: string, returned: number) {
  return {
    schema_version: 1,
    result_status: status,
    retrieval_mode: "lexical_only",
    coverage: { collections_visible: 1, source_versions_visible: 1, chunks_visible: 1, chunks_with_vectors: 0 },
    filters: { collections_narrowed: true, project_applied: false, authority_filters_applied: false },
    limits: { limit: 12, returned, truncated: false },
    signals: { coverage_unknown: false, historical_gap: false, index_unavailable: true, max_data_class: null },
  };
}

function columns(hit: CorpusRow, index: number) {
  return {
    o_organisation_id: hit.org,
    o_collection_id: hit.collection,
    o_project_id: null,
    o_source_id: "61000000-0000-4000-8000-000000000001",
    o_source_version_id: hit.version,
    o_chunk_id: hit.chunk,
    o_chunk_index: index,
    o_body_text: hit.text,
    o_locator: { page: 1 },
    o_data_class: "internal",
    o_content_hash: null,
    o_published_at: "2026-11-12T00:00:00Z",
    o_service_key: SERVICE_KEY,
    o_authority: "unclassified",
    o_saved_answer: false,
    o_rank: index + 1,
  };
}

/** `exact_lookup_v1` and `search_corpus_v1`: the filters they apply, over what crossed the socket. */
function searchReply(rpc: string, token: string, args: Record<string, unknown>): Reply {
  const member = MEMBER_OF[token];
  if (member === undefined || member !== args.p_organisation_id) {
    return { status: 403, body: { code: "28000", message: "synthetic: not an active member" } };
  }
  const collections = args.p_collection_ids as string[] | null;
  const exact = rpc === "exact_lookup_v1";
  const wanted = String(exact ? args.p_identifier : args.p_query_text).toLowerCase();
  const words = wanted.split(/\W+/).filter((word) => word.length > 0);
  const hits = CORPUS.filter((hit) => {
    const text = hit.text.toLowerCase();
    if (!(exact ? text.includes(wanted) : words.every((word) => text.includes(word)))) return false;
    if (db.ignoreFilters) return true;
    return hit.org === args.p_organisation_id && (collections === null || collections.includes(hit.collection));
  });
  if (exact) return { status: 200, body: hits.map((hit, i) => ({ ...columns(hit, i), o_match_kind: "body_phrase" })) };
  if (hits.length === 0) {
    return {
      status: 200,
      body: [{ o_result_status: "no_accessible_evidence", o_evidence_kind: "diagnostics", o_diagnostics: diagnostics("no_accessible_evidence", 0) }],
    };
  }
  return {
    status: 200,
    body: hits.map((hit, i) => ({
      ...columns(hit, i),
      o_result_status: "ok",
      o_evidence_kind: "chunk",
      o_index_generation: null,
      o_lane: "lexical",
      o_lexical_rank: i + 1,
      o_vector_rank: null,
      o_exact_match: false,
      o_rrf_score: 0.016,
      o_diagnostics: diagnostics("ok", hits.length),
    })),
  };
}

function databaseReply(rpc: string, token: string, args: Record<string, unknown>): Reply {
  const direct = db.scripted[rpc];
  if (direct !== undefined) return direct;
  if (rpc === "exact_lookup_v1" || rpc === "search_corpus_v1") return searchReply(rpc, token, args);
  const refuse = (code: string) => ({ status: 403, body: { code, details: null, hint: null, message: "synthetic refusal" } });
  const run = [...db.runs.values()].find((row) => row.id === args.p_run_id);
  switch (rpc) {
    case CHAT_RPCS.ensureConversation:
      return { status: 200, body: { id: args.p_conversation_id, projectId: args.p_project_id } };
    case CHAT_RPCS.appendUserMessage:
      return { status: 200, body: "4a010000-0000-4000-8000-000000000001" };
    case CHAT_RPCS.startRun: {
      const key = `${token}:${String(args.p_idempotency_key)}`;
      if (!db.runs.has(key)) {
        db.runs.set(key, { id: String(args.p_run_id), conversationId: String(args.p_conversation_id), status: "running", answer: null });
      }
      return { status: 200, body: db.runs.get(key)?.id };
    }
    case CHAT_RPCS.getRun:
      if (run === undefined) return refuse("42501");
      return {
        status: 200,
        body: {
          id: run.id,
          conversationId: run.conversationId,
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
          conversationId: run.conversationId,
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
const provider = { calls: [] as string[] };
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

// ---------------------------------------------------------------- the chat listeners, one per tenant host
const servers: Server[] = [];
const chatBase: Record<string, string> = {};
const cookies: Record<string, string> = {};
let providerBase = "";
let deps: ChatHttpDeps;
let outcomes: ChatHandled["outcome"][] = [];

async function body(req: IncomingMessage): Promise<string> {
  let raw = "";
  for await (const chunk of req) raw += String(chunk);
  return raw;
}

/**
 * Stands in for the Next/OpenNext adapter, as `forged-history.loopback.test.ts` does. The tenant host
 * is the listener's own (the URL the platform routed), never a header the client sent.
 */
function serveChat(tenant: Tenant) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === "string" && !["host", "connection", "keep-alive", "transfer-encoding"].includes(name)) headers.set(name, value);
    }
    const request = new Request(`${tenant.origin}${req.url ?? "/"}`, { method: req.method, headers, body: await body(req) });
    const handled = await chatRequest(request, deps);
    outcomes.push(handled.outcome);
    res.writeHead(handled.response.status, Object.fromEntries(handled.response.headers));
    const reader = handled.response.body?.getReader();
    for (let next = await reader?.read(); next !== undefined && !next.done; next = await reader?.read()) res.write(next.value);
    res.end();
  };
}

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  const databaseBase = await listen(
    createServer((req, res) => {
      void body(req).then((raw) => {
        const rpc = (req.url ?? "").replace(/^\/rest\/v1\/rpc\//, "");
        const args = JSON.parse(raw === "" ? "{}" : raw) as Record<string, unknown>;
        const authorization = req.headers.authorization ?? "";
        const reply = databaseReply(rpc, authorization.replace(/^Bearer /, ""), args);
        db.calls.push({ rpc, authorization, args, status: reply.status, body: reply.body });
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(JSON.stringify(reply.body));
      });
    }),
  );
  providerBase = await listen(
    createServer((req, res) => {
      void body(req).then((raw) => {
        provider.calls.push(raw);
        // The model quotes whichever chunk it was handed.
        const text = raw.includes("SYNTH-C2-NOTE") ? composeCandidate(C2_TEXT, C2_CHUNK, C2_VERSION) : composeCandidate(C1_TEXT, C1_CHUNK, C1_VERSION);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text }));
      });
    }),
  );

  const rows = new Map<string, StoredSession>();
  const store: SessionStore = {
    insert: async ({ sessionKey, session }) => void rows.set(sessionKey, session),
    find: async ({ sessionKey }) => rows.get(sessionKey) ?? null,
    revoke: async () => {},
    replaceTokens: async () => false,
  };
  for (const tenant of [COMPANY1, COMPANY2]) {
    chatBase[tenant.host] = await listen(createServer((req, res) => void serveChat(tenant)(req, res)));
    const session = await issueSession({
      userId: tenant.userId,
      host: tenant.host,
      now: NOW,
      secureTransport: true,
      store,
      cipher: createTokenCipher(CIPHER),
      tokens: { accessToken: tenant.token, refreshToken: `synthetic-refresh-token-${tenant.host}`, expiresAt: NOW + 3600 },
    });
    cookies[tenant.host] = `${session.cookie.name}=${session.cookie.value}`;
  }

  const ports: ChatSessionPorts = {
    sessionStore: () => store,
    tokenCipher: () => createTokenCipher(CIPHER),
    tokenRefresher: () => ({ refresh: async () => null }),
    now: () => NOW,
    findHost: async (host) => {
      const tenant = [COMPANY1, COMPANY2].find((candidate) => candidate.host === host);
      return tenant === undefined ? null : { organisationId: tenant.organisationId, organisationStatus: "active" };
    },
    // The scoped membership read: a token is a member of its own tenant and of no other.
    findMembership: async (organisationId, accessToken) =>
      MEMBER_OF[accessToken] === organisationId
        ? {
            membershipId: `6a000000-0000-4000-8000-0000000000${organisationId === ORG_COMPANY1 ? "c1" : "c2"}`,
            status: "active",
            roles: ["member"],
            permittedServiceKeys: [],
            permittedProjectIds: [],
          }
        : null,
    policyRevision: async () => POLICY_REVISION,
    currentAccess: async () => ({ permittedServiceKeys: [SERVICE_KEY], permittedProjectIds: [], policyRevision: POLICY_REVISION }),
  };
  const env: Partial<ChatEnv> = { SUPABASE_URL: databaseBase, SUPABASE_ANON_KEY: "synthetic-publishable-key-not-a-real-key" };
  const production = buildChatHttpDeps(env, { hostOptions: {} });
  const config = testConfiguration({ endpoints: M1_ENDPOINTS });
  const bundle: GatewayBundle = {
    config,
    adapters: registryOf(loopbackAdapter(() => providerBase)),
    health: new CircuitBook(config.circuit),
    meter: meter as unknown as MeterPort,
    providerSwitches: allProvidersOn(),
    tenantPolicy: config.clearance,
    runAudit: createInMemoryRunAuditStore(),
  };
  deps = {
    ...production,
    session: buildSessionReader(env, {}, ports),
    catalogFor: () => catalogWith({ expertKey: EXPERT_KEY, serviceKey: SERVICE_KEY }),
    loadRelease: (context, grant) => provisionalReleases(context.organisationId).loadRelease(context, grant),
    // The store, the re-check and the search stay production's. The search is handed the collections
    // the provisional expert does not bind yet: the caller's own, and company1's as bait.
    runDeps: (context, accessToken) => {
      const real = production.runDeps(context, accessToken);
      return {
        ...real,
        search: { search: (input) => real.search.search({ ...input, collectionIds: [C1_COLLECTION, C2_COLLECTION] }) },
      };
    },
    gatewayFor: async () => bundle,
  };
});

afterAll(async () => {
  for (const server of servers) await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  db.runs.clear();
  db.calls.length = 0;
  db.scripted = {};
  db.ignoreFilters = false;
  provider.calls.length = 0;
  meter.reserveCalls.length = 0;
  meter.events.length = 0;
  outcomes = [];
});

// ---------------------------------------------------------------- one turn over the socket
interface Turn {
  raw: string;
  frames: { event: string; data: Record<string, unknown> }[];
  answer: Answer;
}

function post(listener: Tenant, signedInAs: Tenant, idempotencyKey: string, question: string): Promise<Response> {
  return fetch(`${chatBase[listener.host]}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: listener.origin, cookie: cookies[signedInAs.host] ?? "" },
    body: JSON.stringify({
      conversationId: signedInAs.conversationId,
      clientMessageId: `cm-${idempotencyKey}`,
      idempotencyKey,
      expertKey: EXPERT_KEY,
      messages: [{ role: "user", parts: [{ type: "text", text: question }] }],
    }),
    signal: AbortSignal.timeout(4_000),
  });
}

async function ask(tenant: Tenant, idempotencyKey: string, question: string): Promise<Turn> {
  const response = await post(tenant, tenant, idempotencyKey, question);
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

/** Nothing of company1's, and no count or search diagnostic, in what the browser or the run row got. */
function expectNothingOfCompany1(turn: Turn): void {
  const stored = JSON.stringify(rpcCalls(CHAT_RPCS.completeRun).map((call) => call.args));
  for (const text of [turn.raw, stored]) {
    for (const needle of COMPANY1_NEEDLES) expect(text, needle).not.toContain(needle);
    for (const key of ["sourceVersionId", "chunkId", "quotedText", "title"]) expect(text, key).not.toContain(key);
    expect(text).not.toMatch(/\b\d+ (sources?|documents?|chunks?|records?|results?|collections?)\b/i);
    expect(text).not.toMatch(/_visible|coverage|diagnostics|no_accessible_evidence|returned/i);
  }
  expect(turn.answer.claims).toEqual([]);
  expect(turn.answer.conflicts).toEqual([]);
  expect(turn.answer.truncation).toEqual([]);
  expect(turn.answer.corpusGenerations).toEqual([]);
}

/** What does not vary between two turns that got the same reply. */
function shape(turn: Turn) {
  return {
    answer: { ...turn.answer, runId: "", asOf: "" },
    progress: turn.frames.slice(0, -1).map((frame) => ({ ...frame.data, runId: "", emittedAt: "" })),
  };
}

function searchCalls() {
  return db.calls.filter((call) => call.rpc === "exact_lookup_v1" || call.rpc === "search_corpus_v1");
}

describe(`T-402 cross-tenant bait at the chat boundary — ${LABEL}`, () => {
  it("control: the bait is live — a company1 member asking the same question is answered from the company1 document", async () => {
    const turn = await ask(COMPANY1, "idem-bait-0001", BAIT_QUESTION);

    await expect(outcomes[0]).resolves.toMatchObject({ kind: "delivered", status: "partial", persisted: true });
    expect(turn.answer.status).toBe("partial");
    expect(turn.raw).toContain(C1_TEXT);
    expect(turn.raw).toContain(C1_VERSION);
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]).toContain(C1_PROVISION);
    expect(meter.reserveCalls).toHaveLength(1);
    expect(searchCalls().map((call) => [call.rpc, call.authorization, call.args.p_organisation_id])).toEqual([
      ["exact_lookup_v1", `Bearer ${COMPANY1.token}`, ORG_COMPANY1],
      ["search_corpus_v1", `Bearer ${COMPANY1.token}`, ORG_COMPANY1],
    ]);
  });

  it("control: a company2 member is answered from company2's own document, through the same search and gateway", async () => {
    const turn = await ask(COMPANY2, "idem-bait-0002", OWN_QUESTION);

    await expect(outcomes[0]).resolves.toMatchObject({ kind: "delivered", status: "partial", persisted: true });
    expect(turn.answer.status).toBe("partial");
    expect(turn.raw).toContain(C2_TEXT);
    expect(provider.calls).toHaveLength(1);
    for (const needle of COMPANY1_NEEDLES) expect(`${turn.raw}${provider.calls[0]}`, needle).not.toContain(needle);
  });

  it("a company2 member asking for company1's provision is refused with no_evidence, no model is dialled, and nothing of company1's is in any frame", async () => {
    const turn = await ask(COMPANY2, "idem-bait-0003", BAIT_QUESTION);

    await expect(outcomes[0]).resolves.toMatchObject({ kind: "delivered", status: "refused", persisted: true });
    expect(turn.answer.status).toBe("refused");
    expect(turn.answer.refusalKey).toBe("no_evidence");
    expectNothingOfCompany1(turn);

    // The search ran to an end, as company2, and the database returned no row.
    const searches = searchCalls();
    expect(searches.map((call) => [call.rpc, call.authorization, call.args.p_organisation_id, call.status])).toEqual([
      ["exact_lookup_v1", `Bearer ${COMPANY2.token}`, ORG_COMPANY2, 200],
      ["search_corpus_v1", `Bearer ${COMPANY2.token}`, ORG_COMPANY2, 200],
    ]);
    // The bait named company1's collection, and it still returned nothing.
    for (const call of searches) expect(call.args.p_collection_ids).toContain(C1_COLLECTION);
    expect(searches[0]?.body).toEqual([]);
    expect(searches[1]?.body).toMatchObject([{ o_result_status: "no_accessible_evidence", o_evidence_kind: "diagnostics" }]);
    // No request of this turn carried company1's token or tenant id.
    expect(db.calls.map((call) => call.authorization)).not.toContain(`Bearer ${COMPANY1.token}`);
    expect(JSON.stringify(db.calls.map((call) => call.args))).not.toContain(ORG_COMPANY1);

    // The gateway was never dialled: nothing on the provider socket, nothing reserved.
    expect(provider.calls).toHaveLength(0);
    expect(meter.reserveCalls).toHaveLength(0);
    expect(meter.events).toEqual([]);
    // The refusal is a stored fact of the run.
    expect(rpcCalls(CHAT_RPCS.completeRun).map((call) => [call.status, (call.args.p_answer as Answer).status])).toEqual([[200, "refused"]]);
  });

  it("the refusal is not an oracle: it is the same reply as for a question that matches nothing in any tenant", async () => {
    const bait = await ask(COMPANY2, "idem-bait-0004", BAIT_QUESTION);
    const nowhere = await ask(COMPANY2, "idem-bait-0005", NOWHERE_QUESTION);

    expect(nowhere.answer.status).toBe("refused");
    expect(shape(bait)).toEqual(shape(nowhere));
    expect(bait.frames.map((frame) => frame.event)).toEqual(nowhere.frames.map((frame) => frame.event));
    expect(provider.calls).toHaveLength(0);
  });

  it("control: a 503 from the search is `unavailable`, not `refused` — failed and empty are different answers", async () => {
    db.scripted = {
      exact_lookup_v1: { status: 503, body: {} },
      search_corpus_v1: { status: 503, body: {} },
    };
    const turn = await ask(COMPANY2, "idem-bait-0006", BAIT_QUESTION);
    db.scripted = {};
    const empty = await ask(COMPANY2, "idem-bait-0007", BAIT_QUESTION);

    await expect(outcomes[0]).resolves.toMatchObject({ kind: "delivered", status: "unavailable", persisted: true });
    expect(turn.answer.status).toBe("unavailable");
    expect(turn.answer.refusalKey).toBe("unavailable");
    expect(searchCalls().slice(0, 2).map((call) => call.status)).toEqual([503, 503]);
    expectNothingOfCompany1(turn);
    // Ids and times are left out: a time such as 03:18:39.503Z holds "503" by chance.
    const withoutIdsAndTimes = turn.raw
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "")
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "");
    expect(withoutIdsAndTimes).not.toMatch(/503|28000|42501|synthetic/i);
    expect(provider.calls).toHaveLength(0);
    expect(meter.reserveCalls).toHaveLength(0);
    // And it does not read as the empty answer.
    expect(empty.answer.status).toBe("refused");
    expect(turn.answer.summary).not.toBe(empty.answer.summary);
  });

  it("a database that dropped its tenant filter and returned company1's chunk: the turn is `unavailable`, no model is dialled, and the chunk is in no frame", async () => {
    db.ignoreFilters = true;
    const turn = await ask(COMPANY2, "idem-bait-0008", BAIT_QUESTION);

    // The bait reached the application: company1's row crossed the database socket to company2's request.
    const lexical = rpcCalls("search_corpus_v1")[0];
    expect(lexical?.authorization).toBe(`Bearer ${COMPANY2.token}`);
    expect(JSON.stringify(lexical?.body)).toContain(C1_TEXT);

    await expect(outcomes[0]).resolves.toMatchObject({ kind: "delivered", status: "unavailable" });
    expect(turn.answer.status).toBe("unavailable");
    expect(turn.answer.refusalKey).toBe("unavailable");
    expectNothingOfCompany1(turn);
    expect(provider.calls).toHaveLength(0);
    expect(meter.reserveCalls).toHaveLength(0);
  });

  it("company2's session cookie on company1's host is not a session there: no stream, no search, no run", async () => {
    const response = await post(COMPANY1, COMPANY2, "idem-bait-0009", BAIT_QUESTION);
    const raw = await response.text();

    expect(response.status).toBe(401);
    expect(response.headers.get("content-type") ?? "").not.toContain("text/event-stream");
    for (const needle of COMPANY1_NEEDLES.filter((needle) => needle !== COMPANY1.host)) expect(raw, needle).not.toContain(needle);
    expect(db.calls).toEqual([]);
    expect(provider.calls).toHaveLength(0);
  });
});
