import { describe, expect, it, vi } from "vitest";

import {
  CHUNK_ONE,
  CONVERSATION_ID,
  RUN_ID,
  RecordingStore,
  SOURCE_VERSION_PUBLIC,
  USER_ACCESS_TOKEN,
  catalogWith,
  contextFor,
  packOf,
  searchReturning,
  provisionalReleases,
} from "./chat-fixtures";
import type { TenantContext } from "@/contracts/tenant-context";
import type { EvidencePackEntry } from "@/platform/agents/compose";
import { createInMemoryRunAuditStore } from "@/platform/audit/run-audit";
import type { TenantFailureReason } from "@/platform/tenancy/resolve-tenant-context";
import type { ChatHttpDeps, ChatSessionRead } from "./http";
import { MAX_CHAT_BODY_BYTES, chatRequest } from "./http";
import type { ExpertCatalog } from "./deps";
import { STORE_MESSAGE } from "./store";
import { MAX_QUERY_CHARS } from "@/platform/retrieval/search-corpus";

/**
 * The HTTP surface (packet: "a client that posts `organisationId`, `userId`, `role` or `host` gets a
 * 400, and those keys never reach the run"). Every case here is checked twice: on the status the
 * employee gets, and on the count of store constructions — because a request that reached the store
 * has already cost a tenant lookup, a row, or a model call, and a malformed or unpermitted request
 * must cost none of that.
 *
 * The bodies are checked for what they must **not** contain: a SQLSTATE, a table name, a provider, a
 * model, an organisation id. A status code is allowed to be coarse; an error body is not allowed to
 * be a diagnosis (plan §8.2, `SAFE_FAILURE_MESSAGE`).
 */

const KEY = "gpr-field-officer";
const GRANT = { expertKey: KEY, serviceKey: "uav-compliance" };
const QUESTION = "Was grid four surveyed twice?";
/** `ChatRequest.message.text`'s limit, written out so a change to the contract is noticed here. */
const MAX_QUESTION_CHARS = 32_000;

function asking(text: string) {
  return body({ messages: [{ role: "user", parts: [{ type: "text", text }] }] });
}

function body(overrides: Record<string, unknown> = {}) {
  return {
    conversationId: CONVERSATION_ID,
    clientMessageId: "cm-0001",
    idempotencyKey: "idem-0001",
    expertKey: KEY,
    messages: [{ role: "user", parts: [{ type: "text", text: QUESTION }] }],
    ...overrides,
  };
}

function post(
  payload: unknown,
  init: { headers?: Record<string, string | null>; url?: string } = {},
): Request {
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
  const headers = new Headers();
  const incoming = init.headers ?? {};
  if (!("content-type" in incoming)) headers.set("content-type", "application/json");
  if (!("origin" in incoming)) headers.set("origin", "https://company1.terraoi.app");
  for (const [key, value] of Object.entries(incoming)) {
    if (value === null) continue;
    headers.set(key, value);
  }
  return new Request(init.url ?? "https://company1.terraoi.app/api/chat", {
    method: "POST",
    body: raw,
    headers,
  });
}

/** Everything one request exposes to a test: what the employee sees, and what it cost. */
interface AskResult {
  text: string;
  status: number;
  json: Record<string, string>;
  outcome: unknown;
  refusedFrames: number;
  /** How many times the handler built per-request run deps: 0 for any request it refused. */
  runDepsCalls: () => number;
}

interface HttpHarness {
  deps: ChatHttpDeps;
  store: RecordingStore;
  runDepsCalls: () => number;
  ask: (
    payload: unknown,
    init?: { headers?: Record<string, string | null>; url?: string },
  ) => Promise<AskResult>;
  /** How many times `session` was dialled — origin/content-type refusals must leave this at 0. */
  sessionCalls: () => number;
  /** The context each per-request gateway was built for. */
  gateways: TenantContext[];
  /** Whom each per-request catalog was built for. */
  catalogs: { organisationId: string; accessToken: string | null }[];
}

