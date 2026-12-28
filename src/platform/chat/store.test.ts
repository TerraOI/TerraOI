import { describe, expect, it } from "vitest";

import { withTenantRpc } from "@/platform/tenancy/tenant-rpc";

import { answeredFixture, contextFor, ORG_COMPANY1, ORG_COMPANY2, refusedAnswer, RUN_ID, USER_ACCESS_TOKEN } from "./chat-fixtures";
import { CHAT_RPCS, createChatStore, type StoreFailure } from "./store";

/**
 * The transport tests for the chat store. What they are really guarding is that this module cannot
 * choose a tenant, cannot choose an actor, and cannot report a database refusal as "no rows" — the
 * three ways a persistence layer quietly becomes an authorization layer.
 *
 * pgTAP `035` is where the SQL's own decisions are pinned; nothing here repeats a policy claim. These
 * cases read the wire: one request per call, one user credential beside the publishable key (#366
 * ruling, FAQ-0027), one tenant argument, and the failure vocabulary on the way back.
 */

const BASE = "https://synthetic-project.example";
// Synthetic, never a real key: stands for the project's publishable key (#366 ruling, FAQ-0027).
const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";

interface Recorded {
  url: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

function recordingFetch(responses: Array<{ status: number; body: string }>) {
  const calls: Recorded[] = [];
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({
      url,
      body: JSON.parse(String(init?.body ?? "null")) as Record<string, unknown>,
      headers: init?.headers as Record<string, string>,
    });
    const next = responses[calls.length - 1] ?? { status: 200, body: "null" };
    return new Response(next.body, { status: next.status, headers: { "content-type": "application/json" } });
  };
  return { calls, fetchImpl };
}

function storeFor(responses: Array<{ status: number; body: string }>, accessToken: string | null = USER_ACCESS_TOKEN) {
  const transport = recordingFetch(responses);
  const store = createChatStore({ accessToken }, { postgrestBaseUrl: BASE, publishableKey: PUBLISHABLE_KEY, fetchImpl: transport.fetchImpl });
  return { store, transport };
}

const context = contextFor();

