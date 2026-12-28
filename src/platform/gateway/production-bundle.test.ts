import { inspect } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_TASK_CHAIN_ORDER, TaskClass } from "@/contracts/provider-route";
import type { TenantContext } from "@/contracts/tenant-context";

import { callModelGateway, type ModelCallInput } from "./call";
import { CONVERSATION_ID, RUN_ID, syntheticContext, testConfiguration } from "./gateway-fixtures";
import type { ConfigDbBinding, ConfigSql } from "./health-config-db";
import type { GatewayBundleEnv, ProductionGatewayBundle } from "./production-bundle";

/**
 * T-116 / T-117 PR-5b: the production gateway bundle (#297 D-7, D-8, D-9, D-12, D-14).
 *
 * The databases and the network are injected; everything between them is the production code, up to
 * and including `callModelGateway`. The fake database answers by function name and records which
 * binding each client was opened with.
 */

const OTHER_ORG = "3c2b1a09-7f6e-4d5c-8b4a-9e8d7c6b5a02";
const OTHER_USER = "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

// Assembled at runtime so the secrets scan does not read it as a credential.
const db = (name: string) => ({ connectionString: ["postgres", `ql://sentinel-user:sentinel-pass@${name}.invalid/db`].join("") });
const CONFIG = db("config");
const BUDGET = db("budget");
const AUDIT = db("audit");

const ENV = {
  CONFIG_DB: CONFIG,
  BUDGET_DB: BUDGET,
  RUN_AUDIT_DB: AUDIT,
  TOI_LOCAL_BOX_BASE_URL: "https://box.invalid",
  TOI_LOCAL_BOX_ACCESS_CLIENT_ID: "sentinel-box-id",
  TOI_LOCAL_BOX_ACCESS_CLIENT_SECRET: "sentinel-box-secret",
  TOI_WORKERS_AI_ACCOUNT_ID: "synthetic-account",
  TOI_WORKERS_AI_TOKEN: "sentinel-workers-ai",
  TOI_CLAUDE_API_KEY: "sentinel-claude",
  TOI_DEEPSEEK_API_KEY: "sentinel-deepseek",
  TOI_OPENROUTER_API_KEY: "sentinel-openrouter",
} satisfies GatewayBundleEnv;

const HOSTS = {
  local_box: "box.invalid",
  workers_ai: "api.cloudflare.com",
  claude: "api.anthropic.com",
  deepseek: "api.deepseek.com",
  openrouter: "openrouter.ai",
} as const;

type Row = Record<string, unknown>;
type Answer = (values: unknown[]) => Row[];

const EVERY_CLASS = ["local_box", "workers_ai", "claude", "deepseek", "openrouter"];

/** Every stored route of the fixture providers, in DEFAULT_TASK_CHAIN_ORDER's order (#803). */
function routePositions(): { taskClass: string; providerKey: string; routePosition: number }[] {
  const { providers } = testConfiguration();
  return TaskClass.options.flatMap((taskClass) =>
    providers
      .filter((provider) => provider.taskClasses.includes(taskClass))
      .map((provider) => provider.providerKey)
      .sort((a, b) => rank(taskClass, a) - rank(taskClass, b))
      .map((providerKey, index) => ({ taskClass, providerKey, routePosition: index + 1 })),
  );
}

function rank(taskClass: TaskClass, providerKey: string): number {
  const order: readonly string[] = DEFAULT_TASK_CHAIN_ORDER[taskClass];
  const index = order.indexOf(providerKey);
  return index === -1 ? order.length : index;
}

