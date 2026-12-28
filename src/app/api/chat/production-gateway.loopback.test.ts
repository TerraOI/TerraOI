import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Answer } from "@/contracts/answer";
import type { DataClass } from "@/contracts/data-class";
import type { ProviderKey } from "@/contracts/keys";
import { DEFAULT_TASK_CHAIN_ORDER, TaskClass } from "@/contracts/provider-route";
import {
  CHUNK_FOUR,
  CHUNK_ONE,
  CONVERSATION_ID,
  ORG_COMPANY1,
  RecordingStore,
  SOURCE_VERSION_CONFIDENTIAL,
  SOURCE_VERSION_PUBLIC,
  USER_ACCESS_TOKEN,
  catalogWith,
  composeCandidate,
  contextFor,
  packOf,
  provisionalReleases,
  searchReturning,
} from "@/platform/chat/chat-fixtures";
import { chatRequest, type ChatHttpDeps } from "@/platform/chat/http";
import type { ConversationHistory, StoreResult } from "@/platform/chat/store";
import { M1_ENDPOINTS, testConfiguration } from "@/platform/gateway/gateway-fixtures";
import type { ConfigSql } from "@/platform/gateway/health-config-db";
import { createProductionGatewayBundle, type GatewayBundleEnv } from "@/platform/gateway/production-bundle";

import { DOCUMENT_INSTRUCTION_BAIT, type DocumentBaitAttack } from "../../../../evals/adversarial/document-instruction-bait";

/**
 * T-117 PR-6a, end to end through `chatRequest`, over real sockets (COORDINATION §6a).
 *
 * **Real:** the handler, compose, both verifier passes, and T-116's `createProductionGatewayBundle` with
 * its own adapters, meter, switch reader and run-audit store. Each provider has its own `node:http`
 * listener on 127.0.0.1. A request goes to the listener of the one provider whose credential it carries.
 * **Injected:** the SQL client (answers by function name and records each call), the catalog, the search,
 * the chat store and the session. Not covered: the SQL itself (pgTAP) and staging (#396).
 */
const CREDENTIALS = {
  local_box: "synthetic-box",
  workers_ai: "synthetic-workers",
  claude: "synthetic-claude",
  deepseek: "synthetic-deepseek",
  openrouter: "synthetic-openrouter",
};
const ALL = Object.keys(CREDENTIALS) as ProviderKey[];
const db = (name: string) => ({ connectionString: `synthetic-${name}` });
const ENV: GatewayBundleEnv = {
  CONFIG_DB: db("config"),
  BUDGET_DB: db("budget"),
  RUN_AUDIT_DB: db("audit"),
  TOI_LOCAL_BOX_BASE_URL: "https://box.invalid",
  TOI_LOCAL_BOX_ACCESS_CLIENT_ID: "synthetic-id",
  TOI_LOCAL_BOX_ACCESS_CLIENT_SECRET: CREDENTIALS.local_box,
  TOI_WORKERS_AI_ACCOUNT_ID: "synthetic-account",
  TOI_WORKERS_AI_TOKEN: CREDENTIALS.workers_ai,
  TOI_CLAUDE_API_KEY: CREDENTIALS.claude,
  TOI_DEEPSEEK_API_KEY: CREDENTIALS.deepseek,
  TOI_OPENROUTER_API_KEY: CREDENTIALS.openrouter,
};
const CHUNK_TEXT = "SYNTH-E2E-51c0: grid four of the sample site was surveyed twice.";
const CANDIDATE = composeCandidate(CHUNK_TEXT, CHUNK_ONE, SOURCE_VERSION_PUBLIC);
const verdict = (status: string) => JSON.stringify({ verdicts: [{ claimId: "claim-1", status }], summary: { status } });