describe("one call, one RPC, one tenant argument", () => {
  it("dials exactly the named function and nothing else", async () => {
    const { store, transport } = storeFor([{ status: 200, body: JSON.stringify(RUN_ID) }]);
    const result = await store.startRun(context, {
      runId: RUN_ID,
      conversationId: "4a000000-0000-4000-8000-000000000001",
      idempotencyKey: "idem-0001",
      expertKey: "gpr-field-officer",
      userMessageId: "4a010000-0000-4000-8000-000000000001",
      dataClass: "internal",
    });

    expect(result.ok).toBe(true);
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]?.url).toBe(`${BASE}/rpc/chat_start_run_v1`);
    expect(transport.calls[0]?.body).toEqual({
      p_run_id: RUN_ID,
      p_conversation_id: "4a000000-0000-4000-8000-000000000001",
      p_idempotency_key: "idem-0001",
      p_expert_key: "gpr-field-officer",
      p_user_message_id: "4a010000-0000-4000-8000-000000000001",
      p_data_class: "internal",
      // The context's organisation, supplied by the helper and by nobody else (FAQ-0011, #163).
      p_organisation_id: ORG_COMPANY1,
    });
  });

  it("carries the signed-in user's own access token and the configured publishable key, nothing privileged", async () => {
    const { store, transport } = storeFor([{ status: 200, body: JSON.stringify(RUN_ID) }]);
    await store.getRun(context, { runId: RUN_ID });
    const headers = transport.calls[0]?.headers ?? {};
    expect(headers.authorization).toBe(`Bearer ${USER_ACCESS_TOKEN}`);
    // `apikey` is the configured publishable key the hosted gateway admits on (#366 ruling, FAQ-0027);
    // this module adds no header of its own (ADR-0003 §7), and nothing privileged- or secret-key-shaped
    // rides along. The order is `withTenantRpc`'s insertion order.
    expect(headers.apikey).toBe(PUBLISHABLE_KEY);
    expect(Object.keys(headers)).toEqual(["accept", "content-type", "apikey", "authorization"]);
    const wire = `${JSON.stringify(headers)}\n${JSON.stringify(transport.calls[0]?.body)}`;
    expect(wire).not.toMatch(/service[_-]?role|sb_secret_/i);
  });

  it("names no user parameter on any call: the actor comes from the bearer, not from a field", async () => {
    const { store, transport } = storeFor([
      { status: 200, body: JSON.stringify({ id: "4a000000-0000-4000-8000-000000000001", projectId: null }) },
      { status: 200, body: JSON.stringify("4a010000-0000-4000-8000-000000000001") },
    ]);
    await store.ensureConversation(context, {
      conversationId: "4a000000-0000-4000-8000-000000000001",
      expertKey: "gpr-field-officer",
      projectId: null,
    });
    await store.appendUserMessage(context, {
      conversationId: "4a000000-0000-4000-8000-000000000001",
      clientMessageId: "cm-0001",
      bodyText: "Which grid was surveyed twice?",
      dataClass: "internal",
    });
    for (const call of transport.calls) {
      const keys = Object.keys(call.body);
      expect(keys.filter((key) => key.includes("user"))).toEqual([]);
      expect(keys).toContain("p_organisation_id");
    }
  });

  it("ensureConversation gives the stored project, and an answer that does not state one is a failure (#680)", async () => {
    const id = "4a000000-0000-4000-8000-000000000001";
    const projectId = "41000000-0000-4000-8000-000000000001";
    // The last two are what an older database would say: a bare id, and a row with no project field.
    const { store } = storeFor([{ id, projectId }, { id, projectId: null }, id, { id }].map((body) => ({ status: 200, body: JSON.stringify(body) })));
    const ensure = () => store.ensureConversation(context, { conversationId: id, expertKey: "gpr-field-officer", projectId: null });
    expect(await ensure()).toEqual({ ok: true, value: { id, projectId } });
    expect(await ensure()).toEqual({ ok: true, value: { id, projectId: null } });
    const unknown = { ok: false, kind: "backend", detail: "chat_ensure_conversation_v2:unparsable" };
    expect(await ensure()).toEqual(unknown);
    expect(await ensure()).toEqual(unknown);
  });

  it("the seven methods dial the seven chat RPCs, and no other name", async () => {
    const uuid = "4a000000-0000-4000-8000-000000000001";
    const { store, transport } = storeFor([
      { status: 200, body: JSON.stringify({ id: uuid, projectId: null }) },
      { status: 200, body: JSON.stringify(uuid) },
      { status: 200, body: JSON.stringify(uuid) },
      {
        status: 200,
        body: JSON.stringify({
          runId: RUN_ID,
          conversationId: uuid,
          messageId: uuid,
          status: "answered",
          dataClass: "client_confidential",
          completedAt: "2026-11-13 09:00:00+00",
        }),
      },
      {
        status: 200,
        body: JSON.stringify({
          id: RUN_ID,
          conversationId: uuid,
          status: "answered",
          answerStatus: "answered",
          dataClass: "internal",
          policyRevision: 1,
          expertKey: "gpr-field-officer",
          expertVersions: ["gpr-field-officer@provisional-v0-unevaluated"],
          corpusGenerations: [],
          asOf: "2026-11-13 09:00:00+00",
          answer: answeredFixture(RUN_ID),
          startedAt: "2026-11-13 09:00:00+00",
          completedAt: "2026-11-13 09:00:00+00",
        }),
      },
      {
        status: 200,
        body: JSON.stringify({
          conversation: {
            id: uuid,
            expertKey: "gpr-field-officer",
            projectId: null,
            status: "open",
            createdAt: "2026-11-13 09:00:00+00",
            lastActivityAt: "2026-11-13 09:00:00+00",
          },
          messages: [],
        }),
      },
      {
        status: 200,
        body: JSON.stringify({
          conversations: [
            {
              id: uuid,
              expertKey: "gpr-field-officer",
              projectId: null,
              status: "open",
              createdAt: "2026-11-13 09:00:00+00",
              lastActivityAt: "2026-11-13 09:00:00+00",
            },
          ],
        }),
      },
    ]);

    await store.ensureConversation(context, { conversationId: uuid, expertKey: "gpr-field-officer", projectId: null });
    await store.appendUserMessage(context, {
      conversationId: uuid,
      clientMessageId: "cm-0001",
      bodyText: "Which grid was surveyed twice?",
      dataClass: "internal",
    });
    await store.startRun(context, {
      runId: RUN_ID,
      conversationId: uuid,
      idempotencyKey: "idem-0001",
      expertKey: "gpr-field-officer",
      userMessageId: uuid,
      dataClass: "internal",
    });
    await store.completeRun(context, {
      runId: RUN_ID,
      answer: answeredFixture(RUN_ID),
      searchText: { text: "the 120 m baseline", dataClass: "client_confidential", origin: "condensed" },
    });
    const run = await store.getRun(context, { runId: RUN_ID });
    const history = await store.loadConversation(context, { conversationId: uuid });
    const list = await store.listConversations(context, { limit: 20 });

    expect(transport.calls.map((call) => call.url.replace(`${BASE}/rpc/`, ""))).toEqual(Object.values(CHAT_RPCS));
    expect(transport.calls).toHaveLength(7);
    expect(transport.calls[3]?.body).toMatchObject({
      p_search_text: "the 120 m baseline",
      p_search_text_data_class: "client_confidential",
      p_search_text_origin: "condensed",
    });
    // A persisted answer reads back as the contract, not as a bag of jsonb.
    expect(run.ok && run.value.answer?.status).toBe("answered");
    expect(history.ok && history.value.conversation.id).toBe(uuid);
    expect(list.ok && list.value.conversations).toHaveLength(1);
  });
});