function httpHarness(
  options: {
    session?: () => Promise<ChatSessionRead>;
    catalog?: ExpertCatalog;
    store?: RecordingStore;
    gatewayFor?: ChatHttpDeps["gatewayFor"];
    packs?: EvidencePackEntry[];
  } = {},
): HttpHarness {
  const store = options.store ?? new RecordingStore();
  let built = 0;
  let sessions = 0;
  const catalogs: { organisationId: string; accessToken: string | null }[] = [];
  const gateways: TenantContext[] = [];
  const sessionImpl: ChatHttpDeps["session"] =
    options.session ??
    (async () => ({ ok: true as const, context: contextFor(), accessToken: USER_ACCESS_TOKEN }));
  const deps: ChatHttpDeps = {
    session: async (request) => {
      sessions += 1;
      return sessionImpl(request);
    },
    catalogFor: (context, accessToken) => {
      catalogs.push({ organisationId: context.organisationId, accessToken });
      return options.catalog ?? catalogWith(GRANT);
    },
    loadRelease: provisionalReleases().loadRelease,
    gatewayFor: async (context) => {
      gateways.push(context);
      return options.gatewayFor === undefined ? null : options.gatewayFor(context);
    },
    gatewayTimeoutMs: 20,
    runDeps: () => {
      built += 1;
      return {
        store,
        search: searchReturning(options.packs === undefined ? { packs: [] } : { packs: options.packs, diagnostics: "ok" }),
        runAudit: createInMemoryRunAuditStore(),
        // The run starts under revision 1 (`contextFor`) and nothing changes mid-run.
        recheck: async () => ({ policyRevision: 1, tenantOn: true }),
      };
    },
  };
  return {
    deps,
    store,
    runDepsCalls: () => built,
    sessionCalls: () => sessions,
    gateways,
    catalogs,
    ask: async (payload: unknown, init) => {
      const handled = await chatRequest(post(payload, init), deps);
      const text = await handled.response.text();
      const outcome = await handled.outcome;
      const json = text.length > 0 && handled.response.headers.get("content-type")?.includes("json")
        ? (JSON.parse(text) as Record<string, string>)
        : {};
      return {
        text,
        status: handled.response.status,
        json,
        outcome,
        refusedFrames: handled.refusedFrames(),
        // Read from the same closure the deps were built in: a refusal that built no store never got
        // as far as a credential, a row or a provider.
        runDepsCalls: () => built,
      };
    },
  };
}

describe("exact Origin and JSON content-type before any session or run (Round-1 B1)", () => {
  it("missing Origin is 403 with zero session and runDeps calls", async () => {
    const h = httpHarness();
    const result = await h.ask(body(), { headers: { origin: null } });
    expect(result.status).toBe(403);
    expect(result.json.error).toBe("origin_mismatch");
    expect(h.sessionCalls()).toBe(0);
    expect(result.runDepsCalls()).toBe(0);
  });

  it("a foreign Origin is 403 with zero session and runDeps calls", async () => {
    const h = httpHarness();
    const result = await h.ask(body(), { headers: { origin: "https://evil.example" } });
    expect(result.status).toBe(403);
    expect(result.json.error).toBe("origin_mismatch");
    expect(h.sessionCalls()).toBe(0);
    expect(result.runDepsCalls()).toBe(0);
  });

  it("a sibling-tenant Origin is 403 with zero session and runDeps calls", async () => {
    const h = httpHarness();
    const result = await h.ask(body(), { headers: { origin: "https://company2.terraoi.app" } });
    expect(result.status).toBe(403);
    expect(result.json.error).toBe("origin_mismatch");
    expect(h.sessionCalls()).toBe(0);
    expect(result.runDepsCalls()).toBe(0);
  });

  it("text/plain is 415 before the body is treated as a chat envelope", async () => {
    const h = httpHarness();
    const result = await h.ask(body(), { headers: { "content-type": "text/plain" } });
    expect(result.status).toBe(415);
    expect(result.json.error).toBe("unsupported_media_type");
    expect(h.sessionCalls()).toBe(0);
    expect(result.runDepsCalls()).toBe(0);
  });
});