function fakeDatabases(overrides: Record<string, Answer> = {}) {
  const { providers, endpoints, clearance, matrixRevision, circuit } = testConfiguration();
  const answers: Record<string, Answer> = {
    load_gateway_configuration_v2: () => [
      { providers, endpoints, clearance, matrixRevision, circuit, routePositions: routePositions() },
    ],
    load_tenant_provider_policy_v1: ([organisationId]) => [
      {
        organisation_id: organisationId,
        policy_recorded: true,
        policy: { public: EVERY_CLASS, internal: EVERY_CLASS, client_confidential: EVERY_CLASS, restricted: EVERY_CLASS },
      },
    ],
    provider_switch_state_v1: ([keys]) => (keys as string[]).map((key) => ({ provider_key: key, state: "on" })),
    reserve_v1: () => [{ id: "5d0f7a52-6c1e-4f0a-9a55-0c7a2f0e9b11" }],
    is_committed_v1: () => [{ committed: false }],
    commit_run_v1: () => [
      { result: "committed", audit_id: "0e6f1c5a-93f3-4a7e-8f0e-51f0b0a3c9d2", committed_at: "2026-12-23T00:00:00Z" },
    ],
    ...overrides,
  };
  const clients: { binding: ConfigDbBinding; ended: boolean }[] = [];
  const calls: { fn: string; values: unknown[]; binding: ConfigDbBinding }[] = [];
  const roles: { sql: string; binding: ConfigDbBinding }[] = [];
  const openSql = (binding: ConfigDbBinding): ConfigSql => {
    const client = { binding, ended: false };
    clients.push(client);
    const sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (client.ended) throw new Error("used after it was closed");
      const text = strings.join("?").replace(/\s+/g, " ").trim();
      if (text.startsWith("set local role")) roles.push({ sql: text, binding });
      const fn = /\b(\w+_v[12])\(/.exec(text)?.[1];
      if (fn === undefined) return [];
      calls.push({ fn, values, binding });
      return answers[fn]?.(values) ?? [];
    };
    return Object.assign(sql, {
      end: async () => {
        client.ended = true;
      },
    }) as ConfigSql;
  };
  return { openSql, clients, calls, roles, callsTo: (fn: string) => calls.filter((call) => call.fn === fn) };
}

const chatReply = { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] };
const REPLIES: Record<string, unknown> = {
  [HOSTS.workers_ai]: { success: true, result: { response: "ok", usage: { prompt_tokens: 5, completion_tokens: 1 } } },
  [HOSTS.claude]: { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" },
};

function fakeNetwork(failing: readonly string[] = []) {
  const requests: { host: string; headers: string; redirect: string | undefined }[] = [];
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    const host = new URL(url).host;
    requests.push({ host, headers: JSON.stringify(init?.headers), redirect: init?.redirect });
    if (failing.includes(host)) return new Response("sentinel-provider-text", { status: 503 });
    return Response.json(REPLIES[host] ?? chatReply);
  };
  return { fetchImpl, requests, hosts: () => requests.map((request) => request.host) };
}

function callInput(overrides: Partial<ModelCallInput<unknown>> = {}): ModelCallInput<unknown> {
  return {
    context: syntheticContext(),
    runId: RUN_ID,
    conversationId: CONVERSATION_ID,
    task: "compose",
    dataClass: "internal",
    messages: [{ role: "user", text: "synthetic question" }],
    maxOutputUnits: 64,
    callTimeoutMs: 1_000,
    stageDeadlineMs: 5_000,
    runAuditMeta: {
      expertKey: "uav-document-expert",
      expertVersions: ["uav-document-expert@1.0.0"],
      corpusGenerations: [1],
      policyRevision: 1,
      policyRevisionDelivered: 1,
    },
    ...overrides,
  };
}

/** A fresh module per test: the circuit book is shared on purpose, and must not leak between tests. */
async function freshBuilder() {
  vi.resetModules();
  return (await import("./production-bundle")).createProductionGatewayBundle;
}

async function harness(options: {
  env?: GatewayBundleEnv;
  context?: TenantContext;
  sql?: Record<string, Answer>;
  failing?: readonly string[];
} = {}) {
  const databases = fakeDatabases(options.sql);
  const network = fakeNetwork(options.failing);
  const create = await freshBuilder();
  const build = (context = options.context ?? syntheticContext()) =>
    create(options.env ?? ENV, context, {
      openSql: databases.openSql,
      fetchImpl: network.fetchImpl,
    });
  return { databases, network, build };
}

function present(bundle: ProductionGatewayBundle | null): ProductionGatewayBundle {
  if (bundle === null) throw new Error("expected a bundle");
  return bundle;
}

