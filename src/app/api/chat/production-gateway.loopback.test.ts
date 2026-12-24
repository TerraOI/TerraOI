import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Answer } from "@/contracts/answer";
import type { DataClass } from "@/contracts/data-class";
import type { ProviderKey } from "@/contracts/keys";
import { DEFAULT_TASK_CHAIN_ORDER, TaskClass } from "@/contracts/provider-route";
import {
  CHUNK_ONE,
  CONVERSATION_ID,
  ORG_COMPANY1,
  RecordingStore,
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
import { M1_ENDPOINTS, testConfiguration } from "@/platform/gateway/gateway-fixtures";
import type { ConfigSql } from "@/platform/gateway/health-config-db";
import { createProductionGatewayBundle, type GatewayBundleEnv } from "@/platform/gateway/production-bundle";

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
let policy: Record<DataClass, ProviderKey[]>;
let sqlCalls: { fn: string; values: unknown[] }[] = [];
let sqlFails: string | null = null;

/** The reply in the wire format each real adapter reads. */
function wireReply(key: ProviderKey, text: string): unknown {
  if (key === "claude") return { content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 40, output_tokens: 12 } };
  if (key === "workers_ai") return { success: true, result: { response: text, usage: { prompt_tokens: 40, completion_tokens: 12 } } };
  return { choices: [{ message: { content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 40, completion_tokens: 12 } };
}

function sqlAnswer(fn: string, values: unknown[]): Record<string, unknown>[] {
  if (fn === "load_gateway_configuration_v2") {
    const { providers, endpoints, clearance, matrixRevision, circuit } = testConfiguration();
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
  if (fn === "provider_switch_state_v1") return (values[0] as string[]).map((key) => ({ provider_key: key, state: "on" }));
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
      req.resume().on("end", () => {
        trail.push(`dial:${key}`);
        const text = replies[key];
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
  sqlCalls = [];
  sqlFails = null;
  policy = { public: ALL, internal: ALL, client_confidential: ALL, restricted: ALL };
  replies = { local_box: CANDIDATE, claude: verdict("supported") };
});

const dials = () => trail.filter((step) => step.startsWith("dial:")).map((step) => step.slice(5));

async function ask(options: { classes?: DataClass[]; env?: GatewayBundleEnv } = {}) {
  const store = new RecordingStore();
  const complete = store.completeRun.bind(store);
  store.completeRun = async (context, input) => {
    trail.push("store-answer");
    return complete(context, input);
  };
  const classes = options.classes ?? ["internal"];
  const deps: ChatHttpDeps = {
    session: async () => ({ ok: true, context: contextFor(), accessToken: USER_ACCESS_TOKEN }),
    catalogFor: () => catalogWith({ expertKey: "gpr-field-officer", serviceKey: "uav-compliance" }),
    loadRelease: provisionalReleases().loadRelease,
    gatewayFor: (context) => createProductionGatewayBundle(options.env ?? ENV, context, { openSql, fetchImpl }),
    runDeps: () => ({
      store,
      search: searchReturning({
        packs: classes.map((cls, index) =>
          index === 0
            ? packOf(CHUNK_ONE, SOURCE_VERSION_PUBLIC, CHUNK_TEXT, cls)
            : packOf(`81000000-0000-4000-8000-00000000010${index}`, SOURCE_VERSION_PUBLIC, "Synthetic second note.", cls),
        ),
        corpusGenerations: [1],
        diagnostics: "ok",
        mode: "hybrid",
      }),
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
        messages: [{ role: "user", parts: [{ type: "text", text: "Was grid four surveyed twice?" }] }],
      }),
    }),
    deps,
  );
  const raw = await handled.response.text();
  const records = raw.split("\n\n").filter((record) => record.trim() !== "");
  // Progress frames only, then exactly one answer frame.
  expect(records.map((record) => /^event: (.+)$/m.exec(record)?.[1])).toEqual([...Array(records.length - 1).fill("progress"), "answer"]);
  // No frame names a provider or a model.
  for (const name of [...ALL, ...M1_ENDPOINTS.map((endpoint) => endpoint.model)]) expect(raw).not.toContain(name);
  return {
    raw,
    progress: records.slice(0, -1).join("\n"),
    answer: JSON.parse(/^data: (.+)$/m.exec(records.at(-1) ?? "")?.[1] ?? "null") as Answer,
    outcome: await handled.outcome,
    stored: store.completed,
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