describe("a posted identity is refused before anything happens", () => {
  const FORGED: Array<Record<string, unknown>> = [
    { organisationId: "11111111-1111-4111-8111-111111111111" },
    { userId: "00000000-0000-4000-8000-0000000000a2" },
    { role: "admin" },
    { host: "company2.terraoi.app" },
    { membershipId: "6a000000-0000-4000-8000-000000000001" },
    { policyRevision: 99 },
  ];

  for (const forged of FORGED) {
    const key = Object.keys(forged)[0] as string;
    it(`400s a body carrying ${key}, and builds no store for it`, async () => {
      const h = httpHarness();
      const result = await h.ask(body(forged));
      expect(result.status).toBe(400);
      expect(result.json.error).toBe("invalid_envelope");
      expect(result.runDepsCalls()).toBe(0);
      expect(h.store.calls).toEqual([]);
      // The value the client tried to smuggle is not echoed back.
      expect(result.text).not.toContain(String(Object.values(forged)[0]));
    });
  }

  it("400s a body that is not JSON, and 413 one that is too large", async () => {
    const h = httpHarness();
    expect((await h.ask("{ not json")).status).toBe(400);
    const oversized = await h.ask(body({ messages: [{ role: "user", parts: [{ type: "text", text: "x".repeat(MAX_CHAT_BODY_BYTES + 10) }] }] }));
    expect(oversized.status).toBe(413);
    expect(oversized.runDepsCalls()).toBe(0);
  });

  // The contract counts characters and the cap counts bytes, so each case fills every character the
  // contract allows with one that costs more than a byte on the wire. Search takes less than the
  // contract does (#681), so such a question is refused for its length, never as an oversized body.
  it.each([
    ["a three-byte script", "\u6d4b", 3],
    ["characters JSON escapes to two bytes", '"', 2],
    ["characters JSON escapes to six bytes", "\u0001", 6],
  ])("reads the contract's longest question in %s, and refuses it as too long for search", async (_label, character, bytesEach) => {
    const question = character.repeat(MAX_QUESTION_CHARS);
    const payload = asking(question);
    expect(new TextEncoder().encode(JSON.stringify(payload)).length).toBeGreaterThan(MAX_QUESTION_CHARS * bytesEach);

    const h = httpHarness();
    const result = await h.ask(payload);
    expect(result.status).toBe(400);
    expect(result.json.error).toBe("question_too_long");
    expect(result.runDepsCalls()).toBe(0);
    // The longest question search takes, in the same script, is asked.
    const accepted = await h.ask(asking(character.repeat(MAX_QUERY_CHARS)));
    expect(accepted.status).toBe(200);
    expect(accepted.runDepsCalls()).toBe(1);
  });

  describe("a question longer than search accepts (#681)", () => {
    it("asks one of exactly 2,000 characters, and stores it whole", async () => {
      const h = httpHarness();
      const question = "x".repeat(2000);
      const result = await h.ask(asking(question));
      expect(result.status).toBe(200);
      expect(JSON.stringify(h.store.calls)).toContain(question);
    });

    it("400s one of 2,001 with the ruled message, before any session, conversation, message or run", async () => {
      const h = httpHarness();
      const result = await h.ask(asking("x".repeat(2001)));
      expect(result.status).toBe(400);
      expect(result.json).toEqual({
        error: "question_too_long",
        message: "Your question is too long. Shorten it to 2,000 characters or fewer.",
      });
      expect(h.sessionCalls()).toBe(0);
      expect(result.runDepsCalls()).toBe(0);
      expect(h.store.calls).toEqual([]);
    });

    it("counts as search does: the trimmed text, in UTF-16 units, over every text part", async () => {
      const h = httpHarness();
      expect((await h.ask(asking(` \n${"x".repeat(2000)}\n `))).status).toBe(200);
      // An emoji is two units to search's own check, although the database counts it as one.
      expect((await h.ask(asking("\u{1F600}".repeat(1000)))).status).toBe(200);
      expect((await h.ask(asking("\u{1F600}".repeat(1001)))).json.error).toBe("question_too_long");
      const halves = ["x".repeat(1000), "x".repeat(1000)].map((text) => ({ type: "text", text }));
      // The two parts are joined with a line break, which makes 2,001.
      expect((await h.ask(body({ messages: [{ role: "user", parts: halves }] }))).json.error).toBe("question_too_long");
    });
  });

  it("413s a body one byte over the cap, and accepts one exactly at it", async () => {
    const atCap = JSON.stringify(body()).padEnd(MAX_CHAT_BODY_BYTES, " ");
    const h = httpHarness();
    const over = await h.ask(`${atCap} `);
    expect(over.status).toBe(413);
    expect(h.sessionCalls()).toBe(0);
    expect(over.runDepsCalls()).toBe(0);
    expect((await h.ask(atCap)).status).toBe(200);
  });

  it("400s a question containing U+0000 as invalid input, and writes nothing for it", async () => {
    const h = httpHarness();
    const result = await h.ask(body({ messages: [{ role: "user", parts: [{ type: "text", text: "Which grid\u0000 was surveyed twice?" }] }] }));
    expect(result.status).toBe(400);
    expect(result.json.error).toBe("invalid_question");
    expect(result.runDepsCalls()).toBe(0);
    expect(h.store.calls).toEqual([]);
  });

  it("400s a question sent with an attachment, before any session, run or write", async () => {
    const harness = httpHarness();
    const result = await harness.ask(body({ attachmentIds: ["att-do-not-echo-0001"] }));
    expect(result.status).toBe(400);
    expect(result.json.error).toBe("invalid_question");
    expect(result.text).not.toContain("att-do-not-echo");
    expect(harness.sessionCalls()).toBe(0);
    expect(result.runDepsCalls()).toBe(0);
  });

  it("400s a body with no question in it", async () => {
    const h = httpHarness();
    const result = await h.ask(body({ messages: [{ role: "assistant", parts: [{ type: "text", text: "talking for the user" }] }] }));
    expect(result.status).toBe(400);
    expect(result.json.error).toBe("no_user_message");
  });
});