const ask = (bundle: ProductionGatewayBundle, overrides: Partial<ModelCallInput<unknown>> = {}) =>
  callModelGateway(callInput({ tenantPolicy: bundle.tenantPolicy, ...overrides }), bundle);

let logged: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  logged.mockRestore();
});

describe("createProductionGatewayBundle: a configured environment", () => {
  it("yields deps a real gateway call accepts, each database reached through its own binding", async () => {
    const { databases, network, build } = await harness();
    const bundle = present(await build());
    const result = await ask(bundle);

    expect(result).toMatchObject({ ok: true, providerKey: "local_box", text: "ok" });
    expect(network.hosts()).toEqual([HOSTS.local_box]);
    expect(bundle.config).toEqual(testConfiguration());
    const bindingOf = (fn: string) => databases.callsTo(fn).map((call) => call.binding);
    expect(bindingOf("load_gateway_configuration_v2")).toEqual([CONFIG]);
    expect(bindingOf("load_gateway_configuration_v1")).toEqual([]);
    expect(bindingOf("provider_switch_state_v1")).toEqual([CONFIG]);
    expect(bindingOf("reserve_v1")).toEqual([BUDGET]);
    expect(bindingOf("reconcile_v1")).toEqual([BUDGET]);
    expect(bindingOf("append_attempt_v1")).toEqual([AUDIT]);
    expect(logged).not.toHaveBeenCalled();
  });

  it("a provider switched off in the database gets no request", async () => {
    const { network, build } = await harness({
      sql: {
        provider_switch_state_v1: ([keys]) =>
          (keys as string[]).map((key) => ({ provider_key: key, state: key === "local_box" ? "off" : "on" })),
      },
    });
    expect(await ask(present(await build()))).toMatchObject({ ok: true, providerKey: "workers_ai" });
    expect(network.hosts()).toEqual([HOSTS.workers_ai]);
  });

  it("hands back the stored tenant policy, and a class with no row clears no provider (#802)", async () => {
    const policy = { client_confidential: ["local_box"] };
    const { network, build } = await harness({
      failing: [HOSTS.local_box],
      sql: {
        load_tenant_provider_policy_v1: ([id]) => [{ organisation_id: id, policy_recorded: true, policy }],
      },
    });
    const bundle = present(await build());
    expect(bundle.tenantPolicy).toEqual({ public: [], internal: [], client_confidential: ["local_box"], restricted: [] });
    expect(await ask(bundle, { dataClass: "client_confidential" })).toMatchObject({ ok: false });
    expect(network.hosts()).toEqual([HOSTS.local_box]);
    expect(await ask(bundle, { dataClass: "internal" })).toMatchObject({ ok: false });
    expect(network.hosts()).toEqual([HOSTS.local_box]);
  });

  it.each(["public", "internal", "client_confidential", "restricted"] as const)(
    "deleting the %s row narrows that class and never returns it to the platform baseline (#802)",
    async (missing) => {
      const full = { public: EVERY_CLASS, internal: EVERY_CLASS, client_confidential: EVERY_CLASS, restricted: EVERY_CLASS };
      const partial: Partial<typeof full> = { ...full };
      delete partial[missing];
      const after = await harness({
        sql: { load_tenant_provider_policy_v1: ([id]) => [{ organisation_id: id, policy_recorded: true, policy: partial }] },
      });
      const bundle = present(await after.build());
      expect(bundle.tenantPolicy[missing]).toEqual([]);
      expect(await ask(bundle, { dataClass: missing })).toMatchObject({ ok: false });
      expect(after.network.hosts()).toEqual([]);
      const kept = missing === "public" ? "internal" : "public";
      expect(await ask(bundle, { dataClass: kept })).toMatchObject({ ok: true });
    },
  );

  it("returns the clearance already narrowed, so a call that leaves out tenantPolicy cannot widen it (#825 N1)", async () => {
    const policy = { public: EVERY_CLASS, internal: ["local_box"], client_confidential: ["local_box"], restricted: ["local_box"] };
    const { network, build } = await harness({
      failing: [HOSTS.local_box],
      sql: {
        load_tenant_provider_policy_v1: ([id]) => [{ organisation_id: id, policy_recorded: true, policy }],
      },
    });
    const bundle = present(await build());
    expect(bundle.config.clearance.internal).toEqual(["local_box"]);
    expect(await ask(bundle, { dataClass: "internal", tenantPolicy: undefined })).toMatchObject({ ok: false });
    expect(network.hosts()).toEqual([HOSTS.local_box]);
  });

  it("keeps OpenRouter's reviewed model pin when the endpoint row names another model (#825 N2)", async () => {
    const { providers, endpoints, clearance, matrixRevision, circuit } = testConfiguration();
    const { network, build } = await harness({
      failing: [HOSTS.local_box, HOSTS.workers_ai, HOSTS.claude, HOSTS.deepseek],
      sql: {
        load_gateway_configuration_v2: () => [
          {
            providers,
            endpoints: endpoints.map((endpoint) =>
              endpoint.providerKey === "openrouter" ? { ...endpoint, model: "unreviewed-upstream" } : endpoint,
            ),
            clearance,
            matrixRevision,
            circuit,
            routePositions: routePositions(),
          },
        ],
      },
    });
    const result = await ask(present(await build()), { dataClass: "public" });
    expect(result).toMatchObject({ ok: false });
    expect(network.hosts()).not.toContain(HOSTS.openrouter);
  });

  it("the default fetch wrapper follows no redirect (#825 N2)", async () => {
    const network = fakeNetwork();
    const globalFetch = vi.spyOn(globalThis, "fetch").mockImplementation(network.fetchImpl as typeof fetch);
    try {
      const databases = fakeDatabases();
      const create = await freshBuilder();
      const bundle = present(await create(ENV, syntheticContext(), { openSql: databases.openSql }));
      expect(await ask(bundle)).toMatchObject({ ok: true, providerKey: "local_box" });
      expect(network.hosts()).toEqual([HOSTS.local_box]);
      expect(network.requests.map((request) => request.redirect)).toEqual(["manual"]);
    } finally {
      globalFetch.mockRestore();
    }
  });

  it("reads the run audit from RUN_AUDIT_DB, as toi_run_audit (#831)", async () => {
    const databases = fakeDatabases();
    const create = await freshBuilder();
    const bundle = present(await create(ENV, syntheticContext(), { openSql: databases.openSql, fetchImpl: fakeNetwork().fetchImpl }));
    expect(await ask(bundle)).toMatchObject({ ok: true });
    expect(databases.callsTo("append_attempt_v1").map((call) => call.binding)).toEqual([AUDIT]);
    expect(databases.roles.filter((role) => role.binding === AUDIT).map((role) => role.sql)).toEqual(
      expect.arrayContaining(["set local role toi_run_audit"]),
    );
    expect(databases.roles.filter((role) => role.binding === AUDIT).every((role) => role.sql === "set local role toi_run_audit")).toBe(true);
  });
});