describe("a read parses the row the database actually stores", () => {
  const uuid = "4a000000-0000-4000-8000-000000000001";

  it("a run that has only been started reads back: its version, generation and as-of columns are still null", async () => {
    // `chat_start_run_v1` inserts without `expert_versions`, `corpus_generations` or `as_of`, the
    // columns have no default, and `chat_get_run_v1` returns them raw. This is the body every new
    // turn's resume read receives.
    const { store } = storeFor([
      {
        status: 200,
        body: JSON.stringify({
          id: RUN_ID,
          conversationId: uuid,
          status: "running",
          answerStatus: null,
          dataClass: "internal",
          policyRevision: 1,
          expertKey: "gpr-field-officer",
          expertVersions: null,
          corpusGenerations: null,
          asOf: null,
          withheld: false,
          answer: null,
          startedAt: "2026-11-13 09:00:00+00",
          completedAt: null,
        }),
      },
    ]);
    const run = await store.getRun(context, { runId: RUN_ID });
    expect(run.ok).toBe(true);
    if (!run.ok) return;
    expect(run.value.status).toBe("running");
    expect(run.value.expertVersions).toEqual([]);
    expect(run.value.corpusGenerations).toEqual([]);
    expect(run.value.asOf).toBeNull();
    expect(run.value.answer).toBeNull();
  });

  it("a history holding a refusal that cited no corpus generation still loads", async () => {
    // `chat_complete_run_v1` stores `array_agg` over the answer's generations, which is NULL for an
    // empty list, so a refused run reads back with a null column rather than `[]`.
    const refused = refusedAnswer(RUN_ID, "Nothing in the documents you are allowed to read answers this.");
    const { store } = storeFor([
      {
        status: 200,
        body: JSON.stringify({
          conversation: {
            id: uuid,
            expertKey: "gpr-field-officer",
            projectId: null,
            status: "open",
            createdAt: "2026-11-13 09:00:00+00",
            lastActivityAt: "2026-11-13 09:00:01+00",
          },
          messages: [
            {
              id: "4a010000-0000-4000-8000-000000000001",
              seq: 0,
              role: "user",
              bodyText: "Which grid was surveyed twice?",
              dataClass: "internal",
              createdAt: "2026-11-13 09:00:00+00",
              runId: null,
              run: null,
            },
            {
              id: "4a020000-0000-4000-8000-000000000001",
              seq: 1,
              role: "assistant",
              bodyText: refused.summary,
              dataClass: "internal",
              createdAt: "2026-11-13 09:00:01+00",
              runId: RUN_ID,
              run: {
                id: RUN_ID,
                status: "refused",
                answerStatus: "refused",
                dataClass: "internal",
                policyRevision: 1,
                expertVersions: refused.expertVersions,
                corpusGenerations: null,
                asOf: "2026-11-13 09:00:00+00",
                withheld: false,
                answer: refused,
              },
            },
          ],
        }),
      },
    ]);
    const history = await store.loadConversation(context, { conversationId: uuid });
    expect(history.ok).toBe(true);
    if (!history.ok) return;
    expect(history.value.messages).toHaveLength(2);
    expect(history.value.messages[1]?.run?.status).toBe("refused");
    expect(history.value.messages[1]?.run?.corpusGenerations).toEqual([]);
  });

  it("a withheld answer's history row loads with a null bodyText, and the stored summary is not kept (#555)", async () => {
    const withheldRun = {
      id: RUN_ID,
      status: "answered",
      answerStatus: "answered",
      dataClass: "client_confidential",
      policyRevision: 1,
      expertVersions: ["synthetic-expert-v1"],
      corpusGenerations: [1],
      asOf: "2026-11-13 09:00:00+00",
      withheld: true,
      answer: null,
      userMessageId: "4a010000-0000-4000-8000-000000000001",
    };
    const history = (assistantBody: string | null) => ({
      conversation: {
        id: uuid,
        expertKey: "gpr-field-officer",
        projectId: null,
        status: "open",
        createdAt: "2026-11-13 09:00:00+00",
        lastActivityAt: "2026-11-13 09:00:01+00",
      },
      messages: [
        {
          id: "4a010000-0000-4000-8000-000000000001",
          role: "user",
          seq: 0,
          bodyText: "Which grid was surveyed twice?",
          dataClass: "internal",
          createdAt: "2026-11-13 09:00:00+00",
          runId: null,
          run: null,
        },
        {
          id: "4a020000-0000-4000-8000-000000000001",
          seq: 1,
          role: "assistant",
          bodyText: assistantBody,
          dataClass: "client_confidential",
          createdAt: "2026-11-13 09:00:01+00",
          runId: RUN_ID,
          run: withheldRun,
        },
      ],
    });
    const { store } = storeFor([
      { status: 200, body: JSON.stringify(history(null)) },
      { status: 200, body: JSON.stringify(history("Synthetic withheld summary.")) },
      {
        status: 200,
        body: JSON.stringify({
          ...history(null),
          messages: [{ ...history(null).messages[0], bodyText: null }],
        }),
      },
      {
        status: 200,
        body: JSON.stringify({
          ...history(null),
          messages: [{ ...history(null).messages[1], run: { ...withheldRun, withheld: false } }],
        }),
      },
    ]);

    const nulled = await store.loadConversation(context, { conversationId: uuid });
    expect(nulled.ok).toBe(true);
    if (!nulled.ok) return;
    expect(nulled.value.messages[0]?.bodyText).toBe("Which grid was surveyed twice?");
    expect(nulled.value.messages[1]?.bodyText).toBeNull();
    expect(nulled.value.messages[1]?.run?.withheld).toBe(true);

    // A database that still sends the summary of a withheld answer does not get it through the store.
    const leaked = await store.loadConversation(context, { conversationId: uuid });
    expect(leaked.ok).toBe(true);
    if (!leaked.ok) return;
    expect(leaked.value.messages[1]?.bodyText).toBeNull();

    // A null bodyText on the member's own question is not a withheld answer: it is malformed.
    const question = await store.loadConversation(context, { conversationId: uuid });
    expect(question.ok).toBe(false);
    if (question.ok) return;
    expect(question.kind).toBe("backend");

    // So is a null bodyText on an answer that is not withheld.
    const answer = await store.loadConversation(context, { conversationId: uuid });
    expect(answer.ok).toBe(false);
    if (answer.ok) return;
    expect(answer.kind).toBe("backend");
  });

  it("a completed refusal with no corpus generation reads back by run id too", async () => {
    const refused = refusedAnswer(RUN_ID, "Nothing in the documents you are allowed to read answers this.");
    const { store } = storeFor([
      {
        status: 200,
        body: JSON.stringify({
          id: RUN_ID,
          conversationId: uuid,
          status: "refused",
          answerStatus: "refused",
          dataClass: "internal",
          policyRevision: 1,
          expertKey: "gpr-field-officer",
          expertVersions: refused.expertVersions,
          corpusGenerations: null,
          asOf: "2026-11-13 09:00:00+00",
          withheld: false,
          answer: refused,
          startedAt: "2026-11-13 09:00:00+00",
          completedAt: "2026-11-13 09:00:01+00",
        }),
      },
    ]);
    const run = await store.getRun(context, { runId: RUN_ID });
    expect(run.ok).toBe(true);
    if (!run.ok) return;
    expect(run.value.corpusGenerations).toEqual([]);
    expect(run.value.answer?.status).toBe("refused");
  });
});