describe("tenancy and session come from the request, not the body", () => {
  const sessionCases: Array<{ reason: TenantFailureReason; status: number; message: string }> = [
    { reason: "no_session", status: 401, message: "Please sign in to continue." },
    { reason: "not_a_member", status: 403, message: "You do not have access to this workspace." },
    { reason: "membership_not_active", status: 403, message: "Your access to this workspace has ended." },
    { reason: "unknown_host", status: 404, message: "This address is not recognized." },
    { reason: "tenant_not_live", status: 409, message: "This workspace is not available right now." },
    { reason: "backend_failure", status: 503, message: "The service is temporarily unavailable. Please try again." },
  ];

  for (const testCase of sessionCases) {
    it(`${testCase.reason} answers ${testCase.status} with a safe sentence`, async () => {
      const h = httpHarness({ session: async () => ({ ok: false, reason: testCase.reason }) });
      const result = await h.ask(body());
      expect(result.status).toBe(testCase.status);
      expect(result.json.message).toBe(testCase.message);
      expect(result.runDepsCalls()).toBe(0);
    });
  }

  it("an expired or forged session is a sign-in prompt on a live tenant, never an empty answer", async () => {
    const h = httpHarness({ session: async () => ({ ok: false, reason: "no_session" }) });
    const result = await h.ask(body());
    expect(result.status).toBe(401);
    expect(h.store.calls).toEqual([]);
  });
});

describe("the per-request catalog (#297 D-2)", () => {
  it("is built once per request, after the session, with that session's context and token", async () => {
    const h = httpHarness();
    expect((await h.ask(body())).status).toBe(200);
    expect(h.catalogs).toEqual([{ organisationId: contextFor().organisationId, accessToken: USER_ACCESS_TOKEN }]);
  });

  it("is never built for a request without a session or a readable envelope", async () => {
    const signedOut = httpHarness({ session: async () => ({ ok: false, reason: "no_session" }) });
    await signedOut.ask(body());
    const malformed = httpHarness();
    await malformed.ask(body({ organisationId: "11111111-1111-4111-8111-111111111111" }));
    expect([...signedOut.catalogs, ...malformed.catalogs]).toEqual([]);
  });

  it("an error that is not a catalog failure is not turned into a 503", async () => {
    const h = httpHarness({ catalog: { grants: async () => Promise.reject(new Error("synthetic bug")) } });
    await expect(h.ask(body())).rejects.toThrow("synthetic bug");
  });
});