describe("createProductionGatewayBundle: fails closed (#297 D-8, D-9)", () => {
  const without = (name: keyof typeof ENV): GatewayBundleEnv => ({ ...ENV, [name]: undefined });
  const throwing: Answer = () => {
    throw new Error(`terminated ${CONFIG.connectionString}`);
  };

  it.each<[string, Parameters<typeof harness>[0], string]>([
    ["CONFIG_DB unbound", { env: without("CONFIG_DB") }, "config_db_unbound"],
    ["CONFIG_DB with a blank connection string", { env: { ...ENV, CONFIG_DB: { connectionString: " " } } }, "config_db_unbound"],
    ["BUDGET_DB unbound (null meter)", { env: without("BUDGET_DB") }, "budget_db_unbound"],
    ["BUDGET_DB with a blank connection string", { env: { ...ENV, BUDGET_DB: { connectionString: "" } } }, "budget_db_unbound"],
    ["RUN_AUDIT_DB unbound (no durable run audit)", { env: without("RUN_AUDIT_DB") }, "run_audit_unbound"],
    ["RUN_AUDIT_DB with a blank connection string", { env: { ...ENV, RUN_AUDIT_DB: { connectionString: "" } } }, "run_audit_unbound"],
  ])("%s: no bundle, no database is opened, and the log names why (#825 N3)", async (_label, options, reason) => {
    const { databases, build } = await harness(options);
    expect(await build()).toBeNull();
    expect(databases.clients).toHaveLength(0);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith("gateway bundle unavailable", { reason });
  });

  it.each<[string, Record<string, Answer>]>([
    ["a failed configuration read", { load_gateway_configuration_v2: throwing }],
    ["a malformed configuration", { load_gateway_configuration_v2: () => [{ providers: [] }] }],
    ["a table whose route_position disagrees with the code order (#803)", {
      load_gateway_configuration_v2: () => {
        const { providers, endpoints, clearance, matrixRevision, circuit } = testConfiguration();
        const rows = routePositions().map((row) =>
          row.taskClass === "compose" && row.providerKey === "local_box"
            ? { ...row, routePosition: 2 }
            : row.taskClass === "compose" && row.providerKey === "workers_ai"
              ? { ...row, routePosition: 1 }
              : row,
        );
        return [{ providers, endpoints, clearance, matrixRevision, circuit, routePositions: rows }];
      },
    }],
    ["a failed tenant-policy read", { load_tenant_provider_policy_v1: throwing }],
    ["no recorded tenant policy", { load_tenant_provider_policy_v1: ([id]) => [{ organisation_id: id, policy_recorded: false, policy: {} }] }],
  ])("%s: no bundle, and one scrubbed log line", async (_label, sql) => {
    const { build } = await harness({ sql });
    expect(await build()).toBeNull();
    expect(logged).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logged.mock.calls)).not.toMatch(/sentinel|postgres|\.invalid/);
  });
});