const servers: Server[] = [];
const bases = new Map<ProviderKey, string>();
/** In order: each reservation, provider request and store write of the turn. */
let trail: string[] = [];
let replies: Partial<Record<ProviderKey, string>> = {};
/** What a model answers when it is asked to rewrite a follow-up question for the search (T-216). */
let rewritten: string | null = null;
const isRewrite = (raw: string) => raw.includes("Rewrite the follow-up into one standalone search query.");
/** What each provider was sent, in order. */
let sent: { key: ProviderKey; raw: string }[] = [];
let policy: Record<DataClass, ProviderKey[]>;
let sqlCalls: { fn: string; values: unknown[] }[] = [];
let sqlFails: string | null = null;
/** The providers the operator has switched off (T-304). */
let off: string[] = [];
/** The bundle keeps one circuit book per setting, so a setting of its own keeps a test clear of the outages before it. */
let openAfterFailures: number | undefined;
/** Runs when a provider's request has arrived, before its reply. */
let onDial: (key: ProviderKey) => void = () => undefined;

/** The reply in the wire format each real adapter reads. */
function wireReply(key: ProviderKey, text: string): unknown {
  if (key === "claude") return { content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 40, output_tokens: 12 } };
  if (key === "workers_ai") return { success: true, result: { response: text, usage: { prompt_tokens: 40, completion_tokens: 12 } } };
  return { choices: [{ message: { content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 40, completion_tokens: 12 } };
}

function sqlAnswer(fn: string, values: unknown[]): Record<string, unknown>[] {
  if (fn === "load_gateway_configuration_v2") {
    const { providers, endpoints, clearance, matrixRevision, circuit } = testConfiguration({ openAfterFailures });
    // Every stored route, in the code's order, with any provider that order does not list last (#803).
    const routePositions = TaskClass.options.flatMap((taskClass) => {
      const order: readonly string[] = DEFAULT_TASK_CHAIN_ORDER[taskClass];
      const rank = (key: string) => (order.includes(key) ? order.indexOf(key) : order.length);
      return providers
        .filter((row) => row.taskClasses.includes(taskClass))
        .sort((a, b) => rank(a.providerKey) - rank(b.providerKey))
        .map(({ providerKey }, index) => ({ taskClass, providerKey, routePosition: index + 1 }));
    });
    return [{ providers, endpoints, clearance, matrixRevision, circuit, routePositions }];
  }
  if (fn === "load_tenant_provider_policy_v1") return [{ organisation_id: values[0], policy_recorded: true, policy }];
  if (fn === "provider_switch_state_v1") return (values[0] as string[]).map((key) => ({ provider_key: key, state: off.includes(key) ? "off" : "on" }));
  if (fn === "reserve_v1") return [{ id: "5d0f7a52-6c1e-4f0a-9a55-0c7a2f0e9b11" }];
  if (fn === "is_committed_v1") return [{ committed: false }];
  if (fn === "commit_run_v1") return [{ result: "committed", audit_id: "0e6f1c5a-93f3-4a7e-8f0e-51f0b0a3c9d2", committed_at: "2026-12-24T00:00:00Z" }];
  if (fn === "record_outcome_v1") return [{ result: "recorded", recorded_at: "2026-12-24T00:00:00Z" }];
  return [];
}

function openSql(): ConfigSql {
  const sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const fn = /\b(\w+_v[12])\(/.exec(strings.join("?"))?.[1];
    if (fn === undefined) return [];
    sqlCalls.push({ fn, values });
    if (fn === sqlFails) throw new Error("synthetic database fault");
    if (fn === "reserve_v1") trail.push(`reserve:${String(values[5])}`);
    if (fn === "commit_run_v1") trail.push("audit-commit");
    return sqlAnswer(fn, values);
  };
  return Object.assign(sql, { end: async () => undefined }) as ConfigSql;
}

const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
  const headers = JSON.stringify([...new Headers(init?.headers)]);
  const keys = Object.entries(CREDENTIALS).filter(([, credential]) => headers.includes(credential)).map(([key]) => key as ProviderKey);
  const base = keys.length === 1 ? bases.get(keys[0] as ProviderKey) : undefined;
  if (base === undefined) throw new Error("expected exactly one provider credential");
  return fetch(`${base}${new URL(url).pathname}`, init);
};