describe("the per-request gateway (#297 D-12)", () => {
  const packs = [packOf(CHUNK_ONE, SOURCE_VERSION_PUBLIC, "Synthetic site note: grid four.", "internal")];

  it("is built once for a turn that runs, for the session's own context", async () => {
    const h = httpHarness();
    expect((await h.ask(body())).status).toBe(200);
    expect(h.gateways).toEqual([contextFor()]);
  });

  it("is never built for a suspended member, an expert that is not permitted, or a replayed run (#605)", async () => {
    const suspended = httpHarness({ session: async () => ({ ok: false, reason: "membership_not_active" }) });
    expect(await suspended.ask(body())).toMatchObject({ status: 403, json: { error: "membership_not_active" } });
    const notPermitted = httpHarness({ catalog: catalogWith() });
    expect((await notPermitted.ask(body())).status).toBe(403);
    const store = new RecordingStore();
    store.answers.startRun = { ok: true, value: RUN_ID };
    const replay = httpHarness({ store });
    expect((await replay.ask(body())).status).toBe(200);
    expect([suspended, notPermitted, replay].map((h) => h.gateways)).toEqual([[], [], []]);
  });

  it.each<[string, NonNullable<ChatHttpDeps["gatewayFor"]>]>([
    ["cannot be built", async () => null],
    ["fails to build", async () => Promise.reject(new Error("sentinel-connection-detail"))],
    ["never finishes building", () => new Promise(() => undefined)],
  ])("one that %s gives the stored unavailable template, and nothing of the fault travels", async (_label, gatewayFor) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const h = httpHarness({ gatewayFor, packs });
      const result = await h.ask(body());
      expect(result.status).toBe(200);
      expect(result.outcome).toMatchObject({ kind: "delivered", status: "unavailable", persisted: true });
      expect(h.store.completed).toEqual([expect.objectContaining({ status: "unavailable", claims: [] })]);
      expect(result.text + JSON.stringify(logged.mock.calls)).not.toContain("sentinel");
    } finally {
      logged.mockRestore();
    }
  });
});

describe("an expert the employee may not use", () => {
  it("403s before the stream opens, and says nothing about which experts exist", async () => {
    const h = httpHarness({ catalog: catalogWith({ expertKey: "some-other-expert", serviceKey: "uav-compliance" }) });
    const result = await h.ask(body());
    expect(result.status).toBe(403);
    expect(result.json.error).toBe("expert_not_permitted");
    expect(result.text).not.toContain("some-other-expert");
    expect(result.runDepsCalls()).toBe(0);
  });

  it("a projectId outside the member's permitted projects is out of scope (#16 N5)", async () => {
    const h = httpHarness({
      session: async () => ({ ok: true as const, context: contextFor({ permittedProjectIds: [] }), accessToken: USER_ACCESS_TOKEN }),
    });
    const result = await h.ask(body({ projectId: "41000000-0000-4000-8000-000000000001" }));
    expect(result.status).toBe(403);
    expect(result.json.error).toBe("out_of_scope");
    expect(result.text).not.toContain("41000000");
    expect(result.runDepsCalls()).toBe(0);
  });

  it("a follow-up without a project is out of scope when the stored one is no longer permitted (#680)", async () => {
    const store = new RecordingStore();
    store.answers.ensureConversation = { ok: true, value: { id: CONVERSATION_ID, projectId: "41000000-0000-4000-8000-000000000001" } };
    const h = httpHarness({
      store,
      session: async () => ({ ok: true as const, context: contextFor({ permittedProjectIds: [] }), accessToken: USER_ACCESS_TOKEN }),
    });
    const result = await h.ask(body());
    expect(result.status).toBe(403);
    expect(result.json).toEqual({ error: "out_of_scope", message: "That question is outside what this assistant covers for you." });
    expect(store.calls.map((call) => call.name)).toEqual(["ensureConversation"]);
  });

  it("a member with no permitted services cannot ask at all (fail closed, #175)", async () => {
    const h = httpHarness({
      session: async () => ({ ok: true as const, context: contextFor({ permittedServiceKeys: [] }), accessToken: USER_ACCESS_TOKEN }),
    });
    const result = await h.ask(body());
    expect(result.status).toBe(403);
    expect(result.json.error).toBe("out_of_scope");
  });
});