describe("the tenant cannot be chosen by the caller", () => {
  it("a `p_organisation_id` in the arguments is a compile error, pinned so the pin cannot rot", async () => {
    // `TenantRpcArgs` types that key as `never` (tenant-rpc.ts:58-64), and the helper spreads the
    // context's value last (tenant-rpc.ts:224-226). An unused directive is itself a typecheck failure,
    // so this line keeps failing if the compile-time guard is ever loosened.
    let sent: Record<string, unknown> | null = null;
    const outcome = await withTenantRpc(
      context,
      CHAT_RPCS.getRun,
      {
        p_run_id: RUN_ID,
        // @ts-expect-error choosing the tenant is not a caller's argument.
        p_organisation_id: ORG_COMPANY2,
      },
      USER_ACCESS_TOKEN,
      // Injected so this pin cannot open a socket: the point is the type, and the transport is not
      // what is under test here.
      {
        postgrestBaseUrl: BASE,
        publishableKey: PUBLISHABLE_KEY,
        fetchImpl: async (_url: string, init?: RequestInit) => {
          sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response("null", { status: 200 });
        },
      },
    );
    expect(outcome.ok).toBe(true);
    // Even reached through a cast, the context's organisation is what leaves the process: the helper
    // spreads the caller's arguments first and the tenant last (tenant-rpc.ts:224-226).
    expect(sent).toEqual({ p_run_id: RUN_ID, p_organisation_id: ORG_COMPANY1 });
    expect(JSON.stringify(sent)).not.toContain(ORG_COMPANY2);
  });

  it("no ChatStore method takes an organisation at all", () => {
    const methodNames = Object.keys(createChatStore({ accessToken: null }, { postgrestBaseUrl: BASE, publishableKey: PUBLISHABLE_KEY }));
    expect(methodNames.sort()).toEqual([
      "appendUserMessage",
      "completeRun",
      "ensureConversation",
      "getRun",
      "listConversations",
      "loadConversation",
      "startRun",
    ]);
  });

  it("an unbound PostgREST base is a named refusal with nothing dialled", async () => {
    const { transport } = storeFor([]);
    const unbound = createChatStore({ accessToken: USER_ACCESS_TOKEN }, { postgrestBaseUrl: undefined, publishableKey: PUBLISHABLE_KEY, fetchImpl: transport.fetchImpl });
    const result = await unbound.getRun(context, { runId: RUN_ID });
    expect(result).toEqual({ ok: false, kind: "not_configured", detail: "chat_get_run_v1:postgrest_base_unbound" });
    expect(transport.calls).toHaveLength(0);
  });

  it("no access token means no request: a chat call is never made unauthenticated or as another role", async () => {
    const { store, transport } = storeFor([], null);
    const result = await store.listConversations(context, { limit: 20 });
    expect(result).toEqual({ ok: false, kind: "not_configured", detail: "chat_list_conversations_v1:access_token_unbound" });
    expect(transport.calls).toHaveLength(0);
  });
});