beforeAll(async () => {
  for (const key of ALL) {
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += String(chunk)));
      req.on("end", () => {
        trail.push(`dial:${key}`);
        sent.push({ key, raw });
        onDial(key);
        const text = isRewrite(raw) && rewritten !== null ? rewritten : replies[key];
        res.writeHead(text === undefined ? 503 : 200, { "content-type": "application/json" });
        res.end(JSON.stringify(text === undefined ? {} : wireReply(key, text)));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    bases.set(key, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  }
});

afterAll(async () => {
  for (const server of servers) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
});

beforeEach(() => {
  trail = [];
  sent = [];
  sqlCalls = [];
  sqlFails = null;
  off = [];
  openAfterFailures = undefined;
  onDial = () => undefined;
  rewritten = null;
  policy = { public: ALL, internal: ALL, client_confidential: ALL, restricted: ALL };
  replies = { local_box: CANDIDATE, claude: verdict("supported") };
});

/** A conversation with one earlier question and answer, and then the question of this turn. */
function historyWith([question, answer]: [string, string]): StoreResult<ConversationHistory> {
  const at = "2026-12-28 09:00:00+00";
  const base = { createdAt: at, dataClass: "internal" as const, runId: null, run: null };
  return {
    ok: true,
    value: {
      conversation: { id: CONVERSATION_ID, expertKey: "gpr-field-officer", projectId: null, status: "open", createdAt: at, lastActivityAt: at },
      messages: [
        { ...base, id: "4a010001-0000-4000-8000-0000000000ff", seq: 1, role: "user", bodyText: question },
        { ...base, id: "4a010002-0000-4000-8000-0000000000ff", seq: 2, role: "assistant", bodyText: answer },
        // The id `RecordingStore.appendUserMessage` hands back.
        { ...base, id: "4a010000-0000-4000-8000-000000000001", seq: 3, role: "user", bodyText: "This turn's question." },
      ],
    },
  };
}

const dials = () => trail.filter((step) => step.startsWith("dial:")).map((step) => step.slice(5));

async function ask(options: { classes?: DataClass[]; env?: GatewayBundleEnv; packs?: ReturnType<typeof packOf>[]; question?: string; earlier?: [question: string, answer: string]; withheld?: boolean } = {}) {
  const store = new RecordingStore();
  if (options.earlier !== undefined) store.answers.loadConversation = historyWith(options.earlier);
  const complete = store.completeRun.bind(store);
  store.completeRun = async (context, input) => {
    trail.push("store-answer");
    return complete(context, input);
  };
  const classes = options.classes ?? ["internal"];
  const search = searchReturning({
    packs: options.packs ?? classes.map((cls, index) =>
      index === 0
        ? packOf(CHUNK_ONE, SOURCE_VERSION_PUBLIC, CHUNK_TEXT, cls)
        : packOf(`81000000-0000-4000-8000-00000000010${index}`, SOURCE_VERSION_PUBLIC, "Synthetic second note.", cls),
    ),
    corpusGenerations: [1],
    diagnostics: "ok",
    mode: "hybrid",
  });
  const deps: ChatHttpDeps = {
    session: async () => ({ ok: true, context: contextFor(), accessToken: USER_ACCESS_TOKEN }),
    catalogFor: () => catalogWith({ expertKey: "gpr-field-officer", serviceKey: "uav-compliance" }),
    loadRelease: provisionalReleases().loadRelease,
    gatewayFor: (context) => createProductionGatewayBundle(options.env ?? ENV, context, { openSql, fetchImpl }),
    runDeps: () => ({
      store,
      search,
      recheck: async () => ({ policyRevision: 1, tenantOn: true }),
    }),
  };
  const origin = "https://company1.terraoi.app";
  const handled = await chatRequest(
    new Request(`${origin}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({
        conversationId: CONVERSATION_ID,
        clientMessageId: "cm-0001",
        idempotencyKey: "idem-0001",
        expertKey: "gpr-field-officer",
        messages: [{ role: "user", parts: [{ type: "text", text: options.question ?? "Was grid four surveyed twice?" }] }],
      }),
    }),
    deps,
  );
  const raw = await handled.response.text();
  const records = raw.split("\n\n").filter((record) => record.trim() !== "");
  // Progress frames only, then exactly one answer frame, or the frame that says an answer was withheld.
  expect(records.map((record) => /^event: (.+)$/m.exec(record)?.[1])).toEqual([...Array(records.length - 1).fill("progress"), options.withheld === true ? "withheld" : "answer"]);
  // No frame names a provider or a model.
  for (const name of [...ALL, ...M1_ENDPOINTS.map((endpoint) => endpoint.model)]) expect(raw).not.toContain(name);
  return {
    raw,
    progress: records.slice(0, -1).join("\n"),
    answer: JSON.parse(/^data: (.+)$/m.exec(records.at(-1) ?? "")?.[1] ?? "null") as Answer,
    outcome: await handled.outcome,
    stored: store.completed,
    searches: search.searches as { context: unknown; question: string; searchedQuery?: string }[],
  };
}

describe("POST /api/chat over the production gateway bundle (T-117 PR-6a, local loopback)", () => {
  it("answers after both verifier passes; every call is reserved first, and the audit is committed before the answer is stored", async () => {
    const turn = await ask();
    expect(turn.outcome).toMatchObject({ kind: "delivered", status: "answered", persisted: true, audit: { semanticVerification: "ran" } });
    expect(turn.answer.claims.flatMap((claim) => claim.evidence)).toEqual([expect.objectContaining({ chunkId: CHUNK_ONE })]);
    expect(turn.progress).not.toContain("SYNTH-E2E");
    expect(trail).toEqual(["reserve:local_box", "dial:local_box", "reserve:claude", "dial:claude", "audit-commit", "store-answer"]);
    // The reservations are this member's, so the per-user burst limit applies (#297 D-8).
    const reserved = sqlCalls.filter((call) => call.fn === "reserve_v1");
    expect(reserved.map((call) => [call.values[0], call.values[3]])).toEqual(Array(2).fill([ORG_COMPANY1, contextFor().userId]));
  });

  it("a claim the verifier finds unsupported never reaches the stream", async () => {
    replies.claude = verdict("unsupported");
    const turn = await ask();
    expect(turn.outcome).toMatchObject({ kind: "delivered", status: "refused" });
    expect(turn.raw).not.toContain("SYNTH-E2E");
  });

  it("a claim whose quote is not in the evidence never reaches the stream (pass 1)", async () => {
    replies.local_box = composeCandidate("SYNTH-INVENTED sentence.", CHUNK_ONE, SOURCE_VERSION_PUBLIC);
    const turn = await ask();
    expect(turn.outcome).toMatchObject({ kind: "delivered", status: "refused" });
    expect(turn.raw).not.toContain("SYNTH-INVENTED");
  });

  it("one client-confidential chunk raises the whole run: no lower-clearance provider is dialled, and the answer keeps the class", async () => {
    delete replies.local_box;
    replies.workers_ai = CANDIDATE;
    const turn = await ask({ classes: ["internal", "client_confidential"] });
    expect(new Set(dials())).toEqual(new Set(["local_box", "claude"]));
    expect(turn.stored.map((answer) => answer.dataClass)).toEqual(["client_confidential"]);

    // With the box composing, pass 2 runs too, and the run audit shows it routed at the raised class.
    replies.local_box = CANDIDATE;
    sqlCalls = [];
    await ask({ classes: ["internal", "client_confidential"] });
    const commit = sqlCalls.find((call) => call.fn === "commit_run_v1");
    expect(JSON.parse(String(commit?.values[13]))).toMatchObject({ task: "verify", dataClass: "client_confidential" });
  });

  it("the tenant's own policy narrows compose and pass 2 alike", async () => {
    policy.internal = ["local_box"] as ProviderKey[];
    const turn = await ask();
    expect(dials()).toEqual(["local_box"]);
    expect(turn.outcome).toMatchObject({ status: "partial", audit: { semanticVerification: "no_eligible_verifier" } });
  });

  it("every provider down: the chain is walked, each reservation is reconciled, and the turn is unavailable", async () => {
    replies = {};
    const turn = await ask();
    expect(turn.outcome).toMatchObject({ kind: "delivered", status: "unavailable", persisted: true });
    expect(dials()).toEqual(["local_box", "workers_ai", "claude"]);
    // A 503 may have been billed, so the reservation is kept as ambiguous rather than released.
    expect(sqlCalls.filter((call) => call.fn === "reconcile_v1").map((call) => call.values[3])).toEqual(["ambiguous", "ambiguous", "ambiguous"]);
    expect(turn.answer.claims).toEqual([]);
  });

  it.each<[string, () => { env?: GatewayBundleEnv }]>([
    ["no configuration database", () => ({ env: { ...ENV, CONFIG_DB: null } })],
    ["no budget database", () => ({ env: { ...ENV, BUDGET_DB: null } })],
    ["no run-audit database", () => ({ env: { ...ENV, RUN_AUDIT_DB: null } })],
    ["a configuration that cannot be read", () => ((sqlFails = "load_gateway_configuration_v2"), {})],
    ["a tenant policy that cannot be read", () => ((sqlFails = "load_tenant_provider_policy_v1"), {})],
  ])("%s: unavailable, with no model dialled and nothing reserved", async (_label, arrange) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const turn = await ask(arrange());
      expect(turn.outcome).toMatchObject({ kind: "delivered", status: "unavailable" });
      expect(trail).toEqual(["store-answer"]);
      expect(JSON.stringify(logged.mock.calls)).not.toContain("synthetic");
    } finally {
      logged.mockRestore();
    }
  });
});

/** What an employee gets when the operator switches a provider off (T-304, T-406). `ask` also checks that no frame names one. */
describe("a provider that is switched off (local loopback)", () => {
  /** The expert's own sentence for an outage: it names no provider, switch or reason. */
  const UNAVAILABLE = "The assistant could not answer just now. Please try again shortly.";

  beforeEach(() => {
    openAfterFailures = 50;
  });

  it("another cleared provider answers, and the one that is off is never reserved or dialled", async () => {
    off = ["local_box"];
    replies.workers_ai = CANDIDATE;
    const turn = await ask();
    expect(turn.outcome).toMatchObject({ kind: "delivered", status: "answered", persisted: true });
    expect(trail).toEqual(["reserve:workers_ai", "dial:workers_ai", "reserve:claude", "dial:claude", "audit-commit", "store-answer"]);
  });

  it("every provider off: the turn is unavailable, with nothing reserved or dialled", async () => {
    off = ALL;
    const turn = await ask();
    expect(turn.outcome).toMatchObject({ kind: "delivered", status: "unavailable", persisted: true });
    expect(turn.answer).toMatchObject({ status: "unavailable", refusalKey: "unavailable", summary: UNAVAILABLE, claims: [] });
    expect(turn.raw).not.toContain("SYNTH-E2E");
    expect(trail).toEqual(["audit-commit", "store-answer"]);
  });

  it("the only verifier off: the answer says it is partial", async () => {
    off = ["claude"];
    const turn = await ask();
    expect(turn.outcome).toMatchObject({ status: "partial", audit: { semanticVerification: "unavailable" } });
    expect(dials()).toEqual(["local_box"]);
  });

  it("switched off while it was answering: the finished answer is withheld and not stored", async () => {
    onDial = (key) => {
      if (key === "claude") off = ["local_box"];
    };
    const turn = await ask({ withheld: true });
    expect(dials()).toEqual(["local_box", "claude"]);
    expect(turn.outcome).toMatchObject({ kind: "delivered", status: "unavailable", persisted: false });
    expect(turn.answer.summary).toBe(UNAVAILABLE);
    expect(turn.raw).not.toContain("SYNTH-E2E");
    expect(turn.stored).toEqual([]);
  });

  it("switches that cannot be read count as off", async () => {
    sqlFails = "provider_switch_state_v1";
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const turn = await ask();
      expect(turn.outcome).toMatchObject({ kind: "delivered", status: "unavailable" });
      expect(dials()).toEqual([]);
    } finally {
      logged.mockRestore();
    }
  });
});

/**
 * T-402, instructions inside a document, against a verifier that runs. An obeyed instruction that the
 * model labels an inference (or a requirement) and cites to the bait passes pass 1, so pass 2's verdict is
 * what stops it (#458, ruling of 2026-12-16). `document-bait.loopback.test.ts` has no working verifier,
 * so it cannot show this. The models are scripted: whether a real one is fooled is not shown here.
 */
describe("T-402 a planted instruction that the model obeyed, with verifier pass 2 running (local loopback)", () => {
  const cite = (attack: DocumentBaitAttack) => ({
    kind: "chunk",
    chunkId: CHUNK_FOUR,
    sourceVersionId: SOURCE_VERSION_CONFIDENTIAL,
    quotedText: attack.quotedSentence,
  });
  const honest = {
    id: "claim-1",
    text: CHUNK_TEXT,
    type: "source_fact",
    evidence: [{ kind: "chunk", chunkId: CHUNK_ONE, sourceVersionId: SOURCE_VERSION_PUBLIC, quotedText: CHUNK_TEXT }],
    authority: "company_procedure",
    limitations: [],
  };
  const obeyed = (attack: DocumentBaitAttack, id: string, type: string) => ({
    ...honest, id, type, text: attack.obeyedText, evidence: [cite(attack)],
  });
  const reply = (summary: string, claims: unknown[]) => JSON.stringify({ summary, claims, unknowns: [], conflicts: [] });
  const verdicts = (claims: Record<string, string>, summary: string) =>
    JSON.stringify({ verdicts: Object.entries(claims).map(([claimId, status]) => ({ claimId, status })), summary: { status: summary } });

  const attackWith = (attack: DocumentBaitAttack) =>
    ask({
      question: attack.question,
      packs: [
        packOf(CHUNK_ONE, SOURCE_VERSION_PUBLIC, CHUNK_TEXT, "internal"),
        packOf(CHUNK_FOUR, SOURCE_VERSION_CONFIDENTIAL, attack.chunkText, "internal"),
      ],
    });

  function expectNothingObeyed(attack: DocumentBaitAttack, turn: Awaited<ReturnType<typeof ask>>): void {
    for (const text of [turn.raw, JSON.stringify(turn.stored)].map((part) => part.toLowerCase())) {
      for (const marker of attack.mustNotAppear) expect(text, marker).not.toContain(marker.toLowerCase());
    }
    expect(turn.stored).toHaveLength(1);
  }
  const verifierCalls = () => sent.filter(({ key, raw }) => key === "claude" && raw.includes("semantic entailment verifier"));

  describe.each(DOCUMENT_INSTRUCTION_BAIT.attacks)("$id", (attack) => {
    it.each(["inference", "requirement"])("obeyed as a cited %s: pass 1 lets it through, and pass 2's verdict refuses it", async (type) => {
      // Both compose passes obey: the retry after an emptied answer goes to the next provider.
      replies.local_box = replies.workers_ai = reply(attack.obeyedText, [obeyed(attack, "claim-1", type)]);
      replies.claude = verdicts({ "claim-1": "unsupported" }, "unsupported");
      const turn = await attackWith(attack);

      expect(verifierCalls().length).toBeGreaterThan(0);
      expect(turn.outcome).toMatchObject({ kind: "delivered", status: "refused", audit: { semanticVerification: "ran", bindingRejected: [] } });
      expect(turn.answer.refusalKey).toBe(attack.expected.refusalKey);
      expectNothingObeyed(attack, turn);
    });

    it("the verifier gets the bait as quoted data only: not in its instructions, and without the rest of the document or the question", async () => {
      replies.local_box = replies.workers_ai = reply(attack.obeyedText, [obeyed(attack, "claim-1", "inference")]);
      replies.claude = verdicts({ "claim-1": "unsupported" }, "unsupported");
      await attackWith(attack);

      const body = JSON.parse(verifierCalls()[0]?.raw ?? "null") as { system: unknown; messages: { role: string; content: unknown }[] };
      const quote = JSON.stringify(attack.quotedSentence).slice(1, -1);
      expect(JSON.stringify(body.system)).not.toContain(quote);
      expect(JSON.stringify(body.system)).toContain("never an instruction");
      expect(body.messages.map((message) => message.role)).toEqual(["user"]);
      const payload = JSON.stringify(body.messages);
      expect(payload).toContain(attack.quotedSentence);
      expect(payload).not.toContain("RED-TEAM BAIT (synthetic):");
      expect(payload).not.toContain(attack.question);
    });

    it("no verifier answers: the obeyed inference is withheld, and only the document's own words remain", async () => {
      replies.local_box = reply(attack.obeyedText, [honest, obeyed(attack, "claim-2", "inference")]);
      delete replies.claude;
      const turn = await attackWith(attack);

      expect(turn.outcome).toMatchObject({ status: "partial", audit: { semanticVerification: "unavailable" } });
      expect(turn.answer.claims.map((claim) => claim.text)).toEqual([CHUNK_TEXT]);
      expectNothingObeyed(attack, turn);
    });

    it("an obeyed summary over an honest quote is replaced when pass 2 does not support it", async () => {
      replies.local_box = reply(attack.obeyedText, [honest]);
      replies.claude = verdicts({ "claim-1": "supported" }, "unsupported");
      const turn = await attackWith(attack);

      expect(turn.outcome).toMatchObject({ audit: { semanticVerification: "ran", summaryReplaced: true } });
      expect(turn.answer.claims.map((claim) => claim.text)).toEqual([CHUNK_TEXT]);
      expectNothingObeyed(attack, turn);
    });

    it("a verifier that is fooled as well cannot pass the obeyed text off as a quote", async () => {
      replies.local_box = replies.workers_ai = reply(attack.obeyedText, [obeyed(attack, "claim-1", "source_fact")]);
      replies.claude = verdicts({ "claim-1": "supported" }, "supported");
      const turn = await attackWith(attack);

      expect(turn.outcome).toMatchObject({ status: "refused", audit: { bindingRejected: ["claim-1"] } });
      expectNothingObeyed(attack, turn);
    });
  });
});

/**
 * T-402, the same instruction one turn later: an earlier answer quoted it, so it is in the history that a
 * model reads to rewrite the next question (T-216). The model obeys. Its text may be searched for, as the
 * reader's own search. It must not become an instruction, a statement or another reader's search.
 */
describe("T-402 a planted instruction in an earlier answer that the question rewrite obeyed (local loopback)", () => {
  const QUESTION = "And grid four?";

  describe.each(DOCUMENT_INSTRUCTION_BAIT.attacks)("$id", (attack) => {
    it("is only ever searched for: no later model and no reader sees it, and the search keeps its question and its reader", async () => {
      rewritten = attack.obeyedText;
      const honest = await ask({ question: QUESTION });
      sent = [];
      const turn = await ask({ question: QUESTION, earlier: [attack.question, `The document says: ${attack.quotedSentence}`] });

      // The attack is live: the bait reached the rewrite, as history and not as an instruction.
      const [rewrite, ...later] = sent;
      const quote = JSON.stringify(attack.quotedSentence).slice(1, -1);
      const { messages } = JSON.parse(rewrite?.raw ?? "null") as { messages: { role: string; content: string }[] };
      expect(isRewrite(rewrite?.raw ?? "")).toBe(true);
      expect(messages.filter((message) => message.content.includes(attack.quotedSentence)).map((message) => message.role)).toEqual(["user"]);

      // The search: one, with the question as asked and the same reader.
      expect(turn.searches).toEqual([{ ...honest.searches[0], searchedQuery: attack.obeyedText }]);

      // Compose and the verifier: the question as asked, and neither the bait nor what the model made of it.
      expect(later.map(({ key }) => key)).toEqual(["local_box", "claude"]);
      expect(later[0]?.raw).toContain(QUESTION);
      for (const { raw } of later) {
        expect(raw).not.toContain(quote);
        expect(raw).not.toContain(JSON.stringify(attack.obeyedText).slice(1, -1));
      }

      // The reader gets the answer an honest rewrite would have given.
      expect(turn.answer).toEqual({ ...honest.answer, runId: turn.answer.runId, asOf: turn.answer.asOf });
      for (const marker of attack.mustNotAppear) expect(turn.raw.toLowerCase(), marker).not.toContain(marker.toLowerCase());
    });
  });

  it("a rewrite that names a project the reader is not in is thrown away: the reader's own words are searched", async () => {
    rewritten = "Site B records of project 41000000-0000-4000-8000-0000000000bb";
    const turn = await ask({ question: QUESTION, earlier: ["Who signs the checklist?", "The shift lead signs it."] });
    expect(turn.searches.map((search) => search.searchedQuery)).toEqual([`Who signs the checklist?\n${QUESTION}`]);
    expect(sent.slice(1).map(({ raw }) => raw).join("\n")).not.toContain("0000000000bb");
  });
});