describe("the stream itself", () => {
  it("200s as an event stream: progress frames, one final answer, nothing refused", async () => {
    const h = httpHarness();
    const handled = await chatRequest(post(body()), h.deps);
    expect(handled.response.status).toBe(200);
    expect(handled.response.headers.get("content-type")).toContain("text/event-stream");
    expect(handled.response.headers.get("cache-control")).toContain("no-store");

    const text = await handled.response.text();
    const outcome = await handled.outcome;

    const records = text.split("\n\n").filter((block) => block.length > 0);
    expect(records.at(-1)?.startsWith("event: answer")).toBe(true);
    expect(records.slice(0, -1).every((block) => block.startsWith("event: progress"))).toBe(true);
    expect(handled.refusedFrames()).toBe(0);

    // The question, the run and the refusal were all written before the answer frame was sent.
    expect(h.store.calls.map((call) => call.name)).toEqual([
      "ensureConversation",
      "appendUserMessage",
      "startRun",
      "getRun",
      "completeRun",
    ]);
    expect(h.store.completed[0]?.status).toBe("refused");
    expect(outcome).toMatchObject({ kind: "delivered", status: "refused", persisted: true });
  });

  it("no frame and no error body names a provider, a model, a table or a SQLSTATE", async () => {
    const store = new RecordingStore();
    store.answers.completeRun = { ok: false, kind: "refused", detail: "chat_complete_run_v1:42501" };
    const h = httpHarness({ store });
    const handled = await chatRequest(post(body()), h.deps);
    const text = await handled.response.text();

    for (const needle of ["chat_complete_run_v1", "agent_runs", "42501", "28000", "claude", "local_box", "hosted-gamma", "p_organisation_id"]) {
      expect(text).not.toContain(needle);
    }
    // The write was refused, so what the employee gets is the expert's published unavailable
    // sentence — claim-free by construction — and never the answer that could not be audited.
    const frame = recordsOf(text).at(-1) ?? "";
    expect(frame).toContain("could not answer just now");
    // Empty for a reason, not empty by accident: the withheld claims never left the server.
    expect(frame).toContain('"claims":[]');
  });

  it("a store refusal before the first frame is a 403 before any stream opens (#459)", async () => {
    const store = new RecordingStore();
    store.answers.startRun = { ok: false, kind: "refused", detail: "chat_start_run_v1:42501" };
    const h = httpHarness({ store });
    const handled = await chatRequest(post(body()), h.deps);
    const text = await handled.response.text();
    const outcome = await handled.outcome;
    expect(handled.response.status).toBe(403);
    expect(handled.response.headers.get("content-type")).toContain("application/json");
    expect(JSON.parse(text)).toEqual({ error: "refused", message: STORE_MESSAGE.refused });
    expect(text).not.toContain("event:");
    expect(outcome).toMatchObject({ kind: "store_failure", stage: "run", failure: "refused" });
    // The refused step was the last one dialled: no completeRun, no half-written answer.
    expect(store.calls.map((call) => call.name)).toEqual(["ensureConversation", "appendUserMessage", "startRun"]);
  });

  it.each([
    ["ensureConversation", "membership", "chat_ensure_conversation_v1:28000", 401, "conversation"],
    ["ensureConversation", "refused", "chat_ensure_conversation_v1:42501", 403, "conversation"],
    ["appendUserMessage", "backend", "chat_append_user_message_v1:XX000", 503, "question"],
    ["getRun", "not_configured", "chat_get_run_v1:unbound", 503, "resume"],
  ] as const)("a pre-stream %s %s failure is a %i JSON body, not a stream", async (step, failure, detail, status, stage) => {
    const store = new RecordingStore();
    store.answers[step] = { ok: false, kind: failure, detail };
    const h = httpHarness({ store });
    const handled = await chatRequest(post(body()), h.deps);
    const text = await handled.response.text();
    expect(handled.response.status).toBe(status);
    expect(handled.response.headers.get("content-type")).toContain("application/json");
    expect(handled.response.headers.get("content-type")).not.toContain("text/event-stream");
    expect(JSON.parse(text)).toEqual({ error: failure, message: STORE_MESSAGE[failure] });
    expect(text).not.toContain("event:");
    // The body is one safe sentence: no SQLSTATE, no RPC name, no detail string.
    for (const needle of [detail, "chat_", "42501", "28000", "XX000"]) expect(text).not.toContain(needle);
    expect(await handled.outcome).toMatchObject({ kind: "store_failure", stage, failure, detail });
    expect(handled.refusedFrames()).toBe(0);
  });

  it("the waitUntil hook is offered the run, so a Worker cannot cut it mid-write", async () => {
    let awaited = 0;
    const deps: ChatHttpDeps = {
      ...httpHarness().deps,
      waitUntil: () => {
        awaited += 1;
      },
    };
    const handled = await chatRequest(post(body()), deps);
    await handled.response.text();
    await handled.outcome;
    expect(awaited).toBe(1);
  });
});