describe("a database refusal is named, not smoothed into an empty result", () => {
  const cases: Array<{ code: string; status: number; kind: StoreFailure; detail: string }> = [
    // Not a member of this tenant: the sign-in surface, not an empty history page.
    { code: "28000", status: 403, kind: "membership", detail: "chat_load_conversation_v1:28000" },
    // Not this caller's row, or a citation it cannot re-authorize: a refusal, still not "nothing here".
    { code: "42501", status: 400, kind: "refused", detail: "chat_load_conversation_v1:42501" },
  ];

  for (const testCase of cases) {
    it(`SQLSTATE ${testCase.code} becomes ${testCase.kind}`, async () => {
      const { store } = storeFor([{ status: testCase.status, body: JSON.stringify({ code: testCase.code, message: "synthetic" }) }]);
      const result = await store.loadConversation(context, { conversationId: "4a000000-0000-4000-8000-000000000001" });
      expect(result.ok).toBe(false);
      if (!result.ok) expect({ kind: result.kind, detail: result.detail }).toEqual({ kind: testCase.kind, detail: testCase.detail });
    });
  }

  it("a 5xx is a backend failure and the database's own words stop here", async () => {
    const leaky = JSON.stringify({ code: "PGRST-internal", details: "connection to pooler.internal.example refused" });
    const { store } = storeFor([{ status: 503, body: leaky }]);
    const result = await store.getRun(context, { runId: RUN_ID });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe("backend");
      expect(result.detail).toBe("chat_get_run_v1:server_error");
      expect(result.detail).not.toContain("pooler");
    }
  });

  it("a success body that does not match the contract never becomes a half-answer", async () => {
    const { store } = storeFor([{ status: 200, body: JSON.stringify({ id: RUN_ID }) }]);
    const result = await store.getRun(context, { runId: RUN_ID });
    expect(result).toEqual({ ok: false, kind: "backend", detail: "chat_get_run_v1:unparsable" });
  });

  it("an answer that carries a provider name or a signed URL is refused at the read boundary too", async () => {
    // The migration guards the write (035 tests 70-72); this guards the read, so a row that predates
    // the guard — or a future column — cannot put infrastructure identity in front of an employee.
    const smuggled = {
      ...answeredFixture(RUN_ID),
      claims: [{ ...(answeredFixture(RUN_ID).claims[0] as object), model: "hosted-gamma" }],
    };
    const { store } = storeFor([
      {
        status: 200,
        body: JSON.stringify({
          id: RUN_ID,
          conversationId: "4a000000-0000-4000-8000-000000000001",
          status: "answered",
          answerStatus: "answered",
          dataClass: "internal",
          policyRevision: 1,
          expertKey: "gpr-field-officer",
          expertVersions: [],
          corpusGenerations: [],
          asOf: "2026-11-13 09:00:00+00",
          answer: smuggled,
          startedAt: "2026-11-13 09:00:00+00",
          completedAt: "2026-11-13 09:00:00+00",
        }),
      },
    ]);
    const result = await store.getRun(context, { runId: RUN_ID });
    expect(result).toEqual({ ok: false, kind: "backend", detail: "chat_get_run_v1:unparsable" });
  });
});