describe("createProductionGatewayBundle: provider secrets (#297 D-7)", () => {
  it.each([
    ["TOI_LOCAL_BOX_BASE_URL", "local_box"],
    ["TOI_LOCAL_BOX_ACCESS_CLIENT_ID", "local_box"],
    ["TOI_LOCAL_BOX_ACCESS_CLIENT_SECRET", "local_box"],
    ["TOI_WORKERS_AI_ACCOUNT_ID", "workers_ai"],
    ["TOI_WORKERS_AI_TOKEN", "workers_ai"],
    ["TOI_CLAUDE_API_KEY", "claude"],
    ["TOI_DEEPSEEK_API_KEY", "deepseek"],
    ["TOI_OPENROUTER_API_KEY", "openrouter"],
  ] as const)("%s unset or blank removes only %s", async (name, providerKey) => {
    for (const value of [undefined, "  "]) {
      const { build } = await harness({ env: { ...ENV, [name]: value } });
      const bundle = present(await build());
      expect(EVERY_CLASS.filter((key) => !bundle.adapters.has(key))).toEqual([providerKey]);
    }
  });

  it.each(["http://box.invalid", "not a url"])("a box address that is not https (%s) registers no box", async (address) => {
    const { build } = await harness({ env: { ...ENV, TOI_LOCAL_BOX_BASE_URL: address } });
    expect(present(await build()).adapters.has("local_box")).toBe(false);
  });

  it("restricted content with no box is unavailable and nothing is sent", async () => {
    const { network, build } = await harness({ env: { ...ENV, TOI_LOCAL_BOX_BASE_URL: undefined } });
    const result = await ask(present(await build()), { dataClass: "restricted" });
    expect(result).toMatchObject({ ok: false, reason: "no_eligible_provider" });
    expect(network.requests).toHaveLength(0);
  });

  it("client-confidential content with no Claude key never reaches a lower-clearance provider", async () => {
    const { network, build } = await harness({
      env: { ...ENV, TOI_CLAUDE_API_KEY: undefined },
      failing: [HOSTS.local_box],
    });
    expect(await ask(present(await build()), { dataClass: "client_confidential" })).toMatchObject({ ok: false });
    expect(network.hosts()).toEqual([HOSTS.local_box]);
  });

  it("each credential goes to its own provider only, and no redirect carries it elsewhere", async () => {
    const { network, build } = await harness({ failing: Object.values(HOSTS) });
    await ask(present(await build()), { dataClass: "public" });
    const sent = Object.fromEntries(network.requests.map((r) => [r.host, r.headers.match(/sentinel-[a-z-]+/g)]));
    expect(sent).toMatchObject({
      [HOSTS.local_box]: ["sentinel-box-id", "sentinel-box-secret"],
      [HOSTS.workers_ai]: ["sentinel-workers-ai"],
      [HOSTS.claude]: ["sentinel-claude"],
      [HOSTS.deepseek]: ["sentinel-deepseek"],
    });
    expect(new Set(network.requests.map((request) => request.redirect))).toEqual(new Set(["manual"]));
  });
});