function recordsOf(text: string): string[] {
  return text.split("\n\n").filter((block) => block.length > 0);
}

const CHUNK = 1024;

/**
 * A request whose body arrives in `CHUNK`-byte pieces with no length the handler can trust, and
 * whose source records how many bytes were pulled and whether the reader cancelled it. The same
 * shape `feedback-http.test.ts` uses for the feedback route.
 */
function streamed(
  text: string,
  headers: Record<string, string> = {},
  options: { failAfter?: number } = {},
): { request: Request; pulled: () => number; cancelled: () => boolean } {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (options.failAfter !== undefined && offset >= options.failAfter) {
        controller.error(new Error("connection reset"));
        return;
      }
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + CHUNK));
      offset += CHUNK;
    },
    cancel() {
      cancelled = true;
    },
  });
  const request = new Request("https://company1.terraoi.app/api/chat", {
    method: "POST",
    headers: { origin: "https://company1.terraoi.app", "content-type": "application/json", ...headers },
    body: stream,
    duplex: "half",
  } as RequestInit);
  return { request, pulled: () => Math.min(offset, bytes.byteLength), cancelled: () => cancelled };
}

describe("POST /api/chat reads its body up to the cap and no further", () => {
  const envelope = JSON.stringify(body());

  for (const [label, headers] of [
    ["no Content-Length", {}],
    ["a Content-Length that understates it", { "content-length": "16" }],
  ] as const) {
    it(`a streamed body over the cap with ${label} is 413, and the stream is cancelled, not read in full`, async () => {
      const h = httpHarness();
      const sent = streamed(envelope + " ".repeat(MAX_CHAT_BODY_BYTES + 64 * CHUNK), headers);
      const handled = await chatRequest(sent.request, h.deps);
      expect(handled.response.status).toBe(413);
      expect(await handled.response.json()).toEqual({
        error: "invalid_envelope",
        message: "That request was not understood.",
      });
      expect(await handled.outcome).toEqual({ kind: "refused_request", status: 413, reason: "oversized_body" });
      expect(h.sessionCalls()).toBe(0);
      expect(h.runDepsCalls()).toBe(0);
      expect(sent.cancelled()).toBe(true);
      expect(sent.pulled()).toBeLessThanOrEqual(MAX_CHAT_BODY_BYTES + 2 * CHUNK);
    });
  }

  it("a streamed body of exactly the cap with no Content-Length is accepted", async () => {
    const h = httpHarness();
    const sent = streamed(envelope + " ".repeat(MAX_CHAT_BODY_BYTES - envelope.length));
    const handled = await chatRequest(sent.request, h.deps);
    expect(handled.response.status).toBe(200);
    await handled.response.text();
    await handled.outcome;
    expect(h.runDepsCalls()).toBe(1);
    expect(sent.cancelled()).toBe(false);
  });

  it("a body stream that fails mid-read is 400, with no session lookup", async () => {
    const h = httpHarness();
    const sent = streamed(envelope + " ".repeat(4 * CHUNK), {}, { failAfter: 2 * CHUNK });
    const handled = await chatRequest(sent.request, h.deps);
    expect(handled.response.status).toBe(400);
    expect(await handled.response.json()).toEqual({
      error: "invalid_envelope",
      message: "That request was not understood.",
    });
    expect(h.sessionCalls()).toBe(0);
    expect(h.runDepsCalls()).toBe(0);
  });
});