describe("the run object's question id (#679)", () => {
  const uuid = "4a000000-0000-4000-8000-000000000001";
  const question = "4a010000-0000-4000-8000-000000000001";

  function load(extra: Record<string, unknown>) {
    const run = {
      id: RUN_ID,
      status: "answered",
      answerStatus: "answered",
      dataClass: "internal",
      policyRevision: 1,
      expertVersions: [],
      corpusGenerations: [],
      asOf: "2026-11-13 09:00:00+00",
      withheld: false,
      answer: answeredFixture(RUN_ID),
      ...extra,
    };
    const body = {
      conversation: {
        id: uuid,
        expertKey: "gpr-field-officer",
        projectId: null,
        status: "open",
        createdAt: "2026-11-13 09:00:00+00",
        lastActivityAt: "2026-11-13 09:00:01+00",
      },
      messages: [
        {
          id: "4a020000-0000-4000-8000-000000000001",
          seq: 1,
          role: "assistant",
          bodyText: "Synthetic.",
          dataClass: "internal",
          createdAt: "2026-11-13 09:00:01+00",
          runId: RUN_ID,
          run,
        },
      ],
    };
    const { store } = storeFor([{ status: 200, body: JSON.stringify(body) }]);
    return store.loadConversation(context, { conversationId: uuid });
  }

  it.each([
    ["an id", { userMessageId: question }, question],
    ["null", { userMessageId: null }, null],
    ["no key at all", {}, undefined],
  ])("loads a history whose run carries %s", async (_name, extra, expected) => {
    const history = await load(extra);
    expect(history.ok).toBe(true);
    if (!history.ok) return;
    expect(history.value.messages[0]?.run?.userMessageId).toBe(expected);
  });

  it.each([
    ["a question id that is not a uuid", { userMessageId: "not-a-uuid" }],
    ["any other unknown key", { userMessageBody: "Synthetic." }],
  ])("still refuses %s", async (_name, extra) => {
    expect(await load(extra)).toEqual({ ok: false, kind: "backend", detail: "chat_load_conversation_v1:unparsable" });
  });
});