describe("createProductionGatewayBundle: per request (AGENTS.md §4.1, #297 D-12)", () => {
  it("the organisation and the metered user come from the context", async () => {
    const context = syntheticContext({ organisationId: OTHER_ORG, userId: OTHER_USER });
    const { databases, build } = await harness({ context });
    await ask(present(await build()), { context });
    expect(databases.callsTo("load_tenant_provider_policy_v1").map((call) => call.values)).toEqual([[OTHER_ORG]]);
    // The burst limit applies only when the reservation names a user (D-8).
    expect(databases.callsTo("reserve_v1")[0]?.values).toEqual(expect.arrayContaining([OTHER_ORG, OTHER_USER]));
  });

  it("a reservation the ledger refuses, such as a burst limit, dials nothing", async () => {
    const { network, build } = await harness({
      sql: {
        reserve_v1: () => {
          throw Object.assign(new Error("per-user burst limit exceeded"), { code: "P0001" });
        },
      },
    });
    expect(await ask(present(await build()))).toMatchObject({ ok: false, reason: "budget_refused" });
    expect(network.requests).toHaveLength(0);
  });

  it("two requests share the circuit state and nothing else", async () => {
    const { databases, network, build } = await harness({ failing: [HOSTS.local_box] });
    const first = present(await build());
    await ask(first, { passTag: "one" });
    await ask(first, { passTag: "two" });
    const opened = databases.clients.length;
    expect(databases.clients.every((client) => client.ended)).toBe(true);

    const second = present(await build(syntheticContext({ organisationId: OTHER_ORG, userId: OTHER_USER })));
    expect(databases.clients.length).toBeGreaterThan(opened);
    const shared = (Object.keys(second) as (keyof ProductionGatewayBundle)[]).filter((key) => first[key] === second[key]);
    expect(shared).toEqual([]);

    // The fixture's circuit opens after two failures, so the second request skips the box unasked.
    const before = network.requests.length;
    expect(await ask(second, { passTag: "three" })).toMatchObject({
      ok: true,
      skipped: expect.arrayContaining([{ providerKey: "local_box", reason: "circuit_open" }]),
    });
    expect(network.hosts().slice(before)).toEqual([HOSTS.workers_ai]);
  });

  it("a reviewed change to the circuit policy takes effect without a new isolate", async () => {
    let cooldownMs = 30_000;
    const row = () => {
      const { providers, endpoints, clearance, matrixRevision, circuit } = testConfiguration({ cooldownMs });
        return [{ providers, endpoints, clearance, matrixRevision, circuit, routePositions: routePositions() }];
      };
      const { build } = await harness({ sql: { load_gateway_configuration_v2: row } });
    const first = present(await build());
    for (const atMs of [0, 1]) first.health.recordFailure("claude", atMs, "timeout");
    expect(present(await build()).health.availability("claude", 2)).toBe("circuit_open");
    cooldownMs = 5_000;
    expect(present(await build()).health.availability("claude", 2)).toBe("available");
  });

  it("stores one row when failed calls open a circuit and one when a call succeeds again (#1036)", async () => {
    const failing: string[] = [HOSTS.local_box];
    const databases = fakeDatabases();
    const network = fakeNetwork(failing);
    const create = await freshBuilder();
    const kept: Promise<unknown>[] = [];
    let now = Date.parse("2026-12-27T21:00:00Z");
    const request = async (passTag: string) => {
      const bundle = present(
        await create(ENV, syntheticContext(), {
          openSql: databases.openSql,
          fetchImpl: network.fetchImpl,
          waitUntil: (task) => void kept.push(task),
        }),
      );
      return callModelGateway(callInput({ tenantPolicy: bundle.tenantPolicy, passTag, nowMs: now }), { ...bundle, clock: () => now });
    };
    const rows = () => databases.callsTo("record_provider_health_v1");

    // Two failures open the fixture's circuit. A trial after each cooldown fails too.
    for (const tag of ["one", "two", "three", "four", "five"]) {
      await request(tag);
      now += 3_600_000;
    }
    expect(network.hosts().filter((host) => host === HOSTS.local_box)).toHaveLength(5);
    failing.length = 0;
    await request("six");
    await request("seven");
    await Promise.all(kept);

    expect(kept).toHaveLength(2);
    expect(rows().map(({ values, binding }) => [binding, values])).toEqual([
      [CONFIG, ["local_box", "down", null, true, "passive", "2026-12-27T22:00:00.000Z", null]],
      [CONFIG, ["local_box", "healthy", null, false, "passive", "2026-12-28T02:00:00.000Z", null]],
    ]);
    expect(databases.clients.every((client) => client.ended)).toBe(true);
  });

  it("does not ask a provider that the minute check found down, and reads the check on every request (#1036)", async () => {
    let down = [{ provider_key: "local_box" }];
    const { databases, network, build } = await harness({ sql: { providers_reported_down_v1: () => down } });
    expect(await ask(present(await build()))).toMatchObject({ ok: true, providerKey: "workers_ai" });
    expect(databases.callsTo("providers_reported_down_v1").map((call) => call.binding)).toEqual([CONFIG]);
    down = [];
    expect(await ask(present(await build()))).toMatchObject({ ok: true, providerKey: "local_box" });
    expect(network.hosts()).toEqual([HOSTS.workers_ai, HOSTS.local_box]);
  });

  it("answers as before when that check cannot be read (#1036)", async () => {
    const { build } = await harness({
      sql: {
        providers_reported_down_v1: () => {
          throw new Error("sentinel database text");
        },
      },
    });
    expect(await ask(present(await build()))).toMatchObject({ ok: true, providerKey: "local_box" });
    expect(logged.mock.calls).toEqual([["provider health read failed"]]);
  });

  it("a health row that cannot be stored does not touch the answer", async () => {
    const { build } = await harness({
      failing: [HOSTS.local_box],
      sql: {
        record_provider_health_v1: () => {
          throw new Error(`terminated ${CONFIG.connectionString}`);
        },
      },
    });
    const bundle = present(await build());
    for (const passTag of ["one", "two"]) expect(await ask(bundle, { passTag })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(logged).toHaveBeenCalledWith("provider health write failed", { providerKey: "local_box" }));
    expect(JSON.stringify(logged.mock.calls)).not.toMatch(/sentinel|postgres/);
  });
});

describe("createProductionGatewayBundle: nothing secret travels (AGENTS.md §4.6)", () => {
  it("no secret, connection string or provider text is in the bundle, a result or a log line", async () => {
    // Four providers fail, the fifth answers, and then the audit write fails.
    const { build } = await harness({
      failing: Object.values(HOSTS).filter((host) => host !== HOSTS.openrouter),
      sql: {
        append_attempt_v1: () => {
          throw new Error(`terminated ${AUDIT.connectionString}`);
        },
      },
    });
    const bundle = present(await build());
    const result = await ask(bundle, { dataClass: "public" });
    expect(result).toMatchObject({ ok: false, reason: "audit_persist_failed" });
    expect(logged).toHaveBeenCalledWith("run audit call failed", { step: "append_attempt", code: "unknown" });
    const seen = [inspect(bundle, { depth: 10 }), JSON.stringify(result), JSON.stringify(logged.mock.calls)].join("\n");
    expect(seen).not.toMatch(/sentinel|postgres|\.invalid|synthetic-account/);
  });
});
